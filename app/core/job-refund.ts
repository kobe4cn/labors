import type { LedgerEntry, NewLedgerEntry } from "./ledger";
import { assertCents } from "./money";
import type { Job } from "./ports";

/**
 * 该 Job 在账本里的净额（#390 从 refundEntriesForJob 抽出，供改价的
 * Service Fee 差额复用）：`SECURED:<jobId>` 与 `FEE` 各算各的，
 * 净额 = 进该账户的减去出的，只认该 Job 的分录。改价等多退少补
 * 的差额要从这里算，不能按价格重算——否则连续改价会累积舍入误差。
 */
export function netForJob(
  jobId: string,
  ledger: readonly LedgerEntry[],
): { securedNet: number; feeNet: number } {
  const securedAccount = `SECURED:${jobId}`;
  let securedNet = 0;
  let feeNet = 0;
  for (const entry of ledger) {
    if (entry.jobId !== jobId) {
      continue;
    }
    if (entry.to === securedAccount) {
      securedNet += entry.amount;
    } else if (entry.from === securedAccount) {
      securedNet -= entry.amount;
    }
    if (entry.to === "FEE") {
      feeNet += entry.amount;
    } else if (entry.from === "FEE") {
      feeNet -= entry.amount;
    }
  }
  return { securedNet, feeNet };
}

/**
 * Grab 前整单退款的账本分录（#389；#391 的过期规则直接复用）：
 * Job 价格与 Service Fee 按账本里该 Job 的净额（netForJob）各生成
 * 一笔退给 Requester 的反向分录，净额为 0 的那笔不生成
 * （没托管过就不退）。金额从账本算、不按 job.price 重算：改价等
 * 后续规则多退少补后「价格」与「已托管净额」会不一致，账本才是
 * 事实。分录落账后由 refundDispatchRule 派发到支付网关，按资金来源
 * （首次付款与各笔 Top-up）原路退回（ADR 0018；ADR 0004 边界 1 的
 * 补充：Grab 前未成交不属于 Worker 履约情况，Service Fee 随 Job
 * 价格一起退还）。
 */
export function refundEntriesForJob(
  job: Job,
  requesterId: string,
  ledger: readonly LedgerEntry[],
  at: Date,
): NewLedgerEntry[] {
  const { securedNet, feeNet } = netForJob(job.id, ledger);
  const entries: NewLedgerEntry[] = [];
  if (securedNet > 0) {
    entries.push({
      at,
      from: `SECURED:${job.id}`,
      to: `REQUESTER:${requesterId}`,
      amount: assertCents(securedNet),
      jobId: job.id,
      memo: "Refund Secured Amount",
    });
  }
  if (feeNet > 0) {
    entries.push({
      at,
      from: "FEE",
      to: `REQUESTER:${requesterId}`,
      amount: assertCents(feeNet),
      jobId: job.id,
      memo: "Refund Service Fee",
    });
  }
  return entries;
}
