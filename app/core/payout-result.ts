// 转账结果登记（#1311，ADR 0015）：财务把 Payout 批次里一行「待转账」
// 的行登记为「已转账」（银行流水号选填）或「失败」（原因必填）。登记
// 记录、批次行改状态与账本条目由 Repository 同一个事务写入
// （recordPayoutLineResult）；这里放校验、错误类型与算账目的命令。
// - 已转账：`PAYOUT_PENDING:<w>` → `PAIDOUT:<w>`（金额 = 行金额）；
// - 失败：`PAYOUT_PENDING:<w>` → `PAYABLE:<w>`（行金额）退回应付，行上
//   扣回的 Recovery 再记 `RECOVERY:<w>` → `PAYABLE:<w>` 反记回去，未结
//   Recovery 恢复到建批前，下一次批次重新纳入、按余额重算。ADR 0015
//   只写了「失败 → PAYABLE」，反记 Recovery 是 #1311 验收标准写明的。
// #1440 起接进 marketplace（PayoutCommands）和财务命令：逐行登记带
// payoutId 核对行属于这个批次，另有全批登记 recordPayoutBatchResult。
// 页面与路由在 #1312 的后续子票。

import { MAX_REJECTION_REASON_LENGTH } from "./acceptance";
import { isPlausibleId } from "./ids";
import {
  BIDI_CONTROL,
  BIDI_MARKS,
  INVISIBLE_FORMATTING,
  INVISIBLE_TAG_CHARS,
  ZERO_WIDTH,
  ZERO_WIDTH_JOINERS,
} from "./invisible-chars";
import type { NewLedgerEntry } from "./ledger";
import type {
  ExclusiveRepository,
  Notifier,
  PayoutBatchLine,
  PayoutLineOutcome,
  PayoutRepository,
} from "./ports";
import type { NewPayoutLineResult, PayoutLineResult } from "./ports/payout";
import type { Cents } from "./money";
import { parseStrictText } from "./text-fields";

/** 银行流水号长度上限（UTF-16 码元数，去掉首尾空白后算）。 */
export const MAX_BANK_REFERENCE_LENGTH = 50;

/** 处理被拒的原因码：路由层按它映射可区分的 4xx，不落成未知 500。 */
export type PayoutResultErrorCode =
  | "invalid_outcome"
  | "invalid_line"
  | "invalid_payout"
  | "invalid_reason"
  | "invalid_bank_reference";

/**
 * 登记内容不合法：调用方在抛错前不得产生任何副作用（不读行、不写
 * 库）。错误信息不带原因、流水号原文（ADR 0013 口径，文案进不了日志）。
 */
export class PayoutResultInputError extends Error {
  constructor(
    readonly code: PayoutResultErrorCode,
    reason: string,
  ) {
    super(`invalid payout result ${code}: ${reason}`);
    this.name = "PayoutResultInputError";
  }
}

/**
 * 判断是否 PayoutResultInputError：优先 instanceof；路由测试的
 * vi.resetModules() 会让 core 与路由模块各持一份实例（class 不是同一个），
 * instanceof 失败时按 name 兜底（写法同 isAdditionalBonusInputError）。
 */
export function isPayoutResultInputError(
  error: unknown,
): error is PayoutResultInputError {
  if (error instanceof PayoutResultInputError) {
    return true;
  }
  return error instanceof Error && error.name === "PayoutResultInputError";
}

/** 批次行不存在：命令层映射成 404，不写库。lineId 已过 isPlausibleId。 */
export class PayoutLineNotFoundError extends Error {
  constructor(lineId: string) {
    super(`payout line ${lineId} not found`);
    this.name = "PayoutLineNotFoundError";
  }
}

/** 判断是否 PayoutLineNotFoundError（instanceof 之外按 name 兜底）。 */
export function isPayoutLineNotFoundError(
  error: unknown,
): error is PayoutLineNotFoundError {
  if (error instanceof PayoutLineNotFoundError) {
    return true;
  }
  return error instanceof Error && error.name === "PayoutLineNotFoundError";
}

