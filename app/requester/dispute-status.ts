// Requester 工单详情页的 Dispute 裁决状态视图（#431 拆 2/2）：纯函数从
// Assignment、Dispute 记录与账本算出页面要显示的状态种类与退款金额，
// loader 只下发算好的结果（不带 Date、不带整条记录，loader 数据要过
// JSON 序列化）。判定顺序不能换：资金类裁决经财务确认后 Assignment 仍
// 停在 disputed（#22 决定 2A），结案只能看记录的 resolvedAt，所以
// resolved 必须排在 status 判断之前。
import type { DisputeRecord, MoneyVerdictKind } from "../core/dispute";
import { netForJob } from "../core/job-refund";
import type { LedgerEntry } from "../core/ledger";
import type { Assignment, CategorySnapshot, ServiceFeeRate } from "../core/ports";

/** 全退时一项费用（Service Fee 或 Payment Fee）的退回情况（#3773，
 *  ACC-018）：全退裁决不退这两项（ADR 0004 边界 1），页面逐项写明。
 *  - notRefunded：不退，cents 是本 Job 账本里留在这个费用账户的净额；
 *  - notCharged：发布时这项费用就不收（快照费率 0/0），页面显示「不收」。 */
export type FeeRefundView =
  | { readonly kind: "notRefunded"; readonly cents: number }
  | { readonly kind: "notCharged" };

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
      readonly verdictKind: "payWorker" | "split";
      /** 退给 Requester 的金额（cents）；全付 Worker 时为 0。 */
      readonly refundCents: number;
    }
  | {
      readonly kind: "resolved";
      readonly verdictKind: "refundRequester";
      /** 退给 Requester 的 Job 金额（cents）= 价格 + 已批准 Variation。 */
      readonly refundCents: number;
      /** 平台服务费的退回情况（#3773）。 */
      readonly serviceFee: FeeRefundView;
      /** 支付手续费的退回情况（#3773）。 */
      readonly paymentFee: FeeRefundView;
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
  /** 本 Job 发布时的 Category 快照：全退时判断两项费用是否「不收」；
   *  没有快照的旧单传 undefined。 */
  category: CategorySnapshot | undefined,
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
    if (verdictKind === "refundRequester") {
      // 全退（#3773）：只有一笔分录，把 Job 金额从托管退给 Requester，
      // Service Fee 与 Payment Fee 原样留在 FEE / PAYMENT_FEE。不退的金额
      // 取账本净额、不按 job.price 重算（已批准 Variation 的费用也在
      // 账本里；同 app/core/job-refund.ts 的 netForJob）。
      const { feeNet, paymentFeeNet } = netForJob(assignment.jobId, ledger);
      return {
        kind: "resolved",
        verdictKind,
        refundCents: requesterRefundCents(assignment, ledger),
        serviceFee: feeRefundView(feeNet, category?.serviceFeeRate),
        paymentFee: feeRefundView(paymentFeeNet, paymentFeeRateOf(category)),
      };
    }
    if (verdictKind === "payWorker" || verdictKind === "split") {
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

/** 快照里的支付手续费费率：旧快照没有这个键时按 0 处理、不追溯
 *  （ADR 0033 §5）——当时不收、由平台承担，全退也就没有「不退」一说。 */
function paymentFeeRateOf(
  category: CategorySnapshot | undefined,
): ServiceFeeRate | undefined {
  return category?.paymentFeeRate ?? { bps: 0, fixed: 0 };
}

/** 一项费用在全退时的退回情况。「不收」只看发布快照的费率（比例与
 *  固定额都是 0），不看账本净额——Coupon 单的净额可能是 0，但费率不是
 *  0 就仍是「不退」。费率未知（rate 为 undefined：没有快照的旧单）时
 *  不断言「不收」，按账本净额显示不退。 */
function feeRefundView(
  cents: number,
  rate: ServiceFeeRate | undefined,
): FeeRefundView {
  if (rate !== undefined && rate.bps === 0 && rate.fixed === 0) {
    return { kind: "notCharged" };
  }
  return { kind: "notRefunded", cents };
}
