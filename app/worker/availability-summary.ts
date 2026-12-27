// 可工作时间（Availability，#3111）的摘要串（#3114）：Auto-Grab Rule
// 设置页选「跟随我的可工作时间」时，卡片里显示的每周时段摘要。星期
// 名与分隔符由调用方传（i18n 的 key 在路由层拼好，本模块不碰字典）；
// 顺序周一排第一、周日最后（与可工作时间设置页的七天顺序一致），同一
// 天的多段按开始时间排序、用分隔符连成一行。纯函数，路由 loader 与
// 测试直接调。
import type { WorkerAvailabilitySlot } from "../core/ports/worker-profile";
import { compareTime } from "./availability-form";

/** 七天的展示顺序：周一排第一、周日排最后（day 0=周日 … 6=周六）。 */
const DAY_ORDER = [1, 2, 3, 4, 5, 6, 0] as const;

/**
 * 每个有时段的星期一行：`周一 08:00–12:00、13:00–17:00`。weekly 为空
 * （没设置，与不限制等价）时返回空数组，调用方据此显示「未设置」提示。
 */
export function summarizeWeekly(
  weekly: readonly WorkerAvailabilitySlot[],
  dayLabel: (day: number) => string,
  joiner: string,
): string[] {
  const lines: string[] = [];
  for (const day of DAY_ORDER) {
    const slots = weekly
      .filter((slot) => slot.day === day)
      .sort((a, b) => compareTime(a.start, b.start));
    if (slots.length === 0) {
      continue;
    }
    const ranges = slots.map((slot) => `${slot.start}–${slot.end}`);
    lines.push(`${dayLabel(day)} ${ranges.join(joiner)}`);
  }
  return lines;
}
