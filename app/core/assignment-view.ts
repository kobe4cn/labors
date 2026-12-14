// 按查看者裁剪 Assignment 隐私数据（#167、#236；#40 人的决定 2-A、
// #49 的决定 B1）：定位、Before Photo（拍摄时间是照片元数据，#412，
// 按照片同等裁剪）、完工说明（evidence）、打回记录与 Variation（含
// 说明，#18）只对本单 Requester、本单 Worker、Operator
// 可见；Organization 名下的工单对它的 Member（含管理员）同样可见
// （#1135）。getAssignment 对所有
// 登录用户开放（#27），别的登录用户只见剔除后的副本。纯函数：不改
// 入参，裁剪是删键（不是赋 undefined），调用方用 hasProperty 就能判断
// 字段是否可见。「谁能看 Assignment」只有 canViewAssignment /
// canViewAssignmentNow 这一份判断（#236，异步版先跑同步规则再认
// Member），app/core/chat.ts、/photos/:ref 的授权都复用，不再各写一份。
import { isValidOrgId } from "./ids";
import type { Assignment, User } from "./ports";

/**
 * Assignment 的可见性：本单 Requester、本单 Worker、Operator 返回
 * true，其他用户返回 false。全仓共用（chat 的 list、/photos/:ref 的
 * 授权都走这里）。异步的成员判断见 canViewAssignmentNow。
 */
export function canViewAssignment(
  viewer: User,
  a: { requesterId: string; workerId: string },
): boolean {
  return (
    viewer.role === "operator" ||
    viewer.id === a.requesterId ||
    viewer.id === a.workerId
  );
}

/**
 * canViewAssignment 的异步版（#1135）：同步规则放行就直接放行（不查
 * 成员关系）；否则 requesterId 是合法的 org id、且查看者此刻是它的
 * Member（含管理员——isMember 回调由调用方按端口 getOrganizationMember
 * 给出）时也放行。成员关系每次实时查（ADR 0007），不缓存；个人单的
 * requesterId 是用户 id，先过 isValidOrgId 再查，非法形状不进仓库。
 */
export async function canViewAssignmentNow(
  viewer: User,
  a: { requesterId: string; workerId: string },
  isMember: (orgId: string, userId: string) => Promise<boolean>,
): Promise<boolean> {
  if (canViewAssignment(viewer, a)) {
    return true;
  }
  if (!isValidOrgId(a.requesterId)) {
    return false;
  }
  return isMember(a.requesterId, viewer.id);
}

/**
 * 返回按查看者裁剪过隐私数据的 Assignment。可见时原样返回同一个
 * 对象；不可见时返回删掉 beforePhotoRef、beforePhotoRefs、
 * beforePhotoCapturedAt、checkInLocation、evidence 五个键、
 * variations 与 rejections 置空的副本，其余字段不变。拍摄时间
 * （#412）是照片元数据，按照片同等裁剪。variations 的说明（#18）
 * 与打回理由一样是当事人之间的用户内容，非当事人整体不可见。
 *
 * viewerIsOrgMember（#1135）：查看者此刻是 requesterId 那个
 * Organization 的 Member 时传 true，返回完整数据。成员是否成立由
 * 调用方按 canViewAssignmentNow 的同一条规则算出（isValidOrgId +
 * 实时查，ADR 0007），这里不另写判断。
 */
export function assignmentViewFor(
  viewer: User,
  assignment: Assignment,
  viewerIsOrgMember = false,
): Assignment {
  if (viewerIsOrgMember || canViewAssignment(viewer, assignment)) {
    return assignment;
  }
  const {
    beforePhotoRef: _beforePhotoRef,
    beforePhotoRefs: _beforePhotoRefs,
    beforePhotoCapturedAt: _beforePhotoCapturedAt,
    checkInLocation: _checkInLocation,
    evidence: _evidence,
    ...rest
  } = assignment;
  return { ...rest, variations: [], rejections: [] };
}
