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
  canPayTopUp,
  exceedsPaymentLimit,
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

/**
 * Top-up 的付款权限（#2351，#2172 人的决定「谁有权发起这笔补付，谁就
 * 能付」）：Price Change 补付与加价同一口径（新价 + 按新价重算的
 * Service Fee 不超过上限），Variation 任何 Member 都可以（ADR 0010）。
 * 测试数据：$120 → $150，费率 5% + 30 分，两项新总额 15000 + 780 =
 * 15780；加支付手续费（2.7% + 30 分，基数两项合计）：15780 × 2.7% =
 * 426.06 → 426 + 30 = 456，三项合计 16236（#2964）。
 */
describe("exceedsPaymentLimit", () => {
  const rate = { bps: 500, fixed: 30 };
  const paymentRate = { bps: 270, fixed: 30 };

  it("新总额恰好等于上限：不超限", () => {
    expect(exceedsPaymentLimit(15000, rate, 15780)).toBe(false);
  });

  it("上限少 1 分：超限", () => {
    expect(exceedsPaymentLimit(15000, rate, 15779)).toBe(true);
  });

  it("上限为 undefined：不限额", () => {
    expect(exceedsPaymentLimit(15000, rate, undefined)).toBe(false);
  });

  it("上限 0：任何正价都超限", () => {
    expect(exceedsPaymentLimit(1, rate, 0)).toBe(true);
  });

  it("价格 + Service Fee 未超上限、加上支付手续费后超：超限（#2964）", () => {
    // 两项 15780 ≤ 16200，三项 16236 > 16200。
    expect(exceedsPaymentLimit(15000, rate, 16200, paymentRate)).toBe(true);
  });

  it("三项合计恰好等于上限：不超限（#2964）", () => {
    expect(exceedsPaymentLimit(15000, rate, 16236, paymentRate)).toBe(false);
    // 差 1 分就超。
    expect(exceedsPaymentLimit(15000, rate, 16235, paymentRate)).toBe(true);
  });

  it("不传支付手续费费率：按 0 算，两项合计口径（#2964 前的旧 Job）", () => {
    expect(exceedsPaymentLimit(15000, rate, 16200)).toBe(false);
    expect(exceedsPaymentLimit(15000, rate, 16200, undefined)).toBe(false);
  });
});

describe("canPayTopUp", () => {
  const job = {
    requesterId: "org_1",
    category: {
      categoryId: "cleaning",
      name: "Cleaning",
      serviceFeeRate: { bps: 500, fixed: 30 },
    },
  } as const;
  const priceChange = { kind: "price_change", newPrice: 15000 } as const;
  const variation = { kind: "variation" } as const;
  const member = (extra: { paymentLimitCents?: number } = {}) =>
    ({ orgId: "org_1", userId: "u_2", role: "member", ...extra }) as const;

  it("个人单（没有成员身份）：放行", () => {
    expect(canPayTopUp(undefined, priceChange, job)).toBe(true);
  });

  it("admin：不限额放行", () => {
    expect(
      canPayTopUp(
        { orgId: "org_1", userId: "u_1", role: "admin" },
        priceChange,
        job,
      ),
    ).toBe(true);
  });

  it("没有上限键的普通 Member：Price Change 拦下", () => {
    expect(canPayTopUp(member(), priceChange, job)).toBe(false);
  });

  it("上限恰好等于新总额的 Member：放行", () => {
    expect(
      canPayTopUp(member({ paymentLimitCents: 15780 }), priceChange, job),
    ).toBe(true);
  });

  it("上限少 1 分的 Member：拦下", () => {
    expect(
      canPayTopUp(member({ paymentLimitCents: 15779 }), priceChange, job),
    ).toBe(false);
  });

  it("快照带支付手续费费率：价格 + Service Fee 未超、加上支付手续费后超的 Member 拦下（#2964）", () => {
    const jobWithPaymentFee = {
      ...job,
      category: { ...job.category, paymentFeeRate: { bps: 270, fixed: 30 } },
    };
    // 两项 15780 ≤ 16200，三项 16236 > 16200。
    expect(
      canPayTopUp(
        member({ paymentLimitCents: 16200 }),
        priceChange,
        jobWithPaymentFee,
      ),
    ).toBe(false);
  });

  it("三项合计恰好等于上限的 Member：放行（#2964）", () => {
    const jobWithPaymentFee = {
      ...job,
      category: { ...job.category, paymentFeeRate: { bps: 270, fixed: 30 } },
    };
    expect(
      canPayTopUp(
        member({ paymentLimitCents: 16236 }),
        priceChange,
        jobWithPaymentFee,
      ),
    ).toBe(true);
  });

  it("Variation：没有上限键的普通 Member 也放行", () => {
    expect(canPayTopUp(member(), variation, job)).toBe(true);
  });

  it("Job 没有 Category 快照：按不能付处理，不抛", () => {
    expect(
      canPayTopUp(member({ paymentLimitCents: 99999999 }), priceChange, {
        requesterId: "org_1",
      }),
    ).toBe(false);
  });

  it("成员身份属于别的 Organization：拦下", () => {
    expect(
      canPayTopUp(
        { orgId: "org_2", userId: "u_1", role: "admin" },
        priceChange,
        job,
      ),
    ).toBe(false);
  });
});
