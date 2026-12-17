// 距离取整（#1828，票面列的四个值）：<1 km 显示「<1」，其余四舍五入
// 到整公里（Math.round 半公里向上，49.5 → 50）。
import { describe, expect, it } from "vitest";

import { roundDistanceKm } from "./distance-rounding";

describe("roundDistanceKm", () => {
  it("0.4 km →「<1」（不足 1 km）", () => {
    expect(roundDistanceKm(0.4)).toBe("<1");
  });

  it("1.0 km → 1（整公里原样）", () => {
    expect(roundDistanceKm(1.0)).toBe(1);
  });

  it("7.6 km → 8（四舍五入）", () => {
    expect(roundDistanceKm(7.6)).toBe(8);
  });

  it("49.5 km → 50（半公里向上）", () => {
    expect(roundDistanceKm(49.5)).toBe(50);
  });
});
