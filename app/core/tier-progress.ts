// 「我的」页 Tier 卡片的派生计算（#489）：tierForWorker / tierOf 已给出
// 当前档、统计与下一档的晋升条件，这里补界面要展示的差值——当前档的
// 并发上限、下一档还差的单数与平均分是否已达标。独立成文件而不加进
// tier.ts：#481 的模块只管 Tier 规则本身，展示派生值是页面层的事。

import type { Tier, TierRule, WorkerTierStats } from "./ports";
import { DEFAULT_TIER_RULES, type TierAssessment } from "./tier";

/** 下一档的展示缺口（jobsShort 已减去完成单数，不会是负数）。 */
export interface TierProgressNext {
  tier: Tier;
  /** 距下一档还差的完成单数；0 表示单数已达标。 */
  jobsShort: number;
  /** 下一档的最低平均分门槛；null 表示这档不看平均分。 */
  minAverageRating: number | null;
  /** 当前平均分是否已达门槛（门槛为 null 时视为达标）。 */
  ratingMet: boolean;
  /** 下一档是否要求持有 Credential（#14 接入前恒 false，恒显示为缺口）。 */
  requiresCredential: boolean;
}

/** 「我的」页 Tier 卡片需要的全部数据。 */
export interface TierProgress {
  tier: Tier;
  stats: WorkerTierStats;
  /** 当前档规则的并发上限（按它拦截 Grab 在 #482）。 */
  maxConcurrent: number;
  /** 已是最高档（certified）时无此键，卡片改显「已达最高档」。 */
  next?: TierProgressNext;
}

export function tierProgress(
  assessment: TierAssessment,
  rules: readonly TierRule[],
): TierProgress {
  // 规则经 saveTierRules 校验必覆盖四档，当前档总有规则；兜底默认规则
  // 只是不让异常的空规则把页面打成 5xx。
  const current =
    rules.find((rule) => rule.tier === assessment.tier) ??
    DEFAULT_TIER_RULES.find((rule) => rule.tier === assessment.tier) ??
    DEFAULT_TIER_RULES[0];
  const progress: TierProgress = {
    tier: assessment.tier,
    stats: assessment.stats,
    maxConcurrent: current.maxConcurrentAssignments,
  };
  if (assessment.next !== undefined) {
    const { minAverageRating } = assessment.next;
    progress.next = {
      tier: assessment.next.tier,
      jobsShort: Math.max(
        0,
        assessment.next.minCompletedJobs - assessment.stats.completedJobs,
      ),
      minAverageRating,
      ratingMet:
        minAverageRating === null ||
        (assessment.stats.averageRating !== null &&
          assessment.stats.averageRating >= minAverageRating),
      requiresCredential: assessment.next.requiresCredential,
    };
  }
  return progress;
}
