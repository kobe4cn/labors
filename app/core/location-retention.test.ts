// 定位保存期限（#40 决定「定位保存期限选 A」、#462、#463）：Acceptance
// 满或 Dispute 结案满 90 天后清空 Assignment 的两组定位。本文件测纯函数
// 与 core 清理操作；仓库端口的契约用例在 repository-contract.ts。
// #464：runLocationPurge 是手动清理入口共用的包装，日志只记条数。

import { describe, expect, it, vi } from "vitest";

import { PRESET_CATEGORIES, snapshotOf } from "./category";
import { createDisputes, InMemoryDisputeStore } from "./dispute";
import { FakeClock, InMemoryPhotoStore, InMemoryRepository } from "./fakes";
import { countingProxy } from "../test/counting-proxy";
import type { Assignment, GeoFix, NewJob } from "./ports";
import {
  isLocationExpired,
  LOCATION_RETENTION_MS,
  purgeExpiredLocations,
  runLocationPurge,
} from "./location-retention";

const GRABBED_AT = new Date("2026-01-05T08:30:00.000Z");
const NOW = new Date("2026-05-01T00:00:00.000Z");

describe("isLocationExpired", () => {
  it("保存期限是 90 天的毫秒数（按毫秒不按日历天，与 RECOVERY_STALE_MS 一致）", () => {
    expect(LOCATION_RETENTION_MS).toBe(90 * 24 * 60 * 60 * 1000);
  });

  it("恰好满 90 天算到期", () => {
    expect(isLocationExpired(new Date(NOW.getTime() - LOCATION_RETENTION_MS), NOW)).toBe(true);
  });

  it("差 1ms 满 90 天不算到期", () => {
    expect(isLocationExpired(new Date(NOW.getTime() - LOCATION_RETENTION_MS + 1), NOW)).toBe(false);
  });
});

/** 定位保存期限用例的 Job 夹具。 */
function job(n: number): NewJob {
  return {
    requesterId: `requester-${n}`,
    title: `定位保存期限用例 Job ${n}`,
    description: { text: `description ${n}`, lang: "en" },
    price: 10_000 + n,
    timeWindow: {
      start: new Date("2026-01-05T09:00:00.000Z"),
      end: new Date("2026-01-05T12:00:00.000Z"),
    },
    status: "open",
    publishedAt: GRABBED_AT,
  };
}

/** 真预置的 Category 快照（送货类用例按预置 id 取）。 */
function snapshotOfPreset(id: string): ReturnType<typeof snapshotOf> {
  const preset = PRESET_CATEGORIES.find((category) => category.id === id);
  if (preset === undefined) throw new Error(`missing preset category ${id}`);
  return snapshotOf(preset);
}

/**
 * 造一个带两组定位的 Assignment：默认按 acceptedAt 有无走到 accepted 或
 * evidenceSubmitted（status 可传 "disputed" 造 Dispute 结案后停在
 * disputed 的用例），两组定位各带一份。locations 的值传 GeoFix 可换成
 * 自定义定位（距离档用例要摆在特定对比点附近）。withJobCoordinates 为
 * 真时 Job 在发布时带取货/送达坐标（#1831：坐标只在发布时写入一次）；
 * jobOverrides 再补充 Job 的其他字段（如送货类的 category）。
 */
const JOB_COORDINATES = {
  addressLat: -36.8485,
  addressLng: 174.7633,
  dropoffLat: -36.8981,
  dropoffLng: 174.9135,
};

/** 默认 Check-in 定位：与工单地址同一坐标（施工类对比地址 → within500m）。 */
const DEFAULT_CHECK_IN_LOCATION: GeoFix = {
  lat: -36.8485,
  lng: 174.7633,
  accuracyM: 13,
  capturedAt: new Date("2026-01-05T09:04:30.000Z"),
};

/** 默认完工定位：在惠灵顿（施工类对比工单地址 → beyond2km）。 */
const DEFAULT_EVIDENCE_LOCATION: GeoFix = {
  lat: -41.2865,
  lng: 174.7762,
  accuracyM: 0,
  capturedAt: new Date("2026-01-05T11:39:30.000Z"),
};

/** true = 默认定位，false = 不带定位，GeoFix = 自定义定位。 */
function resolveLocation(
  value: boolean | GeoFix,
  fallback: GeoFix,
): GeoFix | undefined {
  if (value === false) return undefined;
  return value === true ? fallback : value;
}

