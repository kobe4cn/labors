// validateVariationInput × 共用恶意输入用例集（#18）：每个函数一个
// describe、每个类别一个 it.each，断言「校验失败（说明是自由文本，
// 斜杠、@、非 ASCII 原样放行）」。照 app/core/job-address.test.ts 的
// 口径；金额不是字符串，字符串类输入一律整体拒绝。
import { describe, expect, it } from "vitest";

import { MAX_JOB_PRICE_CENTS } from "./money";
import type { Assignment } from "./ports";
import {
  hasPendingVariation,
  MAX_VARIATION_NOTE_LENGTH,
  respondToLatestVariation,
  validateVariationInput,
  variationServiceFee,
} from "./variation";
import {
  controlChars,
  emptyAndLong,
  nonAsciiLookalikes,
  nonStrings,
  protocolAndAt,
  slashBackslash,
} from "../test/malicious-inputs";

const VALID_NOTE = "Stairs involved, needs a second mover";

describe("validateVariationInput：金额", () => {
  it.each([
    ...controlChars,
    ...slashBackslash,
    ...protocolAndAt,
    ...nonAsciiLookalikes,
    ...emptyAndLong,
  ])("字符串类 $label：金额不是 number，拒绝", ({ value }) => {
    expect(validateVariationInput(value, VALID_NOTE)).toEqual({ ok: false });
  });

  // nonStrings 里的「数字 42」对金额是合法输入（数值边界里另测），
  // 这里只测其余非数值形态。
  it.each(nonStrings.filter((c) => typeof c.value !== "number"))(
    "非字符串 $label：不是 number，拒绝",
    ({ value }) => {
      expect(validateVariationInput(value, VALID_NOTE)).toEqual({ ok: false });
    },
  );

  it.each([
    { label: "0", value: 0 },
    { label: "负数 -1000", value: -1000 },
    { label: "小数 100.5", value: 100.5 },
    { label: "NaN", value: Number.NaN },
    { label: "Infinity", value: Number.POSITIVE_INFINITY },
    {
      label: "超过上限",
      value: MAX_JOB_PRICE_CENTS + 1,
    },
    {
      label: "不安全整数 2^53",
      value: 2 ** 53,
    },
  ])("数值边界 $label：拒绝", ({ value }) => {
    expect(validateVariationInput(value, VALID_NOTE)).toEqual({ ok: false });
  });

  it.each([
    { label: "最小正整数 1 分", value: 1 },
    { label: "1000 元", value: 100_000 },
    { label: "恰好等于上限", value: MAX_JOB_PRICE_CENTS },
  ])("数值边界 $label：放行", ({ value }) => {
    expect(validateVariationInput(value, VALID_NOTE)).toEqual({
      ok: true,
      amount: value,
      note: VALID_NOTE,
    });
  });
});

describe("validateVariationInput：说明", () => {
  it.each([...controlChars, ...emptyAndLong, ...nonStrings])(
    "$label：拒绝",
    ({ value }) => {
      expect(validateVariationInput(2_000, value)).toEqual({ ok: false });
    },
  );

  // 说明是自由文本：斜杠、@、非 ASCII（中文说明）trim 后原样保存，
  // 与 Job 地址的街道 / Suburb / 城市（#163）同一口径。
  it.each([...slashBackslash, ...protocolAndAt, ...nonAsciiLookalikes])(
    "$label：trim 后原样保存",
    ({ value }) => {
      expect(validateVariationInput(2_000, value)).toEqual({
        ok: true,
        amount: 2_000,
        note: value.trim(),
      });
    },
  );

  it("合法说明 trim 后返回，前后空白去掉", () => {
    expect(validateVariationInput(2_000, `  ${VALID_NOTE}  `)).toEqual({
      ok: true,
      amount: 2_000,
      note: VALID_NOTE,
    });
  });

  it("长度边界：恰好上限放行，多一个字符拒绝", () => {
    const atLimit = "a".repeat(MAX_VARIATION_NOTE_LENGTH);
    expect(validateVariationInput(2_000, atLimit)).toEqual({
      ok: true,
      amount: 2_000,
      note: atLimit,
    });
    expect(
      validateVariationInput(2_000, `${atLimit}a`),
    ).toEqual({ ok: false });
  });
});

