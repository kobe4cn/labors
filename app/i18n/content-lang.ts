// 用户内容的原文语言识别（UAT4 X1，#2806）：Job 标题 / 描述、完工说明、
// Variation 说明按内容判语言，而不是按提交时的界面语言——英文界面发中文
// 单存成 en，中文界面反而显示「机器翻译 / 查看原文」。界面语言只在内容里
// 既没有汉字也没有拉丁字母（识别不出）时兜底。
import type { LocalizedText } from "../core/ports";
import type { Lang } from "./index";

const HAN_SCRIPT = /\p{Script=Han}/u;
const LATIN_SCRIPT = /\p{Script=Latin}/u;

/**
 * 汉字占「汉字 + 拉丁字母」的比例达到这个值判中文。阈值取 0.3：一个汉字
 * 的信息量约等于几个英文字母——「修水龙头 tap」判 zh-CN，
 * 「Fix the 水龙头 under the sink」判 en。
 */
const HAN_RATIO_THRESHOLD = 0.3;

/**
 * 判断用户内容的原文语言。只统计两类字符：汉字（\p{Script=Han}）记 han、
 * 拉丁字母（\p{Script=Latin}）记 latin，数字、标点、空白、emoji、其他文字
 * 都不计。han + latin === 0 时返回 fallback（界面语言）；han / (han + latin)
 * >= 0.3 返回 "zh-CN"，否则返回 "en"。只返回 SUPPORTED_LANGS 里的值
 * （"en" | "zh-CN"），不产出 "zh"。
 */
export function detectContentLang(text: string, fallback: Lang): Lang {
  let han = 0;
  let latin = 0;
  // for…of 按码点遍历；不用带 g 标志的正则反复 test（lastIndex 会残留）。
  for (const char of text) {
    if (HAN_SCRIPT.test(char)) {
      han += 1;
    } else if (LATIN_SCRIPT.test(char)) {
      latin += 1;
    }
  }
  if (han + latin === 0) {
    return fallback;
  }
  return han / (han + latin) >= HAN_RATIO_THRESHOLD ? "zh-CN" : "en";
}

/**
 * 运营写的文字（Ban 理由，#3533）拼成 LocalizedText：运营端没有存原文
 * 语言，展示时按内容推断。识别不出（纯数字、标点、控制字符等）回落
 * 阅读者的界面语言——阅读者语言进入 LocalizedText 后，TranslateContent
 * 视为同语言、不调翻译上游，页面直接显示原文。
 */
export function operatorTextContent(
  text: string,
  viewerLang: Lang,
): LocalizedText {
  return { text, lang: detectContentLang(text, viewerLang) };
}
