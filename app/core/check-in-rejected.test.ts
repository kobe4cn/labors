// CheckInTooEarlyError / checkInOpensAt（#1615）：签到过早被拒的共用
// 规则。守卫必须挡住三类输入：真实例（instanceof）、resetModules 后同
// name 的实例（兜底）、以及绝不误判的无关错误与非 Error 值；opensAt 是
// Time Window 开始减去共用常量，Core 与页面 loader 共用这一个口径。
import { describe, expect, it } from "vitest";

import {
  CHECK_IN_OPENS_BEFORE_START_MS,
  CheckInTooEarlyError,
  checkInOpensAt,
  isCheckInTooEarlyError,
} from "./check-in-rejected";
import type { TimeWindow } from "./ports";

const TIME_WINDOW: TimeWindow = {
  start: new Date("2026-12-09T08:00:00.000Z"),
  end: new Date("2026-12-09T12:00:00.000Z"),
};

describe("CHECK_IN_OPENS_BEFORE_START_MS", () => {
  it("是 1 小时", () => {
    expect(CHECK_IN_OPENS_BEFORE_START_MS).toBe(60 * 60 * 1000);
  });
});

describe("checkInOpensAt", () => {
  it("等于 Time Window 开始前 1 小时", () => {
    expect(checkInOpensAt(TIME_WINDOW).toISOString()).toBe(
      "2026-12-09T07:00:00.000Z",
    );
  });

  it("不改动传入的 Time Window", () => {
    const timeWindow = { ...TIME_WINDOW };
    checkInOpensAt(timeWindow);
    expect(timeWindow.start.toISOString()).toBe(
      TIME_WINDOW.start.toISOString(),
    );
    expect(timeWindow.end.toISOString()).toBe(TIME_WINDOW.end.toISOString());
  });

  it("被别处引用时与常量保持同一口径（start − 常量）", () => {
    expect(
      checkInOpensAt({
        start: new Date(TIME_WINDOW.start.getTime() + CHECK_IN_OPENS_BEFORE_START_MS),
        end: TIME_WINDOW.end,
      }).toISOString(),
    ).toBe("2026-12-09T08:00:00.000Z");
  });
});

describe("CheckInTooEarlyError", () => {
  it("带 opensAt 与固定 name", () => {
    const error = new CheckInTooEarlyError(TIME_WINDOW.start);
    expect(error.opensAt.toISOString()).toBe("2026-12-09T08:00:00.000Z");
    expect(error.name).toBe("CheckInTooEarlyError");
    // 错误文案只带可签到时间，不拼定位、拍摄时间等提交值。
    expect(error.message).toBe("check-in opens at 2026-12-09T08:00:00.000Z");
  });
});

describe("isCheckInTooEarlyError：instanceof 失效时按 name 兜底", () => {
  it("真实例", () => {
    expect(isCheckInTooEarlyError(new CheckInTooEarlyError(TIME_WINDOW.start))).toBe(true);
  });

  it("同 name 的普通 Error（vi.resetModules 后跨模块实例的场景）", () => {
    const error = new Error("check-in opens at 2026-12-09T07:00:00.000Z");
    error.name = "CheckInTooEarlyError";
    expect(isCheckInTooEarlyError(error)).toBe(true);
  });

  it.each([
    ["无关错误", new Error("boom")],
    ["同名前缀的其他错误类", named("CheckInTooEarlyErrorTypo")],
    ["非 Error 字符串", "CheckInTooEarlyError"],
    ["数字", 42],
    ["null", null],
    ["undefined", undefined],
    ["空对象", {}],
  ])("%s：不是签到过早", (_label, error) => {
    expect(isCheckInTooEarlyError(error)).toBe(false);
  });
});

/** 造一个带指定 name 的普通 Error（错误文案无关紧要）。 */
function named(name: string): Error {
  const error = new Error("unrelated");
  error.name = name;
  return error;
}
