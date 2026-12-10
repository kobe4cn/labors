// priceGuideHint 的纯函数单测（#395 验收标准 3）：区间展示与偏低百分比的
// 判定（四舍五入到整数）。服务端发布不因价格低于 Price Guide 拒绝，
// 这里只测提示的判定本身。
import { describe, expect, it } from "vitest";

import { priceGuideHint } from "./price-guide";

// NZ$50.00–NZ$100.00（Browser check 用的同一组数）。
const guide = { min: 5000, max: 10000 };

describe("priceGuideHint", () => {
  it("Category 没配 Price Guide：返回 undefined（不显示区间也不提示）", () => {
    expect(priceGuideHint(3000, undefined)).toBeUndefined();
  });

  it("价格等于下限：只有区间、没有偏低提示", () => {
    expect(priceGuideHint(5000, guide)).toEqual({ range: guide });
  });

  it("价格低 1 分（4999 对下限 5000）：偏低提示，百分比四舍五入到 0", () => {
    expect(priceGuideHint(4999, guide)).toEqual({
      range: guide,
      belowByPercent: 0,
    });
  });

  it("价格低于下限 40%（3000 对下限 5000）：belowByPercent = 40", () => {
    expect(priceGuideHint(3000, guide)).toEqual({
      range: guide,
      belowByPercent: 40,
    });
  });

  it("区间内（7500）：只有区间、没有偏低提示", () => {
    expect(priceGuideHint(7500, guide)).toEqual({ range: guide });
  });

  it("价格高于上限（12000）：仍只显示区间，不提示偏高也不提示偏低", () => {
    expect(priceGuideHint(12000, guide)).toEqual({ range: guide });
  });

  it("低于下限的百分比四舍五入到整数（3333 对 5000：33.34% → 33）", () => {
    expect(priceGuideHint(3333, guide)).toEqual({
      range: guide,
      belowByPercent: 33,
    });
  });

  it("四舍五入进位（3750 对 5000：25% 边界不变；4958 对 5000：0.84% → 1）", () => {
    expect(priceGuideHint(3750, guide)).toEqual({
      range: guide,
      belowByPercent: 25,
    });
    expect(priceGuideHint(4958, guide)).toEqual({
      range: guide,
      belowByPercent: 1,
    });
  });
});
