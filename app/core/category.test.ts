import { describe, expect, it } from "vitest";

import type { Category, FeeRates } from "./ports";
import {
  DEFAULT_SERVICE_FEE_RATE,
  PRESET_CATEGORIES,
  effectivePaymentFeeRateOf,
  effectiveServiceFeeRateOf,
  serviceFeeFor,
  snapshotOf,
} from "./category";
import { DEFAULT_FEE_RATES } from "./fee-rates";
import { DEFAULT_MIN_PHOTOS } from "./photo-limits";

/**
 * Category 预置与 Service Fee 费率的纯函数（#173）：
 * 参数表与票面一致——质保期 / 证据类型 / Call-out Fee 分档，
 * 没有 Retention 比例（ADR 0004）。
 */

/** 票面的 15 个预置：id 顺序与分档参数（质保期、证据类型、Call-out Fee）。 */
const EXPECTED_PRESETS: ReadonlyArray<{
  id: string;
  warrantyDays: number;
  evidenceType: Category["evidenceType"];
  callOutFee: number;
}> = [
  { id: "delivery", warrantyDays: 0, evidenceType: "pickup-delivery", callOutFee: 4_000 },
  { id: "moving", warrantyDays: 7, evidenceType: "pickup-delivery", callOutFee: 4_000 },
  { id: "rubbish-removal", warrantyDays: 0, evidenceType: "before-after", callOutFee: 4_000 },
  { id: "house-cleaning", warrantyDays: 7, evidenceType: "before-after", callOutFee: 4_000 },
  { id: "end-of-tenancy-cleaning", warrantyDays: 7, evidenceType: "before-after", callOutFee: 4_000 },
  { id: "carpet-cleaning", warrantyDays: 7, evidenceType: "before-after", callOutFee: 4_000 },
  { id: "exterior-washing", warrantyDays: 7, evidenceType: "before-after", callOutFee: 4_000 },
  { id: "gardening", warrantyDays: 7, evidenceType: "before-after", callOutFee: 4_000 },
  { id: "general-repair", warrantyDays: 30, evidenceType: "before-after", callOutFee: 4_000 },
  { id: "assembly-install", warrantyDays: 30, evidenceType: "before-after", callOutFee: 4_000 },
  { id: "painting", warrantyDays: 30, evidenceType: "before-after", callOutFee: 4_000 },
  { id: "locksmith", warrantyDays: 30, evidenceType: "before-after", callOutFee: 4_000 },
  { id: "plumbing", warrantyDays: 90, evidenceType: "before-after", callOutFee: 8_000 },
  { id: "electrical", warrantyDays: 90, evidenceType: "before-after", callOutFee: 8_000 },
  { id: "gasfitting", warrantyDays: 90, evidenceType: "before-after", callOutFee: 8_000 },
];

describe("serviceFeeFor", () => {
  it("$100（10000 分）按 5% + $0.30 算出 530 分", () => {
    expect(serviceFeeFor(10_000, { bps: 500, fixed: 30 })).toBe(530);
  });

  it("四舍五入边界：10 分 × 5% = 0.5 分进位成 1 分，再加固定额", () => {
    expect(serviceFeeFor(10, { bps: 500, fixed: 30 })).toBe(31);
  });

  it("不足半分舍去：6 分 × 5% = 0.3 分舍成 0，只剩固定额", () => {
    expect(serviceFeeFor(6, { bps: 500, fixed: 30 })).toBe(30);
  });

  it("价格为 0 时只收固定额", () => {
    expect(serviceFeeFor(0, { bps: 500, fixed: 30 })).toBe(30);
  });

  it("拒绝非整数与负数价格（assertCents）", () => {
    expect(() => serviceFeeFor(10.5, { bps: 500, fixed: 30 })).toThrow(
      /integer/,
    );
    expect(() => serviceFeeFor(-1, { bps: 500, fixed: 30 })).toThrow(/>= 0/);
  });

  it("拒绝负 bps：手续费会被算到低于固定额（#197 验收实测）", () => {
    expect(() => serviceFeeFor(10_000, { bps: -500, fixed: 30 })).toThrow(
      /non-negative/,
    );
  });

  it("拒绝非整数 bps：小数、NaN、Infinity", () => {
    expect(() => serviceFeeFor(10_000, { bps: 0.5, fixed: 30 })).toThrow(
      /integer/,
    );
    expect(() => serviceFeeFor(10_000, { bps: NaN, fixed: 30 })).toThrow(
      /integer/,
    );
    expect(() => serviceFeeFor(10_000, { bps: Infinity, fixed: 30 })).toThrow(
      /integer/,
    );
  });

  it("拒绝中间乘积超出安全整数的价格：MAX_SAFE_INTEGER 配 500 bps 溢出丢精度", () => {
    expect(() =>
      serviceFeeFor(Number.MAX_SAFE_INTEGER, { bps: 500, fixed: 30 }),
    ).toThrow(/safe integer/);
  });

  it("百分比部分加固定额的和超出安全整数时抛错，不静默丢精度", () => {
    expect(() =>
      serviceFeeFor(10_000, { bps: 500, fixed: Number.MAX_SAFE_INTEGER }),
    ).toThrow();
  });

  it("拒绝非法固定额：负数与小数", () => {
    expect(() => serviceFeeFor(10_000, { bps: 500, fixed: -1 })).toThrow();
    expect(() => serviceFeeFor(10_000, { bps: 500, fixed: 0.5 })).toThrow();
  });

  it("乘积刚好不溢出时照常计算", () => {
    const price = Math.floor(Number.MAX_SAFE_INTEGER / 500);
    expect(serviceFeeFor(price, { bps: 500, fixed: 0 })).toBe(
      Math.round((price * 500) / 10_000),
    );
  });

  it("bps 为 0 时只收固定额，不抛错", () => {
    expect(serviceFeeFor(10_000, { bps: 0, fixed: 30 })).toBe(30);
  });
});

