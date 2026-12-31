// Job 标题的原文语言识别（#3677，#3648 拆 2）：jobs.title 没有语言列，
// 展示时按标题内容单独识别（此前沿用 description.lang——标题英文、描述
// 中文的双语单，中文 Worker 看到的标题仍挂机翻标记）。识别不出（纯数字
// 等）回落描述的语言。
import { describe, expect, it } from "vitest";

import { allMaliciousStrings } from "../test/malicious-inputs";
import { SUPPORTED_LANGS } from "./index";
import { titleContent } from "./title-content";

describe("titleContent", () => {
  it("英文标题配 zh-CN 描述：语言按标题识别为 en，不沿用描述的语言", () => {
    expect(titleContent("Garden tidy-up", "zh-CN")).toEqual({
      text: "Garden tidy-up",
      lang: "en",
    });
  });

  it("中文标题配 en 描述：语言按标题识别为 zh-CN", () => {
    expect(titleContent("花园修剪", "en")).toEqual({
      text: "花园修剪",
      lang: "zh-CN",
    });
  });

  it("纯数字标题：识别不出，回落描述的语言", () => {
    expect(titleContent("12345", "zh-CN")).toEqual({
      text: "12345",
      lang: "zh-CN",
    });
    expect(titleContent("12345", "en")).toEqual({ text: "12345", lang: "en" });
  });

  it("描述语言是旧值 zh-TW：归一成 zh-CN 再兜底（存储值口径，resolveStoredLang）", () => {
    expect(titleContent("12345", "zh-TW")).toEqual({
      text: "12345",
      lang: "zh-CN",
    });
  });

  it("描述语言是脏值（未知串）：按 en 兜底，不抛错", () => {
    expect(titleContent("12345", "not-a-lang")).toEqual({
      text: "12345",
      lang: "en",
    });
  });

  it.each(allMaliciousStrings)(
    "恶意标题（$label）：原文原样带回、语言落在支持列表，不抛错",
    ({ value }) => {
      const result = titleContent(value, "zh-CN");
      expect(result.text).toBe(value);
      expect(SUPPORTED_LANGS).toContain(result.lang);
    },
  );
});
