// Requester 工单详情页的 Dispute 裁决状态视图（#431 拆 2/2）：纯函数从
// Assignment、Dispute 记录与账本算出页面要显示的状态种类与退款金额，
// loader 只下发算好的结果（不带 Date、不带整条记录，loader 数据要过
// JSON 序列化）。判定顺序不能换：资金类裁决经财务确认后 Assignment 仍
// 停在 disputed（#22 决定 2A），结案只能看记录的 resolvedAt，所以
// resolved 必须排在 status 判断之前。
import type { DisputeRecord, MoneyVerdictKind } from "../core/dispute";
import type { LedgerEntry } from "../core/ledger";
import type { Assignment } from "../core/ports";

/** 页面要显示的裁决状态；「none」= 没有可显示的裁决信息。 */
export type RequesterDisputeView =
  | { readonly kind: "none" }
  /** 等待 Operator 裁决：没有记录的 disputed 单、Rework 后又被打回、
   *  资金裁决已提交但财务还没确认，都算这种。 */
  | { readonly kind: "awaitingOperator" }
  /** 已要求 Worker 返工：Rework 裁决已下、Worker 还没再交证据。 */
  | { readonly kind: "reworkOrdered" }
  /** Rework 后 Worker 再交了证据：只剩「确认」和「交 Operator 终裁」。 */
  | { readonly kind: "reworkSubmitted" }
  | {
      readonly kind: "resolved";
      readonly verdictKind: MoneyVerdictKind;
      /** 退给 Requester 的金额（cents）；全付 Worker 时为 0。 */
      readonly refundCents: number;
    };

/** 退给 Requester 的分录 memo（写入见 app/core/dispute.ts 的
 * disputeSettlementEntries；全付 Worker 不产生给 Requester 的分录）。 */
const REFUND_MEMOS = new Set([
  "Dispute: Refund Requester",
  "Dispute: Split Requester Share",
]);

export function requesterDisputeView(
  assignment: Assignment,
  record: DisputeRecord | undefined,
  ledger: readonly LedgerEntry[],
): RequesterDisputeView {
  // No-show 行不进资金类视图（#2734）：No-show 申诉的裁定写在
  // noShowVerdict + resolvedAt（#2559 一步写完），noShow 行读回时不带
  // 资金类的 verdictKind——不按 kind 分流，成立 / 维持都会在下面的
  // resolvedAt 判断里掉进 awaitingOperator，页面渲染出普通 Dispute 的
  // 「等待运营裁决」卡。No-show 不动钱，Requester 侧的状态由 No-show
  // 卡片表达，这里一律 none。
  if (record?.kind === "noShow") {
    return { kind: "none" };
  }
  if (record?.resolvedAt !== undefined) {
    // resolvedAt 只由资金类裁决的财务确认写入（Rework 不结案），但
    // verdictKind 的类型上还有 rework：只认资金类，脏值按等待裁决显示。
    const verdictKind = record.verdictKind;
    if (
      verdictKind === "payWorker" ||
      verdictKind === "refundRequester" ||
      verdictKind === "split"
    ) {
      return {
        kind: "resolved",
        verdictKind,
        refundCents: requesterRefundCents(assignment, ledger),
      };
    }
    return { kind: "awaitingOperator" };
  }
  if (assignment.status === "disputed") {
    return { kind: "awaitingOperator" };
  }
  if (
    assignment.status === "rejected" &&
    record?.reworkOrderedAt !== undefined
  ) {
    // 第一次打回（Requester 拒收）没有 Dispute 记录，走 none。
    return { kind: "reworkOrdered" };
  }
  if (
    assignment.status === "evidenceSubmitted" &&
    assignment.disputedAt !== undefined &&
    record?.reworkOrderedAt !== undefined
  ) {
    return { kind: "reworkSubmitted" };
  }
  return { kind: "none" };
}

/** 退给 Requester 的合计：本 Job 账本里汇入 REQUESTER:<requesterId> 的
 * 退款分录（全退与拆分两种 memo）。Service Fee 不退、不产生分录。 */
function requesterRefundCents(
  assignment: Assignment,
  ledger: readonly LedgerEntry[],
): number {
  const to = `REQUESTER:${assignment.requesterId}`;
  return ledger
    .filter(
      (entry) =>
        entry.jobId === assignment.jobId &&
        entry.to === to &&
        REFUND_MEMOS.has(entry.memo),
    )
    .reduce((sum, entry) => sum + entry.amount, 0);
}
