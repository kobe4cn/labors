// 开放阶段的时间计算（#736，#15 验收标准：压缩与跳过）：给定发布时刻、
// Time Window 开始时刻、阶段时长配置，以及「有没有 Favorite / Priority
// 候选」，算出 Favorite 专属期与 Priority Window 的截止时刻。只依赖
// ports 类型，客户端可导入（发布页的预计公开时间用它），不引 core/fakes。
import type { JobOpenPhase, OpenPhaseConfig } from "./ports/open-phase";

/**
 * Time Window 开始前要留出的最小提前量：发布时刻距开始不足 1 小时
 * （含 Time Window 已开始）时不设开放阶段，直接对全体 Worker 公开。
 */
export const MIN_LEAD_BEFORE_START_MS = 60 * 60 * 1000;

const MINUTE_MS = 60_000;

/**
 * 算一张 Job 的开放阶段截止时刻（#15 的压缩口径，见其 sandcastle:decided
 * 评论）：设 T = timeWindowStart − publishedAt。
 *
 * - T < 1 小时（含负数）：两段时长都为 0（直接公开）。
 * - 否则可用时长 A = T − 1 小时；没候选的阶段时长为 0（跳过），不参与
 *   压缩；两段时长之和大于 A 时同比例缩到总和恰好等于 A（Favorite 段
 *   向下取整，Priority 段取 A − favorite，吃下取整误差）。
 *
 * favoriteUntil = publishedAt + favorite 时长，priorityUntil 顺接
 * favoriteUntil；跳过的段截止时刻等于前一个时刻。
 */
export function computeOpenPhases(input: {
  publishedAt: Date;
  timeWindowStart: Date;
  config: OpenPhaseConfig;
  hasFavoriteCandidates: boolean;
  hasPriorityCandidates: boolean;
}): JobOpenPhase {
  const { publishedAt, timeWindowStart, config } = input;
  const leadMs = timeWindowStart.getTime() - publishedAt.getTime();
  if (leadMs < MIN_LEAD_BEFORE_START_MS) {
    return {
      favoriteUntil: new Date(publishedAt.getTime()),
      priorityUntil: new Date(publishedAt.getTime()),
    };
  }
  const availableMs = leadMs - MIN_LEAD_BEFORE_START_MS;
  const favoriteMs = input.hasFavoriteCandidates
    ? config.favoriteMinutes * MINUTE_MS
    : 0;
  const priorityMs = input.hasPriorityCandidates
    ? config.priorityMinutes * MINUTE_MS
    : 0;
  let favoriteDuration = favoriteMs;
  let priorityDuration = priorityMs;
  if (favoriteMs + priorityMs > availableMs) {
    // 两段至少一段有候选（和大于 0），除数不为 0。
    favoriteDuration = Math.floor(
      (favoriteMs * availableMs) / (favoriteMs + priorityMs),
    );
    priorityDuration = availableMs - favoriteDuration;
  }
  const favoriteUntil = new Date(publishedAt.getTime() + favoriteDuration);
  return {
    favoriteUntil,
    priorityUntil: new Date(favoriteUntil.getTime() + priorityDuration),
  };
}
