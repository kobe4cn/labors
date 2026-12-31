// 账本查询与 Operator 触发的 Payout 命令（#466 从 marketplace.ts 拆出）。

import {
  AdditionalBonusWorkerNotFoundError,
  type AdditionalBonus,
  parseAdditionalBonusAmount,
  parseAdditionalBonusIdempotencyKey,
  validateAdditionalBonusReason,
} from "../additional-bonus";
import { isPlausibleId, isPlausibleUserId } from "../ids";
import type { LedgerEntry } from "../ledger";
import {
  draftPayoutBatch,
  splitPayoutPlan,
  payableIncomeEntryCounts,
  uncoveredPayableEntryIds,
  type PayoutPreviewLine,
} from "../payout-batch";
import { payoutPreviewFingerprint } from "../payout-fingerprint";
import { planPayout, type PayoutPlanLine } from "../payout-summary";
import {
  recordPayoutBatchResultDetailed,
  recordPayoutResult,
  type PayoutBatchResultDetailed,
  type PayoutLineResultWithWorker,
  type RecordPayoutBatchResultInput,
  type RecordPayoutResultInput,
} from "../payout-result";
import type {
  Payout,
  PayoutBatchLine,
  PayoutBatchLineForExport,
  PayoutLineResult,
} from "../ports";
import type { MarketplaceContext } from "./context";

/**
 * runPayout 时没有可入批的行——没有应付（PAYABLE 正余额，#375），或
 * 应付的 Worker 都没有银行账户（ADR 0015）：不写 Payout 批次、不记账、
 * 不调网关。判断在 exclusive("payout") 锁内，并发 / 重复提交的后到者
 * 拿到的就是它；调用方用 isNothingToPayError 判断（打款页映射成 409）。
 */
export class NothingToPayError extends Error {
  constructor() {
    super("nothing to pay out");
    this.name = "NothingToPayError";
  }
}

/**
 * 判断是否 NothingToPayError：优先 instanceof；路由测试的
 * vi.resetModules() 会让 mock 里的 marketplace 与路由模块各持一份
 * marketplace.ts 实例（class 不是同一个），instanceof 失效时按 name
 * 兜底（name 全仓唯一，写法同 isEvidenceRejectedError）。
 */
export function isNothingToPayError(
  error: unknown,
): error is NothingToPayError {
  if (error instanceof NothingToPayError) {
    return true;
  }
  return error instanceof Error && error.name === "NothingToPayError";
}

/**
 * runPayout 带了预览指纹（expected.fingerprint，#3531），但锁内用同一份
 * 数据重算出的指纹对不上——预览与建批之间账本变了（别人入账、另一位
 * finance 打掉一批、银行账户增删）。不写批次、批次行和账本分录，调用方
 * 用 isPayoutPreviewChangedError 判断（打款页映射成 409，#3532 接上）。
 */
export class PayoutPreviewChangedError extends Error {
  constructor() {
    super("payout preview changed");
    this.name = "PayoutPreviewChangedError";
  }
}

/**
 * 判断是否 PayoutPreviewChangedError：写法同 isNothingToPayError，
 * instanceof 失效时按 name 兜底（name 全仓唯一）。
 */
export function isPayoutPreviewChangedError(
  error: unknown,
): error is PayoutPreviewChangedError {
  if (error instanceof PayoutPreviewChangedError) {
    return true;
  }
  return error instanceof Error && error.name === "PayoutPreviewChangedError";
}

/**
 * 逐行登记时调用方给的字段（#1440）：行、结果、流水号、原因——批次与
 * 操作人走 PayoutCommands 的参数，不在这里（表单里夹带的同名键不生效）。
 */
export type PayoutLineResultForm = Pick<
  RecordPayoutResultInput,
  "lineId" | "outcome" | "bankReference" | "reason"
>;

/** 全批登记时调用方给的字段（#1440）：结果、流水号、原因。 */
export type PayoutBatchResultForm = Pick<
  RecordPayoutBatchResultInput,
  "outcome" | "bankReference" | "reason"
>;

