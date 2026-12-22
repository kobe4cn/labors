// No-show 判定（#2546，GLOSSARY「No-show」、ADR 0022）：Time Window 开始
// + 该 Category 宽限分钟数已过、仍是 grabbed（没 Check-in）的 Assignment
// 转 withdrawn 并写 noShowAt；Job 保持 grabbed 等 Requester 处理，账本
// 不动。宽限读 Category 当前值、不读 Job 快照（#2533 D2：snapshotOf 不带
// 这个字段），宽限 0 合法（D6）。本票只到规则函数；接进 dueRules、拒绝
// 迟到的 Check-in 由 #2547 做。规则跑在 advanceToNow 的
// exclusive("advance") 锁里，内部不能再调 repo.exclusive；时刻只用传入
// 的 now。送货类在取货点 Check-in 走同一个 checkIn（状态同样离开
// grabbed），不用特判。

import { preconditionOf } from "./marketplace/shared";
import { DEFAULT_NO_SHOW_GRACE_MINUTES, noShowGraceMinutesOf } from "./no-show";
import { opsAlert } from "./ops-alert";
import type { Job, Repository } from "./ports";

const MS_PER_MINUTE = 60_000;

/** No-show 截止时刻 = Time Window 开始 + 宽限分钟数（#2547 复用）。 */
export function noShowDeadline(job: Job, graceMinutes: number): Date {
  return new Date(job.timeWindow.start.getTime() + graceMinutes * MS_PER_MINUTE);
}

/**
 * 每轮一次 listCategories、一次 listOverdueGrabbedAssignments（查库次数
 * 不随全表数据量增长，#1101），逐条按 now >= 截止时刻判定。写入用带
 * preconditionOf("grabbed", current) 的条件更新：重复调用、读后被
 * Check-in / 放弃抢先时返回 undefined，静默跳过，只写一次。
 *
 * 每条单独兜错：写库抛错时打一条 ops 告警（只带 assignmentId、jobId 和
 * 错误名，不带 message——可能含隐私）后继续下一条。两条列表查询本身
 * 抛错不兜，直接上抛（本轮推进不落库、下一轮重跑），与其他规则一致。
 */
export function noShowRule(deps: {
  repo: Repository;
}): (now: Date) => Promise<void> {
  return async (now: Date) => {
    const candidates = await deps.repo.listOverdueGrabbedAssignments(now);
    if (candidates.length === 0) {
      return;
    }
    const graceByCategory = new Map<string, number>();
    for (const category of await deps.repo.listCategories()) {
      graceByCategory.set(category.id, noShowGraceMinutesOf(category));
    }
    for (const { assignment, job } of candidates) {
      const categoryId = job.category?.categoryId;
      const grace =
        (categoryId === undefined ? undefined : graceByCategory.get(categoryId)) ??
        DEFAULT_NO_SHOW_GRACE_MINUTES;
      if (now.getTime() < noShowDeadline(job, grace).getTime()) {
        continue;
      }
      try {
        await deps.repo.transitionAssignment(
          { ...assignment, status: "withdrawn", noShowAt: now },
          preconditionOf("grabbed", assignment),
        );
      } catch (error) {
        opsAlert("no-show-failed", {
          assignmentId: assignment.id,
          jobId: job.id,
          error: error instanceof Error ? error.name : typeof error,
        });
      }
    }
  };
}
