// parseExpectedPriceCents（#855）对共用恶意输入用例集的接线验证：每个
// 类别一个 it.each，断言一律返回 null（不抛错、不放行）。抢单表单回传的
// expectedPrice 是页面 hidden input 的值，但路由 action 不能信请求体，
// 整套类别都得挡。
import { describe, expect, it } from "vitest";

import { parseExpectedPriceCents } from "./expected-price";
import {
  controlChars,
  emptyAndLong,
  fullWidthDigits,
  nonAsciiLookalikes,
  nonStrings,
  protocolAndAt,
  slashBackslash,
} from "../test/malicious-inputs";

describe("parseExpectedPriceCents × 恶意输入用例集", () => {
  it.each(controlChars)("$label：返回 null", ({ value }) => {
    expect(parseExpectedPriceCents(value)).toBeNull();
  });

  it.each(slashBackslash)("$label：返回 null", ({ value }) => {
    expect(parseExpectedPriceCents(value)).toBeNull();
  });

  it.each(protocolAndAt)("$label：返回 null", ({ value }) => {
    expect(parseExpectedPriceCents(value)).toBeNull();
  });

  it.each(nonAsciiLookalikes)("$label：返回 null", ({ value }) => {
    expect(parseExpectedPriceCents(value)).toBeNull();
  });

  it.each(emptyAndLong)("$label：返回 null", ({ value }) => {
    expect(parseExpectedPriceCents(value)).toBeNull();
  });

  it.each(nonStrings)("$label：返回 null", ({ value }) => {
    expect(parseExpectedPriceCents(value)).toBeNull();
  });

  it.each(fullWidthDigits)("$label：返回 null", ({ value }) => {
    expect(parseExpectedPriceCents(value)).toBeNull();
  });

  it("File 对象（nonStrings 里没有）：返回 null", () => {
    expect(
      parseExpectedPriceCents(new File(["12000"], "evil.txt")),
    ).toBeNull();
  });
});

describe("parseExpectedPriceCents：数字形态", () => {
  it.each([
    { label: "负数 -1", value: "-1" },
    { label: "小数 120.00", value: "120.00" },
    { label: "前导 + +12000", value: "+12000" },
    { label: "科学计数法 1e4", value: "1e4" },
    { label: "十六进制 0x10", value: "0x10" },
    { label: "超出安全整数 9007199254740993（2^53+1）", value: "9007199254740993" },
    { label: "前导零 012000", value: "012000" },
    { label: "超过单张上限 100000001", value: "100000001" },
    { label: "前后空白  12000", value: " 12000 " },
  ])("$label：返回 null", ({ value }) => {
    expect(parseExpectedPriceCents(value)).toBeNull();
  });

  it.each([
    { label: "12000", value: "12000", expected: 12000 },
    { label: "0", value: "0", expected: 0 },
    { label: "单张上限 100000000", value: "100000000", expected: 100000000 },
  ])("合法值 $label：返回 $expected", ({ value, expected }) => {
    expect(parseExpectedPriceCents(value)).toBe(expected);
  });
});
