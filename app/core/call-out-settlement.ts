// Call-out Fee 结算分录（#632 从 withdrawAfterRejectedVariation 抽出）：
// Check-in 后 Assignment 结束时（#402 Worker 免责退出、#19 Requester
// 取消）共用的资金拆分——先付 Call-out Fee 给 Worker，余额退
// Requester，Service Fee 不动（ADR 0004：以 Grab 为界一律不退）。

import type { NewLedgerEntry } from "./ledger";
import type { Cents } from "./money";
import { assertCents } from "./money";
import type { Assignment, Job } from "./ports";

/**
 * 按已托管净额拆 Call-out Fee 与退款，生成至多两笔分录：
 * `SECURED:<job>` → `PAYABLE:<worker>`（memo "Call-out Fee"）与
 * `SECURED:<job>` → `REQUESTER:<requester>`（memo "Refund"）。金额
 * 为 0 的那笔不写（#18 的决定，同拒绝）——Call-out Fee 前提不满足
 * 时只有 Refund，托管净额 ≤ Call-out Fee 时只有 Call-out Fee。
 * callOutFee 由调用方算好封顶（min(callOutFeeFor, securedNet)）传入。
 */
export function callOutSettlementEntries(
  job: Job,
  assignment: Assignment,
  securedNet: Cents,
  at: Date,
  callOutFee: Cents,
): NewLedgerEntry[] {
  const refund = securedNet - callOutFee;
  const entries: NewLedgerEntry[] = [];
  if (callOutFee > 0) {
    entries.push({
      at,
      from: `SECURED:${job.id}`,
      to: `PAYABLE:${assignment.workerId}`,
      amount: assertCents(callOutFee),
      jobId: job.id,
      memo: "Call-out Fee",
    });
  }
  if (refund > 0) {
    entries.push({
      at,
      from: `SECURED:${job.id}`,
      to: `REQUESTER:${assignment.requesterId}`,
      amount: assertCents(refund),
      jobId: job.id,
      memo: "Refund",
    });
  }
  return entries;
}
