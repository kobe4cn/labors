// polishTranslation 的行为契约（VAR-005）：机翻结果的空白与标点规整——
// 所有目标语言合并连续空白、去首尾空白（换行保留）；英文目标再去掉
// `, ; : ! ?` 前面的空格。只作用在译文上，原文不经过这个函数。
// alignWithSource 的行为契约（I18N-012/018）：对照原文规整译文——en 目标
// 首字母大写、句末标点跟随原文；所有目标语言删掉「原文成对而译文不成对」
// 的标签文本，不出现残缺标签。同样只作用在译文上。
import { describe, expect, it } from "vitest";

import type { Lang } from "../i18n";
import { allMaliciousStrings } from "../test/malicious-inputs";
import { alignWithSource, polishTranslation } from "./translation-polish";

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

describe("alignWithSource", () => {
  const cases: Array<{
    label: string;
    to: Lang;
    source: string;
    translated: string;
    want: string;
  }> = [
    {
      label: "I18N-012 原句：首字母大写、原文无句末标点时去掉译文多出的句号",
      to: "en",
      source: "修剪院子里的树篱并清理落叶",
      translated: "trim the hedges in the yard and clear away the fallen leaves.",
      want: "Trim the hedges in the yard and clear away the fallen leaves",
    },
    {
      label: "原文以「。」结尾时译文保留句末的句号（只大写首字母）",
      to: "en",
      source: "修剪院子里的树篱并清理落叶。",
      translated: "trim the hedges in the yard and clear away the fallen leaves.",
      want: "Trim the hedges in the yard and clear away the fallen leaves.",
    },
    {
      label: "原文以「！」结尾时译文保留句末的叹号",
      to: "en",
      source: "现在就清理屋檐！",
      translated: "clear the gutters right now!",
      want: "Clear the gutters right now!",
    },
    {
      label: "原文首字符是小写拉丁字母（eBay）时译文不大写",
      to: "en",
      source: "eBay 上买的梯子明天送到",
      translated: "ebay ladder arrives tomorrow",
      want: "ebay ladder arrives tomorrow",
    },
    {
      label: "译文以「...」结尾且原文无句末标点时不去句号（仍大写首字母）",
      to: "en",
      source: "修剪院子",
      translated: "trim the yard...",
      want: "Trim the yard...",
    },
    {
      label: "zh-CN 目标不做大小写与句号处理",
      to: "zh-CN",
      source: "修剪院子",
      translated: "trim the yard.",
      want: "trim the yard.",
    },
    {
      label: "I18N-018 原句：译文丢了开标签时删掉残缺的闭标签",
      to: "zh-CN",
      source: "Clear the gutters <b>now</b>",
      translated: "立即清理屋檐排水沟</b>",
      want: "立即清理屋檐排水沟",
    },
    {
      label: "原文和译文的标签都成对时原样保留",
      to: "zh-CN",
      source: "Clear the gutters <b>now</b>",
      translated: "立即清理屋檐排水沟<b>现在</b>",
      want: "立即清理屋檐排水沟<b>现在</b>",
    },
    {
      label: "译文有而原文没有的成对标签保留（上游自己加的不动）",
      to: "zh-CN",
      source: "Clear the gutters",
      translated: "立即清理<b>屋檐</b>排水沟",
      want: "立即清理<b>屋檐</b>排水沟",
    },
    {
      label: "原文里的标签本身不成对时译文不动",
      to: "zh-CN",
      source: "Clear the gutters </b>",
      translated: "立即清理屋檐排水沟</b>",
      want: "立即清理屋檐排水沟</b>",
    },
    {
      label: "标签名大小写不同也算同名（</B> 对 <b>）",
      to: "zh-CN",
      source: "Clear the gutters <b>now</b>",
      translated: "立即清理屋檐排水沟</B>",
      want: "立即清理屋檐排水沟",
    },
    {
      label: "en 目标：删残缺标签、合并多出的空白后再大写与去句号",
      to: "en",
      source: "Clear the gutters <b>now</b>",
      translated: "clear the gutters </b> right now.",
      want: "Clear the gutters right now",
    },
  ];

  it.each(cases)("$label", ({ to, source, translated, want }) => {
    expect(alignWithSource(translated, source, to)).toBe(want);
  });

  it("译文与原文都干净（原文带句末标点、首字母已大写）时原样返回", () => {
    const source = "清理屋檐。";
    const translated = "Clean the gutters.";
    expect(alignWithSource(translated, source, "en")).toBe(translated);
  });

  // 规整函数要吃下任何用户内容（Job 标题、描述）而不抛错、返回字符串：
  // 恶意输入当译文和当原文各过一遍。
  it.each(allMaliciousStrings)(
    "恶意输入当译文不抛错：$label",
    ({ value }) => {
      expect(typeof alignWithSource(value, "清理屋檐", "en")).toBe("string");
    },
  );

  it.each(allMaliciousStrings)(
    "恶意输入当原文不抛错：$label",
    ({ value }) => {
      expect(typeof alignWithSource("trim the yard.", value, "en")).toBe(
        "string",
      );
    },
  );
});
