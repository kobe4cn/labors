// 「会说的语言」白名单（#2813，UAT 第四轮 Q4）守卫的接线验证：照
// app/test/malicious-inputs.test.ts 的写法，每个类别一个 it.each，断言
// 白名单外的值一律 false、不抛错。
import { describe, expect, it } from "vitest";

import { allMaliciousStrings, nonStrings } from "../test/malicious-inputs";
import { SPOKEN_LANGUAGE_IDS, isSpokenLanguageId } from "./spoken-language";

describe("isSpokenLanguageId × 恶意输入用例集", () => {
  // 白名单（#2813）：Worker 资料里的 spokenLanguages 来自表单提交，只有
  // 9 个预置 id 合法，其余一律 false。
  it.each(allMaliciousStrings)("$label：一律返回 false", ({ value }) => {
    expect(isSpokenLanguageId(value)).toBe(false);
  });

  it.each(nonStrings)("$label：一律返回 false，不抛错", ({ value }) => {
    expect(isSpokenLanguageId(value)).toBe(false);
  });

  it("白名单内的 9 个 id 返回 true；大小写不同、加了空白、白名单外字符串都不放行", () => {
    for (const id of SPOKEN_LANGUAGE_IDS) {
      expect(isSpokenLanguageId(id)).toBe(true);
    }
    expect(isSpokenLanguageId("EN")).toBe(false);
    expect(isSpokenLanguageId(" en ")).toBe(false);
    expect(isSpokenLanguageId("en,zh")).toBe(false);
    expect(isSpokenLanguageId("fr")).toBe(false);
  });
});
