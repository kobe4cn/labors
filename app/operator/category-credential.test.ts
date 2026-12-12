// parseRequiredCredential（#719）× 共用恶意输入用例集：Category 编辑页
// 「接单所需 Credential」的服务端校验。categories 表的这一列是没有外键、
// 没有 CHECK 的 text（drizzle/0035），非法值只能在这里挡——非字符串、
// 过不了 CATEGORY_ID 形状、不在调用方给的合法集合里的 id 一律
// { ok: false }；空串是合法的「不要求」（value: undefined）；不 trim，
// 只有空白也算失败（形状过不了）。恶意输入矩阵在
// app/test/malicious-inputs.test.ts 的先例写法上展开。
import { describe, expect, it } from "vitest";

import {
  controlChars,
  emptyAndLong,
  fullWidthDigits,
  invisibleAndBidi,
  invisibleFormatting,
  nonAsciiLookalikes,
  nonStrings,
  protocolAndAt,
  slashBackslash,
} from "../test/malicious-inputs";
import { parseRequiredCredential } from "./category-credential";

/** 启用中的类型 id（含当前已存值的口径由路由侧组装，这里只看集合）。 */
const ACTIVE_IDS = new Set(["electrician", "plumber", "police-vetting"]);

describe("parseRequiredCredential × 恶意输入用例集", () => {
  it.each(controlChars)("$label：一律 { ok: false }", ({ value }) => {
    expect(parseRequiredCredential(value, ACTIVE_IDS)).toEqual({ ok: false });
  });

  it.each(slashBackslash)("$label：一律 { ok: false }", ({ value }) => {
    expect(parseRequiredCredential(value, ACTIVE_IDS)).toEqual({ ok: false });
  });

  it.each(protocolAndAt)("$label：一律 { ok: false }", ({ value }) => {
    expect(parseRequiredCredential(value, ACTIVE_IDS)).toEqual({ ok: false });
  });

  it.each(nonAsciiLookalikes)("$label：一律 { ok: false }", ({ value }) => {
    expect(parseRequiredCredential(value, ACTIVE_IDS)).toEqual({ ok: false });
  });

  it.each(fullWidthDigits)("$label：一律 { ok: false }", ({ value }) => {
    expect(parseRequiredCredential(value, ACTIVE_IDS)).toEqual({ ok: false });
  });

  it.each(invisibleAndBidi)("$label：一律 { ok: false }", ({ value }) => {
    expect(parseRequiredCredential(value, ACTIVE_IDS)).toEqual({ ok: false });
  });

  it.each(invisibleFormatting)("$label：一律 { ok: false }", ({ value }) => {
    expect(parseRequiredCredential(value, ACTIVE_IDS)).toEqual({ ok: false });
  });

  // 只有空白、超长串：不 trim、长度上限 64，一律失败。
  it.each(emptyAndLong.filter(({ value }) => value !== ""))(
    "$label：一律 { ok: false }",
    ({ value }) => {
      expect(parseRequiredCredential(value, ACTIVE_IDS)).toEqual({ ok: false });
    },
  );

  it.each(nonStrings)("$label：一律 { ok: false }，不抛 TypeError", ({ value }) => {
    expect(parseRequiredCredential(value, ACTIVE_IDS)).toEqual({ ok: false });
  });
});

// 上面的矩阵里，恶意值本来就不在 ACTIVE_IDS 里，集合检查自己就会挡掉，
// 证明不了形状校验在起作用。这里把恶意值本身放进合法集合，仍须
// { ok: false }：守住 CATEGORY_ID 形状这一层（集合来自库，不能只靠它）。
describe("parseRequiredCredential：形状校验独立于合法集合", () => {
  const stringValues = [
    ...controlChars,
    ...slashBackslash,
    ...protocolAndAt,
    ...nonAsciiLookalikes,
    ...fullWidthDigits,
    ...invisibleAndBidi,
    ...invisibleFormatting,
    ...emptyAndLong.filter(({ value }) => value !== ""),
  ].filter(({ value }) => typeof value === "string");

  it.each(stringValues)("$label：即使在集合里也 { ok: false }", ({ value }) => {
    const ids = new Set([...ACTIVE_IDS, value as string]);
    expect(parseRequiredCredential(value, ids)).toEqual({ ok: false });
  });
});

describe("parseRequiredCredential：合法值", () => {
  it("空串：{ ok: true, value: undefined }（「不要求」）", () => {
    expect(parseRequiredCredential("", ACTIVE_IDS)).toEqual({
      ok: true,
      value: undefined,
    });
  });

  it("集合里的 id：{ ok: true, value 原样 }", () => {
    expect(parseRequiredCredential("police-vetting", ACTIVE_IDS)).toEqual({
      ok: true,
      value: "police-vetting",
    });
  });

  it("格式合法但不在集合里的 id（未知或已停用）：{ ok: false }", () => {
    expect(parseRequiredCredential("no-such-type", ACTIVE_IDS)).toEqual({
      ok: false,
    });
    // 停用的类型不在调用方给的集合里（路由侧把当前已存值并进集合，
    // 停用值只有等于当前值时才放行，decided 第 2 条）。
    const withoutPlumber = new Set(["electrician", "police-vetting"]);
    expect(parseRequiredCredential("plumber", withoutPlumber)).toEqual({
      ok: false,
    });
  });
});
