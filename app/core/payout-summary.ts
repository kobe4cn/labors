// 待打款统计（#374 打款页统计卡）：从账本余额里取 PAYABLE:<workerId>
// 正余额的合计与个数。筛法与 marketplace.executePayout 一致（正余额才会
// 被打款转出；负余额是 Recovery 扣回后的未结，#333，不在待打款里），
// 供 Operator 打款页只读展示复用，不改动 marketplace 本身。
import type { Cents } from "./money";
import { balances, type LedgerEntry } from "./ledger";

export interface PendingPayables {
  workerCount: number;
  total: Cents;
}

/** PAYABLE 正余额账户的合计与个数（空账本为 0 / 0）。 */
export function pendingPayables(
  entries: readonly LedgerEntry[],
): PendingPayables {
  const snapshot = balances(entries);
  let workerCount = 0;
  let total: Cents = 0;
  for (const [account, amount] of snapshot) {
    if (account.startsWith("PAYABLE:") && amount > 0) {
      workerCount += 1;
      total += amount;
    }
  }
  return { workerCount, total };
}
