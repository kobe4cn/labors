// 「我的可工作时间」临时不可用日期（Unavailable Dates，#3112，父议题
// #3111）的解析与列表运算：纯函数，#3112 的页面 action、loader 与测试
// 直接调。不读库、不读时钟——today 由调用方传（服务端用
// localDayKey(new Date()) 算，绝不信表单值）。日期是 Pacific/Auckland
// 本地日 YYYY-MM-DD（与 localDayKey 同格式，字符串比较即日期序）。
// 规则（#3112 定稿）：只能选今天到 365 天以内；最多 60 个；重复添加同
// 一天不报错也不重复存；每次保存顺手丢掉早于今天的（库里过期的不在
// loader 删，下次保存才删）。删掉任何一处检查，对应的用例都会变红。
import { addDays } from "../core/warranty";
import type { Lang } from "../i18n";
import { localeOf } from "../i18n/datetime";
import { nzLocalToUtc } from "../i18n/nz-time";

/** 不可用日期最多存多少个。 */
export const MAX_UNAVAILABLE_DATES = 60;

/** 只能选今天起多少天以内（含两端）。 */
export const UNAVAILABLE_DATE_HORIZON_DAYS = 365;

/** 失败原因（短码，不进 UI）：页面经 UNAVAILABLE_DATE_ERROR 映射成
 * i18n key，照 AVAILABILITY_ERROR_KEYS 的写法收窄，不盲断言。 */
export type UnavailableDateError =
  | "format"
  | "past"
  | "tooFar"
  | "tooMany";

/** 失败原因 → i18n key（文案由 #3112 加进字典；值必须与 key 一致）。 */
export const UNAVAILABLE_DATE_ERROR: Record<UnavailableDateError, string> = {
  /** 结构错：非字符串、不是 YYYY-MM-DD、日期不存在（含全角数字）。 */
  format: "worker.availability.unavailable.error.format",
  /** 早于今天的本地日。 */
  past: "worker.availability.unavailable.error.past",
  /** 超出今天起 365 天。 */
  tooFar: "worker.availability.unavailable.error.tooFar",
  /** 已满 MAX_UNAVAILABLE_DATES 个再加新的。 */
  tooMany: "worker.availability.unavailable.error.tooMany",
};

// 定长 YYYY-MM-DD、只认 ASCII 数字：全角数字、缺前导零、斜杠分隔、
// 带空白一律不匹配。不 trim——表单值里混进空白就是没填对。
const YYYY_MM_DD = /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/;

export type ParsedUnavailableDate =
  | { ok: true; date: string }
  | { ok: false; error: "format" };

/**
 * 只查形状（格式 + 日期真实存在，02-30 判非法），不查范围。删除路径
 * 用：允许删任何格式合法的日期（过去、超界都行），范围检查只属于
 * 添加。
 */
export function parseUnavailableDateShape(raw: unknown): ParsedUnavailableDate {
  if (typeof raw !== "string" || !YYYY_MM_DD.test(raw)) {
    return { ok: false, error: "format" };
  }
  // 存在性换算交给 nzLocalToUtc（Date.UTC 会把 02-30 进位成 03-02，
  // 回格式化对不上即判非法）；时刻取 00:00，必然存在。
  if (nzLocalToUtc(raw, "00:00") === null) {
    return { ok: false, error: "format" };
  }
  return { ok: true, date: raw };
}

export type ParsedUnavailableDateInRange =
  | { ok: true; date: string }
  | { ok: false; error: Exclude<UnavailableDateError, "tooMany"> };

/**
 * 添加路径的完整校验：形状 + 范围（today ≤ date ≤ today + 365，字符串
 * 比较即日期序——形状已保证定长 YYYY-MM-DD）。
 */
export function parseUnavailableDate(
  raw: unknown,
  today: string,
): ParsedUnavailableDateInRange {
  const shape = parseUnavailableDateShape(raw);
  if (!shape.ok) {
    return shape;
  }
  if (shape.date < today) {
    return { ok: false, error: "past" };
  }
  if (shape.date > addDays(today, UNAVAILABLE_DATE_HORIZON_DAYS)) {
    return { ok: false, error: "tooFar" };
  }
  return { ok: true, date: shape.date };
}

/** 定长 YYYY-MM-DD 的字典序即日期序。 */
function compareDates(a: string, b: string): number {
  if (a < b) {
    return -1;
  }
  if (a > b) {
    return 1;
  }
  return 0;
}

/**
 * 保存前的列表整理：去掉早于今天的、去重、升序。add / remove 都先走
 * 这一步（每次保存顺手丢掉已过去的）；loader 只用它挡显示、不回写。
 */
export function pruneUnavailableDates(
  dates: readonly string[],
  today: string,
): string[] {
  return [...new Set(dates)]
    .filter((date) => date >= today)
    .sort(compareDates);
}

export type AddedUnavailableDate =
  | { ok: true; dates: string[] }
  | { ok: false; error: "tooMany" };

/**
 * 加入一个日期：先 prune；已在列表里直接成功（不重复存，即使已满
 * 60 个）；新日期使列表超过 MAX_UNAVAILABLE_DATES 判 tooMany。date 须
 * 先过 parseUnavailableDate（本函数不重复查范围）。
 */
export function addUnavailableDate(
  dates: readonly string[],
  date: string,
  today: string,
): AddedUnavailableDate {
  const pruned = pruneUnavailableDates(dates, today);
  if (pruned.includes(date)) {
    return { ok: true, dates: pruned };
  }
  if (pruned.length >= MAX_UNAVAILABLE_DATES) {
    return { ok: false, error: "tooMany" };
  }
  // 存入时就保持升序：新日期未必晚于已存的（倒着加也常发生）。
  return { ok: true, dates: [...pruned, date].sort(compareDates) };
}

/**
 * 删掉一个日期：先 prune 再删；不存在是 no-op。date 须先过
 * parseUnavailableDateShape（本函数假定形状合法、不查范围）。
 */
export function removeUnavailableDate(
  dates: readonly string[],
  date: string,
  today: string,
): string[] {
  return pruneUnavailableDates(dates, today).filter((d) => d !== date);
}

/**
 * dayKey 带星期的本地化展示（「Sat, 16 Jan 2027」/「2027年1月16日周
 * 六」）。dayKey 没有时刻：照 formatDayKey 按 UTC 构造、UTC 格式化，
 * 不走 Pacific/Auckland 换算（本地时区格式化会把日期推前一天）。
 */
export function formatUnavailableDate(dayKey: string, lang: Lang): string {
  const [year, month, day] = dayKey.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return new Intl.DateTimeFormat(localeOf(lang), {
    timeZone: "UTC",
    year: "numeric",
    month: "short",
    day: "numeric",
    weekday: "short",
  }).format(date);
}
