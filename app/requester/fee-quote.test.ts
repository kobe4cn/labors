// 确认页费用引用与比对（#3425）：quoteFees 的金额口径与 Core 写发布快照
// 一致（跟随全局 / 单独设置 / 支付手续费 off 三种 Category）；readQuotedFees
// 只认非负整数分的字符串，缺失或非法（含共用恶意输入用例集）一律返回
// undefined 让服务端跳过比对照旧发布。
import { describe, expect, it } from "vitest";

import { PRESET_CATEGORIES } from "../core/category";
import type { FeeRates } from "../core/ports";
import {
  allMaliciousStrings,
} from "../test/malicious-inputs";
import { quoteFees, readQuotedFees } from "./fee-quote";

/** 排期生效后的全局费率（Service Fee 7% + $0.20、支付手续费 3% + $0.10）。 */
const RATES: FeeRates = {
  serviceFee: { bps: 700, fixed: 20 },
  paymentFee: { bps: 300, fixed: 10 },
};

describe("quoteFees", () => {
  it("跟随全局的 Category：两项费用都按当时生效的全局费率算（与发布快照同口径）", () => {
    const category = {
      ...PRESET_CATEGORIES.find((c) => c.id === "house-cleaning")!,
      feeFollowsGlobal: true,
    };
    // Service Fee：12000 × 7% = 840 + 20 = 860；支付手续费：基数 12860 ×
    // 3% = 385.8 → 386 + 10 = 396。
    expect(quoteFees(category, RATES, 12_000)).toEqual({
      serviceFeeCents: 860,
      paymentFeeCents: 396,
    });
  });

  it("单独设置费率的 Category：两项费用都按自己的费率算，全局费率变不影响", () => {
    const category = {
      ...PRESET_CATEGORIES.find((c) => c.id === "house-cleaning")!,
      feeFollowsGlobal: false,
      serviceFeeRate: { bps: 600, fixed: 50 },
      paymentFeeMode: "custom" as const,
      paymentFeeRate: { bps: 150, fixed: 10 },
    };
    // Service Fee：12000 × 6% = 720 + 50 = 770；支付手续费：12770 × 1.5% =
    // 191.55 → 192 + 10 = 202。
    expect(quoteFees(category, RATES, 12_000)).toEqual({
      serviceFeeCents: 770,
      paymentFeeCents: 202,
    });
  });

  it("支付手续费 off 的 Category：Service Fee 照算、支付手续费为 0（平台承担）", () => {
    const category = {
      ...PRESET_CATEGORIES.find((c) => c.id === "house-cleaning")!,
      feeFollowsGlobal: true,
      paymentFeeMode: "off" as const,
    };
    expect(quoteFees(category, RATES, 12_000)).toEqual({
      serviceFeeCents: 860,
      paymentFeeCents: 0,
    });
  });

  it("初始全局费率（5% + $0、2.7% + $0.30）：NZ$120 → 600 / 370，合计 12970", () => {
    const category = {
      ...PRESET_CATEGORIES.find((c) => c.id === "house-cleaning")!,
      feeFollowsGlobal: true,
    };
    const rates: FeeRates = {
      serviceFee: { bps: 500, fixed: 0 },
      paymentFee: { bps: 270, fixed: 30 },
    };
    expect(quoteFees(category, rates, 12_000)).toEqual({
      serviceFeeCents: 600,
      paymentFeeCents: 370,
    });
  });

  it("Service Fee「不收」（不跟随全局 + 0/0）：Service Fee 为 0，支付手续费基数只有价格", () => {
    const category = {
      ...PRESET_CATEGORIES.find((c) => c.id === "house-cleaning")!,
      feeFollowsGlobal: false,
      serviceFeeRate: { bps: 0, fixed: 0 },
    };
    // 支付手续费跟随全局：12000 × 3% = 360 + 10 = 370。
    expect(quoteFees(category, RATES, 12_000)).toEqual({
      serviceFeeCents: 0,
      paymentFeeCents: 370,
    });
  });

  it("全局费率关闭（两项 0/0）：跟随全局的 Category 两项费用都为 0", () => {
    const category = {
      ...PRESET_CATEGORIES.find((c) => c.id === "house-cleaning")!,
      feeFollowsGlobal: true,
    };
    const zero: FeeRates = {
      serviceFee: { bps: 0, fixed: 0 },
      paymentFee: { bps: 0, fixed: 0 },
    };
    expect(quoteFees(category, zero, 12_000)).toEqual({
      serviceFeeCents: 0,
      paymentFeeCents: 0,
    });
  });
});

describe("readQuotedFees", () => {
  function formWith(serviceFee: unknown, paymentFee: unknown): FormData {
    const form = new FormData();
    form.set("quotedServiceFee", String(serviceFee));
    form.set("quotedPaymentFee", String(paymentFee));
    return form;
  }

  it("两个合法的非负整数字符串：返回分值", () => {
    expect(readQuotedFees(formWith("860", "396"))).toEqual({
      serviceFeeCents: 860,
      paymentFeeCents: 396,
    });
    expect(readQuotedFees(formWith("0", "0"))).toEqual({
      serviceFeeCents: 0,
      paymentFeeCents: 0,
    });
  });

  it("缺一个或两个都缺：undefined（跳过比对，兼容旧确认页）", () => {
    expect(readQuotedFees(new FormData())).toBeUndefined();
    const onlyService = new FormData();
    onlyService.set("quotedServiceFee", "860");
    expect(readQuotedFees(onlyService)).toBeUndefined();
    const onlyPayment = new FormData();
    onlyPayment.set("quotedPaymentFee", "396");
    expect(readQuotedFees(onlyPayment)).toBeUndefined();
  });

  it.each(allMaliciousStrings)(
    "恶意字符串（$label）落在任一字段：undefined，不抛错",
    ({ value }) => {
      expect(readQuotedFees(formWith(value, "396"))).toBeUndefined();
      expect(readQuotedFees(formWith("860", value))).toBeUndefined();
    },
  );

  it("负数、小数、超长数字串、File：undefined", () => {
    expect(readQuotedFees(formWith("-1", "396"))).toBeUndefined();
    expect(readQuotedFees(formWith("8.6", "396"))).toBeUndefined();
    expect(readQuotedFees(formWith("860.0", "396"))).toBeUndefined();
    expect(readQuotedFees(formWith("1".repeat(20), "396"))).toBeUndefined();
    const withFile = new FormData();
    withFile.set("quotedServiceFee", "860");
    withFile.set("quotedPaymentFee", new Blob(["396"]));
    expect(readQuotedFees(withFile)).toBeUndefined();
  });
});
