// Warranty Claim 状态在 Requester 工单详情页质保区块的显示名（#1542，
// #1484 拆 1/2）：九种状态（Core 的 WarrantyClaimStatus）各一条文案键。
// 写成 Record<WarrantyClaimStatus, MessageKey>（写法同 status-label.ts 的
// REQUESTER_VIEW_KEYS）：Core 新增状态而这里没补、或者 en 字典缺键，都是
// 编译错误；zh-CN 的键集合由字典的 Record<keyof typeof enRequester, string>
// 强制一致。质保区块列出这张 Assignment 的全部 Claim（#1543，#1484 拆
// 2/2）：未结束的三种（open / accepted / repairSubmitted）和已结束的六种
// 都会显示。#1595（#1488 拆 3/3）加一种只在显示时存在的状态
// reassignedRepairSubmitted：Claim 是 reassigned 而最新返修单已提交，
// 由 loader 算好下发（displayStatus），不是 Core 的状态。
import type { WarrantyClaimStatus } from "../core/warranty-claim";
import { t, type Lang, type MessageKey } from "../i18n";

/** 质保区块显示 Claim 状态用的键：Core 的九种，加「另派返修已提交」。 */
export type WarrantyClaimDisplayStatus =
  | WarrantyClaimStatus
  | "reassignedRepairSubmitted";

export const WARRANTY_CLAIM_STATUS_KEYS: Record<
  WarrantyClaimDisplayStatus,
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
  reassignedRepairSubmitted:
    "requester.jobDetail.warranty.status.reassignedRepairSubmitted",
};

/** Warranty Claim 状态的显示名（Worker 回应等待中等九种，另加另派返修
 *  已提交）。 */
export function warrantyClaimStatusText(
  lang: Lang,
  status: WarrantyClaimDisplayStatus,
): string {
  return t(lang, WARRANTY_CLAIM_STATUS_KEYS[status]);
}
