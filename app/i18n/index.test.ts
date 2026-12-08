import { describe, expect, it } from "vitest";

import { SUPPORTED_LANGS, dictionaries, resolveLang, t } from "./index";

describe("i18n 字典", () => {
  it("en 和 zh-CN 的键集合一致", () => {
    expect(Object.keys(dictionaries["zh-CN"]).sort()).toEqual(
      Object.keys(dictionaries.en).sort(),
    );
  });

  it("每个键在每种语言下都有非空文案", () => {
    for (const lang of SUPPORTED_LANGS) {
      for (const [key, message] of Object.entries(dictionaries[lang])) {
        expect(message, `${lang} 缺少 ${key}`).toMatch(/\S/);
      }
    }
  });

  it("resolveLang 对未知语言回落到 en", () => {
    expect(resolveLang("fr")).toBe("en");
    expect(resolveLang(undefined)).toBe("en");
  });

  it("resolveLang 接受支持的语言", () => {
    expect(resolveLang("zh-CN")).toBe("zh-CN");
    expect(resolveLang("en")).toBe("en");
  });

  it("Grab 的 zh-CN 译名是「抢单」", () => {
    expect(t("zh-CN", "common.term.grab")).toBe("抢单");
  });

  it("默认语言是英文", () => {
    expect(t("en", "common.term.grab")).toBe("Grab");
  });

  it("en 的标点键不含全角字符，zh-CN 用全角", () => {
    const fullWidth = /[\uFF00-\uFFEF\u3000-\u303F]/;
    for (const key of [
      "common.punct.colon",
      "common.punct.openParen",
      "common.punct.closeParen",
    ] as const) {
      expect(t("en", key)).not.toMatch(fullWidth);
      expect(t("zh-CN", key)).toMatch(fullWidth);
    }
    expect(t("en", "common.punct.colon")).toBe(": ");
  });
});
