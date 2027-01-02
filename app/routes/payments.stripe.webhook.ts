// POST /payments/stripe/webhook（#860，真实收款 5d/11）：Stripe 服务器
// 调用的 webhook，只有 action、没有页面（先例 routes/healthz.ts）。
// 本地联调：stripe listen --forward-to localhost:5173/payments/stripe/webhook
//（CLI 打印的 whsec_... 写进 .env 的 STRIPE_WEBHOOK_SECRET）。
// 不做同源检查（conventions.test.ts 的 SAME_ORIGIN_EXEMPT 登记了理由）：
// 调用方是 Stripe 服务器，不是浏览器，身份靠签名验证。
//
// 幂等不在这层做：confirmJobPayment / failJobPayment 靠 Job 状态的
// 条件转移挡住重放（#859），confirmTopUp 靠 Top-up 的状态与 intent
// 比对（#1987），不另建事件表；退款事件靠 gateway_refund_events 的主键
// 与状态守卫（#2130）。
// 事件带回的金额、币种与 Stripe Customer（#1126、#1400）原样交给 Core：
// 付款记录没有 intent 时 Core 按 metadata.jobId 找到本单、核对状态、
// 金额、币种和 Customer 后兜底关联；intent 一致的 succeeded 也核对金额
// 币种（SYS-041），路由这一层不做判断。未知事件、找不到 Job 的
// 事件一律 200 忽略——返回错误只会让 Stripe 无意义地重投。
import { existsSync } from "node:fs";

import { recordGatewayRefundEvent } from "../core/gateway-refund-events";
import {
  getServerMarketplace,
  getServerNotifier,
} from "../core/marketplace.server";
import { opsAlert } from "../core/ops-alert";
import { failureReasonForSettledIntent } from "../core/payment-reconcile";
import { getServerRepository } from "../db/repository.server";
import {
  isStripeSignatureError,
  isStripeWebhookMalformed,
  parseStripeEvent,
} from "../payments/stripe-webhook.server";
import type { Route } from "./+types/payments.stripe.webhook";

/**
 * 调用时才读 STRIPE_WEBHOOK_SECRET（写法同 readAppOrigin）：Vite dev
 * 不把非 VITE_ 变量放进 process.env，先补读 .env；不在模块顶层读——
 * `npm run build` 会静态执行路由模块。
 */
function readWebhookSecret(): string | undefined {
  if (
    process.env.STRIPE_WEBHOOK_SECRET === undefined &&
    existsSync(".env")
  ) {
    process.loadEnvFile(".env");
  }
  // secret 常从 `stripe listen` 的输出或仪表盘复制进来，首尾容易带上
  // 空白；签名比对对字节敏感，带空白等于每个请求都验签失败（#1032）。
  return process.env.STRIPE_WEBHOOK_SECRET?.trim();
}

