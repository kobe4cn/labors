import { describe, expect, it } from "vitest";

import { IN_PROGRESS_STATUSES, windowsOverlap } from "./grab-limits";

describe("windowsOverlap（半开区间 [start, end)）", () => {
  const windowOf = (start: string, end: string) => ({
    start: new Date(start),
    end: new Date(end),
  });

  it("部分重叠：后一张的 start 落在前一张区间内", () => {
    expect(
      windowsOverlap(
        windowOf("2026-12-09T08:00:00.000Z", "2026-12-09T12:00:00.000Z"),
        windowOf("2026-12-09T11:00:00.000Z", "2026-12-09T14:00:00.000Z"),
      ),
    ).toBe(true);
  });

  it("反向部分重叠：前一张的 start 落在后一张区间内（参数顺序无关）", () => {
    expect(
      windowsOverlap(
        windowOf("2026-12-09T11:00:00.000Z", "2026-12-09T14:00:00.000Z"),
        windowOf("2026-12-09T08:00:00.000Z", "2026-12-09T12:00:00.000Z"),
      ),
    ).toBe(true);
  });

  it("完全相同的区间重叠", () => {
    expect(
      windowsOverlap(
        windowOf("2026-12-09T08:00:00.000Z", "2026-12-09T12:00:00.000Z"),
        windowOf("2026-12-09T08:00:00.000Z", "2026-12-09T12:00:00.000Z"),
      ),
    ).toBe(true);
  });

  it("一张完全包含另一张：重叠", () => {
    expect(
      windowsOverlap(
        windowOf("2026-12-09T08:00:00.000Z", "2026-12-09T18:00:00.000Z"),
        windowOf("2026-12-09T10:00:00.000Z", "2026-12-09T11:00:00.000Z"),
      ),
    ).toBe(true);
  });

  it("首尾相接（前一张 end == 后一张 start）不算重叠", () => {
    expect(
      windowsOverlap(
        windowOf("2026-12-09T08:00:00.000Z", "2026-12-09T12:00:00.000Z"),
        windowOf("2026-12-09T12:00:00.000Z", "2026-12-09T14:00:00.000Z"),
      ),
    ).toBe(false);
  });

  it("反向首尾相接（前一张 start == 后一张 end）不算重叠", () => {
    expect(
      windowsOverlap(
        windowOf("2026-12-09T12:00:00.000Z", "2026-12-09T14:00:00.000Z"),
        windowOf("2026-12-09T08:00:00.000Z", "2026-12-09T12:00:00.000Z"),
      ),
    ).toBe(false);
  });

  it("完全分开的两个区间不重叠", () => {
    expect(
      windowsOverlap(
        windowOf("2026-12-09T08:00:00.000Z", "2026-12-09T12:00:00.000Z"),
        windowOf("2026-12-10T08:00:00.000Z", "2026-12-10T12:00:00.000Z"),
      ),
    ).toBe(false);
  });

  it("零长度区间 [s, s) 与任何区间（含相同端点的零长度）都不重叠", () => {
    const point = windowOf("2026-12-09T08:00:00.000Z", "2026-12-09T08:00:00.000Z");
    expect(
      windowsOverlap(
        point,
        windowOf("2026-12-09T07:00:00.000Z", "2026-12-09T09:00:00.000Z"),
      ),
    ).toBe(false);
    expect(windowsOverlap(point, point)).toBe(false);
  });
});

describe("IN_PROGRESS_STATUSES", () => {
  it("只含还占着 Worker 时间段的四个状态：accepted / disputed / withdrawn 不算", () => {
    expect([...IN_PROGRESS_STATUSES].sort()).toEqual([
      "checkedIn",
      "evidenceSubmitted",
      "grabbed",
      "rejected",
    ]);
  });
});
