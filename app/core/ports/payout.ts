// Payout 领域类型与 PayoutRepository（#466 从 ports.ts 拆出）。

import type { Cents } from "../money";

/** Operator 触发的一次 Payout（GLOSSARY：Payout）里的单笔转账。 */
export interface PayoutLine {
  workerId: string;
  /** 实付金额：应付减去本次扣回的 Recovery（#333）。 */
  amount: Cents;
  /** 本次扣回的未结 Recovery 扣减额（#333）；历史 Payout 没有该字段。 */
  recovered?: Cents;
  /** 支付网关返回的转账引用。 */
  reference: string;
}

/**
 * Operator 触发的一次 Payout（GLOSSARY：Payout）：把触发时刻之前的
 * Acceptance 应付（PAYABLE 余额）按 Worker 汇总转出。
 */
export interface Payout {
  id: string;
  at: Date;
  operatorId: string;
  lines: PayoutLine[];
}

/** Payout 批次的持久化（#466 从 Repository 拆出）。 */
export interface PayoutRepository {
  /** 保存一次 Payout，id 由 Repository 分配。 */
  savePayout(payout: Omit<Payout, "id">): Promise<Payout>;
  listPayouts(): Promise<Payout[]>;
}
