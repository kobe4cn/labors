// 按查看者裁剪 Job 地址（#164，#40 人的决定 1-A）：
// - Operator、本单 Requester：完整地址；
// - 本单 Worker：Acceptance（acceptedAt 已设置）前完整（要去干活），
//   之后只剩 Suburb 和城市；
// - 其他所有人（含别的 Worker、别的 Requester）：只剩 Suburb 和城市。
// 纯函数：不改入参，裁剪是删键（不是赋 undefined），让调用方用
// hasProperty 就能判断字段是否可见。
import type { Assignment, Job, User } from "./ports";

/**
 * Job 字段分级（#203）：restricted 字段只给有权限的查看者（权限判断见
 * jobViewFor），public 字段所有人可见。白名单方式——以后加字段（经纬度、
 * 联系电话……）必须在这里分级，漏掉的键会让 job-view.test.ts 的键覆盖
 * 用例失败（vitest 不做类型检查，编译失败挡不住 npm test）。
 */
export const JOB_FIELD_ACCESS: Record<keyof Job, "public" | "restricted"> = {
  id: "public",
  requesterId: "public",
  title: "public",
  description: "public",
  price: "public",
  timeWindow: "public",
  status: "public",
  publishedAt: "public",
  addressStreet: "restricted",
  addressSuburb: "public",
  addressCity: "public",
  addressPostcode: "restricted",
  category: "public",
};
/**
 * 返回按查看者裁剪过地址的 Job。可见时原样返回同一个对象，
 * 不可见时返回只含 public 字段的副本（遍历 job 自己的键，不是表的键：
 * 旧单可能没有 category，裁剪后也不该多出键）。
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
  // 从 job 的键里只保留 public 的：先浅拷再删，不改入参。断言安全：副本
  // 来自 Job，且只删了键、没加没改，形状仍是（少了 restricted 字段的）Job。
  const view: Partial<Job> = { ...job };
  for (const key of Object.keys(job) as Array<keyof Job>) {
    if (JOB_FIELD_ACCESS[key] === "restricted") {
      delete view[key];
    }
  }
  return view as Job;
}