describe("PRESET_CATEGORIES", () => {
  it("共 15 个、id 唯一、顺序与 sortOrder 与票面一致", () => {
    expect(PRESET_CATEGORIES).toHaveLength(15);
    const ids = PRESET_CATEGORIES.map((c) => c.id);
    expect(new Set(ids).size).toBe(15);
    expect(ids).toEqual(EXPECTED_PRESETS.map((p) => p.id));
    expect(PRESET_CATEGORIES.map((c) => c.sortOrder)).toEqual(
      Array.from({ length: 15 }, (_, i) => i + 1),
    );
  });

  it("每个预置的参数与票面分档一致：质保期、证据类型、Call-out Fee；最少照片 2；全部启用", () => {
    for (const [index, preset] of PRESET_CATEGORIES.entries()) {
      const expected = EXPECTED_PRESETS[index];
      if (expected === undefined) {
        throw new Error("预置数量超出预期");
      }
      expect(preset.warrantyDays, preset.id).toBe(expected.warrantyDays);
      expect(preset.evidenceType, preset.id).toBe(expected.evidenceType);
      expect(preset.callOutFee, preset.id).toBe(expected.callOutFee);
      expect(preset.minPhotos, preset.id).toBe(DEFAULT_MIN_PHOTOS);
      expect(preset.active, preset.id).toBe(true);
    }
  });

  it("Service Fee 费率统一为初始 5% + $0.30；Price Guide 区间为空（没有该键）", () => {
    for (const preset of PRESET_CATEGORIES) {
      expect(preset.serviceFeeRate, preset.id).toEqual(DEFAULT_SERVICE_FEE_RATE);
      expect(preset).not.toHaveProperty("priceGuide");
    }
  });

  it("默认 Service Fee 回归（#1561）：预置 plumbing 的费率就是 5% + $0.30，15010 分算出 751 + 30 = 781 分", () => {
    const plumbing = PRESET_CATEGORIES.find((c) => c.id === "plumbing");
    if (plumbing === undefined) {
      throw new Error("预置里应有 plumbing");
    }
    // 费率取自 Category、不写字面量：上一条只比「等于默认费率」，默认费率
    // 本身被改掉时仍然是绿的，所以这里再锁住默认值是 5% + 30 分
    expect(plumbing.serviceFeeRate).toEqual(DEFAULT_SERVICE_FEE_RATE);
    expect(DEFAULT_SERVICE_FEE_RATE).toEqual({ bps: 500, fixed: 30 });
    // 15010 × 5% = 750.5 分，四舍五入成 751，再加 30 分固定额
    expect(serviceFeeFor(15_010, plumbing.serviceFeeRate)).toBe(781);
  });

  it("没有 Retention 比例（ADR 0004）：字段只有 Category 的十一个键", () => {
    const allowedKeys = new Set([
      "id",
      "sortOrder",
      "callOutFee",
      "minPhotos",
      "priceGuide",
      "warrantyDays",
      "serviceFeeRate",
      "evidenceType",
      "active",
      "requiredCredential",
      "feeFollowsGlobal",
    ]);
    for (const preset of PRESET_CATEGORIES) {
      for (const key of Object.keys(preset)) {
        expect(allowedKeys.has(key), `${preset.id} 多了字段 ${key}`).toBe(true);
      }
    }
  });

  it("四个持牌类预置接单所需 Credential（#717），其余预置没有这个键", () => {
    const expected: Record<string, string> = {
      locksmith: "police-vetting",
      plumbing: "plumber",
      electrical: "electrician",
      gasfitting: "gasfitter",
    };
    for (const preset of PRESET_CATEGORIES) {
      const credential = expected[preset.id];
      if (credential !== undefined) {
        expect(preset.requiredCredential, preset.id).toBe(credential);
      } else {
        expect(preset, preset.id).not.toHaveProperty("requiredCredential");
      }
    }
  });

  // #2884（2026-12-25 用户拍板）：预置 Category 都还是默认费率 500/30，
  // 迁移后全部「跟随全局」；preset() 直接带标记，与迁移后的库态一致。
  it("每个预置 feeFollowsGlobal === true（预置都是默认费率，跟随全局）", () => {
    for (const preset of PRESET_CATEGORIES) {
      expect(preset.feeFollowsGlobal, preset.id).toBe(true);
    }
  });
});

