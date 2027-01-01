// 开始前放弃时把该 Assignment 已付 Variation 退给发单方的分录（#3048，
// #3015 拆 1/4）：Worker 在 Time Window 开始前 abandon 时，该 Assignment
// 名下 kind="variation"、status="applied" 的 Top-up 已由 Requester 实付
// （amount + fee + paymentFee，ADR 0004 / ADR 0033 §6），Job 回 open 后
// 这笔钱既不在新 Assignment 的价格里，也不该留在平台手上——三项各写一条
// 退款分录退给发单方，与 Job 回 open 同一事务（调用方接线，见
// marketplace/assignments.ts 的 abandon）。金额取 Top-up 记录值、不按
// 当前费率重算（费率是记待补付那一刻定下的，ADR 0018，口径同
// variationApprovalEntries）；某项合计为 0 不写（收款侧为 0 也没收过）。
// 不调 markTopUpRefunded：分录落账后，退款由 refundDispatchRule 按资金
// 来源原路退回那笔 Variation 付款（ADR 0018），分录即事实；Top-up 退满
// 后由派发标 refunded（#3781），写分录的这一步钱还没退，不在这里标。
// memo 是新字符串，不复用 "Refund Secured Amount" 等：refundCardAmounts /
// expiredRefundAmounts 与运营取消事件按 memo 取「最后一条」，复用会串。
// 纯 TS，不 import 数据库（ADR 0005）。

import type { NewLedgerEntry } from "./ledger";
import { assertCents } from "./money";
import { PAYMENT_FEE_ACCOUNT } from "./payment-fee";
import type { TopUp } from "./ports/job";

/** 追加金额的退款 memo（#3049、#3050 也用，不要另写字符串）。 */
export const ABANDONMENT_VARIATION_MEMO = "Refund Variation (Abandonment)";

/** 追加 Service Fee 的退款 memo（#3049、#3050 也用，不要另写字符串）。 */
export const ABANDONMENT_VARIATION_SERVICE_FEE_MEMO =
  "Refund Variation Service Fee (Abandonment)";

/** 追加支付手续费的退款 memo（#3049、#3050 也用，不要另写字符串）。 */
export const ABANDONMENT_VARIATION_PAYMENT_FEE_MEMO =
  "Refund Variation Payment Fee (Abandonment)";

/**
 * 该 Assignment 已付 Variation 三项的退款分录：只认本 Assignment
 *（assignmentId 相同）、kind="variation"、status="applied" 的 Top-up
 *（pending 的钱还没托进账本，晚到的由 confirmTopUp 全额退回；void /
 * refunded 不该再退），amount / fee / paymentFee 各自求和，为 0 的那项
 * 不写。派发按资金来源拆（refundDispatchRule），三条分录的钱原路退回
 * 各笔 Variation 付款（ADR 0018）。
 */
export function abandonmentVariationRefundEntries(input: {
  topUps: readonly TopUp[];
  assignmentId: string;
  requesterId: string;
  jobId: string;
  at: Date;
}): NewLedgerEntry[] {
  let amount = 0;
  let fee = 0;
  let paymentFee = 0;
  for (const topUp of input.topUps) {
    if (
      topUp.kind !== "variation" ||
      topUp.assignmentId !== input.assignmentId ||
      topUp.status !== "applied"
    ) {
      continue;
    }
    amount += topUp.amount;
    fee += topUp.fee;
    paymentFee += topUp.paymentFee;
  }
  const entries: NewLedgerEntry[] = [];
  if (amount !== 0) {
    entries.push({
      at: input.at,
      from: `SECURED:${input.jobId}`,
      to: `REQUESTER:${input.requesterId}`,
      amount: assertCents(amount),
      jobId: input.jobId,
      memo: ABANDONMENT_VARIATION_MEMO,
    });
  }
  if (fee !== 0) {
    entries.push({
      at: input.at,
      from: "FEE",
      to: `REQUESTER:${input.requesterId}`,
      amount: assertCents(fee),
      jobId: input.jobId,
      memo: ABANDONMENT_VARIATION_SERVICE_FEE_MEMO,
    });
  }
  if (paymentFee !== 0) {
    entries.push({
      at: input.at,
      from: PAYMENT_FEE_ACCOUNT,
      to: `REQUESTER:${input.requesterId}`,
      amount: assertCents(paymentFee),
      jobId: input.jobId,
      memo: ABANDONMENT_VARIATION_PAYMENT_FEE_MEMO,
    });
  }
  return entries;
}
