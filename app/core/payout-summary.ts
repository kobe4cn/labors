// 打款计划（#374 统计卡、#375 执行打款）：从账本余额算出这一刻执行
// Payout 会给每位 Worker 打多少钱。marketplace.executePayout 按它转账、
// 记账、写批次，Operator 打款页的统计卡与确认弹窗也用它展示——两处
// 只有这一份算法，弹窗里的「实付」与批次各行合计必然一致（#375 人工
// 决定 2）。
// 口径：
// - 只有 PAYABLE:<workerId> 正余额才会被转出（负余额是 Recovery 扣回后
//   的未结，#333，不在待打款里）；
// - 每位 Worker 扣 Recovery：recoveryDeduction(应付, RECOVERY 未结)，
//   最多扣应付的 50%（向下取整到分），所以应付 ≥ 1 分时实付 ≥ 1 分，
//   不会出现「扣完为 0」的行，Worker 数等于应付 Worker 数。
import type { Cents } from "./money";
import { balances, type LedgerEntry } from "./ledger";
import { recoveryDeduction } from "./recovery";

/** 一位 Worker 在本次 Payout 里的计划：应付、扣回 Recovery、实付。 */
export interface PayoutPlanLine {
  workerId: string;
  /** PAYABLE:<workerId> 正余额。 */
  payable: Cents;
  /** 本次扣回的 Recovery（转入 RECOVERY:<workerId>）。 */
  recovered: Cents;
  /** 实际打给 Worker 的钱 = payable - recovered。 */
  amount: Cents;
}

export interface PayoutPlan {
  /** 按 workerId 排序；空数组表示没有应付，不该落批次。 */
  lines: PayoutPlanLine[];
  /** 应付合计（统计卡「待打款总额」）。 */
  payableTotal: Cents;
  /** 扣回 Recovery 合计。 */
  recoveredTotal: Cents;
  /** 实付合计 = 批次各行 amount 之和。 */
  payoutTotal: Cents;
}

/** 按账本快照算本次 Payout 的计划（纯函数，空账本得到空计划）。 */
export function planPayout(entries: readonly LedgerEntry[]): PayoutPlan {
  const snapshot = balances(entries);
  const lines: PayoutPlanLine[] = [...snapshot.entries()]
    .filter(([account, amount]) => account.startsWith("PAYABLE:") && amount > 0)
    .map(([account, payable]) => {
      const workerId = account.slice("PAYABLE:".length);
      const outstanding = -(snapshot.get(`RECOVERY:${workerId}`) ?? 0);
      const recovered = recoveryDeduction(payable, outstanding);
      return { workerId, payable, recovered, amount: payable - recovered };
    })
    .sort((a, b) => a.workerId.localeCompare(b.workerId));
  let payableTotal: Cents = 0;
  let recoveredTotal: Cents = 0;
  let payoutTotal: Cents = 0;
  for (const line of lines) {
    payableTotal += line.payable;
    recoveredTotal += line.recovered;
    payoutTotal += line.amount;
  }
  return { lines, payableTotal, recoveredTotal, payoutTotal };
}

export interface PendingPayables {
  workerCount: number;
  total: Cents;
}

/** PAYABLE 正余额账户的合计与个数（空账本为 0 / 0），即 planPayout 的
 *  应付部分。 */
export function pendingPayables(
  entries: readonly LedgerEntry[],
): PendingPayables {
  const plan = planPayout(entries);
  return { workerCount: plan.lines.length, total: plan.payableTotal };
}
