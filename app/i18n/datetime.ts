// 日期时间的新西兰本地展示（MASTER.md：用 Intl.DateTimeFormat，时区
// Pacific/Auckland；仓库不引日期库，Intl 按运行环境时区数据换算）。
// 标点随语言走（中文全角、英文半角），与字典的约定一致。
import type { Lang } from "./index";

// 导出供 nz-time.ts（本地时间 → UTC 换算）复用：时区名全仓只写这一处。
export const TIME_ZONE = "Pacific/Auckland";

/** 界面语言 → Intl locale（en → en-NZ、zh-CN → zh-CN）。
 * 导出供 money.ts 等展示模块复用：locale 映射全仓只写这一处。 */
export function localeOf(lang: Lang): string {
  switch (lang) {
    case "en":
      return "en-NZ";
    case "zh-CN":
      return "zh-CN";
  }
}

/** 中文两种语言共用同一套标点 / 小时制规则（全角分隔、24 小时制）。 */
export function isChinese(lang: Lang): boolean {
  return lang !== "en";
}

// Intl.DateTimeFormat 实例记忆（#3299 / #3359）：构造实例是每请求可观的
// 同步 CPU 开销，实例本身无状态、可跨请求安全复用。locale 与选项都随代码
// 固定、不随请求变化，不是业务数据缓存——多实例约定不受影响（#3359 已
// 确认）。键必须包含全部影响输出的参数（用途、locale、时区），否则中英文
// 或 UTC / 奥克兰会串；组合有限（locale × 时区 × 用途），不需要上限。
const FORMATTERS = new Map<string, Intl.DateTimeFormat>();

function cachedFormatter(
  kind: string,
  locale: string,
  timeZone: string,
  options: Intl.DateTimeFormatOptions,
): Intl.DateTimeFormat {
  // 选项也进键：选项现在由 kind + locale 唯一决定，但日后新增语言或改选项时
  // 不能靠这个隐含约定（键漏选项会让不同格式串用同一个实例）。
  const key = `${kind}|${locale}|${timeZone}|${JSON.stringify(options)}`;
  const hit = FORMATTERS.get(key);
  if (hit !== undefined) return hit;
  // timeZone 放在最后：实例用的时区必须与键里的一致。
  const formatter = new Intl.DateTimeFormat(locale, { ...options, timeZone });
  FORMATTERS.set(key, formatter);
  return formatter;
}

// localDayKey 的 locale 与时区固定，常量实例即可（不走上面的 Map）。
const DAY_KEY_FORMATTER = new Intl.DateTimeFormat("en-CA", {
  timeZone: TIME_ZONE,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

/** 奥克兰本地的年月日（YYYY-MM-DD），用于判断窗口是否同一天。 */
export function localDayKey(date: Date): string {
  return DAY_KEY_FORMATTER.format(date);
}

/** 时刻的本地时间部分（时间窗口同一天的终点只写这一段）。 */
function timeFormatOf(lang: Lang): Intl.DateTimeFormat {
  const locale = localeOf(lang);
  // 中文界面用 24 小时制且补零（09:00）；en-NZ 保持本地习惯的 9:00 am。
  // 中文显式 hourCycle: "h23"，不依赖 Intl 的默认小时制。
  return cachedFormatter(
    "time",
    locale,
    TIME_ZONE,
    isChinese(lang)
      ? { hour: "2-digit", minute: "2-digit", hourCycle: "h23" }
      : { hour: "numeric", minute: "2-digit" },
  );
}

/**
 * 时间窗口的本地展示串：同一天只写一次日期（「9 Jan 2027, 9:00 am –
 * 11:00 am」），跨日两边都带日期。夏令时（NZDT / NZST）由 Intl
 * 按各时刻自动换算，不在这里写偏移量。
 */
export function formatTimeWindow(
  timeWindow: { start: Date; end: Date },
  lang: Lang,
): string {
  const rangeSeparator = isChinese(lang) ? "–" : " – ";
  const start = formatDateTime(timeWindow.start, lang);
  const sameDay =
    localDayKey(timeWindow.start) === localDayKey(timeWindow.end);
  const end = sameDay
    ? timeFormatOf(lang).format(timeWindow.end)
    : formatDateTime(timeWindow.end, lang);
  return `${start}${rangeSeparator}${end}`;
}

/** 年月日的 Intl 选项：formatDateTime 的日期部分与 formatDayKey 共用，
 * 日期样式（「12 Mar 2027」/「2027年3月12日」）两种展示保持一致。 */
function dayFormatOf(lang: Lang, timeZone: string): Intl.DateTimeFormat {
  return cachedFormatter("day", localeOf(lang), timeZone, {
    year: "numeric",
    month: "short",
    day: "numeric",
  });
}

/**
 * 单个时刻的本地展示串（Assignment Timeline 的时间戳、时间窗口的起点
 * 等）：「日期 + 时间」，夏令时由 Intl 按各时刻自动换算。
 */
export function formatDateTime(date: Date, lang: Lang): string {
  const dateFormat = dayFormatOf(lang, TIME_ZONE);
  const listSeparator = isChinese(lang) ? " " : ", ";
  return `${dateFormat.format(date)}${listSeparator}${timeFormatOf(lang).format(date)}`;
}

/**
 * 可签到时刻的展示（#1619，GLOSSARY「Check-in」）：与当前时刻同一天时
 * 只写时间（#1619 decided B：可签到时刻常不在今天，一律只写时分会让人
 * 误以为今天就能签），跨天带日期（formatDateTime）。
 */
export function formatCheckInOpensAt(
  opensAt: Date,
  now: Date,
  lang: Lang,
): string {
  const sameDay = localDayKey(opensAt) === localDayKey(now);
  return sameDay
    ? timeFormatOf(lang).format(opensAt)
    : formatDateTime(opensAt, lang);
}

/**
 * dayKey（localDayKey 的产物，YYYY-MM-DD）的展示串。dayKey 本身没有
 * 时刻：按 UTC 构造、按 UTC 格式化，不走 Pacific/Auckland 换算（按
 * 本地时区格式化会把日期推前一天，测试恰好正确只是巧合）。
 */
export function formatDayKey(dayKey: string, lang: Lang): string {
  const [year, month, day] = dayKey.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return dayFormatOf(lang, "UTC").format(date);
}
