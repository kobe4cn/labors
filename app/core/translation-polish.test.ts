// polishTranslation 的行为契约（VAR-005）：机翻结果的空白与标点规整——
// 所有目标语言合并连续空白、去首尾空白（换行保留）；英文目标再去掉
// `, ; : ! ?` 前面的空格。只作用在译文上，原文不经过这个函数。
import { describe, expect, it } from "vitest";

import type { Lang } from "../i18n";
import { polishTranslation } from "./translation-polish";

describe("polishTranslation", () => {
  const cases: Array<{
    label: string;
    to: Lang;
    text: string;
    want: string;
  }> = [
    {
      label: "VAR-005 原句：分号前的空格去掉",
      to: "en",
      text: "Two more trees were found on site that needed trim ; an additional NZ$50 was required.",
      want: "Two more trees were found on site that needed trim; an additional NZ$50 was required.",
    },
    {
      label: "逗号前的空格去掉",
      to: "en",
      text: "I will bring the ladder , please prepare the saw.",
      want: "I will bring the ladder, please prepare the saw.",
    },
    {
      label: "冒号前的空格去掉",
      to: "en",
      text: "Note : the gate is locked",
      want: "Note: the gate is locked",
    },
    {
      label: "感叹号前的空格去掉",
      to: "en",
      text: "All done !",
      want: "All done!",
    },
    {
      label: "问号前的空格去掉",
      to: "en",
      text: "When will you arrive ?",
      want: "When will you arrive?",
    },
    {
      label: "TAB 在标点前同样去掉",
      to: "en",
      text: "trim\t;",
      want: "trim;",
    },
    {
      label: "连续空白合并成一个空格",
      to: "en",
      text: "a   b \t c",
      want: "a b c",
    },
    {
      label: "首尾空白去掉",
      to: "en",
      text: "  hello world  ",
      want: "hello world",
    },
    {
      label: "换行保留：行内空白规整、行间不合并",
      to: "en",
      text: "First line \n  second line",
      want: "First line\nsecond line",
    },
    {
      label: "zh-CN 只做空白合并与 trim：标点前的空格不动",
      to: "zh-CN",
      text: "你 好 ,   世界 !",
      want: "你 好 , 世界 !",
    },
    {
      label: "zh-CN 首尾空白去掉、连续空白合并",
      to: "zh-CN",
      text: "  你好   世界  ",
      want: "你好 世界",
    },
    {
      label: "zh-CN 换行同样保留",
      to: "zh-CN",
      text: "第一行 \n  第二行",
      want: "第一行\n第二行",
    },
  ];

  it.each(cases)("$label", ({ to, text, want }) => {
    expect(polishTranslation(text, to)).toBe(want);
  });

  it("英文目标：标点前没有空格的原样译文不变", () => {
    const text = "Already clean, no changes: done!";
    expect(polishTranslation(text, "en")).toBe(text);
  });
});
