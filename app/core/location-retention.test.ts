// 定位保存期限（#40 决定「定位保存期限选 A」、#462）：Acceptance 满
// 90 天后清空 Assignment 的两组定位。本文件测纯函数与 core 清理操作；
// 仓库端口的契约用例在 repository-contract.ts。

import { describe, expect, it } from "vitest";

import { InMemoryRepository } from "./fakes";
import type { Assignment, NewJob } from "./ports";
import {
  isLocationExpired,
  LOCATION_RETENTION_MS,
  purgeExpiredLocations,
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

/**
 * 造一个带两组定位的 Assignment：默认走到 accepted（acceptedAt 可传
 * undefined 表示还没走到 Acceptance），两组定位各带一份。
 */
async function assignmentWithLocations(
  repo: InMemoryRepository,
  n: number,
  acceptedAt: Date | undefined,
  locations: { checkIn: boolean; evidence: boolean },
): Promise<Assignment> {
  const saved = await repo.saveJob(job(n));
  const claimed = await repo.claimJob(saved.id, `worker-${n}`, GRABBED_AT);
  if (claimed === undefined) {
    throw new Error("前置 claimJob 意外返回 undefined");
  }
  const next: Assignment = {
    ...claimed,
    status: acceptedAt === undefined ? "evidenceSubmitted" : "accepted",
    checkedInAt: new Date("2026-01-05T09:05:00.000Z"),
    beforePhotoRef: "photo-before-1",
    ...(locations.checkIn
      ? {
          checkInLocation: {
            lat: -36.8485,
            lng: 174.7633,
            accuracyM: 13,
            capturedAt: new Date("2026-01-05T09:04:30.000Z"),
          },
        }
      : {}),
    evidence: {
      photoRefs: ["photo-1", "photo-2"],
      note: { text: "all done", lang: "en" },
      submittedAt: new Date("2026-01-05T11:40:00.000Z"),
      ...(locations.evidence
        ? {
            location: {
              lat: -41.2865,
              lng: 174.7762,
              accuracyM: 0,
              capturedAt: new Date("2026-01-05T11:39:30.000Z"),
            },
          }
        : {}),
    },
    ...(acceptedAt === undefined ? {} : { acceptedAt }),
  };
  const updated = await repo.transitionAssignment(next, {
    status: "grabbed",
    rejections: 0,
    variations: 0,
    variationPending: false,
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

    expect(await purgeExpiredLocations({ repo }, NOW)).toBe(1);

    const read = await repo.getAssignment(expired.id);
    expect(read).not.toHaveProperty("checkInLocation");
    expect(read?.evidence).not.toHaveProperty("location");
    // 照片与状态等其他字段不动（字段级对照见契约用例）
    expect(read?.status).toBe("accepted");
    expect(read?.beforePhotoRef).toBe("photo-before-1");
    expect(read?.evidence?.photoRefs).toEqual(["photo-1", "photo-2"]);
  });

  it("差 1ms 满 90 天的不清", async () => {
    const repo = new InMemoryRepository();
    const almost = await assignmentWithLocations(
      repo,
      1,
      new Date(NOW.getTime() - LOCATION_RETENTION_MS + 1),
      { checkIn: true, evidence: true },
    );

    expect(await purgeExpiredLocations({ repo }, NOW)).toBe(0);
    expect(await repo.getAssignment(almost.id)).toEqual(almost);
  });

  it("没走到 Acceptance（无 acceptedAt）的不清", async () => {
    const repo = new InMemoryRepository();
    const notAccepted = await assignmentWithLocations(repo, 1, undefined, {
      checkIn: true,
      evidence: true,
    });

    expect(await purgeExpiredLocations({ repo }, NOW)).toBe(0);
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

    expect(await purgeExpiredLocations({ repo }, NOW)).toBe(0);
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

    expect(await purgeExpiredLocations({ repo }, NOW)).toBe(2);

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

    expect(await purgeExpiredLocations({ repo }, NOW)).toBe(1);
    const afterFirst = await repo.getAssignment(expired.id);

    expect(await purgeExpiredLocations({ repo }, NOW)).toBe(0);
    expect(await repo.getAssignment(expired.id)).toEqual(afterFirst);
  });
});