/** 账本与 Payout 相关命令（#466）。 */
export interface PayoutCommands {
  getLedger(): Promise<LedgerEntry[]>;
  /**
   * Operator 触发 Payout（#24、ADR 0015）：触发时刻之前 Acceptance 的应付
   *（PAYABLE 余额）按 Worker 汇总，扣除 Recovery 后生成「待转账」批次
   * ——不调支付网关，账本记 `PAYABLE:<w>` → `PAYOUT_PENDING:<w>`，财务
   * 登记转账后才进 PAIDOUT（#1311）；之后的应付计入下一次。没有银行
   * 账户的 Worker 不进批次，应付留在 PAYABLE。没有可入批的行时抛
   * NothingToPayError：不写批次、不记账、不调网关（#375）。
   *
   * 返回的 Payout 的 lines 是空数组：新批次的明细在批次行里
   *（getPayoutBatch / listPayoutLines），jsonb lines 只留给 #1307 之前
   * 调网关建的历史批次。
   */
  runPayout(operatorId: string, expected?: { fingerprint: string }): Promise<Payout>;
  /**
   * 打款预览（只读，给财务页的确认弹窗用）：这次 runPayout 会入批的
   * 行（金额、扣回额与随后的批次一致，每人另带「笔数」——本批将覆盖
   * 的 PAYABLE 入账条数，#3329）和有应付但没有银行账户的 Worker，外加
   * 这次入批内容的指纹（#3531）：确认弹窗提交时带回，runPayout 在锁内
   * 用同一份算法重算比对，对不上抛 PayoutPreviewChangedError。不拿
   * exclusive("payout") 锁：只是调用那一刻的快照，runPayout 自己在锁内
   * 重算，预览与实际建批之间隔了一次 Payout 时以锁内的为准（笔数同）。
   */
  previewPayout(): Promise<{
    lines: PayoutPreviewLine[];
    missingBankAccount: string[];
    fingerprint: string;
  }>;
  /** 已发生的 Payout 记录（时间、Operator）。新批次的 lines 为空。 */
  listPayouts(): Promise<Payout[]>;
  /**
   * 一个批次和它的批次行（行按行号排序）；批次不存在时 undefined。这是
   * 完整账号的唯一读取入口（#1720，ADR 0015）：只给财务批次明细页和
   * 付款文件 CSV 用，返回的行带完整账号（PayoutBatchLineForExport）。
   */
  getPayoutBatch(
    id: string,
  ): Promise<
    { payout: Payout; lines: PayoutBatchLineForExport[] } | undefined
  >;
  /**
   * 一个批次和它的批次行，账号只有掩码（#1760，ADR 0015）：行按行号
   * 排序，批次不存在时 undefined。给不需要完整账号的批次读法用（拿
   * 行 id 与状态），不去调 getPayoutBatch、不碰完整账号。
   */
  getPayoutBatchMasked(
    id: string,
  ): Promise<{ payout: Payout; lines: PayoutBatchLine[] } | undefined>;
  /** 全部批次行，按批次序号、行号排序。 */
  listPayoutLines(): Promise<PayoutBatchLine[]>;
  /**
   * 逐行登记转账结果（#1440，ADR 0015）：对 payoutId 这个批次里的一行
   * lineId 登记「已转账」（流水号选填）或「失败」（原因必填），返回登记
   * 记录加该行 Worker（审计条目的数据主体要用，#3281），操作人是
   * operatorId（命令层传会话用户；input 里夹带的
   * operatorId / payoutId 被参数覆盖）。行不属于这个批次或不存在抛
   * PayoutLineNotFoundError、已登记过抛 PayoutLineAlreadySettledError、
   * 内容不合法抛 PayoutResultInputError——都不写库，错误原样抛出，
   * HTTP 状态码映射留给路由。调用方是不是财务 Operator 由命令层把关
   *（ADR 0006），core 不重复判断角色。
   */
  recordPayoutLineResult(
    operatorId: string,
    payoutId: string,
    input: PayoutLineResultForm,
  ): Promise<PayoutLineResultWithWorker>;
  /**
   * 全批登记转账结果（#1440，ADR 0015）：对 payoutId 这个批次里仍是
   * 「待转账」的行统一登记「已转账」或「失败」（一个原因），返回登记数
   * 与跳过数（已登记过的行跳过、不报错），加本次实际登记的行
   * recordedLines（审计条目按它逐个 Worker 去重生成，#3281；只给
   * runAudited 的条目回调，不给客户端）。批次不存在抛
   * PayoutLineNotFoundError、内容不合法抛 PayoutResultInputError（一行
   * 都不写），错误原样抛出。操作人与逐行登记同一条规则。
   */
  recordPayoutBatchResult(
    operatorId: string,
    payoutId: string,
    input: PayoutBatchResultForm,
  ): Promise<PayoutBatchResultDetailed>;
  /**
   * 一个批次各行的转账结果登记（#1440，只读）：按写入顺序返回本批行的
   * 登记记录；批次不存在或 id 形状不合格时是空数组。查库固定两次
   * （批次一次、全部登记一次），不逐行查。
   */
  listPayoutLineResults(payoutId: string): Promise<PayoutLineResult[]>;
  /**
   * 发放 Additional Bonus（#161 / #1018）：平台自有资金（BONUS 账户）
   * 记一条 `BONUS → PAYABLE:<workerId>`（不带 jobId，ADR 0004 边界 2），
   * 现有 planPayout / executePayout 不改就会在下一次 Payout 一起打出，
   * 照现有规则被 Recovery 扣（#161 决定 3A）。目标必须是 Worker 账号
   *（否则 AdditionalBonusWorkerNotFoundError）；金额 0 < x ≤ 单笔上限、
   * 原因非空且不含控制字符（否则 AdditionalBonusInputError）；校验
   * 不过不写记录不记账。幂等键必填（#1282）：同一键重复发放抛
   * AdditionalBonusDuplicateError（数据库唯一索引兜底），不悄悄去重。
   * 调用方是不是财务 Operator 由命令层把关
   *（ADR 0006），core 不重复判断角色。
   */
  grantAdditionalBonus(
    operatorId: string,
    workerId: unknown,
    amount: unknown,
    reason: unknown,
    idempotencyKey: unknown,
  ): Promise<AdditionalBonus>;
}

