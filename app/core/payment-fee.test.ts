import { describe, expect, it } from "vitest";
import { serviceFeeFor } from "./category";
import { paymentFeeFor, paymentTotal } from "./payment-fee";

// 初始支付手续费费率（fee-rates.ts DEFAULT_FEE_RATES.paymentFee）。
const RATE = { bps: 270, fixed: 30 };

describe("paymentFeeFor", () => {
  it("rate 为 undefined（旧快照缺 paymentFeeRate 键）返回 0、不追溯（ADR 0033 §5）", () => {
    expect(paymentFeeFor(12_600, undefined)).toBe(0);
  });

  it("初始费率 { bps: 270, fixed: 30 } 下 12600 → 370（340.2 取 340 加 30）", () => {
    expect(paymentFeeFor(12_600, RATE)).toBe(370);
  });

  it("四舍五入边界（x.5）与 serviceFeeFor 一致：500 分 × 270 bps = 13.5 分进位成 14", () => {
    expect(paymentFeeFor(500, RATE)).toBe(44);
    expect(paymentFeeFor(500, RATE)).toBe(serviceFeeFor(500, RATE));
  });

  it("不足半分舍去，与 serviceFeeFor 一致：10 分 × 270 bps = 0.27 分舍成 0，只剩固定额", () => {
    expect(paymentFeeFor(10, RATE)).toBe(30);
    expect(paymentFeeFor(10, RATE)).toBe(serviceFeeFor(10, RATE));
  });

  it("价格为 0 时只收固定额", () => {
    expect(paymentFeeFor(0, RATE)).toBe(30);
  });

  it("非法输入抛错，与 serviceFeeFor 同一套校验（小数、负数价格、负 bps）", () => {
    expect(() => paymentFeeFor(10.5, RATE)).toThrow(/integer/);
    expect(() => paymentFeeFor(-1, RATE)).toThrow(/>= 0/);
    expect(() => paymentFeeFor(12_600, { bps: -270, fixed: 30 })).toThrow(
      /non-negative/,
    );
  });
});

describe("paymentTotal", () => {
  it("三项合计：price + fee + paymentFee", () => {
    expect(paymentTotal({ price: 10_000, fee: 500, paymentFee: 370 })).toBe(
      10_870,
    );
  });

  it("paymentFee 为 0 时等于 price + fee（收费接入前的行为不变）", () => {
    expect(paymentTotal({ price: 10_000, fee: 500, paymentFee: 0 })).toBe(
      10_500,
    );
  });
});
