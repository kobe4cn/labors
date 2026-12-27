// Category 费率修改记录的差异计算（#3053，ADR 0033）：Category 保存前
// 后按归一化费率配置比差异，产出只追加记录表的行输入。
import { describe, expect, it } from "vitest";

import { diffCategoryFees } from "./category-fee-changes";
import type { Category } from "./ports";

// 契约测试同款基础 Category（prestige 用例，app/core/repository-contract.ts）：
// 自定义费率 300bps / 0，支付手续费跟随全局。
function baseCategory(overrides: Partial<Category> = {}): Category {
  return {
    id: "test-cat",
    sortOrder: 904,
    callOutFee: 4_000,
    minPhotos: 2,
    warrantyDays: 7,
    serviceFeeRate: { bps: 300, fixed: 0 },
    evidenceType: "before-after",
    active: true,
    ...overrides,
  };
}

describe("diffCategoryFees", () => {
  it("平台服务费 跟随全局 → 自定义：出一行 service_fee，old 无费率键、new 带 bps/fixed", () => {
    const before = baseCategory({ feeFollowsGlobal: true });
    const after = baseCategory({ serviceFeeRate: { bps: 120, fixed: 40 } });
    expect(diffCategoryFees(before, after, "operator-1")).toEqual([
      {
        categoryId: "test-cat",
        field: "service_fee",
        oldValue: { mode: "global" },
        newValue: { mode: "custom", bps: 120, fixed: 40 },
        operatorId: "operator-1",
      },
    ]);
  });

  it("平台服务费 自定义 → 跟随全局：出一行 service_fee，方向与上面相反", () => {
    const before = baseCategory({ serviceFeeRate: { bps: 120, fixed: 40 } });
    const after = baseCategory({ feeFollowsGlobal: true });
    expect(diffCategoryFees(before, after, "operator-1")).toEqual([
      {
        categoryId: "test-cat",
        field: "service_fee",
        oldValue: { mode: "custom", bps: 120, fixed: 40 },
        newValue: { mode: "global" },
        operatorId: "operator-1",
      },
    ]);
  });

  it("平台服务费都在自定义、只改固定额（百分比不变）：出一行 service_fee", () => {
    const before = baseCategory({ serviceFeeRate: { bps: 120, fixed: 40 } });
    const after = baseCategory({ serviceFeeRate: { bps: 120, fixed: 100 } });
    expect(diffCategoryFees(before, after, "operator-2")).toEqual([
      {
        categoryId: "test-cat",
        field: "service_fee",
        oldValue: { mode: "custom", bps: 120, fixed: 40 },
        newValue: { mode: "custom", bps: 120, fixed: 100 },
        operatorId: "operator-2",
      },
    ]);
  });

  it("平台服务费都在跟随全局、残留的 serviceFeeRate 数值变了：不算变更，返回空数组", () => {
    // 代拍板（见 issue #3053 评论）：global 模式下该数值不生效，记录的
    // 值形状里也表达不出这个变化。
    const before = baseCategory({
      feeFollowsGlobal: true,
      serviceFeeRate: { bps: 120, fixed: 40 },
    });
    const after = baseCategory({
      feeFollowsGlobal: true,
      serviceFeeRate: { bps: 999, fixed: 999 },
    });
    expect(diffCategoryFees(before, after, "operator-1")).toEqual([]);
  });

  it("feeFollowsGlobal 为 false 与没有键视为同一状态（custom）：数值不变时不出行", () => {
    const before = baseCategory();
    const after = baseCategory({ feeFollowsGlobal: false });
    expect(diffCategoryFees(before, after, "operator-1")).toEqual([]);
  });

  it("支付手续费 global → custom：出一行 payment_fee，new 带 bps/fixed", () => {
    const before = baseCategory();
    const after = baseCategory({
      paymentFeeMode: "custom",
      paymentFeeRate: { bps: 120, fixed: 40 },
    });
    expect(diffCategoryFees(before, after, "operator-1")).toEqual([
      {
        categoryId: "test-cat",
        field: "payment_fee",
        oldValue: { mode: "global" },
        newValue: { mode: "custom", bps: 120, fixed: 40 },
        operatorId: "operator-1",
      },
    ]);
  });

  it("支付手续费 custom → off：出一行 payment_fee，off 不带费率键", () => {
    const before = baseCategory({
      paymentFeeMode: "custom",
      paymentFeeRate: { bps: 120, fixed: 40 },
    });
    const after = baseCategory({ paymentFeeMode: "off" });
    expect(diffCategoryFees(before, after, "operator-1")).toEqual([
      {
        categoryId: "test-cat",
        field: "payment_fee",
        oldValue: { mode: "custom", bps: 120, fixed: 40 },
        newValue: { mode: "off" },
        operatorId: "operator-1",
      },
    ]);
  });

  it("支付手续费 off → global：出一行 payment_fee", () => {
    const before = baseCategory({ paymentFeeMode: "off" });
    const after = baseCategory();
    expect(diffCategoryFees(before, after, "operator-1")).toEqual([
      {
        categoryId: "test-cat",
        field: "payment_fee",
        oldValue: { mode: "off" },
        newValue: { mode: "global" },
        operatorId: "operator-1",
      },
    ]);
  });

  it("支付手续费都在 custom、只改百分比（固定额不变）：出一行 payment_fee", () => {
    const before = baseCategory({
      paymentFeeMode: "custom",
      paymentFeeRate: { bps: 120, fixed: 40 },
    });
    const after = baseCategory({
      paymentFeeMode: "custom",
      paymentFeeRate: { bps: 270, fixed: 40 },
    });
    expect(diffCategoryFees(before, after, "operator-3")).toEqual([
      {
        categoryId: "test-cat",
        field: "payment_fee",
        oldValue: { mode: "custom", bps: 120, fixed: 40 },
        newValue: { mode: "custom", bps: 270, fixed: 40 },
        operatorId: "operator-3",
      },
    ]);
  });

  it("支付手续费都在 custom、都没带 paymentFeeRate：按 {bps:0, fixed:0} 归一化，不算变更", () => {
    // 与存储一致（PG 把两列费率写成 0、fake 归一成同一形状，见
    // categoryValues / copyCategory）。
    const before = baseCategory({ paymentFeeMode: "custom" });
    const after = baseCategory({ paymentFeeMode: "custom" });
    expect(diffCategoryFees(before, after, "operator-1")).toEqual([]);
  });

  it("支付手续费一边 custom 带费率、一边 custom 没带：按 0/0 与传入值比，出行", () => {
    const before = baseCategory({ paymentFeeMode: "custom" });
    const after = baseCategory({
      paymentFeeMode: "custom",
      paymentFeeRate: { bps: 120, fixed: 40 },
    });
    expect(diffCategoryFees(before, after, "operator-1")).toEqual([
      {
        categoryId: "test-cat",
        field: "payment_fee",
        oldValue: { mode: "custom", bps: 0, fixed: 0 },
        newValue: { mode: "custom", bps: 120, fixed: 40 },
        operatorId: "operator-1",
      },
    ]);
  });

  it("两项费率都不变：返回空数组", () => {
    const before = baseCategory({
      feeFollowsGlobal: true,
      paymentFeeMode: "custom",
      paymentFeeRate: { bps: 120, fixed: 40 },
    });
    const after = baseCategory({
      feeFollowsGlobal: true,
      paymentFeeMode: "custom",
      paymentFeeRate: { bps: 120, fixed: 40 },
    });
    expect(diffCategoryFees(before, after, "operator-1")).toEqual([]);
  });

  it("只改名称等非费率字段：返回空数组", () => {
    const before = baseCategory({ names: { en: "Old", "zh-CN": "旧" } });
    const after = baseCategory({
      names: { en: "New", "zh-CN": "新" },
      sortOrder: 905,
      callOutFee: 5_000,
      warrantyDays: 14,
      active: false,
    });
    expect(diffCategoryFees(before, after, "operator-1")).toEqual([]);
  });

  it("两项同时变：service_fee 在前、payment_fee 在后", () => {
    const before = baseCategory();
    const after = baseCategory({
      feeFollowsGlobal: true,
      paymentFeeMode: "off",
    });
    expect(diffCategoryFees(before, after, "operator-1")).toEqual([
      {
        categoryId: "test-cat",
        field: "service_fee",
        oldValue: { mode: "custom", bps: 300, fixed: 0 },
        newValue: { mode: "global" },
        operatorId: "operator-1",
      },
      {
        categoryId: "test-cat",
        field: "payment_fee",
        oldValue: { mode: "global" },
        newValue: { mode: "off" },
        operatorId: "operator-1",
      },
    ]);
  });
});
