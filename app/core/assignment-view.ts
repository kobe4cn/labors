// 按查看者裁剪 Assignment 定位（#167，#40 人的决定 2-A）：Check-in 与
// Completion Evidence 的浏览器定位只对本单 Requester、本单 Worker、
// Operator 可见；getAssignment 对所有登录用户开放（#27），别的登录用户
// 只见剔除定位后的副本。纯函数：不改入参，裁剪是删键（不是赋
// undefined），调用方用 hasProperty 就能判断定位是否可见。可见性判断
// 与 app/core/chat.ts 的 canView 同一约定（operator，或 requesterId /
// workerId 相符）。
import type { Assignment, User } from "./ports";

/**
 * 返回按查看者裁剪过定位的 Assignment。可见时原样返回同一个对象；
 * 不可见时返回去掉 checkInLocation 的副本（evidence 存在时浅拷贝后
 * 去掉 location），其余字段不变。
 */
export function assignmentViewFor(
  viewer: User,
  assignment: Assignment,
): Assignment {
  if (
    viewer.role === "operator" ||
    viewer.id === assignment.requesterId ||
    viewer.id === assignment.workerId
  ) {
    return assignment;
  }
  const { checkInLocation: _checkInLocation, ...rest } = assignment;
  if (rest.evidence === undefined) {
    return rest;
  }
  const { location: _location, ...evidence } = rest.evidence;
  return { ...rest, evidence };
}
