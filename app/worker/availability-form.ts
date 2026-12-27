// 「我的可工作时间」（GLOSSARY「Availability」，#3163，父议题 #3111 的
// 1/2）每周时段表单的解析与校验：纯函数，#3164 的页面 action 与测试直
// 接调。不读库、不读时钟；仓库层对 weekly 完全不校验（worker-profile.ts
// 的 WorkerAvailability 只兜底形状），本模块是 weekly 内容的唯一校验关
// 口——删掉任何一处检查，对应的用例都会变红。unavailableDates 与过去
// 日期的校验由 #3164 的页面接上。
//
// 字段名 slot.<day>.<i>.start / slot.<day>.<i>.end：day 0=周日 … 6=周六、
// i 是 0 起的下标。遍历 form.entries() 按正则收集；不认识的字段名一律
// 忽略（页面多提交的别的字段、两位 day、非 start / end 尾段都算）。同
// 名字段提交两次、值不是 string（File）、day 越界（7–9）、只填一边、
// HH:MM 不合法，都判该天失败；开始和结束都提交了空串的整行忽略（页面
// 的空行）——只空一边不算空行。
//
// 错误 key 用 day.<day>，一天只报一个：结构错（format）优先于条数
// （tooMany），条数优先于时段关系（order、overlap）；值是 i18n key，
// 文案由 #3164 加进字典。
import type { WorkerAvailabilitySlot } from "../core/ports/worker-profile";

/** 每天最多的时段数（#3111 已定）。 */
export const MAX_SLOTS_PER_DAY = 6;

/** 失败时 errors 值用的 i18n key（文案由 #3164 加进字典）。 */
export const AVAILABILITY_ERROR = {
  /** 开始不早于结束（相等、跨午夜都算）。 */
  order: "worker.availability.error.order",
  /** 同一天时段重叠（首尾相接不算）。 */
  overlap: "worker.availability.error.overlap",
  /** 同一天超过 MAX_SLOTS_PER_DAY 段。 */
  tooMany: "worker.availability.error.tooMany",
  /** 结构错：HH:MM 不合法、只填一边、day 越界、同名字段两次、File 条目。 */
  format: "worker.availability.error.format",
} as const;

export type AvailabilityFormResult =
  | { ok: true; weekly: WorkerAvailabilitySlot[] }
  | { ok: false; errors: Record<string, string> };

// 字段名 slot.<day>.<i>.start|end：day 只认单个数字（两位的 "07" 不是
// 认识的字段名，忽略），i 只要是数字串（前导零的别名会落到同一段的同
// 一边，按重复赋值挡下）。
export const SLOT_FIELD = /^slot\.(\d)\.(\d+)\.(start|end)$/;
// 合法 "HH:MM"（00:00–23:59）：定长两位、只认 ASCII 数字（全角数字 /
// 全角冒号一律不匹配）。auto-grab-rule-form.ts 等处各有一份同形正则，
// 那边刻意不导出——照抄同一份（改其中一处要同步）；定长两位也让开始 /
// 结束能直接比字符串。
const HH_MM = /^([01]\d|2[0-3]):[0-5]\d$/;

/** 定长 "HH:MM" 的字典序即时间序。 */
export function compareTime(a: string, b: string): number {
  if (a < b) {
    return -1;
  }
  if (a > b) {
    return 1;
  }
  return 0;
}

export function parseWeeklySlots(form: FormData): AvailabilityFormResult {
  // ---- 第一遍：按字段名收集。有问题的天记进 invalidDays，不收值。
  interface RawRow {
    start?: string;
    end?: string;
  }
  const rowsByDay = new Map<number, Map<number, RawRow>>();
  const invalidDays = new Set<number>();
  const seenNames = new Set<string>();
  for (const [name, value] of form.entries()) {
    const match = SLOT_FIELD.exec(name);
    if (match === null) {
      continue;
    }
    const day = Number(match[1]);
    if (seenNames.has(name)) {
      invalidDays.add(day);
      continue;
    }
    seenNames.add(name);
    if (day > 6 || typeof value !== "string") {
      invalidDays.add(day);
      continue;
    }
    const index = Number(match[2]);
    const side: "start" | "end" = match[3] === "start" ? "start" : "end";
    let rows = rowsByDay.get(day);
    if (rows === undefined) {
      rows = new Map();
      rowsByDay.set(day, rows);
    }
    let row = rows.get(index);
    if (row === undefined) {
      row = {};
      rows.set(index, row);
    }
    // 别名（slot.1.00.start 对 slot.1.0.start）落到同一段的同一边：与
    // 同名字段提交两次同罪，不让后提交的悄悄覆盖先提交的。
    if (row[side] !== undefined) {
      invalidDays.add(day);
      continue;
    }
    row[side] = value;
  }

  // ---- 第二遍：逐天校验，一天只报一个错（优先级见文件头注释）。
  const errors: Record<string, string> = {};
  const weekly: WorkerAvailabilitySlot[] = [];
  const allDays = [...new Set([...rowsByDay.keys(), ...invalidDays])].sort(
    (a, b) => a - b,
  );
  for (const day of allDays) {
    if (invalidDays.has(day)) {
      errors[`day.${day}`] = AVAILABILITY_ERROR.format;
      continue;
    }
    const rows = rowsByDay.get(day);
    if (rows === undefined) {
      continue;
    }
    // 空行（两侧都提交了空串）忽略；其余两侧必须齐全、非空、过 HH:MM。
    interface FilledRow {
      start: string;
      end: string;
    }
    const filled: FilledRow[] = [];
    let hasFormatError = false;
    for (const raw of rows.values()) {
      const { start, end } = raw;
      if (
        start !== undefined &&
        end !== undefined &&
        start === "" &&
        end === ""
      ) {
        continue;
      }
      if (
        start === undefined ||
        start === "" ||
        end === undefined ||
        end === "" ||
        !HH_MM.test(start) ||
        !HH_MM.test(end)
      ) {
        hasFormatError = true;
        break;
      }
      filled.push({ start, end });
    }
    if (hasFormatError) {
      errors[`day.${day}`] = AVAILABILITY_ERROR.format;
      continue;
    }
    if (filled.length > MAX_SLOTS_PER_DAY) {
      errors[`day.${day}`] = AVAILABILITY_ERROR.tooMany;
      continue;
    }
    // 先查每段开始早于结束（相等也不行），再查重叠。
    let hasOrderError = false;
    for (const row of filled) {
      if (row.start >= row.end) {
        hasOrderError = true;
        break;
      }
    }
    if (hasOrderError) {
      errors[`day.${day}`] = AVAILABILITY_ERROR.order;
      continue;
    }
    // 重叠：按开始时间排序后与滚动最大结束时间比——只比相邻两段会漏
    // 完全包含（08:00–17:00 与 09:00–10:00）；首尾相接（a.end <=
    // b.start）不算。
    const sorted = [...filled].sort((a, b) => compareTime(a.start, b.start));
    let maxEnd: string | undefined;
    let hasOverlap = false;
    for (const row of sorted) {
      if (maxEnd !== undefined && row.start < maxEnd) {
        hasOverlap = true;
        break;
      }
      if (maxEnd === undefined || row.end > maxEnd) {
        maxEnd = row.end;
      }
    }
    if (hasOverlap) {
      errors[`day.${day}`] = AVAILABILITY_ERROR.overlap;
      continue;
    }
    for (const row of sorted) {
      weekly.push({ day, start: row.start, end: row.end });
    }
  }

  if (Object.keys(errors).length > 0) {
    return { ok: false, errors };
  }
  return { ok: true, weekly };
}
