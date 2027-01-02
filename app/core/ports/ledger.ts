// 账本的持久化端口 LedgerRepository（#466 从 ports.ts 拆出；条目类型在 ../ledger.ts）。

import type { AdditionalBonus, NewAdditionalBonus } from "../additional-bonus";
import type { LedgerEntry, NewLedgerEntry } from "../ledger";
import type { Cents } from "../money";
import type { NewRecoveryAction, RecoveryAction } from "../recovery-actions";
import type { GatewayRefundStatus } from "./payments";
// 值 import（PAYMENT_FEE_ACCOUNT）：refundEntrySource 要认支付手续费科目。
// payment-fee 对 ports 只 import 类型，运行期不成环。
import { PAYMENT_FEE_ACCOUNT } from "../payment-fee";

/** 已对 PaymentIntent 发出的网关退款（gateway_refunds，#862）。 */
export interface GatewayRefundRecord {
  /** 一条退款分录最多一条未作废的退款记录（部分唯一索引约束，#2342）。 */
  ledgerEntryId: string;
  jobId: string;
  paymentIntentId: string;
  amount: Cents;
  /** 网关返回的退款参考号。 */
  reference: string;
  /**
   * 退款发出时刻（#2342）：recordGatewayRefund 不传时是写入当时，登记
   * 外部退款时是登记时刻（at）。作废记录的 refunded_at 取它。
   */
  createdAt?: Date;
  /**
   * 该退款号在 gateway_refund_events 里的最新状态（#2946，Stripe 退款
   * pending 时显示退款处理中）：只由 listGatewayRefundOutcomes /
   * listGatewayRefundParts 填，网关上还没有事件行时不带（读侧与写侧
   * 共用本类型，recordGatewayRefund 不写它）。
   */
  gatewayStatus?: GatewayRefundStatus;
}

/**
 * voidGatewayRefund 的输入（gateway_refund_voids，#2342）：refund.failed
 * 之后把一条已发出的网关退款作废，分录回到待派发、下一轮重新派发。
 */
export interface GatewayRefundVoidInput {
  /** 要作废的退款分录。 */
  ledgerEntryId: string;
  /** 要作废的那笔退款：该分录当前未作废行的 reference。 */
  refundId: string;
  /** 执行作废的 Operator。 */
  operatorId: string;
  /** Operator 写明的原因（自由文本，不进日志）。 */
  reason: string;
  /** 作废时刻，写进 gateway_refunds.voided_at 与 gateway_refund_voids.at。 */
  at: Date;
}

/**
 * 一条分录的作废次数（REF-039：重派时幂等键追加 `:v<n>` 后缀，n 是
 * 这笔退款已作废的次数）。按路径 / 来源分开数（#3697 sandcastle:decided）：
 * 每个幂等键只在它自己那笔退款被作废时才变化，重试之间保持稳定。
 */
export type GatewayRefundVoidCounts = {
  /** 原路径退款的作废次数（作废号不属于该分录任何一条 gateway_refund_parts）。 */
  refunds: number;
  /** 拆分路径按 PaymentIntent 分开计的作废次数，键是 paymentIntentId。 */
  parts: Map<string, number>;
};

/**
 * 一条退款分录的退避状态（#3634、#3776，refund_dispatch_attempts）：次数、
 * 下次重试时间、上次错误类别，以及余额不足的换键计数（按分录记，只往
 * 前推：网关每答一次 balance_insufficient 推到「答的那把键 + 1」，别的
 * 失败至少保持在这轮用的那把键，见 recordRefundDispatchAttempt）。单独
 * get 与批量 list 读回同一个形状。只放次数、时间和错误类别，不放金额
 * 或个人数据。
 */
export type RefundDispatchAttempt = {
  /** 已失败的派发次数。 */
  attempts: number;
  /** 下次允许派发的时刻。 */
  nextAttemptAt: Date;
  /** 上次失败的错误类别。 */
  lastErrorKind: string;
  /** 余额不足的换键计数：派发规则按它给幂等键追加 `:b<n>`。 */
  balanceRetryN: number;
};

/**
 * 已作废退款号被网关重放时的限频和退避状态（#3690，refund.failed 派发
 * 规则用）：一条分录一行。它不是事实来源——事实在 gateway_refund_voids
 * 和网关事件上；这张表丢了最多多告警一次、多调一次网关，不影响账。
 * 只放 id、时间和次数，不放金额或个人数据。
 */
export type GatewayRefundReplayHold = {
  /** 这条退款分录的 id（主键）。 */
  ledgerEntryId: string;
  /** 本轮命中的作废退款号。网关回的是另一个作废号就算新一轮，状态重置。 */
  refundId: string;
  /** 这轮上一次告警的时刻（告警限频按它算）。 */
  alertedAt: Date;
  /** 下一次允许为这条分录调网关的时刻（退避按它算）。 */
  nextAttemptAt: Date;
  /** 这轮已经重试的次数。 */
  attempts: number;
};

/**
 * 退款分录超出 PaymentIntent 可退余额、没退出去的差额
 * （gateway_refund_shortfalls，#1036）：终止状态，等人工处理，不重试。
 * 没有网关 reference——这部分根本没调网关。
 */
export interface GatewayRefundShortfallRecord {
  /** 幂等键就是分录 id：一条退款分录最多一条差额记录。 */
  ledgerEntryId: string;
  jobId: string;
  paymentIntentId: string;
  /** 退款分录金额（含 Service Fee，与网关退款口径一致）。 */
  entryAmount: Cents;
  /** 这次实际退出去的金额（封顶到可退余额之后）。 */
  refundedAmount: Cents;
  /** 没退出去的差额：entryAmount - refundedAmount。 */
  shortfall: Cents;
}

