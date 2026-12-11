// 按查看者裁剪 Assignment 隐私数据（#167、#236；#40 人的决定 2-A、
// #49 的决定 B1）：定位、Before Photo、完工说明（evidence）与打回记录
// 只对本单 Requester、本单 Worker、Operator 可见；getAssignment 对所有
// 登录用户开放（#27），别的登录用户只见剔除后的副本。纯函数：不改
// 入参，裁剪是删键（不是赋 undefined），调用方用 hasProperty 就能判断
// 字段是否可见。「谁能看 Assignment」只有 canViewAssignment 这一份判断
// （#236），app/core/chat.ts 等模块复用它，不再各写一份。
import type { Assignment, User } from "./ports";

/**
 * Assignment 的可见性：本单 Requester、本单 Worker、Operator 返回
 * true，其他用户返回 false。全仓共用（chat 的 list、/photos/:ref 的
 * 授权都走这里）。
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
 * 返回按查看者裁剪过隐私数据的 Assignment。可见时原样返回同一个
 * 对象；不可见时返回删掉 beforePhotoRef、beforePhotoRefs、
 * checkInLocation、evidence 四个键、rejections 置空的副本，其余字段不变。
 */
export function assignmentViewFor(
  viewer: User,
  assignment: Assignment,
): Assignment {
  if (canViewAssignment(viewer, assignment)) {
    return assignment;
  }
  const {
    beforePhotoRef: _beforePhotoRef,
    beforePhotoRefs: _beforePhotoRefs,
    checkInLocation: _checkInLocation,
    evidence: _evidence,
    ...rest
  } = assignment;
  return { ...rest, rejections: [] };
}
