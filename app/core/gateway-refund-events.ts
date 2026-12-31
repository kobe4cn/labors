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
//
// 平台退款补发 jobRefunded（#2947，退款状态 3a/3）：#2945 起派发在退款
// 还 pending 时先不发通知，Stripe 之后的 refund.updated（pending /
// requires_action → succeeded）经这里补发。只在「pending /
// requires_action → succeeded 的迁移」时发：派发当场 succeeded 的退款
// 由派发规则发过，它的首个 webhook 事件 previousStatus 是 undefined 或
// succeeded，不会重发。同一 Job 的其他退款仍在途（pending /
// requires_action）时不发——等最后一笔确认的那次事件再发，一条 Job 只
// 发一条。有差额记录时原样不发（#2947），#3717 起差额全部被 succeeded、
// 未登记的网关外退款吸收的照常发（#3656 方案 A 读侧抵扣）。

import { paymentRecipientsFor } from "./marketplace/shared";
import { opsAlert } from "./ops-alert";
import { succeededExternalByIntent } from "./refund-ledger";
import type { Cents } from "./money";
import type {
  GatewayRefundStatus,
  LedgerRepository,
  Notifier,
  Repository,
} from "./ports";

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

function isPendingStatus(status: GatewayRefundStatus | undefined): boolean {
  return status === "pending" || status === "requires_action";
}

/** 还没到账：在途，或已失败 / 取消（等作废重派后的新退款确认）。 */
function isUnsettledStatus(status: GatewayRefundStatus | undefined): boolean {
  return isPendingStatus(status) || isFailedStatus(status);
}

/**
 * 补发 jobRefunded 通知的依赖（#2947）：单独一组，不改原 `repo` 的
 * Pick——别的调用方（包括退款派发里的 recordGatewayRefundEvent 调用）
 * 不传 notify，Pick 变宽会让它们类型报错。
 */
export interface GatewayRefundNotifyDeps {
  notifier: Notifier;
  repo: Pick<
    Repository,
    | "findGatewayRefundJobId"
    | "listGatewayRefundOutcomes"
    | "listGatewayRefundParts"
    | "listExternalGatewayRefundEvents"
    | "getJob"
    | "getOrganization"
    | "getOrganizationMember"
    | "listOrganizationMembers"
  >;
}

export async function recordGatewayRefundEvent(
  deps: {
    repo: Pick<LedgerRepository, "recordGatewayRefundEvent">;
    notify?: GatewayRefundNotifyDeps;
  },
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
  if (
    deps.notify !== undefined &&
    origin === "platform" &&
    isPendingStatus(previousStatus) &&
    status === "succeeded"
  ) {
    await notifyRequesterOfGatewayRefund(deps.notify, event.refundId);
  }
}

/**
 * 退款确认成功后给发单方一侧补发恰好一条 jobRefunded（#2947）。整段
 * try/catch：通知只是附带效果，任何一步失败都不让 webhook 回 5xx（重投
 * 的旧事件被状态守卫挡住，不会再走到这里，重试也补不回来）；失败只打
 * 一行日志（写法同 refund-dispatch，不带金额、userId、错误 message）。
 * 收件人由 paymentRecipientsFor 现查：个人 Requester 只发本人，企业单
 * 发给发布 Member + 全部 Org Admin（去重，#3429）。
 */
async function notifyRequesterOfGatewayRefund(
  deps: GatewayRefundNotifyDeps,
  refundId: string,
): Promise<void> {
  // jobId 先定下来再做事：后面的失败日志都能带上它是哪张单；还没查到
  // 就抛错时只有退款号可定位，日志里以退款号顶替
  let jobId: string | undefined;
  try {
    jobId = await deps.repo.findGatewayRefundJobId(refundId);
    // 查不到（未知退款号、已作废）：没有收件人可算
    if (jobId === undefined) {
      return;
    }
    // 只看这个 Job 已落库的退款：还有别的退款在途时等下一次事件再发
    //（两笔 pending 时最后一笔确认的那次发，一条 Job 一条）。outcomes /
    // parts 各一条 SQL，不查别的 Job（#1101）
    const [outcomes, parts] = await Promise.all([
      deps.repo.listGatewayRefundOutcomes([jobId]),
      deps.repo.listGatewayRefundParts([jobId]),
    ]);
    if (
      outcomes.refunds.some((r) => isUnsettledStatus(r.gatewayStatus)) ||
      parts.some((part) => isUnsettledStatus(part.gatewayStatus))
    ) {
      return;
    }
    // 有差额时（#3717，#3656 方案 A 读侧抵扣）：每个 PI 的差额合计都被
    // succeeded、未登记的网关外退款吸收才算退完、照常发；部分吸收或
    // pending 未确认的不发。额度按 PI 汇总一次查出（只在有差额时多查
    // 这一条 SQL，#1101）；recordedReferences 用上面已读的 refunds 与
    // parts 的 reference——财务登记过的网关外退款已在落库记录里，同一
    // 笔钱只算一次
    const shortfallsByIntent = new Map<string, Cents>();
    for (const record of outcomes.shortfalls) {
      shortfallsByIntent.set(
        record.paymentIntentId,
        (shortfallsByIntent.get(record.paymentIntentId) ?? 0) + record.shortfall,
      );
    }
    if (shortfallsByIntent.size > 0) {
      const externalByIntent = succeededExternalByIntent(
        await deps.repo.listExternalGatewayRefundEvents([
          ...shortfallsByIntent.keys(),
        ]),
        new Set([
          ...outcomes.refunds.map((refund) => refund.reference),
          ...parts.map((part) => part.reference),
        ]),
      );
      for (const [intentId, shortfall] of shortfallsByIntent) {
        if (shortfall > (externalByIntent.get(intentId) ?? 0)) {
          return;
        }
      }
    }
    const job = await deps.repo.getJob(jobId);
    // 分录都来自这张 Job，正常查得到；查不到就算了，没有收件人可算
    if (job === undefined) {
      return;
    }
    const recipients = await paymentRecipientsFor(deps, job.requesterId, jobId);
    for (const userId of recipients) {
      try {
        await deps.notifier.publish(userId, { kind: "jobRefunded", jobId });
      } catch (error) {
        console.error(`notification jobRefunded ${jobId}: ${errorNameOf(error)}`);
      }
    }
  } catch (error) {
    console.error(
      `notification jobRefunded ${jobId ?? refundId}: ${errorNameOf(error)}`,
    );
  }
}

/** 错误类型名（Error 取 name，非 Error 取 typeof）：日志不打 message，可能含隐私。 */
function errorNameOf(error: unknown): string {
  return error instanceof Error ? error.name : typeof error;
}
