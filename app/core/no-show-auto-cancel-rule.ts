// No-show 自动取消（#2553，ADR 0022）：Requester 既不取消也不重新放出
// 时，到期规则在「判定后 2 小时或 Time Window 结束，取较早者」
//（noShowAutoCancelAt，#2602 已定义）把整单取消：SECURED 与 FEE 按账本
// 净额全额退给 Requester（cancelNoShowJob，#2602 的退款口径，本票不改
// 金额规则）。排在 noShowRule 之后、refundDispatchRule 之前（接线见
// marketplace.server.ts）：同一轮先判定、再自动取消，写出的退款分录当
// 轮就被退款派发规则原路退回。取消成功后给 Requester 一侧发
// jobNoShowAutoCancelled 站内通知（#2828）。

import { cancelNoShowJob } from "./marketplace/jobs";
import { currentAssignmentForJob, paymentRecipientsFor } from "./marketplace/shared";
import { noShowAutoCancelAt } from "./no-show-auto-cancel";
import { opsAlert } from "./ops-alert";
import type { Assignment, Job, Notifier, Repository } from "./ports";

/**
 * 每轮一次 listUnresolvedNoShows（已排除已取消、已重新放出、被别人再
 * Grab 的，#1101：查库次数是常数）、一次只按到期候选 Job 的
 * listAssignmentsForJobs（#3539，同样一条查询、不随全表增长），逐条核对后
 * 取消。通知的收件人只在真取消后查（paymentRecipientsFor）：每取消一
 * 单多查 2–5 次（recipientsFor 的 1–3 次之外，企业单还要查
 * getOrganization / listOrganizationMembers），仍是常数，上限是本轮到
 * 期单数，不随全表增长。时刻只用传入的 now；候选
 * 按 noShowAutoCancelAt 过滤，早 1 毫秒
 * 都不动。规则跑在 advanceToNow 的 exclusive("advance") 锁里，内部不
 * 能再调 repo.exclusive。
 *
 * 旧快照防误伤：候选来自 listUnresolvedNoShows 的快照，取消前用整轮
 * 一次的 listAssignmentsForJobs（只读到期候选的 Job，#3539）里
 * currentAssignmentForJob 重新核对当前
 * Assignment——id 不是候选行（重新放出后又被别的 Worker Grab）或状态
 * 不是 withdrawn 的跳过。cancelJob 不拿 advance 锁，重新读取只缩小
 * 「手动取消 / 再 Grab 抢先」的窗口；「读后、写前被重新放出又被 Grab」
 * 的空隙由仓储条件兜住（#2657：同一 Job 上有 seq 更大且未放弃的
 * Assignment 就拒绝写，cancelNoShowJob 报 concurrent state change，
 * 规则静默跳过）。核对通过后 cancelNoShowJob 内部再按
 * preconditionOf("withdrawn") 条件更新（状态与分录同一事务），与手动
 * 取消并发时只有一方成功：输的一方报 concurrent state change，静默
 * 跳过，分录只写一次（ABA，重复推进同样只取消一次）。
 *
 * 每条单独兜错：concurrent state change 之外的错误打一条 ops 告警
 * （只带 jobId 和错误名，不带 message——可能含隐私）后继续下一条，
 * 不让整轮失败（口径同 noShowRule）。两条列表查询本身抛错不兜，直接
 * 上抛（本轮推进不落库、下一轮重跑），与其他规则一致。
 */
export function noShowAutoCancelRule(deps: {
  repo: Repository;
  // 可选：只验证取消行为的调用方（requester.jobs.$jobId.test.ts）不必
  // 组装通知出口；不传就不发通知。
  notifier?: Notifier;
}): (now: Date) => Promise<void> {
  return async (now: Date) => {
    const candidates = await deps.repo.listUnresolvedNoShows();
    const due = candidates.filter(({ assignment, job }) =>
      isDue(assignment, job, now),
    );
    if (due.length === 0) {
      return;
    }
    const assignments = await deps.repo.listAssignmentsForJobs(
      due.map(({ job }) => job.id),
    );
    for (const { assignment, job } of due) {
      const current = currentAssignmentForJob(assignments, job.id);
      if (
        current === undefined ||
        current.id !== assignment.id ||
        current.status !== "withdrawn"
      ) {
        continue;
      }
      let cancelled = false;
      try {
        await cancelNoShowJob(job, assignment, {
          repo: deps.repo,
          clock: { now: () => now },
        });
        cancelled = true;
      } catch (error) {
        if (isConcurrentStateChange(error)) {
          continue;
        }
        opsAlert("no-show-auto-cancel-failed", {
          jobId: job.id,
          error: errorNameOf(error),
        });
      }
      // 通知放在取消的 try/catch 之后：通知抛错不能被当成取消失败打出
      // no-show-auto-cancel-failed 告警，也不能让本轮其余到期单不推进。
      if (cancelled && deps.notifier !== undefined) {
        await notifyAutoCancelled(
          { repo: deps.repo, notifier: deps.notifier },
          job,
        );
      }
    }
  };
}

/** noShowAt 为空的候选不推进（listUnresolvedNoShows 已筛，防御性兜底）。 */
function isDue(
  assignment: Pick<Assignment, "noShowAt">,
  job: Pick<Job, "timeWindow">,
  now: Date,
): boolean {
  if (assignment.noShowAt === undefined) {
    return false;
  }
  return now.getTime() >= noShowAutoCancelAt(assignment.noShowAt, job).getTime();
}

function isConcurrentStateChange(error: unknown): boolean {
  return error instanceof Error && error.message.includes("concurrent state change");
}

/**
 * 取消成功后给 Requester 一侧发 jobNoShowAutoCancelled 站内通知（#2828）。
 * 收件人照 paymentRecipientsFor（#3346 / #3428：取消意味着退款，个人单发
 * 本人，Organization 单发给发布 Member 和全部 Org Admin——发布人是管理
 * 员时去重，发布人已离开或没记录时发全部管理员）；查收件人或 publish
 * 抛错只记日志（只带 kind、jobId 和错误名，不带 message——可能含隐私），
 * 不影响已完成的取消、不打 no-show-auto-cancel-failed 告警；每个收件人
 * 单独兜错。
 */
async function notifyAutoCancelled(
  deps: { repo: Repository; notifier: Notifier },
  job: Job,
): Promise<void> {
  let recipients: string[];
  try {
    recipients = await paymentRecipientsFor(deps, job.requesterId, job.id);
  } catch (error) {
    console.error(
      `notification jobNoShowAutoCancelled ${job.id}: ${errorNameOf(error)}`,
    );
    return;
  }
  for (const userId of recipients) {
    try {
      await deps.notifier.publish(userId, {
        kind: "jobNoShowAutoCancelled",
        jobId: job.id,
      });
    } catch (error) {
      console.error(
        `notification jobNoShowAutoCancelled ${job.id}: ${errorNameOf(error)}`,
      );
    }
  }
}

function errorNameOf(error: unknown): string {
  return error instanceof Error ? error.name : typeof error;
}
