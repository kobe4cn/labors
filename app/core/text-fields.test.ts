// parseStrictText / parseFreeText 的非字符串入参（#1131）：字符判定的
// 用例在 app/test/malicious-inputs.test.ts（照常从 app/form-text.ts 引，
// 它只是再导出这里的函数，#1131 起表单层与 Core 的 publishJob 共用）。
// 这里只守 #1131 新加的 typeof 关卡：publishJob 会被绕过表单的调用方
// 直接调，类型外的值不能靠 .replace 抛 TypeError 冒成 500。
import { describe, expect, it } from "vitest";
import { nonStrings } from "../test/malicious-inputs";
import { parseFreeText, parseStrictText } from "./text-fields";

// 测试里把类型外的值原样传给 string 参数（不做 String() 强转），同
// stripe-gateway.test.ts 的写法。
describe("parseStrictText × 非字符串入参", () => {
  // 非字符串（含只有一个合法值的数组）与 Symbol 一律按 required 拒绝，
  // 不抛 TypeError，也不被强转成字符串放行。
  it.each(nonStrings)("$label：返回 required，不抛 TypeError", ({ value }) => {
    expect(parseStrictText(value as string, 80)).toEqual({
      error: "required",
    });
  });
});

describe("parseFreeText × 非字符串入参", () => {
  it.each(nonStrings)("$label：返回 required，不抛 TypeError", ({ value }) => {
    expect(parseFreeText(value as string, 1000)).toEqual({
      error: "required",
    });
  });
});
