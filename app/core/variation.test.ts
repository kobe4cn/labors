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
  validateVariationInput,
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
