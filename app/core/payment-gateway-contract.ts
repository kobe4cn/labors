import { beforeEach, describe, expect, it } from "vitest";

import { SetupIntentNotFoundError } from "./ports";
import type {
  PaymentGateway,
  PaymentIntentInfo,
  SavedPaymentMethod,
} from "./ports";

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
 *   reference、不产生第二笔退款；
 * - refund 带 ledgerEntryId 时，网关上这笔退款的 metadata 读回等于它；
 *   传 null 时读回没有这个键（#1474：幂等键有时效，过期后的重放靠它
 *   对账、查出重复退款）。
 *
 * Organization 绑定付款方式的约定（#1122，ADR 0010）：
 * - createCustomer 建 Customer，createSetupIntent 拿 clientSecret，
 *   getSetupIntent 读回同一 Customer；
 * - getSetupIntent 读不存在的 id 抛 SetupIntentNotFoundError，message 不带
 *   id（#1317）；网关自己的故障照旧原样抛；
 * - 绑定完成后 getPaymentMethodSummary 只回 type / brand / last4；
 * - detachPaymentMethod 解绑成功，解绑后摘要仍可读（Stripe 侧仍可 retrieve）；
 * - getPaymentMethodCustomerId 绑定后读回所属 Customer，解绑后为 undefined
 *   （#1243：SetupIntent 解绑后仍是 succeeded，靠它判断付款方式还能不能用）；
 * - 带 customer 的 createPaymentIntent（离线扣款）被拒不抛：返回
 *   requires_payment_method + declineCode；发卡行要求验证返回
 *   requires_action + declineCode authentication_required。同 jobId 重放
 *   拿到同一结果；getPaymentIntent 读回网关上的真实状态（两种都是
 *   requires_payment_method + 同一 declineCode）。
 *
 * Stripe 账号的共享状态没法重置，且幂等键缓存 24 小时：jobId 与
 * idempotencyKey 每条用例随机生成，避免跨用例、跨运行互相污染。
 */

/** 每条用例拿自己的网关；succeed 把收款意图推进到 succeeded。 */
export interface PaymentGatewayHandle {
  gateway: PaymentGateway;
  succeed(id: string): Promise<void>;
  /**
   * 把 SetupIntent 推进到 succeeded 并挂上付款方式（#1122）：Fake 是
   * 直接推状态，Stripe 侧用测试卡 confirm。
   */
  completeSetupIntent(id: string): Promise<void>;
  /**
   * 备好一个已绑定的付款方式，下一次用它离线扣款会被发卡行拒绝，错误码
   * generic_decline（#1122）：Fake 用 declineNextOffSessionPayment 旋钮，
   * Stripe 用绑卡成功、扣款被拒的测试卡。
   */
  savedPaymentMethodThatDeclines(): Promise<SavedPaymentMethod>;
  /**
   * 备好一个已绑定的付款方式，下一次用它离线扣款时发卡行要求验证
   * （#1122）：Fake 用 requireActionNextOffSessionPayment 旋钮，Stripe 用
   * 总是要求验证的测试卡。
   */
  savedPaymentMethodRequiringAuthentication(): Promise<SavedPaymentMethod>;
  /**
   * 按退款 reference 读回网关侧这笔退款的 metadata.ledgerEntryId（#1474）；
   * 网关上这笔退款没有这个键时返回 undefined，网关上找不到这个 reference
   * 对应的退款时抛错——找不到也回 undefined 的话，「传 null」那条用例在
   * reference 传错时空过（#1561）。Fake 从退款记录里取，Stripe 用 SDK
   * retrieve（不存在的 id 由 SDK 抛错）。
   */
  refundLedgerEntryId(reference: string): Promise<string | undefined>;
}

