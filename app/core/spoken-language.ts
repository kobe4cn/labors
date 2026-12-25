/**
 * 会说的语言白名单（#2813，UAT 第四轮 Q4）：Worker 资料里声明的
 * 「会说的语言」。取值由平台预置（UAT 用户拍板的 9 个），没有后台新增
 * 入口；要加新项时改这里的白名单（校验在 core 层，表结构只存 jsonb）。
 * id 用 ISO 639-1，只有「其他」用 other；显示名不放这里，放 i18n
 * 字典（#2814 做）。不是身份信息，不用于资格核验。
 */

export const SPOKEN_LANGUAGE_IDS = [
  "en",
  "zh",
  "mi",
  "sm",
  "to",
  "hi",
  "tl",
  "ko",
  "other",
] as const;

export type SpokenLanguageId = (typeof SPOKEN_LANGUAGE_IDS)[number];

const SPOKEN_LANGUAGE_ID_SET: ReadonlySet<string> = new Set(
  SPOKEN_LANGUAGE_IDS,
);

/** 是否为预置的「会说的语言」id；表单提交的值先过这一关再用。 */
export function isSpokenLanguageId(x: unknown): x is SpokenLanguageId {
  return typeof x === "string" && SPOKEN_LANGUAGE_ID_SET.has(x);
}
