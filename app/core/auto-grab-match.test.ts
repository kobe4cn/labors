// autoGrabRuleMatches 的纯函数单测（#1949 验收标准）：Category、地区
// 或距离、最低价格、每周时段四个条件各一个 describe，各有一条只改一个
// 字段就不符合的反例；边界值（价格相等、时段端点相等、距离相等）单独
// 一条。Time Window 用 NZ 夏令时日期构造（2027-01，UTC+13；本地周一
// 09:00 是 UTC 周日 20:00——按 UTC 判星期会错成周日，正好抓住换算改坏）。
import { describe, expect, it } from "vitest";

import {
  autoGrabRuleMatches,
  type AutoGrabMatchContext,
} from "./auto-grab-match";
import type { AutoGrabRule, Job, WorkerProfile } from "./ports";

/**
 * 2027-01-04（周一）奥克兰本地 09:00–11:00：NZDT（UTC+13），换算回
 * UTC 是 2027-01-03 的 20:00Z–22:00Z。
 */
const MON_WINDOW = {
  start: new Date("2027-01-03T20:00:00.000Z"),
  end: new Date("2027-01-03T22:00:00.000Z"),
};

/** 同一时段落在 NZST（UTC+12）的周一：本地 09:00 是 UTC 21:00Z。 */
const MON_WINDOW_WINTER = {
  start: new Date("2027-06-06T21:00:00.000Z"),
  end: new Date("2027-06-06T23:00:00.000Z"),
};

/** 2027-01-03（周日）奥克兰本地 09:00–11:00。 */
const SUN_WINDOW = {
  start: new Date("2027-01-02T20:00:00.000Z"),
  end: new Date("2027-01-02T22:00:00.000Z"),
};

/** 跨本地日：奥克兰本地周一 22:00 – 周二 02:00。 */
const OVERNIGHT_WINDOW = {
  start: new Date("2027-01-04T09:00:00.000Z"),
  end: new Date("2027-01-04T13:00:00.000Z"),
};

function baseJob(overrides: Partial<Job> = {}): Job {
  return {
    id: "job-1",
    requesterId: "requester-1",
    title: "Fix a tap",
    description: { text: "Leaky tap", lang: "en" },
    price: 10_000,
    timeWindow: MON_WINDOW,
    status: "open",
    publishedAt: new Date("2027-01-03T00:00:00.000Z"),
    addressStreet: "2/15 Queen St",
    addressSuburb: "Mount Eden",
    addressCity: "Auckland",
    addressPostcode: "1010",
    category: {
      categoryId: "plumbing",
      callOutFee: 8_000,
      minPhotos: 2,
      priceGuide: { min: 15_000, max: 60_000 },
      warrantyDays: 90,
      serviceFeeRate: { bps: 500, fixed: 30 },
      evidenceType: "before-after",
    },
    ...overrides,
  };
}

/** 基准 Profile：Mount Eden / Auckland，半径 15，plumbing（查得到 suburb）。 */
function baseProfile(overrides: Partial<WorkerProfile> = {}): WorkerProfile {
  return {
    userId: "worker-1",
    homeSuburb: "Mount Eden",
    homeCity: "Auckland",
    radiusKm: 15,
    categoryIds: ["plumbing"],
    equipment: ["car"],
    ...overrides,
  };
}

function baseRule(overrides: Partial<AutoGrabRule> = {}): AutoGrabRule {
  return {
    workerId: "worker-1",
    categoryIds: ["plumbing"],
    areaMode: "serviceArea",
    minPriceCents: 5_000,
    days: [1], // 周一（Pacific/Auckland 本地）
    startTime: "09:00",
    endTime: "17:00",
    dailyCap: 3,
    minIntervalMinutes: 60,
    enabled: true,
    ...overrides,
  };
}

function baseCtx(
  overrides: Partial<AutoGrabMatchContext> = {},
): AutoGrabMatchContext {
  return {
    profile: baseProfile(),
    qualifiedCategoryIds: ["plumbing"],
    distanceKm: undefined,
    ...overrides,
  };
}

