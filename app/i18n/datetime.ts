// 日期时间的新西兰本地展示（MASTER.md：用 Intl.DateTimeFormat，时区
// Pacific/Auckland；仓库不引日期库，Intl 按运行环境时区数据换算）。
// 标点随语言走（中文全角、英文半角），与字典的约定一致。
import type { Lang } from "./index";

// 导出供 nz-time.ts（本地时间 → UTC 换算）复用：时区名全仓只写这一处。
export const TIME_ZONE = "Pacific/Auckland";

function localeOf(lang: Lang): string {
  return lang === "en" ? "en-NZ" : "zh-CN";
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

/**
 * 时间窗口的本地展示串：同一天只写一次日期（「9 Jan 2027, 9:00 am –
 * 11:00 am」），跨日两边都带日期。夏令时（NZDT / NZST）由 Intl
 * 按各时刻自动换算，不在这里写偏移量。
 */
export function formatTimeWindow(
  timeWindow: { start: Date; end: Date },
  lang: Lang,
): string {
  const locale = localeOf(lang);
  const dateFormat = new Intl.DateTimeFormat(locale, {
    timeZone: TIME_ZONE,
    year: "numeric",
    month: "short",
    day: "numeric",
  });
  const timeFormat = new Intl.DateTimeFormat(locale, {
    timeZone: TIME_ZONE,
    // 中文界面用 24 小时制且补零（09:00）；en-NZ 保持本地习惯的 9:00 am。
    hour: lang === "zh-CN" ? "2-digit" : "numeric",
    minute: "2-digit",
  });
  const listSeparator = lang === "zh-CN" ? " " : ", ";
  const rangeSeparator = lang === "zh-CN" ? "–" : " – ";
  const start = `${dateFormat.format(timeWindow.start)}${listSeparator}${timeFormat.format(timeWindow.start)}`;
  const endSameDay = timeFormat.format(timeWindow.end);
  const endCrossDay = `${dateFormat.format(timeWindow.end)}${listSeparator}${endSameDay}`;
  const sameDay =
    localDayKey(timeWindow.start) === localDayKey(timeWindow.end);
  return `${start}${rangeSeparator}${sameDay ? endSameDay : endCrossDay}`;
}

/**
 * 单个时刻的本地展示串（Assignment Timeline 的时间戳等）：「日期 + 时间」
 * 与 formatTimeWindow 起点的写法一致（同样的日期与时间选项、同样的
 * 标点），夏令时由 Intl 按各时刻自动换算。
 */
export function formatDateTime(date: Date, lang: Lang): string {
  const locale = localeOf(lang);
  const dateFormat = new Intl.DateTimeFormat(locale, {
    timeZone: TIME_ZONE,
    year: "numeric",
    month: "short",
    day: "numeric",
  });
  const timeFormat = new Intl.DateTimeFormat(locale, {
    timeZone: TIME_ZONE,
    // 中文界面用 24 小时制且补零（09:00）；en-NZ 保持本地习惯的 9:00 am。
    hour: lang === "zh-CN" ? "2-digit" : "numeric",
    minute: "2-digit",
  });
  const listSeparator = lang === "zh-CN" ? " " : ", ";
  return `${dateFormat.format(date)}${listSeparator}${timeFormat.format(date)}`;
}
