// 运营侧 Job 展示 Status 的 Dispute 口径（#3654，#3641 拆 4）：当前
// Assignment 处于 disputed 时，Job 仍停在 grabbed（#22 决定 2A），列表
// 卡片与详情的 Status 不再显示 Grabbed，改按 dispute-badge.ts 的共用
// 口径显示 In dispute / Resolved（结案只看 Dispute 记录的 resolvedAt）。
// 其余情况原样返回 base：accepted 维持详情页现有判断，列表维持
// job.status（#3654 的 sandcastle:decided 评论选了 A）。列表与详情共用，
// 不要在各页另写判断。
import { disputeBadgeStatus } from "../ui/dispute-badge";
import type { AssignmentStatus, JobStatus } from "../core/ports";

/**
 * 当前 Assignment 是 disputed 时返回 disputed / disputeResolved（共用
 * 徽章口径），否则原样返回 base。resolved 只在 assignmentStatus 是
 * disputed 时参与判定。
 */
export function disputeAwareStatus<B extends JobStatus | "accepted">(
  base: B,
  assignmentStatus: AssignmentStatus | undefined,
  resolved: boolean,
): B | "disputed" | "disputeResolved" {
  return assignmentStatus === "disputed"
    ? disputeBadgeStatus("disputed", resolved)
    : base;
}
