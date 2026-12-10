import { describe, expect, it } from "vitest";

import { haversineKm } from "./geo";

/**
 * haversineKm 的已知距离校验（#378）：与可独立推得的距离相差不到 1%。
 * 参考点选两类——数学上可推导的 1° 大圆弧长（地球平均半径 6371 km 下
 * 6371 × π / 180 ≈ 111.19 km）、公开可查的 Auckland 到 Wellington
 * 市中心直线距离（约 493–496 km）。
 */

describe("haversineKm", () => {
  it("同一坐标距离为 0", () => {
    expect(
      haversineKm({ lat: -36.848, lng: 174.763 }, { lat: -36.848, lng: 174.763 }),
    ).toBe(0);
  });

  it("对称：a→b 与 b→a 相等", () => {
    const a = { lat: -36.848, lng: 174.763 };
    const b = { lat: -43.531, lng: 172.637 };
    expect(haversineKm(a, b)).toBeCloseTo(haversineKm(b, a), 10);
  });

  it("纬度差 1°、经度不变：与 1° 大圆弧约 111.2 km 相差不到 1%", () => {
    const km = haversineKm({ lat: -36.9, lng: 174.9 }, { lat: -35.9, lng: 174.9 });
    expect(Math.abs(km - 111.2) / 111.2).toBeLessThan(0.01);
  });

  it("赤道上经度差 1°：与 1° 大圆弧约 111.2 km 相差不到 1%（经度项单独生效）", () => {
    const km = haversineKm({ lat: 0, lng: 174.9 }, { lat: 0, lng: 175.9 });
    expect(Math.abs(km - 111.2) / 111.2).toBeLessThan(0.01);
  });

  it("Auckland CBD 到 Wellington CBD：与两城直线距离约 495 km 相差不到 1%", () => {
    const km = haversineKm(
      { lat: -36.848, lng: 174.763 },
      { lat: -41.286, lng: 174.776 },
    );
    // 两地市中心的大圆距离公开数据为 493–496 km，取 495 km 做锚点。
    expect(Math.abs(km - 495) / 495).toBeLessThan(0.01);
  });
});
