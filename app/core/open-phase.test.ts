// computeOpenPhases 的纯函数单测（#736 验收标准 1、2）：开放阶段时长按
// 发布时刻与 Time Window 开始时刻的间隔压缩，不足 1 小时直接公开；没有
// 候选的阶段时长为 0（跳过），不参与压缩。口径见 #15 的
// sandcastle:decided 评论：T = start − publishedAt；T < 1h 两段都为 0；
// 否则 A = T − 1h，两段之和大于 A 时同比例缩到总和恰好等于 A。
import { describe, expect, it } from "vitest";

import {
  MIN_LEAD_BEFORE_START_MS,
  computeOpenPhases,
} from "./open-phase";
import { DEFAULT_OPEN_PHASE_CONFIG } from "./ports/open-phase";

const MINUTE = 60_000;

// 发布时刻与默认配置（30 / 10 分钟）：未压缩时 favoriteUntil = +30min、
// priorityUntil = +40min。
const PUBLISHED = new Date("2027-01-10T08:00:00.000Z");

function both(
  publishedAt: Date,
  timeWindowStart: Date,
  config = DEFAULT_OPEN_PHASE_CONFIG,
) {
  return computeOpenPhases({
    publishedAt,
    timeWindowStart,
    config,
    hasFavoriteCandidates: true,
    hasPriorityCandidates: true,
  });
}