describe("hasPendingVariation", () => {
  const PROPOSED_AT = new Date("2026-12-08T10:00:00.000Z");

  function variation(status: "pending" | "approved" | "rejected") {
    return {
      amount: 2_000,
      status,
      note: { text: VALID_NOTE, lang: "en" },
      proposedAt: PROPOSED_AT,
      ...(status === "pending" ? {} : { respondedAt: PROPOSED_AT }),
    };
  }

  function assignmentWith(variations: Assignment["variations"]): Assignment {
    return { variations } as Assignment;
  }

  it("空数组：没有待批准项", () => {
    expect(hasPendingVariation(assignmentWith([]))).toBe(false);
  });

  it("只有最后一条算数：最后一条 pending 才算待批准", () => {
    expect(
      hasPendingVariation(
        assignmentWith([variation("approved"), variation("pending")]),
      ),
    ).toBe(true);
    expect(
      hasPendingVariation(
        assignmentWith([variation("pending"), variation("approved")]),
      ),
    ).toBe(false);
    expect(
      hasPendingVariation(
        assignmentWith([variation("pending"), variation("rejected")]),
      ),
    ).toBe(false);
  });
});

describe("variationServiceFee（#400 拆 1/2）", () => {
  it("只收比例部分：发布时费率的固定额不计入", () => {
    // plumbing 预置 5% + $0.30：发布时收 530，追加时只按比例收 500
    expect(variationServiceFee(10_000, { bps: 500, fixed: 30 })).toBe(500);
  });

  it("比例部分四舍五入到分", () => {
    // 999 × 5% = 49.95 → 50
    expect(variationServiceFee(999, { bps: 500, fixed: 30 })).toBe(50);
    // 989 × 5% = 49.45 → 49
    expect(variationServiceFee(989, { bps: 500, fixed: 30 })).toBe(49);
  });

  it("零费率（零 bps）为 0：批准照样写一笔 0 元的 FEE", () => {
    expect(variationServiceFee(2_500, { bps: 0, fixed: 0 })).toBe(0);
    // fixed 不计入：给多少都是 0
    expect(variationServiceFee(2_500, { bps: 0, fixed: 999 })).toBe(0);
  });
});

describe("respondToLatestVariation（#400 拆 1/2）", () => {
  const PROPOSED_AT = new Date("2026-12-08T10:00:00.000Z");
  const RESPONDED_AT = new Date("2026-12-08T11:30:00.000Z");

  function variation(
    status: "pending" | "approved" | "rejected",
    amount = 2_000,
  ) {
    return {
      amount,
      status,
      note: { text: VALID_NOTE, lang: "en" },
      proposedAt: PROPOSED_AT,
      ...(status === "pending" ? {} : { respondedAt: PROPOSED_AT }),
    };
  }

  /** 只带响应路径会读到的字段（status + variations），同上面的口径。 */
  function assignmentWith(variations: Assignment["variations"]): Assignment {
    return { status: "checkedIn", variations } as Assignment;
  }

  it.each(["approved", "rejected"] as const)(
    "最后一条 pending 改为 %s 并写 respondedAt：其余字段、之前的条目、条数与 Assignment 状态都不变，不改入参",
    (status) => {
      const assignment = assignmentWith([
        variation("rejected", 1_000),
        variation("pending", 2_500),
      ]);
      const next = respondToLatestVariation(
        assignment,
        status,
        RESPONDED_AT,
      );

      expect(next.status).toBe("checkedIn");
      expect(next.variations).toHaveLength(2);
      // 前一条原样保留
      expect(next.variations[0]).toEqual(variation("rejected", 1_000));
      expect(next.variations[1]).toEqual({
        amount: 2_500,
        status,
        note: { text: VALID_NOTE, lang: "en" },
        proposedAt: PROPOSED_AT,
        respondedAt: RESPONDED_AT,
      });
      // 纯函数不改入参：原对象最后一条仍 pending、无 respondedAt
      expect(assignment.variations[1].status).toBe("pending");
      expect(assignment.variations[1].respondedAt).toBeUndefined();
      expect(assignment.variations[0].respondedAt).toEqual(PROPOSED_AT);
    },
  );

  it("没有待批准项（空数组）时抛错：不产生改写", () => {
    expect(() =>
      respondToLatestVariation(
        assignmentWith([]),
        "approved",
        RESPONDED_AT,
      ),
    ).toThrow(/no pending variation/);
  });

  it("最后一条已是终态时抛错：不改写历史条目的 respondedAt", () => {
    expect(() =>
      respondToLatestVariation(
        assignmentWith([variation("approved")]),
        "rejected",
        RESPONDED_AT,
      ),
    ).toThrow(/no pending variation/);
    expect(() =>
      respondToLatestVariation(
        assignmentWith([variation("pending"), variation("rejected")]),
        "approved",
        RESPONDED_AT,
      ),
    ).toThrow(/no pending variation/);
  });
});
