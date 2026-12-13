// Stripe 适配器（ADR 0010：separate charges and transfers，平台是收款方，
// 不用 on_behalf_of，也不用 transfer_data；#515）。只实现收款三方法。
// #1010 起由 app/core/marketplace.server.ts 接线：生产配了
// STRIPE_SECRET_KEY 时用本适配器，收款开关另要求 STRIPE_PUBLISHABLE_KEY
// 也配了；开发仍用 Fake。
//
// charge（改价、加价的补扣）与 payout（真实 Payout，#24）不在 #23 范围内，
// 调用直接抛错，不做任何替代实现。

import Stripe from "stripe";

import type {
  CreatePaymentIntentInput,
  PaymentGateway,
  PaymentIntentInfo,
  RefundInput,
} from "../core/ports";
import { isPlausibleId } from "../core/ids";

/** 端口定义的状态子集（见 ports/payments.ts），SDK 状态先过这一关再用。 */
const PAYMENT_INTENT_STATUSES: ReadonlySet<string> = new Set<
  PaymentIntentInfo["status"]
>([
  "requires_payment_method",
  "requires_confirmation",
  "requires_action",
  "processing",
  "succeeded",
  "canceled",
]);

function isPortStatus(status: string): status is PaymentIntentInfo["status"] {
  return PAYMENT_INTENT_STATUSES.has(status);
}

/**
 * SDK 的 PaymentIntent 转端口信息。本适配器创建的意图都带
 * metadata.jobId；缺它的意图不是本平台创建的，读不出 jobId 就抛错，
 * 不编造。status 超出端口子集（如手动 capture 的 requires_capture）
 * 同样抛错，不做静默映射。
 */
function toPaymentIntentInfo(intent: Stripe.PaymentIntent): PaymentIntentInfo {
  const jobId = intent.metadata?.jobId;
  if (typeof jobId !== "string" || jobId === "") {
    throw new Error(
      `PaymentIntent ${intent.id} has no metadata.jobId; not created by this platform?`,
    );
  }
  const status = intent.status;
  if (!isPortStatus(status)) {
    throw new Error(`unexpected PaymentIntent status: ${status}`);
  }
  return {
    id: intent.id,
    jobId,
    amount: intent.amount,
    status,
    clientSecret: intent.client_secret ?? null,
  };
}

/**
 * 用给定的 Stripe 密钥建 PaymentGateway。密钥由调用方传入（接线票从
 * 环境读）；这里不读 process.env，也不在模块顶层做任何事。
 */
export function createStripeGateway(secretKey: string): PaymentGateway {
  const stripe = new Stripe(secretKey);

  return {
    async charge() {
      throw new Error(
        "Stripe 适配器不支持 charge：改价、加价的补扣不在 #23 范围内",
      );
    },

    async payout() {
      throw new Error("Stripe 适配器不支持 payout：真实 Payout 见 #24");
    },

    async createPaymentIntent(
      input: CreatePaymentIntentInput,
    ): Promise<PaymentIntentInfo> {
      const params: Stripe.PaymentIntentCreateParams = {
        amount: input.amount,
        currency: "nzd",
        // 平台是收款方（ADR 0010）：transfer_group 只做对账分组，
        // 分账在打款侧用 transfer 解决，不走 transfer_data
        transfer_group: input.jobId,
        metadata: { jobId: input.jobId },
        automatic_payment_methods: { enabled: true },
      };
      if (input.customer) {
        // Organization 共享付款方式的离线扣款（ADR 0010）
        params.customer = input.customer.customerId;
        params.payment_method = input.customer.paymentMethodId;
        params.off_session = true;
        params.confirm = true;
      }
      const intent = await stripe.paymentIntents.create(params, {
        // 幂等键就是 jobId：同一个 Job 重复创建返回同一个 PaymentIntent。
        // Stripe 幂等键缓存 24 小时，之后同键会真的重建，调用方不能
        // 依赖它做更长期的去重
        idempotencyKey: input.jobId,
      });
      return toPaymentIntentInfo(intent);
    },

    async getPaymentIntent(id: string): Promise<PaymentIntentInfo> {
      return toPaymentIntentInfo(await stripe.paymentIntents.retrieve(id));
    },

    async findSucceededPaymentIntentByJob(
      jobId: string,
    ): Promise<PaymentIntentInfo | undefined> {
      // jobId 要拼进 Search 查询串：形状先过 isPlausibleId
      // （[A-Za-z0-9_-]{1,128}，同仓库读路径的关卡），引号、反斜杠、
      // 控制字符进不了查询语句。id 来自仓库（randomUUID），挡的是数据
      // 异常与查询注入；非法形状抛错而不是静默返回 undefined——静默会把
      // 本该让人看到的单伪装成「网关上没有」。
      if (!isPlausibleId(jobId)) {
        throw new Error(
          "findSucceededPaymentIntentByJob: implausible job id",
        );
      }
      // 用 Search 而不是 list：list 不支持按 metadata 过滤。Search 数据
      // 可查有约 1 分钟延迟（端口注释写明只用于超时兜底）。成功状态取回
      // 来自行筛，不放进查询串——免得依赖 Search 对 status 字段的支持。
      const page = await stripe.paymentIntents.search({
        query: `metadata['jobId']:'${jobId}'`,
      });
      const intent = page.data.find((item) => item.status === "succeeded");
      return intent === undefined ? undefined : toPaymentIntentInfo(intent);
    },

    async refund(input: RefundInput): Promise<{ reference: string }> {
      const refund = await stripe.refunds.create(
        {
          payment_intent: input.paymentIntentId,
          amount: input.amount,
        },
        { idempotencyKey: input.idempotencyKey },
      );
      return { reference: refund.id };
    },
  };
}
