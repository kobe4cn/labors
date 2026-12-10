// NZ 全国性公共假日（#336，给 Warranty 的工作日口径用）。
//
// 来源与更新方式：
// ① 固定日期、复活节和周一化（Mondayisation）规则来自 Holidays Act 2003
//    s44–45（https://www.legislation.govt.nz/act/public/2003/0129/latest/）；
//    Matariki 来自 Te Kāhui o Matariki Public Holiday Act 2022（2022 No 14）
//    Schedule 1——毛利历推算，无法用规则表达，立法直接列了日期，只能查表。
// ② 只含全国性（national）假日：不含各地区落在不同月份的 Anniversary
//    Day，也不含一次性全国假日（如 2022-09-26 女王悼念日）。地区性节日
//    要不要计入另开票、由人决定。
// ③ Matariki 法定表只覆盖 2022–2052：之后的年份要按新立法补表并扩大
//    下面的年份范围，越界年份直接抛错——宁可算不出截止时刻，也不悄悄
//    少扣一天假日（与 warranty-claim.ts 的 nzMidnight 同一取舍，见 #336
//    的决定评论）。
//
// 纯函数，日期算术只用 UTC 构造（同 warranty.ts，不引日期库）；dayKey
// 都是 localDayKey / addDays 产出的 YYYY-MM-DD（NZ 本地日期）。
import { addDays } from "./warranty";

/** Te Kāhui o Matariki Public Holiday Act 2022 Schedule 1（2022–2052）。 */
const MATARIKI_DATES: readonly string[] = [
  "2022-06-24",
  "2023-07-14",
  "2024-06-28",
  "2025-06-20",
  "2026-07-10",
  "2027-06-25",
  "2028-07-14",
  "2029-07-06",
  "2030-06-21",
  "2031-07-11",
  "2032-07-02",
  "2033-06-24",
  "2034-07-07",
  "2035-06-29",
  "2036-07-18",
  "2037-07-10",
  "2038-06-25",
  "2039-07-15",
  "2040-07-06",
  "2041-07-19",
  "2042-07-11",
  "2043-07-03",
  "2044-06-24",
  "2045-07-07",
  "2046-06-29",
  "2047-07-19",
  "2048-07-03",
  "2049-06-25",
  "2050-07-15",
  "2051-06-30",
  "2052-06-21",
];

const MATARIKI_FIRST_YEAR = 2022;
const MATARIKI_LAST_YEAR = 2052;

const holidaysByYear = new Map<number, ReadonlySet<string>>();

/** dayKey（YYYY-MM-DD）是周几：0 周日 … 6 周六。 */
function weekdayOf(dayKey: string): number {
  const [year, month, day] = dayKey.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, day)).getUTCDay();
}

function isWeekend(dayKey: string): boolean {
  const weekday = weekdayOf(dayKey);
  return weekday === 0 || weekday === 6;
}

/**
 * 元旦、次日元旦、圣诞、节礼日的周一化（Holidays Act 2003 s45）：
 * 落在周六或周日时各 +2 天（周六→周一、周日→周二）。
 */
function transferPlusTwoDays(dayKey: string): string {
  return isWeekend(dayKey) ? addDays(dayKey, 2) : dayKey;
}

/** Waitangi、ANZAC 的周一化（s45）：落在周六或周日时顺延到下一个周一。 */
function transferToMonday(dayKey: string): string {
  if (!isWeekend(dayKey)) {
    return dayKey;
  }
  // 周六 → +2 天是周一；周日 → +1 天是周一
  return addDays(dayKey, weekdayOf(dayKey) === 6 ? 2 : 1);
}

/**
 * 某年复活节周日（Anonymous Gregorian 算法，即 Meeus/Jones/Butcher，
 * 西方教会历）：Good Friday 与 Easter Monday 由它前后推。
 */
function easterSunday(year: number): string {
  const a = year % 19;
  const b = Math.floor(year / 100);
  const c = year % 100;
  const d = Math.floor(b / 4);
  const e = b % 4;
  const f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4);
  const k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31);
  const day = ((h + l - 7 * m + 114) % 31) + 1;
  return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

/** 某年某月（1–12）的第 n 个周一。 */
function nthMonday(year: number, month: number, n: number): string {
  const mm = String(month).padStart(2, "0");
  let day = 1;
  while (weekdayOf(`${year}-${mm}-${String(day).padStart(2, "0")}`) !== 1) {
    day += 1;
  }
  return `${year}-${mm}-${String(day + 7 * (n - 1)).padStart(2, "0")}`;
}

/** 某年的 Matariki（法定表查表；年份越界由 nzPublicHolidays 先挡）。 */
function matarikiOf(year: number): string {
  return MATARIKI_DATES[year - MATARIKI_FIRST_YEAR];
}

/**
 * 某年的 NZ 全国性公共假日集合（dayKey 为 YYYY-MM-DD）。按年生成并缓存。
 * 年份超出 Matariki 法定表（2022–2052）时抛错（见文件头注释 ③）。
 */
export function nzPublicHolidays(year: number): ReadonlySet<string> {
  if (year < MATARIKI_FIRST_YEAR || year > MATARIKI_LAST_YEAR) {
    throw new Error(
      `Matariki dates are only legislated for ${MATARIKI_FIRST_YEAR}–${MATARIKI_LAST_YEAR}, got year ${year}`,
    );
  }
  const cached = holidaysByYear.get(year);
  if (cached !== undefined) {
    return cached;
  }
  const easter = easterSunday(year);
  const days: ReadonlySet<string> = new Set([
    transferPlusTwoDays(`${year}-01-01`), // New Year's Day
    transferPlusTwoDays(`${year}-01-02`), // Day after New Year's Day
    transferToMonday(`${year}-02-06`), // Waitangi Day
    addDays(easter, -2), // Good Friday
    addDays(easter, 1), // Easter Monday
    transferToMonday(`${year}-04-25`), // ANZAC Day
    nthMonday(year, 6, 1), // King's Birthday：六月第一个周一
    matarikiOf(year),
    nthMonday(year, 10, 4), // Labour Day：十月第四个周一
    transferPlusTwoDays(`${year}-12-25`), // Christmas Day
    transferPlusTwoDays(`${year}-12-26`), // Boxing Day
  ]);
  holidaysByYear.set(year, days);
  return days;
}

/** NZ 本地某天（YYYY-MM-DD）是否全国性公共假日（含周一化顺延后的日期）。 */
export function isNzPublicHoliday(dayKey: string): boolean {
  return nzPublicHolidays(Number(dayKey.slice(0, 4))).has(dayKey);
}
