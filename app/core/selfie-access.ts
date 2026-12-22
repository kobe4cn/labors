/**
 * 自拍头像（Identity Verification 的 selfie）可见窗口（#2515，父票
 * #2510 拍板、ADR 0021）：Requester（含同一 Organization 的 Member）
 * 只有在这个 Worker 有一条自己能看到的 Assignment、并且还在窗口内时
 * 才能看到头像，用于上门时核对本人；窗口从 Grab 起、到验收后 7×24
 * 小时为止，窗口之外一律不可见。/photos/:ref 的自拍授权与 #2522 的
 * Assignment 详情页复用这同一个纯函数，不再各写一份。
 *
 * Disputed 的单没有 acceptedAt（dispute.ts 头注释：资金类裁决确认后
 * Assignment 仍停在 disputed、不写 acceptedAt），窗口终点改用 Dispute
 * 的 resolvedAt + 7×24h，未结案时一直可见。Abandonment（abandonedAt
 * 有值）与免责退出（withdrawn、abandonedAt 无值）的单不可见。纯函数：
 * 不改入参，不查库；Dispute 的 resolvedAt 由调用方按需查出传入
 * （非 disputed 的单不用查）。
 */
import type { Assignment } from "./ports";

/** 头像可见窗口长度：验收（或 Dispute 结案）后 7×24 小时。 */
export const SELFIE_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * 该 Assignment 此刻是否在头像可见窗口内。disputeResolvedAt 只有
 * status 为 disputed 时才有意义：未结案传 undefined（一直可见）。
 * 恰好等于终点那一刻算可见（<=）。
 */
export function selfieWindowOpen(
  a: Pick<Assignment, "status" | "acceptedAt" | "abandonedAt">,
  disputeResolvedAt: Date | undefined,
  now: Date,
): boolean {
  if (a.abandonedAt !== undefined || a.status === "withdrawn") {
    return false;
  }
  if (a.status === "disputed") {
    if (disputeResolvedAt === undefined) return true;
    return now.getTime() <= disputeResolvedAt.getTime() + SELFIE_WINDOW_MS;
  }
  if (a.acceptedAt !== undefined) {
    return now.getTime() <= a.acceptedAt.getTime() + SELFIE_WINDOW_MS;
  }
  return true;
}
