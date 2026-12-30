// detectContentLang：用户内容（Job 标题 / 描述、完工说明、Variation 说明）
// 的原文语言识别（UAT4 X1，#2806）。按内容判语言，界面语言只在识别不出
// （没有汉字也没有拉丁字母）时兜底。恶意输入类别照 app/test/malicious-inputs.ts
// 逐类接线：识别不出的输入一律回落界面语言，不抛异常。
import { describe, expect, it } from "vitest";

import { controlChars, nonAsciiLookalikes } from "../test/malicious-inputs";
import { detectContentLang, operatorTextContent } from "./content-lang";

describe("detectContentLang", () => {
  it("纯中文 → zh-CN（界面语言是 en 也判 zh-CN）", () => {
    expect(detectContentLang("厨房的水龙头漏水，需要更换新的。", "en")).toBe(
      "zh-CN",
    );
  });

  it("纯英文 → en（界面语言是 zh-CN 也判 en）", () => {
    expect(detectContentLang("The kitchen tap is leaking.", "zh-CN")).toBe(
      "en",
    );
  });

  it("中英混排、汉字占比达到阈值 → zh-CN（验收标准 2）", () => {
    expect(detectContentLang("修水龙头 tap", "en")).toBe("zh-CN");
  });

  it("中英混排、汉字占比不到阈值 → en（验收标准 2）", () => {
    expect(detectContentLang("Fix the 水龙头 under the sink", "zh-CN")).toBe(
      "en",
    );
  });

  it("标题和描述合并判断：英文标题配中文描述，整体汉字占比过半 → zh-CN", () => {
    // 发单页把 title + "\n" + description 合起来判（标题没有单独语言字段，
    // 展示时沿用 description.lang）。
    expect(detectContentLang("Garden tidy-up\n后院大扫除，修剪树枝。", "en")).toBe(
      "zh-CN",
    );
  });

  it("空串 → 回落界面语言（验收标准 2）", () => {
    expect(detectContentLang("", "zh-CN")).toBe("zh-CN");
    expect(detectContentLang("", "en")).toBe("en");
  });

  it.each([
    { label: "只有数字", value: "123 456" },
    { label: "只有标点符号", value: "!!! ???" },
    { label: "只有 emoji", value: "🔧 🔨" },
  ])(
    "$label：汉字和拉丁字母都是 0 → 回落界面语言（验收标准 2）",
    ({ value }) => {
      expect(detectContentLang(value, "zh-CN")).toBe("zh-CN");
      expect(detectContentLang(value, "en")).toBe("en");
    },
  );

  // 恶意输入类别照共用用例集接线（#119）：纯控制字符不计入任何文字 →
  // 回落界面语言，不抛异常。
  it.each(controlChars.filter(({ value }) => !/[A-Za-z]/.test(value)))(
    "$label：不计入任何文字 → 回落界面语言",
    ({ value }) => {
      expect(detectContentLang(value, "zh-CN")).toBe("zh-CN");
      expect(detectContentLang(value, "en")).toBe("en");
    },
  );

  // 控制字符夹在 ASCII 字母中间：控制字符不计入、字母计入 → 判 en。
  it.each(controlChars.filter(({ value }) => /[A-Za-z]/.test(value)))(
    "$label：控制字符不计入、ASCII 字母计入 → en",
    ({ value }) => {
      expect(detectContentLang(value, "zh-CN")).toBe("en");
    },
  );

  // 全角斜杠等近形字符不是拉丁字母也不计入 → 回落界面语言。
  it.each(nonAsciiLookalikes.filter(({ value }) => !/[A-Za-z]/.test(value)))(
    "$label：全角近形字符不计入 → 回落界面语言",
    ({ value }) => {
      expect(detectContentLang(value, "zh-CN")).toBe("zh-CN");
      expect(detectContentLang(value, "en")).toBe("en");
    },
  );

  // 带 ASCII 字母的近形字符组合：全角字符不计入，字母计入 → 判 en。
  it.each(nonAsciiLookalikes.filter(({ value }) => /[A-Za-z]/.test(value)))(
    "$label：全角字符不计入、ASCII 字母计入 → en",
    ({ value }) => {
      expect(detectContentLang(value, "zh-CN")).toBe("en");
    },
  );
});

// 运营写的文字（Ban 理由，#3533）拼成 LocalizedText：运营端不存语言，
// 展示时推断；识别不出回落阅读者的界面语言（翻译层视为同语言、不调上游）。
describe("operatorTextContent", () => {
  it("中文理由 → lang zh-CN（阅读者界面语言是 en 也判 zh-CN）", () => {
    expect(
      operatorTextContent("多次接单后无故缺席，暂停接单。", "en"),
    ).toEqual({ text: "多次接单后无故缺席，暂停接单。", lang: "zh-CN" });
  });

  it("英文理由 → lang en（阅读者界面语言是 zh-CN 也判 en）", () => {
    expect(
      operatorTextContent("Repeated no-shows after acceptance.", "zh-CN"),
    ).toEqual({ text: "Repeated no-shows after acceptance.", lang: "en" });
  });

  it("识别不出语言（纯标点与数字）→ 回落 Worker 界面语言", () => {
    expect(operatorTextContent("!!! 123", "zh-CN")).toEqual({
      text: "!!! 123",
      lang: "zh-CN",
    });
    expect(operatorTextContent("!!! 123", "en")).toEqual({
      text: "!!! 123",
      lang: "en",
    });
  });

  it("空串 → 回落 Worker 界面语言", () => {
    expect(operatorTextContent("", "zh-CN")).toEqual({
      text: "",
      lang: "zh-CN",
    });
    expect(operatorTextContent("", "en")).toEqual({ text: "", lang: "en" });
  });
});
