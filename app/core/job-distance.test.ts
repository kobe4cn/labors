// 大约距离纯函数（#1828，ADR 0009 / ADR 0017）：普通单只有 toJobKm，
// 送货单另有 pickupToDropoffKm；任一 suburb 查不到中心点就不写对应的
// 键（列表上这种 Job 本来不可见，这里只兜底，票面四种情况逐条覆盖）。
// 距离不写死，用 haversineKm 现算，锚定 nz-suburbs 的中心点数据。
import { describe, expect, it } from "vitest";

import { PRESET_CATEGORIES, snapshotOf } from "./category";
import { haversineKm } from "./geo";
import { lookupSuburb } from "./nz-suburbs";
import type { CategorySnapshot, Job, WorkerProfile } from "./ports";
import { jobDistancesKm } from "./job-distance";

const NOW = new Date("2026-12-08T08:00:00.000Z");

/** 真预置的 Category 快照（saveJob / 可见性都按预置 id 校验）。 */
function snapshotOfPreset(id: string): CategorySnapshot {
  const preset = PRESET_CATEGORIES.find((category) => category.id === id);
  if (preset === undefined) throw new Error(`missing preset category ${id}`);
  return snapshotOf(preset);
}

/** 基准 Job：普通单，取货（地址）在 Ōtāhuhu / Auckland。 */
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
    category: snapshotOfPreset("plumbing"),
    ...overrides,
  };
}

/** 基准送货单：Category 快照换 delivery，带送达地址（Ponsonby）。 */
function deliveryJob(overrides: Partial<Job> = {}): Job {
  return baseJob({
    category: snapshotOfPreset("delivery"),
    dropoffStreet: "128 Ponsonby Road",
    dropoffSuburb: "Ponsonby",
    dropoffCity: "Auckland",
    dropoffPostcode: "1011",
    ...overrides,
  });
}

/** 基准 Profile：Mount Eden / Auckland（到 Ōtāhuhu 约 10.5 km）。 */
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

const HOME_TO_PICKUP_KM = haversineKm(
  lookupSuburb("Mount Eden", "Auckland")!,
  lookupSuburb("Ōtāhuhu", "Auckland")!,
);
const PICKUP_TO_DROPOFF_KM = haversineKm(
  lookupSuburb("Ōtāhuhu", "Auckland")!,
  lookupSuburb("Ponsonby", "Auckland")!,
);

describe("jobDistancesKm", () => {
  it("普通单：只有 toJobKm（常驻 suburb 中心点到 Job suburb 中心点），没有 pickupToDropoffKm", () => {
    const result = jobDistancesKm(baseProfile(), baseJob());

    expect(result.toJobKm).toBeCloseTo(HOME_TO_PICKUP_KM, 6);
    expect("pickupToDropoffKm" in result).toBe(false);
    expect(Object.keys(result).sort()).toEqual(["toJobKm"]);
  });

  // 锁住送货单判定本身：非送货单即使带送达 suburb 数据（当前只有
  // delivery 类保存送达地址，#474；这条防将来别的类目带数据时误显示
  // 「取货到送达」），也不写 pickupToDropoffKm。
  it("非送货单带送达 suburb 数据也不写 pickupToDropoffKm", () => {
    const result = jobDistancesKm(
      baseProfile(),
      baseJob({ dropoffSuburb: "Ponsonby", dropoffCity: "Auckland" }),
    );

    expect(result.toJobKm).toBeCloseTo(HOME_TO_PICKUP_KM, 6);
    expect("pickupToDropoffKm" in result).toBe(false);
  });

  it("送货单：按取货点 suburb 算 toJobKm，另带 pickupToDropoffKm（两个 suburb 中心点估算）", () => {
    const result = jobDistancesKm(baseProfile(), deliveryJob());

    // toJobKm 与可见性判定用同一个点（取货地址 suburb 中心点）。
    expect(result.toJobKm).toBeCloseTo(HOME_TO_PICKUP_KM, 6);
    expect(result.pickupToDropoffKm).toBeCloseTo(PICKUP_TO_DROPOFF_KM, 6);
  });

  it("Job 的 suburb 查不到：两个键都不写", () => {
    const result = jobDistancesKm(
      baseProfile(),
      deliveryJob({ addressSuburb: "Not a suburb", addressCity: "Auckland" }),
    );

    expect(result).toEqual({});
  });

  it("Worker 的 suburb 查不到：没有 toJobKm；送货单的 pickupToDropoffKm 与 Worker 无关，照算", () => {
    const result = jobDistancesKm(
      baseProfile({ homeSuburb: "Not a suburb" }),
      deliveryJob(),
    );

    expect("toJobKm" in result).toBe(false);
    expect(result.pickupToDropoffKm).toBeCloseTo(PICKUP_TO_DROPOFF_KM, 6);
  });

  it("Worker 没有 profile：没有 toJobKm；送货单的 pickupToDropoffKm 照算", () => {
    const result = jobDistancesKm(undefined, deliveryJob());

    expect("toJobKm" in result).toBe(false);
    expect(result.pickupToDropoffKm).toBeCloseTo(PICKUP_TO_DROPOFF_KM, 6);
  });

  it("送达 suburb 查不到：送货单没有 pickupToDropoffKm，toJobKm 照算", () => {
    const result = jobDistancesKm(
      baseProfile(),
      deliveryJob({ dropoffSuburb: "Not a suburb", dropoffCity: "Auckland" }),
    );

    expect(result.toJobKm).toBeCloseTo(HOME_TO_PICKUP_KM, 6);
    expect("pickupToDropoffKm" in result).toBe(false);
  });
});
