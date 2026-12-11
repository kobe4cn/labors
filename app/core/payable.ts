import type { Cents } from "./money";
import { assertCents } from "./money";
import type { Variation } from "./ports";

/**
 * Acceptance 时记入 PAYABLE:<workerId> 的 Worker 应付金额（ADR 0004）：
 * Job 价格 + 已批准 Variation 之和，从 SECURED:<jobId> 全额转入，不扣 Retention。
 * 已批准 Variation 的补付在批准时由 Requester 记入 SECURED:<jobId>
 * （#400 拆 1/2 的 approveVariation），所以这里的「价格 + 已批准
 * 金额」就是 SECURED 里托管的全额，Acceptance 后 SECURED 归零。
 */
export function workerPayableOnAcceptance(
  jobPrice: Cents,
  variations: readonly Variation[],
): Cents {
  let total = jobPrice;
  for (const variation of variations) {
    if (variation.status === "approved") {
      total += variation.amount;
    }
  }
  return assertCents(total);
}
