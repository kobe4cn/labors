import type { LedgerEntry, NewLedgerEntry } from "./ledger";
import { assertCents } from "./money";
import type { Job } from "./ports";

/**
 * Grab 前整单退款的账本分录（#389；#391 的过期规则直接复用）：
 * Job 价格与 Service Fee 按账本里该 Job 的净额各生成一笔退给
 * Requester 的反向分录——净额 = 进该账户的减去出的
 * （`SECURED:<jobId>` 与 `FEE` 各算各的），净额为 0 的那笔不生成
 * （没托管过就不退）。金额从账本算、不按 job.price 重算：改价等
 * 后续规则多退少补后「价格」与「已托管净额」会不一致，账本才是
 * 事实。退款在支付网关接入（#24）前只记账、不调网关（#11 人的
 * 决定；ADR 0004 边界 1 的补充：Grab 前未成交不属于 Worker 履约
 * 情况，Service Fee 随 Job 价格一起退还）。
 */
export function refundEntriesForJob(
  job: Job,
  requesterId: string,
  ledger: readonly LedgerEntry[],
  at: Date,
): NewLedgerEntry[] {
  const securedAccount = `SECURED:${job.id}`;
  let securedNet = 0;
  let feeNet = 0;
  for (const entry of ledger) {
    if (entry.jobId !== job.id) {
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
  const entries: NewLedgerEntry[] = [];
  if (securedNet > 0) {
    entries.push({
      at,
      from: securedAccount,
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
