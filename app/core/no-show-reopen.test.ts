// canReopen / earliestReopenEnd 的门槛测试（#2658）：Time Window 剩余
// 时间要 ≥ 宽限 + 60 分钟路程，恰好相等算可以；差 1 分钟 / 1 ms 都不行。

import { describe, expect, it } from "vitest";

import type { Job } from "./ports";
import { REOPEN_TRAVEL_MINUTES } from "./no-show-rule";
import { canReopen, earliestReopenEnd } from "./no-show-reopen";

const NOW = new Date("2026-12-09T10:00:00.000Z");

function jobEndingAt(end: Date): Pick<Job, "timeWindow"> {
  return { timeWindow: { start: new Date("2026-12-09T08:00:00.000Z"), end } };
}

describe("canReopen", () => {
  it("剩余时间刚好等于宽限 + 60 分钟：可以重新放出", () => {
    const end = earliestReopenEnd(30, NOW);
    expect(canReopen(jobEndingAt(end), 30, NOW)).toBe(true);
  });

  it("剩余时间少 1 分钟：不能重新放出", () => {
    const end = earliestReopenEnd(30, NOW);
    const oneMinuteShort = new Date(end.getTime() - 60_000);
    expect(canReopen(jobEndingAt(oneMinuteShort), 30, NOW)).toBe(false);
  });

  it("剩余时间少 1 ms：不能重新放出（相等才算可以）", () => {
    const end = earliestReopenEnd(30, NOW);
    const oneMsShort = new Date(end.getTime() - 1);
    expect(canReopen(jobEndingAt(oneMsShort), 30, NOW)).toBe(false);
  });

  it("宽限 0：只需剩余 60 分钟路程；宽限 30：需剩余 90 分钟", () => {
    expect(canReopen(jobEndingAt(new Date("2026-12-09T11:00:00.000Z")), 0, NOW)).toBe(
      true,
    );
    expect(
      canReopen(jobEndingAt(new Date("2026-12-09T10:59:59.999Z")), 0, NOW),
    ).toBe(false);
    expect(canReopen(jobEndingAt(new Date("2026-12-09T11:30:00.000Z")), 30, NOW)).toBe(
      true,
    );
    expect(
      canReopen(jobEndingAt(new Date("2026-12-09T11:29:59.999Z")), 30, NOW),
    ).toBe(false);
  });

  it("REOPEN_TRAVEL_MINUTES 是 60（#2556 的路程分钟数，门槛跟着它走）", () => {
    expect(REOPEN_TRAVEL_MINUTES).toBe(60);
  });
});

describe("earliestReopenEnd", () => {
  it("返回 now 之后宽限 + 60 分钟的时刻（#2558 校验 newEnd 用）", () => {
    expect(earliestReopenEnd(30, NOW).getTime()).toBe(
      NOW.getTime() + (30 + REOPEN_TRAVEL_MINUTES) * 60_000,
    );
    expect(earliestReopenEnd(0, NOW).getTime()).toBe(
      NOW.getTime() + REOPEN_TRAVEL_MINUTES * 60_000,
    );
  });

  it("与 canReopen 互为边界：end 恰好是 earliestReopenEnd 时可以放出", () => {
    const end = earliestReopenEnd(45, NOW);
    expect(canReopen(jobEndingAt(end), 45, NOW)).toBe(true);
    expect(canReopen(jobEndingAt(new Date(end.getTime() - 1)), 45, NOW)).toBe(
      false,
    );
  });
});
