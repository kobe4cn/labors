import { describe, expect, it } from "vitest";

import {
  DEFAULT_NO_SHOW_GRACE_MINUTES,
  MAX_NO_SHOW_GRACE_MINUTES,
  noShowGraceMinutesOf,
} from "./no-show";

describe("noShowGraceMinutesOf", () => {
  it("没有 noShowGraceMinutes 字段的 Category 返回默认 30（读取兜底）", () => {
    expect(noShowGraceMinutesOf({})).toBe(DEFAULT_NO_SHOW_GRACE_MINUTES);
    expect(noShowGraceMinutesOf({ noShowGraceMinutes: undefined })).toBe(30);
  });

  it("有值的返回原值：45 读回 45，边界 0 与上限 240 原样带出", () => {
    expect(noShowGraceMinutesOf({ noShowGraceMinutes: 45 })).toBe(45);
    expect(noShowGraceMinutesOf({ noShowGraceMinutes: 0 })).toBe(0);
    expect(noShowGraceMinutesOf({ noShowGraceMinutes: 240 })).toBe(240);
  });

  it("默认值 30、上限 240（#2544：迁移回填 30，#2545 编辑入口按上限校验）", () => {
    expect(DEFAULT_NO_SHOW_GRACE_MINUTES).toBe(30);
    expect(MAX_NO_SHOW_GRACE_MINUTES).toBe(240);
  });
});
