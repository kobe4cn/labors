// 网关外退款抵扣差额（#3127，REF-036）：取消前有人在 Stripe 后台对该
// 单的 PaymentIntent 做了退款（gateway_refund_events.origin =
// "external"，不挂在任何退款分录上），取消后退款派发按 PI 可退余额封
// 顶、只退了剩下的部分，其余写成差额记录——发单方实际已全额拿回，详情
// 页却把抵扣不到的部分显示成「不会自动退回」，与运营 Totals 的已退合
// 计对不上。方案 A（用户 2026-12-27 拍板）：按退款卡行序（Job price →
// Service Fee → Payment Fee）把各行差额用该行差额分录 PI 上的网关外
// 退款抵扣成「已退」，抵扣后仍剩的才显示「不会自动退回」，这样发单方
// 看到的已退合计与 Stripe 实际到账一致。
// 约束（webhook 可能被伪造或金额偏大）：调用方只传 succeeded 的事件、
// 已登记过的不传（见 requester.jobs.$jobId loader）；这里每行封顶到本
// 行差额、额度多出的部分丢掉。refund-status.ts 不改：
// refundLineDisplay 仍按分录自身的网关结果拆，抵扣只发生在下发前的
// 这一步（退款卡、Grab 后取消卡、放弃提示三处共用，#3127/#3187）。
import type { Cents } from "../core/money";
import type { RefundLineDisplay } from "./refund-status";

/** 抵扣前的一行：分录的三格网关结果 + 该行配对的差额分录上的
 * PaymentIntent（按 ledgerEntryId 配对，同 refundLineOf 的口径；没有
 * 差额记录或分录 id 未知时为 null，行原样返回）。 */
export interface RefundLineWithIntent {
  readonly display: RefundLineDisplay;
  readonly paymentIntentId: string | null;
}

/**
 * 按传入顺序逐行抵扣：每行从该行 PI 的剩余额度里扣
 * min(剩余额度, notAutoRefundedCents)，扣掉的加进 refundedCents，
 * processingCents 不动（三格之和不变）；没有差额的行、PI 为 null 的
 * 行不消耗额度。不改调用方的 Map。
 */
export function offsetExternalRefunds(
  lines: readonly RefundLineWithIntent[],
  externalByIntent: ReadonlyMap<string, Cents>,
): RefundLineDisplay[] {
  const remaining = new Map(externalByIntent);
  return lines.map(({ display, paymentIntentId }) => {
    const shortfallCents = display.notAutoRefundedCents;
    if (shortfallCents <= 0 || paymentIntentId === null) {
      return display;
    }
    const available = remaining.get(paymentIntentId) ?? 0;
    const offset = Math.min(available, shortfallCents);
    if (offset <= 0) {
      return display;
    }
    remaining.set(paymentIntentId, available - offset);
    return {
      refundedCents: display.refundedCents + offset,
      processingCents: display.processingCents,
      notAutoRefundedCents: shortfallCents - offset,
    };
  });
}
