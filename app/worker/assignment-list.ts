// Worker「我的工单」列表的行数据（#300，design-system/labors/pages/
// worker.md「我的工单」：进行中 / 已完成两个分段）：从 Repository 的
// jobs / assignments 汇总。放 app/worker/ 而非 core（ADR 0005：core 保持
// 领域核心；页面汇总逻辑是展示层关注点）。行只带 id / title / status /
// isDelivery——Assignment 里的 evidence（照片 ref、备注、定位）等
// 隐私字段不下发。#2551：行带 noShow——被判 No-show 的单（noShowAt 有值）
// 徽章换专用文案，不再显示成普通 Abandonment 的「已退出」。
import type { Assignment, AssignmentStatus, Job } from "../core/ports";
import { titleContent } from "../i18n/title-content";

/** 列表页的一行（只带展示需要的字段）。 */
export interface WorkerAssignmentRow {
  id: string;
  title: string;
  /**
   * 标题的原文语言（#808）：按标题内容单独识别（#3677），识别不出回落
   * job.description.lang；路由层据此按阅读者语言翻标题。只给 loader 用，
   * 不下发给组件（见路由里的下发行类型）。
   */
  titleLang: string;
  status: AssignmentStatus;
  /**
   * 是否送货类（#1063）：按 job.category?.categoryId === "delivery"
   *（#12 决定 1）。送货类的 Check-in 是取货，路由层徽章文案不同；
   * 非送货与没类目的 Job 都算 false。
   */
  isDelivery: boolean;
  /**
   * 是否被判 No-show（#2551，GLOSSARY「No-show」）：按 noShowAt 有无值
   * 判，不按 status——No-show 与普通 Abandonment 的 status 都是
   * withdrawn，二者靠 noShowAt / abandonedAt 区分。
   */
  noShow: boolean;
}

/**
 * 状态归到哪个分段：Accepted（已验收）与 Withdrawn（已退出，#398）
 * 算已完成；其余（grabbed / checkedIn / evidenceSubmitted / rejected /
 * disputed）都还在履约中。
 */
export function isInProgress(status: AssignmentStatus): boolean {
  return status !== "accepted" && status !== "withdrawn";
}

/**
 * 汇总 worker 本人的工单行：只留 workerId 匹配的 Assignment，标题与原文
 * 语言按 jobId 从 jobs 里取（取不到的跳过——没有 Job 就没有标题可展示），
 * 两组各自按 grabbedAt 倒序（最新抢的在最前）。
 */
export function workerAssignmentRows(
  workerId: string,
  jobs: Job[],
  assignments: Assignment[],
): { inProgress: WorkerAssignmentRow[]; completed: WorkerAssignmentRow[] } {
  const titleByJobId = new Map(
    jobs.map((job) => [
      job.id,
      {
        title: job.title,
        // 标题语言按标题内容识别（#3677），识别不出回落描述的语言。
        lang: titleContent(job.title, job.description.lang).lang,
        // 送货判定（#1063）：一并存进 Map，建行时取。
        isDelivery: job.category?.categoryId === "delivery",
      },
    ]),
  );
  const mine = assignments
    .filter((a) => a.workerId === workerId)
    .sort((a, b) => b.grabbedAt.getTime() - a.grabbedAt.getTime());

  const inProgress: WorkerAssignmentRow[] = [];
  const completed: WorkerAssignmentRow[] = [];
  for (const a of mine) {
    const entry = titleByJobId.get(a.jobId);
    if (entry === undefined) {
      continue;
    }
    const row: WorkerAssignmentRow = {
      id: a.id,
      title: entry.title,
      titleLang: entry.lang,
      status: a.status,
      isDelivery: entry.isDelivery,
      noShow: a.noShowAt !== undefined,
    };
    if (isInProgress(a.status)) {
      inProgress.push(row);
    } else {
      completed.push(row);
    }
  }
  return { inProgress, completed };
}
