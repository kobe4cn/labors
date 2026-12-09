// normalizeJobAddress × 共用恶意输入用例集（#163）：每个类别一个 it.each，
// 断言「校验失败（街道 / Suburb / 城市是自由文本，斜杠、@、非 ASCII
// 原样放行）」。地址是隐私数据（#40 人的决定），报错文案不带输入值。
import { describe, expect, it } from "vitest";

import { normalizeJobAddress } from "./job-address";
import {
  controlChars,
  emptyAndLong,
  nonAsciiLookalikes,
  nonStrings,
  protocolAndAt,
  slashBackslash,
} from "../test/malicious-inputs";

/** 四个字段都合法的地址，只覆盖要测的那个字段。 */
function validAddress(overrides: Record<string, unknown>) {
  return {
    street: "2/15 Queen St",
    suburb: "Ōtāhuhu",
    city: "Auckland",
    postcode: "1062",
    ...overrides,
  };
}

describe("normalizeJobAddress × 恶意输入用例集：邮编", () => {
  // 邮编不是恰好 4 位 ASCII 数字就拒绝：全角数字等非 ASCII 近形字符、
  // 斜杠、协议和 @ 形态、控制字符、空串 / 超长全部非法。
  it.each([
    ...controlChars,
    ...slashBackslash,
    ...protocolAndAt,
    ...nonAsciiLookalikes,
    ...emptyAndLong,
  ])("$label：拒绝", ({ value }) => {
    expect(() => normalizeJobAddress(validAddress({ postcode: value }))).toThrow();
  });

  it.each(nonStrings)("$label：拒绝，不抛 TypeError", ({ value }) => {
    expect(() => normalizeJobAddress(validAddress({ postcode: value }))).toThrow();
  });

  // 位数边界（#191，#163 验收发现）：必须恰好 4 位——5 位、6 位、3 位、
  // 夹字母、夹空格都拒绝；先 trim 再校验，所以前后空白不算位数。
  it.each([
    { label: "5 位数字", value: "12345" },
    { label: "6 位数字", value: "123456" },
    { label: "3 位数字", value: "123" },
    { label: "4 位中夹字母", value: "12a4" },
    { label: "4 位中夹空格", value: "10 62" },
  ])("位数边界 $label：拒绝", ({ value }) => {
    expect(() => normalizeJobAddress(validAddress({ postcode: value }))).toThrow(
      /address\.postcode/,
    );
  });

  it.each([
    { label: "恰好 4 位", value: "1062" },
    { label: "前后空白", value: " 1062 " },
    { label: "前后 tab 和换行", value: "\t1062\n" },
  ])("位数边界 $label：接受，trim 后是 1062", ({ value }) => {
    expect(normalizeJobAddress(validAddress({ postcode: value })).postcode).toBe(
      "1062",
    );
  });
});

describe.each(["street", "suburb", "city"] as const)(
  "normalizeJobAddress × 恶意输入用例集：%s（自由文本）",
  (field) => {
    it.each([...controlChars, ...emptyAndLong, ...nonStrings])(
      "$label：拒绝",
      ({ value }) => {
        expect(() => normalizeJobAddress(validAddress({ [field]: value }))).toThrow();
      },
    );

    // 街道 / Suburb / 城市是自由文本：斜杠（2/15 Queen St）、反斜杠、@、
    // 非 ASCII（毛利语长音 Ōtāhuhu）trim 后原样保存。
    it.each([...slashBackslash, ...protocolAndAt, ...nonAsciiLookalikes])(
      "$label：trim 后原样保存",
      ({ value }) => {
        const address = normalizeJobAddress(validAddress({ [field]: value }));
        expect(address[field]).toBe(value.trim());
      },
    );
  },
);

describe("normalizeJobAddress 的其余约定", () => {
  it("合法地址四字段 trim 后返回", () => {
    expect(
      normalizeJobAddress({
        street: "  2/15 Queen St  ",
        suburb: "Ōtāhuhu",
        city: "Auckland",
        postcode: " 1062 ",
      }),
    ).toEqual({
      street: "2/15 Queen St",
      suburb: "Ōtāhuhu",
      city: "Auckland",
      postcode: "1062",
    });
  });

  it("四个字段缺一部分（都给或都不给）时拒绝", () => {
    expect(() =>
      normalizeJobAddress({ street: "2/15 Queen St", suburb: "Ōtāhuhu", city: "Auckland" }),
    ).toThrow(/address\.postcode/);
    expect(() => normalizeJobAddress({})).toThrow(/address\.street/);
  });

  it.each(nonStrings)("整体 $label：拒绝，不抛 TypeError", ({ value }) => {
    expect(() => normalizeJobAddress(value)).toThrow(/address/);
  });

  it("恰好 200 字符放行，201 拒绝（边界）", () => {
    expect(() =>
      normalizeJobAddress(validAddress({ street: "a".repeat(200) })),
    ).not.toThrow();
    expect(() =>
      normalizeJobAddress(validAddress({ street: "a".repeat(201) })),
    ).toThrow(/at most 200/);
  });

  it("报错文案只写字段名和问题，不含输入的地址内容", () => {
    const cases = [
      { street: "SECRET-street\u0000" },
      { street: "SECRET-street" + "x".repeat(300) },
      { suburb: "   " },
      { city: 42 },
      { postcode: "SECRETCODE" },
      { postcode: "１０６２" },
    ];
    for (const overrides of cases) {
      let message = "";
      try {
        normalizeJobAddress(validAddress(overrides));
      } catch (error) {
        message = error instanceof Error ? error.message : String(error);
      }
      expect(message).not.toBe("");
      expect(message).not.toMatch(/SECRET/i);
      expect(message).not.toContain("Queen");
      expect(message).not.toContain("Ōtāhuhu");
      expect(message).not.toContain("1062");
    }
  });
});