describe("snapshotOf", () => {
  const category: Category = {
    id: "test-plumbing",
    sortOrder: 99,
    callOutFee: 8_000,
    minPhotos: 2,
    priceGuide: { min: 15_000, max: 60_000 },
    warrantyDays: 90,
    serviceFeeRate: { bps: 500, fixed: 30 },
    evidenceType: "before-after",
    active: true,
  };

  it("带 categoryId 的参数快照：不含 id / sortOrder / active", () => {
    expect(snapshotOf(category)).toEqual({
      categoryId: "test-plumbing",
      callOutFee: 8_000,
      minPhotos: 2,
      priceGuide: { min: 15_000, max: 60_000 },
      warrantyDays: 90,
      serviceFeeRate: { bps: 500, fixed: 30 },
      evidenceType: "before-after",
      // 支付手续费快照（#2939）：不传 rates 时按初始全局费率写入。
      paymentFeeRate: { bps: 270, fixed: 30 },
    });
  });

  it("没有 Price Guide 的 Category 快照里也没有该键", () => {
    const { priceGuide: _ignored, ...withoutGuide } = category;
    expect(snapshotOf(withoutGuide)).not.toHaveProperty("priceGuide");
  });

  it("带 requiredCredential 时快照带上这个键（#717）", () => {
    expect(snapshotOf({ ...category, requiredCredential: "plumber" })).toMatchObject(
      { requiredCredential: "plumber" },
    );
  });

  it("不带 requiredCredential 时快照里没有该键（#717）", () => {
    expect(snapshotOf(category)).not.toHaveProperty("requiredCredential");
  });

  it("返回深拷贝：改快照不影响原 Category", () => {
    const snapshot = snapshotOf(category);
    snapshot.serviceFeeRate.bps = 9_999;
    if (snapshot.priceGuide !== undefined) {
      snapshot.priceGuide.min = 1;
    }
    expect(category.serviceFeeRate.bps).toBe(500);
    expect(category.priceGuide?.min).toBe(15_000);
  });

  // 支付手续费快照（#2939）：跟随全局的 Category（没有覆盖键）按发布
  // 时刻生效的全局费率写入，Category 自己的 serviceFeeRate 不受影响；
  // off / custom 的取值见下面 #3044 的用例。
  it("不传 rates 时支付手续费写初始全局费率 270/30（#2939）", () => {
    expect(snapshotOf(category).paymentFeeRate).toEqual(
      DEFAULT_FEE_RATES.paymentFee,
    );
  });

  it("传入 rates 时支付手续费按传入值写入，serviceFeeRate 仍是 Category 自己的（#2939）", () => {
    const rates: FeeRates = {
      serviceFee: { bps: 600, fixed: 0 },
      paymentFee: { bps: 300, fixed: 50 },
    };
    const snapshot = snapshotOf(category, rates);
    expect(snapshot.paymentFeeRate).toEqual({ bps: 300, fixed: 50 });
    expect(snapshot.serviceFeeRate).toEqual({ bps: 500, fixed: 30 });
  });

  it("返回深拷贝：改快照的 paymentFeeRate 不影响传入的 rates（#2939）", () => {
    const rates: FeeRates = {
      serviceFee: { bps: 500, fixed: 0 },
      paymentFee: { bps: 300, fixed: 50 },
    };
    const snapshot = snapshotOf(category, rates);
    if (snapshot.paymentFeeRate === undefined) {
      throw new Error("snapshot.paymentFeeRate missing");
    }
    snapshot.paymentFeeRate.bps = 9_999;
    expect(rates.paymentFee.bps).toBe(300);
  });

  // Service Fee 快照按生效费率取（#2940，ADR 0033）：跟随全局的 Category
  // 用全局生效值，不是 Category 自己的 serviceFeeRate。
  it("跟随全局的 Category 快照 serviceFeeRate 取 rates.serviceFee（#2940）", () => {
    const following: Category = {
      ...category,
      feeFollowsGlobal: true,
      serviceFeeRate: { bps: 500, fixed: 30 },
    };
    const rates: FeeRates = {
      serviceFee: { bps: 0, fixed: 0 },
      paymentFee: { bps: 270, fixed: 30 },
    };
    expect(snapshotOf(following, rates).serviceFeeRate).toEqual({
      bps: 0,
      fixed: 0,
    });
    // 不传 rates 时按初始全局费率（500/0）写快照。
    expect(snapshotOf(following).serviceFeeRate).toEqual({
      bps: 500,
      fixed: 0,
    });
  });

  it("单独设置的 Category 快照 serviceFeeRate 保持自己的值（#2940）", () => {
    const own: Category = {
      ...category,
      feeFollowsGlobal: false,
      serviceFeeRate: { bps: 600, fixed: 50 },
    };
    const rates: FeeRates = {
      serviceFee: { bps: 0, fixed: 0 },
      paymentFee: { bps: 270, fixed: 30 },
    };
    expect(snapshotOf(own, rates).serviceFeeRate).toEqual({
      bps: 600,
      fixed: 50,
    });
  });

  it("返回深拷贝：改快照的 serviceFeeRate 不影响传入的 rates（#2940）", () => {
    const following: Category = { ...category, feeFollowsGlobal: true };
    const rates: FeeRates = {
      serviceFee: { bps: 500, fixed: 0 },
      paymentFee: { bps: 270, fixed: 30 },
    };
    snapshotOf(following, rates).serviceFeeRate.bps = 9_999;
    expect(rates.serviceFee.bps).toBe(500);
  });

  // 支付手续费快照按 Category 覆盖模式取（#3044，ADR 0033 §4）：off 显式
  // 写 0/0（键必须存在，与 §5 旧 Job「没有键按 0」区分开），custom 写
  // Category 自己的费率，跟随全局仍按发布时刻生效值。
  it("off 模式：快照 paymentFeeRate 显式写 0/0，键存在（#3044）", () => {
    const snapshot = snapshotOf({ ...category, paymentFeeMode: "off" });
    expect(Object.hasOwn(snapshot, "paymentFeeRate")).toBe(true);
    expect(snapshot.paymentFeeRate).toEqual({ bps: 0, fixed: 0 });
  });

  it("custom 模式：快照 paymentFeeRate 取 Category 自己的费率，不是全局（#3044）", () => {
    const rates: FeeRates = {
      serviceFee: { bps: 500, fixed: 0 },
      paymentFee: { bps: 270, fixed: 30 },
    };
    const snapshot = snapshotOf(
      {
        ...category,
        paymentFeeMode: "custom",
        paymentFeeRate: { bps: 150, fixed: 10 },
      },
      rates,
    );
    expect(snapshot.paymentFeeRate).toEqual({ bps: 150, fixed: 10 });
  });
});