async function assignmentWithLocations(
  repo: InMemoryRepository,
  n: number,
  acceptedAt: Date | undefined,
  locations: { checkIn: boolean | GeoFix; evidence: boolean | GeoFix },
  status: Assignment["status"] = acceptedAt === undefined
    ? "evidenceSubmitted"
    : "accepted",
  withJobCoordinates = false,
  jobOverrides: Partial<NewJob> = {},
): Promise<Assignment> {
  const saved = await repo.saveJob({
    ...job(n),
    ...(withJobCoordinates ? JOB_COORDINATES : {}),
    ...jobOverrides,
  });
  const claimed = await repo.claimJob(saved.id, `worker-${n}`, GRABBED_AT);
  if (claimed === undefined) {
    throw new Error("前置 claimJob 意外返回 undefined");
  }
  const checkInLocation = resolveLocation(
    locations.checkIn,
    DEFAULT_CHECK_IN_LOCATION,
  );
  const evidenceLocation = resolveLocation(
    locations.evidence,
    DEFAULT_EVIDENCE_LOCATION,
  );
  const next: Assignment = {
    ...claimed,
    status,
    checkedInAt: new Date("2026-01-05T09:05:00.000Z"),
    beforePhotoRef: "photo-before-1",
    ...(checkInLocation === undefined ? {} : { checkInLocation }),
    evidence: {
      photoRefs: ["photo-1", "photo-2"],
      note: { text: "all done", lang: "en" },
      submittedAt: new Date("2026-01-05T11:40:00.000Z"),
      ...(evidenceLocation === undefined ? {} : { location: evidenceLocation }),
    },
    ...(acceptedAt === undefined ? {} : { acceptedAt }),
  };
  const updated = await repo.transitionAssignment(next, {
    status: "grabbed",
    rejections: 0,
    variations: 0,
    variationPending: false,
    disputed: false,
  });
  if (updated === undefined) {
    throw new Error("前置 transitionAssignment 意外返回 undefined");
  }
  return updated;
}

