// 待付款超时对账规则（#1033，真实收款 5e-2；#861 人的决定 Q1=A、Q2=A1）：
// pendingPayment 的 Job 超时后，用付款记录上的 PaymentIntent id 向网关查
// 实际状态，按结果推进——succeeded 走 confirmJobPayment（转 open、记账），
// requires_payment_method（Stripe 支付失败后回到这个状态；没付过款的
// 单也是）或 canceled 走 failJobPayment（转 paymentFailed、不记账），
// 原因码由 failureReasonForSettledIntent 出（对账与 Stripe webhook 判
// 失败共用的映射，#3558）。
// 作为 payments.stripe.webhook 的兜底对账，不直接判失败：其余状态
// （processing、requires_action、requires_confirmation、requires_capture）
// 不是终态，不动、下一轮再查。付款记录还没有 intent id 时（succeeded
// webhook 比 setJobPaymentIntent 落库先到的竞态，#1034 审查发现），按
// Job 向网关找已扣款的意图，找得到且对得上本单就补记再推进。
// 超时时长是
// min(Time Window 开始, 进入待付款 + 24h)：进入待付款的时间用
// job.publishedAt（Job 落库即待付款），不用 JobPayment.createdAt——PG 与
// Fake 写的都是 new Date()，不走注入时钟，测不出边界。
//
// 注入 createMarketplace 的 dueRules，在 advanceToNow 的
// exclusive("advance") 锁里执行（结构同 jobExpiryRule）：规则内部不能
// 再调 repo.exclusive，否则死锁；confirm / fail 本身不拿锁，可以直接调。
// 每张单单独兜住异常（安全与部署约定）：一条失败（网关抛错——生产没配
// Stripe 时是不可用桩、每张超时单每轮都告警一次，属预期）不拖垮同一轮
// 其他单；一旦异常抛出规则，saveSystemState 不会执行，整轮下次重跑。
// 与 webhook 并发的幂等不靠本规则加锁：confirm / fail 内部按 Job 状态
// 条件转移，重放不重复记账。
import { opsAlert } from "./ops-alert";
import type { Marketplace } from "./marketplace";
import type { PaymentFailureReason } from "./marketplace/jobs";
import { paymentTotal } from "./payment-fee";
import type { GatewayIntentStatus, Job, PaymentGateway, Repository } from "./ports";

/** 进入待付款后多久必须对上账（#861 人的决定）。 */
const PENDING_PAYMENT_TIMEOUT_MS = 24 * 60 * 60 * 1000;

/** 待付款超时对账的截止时间：min(Time Window 开始, publishedAt + 24h)。 */
export function paymentReconcileDeadline(job: Job): Date {
  const sincePublish = new Date(
    job.publishedAt.getTime() + PENDING_PAYMENT_TIMEOUT_MS,
  );
  return sincePublish.getTime() < job.timeWindow.start.getTime()
    ? sincePublish
    : job.timeWindow.start;
}

/**
 * 网关意图已成失败终态时的原因码（#3558）：对账与 Stripe webhook 判
 * 付款失败共用这一份映射，两边写进 job_payments.failure_reason 的码才
 * 一致、先后到达也不会出现两种口径。requires_payment_method →
 * card_declined（口径同 payment-intent-replay.ts 的 failureReasonFor），
 * canceled → payment_canceled（#3342，PAY-019），其余状态返回 undefined
 * ——不是失败终态（succeeded 走 confirmJobPayment，其余等下一轮）。
 * canceled 不能映射成 gateway_error：confirmJobPayment 看到它就自动
 * 全额退款（#1126 拆 2/2），取消不该触发退款。
 */
export function failureReasonForSettledIntent(
  status: GatewayIntentStatus,
): PaymentFailureReason | undefined {
  switch (status) {
    case "requires_payment_method":
      return "card_declined";
    case "canceled":
      return "payment_canceled";
    default:
      return undefined;
  }
}

