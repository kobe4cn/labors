import type { Lang } from "../i18n";

/**
 * 机翻结果的空白与标点规整（VAR-005）：上游机翻会在英文标点前多一个
 * 空格（「trim ;」）、留连续空白或首尾空白。只作用在译文上——由
 * translation.ts 在写缓存和缓存命中处调用，原文不经过这个函数。所有
 * 目标语言：连续空格 / TAB 合并成一个空格、每行首尾与整体首尾去空白，
 * 换行保留（glossary 的 unprotect 会把 <br> 还原成换行，多行结构不能
 * 合并）；英文目标再去掉 `, ; : ! ?` 前面的空格——中文目标的标点是
 * 全角、没有这个问题，只做空白合并与 trim。
 */
const PUNCT_WITH_LEADING_SPACE = /[ \t]+([,;:!?])/g;
const SPACES_AND_TABS = /[ \t]+/g;

export function polishTranslation(text: string, to: Lang): string {
  const merged = text.replace(SPACES_AND_TABS, " ");
  const trimmed = merged
    .split("\n")
    .map((line) => line.trim())
    .join("\n");
  if (to === "en") {
    return trimmed.replace(PUNCT_WITH_LEADING_SPACE, "$1");
  }
  return trimmed;
}
