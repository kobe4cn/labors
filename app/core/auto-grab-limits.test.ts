// autoGrabLimitReached 的纯函数测试（#1998，ADR 0014「上限和间隔怎么
// 算」）：不查库，自动成交时刻直接给 Date。规则值夹到平台值、每天上限
// 按 Pacific/Auckland 本地日、间隔看全部记录，都在这里锁。
import { describe, expect, it } from "vitest";

import { autoGrabLimitReached } from "./auto-grab-limits";

// 平台值照 DEFAULT_AUTO_GRAB_CONFIG 的上限 / 间隔（3 单 / 60 分钟）；
// 规则值默认与平台相同。
const CONFIG = { dailyCap: 3, minIntervalMinutes: 60 };
const RULE = { dailyCap: 3, minIntervalMinutes: 60 };
// NOW 是 Auckland 21:00（NZDT +13）。
const NOW = new Date("2026-12-08T08:00:00.000Z");
const MINUTE_MS = 60_000;

function reached(
  grabs: readonly Date[],
  overrides: {
    rule?: Partial<typeof RULE>;
    config?: Partial<typeof CONFIG>;
    now?: Date;
  } = {},
): boolean {
  return autoGrabLimitReached({
    grabs,
    now: overrides.now ?? NOW,
    rule: { ...RULE, ...overrides.rule },
    config: { ...CONFIG, ...overrides.config },
  });
}

describe("每天上限（按成交时刻的 Pacific/Auckland 本地日）", () => {
  it("当天没有自动成交：不超", () => {
    expect(reached([])).toBe(false);
  });

  it("差一张到上限：不超（昨天的不计）；到达上限：超", () => {
    // 全部成交都比间隔老（≥ 60 分钟），隔离出每天上限这一个原因。
    const today1 = new Date(NOW.getTime() - 90 * MINUTE_MS);
    const today2 = new Date(NOW.getTime() - 150 * MINUTE_MS);
    const today3 = new Date(NOW.getTime() - 210 * MINUTE_MS);
    const yesterday = new Date(NOW.getTime() - 24 * 3600_000);
    expect(reached([today1, today2, yesterday])).toBe(false);
    expect(reached([today1, today2, today3, yesterday])).toBe(true);
  });

  it("有效上限 0：一张没抢过也超", () => {
    expect(reached([], { rule: { dailyCap: 0 } })).toBe(true);
    expect(reached([], { config: { dailyCap: 0 } })).toBe(true);
  });
});

describe("两单最小间隔（看全部记录，不看本地日）", () => {
  it("差 1ms 不够间隔：超", () => {
    expect(reached([new Date(NOW.getTime() - 60 * MINUTE_MS + 1)])).toBe(true);
  });

  it("刚好等于间隔：不超", () => {
    expect(reached([new Date(NOW.getTime() - 60 * MINUTE_MS)])).toBe(false);
  });

  it("看全部记录，不只最后一条（记录乱序也拦得住最近的一单）", () => {
    // 最近的一单排在前面：只看末条会漏掉它。
    expect(
      reached([new Date(NOW.getTime() - 10 * MINUTE_MS), new Date(NOW.getTime() - 3 * 3600_000)]),
    ).toBe(true);
    // 全部间隔都够：不超。
    expect(
      reached([new Date(NOW.getTime() - 3 * 3600_000), new Date(NOW.getTime() - 2 * 3600_000)]),
    ).toBe(false);
  });
  it("有效间隔为 0：本轮刚成交、时刻比 now 晚几毫秒的单不拦", () => {
    const justAfter = new Date(NOW.getTime() + 5);
    expect(
      reached([justAfter], {
        rule: { minIntervalMinutes: 0 },
        config: { minIntervalMinutes: 0 },
      }),
    ).toBe(false);
  });

  it("有效间隔大于 0：比 now 晚的成交同样踩间隔", () => {
    expect(reached([new Date(NOW.getTime() + 5)])).toBe(true);
  });
});

describe("规则值夹到平台值（#1954 决定 1）", () => {
  // 上限两条的成交都比间隔老（≥ 60 分钟），只靠每天上限判超。
  it("规则上限比平台严：按规则", () => {
    expect(
      reached([new Date(NOW.getTime() - 90 * MINUTE_MS)], { rule: { dailyCap: 1 } }),
    ).toBe(true);
  });

  it("平台上限比规则严：按平台", () => {
    expect(
      reached([new Date(NOW.getTime() - 90 * MINUTE_MS), new Date(NOW.getTime() - 3 * 3600_000), new Date(NOW.getTime() - 5 * 3600_000)], {
        rule: { dailyCap: 5 },
      }),
    ).toBe(true);
  });

  it("规则间隔比平台严：按规则", () => {
    expect(
      reached([new Date(NOW.getTime() - 90 * MINUTE_MS)], { rule: { minIntervalMinutes: 120 } }),
    ).toBe(true);
  });

  it("平台间隔比规则严：按平台", () => {
    expect(
      reached([new Date(NOW.getTime() - 45 * MINUTE_MS)], { rule: { minIntervalMinutes: 30 } }),
    ).toBe(true);
  });
});

describe("跨本地午夜（NZDT 下本地零点 = UTC 11:00）", () => {
  // 2026-12-10T10:59Z 是本地 12-10 23:59；11:00Z 是本地 12-11 00:00。
  const beforeMidnight = new Date("2026-12-10T10:59:00.000Z");
  const afterMidnight = new Date("2026-12-10T11:00:00.000Z");

  it("午夜前的成交不计入午夜后一天的每天上限", () => {
    expect(
      reached([beforeMidnight], {
        now: afterMidnight,
        rule: { dailyCap: 1, minIntervalMinutes: 0 },
        config: { minIntervalMinutes: 0 },
      }),
    ).toBe(false);
  });

  it("午夜前 1 分钟的成交仍踩间隔（间隔不看本地日）", () => {
    expect(reached([beforeMidnight], { now: afterMidnight, rule: { dailyCap: 1 } })).toBe(true);
  });

  it("恰好 24h 前的成交不在同一本地日：每天上限不计", () => {
    expect(
      reached([new Date("2026-12-10T11:00:00.000Z")], {
        now: new Date("2026-12-11T11:00:00.000Z"),
        rule: { dailyCap: 1 },
      }),
    ).toBe(false);
  });
});

describe("夏令时结束日（2027-04-04 Auckland 本地日长 25 小时）", () => {
  // 本地零点 = 2027-04-03T11:00Z（NZDT +13），次日零点 = 2027-04-04T12:00Z（NZST +12）。
  it("同一本地日相隔 24h59m 的成交仍计入每天上限", () => {
    expect(
      reached([new Date("2027-04-03T11:00:00.000Z")], {
        now: new Date("2027-04-04T11:59:00.000Z"),
        rule: { dailyCap: 1 },
      }),
    ).toBe(true);
  });
});
