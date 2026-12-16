// 预计公开时间（#396，#736 起按开放阶段算）：发布页与确认步骤展示 Job
// 何时对全体 Worker 公开。本模块无 `.server` 依赖，客户端可直接导入。

import { computeOpenPhases } from "../core/open-phase";
import type { OpenPhaseConfig } from "../core/ports/open-phase";

/** 两段（Favorite 专属期 / Priority Window）各有没有候选（#1612）。 */
export interface PublicPhaseCandidates {
  favorite: boolean;
  priority: boolean;
}

/**
 * Job 的预计公开时间：Priority Window 结束时刻。candidates 缺省按两段
 * 都有候选算——那是上限估计，给表单右栏（发布前不知道这张单有没有
 * Favorite / Priority 候选）；确认步骤传 action 按这张单实际算出的候选
 * （#1612），没有候选的那一段不计入，两段都没有时等于发布时刻（「发布
 * 后立即公开」）。computeOpenPhases 含压缩与跳过（#15 的口径）；距
 * Time Window 开始不足 1 小时（含已开始）时两段都为 0，返回发布时刻
 * 本身。真正发布时按发布当时的候选重新算，不会晚于上限估计。
 */
export function expectedPublicAt(
  publishedAt: Date,
  timeWindowStart: Date,
  config: OpenPhaseConfig,
  candidates: PublicPhaseCandidates = { favorite: true, priority: true },
): Date {
  return computeOpenPhases({
    publishedAt,
    timeWindowStart,
    config,
    hasFavoriteCandidates: candidates.favorite,
    hasPriorityCandidates: candidates.priority,
  }).priorityUntil;
}
