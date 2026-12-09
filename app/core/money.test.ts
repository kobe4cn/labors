// 金额工具的契约（#168 打回 1）：「整数 cents」的整数必须是安全整数——
// 超出 ±(2^53-1) 的数值在双精度浮点里已经不能精确表示，照常入库会静默
// 写错金额（90071992547409.93 元入库成 9007199254740992 分）。
import { describe, expect, it } from "vitest";

import { assertCents, MAX_JOB_PRICE_CENTS } from "./money";

describe("assertCents：合法金额", () => {
  it.each([0, 1, 15_000, MAX_JOB_PRICE_CENTS])(
    "%i 是非负安全整数，原样返回",
    (n) => {
      expect(assertCents(n)).toBe(n);
    },
  );
});

describe("assertCents：拒绝脏金额", () => {
  // 2^53 与 1234567890123456800 都是「整数」：Number.isInteger 会放行，
  // 只有 isSafeInteger 挡得住（超长价格串实际换算出来的就是这类值）。
  it.each([
    { label: "小数 150.5", n: 150.5 },
    { label: "2^53（整数但超出安全范围）", n: 2 ** 53 },
    { label: "1234567890123456800（超长价格串换算出的值）", n: 1234567890123456800 },
    { label: "Infinity", n: Number.POSITIVE_INFINITY },
    { label: "NaN", n: Number.NaN },
    { label: "负数 -1", n: -1 },
  ])("$label 抛错", ({ n }) => {
    expect(() => assertCents(n)).toThrow();
  });

  it("报错文案写明 safe integer，能和小数、负数区分开", () => {
    expect(() => assertCents(2 ** 53)).toThrow(/safe integer/);
    expect(() => assertCents(-1)).toThrow(/>= 0/);
  });
});

describe("单张 Job 价格上限（#168 打回 1）", () => {
  it("上限是 NZ$1,000,000（100_000_000 分），含边界值本身", () => {
    expect(MAX_JOB_PRICE_CENTS).toBe(100_000_000);
  });

  it("上限自身是安全整数，能精确入库、按费率拆分", () => {
    expect(Number.isSafeInteger(MAX_JOB_PRICE_CENTS)).toBe(true);
  });
});