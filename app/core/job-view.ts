// 按查看者裁剪 Job 地址（#164，#40 人的决定 1-A）：
// - Operator、本单 Requester：完整地址；
// - 本单 Worker：Acceptance（acceptedAt 已设置）前完整（要去干活），
//   之后只剩 Suburb 和城市；
// - 其他所有人（含别的 Worker、别的 Requester）：只剩 Suburb 和城市。
// 纯函数：不改入参，裁剪是删键（不是赋 undefined），让调用方用
// hasProperty 就能判断字段是否可见。
import type { Assignment, Job, User } from "./ports";

/**
 * 返回按查看者裁剪过地址的 Job。可见时原样返回同一个对象，
 * 不可见时返回剔除 addressStreet / addressPostcode 的副本。
 * 判断用 job.requesterId（open 单没有 Assignment）。
 */
export function jobViewFor(
  viewer: User,
  job: Job,
  assignment: Assignment | undefined,
): Job {
  if (viewer.role === "operator") {
    return job;
  }
  if (viewer.id === job.requesterId) {
    return job;
  }
  if (assignment?.workerId === viewer.id && assignment.acceptedAt === undefined) {
    return job;
  }
  const { addressStreet: _street, addressPostcode: _postcode, ...redacted } = job;
  return redacted;
}
