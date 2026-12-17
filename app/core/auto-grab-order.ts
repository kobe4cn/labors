// 自动抢单候选 Worker 的分配顺序（#1950，ADR 0014「分配顺序」）：对
// 一张 Job 的候选依次比较 Favorite → Tier → Reliability → 距离，
// 四项全相同时随机。只做纯排序：isFavorite、tier 等由调用方算好
// 传入（Favorite 来自 listRequesterMarks、tier 来自 tierOf），本模块
// 不查库、不 import 仓库或 marketplace，调度规则子票（#1114）再调用它。

import type { Tier } from "./ports";
import { TIERS } from "./tier";

/** 候选 Worker 的比较字段，调用方算好后传入。 */
export type AutoGrabCandidate = {
  workerId: string;
  isFavorite: boolean;
  tier: Tier;
  reliability: number;
  distanceKm: number | undefined;
};

/** 默认随机源；测试注入固定序列以得到确定结果。 */
export const defaultRandom = Math.random;

/**
 * 给一张 Job 的候选 Worker 排分配顺序，返回新数组、不改入参。
 * TIERS 按从低到高排列，Tier 高即数组下标大。随机只在全相同时起
 * 作用：先给每个候选取一次 tiebreak 键再排序——不能把 random()
 * 放进比较器，那样本函数的结果不稳定，分布也不均匀。
 */
export function orderAutoGrabCandidates<C extends AutoGrabCandidate>(
  candidates: readonly C[],
  random: () => number = defaultRandom,
): C[] {
  const keyed = candidates.map((candidate) => ({
    candidate,
    tiebreak: random(),
  }));
  keyed.sort((a, b) => {
    const { candidate: x, tiebreak: xt } = a;
    const { candidate: y, tiebreak: yt } = b;
    if (x.isFavorite !== y.isFavorite) return x.isFavorite ? -1 : 1;
    const tierDiff = TIERS.indexOf(y.tier) - TIERS.indexOf(x.tier);
    if (tierDiff !== 0) return tierDiff;
    if (x.reliability !== y.reliability) return y.reliability - x.reliability;
    const xDistance = x.distanceKm;
    const yDistance = y.distanceKm;
    if (xDistance === undefined || yDistance === undefined) {
      if (xDistance === undefined && yDistance === undefined) return xt - yt;
      return xDistance === undefined ? 1 : -1;
    }
    if (xDistance !== yDistance) return xDistance - yDistance;
    return xt - yt;
  });
  return keyed.map(({ candidate }) => candidate);
}