/**
 * 这一行已经登记过（已转账 / 失败），或行不存在：命令层映射成 409，
 * 账本与登记表都不变。Repository 改行状态的条件更新也抛它，两池并发
 * 登记同一行时后到的一次拿到的是它。
 */
export class PayoutLineAlreadySettledError extends Error {
  constructor() {
    super("payout line is not pending (already settled or missing)");
    this.name = "PayoutLineAlreadySettledError";
  }
}

/** 判断是否 PayoutLineAlreadySettledError（instanceof 之外按 name 兜底）。 */
export function isPayoutLineAlreadySettledError(
  error: unknown,
): error is PayoutLineAlreadySettledError {
  if (error instanceof PayoutLineAlreadySettledError) {
    return true;
  }
  return (
    error instanceof Error && error.name === "PayoutLineAlreadySettledError"
  );
}

/** C0 控制字符（含 TAB、LF、CR、NUL）与 DEL：按 trim 之前的原串挡。 */
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

/**
 * 银行流水号里的不可见或非法字符（#1393；#1676 补 tag 字符）：C1 控制
 * 字符、双向控制符与双向标记、零宽字符（含 ZWNJ / ZWJ）、不可见格式
 * 字符（含 #1676 补进共享常量的 U+034F 等四类）与 U+FFFD，字符类从
 * app/core/invisible-chars.ts 的共享常量拼出，tag 字符用 | 拼在字符
 * 类外面。流水号是财务对账用的
 * 审计字段，看不见的字符一律拒——比 app/core/text-fields.ts 严：那边
 * 为多语言排版放行 LRM / RLM / ALM 和夹在中间的 ZWJ，流水号里它们
 * 没有合法用途。按 trim 之前的原串查（U+FEFF、U+2028 / U+2029 会被
 * JS trim 当空白去掉）；单独的代理字符另用 isWellFormed 挡。
 */
const BANK_REFERENCE_INVISIBLE_CHARS = new RegExp(
  `[\\u0080-\\u009f${BIDI_CONTROL}${BIDI_MARKS}${ZERO_WIDTH}` +
    `${ZERO_WIDTH_JOINERS}${INVISIBLE_FORMATTING}\\ufffd]|${INVISIBLE_TAG_CHARS}`,
);

/**
 * 校验失败原因（外部输入）：非字符串、含控制字符、只剩不可见字符、trim
 * 后为空或超过 MAX_REJECTION_REASON_LENGTH 都抛 invalid_reason，返回
 * trim 后的入库值。单行文本，判定复用 parseStrictText（#3125：纯零宽
 * 一类输入 trim 后仍非空、显示成空白原因，先剥不可见字符再判空）；长
 * 度上限与打回理由共用同一常量。C0 控制字符与 DEL 在 trim 之前的原串
 * 上挡（parseStrictText 先 trim 再查，`"Account closed\n"` 会被 trim
 * 放行；NUL 进 PostgreSQL 的 text 会直接抛错），错误信息不带原文。
 */
export function parsePayoutFailureReason(input: unknown): string {
  if (typeof input !== "string") {
    throw new PayoutResultInputError("invalid_reason", "reason must be a string");
  }
  if (CONTROL_CHARS.test(input)) {
    throw new PayoutResultInputError(
      "invalid_reason",
      "reason must not contain control characters",
    );
  }
  const parsed = parseStrictText(input, MAX_REJECTION_REASON_LENGTH);
  if ("error" in parsed) {
    switch (parsed.error) {
      case "required":
        throw new PayoutResultInputError(
          "invalid_reason",
          "reason must not be empty or blank",
        );
      case "invalidCharacters":
        throw new PayoutResultInputError(
          "invalid_reason",
          "reason must not contain invisible or invalid characters",
        );
      case "tooLong":
        throw new PayoutResultInputError(
          "invalid_reason",
          `reason must not exceed ${MAX_REJECTION_REASON_LENGTH} characters`,
        );
    }
  }
  return parsed.text;
}