/**
 * 用锁内（或预览）读到的数据算指纹（#3531）：每人实付金额 + 本批将覆盖
 * 的 PAYABLE 条目 id（uncoveredPayableEntryIds，与建批行同口径）。预览与
 * executePayout 都走这一个函数，指纹必然同算法同口径。
 */
function fingerprintOf(
  planLines: readonly PayoutPlanLine[],
  ledgerEntries: readonly LedgerEntry[],
  existingLines: readonly PayoutBatchLine[],
): string {
  const entryIds = uncoveredPayableEntryIds(
    planLines.map((line) => line.workerId),
    ledgerEntries,
    existingLines,
  );
  return payoutPreviewFingerprint(
    planLines.map((line) => ({
      workerId: line.workerId,
      amount: line.amount,
      entryIds: entryIds.get(line.workerId) ?? [],
    })),
  );
}

/**
 * 「之前 / 之后 Acceptance」以这次调用读到的余额快照为界，
 * 不比较账本条目的 at：时钟不动时 Acceptance 与 Payout 的时间戳相同。
 * 在 exclusive("payout") 锁里执行：读快照、判空、查银行账户、去重、
 * 建批记账是一整段，并发的下一次读到的已是这次记完账的余额。
 * expected 带预览指纹时（#3531），在写任何东西之前用锁内读到的数据重算
 * 指纹并比对：对不上抛 PayoutPreviewChangedError，批次、批次行、账本
 * 分录一条都不写。判空（NothingToPayError）保持在指纹核对之前——整批
 * 已被另一位 finance 打完时仍然报 nothingToPay。不传 expected 时行为
 * 与没有指纹核对时完全一样（seed 与老调用方不用改）。
 */
