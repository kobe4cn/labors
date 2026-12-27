// jobFitsWorkerSchedule 的纯函数单测（#3115 验收标准）：每条验收用例
// 一个 it，可工作时间与进行中时间窗两个条件各有一正一反。Time Window
// 用 NZDT（2027-01，UTC+13）日期构造：本地周一 2027-01-04 的 09:00 是
// UTC 2027-01-03 的 20:00（写法照 worker-availability.test.ts——按 UTC
// 判星期或时分都会错，正好抓住换算改坏）。
import { describe, expect, it } from "vitest";

import type { TimeWindow, WorkerAvailability } from "../core/ports";
import { jobFitsWorkerSchedule } from "./available-jobs";

/** 本地周一 09:00–11:00（NZDT）：UTC 2027-01-03T20:00Z–22:00Z。 */
const MON_WINDOW: TimeWindow = {
  start: new Date("2027-01-03T20:00:00.000Z"),
  end: new Date("2027-01-03T22:00:00.000Z"),
};

/** 本地周一 10:00–12:00：与 MON_WINDOW 重叠（10:00 < 11:00）。 */
const OVERLAPPING_NZDT: TimeWindow = {
  start: new Date("2027-01-03T21:00:00.000Z"),
  end: new Date("2027-01-03T23:00:00.000Z"),
};

/** 本地周一 11:00–13:00：与 MON_WINDOW 首尾相接（11:00 == 11:00）。 */
const TOUCHING_NZDT: TimeWindow = {
  start: new Date("2027-01-03T22:00:00.000Z"),
  end: new Date("2027-01-04T00:00:00.000Z"),
};

/** 本地周一 08:00–09:00 的进行中单：收尾时刻即 MON_WINDOW 开始，不重叠。 */
const DISJOINT_NZDT: TimeWindow = {
  start: new Date("2027-01-03T19:00:00.000Z"),
  end: new Date("2027-01-03T20:00:00.000Z"),
};

function availability(
  overrides: Partial<WorkerAvailability> = {},
): WorkerAvailability {
  return {
    workerId: "worker-1",
    // 本地周一 08:00–17:00：MON_WINDOW（09:00–11:00）完整落在里面。
    weekly: [{ day: 1, start: "08:00", end: "17:00" }],
    unavailableDates: [],
    ...overrides,
  };
}

describe("jobFitsWorkerSchedule", () => {
  it("未设置可工作时间 + 无进行中单 → true（不限制）；有重叠的进行中单仍 false", () => {
    expect(jobFitsWorkerSchedule(MON_WINDOW, undefined, [])).toBe(true);
    // weekly 为空与未设置等价（windowFitsAvailability 的口径）。
    expect(
      jobFitsWorkerSchedule(
        MON_WINDOW,
        { workerId: "worker-1", weekly: [], unavailableDates: [] },
        [],
      ),
    ).toBe(true);
    // 未设置可工作时间也躲不过重叠检查。
    expect(jobFitsWorkerSchedule(MON_WINDOW, undefined, [OVERLAPPING_NZDT])).toBe(
      false,
    );
  });

  it("落在可工作时段内但与进行中单重叠 → false；换成不相交的进行中单 → true", () => {
    expect(
      jobFitsWorkerSchedule(MON_WINDOW, availability(), [OVERLAPPING_NZDT]),
    ).toBe(false);
    // 一正一反：同一时段换成不相交的进行中单 → true。
    expect(
      jobFitsWorkerSchedule(MON_WINDOW, availability(), [DISJOINT_NZDT]),
    ).toBe(true);
  });

  it("与进行中单首尾相接 → true（半开区间，首尾相接不算重叠）", () => {
    expect(
      jobFitsWorkerSchedule(MON_WINDOW, availability(), [TOUCHING_NZDT]),
    ).toBe(true);
  });

  it("落在不可用日期（本地日在 unavailableDates 里）→ false；别的日子不可用不影响", () => {
    expect(
      jobFitsWorkerSchedule(
        MON_WINDOW,
        availability({ unavailableDates: ["2027-01-04"] }),
        [],
      ),
    ).toBe(false);
    // 一正一反：只是下周一不可用，不影响本周一。
    expect(
      jobFitsWorkerSchedule(
        MON_WINDOW,
        availability({ unavailableDates: ["2027-01-11"] }),
        [],
      ),
    ).toBe(true);
  });
});
