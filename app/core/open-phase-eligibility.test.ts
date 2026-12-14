// isOpenForWorkerAt 的纯判断单测（#652 拆 1/3 验收标准）：推送时刻
// 所处开放阶段里有资格 Grab 的 Worker 才推——专属期内只有 Favorite，
// Priority Window 内 Favorite 与 senior / certified，公开（或没有阶段
// 记录的旧 Job）对所有匹配 Worker 开放。边界时刻（等于截止时刻）算
// 进入下一阶段，与 openPhaseAccess 同一套含端点口径。Tier 只在
// Priority Window 内、非 Favorite 时查（写法照 tier.test.ts 的桩仓库）。
import { describe, expect, it } from "vitest";

import { isOpenForWorkerAt } from "./open-phase-eligibility";
import type { WorkerCredential } from "./ports";
import { DEFAULT_TIER_RULES } from "./tier";

const NOW = new Date("2027-01-10T08:00:00.000Z");
const FAVORITE_UNTIL = new Date("2027-01-10T08:30:00.000Z");
const PRIORITY_UNTIL = new Date("2027-01-10T08:40:00.000Z");

/** 两段都有的阶段：08:00 发布，专属期到 08:30、Priority 到 08:40。 */
const PHASE = { favoriteUntil: FAVORITE_UNTIL, priorityUntil: PRIORITY_UNTIL };

/** worker-1 的统计满足默认规则下 senior / certified 的门槛
 *（50 单、4.5 分）：差别只在有没有 Credential。 */
const SENIOR_STATS = {
  completedJobs: 50,
  averageRating: 4.5,
  ratingCount: 60,
};
const NEWCOMER_STATS = {
  completedJobs: 0,
  averageRating: null,
  ratingCount: 0,
};

/** 一条有效（未过期）的 verified Credential：worker-1 判到 certified。 */
const CREDENTIAL: WorkerCredential = {
  id: "wc-1229-a",
  workerId: "worker-1",
  typeId: "electrician",
  licenceNumber: "EW-wc-1229-a",
  photoRef: "photo-wc-1229-a",
  status: "verified",
  expiresAt: new Date(NOW.getTime() + 24 * 3600_000),
  reviewedBy: "operator-1",
  reviewedAt: NOW,
  submittedAt: NOW,
};

/**
 * 桩仓库（写法照 tier.test.ts 的 repoWith）：只有 worker-1 是高 Tier，
 * 其余 Worker 都是 newcomer；recordTierQueries 统计 tierForWorker 的
 * 查库次数（workerTierStats 一次 = 一轮判定），锁住「Priority Window
 * 以外不查 Tier」。
 */
function repoWith(opts: { credential?: boolean } = {}) {
  let tierQueries = 0;
  return {
    listTierRules: async () => [...DEFAULT_TIER_RULES],
    workerTierStats: async (workerId: string) => {
      tierQueries += 1;
      return workerId === "worker-1" ? SENIOR_STATS : NEWCOMER_STATS;
    },
    listWorkerCredentials: async (workerId: string) =>
      workerId === "worker-1" && opts.credential ? [CREDENTIAL] : [],
    tierQueries: () => tierQueries,
  };
}

describe("isOpenForWorkerAt", () => {
  it("没有阶段记录（旧 Job、发布时算阶段出错降级）：人人 open，且不查 Tier", async () => {
    for (const credential of [undefined, { credential: true }] as const) {
      const repo = repoWith(credential);
      for (const mark of [undefined, "favorite", "block"] as const) {
        await expect(
          isOpenForWorkerAt(repo, undefined, mark, "worker-2", NOW),
        ).resolves.toBe(true);
      }
      expect(repo.tierQueries()).toBe(0);
    }
  });

  it("Favorite 专属期内：Favorite 是 open，其他（含高 Tier、block）都不是", async () => {
    const repo = repoWith({ credential: true });
    await expect(
      isOpenForWorkerAt(repo, PHASE, "favorite", "worker-2", NOW),
    ).resolves.toBe(true);
    await expect(
      isOpenForWorkerAt(repo, PHASE, "favorite", "worker-1", NOW),
    ).resolves.toBe(true);
    await expect(
      isOpenForWorkerAt(repo, PHASE, undefined, "worker-1", NOW),
    ).resolves.toBe(false);
    await expect(
      isOpenForWorkerAt(repo, PHASE, "block", "worker-2", NOW),
    ).resolves.toBe(false);
    // Tier 只在 Priority Window 内查：专属期内高 Tier 也不读。
    expect(repo.tierQueries()).toBe(0);
  });

  it("Priority Window 内：Favorite 与 senior / certified 是 open，低 Tier 不是", async () => {
    const at = new Date("2027-01-10T08:35:00.000Z");
    const certified = repoWith({ credential: true });
    await expect(
      isOpenForWorkerAt(certified, PHASE, "favorite", "worker-2", at),
    ).resolves.toBe(true);
    await expect(
      isOpenForWorkerAt(certified, PHASE, undefined, "worker-1", at),
    ).resolves.toBe(true);
    const senior = repoWith();
    // block 不算 Favorite（Block 过滤是 #875，不在本票）：senior 档的
    // block 仍按 Tier 放开，低 Tier 的 block 照样 waiting。
    await expect(
      isOpenForWorkerAt(senior, PHASE, "block", "worker-1", at),
    ).resolves.toBe(true);
    await expect(
      isOpenForWorkerAt(senior, PHASE, "block", "worker-2", at),
    ).resolves.toBe(false);
  });

  it("正好等于 favoriteUntil：边界算进入 Priority Window，有 Credential 的过、低 Tier 不过", async () => {
    const repo = repoWith({ credential: true });
    await expect(
      isOpenForWorkerAt(repo, PHASE, undefined, "worker-1", FAVORITE_UNTIL),
    ).resolves.toBe(true);
    await expect(
      isOpenForWorkerAt(repo, PHASE, undefined, "worker-2", FAVORITE_UNTIL),
    ).resolves.toBe(false);
  });

  it("正好等于 priorityUntil：边界算公开，低 Tier 也 open，且不再查 Tier", async () => {
    const repo = repoWith({ credential: true });
    await expect(
      isOpenForWorkerAt(repo, PHASE, undefined, "worker-2", PRIORITY_UNTIL),
    ).resolves.toBe(true);
    expect(repo.tierQueries()).toBe(0);
  });

  it("memo 透传给 tierForWorkerOnce：同一格子的第二次判定不再查库", async () => {
    const repo = repoWith({ credential: true });
    const at = new Date("2027-01-10T08:35:00.000Z");
    const memo = {};
    await expect(
      isOpenForWorkerAt(repo, PHASE, undefined, "worker-1", at, memo),
    ).resolves.toBe(true);
    expect(repo.tierQueries()).toBe(1);
    await expect(
      isOpenForWorkerAt(repo, PHASE, undefined, "worker-1", at, memo),
    ).resolves.toBe(true);
    expect(repo.tierQueries()).toBe(1);
  });
});