describe("purgeExpiredLocations", () => {
  it("清空 acceptedAt 已满 90 天的 Assignment 两组定位，返回清理条数", async () => {
    const repo = new InMemoryRepository();
    const expired = await assignmentWithLocations(
      repo,
      1,
      new Date(NOW.getTime() - LOCATION_RETENTION_MS),
      { checkIn: true, evidence: true },
    );

    expect(await purgeExpiredLocations({ repo, disputes: new InMemoryDisputeStore() }, NOW)).toBe(1);

    const read = await repo.getAssignment(expired.id);
    expect(read).not.toHaveProperty("checkInLocation");
    expect(read?.evidence).not.toHaveProperty("location");
    // 照片与状态等其他字段不动（字段级对照见契约用例）
    expect(read?.status).toBe("accepted");
    expect(read?.beforePhotoRef).toBe("photo-before-1");
    expect(read?.evidence?.photoRefs).toEqual(["photo-1", "photo-2"]);
  });

  it("Acceptance 到期且 Job 带坐标：Job 坐标一并清掉，返回 Assignment 条数 + Job 条数（#1831）", async () => {
    const repo = new InMemoryRepository();
    const expired = await assignmentWithLocations(
      repo,
      1,
      new Date(NOW.getTime() - LOCATION_RETENTION_MS),
      { checkIn: true, evidence: true },
      "accepted",
      true,
    );

    expect(await purgeExpiredLocations({ repo, disputes: new InMemoryDisputeStore() }, NOW)).toBe(2);

    const read = await repo.getAssignment(expired.id);
    expect(read).not.toHaveProperty("checkInLocation");
    expect(read?.evidence).not.toHaveProperty("location");
    const job = await repo.getJob(expired.jobId);
    if (job === undefined) {
      throw new Error("前置：Job 要读得到");
    }
    for (const key of ["addressLat", "addressLng", "dropoffLat", "dropoffLng"] as const) {
      expect(job).not.toHaveProperty(key);
    }
  });

  it("差 1ms 满 90 天的不清（Job 带坐标时坐标也原样）", async () => {
    const repo = new InMemoryRepository();
    const almost = await assignmentWithLocations(
      repo,
      1,
      new Date(NOW.getTime() - LOCATION_RETENTION_MS + 1),
      { checkIn: true, evidence: true },
      "accepted",
      true,
    );

    expect(await purgeExpiredLocations({ repo, disputes: new InMemoryDisputeStore() }, NOW)).toBe(0);
    expect(await repo.getAssignment(almost.id)).toEqual(almost);
    expect(await repo.getJob(almost.jobId)).toMatchObject(JOB_COORDINATES);
  });

  it("清理时写入距离档：施工类 Check-in / 完工都对比工单地址（#3325 第 7 项 2/4）", async () => {
    const repo = new InMemoryRepository();
    const expired = await assignmentWithLocations(
      repo,
      1,
      new Date(NOW.getTime() - LOCATION_RETENTION_MS),
      { checkIn: true, evidence: true },
      "accepted",
      true,
    );

    expect(await purgeExpiredLocations({ repo, disputes: new InMemoryDisputeStore() }, NOW)).toBe(2);

    const read = await repo.getAssignment(expired.id);
    // Check-in 定位等于地址坐标 → within500m；完工定位在惠灵顿 →
    // beyond2km。若在清 Job 坐标之后才算档，两相都会记 unavailable。
    expect(read?.checkInDistanceBand).toBe("within500m");
    expect(read?.evidenceDistanceBand).toBe("beyond2km");
    expect(read).not.toHaveProperty("checkInLocation");
    expect(read?.evidence).not.toHaveProperty("location");
  });

  it("清理时写入距离档：工单地址以北约 1 公里的 Check-in 记 500mTo2km", async () => {
    const repo = new InMemoryRepository();
    const oneKmNorth: GeoFix = {
      lat: -36.8485 + (1 / 6371) * (180 / Math.PI),
      lng: 174.7633,
      accuracyM: 10,
      capturedAt: new Date("2026-01-05T09:04:30.000Z"),
    };
    const expired = await assignmentWithLocations(
      repo,
      1,
      new Date(NOW.getTime() - LOCATION_RETENTION_MS),
      { checkIn: oneKmNorth, evidence: false },
      "accepted",
      true,
    );

    expect(await purgeExpiredLocations({ repo, disputes: new InMemoryDisputeStore() }, NOW)).toBe(2);

    const read = await repo.getAssignment(expired.id);
    expect(read?.checkInDistanceBand).toBe("500mTo2km");
    expect(read).not.toHaveProperty("evidenceDistanceBand");
  });

  it("清理时写入距离档：送货类 Check-in 对比取货地址、完工对比送达地址", async () => {
    const repo = new InMemoryRepository();
    const delivery = await assignmentWithLocations(
      repo,
      1,
      new Date(NOW.getTime() - LOCATION_RETENTION_MS),
      {
        checkIn: true, // 定位摆在取货地址坐标上 → 对比取货 = within500m
        evidence: {
          lat: -36.8981,
          lng: 174.9135,
          accuracyM: 5,
          capturedAt: new Date("2026-01-05T11:39:30.000Z"),
        }, // 定位摆在送达地址坐标上 → 对比送达 = within500m
      },
      "accepted",
      true,
      { category: snapshotOfPreset("delivery") },
    );

    expect(await purgeExpiredLocations({ repo, disputes: new InMemoryDisputeStore() }, NOW)).toBe(2);

    const read = await repo.getAssignment(delivery.id);
    expect(read?.checkInDistanceBand).toBe("within500m");
    // 完工定位离送达地址 0 米、离取货地址约 14 公里：若完工误对比
    // 取货地址，这里会记 beyond2km，这条就红了。
    expect(read?.evidenceDistanceBand).toBe("within500m");
  });

  it("Job 没有精确坐标：两相都记 unavailable（estimate / 无对比点不猜距离）", async () => {
    const repo = new InMemoryRepository();
    const expired = await assignmentWithLocations(
      repo,
      1,
      new Date(NOW.getTime() - LOCATION_RETENTION_MS),
      { checkIn: true, evidence: true },
    );

    expect(await purgeExpiredLocations({ repo, disputes: new InMemoryDisputeStore() }, NOW)).toBe(1);

    const read = await repo.getAssignment(expired.id);
    expect(read?.checkInDistanceBand).toBe("unavailable");
    expect(read?.evidenceDistanceBand).toBe("unavailable");
  });

  it("只有一相有定位：只写该相的距离档，另一相不写（保持「未提供」口径）", async () => {
    const repo = new InMemoryRepository();
    const expired = await assignmentWithLocations(
      repo,
      1,
      new Date(NOW.getTime() - LOCATION_RETENTION_MS),
      { checkIn: true, evidence: false },
      "accepted",
      true,
    );

    expect(await purgeExpiredLocations({ repo, disputes: new InMemoryDisputeStore() }, NOW)).toBe(2);

    const read = await repo.getAssignment(expired.id);
    expect(read?.checkInDistanceBand).toBe("within500m");
    expect(read).not.toHaveProperty("evidenceDistanceBand");
  });

  it("两相都无定位的到期记录：不写距离档（Job 坐标照清）", async () => {
    const repo = new InMemoryRepository();
    const expired = await assignmentWithLocations(
      repo,
      1,
      new Date(NOW.getTime() - LOCATION_RETENTION_MS),
      { checkIn: false, evidence: false },
      "accepted",
      true,
    );

    expect(await purgeExpiredLocations({ repo, disputes: new InMemoryDisputeStore() }, NOW)).toBe(1);

    const read = await repo.getAssignment(expired.id);
    expect(read).not.toHaveProperty("checkInDistanceBand");
    expect(read).not.toHaveProperty("evidenceDistanceBand");
  });

  it("清 Job 坐标失败后重跑：已写的距离档不被覆盖，Job 坐标补清（可安全重跑）", async () => {
    const repo = new InMemoryRepository();
    const expired = await assignmentWithLocations(
      repo,
      1,
      new Date(NOW.getTime() - LOCATION_RETENTION_MS),
      { checkIn: true, evidence: true },
      "accepted",
      true,
    );
    const deps = { repo, disputes: new InMemoryDisputeStore() };
    vi.spyOn(repo, "clearJobCoordinates").mockRejectedValueOnce(
      new Error("boom"),
    );

    await expect(purgeExpiredLocations(deps, NOW)).rejects.toThrow("boom");
    expect(await purgeExpiredLocations(deps, NOW)).toBe(1);
    expect(await purgeExpiredLocations(deps, NOW)).toBe(0);

    const read = await repo.getAssignment(expired.id);
    expect(read?.checkInDistanceBand).toBe("within500m");
    expect(read?.evidenceDistanceBand).toBe("beyond2km");
    expect(await repo.getJob(expired.jobId)).not.toHaveProperty("addressLat");
  });

  it("已 Acceptance 且到期、Assignment 两组定位都没有、但 Job 有坐标：Job 坐标被清，返回 1（#1831）", async () => {
    const repo = new InMemoryRepository();
    const expired = await assignmentWithLocations(
      repo,
      1,
      new Date(NOW.getTime() - LOCATION_RETENTION_MS),
      { checkIn: false, evidence: false },
      "accepted",
      true,
    );

    expect(await purgeExpiredLocations({ repo, disputes: new InMemoryDisputeStore() }, NOW)).toBe(1);

    const job = await repo.getJob(expired.jobId);
    for (const key of ["addressLat", "addressLng", "dropoffLat", "dropoffLng"] as const) {
      expect(job).not.toHaveProperty(key);
    }
  });

  it("差 1ms 满 90 天的不清", async () => {
    const repo = new InMemoryRepository();
    const almost = await assignmentWithLocations(
      repo,
      1,
      new Date(NOW.getTime() - LOCATION_RETENTION_MS + 1),
      { checkIn: true, evidence: true },
    );

    expect(await purgeExpiredLocations({ repo, disputes: new InMemoryDisputeStore() }, NOW)).toBe(0);
    expect(await repo.getAssignment(almost.id)).toEqual(almost);
  });

  it("没走到 Acceptance（无 acceptedAt）的不清", async () => {
    const repo = new InMemoryRepository();
    const notAccepted = await assignmentWithLocations(repo, 1, undefined, {
      checkIn: true,
      evidence: true,
    });

    expect(await purgeExpiredLocations({ repo, disputes: new InMemoryDisputeStore() }, NOW)).toBe(0);
    expect(await repo.getAssignment(notAccepted.id)).toEqual(notAccepted);
  });

  it("已 Acceptance 且到期、但两组定位都没有的不计数", async () => {
    const repo = new InMemoryRepository();
    await assignmentWithLocations(
      repo,
      1,
      new Date(NOW.getTime() - LOCATION_RETENTION_MS),
      { checkIn: false, evidence: false },
    );

    expect(await purgeExpiredLocations({ repo, disputes: new InMemoryDisputeStore() }, NOW)).toBe(0);
  });

  it("多条 Assignment 只清到期的，返回清掉的条数", async () => {
    const repo = new InMemoryRepository();
    const expired1 = await assignmentWithLocations(
      repo,
      1,
      new Date("2026-01-10T00:00:00.000Z"),
      { checkIn: true, evidence: true },
    );
    const notExpired = await assignmentWithLocations(
      repo,
      2,
      new Date(NOW.getTime() - LOCATION_RETENTION_MS + 1),
      { checkIn: true, evidence: true },
    );
    const expired2 = await assignmentWithLocations(
      repo,
      3,
      new Date("2026-01-20T00:00:00.000Z"),
      { checkIn: false, evidence: true },
    );

    expect(await purgeExpiredLocations({ repo, disputes: new InMemoryDisputeStore() }, NOW)).toBe(2);

    const cleared1 = await repo.getAssignment(expired1.id);
    expect(cleared1).not.toHaveProperty("checkInLocation");
    expect(cleared1?.evidence).not.toHaveProperty("location");
    const cleared2 = await repo.getAssignment(expired2.id);
    expect(cleared2?.evidence).not.toHaveProperty("location");
    expect(await repo.getAssignment(notExpired.id)).toEqual(notExpired);
  });

  it("重复执行返回 0，数据不变（幂等）", async () => {
    const repo = new InMemoryRepository();
    const expired = await assignmentWithLocations(
      repo,
      1,
      new Date(NOW.getTime() - LOCATION_RETENTION_MS),
      { checkIn: true, evidence: true },
    );

    expect(await purgeExpiredLocations({ repo, disputes: new InMemoryDisputeStore() }, NOW)).toBe(1);
    const afterFirst = await repo.getAssignment(expired.id);

    expect(await purgeExpiredLocations({ repo, disputes: new InMemoryDisputeStore() }, NOW)).toBe(0);
    expect(await repo.getAssignment(expired.id)).toEqual(afterFirst);
  });

  it("Job 带坐标时重复执行返回 0（Assignment 定位与 Job 坐标都已清空）", async () => {
    const repo = new InMemoryRepository();
    const expired = await assignmentWithLocations(
      repo,
      1,
      new Date(NOW.getTime() - LOCATION_RETENTION_MS),
      { checkIn: true, evidence: true },
      "accepted",
      true,
    );

    expect(await purgeExpiredLocations({ repo, disputes: new InMemoryDisputeStore() }, NOW)).toBe(2);
    const afterFirst = await repo.getAssignment(expired.id);

    expect(await purgeExpiredLocations({ repo, disputes: new InMemoryDisputeStore() }, NOW)).toBe(0);
    expect(await repo.getAssignment(expired.id)).toEqual(afterFirst);
    const job = await repo.getJob(expired.jobId);
    for (const key of ["addressLat", "addressLng", "dropoffLat", "dropoffLng"] as const) {
      expect(job).not.toHaveProperty(key);
    }
  });

  it("清空 Dispute 已结案满 90 天（无 acceptedAt、停在 disputed）的定位，返回清理条数", async () => {
    const repo = new InMemoryRepository();
    const disputes = new InMemoryDisputeStore();
    const disputed = await assignmentWithLocations(
      repo,
      1,
      undefined,
      { checkIn: true, evidence: true },
      "disputed",
    );
    await disputes.create({
      assignmentId: disputed.id,
      jobId: disputed.jobId,
      photoRefs: [],
      resolvedAt: new Date(NOW.getTime() - LOCATION_RETENTION_MS),
    });

    expect(await purgeExpiredLocations({ repo, disputes }, NOW)).toBe(1);

    const read = await repo.getAssignment(disputed.id);
    expect(read).not.toHaveProperty("checkInLocation");
    expect(read?.evidence).not.toHaveProperty("location");
    // 资金类裁决结案后 Assignment 仍停在 disputed、不写 acceptedAt
    //（#22 决定），照片与说明等其他字段一概不动
    expect(read?.status).toBe("disputed");
    expect(read?.acceptedAt).toBeUndefined();
    expect(read?.beforePhotoRef).toBe("photo-before-1");
    expect(read?.evidence?.photoRefs).toEqual(["photo-1", "photo-2"]);
  });

  it("Dispute 结案差 1ms 满 90 天的不清", async () => {
    const repo = new InMemoryRepository();
    const disputes = new InMemoryDisputeStore();
    const almost = await assignmentWithLocations(
      repo,
      1,
      undefined,
      { checkIn: true, evidence: true },
      "disputed",
    );
    await disputes.create({
      assignmentId: almost.id,
      jobId: almost.jobId,
      photoRefs: [],
      resolvedAt: new Date(NOW.getTime() - LOCATION_RETENTION_MS + 1),
    });

    expect(await purgeExpiredLocations({ repo, disputes }, NOW)).toBe(0);
    expect(await repo.getAssignment(almost.id)).toEqual(almost);
  });

  it("Dispute 结案满 90 天且 Job 带坐标：Job 坐标一并清掉，返回 Assignment 条数 + Job 条数（#1831）", async () => {
    const repo = new InMemoryRepository();
    const disputes = new InMemoryDisputeStore();
    const disputed = await assignmentWithLocations(
      repo,
      1,
      undefined,
      { checkIn: true, evidence: true },
      "disputed",
      true,
    );
    await disputes.create({
      assignmentId: disputed.id,
      jobId: disputed.jobId,
      photoRefs: [],
      resolvedAt: new Date(NOW.getTime() - LOCATION_RETENTION_MS),
    });

    expect(await purgeExpiredLocations({ repo, disputes }, NOW)).toBe(2);

    const job = await repo.getJob(disputed.jobId);
    for (const key of ["addressLat", "addressLng", "dropoffLat", "dropoffLng"] as const) {
      expect(job).not.toHaveProperty(key);
    }
  });

  it("Dispute 结案差 1ms 满 90 天且 Job 带坐标：Job 坐标原样", async () => {
    const repo = new InMemoryRepository();
    const disputes = new InMemoryDisputeStore();
    const almost = await assignmentWithLocations(
      repo,
      1,
      undefined,
      { checkIn: true, evidence: true },
      "disputed",
      true,
    );
    await disputes.create({
      assignmentId: almost.id,
      jobId: almost.jobId,
      photoRefs: [],
      resolvedAt: new Date(NOW.getTime() - LOCATION_RETENTION_MS + 1),
    });

    expect(await purgeExpiredLocations({ repo, disputes }, NOW)).toBe(0);
    expect(await repo.getJob(almost.jobId)).toMatchObject(JOB_COORDINATES);
  });

  it("Dispute 未结案（无 resolvedAt）的不清", async () => {
    const repo = new InMemoryRepository();
    const disputes = new InMemoryDisputeStore();
    const unresolved = await assignmentWithLocations(
      repo,
      1,
      undefined,
      { checkIn: true, evidence: true },
      "disputed",
    );
    await disputes.create({
      assignmentId: unresolved.id,
      jobId: unresolved.jobId,
      photoRefs: [],
    });

    expect(await purgeExpiredLocations({ repo, disputes }, NOW)).toBe(0);
    expect(await repo.getAssignment(unresolved.id)).toEqual(unresolved);
  });

  it("Rework 裁决不算结案（不写 resolvedAt）：满 90 天后定位仍不清（#548 审查补充）", async () => {
    const repo = new InMemoryRepository();
    // 原子 Rework（#785）要经仓库锁 Assignment、转移状态：不传 repo 时
    // fail-closed 返回 undefined，下不成 Rework
    const disputes = new InMemoryDisputeStore(repo);
    const reworked = await assignmentWithLocations(
      repo,
      1,
      undefined,
      { checkIn: true, evidence: true },
      "disputed",
    );
    await disputes.create({
      assignmentId: reworked.id,
      jobId: reworked.jobId,
      photoRefs: [],
    });
    await createDisputes({
      clock: new FakeClock(NOW),
      repo,
      store: disputes,
      photos: new InMemoryPhotoStore(),
    }).orderRework("operator-1", reworked.id);

    // Rework 立即生效：Assignment 退回 rejected，但不写 resolvedAt（不算
    // 结案）——若被当成结案，返工期间新采集的定位会按旧 resolvedAt 被
    // 提前清掉
    const record = await disputes.get(reworked.id);
    expect(record?.resolvedAt).toBeUndefined();
    const stored = await repo.getAssignment(reworked.id);
    expect(stored?.status).toBe("rejected");

    expect(
      await purgeExpiredLocations(
        { repo, disputes },
        new Date(NOW.getTime() + LOCATION_RETENTION_MS + 1),
      ),
    ).toBe(0);
    expect(await repo.getAssignment(reworked.id)).toEqual(stored);
  });

  it("同一个 Assignment 同时满足 Acceptance 和 Dispute 条件只算一条", async () => {
    const repo = new InMemoryRepository();
    const disputes = new InMemoryDisputeStore();
    const both = await assignmentWithLocations(
      repo,
      1,
      new Date(NOW.getTime() - LOCATION_RETENTION_MS),
      { checkIn: true, evidence: true },
    );
    await disputes.create({
      assignmentId: both.id,
      jobId: both.jobId,
      photoRefs: [],
      resolvedAt: new Date(NOW.getTime() - LOCATION_RETENTION_MS),
    });

    expect(await purgeExpiredLocations({ repo, disputes }, NOW)).toBe(1);

    const read = await repo.getAssignment(both.id);
    expect(read).not.toHaveProperty("checkInLocation");
    expect(read?.evidence).not.toHaveProperty("location");
  });

  it("Dispute 条件清空后重复执行返回 0，数据不变（幂等）", async () => {
    const repo = new InMemoryRepository();
    const disputes = new InMemoryDisputeStore();
    const disputed = await assignmentWithLocations(
      repo,
      1,
      undefined,
      { checkIn: true, evidence: true },
      "disputed",
    );
    await disputes.create({
      assignmentId: disputed.id,
      jobId: disputed.jobId,
      photoRefs: [],
      resolvedAt: new Date(NOW.getTime() - LOCATION_RETENTION_MS),
    });

    expect(await purgeExpiredLocations({ repo, disputes }, NOW)).toBe(1);
    const afterFirst = await repo.getAssignment(disputed.id);

    expect(await purgeExpiredLocations({ repo, disputes }, NOW)).toBe(0);
    expect(await repo.getAssignment(disputed.id)).toEqual(afterFirst);
  });

  // #3542：读取换窄查询后的语义等价——「acceptedAt <= now − 90 天」
  // 与 isLocationExpired（满 90 天含）精确重合，ids 一侧照旧收结案
  // Dispute 引用的行（不受时间限制）。四类行放一起：到期（恰好 90
  // 天、超过 90 天）与被结案 Dispute 引用的清，差 1ms 的不清；Job
  // 坐标仍按全部到期行的 jobId 清（#1831，差 1ms 行的 Job 不动）。
  it("恰好 90 天 / 超过 90 天 / 被结案 Dispute 引用的清、差 1ms 的不清，Job 坐标按到期行 jobId 清，返回计数不变（与整表读语义一致）", async () => {
    const repo = new InMemoryRepository();
    const disputes = new InMemoryDisputeStore();
    const exact = await assignmentWithLocations(
      repo,
      1,
      new Date(NOW.getTime() - LOCATION_RETENTION_MS),
      { checkIn: true, evidence: true },
      "accepted",
      true,
    );
    const beyond = await assignmentWithLocations(
      repo,
      2,
      new Date(NOW.getTime() - LOCATION_RETENTION_MS - 1),
      { checkIn: true, evidence: true },
      "accepted",
      true,
    );
    const almost = await assignmentWithLocations(
      repo,
      3,
      new Date(NOW.getTime() - LOCATION_RETENTION_MS + 1),
      { checkIn: true, evidence: true },
      "accepted",
      true,
    );
    const disputed = await assignmentWithLocations(
      repo,
      4,
      undefined,
      { checkIn: true, evidence: true },
      "disputed",
      true,
    );
    await disputes.create({
      assignmentId: disputed.id,
      jobId: disputed.jobId,
      photoRefs: [],
      resolvedAt: new Date(NOW.getTime() - LOCATION_RETENTION_MS),
    });

    // 3 条 Assignment 定位 + 3 张 Job 坐标（各带坐标，jobId 互不相同；
    // 差 1ms 的 almost 不算）。
    expect(await purgeExpiredLocations({ repo, disputes }, NOW)).toBe(6);

    for (const cleared of [exact, beyond, disputed]) {
      const read = await repo.getAssignment(cleared.id);
      expect(read).not.toHaveProperty("checkInLocation");
      expect(read?.evidence).not.toHaveProperty("location");
      const job = await repo.getJob(cleared.jobId);
      for (const key of ["addressLat", "addressLng", "dropoffLat", "dropoffLng"] as const) {
        expect(job).not.toHaveProperty(key);
      }
    }
    expect(await repo.getAssignment(almost.id)).toEqual(almost);
    expect(await repo.getJob(almost.jobId)).toMatchObject(JOB_COORDINATES);
  });

  // #3542：核对读不再整表 listAssignments，换成 #3540 的
  // listAssignmentsAcceptedBeforeOrIds。换上计数仓库后，加 100 条
  // 90 天内、不被结案 Dispute 引用的 Assignment 前后整份 repo 调用
  // 表一致——回归成整表读时变红。
  it("加 100 条 90 天内、不被结案 Dispute 引用的 Assignment 前后整份 repo 调用一致；listAssignments 0 次，窄查询截止等于 now − 90 天、ids 只收结案 Dispute 的 assignmentId", async () => {
    const repo = new InMemoryRepository();
    const disputes = new InMemoryDisputeStore();
    const expired = await assignmentWithLocations(
      repo,
      1,
      new Date(NOW.getTime() - LOCATION_RETENTION_MS),
      { checkIn: true, evidence: true },
    );
    const fresh = await assignmentWithLocations(
      repo,
      2,
      new Date(NOW.getTime() - LOCATION_RETENTION_MS + 1),
      { checkIn: true, evidence: true },
    );
    await disputes.create({
      assignmentId: expired.id,
      jobId: expired.jobId,
      photoRefs: [],
      resolvedAt: new Date(NOW.getTime() - LOCATION_RETENTION_MS),
    });
    // 先清一次再计量：到期行的定位清空后 clearable 恒为空，两轮的
    // listJobs 调用（只在 clearable 非空时发生）才可比。
    await purgeExpiredLocations({ repo, disputes }, NOW);

    const counted = countingProxy(repo);
    const acceptedSpy = vi.spyOn(repo, "listAssignmentsAcceptedBeforeOrIds");
    const runPurge = async () => {
      counted.reset();
      acceptedSpy.mockClear();
      const cleared = await purgeExpiredLocations(
        { repo: counted.proxy, disputes },
        NOW,
      );
      return { cleared, calls: { ...counted.calls } };
    };

    const few = await runPurge();
    // #3542：整表 listAssignments 0 次；窄查询恰好 1 次，截止时间
    // 恰好 now − 90 天（不多减不少减 1ms），ids 只收结案 Dispute 的
    // assignmentId。
    expect(few.calls.listAssignments).toBeUndefined();
    expect(few.calls.listAssignmentsAcceptedBeforeOrIds).toBe(1);
    expect(acceptedSpy.mock.calls[0]?.[0]?.getTime()).toBe(
      NOW.getTime() - LOCATION_RETENTION_MS,
    );
    expect(acceptedSpy.mock.calls[0]?.[1]).toEqual([expired.id]);

    // 100 条 90 天内验收（差 1ms 到更晚）、不被结案 Dispute 引用的
    // Assignment：不该进窄查询的任一侧。
    const noise: Assignment[] = [];
    for (const slot of Array.from({ length: 100 }, (_, i) => i)) {
      noise.push(
        await assignmentWithLocations(
          repo,
          100 + slot,
          new Date(NOW.getTime() - LOCATION_RETENTION_MS + 1 + slot),
          { checkIn: true, evidence: true },
        ),
      );
    }
    const many = await runPurge();

    expect(many.calls).toEqual(few.calls);
    expect(many.cleared).toBe(few.cleared);
    // 未到期与噪声行的定位一概不动。
    expect(await repo.getAssignment(fresh.id)).toEqual(fresh);
    expect(await repo.getAssignment(noise[0]!.id)).toEqual(noise[0]);
    expect(await repo.getAssignment(noise[99]!.id)).toEqual(noise[99]);
  });
});

