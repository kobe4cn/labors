// Grab 限制的共用规则（#479 起）：按 #13 拆出的「Time Window 重叠拦截
// Grab」等限制在这里放纯函数，InMemory 与 PostgreSQL 两个仓库实现共用，
// 保证两边判定一致；后续票（按 Tier 的并发上限）在同名模块里扩展。

import type { AssignmentStatus, TimeWindow } from "./ports";

/**
 * 算作「进行中」的 Assignment 状态（#479，#13 上的决定评论）：grabbed、
 * checkedIn、evidenceSubmitted、rejected（Rework 打回后仍占着时间段）。
 * accepted、disputed、withdrawn 不算——前者 Worker 已交付完，后两者
 * 单子已脱离正常履约，不再占 Worker 的时间段。
 */
export const IN_PROGRESS_STATUSES: readonly AssignmentStatus[] = [
  "grabbed",
  "checkedIn",
  "evidenceSubmitted",
  "rejected",
];

/**
 * 两个 Time Window（半开区间 [start, end)）是否重叠：首尾相接
 * （a.end == b.start 或 a.start == b.end）不算重叠，Worker 可以接
 * 上一张收尾时开下一张。零长度区间是空集，与任何区间都不重叠。
 */
export function windowsOverlap(a: TimeWindow, b: TimeWindow): boolean {
  // 前两项排除零长度区间（空集不与任何区间重叠）：Job 发布时已保证
  // start < end，这里再查一次是让函数自身语义自洽，不怕别的调用方。
  return (
    a.start < a.end && b.start < b.end && a.start < b.end && b.start < a.end
  );
}