/**
 * 校验银行流水号（外部输入，选填）：只有 undefined 算没填（表单里取不到
 * 是 null，路由层先转成 undefined），其余非字符串都校验失败；含控制
 * 字符同样失败——`" \t "` 是脏输入，不当成没填；含不可见字符（C1、双向
 * 控制符 / 标记、零宽、格式字符、U+FFFD）或单独代理字符也失败，按
 * trim 之前的原串查（#1393）；trim 后为空串返回 undefined；trim 后超过
 * MAX_BANK_REFERENCE_LENGTH 失败。
 */
export function parseBankReference(input: unknown): string | undefined {
  if (input === undefined) {
    return undefined;
  }
  if (typeof input !== "string") {
    throw new PayoutResultInputError(
      "invalid_bank_reference",
      "bank reference must be a string",
    );
  }
  if (
    CONTROL_CHARS.test(input) ||
    BANK_REFERENCE_INVISIBLE_CHARS.test(input) ||
    !input.isWellFormed()
  ) {
    throw new PayoutResultInputError(
      "invalid_bank_reference",
      "bank reference must not contain control or invisible characters",
    );
  }
  const reference = input.trim();
  if (reference === "") {
    return undefined;
  }
  if (reference.length > MAX_BANK_REFERENCE_LENGTH) {
    throw new PayoutResultInputError(
      "invalid_bank_reference",
      `bank reference must not exceed ${MAX_BANK_REFERENCE_LENGTH} characters`,
    );
  }
  return reference;
}

const PAYOUT_OUTCOMES: readonly PayoutLineOutcome[] = ["paid", "failed"];

/** 白名单判断（类型谓词收窄，写法同 isRecoveryActionKind）。 */
function isPayoutLineOutcome(input: string): input is PayoutLineOutcome {
  return PAYOUT_OUTCOMES.includes(input as PayoutLineOutcome);
}

/**
 * 登记结果（外部输入）：typeof 关卡在前——数组的 includes 会把输入
 * String() 强转比对，Symbol 会直接抛 TypeError。
 */
function parsePayoutOutcome(input: unknown): PayoutLineOutcome {
  if (typeof input !== "string" || !isPayoutLineOutcome(input)) {
    throw new PayoutResultInputError(
      "invalid_outcome",
      "outcome must be one of paid, failed",
    );
  }
  return input;
}

/**
 * 已转账不能带原因（表的 CHECK：outcome = paid 时 reason 为空）：没填
 * （undefined）或只有空白算没填，带了可见文本或非字符串都拒绝。
 */
function assertNoReasonWhenPaid(input: unknown): void {
  if (input === undefined) {
    return;
  }
  if (typeof input !== "string" || input.trim() !== "") {
    throw new PayoutResultInputError(
      "invalid_reason",
      "a paid line must not carry a reason",
    );
  }
}

/** 登记命令的输入：财务填写的字段一律按不可信输入先校验再用。 */
export interface RecordPayoutResultInput {
  /**
   * 这一行所属的批次 id（路由参数，#1440）：给了就在锁里核对行确实属于
   * 它，不属于抛 PayoutLineNotFoundError——行 id 与批次 id 来自同一次
   * 请求，财务不能拿别的批次的行来登记。只做相等比较，不拿它查库。
   */
  payoutId?: string;
  /** 批次行 id（路由参数）。 */
  lineId: unknown;
  outcome: unknown;
  /** 银行流水号，选填：没填时传 undefined。 */
  bankReference?: unknown;
  /** 失败原因，失败时必填；已转账时不能带。 */
  reason?: unknown;
  /** 调用方已确认的操作人（requireUser 得到，非用户输入）。 */
  operatorId: string;
}

/** 全批登记的输入（#1440）：payoutId 来自路由参数，其余字段来自表单。 */
export interface RecordPayoutBatchResultInput {
  /** 要整批登记的批次 id（路由参数）。 */
  payoutId: unknown;
  outcome: unknown;
  /** 银行流水号，选填：没填时传 undefined；登记失败时不能带。 */
  bankReference?: unknown;
  /** 失败原因，登记失败时必填（本批各行共用这一个原因）；已转账时不能带。 */
  reason?: unknown;
  /** 调用方已确认的操作人（requireUser 得到，非用户输入）。 */
  operatorId: string;
}

