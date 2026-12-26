// 离线扣款补存 PaymentIntent id 的调度规则（#1127，#523 决定 1 (c)）：
// Member 以 Organization 名义发布 Job 时，离线扣款可能在网关已经建好
// PaymentIntent 但 setJobPaymentIntent 落库失败，留下 status=pending、
// 没有 paymentIntentId、带 customer 的付款记录。
// 本规则在 createdAt 距今不到 24 小时内（Stripe 幂等键缓存 24 小时，
// #515 / #861）用同一 jobId 幂等键、price + fee + paymentFee（paymentTotal
// 三项合计，#2958）与发布时存下的 customer
// 重放 createPaymentIntent，拿回同一个 intent id 后补存；达到或超过 24
// 小时不再重放（重放会变成第二笔扣款），只记一行告警留给 webhook 兜底。
// 补存成功后，若重放返回的意图状态是 requires_action 或
// requires_payment_method，按发布时口径（jobs.ts）调 failJobPayment，
// 让 Job 不再卡在 pendingPayment；succeeded / processing 不在这里推进，
// 留给 webhook 和排在后面的超时对账规则（paymentReconcileRule）。
//
// 注入 createMarketplace 的 dueRules（排在 paymentReconcileRule 之前），
// 在 advanceToNow 的 exclusive("advance") 锁里执行：规则内部不能再调
// repo.exclusive，否则死锁。每条记录单独兜住异常（安全与部署约定）：
// 一条失败不拖垮同一轮其他条，失败的记录下一轮再试；告警只带 jobId 与
// error.name，不带 customer、payment method、declineCode 或金额。
import type { Marketplace } from "./marketplace";
import type { PaymentFailureReason } from "./marketplace/jobs";
import { opsAlert } from "./ops-alert";
import { paymentTotal } from "./payment-fee";
import {
  PaymentIntentConflictError,
  type GatewayIntentStatus,
  type PaymentGateway,
  type Repository,
} from "./ports";

/** Stripe 幂等键缓存 24 小时（#861 / #515）：达到或超过后重放会建出第二笔扣款。 */
const REPLAY_WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * 离线扣款立即失败的状态映射（口径同 jobs.ts）：
 * requires_action 映射为 requires_action，requires_payment_method 映射为
 * card_declined；其余状态（succeeded / processing 等）不在这里推进。
 */
function failureReasonFor(
  status: GatewayIntentStatus,
): PaymentFailureReason | undefined {
  switch (status) {
    case "requires_action":
      return "requires_action";
    case "requires_payment_method":
      return "card_declined";
    default:
      return undefined;
  }
}

export function paymentIntentReplayRule(deps: {
  repo: Repository;
  payments: PaymentGateway;
  /**
   * 懒取 Marketplace：规则只在 advanceToNow 时执行，那时组装已完成。
   * 避开 marketplace.server.ts 组装期间的时序问题（写法同 paymentReconcileRule）。
   */
  settle: () => Pick<Marketplace, "failJobPayment">;
}): (now: Date) => Promise<void> {
  return async (now: Date) => {
    const pending = await deps.repo.listPendingPaymentsWithoutIntent();
    for (const payment of pending) {
      // 每条记录单独兜住：一条重放或补存失败不拖垮同一轮其余条，下一轮重试。
      try {
        if (payment.customer === undefined) {
          continue;
        }
        if (now.getTime() - payment.createdAt.getTime() >= REPLAY_WINDOW_MS) {
          // 达到或超过 24 小时不再重放，每轮打一行告警留给 webhook / 人工
          // 兜底（与 payment-reconcile-no-intent 同口径）；整行只带 jobId。
          opsAlert("payment-intent-replay-expired", { jobId: payment.jobId });
          continue;
        }
        // 幂等参数逐字段从付款记录取，不读 Organization 当前绑定的付款方式
        const intent = await deps.payments.createPaymentIntent({
          jobId: payment.jobId,
          amount: paymentTotal(payment),
          customer: payment.customer,
        });
        // 必须先补存 intent id 再调 failJobPayment：failJobPayment 会与付款
        // 记录核对 intent id，记录上没存时会只打 payment-intent-mismatch 就返回。
        await deps.repo.setJobPaymentIntent(payment.jobId, intent.id);
        const reason = failureReasonFor(intent.status);
        if (reason !== undefined) {
          await deps.settle().failJobPayment(payment.jobId, intent.id, reason);
        }
      } catch (error) {
        if (error instanceof PaymentIntentConflictError) {
          // 冲突单独告警：只带 jobId，不带 intent id / customer / 金额
          opsAlert("payment-intent-replay-conflict", { jobId: payment.jobId });
          continue;
        }
        // opsAlert 不过滤字段：只写 jobId 与错误名，message / 金额 / 个人数据不进日志
        const errorName = error instanceof Error ? error.name : typeof error;
        opsAlert("payment-intent-replay-error", {
          jobId: payment.jobId,
          error: errorName,
        });
      }
    }
  };
}
