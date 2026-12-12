// Worker「我的工单」列表的行数据（#300，design-system/labors/pages/
// worker.md「我的工单」：进行中 / 已完成两个分段）：从 Repository 的
// jobs / assignments 汇总。放 app/worker/ 而非 core（ADR 0005：core 保持
// 领域核心；页面汇总逻辑是展示层关注点）。行只带 id / title / status——
// Assignment 里的 evidence（照片 ref、备注、定位）等隐私字段不下发。
import type { Assignment, AssignmentStatus, Job } from "../core/ports";

/** 列表页的一行（只带展示需要的字段）。 */
export interface WorkerAssignmentRow {
  id: string;
  title: string;
  /**
   * 标题的原文语言（#808）：取自 job.description.lang，路由层据此按阅读者
   * 语言翻标题。只给 loader 用，不下发给组件（见路由里的下发行类型）。
   */
  titleLang: string;
  status: AssignmentStatus;
}

/**
 * 状态归到哪个分段：Accepted（已验收）与 Withdrawn（已免责退出，#398）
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
    jobs.map((job) => [job.id, { title: job.title, lang: job.description.lang }]),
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
    };
    if (isInProgress(a.status)) {
      inProgress.push(row);
    } else {
      completed.push(row);
    }
  }
  return { inProgress, completed };
}
