// Job 发布照片的可见范围（#2266 / #2267，#1492 拆；可见范围见 GLOSSARY
// 「Job」条目与 #1492 评论 Q1–Q3）：本单 Requester、Organization 名下
// Job 的当前 Member（含管理员，成员关系每次实时查，ADR 0007）、
// Operator（general / finance 不分档）能看；Worker 按 #1492 评论
// Q1–Q3 的人的决定放行——Job 开放且没有 Assignment 时与抢单列表同一
// 套判断（canSeeOpenJob，懒调用，只有 open 且无 Assignment 才会查）；
// 有 Assignment（Grab 之后）按 canViewAssignmentNow，本单 Worker 可
// 见；pendingPayment / paymentFailed（支付没完成）与 cancelled /
// expired（#2266：只有本单 Requester、同 Org、Operator）Worker 一律
// 不可见。/photos/:ref 的 Job 照片分支只走这一份判断。写法照
// assignment-view.ts 的 canViewAssignmentNow。
import { isValidOrgId } from "./ids";
import { canViewAssignmentNow } from "./assignment-view";
import { workerCanSeeOpenJob } from "./worker-open-job-access";
import type { Job, JobStatus, Repository, User } from "./ports";

/**
 * Worker 分支的放行依据（#2267）：路由把本单那条 Assignment 传进来
 * （已放弃的除外；photos.tsx 走到该分支时才按 Job 懒查，#3543）；
 * canSeeOpenJob 懒调用，只在 open 且没有 Assignment 时才查库。
 */
export interface WorkerJobPhotoAccess {
  /** 本单 Assignment（Grab 之后才有；已放弃的不算）。 */
  assignment?: { requesterId: string; workerId: string };
  /** Job 仍 open 且无 Assignment 时按抢单列表口径判断。 */
  canSeeOpenJob: () => Promise<boolean>;
}

/**
 * 路由侧组装 Worker 分支的放行依据（#2267 的 /photos/:ref 与 #2268 的
 * Worker 详情页共用）：assignment 由调用方给——photos.tsx 走到该分支
 * 时才按 Job 懒查（listAssignmentsForJobs，#3543），详情页用
 * getAssignmentForJob 的结果，两边都不含已放弃的；非 Worker 角色返回
 * undefined，canViewJobPhoto 的 Requester / Operator 分支用不到它。
 * canSeeOpenJob 懒调用，调用时刻才取 now。
 */
export function workerPhotoAccessFor(
  repo: Repository,
  job: Job,
  viewer: User,
  assignment: WorkerJobPhotoAccess["assignment"],
): WorkerJobPhotoAccess | undefined {
  if (viewer.role !== "worker") {
    return undefined;
  }
  return {
    assignment,
    canSeeOpenJob: () => workerCanSeeOpenJob(repo, job, viewer.id, new Date()),
  };
}

/** Worker 不可见的终局状态：支付没完成、或 Grab 前后已取消 / 过期。 */
const WORKER_NEVER_SEES: ReadonlySet<JobStatus> = new Set([
  "pendingPayment",
  "paymentFailed",
  "cancelled",
  "expired",
]);

/**
 * 查看者此刻能否看这张 Job 的发布照片。个人单的 requesterId 是用户
 * id，先过 isValidOrgId 再查成员关系，非法形状不进仓库。
 */
export async function canViewJobPhoto(
  viewer: User,
  job: Pick<Job, "requesterId" | "status">,
  isOrgMember: (orgId: string, userId: string) => Promise<boolean>,
  worker?: WorkerJobPhotoAccess,
): Promise<boolean> {
  switch (viewer.role) {
    case "operator":
      return true;
    case "worker": {
      // 先挡终局状态再判断 Assignment：Grab 后过期的 Job 仍有
      // Assignment，不能因为「是本单 Worker」就放行。
      if (WORKER_NEVER_SEES.has(job.status)) {
        return false;
      }
      if (worker?.assignment !== undefined) {
        // Grab 之后按 Assignment 的可见范围：本单 Worker（含组织单的
        // 现任 Member 口径，与 chat / /photos 的 Assignment 分支同一份）。
        return canViewAssignmentNow(viewer, worker.assignment, isOrgMember);
      }
      if (job.status === "open") {
        return worker?.canSeeOpenJob() ?? false;
      }
      return false;
    }
    case "requester":
      break;
  }
  if (job.requesterId === viewer.id) {
    return true;
  }
  if (!isValidOrgId(job.requesterId)) {
    return false;
  }
  return isOrgMember(job.requesterId, viewer.id);
}
