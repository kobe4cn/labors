// 定位核对纯函数（#1901，ADR 0017 / GLOSSARY「Location Mismatch」）：
// 499 / 500 / 501 米的边界直接构造点对——落库坐标只保留 4 位小数
//（≈10 米），不依赖真实定位数据的四舍五入，fix 用逆公式从距离反推
// 纬度。500 米整不算 Mismatch（GLOSSARY：超过 500 米）。
import { describe, expect, it } from "vitest";

import { PRESET_CATEGORIES, snapshotOf } from "./category";
import { haversineKm, type LatLng } from "./geo";
import { lookupSuburb } from "./nz-suburbs";
import type { Job } from "./ports";
import {
  LOCATION_MISMATCH_THRESHOLD_M,
  locationCheck,
  locationCheckTarget,
} from "./location-check";

const NOW = new Date("2026-12-08T08:00:00.000Z");

/** 真预置的 Category 快照（Job 的 category 字段按预置 id 校验）。 */
function snapshotOfPreset(id: string): ReturnType<typeof snapshotOf> {
  const preset = PRESET_CATEGORIES.find((category) => category.id === id);
  if (preset === undefined) throw new Error(`missing preset category ${id}`);
  return snapshotOf(preset);
}

/** 基准 Job：施工类（plumbing），地址在 Ōtāhuhu / Auckland，存了精确坐标。 */
function baseJob(overrides: Partial<Job> = {}): Job {
  return {
    id: "job-1",
    requesterId: "requester-1",
    title: "Fix a tap",
    description: { text: "Leaking tap", lang: "en" },
    price: 10_000,
    timeWindow: { start: NOW, end: new Date("2026-12-09T12:00:00.000Z") },
    status: "open",
    publishedAt: NOW,
    addressStreet: "2/15 Queen St",
    addressSuburb: "Ōtāhuhu",
    addressCity: "Auckland",
    addressPostcode: "1062",
    addressLat: -36.9471,
    addressLng: 174.876,
    category: snapshotOfPreset("plumbing"),
    ...overrides,
  };
}

/** 基准送货单：Category 快照换 delivery，取货坐标同地址、带送达地址与坐标。 */
function deliveryJob(overrides: Partial<Job> = {}): Job {
  return baseJob({
    category: snapshotOfPreset("delivery"),
    dropoffStreet: "128 Ponsonby Road",
    dropoffSuburb: "Ponsonby",
    dropoffCity: "Auckland",
    dropoffPostcode: "1011",
    dropoffLat: -36.8562,
    dropoffLng: 174.7442,
    ...overrides,
  });
}

/**
 * 构造与 target 相距 meters 米（正北方向）的定位点：纬度差按 haversine
 * 的逆公式反推（同一公式算回去就是 meters 米）。构造出的点是全精度坐标，
 * 只用于纯函数边界，不代表落库精度。
 */
function fixNorthOf(target: LatLng, meters: number): LatLng {
  return {
    lat: target.lat + ((meters / 1000 / 6371) * 180) / Math.PI,
    lng: target.lng,
  };
}

/**
 * 判定值恰好等于 500 米的点对（target 在 (0,0)，正北）：逆公式解的纬度
 * 加 1 ulp。不加这一步时 haversine 算回来是 499.99…（差最后一位），
 * `>` 改成 `>=` 也照样全绿，锁不住「500 米整不算」的比较符；加了之后
 * 算回来的值精确等于 500，两个比较符一个 false 一个 true。整条判定
 * 只用 Math 的三角函数，同一引擎下确定（门槛与本会话同一运行环境）。
 */
function fixAtExactly500m(): LatLng {
  const lat = ((500 / 1000 / 6371) * 180) / Math.PI;
  return { lat: lat + Math.abs(lat) * 2 ** -52, lng: 0 };
}

describe("locationCheckTarget", () => {
  it("施工类：Check-in 与完工都对比 Job 地址（address 一组字段）", () => {
    const job = baseJob();

    expect(locationCheckTarget(job, "checkIn")).toEqual({
      target: { lat: -36.9471, lng: 174.876 },
      suburb: "Ōtāhuhu",
      city: "Auckland",
    });
    expect(locationCheckTarget(job, "evidence")).toEqual({
      target: { lat: -36.9471, lng: 174.876 },
      suburb: "Ōtāhuhu",
      city: "Auckland",
    });
  });

  it("送货类 Check-in（即取货）：对比取货地址（address 一组）", () => {
    const job = deliveryJob();

    expect(locationCheckTarget(job, "checkIn")).toEqual({
      target: { lat: -36.9471, lng: 174.876 },
      suburb: "Ōtāhuhu",
      city: "Auckland",
    });
  });

  it("送货类完工：对比送达地址（dropoff 一组）", () => {
    const job = deliveryJob();

    expect(locationCheckTarget(job, "evidence")).toEqual({
      target: { lat: -36.8562, lng: 174.7442 },
      suburb: "Ponsonby",
      city: "Auckland",
    });
  });

  it("没存精确坐标：不返回 target，suburb / city 照常返回（查中心点用）", () => {
    const job = baseJob({ addressLat: undefined, addressLng: undefined });

    expect(locationCheckTarget(job, "checkIn")).toEqual({
      suburb: "Ōtāhuhu",
      city: "Auckland",
    });
  });

  it("坐标只有一半（lat 有 lng 无）：按没有精确坐标处理，不返回 target", () => {
    const job = baseJob({ addressLng: undefined });

    expect(locationCheckTarget(job, "checkIn")).toEqual({
      suburb: "Ōtāhuhu",
      city: "Auckland",
    });
  });
});