/** 全批登记的结果：登记了几行、跳过了几行（已登记过的）。 */
export interface PayoutBatchResultCounts {
  recorded: number;
  skipped: number;
}

/**
 * 逐行登记的完整结果：登记记录（仓库落库的那份）加上该行的 Worker——
 * 审计条目的数据主体要用（#3281，ADR 0027）。workerId 只给路由层
 * runAudited 的条目回调，不给客户端。
 */
export interface PayoutLineResultWithWorker extends PayoutLineResult {
  workerId: string;
}

/** 全批登记明细里的一行：只带 id，不带金额（金额不进审计，#27 红线）。 */
export interface RecordedPayoutLine {
  lineId: string;
  workerId: string;
}

/**
 * 全批登记的完整结果：计数加上本次实际登记的行（已登记过、跳过的不在，
 * 按行号顺序）——审计条目按它逐个 Worker 去重生成（#3281，ADR 0027）。
 * recordedLines 只给路由层 runAudited 的条目回调，不给客户端。
 */
export interface PayoutBatchResultDetailed extends PayoutBatchResultCounts {
  recordedLines: RecordedPayoutLine[];
}

/**
 * recordPayoutResult / recordPayoutBatchResult 用到的依赖：仓库只取登记
 * 需要的四个方法。notifier / logger 是可选依赖（#2829 2/2）：marketplace
 * 组装时注入，直接调用（既有测试）不注入就不发通知、日志走 console。
 */
export interface PayoutResultDeps {
  repo: Pick<
    PayoutRepository,
    "listPayoutLines" | "getPayoutBatchMasked" | "recordPayoutLineResult"
  > &
    Pick<ExclusiveRepository, "exclusive">;
  /** 登记时刻：调用时再读，不缓存。 */
  now: () => Date;
  /** 站内通知渠道：登记「已转账」或「失败」后发给该行 Worker。 */
  notifier?: Notifier;
  /** publish 失败时的日志出口：只注入给测试断言，缺省 console。 */
  logger?: Pick<Console, "error">;
}

/** 登记对应的账本条目，全部用登记时刻 at，不带 jobId（按 Worker 余额处理）。 */
function resultEntries(
  line: PayoutBatchLine,
  outcome: PayoutLineOutcome,
  at: Date,
): NewLedgerEntry[] {
  const workerId = line.workerId;
  if (outcome === "paid") {
    return [
      {
        at,
        from: `PAYOUT_PENDING:${workerId}`,
        to: `PAIDOUT:${workerId}`,
        amount: line.amount,
        memo: "Payout paid",
      },
    ];
  }
  const entries: NewLedgerEntry[] = [
    {
      at,
      from: `PAYOUT_PENDING:${workerId}`,
      to: `PAYABLE:${workerId}`,
      amount: line.amount,
      memo: "Payout failed",
    },
  ];
  const recovered: Cents = line.recovered;
  // 反记按行上记的 recovered，不重算未结余额：建批后 Recovery 即使被
  // 核销，失败时也恢复到建批前（验收标准）。
  if (recovered > 0) {
    entries.push({
      at,
      from: `RECOVERY:${workerId}`,
      to: `PAYABLE:${workerId}`,
      amount: recovered,
      memo: "Recovery reversal",
    });
  }
  return entries;
}

/** 校验通过的登记内容：逐行与全批登记共用这三个字段。 */
interface PayoutResultFields {
  outcome: PayoutLineOutcome;
  bankReference: string | undefined;
  reason: string | undefined;
}

/**
 * 校验 outcome 之外的登记内容（逐行与全批登记共用同一套规则）：流水号
 * 按 parseBankReference；失败时原因必填，已转账不能带原因。
 */
