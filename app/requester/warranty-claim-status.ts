// Warranty Claim 状态在 Requester 工单详情页质保区块的显示名（#1542，
// #1484 拆 1/2）：九种状态（Core 的 WarrantyClaimStatus）各一条文案键。
// 写成 Record<WarrantyClaimStatus, MessageKey>（写法同 status-label.ts 的
// REQUESTER_VIEW_KEYS）：Core 新增状态而这里没补、或者 en 字典缺键，都是
// 编译错误；zh-CN 的键集合由字典的 Record<keyof typeof enRequester, string>
// 强制一致。质保区块目前只显示当前未结束的那张（open / accepted /
// repairSubmitted），其余六种留给后续子票的完整 Claim 历史，这里一并
// 给全，避免以后漏译。
import type { WarrantyClaimStatus } from "../core/warranty-claim";
import { t, type Lang, type MessageKey } from "../i18n";

export const WARRANTY_CLAIM_STATUS_KEYS: Record<
  WarrantyClaimStatus,
  MessageKey
> = {
  open: "requester.jobDetail.warranty.status.open",
  accepted: "requester.jobDetail.warranty.status.accepted",
  repairSubmitted: "requester.jobDetail.warranty.status.repairSubmitted",
  closed: "requester.jobDetail.warranty.status.closed",
  refused: "requester.jobDetail.warranty.status.refused",
  timedOut: "requester.jobDetail.warranty.status.timedOut",
  guaranteed: "requester.jobDetail.warranty.status.guaranteed",
  recoveryEscalated:
    "requester.jobDetail.warranty.status.recoveryEscalated",
  reassigned: "requester.jobDetail.warranty.status.reassigned",
};

/** Warranty Claim 状态的显示名（Worker 回应等待中等九种）。 */
export function warrantyClaimStatusText(
  lang: Lang,
  status: WarrantyClaimStatus,
): string {
  return t(lang, WARRANTY_CLAIM_STATUS_KEYS[status]);
}
