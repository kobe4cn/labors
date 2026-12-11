import { describe, expect, it } from "vitest";

import { FakeNotifier } from "./fakes/messaging";
import { FakePaymentGateway } from "./fakes/payments";
import { InMemoryPhotoStore, InMemoryRepository } from "./fakes";
import { notifierContract } from "./notifier-contract";
import { paymentGatewayContract } from "./payment-gateway-contract";
import { photoStoreContract } from "./photo-store-contract";
import { repositoryContract } from "./repository-contract";

// ADR 0005：内存 fake 也跑同一套契约（app/core/repository-contract.ts），
// 保证它与 PostgreSQL 适配器行为一致；业务规则测试继续用 fake。
repositoryContract("InMemoryRepository", async () => ({
  repo: new InMemoryRepository(),
  reset: async () => {},
}));

// PhotoStore 同理（app/core/photo-store-contract.ts）：fake 与磁盘适配器
// 行为一致；S3 适配器不连真实服务，只有单元测试（#78）。
photoStoreContract("InMemoryPhotoStore", async () => ({
  store: new InMemoryPhotoStore(),
  reset: async () => {},
}));

// PaymentGateway 同理（app/core/payment-gateway-contract.ts）：fake 与
// Stripe 适配器行为一致；Stripe 的契约在 app/payments/stripe-gateway.test.ts，
// 配 STRIPE_SECRET_KEY 本地手动跑（#515）。
paymentGatewayContract("FakePaymentGateway", async () => {
  const gateway = new FakePaymentGateway();
  return { gateway, succeed: (id) => gateway.succeed(id) };
});

// Notifier 同理（app/core/notifier-contract.ts，#536）：目前只有内存版
// FakeNotifier（生产也暂用它，持久化是后续票）；PostgreSQL 版落地时在
// app/db/postgres-repository.test.ts 里跑同一套契约。
notifierContract("FakeNotifier", async () => ({
  notifier: new FakeNotifier(),
  reset: async () => {},
}));

// 契约之外的 fake 专属行为（错误路径、离线扣款），Stripe 侧不共享：
// Stripe 的失败语义由 API 决定，接线票（#23 子票 6）再对齐。
describe("FakePaymentGateway（契约之外的 fake 行为）", () => {
  it("failNextPaymentIntent 让下一次 createPaymentIntent 抛错，且不留下意图", async () => {
    const gateway = new FakePaymentGateway();
    gateway.failNextPaymentIntent();
    await expect(
      gateway.createPaymentIntent({ jobId: "job-1", amount: 1_000 }),
    ).rejects.toThrow(/createPaymentIntent failed/);
    expect(gateway.paymentIntents).toEqual([]);
  });

  it("同一 jobId 但金额不同：幂等重放抛错（与 Stripe 幂等键参数一致性一致）", async () => {
    const gateway = new FakePaymentGateway();
    await gateway.createPaymentIntent({ jobId: "job-1", amount: 1_000 });
    await expect(
      gateway.createPaymentIntent({ jobId: "job-1", amount: 2_000 }),
    ).rejects.toThrow(/amount/);
  });

  it("带 customer 的 createPaymentIntent 按离线扣款确认：processing、无 clientSecret", async () => {
    const gateway = new FakePaymentGateway();
    const intent = await gateway.createPaymentIntent({
      jobId: "job-1",
      amount: 1_000,
      customer: { customerId: "cus_1", paymentMethodId: "pm_1" },
    });
    expect(intent.status).toBe("processing");
    expect(intent.clientSecret).toBeNull();
  });

  it("fail(id) 把 PaymentIntent 置为 canceled；succeed 再推回 succeeded", async () => {
    const gateway = new FakePaymentGateway();
    const intent = await gateway.createPaymentIntent({
      jobId: "job-1",
      amount: 1_000,
    });
    await gateway.fail(intent.id);
    expect((await gateway.getPaymentIntent(intent.id)).status).toBe("canceled");
    await gateway.succeed(intent.id);
    expect((await gateway.getPaymentIntent(intent.id)).status).toBe("succeeded");
  });

  it("refund 未成功的意图抛错", async () => {
    const gateway = new FakePaymentGateway();
    const intent = await gateway.createPaymentIntent({
      jobId: "job-1",
      amount: 1_000,
    });
    await expect(
      gateway.refund({
        paymentIntentId: intent.id,
        amount: 500,
        idempotencyKey: "refund-1",
      }),
    ).rejects.toThrow(/succeeded/);
    expect(gateway.refunds).toEqual([]);
  });

  it("累计退款超过已付金额抛错；同一幂等键重放不重复记账", async () => {
    const gateway = new FakePaymentGateway();
    const intent = await gateway.createPaymentIntent({
      jobId: "job-1",
      amount: 1_000,
    });
    await gateway.succeed(intent.id);
    await gateway.refund({
      paymentIntentId: intent.id,
      amount: 600,
      idempotencyKey: "refund-1",
    });
    await expect(
      gateway.refund({
        paymentIntentId: intent.id,
        amount: 600,
        idempotencyKey: "refund-2",
      }),
    ).rejects.toThrow(/exceeds paid amount/);

    // 重放已存在的键不新增记录
    await gateway.refund({
      paymentIntentId: intent.id,
      amount: 600,
      idempotencyKey: "refund-1",
    });
    expect(gateway.refunds).toEqual([
      {
        paymentIntentId: intent.id,
        amount: 600,
        idempotencyKey: "refund-1",
        reference: expect.any(String),
      },
    ]);
  });

  it("getPaymentIntent 未知 id 抛错", async () => {
    const gateway = new FakePaymentGateway();
    await expect(gateway.getPaymentIntent("pi_unknown")).rejects.toThrow(
      /pi_unknown/,
    );
  });
});
