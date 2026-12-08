import type { Cents } from "./money";
import { assertCents } from "./money";
import type { Variation } from "./ports";

/**
 * Acceptance 时记入 PAYABLE:<workerId> 的 Worker 应付金额（ADR 0004）：
 * Job 价格 + 已批准 Variation 之和，从 SECURED:<jobId> 全额转入，不扣 Retention。
 * 注意：已批准 Variation 的补付目前还没有记入 SECURED 的路径（#18），
 * 本阶段的 variations 恒为空数组。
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
