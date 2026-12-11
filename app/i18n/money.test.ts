import { describe, expect, it } from "vitest";

import { SUPPORTED_LANGS } from "./index";
import { formatNzd, parseNzdToCents } from "./money";

describe("formatNzd", () => {
  it("en 用 en-NZ 货币格式展示分", () => {
    expect(formatNzd(12000, "en")).toContain("120.00");
  });

  it("zh-CN 同样按分展示", () => {
    expect(formatNzd(12050, "zh-CN")).toContain("120.50");
  });

  it("zh-TW 同样按分展示、带千分位", () => {
    expect(formatNzd(12050, "zh-TW")).toBe("NZ$120.50");
    expect(formatNzd(123400, "zh-TW")).toBe("NZ$1,234.00");
  });

  it.each(SUPPORTED_LANGS)("所有语言（%s）统一用 NZ$ 前缀", (lang) => {
    expect(formatNzd(9900, lang)).toBe("NZ$99.00");
  });

  it("千分位与负数", () => {
    expect(formatNzd(123400, "en")).toBe("NZ$1,234.00");
    expect(formatNzd(-500, "en")).toBe("-NZ$5.00");
  });
});

describe("parseNzdToCents", () => {
  it("整数元转成分", () => {
    expect(parseNzdToCents("120")).toBe(12000);
  });

  it("一位小数补齐成两位", () => {
    expect(parseNzdToCents("120.5")).toBe(12050);
  });

  it("两位小数直接转分", () => {
    expect(parseNzdToCents("0.07")).toBe(7);
  });

  it("超过两位小数返回 null", () => {
    expect(parseNzdToCents("1.234")).toBeNull();
  });

  it("负数返回 null", () => {
    expect(parseNzdToCents("-1")).toBeNull();
  });

  it("空串和其他非数字返回 null", () => {
    expect(parseNzdToCents("")).toBeNull();
    expect(parseNzdToCents("abc")).toBeNull();
    expect(parseNzdToCents("12,00")).toBeNull();
  });

  // 换算结果超出安全整数范围时，数值在双精度浮点里已经不精确
  //（9007199254740992 + 1 === 9007199254740992）：不能把丢过精度的
  // 金额返回给调用方入库（#168 打回 1），宁可解析失败。
  it.each([
    { label: "2^53 分那档（90071992547409.93 元，.93 会静默变 .92）", input: "90071992547409.93" },
    { label: "超长整数元（12345678901234567 元）", input: "12345678901234567" },
    { label: "超出 bigint 范围（92233720368547758.07 元）", input: "92233720368547758.07" },
    { label: "400 位数字", input: "9".repeat(400) },
  ])("不精确的巨额输入 $label：返回 null", ({ input }) => {
    expect(parseNzdToCents(input)).toBeNull();
  });

  it("上限 NZ$1,000,000 以内的金额仍精确解析", () => {
    expect(parseNzdToCents("1000000")).toBe(100_000_000);
    expect(parseNzdToCents("1000000.01")).toBe(100_000_001);
  });
});
