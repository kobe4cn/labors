// 核验状态的展示口径（#2541 Worker 核验页与 #2649 Operator Worker 详情页
// 共用，抽出来不抄两份，写法同 dispute-badge.ts）：文字 key 复用
// identity.status.*，色调用语义 token、整串写在映射里（Tailwind 按字面量
// 生成类）。颜色只是辅助，文字本身已可区分（MASTER.md 第 8 节）。
import type { IdentityStatusSummary } from "../core/identity-verification";

export type IdentityStatusView = IdentityStatusSummary["status"];

export const IDENTITY_STATUS_TONE: Record<IdentityStatusView, string> = {
  none: "bg-muted text-muted-foreground",
  pending: "bg-info-soft text-info",
  verified: "bg-success-soft text-success",
  rejected: "bg-destructive-soft text-destructive",
  expired: "bg-destructive-soft text-destructive",
};

/** 状态文案与说明的 key：已通过且有新提交待审核单独一组。 */
export function identityStatusKeys(
  status: IdentityStatusView,
  pendingResubmission: boolean,
) {
  if (status === "verified" && pendingResubmission) {
    return {
      label: "identity.status.verifiedPendingResubmission",
      help: "identity.status.verifiedPendingResubmissionHelp",
    } as const;
  }
  return {
    label: `identity.status.${status}`,
    help: `identity.status.${status}Help`,
  } as const;
}
