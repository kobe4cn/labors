// 可抢列表的排序（#1829）：?sort= 的解析与两种排序的纯函数，路由
// loader 在内存里排序用——不查库、排序键只用服务端已有的原始距离
//（ADR 0017：toJobKm 不下发浏览器）。不放 app/core/job-distance.ts：
// 那里带 nz-suburbs 大表、只在服务端动态 import，本文件要被路由静态
// 引用。

/** 排序选项：默认按开始时间（URL 不带参数），?sort=distance 按距离。 */
export type JobSort = "start" | "distance";

/**
 * 解析 ?sort= 的原始值（URLSearchParams.get 的返回是 string | null，任何
 * 不可信来源都可能）：只有精确的 "distance" 返回 distance，其余（大小写
 * 不同、带空白、乱值、非字符串、数组）一律回落 start。白名单写法同
 * app/operator/job-rows.ts 的 parseStatusFilter。
 */
export function parseJobSort(raw: unknown): JobSort {
  return raw === "distance" ? "distance" : "start";
}

/**
 * 两种排序（#1829）：先 slice 复制再排，不改入参（conventions 禁止
 * ...jobs 展开写法）。sort 稳定，并列时保持门面返回的原顺序。
 * - start：按 timeWindow.start 升序（默认，#235 起的行为）。
 * - distance：按原始 toJobKm 升序（票面 decided：距离相同按原始 km 相等
 *   判断，不用取整后的显示值——同一个显示值可能对应一段 km 区间）；没有
 *   toJobKm 键的排最后，它们之间按开始时间升序（兜底行本来不可见）。
 */
export function sortOpenJobs<
  T extends { job: { timeWindow: { start: Date } }; toJobKm?: number },
>(entries: readonly T[], sort: JobSort): T[] {
  const sorted = entries.slice();
  if (sort === "start") {
    return sorted.sort(byStartTime);
  }
  return sorted.sort((a, b) => {
    const aKm = a.toJobKm;
    const bKm = b.toJobKm;
    if (aKm === undefined && bKm === undefined) {
      return byStartTime(a, b);
    }
    // 一边有一边没有：没有距离的排最后。
    if (aKm === undefined) return 1;
    if (bKm === undefined) return -1;
    // 距离相同按开始时间升序。
    if (aKm !== bKm) return aKm - bKm;
    return byStartTime(a, b);
  });
}

function byStartTime(
  a: { job: { timeWindow: { start: Date } } },
  b: { job: { timeWindow: { start: Date } } },
): number {
  return a.job.timeWindow.start.getTime() - b.job.timeWindow.start.getTime();
}
