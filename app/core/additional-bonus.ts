// Additional Bonus 的条目类型与账本条目拼装（#1017：数据层，金额和原因的
// 业务校验在 core 的后续票里做）。按 #161 的决定 1A / 2A：平台专户 `BONUS`
// 出资，独立审计表 additional_bonuses 与账本条目同一事务落库。

import type { NewLedgerEntry } from "./ledger";
import type { Cents } from "./money";

/** 已落库的 Additional Bonus 记录（additional_bonuses 一行）。 */
export interface AdditionalBonus {
  id: string;
  workerId: string;
  amount: Cents;
  /** Operator 写明的发放原因（自由文本，不进日志）。 */
  reason: string;
  operatorId: string;
  at: Date;
}

/** 待持久化的 Additional Bonus，id 由 Repository 分配。 */
export type NewAdditionalBonus = Omit<AdditionalBonus, "id">;

/**
 * Additional Bonus 对应的账本条目：`BONUS → PAYABLE:<workerId>`，
 * 不带 jobId（Additional Bonus 不和单个 Job 挂钩，ADR 0004），memo 带
 * 记录 id 供审计表与账本互查。两个适配器都调它，账户名规则只写这一处。
 */
export function additionalBonusLedgerEntry(
  bonus: AdditionalBonus,
): NewLedgerEntry {
  return {
    at: bonus.at,
    from: "BONUS",
    to: `PAYABLE:${bonus.workerId}`,
    amount: bonus.amount,
    memo: `additional-bonus:${bonus.id}`,
  };
}