export function paymentGatewayContract(
  name: string,
  make: () => Promise<PaymentGatewayHandle>,
): void {
  describe(name, () => {
    let gateway: PaymentGateway;
    let succeed: (id: string) => Promise<void>;
    let completeSetupIntent: (id: string) => Promise<void>;
    let refundLedgerEntryId: (reference: string) => Promise<string | undefined>;
    let handle: PaymentGatewayHandle;

    beforeEach(async () => {
      handle = await make();
      gateway = handle.gateway;
      succeed = handle.succeed;
      completeSetupIntent = handle.completeSetupIntent;
      refundLedgerEntryId = handle.refundLedgerEntryId;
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
      const ledgerEntryId = `entry-${crypto.randomUUID()}`;
      const first = await gateway.refund({
        paymentIntentId: intent.id,
        amount: 2_000,
        idempotencyKey: key,
        ledgerEntryId,
      });
      // 重放：幂等键去重，返回同一 reference 而不是再退一笔
      const replay = await gateway.refund({
        paymentIntentId: intent.id,
        amount: 2_000,
        idempotencyKey: key,
        ledgerEntryId,
      });
      expect(replay.reference).toBe(first.reference);

      // 对照：不同幂等键是真正的新退款，reference 不同——证明上面的相等
      // 是幂等去重，不是实现里 reference 恒等
      const other = await gateway.refund({
        paymentIntentId: intent.id,
        amount: 1_500,
        idempotencyKey: `refund-${crypto.randomUUID()}`,
        ledgerEntryId: `entry-${crypto.randomUUID()}`,
      });
      expect(other.reference).not.toBe(first.reference);
    });

    // #1474：网关退款的 metadata 带账本分录 id，用来和 Stripe 对账——
    // 幂等键只存 24 小时，过期后的重放会真的再退一次，到时候靠它查出
    // 重复退款。没有分录的退款路径传 null，网关侧不写这个键。
    it("refund 带 ledgerEntryId：网关上这笔退款的 metadata 读回等于它", async () => {
      const jobId = `job-${crypto.randomUUID()}`;
      const intent = await gateway.createPaymentIntent({
        jobId,
        amount: 5_000,
      });
      await succeed(intent.id);
      const ledgerEntryId = `entry-${crypto.randomUUID()}`;

      const { reference } = await gateway.refund({
        paymentIntentId: intent.id,
        amount: 2_000,
        idempotencyKey: `refund-${crypto.randomUUID()}`,
        ledgerEntryId,
      });

      expect(await refundLedgerEntryId(reference)).toBe(ledgerEntryId);
    });

    it("refund 的 ledgerEntryId 为 null：网关上这笔退款没有这个 metadata 键", async () => {
      const jobId = `job-${crypto.randomUUID()}`;
      const intent = await gateway.createPaymentIntent({
        jobId,
        amount: 5_000,
      });
      await succeed(intent.id);

      const { reference } = await gateway.refund({
        paymentIntentId: intent.id,
        amount: 2_000,
        idempotencyKey: `refund-${crypto.randomUUID()}`,
        ledgerEntryId: null,
      });

      expect(await refundLedgerEntryId(reference)).toBeUndefined();
    });

    // #1122：Organization 绑定付款方式（ADR 0010）。建 Customer → 建
    // SetupIntent → 客户端确认 → 读摘要 → 解绑，Fake 与 Stripe 各跑一遍。
    it("createCustomer 建归属，createSetupIntent 的 clientSecret 以 id 开头，getSetupIntent 读回同一 Customer", async () => {
      const { customerId } = await gateway.createCustomer({
        organizationId: `org-${crypto.randomUUID()}`,
      });
      expect(customerId).not.toBe("");

      const setupIntent = await gateway.createSetupIntent(customerId);
      expect(setupIntent.id).not.toBe("");
      expect(setupIntent.clientSecret.startsWith(setupIntent.id)).toBe(true);
      expect(setupIntent.status).toBe("requires_payment_method");

      const read = await gateway.getSetupIntent(setupIntent.id);
      expect(read.id).toBe(setupIntent.id);
      expect(read.customerId).toBe(customerId);
      expect(read.status).toBe("requires_payment_method");
    });

    // #1317：读不存在的 SetupIntent，两个实现都抛端口的
    // SetupIntentNotFoundError——core 靠 instanceof 把它和网关故障分开。
    // message 不带 id（路由层会记日志；Stripe 的原始文案是带的）。
    it("getSetupIntent 读不存在的 id：抛 SetupIntentNotFoundError，message 不带 id（#1317）", async () => {
      const missingId = `seti_missing_${crypto.randomUUID()}`;
      const error: unknown = await gateway
        .getSetupIntent(missingId)
        .catch((caught: unknown) => caught);

      expect(error).toBeInstanceOf(SetupIntentNotFoundError);
      expect((error as Error).name).toBe("SetupIntentNotFoundError");
      expect((error as Error).message).not.toContain(missingId);
    });

    it("SetupIntent 完成后挂上付款方式：getPaymentMethodSummary 只回 type / brand / last4", async () => {
      const { customerId } = await gateway.createCustomer({
        organizationId: `org-${crypto.randomUUID()}`,
      });
      const setupIntent = await gateway.createSetupIntent(customerId);

      await completeSetupIntent(setupIntent.id);

      const done = await gateway.getSetupIntent(setupIntent.id);
      expect(done.status).toBe("succeeded");
      expect(done.paymentMethodId).not.toBe("");
      expect(done.paymentMethodId).not.toBeUndefined();

      const summary = await gateway.getPaymentMethodSummary(
        done.paymentMethodId!,
      );
      // 只挑品牌与末 4 位：完整 PaymentMethod 有账单地址、指纹等敏感
      // 字段，一个都不许带出来（#1122）
      expect(
        Object.keys(summary).every((key) =>
          ["type", "brand", "last4"].includes(key),
        ),
      ).toBe(true);
      expect(summary.type === "card" || summary.type === "nz_bank_account").toBe(
        true,
      );
      expect(summary.last4).toMatch(/^\d{4}$/);
    });

    it("detachPaymentMethod 解绑成功；摘要仍可读（Stripe 解绑后仍可 retrieve），所属 Customer 变为 undefined，SetupIntent 仍是 succeeded", async () => {
      const { customerId } = await gateway.createCustomer({
        organizationId: `org-${crypto.randomUUID()}`,
      });
      const setupIntent = await gateway.createSetupIntent(customerId);
      await completeSetupIntent(setupIntent.id);
      const { paymentMethodId } = await gateway.getSetupIntent(setupIntent.id);

      expect(await gateway.getPaymentMethodCustomerId(paymentMethodId!)).toBe(
        customerId,
      );

      await gateway.detachPaymentMethod(paymentMethodId!);

      expect(
        await gateway.getPaymentMethodCustomerId(paymentMethodId!),
      ).toBeUndefined();
      expect((await gateway.getSetupIntent(setupIntent.id)).status).toBe(
        "succeeded",
      );
      const summary = await gateway.getPaymentMethodSummary(paymentMethodId!);
      expect(summary.type === "card" || summary.type === "nz_bank_account").toBe(
        true,
      );
    });

    // #1122：离线扣款的结果以状态返回而不是抛错（ADR 0010「待付款」）。
    // 同一 jobId 重放走幂等，拿到同一个结果（不改幂等键）。
    it("离线扣款被拒不抛：requires_payment_method + declineCode；重放同结果，getPaymentIntent 读回同状态与错误码", async () => {
      const customer = await handle.savedPaymentMethodThatDeclines();
      const jobId = `job-${crypto.randomUUID()}`;

      const declined = await gateway.createPaymentIntent({
        jobId,
        amount: 5_000,
        customer,
      });

      expect(declined.jobId).toBe(jobId);
      expect(declined.amount).toBe(5_000);
      expect(declined.status).toBe("requires_payment_method");
      expect(declined.declineCode).toBe("generic_decline");

      const replay = await gateway.createPaymentIntent({
        jobId,
        amount: 5_000,
        customer,
      });
      expect(replay.id).toBe(declined.id);
      expect(replay.status).toBe("requires_payment_method");
      expect(replay.declineCode).toBe("generic_decline");

      const read = await gateway.getPaymentIntent(declined.id);
      expect(read.status).toBe("requires_payment_method");
      expect(read.declineCode).toBe("generic_decline");
    });

    it("离线扣款要求验证不抛：requires_action + declineCode authentication_required；重放同结果，getPaymentIntent 读回 requires_payment_method", async () => {
      const customer = await handle.savedPaymentMethodRequiringAuthentication();
      const jobId = `job-${crypto.randomUUID()}`;

      const intent = await gateway.createPaymentIntent({
        jobId,
        amount: 5_000,
        customer,
      });

      expect(intent.jobId).toBe(jobId);
      expect(intent.status).toBe("requires_action");
      expect(intent.declineCode).toBe("authentication_required");

      const replay = await gateway.createPaymentIntent({
        jobId,
        amount: 5_000,
        customer,
      });
      expect(replay.id).toBe(intent.id);
      expect(replay.status).toBe("requires_action");
      expect(replay.declineCode).toBe("authentication_required");

      // 网关上的真实状态：Stripe 离线扣款要求验证时意图停在
      // requires_payment_method，错误码留在 last_payment_error
      const read = await gateway.getPaymentIntent(intent.id);
      expect(read.status).toBe("requires_payment_method");
      expect(read.declineCode).toBe("authentication_required");
    });
  });
}
