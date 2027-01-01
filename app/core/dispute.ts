import { MAX_REJECTION_REASON_LENGTH } from "./acceptance";
import { CONTROL_CHARS, parseStrictText } from "./text-fields";
import type { NewLedgerEntry } from "./ledger";
import type { Cents } from "./money";
import { workerPayableOnAcceptance } from "./payable";
import { isPlausibleId } from "./ids";
import {
  matchesAssignmentPrecondition,
  preconditionOf,
  publishDisputeToEach,
  recipientsFor,
} from "./marketplace/shared";
import { isPhotoUpload } from "./photo-limits";
import { MAX_CLAIM_DESCRIPTION_LENGTH } from "./warranty-claim";
import { putPhoto, type PhotoUpload } from "./marketplace/context";
import type {
  Assignment,
  AssignmentPrecondition,
  Clock,
  Job,
  LocalizedText,
  Notifier,
  PhotoStore,
  Repository,
} from "./ports";

/**
 * Dispute 裁决（#22，GLOSSARY「Dispute」）对账本影响的纯函数，以及
 * Dispute 记录的存储端口与内存实现（#423）：裁决分两步、两步都留痕——
 * 先「提交」，涉及资金的裁决由财务「确认」后才写账本（ADR 0006：账本
 * 归财务）；Rework 裁决（#548）立即生效、不动钱。命令接入（commandsFor）
 * 与页面在 #424 起，本票只有 core 与存储。#22 人工决定：Dispute 单独
 * 建表不往 assignments 加列；资金类裁决确认后 Assignment 仍停在
 * disputed、不写 acceptedAt，结案由 resolvedAt 表示；待确认的裁决
 * 不能修改，但可被另一位财务权限的 Operator 驳回（#2395，#433 决定 A
 * 的四眼原则）：驳回清空提交留痕、回到未裁决，被驳回的那次提交连同
 * 驳回动作写进只插入的留痕表。
 *
 * 拆分基数 = workerPayableOnAcceptance(Job 价格 + 已批准 Variation)，
 * 不含 Service Fee。已批准 Variation 的补付在批准时记入
 * SECURED:<jobId>（#528 的 approveVariation，见 payable.ts），所以
 * 拆分基数与 SECURED 实际余额一致。
 */

/** 四种裁决：全付 Worker / 全退 Requester / 按比例拆分 / 要求 Rework。 */
export type DisputeVerdictKind =
  | "payWorker"
  | "refundRequester"
  | "split"
  | "rework";

/** 会产生账本分录的前三种裁决（Rework 不动钱）。 */
export type MoneyVerdictKind =
  | "payWorker"
  | "refundRequester"
  | "split";

/**
 * Dispute 的两种来路（#2559）：rejection 是验收打回的 Dispute（本文件
 * 其余命令走的都是它），noShow 是 Worker 对 No-show 判定的误判申诉
 *（GLOSSARY「No-show」：实际到场但未能 Check-in）。存储上共用 disputes
 * 表的同一行（assignment_id 还是主键），kind 列区分。
 */
export type DisputeKind = "rejection" | "noShow";

/**
 * No-show 申诉的两种裁定（#2559）：误判成立（撤销该次 Reliability 扣分，
 * 撤销由 #2561 接上）与不成立。**不要并进 DisputeVerdictKind**——没有
 * 穷尽检查，并进去后运营裁定表单、settlement switch、Requester 状态
 * 文案会在运行时悄悄走错分支而编译不报错。
 */
export type NoShowVerdictKind = "noShowOverturned" | "noShowUpheld";

const NO_SHOW_VERDICT_KINDS: readonly string[] = [
  "noShowOverturned",
  "noShowUpheld",
];

/** 收窄：值是两种 No-show 裁定之一（disputes 行 kind = noShow 时的 verdict）。 */
export function isNoShowVerdictKind(
  value: unknown,
): value is NoShowVerdictKind {
  return NO_SHOW_VERDICT_KINDS.includes(value as string);
}

const REJECTION_VERDICT_KINDS: readonly string[] = [
  "payWorker",
  "refundRequester",
  "split",
  "rework",
];

/** 收窄：值是四种资金 / Rework 裁定之一（disputes 行 kind = rejection 时的 verdict）。 */
export function isDisputeVerdictKind(
  value: unknown,
): value is DisputeVerdictKind {
  return REJECTION_VERDICT_KINDS.includes(value as string);
}

/**
 * 一条 No-show 裁定的审计事件（#2559，只插入；对齐 PG 的
 * no_show_verdict_events）：与裁定写入在同一个事务里落库，No-show 不动
 * 钱、不走四眼，但撤销扣分（#2561）要以这份记录为准。
 */
export interface NoShowVerdictEvent {
  assignmentId: string;
  verdictKind: NoShowVerdictKind;
  /** 裁定的 Operator。 */
  operatorId: string;
  at: Date;
}

/**
 * 裁决输入不合法：workerBps 缺失、非整数或不在 1–9999；资金类裁决的
 * Bad-faith 理由（parseBadFaithReason）与驳回原因（parseVerdictRejectionReason）
 * 非法时同样抛它。
 */
export class DisputeVerdictError extends Error {
  constructor(reason: string) {
    super(`invalid dispute verdict: ${reason}`);
    this.name = "DisputeVerdictError";
  }
}

/** workerBps 的合法区间（基点）：1–9999 的整数，含两端。 */
const MIN_WORKER_BPS = 1;
const MAX_WORKER_BPS = 9_999;

/**
 * 解析并校验拆分裁决的 Worker 份额（外部输入）：必须是 1–9999 的整数
 * （基点）。0 与 10000 不是拆分，要求改用全退 / 全付；小数、负数、
 * NaN、Infinity、超大数、字符串等其他类型一律抛 DisputeVerdictError。
 */
export function parseWorkerBps(input: unknown): number {
  if (typeof input !== "number" || !Number.isInteger(input)) {
    throw new DisputeVerdictError(
      "workerBps must be an integer between 1 and 9999",
    );
  }
  if (input < MIN_WORKER_BPS || input > MAX_WORKER_BPS) {
    throw new DisputeVerdictError(
      "workerBps must be an integer between 1 and 9999; use refundRequester for 0 or payWorker for 10000",
    );
  }
  return input;
}

/** disputeSettlementEntries 的输入。`at` 为分录时刻，由调用方（落库的命令）传入。 */
export interface DisputeSettlementInput {
  kind: DisputeVerdictKind;
  /** 拆分比例（基点）；只有 kind === "split" 时必需，其余裁决忽略。 */
  workerBps?: unknown;
  job: Job;
  assignment: Assignment;
  at: Date;
}

/**
 * 把四种裁决翻译成待写的账本分录（纯函数，不落库）：
 * - 全付 Worker：SECURED:<jobId> → PAYABLE:<workerId>，金额 = 基数；
 * - 全退 Requester：SECURED:<jobId> → REQUESTER:<requesterId>，金额 =
 *   基数。Service Fee 留在 FEE 不退、也不产生任何 FEE 分录（#22 人的
 *   决定 1A；ADR 0004 边界 1：Grab 之后 Service Fee 一律不退）；
 * - 拆分：Worker 份额 = floor(基数 × workerBps / 10000)，向下取整到分，
 *   余数归 Requester，两条合计等于基数；
 * - Rework：不动钱，返回空数组。
 *
 * 金额为 0 的分录不输出：基数很小、向下取整让 Worker 份额为 0 时，
 * 只输出给 Requester 的那一条。每条分录都带 jobId，memo 标明裁决类型。
 */
export function disputeSettlementEntries(
  input: DisputeSettlementInput,
): NewLedgerEntry[] {
  const { kind, job, assignment, at } = input;
  const base = workerPayableOnAcceptance(job.price, assignment.variations);
  const entries: NewLedgerEntry[] = [];
  const push = (to: string, amount: Cents, memo: string): void => {
    if (amount === 0) {
      return;
    }
    entries.push({ at, from: `SECURED:${job.id}`, to, amount, jobId: job.id, memo });
  };
  switch (kind) {
    case "payWorker":
      push(`PAYABLE:${assignment.workerId}`, base, "Dispute: Pay Worker");
      break;
    case "refundRequester":
      push(
        `REQUESTER:${assignment.requesterId}`,
        base,
        "Dispute: Refund Requester",
      );
      break;
    case "split": {
      const workerBps = parseWorkerBps(input.workerBps);
      const scaled = base * workerBps;
      if (!Number.isSafeInteger(scaled)) {
        throw new DisputeVerdictError(
          `base ${base} × workerBps ${workerBps} is not a safe integer; refusing to round an inexact split`,
        );
      }
      const workerShare = Math.floor(scaled / 10_000);
      push(
        `PAYABLE:${assignment.workerId}`,
        workerShare,
        "Dispute: Split Worker Share",
      );
      push(
        `REQUESTER:${assignment.requesterId}`,
        base - workerShare,
        "Dispute: Split Requester Share",
      );
      break;
    }
    case "rework":
      return [];
    default:
      throw new DisputeVerdictError(`unknown verdict kind: ${String(kind)}`);
  }
  return entries;
}

/** 一条 Dispute 记录（#423，GLOSSARY「Dispute」）：每个 Assignment 至多一条，以 assignmentId 为主键。 */
export interface DisputeRecord {
  assignmentId: string;
  jobId: string;
  /**
   * Dispute 的来路（#2559）：只在 noShow 行带这个键，缺省即 rejection——
   * 既有「原样读回」的契约与测试字面量都不用改。
   */
  kind?: DisputeKind;
  /** 发起人（可空：ensure 惰性建出的空记录还没有发起人，填写命令在后续票）。 */
  raisedBy?: string;
  /** Requester 的说明（原文 + 原文语言）；填写命令在后续票。 */
  statement?: LocalizedText;
  /** 说明所附照片的 refs；填写命令在后续票。 */
  photoRefs: string[];
  /** Rework 指令的下达人与时刻（#548，#22 决定 2A：立即生效、不动钱）。 */
  reworkOrderedBy?: string;
  reworkOrderedAt?: Date;
  /** Requester 交 Operator 终裁的下达人与时刻（#1349）：escalatedBy 是实际操作的用户。 */
  escalatedBy?: string;
  escalatedAt?: Date;
  /** 已提交的裁决（#22 人工决定 2A：general 和 finance 都能提交）；未提交时 undefined。 */
  verdictKind?: DisputeVerdictKind;
  /**
   * No-show 申诉的裁定（#2559，kind = noShow 时用这个字段，不用
   * verdictKind）；未裁定时 undefined。
   */
  noShowVerdict?: NoShowVerdictKind;
  /** 拆分比例（基点）；只有 verdictKind === "split" 时有值。 */
  workerBps?: number;
  submittedBy?: string;
  submittedAt?: Date;
  /** 财务确认（#22 人工决定 2A：只有 finance 能确认）；未确认时 undefined。 */
  confirmedBy?: string;
  confirmedAt?: Date;
  /** 结案时刻：资金类裁决 = 财务确认时刻（Assignment 仍停在 disputed）。 */
  resolvedAt?: Date;
}

/** 已提交、待财务确认的裁决：一次写入 verdict_kind 与提交留痕。 */
export interface DisputeVerdictSubmission {
  verdictKind: DisputeVerdictKind;
  /** 拆分比例（基点）；只有 verdictKind === "split" 时提供。 */
  workerBps?: number;
  submittedBy: string;
  submittedAt: Date;
}

/**
 * 财务确认的留痕：confirmedAt 与 resolvedAt 同一时刻（确认即结案）。
 * expectedSubmittedAt（#2395）：确认按「读到的那次提交」记账——命令层
 * 读记录、算分录与存储层写确认之间有时间窗，窗里裁决可以被另一位财务
 * 驳回并重新提交，expectedSubmittedAt 与库里的 submitted_at 不相等时
 * 条件 UPDATE 得 0 行、整体不写（防 ABA，同 Assignment 的打回次数）。
 */
export interface DisputeVerdictConfirmation {
  confirmedBy: string;
  confirmedAt: Date;
  resolvedAt: Date;
  expectedSubmittedAt: Date;
}

/**
 * 被驳回的那次裁决提交连同驳回动作的留痕（#2395，#433 决定只存不显
 * 示、#3645 起运营证据页按单读）：驳回清空 disputes 表上的 submit 四
 * 列，这份留痕是那次提交唯一的去处。一个 Dispute 可以反复「驳回 →
 * 重新提交 → 再驳回」，表只插入、不更新不删除，没有独立 id，以
 * assignmentId + seq 标识。
 */
export interface DisputeVerdictRejection {
  assignmentId: string;
  /** 被驳回的那次提交：裁决种类与拆分比例原样照抄。 */
  verdictKind: DisputeVerdictKind;
  /** 只有 verdictKind === "split" 时有值。 */
  workerBps?: number;
  submittedBy: string;
  submittedAt: Date;
  /** 驳回的另一位财务权限 Operator 与驳回时刻。 */
  rejectedBy: string;
  rejectedAt: Date;
  /**
   * 驳回原因（#3813）：trim 后的原文，最多 MAX_REJECTION_REASON_LENGTH
   * 字。没有原因的留痕不带这个键——加列之前的旧留痕，以及页面入口接上
   * （#3814）之前不带原因的驳回。
   */
  reason?: string;
}

/** Rework 指令的留痕（#548）：立即生效，不写裁决、不动账本。 */
export interface DisputeReworkOrder {
  reworkOrderedBy: string;
  reworkOrderedAt: Date;
}

/** 交终裁（escalate）的留痕（#1349）：只补写，同一个 Dispute 至多一次。 */
export interface DisputeEscalation {
  /** 实际操作的用户；以 Organization 名义操作时是 Member 的 user id（ADR 0007）。 */
  escalatedBy: string;
  escalatedAt: Date;
}

