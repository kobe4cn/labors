// Auto-Grab Rule 的启用资格判定（#1112 拆 2/3，ADR 0014「资格」）：
// 纯函数，把「这个 Worker 能不能启用自动抢单」折叠成一个结果。接线
// （读 Tier、算 Reliability、读 Operator 配置的门槛）由调用方负责——
// #1113 是 Worker 设置规则时的资格检查，#1114 是调度进程执行时发现
// 掉到门槛以下自动暂停。本函数不查库、不读当前时刻，同样的输入永远
// 得到同样的结果。
//
// 资格条件（ADR 0014）：不是 newcomer，且 Reliability 不低于门槛——
// 等于门槛放行，与 reliability.ts 的 score < minScoreToGrab 同一套
// 含端点口径。两个条件都不满足时返回 newcomer（#1112 的 decided
// 评论定的）：档位是更根本的欠缺，先告诉他档位不够，再谈分数。

import type { Tier } from "./ports";

/** 不能启用 Auto-Grab Rule 的原因。 */
export type AutoGrabIneligibleReason = "newcomer" | "reliabilityLow";

/** autoGrabEligibility 的结果：可以启用，或不可以及原因。 */
export type AutoGrabEligibility =
  | { ok: true }
  | { ok: false; reason: AutoGrabIneligibleReason };

/**
 * 判定 Worker 能否启用 Auto-Grab Rule：newcomer 直接不行（哪怕
 * Reliability 满分）；其他档位看 Reliability 是否不低于门槛。不校验
 * 输入——tier 来自 tierForWorker、分数来自 reliabilityFor、门槛来自
 * 已校验的 Operator 配置，上游各自把关。
 */
export function autoGrabEligibility(
  input: { tier: Tier; reliability: number },
  minReliability: number,
): AutoGrabEligibility {
  if (input.tier === "newcomer") {
    return { ok: false, reason: "newcomer" };
  }
  if (input.reliability < minReliability) {
    return { ok: false, reason: "reliabilityLow" };
  }
  return { ok: true };
}
