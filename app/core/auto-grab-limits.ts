// 自动抢单的每天上限与两单最小间隔（#1998，ADR 0014「上限和间隔怎么
// 算」）：纯函数，调度规则筛候选时逐人调用；成交记录由调用方一次批量
// 读好传入（listAutoGrabsSince，只含自动单——手动 Grab 没有
// autoGrabbedAt，天然不计），本函数不查库。与 Tier 并发上限的
// grab-limits.ts 互不相干：那边限制同时进行中的单，这边限制自动成交
// 的频率。放弃过的自动单仍按成交时刻计入（#1954 决定 2）：放弃不撤销
// 成交，listAutoGrabsSince 只按 autoGrabbedAt 筛、状态推进不改它。

import { localDayKey } from "../i18n/datetime";
import type { AutoGrabRule } from "./ports";
import type { AutoGrabConfig } from "./ports/open-phase";

export interface AutoGrabLimitInput {
  /** 该 Worker 的自动成交时刻（顺序不要求；含已放弃的单）。 */
  grabs: readonly Date[];
  now: Date;
  rule: Pick<AutoGrabRule, "dailyCap" | "minIntervalMinutes">;
  config: Pick<AutoGrabConfig, "dailyCap" | "minIntervalMinutes">;
}

/**
 * 达到每天上限或踩进两单最小间隔时 true：这位候选跳过、换下一位。
 * 有效值把规则夹到平台（ADR 0014「不能超过平台上限 / 不能低于平台最
 * 低值」，#1954 决定 1）：上限取较严的小者，间隔取较严的大者——保存
 * 规则的命令层还没做这项校验，Operator 事后调严平台值时已存的规则也
 * 会被夹住。上限按成交时刻所在的 Pacific/Auckland 本地日计数；间隔与
 * 本地日无关，逐条核对（记录顺序无保证，不只看最后一条），差 1ms 不
 * 够、刚好等于间隔不超。有效上限为 0 时永远超。
 */
export function autoGrabLimitReached(input: AutoGrabLimitInput): boolean {
  const cap = Math.min(input.rule.dailyCap, input.config.dailyCap);
  if (cap <= 0) return true;
  const intervalMs =
    Math.max(input.rule.minIntervalMinutes, input.config.minIntervalMinutes) *
    60_000;
  let todayCount = 0;
  const nowDay = localDayKey(input.now);
  for (const grab of input.grabs) {
    if (localDayKey(grab) === nowDay) {
      todayCount += 1;
      if (todayCount >= cap) return true;
    }
    // 取绝对值：本轮刚追加的成交时刻来自 grab 内部的 clock.now()，可能比
    // 规则的 now 晚几毫秒；有效间隔为 0 时不能因负差被误拦。
    if (Math.abs(input.now.getTime() - grab.getTime()) < intervalMs) {
      return true;
    }
  }
  return false;
}
