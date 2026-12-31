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

/**
 * 译文与原文的对齐规整（I18N-012/018），在 polishTranslation 之后调用：
 * 上游 Google 翻译会给无句号的原文补句号、首字母翻成小写，还会丢掉
 * 标签文本的一半（「<b>now</b>」只翻出「</b>」）——显示端按纯文本转义
 * 展示，残缺标签虽然无安全问题，但用户会看到「</b>」字样。只改译文，
 * 原文不经过这个函数。
 *
 * 所有目标语言：按标签名统计原文和译文里的开、闭标签文本，原文里成对
 * （开数等于闭数）、译文里不成对的标签名，把译文里这个名字的标签文本
 * 全部删掉（只删一半会让另一半继续悬着，成对保留则改动最小），再合并
 * 删标签多出的空白。原文本身不成对的标签名不动——拿不准哪半边是真标签，
 * 译文照原文保持一致。en 目标另做两件事：
 * - 首字母大写：译文首字符是小写拉丁字母、原文首字符不是时。原文自己
 *   小写开头（eBay、iPhone 这类专名）的口径不动。
 * - 句末标点跟随原文：原文末尾没有句末标点时，去掉译文结尾单个「.」
 *   （「...」不算，是省略号不是补的句号）。
 */
const TAG_TEXT = /<\/?([a-z][a-z0-9]*)\b[^<>]*>/gi;
const SOURCE_END_PUNCT = /[.。．!！?？…]$/;

interface TagCounts {
  open: number;
  close: number;
}

/** 按标签名统计一段文本里的开、闭标签文本数量（名字不区分大小写）。 */
function tallyTags(text: string): Map<string, TagCounts> {
  const tally = new Map<string, TagCounts>();
  for (const match of text.matchAll(TAG_TEXT)) {
    const name = match[1].toLowerCase();
    const counts = tally.get(name) ?? { open: 0, close: 0 };
    if (match[0].startsWith("</")) {
      counts.close += 1;
    } else {
      counts.open += 1;
    }
    tally.set(name, counts);
  }
  return tally;
}

/**
 * 原文里成对、译文里不成对的标签名，删掉译文里这个名字的全部标签文本。
 * 标签名只可能是 [a-z][a-z0-9]*，拼进正则不需要转义。
 */
function dropUnpairedTags(translated: string, source: string): string {
  const sourceTally = tallyTags(source);
  const translatedTally = tallyTags(translated);
  let aligned = translated;
  for (const [name, counts] of sourceTally) {
    if (counts.open !== counts.close) {
      continue;
    }
    const inTranslated = translatedTally.get(name);
    if (
      inTranslated === undefined ||
      inTranslated.open === inTranslated.close
    ) {
      continue;
    }
    aligned = aligned.replace(new RegExp(`</?${name}\\b[^<>]*>`, "gi"), "");
  }
  return aligned;
}

export function alignWithSource(
  translated: string,
  source: string,
  to: Lang,
): string {
  let aligned = dropUnpairedTags(translated, source);
  if (aligned !== translated) {
    // 删标签会留下多出的空白（「gutters </b> now」→「gutters  now」），
    // 复用同一套空白规整。
    aligned = polishTranslation(aligned, to);
  }
  if (to !== "en") {
    return aligned;
  }
  if (/^[a-z]/.test(aligned) && !/^[a-z]/.test(source)) {
    aligned = aligned.charAt(0).toUpperCase() + aligned.slice(1);
  }
  if (
    !SOURCE_END_PUNCT.test(source.replace(/\s+$/, "")) &&
    aligned.endsWith(".") &&
    !aligned.endsWith("...")
  ) {
    aligned = aligned.slice(0, -1);
  }
  return aligned;
}
