// Job 发布照片的可见范围（#2266，#1492 拆 3/6；可见范围见 GLOSSARY
// 「Job」条目与 #1492 评论 Q1–Q3）：本单 Requester、Organization 名下
// Job 的当前 Member（含管理员，成员关系每次实时查，ADR 0007）、
// Operator（general / finance 不分档）能看；Worker 本票一律不能看——
// 下一张子票在这里加 Worker 的放行规则。/photos/:ref 的 Job 照片分支
// 只走这一份判断。写法照 assignment-view.ts 的 canViewAssignmentNow。
import { isValidOrgId } from "./ids";
import type { Job, User } from "./ports";

/**
 * 查看者此刻能否看这张 Job 的发布照片。个人单的 requesterId 是用户
 * id，先过 isValidOrgId 再查成员关系，非法形状不进仓库。
 */
export async function canViewJobPhoto(
  viewer: User,
  job: Pick<Job, "requesterId">,
  isOrgMember: (orgId: string, userId: string) => Promise<boolean>,
): Promise<boolean> {
  switch (viewer.role) {
    case "operator":
      return true;
    case "worker":
      return false;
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