/**
 * recordRaise 的写入字段（#657）：jobId 只在没有记录、需要新建时用
 *（disputes 表的 job_id NOT NULL，门面从 Assignment 读出后传入——指引
 * 里的三字段签名少了它，新建分支无从取值，见票上的 decided 评论）；
 * 已有记录时只补写其余三个字段。
 */
export interface DisputeRaiseFields {
  jobId: string;
  raisedBy: string;
  statement: LocalizedText;
  photoRefs: string[];
}

/**
 * Dispute 败诉事件（#437，GLOSSARY「Reliability」）：裁决全退 Requester
 * 确认时给 Worker 记一条，扣分权重由 #19 的 Reliability 计算读取。
 * Dispute 没有独立 id，以 assignmentId 标识（disputes 表主键）。
 */
export interface DisputeLossEvent {
  workerId: string;
  assignmentId: string;
  at: Date;
}

/** Bad-faith Flag 的一次动作：flag = 打标记，revoke = 撤销。 */
export type BadFaithFlagAction = "flag" | "revoke";

/**
 * Bad-faith Flag 事件（#438 拆 1/3，GLOSSARY「Bad-faith Flag」）：打和撤
 * 各一条的审计记录，只插入不回改。Requester 当前是否被标记看他最后的
 * 一条事件（flag = 标记中；最后一条是 revoke 或没有事件 = 未标记），不
 * 另存状态列。requesterId 是打标记时那单 Assignment 的 requesterId——
 * Organization 名下的单就是 orgId（ADR 0007；#438 decided：#439 要按 Job
 * 的 requesterId 判断）。assignmentId 是打标记时的来源 Assignment
 * （Dispute 所在的单），撤销不针对某一单、为 null。理由只给 Operator
 * 看，不下发给 Worker（#439 只做中性提示）。
 */
export interface BadFaithFlagEvent {
  /** 事件序号：存储分配，同一 Requester 的事件按发生顺序递增。 */
  seq: number;
  requesterId: string;
  action: BadFaithFlagAction;
  assignmentId: string | null;
  operatorId: string;
  reason: string;
  at: Date;
}

/**
 * 裁决提交时一并写下的标记：调用方只给对象与理由；assignmentId、
 * operatorId、at 取裁决提交的同一组值，由存储填——事件与它所依据的那次
 * 裁决对不上（别的单、别的操作人、别的时刻）在类型上就写不出来。
 */
export interface BadFaithFlagFields {
  requesterId: string;
  reason: string;
}

/**
 * 撤销要写的事件（#438 拆 1/3）：对象、操作人、理由与时刻。撤销不针对
 * 某一单，没有 assignmentId（事件里为 null）。
 */
export interface BadFaithFlagRevocation {
  requesterId: string;
  operatorId: string;
  reason: string;
  at: Date;
}

/**
 * 校验 Bad-faith 标记 / 撤销的理由（外部输入；GLOSSARY「Bad-faith
 * Flag」：打标记须写明理由）：非空、不超过 500 字符、不含 C0 控制字符与
 * DEL 的单行文本，失败抛 DisputeVerdictError（本模块的输入不合法只有这
 * 一种错）。表单层（#2175 的 parseBadFaithReasonField）先走
 * parseStrictText：trim、拒 TAB / LF / CR 等控制字符，所以到得了这里的
 * 值已 trimmed、没有可剥的空白；本函数仍是唯一规则源（防御性的同一
 * 规则再挡一遍），不 trim、不做 CRLF 规范化——理由是审计记录，照提交
 * 的原文保存。core 不能 import app/form-text.ts，依赖方向见
 * invisible-chars.ts；NUL 进 PostgreSQL 的 text 会直接抛错。长度上限
 * 与打回理由共用同一常量。
 */
export function parseBadFaithReason(input: unknown): string {
  if (typeof input !== "string") {
    throw new DisputeVerdictError("bad-faith reason must be a string");
  }
  if (input.trim().length === 0) {
    throw new DisputeVerdictError(
      "bad-faith reason must not be empty or blank",
    );
  }
  if (input.length > MAX_REJECTION_REASON_LENGTH) {
    throw new DisputeVerdictError(
      `bad-faith reason must not exceed ${MAX_REJECTION_REASON_LENGTH} characters`,
    );
  }
  if (/[\u0000-\u001f\u007f]/.test(input)) {
    throw new DisputeVerdictError(
      "bad-faith reason must not contain control characters",
    );
  }
  return input;
}

/**
 * 校验驳回资金类裁决的原因（#3813，#3673 决定 A）：本片原因可选，只有
 * undefined（不传）算没填、返回 undefined（存 NULL，旧行为）；其余非字符
 * 串、含控制字符、trim 后为空或超过 MAX_REJECTION_REASON_LENGTH 都抛
 * DisputeVerdictError；合法时返回 trim 后的入库值。单行文本，判定复用
 * parseStrictText，规则与 parsePayoutFailureReason 相同，只是抛的错误
 * 类型不同。C0 控制字符与 DEL 在 trim 之前的原串上挡（parseStrictText
 * 先 trim 再查，`"看错金额\n"` 会被 trim 放行；NUL 进 PostgreSQL 的 text
 * 会直接抛错），错误信息是固定文案、不带原文。
 */
function parseVerdictRejectionReason(input: unknown): string | undefined {
  if (input === undefined) return undefined;
  if (typeof input !== "string") {
    throw new DisputeVerdictError("verdict rejection reason must be a string");
  }
  if (CONTROL_CHARS.test(input)) {
    throw new DisputeVerdictError(
      "verdict rejection reason must not contain control characters",
    );
  }
  const parsed = parseStrictText(input, MAX_REJECTION_REASON_LENGTH);
  if ("error" in parsed) {
    switch (parsed.error) {
      case "required":
        throw new DisputeVerdictError(
          "verdict rejection reason must not be empty or blank",
        );
      case "invalidCharacters":
        throw new DisputeVerdictError(
          "verdict rejection reason must not contain invisible or invalid characters",
        );
      case "tooLong":
        throw new DisputeVerdictError(
          `verdict rejection reason must not exceed ${MAX_REJECTION_REASON_LENGTH} characters`,
        );
    }
  }
  return parsed.text;
}

/** 同一 Assignment 已有 Dispute 记录：每个 Assignment 至多一条（GLOSSARY）。 */
export class DisputeAlreadyExistsError extends Error {
  constructor(assignmentId: string) {
    super(`assignment ${assignmentId} already has a dispute record`);
    this.name = "DisputeAlreadyExistsError";
  }
}

/** Dispute 记录当前状态不允许这次操作（含裁决终局、Assignment 不是 disputed）。 */
export class DisputeStateError extends Error {
  constructor(assignmentId: string, reason: string) {
    super(`dispute on assignment ${assignmentId} does not allow this operation: ${reason}`);
    this.name = "DisputeStateError";
  }
}

/**
 * 四眼原则（#1512，#1608）：资金类裁决的确认人就是提交人本人。推翻了
 * #22 决定 2A 里「同一个 finance 可以先提交再确认」；Rework 不走确认，
 * 不会抛这个错。不复用 DisputeStateError：路由要按 error.name 把它和
 * 「状态不允许」分开映射。消息里不带 operatorId——id 形状不合法时也
 * 不把它写进可能进日志的消息（同 BadFaithFlagStateError）；只带
 * assignmentId，能走到这里说明记录读得到、id 是合法形状。
 */
export class DisputeSelfConfirmationError extends Error {
  constructor(assignmentId: string) {
    super(
      `dispute on assignment ${assignmentId}: the verdict cannot be confirmed by the operator who submitted it`,
    );
    this.name = "DisputeSelfConfirmationError";
  }
}

/**
 * Requester 当前不在 Bad-faith 标记状态，撤销不了（#438 拆 1/3）：从未
 * 标记、已撤销过，含并发下同时撤销时输的那一次。不复用 DisputeStateError：
 * 它的消息以 Assignment 为主体，撤销的对象是 Requester。消息里不带
 * requesterId——id 形状不合法（控制字符、NUL）也归到这个错，不把它写进
 * 可能进日志的消息；调用方自己知道传的是哪个 id。
 */
export class BadFaithFlagStateError extends Error {
  constructor() {
    super("requester is not currently flagged as bad faith");
    this.name = "BadFaithFlagStateError";
  }
}

/**
 * Assignment 不存在或该用户不是本单 Requester。两种情况故意用同一个
 * 错误：不向调用方暴露 id 是否存在（写法同 WarrantyClaimAccessError，
 * #803 审查）。
 */
export class DisputeAccessError extends Error {
  constructor(assignmentId: string) {
    super(`dispute: assignment ${assignmentId} not available for this user`);
    this.name = "DisputeAccessError";
  }
}

/**
 * Dispute 说明最多能附的照片张数（#657，#427 decided）：0–5 张，比打回 /
 * 完工证据的 MAX_PHOTOS（10）收紧——Dispute 的说明以文字为主，照片是
 * 辅证。恶意输入一次传一大串照片会全部真实上传、占用存储，超限直接抛。
 */
export const MAX_DISPUTE_PHOTOS = 5;

/**
 * No-show 申诉期限（#2671）：判定（Assignment 的 noShowAt）起 7×24 小时
 * 内可申诉，过期后 openNoShowAppeal 拒绝、入口隐藏。路由层（Worker 任务
 * 详情）复用这个常量决定是否显示申诉表单，不在页面重复写 7。
 */
export const NO_SHOW_APPEAL_WINDOW_MS = 7 * 24 * 3600_000;

/**
 * Dispute 说明里照旧拒绝的控制字符：TAB 与其余 C0（NUL、VT、FF 等）、
 * DEL。只放行 LF（\n）——换行是说明的正常写法（#1328 用户已决定）。
 * 表单层（app/worker/dispute-form.ts）的判定必须与这里一致。
 */
const DISPUTE_STATEMENT_CONTROL_CHARS = /[\u0000-\u0009\u000b-\u001f\u007f]/;

/**
 * 校验 Worker 发起 Dispute 时写的说明（外部输入，#657；换行规则见
 * #1328 / #1374）：LocalizedText，结构与 validateClaimDescription 相同
 *（text 非空、不超过 MAX_CLAIM_DESCRIPTION_LENGTH、无控制字符与孤立
 * 代理项，lang 是不含控制字符的非空字符串），但说明可以分行写。与
 * Warranty Claim 描述的规则只有两处不同，两边不要合并成一个函数：
 * - 先把 CRLF 和单独的 CR 归一成 LF、再判长度（写法同 validateChatBody）。
 *   浏览器提交 textarea 时换行一律是 CRLF，不归一的话每个换行多占一个
 *   码元，正好 500 字的说明会被判超长；归一后的值就是入库值。
 * - 控制字符只拒 TAB 与其余 C0、DEL，LF 放行；只有空白和换行按空处理。
 * 失败抛普通 Error（与 validateClaimDescription 一致），调用方在抛错前
 * 不得产生任何副作用（不上传照片、不推进 Assignment、不写记录）。
 */
export function validateDisputeStatement(input: unknown): LocalizedText {
  if (typeof input !== "object" || input === null) {
    throw new Error("dispute statement must be an object");
  }
  const { text: raw, lang } = input as { text?: unknown; lang?: unknown };
  if (typeof raw !== "string") {
    throw new Error("dispute statement text must be a string");
  }
  const text = raw.replace(/\r\n?/g, "\n");
  if (text.length === 0 || text.trim().length === 0) {
    throw new Error("dispute statement must not be empty or blank");
  }
  if (text.length > MAX_CLAIM_DESCRIPTION_LENGTH) {
    throw new Error(
      `dispute statement must not exceed ${MAX_CLAIM_DESCRIPTION_LENGTH} characters`,
    );
  }
  // NUL 必须挡掉：PostgreSQL 的 text 和 jsonb 都不接受 NUL。
  if (DISPUTE_STATEMENT_CONTROL_CHARS.test(text)) {
    throw new Error("dispute statement must not contain control characters");
  }
  // 孤立代理项不是合法字符：JSON 序列化会产出非法 UTF-8，pg 会拒。
  // for...of 按码点迭代，配对的代理项得到完整码点，不会误伤 emoji。
  for (const ch of text) {
    const code = ch.codePointAt(0);
    if (code !== undefined && code >= 0xd800 && code <= 0xdfff) {
      throw new Error("dispute statement must not contain lone surrogates");
    }
  }
  if (
    typeof lang !== "string" ||
    lang.length === 0 ||
    /[\u0000-\u001f\u007f]/.test(lang)
  ) {
    throw new Error(
      "dispute statement lang must be a non-empty string without control characters",
    );
  }
  return { text, lang };
}

/**
 * 校验 Worker 发起 Dispute 的输入（外部输入，#657）：`{ statement, photos? }`。
 * `statement` 走 validateDisputeStatement（可以分行写，#1328；长度上限与
 * Warranty Claim 描述同一档）；`photos` 缺省为 []，必须是数组、不超过
 * MAX_DISPUTE_PHOTOS 张，且每个元素在任何 put 之前先检查形状（对齐
 * PhotoUpload：Uint8Array、string，或 data 是 Uint8Array 的对象——元素
 * 形状不对会让 photos.put 中途失败，前几张已上传、留下没有记录引用的
 * 孤儿照片）。失败抛普通 Error（与 validateRejection 一致），调用方在
 * 抛错前不得产生任何副作用（不上传照片、不推进 Assignment、不写记录）。
 * 反斜杠、`//` 开头、全角近形字符是合法正文，照原文保存、渲染时转义。
 */
export function validateDisputeRaiseInput(input: unknown): {
  statement: LocalizedText;
  photos: PhotoUpload[];
} {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    throw new Error("dispute raise input must be an object");
  }
  const { statement, photos } = input as {
    statement?: unknown;
    photos?: unknown;
  };
  const parsedStatement = validateDisputeStatement(statement);
  return { statement: parsedStatement, photos: parseDisputePhotos(photos) };
}

