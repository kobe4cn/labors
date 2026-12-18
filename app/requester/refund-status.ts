// 详情页退款区一行的网关结果显示（#1875，#1852 拆 4/6）：取消 / 过期
// 时账本先记退款分录，网关退款要等调度推进派发（app/core/
// refund-dispatch.ts），所以同一行可能处于「已退」（Refunded）、
// 「处理中」（Refund processing）或部分退了的状态。按拍板选 A，每条
// 退款分录独立判断：每条分录最多一条网关退款、最多一条差额记录
// （#1036），不用求和；shortfall / paymentIntentId 等内部字样不下发到
// Requester 页面。
import type { Cents } from "../core/money";
import type {
  GatewayRefundRecord,
  GatewayRefundShortfallRecord,
} from "../core/ports/ledger";

/** 一行退款显示成两格的金额：Refunded 区显示 refundedCents，
 *  Refund processing 区显示 processingCents。 */
export interface RefundLineDisplay {
  readonly refundedCents: Cents;
  readonly processingCents: Cents;
}

/**
 * 一条退款分录的网关结果拆成 Refunded / Refund processing 两格金额
 * （#1875）。`refund` / `shortfall` 按 `ledgerEntryId` 配对，调用方传
 * undefined 表示没有对应记录（含分录 id 未知的情况，不去配对）：
 *
 * - 有 shortfall：已退部分按 shortfall.refundedAmount（部分退款封顶时
 *   与 refund.amount 相同），差额处理中；
 * - 只有 refund：按实际退款金额，写 refund 成功而写 shortfall 失败时
 *   剩下的部分也显示为处理中；
 * - 只有 parts 合计（按资金来源拆退，#2087 起有 Top-up 的 Job 不写
 *   refund、只写 parts，#2090）：按合计金额，某笔 PI 还没退时差额处理中；
 *   派发在所有来源退完仍不够时写 shortfall，所以 shortfall 优先；
 * - 都没有：全部处理中（退款已提交、等调度派发）。
 */
export function refundLineDisplay(
  entryCents: Cents,
  refund?: GatewayRefundRecord,
  shortfall?: GatewayRefundShortfallRecord,
  partsCents?: Cents,
): RefundLineDisplay {
  const refundedCents = Math.min(
    shortfall?.refundedAmount ?? refund?.amount ?? partsCents ?? 0,
    entryCents,
  );
  return {
    refundedCents,
    processingCents: Math.max(0, entryCents - refundedCents),
  };
}
