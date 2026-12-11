// 「我的工单」列表行的纯函数汇总（#142）：从 Repository 的三份列表数据里
// 拼出每个 Job 的展示行。不在 SQL / Repository 加按 Requester 查询的方法
//（#48 的决定评论），过滤在内存里做。
import type { LedgerEntry } from "../core/ledger";
import type { Cents } from "../core/money";
import { netForJob } from "../core/job-refund";
import type { Assignment, Job, TimeWindow } from "../core/ports";
import type { BadgeStatus } from "../ui/status-badge";

export interface RequesterJobRow {
  id: string;
  title: string;
  status: BadgeStatus;
  timeWindow: TimeWindow;
  jobPriceCents: Cents;
  serviceFeeCents: Cents;
}

/**
 * 当前 Requester 的工单行：只保留 requesterId 相符的 Job；状态有 Assignment
 * 时取 Assignment 的 status，否则取 Job 的 status；Service Fee 取账本里该
 * Job 汇到 FEE 账户的净额（ADR 0004 价格透明——费率以后改了，旧单仍显示
 * 当时实际收的钱，不按当前费率重算；改价 / 取消退掉的差额要从净额里扣，
 * #394：按毛额算会把已退的 Service Fee 显示成还在收）。
 */
export function requesterJobRows(
  requesterId: string,
  jobs: readonly Job[],
  assignments: readonly Assignment[],
  ledger: readonly LedgerEntry[],
): RequesterJobRow[] {
  // 不改传入的数组（调用方还会用它）；发布时间相同（同秒）时按 id 稳定排序。
  const mine = [...jobs]
    .filter((job) => job.requesterId === requesterId)
    .sort(
      (a, b) =>
        b.publishedAt.getTime() - a.publishedAt.getTime() ||
        a.id.localeCompare(b.id),
    );
  return mine.map((job) => {
    const assignment = assignments.find((a) => a.jobId === job.id);
    return {
      id: job.id,
      title: job.title,
      status: assignment?.status ?? job.status,
      timeWindow: job.timeWindow,
      jobPriceCents: job.price,
      serviceFeeCents: serviceFeeCentsFor(job.id, ledger),
    };
  });
}

/** 账本里该 Job 的 Service Fee 净额（to FEE 加、from FEE 减；没有时为 0）。 */
function serviceFeeCentsFor(
  jobId: string,
  ledger: readonly LedgerEntry[],
): Cents {
  return netForJob(jobId, ledger).feeNet;
}