/**
 * 一条退款分录退到一笔 PaymentIntent 上的拆分（gateway_refund_parts，
 * #2042，ADR 0018）：一个 Job 的钱可能来自首次付款和几笔 Top-up，退款
 * 按资金来源退时一条分录拆到多笔付款上，幂等键是
 * (ledgerEntryId, paymentIntentId)。amount 含 Service Fee，与
 * gateway_refunds 口径一致。
 */
export interface GatewayRefundPartRecord {
  ledgerEntryId: string;
  jobId: string;
  paymentIntentId: string;
  amount: Cents;
  /** 网关返回的退款参考号。 */
  reference: string;
  createdAt: Date;
  /**
   * 该退款号在 gateway_refund_events 里的最新状态（#2946）：只由
   * listGatewayRefundOutcomes / listGatewayRefundParts 填，网关上还没
   * 有事件行时不带（recordGatewayRefundPart 不写它）。
   */
  gatewayStatus?: GatewayRefundStatus;
}

/**
 * listVoidableGatewayRefunds 的行（#2343）：一个 Job 里还没作废的网关
 * 退款（gateway_refunds 和 gateway_refund_parts 两类，作废命令与登记页
 * 从这里挑要作废的退款）。refundId 是两条表的 reference；status 是该
 * 退款号在 gateway_refund_events 里的最新状态（refund_id 是主键、一个
 * 退款号只有一行），没有事件时为 null。
 */
export interface VoidableGatewayRefund {
  ledgerEntryId: string;
  refundId: string;
  amount: Cents;
  createdAt: Date;
  status: GatewayRefundStatus | null;
}

/**
 * 网关外退款登记（gateway_refund_registrations，#1995，ADR 0018）：钱已在
 * Stripe 后台手工退了、平台没记录时，Operator 把退款号登记到一条退款
 * 分录上。amount 含 Service Fee，与 gateway_refunds 口径一致。
 */
export interface ExternalRefundRegistration {
  ledgerEntryId: string;
  jobId: string;
  paymentIntentId: string;
  amount: Cents;
  /** Stripe 退款号，全平台只能登记一次。 */
  refundId: string;
  /** Operator 写明的原因（自由文本，不进日志）。 */
  reason: string;
  operatorId: string;
  /** 登记时刻，也是 gateway_refunds 那条记录的 created_at。 */
  at: Date;
  /**
   * 首次付款上的部分退款（#2274）：Stripe 退款金额小于分录金额、Operator
   * 已确认差额时带上，registerExternalRefund 同一事务写
   * gateway_refund_shortfalls。差额是终止状态，不自动补退。此时 amount
   * 等于 refundedAmount。registerExternalRefundPart 不读这个字段。
   */
  shortfall?: {
    entryAmount: Cents;
    refundedAmount: Cents;
    shortfall: Cents;
  };
}

/**
 * registerExternalRefund 的结果：duplicateRefundId——退款号已登记过或已
 * 是派发规则写的 gateway_refunds.reference；alreadyRecorded——分录已有
 * 网关退款、差额或拆分记录。失败时什么都不写。
 */
export type ExternalRefundRegistrationResult =
  { ok: true } | { ok: false; reason: "duplicateRefundId" | "alreadyRecorded" };

/**
 * Guarantee 线下转账登记（guarantee_offline_transfers，#3055）：Guarantee
 * 赔付原路退款失败（failed / canceled）后，财务登记「已线下转账」的
 * 兜底通道。amount 含 Service Fee，与 Guarantee 赔付分录口径一致。
 * 不复用 ExternalRefundRegistration（ADR 0018）：那边要填 Stripe 退款号
 * 并调网关核对已成功，且只收没有任何网关记录的分录。
 */
export interface GuaranteeOfflineTransfer {
  ledgerEntryId: string;
  jobId: string;
  amount: Cents;
  /** 线下转账的银行日，YYYY-MM-DD（新西兰当地日）。 */
  transferDate: string;
  /** 银行流水号 / 转账凭据（自由文本，不进日志）。 */
  bankReference: string;
  /** Operator 的备注（自由文本，不进日志）。 */
  note: string;
  operatorId: string;
  /** 登记时刻。 */
  at: Date;
}

/** 退款分录的出资来源（#2196）：按分录的 from 账户判定，不按账本 memo
 * 字符串——memo 还有 "Refund Secured Amount (Abandonment)" 这样的变体。
 * 登记页按它显示本地化标签（common.term.jobPrice / common.term.serviceFee），
 * 不再显示 memo 原文。paymentFee 是支付手续费（#2966，ADR 0033 §6），
 * 分录由 #2880 的下一张子票生成，登记页的标签也在那张票补上。 */
export type RefundEntrySource = "jobPrice" | "serviceFee" | "paymentFee";

/** 按 from 账户判定出资来源：FEE 是平台服务费，PAYMENT_FEE 是支付手续
 * 费（#2966），SECURED: 前缀（托管给本 Job 的工单价格）是工单价格，
 * 其他来源抛错——候选查询的 where 已把 fromAccount 限到这三类，走到
 * 别的值说明形状口径漏了，显式失败而不是默认归到工单价格（#2230）。
 * PG 适配器与内存实现共用这一份映射。 */
export function refundEntrySource(fromAccount: string): RefundEntrySource {
  if (fromAccount === "FEE") {
    return "serviceFee";
  }
  if (fromAccount === PAYMENT_FEE_ACCOUNT) {
    return "paymentFee";
  }
  if (fromAccount.startsWith("SECURED:")) {
    return "jobPrice";
  }
  throw new Error(
    `refund entry source is unknown for from account ${JSON.stringify(fromAccount)}`,
  );
}

