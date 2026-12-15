// 打款页的三项合计（#1443，人决定方案 B）：历史行与抽屉把一批的金额拆成
//「已转账 / 待转账 / 转账失败」，各算各的——「实付合计」只含登记为已转账
// 的行，转账失败的金额不再被算成实付。只做展示用的求和，不碰账本（转账
// 失败的记账规则见 ADR 0015）。#1307 之前的旧批次没有批次行、行上没有
// 状态，不在这里编一个：调用方对旧批次传 null，页面显示「—」。
import type { Cents } from "./money";
import type { PayoutLineStatus } from "./ports/payout";

export interface PayoutLineTotals {
  paid: Cents;
  pending: Cents;
  failed: Cents;
}

/** 按转账状态累加批次行的实付金额（纯函数，空数组三项都是 0）。入参
 *  只取 amount 与 status：PayoutBatchLine 与更瘦的行都能传。 */
export function sumPayoutLinesByStatus(
  lines: readonly { amount: Cents; status: PayoutLineStatus }[],
): PayoutLineTotals {
  const totals: PayoutLineTotals = { paid: 0, pending: 0, failed: 0 };
  for (const line of lines) {
    totals[line.status] += line.amount;
  }
  return totals;
}