export async function executePayout(
  ctx: MarketplaceContext,
  operatorId: string,
  expected?: { fingerprint: string },
): Promise<Payout> {
  const { clock, repo } = ctx;
  const at = clock.now();
  // 每位 Worker 的应付、Recovery 扣回、实付都由 planPayout 算（打款页
  // 预览同一个函数，#375）。Recovery 只在这里扣，不在 Guarantee /
  // Acceptance 时动 PAYABLE:（ADR 0004 边界 3），也不延后支付 Job 价格。
  // 整表读账本：建批要按全平台账目算每位 Worker 的应付与扣回（ADR 0015）。
  const ledgerEntries = await repo.listLedgerEntries();
  const plan = planPayout(ledgerEntries);
  // 没有应付不落批次、不记账（#375）：判断在锁内，并发 / 重复提交的
  // 后到者读到已清零的余额走这里。先判空再去查银行账户和批次行。
  if (plan.lines.length === 0) {
    throw new NothingToPayError();
  }

  // 有没有银行账户只看这一次查出的列表，不对每个 Worker 单独查。
  // 建批要完整账号，走唯一解密入口（ADR 0015）；解密失败抛的是不带
  // 账号的固定文案，原样往上抛，这时还没有写任何东西。
  const [accounts, existingLines] = await Promise.all([
    repo.listWorkerBankAccountsForPayout(),
    repo.listPayoutLines(),
  ]);
  const { lines: planLines } = splitPayoutPlan(plan, accounts);
  // 应付的 Worker 都没有银行账户：同样没有可入批的行，应付留在 PAYABLE。
  if (planLines.length === 0) {
    throw new NothingToPayError();
  }

  // 预览指纹核对（#3531）：用锁内读到的账本、批次行重算，不复用调用方
  // 传进来的预览数据；对不上在 draftPayoutBatch / savePayoutWithLines
  // 之前抛，什么都不写。
  if (
    expected !== undefined &&
    fingerprintOf(planLines, ledgerEntries, existingLines) !==
      expected.fingerprint
  ) {
    throw new PayoutPreviewChangedError();
  }

  // 批次行与账本条目（先 `PAYABLE:<w>` → `RECOVERY:<w>` 的扣回，再
  // `PAYABLE:<w>` → `PAYOUT_PENDING:<w>` 的净额）由 savePayoutWithLines
  // 同一个事务写入：锁内不许先 appendLedgerEntry，否则会出现钱停在
  // PAYOUT_PENDING 却没有批次行（#1307 验收）。
  const draft = draftPayoutBatch({
    at,
    planLines,
    accounts,
    ledgerEntries,
    existingLines,
  });
  const { payout } = await repo.savePayoutWithLines(
    { at, operatorId },
    draft.lines,
    draft.entries,
  );
  return payout;
}

