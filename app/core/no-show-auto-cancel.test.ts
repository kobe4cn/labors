import { describe, expect, it } from "vitest";

import {
  NO_SHOW_AUTO_CANCEL_HOURS,
  noShowAutoCancelAt,
} from "./no-show-auto-cancel";

describe("noShowAutoCancelAt（#2602）", () => {
  const start = new Date("2027-01-11T20:00:00Z");
  // No-show 判定时刻按默认宽限 30 分钟取窗口开始后半小时。

  it("判定后 2 小时更早：取 noShowAt + NO_SHOW_AUTO_CANCEL_HOURS", () => {
    expect(NO_SHOW_AUTO_CANCEL_HOURS).toBe(2);
    const noShowAt = new Date("2027-01-11T20:30:00Z");
    const job = {
      timeWindow: { start, end: new Date("2027-01-12T06:00:00Z") },
    };
    expect(noShowAutoCancelAt(noShowAt, job).getTime()).toBe(
      new Date("2027-01-11T22:30:00Z").getTime(),
    );
  });

  it("Time Window 结束更早：取 end", () => {
    const noShowAt = new Date("2027-01-11T20:30:00Z");
    const job = {
      timeWindow: { start, end: new Date("2027-01-11T22:00:00Z") },
    };
    expect(noShowAutoCancelAt(noShowAt, job).getTime()).toBe(
      new Date("2027-01-11T22:00:00Z").getTime(),
    );
  });

  it("两者相等：取同一时刻", () => {
    const noShowAt = new Date("2027-01-11T20:30:00Z");
    const job = {
      timeWindow: { start, end: new Date("2027-01-11T22:30:00Z") },
    };
    expect(noShowAutoCancelAt(noShowAt, job).getTime()).toBe(
      new Date("2027-01-11T22:30:00Z").getTime(),
    );
  });
});
