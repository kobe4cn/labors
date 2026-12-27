// windowFitsAvailability 的纯函数单测（#3110 验收标准）：每条判定规则
// 一正一反。Time Window 用 NZ 夏令时日期构造（2027-01，UTC+13；本地周一
// 09:00 是 UTC 周日 20:00——按 UTC 判星期或时分都会错，正好抓住换算
// 改坏）；NZST（7 月，UTC+12）与 NZDT（1 月）各有一条按本地时分判断的
// 用例。写法照 auto-grab-match.test.ts 的 slot describe。
import { describe, expect, it } from "vitest";

import { windowFitsAvailability } from "./worker-availability";
import type { WorkerAvailability } from "./ports";

/**
 * 2027-01-04（周一）奥克兰本地 09:00–11:00：NZDT（UTC+13），换算回
 * UTC 是 2027-01-03 的 20:00Z–22:00Z（UTC 星期是周日）。
 */
const MON_WINDOW_NZDT = {
  start: new Date("2027-01-03T20:00:00.000Z"),
  end: new Date("2027-01-03T22:00:00.000Z"),
};

/** 2027-07-05（周一）奥克兰本地 09:00–11:00：NZST（UTC+12），UTC 是 2027-07-04 的 21:00Z–23:00Z（UTC 星期是周日）。 */
const MON_WINDOW_NZST = {
  start: new Date("2027-07-04T21:00:00.000Z"),
  end: new Date("2027-07-04T23:00:00.000Z"),
};

/** 跨本地日：奥克兰本地周一 22:00 – 周二 02:00（NZDT）。 */
const OVERNIGHT_WINDOW_NZDT = {
  start: new Date("2027-01-04T09:00:00.000Z"),
  end: new Date("2027-01-04T13:00:00.000Z"),
};

function availability(
  overrides: Partial<WorkerAvailability> = {},
): WorkerAvailability {
  return {
    workerId: "worker-1",
    weekly: [{ day: 1, start: "08:00", end: "17:00" }],
    unavailableDates: [],
    ...overrides,
  };
}

describe("windowFitsAvailability", () => {
  it("未设置（undefined）→ true：不限制，即使窗口跨本地日也不看其他条件", () => {
    expect(windowFitsAvailability(undefined, OVERNIGHT_WINDOW_NZDT)).toBe(true);
  });

  it("weekly 为空 → true：空数组与未设置等价，这时也不看不可用日期", () => {
    expect(
      windowFitsAvailability(
        availability({
          weekly: [],
          unavailableDates: ["2027-01-04"],
        }),
        MON_WINDOW_NZDT,
      ),
    ).toBe(true);
  });

  it("设置了但当天星期没有时段 → false（未设置规则的反例）", () => {
    // 窗口是本地周一，时段只写了周日。
    expect(
      windowFitsAvailability(
        availability({ weekly: [{ day: 0, start: "08:00", end: "17:00" }] }),
        MON_WINDOW_NZDT,
      ),
    ).toBe(false);
  });

  it("起止不在同一本地日 → false（#1114 口径）；同一本地日且落在时段内 → true", () => {
    expect(
      windowFitsAvailability(availability(), OVERNIGHT_WINDOW_NZDT),
    ).toBe(false);
    expect(windowFitsAvailability(availability(), MON_WINDOW_NZDT)).toBe(true);
  });

  it("本地日在 unavailableDates 里 → false；只是别的日子不可用不影响当天", () => {
    expect(
      windowFitsAvailability(
        availability({ unavailableDates: ["2027-01-04"] }),
        MON_WINDOW_NZDT,
      ),
    ).toBe(false);
    expect(
      windowFitsAvailability(
        availability({ unavailableDates: ["2027-01-05"] }),
        MON_WINDOW_NZDT,
      ),
    ).toBe(true);
  });

  it("完整落在某段、两端恰好等于时段边界 → true；开始早于边界一分钟 → false", () => {
    const slot = { day: 1, start: "09:00", end: "11:00" };
    expect(
      windowFitsAvailability(availability({ weekly: [slot] }), MON_WINDOW_NZDT),
    ).toBe(true);
    // 本地 08:59（UTC 19:59Z）开始：差一分钟也不算落在时段内。
    expect(
      windowFitsAvailability(
        availability({ weekly: [slot] }),
        {
          start: new Date("2027-01-03T19:59:00.000Z"),
          end: MON_WINDOW_NZDT.end,
        },
      ),
    ).toBe(false);
  });

  it("跨两个相邻时段（8–12、12–17 上的 11–13）→ false；完整落在其中一段 → true", () => {
    const adjacent = [
      { day: 1, start: "08:00", end: "12:00" },
      { day: 1, start: "12:00", end: "17:00" },
    ];
    const spanningWindow = {
      // 本地周一 11:00–13:00（NZDT）。
      start: new Date("2027-01-03T22:00:00.000Z"),
      end: new Date("2027-01-04T00:00:00.000Z"),
    };
    expect(
      windowFitsAvailability(
        availability({ weekly: adjacent }),
        spanningWindow,
      ),
    ).toBe(false);
    expect(windowFitsAvailability(availability({ weekly: adjacent }), MON_WINDOW_NZDT)).toBe(
      true,
    );
  });

  it("NZST（7 月）窗口按本地时分判断：本地周一 09:00–11:00 落在 08:00–17:00（按 UTC 的 21:00–23:00 判就不落）", () => {
    expect(windowFitsAvailability(availability(), MON_WINDOW_NZST)).toBe(true);
  });

  it("NZDT（1 月）窗口按本地星期与时分判断：本地周日不在周一的时段里（按 UTC 星期判会错成周日）", () => {
    // 窗口 UTC 时刻的星期是周日；本地星期是周一。时段只写了周日时，
    // 按本地星期判是 false（口径与 #1114 的 slot 一致）。
    expect(
      windowFitsAvailability(
        availability({ weekly: [{ day: 0, start: "08:00", end: "17:00" }] }),
        MON_WINDOW_NZDT,
      ),
    ).toBe(false);
    // 时段按本地 17:00 截止：本地 17:01（UTC 04:01Z）结束不落在时段内。
    expect(
      windowFitsAvailability(
        availability(),
        {
          start: MON_WINDOW_NZDT.start,
          end: new Date("2027-01-04T04:01:00.000Z"),
        },
      ),
    ).toBe(false);
  });

  it("夏令时切换日按本地墙钟判断：2027-09-26 拨快、2027-04-04 拨慢（周日）", () => {
    // 2027-09-26 本地 01:00 NZST – 04:00 NZDT（实际只过 2 小时）。
    const springForward = {
      start: new Date("2027-09-25T13:00:00.000Z"),
      end: new Date("2027-09-25T15:00:00.000Z"),
    };
    const sunday = (start: string, end: string) =>
      availability({ weekly: [{ day: 0, start, end }] });
    expect(windowFitsAvailability(sunday("01:00", "04:00"), springForward)).toBe(true);
    // 按经过时长（2 小时）算会错判成落在 01:00–03:00 内。
    expect(windowFitsAvailability(sunday("01:00", "03:00"), springForward)).toBe(false);
    // 2027-04-04 本地 02:00 NZDT – 03:00 NZST（实际过 2 小时）。
    const fallBack = {
      start: new Date("2027-04-03T13:00:00.000Z"),
      end: new Date("2027-04-03T15:00:00.000Z"),
    };
    expect(windowFitsAvailability(sunday("02:00", "03:00"), fallBack)).toBe(true);
    expect(windowFitsAvailability(sunday("02:30", "04:00"), fallBack)).toBe(false);
  });
});
