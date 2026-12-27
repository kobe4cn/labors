// 不能 Grab 原因的展示优先级（#746）：服务端事先逐项评估出这名 Worker
// 现在不能 Grab 的全部原因码，多个同时成立时只把优先级最高的一个交给
// 界面。纯函数，不碰仓库（评估本身在 marketplace 与命令层，见
// assignments.ts 的 grabBlockersFor 与 commands.ts 的 grabBlockerFor）。

import type { GrabRejectedCode } from "./marketplace/assignments";

/**
 * 不能 Grab 原因的展示优先级（#746，Ban 的顺位由 #1971 补上，下标越小
 * 优先级越高）：Ban > 本 Job 已判 No-show（#2659 的判定，#3062 接进
 * 事先评估）> 身份核验（#2519）> 工作权利过期（#3029）> 工作权利待审
 *（#3073，同一档、紧挨过期）> 签证到期（#2757）> Credential >
 * Reliability > 并发上限 > 开放阶段。suspended 与 reliabilityLow 同属
 * Reliability 档、suspended 在前（与 grab 现有口径一致）。priceChanged
 * 不在表里：它是 Grab 提交时的比价结果（#961），不在「事先评估」范围。
 */
export const GRAB_BLOCKER_PRIORITY: readonly GrabRejectedCode[] = [
  "banned",
  "noShowOnThisJob",
  "identityUnverified",
  "workRightsExpired",
  "workRightsPendingReview",
  "visaExpiresBeforeJob",
  "credentialMissing",
  "suspended",
  "reliabilityLow",
  "concurrencyLimit",
  "timeWindowOverlap",
  "openPhase",
];

/**
 * 从不能 Grab 的原因码里取优先级最高的一个（#746）：按
 * GRAB_BLOCKER_PRIORITY 的顺序取第一个命中的；没有命中的（空数组、
 * 只有 priceChanged）返回 undefined——即没有事先可知的拦截原因。
 */
export function primaryGrabBlocker(
  codes: readonly GrabRejectedCode[],
): GrabRejectedCode | undefined {
  for (const code of GRAB_BLOCKER_PRIORITY) {
    if (codes.includes(code)) {
      return code;
    }
  }
  return undefined;
}
