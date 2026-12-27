/**
 * Guarantee 赔付分录的原路退回口径（#3037）：新格式的 Guarantee 赔付分录
 * 由退款派发规则当作普通退款分录派发——平台余额出资（ADR 0010），之后照
 * 旧从 Worker 后续打款扣回（Recovery 不变）。派发器、内存替身与
 * job-ledger 共用这里的判断；PG 的 listPendingRefundEntries 用同口径 SQL，
 * 改判断或前缀时两边要一起改。
 */

/** 赔付分录 memo 的固定前缀（warranty-claim.ts 写入，claimId 是 UUID）。 */
export const GUARANTEE_PAYOUT_MEMO_PREFIX =
  "Guarantee payout for warranty claim ";

/**
 * #3035 之前写入的存量分录 memo 带「 by operator 」；存量截止，不派发。
 * 读侧（#3038 发单方详情页）靠它识别存量分录，导出共用：判断或字面量
 * 分叉时两边会不一致。
 */
export const LEGACY_OPERATOR_MARKER = " by operator ";

/**
 * 是不是退款派发要挑的 Guarantee 赔付分录：GUARANTEE 出、进 REQUESTER、
 * memo 带新格式前缀且不含「 by operator 」。旧格式分录按存量截止永远不
 * 派发（首发前只有测试数据，避免补退），也不算已退、不显示退款状态。
 */
export function isDispatchableGuaranteePayout(entry: {
  from: string;
  to: string;
  memo: string;
}): boolean {
  return (
    entry.from === "GUARANTEE" &&
    entry.to.startsWith("REQUESTER:") &&
    entry.memo.startsWith(GUARANTEE_PAYOUT_MEMO_PREFIX) &&
    !entry.memo.includes(LEGACY_OPERATOR_MARKER)
  );
}