describe("locationCheck", () => {
  const TARGET: LatLng = { lat: -36.9471, lng: 174.876 };
  const CENTER = lookupSuburb("Ōtāhuhu", "Auckland")!;

  it("499 米：exact、不判 Mismatch，距离约 499 米", () => {
    const result = locationCheck(TARGET, CENTER, fixNorthOf(TARGET, 499));

    expect(result.kind).toBe("exact");
    if (result.kind === "exact") {
      expect(result.meters).toBeCloseTo(499, 6);
      expect(result.mismatch).toBe(false);
    }
  });

  it("500 米整：exact、不算 Mismatch（GLOSSARY：超过 500 米才算）", () => {
    const result = locationCheck(TARGET, CENTER, fixNorthOf(TARGET, 500));

    expect(result.kind).toBe("exact");
    if (result.kind === "exact") {
      expect(result.meters).toBeCloseTo(500, 6);
      expect(result.mismatch).toBe(false);
    }
  });

  it("按浮点运算恰好算出 500 米的点对：不算 Mismatch（锁住严格大于，> 改 >= 会红）", () => {
    const result = locationCheck({ lat: 0, lng: 0 }, undefined, fixAtExactly500m());

    // 算回来的值精确等于 500：严格大于不算 Mismatch，改成 >= 就会红。
    expect(result).toEqual({ kind: "exact", meters: 500, mismatch: false });
  });

  it("501 米：exact、判 Location Mismatch", () => {
    const result = locationCheck(TARGET, CENTER, fixNorthOf(TARGET, 501));

    expect(result.kind).toBe("exact");
    if (result.kind === "exact") {
      expect(result.meters).toBeCloseTo(501, 6);
      expect(result.mismatch).toBe(true);
    }
  });

  it("阈值常量是 500（与 ADR 0017 / GLOSSARY 一致，改了会红）", () => {
    expect(LOCATION_MISMATCH_THRESHOLD_M).toBe(500);
  });

  it("没有 Job 坐标、suburb 查得到中心点：estimate，距离是定位到中心点的大圆距离", () => {
    const fix = fixNorthOf(CENTER, 1500);
    const result = locationCheck(undefined, CENTER, fix);

    expect(result).toEqual({
      kind: "estimate",
      km: haversineKm(CENTER, fix),
    });
  });

  it("有精确坐标时优先用精确距离，不用中心点估算", () => {
    const fix = fixNorthOf(TARGET, 300);
    const result = locationCheck(TARGET, CENTER, fix);

    expect(result.kind).toBe("exact");
    if (result.kind === "exact") {
      expect(result.meters).toBeCloseTo(300, 6);
    }
  });

  it("没有定位：noLocation（优先于精确坐标与中心点，不算 Mismatch）", () => {
    expect(locationCheck(TARGET, CENTER, undefined)).toEqual({
      kind: "noLocation",
    });
    expect(locationCheck(undefined, CENTER, undefined)).toEqual({
      kind: "noLocation",
    });
  });

  it("既没坐标也查不到中心点：unknown，无可展示的距离", () => {
    expect(locationCheck(undefined, undefined, TARGET)).toEqual({
      kind: "unknown",
    });
  });
});

describe("locationCheckTarget + locationCheck（送货类两个对比点）", () => {
  it("送货类完工：距送达地址 600 米判 Mismatch（对比的是 dropoff 不是取货地址）", () => {
    const job = deliveryJob();
    const { target } = locationCheckTarget(job, "evidence");
    const fix = fixNorthOf(target!, 600);

    const result = locationCheck(target, undefined, fix);
    expect(result.kind).toBe("exact");
    if (result.kind === "exact") {
      expect(result.mismatch).toBe(true);
    }
  });

  it("送货类完工、没存送达坐标：按送达 suburb 中心点估算、不判定", () => {
    const job = deliveryJob({
      dropoffLat: undefined,
      dropoffLng: undefined,
    });
    const { target, suburb, city } = locationCheckTarget(job, "evidence");
    expect(target).toBeUndefined();

    const center = lookupSuburb(suburb, city);
    const fix = fixNorthOf(center!, 800);
    const result = locationCheck(target, center, fix);

    expect(result).toEqual({ kind: "estimate", km: haversineKm(center!, fix) });
  });
});
