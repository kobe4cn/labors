// 可见性判定纯函数（#386，ADR 0009）：Category、Equipment、Service Area
// 三个条件各有一条「只改一个字段就不可见」的用例，基准用例证明其余
// 条件都满足时可见。距离不写死，用 haversineKm 现算（数据点锚定在
// 10–11 km 之间，保证「半径 10 不可见、11 可见」的取值有意义）。
import { describe, expect, it } from "vitest";

import { PRESET_CATEGORIES, snapshotOf } from "./category";
import { haversineKm } from "./geo";
import { lookupSuburb } from "./nz-suburbs";
import type { Job, WorkerProfile } from "./ports";
import { isJobVisibleToWorker } from "./worker-visibility";

const NOW = new Date("2026-12-08T08:00:00.000Z");

/** 基准 Job：Ōtāhuhu / Auckland，plumbing，要求 ute + trailer。 */
function baseJob(overrides: Partial<Job> = {}): Job {
  return {
    id: "job-1",
    requesterId: "requester-1",
    title: "Move a fridge",
    description: { text: "Fridge move", lang: "en" },
    price: 10_000,
    timeWindow: { start: NOW, end: new Date("2026-12-09T12:00:00.000Z") },
    status: "open",
    publishedAt: NOW,
    addressStreet: "2/15 Queen St",
    addressSuburb: "Ōtāhuhu",
    addressCity: "Auckland",
    addressPostcode: "1062",
    category: {
      categoryId: "plumbing",
      callOutFee: 8_000,
      minPhotos: 2,
      priceGuide: { min: 15_000, max: 60_000 },
      warrantyDays: 90,
      serviceFeeRate: { bps: 500, fixed: 30 },
      evidenceType: "before-after",
    },
    requiredEquipment: ["ute", "trailer"],
    ...overrides,
  };
}

/** 基准 Profile：Mount Eden / Auckland，半径 15，plumbing，ute + trailer + car。 */
function baseProfile(overrides: Partial<WorkerProfile> = {}): WorkerProfile {
  return {
    userId: "worker-1",
    homeSuburb: "Mount Eden",
    homeCity: "Auckland",
    radiusKm: 15,
    categoryIds: ["plumbing"],
    equipment: ["ute", "trailer", "car"],
    ...overrides,
  };
}

// Mount Eden 到 Ōtāhuhu 约 10.51 km（nz-suburbs.data.ts），锚定区间，
// 让下方「半径 10 不可见、正好等于距离可见」的取值有依据。
const DISTANCE_KM = haversineKm(
  lookupSuburb("Mount Eden", "Auckland")!,
  lookupSuburb("Ōtāhuhu", "Auckland")!,
);

describe("isJobVisibleToWorker", () => {
  it("基准 Job + Profile：三条件都满足，可见", () => {
    expect(DISTANCE_KM).toBeGreaterThan(10);
    expect(DISTANCE_KM).toBeLessThan(11);
    expect(isJobVisibleToWorker(baseProfile(), baseJob())).toBe(true);
  });

  it("Category 不匹配：不可见", () => {
    expect(
      isJobVisibleToWorker(baseProfile({ categoryIds: ["moving"] }), baseJob()),
    ).toBe(false);
  });

  it("缺任一项 Equipment（没有 trailer）：不可见", () => {
    expect(
      isJobVisibleToWorker(baseProfile({ equipment: ["ute", "car"] }), baseJob()),
    ).toBe(false);
  });

  it("送货类 Job 要求 trailer、Worker 没有（#474 回归）：不可见；装备齐全：可见", () => {
    // 送货类单（#474）：Category 换成 delivery，Equipment 要求 trailer。
    // 送达地址（Ponsonby）不参与可见性——Service Area 按取货地址判断
    // （#12 决定 2）。
    const deliveryJob = baseJob({
      category: snapshotOf(
        PRESET_CATEGORIES.find((category) => category.id === "delivery")!,
      ),
      dropoffStreet: "128 Ponsonby Road",
      dropoffSuburb: "Ponsonby",
      dropoffCity: "Auckland",
      dropoffPostcode: "1011",
      pickupReference: "PM-48213",
      cargoSize: "12 lengths of 4.8 m timber",
      cargoWeightKg: 180,
      requiredEquipment: ["trailer"],
    });
    // 基准 Profile 的 categoryIds 是 plumbing：换成 delivery 才过
    // Category 这一条，让 Equipment 成为唯一的不可见原因。
    const deliveryProfile = baseProfile({ categoryIds: ["delivery"] });
    expect(
      isJobVisibleToWorker(
        { ...deliveryProfile, equipment: ["ute", "car"] },
        deliveryJob,
      ),
    ).toBe(false);
    expect(isJobVisibleToWorker(deliveryProfile, deliveryJob)).toBe(true);
  });

  it("Job 不要求 Equipment（undefined / 空数组）时视为满足：可见", () => {
    expect(
      isJobVisibleToWorker(baseProfile(), baseJob({ requiredEquipment: undefined })),
    ).toBe(true);
    expect(
      isJobVisibleToWorker(baseProfile(), baseJob({ requiredEquipment: [] })),
    ).toBe(true);
  });

  it("距离超过半径（半径 10 < 实际约 10.51 km）：不可见", () => {
    expect(isJobVisibleToWorker(baseProfile({ radiusKm: 10 }), baseJob())).toBe(
      false,
    );
  });

  it("半径 11 > 实际距离：可见", () => {
    expect(isJobVisibleToWorker(baseProfile({ radiusKm: 11 }), baseJob())).toBe(
      true,
    );
  });

  it("距离正好等于半径：可见（ADR 0009）", () => {
    expect(
      isJobVisibleToWorker(baseProfile({ radiusKm: DISTANCE_KM }), baseJob()),
    ).toBe(true);
  });

  it("Job 没有地址（旧单去掉地址字段）：不可见", () => {
    expect(
      isJobVisibleToWorker(
        baseProfile(),
        baseJob({
          addressStreet: undefined,
          addressSuburb: undefined,
          addressCity: undefined,
          addressPostcode: undefined,
        }),
      ),
    ).toBe(false);
  });

  it("Job 的 suburb 在中心点表里查不到（编造名字 / 只有空白）：不可见", () => {
    expect(
      isJobVisibleToWorker(
        baseProfile(),
        baseJob({ addressSuburb: "Narnia-on-Sea" }),
      ),
    ).toBe(false);
    expect(
      isJobVisibleToWorker(baseProfile(), baseJob({ addressSuburb: "   " })),
    ).toBe(false);
  });

  it("Job 没有 Category（#173 之前的旧单）：不可见", () => {
    expect(
      isJobVisibleToWorker(baseProfile(), baseJob({ category: undefined })),
    ).toBe(false);
  });

  it("Worker 没有资料（profile 为 undefined）：不可见", () => {
    expect(isJobVisibleToWorker(undefined, baseJob())).toBe(false);
  });

  it("Worker 常驻 suburb 查不到（Takanini + Christchurch）：不可见", () => {
    expect(
      isJobVisibleToWorker(
        baseProfile({ homeSuburb: "Takanini", homeCity: "Christchurch" }),
        baseJob(),
      ),
    ).toBe(false);
  });
});
