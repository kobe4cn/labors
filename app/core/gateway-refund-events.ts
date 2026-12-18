// Stripe 退款事件落库与失败告警（#2130，#1996 拆 5/6）：webhook 收到的
// refund.created / refund.updated / refund.failed 经这里写进
// gateway_refund_events，已退金额口径（#2129 的 refund-ledger）从那里读：
// 网关外退款计入、失败的落库退款加回可退余额。
//
// 人的决定（#1996「人的决定」2026-12-18）：metadata 带 ledgerEntryId 的
// 记为 platform（退款派发规则发出的），否则记为 external（Stripe 后台
// 手工退、refundFailedJobPayment / pf-refund / topup-refund 发起的退款都
// 显式不带分录 id）；退款失败扣回已退金额并告警给财务，不自动重新派发。
// 所以这里不调网关、不触发派发，只落事件和打告警。
//
// 告警只在「首次转失败」时打一条：以写入后存储里的 status 为准，不看
// 入参——迟到的旧 failed 事件被乱序守卫挡住（存储仍是 succeeded）时不
// 告警，同一 failed 事件重放时 previousStatus 已是终态，也不告警。告警
// 字段只有退款号、PaymentIntent 和发起方，不带金额、失败原因这类内容。

import { opsAlert } from "./ops-alert";
import type { Cents } from "./money";
import type { GatewayRefundStatus, LedgerRepository } from "./ports";

/** webhook 解析出的一条退款事件（字段已判型）。 */
export interface GatewayRefundEventNotice {
  refundId: string;
  paymentIntentId: string;
  amount: Cents;
  status: GatewayRefundStatus;
  /** 退款 metadata 里的账本分录 id；没有就是平台外发起的退款。 */
  ledgerEntryId?: string;
  /** 事件时间（Stripe 事件的 created），乱序守卫按它比先后。 */
  at: Date;
}

function isFailedStatus(status: GatewayRefundStatus | undefined): boolean {
  return status === "failed" || status === "canceled";
}

export async function recordGatewayRefundEvent(
  deps: { repo: Pick<LedgerRepository, "recordGatewayRefundEvent"> },
  event: GatewayRefundEventNotice,
): Promise<void> {
  const origin = event.ledgerEntryId === undefined ? "external" : "platform";
  const { previousStatus, status } = await deps.repo.recordGatewayRefundEvent({
    refundId: event.refundId,
    paymentIntentId: event.paymentIntentId,
    amount: event.amount,
    origin,
    status: event.status,
    at: event.at,
  });
  if (isFailedStatus(status) && !isFailedStatus(previousStatus)) {
    opsAlert("refund-failed", {
      refundId: event.refundId,
      paymentIntentId: event.paymentIntentId,
      origin,
    });
  }
}
