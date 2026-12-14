// checkCapturedAt × 边界值与共用恶意输入用例集（#409）：有效期间是
// Grab 时刻到提交时刻、前后各容差 10 分钟（#20 人工决定 Q2）。拍摄时间
// 是照片元数据、同样算隐私（#49）：本函数只返回三值判断，不产生带值
// 的报错文案。
import { describe, expect, it } from "vitest";

import {
  CAPTURE_TOLERANCE_MS,
  checkCapturedAt,
} from "./photo-capture-time";
import {
  allMaliciousStrings,
  nonStrings,
} from "../test/malicious-inputs";

/** Grab 时刻；提交时刻由各用例在有效期间内取。 */
const GRABBED_AT = new Date("2026-12-09T08:00:00.000Z");
const NOW = new Date("2026-12-09T09:00:00.000Z");

describe("checkCapturedAt 边界", () => {
  it.each([
    {
      label: "正好 Grab 前 10 分钟（下界）",
      value: new Date(GRABBED_AT.getTime() - CAPTURE_TOLERANCE_MS),
      expected: "ok",
    },
    {
      label: "比下界早 1ms",
      value: new Date(GRABBED_AT.getTime() - CAPTURE_TOLERANCE_MS - 1),
      expected: "outOfWindow",
    },
    {
      label: "Grab 时刻",
      value: GRABBED_AT,
      expected: "ok",
    },
    {
      label: "提交时刻",
      value: NOW,
      expected: "ok",
    },
    {
      label: "正好提交后 10 分钟（上界）",
      value: new Date(NOW.getTime() + CAPTURE_TOLERANCE_MS),
      expected: "ok",
    },
    {
      label: "比上界晚 1ms",
      value: new Date(NOW.getTime() + CAPTURE_TOLERANCE_MS + 1),
      expected: "outOfWindow",
    },
    {
      label: "undefined（签到 / 完工的调用方按 capturedAtMissing 拒，#667）",
      value: undefined,
      expected: "missing",
    },
    {
      label: "Invalid Date",
      value: new Date(Number.NaN),
      expected: "outOfWindow",
    },
    {
      label: "比下界早很多（返工重交也只看下界，不用 Job 的 Time Window）",
      value: new Date("2026-12-01T08:00:00.000Z"),
      expected: "outOfWindow",
    },
  ])("$label：$expected", ({ value, expected }) => {
    expect(checkCapturedAt(value, { grabbedAt: GRABBED_AT, now: NOW })).toBe(
      expected,
    );
  });

  it("容差常量是 10 分钟", () => {
    expect(CAPTURE_TOLERANCE_MS).toBe(10 * 60 * 1000);
  });
});

describe("checkCapturedAt × 恶意输入用例集", () => {
  // 拍摄时间必须是合法 Date：字符串时间戳、数组、近形字符都算
  // outOfWindow，由命令整单拒绝。
  it.each(allMaliciousStrings)("$label：outOfWindow", ({ value }) => {
    expect(checkCapturedAt(value, { grabbedAt: GRABBED_AT, now: NOW })).toBe(
      "outOfWindow",
    );
  });

  it.each(nonStrings)(
    "非 Date 的 $label：undefined 是 missing、其余 outOfWindow",
    ({ value }) => {
      expect(
        checkCapturedAt(value, { grabbedAt: GRABBED_AT, now: NOW }),
      ).toBe(value === undefined ? "missing" : "outOfWindow");
    },
  );
});