export function paymentReconcileRule(deps: {
  repo: Repository;
  payments: PaymentGateway;
  /**
   * 懒取 Marketplace：规则只在 advanceToNow 时执行，那时组装已完成。
   * 不直接拿 Marketplace 实例是让生产接线（marketplace.server.ts）能
   * 闭包引用组装结果，避开「单例在组装完成前被引用」的时序。
   */
  settle: () => Pick<Marketplace, "confirmJobPayment" | "failJobPayment">;
}): (now: Date) => Promise<void> {
  return async (now: Date) => {
    // 窄读（#3618）：只取 pendingPayment 的候选，不把全表读进内存再
    // 过滤。到期判定（deadline ≤ now）留在 JS。
    const due = (await deps.repo.listJobsByStatus("pendingPayment")).filter(
      (job) =>
        job.status === "pendingPayment" &&
        now.getTime() >= paymentReconcileDeadline(job).getTime(),
    );
    for (const job of due) {
      // 每张单单独兜住：一个失败不拖垮同一轮其他单，失败的单停在
      // pendingPayment 下一轮重试。
      try {
        const payment = await deps.repo.getJobPayment(job.id);
        const intentId = payment?.paymentIntentId;
        if (intentId === undefined) {
          // #1034 审查发现的竞态（#1033 上 2026-12-13 的评论）：带
          // customer 的 off_session 扣款在创建意图时同步完成，succeeded
          // webhook 可能比 setJobPaymentIntent 落库先到——webhook 对不上
          // 记录只告警返回 200，Stripe 不再重投，单会一直停在这里。
          // 按 jobId 把已扣款的意图找回来：补记 intent 再 confirm，不把
          // 这笔正常付款当成「对不上」。找回的意图 metadata.jobId 必须
          // 对得上本单（查询实现漏水时不推进别人的单）。
          if (payment !== undefined) {
            const found =
              await deps.payments.findSucceededPaymentIntentByJob(job.id);
            if (found !== undefined && found.jobId === job.id) {
              // 金额也要对得上付款记录（Job 价格 + Service Fee + 支付
              // 手续费，paymentTotal 三项合计，#2958）：找回只靠
              // metadata.jobId 关联，不能只凭「意图一定由平台按记录
              // 金额创建」这个前提就确认收款。对不上不补记、不推进，单独
              // 告警交给人（整行只有 jobId，不写金额）。
              if (found.amount !== paymentTotal(payment)) {
                opsAlert("payment-reconcile-amount-mismatch", {
                  jobId: job.id,
                });
                continue;
              }
              await deps.repo.setJobPaymentIntent(job.id, found.id);
              await deps.settle().confirmJobPayment(job.id, found.id);
              continue;
            }
          }
          // 网关上也没有已扣款的意图（没付过款，或查询抛错——抛错走
          // 下面的 catch 记 payment-reconcile-error）：对不了账也不瞎猜，
          // 不改状态，告警交给人看。整行只有 jobId，不含金额与个人数据。
          opsAlert("payment-reconcile-no-intent", { jobId: job.id });
          continue;
        }
        const intent = await deps.payments.getPaymentIntent(intentId);
        switch (intent.status) {
          case "succeeded":
            // intentId 必传：confirm 会与付款记录核对，并支持从
            // paymentFailed 乱序恢复（#519 决定 A）
            await deps.settle().confirmJobPayment(job.id, intentId);
            break;
          case "requires_payment_method":
            // 网关意图回到初始态（支付失败后回到这里，没付过款的单也是）：
            // 原因码走与 webhook 共用的映射
            await deps
              .settle()
              .failJobPayment(
                job.id,
                intentId,
                failureReasonForSettledIntent(intent.status),
              );
            break;
          case "canceled":
            // 意图在网关上被取消（#3342）：原因码走与 webhook 共用的
            // 映射（不是 gateway_error——confirmJobPayment 的自动退款
            // 分支只认 gateway_error，不能让取消触发退款）
            await deps
              .settle()
              .failJobPayment(
                job.id,
                intentId,
                failureReasonForSettledIntent(intent.status),
              );
            break;
          default:
            // processing / requires_action / requires_confirmation /
            // requires_capture：不是终态，不动，下一轮再查
            break;
        }
      } catch (error) {
        // 告警只写 jobId 与错误名：opsAlert 不过滤字段，message、金额、
        // 个人数据不能进来（错误类型足够定位，见 jobExpiryRule 同款口径）
        const errorName = error instanceof Error ? error.name : typeof error;
        opsAlert("payment-reconcile-error", {
          jobId: job.id,
          error: errorName,
        });
      }
    }
  };
}
