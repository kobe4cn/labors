// 日期时间的新西兰本地展示（MASTER.md：用 Intl.DateTimeFormat，时区
// Pacific/Auckland；仓库不引日期库，Intl 按运行环境时区数据换算）。
// 标点随语言走（中文全角、英文半角），与字典的约定一致。
import type { Lang } from "./index";

// 导出供 nz-time.ts（本地时间 → UTC 换算）复用：时区名全仓只写这一处。
export const TIME_ZONE = "Pacific/Auckland";

/** 界面语言 → Intl locale（en → en-NZ、zh-CN → zh-CN、zh-TW → zh-TW）。
 * 导出供 money.ts 等展示模块复用：locale 映射全仓只写这一处。 */
export function localeOf(lang: Lang): string {
  switch (lang) {
    case "en":
      return "en-NZ";
    case "zh-CN":
      return "zh-CN";
    case "zh-TW":
      return "zh-TW";
  }
}

/** 中文两种语言共用同一套标点 / 小时制规则（全角分隔、24 小时制）。 */
export function isChinese(lang: Lang): boolean {
  return lang !== "en";
}

/** 奥克兰本地的年月日（YYYY-MM-DD），用于判断窗口是否同一天。 */
export function localDayKey(date: Date): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: TIME_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(date);
}

/** 时刻的本地时间部分（时间窗口同一天的终点只写这一段）。 */
function timeFormatOf(lang: Lang): Intl.DateTimeFormat {
  return new Intl.DateTimeFormat(localeOf(lang), {
    timeZone: TIME_ZONE,
    // 中文界面用 24 小时制且补零（09:00）；en-NZ 保持本地习惯的 9:00 am。
    // zh-TW 的 Intl 默认是 12 小时制，两种中文都显式 hourCycle: "h23"。
    hour: isChinese(lang) ? "2-digit" : "numeric",
    minute: "2-digit",
    ...(isChinese(lang) ? { hourCycle: "h23" as const } : {}),
  });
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

/**
 * 单个时刻的本地展示串（Assignment Timeline 的时间戳、时间窗口的起点
 * 等）：「日期 + 时间」，夏令时由 Intl 按各时刻自动换算。
 */
export function formatDateTime(date: Date, lang: Lang): string {
  const dateFormat = new Intl.DateTimeFormat(localeOf(lang), {
    timeZone: TIME_ZONE,
    year: "numeric",
    month: "short",
    day: "numeric",
  });
  const listSeparator = isChinese(lang) ? " " : ", ";
  return `${dateFormat.format(date)}${listSeparator}${timeFormatOf(lang).format(date)}`;
}
