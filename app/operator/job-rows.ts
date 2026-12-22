// 运营后台 Job 列表行的纯函数汇总（#839，运营人工核对 1a）：从
// Repository 的列表数据里拼出全部 Job 的展示行。不在 SQL / Repository 加
// 按条件查询的方法（#48 的决定评论，同 app/requester/job-rows.ts），过滤
// 在内存里做。参数按位置传（conventions.test.ts 禁止路由里整体下发 Job）。
import type { Cents } from "../core/money";
import { IN_PROGRESS_STATUSES } from "../core/grab-limits";
import type { Assignment, Job, JobStatus, TimeWindow } from "../core/ports";

/** ?status= 的白名单；白名单外的值一律按 all 处理（不回 400）。 */
export type OperatorJobFilter = "all" | "open" | "inProgress";

/**
 * 解析 ?status= 的原始值（URLSearchParams.get 的返回是 string | null，
 * 任何不可信来源都可能）：只有白名单里的三个字符串原样返回，其余
 * （大小写不同、空串、非字符串、数组）一律回落 "all"，页面照常展示。
 */
export function parseStatusFilter(raw: unknown): OperatorJobFilter {
  return raw === "open" || raw === "inProgress" ? raw : "all";
}

export interface OperatorJobRow {
  id: string;
  title: string;
  /** Job 的 Category 快照里的 id；旧 Job 没有快照时无值，页面显示占位文案。 */
  categoryId?: string;
  /** 地址只下发 suburb / city（#203：street、postcode 不给运营核对用）。 */
  addressSuburb?: string;
  addressCity?: string;
  timeWindow: TimeWindow;
  price: Cents;
  status: JobStatus;
  /** 是否已有 Worker 接单：有当前（未放弃）Assignment 且未撤回。 */
  hasWorker: boolean;
}

/**
 * 运营视角的全部 Job 行，按 filter 过滤、publishedAt 倒序（相同时按 id
 * 排，保证稳定）。open 只看 Job 状态；inProgress 要求 Job 是 grabbed 且
 * 当前 Assignment 还在履约中（IN_PROGRESS_STATUSES）——accepted /
 * disputed 已脱离「进行中」，withdrawn（含 #402 免责退出）也不算。
 */
export function operatorJobRows(
  jobs: readonly Job[],
  assignments: readonly Assignment[],
  filter: OperatorJobFilter,
): OperatorJobRow[] {
  // 不改传入的数组（调用方还会用它）；发布时间相同（同秒）时按 id 稳定排序。
  return [...jobs]
    .filter((job) => {
      if (filter === "open") {
        return job.status === "open";
      }
      if (filter === "inProgress") {
        if (job.status !== "grabbed") {
          return false;
        }
        const assignment = currentAssignment(job, assignments);
        return (
          assignment !== undefined &&
          IN_PROGRESS_STATUSES.includes(assignment.status)
        );
      }
      return true;
    })
    .sort(
      (a, b) =>
        b.publishedAt.getTime() - a.publishedAt.getTime() ||
        a.id.localeCompare(b.id),
    )
    .map((job) => {
      const assignment = currentAssignment(job, assignments);
      return {
        id: job.id,
        title: job.title,
        categoryId: job.category?.categoryId,
        addressSuburb: job.addressSuburb,
        addressCity: job.addressCity,
        timeWindow: job.timeWindow,
        price: job.price,
        status: job.status,
        hasWorker: assignment !== undefined && assignment.status !== "withdrawn",
      };
    });
}

/**
 * Job 当前的（未放弃的）Assignment：写法同 app/requester/job-rows.ts
 *（与 cancelJob 的找法一致）。#629 之后一张 Job 可能有多条 Assignment，
 * 已放弃的不算；#2555 之后已判 No-show 的行也同时满足这个找法，等重新
 * 放出的票（#2557 起）再排除，本票不改行为。
 */
function currentAssignment(
  job: Job,
  assignments: readonly Assignment[],
): Assignment | undefined {
  return assignments.find(
    (a) => a.jobId === job.id && a.abandonedAt === undefined,
  );
}