describe("effectiveServiceFeeRateOf", () => {
  const base: Category = {
    id: "test-following",
    sortOrder: 99,
    callOutFee: 8_000,
    minPhotos: 2,
    warrantyDays: 90,
    serviceFeeRate: { bps: 500, fixed: 30 },
    evidenceType: "before-after",
    active: true,
  };

  it("跟随全局时取 rates.serviceFee，不动 Category 自己的 serviceFeeRate（#2940）", () => {
    const rates: FeeRates = {
      serviceFee: { bps: 0, fixed: 0 },
      paymentFee: { bps: 270, fixed: 30 },
    };
    expect(effectiveServiceFeeRateOf({ ...base, feeFollowsGlobal: true }, rates)).toEqual({
      bps: 0,
      fixed: 0,
    });
  });

  it("单独设置时保持自己的 serviceFeeRate，与全局无关（#2940）", () => {
    const rates: FeeRates = {
      serviceFee: { bps: 0, fixed: 0 },
      paymentFee: { bps: 270, fixed: 30 },
    };
    expect(
      effectiveServiceFeeRateOf(
        { ...base, feeFollowsGlobal: false, serviceFeeRate: { bps: 600, fixed: 50 } },
        rates,
      ),
    ).toEqual({ bps: 600, fixed: 50 });
  });

  it("没有跟随标记的按单独设置处理（#2940）", () => {
    const rates: FeeRates = {
      serviceFee: { bps: 0, fixed: 0 },
      paymentFee: { bps: 270, fixed: 30 },
    };
    expect(effectiveServiceFeeRateOf(base, rates)).toEqual({ bps: 500, fixed: 30 });
  });

  it("600/50 对 120 元的 Job 算出 NZ$7.70（770 分，#2940）", () => {
    expect(serviceFeeFor(12_000, { bps: 600, fixed: 50 })).toBe(770);
  });

  it("返回副本：改结果不影响传入的 rates 与 Category（#2940）", () => {
    const rates: FeeRates = {
      serviceFee: { bps: 500, fixed: 0 },
      paymentFee: { bps: 270, fixed: 30 },
    };
    effectiveServiceFeeRateOf({ ...base, feeFollowsGlobal: true }, rates).bps = 9_999;
    effectiveServiceFeeRateOf(base, rates).fixed = 9_999;
    expect(rates.serviceFee.bps).toBe(500);
    expect(base.serviceFeeRate.fixed).toBe(30);
  });
});