function parseDisputePhotos(photos: unknown): PhotoUpload[] {
  if (photos === undefined) {
    return [];
  }
  if (!Array.isArray(photos)) {
    throw new Error("dispute photos must be an array");
  }
  if (photos.length > MAX_DISPUTE_PHOTOS) {
    throw new Error(
      `dispute photos must not exceed ${MAX_DISPUTE_PHOTOS} photos`,
    );
  }
  if (!photos.every(isPhotoUpload)) {
    throw new Error("dispute photos must contain only photo payloads");
  }
  return photos;
}

/** listPendingAcceptancePage 每页条数上限（页大小来自 URL，必须有上限）。 */
export const MAX_PENDING_DISPUTES_PAGE_LIMIT = 200;

/** listPendingAcceptancePage 的一行：待处理的 Assignment 与（可能没有的）Dispute 记录。 */
export interface PendingAcceptanceDisputePageEntry {
  assignment: Assignment;
  /** 记录不存在（第二次打回自动进 disputed、还没人建记录）时不放键。 */
  record?: DisputeRecord;
}

/** listPendingAcceptancePage 的返回：本页行与全部待处理行数。 */
export interface PendingAcceptanceDisputePage {
  entries: PendingAcceptanceDisputePageEntry[];
  /** 全部待处理行数（不是本页行数）：分页控件用它算总页数。 */
  total: number;
}

/**
 * 校验 listPendingAcceptancePage 的分页参数（写法照
 * assertOperatorJobsPageQuery）：limit 必须是 0 到
 * MAX_PENDING_DISPUTES_PAGE_LIMIT 的整数（0 只取 total 不取行），offset
 * 必须是不小于 0 的整数，否则抛 RangeError。两个实现开头都调用它，
 * 非法参数在碰存储之前就被挡下。
 */
export function assertPendingAcceptanceDisputePageQuery(opts: {
  limit: number;
  offset: number;
}): void {
  if (
    !Number.isInteger(opts.limit) ||
    opts.limit < 0 ||
    opts.limit > MAX_PENDING_DISPUTES_PAGE_LIMIT
  ) {
    throw new RangeError(
      `listPendingAcceptancePage 的 limit 必须是 0 到 ${MAX_PENDING_DISPUTES_PAGE_LIMIT} 的整数`,
    );
  }
  if (!Number.isInteger(opts.offset) || opts.offset < 0) {
    throw new RangeError(
      "listPendingAcceptancePage 的 offset 必须是不小于 0 的整数",
    );
  }
}

/**
 * 单条 Assignment 是否是待处理的 Acceptance Dispute（#3626：判定从
 * app/operator/disputes.ts 的 isPending 搬来成为纯函数，存储的
 * listPendingAcceptancePage 与列表拼装共用同一份口径）。三类：
 * 一是 disputed 且未结案——没有 Dispute 记录，或记录的 resolvedAt 为
 * 空（资金类裁决经财务确认后 Assignment 仍停在 disputed、只有
 * resolvedAt 有值，已结案，不列）。
 * 二是有 Rework 裁决还没结案——记录的 reworkOrderedAt 有值，resolvedAt
 * 与 Assignment 的 acceptedAt 都为空，状态不是 withdrawn（返工后可能停
 * 在 rejected 等再提交、evidenceSubmitted 等验收、escalate 后回到
 * disputed）。
 * 三是未裁定的 No-show 申诉（#2620）——记录 kind = noShow 且
 * noShowVerdict 为空。判定 No-show 后 Assignment 已是 withdrawn（D1），
 * 不能按「withdrawn 不列」挡掉；裁过（verdict 有值）即结案不列。
 * 每个 Assignment 至多一条记录：disputed 且带 reworkOrderedAt（escalate
 * 回来的）两条都命中也只算一行。
 */
export function isPendingAcceptanceDispute(
  assignment: Pick<Assignment, "status" | "acceptedAt">,
  record: DisputeRecord | undefined,
): boolean {
  // No-show 申诉只看裁定（#2620）：状态不用管——判定 No-show 后
  // Assignment 已 withdrawn（D1），裁过即结案。
  if (record?.kind === "noShow") {
    return record.noShowVerdict === undefined;
  }
  if (assignment.status === "disputed") {
    return record === undefined || record.resolvedAt === undefined;
  }
  return (
    record !== undefined &&
    record.reworkOrderedAt !== undefined &&
    record.resolvedAt === undefined &&
    assignment.acceptedAt === undefined &&
    assignment.status !== "withdrawn"
  );
}

/**
 * Dispute 记录存储端口：内存 fake 给测试，PostgreSQL 适配器在 app/db/。
 * 裁决提交与确认只比「裁决 / 确认」的单向状态位：confirmed_at 一旦
 * 写入不再清空，同一状态不会出现两次，只比状态值就足以防并发覆盖
 * （同 WarrantyClaimUpdate 的理由，不需要 Assignment 那样的辅助计数）。
 * 例外是驳回（#2395）：确认前 verdict_kind 等 submit 留痕可被另一位
 * 财务驳回清空、之后同一列可以再写一次，所以驳回与确认都按「读到的
 * 那次提交」做条件（submitted_at 相等），读和写之间被驳回并重新提交
 * 的旧快照写不进去（防 ABA）。Rework 不是单列条件更新而是原子操作（#785）：
 * 同一个事务里锁 Assignment、写留痕、按前置条件把 Assignment 转到
 * rejected——确认侧同样在同一事务里锁 Assignment 并要求仍是
 * disputed，谁先拿到锁谁生效，后到的一方失败、什么都不写。
 */
export interface DisputeStore {
  get(assignmentId: string): Promise<DisputeRecord | undefined>;
  /** 新建记录；同一 Assignment 已有记录时抛 DisputeAlreadyExistsError（并发下由唯一约束保证）。 */
  create(record: DisputeRecord): Promise<DisputeRecord>;
  /** 全部记录，按插入顺序返回。 */
  listAll(): Promise<DisputeRecord[]>;
  /**
   * 当月候选范围的窄读（#3620，Bonus 候选）：裁决为全退 Requester
   *（verdictKind = refundRequester）且财务确认时刻落在半开区间
   * [from, to) 的记录，按 seq（插入顺序）排。未确认的、区间外的、其他
   * 裁决（split、noShow 裁定）都不返回——口径与 bonus-candidates.ts
   * 条件 4 的 Acceptance 一半一致（monthKeyOf 按 NZ 本地日，与
   * [NZ 月首, 下月 NZ 月首) 等价）。一次调用一次查询，不随 Dispute
   * 总数增长，Bonus 候选页用它替代 listAll。
   */
  listFinanceConfirmedRefundsBetween(
    from: Date,
    to: Date,
  ): Promise<DisputeRecord[]>;
  /**
   * 按待处理口径分页取 Acceptance Dispute 行（#3626）：口径与
   * isPendingAcceptanceDispute 完全一致（disputed 未结案、Rework 未结案、
   * 未裁定的 No-show 申诉三类），按 Assignment 的 seq（写入顺序）升序，
   * 只在数据库里过滤与切页——查库次数固定（PG 至多两条：count + 本页），
   * 不随 Assignment / Dispute 总数增长。limit = 0 只返回 total 不取行；
   * 非法参数先过 assertPendingAcceptanceDisputePageQuery，不碰存储。
   * #3627 把它和质保行拼成运营 Dispute 列表的分页列表。
   */
  listPendingAcceptancePage(params: {
    limit: number;
    offset: number;
  }): Promise<PendingAcceptanceDisputePage>;
  /**
   * Rework 下达后到期的候选（#2396）：rework_ordered_at 已设且
   * <= cutoff、还没提交裁决（verdict_kind 为空）且未确认（confirmed_at
   * 为空）的记录。advanceToNow 的自动退回用它一次查出候选，查库次数
   * 不随返工中的单子数增长；按插入顺序返回。
   */
  listReworkExpiring(cutoff: Date): Promise<DisputeRecord[]>;
  /**
   * 按 photoRefs 里的一个 ref 查记录（#658：/photos/:ref 的 Dispute
   * 授权分支）：完整相等才算命中（不是子串匹配），命中返回副本，
   * 没有（含 ref 是别的 ref 的前缀）返回 undefined。
   */
  findByPhotoRef(ref: string): Promise<DisputeRecord | undefined>;
  /**
   * Worker 发起 Dispute 时补写说明与照片（#657）：没有记录就新建
   *（fields.jobId 只在这时用），有就补写 raisedBy、statement、
   * photoRefs，返回写后的记录。不做条件更新——命令层先经
   * marketplace.raiseDispute 把 Assignment 推进 disputed（每个
   * Assignment 至多一次），写入只会到达一次；id 形状不合法（含 NUL）
   * 抛 DisputeStateError，不碰存储。
   */
  recordRaise(
    assignmentId: string,
    fields: DisputeRaiseFields,
  ): Promise<DisputeRecord>;
  /**
   * 提交裁决：只有该 Assignment 的记录 verdict_kind 还是空时才写入
   * submission 并返回新值；已提交过（终局）或记录不存在时返回 undefined。
   *
   * 可选 flag（#438 拆 1/3：资金类裁决给本单 Requester 打 Bad-faith
   * 标记）与裁决提交在同一步里写入，assignmentId、operatorId、at 取
   * submission 的同一组值；提交没成功（返回 undefined）时什么都不写。
   * 是否带标记由门面决定，存储层不判断裁决种类。
   */
  submitVerdict(
    assignmentId: string,
    submission: DisputeVerdictSubmission,
    flag?: BadFaithFlagFields,
  ): Promise<DisputeRecord | undefined>;
  /**
   * 下 Rework 指令（#548，#785 改原子）：一个原子写入里按顺序做三件事——
   * 锁住该 Assignment（PostgreSQL 为 FOR UPDATE，内存实现为按 id 互斥）、
   * 只有记录 rework_ordered_at 为空**且**没提交过任何裁决（verdict_kind
   * 为空）时写入留痕、按 expected（AssignmentPrecondition，语义同
   * preconditionOf 快照条件）把 Assignment 从 disputed 转到 rejected。
   * 任一步不满足（Assignment 不存在或前置不符、已有 Rework、已提交
   * 裁决、记录不存在）返回 undefined，留痕和 Assignment 都不动——
   * 不再有「留痕已写、尚未转移」的中间状态。expected 按锁内读到的
   * Assignment 现状核对，不按调用方的旧快照放行。
   */
  orderReworkAndReject(
    assignmentId: string,
    order: DisputeReworkOrder,
    expected: AssignmentPrecondition,
  ): Promise<DisputeRecord | undefined>;
  /**
   * 交终裁的留痕（#1349）：只有该 Assignment 的记录 escalated_at 还是
   * 空时才写入并返回新值；已交过（同一个 Dispute 只能一次）或记录
   * 不存在时返回 undefined，什么都不写。前置（本人、状态）由门面检查，
   * 存储层只兜并发。
   */
  recordEscalation(
    assignmentId: string,
    escalation: DisputeEscalation,
  ): Promise<DisputeRecord | undefined>;
  /**
   * 财务确认 + 追加分录是一个原子操作：只有记录已提交
   *（submitted_at 非空）且未确认（confirmed_at 为空）时才写 confirm 并
   * 逐条插入 entries、返回新值；前置不满足或记录不存在时返回
   * undefined，什么都不写。确认留痕与账本分录必须在同一次写入里完成
   * （安全与部署约定），PostgreSQL 侧由同一个数据库事务保证。
   *
   * 同一次原子写入里还要求 Assignment 仍是 disputed（#785）：确认与
   * Rework 的原子转移各自先锁 Assignment，谁先拿到锁谁生效——Rework
   * 已把单子退回 rejected 时确认拿不到「仍为 disputed」，返回
   * undefined、不写账本。escalate（#549）回 disputed 之后照常成功。
   *
   * 四眼原则（#1512，#1608）：确认人就是提交人时同样返回 undefined，
   * 「同一人」的判断与写入确认在同一个原子操作里完成（不先读再写）。
   * 提交人缺失（submittedBy 未设）的记录无从核对，同样拒绝。
   *
   * 可选 lossEvent（#437：全退裁决的 Worker 败诉事件）与确认在同一事务
   * 里落库；存储层不判断裁决种类，是否带事件由门面决定。一个 Dispute
   * 至多一条（表主键兜底），前置不满足时同样什么都不写。
   */
  confirmWithEntries(
    assignmentId: string,
    confirm: DisputeVerdictConfirmation,
    entries: readonly NewLedgerEntry[],
    lossEvent?: DisputeLossEvent,
  ): Promise<DisputeRecord | undefined>;
  /**
   * 驳回待确认的资金类裁决（#2395，#433 决定 A 的四眼原则）：一个原子
   * 写入里锁住该 Assignment（同 confirmWithEntries 的锁，谁先拿到锁谁
   * 生效——Rework 已退回 rejected、或确认已抢先写入时都在这里挡下）、
   * 只有记录已提交（verdict_kind 非空）、未确认（confirmed_at 为空）、
   * submitted_at 与 expectedSubmittedAt 相等且提交人不是驳回人本人
   * （submitted_by <> rejectedBy，四眼；为 NULL 同样拒绝）时，把被驳回
   * 的那次提交（种类、拆分比例、提交人、提交时刻）连同驳回人、驳回
   * 时刻写进只插入的留痕表，再清空 verdict_kind、worker_bps、
   * submitted_by、submitted_at 四列，返回清空后的记录。前置不满足或
   * 记录不存在时返回 undefined，留痕表和 disputes 都不动。expected-
   * SubmittedAt 按调用方读到的提交时刻核对：读到之后被驳回并重新提交
   * 的旧快照写不进去（确认侧同一条规则，见 DisputeVerdictConfirmation）。
   * reason（#3813，可选）：驳回原因，存储层原样存取，校验与 trim 由门面
   * 在进存储之前做完；不传时留痕不带原因。
   */
  rejectSubmitted(
    assignmentId: string,
    rejection: {
      expectedSubmittedAt: Date;
      rejectedBy: string;
      rejectedAt: Date;
      reason?: string;
    },
  ): Promise<DisputeRecord | undefined>;
  /**
   * 开一条 No-show 误判申诉（#2559，GLOSSARY「No-show」）：一个原子写入
   * 里锁住该 Assignment、只有它处于 withdrawn 且 noShowAt 有值（#2533
   * decided D1：No-show = withdrawn + noShowAt）时才插入 kind = noShow
   * 的记录（kind 按方法语义写死，取 record 的其余字段）并返回新值。
   * Assignment 不是 withdrawn、没有 noShowAt 或不存在时返回 undefined，
   * 什么都不写。同一 Assignment 已有记录（任何 kind）时抛
   * DisputeAlreadyExistsError（并发下由主键保证，同 create）。
   */
  openNoShowAppeal(record: DisputeRecord): Promise<DisputeRecord | undefined>;
  /**
   * 裁定 No-show 误判申诉（#2559）：只有该 Assignment 的记录 kind =
   * noShow 且还没裁过（noShowVerdict 为空）时才写入 verdict、提交留痕
   *（submitted_by / submitted_at）与 resolvedAt = at 并返回新值——
   * No-show 不动钱、不走财务四眼，一步写完；不写 confirmed_*、不产生
   * 账本分录（resolvedAt 不写会被 disputeRulingStatus 显示成「待财务
   * 确认」）。裁定与审计事件在同一个写入里落库（对齐 PG 的同一事务）。
   * 记录不存在、kind 是 rejection 或已裁过时返回 undefined，什么都不写。
   */
  resolveNoShowAppeal(
    assignmentId: string,
    resolution: {
      verdict: NoShowVerdictKind;
      operatorId: string;
      at: Date;
    },
  ): Promise<DisputeRecord | undefined>;
  /**
   * 批量查误判成立（已撤销）的 No-show（#2692，GLOSSARY「Reliability」
   * 「Dispute」）：只返回审计里 verdict_kind = noShowOverturned 的
   * assignmentId。reliabilityOf 用它按该 Worker 的 No-show 行一次查出
   * 撤销集合并跳过——扣分与「7 天 3 次」暂停计数一起撤销（同一份事件
   * 列表）。审计表按 Assignment 查不按 Worker 扫（表里没有 worker_id），
   * 一次调用只查一次库、不随 id 数或全平台 Dispute 数增长；id 形状
   * 不合法（isPlausibleId 不过）的先滤掉，滤完为空不碰存储直接返回
   * 空集合。
   */
  overturnedNoShowAssignmentIds(ids: readonly string[]): Promise<Set<string>>;
  /**
   * 批量查资金类 Dispute 已结案（#3651，GLOSSARY「Rating」：resolvedAt
   * 已设）的 Assignment id——列表页的结案徽章用（#3641 拆 1：发单方
   * My jobs 先接上）。只认 kind = rejection 的行：noShow 申诉裁定也写
   * resolvedAt（#2559），但同一 Job 旧 Assignment 的 noShow 申诉结案
   * 不能让当前 disputed 行显示成已结案，判定必须按 assignmentId 且带
   * kind 口径（与详情页 requesterDisputeView 一致）。按 id 列表一次
   * 查出，一次调用只查一次库、不随 id 数或全平台 Dispute 数增长；
   * id 形状不合法（isPlausibleId 不过）的先滤掉，滤完为空不碰存储
   * 直接返回空集合。
   */
  resolvedAssignmentIds(ids: readonly string[]): Promise<Set<string>>;
  /**
   * 读该 Worker 的全部败诉事件，按写入顺序升序（#437）。id 形状不合法
   * （isPlausibleId 不过）时返回空数组，不碰存储。
   */
  lossEventsForWorker(workerId: string): Promise<DisputeLossEvent[]>;
  /**
   * 按 Worker id 列表一次取回各自的全部败诉事件（#3861，#3789 拆 2：
   * 奖金候选页的 getReliabilities 整批一次读，不再逐人查）。形状不合法
   * 的 id（isPlausibleId 不过）先滤掉、重复的 id 去重，滤完为空不碰存储
   * 直接返回空 Map。没有事件的人不出现在 Map 里（不是映射成空数组）；
   * 出现的人的事件按写入顺序升序，与逐个 lossEventsForWorker 完全一致。
   */
  lossEventsForWorkers(
    workerIds: readonly string[],
  ): Promise<Map<string, DisputeLossEvent[]>>;
  /**
   * 撤销该 Requester 的 Bad-faith 标记（#438 拆 1/3）：只有他当前处于
   * 标记状态（最后一条事件是 flag）时才追加一条 revoke 事件并返回 true。
   * 从未标记、已撤销过（含并发下同时撤销，恰好一次成功）时返回 false，
   * 什么都不写；id 形状不合法（isPlausibleId 不过）时同样返回 false，
   * 不碰存储。
   */
  revokeBadFaithFlag(revocation: BadFaithFlagRevocation): Promise<boolean>;
  /**
   * 读该 Requester 的全部 Bad-faith Flag 事件，按发生顺序升序（#438
   * 拆 1/3）；id 形状不合法时返回空数组，不碰存储。
   */
  badFaithFlagEventsFor(requesterId: string): Promise<BadFaithFlagEvent[]>;
  /**
   * 读该 Assignment 的全部裁决驳回留痕，按 seq 升序（#3645 起运营证据
   * 页按单读：#433 决定的「只存不显示」由本方法放开）。id 形状不合法
   * （isPlausibleId 不过）或没有留痕时返回空数组，不碰存储。表只插入
   * 不回改，本端口没有写方法。
   */
  verdictRejectionsFor(
    assignmentId: string,
  ): Promise<DisputeVerdictRejection[]>;
}

