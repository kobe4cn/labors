// 距离展示的公共工具（#1828）：入参是 loader 在服务端取整后的结果
// （distance-rounding.ts 的 RoundedDistanceKm）——原始浮点不下发客户端：
// 取货 suburb 公开，精确的「取货到送达」距离能在公开的 suburb 中心点
// 表里唯一反推出送达 suburb（restricted，ADR 0017）。只引
// distance-rounding，不引 job-distance（nz-suburbs 大表不能进客户端
// bundle，见该文件头注释）。
import type { Lang } from "./index";
import { t } from "./index";
import type { RoundedDistanceKm } from "../core/distance-rounding";

/** 大约距离文案：「~8 km」/「约 8 km」，不足 1 km 是「<1 km」。 */
export function formatDistanceKm(
  lang: Lang,
  rounded: RoundedDistanceKm,
): string {
  return rounded === "<1"
    ? t(lang, "worker.jobs.distanceUnder1")
    : t(lang, "worker.jobs.distance").split("{km}").join(String(rounded));
}

/**
 * 送货单的「取货到送达」文案：{distance} 填同语言的 formatDistanceKm
 * 结果（带「~」或「<1」），两种距离的取整口径一致。
 */
export function formatPickupToDropoffKm(
  lang: Lang,
  rounded: RoundedDistanceKm,
): string {
  return t(lang, "worker.jobs.pickupToDropoff")
    .split("{distance}")
    .join(formatDistanceKm(lang, rounded));
}
