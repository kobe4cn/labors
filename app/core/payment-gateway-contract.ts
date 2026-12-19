import { beforeEach, describe, expect, it } from "vitest";

import type { Cents } from "./money";
import {
  GatewayIdempotencyConflictError,
  SetupIntentNotFoundError,
} from "./ports";
import type {
  GatewayRefundInfo,
  GatewayRefundStatus,
  PaymentGateway,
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
 * Top-up 的约定（#1986，ADR 0018）：
 * - createTopUpPaymentIntent 以 topUpId 为幂等键（`topup:<topUpId>`），
 *   同一 topUpId 重复创建返回同一 id；与同一 Job 的首次付款意图互不
 *   命中（两套键空间不同）；
 * - cancelPaymentIntent 未成功时取消成功（canceled 终态），意图已
 *   succeeded 时返回明确结果 { outcome: "succeeded" } 而不抛未分类的
 *   错，调用方据此改走退款；
 * - findSucceededPaymentIntentByJob 跳过带 topUpId 的意图：只有
 *   Top-up 成功不算首次付款成功。
 *
 * 退款对账读侧的约定（#2091）：
 * - getRefund 按退款号取退款：refund() 发出的退款按它的 reference 查
 *   得到；网关上没有这个退款号返回 undefined 而不是抛错（手工抄进来的
 *   退款号抄错是正常输入）；状态不筛，非 succeeded 原样交回。
 * - listRefunds 列出这笔收款意图上的全部退款（#2131）：refund() 发出的
 *   带 metadata 里的分录 id（ledgerEntryId），网关外退款不带；非
 *   succeeded 的状态原样交回，筛选由调用方做。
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
   * 等 PaymentIntent Search 把这条意图的当前状态变成按 metadata.jobId
   * 可查（#1986 的 Top-up 排除用例要用）：Search 数据可查有约 1 分钟
   * 延迟，不等到「按 Job 能查到这条且已是 succeeded」就断言「只剩
   * Top-up 成功时返回 undefined」，去掉排除判断的实现在索引跟上之前
   * 同样返回 undefined，断言空过。Fake 立即可查，直接返回。
   */
  waitForPaymentIntentSearch(jobId: string, intentId: string): Promise<void>;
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
   * reference 传错时空过（#1561）。空串同样按「找不到」抛错（#2127：
   * Stripe 的 handle 不挡的话，SDK 会把空串当列表接口请求，读回
   * undefined，空过）。Fake 从退款记录里取，Stripe 用 SDK retrieve
   * （不存在的 id 由 SDK 抛错，空串在发请求之前挡下）。
   */
  refundLedgerEntryId(reference: string): Promise<string | undefined>;
  /**
   * 造一笔网关外退款（#2091）：不是本网关 refund() 发出的退款——Fake
   * 用 seedExternalRefund 记入，Stripe 用 SDK 直接 create（平台 refund()
   * 不经过它，等价于 Stripe 后台手工退）。sandbox 里退款立即 succeeded，
   * 返回网关上这笔退款的实际信息。
   */
  seedExternalRefund(input: {
    paymentIntentId: string;
    amount: Cents;
  }): Promise<GatewayRefundInfo>;
  /**
   * 造一笔指定状态的网关外退款：「getRefund 非 succeeded 状态原样返回」
   * 那条用例要用。Stripe sandbox 造不出非 succeeded 的退款（测试模式下
   * 退款立即成功），只有 Fake 实现；为 undefined 时该用例运行时跳过，
   * Stripe 的状态透传由 SDK 桩用例覆盖（app/payments/stripe-gateway.test.ts
   * 的「getRefund（离线打桩）」，CI 里跑）。
   */
  seedRefundWithStatus?(
    input: {
      paymentIntentId: string;
      amount: Cents;
      status: GatewayRefundStatus;
    },
  ): Promise<GatewayRefundInfo>;
}

/**
 * Search 类断言的共用轮询（#2127）：有次数上限（attempts）和时间上限
 * （attempts × intervalMs），到上限还没等到就抛错让用例失败，不静默耗
 * 到用例自己的超时。fn 返回 undefined 表示还没等到；第一轮就拿到
 * （Fake 当场可查）不等待。Stripe 的 sandbox handle 与契约用例共用。
 */
