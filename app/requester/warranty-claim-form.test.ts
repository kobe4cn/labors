// parseClaimDescription 接进共用的恶意输入用例集（#1542）：每个类别一个
// it.each，断言「校验失败或按普通文本放行」，不抛未处理异常。说明是
// 用户自己写的文本：斜杠、协议、@、非 ASCII 近形字符都是合法内容，原样
// 放行（页面按文本渲染）；控制字符、空串、超长串、非字符串拒绝。
import { describe, expect, it } from "vitest";

import { MAX_CLAIM_DESCRIPTION_LENGTH } from "../core/warranty-claim";
import {
  controlChars,
  emptyAndLong,
  nonAsciiLookalikes,
  nonStrings,
  protocolAndAt,
  slashBackslash,
} from "../test/malicious-inputs";
import { parseClaimDescription } from "./warranty-claim-form";

const FIELD_ERRORS = ["required", "invalidCharacters", "tooLong"];

describe("parseClaimDescription：控制字符", () => {
  it.each([...controlChars])("$label：字段错误，不落文本", ({ value }) => {
    const parsed = parseClaimDescription(value);
    expect("error" in parsed).toBe(true);
    expect(FIELD_ERRORS).toContain((parsed as { error: string }).error);
  });
});

describe("parseClaimDescription：反斜杠与斜杠", () => {
  it.each([...slashBackslash])("$label：按普通文本放行", ({ value }) => {
    expect(parseClaimDescription(value)).toEqual({ text: value });
  });
});

describe("parseClaimDescription：协议与 @", () => {
  it.each([...protocolAndAt])("$label：按普通文本放行", ({ value }) => {
    expect(parseClaimDescription(value)).toEqual({ text: value });
  });
});

describe("parseClaimDescription：非 ASCII 近形字符", () => {
  it.each([...nonAsciiLookalikes])("$label：按普通文本放行", ({ value }) => {
    expect(parseClaimDescription(value)).toEqual({ text: value });
  });
});

describe("parseClaimDescription：空串与超长", () => {
  it("空串：required", () => {
    expect(parseClaimDescription("")).toEqual({ error: "required" });
  });

  it("只有空白（含 TAB）：required", () => {
    expect(parseClaimDescription(" \t ")).toEqual({ error: "required" });
  });

  it("10k 字符：tooLong", () => {
    expect(parseClaimDescription("a".repeat(10_000))).toEqual({
      error: "tooLong",
    });
  });

  it("边界：恰好 500 字放行，501 字 tooLong", () => {
    expect(parseClaimDescription("a".repeat(MAX_CLAIM_DESCRIPTION_LENGTH))).toEqual({
      text: "a".repeat(MAX_CLAIM_DESCRIPTION_LENGTH),
    });
    expect(
      parseClaimDescription("a".repeat(MAX_CLAIM_DESCRIPTION_LENGTH + 1)),
    ).toEqual({ error: "tooLong" });
  });
});

describe("parseClaimDescription：非字符串", () => {
  it.each([...nonStrings])("$label：required，不抛异常", ({ value }) => {
    expect(parseClaimDescription(value)).toEqual({ error: "required" });
  });

  it("null（表单里没有这个字段）：required", () => {
    expect(parseClaimDescription(null)).toEqual({ error: "required" });
  });
});
