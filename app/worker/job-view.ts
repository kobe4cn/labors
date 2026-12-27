// 抢单页的「列表 / 地图」视图切换（#2574，ADR 0020）：?view= 的白名单
// 解析与切换条、排序条共用的地址拼法。默认值（列表、按开始时间）不写进
// URL（#1829：同一页面只有一个地址，刷新、分享不出现等价 URL）。
import type { JobSort } from "./open-job-sort";

/** 视图：默认列表（URL 不带参数），?view=map 是地图。 */
export type JobView = "list" | "map";

/**
 * 解析 ?view= 的原始值（不可信来源）：只有精确的 "map" 返回 map，其余
 * （大小写不同、带空白、全角近形字符、乱值、非字符串、数组）一律回落
 * list。写法同 parseJobSort。
 */
export function parseJobView(raw: unknown): JobView {
  return raw === "map" ? "map" : "list";
}

/**
 * 抢单页地址：只带非默认的 sort / view / page，参数顺序固定（sort、view、
 * page）。page 只有 > 1 才写进 URL：切换排序或视图不传 page，天然回到
 * 第 1 页（STR-017，#3089）。
 */
export function jobsHref({
  sort,
  view,
  page,
}: {
  sort: JobSort;
  view: JobView;
  page?: number;
}): string {
  const params = new URLSearchParams();
  if (sort !== "start") params.set("sort", sort);
  if (view !== "list") params.set("view", view);
  if (page !== undefined && page > 1) params.set("page", String(page));
  const query = params.toString();
  return query === "" ? "/worker/jobs" : `/worker/jobs?${query}`;
}
