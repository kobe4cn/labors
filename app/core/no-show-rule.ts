// No-show 判定（#2546，GLOSSARY「No-show」、ADR 0022）：Time Window 开始
// + 该 Category 宽限分钟数已过、仍是 grabbed（没 Check-in）的 Assignment
// 转 withdrawn 并写 noShowAt；Job 保持 grabbed 等 Requester 处理，账本
// 不动。宽限读 Category 当前值、不读 Job 快照（#2533 D2：snapshotOf 不带
// 这个字段），宽限 0 合法（D6）。本票只到规则函数；接进 dueRules、拒绝
// 迟到的 Check-in 由 #2547 做。规则跑在 advanceToNow 的
// exclusive("advance") 锁里，内部不能再调 repo.exclusive；时刻只用传入
// 的 now。送货类在取货点 Check-in 走同一个 checkIn（状态同样离开
// grabbed），不用特判。重新放出的 Job（reopenedAt 有值，#2556）截止改为
// 抢单时刻 + 60 分钟路程 + 宽限：原 Time Window 开始早已过去，新 Worker
// 要从抢单起算（#2533「延长 Time Window」、ADR 0022）。判定写成后通知
// Worker 与 Requester 一方（#2613）。

import { preconditionOf, recipientsFor } from "./marketplace/shared";
import { DEFAULT_NO_SHOW_GRACE_MINUTES, noShowGraceMinutesOf } from "./no-show";
import { opsAlert } from "./ops-alert";
import type { Assignment, Job, Notifier, Repository } from "./ports";

const MS_PER_MINUTE = 60_000;

/** 重新放出后抢到单的 Worker 赶到现场的固定路程分钟数（#2556）。 */
export const REOPEN_TRAVEL_MINUTES = 60;

/**
 * No-show 截止时刻（#2547 Check-in 拒绝复用同一个）：一般是 Time Window
 * 开始 + 宽限分钟数；重新放出的 Job 是 grabbedAt + 60 分钟 + 宽限（#2556）。
 */
export function noShowDeadline(
  job: Job,
  assignment: Pick<Assignment, "grabbedAt">,
  graceMinutes: number,
): Date {
  if (job.reopenedAt !== undefined) {
    return new Date(
      assignment.grabbedAt.getTime() +
        (REOPEN_TRAVEL_MINUTES + graceMinutes) * MS_PER_MINUTE,
    );
  }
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
 *
 * 条件更新写成（返回值不是 undefined）后才发通知（#2613）：Worker 收
 * assignmentNoShowWorker，Requester 一方按 recipientsFor 收
 * assignmentNoShow（Organization 名下 Job 发给发布 Member，ADR 0007）。
 * 通知在判定的 try 之外、每个收件人单独兜住（recipientsFor 本身也兜）：
 * 判定已提交，通知失败只记一条日志（kind、id、错误名），不当成判定失败、
 * 不挡另一个收件人。重复推进不重发：已有 noShowAt 的不进候选，条件更新
 * 没写成的跳过。
 */
export function noShowRule(deps: {
  repo: Repository;
  notifier: Notifier;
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
      if (now.getTime() < noShowDeadline(job, assignment, grace).getTime()) {
        continue;
      }
      let next: Assignment | undefined;
      try {
        next = await deps.repo.transitionAssignment(
          { ...assignment, status: "withdrawn", noShowAt: now },
          preconditionOf("grabbed", assignment),
        );
      } catch (error) {
        opsAlert("no-show-failed", {
          assignmentId: assignment.id,
          jobId: job.id,
          error: errorNameOf(error),
        });
        continue;
      }
      if (next !== undefined) {
        await notifyNoShow(deps, assignment);
      }
    }
  };
}

function errorNameOf(error: unknown): string {
  return error instanceof Error ? error.name : typeof error;
}

async function notifyNoShow(
  deps: { repo: Repository; notifier: Notifier },
  assignment: Assignment,
): Promise<void> {
  const event = { jobId: assignment.jobId, assignmentId: assignment.id };
  try {
    await deps.notifier.publish(assignment.workerId, {
      kind: "assignmentNoShowWorker",
      ...event,
    });
  } catch (error) {
    console.error(
      `notification assignmentNoShowWorker ${assignment.id}: ${errorNameOf(error)}`,
    );
  }
  let requesters: string[];
  try {
    requesters = await recipientsFor(deps, assignment.requesterId, assignment.jobId);
  } catch (error) {
    console.error(`notification assignmentNoShow ${assignment.id}: ${errorNameOf(error)}`);
    return;
  }
  for (const userId of requesters) {
    try {
      await deps.notifier.publish(userId, { kind: "assignmentNoShow", ...event });
    } catch (error) {
      console.error(`notification assignmentNoShow ${assignment.id}: ${errorNameOf(error)}`);
    }
  }
}