export async function action({
  request,
}: Route.ActionArgs): Promise<Response> {
  // 未配置先于验签返回 503（#23 验收 10）：SDK 遇到空 secret 抛的也是
  // 验签错，先验签会把配置缺失伪装成 400。
  const secret = readWebhookSecret();
  if (!secret) {
    return new Response(null, { status: 503 });
  }
  // 签名覆盖的是原始字节：先 text() 拿原始请求体再验签，不能先
  // JSON.parse，也不能 readFormData（会消费并重组请求体）。
  const rawBody = await request.text();
  const signature = request.headers.get("stripe-signature");
  try {
    const event = parseStripeEvent(rawBody, signature, secret);
    switch (event.kind) {
      case "succeeded":
        // Top-up 的补付（ADR 0018）按 metadata.topUpId 分派到 Top-up 的
        // 推进（#1987）：不落进首次付款的 confirmJobPayment——Top-up 的
        // intent 不在 Job 的付款记录上，落进去只会误报
        // payment-intent-mismatch（#1986 验收后续第 2 条）。
        if (event.topUpId !== undefined) {
          // 金额币种原样交给 Core 核对（SYS-041）：intent 一致但金额
          // 币种与 Top-up 记录不符时，Core 只告警、不推进不退款。
          await getServerMarketplace().confirmTopUp(
            event.topUpId,
            event.paymentIntentId,
            {
              amount: event.amount,
              currency: event.currency,
              customer: event.customer,
            },
          );
          break;
        }
        // 金额币种与 Stripe Customer（#1126、#1400）：付款记录没有
        // intent 时用来兜底关联，intent 一致时用来核对金额币种
        //（SYS-041），对不上时 Core 只告警、不推进。
        await getServerMarketplace().confirmJobPayment(
          event.jobId,
          event.paymentIntentId,
          {
            amount: event.amount,
            currency: event.currency,
            customer: event.customer,
          },
        );
        break;
      case "failed":
        // Top-up 的 PI 失败 / 取消不影响 Job（#1987）：钱没到账，Job
        // 价格没动、没有它可结算的付款记录，不调 failJobPayment；作废
        // 由 Requester 放弃或 #1990 处理。
        if (event.topUpId !== undefined) {
          break;
        }
        // 原因码按事件类型经对账共用的映射出（#3558）：webhook 先到的
        // 单与超时对账写同一个码；后到的一方不覆盖——settleJobPayment
        // 只在本次结算生效时写（#1121）。
        await getServerMarketplace().failJobPayment(
          event.jobId,
          event.paymentIntentId,
          failureReasonForSettledIntent(event.intentStatus),
          {
            amount: event.amount,
            currency: event.currency,
            customer: event.customer,
          },
        );
        break;
      case "refund":
        // 退款事件（#2130）只落 gateway_refund_events、首次转失败时告警；
        // 不调网关、不触发派发——已退口径由下一轮退款派发读到。幂等靠
        // 表的主键（退款号）与终态 / 乱序守卫，重放不重复计入、不重复告警。
        // #2947：pending 退款确认成功时补发 jobRefunded 站内通知，
        // #3848：网关外退款（Stripe 后台手工退）后来确认成功、差额被它
        // 全部吸收时也补发。notifier 用 getServerNotifier()——只写站内、
        // 不挂短信出口（写法同 marketplace.server 里 refundDispatchRule 的
        // 接法）；通知侧自己兜住异常，不让 webhook 回 5xx。
        // #3782：存储里的状态是 succeeded、这笔 PaymentIntent 是一笔已生效
        // 的补付且累计退满时，把补付标成 refunded（Stripe 后台手工退的款
        // 只走这条路）。已退只算网关已确认的（#3947）：同一 PI 上还有
        // pending 的退款就不标，等最后一笔确认的那次事件再标。读库、标记
        // 抛错不 catch：回 500 让 Stripe 重投，事件已落库、标记幂等，重投
        // 时补标。
        await recordGatewayRefundEvent(
          {
            repo: getServerRepository(),
            notify: {
              notifier: getServerNotifier(),
              repo: getServerRepository(),
            },
            topUps: getServerRepository(),
          },
          event,
        );
        break;
      case "ignored":
        break;
    }
    return new Response(null, { status: 200 });
  } catch (error) {
    if (isStripeSignatureError(error)) {
      // 日志不写事件体和签名头：体里可能有账单地址、邮箱（#860 Watch out）。
      // 不在进程里计数（多实例），每失败一次打一行，阈值交给日志平台。
      opsAlert("stripe-webhook-signature-invalid");
      return new Response(null, { status: 400 });
    }
    if (isStripeWebhookMalformed(error)) {
      // 签名合法但结构错误（体不是 JSON、体不是对象、事件壳不被 SDK
      // 认识，#3304 RFD-002；缺 data 或 data.object 按 SYS-039 口径改回
      // 200 ignored，不再算畸形）：不是本服务的问题，回 400 让 Stripe
      // 停止重投，不冒成 500 触发重试风暴；与验签失败同级打一行
      // ops-alert。日志不写事件体（同上）。
      opsAlert("stripe-webhook-malformed");
      return new Response(null, { status: 400 });
    }
    // 数据库等其他错误不 catch：500 让 Stripe 按它的重试策略重投。
    throw error;
  }
}