function parseResultDetails(
  outcome: PayoutLineOutcome,
  bankReference: unknown,
  reason: unknown,
): Pick<PayoutResultFields, "bankReference" | "reason"> {
  const parsedBankReference = parseBankReference(bankReference);
  if (outcome === "failed") {
    return {
      bankReference: parsedBankReference,
      reason: parsePayoutFailureReason(reason),
    };
  }
  assertNoReasonWhenPaid(reason);
  return { bankReference: parsedBankReference, reason: undefined };
}

/** operatorId 来自会话、不是用户输入：只挡空串（同 runPayout、processRecovery）。 */
function assertOperatorId(operatorId: string): void {
  if (operatorId === "") {
    throw new Error("operator id must not be empty");
  }
}

/** 组装一行的登记记录：流水号、原因没填时不带键（已转账不带原因）。 */
function lineResult(
  line: PayoutBatchLine,
  operatorId: string,
  fields: PayoutResultFields,
  at: Date,
): NewPayoutLineResult {
  const result: NewPayoutLineResult = {
    payoutLineId: line.id,
    outcome: fields.outcome,
    operatorId,
    at,
  };
  if (fields.bankReference !== undefined) {
    result.bankReference = fields.bankReference;
  }
  if (fields.reason !== undefined) result.reason = fields.reason;
  return result;
}

/** 发布通知的行：批次行 id、它的 Worker 与行金额（锁里能拿到的最小集合）。 */
interface NotifiedLine {
  id: string;
  workerId: string;
  amount: Cents;
}

/**
 * 登记结果行的站内通知（#2829 2/2、#2831 2/2，ADR 0015）：必须在
 * exclusive("payout") 之外调用（锁里不嵌套 exclusive、不做外部 IO；Web
 * 多实例、请求内同步 await，不用定时器或后台任务）。paid 发
 * payoutTransferred（只带行 id，金额不进事件，#27 红线）；failed 发
 * payoutFailed（带行金额，#27 的例外、票面明确要求）。每行单独
 * try/catch：publish 失败只记一条固定文案日志（paid 记行 id，failed 记
 * workerId——票面要求，workerId 是内部 id，不属于隐私红线），金额、
 * 流水号、失败原因与错误文本一概不进日志，也绝不往外抛——通知失败
 * 不能影响登记结果与返回值。
 *
 * 在 runAudited 的环境事务里调用时（路由层，ADR 0027）publish 走同一个
 * PG 事务，且没有 savepoint：一旦 INSERT 失败，事务进入 aborted 状态，
 * 后面的审计写入也会失败，最终整批回滚、请求返回 500——数据仍然一致
 * （批次行、账本、通知、审计要么都有要么都没有），可接受（#3269
 * decided）。这里不改 Notifier，吞掉异常的语义只在事务外成立。
 */
async function notifyPayoutResult(
  deps: PayoutResultDeps,
  outcome: PayoutLineOutcome,
  lines: ReadonlyArray<NotifiedLine>,
): Promise<void> {
  const { notifier } = deps;
  if (notifier === undefined) return;
  for (const line of lines) {
    try {
      if (outcome === "paid") {
        await notifier.publish(line.workerId, {
          kind: "payoutTransferred",
          payoutLineId: line.id,
        });
      } else {
        await notifier.publish(line.workerId, {
          kind: "payoutFailed",
          payoutLineId: line.id,
          amount: line.amount,
        });
      }
    } catch (error) {
      const errorName = error instanceof Error ? error.name : typeof error;
      if (outcome === "paid") {
        (deps.logger ?? console).error(
          `notification payoutTransferred ${line.id}: ${errorName}`,
        );
      } else {
        (deps.logger ?? console).error(
          `notification payoutFailed ${line.workerId}: ${errorName}`,
        );
      }
    }
  }
}