/**
 * 内存 DisputeStore：存取都返回副本，保存顺序即列表顺序。
 * confirmWithEntries 与 orderReworkAndReject 需要记账和 Assignment 读写
 * 能力：构造时传仓库才可用。没传 repo 时这两个操作 fail-closed 返回
 * undefined（对齐 PG 上 Assignment 行不存在的行为），confirm 没传账本
 * 仓库仍然直接抛错（写法同 InMemoryWarrantyClaimStore）。
 */
export class InMemoryDisputeStore implements DisputeStore {
  private readonly records: DisputeRecord[] = [];
  private readonly lossEvents: DisputeLossEvent[] = [];
  /** 被驳回的裁决提交留痕（#2395，只插入；对齐 PG 的 dispute_verdict_rejections）。 */
  private readonly verdictRejections: DisputeVerdictRejection[] = [];
  /** No-show 裁定的审计事件（#2559，只插入；对齐 PG 的 no_show_verdict_events）。 */
  private readonly noShowVerdictEvents: NoShowVerdictEvent[] = [];
  /** Bad-faith Flag 事件（全平台共用一个 seq，对齐 PG 的单个序列）。 */
  private readonly flagEvents: BadFaithFlagEvent[] = [];
  private nextFlagSeq = 1;
  private readonly repo?: Pick<
    Repository,
    | "appendLedgerEntry"
    | "getAssignment"
    | "transitionAssignment"
    | "listAssignmentsByStatusOrIds"
  >;
  /**
   * 按 assignmentId 的 promise 链互斥（只在 fake 里，相当于 PG 的
   * FOR UPDATE）：orderReworkAndReject 与 confirmWithEntries 都是
   * 「读 Assignment → 检查 → 写」，两次 await 之间可能被并发调用插队，
   * 排队后每个操作独占该 Assignment 直到完成。
   */
  private readonly assignmentLocks = new Map<string, Promise<void>>();

  constructor(
    repo?: Pick<
      Repository,
      | "appendLedgerEntry"
      | "getAssignment"
      | "transitionAssignment"
      | "listAssignmentsByStatusOrIds"
    >,
  ) {
    this.repo = repo;
  }

  /** 同步查找：前置检查与写入之间不经过 await，没有交错点。 */
  private find(assignmentId: string): DisputeRecord | undefined {
    return this.records.find((record) => record.assignmentId === assignmentId);
  }

  /** 排到该 Assignment 队尾执行 fn；上一轮的成败不影响排队（不卡死）。 */
  private async withAssignmentLock<T>(
    assignmentId: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    const previous = this.assignmentLocks.get(assignmentId) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.assignmentLocks.set(
      assignmentId,
      previous.catch(() => {}).then(() => gate),
    );
    await previous.catch(() => {});
    try {
      return await fn();
    } finally {
      release();
    }
  }

  async create(record: DisputeRecord): Promise<DisputeRecord> {
    if (this.find(record.assignmentId) !== undefined) {
      throw new DisputeAlreadyExistsError(record.assignmentId);
    }
    const saved = copyDisputeRecord(record);
    this.records.push(saved);
    return copyDisputeRecord(saved);
  }

  async get(assignmentId: string): Promise<DisputeRecord | undefined> {
    const found = this.find(assignmentId);
    return found === undefined ? undefined : copyDisputeRecord(found);
  }

  async listAll(): Promise<DisputeRecord[]> {
    return this.records.map(copyDisputeRecord);
  }

  async listFinanceConfirmedRefundsBetween(
    from: Date,
    to: Date,
  ): Promise<DisputeRecord[]> {
    // 保存顺序即 seq 顺序（见 listAll），过滤后顺序不变，不必再排。
    return this.records
      .filter(
        (record) =>
          record.verdictKind === "refundRequester" &&
          record.confirmedAt !== undefined &&
          from <= record.confirmedAt &&
          record.confirmedAt < to,
      )
      .map(copyDisputeRecord);
  }

  async listPendingAcceptancePage(params: {
    limit: number;
    offset: number;
  }): Promise<PendingAcceptanceDisputePage> {
    // 非法参数在碰存储之前挡下（两个实现同一口径，见端口注释）
    assertPendingAcceptanceDisputePageQuery({
      limit: params.limit,
      offset: params.offset,
    });
    if (this.repo === undefined) {
      throw new Error(
        "InMemoryDisputeStore.listPendingAcceptancePage 需要在构造时注入 repo（按待处理口径读 Assignment）",
      );
    }
    const recordByAssignment = new Map(
      this.records.map((record) => [record.assignmentId, record]),
    );
    // 候选与 listDisputeRowsPage 的 Acceptance 段窄读同口径（#3541）：
    // disputed 的行，加
    // 「有 reworkOrderedAt 或 kind = noShow 记录」的行（No-show 申诉的
    // Assignment 已 withdrawn，靠 id 命中取回）。id 命中不受状态限制、
    // 两侧同中不重复；仓库按写入顺序（即 PG 的 seq）升序返回，过滤后
    // 顺序不变，不必再排。
    const candidates = await this.repo.listAssignmentsByStatusOrIds(
      ["disputed"],
      this.records
        .filter(
          (record) =>
            record.reworkOrderedAt !== undefined || record.kind === "noShow",
        )
        .map((record) => record.assignmentId),
    );
    const pending = candidates.filter((assignment) =>
      isPendingAcceptanceDispute(
        assignment,
        recordByAssignment.get(assignment.id),
      ),
    );
    const entries = pending
      .slice(params.offset, params.offset + params.limit)
      .map((assignment) => {
        const record = recordByAssignment.get(assignment.id);
        return record === undefined
          ? { assignment }
          : { assignment, record: copyDisputeRecord(record) };
      });
    return { entries, total: pending.length };
  }

  async listReworkExpiring(cutoff: Date): Promise<DisputeRecord[]> {
    return this.records
      .filter(
        (record) =>
          record.reworkOrderedAt !== undefined &&
          record.reworkOrderedAt.getTime() <= cutoff.getTime() &&
          record.verdictKind === undefined &&
          record.confirmedAt === undefined,
      )
      .map(copyDisputeRecord);
  }

  async findByPhotoRef(ref: string): Promise<DisputeRecord | undefined> {
    const found = this.records.find((record) =>
      record.photoRefs.includes(ref),
    );
    return found === undefined ? undefined : copyDisputeRecord(found);
  }

  async recordRaise(
    assignmentId: string,
    fields: DisputeRaiseFields,
  ): Promise<DisputeRecord> {
    if (!isPlausibleId(assignmentId)) {
      throw new DisputeStateError(assignmentId, "assignment id is not plausible");
    }
    const found = this.find(assignmentId);
    if (found === undefined) {
      const saved = copyDisputeRecord({
        assignmentId,
        jobId: fields.jobId,
        raisedBy: fields.raisedBy,
        statement: { ...fields.statement },
        photoRefs: [...fields.photoRefs],
      });
      this.records.push(saved);
      return copyDisputeRecord(saved);
    }
    found.raisedBy = fields.raisedBy;
    found.statement = { ...fields.statement };
    found.photoRefs = [...fields.photoRefs];
    return copyDisputeRecord(found);
  }

  async submitVerdict(
    assignmentId: string,
    submission: DisputeVerdictSubmission,
    flag?: BadFaithFlagFields,
  ): Promise<DisputeRecord | undefined> {
    const found = this.find(assignmentId);
    if (found === undefined || found.verdictKind !== undefined) {
      return undefined;
    }
    found.verdictKind = submission.verdictKind;
    if (submission.workerBps !== undefined) {
      found.workerBps = submission.workerBps;
    }
    found.submittedBy = submission.submittedBy;
    found.submittedAt = new Date(submission.submittedAt);
    // 标记事件与裁决提交在同一步里落（对应 PG 适配器的同一事务）：上面
    // 的条件写入没通过时已经返回，走不到这里
    if (flag !== undefined) {
      this.flagEvents.push(
        copyBadFaithFlagEvent({
          seq: this.nextFlagSeq++,
          requesterId: flag.requesterId,
          action: "flag",
          assignmentId,
          operatorId: submission.submittedBy,
          reason: flag.reason,
          at: submission.submittedAt,
        }),
      );
    }
    return copyDisputeRecord(found);
  }

