// 「使用当前位置」的距离与排序纯函数（#2497，ADR 0020）：有定位时距离
// 改按当前位置到取货 suburb 中心点现算、「按距离」按原始 km 稳定重排
// （缺中心点的排最后、并列保持服务端顺序），没有定位时原样用服务端
// 结果；sort 为 start 时只换距离不重排。入参不改（conventions：slice /
// map 复制后再排）。
import { describe, expect, it } from "vitest";

import type { LatLng, RoundedDistanceKm } from "../core/distance";
import {
  applyCurrentLocation,
  type CurrentLocationRow,
} from "./current-location-distance";

type TestRow = CurrentLocationRow & { id: string };

/** 造一行：没有中心点时不写 pickupCenter 键（与路由的 OpenJobRow 一致）。 */
function row(
  id: string,
  distanceKm: RoundedDistanceKm | null,
  pickupCenter?: LatLng,
): TestRow {
  return { id, distanceKm, ...(pickupCenter === undefined ? {} : { pickupCenter }) };
}

// 同一条经线上的点（lng 相同）：haversine 退化为 R·Δφ，1° 纬差 =
// 6371 × π/180 ≈ 111.19 km，期望值不用引实现就能手算。
const POSITION: LatLng = { lat: -36.8485, lng: 174.7633 };
// Δlat 0.005° ≈ 0.56 km → 取整「<1」。
const NEAR: LatLng = { lat: -36.8535, lng: 174.7633 };
// Δlat 0.02° ≈ 2.22 km → 取整 2。
const MID: LatLng = { lat: -36.8685, lng: 174.7633 };
// Δlat 1° ≈ 111.19 km → 取整 111。
const FAR: LatLng = { lat: -37.8485, lng: 174.7633 };

describe("applyCurrentLocation", () => {
  it("没有定位（null）：距离与顺序原样保留，basis 是 home（sort distance 也不重排）", () => {
    const rows = [
      row("far", 111),
      row("none", null),
      row("near", "<1"),
    ];
    const result = applyCurrentLocation(rows, null, "distance");

    expect(result.basis).toBe("home");
    expect(result.rows.map((item) => item.id)).toEqual(["far", "none", "near"]);
    expect(result.rows.map((item) => item.distanceKm)).toEqual([111, null, "<1"]);
  });

  it("有定位 + sort start：距离改按当前位置算，顺序不变，basis 是 current", () => {
    const rows = [
      row("far", 3, FAR),
      row("near", 8, NEAR),
      row("no-center", 5),
    ];
    const result = applyCurrentLocation(rows, POSITION, "start");

    expect(result.basis).toBe("current");
    expect(result.rows.map((item) => item.id)).toEqual(["far", "near", "no-center"]);
    expect(result.rows.map((item) => item.distanceKm)).toEqual([
      111,
      "<1",
      null,
    ]);
  });

  it("缺 pickupCenter 的行有定位时距离是 null（卡片不显示距离），没有定位时保留服务端值", () => {
    const rows = [row("no-center", 5)];
    expect(applyCurrentLocation(rows, POSITION, "start").rows[0].distanceKm).toBeNull();
    expect(applyCurrentLocation(rows, null, "start").rows[0].distanceKm).toBe(5);
  });

  it("sort distance：按原始 km 升序，缺中心点的排最后", () => {
    const rows = [
      row("far", 1, FAR),
      row("no-center", 2),
      row("mid", 3, MID),
      row("near", 111, NEAR),
    ];
    const result = applyCurrentLocation(rows, POSITION, "distance");

    expect(result.basis).toBe("current");
    expect(result.rows.map((item) => item.id)).toEqual([
      "near",
      "mid",
      "far",
      "no-center",
    ]);
    // 排序按原始 km：near 的显示值仍是「<1」，far 是 111（服务端旧值被覆盖）。
    expect(result.rows.map((item) => item.distanceKm)).toEqual([
      "<1",
      2,
      111,
      null,
    ]);
  });

  it("sort distance：原始 km 并列（同一中心点）保持服务端顺序（稳定排序）", () => {
    const sameCenter: LatLng = MID;
    const rows = [
      row("first-tie", 9, sameCenter),
      row("between", 1, NEAR),
      row("second-tie", 8, sameCenter),
    ];
    const result = applyCurrentLocation(rows, POSITION, "distance");

    expect(result.rows.map((item) => item.id)).toEqual([
      "between",
      "first-tie",
      "second-tie",
    ]);
  });

  it("多个缺中心点的行并列排最后，保持服务端顺序", () => {
    const rows = [
      row("none-b", null),
      row("near", 3, NEAR),
      row("none-a", null),
    ];
    const result = applyCurrentLocation(rows, POSITION, "distance");

    expect(result.rows.map((item) => item.id)).toEqual(["near", "none-b", "none-a"]);
  });

  it("不改入参：行对象与数组都是复制品，服务端旧值不被覆盖", () => {
    const rows = [row("mid", 5, MID), row("no-center", null)];
    applyCurrentLocation(rows, POSITION, "distance");

    expect(rows[0].distanceKm).toBe(5);
    expect(rows[1].distanceKm).toBeNull();
  });
});
