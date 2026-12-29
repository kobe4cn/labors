// 定位核对纯函数（#1901，ADR 0017 / GLOSSARY「Location Mismatch」）：
// locationCheck 把定位规范到落库精度（4 位小数）再判定（#3347），边界
// 用例的定位直接取落库网格上的点——网格点规范化后不动，距离由格点
// 决定（1 格纬度 ≈ 11.12 米、1 格经度在本纬度 ≈ 8.89 米，500 米附近
// 没有纯北向的格点，用北东两向的格数组合）。500 米整不算 Mismatch
//（GLOSSARY：超过 500 米）。
import { describe, expect, it } from "vitest";

import { PRESET_CATEGORIES, snapshotOf } from "./category";
import { haversineKm, type LatLng } from "./geo";
import { snapLatLng } from "./geo-fix";
import { lookupSuburb } from "./nz-suburbs";
import type { Job } from "./ports";
import {
  LOCATION_MISMATCH_THRESHOLD_M,
  distanceBandOf,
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
 * 构造与 target 相距 meters 米（正北方向）的全精度定位点：纬度差按
 * haversine 的逆公式反推（同一公式算回去就是 meters 米）。用于「原始
 * 坐标」用例（工人端提交前拿到的是浏览器原始坐标，#3347）；locationCheck
 * 会把它规范到落库精度，取整方向由格点决定，不做边界断言。
 */
function fixNorthOf(target: LatLng, meters: number): LatLng {
  return {
    lat: target.lat + ((meters / 1000 / 6371) * 180) / Math.PI,
    lng: target.lng,
  };
}

/**
 * 落库网格上的定位点：从 target 起正北 north 格、正东 east 格（1 格 =
 * 0.0001 度，即 4 位小数坐标的最后一位）。locationCheck 判定前把定位
 * 规范到这个网格（#3347），网格点规范化后不动，边界用例直接在网格上
 * 构造，不依赖全精度坐标的取整方向。
 */
function fixOnGrid(target: LatLng, north: number, east: number): LatLng {
  return snapLatLng({
    lat: target.lat + north * 0.0001,
    lng: target.lng + east * 0.0001,
  });
}

/**
 * 判定值恰好等于 500 米的点对（fix 在 (0, 0.0045) 的落库网格上，规范化
 * 不动它）：target 用逆公式从 fix 反推——不加微调时 haversine 算回来
 * 是 499.99…（差最后一个 double），按 target 的相对 ulp 负向挪 1727 步
 * 后算回来的值精确等于 500。微调只能放在 target 上：fix 会被
 * locationCheck 规范到落库精度（#3347），放上去就被抹掉。`>` 改成
 * `>=` 时这个点对会红（mismatch 翻 true、显示距离翻成 501）。整条判定
 * 只用 Math 的三角函数，同一引擎下确定（门槛与本会话同一运行环境）。
 */
function exactly500mPair(): { target: LatLng; fix: LatLng } {
  const fix = snapLatLng({ lat: 45 * 0.0001, lng: 0 });
  const lat = fix.lat - ((500 / 1000 / 6371) * 180) / Math.PI;
  const k = -1727;
  return {
    target: { lat: lat + k * (Math.abs(lat) * 2 ** -52), lng: 0 },
    fix,
  };
}

/**
 * 正北方向的点对：fix 落在落库网格上（规范化不动它），target 按逆公式
 * 从 meters 反推。exact 为真时在 target 上按 ulp 微调，直到 haversine
 * 算回的距离精确等于 meters——档位整边界（2000 米）用，`<=` 改 `<`
 * 这类实现改动会让边界用例变红。
 */
function northPair(
  meters: number,
  exact = false,
): { target: LatLng; fix: LatLng } {
  const fix = snapLatLng({ lat: 45 * 0.0001, lng: 0 });
  const raw = fix.lat - ((meters / 1000 / 6371) * 180) / Math.PI;
  if (!exact) {
    return { target: { lat: raw, lng: 0 }, fix };
  }
  for (let k = -16384; k <= 16384; k += 1) {
    const target = { lat: raw + k * (Math.abs(raw) * 2 ** -52), lng: 0 };
    if (haversineKm(target, fix) * 1000 === meters) {
      return { target, fix };
    }
  }
  throw new Error(`构造恰好 ${meters} 米的点对失败`);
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

  it("规范后 499 米的网格点：exact、不判 Mismatch，显示 499 米", () => {
    // 北 17 格、东 52 格：规范后距 TARGET 499.28 米，四舍五入到 499。
    const result = locationCheck(TARGET, CENTER, fixOnGrid(TARGET, 17, 52));

    expect(result.kind).toBe("exact");
    if (result.kind === "exact") {
      expect(result.meters).toBe(499);
      expect(result.mismatch).toBe(false);
    }
  });

  it("规范后 499.83 米的网格点（显示 500 米）：不算 Mismatch，显示不超过 500 米", () => {
    const result = locationCheck(TARGET, CENTER, fixOnGrid(TARGET, 28, 44));

    expect(result).toEqual({ kind: "exact", meters: 500, mismatch: false });
  });

  it("判定值恰好等于 500 米的点对：不算 Mismatch（锁住严格大于，> 改 >= 会红）", () => {
    const { target, fix } = exactly500mPair();
    const result = locationCheck(target, undefined, fix);

    // 算回来的值精确等于 500：严格大于不算 Mismatch，改成 >= 就会红。
    expect(result).toEqual({ kind: "exact", meters: 500, mismatch: false });
  });

  it("规范后 500.75 米的网格点：exact、判 Location Mismatch，显示 501 米", () => {
    const result = locationCheck(TARGET, CENTER, fixOnGrid(TARGET, 5, 56));

    expect(result).toEqual({ kind: "exact", meters: 501, mismatch: true });
  });

  it("原始坐标（未取整、正北 500 米整）与传入规范后坐标：结论一致（工人端与服务端同一口径，#3347）", () => {
    const raw = fixNorthOf(TARGET, 500); // 规范后落在 0.0045 度格点上，500.38 米

    const fromRaw = locationCheck(TARGET, undefined, raw);
    const fromStored = locationCheck(TARGET, undefined, snapLatLng(raw));

    expect(fromRaw).toEqual(fromStored);
    // 原始 500 米整、规范后 500.38 米：统一口径后两端都判偏离并显示
    // 「501 m」（#3347），工人端不再另做特殊处理。
    expect(fromRaw).toEqual({ kind: "exact", meters: 501, mismatch: true });
  });

  it("带 Mismatch 标签时显示距离一定超过 500 米、不带标签时不超过（#3347）", () => {
    const fixes = [
      fixOnGrid(TARGET, 17, 52), // 规范后 499.28 米
      fixOnGrid(TARGET, 28, 44), // 规范后 499.83 米（显示 500）
      fixNorthOf(TARGET, 500), // 原始 500 米整、规范后 500.38 米
      fixOnGrid(TARGET, 5, 56), // 规范后 500.75 米
    ];

    const results = fixes.map((fix) => locationCheck(TARGET, undefined, fix));
    expect(
      results.map((result) =>
        result.kind === "exact" ? result.mismatch : null,
      ),
    ).toEqual([false, false, true, true]);
    for (const result of results) {
      if (result.kind !== "exact") throw new Error("应是 exact");
      if (result.mismatch) {
        expect(result.meters).toBeGreaterThan(LOCATION_MISMATCH_THRESHOLD_M);
      } else {
        expect(result.meters).toBeLessThanOrEqual(
          LOCATION_MISMATCH_THRESHOLD_M,
        );
      }
    }
  });

  it("阈值常量是 500（与 ADR 0017 / GLOSSARY 一致，改了会红）", () => {
    expect(LOCATION_MISMATCH_THRESHOLD_M).toBe(500);
  });

  it("没有 Job 坐标、suburb 查得到中心点：estimate，距离是定位（规范化后）到中心点的大圆距离", () => {
    const fix = fixNorthOf(CENTER, 1500);
    const result = locationCheck(undefined, CENTER, fix);

    expect(result).toEqual({
      kind: "estimate",
      km: haversineKm(CENTER, snapLatLng(fix)),
    });
  });

  it("有精确坐标时优先用精确距离，不用中心点估算", () => {
    const fix = fixNorthOf(TARGET, 300);
    const result = locationCheck(TARGET, CENTER, fix);

    expect(result.kind).toBe("exact");
    if (result.kind === "exact") {
      // 原始 300 米、规范后 300.23 米，取整到米显示 300。
      expect(result.meters).toBe(300);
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

    expect(result).toEqual({
      kind: "estimate",
      km: haversineKm(center!, snapLatLng(fix)),
    });
  });
});

describe("distanceBandOf", () => {
  it("判定值恰好等于 500 米：within500m（复用 locationCheck 的 500 米点对，与 Mismatch 口径一致）", () => {
    const { target, fix } = exactly500mPair();

    expect(distanceBandOf(target, fix)).toBe("within500m");
  });

  it("500.1 米：500mTo2km（超过 500 米即出第一档）", () => {
    const { target, fix } = northPair(500.1);

    expect(distanceBandOf(target, fix)).toBe("500mTo2km");
  });

  it("判定值恰好等于 2000 米：500mTo2km（2000 米整还在第二档，<= 改 < 会红）", () => {
    const { target, fix } = northPair(2000, true);

    expect(distanceBandOf(target, fix)).toBe("500mTo2km");
  });

  it("2000.1 米：beyond2km", () => {
    const { target, fix } = northPair(2000.1);

    expect(distanceBandOf(target, fix)).toBe("beyond2km");
  });

  it("target 不做落库规范化（snap target 会把 2000 米边界点翻到上一档）", () => {
    const fix = snapLatLng({ lat: 45 * 0.0001, lng: 0 });
    // fix 正北 0.018 度再往回 0.00004 度：原始距离约 1997 米（500mTo2km），
    // 若把 target 规范到 4 位小数网格（0.0225）就变成约 2001 米（beyond2km）。
    const target = { lat: fix.lat + 0.018 - 0.00004, lng: 0 };
    expect(haversineKm(target, fix) * 1000).toBeLessThanOrEqual(2000);
    expect(haversineKm(snapLatLng(target), fix) * 1000).toBeGreaterThan(2000);

    expect(distanceBandOf(target, fix)).toBe("500mTo2km");
  });

  it("与 locationCheck 的 Mismatch 判定同一口径（#3441）：不判偏离 ⟺ within500m", () => {
    const target: LatLng = { lat: -36.9471, lng: 174.876 };
    const pairs = [
      exactly500mPair(),
      northPair(500.1),
      northPair(2000, true),
      northPair(2000.1),
      { target, fix: fixNorthOf(target, 300) },
      { target, fix: fixNorthOf(target, 1500) },
      { target, fix: fixNorthOf(target, 100_000) },
    ];

    for (const { target, fix } of pairs) {
      const check = locationCheck(target, undefined, fix);
      if (check.kind !== "exact") throw new Error("应是 exact");
      if (check.mismatch) {
        expect(distanceBandOf(target, fix)).not.toBe("within500m");
      } else {
        expect(distanceBandOf(target, fix)).toBe("within500m");
      }
    }
    // 远距离的点对要落进最外档，锁住档位不是只有前两档
    expect(distanceBandOf(target, fixNorthOf(target, 100_000))).toBe(
      "beyond2km",
    );
  });
});