  async orderReworkAndReject(
    assignmentId: string,
    order: DisputeReworkOrder,
    expected: AssignmentPrecondition,
  ): Promise<DisputeRecord | undefined> {
    if (this.repo === undefined) return undefined;
    const repo = this.repo;
    return this.withAssignmentLock(assignmentId, async () => {
      // 锁内读 Assignment 现状按 expected 核对，不按调用方的旧快照放行
      const stored = await repo.getAssignment(assignmentId);
      if (
        stored === undefined ||
        !matchesAssignmentPrecondition(stored, expected)
      ) {
        return undefined;
      }
      const found = this.find(assignmentId);
      if (
        found === undefined ||
        found.reworkOrderedAt !== undefined ||
        found.verdictKind !== undefined
      ) {
        return undefined;
      }
      found.reworkOrderedBy = order.reworkOrderedBy;
      found.reworkOrderedAt = new Date(order.reworkOrderedAt);
      // 立即退回返工：保留 disputedAt（#547：Rework 后不能再发起第二次
      // Dispute），不加打回条目、不写 verdictKind / resolvedAt
      const moved = await repo.transitionAssignment(
        { ...stored, status: "rejected" },
        expected,
      );
      if (moved === undefined) {
        // 锁内不会有并发插队，走到这里说明检查与转移的口径不一致：
        // 撤回刚写的留痕、按没写处理（fail-closed）
        found.reworkOrderedBy = undefined;
        found.reworkOrderedAt = undefined;
        return undefined;
      }
      return copyDisputeRecord(found);
    });
  }

  async recordEscalation(
    assignmentId: string,
    escalation: DisputeEscalation,
  ): Promise<DisputeRecord | undefined> {
    const found = this.find(assignmentId);
    if (found === undefined || found.escalatedAt !== undefined) {
      return undefined;
    }
    found.escalatedBy = escalation.escalatedBy;
    found.escalatedAt = new Date(escalation.escalatedAt);
    return copyDisputeRecord(found);
  }

  async confirmWithEntries(
    assignmentId: string,
    confirm: DisputeVerdictConfirmation,
    entries: readonly NewLedgerEntry[],
    lossEvent?: DisputeLossEvent,
  ): Promise<DisputeRecord | undefined> {
    if (this.repo === undefined) {
      throw new Error(
        "confirmWithEntries requires a ledger repository in the constructor",
      );
    }
    const repo = this.repo;
    return this.withAssignmentLock(assignmentId, async () => {
      // 与 orderReworkAndReject 同一把锁（#785）：谁先拿到锁谁生效。
      // Assignment 已被 Rework 退回 rejected 时在这里挡下，账本一条不多
      const stored = await repo.getAssignment(assignmentId);
      if (stored?.status !== "disputed") {
        return undefined;
      }
      const found = this.find(assignmentId);
      if (
        found === undefined ||
        found.submittedAt === undefined ||
        found.confirmedAt !== undefined ||
        // 防ABA（#2395）：确认按读到的那次提交记账——expectedSubmittedAt
        // 与锁内读到的提交时刻不等（读到之后被驳回并重新提交）时拒绝，
        // 与 PG 条件里的 submitted_at = 期望值一致。锁内 find 到下面写
        // confirmedBy 之间没有 await，判断与写入本身原子。
        found.submittedAt.getTime() !== confirm.expectedSubmittedAt.getTime() ||
        // 四眼原则（#1512，#1608）：确认人不能是提交人。提交人缺失同样
        // 拒绝，与 PG 的 submitted_by <> confirmedBy 对 NULL 得 NULL、
        // UPDATE 得 0 行一致。
        found.submittedBy === undefined ||
        found.submittedBy === confirm.confirmedBy
      ) {
        return undefined;
      }
      // 对应 PG 适配器的同一事务：写账失败时把三列改回原值再抛
      const previous = {
        confirmedBy: found.confirmedBy,
        confirmedAt: found.confirmedAt,
        resolvedAt: found.resolvedAt,
      };
      found.confirmedBy = confirm.confirmedBy;
      found.confirmedAt = new Date(confirm.confirmedAt);
      found.resolvedAt = new Date(confirm.resolvedAt);
      try {
        for (const entry of entries) {
          await repo.appendLedgerEntry(entry);
        }
        // 败诉事件只在全部写账成功后落（同一事务）：写账失败时什么都不留
        if (lossEvent !== undefined) {
          this.lossEvents.push(copyDisputeLossEvent(lossEvent));
        }
      } catch (error) {
        found.confirmedBy = previous.confirmedBy;
        found.confirmedAt = previous.confirmedAt;
        found.resolvedAt = previous.resolvedAt;
        throw error;
      }
      return copyDisputeRecord(found);
    });
  }

  async rejectSubmitted(
    assignmentId: string,
    rejection: {
      expectedSubmittedAt: Date;
      rejectedBy: string;
      rejectedAt: Date;
      reason?: string;
    },
  ): Promise<DisputeRecord | undefined> {
    // 没传 repo 时 fail-closed（对齐 PG 上 Assignment 行不存在的行为，
    // 写法同 confirmWithEntries）：驳回与确认、Rework 排先后要锁
    // Assignment，锁不了就整体不写
    if (this.repo === undefined) return undefined;
    const repo = this.repo;
    return this.withAssignmentLock(assignmentId, async () => {
      // 与 confirmWithEntries / orderReworkAndReject 同一把锁（#785）：
      // Assignment 已被 Rework 退回 rejected、或确认已抢先写入时在这里
      // 挡下
      const stored = await repo.getAssignment(assignmentId);
      if (stored?.status !== "disputed") {
        return undefined;
      }
      const found = this.find(assignmentId);
      if (
        found === undefined ||
        found.verdictKind === undefined ||
        found.submittedAt === undefined ||
        found.confirmedAt !== undefined ||
        // 按读到的那次提交驳回（#2395 防ABA）：提交时刻对不上（读到
        // 之后被驳回并重新提交）时拒绝，与 PG 条件里的 submitted_at =
        // 期望值一致。锁内 find 到下面清列之间没有 await，判断与写入
        // 本身原子。
        found.submittedAt.getTime() !== rejection.expectedSubmittedAt.getTime() ||
        // 四眼原则：驳回人不能是提交人本人。提交人缺失同样拒绝，与 PG
        // 的 submitted_by <> rejectedBy 对 NULL 得 NULL 一致。
        found.submittedBy === undefined ||
        found.submittedBy === rejection.rejectedBy
      ) {
        return undefined;
      }
      // 被驳回的那次提交原样留进只插入的表（同一原子写入里：清列成功
      // 而留痕没写、或反过来，都不允许），seq 用数组长度即可——内存里
      // 没有 bigserial，测试只关心条数与内容
      this.verdictRejections.push({
        assignmentId,
        verdictKind: found.verdictKind,
        ...(found.workerBps === undefined
          ? {}
          : { workerBps: found.workerBps }),
        submittedBy: found.submittedBy,
        submittedAt: new Date(found.submittedAt),
        rejectedBy: rejection.rejectedBy,
        rejectedAt: new Date(rejection.rejectedAt),
        // 没带原因时不放这个键（对齐 PG 可空列 NULL 读回不带键）
        ...(rejection.reason === undefined ? {} : { reason: rejection.reason }),
      });
      found.verdictKind = undefined;
      delete found.workerBps;
      found.submittedBy = undefined;
      found.submittedAt = undefined;
      return copyDisputeRecord(found);
    });
  }

  /**
   * 开一条 No-show 误判申诉（#2559）：前置在 Assignment 上（withdrawn +
   * noShowAt），检查要跨 await（getAssignment），锁法同
   * orderReworkAndReject / confirmWithEntries。没传 repo 时 fail-closed
   * 返回 undefined（对齐 PG 上 Assignment 行不存在的行为，写法同
   * rejectSubmitted）。
   */
  async openNoShowAppeal(
    record: DisputeRecord,
  ): Promise<DisputeRecord | undefined> {
    if (this.repo === undefined) return undefined;
    const repo = this.repo;
    return this.withAssignmentLock(record.assignmentId, async () => {
      const stored = await repo.getAssignment(record.assignmentId);
      if (stored?.status !== "withdrawn" || stored.noShowAt === undefined) {
        return undefined;
      }
      if (this.find(record.assignmentId) !== undefined) {
        throw new DisputeAlreadyExistsError(record.assignmentId);
      }
      // kind 按方法语义写死：走这个入口开出来的都是 noShow 单
      const saved = copyDisputeRecord({ ...record, kind: "noShow" });
      this.records.push(saved);
      return copyDisputeRecord(saved);
    });
  }

  /**
   * 裁定 No-show 误判申诉（#2559）：条件只在 disputes 行上（kind =
   * noShow 且没裁过），没有 await、判断与写入本身原子，锁法同
   * submitVerdict（不需要锁 Assignment）。
   */
  async resolveNoShowAppeal(
    assignmentId: string,
    resolution: {
      verdict: NoShowVerdictKind;
      operatorId: string;
      at: Date;
    },
  ): Promise<DisputeRecord | undefined> {
    const found = this.find(assignmentId);
    if (
      found === undefined ||
      found.kind !== "noShow" ||
      found.noShowVerdict !== undefined
    ) {
      return undefined;
    }
    found.noShowVerdict = resolution.verdict;
    found.submittedBy = resolution.operatorId;
    found.submittedAt = new Date(resolution.at);
    // 一步写完（decided E3）：不动钱、不走四眼，resolvedAt 必须有值，
    // 否则 disputeRulingStatus 会显示成「待财务确认」；不写 confirmed_*
    found.resolvedAt = new Date(resolution.at);
    // 审计事件与裁定在同一步里落（对应 PG 适配器的同一事务）：上面的
    // 条件没过时已经返回，走不到这里
    this.noShowVerdictEvents.push({
      assignmentId,
      verdictKind: resolution.verdict,
      operatorId: resolution.operatorId,
      at: new Date(resolution.at),
    });
    return copyDisputeRecord(found);
  }

  async overturnedNoShowAssignmentIds(
    ids: readonly string[],
  ): Promise<Set<string>> {
    // 同 PG：形状不合法的先滤掉，滤完为空不碰存储
    const plausible = ids.filter((id) => isPlausibleId(id));
    if (plausible.length === 0) {
      return new Set<string>();
    }
    // 同一 Assignment 至多一条审计事件（resolveNoShowAppeal 只在没裁过
    // 时写入），误判成立才计入撤销集合
    const overturned = new Set(
      this.noShowVerdictEvents
        .filter((event) => event.verdictKind === "noShowOverturned")
        .map((event) => event.assignmentId),
    );
    return new Set(plausible.filter((id) => overturned.has(id)));
  }

  async resolvedAssignmentIds(ids: readonly string[]): Promise<Set<string>> {
    // 同 PG：形状不合法的先滤掉，滤完为空不碰存储
    const plausible = ids.filter((id) => isPlausibleId(id));
    if (plausible.length === 0) {
      return new Set<string>();
    }
    // kind 只在 noShow 行带这个键（缺省即 rejection），判定写
    // `!== "noShow"` 而不是 `=== "rejection"`；resolvedAt 有值即结案
    //（只有资金裁决的财务确认与 noShow 裁定会写，后者已被 kind 排除）
    const resolved = new Set(
      this.records
        .filter(
          (record) => record.kind !== "noShow" && record.resolvedAt !== undefined,
        )
        .map((record) => record.assignmentId),
    );
    return new Set(plausible.filter((id) => resolved.has(id)));
  }

  /**
   * 读全部驳回留痕（只给测试的契约用例用；#3645 起业务代码走 port 上的
   * verdictRejectionsFor 按单读，这个全量读法不再承担页面读）。
   */
  allVerdictRejections(): DisputeVerdictRejection[] {
    return this.verdictRejections.map(copyDisputeVerdictRejection);
  }

  /** 读全部 No-show 裁定审计事件（同 allVerdictRejections，只给契约用例用）。 */
  allNoShowVerdictEvents(): NoShowVerdictEvent[] {
    return this.noShowVerdictEvents.map((event) => ({
      ...event,
      at: new Date(event.at),
    }));
  }

  async lossEventsForWorker(workerId: string): Promise<DisputeLossEvent[]> {
    if (!isPlausibleId(workerId)) {
      return [];
    }
    return this.lossEvents
      .filter((event) => event.workerId === workerId)
      .map(copyDisputeLossEvent);
  }

  async lossEventsForWorkers(
    workerIds: readonly string[],
  ): Promise<Map<string, DisputeLossEvent[]>> {
    const wanted = new Set(workerIds.filter(isPlausibleId));
    if (wanted.size === 0) {
      return new Map();
    }
    // 存储顺序即写入顺序：过滤后分组，每人的事件自然升序
    return groupLossEventsByWorker(
      this.lossEvents
        .filter((event) => wanted.has(event.workerId))
        .map(copyDisputeLossEvent),
    );
  }

  async revokeBadFaithFlag(revocation: BadFaithFlagRevocation): Promise<boolean> {
    if (!isPlausibleId(revocation.requesterId)) {
      return false;
    }
    // 是否标记中只看这个 Requester 的最后一条事件；本方法没有 await，
    // 「读最后一条再写」不会被并发的打标记或撤销插队（对应 PG 的按
    // Requester 事务级 advisory lock）
    const last = [...this.flagEvents]
      .reverse()
      .find((event) => event.requesterId === revocation.requesterId);
    if (last === undefined || last.action !== "flag") {
      return false;
    }
    this.flagEvents.push(
      copyBadFaithFlagEvent({
        seq: this.nextFlagSeq++,
        requesterId: revocation.requesterId,
        action: "revoke",
        assignmentId: null,
        operatorId: revocation.operatorId,
        reason: revocation.reason,
        at: revocation.at,
      }),
    );
    return true;
  }

  async badFaithFlagEventsFor(requesterId: string): Promise<BadFaithFlagEvent[]> {
    if (!isPlausibleId(requesterId)) {
      return [];
    }
    return this.flagEvents
      .filter((event) => event.requesterId === requesterId)
      .map(copyBadFaithFlagEvent);
  }

