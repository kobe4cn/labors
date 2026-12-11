// tierProgress 的单元测试（#489，「我的」页 Tier 卡片的派生值）：当前档
// 的并发上限、下一档的缺口单数与平均分是否已达标。tierOf 本身的卡线
// 用例在 app/core/tier.test.ts，这里只测增量。

import { describe, expect, it } from "vitest";

import type { TierRule, WorkerTierStats } from "./ports";
import { DEFAULT_TIER_RULES, tierOf, type TierAssessment } from "./tier";
import { tierProgress } from "./tier-progress";

const RULES: TierRule[] = DEFAULT_TIER_RULES.map((rule) => ({ ...rule }));

function stats(partial: Partial<WorkerTierStats> = {}): WorkerTierStats {
  return { completedJobs: 0, averageRating: null, ratingCount: 0, ...partial };
}

/** 默认规则 + hasCredential=false 的判定（路由 loader 的同一入口）。 */
function assess(partial: Partial<WorkerTierStats> = {}): TierAssessment {
  return tierOf(stats(partial), RULES, false);
}

describe("tierProgress（当前档并发上限与下一档缺口）", () => {
  it("下一档缺口单数：0 单到 skilled 差 10，7 单差 3；并发上限取 newcomer 规则的 3", () => {
    const fresh = tierProgress(assess(), RULES);
    expect(fresh.tier).toBe("newcomer");
    expect(fresh.maxConcurrent).toBe(3);
    expect(fresh.next).toMatchObject({ tier: "skilled", jobsShort: 10 });

    expect(tierProgress(assess({ completedJobs: 7 }), RULES).next).toMatchObject(
      { jobsShort: 3 },
    );
  });

  it("单数已够、平均分不够：jobsShort 不出现负数（0），ratingMet 为 false", () => {
    const progress = tierProgress(
      assess({ completedJobs: 12, averageRating: 3.5 }),
      RULES,
    );
    expect(progress.tier).toBe("newcomer");
    expect(progress.next).toMatchObject({
      jobsShort: 0,
      minAverageRating: 4,
      ratingMet: false,
    });
  });

  it("senior 到 certified 完成单数门槛相同：只剩 Credential 缺口，平均分视为已达标", () => {
    const progress = tierProgress(
      assess({ completedJobs: 50, averageRating: 4.5, ratingCount: 60 }),
      RULES,
    );
    expect(progress.tier).toBe("senior");
    expect(progress.next).toEqual({
      tier: "certified",
      jobsShort: 0,
      minAverageRating: 4.5,
      ratingMet: true,
      requiresCredential: true,
    });
  });

  it("没有下一档（certified）：无 next 键，并发上限取当前档规则的 10", () => {
    const top = tierOf(stats({ completedJobs: 50, averageRating: 4.5 }), RULES, true);
    expect(tierProgress(top, RULES)).toEqual({
      tier: "certified",
      stats: top.stats,
      maxConcurrent: 10,
    });
  });

  it("平均分为 null：下一档有平均分门槛时 ratingMet 为 false", () => {
    const progress = tierProgress(assess({ completedJobs: 60 }), RULES);
    expect(progress.next).toMatchObject({ minAverageRating: 4, ratingMet: false });
  });

  it("下一档不设平均分门槛（null）时 ratingMet 视为 true", () => {
    const relaxed = withRule(RULES, "skilled", { minAverageRating: null });
    const progress = tierProgress(
      tierOf(stats({ completedJobs: 5 }), relaxed, false),
      relaxed,
    );
    expect(progress.next).toMatchObject({
      minAverageRating: null,
      ratingMet: true,
    });
  });

  it("并发上限取传入规则里当前档的值（Operator 改过规则后随之变化）", () => {
    const changed = withRule(RULES, "newcomer", { maxConcurrentAssignments: 6 });
    expect(tierProgress(assess(), changed).maxConcurrent).toBe(6);
  });
});

/** 替换一档规则的部分字段，其余照抄（tier.test.ts 同名夹具的本地副本）。 */
function withRule(
  rules: TierRule[],
  tier: string,
  patch: Partial<TierRule>,
): TierRule[] {
  return rules.map((rule) =>
    rule.tier === tier ? { ...rule, ...patch } : rule,
  );
}
