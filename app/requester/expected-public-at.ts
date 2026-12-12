// 预计公开时间（#396，#736 起按开放阶段算）：发布页与确认步骤展示 Job
// 何时对全体 Worker 公开。本模块无 `.server` 依赖，客户端可直接导入。

import { computeOpenPhases } from "../core/open-phase";
import type { OpenPhaseConfig } from "../core/ports/open-phase";

/**
 * Job 的预计公开时间：Priority Window 结束时刻的上限估计。发布页是
 * 估计值，不知道 Requester 有没有 Favorite / Priority 候选，按两段都
 * 有候选算（computeOpenPhases，含压缩与跳过，#15 的口径）；距 Time
 * Window 开始不足 1 小时（含已开始）时两段都为 0，返回发布时刻本身
 * （「发布后立即公开」）。真正发布时按实际候选算，不会晚于这里。
 */
export function expectedPublicAt(
  publishedAt: Date,
  timeWindowStart: Date,
  config: OpenPhaseConfig,
): Date {
  return computeOpenPhases({
    publishedAt,
    timeWindowStart,
    config,
    hasFavoriteCandidates: true,
    hasPriorityCandidates: true,
  }).priorityUntil;
}
