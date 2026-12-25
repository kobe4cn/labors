// 距离展示的公共工具（#1828）：入参是 loader 在服务端取整后的结果
// （distance-rounding.ts 的 RoundedDistanceKm）。取整只服务于展示
//（原始浮点不下发客户端，原始 km 留在服务端）——ADR 0019 起送达
// suburb / city 在「Worker 浏览开放 Job」时可见，它不再是防反推手段，
// 只是没有按小数展示距离的需求。只引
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

/**
 * 精确距离文案（#2845）：<1000 m 填米模板的 {m}（四舍五入取整），
 * ≥1000 m 填公里模板的 {km}（toFixed(1)，与 Requester / Operator 端
 * 现有写法一致，1150 → 「1.1」）。模板由调用方用各自字典键传入，
 * 函数里不取字典。
 */
export function formatExactDistance(
  meters: number,
  templates: { meters: string; km: string },
): string {
  if (meters < 1000) {
    return templates.meters
      .split("{m}")
      .join(String(Math.round(meters)));
  }
  return templates.km.split("{km}").join((meters / 1000).toFixed(1));
}