describe("effectivePaymentFeeRateOf", () => {
  const base: Category = {
    id: "test-payment-fee",
    sortOrder: 99,
    callOutFee: 8_000,
    minPhotos: 2,
    warrantyDays: 90,
    serviceFeeRate: { bps: 500, fixed: 30 },
    evidenceType: "before-after",
    active: true,
  };
  const rates: FeeRates = {
    serviceFee: { bps: 600, fixed: 0 },
    paymentFee: { bps: 270, fixed: 30 },
  };

  it("off 模式返回 0/0，不看 rates（#3044）", () => {
    expect(
      effectivePaymentFeeRateOf({ ...base, paymentFeeMode: "off" }, rates),
    ).toEqual({ bps: 0, fixed: 0 });
  });

  it("custom 模式返回 Category 自己的 paymentFeeRate，与全局无关（#3044）", () => {
    expect(
      effectivePaymentFeeRateOf(
        {
          ...base,
          paymentFeeMode: "custom",
          paymentFeeRate: { bps: 150, fixed: 10 },
        },
        rates,
      ),
    ).toEqual({ bps: 150, fixed: 10 });
  });

  it("custom 没带费率时回落 0/0（与 PG 非 custom 列值读回口径一致，#3042）", () => {
    expect(effectivePaymentFeeRateOf({ ...base, paymentFeeMode: "custom" })).toEqual(
      { bps: 0, fixed: 0 },
    );
  });

  it("没有键（跟随全局）时取 rates.paymentFee（#3044）", () => {
    expect(effectivePaymentFeeRateOf(base, rates)).toEqual({ bps: 270, fixed: 30 });
  });

  it("与 Service Fee 的 feeFollowsGlobal 互不影响：feeFollowsGlobal: true 配 off，Service Fee 仍取全局、支付手续费 0/0（#3044）", () => {
    const following = { ...base, feeFollowsGlobal: true, paymentFeeMode: "off" as const };
    expect(effectivePaymentFeeRateOf(following, rates)).toEqual({
      bps: 0,
      fixed: 0,
    });
    expect(effectiveServiceFeeRateOf(following, rates)).toEqual({
      bps: 600,
      fixed: 0,
    });
  });

  it("互不影响：不带 feeFollowsGlobal 配 custom，Service Fee 取自己的、支付手续费取 custom（#3044）", () => {
    const custom = {
      ...base,
      serviceFeeRate: { bps: 700, fixed: 20 },
      paymentFeeMode: "custom" as const,
      paymentFeeRate: { bps: 150, fixed: 10 },
    };
    expect(effectivePaymentFeeRateOf(custom, rates)).toEqual({
      bps: 150,
      fixed: 10,
    });
    expect(effectiveServiceFeeRateOf(custom, rates)).toEqual({
      bps: 700,
      fixed: 20,
    });
  });

  it("返回副本：改结果不影响传入的 rates 与 Category（#3044）", () => {
    const custom = {
      ...base,
      paymentFeeMode: "custom" as const,
      paymentFeeRate: { bps: 150, fixed: 10 },
    };
    effectivePaymentFeeRateOf(base, rates).bps = 9_999;
    effectivePaymentFeeRateOf(custom, rates).fixed = 9_999;
    expect(rates.paymentFee.bps).toBe(270);
    expect(custom.paymentFeeRate.fixed).toBe(10);
  });
});
