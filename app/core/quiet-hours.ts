// 免打扰时段判定（#650，原 #16 验收 2）：新 Job 短信推送按 Worker 的
// 免打扰偏好跳过。时刻一律取 Pacific/Auckland 本地墙钟（日界和钟点同
// 一个时区，见 localDayKey 的约定）；区间 [start, end) 含头不含尾，
// start > end 表示跨午夜（如 22:00–07:00）。
import { TIME_ZONE } from "../i18n/datetime";

// 写法照 app/i18n/nz-time.ts 的 formatLocalWallClock：formatToParts 取
// 字段，不拼 format 的本地化串。必须 hourCycle: "h23"：hour12: false
// 在某些引擎会给出 24:xx，字符串比较就错了。
const timeOfDayFormat = new Intl.DateTimeFormat("en-CA", {
  timeZone: TIME_ZONE,
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

/**
 * 时刻的 Pacific/Auckland 本地 "HH:MM"（24 小时制、定长）。夏令时由
 * Intl 按该时刻自动换算：拨快跳过的墙钟不会出现，回拨重复的墙钟
 * 两次读数相同。
 */
export function localTimeOfDay(date: Date): string {
  const parts = timeOfDayFormat.formatToParts(date);
  const get = (type: Intl.DateTimeFormatPartTypes): string =>
    parts.find((part) => part.type === type)?.value ?? "";
  return `${get("hour")}:${get("minute")}`;
}

// 合法 "HH:MM"（00:00–23:59）：定长两位，字符串比较即时间比较。
// 偏好值来自 #651 的表单解析，但存储层不加 CHECK，这里兜住脏值。
const HH_MM = /^([01]\d|2[0-3]):[0-5]\d$/;

function isTimeOfDay(value: string | undefined): value is string {
  return typeof value === "string" && HH_MM.test(value);
}

/**
 * 现在是否落在免打扰时段 [start, end) 内。任一为空、不是合法
 * "HH:MM"、或 start === end 时视为不设免打扰，返回 false；区间跨午夜
 * （start > end）时命中 start 之后或 end 之前。
 */
export function isInQuietHours(
  now: Date,
  start?: string,
  end?: string,
): boolean {
  if (!isTimeOfDay(start) || !isTimeOfDay(end) || start === end) {
    return false;
  }
  const time = localTimeOfDay(now);
  if (start < end) {
    return start <= time && time < end;
  }
  return time >= start || time < end;
}
