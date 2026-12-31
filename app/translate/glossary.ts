// 领域术语表与保留词（#3303，G2 I18N-017 / G3 VAR-005）：机器翻译会错译
// 领域词（grab →「取货」、open home →「开放房屋」、mow 与 trim 都成
// 「修剪」、「绿色垃圾」→ litter），金额被翻成人民币口径（「五十元」→
// fifty yuan）。Google 翻译 v2 Basic 没有 glossary 资源（那是 v3
// Advanced），这里用 translate="no" 的 span 实现：命中的术语替换成带
// 固定译法的 span、其余文字做 HTML 转义，调用方按 format=html 送翻——
// Google 原样保留 span 内文，只翻其余部分；返回后 unprotect 去掉 span、
// 反转义，缓存与页面拿到的仍是纯文本。固定译法按 GLOSSARY.md /
// app/i18n/terms.ts 的口径（Grab 中文界面叫「抢单」），其余词 GLOSSARY
// 没有，按 #3303、#3666、#3676 议题定死。金额只在 en 方向保护：平台只有
// NZ$（ADR 0004 价格透明），不做人民币口径。

/** 同一术语的一组写法与固定译法。 */
export interface GlossaryGroup {
  /** 原文的各写法（含常见变形）。 */
  readonly terms: readonly string[];
  /** 固定译法：包进 translate="no" 的 span，Google 原样保留。 */
  readonly fixed: string;
}

/**
 * 术语表，按目标语言分两张表：`zh-CN` 是英文术语（目标中文时按英文词
 * 边界、不区分大小写匹配），`en` 是中文术语（没有词边界概念，整串
 * 匹配）。其他目标语言不套术语表。
 */
export const GLOSSARY: Readonly<
  Record<"zh-CN" | "en", readonly GlossaryGroup[]>
> = {
  "zh-CN": [
    { terms: ["open home"], fixed: "开放看房" },
    { terms: ["green waste"], fixed: "园林垃圾" },
    { terms: ["grab", "grabbed", "grabbing"], fixed: "抢单" },
    // #3666：Ban 理由里的 ban 曾被机翻成「禁赛」（NOTI-064），固定为「封禁」。
    { terms: ["ban", "bans", "banned"], fixed: "封禁" },
    { terms: ["mow", "mowing"], fixed: "割草" },
    { terms: ["trim", "trimming"], fixed: "修剪" },
    // #3676：Credential 名称按 credential_types.names 的中文名（#492）固定，
    // 机翻会把 gasfitter licence 翻成「燃气工 licence」这类残留。带 licensed
    // 写法（Credential 英文名是 "Licensed Gasfitter" 等），不剩 licensed
    // 单独翻成「持牌」再拼出「持牌持牌燃气工」。长词优先由 compileTerms
    // 保证：licensed gasfitter / gasfitter licence 整体命中，不被 gasfitter 拆开。
    {
      terms: [
        "licensed gasfitter",
        "gasfitter licence",
        "gasfitter",
        "gas fitter",
      ],
      fixed: "持牌燃气工",
    },
    { terms: ["licensed plumber", "plumber"], fixed: "持牌水管工" },
    { terms: ["licensed electrician", "electrician"], fixed: "持牌电工" },
    // 专有名词，中文界面也保留原文（与 credential_types.names 一致）。
    { terms: ["police vetting"], fixed: "Police Vetting" },
  ],
  en: [
    { terms: ["绿色垃圾", "园林垃圾"], fixed: "green waste" },
    { terms: ["开放看房"], fixed: "open home" },
    { terms: ["割草"], fixed: "mow" },
    { terms: ["修剪"], fixed: "trim" },
    { terms: ["抢单"], fixed: "grab" },
  ],
};

/** 编译好的一条术语：命中区间替换成 fixed 的 span。 */
interface CompiledTerm {
  readonly regex: RegExp;
  readonly fixed: string;
}

/**
 * 编译好的金额模式（只用于目标 en）：数字 + 元/块（钱）。
 * 单独的「块」后面紧跟汉字时多半是量词（「清理两块草坪」「一块地」），不当金额；
 * 「块钱」「元」不受这条限制。
 * 数字前面带否定后顾：前一个字符是数字、万、亿、小数点、逗号或中文数字时整段不保护，
 * 避免「一万五千元」被截成「五千元」得出错的金额；超出范围的写法原样送翻。
 */
const MONEY_REGEX =
  /(?<![\d万亿.,零一二两三四五六七八九十百千])((?:\d+(?:,\d{3})*(?:\.\d+)?)|[零一二两三四五六七八九十百千]+)(块钱|块(?![\u4e00-\u9fff])|元)/g;

const CHINESE_DIGITS: Record<string, number> = {
  零: 0,
  一: 1,
  二: 2,
  两: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  七: 7,
  八: 8,
  九: 9,
};
const CHINESE_UNITS: Record<string, number> = { 十: 10, 百: 100, 千: 1000 };

/**
 * 中文数字（零到九千九百九十九，含口语的「两」）→ 数值。一万及以上不
 * 支持（万字不进匹配），带进位的写法按「数字×位值累加」解析。
 */