describe("autoGrabRuleMatches: category", () => {
  it("Job Category 同时在规则里、Worker 已获资格：符合", () => {
    expect(autoGrabRuleMatches(baseRule(), baseJob(), baseCtx())).toEqual({
      ok: true,
    });
  });

  it("Job Category 不在规则的 categoryIds 里：category", () => {
    expect(
      autoGrabRuleMatches(
        baseRule({ categoryIds: ["gardening"] }),
        baseJob(),
        baseCtx(),
      ),
    ).toEqual({ ok: false, reason: "category" });
  });

  it("Category 在规则里但 Worker 已失去资格：category——规则残留的 Category 不算", () => {
    expect(
      autoGrabRuleMatches(
        baseRule(),
        baseJob(),
        baseCtx({ qualifiedCategoryIds: [] }),
      ),
    ).toEqual({ ok: false, reason: "category" });
  });

  it("旧 Job 没有 Category 快照：category", () => {
    expect(
      autoGrabRuleMatches(baseRule(), baseJob({ category: undefined }), baseCtx()),
    ).toEqual({ ok: false, reason: "category" });
  });
});

describe("autoGrabRuleMatches: area", () => {
  it("serviceArea：Job suburb 在 Worker 半径内：符合", () => {
    expect(
      autoGrabRuleMatches(
        baseRule({ areaMode: "serviceArea" }),
        baseJob({ addressSuburb: "Ōtāhuhu" }),
        baseCtx(),
      ),
    ).toEqual({ ok: true });
  });

  it("serviceArea：Worker 没填资料：area", () => {
    expect(
      autoGrabRuleMatches(
        baseRule({ areaMode: "serviceArea" }),
        baseJob(),
        baseCtx({ profile: undefined }),
      ),
    ).toEqual({ ok: false, reason: "area" });
  });

  it("serviceArea：Job suburb 查不到中心点：area——不降级（ADR 0009）", () => {
    expect(
      autoGrabRuleMatches(
        baseRule({ areaMode: "serviceArea" }),
        baseJob({ addressSuburb: "Takanini", addressCity: "Christchurch" }),
        baseCtx(),
      ),
    ).toEqual({ ok: false, reason: "area" });
  });

  it("maxDistance：距离正好等于上限：符合（含端点）", () => {
    expect(
      autoGrabRuleMatches(
        baseRule({ areaMode: "maxDistance", maxDistanceKm: 12 }),
        baseJob(),
        baseCtx({ distanceKm: 12 }),
      ),
    ).toEqual({ ok: true });
  });

  it("maxDistance：距离超过上限：area", () => {
    expect(
      autoGrabRuleMatches(
        baseRule({ areaMode: "maxDistance", maxDistanceKm: 12 }),
        baseJob(),
        baseCtx({ distanceKm: 12.5 }),
      ),
    ).toEqual({ ok: false, reason: "area" });
  });

  it("maxDistance：距离算不出来（suburb 查不到）：area——不降级（ADR 0009）", () => {
    expect(
      autoGrabRuleMatches(
        baseRule({ areaMode: "maxDistance", maxDistanceKm: 12 }),
        baseJob(),
        baseCtx({ distanceKm: undefined }),
      ),
    ).toEqual({ ok: false, reason: "area" });
  });

  it("maxDistance：不看 Service Area——没有 Profile、距离够也符合", () => {
    expect(
      autoGrabRuleMatches(
        baseRule({ areaMode: "maxDistance", maxDistanceKm: 12 }),
        baseJob({ addressSuburb: "Takanini", addressCity: "Christchurch" }),
        baseCtx({ profile: undefined, distanceKm: 10 }),
      ),
    ).toEqual({ ok: true });
  });

  it("maxDistance：Job 要求 Worker 没有的 Equipment：area——最大距离不代替 Equipment", () => {
    expect(
      autoGrabRuleMatches(
        baseRule({ areaMode: "maxDistance", maxDistanceKm: 12 }),
        baseJob({ requiredEquipment: ["trailer"] }),
        baseCtx({ distanceKm: 10 }),
      ),
    ).toEqual({ ok: false, reason: "area" });
  });

  it("maxDistance：Worker 拥有 Job 要求的全部 Equipment：符合", () => {
    expect(
      autoGrabRuleMatches(
        baseRule({ areaMode: "maxDistance", maxDistanceKm: 12 }),
        baseJob({ requiredEquipment: ["car", "trailer"] }),
        baseCtx({
          profile: { ...baseProfile(), equipment: ["car", "trailer"] },
          distanceKm: 10,
        }),
      ),
    ).toEqual({ ok: true });
  });

  it("maxDistance：没有 Profile 且 Job 要求 Equipment：area", () => {
    expect(
      autoGrabRuleMatches(
        baseRule({ areaMode: "maxDistance", maxDistanceKm: 12 }),
        baseJob({ requiredEquipment: ["car"] }),
        baseCtx({ profile: undefined, distanceKm: 10 }),
      ),
    ).toEqual({ ok: false, reason: "area" });
  });
});

