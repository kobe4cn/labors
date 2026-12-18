// 账本的持久化端口 LedgerRepository（#466 从 ports.ts 拆出；条目类型在 ../ledger.ts）。

import type { AdditionalBonus, NewAdditionalBonus } from "../additional-bonus";
import type { LedgerEntry, NewLedgerEntry } from "../ledger";
import type { Cents } from "../money";
import type { NewRecoveryAction, RecoveryAction } from "../recovery-actions";

/** 已对 PaymentIntent 发出的网关退款（gateway_refunds，#862）。 */
export interface GatewayRefundRecord {
  /** 幂等键就是分录 id：一条退款分录最多发一次。 */
  ledgerEntryId: string;
  jobId: string;
  paymentIntentId: string;
  amount: Cents;
  /** 网关返回的退款参考号。 */
  reference: string;
}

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
}

/** 账本只追加（#466 从 Repository 拆出）。 */
export interface LedgerRepository {
  appendLedgerEntry(entry: NewLedgerEntry): Promise<LedgerEntry>;
  listLedgerEntries(): Promise<LedgerEntry[]>;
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
   * 全部已发出的网关退款记录，调用方按 paymentIntentId 自行汇总出
   * 已退金额（#1036）。顺序不作约定；差额记录不在其中。
   */
  listGatewayRefunds(): Promise<GatewayRefundRecord[]>;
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
  /** 落一条网关退款记录；同一 ledgerEntryId 重复落幂等，不报错。 */
  recordGatewayRefund(record: GatewayRefundRecord): Promise<void>;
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
