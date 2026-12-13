// 开放阶段的访问判定（#742，GLOSSARY「Favorite」「Priority Window」）：
// 纯函数，把「现在处于哪一段、这个 Worker 属于哪类人」折叠成对命令层
// 有意义的三个结果。接线（读库拿阶段与标记、按需读 Tier）在
// marketplace/requester-marks.ts 的 openPhaseAccessFor，那边负责
// 「不在 Priority Window 就不读 Tier」的省库查口径。
//
// 边界：等于截止时刻算已进入下一阶段（now === favoriteUntil 即
// Priority Window、now === priorityUntil 即公开），与 computeOpenPhases
// 的「T 恰好等于 1 小时两段都为 0」同一套含端点口径。

import type { JobOpenPhase } from "./ports/open-phase";

/** openPhaseAccess 的结果（#742）。 */
export type OpenPhaseAccess =
  /** 专属期内的非 Favorite：按不存在处理（404 / 不出现在列表）。 */
  | { kind: "hidden" }
  /** Priority Window 内无 Tier 的非 Favorite：仍可见，Grab 由命令层拒绝（409 openPhase，#1049）。 */
  | { kind: "waiting"; opensAt: Date }
  /** 可见、可 Grab（无阶段记录的旧 Job 也是）。 */
  | { kind: "open" };

/**
 * 判定 Worker 在一张 Job 的开放阶段里的位置（#742）：
 * - 没有阶段记录（旧 Job、或发布时算阶段出错降级）→ open；
 * - Favorite 专属期内（now < favoriteUntil）：Favorite 是 open，
 *   其他人 hidden（Tier 不参与）；
 * - Priority Window 内（favoriteUntil ≤ now < priorityUntil）：
 *   Favorite 或 senior / certified（tierAllowsPriority）是 open，
 *   其他人 waiting，opensAt = priorityUntil；Favorite 逐级放开的
 *   口径见 #15 的 sandcastle:decided 评论；
 * - 之后（now ≥ priorityUntil）一律 open。
 */
export function openPhaseAccess(
  phase: JobOpenPhase | undefined,
  now: Date,
  opts: { isFavorite: boolean; tierAllowsPriority: boolean },
): OpenPhaseAccess {
  if (phase === undefined) {
    return { kind: "open" };
  }
  if (now < phase.favoriteUntil) {
    return opts.isFavorite ? { kind: "open" } : { kind: "hidden" };
  }
  if (now < phase.priorityUntil) {
    return opts.isFavorite || opts.tierAllowsPriority
      ? { kind: "open" }
      : { kind: "waiting", opensAt: phase.priorityUntil };
  }
  return { kind: "open" };
}

/**
 * 到 opensAt 的剩余分钟数（#744）：向上取整、最小 1——剩余不足 1 分钟
 * （含整 1 分钟）都显示「1 分钟后开放」，避免出现「0 分钟后」的怪文案。
 * 页面渲染时用当前时刻现算（loader 只下发 opensAt），服务端与浏览器跨
 * 分钟边界最多差 1，属于可接受误差。
 */
export function minutesUntilOpen(opensAt: Date, now: Date): number {
  return Math.max(1, Math.ceil((opensAt.getTime() - now.getTime()) / 60_000));
}
