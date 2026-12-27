// 「只看我有空的」过滤的判定（#3115，Availability 6/10）：纯函数，
// #3116 接进抢单列表入口、#3118 复用。数据由调用方一次查出后传进来：
// 可工作时间（WorkerProfileRepository.getWorkerAvailability）与进行中
// 时间窗（AssignmentRepository.listInProgressAssignmentWindows），本
// 模块不查库、不依赖 Repository。

import { windowsOverlap } from "../core/grab-limits";
import type { TimeWindow, WorkerAvailability } from "../core/ports";
import { windowFitsAvailability } from "../core/worker-availability";

/**
 * 一张 Job 的 Time Window 是否与 Worker 的日程相容（#3115）：
 * 1. 落在可工作时间内（windowFitsAvailability——未设置或 weekly 为空 =
 *    不限制，此时不看不可用日期）；
 * 2. 且与所有进行中时间窗都不重叠（windowsOverlap，半开区间，首尾相接
 *    不算——Worker 可以接上一张收尾时开下一张）。
 * 两个条件都满足才 true。
 */
export function jobFitsWorkerSchedule(
  window: TimeWindow,
  availability: WorkerAvailability | undefined,
  busy: readonly TimeWindow[],
): boolean {
  return (
    windowFitsAvailability(availability, window) &&
    busy.every((b) => !windowsOverlap(window, b))
  );
}
