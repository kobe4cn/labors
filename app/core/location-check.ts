/**
 * 定位核对（#1901，ADR 0017 / GLOSSARY「Location Mismatch」）：算
 * Worker 定位到对比点的距离与状态。只提示、不拦截。
 *
 * 对比点由 locationCheckTarget 选：施工类 Check-in 与完工都对比 Job
 * 地址；送货类 Check-in（即取货）对比取货地址，完工对比送达地址。
 *
 * 判定（locationCheck）：
 * - 定位先规范化到落库精度（4 位小数，#40 决定 2-A）再判定：工人端
 *   提交前用浏览器原始坐标、服务端重算用落库坐标，精度不同会得出
 *   相反结论（#3347，500 米边界「500 m away + Location Mismatch」），
 *   统一以落库精度为准，对已落库坐标幂等；
 * - Job 存了精确坐标：haversine 精确距离，超过 500 米（500 米整不算）
 *   判 Location Mismatch；
 * - 没有精确坐标、suburb 查得到中心点：只给按中心点估算的距离，
 *   不判定（suburb 大小差别太大，用中心点判定会到处误报，ADR 0017）；
 * - 没有定位（拒绝授权、超时）：noLocation，不算 Mismatch；
 * - 既没坐标也查不到中心点：unknown，无可展示的距离。
 *
 * 本模块不 import nz-suburbs（表很大，#1520 的 Worker 子票要在客户端
 * 复用本模块）：中心点由调用方查好传入。返回值只含距离数字与状态，
 * 不回传坐标——坐标是隐私数据，不进日志和错误信息（ADR 0017）。
 */
import { haversineKm, type LatLng } from "./geo";
import { snapLatLng } from "./geo-fix";
import type { DistanceBand } from "./ports";

/** Location Mismatch 阈值（ADR 0017 / GLOSSARY）：超过才算，500 米整不算。 */
export const LOCATION_MISMATCH_THRESHOLD_M = 500;

/**
 * exact 分支的 meters 是显示用整数米：落库精度坐标下算出的距离四舍
 * 五入到米（#3347）。判 Mismatch 时至少是阈值 + 1——带标签时显示的
 * 距离一定超过 500 米，不会出现「500 m away + Location Mismatch」。
 */
export type LocationCheck =
  | { kind: "exact"; meters: number; mismatch: boolean }
  | { kind: "estimate"; km: number }
  | { kind: "noLocation" }
  | { kind: "unknown" };

/** 选点的输入：Job 里与定位核对有关的一组字段（其余字段无关）。 */
export interface LocationCheckJob {
  category?: { categoryId: string } | undefined;
  addressLat?: number;
  addressLng?: number;
  dropoffLat?: number;
  dropoffLng?: number;
  addressSuburb?: string;
  addressCity?: string;
  dropoffSuburb?: string;
  dropoffCity?: string;
}

/** 定位核对的相位：Check-in（施工类）或取货，完工（送货类是送达）。 */
export type LocationCheckPhase = "checkIn" | "evidence";

/** 选出的对比点：精确坐标（存了才有）与查中心点用的 suburb / city。 */
export interface LocationCheckTarget {
  target?: LatLng;
  suburb?: string;
  city?: string;
}

/**
 * 选定位核对的对比点（ADR 0017）：施工类两相都用 Job 地址一组；
 * 送货类 Check-in 用取货地址一组、完工用送达地址一组。坐标要 lat / lng
 * 都在才算精确坐标（写入时成对存，缺一半按没有处理）。
 */
export function locationCheckTarget(
  job: LocationCheckJob,
  phase: LocationCheckPhase,
): LocationCheckTarget {
  const useDropoff =
    job.category?.categoryId === "delivery" && phase === "evidence";
  if (useDropoff) {
    return {
      ...(job.dropoffLat !== undefined && job.dropoffLng !== undefined
        ? { target: { lat: job.dropoffLat, lng: job.dropoffLng } }
        : {}),
      suburb: job.dropoffSuburb,
      city: job.dropoffCity,
    };
  }
  return {
    ...(job.addressLat !== undefined && job.addressLng !== undefined
      ? { target: { lat: job.addressLat, lng: job.addressLng } }
      : {}),
    suburb: job.addressSuburb,
    city: job.addressCity,
  };
}

/**
 * 定位核对判定：有定位才谈距离（noLocation 优先）；有精确坐标给精确
 * 距离与 Mismatch 判定，否则退到中心点估算，两者都没有是 unknown。
 * 距离与判定都用规范化到落库精度的定位（#3347）；meters 是显示整数
 * 米，带 Mismatch 标签时至少 501。
 */
export function locationCheck(
  target: LatLng | undefined,
  suburbCenter: LatLng | undefined,
  fix: LatLng | undefined,
): LocationCheck {
  if (fix === undefined) return { kind: "noLocation" };
  const snapped = snapLatLng(fix);
  if (target !== undefined) {
    const m = haversineKm(target, snapped) * 1000;
    const mismatch = m > LOCATION_MISMATCH_THRESHOLD_M;
    return {
      kind: "exact",
      meters: mismatch
        ? Math.max(LOCATION_MISMATCH_THRESHOLD_M + 1, Math.round(m))
        : Math.round(m),
      mismatch,
    };
  }
  if (suburbCenter !== undefined) {
    return { kind: "estimate", km: haversineKm(suburbCenter, snapped) };
  }
  return { kind: "unknown" };
}

/**
 * 清理定位前算距离档（#3325 第 7 项，GLOSSARY：Data Retention）：坐标
 * 清掉之后只剩这个粗档，所以必须在清理那一刻算好。档位与页面「定位
 * 偏离」同一口径（#3441）：within500m 与其余档的分界直接复用
 * locationCheck 的 Mismatch 判定（只 snap fix、不 snap target），不另写
 * 距离比较；其余按精确距离分 500mTo2km / beyond2km（2000 米整还在
 * 第二档）。调用方只在该相有定位时调用；target 不存在（estimate /
 * unknown）时不走这里，由调用方记 unavailable。
 */
export function distanceBandOf(
  target: LatLng,
  fix: LatLng,
): Exclude<DistanceBand, "unavailable"> {
  const check = locationCheck(target, undefined, fix);
  if (check.kind !== "exact") {
    // 两个入参都非空，locationCheck 必然 exact；走到这里说明调用方
    // 违背了「该相有定位才调用」的约定。
    throw new Error("distanceBandOf requires a target and a fix");
  }
  if (!check.mismatch) return "within500m";
  // 不用 exact 分支的 meters：它是显示用整数米（Math.round），2000.1
  // 会被取整成 2000，档位边界就错了。
  return haversineKm(target, snapLatLng(fix)) * 1000 <= 2000
    ? "500mTo2km"
    : "beyond2km";
}
