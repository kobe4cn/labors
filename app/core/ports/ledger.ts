// 账本的持久化端口 LedgerRepository（#466 从 ports.ts 拆出；条目类型在 ../ledger.ts）。

import type { AdditionalBonus, NewAdditionalBonus } from "../additional-bonus";
import type { LedgerEntry, NewLedgerEntry } from "../ledger";
import type { Cents } from "../money";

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

/** 账本只追加（#466 从 Repository 拆出）。 */
export interface LedgerRepository {
  appendLedgerEntry(entry: NewLedgerEntry): Promise<LedgerEntry>;
  listLedgerEntries(): Promise<LedgerEntry[]>;
  /** 已发出网关退款的分录 id 集合（gateway_refunds 的幂等账）。 */
  listGatewayRefundEntryIds(): Promise<Set<string>>;
  /** 落一条网关退款记录；同一 ledgerEntryId 重复落幂等，不报错。 */
  recordGatewayRefund(record: GatewayRefundRecord): Promise<void>;
  /**
   * 同一事务写一条 additional_bonuses 记录和一条账本条目
   * `BONUS → PAYABLE:<workerId>`（#1017）：任一步失败两者都不留。
   */
  recordAdditionalBonus(
    bonus: NewAdditionalBonus,
  ): Promise<{ bonus: AdditionalBonus; entry: LedgerEntry }>;
}
