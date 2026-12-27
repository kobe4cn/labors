// Job 列表行的「当前 Assignment」（#2661）：Requester 与 Operator 两侧
// 列表共用的口径。从详情页同一来源 currentAssignmentForJob 出发，只在
// 已重新放出的单上多排除一步（ADR 0022 的 No-show 口径）。

import type { Assignment, Job } from "../ports";
import { currentAssignmentForJob } from "./shared";

/**
 * 列表行的当前 Assignment：同 currentAssignmentForJob（#2602，取最后
 * 一条未 Abandon 的行），但这条带 noShowAt（已判 No-show）而 Job 已
 * 重新放出（回 open，REF-012 起含放出后到点没人 Grab 的 expired）时
 * 返回 undefined——列表行按「没有当前 Assignment」展示，状态走 Job
 * 的 open / expired。expired 只可能来自重新放出后过期：过期规则只
 * 处理 open 的 Job，没重新放出的 No-show 单停在 grabbed（#391 的
 * expiresAt）。不能把这个排除并进 currentAssignmentForJob 本身：详情
 * 页的 No-show 卡片（cancelNoShow）与 cancelPhase 靠它在 Job 还停在
 * grabbed 时取到已判 No-show 的行。
 */
export function currentAssignmentForRow(
  job: Pick<Job, "id" | "status">,
  assignments: readonly Assignment[],
): Assignment | undefined {
  const current = currentAssignmentForJob(assignments, job.id);
  if (
    (job.status === "open" || job.status === "expired") &&
    current?.noShowAt !== undefined
  ) {
    return undefined;
  }
  return current;
}
