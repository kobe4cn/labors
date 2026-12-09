// 新西兰本地时间 → UTC 的换算（#168）：date / time 输入框给出
// 「Pacific/Auckland 墙钟」的 YYYY-MM-DD + HH:MM，Core 的 TimeWindow 要
// UTC Date。只用 Intl 按时区数据换算，不引日期库（MASTER.md）。
// 不存在的本地时刻返回 null：夏令时拨快跳过的 02:xx（9 月最后一个周日）
// 与不存在的日期（02-30）都换不回原值；回拨重叠（4 月第一个周日 02:xx）
// 取较早那个 UTC。
import { TIME_ZONE } from "./datetime";

const DATE_FORMAT = /^\d{4}-\d{2}-\d{2}$/;
const TIME_FORMAT = /^\d{2}:\d{2}$/;

// Pacific/Auckland 全年只有 NZST（+12）与 NZDT（+13）两个整小时偏移。
const OFFSETS_MINUTES = [12 * 60, 13 * 60];

// 候选 UTC 回格式化成新西兰本地墙钟（en-CA + h23 给出 YYYY-MM-DD, HH:MM），
// 与输入一致才说明这个偏移下该本地时刻存在。
const localFormat = new Intl.DateTimeFormat("en-CA", {
  timeZone: TIME_ZONE,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

function formatLocalWallClock(date: Date): string {
  const parts = localFormat.formatToParts(date);
  const get = (type: Intl.DateTimeFormatPartTypes): string =>
    parts.find((part) => part.type === type)?.value ?? "";
  return `${get("year")}-${get("month")}-${get("day")},${get("hour")}:${get("minute")}`;
}

/**
 * 新西兰本地日期时间换算成 UTC：`date` 为 YYYY-MM-DD、`time` 为 HH:MM。
 * 格式不对、日期 / 时间不存在（含夏令时跳过的时刻）返回 null；
 * 回拨重叠时刻取较早（较大的偏移，即夏令时一侧）。
 */
export function nzLocalToUtc(date: string, time: string): Date | null {
  if (typeof date !== "string" || typeof time !== "string") {
    return null;
  }
  if (!DATE_FORMAT.test(date) || !TIME_FORMAT.test(time)) {
    return null;
  }
  const [year, month, day] = date.split("-").map(Number);
  const [hour, minute] = time.split(":").map(Number);
  // 把墙钟当成 UTC 读出的时间戳：不存在的日期 / 越界时分会被 Date.UTC
  // 进位到下一天，回格式化后与输入对不上，等价于「不存在」。
  const wallAsUtc = Date.UTC(year, month - 1, day, hour, minute);
  const target = `${date},${time}`;
  const candidates: Date[] = [];
  for (const offsetMinutes of OFFSETS_MINUTES) {
    const candidate = new Date(wallAsUtc - offsetMinutes * 60_000);
    if (formatLocalWallClock(candidate) === target) {
      candidates.push(candidate);
    }
  }
  if (candidates.length === 0) {
    return null;
  }
  // 重叠时刻两个偏移都对：较早的 UTC 对应较大的偏移（拨回前的夏令时一侧）。
  return candidates.reduce((earlier, current) =>
    current.getTime() < earlier.getTime() ? current : earlier,
  );
}