/**
 * 登记一行批次的转账结果：进锁前校验完全部外部输入（校验失败不进锁、
 * 不读行、不写库），再在 exclusive("payout") 里找到这一行——不存在抛
 * PayoutLineNotFoundError，不是 pending 抛 PayoutLineAlreadySettledError
 * （两次并发登记的后到者在锁里读到的已是登记后的状态）——算好账目
 * 交给 recordPayoutLineResult 同一个事务写入。返回登记记录加该行
 * Worker（PayoutLineResultWithWorker，#3281）：路由的审计条目要拿
 * Worker 当数据主体。与 runPayout、Recovery
 * 处理同一把锁（锁里不要再嵌套调 exclusive）。锁外发布（#2829 2/2、
 * #2831 2/2）：登记为「已转账」给该行 Worker 发 payoutTransferred、
 * 登记为「失败」发 payoutFailed；登记本身失败（行不存在、已被登记、
 * 写库抛错）不发。
 *
 * 声明成 async：校验失败也以 rejected promise 返回（同
 * processRecovery），不同步抛——调用方的 await / allSettled 一视同仁。
 */
export async function recordPayoutResult(
  deps: PayoutResultDeps,
  input: RecordPayoutResultInput,
): Promise<PayoutLineResultWithWorker> {
  const outcome = parsePayoutOutcome(input.outcome);
  if (!isPlausibleId(input.lineId)) {
    throw new PayoutResultInputError(
      "invalid_line",
      "line id is not a plausible id",
    );
  }
  const lineId = input.lineId;
  const details = parseResultDetails(outcome, input.bankReference, input.reason);
  assertOperatorId(input.operatorId);
  const { operatorId } = input;
  const { repo } = deps;

  // 锁里只拿 workerId 与行金额（PayoutLineResult 上没有）：workerId 并进
  // 返回值给路由的审计条目（#3281），行金额只锁外发通知用。
  const { result, workerId, amount } = await repo.exclusive(
    "payout",
    async () => {
      const at = deps.now();
      const line = (await repo.listPayoutLines()).find(
        (candidate) => candidate.id === lineId,
      );
      if (line === undefined) {
        throw new PayoutLineNotFoundError(lineId);
      }
      // 先核对批次、再看行状态：别的批次的行即使已经登记过也只报「找不
      // 到」，不从错误类型上暴露别的批次行的状态。
      if (input.payoutId !== undefined && line.payoutId !== input.payoutId) {
        throw new PayoutLineNotFoundError(lineId);
      }
      if (line.status !== "pending") {
        throw new PayoutLineAlreadySettledError();
      }
      const result = await repo.recordPayoutLineResult(
        lineResult(line, operatorId, { outcome, ...details }, at),
        resultEntries(line, outcome, at),
      );
      return { result, workerId: line.workerId, amount: line.amount };
    },
  );
  await notifyPayoutResult(deps, outcome, [{ id: lineId, workerId, amount }]);
  return { ...result, workerId };
}

/**
 * 全批登记的完整结果版（#3281）：recordPayoutBatchResult 的行为，另外
 * 返回本次实际登记的行（recordedLines）——路由 runAudited 的条目回调按
 * 它生成审计（按 workerId 去重、跳过的行不写）。明细不出命令层，客户端
 * 只拿计数（recordPayoutBatchResult）。
 *
 * 全批登记（#1440，ADR 0015）：对一个批次里仍是「待转账」的行统一登记
 * 「已转账」（流水号选填）或「失败」（一个原因），返回登记数和跳过数。
 * 进锁前校验完全部外部输入（校验失败不进锁、不读不写、一行都不写），
 * 再在一把 exclusive("payout") 里读一次批次（getPayoutBatchMasked；只带
 * 掩码，不读完整账号，ADR 0015；批次不存在
 * 抛 PayoutLineNotFoundError，不用 listPayoutLines 逐行全表读）——已登记
 * 过的行（状态不是 pending）跳过、不报错，其余行按行号顺序逐行交给
 * recordPayoutLineResult。行的写入不在环境事务里时每行是它自己的事务；
 * 在 runAudited 的环境事务里调用时（路由层，ADR 0027）整批是同一个
 * 事务，中途出错整批回滚——已发的站内通知也一起回滚——重试是安全的，
 * 因为已登记的行会被跳过。读批次之后、写之前这一行
 * 被别处登记了（Repo 的条件更新抛 PayoutLineAlreadySettledError）同样算
 * 跳过；其他写库错误原样抛出，不在环境事务里时前面已登记的行留下、
 * 失败的那行由 Repository 整行回滚。登记时刻整批取同一个。与 runPayout、
 * 逐行登记、Recovery 处理同一把锁（锁里不要再嵌套调 exclusive）。锁外
 * 发布（#2829 2/2、#2831 2/2）：本次实际登记的每一行各发一条对应
 * outcome 的通知（paid → payoutTransferred，failed → payoutFailed）；
 * 跳过的行不发。锁内写库中途抛错时，已落库的行也要发——否则重试时
 * 这些行被当「已登记」跳过，Worker 就永远收不到通知——发完再把原错误
 * 抛出去（环境事务里整批回滚会把已发通知一起收回去，见
 * notifyPayoutResult 的注释）。
 *
 * payoutId 形状不合格抛 invalid_payout 而不是 PayoutLineNotFoundError：
 * 后者会把 id 原文拼进错误信息，不合格的串（控制字符、超长）不能进日志。
 */