export async function pollUntil<T>(
  fn: () => Promise<T | undefined>,
  options: { attempts: number; intervalMs: number; label: string },
): Promise<T> {
  for (let attempt = 0; attempt < options.attempts; attempt++) {
    const found = await fn();
    if (found !== undefined) {
      return found;
    }
    if (attempt < options.attempts - 1) {
      await new Promise((resolve) => setTimeout(resolve, options.intervalMs));
    }
  }
  throw new Error(
    `${options.label}：${options.attempts} 次轮询（约 ${
      (options.attempts * options.intervalMs) / 1000
    } 秒）后仍没等到`,
  );
}

/**
 * @param options.hookTimeoutMs 传给 beforeEach（make）的 hook 超时：
 *   describe 上的 { timeout } 只管用例，管不到 hook，hook 默认还是
 *   10 秒（#2127）；走真实网络的实现（Stripe sandbox）把它放宽到和
 *   用例一致的值。内存实现不用传。
 */
export function paymentGatewayContract(
  name: string,
  make: () => Promise<PaymentGatewayHandle>,
  options?: { hookTimeoutMs?: number },
): void {
  describe(name, () => {
    let gateway: PaymentGateway;
    let succeed: (id: string) => Promise<void>;
    let completeSetupIntent: (id: string) => Promise<void>;
    let waitForPaymentIntentSearch: (
      jobId: string,
      intentId: string,
    ) => Promise<void>;
    let refundLedgerEntryId: (reference: string) => Promise<string | undefined>;
    let seedExternalRefund: PaymentGatewayHandle["seedExternalRefund"];
    let seedRefundWithStatus: PaymentGatewayHandle["seedRefundWithStatus"];
    let handle: PaymentGatewayHandle;

    beforeEach(async () => {
      handle = await make();
      gateway = handle.gateway;
      succeed = handle.succeed;
      completeSetupIntent = handle.completeSetupIntent;
      waitForPaymentIntentSearch = handle.waitForPaymentIntentSearch;
      refundLedgerEntryId = handle.refundLedgerEntryId;
      seedExternalRefund = handle.seedExternalRefund;
      seedRefundWithStatus = handle.seedRefundWithStatus;
    }, options?.hookTimeoutMs);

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

    // #1986：Top-up 按自己的键（topUpId）去重，与首次付款的键（jobId）
    // 空间不同——同一 Job 的 Top-up 意图与首次付款意图互不命中。故意
    // 先建 Top-up 再建首次付款：实现若共用一套键（Top-up 的意图混进
    // 首次付款的去重），第一步就会按「金额不同」抛错。
    it("createTopUpPaymentIntent：同一 topUpId 重复创建返回同一个 id，且与同一 Job 的首次付款意图互不命中", async () => {
      const jobId = `job-${crypto.randomUUID()}`;
      const topUpId = `topup-${crypto.randomUUID()}`;

      const topUp = await gateway.createTopUpPaymentIntent({
        jobId,
        topUpId,
        amount: 1_200,
      });
      expect(topUp.jobId).toBe(jobId);
      expect(topUp.amount).toBe(1_200);
      // 与首次付款的在线路径同形：可凭 clientSecret 去付款页
      expect(topUp.clientSecret?.startsWith(topUp.id)).toBe(true);

      const replay = await gateway.createTopUpPaymentIntent({
        jobId,
        topUpId,
        amount: 1_200,
      });
      expect(replay.id).toBe(topUp.id);

      const first = await gateway.createPaymentIntent({
        jobId,
        amount: 5_000,
      });
      expect(first.id).not.toBe(topUp.id);

      // 首次付款也按 jobId 幂等：重放找回自己那条，不命中 Top-up 的意图
      const firstAgain = await gateway.createPaymentIntent({
        jobId,
        amount: 5_000,
      });
      expect(firstAgain.id).toBe(first.id);
    });

    // #2127：Fake 内部给 Top-up 的意图记 topUpId（去重、兜底查询按它
    // 跳过 Top-up 的意图），但端口返回值必须和 Stripe 同形——多带一个
    // 内部字段，调用方写出的就是只在 Fake 上跑得通的代码。创建与读回的
    // 每条返回路径都用 toEqual 锁键集合（toMatchObject 测不出多出来的
    // 字段）。
    it("createPaymentIntent / createTopUpPaymentIntent / getPaymentIntent 返回的意图只有端口字段，不带网关内部字段（#2127）", async () => {
      const jobId = `job-${crypto.randomUUID()}`;
      const topUpId = `topup-${crypto.randomUUID()}`;
      const shape = {
        id: expect.any(String),
        jobId,
        amount: 1_200,
        status: "requires_payment_method" as const,
        clientSecret: expect.any(String),
      };

      const intent = await gateway.createPaymentIntent({
        jobId,
        amount: 1_200,
      });
      expect(intent).toEqual(shape);
      // 幂等重放走的是另一条返回路径，形状同锁
      const replay = await gateway.createPaymentIntent({
        jobId,
        amount: 1_200,
      });
      expect(replay).toEqual(shape);

      const topUp = await gateway.createTopUpPaymentIntent({
        jobId,
        topUpId,
        amount: 1_200,
      });
      expect(topUp).toEqual({ ...shape, id: topUp.id });
      const topUpReplay = await gateway.createTopUpPaymentIntent({
        jobId,
        topUpId,
        amount: 1_200,
      });
      expect(topUpReplay).toEqual({ ...shape, id: topUp.id });

      const read = await gateway.getPaymentIntent(topUp.id);
      expect(read).toEqual({ ...shape, id: topUp.id });
    });

    // #2127：Stripe 的幂等键是 topup:<topUpId>，同一个 topUpId 换了参数
    // （金额、jobId）就是幂等冲突；Fake 同口径抛错，不能拿旧意图静默顶回。
    it("createTopUpPaymentIntent：同一个 topUpId 换了 jobId 再创建，抛 GatewayIdempotencyConflictError", async () => {
      const topUpId = `topup-${crypto.randomUUID()}`;

      await gateway.createTopUpPaymentIntent({
        jobId: `job-${crypto.randomUUID()}`,
        topUpId,
        amount: 1_200,
      });

      const error: unknown = await gateway
        .createTopUpPaymentIntent({
          jobId: `job-${crypto.randomUUID()}`,
          topUpId,
          amount: 1_200,
        })
        .catch((caught: unknown) => caught);

      expect(error).toBeInstanceOf(GatewayIdempotencyConflictError);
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

    // #1986：Top-up 作废时取消还没付的意图（ADR 0018）。取消成功进
    // canceled 终态，重复取消（已 canceled）照样回 canceled。
    it("cancelPaymentIntent：未成功的意图取消后进 canceled 终态，重复取消仍是 canceled", async () => {
      const jobId = `job-${crypto.randomUUID()}`;
      const intent = await gateway.createPaymentIntent({
        jobId,
        amount: 4_000,
      });

      const result = await gateway.cancelPaymentIntent(intent.id);
      expect(result).toEqual({ outcome: "canceled" });

      const read = await gateway.getPaymentIntent(intent.id);
      expect(read.status).toBe("canceled");

      const again = await gateway.cancelPaymentIntent(intent.id);
      expect(again).toEqual({ outcome: "canceled" });
    });

    // #1986：意图已经扣款成功时取消，交回明确的业务结果（不抛未分类
    // 的错），调用方据此改走退款；状态不被取消动作改动。
    it("cancelPaymentIntent：意图已 succeeded 时返回 succeeded，状态保持 succeeded 不被改动", async () => {
      const jobId = `job-${crypto.randomUUID()}`;
      const intent = await gateway.createPaymentIntent({
        jobId,
        amount: 4_000,
      });
      await succeed(intent.id);

      const result = await gateway.cancelPaymentIntent(intent.id);

      expect(result).toEqual({ outcome: "succeeded" });
      const read = await gateway.getPaymentIntent(intent.id);
      expect(read.status).toBe("succeeded");
    });

    // #1033 的兜底对账查询：付款记录还没落到 intent id 时按 Job 找回
    // 已扣款的意图。Stripe 走 Search API，数据可查有约 1 分钟延迟——
    // succeed 后用共用的 pollUntil 等它可查（有次数与时间上限，超上限
    // 抛错，用例超时放宽到 120s 兜住轮询窗口）；Fake 立即可见，第一轮
    // 就返回不会真等。
    it("findSucceededPaymentIntentByJob：意图未成功时 undefined，succeed 后按 Job 找回同一条", async () => {
      const jobId = `job-${crypto.randomUUID()}`;
      const intent = await gateway.createPaymentIntent({
        jobId,
        amount: 6_000,
      });

      expect(await gateway.findSucceededPaymentIntentByJob(jobId)).toBeUndefined();

      await succeed(intent.id);

      const found = await pollUntil(
        () => gateway.findSucceededPaymentIntentByJob(jobId),
        {
          attempts: 30,
          intervalMs: 3_000,
          label: `findSucceededPaymentIntentByJob：已成功的意图 ${intent.id}`,
        },
      );
      expect(found.id).toBe(intent.id);
      expect(found.jobId).toBe(jobId);
      expect(found.amount).toBe(6_000);
      expect(found.status).toBe("succeeded");
    }, 120_000);

    // #1986：兜底对账只找回首次付款，带 topUpId 的意图成功了也不算——
    // 把 Top-up 的钱当首次付款找回会重复记账。先等 Search 把 Top-up 的
    // 成功状态变成按 Job 可查，再去断言 undefined：不等的话，去掉排除
    // 判断的实现在索引跟上之前同样返回 undefined，断言空过。Stripe 上
    // 这道等待最长约 90s（超时放宽到 240s）；Fake 立即可查，不真等。
    it("findSucceededPaymentIntentByJob：只有 Top-up 成功时返回 undefined；首次付款也成功后找回的是首次付款那条", async () => {
      const jobId = `job-${crypto.randomUUID()}`;
      const first = await gateway.createPaymentIntent({
        jobId,
        amount: 6_000,
      });
      const topUp = await gateway.createTopUpPaymentIntent({
        jobId,
        topUpId: `topup-${crypto.randomUUID()}`,
        amount: 1_200,
      });
      await succeed(topUp.id);
      await waitForPaymentIntentSearch(jobId, topUp.id);

      expect(await gateway.findSucceededPaymentIntentByJob(jobId)).toBeUndefined();

      await succeed(first.id);
      await waitForPaymentIntentSearch(jobId, first.id);

      const found = await gateway.findSucceededPaymentIntentByJob(jobId);
      expect(found?.id).toBe(first.id);
      expect(found?.jobId).toBe(jobId);
    }, 240_000);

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

    // #2127：reference 是空串统一按「找不到」抛错，不回 undefined。Stripe
    // 的 handle 不挡的话，SDK 会把空串当列表接口（GET /v1/refunds/）请求，
    // 返回的列表对象读不出 metadata，handle 回 undefined，「找不到抛错」
    // 的口径对空串失效。
    it("refundLedgerEntryId：reference 是空串按「找不到」抛错，不回 undefined（#2127）", async () => {
      await expect(refundLedgerEntryId("")).rejects.toThrow();
    });

    // #2091：getRefund 按退款号取退款，退款对账的读侧。refund() 发出的
    // 退款按它的 reference 查得到。
    it("getRefund 查 refund() 发出的退款：按 reference 返回收款意图、金额与 succeeded 状态", async () => {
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

      expect(await gateway.getRefund(reference)).toEqual({
        id: reference,
        paymentIntentId: intent.id,
        amount: 2_000,
        status: "succeeded",
      });
    });

    // 手工抄进来的退款号抄错是正常输入，不是故障：返回 undefined 而不是
    // 抛错；网关自己的故障照旧原样抛，好让调用方把「没有这笔退款」和
    // 「网关出故障」分开。
    it("getRefund 查网关上不存在的退款号：返回 undefined，不抛错", async () => {
      expect(
        await gateway.getRefund(`re_missing_${crypto.randomUUID()}`),
      ).toBeUndefined();
    });

    // 网关外退款（Stripe 后台手工退的那种）也读得回来：对账入口拿后台
    // 退款号核对的就是这一类。
    it("getRefund 读网关外造的退款：id、收款意图、金额与状态原样读回", async () => {
      const jobId = `job-${crypto.randomUUID()}`;
      const intent = await gateway.createPaymentIntent({
        jobId,
        amount: 5_000,
      });
      await succeed(intent.id);

      const seeded = await seedExternalRefund({
        paymentIntentId: intent.id,
        amount: 1_000,
      });
      expect(seeded.status).toBe("succeeded");

      expect(await gateway.getRefund(seeded.id)).toEqual(seeded);
    });

    // 非 succeeded 的状态原样交回（对账要看网关上的真实状态，不筛）。
    // sandbox 里造不出这样的退款（测试模式下退款立即成功），只有 Fake
    // 的造数入口能造：Stripe 侧运行时跳过这一条，状态透传由 SDK 桩用例
    // 覆盖（app/payments/stripe-gateway.test.ts 的「getRefund（离线
    // 打桩）」，CI 里跑），空跳不是断言空过。
    it("getRefund 非 succeeded 状态原样返回（造数）", async (ctx) => {
      const seed = seedRefundWithStatus;
      if (seed === undefined) {
        ctx.skip("Stripe sandbox 造不出非 succeeded 的退款");
        // ctx.skip 抛错不再往下走；return 让 TS 收窄后面的 seed
        return;
      }
      const jobId = `job-${crypto.randomUUID()}`;
      const intent = await gateway.createPaymentIntent({
        jobId,
        amount: 5_000,
      });
      await succeed(intent.id);

      const seeded = await seed({
        paymentIntentId: intent.id,
        amount: 700,
        status: "pending",
      });

      expect(await gateway.getRefund(seeded.id)).toEqual({
        id: seeded.id,
        paymentIntentId: intent.id,
        amount: 700,
        status: "pending",
      });
    });

    // #2131：listRefunds 列出这笔收款意图上的全部退款，幂等键过期后重放
    // 的核对用。refund() 发出的退款带 metadata 里的分录 id，传 null 的和
    // 网关外退款没有这个字段；别的收款意图的退款不掺进来。列表顺序两个
    // 实现不约定（Stripe 按创建时间倒序），按退款号找。
    it("listRefunds 列出收款意图上的全部退款：平台退款带分录 id、网关外退款不带，其他收款意图的不掺进来", async () => {
      const jobId = `job-${crypto.randomUUID()}`;
      const intent = await gateway.createPaymentIntent({
        jobId,
        amount: 5_000,
      });
      await succeed(intent.id);
      const otherJobId = `job-${crypto.randomUUID()}`;
      const otherIntent = await gateway.createPaymentIntent({
        jobId: otherJobId,
        amount: 5_000,
      });
      await succeed(otherIntent.id);

      const ledgerEntryId = `entry-${crypto.randomUUID()}`;
      const withEntry = await gateway.refund({
        paymentIntentId: intent.id,
        amount: 2_000,
        idempotencyKey: `refund-${crypto.randomUUID()}`,
        ledgerEntryId,
      });
      const withoutEntry = await gateway.refund({
        paymentIntentId: intent.id,
        amount: 1_000,
        idempotencyKey: `refund-${crypto.randomUUID()}`,
        ledgerEntryId: null,
      });
      await gateway.refund({
        paymentIntentId: otherIntent.id,
        amount: 500,
        idempotencyKey: `refund-${crypto.randomUUID()}`,
        ledgerEntryId: null,
      });
      const external = await seedExternalRefund({
        paymentIntentId: intent.id,
        amount: 700,
      });

      const refunds = await gateway.listRefunds(intent.id);
      expect(refunds).toHaveLength(3);
      const byId = new Map(refunds.map((refund) => [refund.id, refund]));
      expect(byId.get(withEntry.reference)).toEqual({
        id: withEntry.reference,
        paymentIntentId: intent.id,
        amount: 2_000,
        status: "succeeded",
        ledgerEntryId,
      });
      expect(byId.get(withoutEntry.reference)).toEqual({
        id: withoutEntry.reference,
        paymentIntentId: intent.id,
        amount: 1_000,
        status: "succeeded",
      });
      expect(byId.get(withoutEntry.reference)?.ledgerEntryId).toBeUndefined();
      expect(byId.get(external.id)).toEqual({
        id: external.id,
        paymentIntentId: intent.id,
        amount: 700,
        status: "succeeded",
      });
      // 别的收款意图的退款（500 那笔）不在列表里：toHaveLength(3) 已断言
    });

    it("listRefunds 没有退款的收款意图返回空数组", async () => {
      const jobId = `job-${crypto.randomUUID()}`;
      const intent = await gateway.createPaymentIntent({
        jobId,
        amount: 5_000,
      });
      await succeed(intent.id);

      expect(await gateway.listRefunds(intent.id)).toEqual([]);
    });

    // 非 succeeded 的退款也在列表里、状态原样交回：对账按
    // succeeded / pending 求和，failed / canceled 不算，筛选由调用方做，
    // 这里不筛。sandbox 里造不出这样的退款（测试模式下退款立即成功），
    // 只有 Fake 的造数入口能造：Stripe 侧运行时跳过这一条，状态透传由
    // SDK 桩用例覆盖（app/payments/stripe-gateway.test.ts 的
    // 「listRefunds（离线打桩）」里「listRefunds：状态 %s 原样交回，不被
    // 筛掉」，CI 里跑），空跳不是断言空过。
    it("listRefunds 非 succeeded 状态原样返回（造数）", async (ctx) => {
      const seed = seedRefundWithStatus;
      if (seed === undefined) {
        ctx.skip("Stripe sandbox 造不出非 succeeded 的退款");
        // ctx.skip 抛错不再往下走；return 让 TS 收窄后面的 seed
        return;
      }
      const jobId = `job-${crypto.randomUUID()}`;
      const intent = await gateway.createPaymentIntent({
        jobId,
        amount: 5_000,
      });
      await succeed(intent.id);

      const seeded = await seed({
        paymentIntentId: intent.id,
        amount: 700,
        status: "failed",
      });

      expect(await gateway.listRefunds(intent.id)).toEqual([seeded]);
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
