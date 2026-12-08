import { describe, expect, it } from "vitest";

import { formatNzd, parseNzdToCents } from "./money";

describe("formatNzd", () => {
  it("en 用 en-NZ 货币格式展示分", () => {
    expect(formatNzd(12000, "en")).toContain("120.00");
  });

  it("zh-CN 同样按分展示", () => {
    expect(formatNzd(12050, "zh-CN")).toContain("120.50");
  });

  it("带货币符号（en-NZ 本地符号是 $）", () => {
    expect(formatNzd(9900, "en")).toBe("$99.00");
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
});
