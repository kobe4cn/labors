/**
 * 距离展示的取整（#1828）：列表卡片的大约距离按整公里取整，不足
 * 1 km 显示「<1」。只做数字处理，不 import 任何东西——路由和 i18n
 * 可以静态引用；nz-suburbs 大表只在 job-distance.ts 里，由服务端动态
 * 加载，不会经本文件进客户端 bundle。
 */

/** 取整结果：不足 1 km 是字面量「<1」，否则是四舍五入后的整公里数。 */
export type RoundedDistanceKm = "<1" | number;

export function roundDistanceKm(km: number): RoundedDistanceKm {
  if (km < 1) return "<1";
  return Math.round(km);
}