export function createPayoutCommands(ctx: MarketplaceContext): PayoutCommands {
  const { repo } = ctx;

  return {
    getLedger() {
      // 整表读账本：运营对账要核对全账本流水（ADR 0015）。
      return repo.listLedgerEntries();
    },

    runPayout(operatorId, expected) {
      if (operatorId === "") {
        return Promise.reject(new Error("operator id must not be empty"));
      }
      // 互斥由 Repository 的 exclusive 提供（fake 是进程内 promise 链，
      // PostgreSQL 是 advisory lock）：并发 / 跨进程的下一次等这一次
      // 建批记账完成后才读余额快照，读到 0 就抛 NothingToPayError、不落
      // 批次。去重（已覆盖的 PAYABLE 条目）与指纹核对（#3531）也在这把
      // 锁里算。
      return repo.exclusive("payout", () =>
        executePayout(ctx, operatorId, expected),
      );
    },

    async previewPayout() {
      // 与 executePayout 共用 planPayout 和 splitPayoutPlan：预览里能入批
      // 的 Worker、金额就是随后建批的（锁内重算，见接口注释）。
      // 银行账户读普通列表、不走解密入口：预览只需知道有没有账户，不读
      // 账号、不依赖密钥，按最小权限不解密（ADR 0015）。
      // 每人「笔数」（#3329）用 payableIncomeEntryCounts：只计收入分录，
      // 转账失败 / Recovery 冲回不计（POUT-006，否则失败一次笔数虚加）；
      // 建批行的 payableEntryIds 仍由 draftPayoutBatch 用
      // uncoveredPayableEntryIds（冲回要重新覆盖），笔数与它不再同口径。
      // 多读一次已有的批次行（与账本、账户并行的固定三次查询），不逐人查。
      // 账本这条是整表读：打款预览与建批共用 planPayout（ADR 0015）。
      const [ledgerEntries, accounts, existingLines] = await Promise.all([
        repo.listLedgerEntries(),
        repo.listWorkerBankAccounts(),
        repo.listPayoutLines(),
      ]);
      const split = splitPayoutPlan(planPayout(ledgerEntries), accounts);
      const entryCounts = payableIncomeEntryCounts(
        split.lines.map((line) => line.workerId),
        ledgerEntries,
        existingLines,
      );
      const lines: PayoutPreviewLine[] = split.lines.map((line) => ({
        ...line,
        entryCount: entryCounts.get(line.workerId) ?? 0,
      }));
      // 指纹（#3531）：与 executePayout 同一个函数、同一份数据，确认弹窗
      // 提交时带回，runPayout 在锁内重算比对。
      return {
        lines,
        missingBankAccount: split.missingBankAccount,
        fingerprint: fingerprintOf(split.lines, ledgerEntries, existingLines),
      };
    },

    listPayouts() {
      return repo.listPayouts();
    },

    getPayoutBatch(id) {
      return repo.getPayoutBatch(id);
    },

    getPayoutBatchMasked(id) {
      return repo.getPayoutBatchMasked(id);
    },

    listPayoutLines() {
      return repo.listPayoutLines();
    },

    recordPayoutLineResult(operatorId, payoutId, input) {
      // 批次与操作人以参数为准：字面量里后写的键覆盖 input 里夹带的同名
      // 键（类型上没有，运行时可能带上）。
      return recordPayoutResult(
        { repo, now: () => ctx.clock.now(), notifier: ctx.notifier },
        { ...input, payoutId, operatorId },
      );
    },

    recordPayoutBatchResult(operatorId, payoutId, input) {
      // 带明细（recordedLines）给路由的审计条目；客户端拿到的计数由路由裁。
      return recordPayoutBatchResultDetailed(
        { repo, now: () => ctx.clock.now(), notifier: ctx.notifier },
        { ...input, payoutId, operatorId },
      );
    },

    async listPayoutLineResults(payoutId) {
      // PostgresRepository.getPayoutBatchMasked 不检查 id 形状（含 NUL 的
      // 串 PG 会直接报错变 500）：形状不合格按「没有登记记录」处理，不查
      // 库（同 app/operator/payout-batch.server.ts 的处理）。拿行 id 与
      // 状态走掩码读法（#1760）：不为这条读法解密、不碰完整账号。
      if (!isPlausibleId(payoutId)) {
        return [];
      }
      const batch = await repo.getPayoutBatchMasked(payoutId);
      if (batch === undefined) {
        return [];
      }
      const lineIds = new Set(batch.lines.map((line) => line.id));
      const results = await repo.listPayoutLineResults();
      return results.filter((result) => lineIds.has(result.payoutLineId));
    },

    async grantAdditionalBonus(operatorId, workerId, amount, reason, idempotencyKey) {
      if (operatorId === "") {
        throw new Error("operator id must not be empty");
      }
      // 目标必须是 Worker 账号：形状先挡（isPlausibleUserId，含 NUL /
      // 斜杠 / 非 ASCII 近形 / 超长的串绝不能进仓库），再查库核对角色。
      // fake 的 recordAdditionalBonus 不查外键，PG 才会拒——core 先挡住，
      // 两个适配器只经这条校验过的路走，行为不再依赖各自的底层约束
      //（#1017 PR review 留下的事项）。先校验完全部输入再写库：任何
      // 一项不合格都不留部分副作用。
      if (!isPlausibleUserId(workerId)) {
        throw new AdditionalBonusWorkerNotFoundError(
          workerId,
          "invalid id shape",
        );
      }
      const target = await repo.getUser(workerId);
      if (target === undefined) {
        throw new AdditionalBonusWorkerNotFoundError(workerId, "not found");
      }
      if (target.role !== "worker") {
        throw new AdditionalBonusWorkerNotFoundError(
          workerId,
          `has role ${target.role}`,
        );
      }
      const cents = parseAdditionalBonusAmount(amount);
      const text = validateAdditionalBonusReason(reason);
      // 幂等键（#1282）：必填，形状在这里校验（其余输入同样先校验完再
      // 写库，任何一项不合格都不留部分副作用）。键冲突由 Repository 转
      // 成 AdditionalBonusDuplicateError 原样往上抛，不在这里吞。
      const key = parseAdditionalBonusIdempotencyKey(idempotencyKey);
      const { bonus } = await repo.recordAdditionalBonus({
        workerId,
        amount: cents,
        reason: text,
        operatorId,
        at: ctx.clock.now(),
        idempotencyKey: key,
      });
      return bonus;
    },
  };
}