describe("autoGrabRuleMatches: price", () => {
  it("Job 价格正好等于最低价格：符合（含端点）", () => {
    expect(
      autoGrabRuleMatches(baseRule({ minPriceCents: 10_000 }), baseJob(), baseCtx()),
    ).toEqual({ ok: true });
  });

  it("Job 价格低于最低价格 1 分：price", () => {
    expect(
      autoGrabRuleMatches(baseRule({ minPriceCents: 10_001 }), baseJob(), baseCtx()),
    ).toEqual({ ok: false, reason: "price" });
  });
});

describe("autoGrabRuleMatches: slot", () => {
  it("周一窗口、规则的 days 含周一、落在时段内：符合", () => {
    expect(
      autoGrabRuleMatches(baseRule({ days: [1] }), baseJob(), baseCtx()),
    ).toEqual({ ok: true });
  });

  it("NZST（冬季）的周一窗口同样符合：时区换算随夏令时走", () => {
    expect(
      autoGrabRuleMatches(
        baseRule({ days: [1] }),
        baseJob({ timeWindow: MON_WINDOW_WINTER }),
        baseCtx(),
      ),
    ).toEqual({ ok: true });
  });

  it("窗口在周日、规则的 days 只含周一：slot", () => {
    expect(
      autoGrabRuleMatches(
        baseRule({ days: [1] }),
        baseJob({ timeWindow: SUN_WINDOW }),
        baseCtx(),
      ),
    ).toEqual({ ok: false, reason: "slot" });
  });

  it("窗口开始早于时段起点（08:59）：slot", () => {
    expect(
      autoGrabRuleMatches(
        baseRule({ startTime: "09:00" }),
        baseJob({
          timeWindow: {
            start: new Date("2027-01-03T19:59:00.000Z"), // 本地 08:59
            end: MON_WINDOW.end,
          },
        }),
        baseCtx(),
      ),
    ).toEqual({ ok: false, reason: "slot" });
  });

  it("窗口开始正好 09:00、结束正好 17:00：符合——时段两端都含", () => {
    expect(
      autoGrabRuleMatches(
        baseRule({ startTime: "09:00", endTime: "17:00" }),
        baseJob({
          timeWindow: {
            start: MON_WINDOW.start,
            end: new Date("2027-01-04T04:00:00.000Z"), // 本地 17:00
          },
        }),
        baseCtx(),
      ),
    ).toEqual({ ok: true });
  });

  it("窗口结束晚于时段终点（17:01）：slot", () => {
    expect(
      autoGrabRuleMatches(
        baseRule({ endTime: "17:00" }),
        baseJob({
          timeWindow: {
            start: MON_WINDOW.start,
            end: new Date("2027-01-04T04:01:00.000Z"), // 本地 17:01
          },
        }),
        baseCtx(),
      ),
    ).toEqual({ ok: false, reason: "slot" });
  });

  it("跨本地日的 Time Window：slot——两天都在 days 里也不符合", () => {
    expect(
      autoGrabRuleMatches(
        baseRule({ days: [0, 1, 2], startTime: "08:00", endTime: "22:00" }),
        baseJob({ timeWindow: OVERNIGHT_WINDOW }),
        baseCtx(),
      ),
    ).toEqual({ ok: false, reason: "slot" });
  });
});
