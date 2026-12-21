// isNoMatchResult（#2451）：suggest 响应要不要挂「没有找到」提示。只有上游
// 正常（ok）且一条可用候选都没有时为 true；unavailable 维持现状不提示
//（#2443 的 decided 评论），结构不对按不可信输入一律 false。
import { describe, expect, it } from "vitest";

import { isNoMatchResult } from "./address-no-match";

describe("isNoMatchResult", () => {
  it("ok 且 0 条候选：true", () => {
    expect(isNoMatchResult({ status: "ok", suggestions: [] })).toBe(true);
  });

  it("ok 但条目全是坏的：按 0 条算，true", () => {
    expect(
      isNoMatchResult({
        status: "ok",
        suggestions: [{ id: 42, label: "x" }, { id: "bad-1" }, null, "x"],
      }),
    ).toBe(true);
  });

  it("ok 且有 1 条可用候选：false", () => {
    expect(
      isNoMatchResult({
        status: "ok",
        suggestions: [
          { id: "ok-1", label: "1 Main St, Ponsonby, Auckland 1011" },
          { id: 42, label: "x" },
        ],
      }),
    ).toBe(false);
  });

  it.each([
    { label: "unavailable", value: { status: "unavailable" } },
    { label: "unavailable 且带空 suggestions", value: { status: "unavailable", suggestions: [] } },
    { label: "null", value: null },
    { label: "undefined", value: undefined },
    { label: "字符串", value: "ok" },
    { label: "数组", value: [] },
    { label: "status 大小写不同", value: { status: "OK", suggestions: [] } },
  ])("$label：false（不提示）", ({ value }) => {
    expect(isNoMatchResult(value)).toBe(false);
  });
});
