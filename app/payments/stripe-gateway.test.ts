// Stripe 适配器的契约测试（#515）。分两组：
//
// 1. 不需要密钥的用例（不支持的方法抛错）——CI 里照常跑。
// 2. sandbox 契约（paymentGatewayContract + Stripe 特有断言）——vitest
//    不会自动加载 .env，本地手动跑前先把 STRIPE_SECRET_KEY=sk_test_...
//    写进 .env，然后：
//
//      node --env-file=.env node_modules/.bin/vitest run app/payments
//
//    没配密钥时整组跳过而不是失败（#23 验收 1）：CI 不配 Stripe 密钥。
//    契约的 jobId / idempotencyKey 每次运行随机生成，不会撞上 Stripe
//    24 小时的幂等键缓存。

import { describe, expect, it } from "vitest";
import Stripe from "stripe";

import { paymentGatewayContract } from "../core/payment-gateway-contract";
import { createStripeGateway } from "./stripe-gateway.server";

const secretKey = process.env.STRIPE_SECRET_KEY;

describe("createStripeGateway（不需要密钥的行为）", () => {
  it("charge 抛错：改价、加价的补扣不在 #23 范围内", async () => {
    const gateway = createStripeGateway("sk_test_构造不调用 API");
    await expect(gateway.charge("requester-1", 1_000)).rejects.toThrow(
      /Stripe 适配器不支持 charge/,
    );
  });

  it("payout 抛错：真实 Payout 见 #24", async () => {
    const gateway = createStripeGateway("sk_test_构造不调用 API");
    await expect(gateway.payout("worker-1", 1_000)).rejects.toThrow(
      /Stripe 适配器不支持 payout/,
    );
  });
});

// 只拿测试密钥跑：live 密钥（sk_live_）一律跳过，避免契约测试动真钱
describe.skipIf(!secretKey?.startsWith("sk_test_"))("StripePaymentGateway（sandbox 契约）", () => {
  // describe.skipIf 也会执行回调体收集用例，SDK 客户端必须惰性建，
  // 否则没配密钥时收集阶段就抛错、整组变失败而不是跳过
  const stripe = () => new Stripe(secretKey!);

  paymentGatewayContract("StripePaymentGateway", async () => ({
    gateway: createStripeGateway(secretKey!),
    // Stripe 的 succeed：用测试卡 confirm（#23 验收 7 的配套）。
    // pm_card_visa 是 Stripe 内置测试付款方式，confirm 后立即 succeeded
    succeed: async (id) => {
      await stripe().paymentIntents.confirm(id, {
        payment_method: "pm_card_visa",
        // automatic_payment_methods 开着时 Stripe 要求 confirm 带
        // return_url（测试卡不会真跳转），只在测试里给
        return_url: "https://example.com/return",
      });
    },
  }));

  // Stripe 特有的结构断言（#23 验收 7）：端口看不到这些字段，
  // 用 SDK 把 PaymentIntent 读回来逐项核对——平台是收款方
  // （ADR 0010），不能带 on_behalf_of 或 transfer_data。
  it("创建的 PaymentIntent：NZD、金额一致、transfer_group 与 metadata.jobId 是 Job id、无 on_behalf_of / transfer_data", async () => {
    const gateway = createStripeGateway(secretKey!);
    const jobId = `job-${crypto.randomUUID()}`;
    const info = await gateway.createPaymentIntent({
      jobId,
      amount: 23_456,
    });

    const raw = await stripe().paymentIntents.retrieve(info.id);
    expect(raw.currency).toBe("nzd");
    expect(raw.amount).toBe(23_456);
    expect(raw.transfer_group).toBe(jobId);
    expect(raw.metadata.jobId).toBe(jobId);
    // Stripe 对未设置的可空字段可能省略键（undefined）也可能显式 null，
    // 两种都算「没有」
    expect(raw.on_behalf_of ?? null).toBeNull();
    expect(raw.transfer_data ?? null).toBeNull();
  });

  // 验收 3 的 Stripe 侧核对：契约只比 reference，这里用 SDK 读回来，
  // 确认退的是入参的部分金额，且同一幂等键重放后 Stripe 上只有一笔退款
  it("refund 按给定金额部分退款；同一幂等键重放后 Stripe 上只有一笔退款", async () => {
    const gateway = createStripeGateway(secretKey!);
    const jobId = `job-${crypto.randomUUID()}`;
    const intent = await gateway.createPaymentIntent({
      jobId,
      amount: 5_000,
    });
    await stripe().paymentIntents.confirm(intent.id, {
      payment_method: "pm_card_visa",
      return_url: "https://example.com/return",
    });

    const key = `refund-${crypto.randomUUID()}`;
    const first = await gateway.refund({
      paymentIntentId: intent.id,
      amount: 2_000,
      idempotencyKey: key,
    });
    await gateway.refund({
      paymentIntentId: intent.id,
      amount: 2_000,
      idempotencyKey: key,
    });

    const refund = await stripe().refunds.retrieve(first.reference);
    expect(refund.amount).toBe(2_000);
    expect(refund.payment_intent).toBe(intent.id);

    const refunds = await stripe().refunds.list({ payment_intent: intent.id });
    expect(refunds.data).toHaveLength(1);

    const raw = await stripe().paymentIntents.retrieve(intent.id);
    // 没 expand 时 latest_charge 是 charge id 字符串
    if (typeof raw.latest_charge !== "string") {
      throw new Error("succeeded 的 PaymentIntent 应有 latest_charge id");
    }
    const charge = await stripe().charges.retrieve(raw.latest_charge);
    expect(charge.amount_refunded).toBe(2_000);
  });
});
