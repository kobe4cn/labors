import { beforeEach, describe, expect, it } from "vitest";

import type { PaymentGateway, PaymentIntentInfo } from "./ports";

/**
 * PaymentGateway 契约用例（写法照 photoStoreContract，#78 / ADR 0005 的
 * 思路：契约同时覆盖 fake 与真实适配器）。同一套用例分别跑
 * FakePaymentGateway（app/core/fakes.test.ts，CI 里跑）和 Stripe 适配器
 * （app/payments/stripe-gateway.test.ts，本地配 STRIPE_SECRET_KEY 手动
 * 触发，缺密钥跳过而不是失败，#23 验收 1）。本文件不是测试文件
 * （名字不带 .test.），由各实现的测试文件调用。
 *
 * 契约对端口的约定（#515）：
 * - createPaymentIntent 以 jobId 为幂等键，同一 Job 重复创建返回同一 id；
 * - 未带 customer 的收款意图初始状态 requires_payment_method，
 *   clientSecret 以 intent id 开头（Stripe 是 `<id>_secret_...`）；
 * - refund 按给定金额部分退款，同一 idempotencyKey 重放返回同一
 *   reference、不产生第二笔退款。
 *
 * Stripe 账号的共享状态没法重置，且幂等键缓存 24 小时：jobId 与
 * idempotencyKey 每条用例随机生成，避免跨用例、跨运行互相污染。
 */

/** 每条用例拿自己的网关；succeed 把收款意图推进到 succeeded。 */
export interface PaymentGatewayHandle {
  gateway: PaymentGateway;
  succeed(id: string): Promise<void>;
}

export function paymentGatewayContract(
  name: string,
  make: () => Promise<PaymentGatewayHandle>,
): void {
  describe(name, () => {
    let gateway: PaymentGateway;
    let succeed: (id: string) => Promise<void>;

    beforeEach(async () => {
      const handle = await make();
      gateway = handle.gateway;
      succeed = handle.succeed;
    });

    it("createPaymentIntent 返回入参的 jobId 与金额，初始 requires_payment_method，clientSecret 以 id 开头；getPaymentIntent 读回同一条", async () => {
      const jobId = `job-${crypto.randomUUID()}`;
      const intent = await gateway.createPaymentIntent({
        jobId,
        amount: 12_345,
      });

      expect(intent.id).not.toBe("");
      expect(intent.jobId).toBe(jobId);
      expect(intent.amount).toBe(12_345);
      expect(intent.status).toBe("requires_payment_method");
      expect(intent.clientSecret?.startsWith(intent.id)).toBe(true);

      const read = await gateway.getPaymentIntent(intent.id);
      expect(read.id).toBe(intent.id);
      expect(read.jobId).toBe(jobId);
      expect(read.amount).toBe(12_345);
      expect(read.status).toBe("requires_payment_method");
    });

    it("同一个 jobId 重复创建返回同一个 PaymentIntent id", async () => {
      const jobId = `job-${crypto.randomUUID()}`;
      const first = await gateway.createPaymentIntent({
        jobId,
        amount: 5_000,
      });
      const second = await gateway.createPaymentIntent({
        jobId,
        amount: 5_000,
      });

      expect(second.id).toBe(first.id);
    });

    it("succeed 后 getPaymentIntent 报告 succeeded，id、jobId、金额不变", async () => {
      const jobId = `job-${crypto.randomUUID()}`;
      const intent = await gateway.createPaymentIntent({
        jobId,
        amount: 8_000,
      });

      await succeed(intent.id);

      const after = await gateway.getPaymentIntent(intent.id);
      expect(after.status).toBe("succeeded");
      expect(after.id).toBe(intent.id);
      expect(after.jobId).toBe(jobId);
      expect(after.amount).toBe(8_000);
    });

    // #1033 的兜底对账查询：付款记录还没落到 intent id 时按 Job 找回
    // 已扣款的意图。Stripe 走 Search API，数据可查有约 1 分钟延迟——
    // succeed 后轮询等它可查（用例超时放宽到 120s）；Fake 立即可见，
    // 第一轮就返回不会真等。
    it("findSucceededPaymentIntentByJob：意图未成功时 undefined，succeed 后按 Job 找回同一条", async () => {
      const jobId = `job-${crypto.randomUUID()}`;
      const intent = await gateway.createPaymentIntent({
        jobId,
        amount: 6_000,
      });

      expect(await gateway.findSucceededPaymentIntentByJob(jobId)).toBeUndefined();

      await succeed(intent.id);

      let found: PaymentIntentInfo | undefined;
      for (let attempt = 0; attempt < 30 && found === undefined; attempt++) {
        found = await gateway.findSucceededPaymentIntentByJob(jobId);
        if (found === undefined) {
          await new Promise((resolve) => setTimeout(resolve, 3_000));
        }
      }
      expect(found?.id).toBe(intent.id);
      expect(found?.jobId).toBe(jobId);
      expect(found?.amount).toBe(6_000);
      expect(found?.status).toBe("succeeded");
    }, 120_000);

    it("refund 部分退款返回 reference；同一幂等键重放返回同一 reference，不同键是另一笔", async () => {
      const jobId = `job-${crypto.randomUUID()}`;
      const intent = await gateway.createPaymentIntent({
        jobId,
        amount: 5_000,
      });
      await succeed(intent.id);

      const key = `refund-${crypto.randomUUID()}`;
      const first = await gateway.refund({
        paymentIntentId: intent.id,
        amount: 2_000,
        idempotencyKey: key,
      });
      // 重放：幂等键去重，返回同一 reference 而不是再退一笔
      const replay = await gateway.refund({
        paymentIntentId: intent.id,
        amount: 2_000,
        idempotencyKey: key,
      });
      expect(replay.reference).toBe(first.reference);

      // 对照：不同幂等键是真正的新退款，reference 不同——证明上面的相等
      // 是幂等去重，不是实现里 reference 恒等
      const other = await gateway.refund({
        paymentIntentId: intent.id,
        amount: 1_500,
        idempotencyKey: `refund-${crypto.randomUUID()}`,
      });
      expect(other.reference).not.toBe(first.reference);
    });
  });
}