  async verdictRejectionsFor(
    assignmentId: string,
  ): Promise<DisputeVerdictRejection[]> {
    if (!isPlausibleId(assignmentId)) {
      return [];
    }
    // push 顺序即 seq 顺序（只插入、不回改），过滤后不用再排
    return this.verdictRejections
      .filter((rejection) => rejection.assignmentId === assignmentId)
      .map(copyDisputeVerdictRejection);
  }
}

/**
 * 把败诉事件按 Worker 分组（lossEventsForWorkers，#3861）：入参须已按
 * 写入顺序排好（InMemory 的存储顺序、PG 的 seq），分组不改变组内顺序。
 * 没有事件的人不出现在 Map 里——契约写死，调用方按「缺键 = 没有事件」
 * 取用。两个适配器共用，PG 适配器也 import 它。
 */
export function groupLossEventsByWorker(
  events: readonly DisputeLossEvent[],
): Map<string, DisputeLossEvent[]> {
  const byWorker = new Map<string, DisputeLossEvent[]>();
  for (const event of events) {
    const own = byWorker.get(event.workerId);
    if (own === undefined) {
      byWorker.set(event.workerId, [event]);
    } else {
      own.push(event);
    }
  }
  return byWorker;
}

/** 深拷贝一条败诉事件（时间换新 Date），调用方改副本不影响存储。 */
function copyDisputeLossEvent(event: DisputeLossEvent): DisputeLossEvent {
  return { ...event, at: new Date(event.at) };
}

/** 深拷贝一条 Bad-faith Flag 事件（时间换新 Date），调用方改副本不影响存储。 */
function copyBadFaithFlagEvent(event: BadFaithFlagEvent): BadFaithFlagEvent {
  return { ...event, at: new Date(event.at) };
}

/** 深拷贝一条裁决驳回留痕（时间换新 Date），调用方改副本不影响存储。 */
function copyDisputeVerdictRejection(
  rejection: DisputeVerdictRejection,
): DisputeVerdictRejection {
  return {
    ...rejection,
    submittedAt: new Date(rejection.submittedAt),
    rejectedAt: new Date(rejection.rejectedAt),
  };
}

/** 深拷贝一条记录：时间换成新 Date、statement 与 photoRefs 复制，调用方改副本不影响存储。 */
function copyDisputeRecord(record: DisputeRecord): DisputeRecord {
  return {
    ...record,
    ...(record.statement === undefined
      ? {}
      : { statement: { ...record.statement } }),
    photoRefs: [...record.photoRefs],
    ...(record.reworkOrderedAt === undefined
      ? {}
      : { reworkOrderedAt: new Date(record.reworkOrderedAt) }),
    ...(record.escalatedAt === undefined
      ? {}
      : { escalatedAt: new Date(record.escalatedAt) }),
    ...(record.submittedAt === undefined
      ? {}
      : { submittedAt: new Date(record.submittedAt) }),
    ...(record.confirmedAt === undefined
      ? {}
      : { confirmedAt: new Date(record.confirmedAt) }),
    ...(record.resolvedAt === undefined
      ? {}
      : { resolvedAt: new Date(record.resolvedAt) }),
  };
}

export interface DisputesDeps {
  clock: Clock;
  /**
   * 裁决要读 Assignment（状态、双方、variations）和 Job（价格）；
   * escalate 要转移 Assignment（#785 起 Rework 的转移挪进了存储层的
   * 原子写入，门面不再直接转移 disputed）。
   */
  repo: Pick<
    Repository,
    | "getAssignment"
    | "getJob"
    | "transitionAssignment"
    // 通知收件人按 ADR 0007 展开（#1781）：requesterId 可能是 orgId，
    // 要经 recipientsFor 查 Organization、发布 Member 和管理员
    | "getOrganization"
    | "getOrganizationMember"
    | "listOrganizationMembers"
  >;
  store: DisputeStore;
  /** 说明所附照片的上传（#657）：与 marketplace 共用同一个照片存储。 */
  photos: PhotoStore;
  /**
   * 站内通知（#1781）：可选——10 处既有测试都没传，未注入时整段跳过。
   * 生产组装传 getServerNotifier()（只写站内，不发短信）。
   */
  notifier?: Notifier;
}

/**
 * Dispute 门面（#423）：core 层只记录操作人 id——general 和 finance 都能
 * 提交、只有 finance 能确认的权限判断在 #424 的命令层，两步都留痕。
 * #22 人工决定 2A 原本允许同一人做两步，已被 #1512 的四眼原则推翻
 * （#1608）：资金类裁决必须由提交人之外的另一位 Operator 确认，这一条
 * 在门面和存储层自己判断，不靠命令层。
 */
export interface Disputes {
  /** 读出该 Assignment 的 Dispute 记录；没有时 undefined。 */
  get(assignmentId: string): Promise<DisputeRecord | undefined>;
  /** 全部记录，按插入顺序返回（#1210：Operator Dispute 列表页固定查一次）。 */
  listAll(): Promise<DisputeRecord[]>;
  /**
   * 当月候选范围的窄读（#3620）：全退 Requester 且财务确认时刻在半开
   * 区间 [from, to) 的记录；透传给 store，口径与查库次数的约定同
   * DisputeStore.listFinanceConfirmedRefundsBetween。Bonus 候选页用它
   * 替代 listAll（不再整表读 Dispute）。
   */
  listFinanceConfirmedRefundsBetween(
    from: Date,
    to: Date,
  ): Promise<DisputeRecord[]>;
  /**
   * 按待处理口径分页取 Acceptance Dispute 行（#3626）：透传给 store，
   * 参数校验与查库次数的约定同 DisputeStore.listPendingAcceptancePage。
   * #3627 把它和质保行拼成分页列表。
   */
  listPendingAcceptancePage(params: {
    limit: number;
    offset: number;
  }): Promise<PendingAcceptanceDisputePage>;
  /**
   * 批量查 No-show 误判申诉已被裁定成立（verdict = noShowOverturned）的
   * Assignment id（#2730：Worker「我的工单」列表的状态签）。列表页把
   * No-show 行的 id 一次传入、一次查回，不逐行调 get（#1101：查库次数
   * 不随行数增长）；透传给 store，id 形状不合法的先滤掉、滤完为空不碰
   * 存储。
   */
  overturnedNoShowAssignmentIds(ids: readonly string[]): Promise<Set<string>>;
  /**
   * 批量查资金类 Dispute 已结案（resolvedAt 已设且 kind = rejection）的
   * Assignment id（#3651：列表页的 Dispute 结案徽章，发单方 My jobs 先
   * 接上，#3641 拆 1）。列表页把 disputed 行的当前 Assignment id 一次
   * 传入、一次查回，不逐行调 get（#1101：查库次数不随行数增长）；
   * 透传给 store，id 形状不合法的先滤掉、滤完为空不碰存储。
   */
  resolvedAssignmentIds(ids: readonly string[]): Promise<Set<string>>;
  /**
   * 按说明照片的 ref 查记录（#658：/photos/:ref 的 Dispute 授权分支）；
   * 没有时 undefined。
   */
  findByPhotoRef(ref: string): Promise<DisputeRecord | undefined>;
  /** 没有记录就惰性新建（说明 / 照片的填写命令在后续票）。 */
  ensure(assignmentId: string): Promise<DisputeRecord>;
  /**
   * Worker 发起 Dispute 时补写说明与照片（#657）：逐张上传照片（contentType
   * 白名单在 putPhoto）得到 refs，再把 raisedBy、statement、photoRefs 写进
   * Dispute 记录（没有就新建）。输入校验与 Assignment 的推进都在命令层
   * （commandsFor 的 raiseDispute）先完成；照片上传或写记录失败时 Assignment
   * 已是 disputed 但记录里没有说明——已接受的降级（#427 decided），不在
   * core 补救（两步之间没有跨表事务）。
   */
  recordRaise(
    workerId: string,
    assignmentId: string,
    parsed: { statement: LocalizedText; photos: PhotoUpload[] },
  ): Promise<DisputeRecord>;
  /**
   * Worker 对自己被判 No-show 的 Assignment 发起申诉（#2619，GLOSSARY
   * 「No-show」）：生成 kind = noShow 的 Dispute（photoRefs 为空，照片
   * 入口在后续票）。说明先校验（validateDisputeStatement，可以分行写）；
   * 校验、读 Assignment 与写记录的顺序保证：说明不合法、不是本单 Worker、
   * 没判 No-show（withdrawn + noShowAt，#2533 decided D1）或单子不存在时
   * 什么都不写。同一 Assignment 已有任何记录（任何 kind）时原样抛
   * store 的 DisputeAlreadyExistsError；没判 No-show 抛 DisputeStateError。
   */
  openNoShowAppeal(
    workerId: string,
    assignmentId: string,
    statement: unknown,
  ): Promise<DisputeRecord>;
  /**
   * Operator 裁定 No-show 误判申诉（#2691，GLOSSARY「No-show」）：verdict
   * 是外部输入（表单透传），先过 isNoShowVerdictKind 白名单，不合法抛
   * DisputeVerdictError；记录不存在、kind 不是 noShow 或已裁定过抛
   * DisputeStateError——两种拒绝都在存储层判断（#2559 的
   * store.resolveNoShowAppeal 返回 undefined），被拒时不写任何东西。
   * 裁定只写 verdict 与审计（verdict、submittedBy/submittedAt、resolvedAt
   * 同一步落库），不产生账本分录：Requester 已拿到的退款不追回
   *（ADR 0022）。成功后通知 Worker 一条 noShowAppealResolved（overturned
   * = 误判是否成立，#2733）；Requester 一侧两种结果都各收一条（#3312，
   * CAN-031）：成立收 noShowOverturnedRequester，不成立收
   * noShowUpheldRequester。查收件人或 publish 失败只记日志，裁定照常生效。
   */
  resolveNoShowAppeal(
    operatorId: string,
    assignmentId: string,
    verdict: unknown,
  ): Promise<DisputeRecord>;
  /**
   * Operator 提交资金类裁决（payWorker / refundRequester / split）：Assignment 必须是 disputed。
   *
   * badFaith（#438 拆 1/3，GLOSSARY「Bad-faith Flag」）：带了就在裁决提交
   * 的同一步里给本单 Requester 打 Bad-faith 标记，理由写明（reason 是外部
   * 输入，这里校验）。对象取该 Assignment 的 requesterId——Dispute 由
   * Worker 发起、被标记的是这单的 Requester，Organization 名下的单就是
   * orgId（ADR 0007）。裁决被拒（已裁决、状态不对、并发第二次）或理由
   * 不合法时标记也不写，不留任何写入。Rework 裁决不接标记。
   */
  submitMoneyVerdict(
    operatorId: string,
    assignmentId: string,
    verdict: {
      kind: MoneyVerdictKind;
      workerBps?: unknown;
      badFaith?: { reason: unknown };
    },
  ): Promise<DisputeRecord>;
  /**
   * Operator 下 Rework 裁决（#548，#22 决定 2A）：立即生效——Assignment
   * 从 disputed 退回 rejected（保留 disputedAt，不加打回条目），不动账本
   * （ADR 0004：资金留在 SECURED）。同一个 Dispute 只能 Rework 一次。
   */
  orderRework(operatorId: string, assignmentId: string): Promise<DisputeRecord>;
  /**
   * 返工提交证据后，Requester 把单子交 Operator 终裁（#549）：Assignment
   * 从 evidenceSubmitted 送回 disputed，沿用同一条 Dispute 记录（不新建），
   * 保留原 disputedAt，并在记录上写下交终裁的留痕 escalatedAt /
   * escalatedBy（#1349；escalatedBy 是实际操作的 actorId，以 Organization
   * 名义操作时是 Member 的 user id）。转移成功后才写留痕（顺序反了会撞
   * 72h 自动 Acceptance，留下「交过终裁」但单子没进 disputed 的错记录）；
   * 写留痕撞上已交过（并发第二次）时静默跳过——状态已推进，留痕由先到的
   * 那次持有。之后 Operator 只能提交资金类裁决（reworkOrderedAt 已设，
   * store.orderReworkAndReject 会拒绝）。
   * Assignment 不存在或非本单 Requester 抛 DisputeAccessError（同一个错，
   * 不暴露 id 是否存在，#803 审查）；其余前置不符抛 DisputeStateError。
   */
  escalate(
    requesterId: string,
    assignmentId: string,
    actorId: string,
  ): Promise<Assignment>;
  /**
   * 财务确认已提交的资金类裁决：以 clock.now() 为 at 算出
   * disputeSettlementEntries 的分录，与确认留痕（confirmedBy /
   * confirmedAt / resolvedAt）在存储的同一事务里落库。Assignment 保持
   * disputed、不写 acceptedAt（#22 人工决定）。
   *
   * 四眼原则（#1512，#1608）：确认人就是提交人时抛
   * DisputeSelfConfirmationError，账本、记录、Assignment 都不变（推翻
   * #22 决定 2A 里「同一个 finance 可以先提交再确认」）。Rework 不走
   * 确认，照旧抛 DisputeStateError。其余前置不符同样抛 DisputeStateError。
   *
   * expectedSubmittedAt（#2395，可选）：按读到的那次提交记账。命令层
   * 读记录 → 存储层写确认之间有时间窗，传读记录时的 submittedAt 进去，
   * 窗里裁决被驳回并重新提交时确认失败、抛 DisputeStateError、不写
   * 账本与确认留痕；不传时按存储层此刻锁内读到的提交记账（读与写的
   * 窗口只剩门面内部那几步）。
   */
  confirmVerdict(
    financeOperatorId: string,
    assignmentId: string,
    expectedSubmittedAt?: Date,
  ): Promise<DisputeRecord>;
  /**
   * 财务驳回待确认的资金类裁决（#2395，#433 决定 A 的四眼原则）：驳回
   * 后 Dispute 回到未裁决（submit 四列清空、Rework / escalate 留痕
   * 保留），可以重新提交资金类裁决；被驳回的那次提交连同驳回动作写进
   * 只插入的留痕表（#3645 起运营证据页按单读），账本、败诉事件、
   * Bad-faith 标记都不变。驳回人不能是提交人本人（同确认一条四眼规
   * 则）：是本人时抛
   * DisputeSelfConfirmationError。没有记录、没提交裁决（含 Rework）、
   * 已确认、Assignment 不在 disputed、或读到的提交已被驳回并重新提交
   * （提交时刻对不上）时抛 DisputeStateError，什么都不写。
   *
   * expectedSubmittedAt（#2407，可选）：按页面读到的那次提交驳回，写法
   * 同 confirmVerdict 的同名参数。传入值与当前记录的提交时刻不等（读到
   * 之后被驳回并重新提交）时抛 DisputeStateError、什么都不写；不传时
   * 行为不变（按存储层此刻锁内读到的提交驳回）。
   *
   * reason（#3813，可选，#3673 决定 A）：驳回原因，去掉首尾空白后 1～
   * MAX_REJECTION_REASON_LENGTH 字的单行文本。不传（undefined）时留痕不带
   * 原因、行为不变；非法时抛 DisputeVerdictError——校验在读记录、进存储
   * 之前，不写留痕、裁决仍是待确认。页面入口与必填由 #3814 接上。
   */
  rejectVerdict(
    financeOperatorId: string,
    assignmentId: string,
    expectedSubmittedAt?: Date,
    reason?: unknown,
  ): Promise<DisputeRecord>;
  /**
   * Operator 附理由撤销某 Requester 的 Bad-faith 标记（#438 拆 1/3，
   * GLOSSARY「Bad-faith Flag」）：只有他当前处于标记状态（最后一条事件是
   * flag）才追加一条 revoke 事件，操作人、理由、时刻（clock.now()）都记
   * 在这条事件上；撤销不针对某一单（事件里 assignmentId 为 null），不动
   * 裁决与账。
   *
   * reason 是外部输入，这里校验（parseBadFaithReason），不合法抛
   * DisputeVerdictError。不在标记状态——从未标记、已撤销过（含并发下
   * 同时撤销时输的那一次）——抛 BadFaithFlagStateError。被挡下时什么都
   * 不写：校验先于存储。requesterId 形状不合法同样按冲突拒绝（没有这样
   * 的 Requester，谈不上标记中），不交给存储。
   */
  revokeBadFaithFlag(
    operatorId: string,
    requesterId: string,
    reason: unknown,
  ): Promise<void>;
  /**
   * 该 Requester 的全部 Bad-faith Flag 事件，按发生顺序升序（#438 拆
   * 1/3），id 形状不合法时返回空数组。只给 Operator 侧的页面与命令用：
   * 事件里的理由不下发给 Worker（#439 只做中性提示）。
   */
  badFaithFlagEventsFor(requesterId: string): Promise<BadFaithFlagEvent[]>;
  /**
   * 该 Assignment 的全部裁决驳回留痕，按 seq 升序（#3645 起运营证据页
   * 按单读），id 形状不合法或没有留痕时返回空数组。只给 Operator 侧的
   * 页面用：被驳回的那次提交（种类、拆分比例、提交人与时刻）连同驳回
   * 人与驳回时刻，不下发给 Worker / Requester。
   */
  verdictRejectionsFor(
    assignmentId: string,
  ): Promise<DisputeVerdictRejection[]>;
}

