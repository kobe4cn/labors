// isOperatorPermission（#216）用共用恶意输入用例集（#119）接线验证：
// 每个类别一个 it.each，断言「不在白名单一律 false」，两个合法值放行。
import { describe, expect, it } from "vitest";

import { isOperatorPermission } from "./ports";
import {
  allMaliciousStrings,
  nonStrings,
} from "../test/malicious-inputs";

describe("isOperatorPermission × 恶意输入用例集", () => {
  it.each(allMaliciousStrings)("$label：不在白名单，返回 false", ({ value }) => {
    expect(isOperatorPermission(value)).toBe(false);
  });

  it.each(nonStrings)("$label：非字符串，返回 false", ({ value }) => {
    expect(isOperatorPermission(value)).toBe(false);
  });
});

describe("isOperatorPermission 合法取值", () => {
  it.each(["general", "finance"] as const)("%s 返回 true", (value) => {
    expect(isOperatorPermission(value)).toBe(true);
  });

  it("null / undefined 返回 false", () => {
    expect(isOperatorPermission(null)).toBe(false);
    expect(isOperatorPermission(undefined)).toBe(false);
  });
});
