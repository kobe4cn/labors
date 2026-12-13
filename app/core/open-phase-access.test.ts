// openPhaseAccess 的纯函数单测（#742 验收标准 1）：按开放阶段判定
// Worker 对一张 Job 的位置——专属期内只有 Favorite 可见，Priority
// Window 内 Favorite 与 senior / certified 可抢、其他人要等，之后公开；
// 没有阶段记录（旧 Job）直接公开。边界时刻（等于截止时刻）算已进入
// 下一阶段：now === favoriteUntil 即 Priority Window、now ===
// priorityUntil 即公开。
import { describe, expect, it } from "vitest";

import { minutesUntilOpen, openPhaseAccess } from "./open-phase-access";
import type { JobOpenPhase } from "./ports/open-phase";

const NOW = new Date("2027-01-10T08:00:00.000Z");
const FAVORITE_UNTIL = new Date("2027-01-10T08:30:00.000Z");
const PRIORITY_UNTIL = new Date("2027-01-10T08:40:00.000Z");

/** 两段都有的阶段：08:00 发布，专属期到 08:30、Priority 到 08:40。 */
const PHASE: JobOpenPhase = { favoriteUntil: FAVORITE_UNTIL, priorityUntil: PRIORITY_UNTIL };

const NOT_FAVORITE = { isFavorite: false, tierAllowsPriority: false };
const FAVORITE = { isFavorite: true, tierAllowsPriority: false };
const PRIORITY_TIER = { isFavorite: false, tierAllowsPriority: true };

describe("openPhaseAccess", () => {
  it("没有阶段记录（旧 Job）：无论是否 Favorite / Tier 都 open", () => {
    for (const opts of [NOT_FAVORITE, FAVORITE, PRIORITY_TIER]) {
      expect(openPhaseAccess(undefined, NOW, opts)).toEqual({ kind: "open" });
    }
  });

  it("专属期内：Favorite 是 open", () => {
    expect(openPhaseAccess(PHASE, NOW, FAVORITE)).toEqual({ kind: "open" });
  });

  it("专属期内：非 Favorite 是 hidden（不论 Tier——Tier 只在 Priority Window 参与）", () => {
    expect(openPhaseAccess(PHASE, NOW, NOT_FAVORITE)).toEqual({ kind: "hidden" });
    expect(openPhaseAccess(PHASE, NOW, PRIORITY_TIER)).toEqual({ kind: "hidden" });
  });

  it("正好等于 favoriteUntil：边界算进入下一阶段，非 Favorite 不再 hidden", () => {
    expect(openPhaseAccess(PHASE, FAVORITE_UNTIL, NOT_FAVORITE)).toEqual({
      kind: "waiting",
      opensAt: PRIORITY_UNTIL,
    });
  });

  it("正好等于 favoriteUntil：有 Tier 的非 Favorite 是 open", () => {
    expect(openPhaseAccess(PHASE, FAVORITE_UNTIL, PRIORITY_TIER)).toEqual({
      kind: "open",
    });
  });

  it("Priority Window 内：Favorite 仍是 open（#15 的决定：逐级放开）", () => {
    expect(
      openPhaseAccess(PHASE, new Date("2027-01-10T08:35:00.000Z"), FAVORITE),
    ).toEqual({ kind: "open" });
  });

  it("Priority Window 内：senior / certified 是 open", () => {
    expect(
      openPhaseAccess(PHASE, new Date("2027-01-10T08:35:00.000Z"), PRIORITY_TIER),
    ).toEqual({ kind: "open" });
  });

  it("Priority Window 内：无 Tier 的非 Favorite 是 waiting，opensAt = priorityUntil", () => {
    expect(
      openPhaseAccess(PHASE, new Date("2027-01-10T08:35:00.000Z"), NOT_FAVORITE),
    ).toEqual({ kind: "waiting", opensAt: PRIORITY_UNTIL });
  });

  it("正好等于 priorityUntil：边界算已公开，waiting 的人变 open", () => {
    expect(openPhaseAccess(PHASE, PRIORITY_UNTIL, NOT_FAVORITE)).toEqual({
      kind: "open",
    });
  });

  it("priorityUntil 之后：一律 open", () => {
    expect(
      openPhaseAccess(PHASE, new Date("2027-01-10T09:00:00.000Z"), NOT_FAVORITE),
    ).toEqual({ kind: "open" });
  });

  it("两段截止时刻相同（Priority 被跳过）：等于该时刻即 open、之前对非 Favorite 是 hidden", () => {
    const both = {
      favoriteUntil: FAVORITE_UNTIL,
      priorityUntil: FAVORITE_UNTIL,
    };
    expect(openPhaseAccess(both, NOW, NOT_FAVORITE)).toEqual({ kind: "hidden" });
    expect(openPhaseAccess(both, FAVORITE_UNTIL, NOT_FAVORITE)).toEqual({
      kind: "open",
    });
  });
});

// minutesUntilOpen（#744）：到 opensAt 的剩余分钟数向上取整，最小 1
//（剩 60 秒整也是 1；跨过 60 秒一秒就算 2）。时刻恰好等于 opensAt
// 不在本函数的职责内——waiting 的判定（now < priorityUntil）已在
// openPhaseAccess 做完；但渲染时刻可能晚于判定时刻，剩余 ≤ 0 仍钉成 1。
describe("minutesUntilOpen", () => {
  it("剩 30 秒：向上取整为 1", () => {
    expect(
      minutesUntilOpen(
        new Date("2027-01-10T08:00:30.000Z"),
        new Date("2027-01-10T08:00:00.000Z"),
      ),
    ).toBe(1);
  });

  it("剩 60 秒整：1", () => {
    expect(
      minutesUntilOpen(
        new Date("2027-01-10T08:01:00.000Z"),
        new Date("2027-01-10T08:00:00.000Z"),
      ),
    ).toBe(1);
  });

  it("剩 61 秒：2", () => {
    expect(
      minutesUntilOpen(
        new Date("2027-01-10T08:01:01.000Z"),
        new Date("2027-01-10T08:00:00.000Z"),
      ),
    ).toBe(2);
  });

  it("剩 10 分钟：10", () => {
    expect(
      minutesUntilOpen(
        new Date("2027-01-10T08:10:00.000Z"),
        new Date("2027-01-10T08:00:00.000Z"),
      ),
    ).toBe(10);
  });

  it("已到或已过 opensAt（客户端时钟偏快、页面停留过了窗口）：仍是 1，不出现 0 或负数", () => {
    const opensAt = new Date("2027-01-10T08:00:00.000Z");
    expect(minutesUntilOpen(opensAt, opensAt)).toBe(1);
    expect(
      minutesUntilOpen(opensAt, new Date("2027-01-10T08:00:05.000Z")),
    ).toBe(1);
    expect(
      minutesUntilOpen(opensAt, new Date("2027-01-10T08:03:00.000Z")),
    ).toBe(1);
  });
});
