// 「使用当前位置」的距离与排序（#2497，ADR 0020）：Worker 点了按钮并
// 拿到定位后，列表的大约距离改在浏览器里按**当前位置到取货 suburb 中心
// 点**现算，「按距离」排序同口径；没有定位（没点、拒绝、超时、不支持）
// 时原样用服务端按常驻区域算好的距离与顺序。定位只放组件状态，不上传
// 服务器（ADR 0020）。纯函数，不碰 DOM / navigator；只从 core/distance
// 引入——静态 import 图不能出现 nz-suburbs 大表或 job-distance（守卫见
// app/core/distance.test.ts，ADR 0020「客户端的距离计算」）。
import {
  haversineKm,
  roundDistanceKm,
  type LatLng,
  type RoundedDistanceKm,
} from "../core/distance";

import type { JobSort } from "./open-job-sort";

/** 距离口径：home = 常驻区域估算（服务端算好下发），current = 当前位置。 */
export type DistanceBasis = "home" | "current";

/**
 * 参与当前位置距离计算的行的最小形状（路由 loader 下发的 OpenJobRow
 * 满足它，结构化匹配、不重复定义行类型）。pickupCenter 与路由同口径：
 * 取货 suburb 查不到中心点时不写这个键。
 */
export interface CurrentLocationRow {
  distanceKm: RoundedDistanceKm | null;
  pickupCenter?: LatLng;
}

/**
 * 按当前位置重算每行距离、并在「按距离」排序下稳定重排。不改入参：
 * 返回的行是浅拷贝，数组是新数组。
 * - position 为 null：距离与顺序原样保留（服务端已按 sort 排好），basis
 *   是 "home"。
 * - 有定位：每行 distanceKm = roundDistanceKm(haversineKm(position,
 *   pickupCenter))，basis 是 "current"；缺 pickupCenter 的行 distanceKm
 *   置 null（卡片不显示距离）。
 * - 只有 sort === "distance" 才重排：按**原始 km**升序（不用取整后的
 *   显示值，同一个显示值对应一段 km 区间，口径同 sortOpenJobs）；缺中心
 *   点的排最后；原始 km 并列时保持服务端顺序（行上没有原始开始时间，
 *   服务端在 distance 排序下已把并列项按开始时间排好；
 *   Array.prototype.sort 自 ES2019 起是稳定排序）。
 */
export function applyCurrentLocation<Row extends CurrentLocationRow>(
  rows: readonly Row[],
  position: LatLng | null,
  sort: JobSort,
): { rows: Row[]; basis: DistanceBasis } {
  if (position === null) {
    return { rows: rows.slice(), basis: "home" };
  }
  // 原始 km 只算一次：排序用原始值，展示用取整后的值。
  const computed = rows.map((row) => {
    const center = row.pickupCenter;
    const rawKm = center === undefined ? null : haversineKm(position, center);
    return {
      row: {
        ...row,
        distanceKm: rawKm === null ? null : roundDistanceKm(rawKm),
      },
      rawKm,
    };
  });
  if (sort !== "distance") {
    // 「按开始时间」：只换距离，顺序沿用服务端。
    return { rows: computed.map((item) => item.row), basis: "current" };
  }
  // computed 是本函数新建的数组，原地排序不影响入参。
  computed.sort((a, b) => {
    if (a.rawKm === null && b.rawKm === null) return 0;
    // 一边有一边没有：缺中心点的排最后。
    if (a.rawKm === null) return 1;
    if (b.rawKm === null) return -1;
    return a.rawKm - b.rawKm;
  });
  return { rows: computed.map((item) => item.row), basis: "current" };
}