describe("computeOpenPhases", () => {
  it("两阶段都有候选、间隔充裕：不压缩，favorite +30min、priority 顺接 +40min", () => {
    const start = new Date("2027-01-10T12:00:00.000Z");
    const phase = both(PUBLISHED, start);

    expect(phase.favoriteUntil.getTime()).toBe(
      PUBLISHED.getTime() + 30 * MINUTE,
    );
    expect(phase.priorityUntil.getTime()).toBe(
      PUBLISHED.getTime() + 40 * MINUTE,
    );
  });

  it("只有 Favorite 候选：Priority 跳过，priorityUntil 顺接 favoriteUntil", () => {
    const phase = computeOpenPhases({
      publishedAt: PUBLISHED,
      timeWindowStart: new Date("2027-01-10T12:00:00.000Z"),
      config: DEFAULT_OPEN_PHASE_CONFIG,
      hasFavoriteCandidates: true,
      hasPriorityCandidates: false,
    });

    expect(phase.favoriteUntil.getTime()).toBe(
      PUBLISHED.getTime() + 30 * MINUTE,
    );
    expect(phase.priorityUntil.getTime()).toBe(phase.favoriteUntil.getTime());
  });

  it("只有 Priority 候选：Favorite 跳过，favoriteUntil 等于发布时刻", () => {
    const phase = computeOpenPhases({
      publishedAt: PUBLISHED,
      timeWindowStart: new Date("2027-01-10T12:00:00.000Z"),
      config: DEFAULT_OPEN_PHASE_CONFIG,
      hasFavoriteCandidates: false,
      hasPriorityCandidates: true,
    });

    expect(phase.favoriteUntil.getTime()).toBe(PUBLISHED.getTime());
    expect(phase.priorityUntil.getTime()).toBe(
      PUBLISHED.getTime() + 10 * MINUTE,
    );
  });

  it("都跳过：两个截止时刻都等于发布时刻", () => {
    const phase = computeOpenPhases({
      publishedAt: PUBLISHED,
      timeWindowStart: new Date("2027-01-10T12:00:00.000Z"),
      config: DEFAULT_OPEN_PHASE_CONFIG,
      hasFavoriteCandidates: false,
      hasPriorityCandidates: false,
    });

    expect(phase.favoriteUntil.getTime()).toBe(PUBLISHED.getTime());
    expect(phase.priorityUntil.getTime()).toBe(PUBLISHED.getTime());
  });

  it("T 恰好等于 1 小时：两段都为 0（边界不含）", () => {
    const start = new Date(PUBLISHED.getTime() + MIN_LEAD_BEFORE_START_MS);
    const phase = both(PUBLISHED, start);

    expect(phase.favoriteUntil.getTime()).toBe(PUBLISHED.getTime());
    expect(phase.priorityUntil.getTime()).toBe(PUBLISHED.getTime());
  });

  it("T 略大于 1 小时：压缩到 A = T − 1h，两段之和恰好等于 A", () => {
    // A = 4 分钟：30 / 10 同比例缩成 3 / 1。
    const start = new Date(
      PUBLISHED.getTime() + MIN_LEAD_BEFORE_START_MS + 4 * MINUTE,
    );
    const phase = both(PUBLISHED, start);

    expect(phase.favoriteUntil.getTime()).toBe(
      PUBLISHED.getTime() + 3 * MINUTE,
    );
    expect(phase.priorityUntil.getTime()).toBe(
      PUBLISHED.getTime() + 4 * MINUTE,
    );
  });

  it("压缩比例与配置一致：A = 20 分钟时 30 / 10 缩成 15 / 5", () => {
    const start = new Date(
      PUBLISHED.getTime() + MIN_LEAD_BEFORE_START_MS + 20 * MINUTE,
    );
    const phase = both(PUBLISHED, start);
    const favorite = phase.favoriteUntil.getTime() - PUBLISHED.getTime();
    const priority = phase.priorityUntil.getTime() - phase.favoriteUntil.getTime();

    expect(favorite + priority).toBe(20 * MINUTE);
    expect(favorite / priority).toBe(DEFAULT_OPEN_PHASE_CONFIG.favoriteMinutes / DEFAULT_OPEN_PHASE_CONFIG.priorityMinutes);
  });

  it("只有一段参与压缩：另一段跳过后，剩下的那段单独缩到 A", () => {
    // 只有 Priority（10 分钟），A = 5 分钟：10 缩成 5，Favorite 仍为 0。
    const start = new Date(
      PUBLISHED.getTime() + MIN_LEAD_BEFORE_START_MS + 5 * MINUTE,
    );
    const phase = computeOpenPhases({
      publishedAt: PUBLISHED,
      timeWindowStart: start,
      config: DEFAULT_OPEN_PHASE_CONFIG,
      hasFavoriteCandidates: false,
      hasPriorityCandidates: true,
    });

    expect(phase.favoriteUntil.getTime()).toBe(PUBLISHED.getTime());
    expect(phase.priorityUntil.getTime()).toBe(
      PUBLISHED.getTime() + 5 * MINUTE,
    );
  });

  it("配置为 0：两段时长都是 0，截止时刻等于发布时刻", () => {
    const phase = both(
      PUBLISHED,
      new Date("2027-01-10T12:00:00.000Z"),
      { favoriteMinutes: 0, priorityMinutes: 0 },
    );

    expect(phase.favoriteUntil.getTime()).toBe(PUBLISHED.getTime());
    expect(phase.priorityUntil.getTime()).toBe(PUBLISHED.getTime());
  });

  it("配置一段为 0：为 0 的段截止时刻顺接前一段", () => {
    const phase = both(
      PUBLISHED,
      new Date("2027-01-10T12:00:00.000Z"),
      { favoriteMinutes: 0, priorityMinutes: 15 },
    );

    expect(phase.favoriteUntil.getTime()).toBe(PUBLISHED.getTime());
    expect(phase.priorityUntil.getTime()).toBe(
      PUBLISHED.getTime() + 15 * MINUTE,
    );
  });

  it("T 为负（Time Window 已开始）：两段都为 0", () => {
    const phase = both(PUBLISHED, new Date("2027-01-10T07:00:00.000Z"));

    expect(phase.favoriteUntil.getTime()).toBe(PUBLISHED.getTime());
    expect(phase.priorityUntil.getTime()).toBe(PUBLISHED.getTime());
  });

  it("压缩取整误差落在 Priority 段：Favorite 向下取整、两段之和仍是 A", () => {
    // A = 5 分 21.001 秒（除不尽）：精确比例 3:1 给出 favorite = 240750.75，
    // floor 成 240750，Priority 补上零头 = 80251，总和回到 A。
    const availableMs = 5 * MINUTE + 21_001;
    const start = new Date(PUBLISHED.getTime() + MIN_LEAD_BEFORE_START_MS + availableMs);
    const phase = both(PUBLISHED, start);

    expect(phase.favoriteUntil.getTime()).toBe(PUBLISHED.getTime() + 240_750);
    expect(phase.priorityUntil.getTime()).toBe(
      PUBLISHED.getTime() + availableMs,
    );
  });
});