function chineseNumeralToNumber(text: string): number {
  let total = 0;
  let value = 0;
  for (const ch of text) {
    const digit = CHINESE_DIGITS[ch];
    if (digit !== undefined) {
      value = digit;
      continue;
    }
    const unit = CHINESE_UNITS[ch];
    if (unit === undefined) {
      return Number.NaN;
    }
    // 「十」单独出现是 10，不是 0×10。
    if (value === 0) {
      value = 1;
    }
    total += value * unit;
    value = 0;
  }
  return total + value;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function fromCodePointSafe(match: string, codePoint: number): string {
  return codePoint <= 0x10ffff ? String.fromCodePoint(codePoint) : match;
}

function unescapeHtml(html: string): string {
  return html
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&#39;", "'")
    // 数字实体：Google 在 html 格式下可能把撇号等字符返回成 &#NNN; / &#xHH;。
    .replace(/&#(\d+);/g, (match, dec: string) => fromCodePointSafe(match, Number(dec)))
    .replace(/&#x([0-9a-f]+);/gi, (match, hex: string) =>
      fromCodePointSafe(match, Number.parseInt(hex, 16)),
    )
    // &amp; 最后还原，避免二次解码出别的实体。
    .replaceAll("&amp;", "&");
}

/** 命中区间：原文的 [start, end) 替换成 fixed 的 span。 */
interface ProtectedRange {
  readonly start: number;
  readonly end: number;
  readonly fixed: string;
}

/** 把一张方向表编译成正则列表：zh-CN 目标按英文词边界、不区分大小写。 */
function compileTerms(
  groups: readonly GlossaryGroup[],
  wordBoundary: boolean,
): readonly CompiledTerm[] {
  const compiled = groups.flatMap((group) =>
    group.terms.map((term) => {
      const pattern = wordBoundary
        ? `\\b${escapeRegExp(term)}\\b`
        : escapeRegExp(term);
      return {
        regex: new RegExp(pattern, wordBoundary ? "gi" : "g"),
        fixed: group.fixed,
      };
    }),
  );
  // 长词优先：open home 要整体命中，不能被更短的词拆开。
  return compiled.sort((a, b) => b.regex.source.length - a.regex.source.length);
}

const COMPILED_TERMS: ReadonlyMap<string, readonly CompiledTerm[]> = new Map(
  Object.entries(GLOSSARY).map(([target, groups]) => [
    target,
    compileTerms(groups, target === "zh-CN"),
  ]),
);

/** 收集一段原文里所有要保护的区间（术语 + 金额）。 */
function collectRanges(text: string, toLang: string): ProtectedRange[] {
  const ranges: ProtectedRange[] = [];
  for (const { regex, fixed } of COMPILED_TERMS.get(toLang) ?? []) {
    for (const match of text.matchAll(regex)) {
      const start = match.index;
      if (start === undefined) {
        continue;
      }
      ranges.push({ start, end: start + match[0].length, fixed });
    }
  }
  // 金额（VAR-005）只在 en 方向保护；中文数字解析不了的写法不保护。
  if (toLang === "en") {
    for (const match of text.matchAll(MONEY_REGEX)) {
      const start = match.index;
      if (start === undefined) {
        continue;
      }
      const numeral = match[1] ?? "";
      const amount = /^\d/.test(numeral)
        ? numeral
        : chineseNumeralToNumber(numeral);
      if (Number.isNaN(amount)) {
        continue;
      }
      ranges.push({
        start,
        end: start + match[0].length,
        fixed: `NZ$${amount}`,
      });
    }
  }
  return ranges;
}

/**
 * 翻译前的保护：命中的术语 / 金额替换成 `<span translate="no">固定译法
 * </span>`，其余文字做 HTML 转义。protectedCount 是实际包出的 span 数，
 * 调用方只在大于 0 时按 html 格式送翻。重叠命中时先出现的（更长的）
 * 优先。
 */
export function protectTerms(
  text: string,
  toLang: string,
): { html: string; protectedCount: number } {
  const ranges = collectRanges(text, toLang);
  if (ranges.length === 0) {
    return { html: escapeHtml(text), protectedCount: 0 };
  }
  ranges.sort((a, b) => a.start - b.start || b.end - a.end);
  let html = "";
  let cursor = 0;
  let protectedCount = 0;
  for (const range of ranges) {
    if (range.start < cursor) {
      continue;
    }
    html += escapeHtml(text.slice(cursor, range.start));
    html += `<span translate="no">${range.fixed}</span>`;
    cursor = range.end;
    protectedCount += 1;
  }
  html += escapeHtml(text.slice(cursor));
  // html 格式下 Google 把 \n 当普通空白，常合并成空格或直接去掉——多行
  // 描述会糊成一段。换行转成 <br> 送翻，unprotect 再还原。span 内的固定
  // 译法没有换行，不受影响；没命中术语的路径走 text 格式，换行原样保留。
  html = html.replace(/\r?\n/g, "<br>");
  return { html, protectedCount };
}

/**
 * 翻译后的还原：去掉 translate="no" 的 span 只留内文，再反转义。属性
 * 引号两种写法都认（上游改写引号时兜底）；原文里长得像 span 的文字
 * （发出前已被转义）不受影响——先去 span、后反转义。
 */
export function unprotect(html: string): string {
  // 先把 protectTerms 转出的 <br>（及 Google 可能改写的 <br/>、<br />）
  // 还原成换行；原文里的字面 "<br>" 发出前已转义成 &lt;br&gt;，不受影响。
  const withNewlines = html.replace(/<br\s*\/?>/gi, "\n");
  const withoutSpans = withNewlines.replace(
    /<span\s+translate=(?:"no"|'no')\s*>([\s\S]*?)<\/span>/gi,
    (_match, inner: string) => inner,
  );
  // 兜底：上游改写了 span（加属性、拆成别的标签）时上面的正则认不出，
  // 残留标签不能漏给用户。原文的 < 发出前都已转义，这里剩下的标签只可能
  // 来自上游，一律去掉只留文字。
  const withoutTags = withoutSpans.replace(/<\/?[a-z][^>]*>/gi, "");
  return unescapeHtml(withoutTags);
}