/**
 * 退款派发退避状态的输入不合法（#3634：id / 错误类别要非空串，时间要
 * 是有效的 Date）。校验与 InMemory / PG 两个实现共用（写法同 audit-log
 * 的 AuditEntryInvalidError）：不然内存放行、PG 撞库抛 5xx，合约就对
 * 不上了。
 */
export class RefundDispatchAttemptInvalidError extends Error {
  constructor(field: string, reason: string) {
    super(`invalid refund dispatch attempt ${field}: ${reason}`);
    this.name = "RefundDispatchAttemptInvalidError";
  }
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === "string" && v.length > 0;
}

/** 时间必须是有效的 Date：类型撒谎（运行期传了别的）或 new Date(垃圾)
 * 的 Invalid Date 都拒，两个实现在写库之前一起挡。 */
function isValidDate(v: unknown): v is Date {
  return v instanceof Date && !Number.isNaN(v.getTime());
}

/**
 * 写入前校验一条退避记录（#3634），不合法抛
 * RefundDispatchAttemptInvalidError。在两个实现的写库之前调用：被拒时
 * 不碰存储，不留任何状态。
 */
export function validateRefundDispatchAttemptInput(input: {
  ledgerEntryId: string;
  jobId: string;
  nextAttemptAt: Date;
  errorKind: string;
  at: Date;
  balanceRetryNUsed: number;
  balanceInsufficient?: boolean;
}): void {
  if (
    !(
      Number.isSafeInteger(input.balanceRetryNUsed) &&
      input.balanceRetryNUsed >= 0
    )
  ) {
    throw new RefundDispatchAttemptInvalidError(
      "balanceRetryNUsed",
      `must be a non-negative integer, got ${String(input.balanceRetryNUsed)}`,
    );
  }
  if (
    input.balanceInsufficient !== undefined &&
    typeof input.balanceInsufficient !== "boolean"
  ) {
    throw new RefundDispatchAttemptInvalidError(
      "balanceInsufficient",
      `must be a boolean, got ${String(input.balanceInsufficient)}`,
    );
  }
  if (!isNonEmptyString(input.ledgerEntryId)) {
    throw new RefundDispatchAttemptInvalidError(
      "ledgerEntryId",
      `must be a non-empty string, got ${JSON.stringify(input.ledgerEntryId)}`,
    );
  }
  if (!isNonEmptyString(input.jobId)) {
    throw new RefundDispatchAttemptInvalidError(
      "jobId",
      `must be a non-empty string, got ${JSON.stringify(input.jobId)}`,
    );
  }
  if (!isNonEmptyString(input.errorKind)) {
    throw new RefundDispatchAttemptInvalidError(
      "errorKind",
      `must be a non-empty string, got ${JSON.stringify(input.errorKind)}`,
    );
  }
  if (!isValidDate(input.at)) {
    throw new RefundDispatchAttemptInvalidError(
      "at",
      `must be a valid Date, got ${JSON.stringify(input.at)}`,
    );
  }
  if (!isValidDate(input.nextAttemptAt)) {
    throw new RefundDispatchAttemptInvalidError(
      "nextAttemptAt",
      `must be a valid Date, got ${JSON.stringify(input.nextAttemptAt)}`,
    );
  }
}

/**
 * 校验 listPendingRefundEntries 的 now（#3634）：不传放行（行为与未加
 * 退避前一致），传了必须是有效的 Date，否则抛
 * RefundDispatchAttemptInvalidError——无效时间在内存里会悄悄不排除任何
 * Job、在 PG 里撞库报错，两边必须同口径拒绝。
 */
export function validateRefundDispatchListNow(now: Date | undefined): void {
  if (now !== undefined && !isValidDate(now)) {
    throw new RefundDispatchAttemptInvalidError(
      "now",
      `must be a valid Date when provided, got ${JSON.stringify(now)}`,
    );
  }
}

/** 还没有任何网关记录的退款分录（listRegistrableRefundEntries）。 */
export interface RegistrableRefundEntry {
  id: string;
  amount: Cents;
  at: Date;
  /** 账本分录的 memo 原文（#2094）。#2196 起登记页不再显示它（改按
   * source 显示本地化标签），保留给测试与对账查询。 */
  memo: string;
  /** 出资来源（refundEntrySource 的判定结果）。 */
  source: RefundEntrySource;
  /**
   * 登记路径（#2096）：original——原路径，分录产生时没有已生效 Top-up，
   * 一次登记全额退在首次付款上；split——拆分路径，该 Job 有 effectiveAt
   * 不晚于分录 at 的已生效 Top-up（与退款派发 #2087 的固定规则同一
   * 口径），按 PaymentIntent 逐笔登记到 gateway_refund_parts。判断看
   * Top-up 的生效时间，不看有没有 parts——拆分路径第一笔还没落记录时
   * 没有 parts。
   */
  path: "original" | "split";
  /** 已登记的金额：原路径 0；拆分路径是 gateway_refund_parts 的合计。 */
  registeredAmount: Cents;
  /** 还能登记的金额 = amount - registeredAmount。 */
  remainingAmount: Cents;
}

/**
 * Stripe 退款事件（gateway_refund_events，#1996 退款派发对账 3/6）：每个
 * Stripe 退款号一行，记 PaymentIntent、金额、发起方和最新状态。origin 是
 * 发起方：platform——退款 metadata 带 ledgerEntryId，是退款派发规则发出
 * 的；external——没带，例如 Stripe 后台手工退款、refundFailedJobPayment
 * 的自动全额退款。#2130（webhook 接退款事件）往里写，#2129（已退金额
 * 口径）从里读。
 */
