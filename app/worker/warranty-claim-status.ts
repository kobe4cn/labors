// Warranty Claim 状态在 Worker Assignment 详情页返修区块的显示名（#1569，
// #1486 拆 2/3）：九种状态（Core 的 WarrantyClaimStatus）各一条文案键。
// 写成 Record<WarrantyClaimStatus, MessageKey>（写法同 Requester 侧的
// app/requester/warranty-claim-status.ts）：Core 新增状态而这里没补、
// 或者 en 字典缺键，都是编译错误；zh-CN 的键集合由字典的
// Record<keyof typeof enWorker, string> 强制一致。
// 不复用 Requester 那张表：同一个状态两边的说法主语不同（open 在
// Requester 看是「等待工人回应」，在 Worker 看是「等待你回应」）。
import type { WarrantyClaimStatus } from "../core/warranty-claim";
import { t, type Lang, type MessageKey } from "../i18n";

export const WARRANTY_CLAIM_STATUS_KEYS: Record<
  WarrantyClaimStatus,
  MessageKey
> = {
  open: "worker.assignment.warranty.status.open",
  accepted: "worker.assignment.warranty.status.accepted",
  repairSubmitted: "worker.assignment.warranty.status.repairSubmitted",
  closed: "worker.assignment.warranty.status.closed",
  refused: "worker.assignment.warranty.status.refused",
  timedOut: "worker.assignment.warranty.status.timedOut",
  guaranteed: "worker.assignment.warranty.status.guaranteed",
  recoveryEscalated:
    "worker.assignment.warranty.status.recoveryEscalated",
  reassigned: "worker.assignment.warranty.status.reassigned",
};

/** Warranty Claim 状态的显示名（Worker 视角：等待你回应等九种）。 */
export function warrantyClaimStatusText(
  lang: Lang,
  status: WarrantyClaimStatus,
): string {
  return t(lang, WARRANTY_CLAIM_STATUS_KEYS[status]);
}