describe("runLocationPurge", () => {
  it("Acceptance 分支：只打一行清理条数，不含坐标，也不含 Assignment / Job 的 id", async () => {
    const repo = new InMemoryRepository();
    const expired = await assignmentWithLocations(
      repo,
      1,
      new Date(NOW.getTime() - LOCATION_RETENTION_MS),
      { checkIn: true, evidence: true },
    );
    const lines: string[] = [];

    const count = await runLocationPurge(
      { repo, disputes: new InMemoryDisputeStore() },
      NOW,
      (line) => lines.push(line),
    );

    expect(count).toBe(1);
    // 日志只有一行，且只含条数（#40 决定 3：地址和定位不进日志）。
    // #1831 起不只说 Assignment：措辞写明两类一起清（比对完整文案）。
    expect(lines).toHaveLength(1);
    expect(lines[0]).toBe("已清空 1 条定位（Assignment 定位与 Job 坐标）");
    for (const secret of [
      "-36.8485",
      "174.7633",
      "-41.2865",
      "174.7762",
      expired.id,
      expired.jobId,
    ]) {
      expect(lines[0]).not.toContain(secret);
    }
    // 确实执行了清理，不是只打日志
    const read = await repo.getAssignment(expired.id);
    expect(read).not.toHaveProperty("checkInLocation");
    expect(read?.evidence).not.toHaveProperty("location");
  });

  it("Job 带坐标、写入距离档时日志口径不变：只一行条数，不含坐标与 id", async () => {
    const repo = new InMemoryRepository();
    const expired = await assignmentWithLocations(
      repo,
      1,
      new Date(NOW.getTime() - LOCATION_RETENTION_MS),
      { checkIn: true, evidence: true },
      "accepted",
      true,
    );
    const lines: string[] = [];

    const count = await runLocationPurge(
      { repo, disputes: new InMemoryDisputeStore() },
      NOW,
      (line) => lines.push(line),
    );

    expect(count).toBe(2);
    expect(lines).toHaveLength(1);
    // 比对完整固定文案：措辞与条数口径不因距离档（#3325 第 7 项）改变。
    expect(lines[0]).toBe("已清空 2 条定位（Assignment 定位与 Job 坐标）");
    for (const secret of [
      "-36.8485",
      "174.7633",
      "-36.8981",
      "174.9135",
      "-41.2865",
      "174.7762",
      "within500m",
      "beyond2km",
      expired.id,
      expired.jobId,
    ]) {
      expect(lines[0]).not.toContain(secret);
    }
    // 确实写入了距离档：清理生效且档位按当时的坐标算好。
    const read = await repo.getAssignment(expired.id);
    expect(read?.checkInDistanceBand).toBe("within500m");
    expect(read?.evidenceDistanceBand).toBe("beyond2km");
  });

  it("传 console.log 时捕获到的 console 输出与收集的行相同", async () => {
    // 两个一样的场景：一次把行收集进数组，一次传 console.log 并捕获输出
    const collectorRepo = new InMemoryRepository();
    await assignmentWithLocations(
      collectorRepo,
      1,
      new Date(NOW.getTime() - LOCATION_RETENTION_MS),
      { checkIn: true, evidence: true },
    );
    const consoleRepo = new InMemoryRepository();
    await assignmentWithLocations(
      consoleRepo,
      2,
      new Date(NOW.getTime() - LOCATION_RETENTION_MS),
      { checkIn: true, evidence: true },
    );
    const collected: string[] = [];
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    let consoleLines: string[] = [];

    try {
      await runLocationPurge(
        { repo: collectorRepo, disputes: new InMemoryDisputeStore() },
        NOW,
        (line) => collected.push(line),
      );
      await runLocationPurge(
        { repo: consoleRepo, disputes: new InMemoryDisputeStore() },
        NOW,
        console.log,
      );
      // mockRestore 会清掉 mock.calls，先在这里取
      consoleLines = log.mock.calls.map((call) => call.join(" "));
    } finally {
      log.mockRestore();
    }

    expect(collected).toHaveLength(1);
    expect(consoleLines).toEqual(collected);
  });

  it("Dispute 分支也被执行：结案满 90 天的清掉，日志同样只一行条数", async () => {
    const repo = new InMemoryRepository();
    const disputes = new InMemoryDisputeStore();
    const disputed = await assignmentWithLocations(
      repo,
      1,
      undefined,
      { checkIn: true, evidence: true },
      "disputed",
    );
    await disputes.create({
      assignmentId: disputed.id,
      jobId: disputed.jobId,
      photoRefs: [],
      resolvedAt: new Date(NOW.getTime() - LOCATION_RETENTION_MS),
    });
    const lines: string[] = [];

    const count = await runLocationPurge(
      { repo, disputes },
      NOW,
      (line) => lines.push(line),
    );

    expect(count).toBe(1);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("1");
    expect(lines[0]).not.toContain(disputed.id);
    expect(lines[0]).not.toContain(disputed.jobId);
    expect(lines[0]).not.toContain("-36.8485");
    expect(lines[0]).not.toContain("-41.2865");
  });

  it("没有到期条目时打一行 0 条（重复执行时的输出）", async () => {
    const repo = new InMemoryRepository();
    const lines: string[] = [];

    const count = await runLocationPurge(
      { repo, disputes: new InMemoryDisputeStore() },
      NOW,
      (line) => lines.push(line),
    );

    expect(count).toBe(0);
    expect(lines).toEqual([expect.stringContaining("0")]);
  });
});
