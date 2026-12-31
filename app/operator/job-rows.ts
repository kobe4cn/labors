// 运营后台 Job 列表行的纯函数汇总（#839，运营人工核对 1a）：从
// Repository 的一页数据里派生展示行字段。筛选和分页在 Repository 里做
// （STR-015 / #3086 推翻 #48「不在 SQL / Repository 加按条件查询」的
// 决定——全量 operatorJobRows 随全表 Job 数增长，压测 p95 不可接受；
// 同 app/requester/job-rows.ts 的内存过滤不受影响），operatorJobRows
// 只负责派生行字段，对已筛过的页再筛一遍结果不变。参数按位置传
// （conventions.test.ts 禁止路由里整体下发 Job）。
import type { Cents } from "../core/money";
import { IN_PROGRESS_STATUSES } from "../core/grab-limits";
import { currentAssignmentForRow } from "../core/marketplace/current-assignment-for-row";
import type { Assignment, Job, JobStatus, TimeWindow } from "../core/ports";
import { disputeAwareStatus } from "./display-status";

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
  /**
   * 展示 Status：默认照 Job 状态；当前 Assignment 是 disputed 时不再
   * 显示 grabbed，改按共用口径显示 disputed / disputeResolved（#3654，
   * 结案只看记录的 resolvedAt）。accepted 不在这里翻（列表维持
   * job.status，#3654 的 sandcastle:decided 评论）。
   */
  status: JobStatus | "disputed" | "disputeResolved";
  /** 是否已有 Worker 接单：有当前（未放弃）Assignment 且未撤回；
   *  已判 No-show 的旧行在 Job 回 open（重新放出）时不算（#2661）。 */
  hasWorker: boolean;
}

/**
 * 运营视角的全部 Job 行，按 filter 过滤、publishedAt 倒序（相同时按 id
 * 排，保证稳定）。open 只看 Job 状态；inProgress 要求 Job 是 grabbed 且
 * 当前 Assignment 还在履约中（IN_PROGRESS_STATUSES）——accepted /
 * disputed 已脱离「进行中」，withdrawn（含 #402 免责退出）也不算。
 * resolvedIds 是 Dispute 已结案的当前 Assignment id 集合（调用方对本页
 * disputed 行一次批量查回，#3654）：只影响 disputed 行的展示 Status，
 * 不参与筛选——?status= 仍按 Job 状态筛。
 */
export function operatorJobRows(
  jobs: readonly Job[],
  assignments: readonly Assignment[],
  filter: OperatorJobFilter,
  resolvedIds: ReadonlySet<string>,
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
        const assignment = currentAssignmentForRow(job, assignments);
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
      // 与详情页、Requester 列表同一份口径（currentAssignmentForRow）：
      // 已放弃的不算，已判 No-show 的旧行在 Job 回 open 时也不算（#2661）。
      const assignment = currentAssignmentForRow(job, assignments);
      return {
        id: job.id,
        title: job.title,
        categoryId: job.category?.categoryId,
        addressSuburb: job.addressSuburb,
        addressCity: job.addressCity,
        timeWindow: job.timeWindow,
        price: job.price,
        // Dispute 口径（#3654）：disputed 行按结案与否显示 disputed /
        // disputeResolved，不再显示 grabbed；其余行原样返回 job.status。
        status: disputeAwareStatus(
          job.status,
          assignment?.status,
          assignment !== undefined && resolvedIds.has(assignment.id),
        ),
        hasWorker: assignment !== undefined && assignment.status !== "withdrawn",
      };
    });
}