export interface GatewayRefundEventInput {
  /** Stripe 退款号（re_…），全平台唯一。 */
  refundId: string;
  paymentIntentId: string;
  /** 退款金额（分，含 Service Fee，与 gateway_refunds 口径一致）。 */
  amount: Cents;
  origin: "platform" | "external";
  status: GatewayRefundStatus;
  /**
   * 事件时间：首次写入落 recorded_at，之后再写落 updated_at（早于已存
   * updated_at 的不落；已存 succeeded 后来的 pending / requires_action
   * 不论时间一律不落，REF-040）。
   */
  at: Date;
}

/**
 * recordGatewayRefundEvent 的结果：previousStatus 是写入前存储里的
 * status（首次写入为 undefined），status 是写入后存储里的 status。
 */
export interface GatewayRefundEventWriteResult {
  previousStatus: GatewayRefundStatus | undefined;
  status: GatewayRefundStatus;
}

/** 已落库的退款事件：领域字段同 GatewayRefundEventInput，at 落成 recordedAt / updatedAt。 */
export interface GatewayRefundEventRecord {
  refundId: string;
  paymentIntentId: string;
  amount: Cents;
  origin: "platform" | "external";
  status: GatewayRefundStatus;
  /** 首次写入那条事件的时间。 */
  recordedAt: Date;
  /**
   * 最近一次事件的时间；进入 failed / canceled 后不再变，已存 succeeded
   * 后来的 pending / requires_action 也不改它（REF-040）。
   */
  updatedAt: Date;
}