export async function recordPayoutBatchResultDetailed(
  deps: PayoutResultDeps,
  input: RecordPayoutBatchResultInput,
): Promise<PayoutBatchResultDetailed> {
  const outcome = parsePayoutOutcome(input.outcome);
  if (!isPlausibleId(input.payoutId)) {
    throw new PayoutResultInputError(
      "invalid_payout",
      "payout id is not a plausible id",
    );
  }
  const { payoutId } = input;
  const details = parseResultDetails(outcome, input.bankReference, input.reason);
  assertOperatorId(input.operatorId);
  const { operatorId } = input;
  const { repo } = deps;
  const fields: PayoutResultFields = { outcome, ...details };

  // 锁里收集本次登记的行（跳过的两处不收集），锁外统一发；抛错路径上
  // 已落库的行同样发（发完再抛原错误；成功路径出锁后发一次）。
  const notified: NotifiedLine[] = [];
  let detailed: PayoutBatchResultDetailed;
  try {
    detailed = await repo.exclusive("payout", async () => {
      const at = deps.now();
      const batch = await repo.getPayoutBatchMasked(payoutId);
      if (batch === undefined) {
        // 批次不存在与「行不存在」同一个错误类型（验收标准）：路由都映射 404。
        throw new PayoutLineNotFoundError(payoutId);
      }
      let recorded = 0;
      let skipped = 0;
      for (const line of batch.lines) {
        if (line.status !== "pending") {
          skipped += 1;
          continue;
        }
        try {
          await repo.recordPayoutLineResult(
            lineResult(line, operatorId, fields, at),
            resultEntries(line, outcome, at),
          );
          recorded += 1;
          notified.push({
            id: line.id,
            workerId: line.workerId,
            amount: line.amount,
          });
        } catch (error) {
          if (isPayoutLineAlreadySettledError(error)) {
            skipped += 1;
            continue;
          }
          throw error;
        }
      }
      return {
        recorded,
        skipped,
        // 跳过的行不进明细（审计不给跳过的行写）。
        recordedLines: notified.map(({ id, workerId }) => ({
          lineId: id,
          workerId,
        })),
      };
    });
  } catch (error) {
    await notifyPayoutResult(deps, outcome, notified);
    throw error;
  }
  await notifyPayoutResult(deps, outcome, notified);
  return detailed;
}

/**
 * 全批登记（#1440，ADR 0015）：见 recordPayoutBatchResultDetailed，只回
 * 计数——recordedLines 不出 core，只要 {recorded, skipped} 的调用方用
 * 这个。
 */
export async function recordPayoutBatchResult(
  deps: PayoutResultDeps,
  input: RecordPayoutBatchResultInput,
): Promise<PayoutBatchResultCounts> {
  const { recorded, skipped } = await recordPayoutBatchResultDetailed(
    deps,
    input,
  );
  return { recorded, skipped };
}
