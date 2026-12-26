// 详情页退款区一行的网关结果显示（#1875，#1852 拆 4/6）：取消 / 过期
// 时账本先记退款分录，网关退款要等调度推进派发（app/core/
// refund-dispatch.ts），所以同一行可能处于「已退」（Refunded）、
// 「处理中」（Refund processing）或部分退了的状态。按拍板选 A，每条
// 退款分录独立判断：每条分录最多一条网关退款、最多一条差额记录
// （#1036），不用求和；shortfall / paymentIntentId 等内部字样不下发到
// Requester 页面。
// 状态口径（#2946）：网关退款的显示不只看有没有退款记录，还看该退款
// 号在 gateway_refund_events 里的最新状态（记录上的 gatewayStatus，由
// 仓库读侧填）——Stripe 还是 pending / requires_action 的算「退款处理
// 中」，确认 succeeded（或还没有事件行）才算「已退」；failed /
// canceled 维持现有显示，差额终态（#2335）优先于网关状态。
// 差额记录是终止状态（端口注释：等人工处理，不重试；#2096 Q2；#2335
// 拍板：推翻 #1852 的「差额按处理中显示」）：有差额记录的行不再算
// 处理中，剩下的部分按 notAutoRefundedCents 下发，由页面按「不会自动
// 退回」的终态文案显示。
import type { Cents } from "../core/money";
import type {
  GatewayRefundRecord,
  GatewayRefundShortfallRecord,
} from "../core/ports/ledger";

/** 一行退款显示成三格的金额：Refunded 区显示 refundedCents，
 *  Refund processing 区显示 processingCents；notAutoRefundedCents 是
 *  终态的差额（#2335），页面按「不会自动退回」显示，不进前两区。 */
export interface RefundLineDisplay {
  readonly refundedCents: Cents;
  readonly processingCents: Cents;
  readonly notAutoRefundedCents: Cents;
}

/**
 * 一条退款分录的网关结果拆成 Refunded / Refund processing / 终态差额
 * 三格金额（#1875、#2335）。`refund` / `shortfall` 按 `ledgerEntryId`
 * 配对，调用方传 undefined 表示没有对应记录（含分录 id 未知的情况，
 * 不去配对）：
 *
 * - 有 shortfall：差额是终止状态，已退部分按 shortfall.refundedAmount
 *   （部分退款封顶时与 refund.amount 相同），processingCents 归 0，
 *   剩下的部分进 notAutoRefundedCents（可能是全部金额，refundedAmount
 *   为 0 时）；
 * - 只有 refund：按实际退款金额，写 refund 成功而写 shortfall 失败时
 *   剩下的部分也显示为处理中（还没有差额记录，不算终态）。退款号在
 *   gateway_refund_events 里的最新状态还是 pending / requires_action
 *   时（#2946，Stripe 还没确认这笔退款），这笔退款按「还没退」处理：
 *   全部金额进 processingCents，不进 Refunded；
 * - 只有 parts 合计（按资金来源拆退，#2087 起有 Top-up 的 Job 不写
 *   refund、只写 parts，#2090）：按合计金额，某笔 PI 还没退时差额处理中；
 *   派发在所有来源退完仍不够时写 shortfall，所以 shortfall 优先。还在
 *   网关上 pending 的 part 由调用方先从合计里剔除（#2946），这里按
 *   「没退」的口径自然落到处理中；
 * - 都没有：全部处理中（退款已提交、等调度派发）。
 */
export function refundLineDisplay(
  entryCents: Cents,
  refund?: GatewayRefundRecord,
  shortfall?: GatewayRefundShortfallRecord,
  partsCents?: Cents,
): RefundLineDisplay {
  // Stripe 还没确认的退款（#2946）：pending / requires_action 都算
  // 「退款处理中」，金额不计入已退
  const gatewayPending =
    refund?.gatewayStatus === "pending" ||
    refund?.gatewayStatus === "requires_action";
  const refundedCents = Math.min(
    shortfall?.refundedAmount ??
      (gatewayPending ? 0 : refund?.amount ?? partsCents ?? 0),
    entryCents,
  );
  if (shortfall !== undefined) {
    return {
      refundedCents,
      processingCents: 0,
      notAutoRefundedCents: Math.max(0, entryCents - refundedCents),
    };
  }
  return {
    refundedCents,
    processingCents: Math.max(0, entryCents - refundedCents),
    notAutoRefundedCents: 0,
  };
}
