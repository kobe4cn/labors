import { describe, expect, it } from "vitest";

import {
  controlChars,
  emptyAndLong,
  fullWidthDigits,
  nonAsciiLookalikes,
  nonStrings,
  protocolAndAt,
  slashBackslash,
} from "../test/malicious-inputs";
import {
  MAX_PAYMENT_LIMIT_CENTS,
  parsePaymentLimitCents,
} from "./payment-limit";

/**
 * parsePaymentLimitCents（#865，ADR 0010）× 恶意输入用例集：上限来自
 * 将来组织管理页的表单值，一律按不可信处理。只接受字符串形态的正
 * 整数（1..MAX_PAYMENT_LIMIT_CENTS），其余类型与形状一律 undefined
 * （命令层转 400，不写库）。
 */
describe("parsePaymentLimitCents × 恶意输入用例集", () => {
  it.each(controlChars)("$label：一律返回 undefined", ({ value }) => {
    expect(parsePaymentLimitCents(value)).toBeUndefined();
  });

  it.each(slashBackslash)("$label：一律返回 undefined", ({ value }) => {
    expect(parsePaymentLimitCents(value)).toBeUndefined();
  });

  it.each(protocolAndAt)("$label：一律返回 undefined", ({ value }) => {
    expect(parsePaymentLimitCents(value)).toBeUndefined();
  });

  it.each(nonAsciiLookalikes)("$label：一律返回 undefined", ({ value }) => {
    expect(parsePaymentLimitCents(value)).toBeUndefined();
  });

  // 全角数字不在 allMaliciousStrings 里（地址等自由文本合法放行），
  // 数字串字段单独 import（同 NZBN / GST 号的用法）。
  it.each(fullWidthDigits)("$label：一律返回 undefined", ({ value }) => {
    expect(parsePaymentLimitCents(value)).toBeUndefined();
  });

  it.each(emptyAndLong)("$label：一律返回 undefined", ({ value }) => {
    expect(parsePaymentLimitCents(value)).toBeUndefined();
  });

  // 只接受字符串（2026-12-12 的决定）：表单值本来就是字符串，
  // nonStrings 里的 42 一类 number 也一并拒绝。
  it.each(nonStrings)("$label：一律返回 undefined，不抛 TypeError", ({
    value,
  }) => {
    expect(parsePaymentLimitCents(value)).toBeUndefined();
  });
});

describe("parsePaymentLimitCents（数值边界，AC2）", () => {
  it.each([
    { label: '"0"（零）', value: "0" },
    { label: "0（number）", value: 0 },
    { label: '"-1"（负数串）', value: "-1" },
    { label: "-1（负数）", value: -1 },
    { label: '"1.5"（小数串）', value: "1.5" },
    { label: "1.5（小数）", value: 1.5 },
    { label: '"1e3"（指数写法）', value: "1e3" },
    { label: '"0100"（前导零）', value: "0100" },
    { label: '" 100"（首尾空白）', value: " 100" },
    { label: "超上限 String(MAX + 1)", value: String(MAX_PAYMENT_LIMIT_CENTS + 1) },
    { label: "13 位数字串（超长）", value: "1000000000000" },
    { label: "NaN", value: Number.NaN },
    { label: "Infinity", value: Number.POSITIVE_INFINITY },
  ])("$label：拒绝（undefined）", ({ value }) => {
    expect(parsePaymentLimitCents(value)).toBeUndefined();
  });

  it("放行 1 和 MAX_PAYMENT_LIMIT_CENTS（闭区间两端），返回 number", () => {
    expect(parsePaymentLimitCents("1")).toBe(1);
    expect(parsePaymentLimitCents(String(MAX_PAYMENT_LIMIT_CENTS))).toBe(
      MAX_PAYMENT_LIMIT_CENTS,
    );
    expect(MAX_PAYMENT_LIMIT_CENTS).toBe(200_000_000);
  });
});