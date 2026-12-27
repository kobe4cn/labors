// 可工作时间的判定（#3110，Availability）：纯函数，#3113 的匹配切换、
// #3111 / #3112 的表单解析共用。可工作时间的数据形状与仓库读写见
// WorkerProfileRepository（ports/worker-profile）：没存过 = 不限制，
// 业务校验（同日时段不重叠、条数上限、过去日期）在表单解析做，这里只
// 判一张 Job 的 Time Window 是否完整落在可工作时间里。时刻一律取
// Pacific/Auckland 本地墙钟（与 localDayKey / localTimeOfDay 同一来源）。

import { localDayKey, TIME_ZONE } from "../i18n/datetime";
import { localTimeOfDay } from "./quiet-hours";
import type { TimeWindow, WorkerAvailability } from "./ports";

// Intl 按时刻换算星期（en-NZ 的 short 是「Sun / Mon / …」前三位），
// 照抄 auto-grab-match.ts 的 localWeekday：#3113 让那边改 import 本模块，
// 本票不动那个文件（TIME_ZONE 只写一处的约定见 datetime.ts 头注释）。
const WEEKDAY_IDS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const weekdayFormat = new Intl.DateTimeFormat("en-NZ", {
  timeZone: TIME_ZONE,
  weekday: "short",
});

/** 日期的 Pacific/Auckland 本地星期（0=周日 … 6=周六）；换算不出来时 undefined。 */
export function localWeekday(date: Date): number | undefined {
  const parts = weekdayFormat.formatToParts(date);
  const value = parts.find((part) => part.type === "weekday")?.value;
  if (value === undefined) return undefined;
  const index = WEEKDAY_IDS.indexOf(value.slice(0, 3).toLowerCase());
  return index === -1 ? undefined : index;
}

/**
 * 一张 Job 的 Time Window 是否完整落在可工作时间里（#3110）：
 * 1. 没设置（av 为 undefined 或 weekly 为空）→ true = 不限制，这时也不
 *    看不可用日期；
 * 2. 起止不在同一本地日（localDayKey(start) !== localDayKey(end)，#1114
 *    口径）→ false；
 * 3. 起始的本地日在 unavailableDates 里 → false；
 * 4. 当天星期有一个时段满足 slot.start <= localTimeOfDay(start) 且
 *    localTimeOfDay(end) <= slot.end → true。必须完整落在同一个时段内，
 *    跨两个相邻时段（8–12、12–17 上的 11–13）也是 false；两端恰好等于
 *    时段边界算落在时段内。
 */
export function windowFitsAvailability(
  av: WorkerAvailability | undefined,
  window: TimeWindow,
): boolean {
  if (av === undefined || av.weekly.length === 0) return true;
  const dayKey = localDayKey(window.start);
  // 起止不在同一本地日：判不了，不符合（同 #1114 的 slot 口径）。
  if (dayKey !== localDayKey(window.end)) return false;
  if (av.unavailableDates.includes(dayKey)) return false;
  const weekday = localWeekday(window.start);
  const start = localTimeOfDay(window.start);
  const end = localTimeOfDay(window.end);
  // 换算不出星期（理论上不会发生）时没有任何时段能匹配，按不符合。
  return av.weekly.some(
    (slot) => slot.day === weekday && slot.start <= start && end <= slot.end,
  );
}
