// maxReopenEnd / validateReopenEnd 的边界测试（#2705）：延长只能是
// 合法 Date、不早于当前结束时间、不晚于原结束时间 + 12 小时；上限
// 毫秒级比较，刚好等于算通过。

import { describe, expect, it } from "vitest";

import type { Job } from "./ports";
import {
  maxReopenEnd,
  REOPEN_MAX_EXTENSION_HOURS,
  validateReopenEnd,
} from "./no-show-reopen-extension";

const END = new Date("2026-12-09T12:00:00.000Z");
const START = new Date("2026-12-09T08:00:00.000Z");

function jobWith(
  overrides: Partial<Pick<Job, "timeWindow" | "originalTimeWindowEnd">> = {},
): Pick<Job, "timeWindow" | "originalTimeWindowEnd"> {
  return { timeWindow: { start: START, end: END }, ...overrides };
}

describe("REOPEN_MAX_EXTENSION_HOURS", () => {
  it("是 12（#2533 延长上限，页面提示跟着它走）", () => {
    expect(REOPEN_MAX_EXTENSION_HOURS).toBe(12);
  });
});

describe("maxReopenEnd", () => {
  it("没延长过：上限 = timeWindow.end + 12 小时", () => {
    expect(maxReopenEnd(jobWith()).getTime()).toBe(
      new Date("2026-12-10T00:00:00.000Z").getTime(),
    );
  });

  it("延长过：上限按 originalTimeWindowEnd 算，不按已延长的结束时间（多次延长不能越滚越远）", () => {
    const job = jobWith({
      originalTimeWindowEnd: END,
      timeWindow: { start: START, end: new Date("2026-12-09T18:00:00.000Z") },
    });
    expect(maxReopenEnd(job).getTime()).toBe(
      new Date("2026-12-10T00:00:00.000Z").getTime(),
    );
  });
});

describe("validateReopenEnd", () => {
  it("刚好延到 +12 小时：ok（页面的 datetime-local 到分钟，用整分钟测）", () => {
    expect(validateReopenEnd(jobWith(), new Date("2026-12-10T00:00:00.000Z"))).toBe(
      "ok",
    );
  });

  it("比上限晚 1 分钟：tooLate", () => {
    expect(
      validateReopenEnd(jobWith(), new Date("2026-12-10T00:01:00.000Z")),
    ).toBe("tooLate");
  });

  it("比上限晚 1 ms：tooLate（毫秒比较，刚好等于才算通过）", () => {
    expect(
      validateReopenEnd(
        jobWith(),
        new Date(new Date("2026-12-10T00:00:00.000Z").getTime() + 1),
      ),
    ).toBe("tooLate");
  });

  it("延长过之后：刚好等于 originalTimeWindowEnd + 12 小时仍 ok，再晚 1 ms tooLate", () => {
    const job = jobWith({
      originalTimeWindowEnd: END,
      timeWindow: { start: START, end: new Date("2026-12-09T18:00:00.000Z") },
    });
    expect(validateReopenEnd(job, new Date("2026-12-10T00:00:00.000Z"))).toBe(
      "ok",
    );
    expect(
      validateReopenEnd(
        job,
        new Date(new Date("2026-12-10T00:00:00.000Z").getTime() + 1),
      ),
    ).toBe("tooLate");
  });

  it("早于当前结束时间：earlier", () => {
    expect(validateReopenEnd(jobWith(), new Date("2026-12-09T11:59:00.000Z"))).toBe(
      "earlier",
    );
  });

  it("刚好等于当前结束时间（没有延长）：ok——不早于即可，行为与不传 newEnd 一致", () => {
    expect(validateReopenEnd(jobWith(), END)).toBe("ok");
  });

  it("Invalid Date：invalid", () => {
    expect(validateReopenEnd(jobWith(), new Date("not-a-date"))).toBe("invalid");
    expect(validateReopenEnd(jobWith(), new Date(NaN))).toBe("invalid");
  });
});