function errorNameOf(error: unknown): string {
  return error instanceof Error ? error.name : typeof error;
}

/**
 * Dispute 门面的站内通知（#1781）：Requester 一侧按 ADR 0007 的
 * recipientsFor 展开（个人发本人、Organization 发发布 Member 或管理员），
 * Worker 另发 workerId。notifier 未注入时整段跳过（10 处既有测试都没传）；
 * 发送骨架见 publishDisputeToEach：查收件人或 publish 失败都只记日志，
 * 不影响命令结果（confirmVerdict 此时已动账）。
 */
async function notifyDisputeEvent(
  notifier: Notifier | undefined,
  repo: DisputesDeps["repo"],
  assignment: Assignment,
  kind: "disputeOpened" | "disputeResolved",
): Promise<void> {
  if (notifier === undefined) {
    return;
  }
  await publishDisputeToEach(
    notifier,
    kind,
    assignment,
    () => recipientsFor({ repo }, assignment.requesterId, assignment.jobId),
    [assignment.workerId],
  );
}

export function createDisputes(deps: DisputesDeps): Disputes {
  const { clock, repo, store, photos } = deps;

  // 提成局部函数：submitMoneyVerdict 直接调用，不依赖 this（门面方法被解构后照样可用）
  async function ensure(assignmentId: string): Promise<DisputeRecord> {
    const existing = await store.get(assignmentId);
    if (existing !== undefined) {
      return existing;
    }
    const assignment = await repo.getAssignment(assignmentId);
    if (assignment === undefined) {
      throw new DisputeStateError(assignmentId, "assignment not found");
    }
    try {
      return await store.create({
        assignmentId,
        jobId: assignment.jobId,
        photoRefs: [],
      });
    } catch (error) {
      // 并发 ensure：另一个调用刚建了同一条记录，读回来用
      if (error instanceof DisputeAlreadyExistsError) {
        const raced = await store.get(assignmentId);
        if (raced !== undefined) {
          return raced;
        }
      }
      throw error;
    }
  }

  return {
    get(assignmentId) {
      return store.get(assignmentId);
    },

    listAll() {
      return store.listAll();
    },

    listFinanceConfirmedRefundsBetween(from, to) {
      return store.listFinanceConfirmedRefundsBetween(from, to);
    },

    listPendingAcceptancePage(params) {
      return store.listPendingAcceptancePage(params);
    },

    overturnedNoShowAssignmentIds(ids) {
      return store.overturnedNoShowAssignmentIds(ids);
    },

    resolvedAssignmentIds(ids) {
      return store.resolvedAssignmentIds(ids);
    },

    findByPhotoRef(ref) {
      return store.findByPhotoRef(ref);
    },

    ensure,

    async recordRaise(workerId, assignmentId, parsed) {
      // 先读 Assignment（新建记录要 jobId），再上传照片、最后写记录：
      // 每一步失败时最多多出几张没有记录引用的照片，不会出现记录里引用
      // 了不存在照片的半个状态（#427 decided 的失败降级顺序）。
      const assignment = await repo.getAssignment(assignmentId);
      if (assignment === undefined) {
        throw new DisputeStateError(assignmentId, "assignment not found");
      }
      // 门面自检（#787 审查）：只有本单 Worker、且单子已进 disputed 才能写
      // 发起记录。现在命令层先调 marketplace.raiseDispute 已经挡住，这里再
      // 挡一次，防止以后调换顺序或有别的调用方直接调门面时，别人能往他人
      // 的 Dispute 记录写说明、上传照片。放在上传照片之前。
      if (assignment.workerId !== workerId) {
        throw new DisputeStateError(assignmentId, "not the assigned worker");
      }
      if (assignment.status !== "disputed") {
        throw new DisputeStateError(
          assignmentId,
          `assignment in status ${assignment.status}, not disputed`,
        );
      }
      const photoRefs: string[] = [];
      for (const photo of parsed.photos) {
        photoRefs.push(await putPhoto(photos, photo));
      }
      return store.recordRaise(assignmentId, {
        jobId: assignment.jobId,
        raisedBy: workerId,
        statement: parsed.statement,
        photoRefs,
      });
    },

    async openNoShowAppeal(workerId, assignmentId, statement) {
      // 说明的校验（纯函数）在碰存储之前：被挡下时不读库、不写记录。
      // statement 是命令层透传的外部输入，可能不是对象，交给
      // validateDisputeStatement 拒掉，不在这里抛 TypeError。
      const parsed = validateDisputeStatement(statement);
      const assignment = await repo.getAssignment(assignmentId);
      if (assignment === undefined) {
        throw new DisputeStateError(assignmentId, "assignment not found");
      }
      // 门面自检（同 recordRaise 的 #787 审查）：只有本单 Worker 能对自己
      // 的 No-show 申诉。放在写存储之前。
      if (assignment.workerId !== workerId) {
        throw new DisputeStateError(assignmentId, "not the assigned worker");
      }
      // 申诉期限（#2671）：判定（noShowAt）后 7×24 小时内可申诉，判断用
      // 严格大于——恰好到期仍可申诉。锁外判断没有 ABA 问题：noShowAt
      // 判定后不变，时间只往前走。没有 noShowAt 不在这里报错，仍交给
      // store 返回 undefined 走下面的「not judged no-show」。
      if (
        assignment.noShowAt !== undefined &&
        clock.now().getTime() >
          assignment.noShowAt.getTime() + NO_SHOW_APPEAL_WINDOW_MS
      ) {
        throw new DisputeStateError(assignmentId, "appeal window closed");
      }
      // 前置（withdrawn + noShowAt）、重复申诉（任何 kind 已有记录）与
      // kind 的写入都在 store.openNoShowAppeal（#2559）：返回 undefined
      // 即没判 No-show；冲突错误原样上抛，statement 不被覆盖。
      const record = await store.openNoShowAppeal({
        assignmentId,
        jobId: assignment.jobId,
        raisedBy: workerId,
        statement: parsed,
        photoRefs: [],
      });
      if (record === undefined) {
        throw new DisputeStateError(
          assignmentId,
          "assignment is not judged no-show",
        );
      }
      if (record.kind !== "noShow") {
        throw new DisputeStateError(assignmentId, "dispute kind is not noShow");
      }
      return record;
    },

    async resolveNoShowAppeal(operatorId, assignmentId, verdict) {
      // 白名单校验（纯函数）在碰存储之前：非法值不读库、不写任何东西。
      // verdict 是命令层透传的外部输入，运行时可能不是字符串。
      if (!isNoShowVerdictKind(verdict)) {
        throw new DisputeVerdictError(
          "no-show verdict must be one of noShowOverturned, noShowUpheld",
        );
      }
      // 先读 Assignment（通知要 workerId）：单子不存在时抛错、不写裁定。
      const assignment = await repo.getAssignment(assignmentId);
      if (assignment === undefined) {
        throw new DisputeStateError(assignmentId, "assignment not found");
      }
      // 前置（记录存在、kind = noShow、没裁过）与 verdict、审计、
      // resolvedAt 的写入都在 store.resolveNoShowAppeal（#2559）：
      // 返回 undefined 即「没有待裁定的 No-show 申诉」，什么都不写。
      const record = await store.resolveNoShowAppeal(assignmentId, {
        verdict,
        operatorId,
        at: clock.now(),
      });
      if (record === undefined) {
        throw new DisputeStateError(
          assignmentId,
          "dispute is not an unresolved no-show appeal",
        );
      }
      // 通知（#2733，ADR 0022）发专用 kind：Worker 收 noShowAppealResolved
      //（带 overturned）；Requester 一侧两种结果都收（#3312，CAN-031）：
      // 成立收 noShowOverturnedRequester，不成立收 noShowUpheldRequester
      // ——发单方要知道申诉的最终结果（No-show 是否维持、退款是否与
      // 自己有关），不能只在对 Worker 有利的结果下才知道。不复用 Worker
      // 的 noShowAppealResolved（文案是第二人称、跳 Worker 页），也不复用
      // publishDisputeToEach / notifyDisputeEvent：它们的 kind 只收
      // disputeOpened | disputeResolved，带不了 overturned。查收件人或
      // publish 失败都只记日志，不影响已写完的裁定（写法对齐 notifyNoShow）。
      if (deps.notifier !== undefined) {
        const event = { jobId: assignment.jobId, assignmentId: assignment.id };
        try {
          await deps.notifier.publish(assignment.workerId, {
            kind: "noShowAppealResolved",
            ...event,
            overturned: verdict === "noShowOverturned",
          });
        } catch (error) {
          console.error(
            `notification noShowAppealResolved ${assignment.id}: ${errorNameOf(error)}`,
          );
        }
        const requesterKind =
          verdict === "noShowOverturned"
            ? ("noShowOverturnedRequester" as const)
            : ("noShowUpheldRequester" as const);
        let requesters: string[];
        try {
          requesters = await recipientsFor(
            deps,
            assignment.requesterId,
            assignment.jobId,
          );
        } catch (error) {
          console.error(
            `notification ${requesterKind} ${assignment.id}: ${errorNameOf(error)}`,
          );
          return record;
        }
        for (const userId of requesters) {
          try {
            await deps.notifier.publish(userId, {
              kind: requesterKind,
              ...event,
            });
          } catch (error) {
            console.error(
              `notification ${requesterKind} ${assignment.id}: ${errorNameOf(error)}`,
            );
          }
        }
      }
      return record;
    },

    async submitMoneyVerdict(operatorId, assignmentId, verdict) {
      // 校验全部完成（纯函数）后才碰存储：被挡下时不留任何写入
      const workerBps =
        verdict.kind === "split" ? parseWorkerBps(verdict.workerBps) : undefined;
      // 理由的校验也在碰存储之前：晚于 ensure 的话，被挡下时已经多出一条
      // 空的 Dispute 记录。badFaith 在运行时可能不是对象（命令层把表单
      // 载荷透传进来），用 ?. 取 reason、交给 parseBadFaithReason 拒掉，
      // 不在这里抛 TypeError。
      const badFaithReason =
        verdict.badFaith === undefined
          ? undefined
          : parseBadFaithReason(verdict.badFaith?.reason);
      const assignment = await repo.getAssignment(assignmentId);
      if (assignment === undefined) {
        throw new DisputeStateError(assignmentId, "assignment not found");
      }
      if (assignment.status !== "disputed") {
        throw new DisputeStateError(
          assignmentId,
          `assignment in status ${assignment.status}, not disputed`,
        );
      }
      let flag: BadFaithFlagFields | undefined;
      if (badFaithReason !== undefined) {
        // 对象取已经读出的 Assignment 上的 requesterId，不多查库。形状不
        // 合法（含 NUL）时 fail-closed 拒绝：不拿它去拿锁、写事件。
        if (!isPlausibleId(assignment.requesterId)) {
          throw new DisputeStateError(
            assignmentId,
            "requester id is not plausible for a bad-faith flag",
          );
        }
        flag = { requesterId: assignment.requesterId, reason: badFaithReason };
      }
      await ensure(assignmentId);
      const next = await store.submitVerdict(assignmentId, {
        verdictKind: verdict.kind,
        workerBps,
        submittedBy: operatorId,
        submittedAt: clock.now(),
      }, flag);
      if (next === undefined) {
        // 已提交过（终局），含并发下同时提交
        throw new DisputeStateError(
          assignmentId,
          "a verdict has already been submitted",
        );
      }
      return next;
    },

    async orderRework(operatorId, assignmentId) {
      const assignment = await repo.getAssignment(assignmentId);
      if (assignment === undefined) {
        throw new DisputeStateError(assignmentId, "assignment not found");
      }
      if (assignment.status !== "disputed") {
        throw new DisputeStateError(
          assignmentId,
          `assignment in status ${assignment.status}, not disputed`,
        );
      }
      await ensure(assignmentId);
      // 留痕与转移 Assignment 在存储层的同一个原子写入里完成（#785）：
      // expected 按快照造（下一状态是「退回 rejected」，不加打回条目、
      // 保留 disputedAt，由存储层只改 status 实现）。存储层拿锁后按
      // Assignment 现状重新核对，与财务确认谁先拿到锁谁生效，后到的一
      // 方失败、什么都不写——不再有「留痕已写、尚未转移」的中间状态，
      // 也就不需要补偿撤回（原 clearReworkOrder 已删）。
      const next = await store.orderReworkAndReject(
        assignmentId,
        {
          reworkOrderedBy: operatorId,
          reworkOrderedAt: clock.now(),
        },
        preconditionOf("disputed", assignment),
      );
      if (next === undefined) {
        // Assignment 已不在 disputed（含并发下被推进）、已下过 Rework
        //（同一个 Dispute 只能一次）或已提交裁决
        throw new DisputeStateError(
          assignmentId,
          "assignment is no longer disputed, or a rework order or verdict has already been recorded",
        );
      }
      return next;
    },

    async escalate(requesterId, assignmentId, actorId) {
      // 前置全部检查完才碰仓库：被挡下时不留任何写入。不调 ensure、
      // 不新建记录（终裁沿用 Rework 时 ensure 建的那一条）。「escalate
      // 过」的权威留痕是记录上的 escalatedAt / escalatedBy（#1349），
      // 读取端另有 #1294 的状态推断兜底（多实例下只靠持久化状态）。
      const assignment = await repo.getAssignment(assignmentId);
      // 不存在与非本人同一个错、放在状态检查之前（#803 审查）：别人的
      // 单不论处在什么状态，都只拿到 Access 错，拿不到状态信息。
      if (assignment === undefined || assignment.requesterId !== requesterId) {
        throw new DisputeAccessError(assignmentId);
      }
      if (assignment.status !== "evidenceSubmitted") {
        throw new DisputeStateError(
          assignmentId,
          `assignment in status ${assignment.status}, not evidenceSubmitted`,
        );
      }
      if (assignment.disputedAt === undefined) {
        throw new DisputeStateError(
          assignmentId,
          "assignment has never been disputed",
        );
      }
      const record = await store.get(assignmentId);
      if (record === undefined || record.reworkOrderedAt === undefined) {
        throw new DisputeStateError(
          assignmentId,
          "no rework order on this dispute",
        );
      }
      // 送回 disputed：保留原 disputedAt（终裁还是同一次 Dispute，#547）。
      // 返回 undefined 说明与 72 小时自动 Acceptance 并发时输了（快照上的
      // evidenceSubmitted 已被推进），抛错交由上层处理。
      const moved = await repo.transitionAssignment(
        { ...assignment, status: "disputed" },
        preconditionOf("evidenceSubmitted", assignment),
      );
      if (moved === undefined) {
        throw new DisputeStateError(
          assignmentId,
          "assignment is no longer evidenceSubmitted",
        );
      }
      // 先改状态再写留痕（#1349）：顺序反了会撞 72h 自动 Acceptance，留下
      // 「交过终裁」但单子没进 disputed 的错记录。写留痕撞上已交过（并发
      // 第二次，状态已由先到的那次推进）时返回 undefined，静默跳过——
      // 不需要 orderRework 那样的撤回逻辑；写不进去（库故障）时只记日志、
      // 照常返回——状态已推进，抛错会让 Requester 以为没交成、重试只拿到
      // DisputeStateError，也会漏掉下面的通知；读取端仍有 #1294 的推断兜底。
      try {
        await store.recordEscalation(assignmentId, {
          escalatedBy: actorId,
          escalatedAt: clock.now(),
        });
      } catch (error) {
        const errorName = error instanceof Error ? error.name : typeof error;
        console.error(`dispute escalation trail ${assignmentId}: ${errorName}`);
      }
      // Requester 主动送回 Dispute 也算一条进入路径（#1781）：通知双方
      await notifyDisputeEvent(deps.notifier, repo, assignment, "disputeOpened");
      return moved;
    },

    async confirmVerdict(financeOperatorId, assignmentId, expectedSubmittedAt) {
      const record = await store.get(assignmentId);
      if (record === undefined) {
        throw new DisputeStateError(assignmentId, "no dispute record");
      }
      // 只有资金类裁决走确认（两步、留确认痕）；Rework 在 orderRework
      // 立即生效、不写 verdictKind 也不结案，没有可确认的东西
      if (record.verdictKind === undefined || record.verdictKind === "rework") {
        throw new DisputeStateError(
          assignmentId,
          "no money verdict pending confirmation",
        );
      }
      // 按读到的那次提交记账（#2395 防ABA）：传入的提交时刻与刚读到的
      // 不等（读到之后被驳回并重新提交，或读的就是旧快照）时，直接拒绝
      // ——不进存储层，账本与确认留痕都不写。提交时刻缺失的数据残缺
      // 记录无从核对，同样拒绝。
      if (
        record.submittedAt === undefined ||
        (expectedSubmittedAt !== undefined &&
          record.submittedAt.getTime() !== expectedSubmittedAt.getTime())
      ) {
        throw new DisputeStateError(
          assignmentId,
          "verdict was resubmitted after it was read",
        );
      }
      // 四眼原则（#1512，#1608）：确认人不能是提交人本人。这里是按
      // 刚读到的记录做的快速检查（省掉下面的读 job / assignment）；
      // 权威判断在存储层的原子操作里（confirmWithEntries），记录是
      // 旧快照时由下面 next === undefined 的重读分支兜住。
      if (record.submittedBy === financeOperatorId) {
        throw new DisputeSelfConfirmationError(assignmentId);
      }
      const job = await repo.getJob(record.jobId);
      const assignment = await repo.getAssignment(assignmentId);
      // 外键下不该发生；读不到按 fail-closed 拒绝，不用 undefined 算账
      if (job === undefined || assignment === undefined) {
        throw new DisputeStateError(assignmentId, "job or assignment not found");
      }
      // 重查 Assignment 仍在 disputed（#778 验收时序）：Rework 完成转移后
      // 另一路才写成功的裁决不能确认（守卫必须在 confirmWithEntries 之前，
      // 否则账本已写入）。读检查和确认之间的严格并发窗口由存储层的原子
      // 判断关掉（#785）：confirmWithEntries 在同一事务里锁 Assignment
      // 并要求仍是 disputed，拿不到就整体不写
      if (assignment.status !== "disputed") {
        throw new DisputeStateError(
          assignmentId,
          `assignment in status ${assignment.status}, not disputed`,
        );
      }
      const at = clock.now();
      const entries = disputeSettlementEntries({
        kind: record.verdictKind,
        workerBps: record.workerBps,
        job,
        assignment,
        at,
      });
      // #437：只有全退 Requester 给 Worker 记 Dispute 败诉事件（拆分、
      // 全付、Rework 都不记，GLOSSARY「Reliability」），时刻与 confirmedAt
      // 同一个 clock.now()。裁决种类的取舍在门面，存储层不判断。
      const lossEvent: DisputeLossEvent | undefined =
        record.verdictKind === "refundRequester"
          ? { workerId: assignment.workerId, assignmentId, at }
          : undefined;
      const next = await store.confirmWithEntries(
        assignmentId,
        {
          confirmedBy: financeOperatorId,
          confirmedAt: at,
          resolvedAt: at,
          // 按读到的那次提交记账（#2395）：调用方没传就用刚读到的提交
          // 时刻（上面的守卫已保证非空），存储层在锁内核对
          expectedSubmittedAt: expectedSubmittedAt ?? record.submittedAt,
        },
        entries,
        lossEvent,
      );
      if (next === undefined) {
        // 存储层拒绝：已确认过（终局）、还没提交、并发下同时确认、提交
        // 时刻对不上（读之后被驳回并重新提交），或四眼原则。最后一种
        // 只有读到的记录是旧快照时才会走到这里（上面的快速检查已经放
        // 行），重读一次区分——路由按 error.name 把它和「状态不允许」
        // 分开映射，不能笼统抛 DisputeStateError。
        const latest = await store.get(assignmentId);
        if (latest?.submittedBy === financeOperatorId) {
          throw new DisputeSelfConfirmationError(assignmentId);
        }
        throw new DisputeStateError(
          assignmentId,
          "verdict is not pending confirmation",
        );
      }
      // 只在财务确认成功后通知双方（#1781）：提交裁决、四眼被拒、存储层
      // 拒绝的分支都在上面抛错，走不到这里
      await notifyDisputeEvent(
        deps.notifier,
        repo,
        assignment,
        "disputeResolved",
      );
      return next;
    },

    async rejectVerdict(
      financeOperatorId,
      assignmentId,
      expectedSubmittedAt,
      reason,
    ) {
      // 校验全部完成（纯函数）后才碰存储：原因非法时不读记录、不写留痕
      const parsedReason = parseVerdictRejectionReason(reason);
      const record = await store.get(assignmentId);
      if (record === undefined) {
        throw new DisputeStateError(assignmentId, "no dispute record");
      }
      // 只有资金类裁决可驳回：没提交过（含只下过 Rework——立即生效、
      // 不写 verdictKind）或已确认（终局）都没有可驳回的东西
      if (record.verdictKind === undefined || record.verdictKind === "rework") {
        throw new DisputeStateError(
          assignmentId,
          "no money verdict pending confirmation",
        );
      }
      if (record.confirmedAt !== undefined) {
        throw new DisputeStateError(assignmentId, "verdict already confirmed");
      }
      // 按读到的那次提交驳回（#2407 防ABA）：传入的提交时刻与刚读到的
      // 不等（读到之后被驳回并重新提交，或读的就是旧快照）时，直接拒绝
      // ——不进存储层，驳回留痕不写。写法同 confirmVerdict 的守卫（排
      // 在四眼检查之前）。
      if (
        expectedSubmittedAt !== undefined &&
        (record.submittedAt === undefined ||
          record.submittedAt.getTime() !== expectedSubmittedAt.getTime())
      ) {
        throw new DisputeStateError(
          assignmentId,
          "verdict was resubmitted after it was read",
        );
      }
      // 四眼原则（同确认一条规则）：驳回人不能是提交人本人。按刚读到的
      // 记录做快速检查，权威判断在存储层的原子操作里（rejectSubmitted），
      // 记录是旧快照时由下面 undefined 的重读分支兜住。
      if (record.submittedBy === financeOperatorId) {
        throw new DisputeSelfConfirmationError(assignmentId);
      }
      // 提交时刻缺失的数据残缺记录无从按「读到的提交」驳回，拒绝
      if (record.submittedAt === undefined) {
        throw new DisputeStateError(assignmentId, "verdict submission is incomplete");
      }
      const next = await store.rejectSubmitted(assignmentId, {
        // 没传时按刚读到的提交驳回（守卫已保证非空）；传了且守卫放行
        // 说明与读到的一致
        expectedSubmittedAt: expectedSubmittedAt ?? record.submittedAt,
        rejectedBy: financeOperatorId,
        rejectedAt: clock.now(),
        ...(parsedReason === undefined ? {} : { reason: parsedReason }),
      });
      if (next === undefined) {
        // 存储层拒绝：没有记录、未提交、已确认、Assignment 不在
        // disputed、提交时刻对不上，或四眼原则。最后一种只有读到的记录
        // 是旧快照时才会走到这里（上面的快速检查已经放行），重读一次
        // 区分——路由按 error.name 把它和「状态不允许」分开映射。
        const latest = await store.get(assignmentId);
        if (latest?.submittedBy === financeOperatorId) {
          throw new DisputeSelfConfirmationError(assignmentId);
        }
        throw new DisputeStateError(
          assignmentId,
          "verdict is not pending confirmation",
        );
      }
      return next;
    },

    async revokeBadFaithFlag(operatorId, requesterId, reason) {
      // 校验全部完成（纯函数）后才碰存储：被挡下时不留任何写入
      const parsedReason = parseBadFaithReason(reason);
      // 形状不合法的 id fail-closed（同 submitMoneyVerdict）：不交给存储
      if (!isPlausibleId(requesterId)) {
        throw new BadFaithFlagStateError();
      }
      // 「是否标记中」只看这个 Requester 的最后一条事件，由存储在锁内
      // 判断（PG 是事务级 advisory lock）；并发的另一次撤销返回 false
      const revoked = await store.revokeBadFaithFlag({
        requesterId,
        operatorId,
        reason: parsedReason,
        at: clock.now(),
      });
      if (!revoked) {
        throw new BadFaithFlagStateError();
      }
    },

    badFaithFlagEventsFor(requesterId) {
      return store.badFaithFlagEventsFor(requesterId);
    },

    verdictRejectionsFor(assignmentId) {
      return store.verdictRejectionsFor(assignmentId);
    },
  };
}