/** 账本只追加（#466 从 Repository 拆出）。 */
export interface LedgerRepository {
  appendLedgerEntry(entry: NewLedgerEntry): Promise<LedgerEntry>;
  listLedgerEntries(): Promise<LedgerEntry[]>;
  /**
   * 按单读分录（#3572）：jobId 匹配的全部条目，按 seq 升序（= 写入
   * 顺序）；不带 jobId 的分录不在其中，别的 Job 的分录不混进来。调用
   * 方不再整表读后自行过滤（#1101：查询次数不随全表分录数增长）。
   */
  listLedgerEntriesForJob(jobId: string): Promise<LedgerEntry[]>;
  /**
   * 按多张单批量读分录（#3572）：jobId 在 jobIds 里的全部条目，按 seq
   * 升序（= 写入顺序）；不带 jobId 的分录不在其中。形状非法的 id 忽略、
   * 空集合（或全部非法）返回 [] 且不查库。
   */
  listLedgerEntriesForJobs(
    jobIds: readonly string[],
  ): Promise<LedgerEntry[]>;
  /**
   * 按账户读分录（#3574）：from 或 to 在 accounts 里的全部条目，按 seq
   * 升序（= 写入顺序）；from、to 都命中只返回一次。不带 jobId 的分录
   * （打款、Recovery）也在其中。账户名含 `FEE`、`BONUS`、`GUARANTEE`
   * 等固定名（见 app/core/ledger.ts），不做 id 形状过滤；空数组返回 []
   * 且不查库，调用方不再整表读后自行过滤（#1101）。
   */
  listLedgerEntriesForAccounts(
    accounts: readonly string[],
  ): Promise<LedgerEntry[]>;
  /**
   * 时间窗内的 GUARANTEE 退款分录（#3863）：from = `GUARANTEE`、to 以
   * `REQUESTER:` 开头、带 jobId、at 落在半开区间 [from, to) 的全部条目，
   * 按 seq 升序（= 写入顺序）；等于 from 命中、等于 to 不命中。只供奖金
   * 候选页用，口径即 app/core/bonus-candidates.ts 条件 4 的质保一半——
   * 账本只增不删，按账户读 GUARANTEE 会随平台历史线性增长（#1101），
   * 当月之外的月份根本不看。to = GUARANTEE 的 Recovery 记回、
   * `GUARANTEE → PAYABLE:<workerId>` 的返修费不在其中。
   */
  listGuaranteeRefundEntriesBetween(
    from: Date,
    to: Date,
  ): Promise<LedgerEntry[]>;
  /**
   * 已处理完的退款分录 id 集合：gateway_refunds、
   * gateway_refund_shortfalls 两张表出现过的 id，并上 gateway_refund_parts
   * 合计已到分录金额的分录（#2088）——拆分路径只写 parts，合计满额即
   * 整条分录处理完，不并进来的话这些分录每轮都要重新查出资金来源和
   * parts 再算一遍，查询量随历史线性增长。退款派发靠这个集合跳过已
   * 处理的分录。parts 引用的分录在账本里查无（金额比不了）时不进集合。
   */
  listGatewayRefundEntryIds(): Promise<Set<string>>;
  /**
   * 全部已发出的网关退款记录（#2342 起不含已作废的行），调用方按
   * paymentIntentId 自行汇总出已退金额（#1036）。顺序不作约定；差额
   * 记录不在其中。
   */
  listGatewayRefunds(): Promise<GatewayRefundRecord[]>;
  /**
   * 待派发的退款分录（#1014），即退款派发规则每一轮的输入，按条件查出、
   * 不全表读。口径：①形状同原退款派发规则——jobId 非空、to 以 REQUESTER:
   * 开头、from 以 SECURED: 开头、等于 FEE，或新格式 Guarantee 赔付
   * （#3037，判断见 app/core/guarantee-refund.ts；带 by operator 的旧
   * 格式存量不在内）；②还没有处理完——不在 gateway_refunds（已作废的
   * 行不算，#2342）、
   * 不在 gateway_refund_shortfalls，
   * 且 gateway_refund_parts 合计 < 分录金额（与 listGatewayRefundEntryIds
   * 互补：那边是已处理集合，parts 不满额的仍算待派发）；③该 Job 有
   * paymentIntentId 不为空的付款记录——没有 PI 的分录派发不了，不排除
   * 的话限量之后会每轮占住前 limit 个名额，后面的分录饿死。按账本写入
   * 顺序（seq 升序）取前 limit 条；limit 不是正整数时直接返回空数组、
   * 不查库。
   *
   * now（#3634）：传了就再排除「同一 Job 有分录 next_attempt_at > now」
   * 的退款分录——同一 PaymentIntent 的其他分录一起暂停（退避中的分录
   * 先退会算错已退金额），到期后重新出现。排除在查询阶段做（一条 SQL
   * 带 NOT EXISTS），退避中的分录不占 limit 名额。不传 now 时不看退避
   * 状态，行为与未加退避前完全一致——claimJobRefundedNotice 的「还有
   * 待派发分录」判断不能排除退避中的分录，否则会把没处理完的 Job 当
   * 已退满、提前发 jobRefunded 通知。now 传了但不是有效的 Date 抛
   * RefundDispatchAttemptInvalidError，两个实现同口径。
   */
  listPendingRefundEntries(
    limit: number,
    now?: Date,
  ): Promise<(LedgerEntry & { jobId: string })[]>;
  /**
   * 记一条退款分录的可重试派发失败（#3634，refund_dispatch_attempts）：
   * 没有行就插入 attempts = 1，已有行把次数 +1，并覆盖下次重试时间、
   * 错误类别与更新时刻，返回累加后的次数（调用方按它算下一次指数退避
   * 间隔、判断是否超限转失败）。换键计数 balance_retry_n 按分录记，
   * 键只能往前推、不能往回退（#3776 人审）：写入值是
   * max(库里的值, balanceRetryNUsed + (balanceInsufficient ? 1 : 0))，没有
   * 行时就是括号里的那个值。
   * balanceRetryNUsed 必传，是这次调网关实际用的换键计数（键为原键时是
   * 0），不管这次失败是不是余额不足都传——行被别的进程清掉后重新记时，
   * 不传就会写回 0，下一轮用从没用过的原键，而这轮用的 :b<n> 可能已经
   * 把钱退了出去（超时、落记录失败）。balanceInsufficient 为 true 表示
   * 这次是平台余额不足：答余额不足的键没建出退款，计数再往前推一把；
   * 不传按不是。按用的那把键取大、不在库里的值上累加：多实例并发派发
   * 同一分录时，过期进程拿到旧键缓存的余额不足，不能把计数推过一把还
   * 没试过的键。balanceRetryNUsed 必须是非负整数、balanceInsufficient
   * 必须是布尔值。派发成功后由调用方 clear，不在这里联动。ledgerEntryId
   * / jobId / errorKind 非空串、at / nextAttemptAt 必须是有效的 Date，违反
   * 抛 RefundDispatchAttemptInvalidError；两个实现共用同一份校验
   * （validateRefundDispatchAttemptInput），校验在写库之前，被拒时不留任何
   * 状态。
   */
  recordRefundDispatchAttempt(input: {
    ledgerEntryId: string;
    jobId: string;
    nextAttemptAt: Date;
    errorKind: string;
    at: Date;
    balanceRetryNUsed: number;
    balanceInsufficient?: boolean;
  }): Promise<{ attempts: number }>;
  /**
   * 读一条退款分录当前的退避状态（#3634）。没记过（或已 clear）返回
   * null。
   */
  getRefundDispatchAttempt(
    ledgerEntryId: string,
  ): Promise<RefundDispatchAttempt | null>;
  /**
   * 按分录 id 批量读退避状态（#3776）：派发规则每轮对全部待派发分录只
   * 读一次（#1101），拿换键计数给幂等键加后缀。一条查询返回「分录 id →
   * 该分录的状态」。传空列表（或整理后没有合法 id）不查库、返回空 Map；
   * 没记过的分录与不存在的分录 id 都不在返回里。返回的对象可以随意改，
   * 不影响存储。顺序不作约定。
   */
  listRefundDispatchAttempts(
    ledgerEntryIds: readonly string[],
  ): Promise<Map<string, RefundDispatchAttempt>>;
  /**
   * 删一条退款分录的退避状态（#3634）：派发成功后调用，分录回到「无
   * 退避」。行不存在时什么都不做、不抛错。
   */
  clearRefundDispatchAttempt(ledgerEntryId: string): Promise<void>;
  /**
   * 退满的 Job 发 jobRefunded 站内通知前的占位（#3298、#3432）：多调度
   * 进程并发、或同一 Job 的分录被限量切到多轮派发时，同一个 Job 也只发
   * 一条。键由仓库在 claim 时取——该 Job 当前 seq 最大的那条退款分录
   * （形状同 listPendingRefundEntries，但不含「已处理」条件）的 id，
   * 不再由调用方按自己的待派发窗口传入：两个调度进程即使取到的窗口
   * 不同，对同一 Job 算出的键也相同，只有一个能占位成功。Job 后来又
   * 产生新的退款（先降价退一部分、再取消退剩余）会有新分录、新键，
   * 还能再发一条。该 Job 还有待派发的退款分录（与
   * listPendingRefundEntries 同一份口径，只是限定这个 Job、不限量）、
   * 已经占过（同键）、或没有任何退款分录，这三种情况都返回 null 且
   * 不写占位——跨批的第一轮自然不发，只在最后一轮发。成功时返回占到的
   * 键（lastEntryId）。
   *
   * expectedReferences（#3985）：调用方判断「退完了」时读到的这张 Job
   * 已登记的退款号集合（gateway_refunds 与 gateway_refund_parts 的
   * reference，不含已作废的）。传了就多核对一点：库里这个 Job 未作废
   * 的 reference 与传入集合完全一致，核对与占位之间不留窗口。哪一边多出
   * 或少掉退款号都返回 null、不写占位，之后用一致的集合还能占到。给不进
   * exclusive("advance") 锁的调用方（webhook 入口）用：读与占位之间财务
   * 可能登记一笔网关外退款，照旧集合判「差额已吸收」会提前发。对不上
   * 时这一轮不发，是已接受的代价——宁可漏发不可提前发：平台入口上
   * 没有差额的 Job，派发轮也不补（见 gateway-refund-events）。不传时
   * 跳过这项核对——派发轮末与登记在同一把锁里，轮中提交不了登记，而且
   * 它手上的 reference 是全局快照、不是单个 Job 的集合。
   */
  claimJobRefundedNotice(
    jobId: string,
    expectedReferences?: readonly string[],
  ): Promise<string | null>;
  /**
   * 按 Job 一次查出网关退款与退款差额记录（#1873）：详情页按每条退款
   * 分录的网关结果显示 Refunded / Refund processing。只返回给定 Job 的
   * 记录，两张表各最多一条 SQL；空 jobIds（或整理后全是非法形状的 id）
   * 直接返回空结果、不查库。顺序不作约定；同一分录可以两边都有
   * （封顶后部分退款，#1036）。
   */
  listGatewayRefundOutcomes(jobIds: readonly string[]): Promise<{
    refunds: GatewayRefundRecord[];
    shortfalls: GatewayRefundShortfallRecord[];
  }>;
  /**
   * 落一条网关退款记录；同一 ledgerEntryId 已有未作废记录时重复落幂等，
   * 不报错。作废后（该分录没有未作废行了）再落，写出的是一条新记录
   * （#2342，冲突目标只算未作废行的部分唯一索引）。
   */
  recordGatewayRefund(record: GatewayRefundRecord): Promise<void>;
  /**
   * 作废一条已发出的网关退款（gateway_refund_voids，#2342）：refund.failed
   * 之后把这条退款作废，分录回到待派发，派发规则下一轮重新派发。行不
   * 删（#2096 Q3=C），只置 voided_at，并在 gateway_refund_voids 追加一条
   * 作废记录（谁、何时、为什么），两处写进同一个事务。先在该分录的未
   * 作废 gateway_refunds 行里找 reference = refundId 的；没有再找该分录
   * 未作废的 gateway_refund_parts（#2343，Top-up 拆分路径）。找到就作废
   * 并返回 true；退款号不匹配或该分录已没有未作废行（已作废、或本来
   * 就没发过）时返回 false，两张表都不写。作废记录里留一份被作废的
   * 金额与 created_at（refunded_at），parts 的作废金额取 part 金额。
   *
   * 不校验操作者权限、24 小时窗口与退款事件状态——这些由命令层做。
   *
   * 已登记线下转账（guarantee_offline_transfers，#3055）的分录不可作废：
   * 该笔已视为「已线下转账」结清，本方法对其记录返回 false、什么都不写
   * （refunds 与 parts 两路一起挡，存储层兜底）。
   */
  voidGatewayRefund(input: GatewayRefundVoidInput): Promise<boolean>;
  /** 落一条退款差额记录；同一 ledgerEntryId 重复落幂等，不报错。 */
  recordGatewayRefundShortfall(record: GatewayRefundShortfallRecord): Promise<void>;
  /**
   * 落一条退款拆分记录（#2042）：同一 (ledgerEntryId, paymentIntentId)
   * 重复落幂等——返回已落的那条（第一次写入的）、不报错、不覆盖。
   */
  recordGatewayRefundPart(record: GatewayRefundPartRecord): Promise<GatewayRefundPartRecord>;
  /**
   * 按 Job 一次查出退款拆分记录（#2042）：资金来源查询按 Job 汇总每笔
   * PaymentIntent 已退多少。只返回给定 Job 的记录，一条 SQL；空 jobIds
   * （或整理后全是非法形状的 id）直接返回空结果、不查库。顺序不作约定。
   */
  listGatewayRefundParts(jobIds: readonly string[]): Promise<GatewayRefundPartRecord[]>;
  /**
   * 按退款号查所属 Job（#2946）：返回未作废的 gateway_refunds 或
   * gateway_refund_parts 记录（两条表的 reference 同为退款号）所属的
   * jobId，先查原路径、没有再查拆分路径；查不到（未知退款号、已作废、
   * 形状非法的退款号）返回 undefined。#2947 的 webhook 入口用它把
   * refund.updated / refund.succeeded 事件路由回所属 Job。
   */
  findGatewayRefundJobId(reference: string): Promise<string | undefined>;
  /**
   * 按 Job 一次查出可作废的退款（#2343，作废命令与登记页的候选列表）：
   * 该 Job 未作废的 gateway_refunds 行与 gateway_refund_parts 行，一条
   * SQL（两路 UNION ALL，各自按退款号 LEFT JOIN gateway_refund_events
   * 取最新状态，没有事件时 status 为 null）。已登记线下转账
   * （guarantee_offline_transfers，#3055）的分录不在结果里——该笔已
   * 视为结清，不能再作废。非法形状的 jobId 返回空结果、不查库；查询
   * 次数不随全平台数据量增长（#1101）。顺序不作约定。
   */
  listVoidableGatewayRefunds(jobId: string): Promise<VoidableGatewayRefund[]>;
  /**
   * 登记一笔 Guarantee 线下转账（guarantee_offline_transfers，#3055）：
   * Guarantee 赔付原路退款失败（failed / canceled）后财务登记「已线下
   * 转账」，该笔视为已退。同一 ledgerEntryId 只能登记一次：首次写入
   * 返回 recorded；UNIQUE 冲突（含并发）幂等返回 alreadyRecorded、
   * 不报错、不写第二行、第一笔原样保留。登记后该分录的失败退款不再
   * 可作废（见 voidGatewayRefund / listVoidableGatewayRefunds）。
   * 不写账本分录（对账页只看账本与打款，自然一致）；不校验操作者权限
   * 与退款失败状态——这些由命令层做（2/6）。
   */
  recordGuaranteeOfflineTransfer(
    input: GuaranteeOfflineTransfer,
  ): Promise<"recorded" | "alreadyRecorded">;
  /**
   * 按 Job 一次查出线下转账登记（#3055）：只返回给定 Job 的登记，一条
   * SQL；空 jobIds（或整理后全是非法形状的 id）直接返回空结果、不查库。
   * 查询次数不随全平台数据量增长（#1101）。顺序不作约定。
   */
  listGuaranteeOfflineTransfers(
    jobIds: readonly string[],
  ): Promise<GuaranteeOfflineTransfer[]>;
  /**
   * 按分录 id 批量查出已作废的网关退款号（#2374，refund.failed 重新
   * 派发的存储层）：gateway_refund_voids 里原路径（gateway_refunds）
   * 与拆分路径（gateway_refund_parts）的作废记录都在这张表上，一次
   * 查询返回「分录 id → 该分录作废记录里的退款号集合」。派发规则用它
   * 识别重放的旧退款号（同一分录作废后重新派发、再登记同一个退款号）。
   * 同一分录可以有多条作废记录（作废 → 重派 → 再作废），所以值是集合。
   * 传空列表（或整理后没有合法 id）不查库、返回空 Map；不存在的分录 id
   * 不在返回里。别的分录的作废号不混进来。顺序不作约定。
   */
  listGatewayRefundVoidedReferences(
    ledgerEntryIds: readonly string[],
  ): Promise<Map<string, Set<string>>>;
  /**
   * 按分录 id 批量读已作废退款号重放的限频和退避状态（#3690，
   * gateway_refund_replay_holds）：一条查询返回「分录 id → 该分录的
   * 状态」。每轮派发对全部待派发分录只批量读一次（#1101）。传空列表
   *（或整理后没有合法 id）不查库、返回空 Map；没存过状态的分录与不存在
   * 的分录 id 都不在返回里。返回的对象可以随意改，不影响存储。顺序不
   * 作约定。
   */
  listGatewayRefundReplayHolds(
    ledgerEntryIds: readonly string[],
  ): Promise<Map<string, GatewayRefundReplayHold>>;
  /**
   * 存一条分录的限频和退避状态（#3690）：按 ledger_entry_id upsert，
   * 已有行整行覆盖（四个字段全部换成传入的值），没有就插入，一条分录
   * 只会有一行。分录必须真实存在（外键指向 ledger_entries），否则由
   * 数据库拒绝。
   */
  saveGatewayRefundReplayHold(hold: GatewayRefundReplayHold): Promise<void>;
  /**
   * 按分录 id 批量统计 gateway_refund_voids 的作废次数（REF-039）：派发
   * 规则重派已作废的退款时，幂等键按它加 `:v<n>` 后缀。口径：数
   * gateway_refund_voids 行，同一退款号作废两次算 2；退款号属于该分录
   * 某条 gateway_refund_parts 的（作废行也算）归到该 part 的
   * PaymentIntent，否则归原路径 refunds。每轮派发对全部待派发分录只
   * 批量查一次（#1101）。空列表（或整理后没有合法 id）不查库、返回空
   * Map；没作废过的分录与不存在的分录 id 都不在返回里。顺序不作约定。
   */
  countGatewayRefundVoids(
    ledgerEntryIds: readonly string[],
  ): Promise<Map<string, GatewayRefundVoidCounts>>;
  /**
   * 落一条 Stripe 退款事件（gateway_refund_events，#1996）：同一 refundId
   * 首次写入插入，返回 { previousStatus: undefined }；再写只更新 status
   * 与 updated_at——origin / amount / payment_intent_id 首次写入后不改，
   * 返回写入前的 status。状态只前进（REF-040）：已经是 failed / canceled
   * （终态）的不再改回别的状态（行原样不动），已存 succeeded 之后来的
   * pending / requires_action 也不论时间先后一律忽略（Stripe 的
   * event.created 只精确到秒，同一秒到达的事件不能按「相等时后到者覆盖」
   * 盖掉已存的 succeeded）；succeeded → failed 仍允许（Stripe 退款可能
   * 事后失败），previousStatus 照常给出存储里的 status。事件时间 at 早于
   * 已存 updated_at 的（webhook 乱序到达的旧事件）同样不改行，只返回
   * previousStatus；其余情形 at 与已存 updated_at 相等时后到者覆盖。同一
   * refundId 并发首次写入时只有一方拿到 previousStatus undefined，其余
   * 各方拿到写入前最近一次落定的 status。注意 previousStatus 不代表本次
   * 写入已生效：被终态、只前进或乱序守卫挡住时同样返回，调用方不能用
   * 「previousStatus !== 入参 status」判断状态发生了迁移，要以同时返回
   * 的 status（本次写入之后存储里的 status，被守卫挡住时就是原值）为准
   * （#2130）：同一事务里读出，不用另查全表。
   */
  recordGatewayRefundEvent(
    input: GatewayRefundEventInput,
  ): Promise<GatewayRefundEventWriteResult>;
  /**
   * 全部落库的退款事件（#1996）：#2129 的已退金额口径从这里读。
   * 顺序不作约定。
   */
  listGatewayRefundEvents(): Promise<GatewayRefundEventRecord[]>;
  /**
   * 按 PaymentIntent 一次查出网关外退款事件（origin=external，#3127
   * REF-036）：例如 Stripe 后台手工退款，不挂在任何退款分录上，发单方
   * 详情页用它抵扣差额记录里「不会自动退回」的部分。只返回
   * origin=external 且 paymentIntentId 在列表内的事件，状态不筛
   * （succeeded 与否由调用方判断）。refundId 是主键、一个退款号只有一
   * 行，status 就是最新状态，调用方不用另外去重。空列表（或整理后全是
   * 非法形状的 id）直接返回空结果、不查库；查询次数不随全表数据量增长
   * （#1101）。顺序不作约定。
   */
  listExternalGatewayRefundEvents(
    paymentIntentIds: readonly string[],
  ): Promise<GatewayRefundEventRecord[]>;
  /**
   * 网关外退款登记（#1995）：一个事务里写 gateway_refund_registrations
   * 和 gateway_refunds（reference = 退款号，created_at = input.at）；
   * 带 shortfall 时（首次付款上的部分退款，#2274）同一事务再写
   * gateway_refund_shortfalls（created_at = input.at），共三张表。
   * 冲突（含并发撞唯一约束）按结果类型返回，不抛错、三张表都不写；
   * 任一写失败三张表都不留行。
   *
   * 调用方必须在 exclusive("advance") 锁内调用（与退款派发规则
   * refundDispatchRule 同一把锁，#2133）：派发已调网关、还没落记录时
   * 并发登记，登记先写、派发的 recordGatewayRefund 会被 ON CONFLICT
   * 静默吞掉——网关侧退了两次钱，记录只剩手工那次。同锁串行后两头
   * 都有兜底：登记先写则派发按已处理集合跳过该分录，派发先写则登记
   * 按 alreadyRecorded 拒。残余窗口（锁管不到）：派发已在网关退款成功、
   * 落记录失败（告警「refund succeeded but record failed」，锁已放开）
   * 时，这条分录仍可登记；此时再登记另一笔手工退款，网关上就退了两次，
   * 记录只剩手工那笔。GatewayRefundInfo 不带分录 id，core 比对不了，
   * 靠告警与 runbook 兜住（#2139 代理验收补充）。不能在 advance 规则里
   * 调本方法（锁不能嵌套，见 exclusive 的注释）。
   */
  registerExternalRefund(
    input: ExternalRefundRegistration,
  ): Promise<ExternalRefundRegistrationResult>;
  /**
   * 网关外退款登记的拆分路径（#2096 拆 1/2，ADR 0018）：一个事务里写
   * gateway_refund_registrations 和 gateway_refund_parts（reference =
   * 退款号，created_at = input.at），登记到分录资金来源里的某一笔
   * PaymentIntent 上，其余来源留给退款派发规则接着退。冲突（含并发撞
   * 唯一约束）按结果类型返回，不抛错、两张表都不写：
   * duplicateRefundId——退款号已登记过或已是任何落库记录（两张表的
   * reference）的退款号；alreadyRecorded——该 (分录, PaymentIntent)
   * 已有 part、分录已有 gateway_refunds / 差额记录（原路径已整条
   * 退过），或已有 parts 合计加上这笔会超过分录金额（校验与写库之间
   * 被派发规则抢先拆满的并发，同一把锁内的兜底）。同一分录、不同
   * PaymentIntent 的已有 part 不冲突：拆分路径本来就是逐笔来源登记。
   *
   * 调用方必须在 exclusive("advance") 锁内调用，锁内外的兜底语义与
   * registerExternalRefund 相同（#2133）；不能在 advance 规则里调本
   * 方法（锁不能嵌套，见 exclusive 的注释）。
   */
  registerExternalRefundPart(
    input: ExternalRefundRegistration,
  ): Promise<ExternalRefundRegistrationResult>;
  /**
   * 这个 Job 还能登记的退款分录（#1995，#2096 起带路径）：job_id 等于
   * 该 Job、to = REQUESTER:*、from = SECURED:* 或 FEE（形状口径同
   * listPendingRefundEntries 的条件①）。原路径（无已生效 Top-up）仍
   * 要求 gateway_refunds / gateway_refund_shortfalls / gateway_refund_parts
   * 里都没有记录；拆分路径（有 effectiveAt 不晚于分录 at 的已生效
   * Top-up——口径同 getJobFundingSources：applied_at 不为空、状态是
   * applied 或 refunded，且落了 PI，#3779）不再排除已有 parts 的分录
   * ——parts 合计小于分录金额的仍在候选里，带已登记金额与剩余金额，
   * 合计到满额的才算处理完。一条 SQL，按账本写入顺序；非法形状的
   * jobId 按查无处理、不查库。
   */
  listRegistrableRefundEntries(
    jobId: string,
  ): Promise<RegistrableRefundEntry[]>;
  /**
   * 同一事务写一条 additional_bonuses 记录和一条账本条目
   * `BONUS → PAYABLE:<workerId>`（#1017）：任一步失败两者都不留。
   */
  recordAdditionalBonus(
    bonus: NewAdditionalBonus,
  ): Promise<{ bonus: AdditionalBonus; entry: LedgerEntry }>;
  /**
   * 同一事务写一条 recovery_actions 处理记录和（核销 / 收回时的）一条
   * 账本条目（ADR 0012，#1024）：任一步失败两者都不留。催收中
   * （collecting）不记账，不传 entry。
   */
  recordRecoveryAction(
    action: NewRecoveryAction,
    entry?: NewLedgerEntry,
  ): Promise<RecoveryAction>;
  /** 已落的 Recovery 处理记录，按写入顺序（recovery_actions.seq）。 */
  listRecoveryActions(): Promise<RecoveryAction[]>;
}
