// 距离展示的公共工具（#1828）：命令层算出的是原始 km（浮点），取整
// （distance-rounding.ts）与文案只在展示时发生，不进存储。只引
// distance-rounding，不引 job-distance（nz-suburbs 大表不能进客户端
// bundle，见该文件头注释）。
import type { Lang } from "./index";
import { t } from "./index";
import { roundDistanceKm } from "../core/distance-rounding";

/** 大约距离文案：「~8 km」/「约 8 km」，不足 1 km 是「<1 km」。 */
export function formatDistanceKm(lang: Lang, km: number): string {
  const rounded = roundDistanceKm(km);
  return rounded === "<1"
    ? t(lang, "worker.jobs.distanceUnder1")
    : t(lang, "worker.jobs.distance").split("{km}").join(String(rounded));
}

/**
 * 送货单的「取货到送达」文案：{distance} 填同语言的 formatDistanceKm
 * 结果（带「~」或「<1」），两种距离的取整口径一致。
 */
export function formatPickupToDropoffKm(lang: Lang, km: number): string {
  return t(lang, "worker.jobs.pickupToDropoff").split("{distance}").join(formatDistanceKm(lang, km));
}
