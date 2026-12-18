// Dispute 结案徽章的共用口径（#2163，#956 拆）：资金裁决经财务确认结案后
// Assignment 仍停在 disputed（#22 决定 2A），徽章不能只看 Assignment 状态
// ——status 是 disputed 且 Dispute 记录已结案（resolvedAt 有值，Requester
// 页用 dispute.kind === "resolved" 判断）才换成共用徽章状态 disputeResolved
// （neutral 色调，文案 common.status.disputeResolved），其余原样返回。
// Worker / Operator 页后续复用同一口径，不要在各页另写判断。
import type { BadgeStatus } from "./status-badge";

/** disputed 且已结案时返回 disputeResolved，其余徽章状态原样返回。 */
export function disputeBadgeStatus<S extends BadgeStatus>(
  status: S,
  resolved: boolean,
): S | "disputeResolved" {
  return status === "disputed" && resolved ? "disputeResolved" : status;
}
