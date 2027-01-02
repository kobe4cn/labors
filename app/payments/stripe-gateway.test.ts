// Stripe 适配器的契约测试（#515）。分三组：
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
// 3. publishJob 的输入校验先于 createPaymentIntent（#525，#23 验收 11）：
//    真实适配器接进内存 marketplace，恶意输入必须在校验阶段拒绝、一次
//    都不碰网关。同样没配密钥时跳过；校验先行时不会发任何网络请求。

import { createServer } from "node:http";

import { afterEach, describe, expect, it, vi } from "vitest";
import Stripe from "stripe";

import type { PublishJobInput } from "../core/marketplace";
import { createMarketplace } from "../core/marketplace";
import {
  paymentGatewayContract,
  pollUntil,
} from "../core/payment-gateway-contract";
import {
  GatewayIdempotencyConflictError,
  RefundAlreadyCompletedError,
  RefundBalanceInsufficientError,
  RefundRejectedError,
  SetupIntentNotFoundError,
  isRefundRejectedError,
} from "../core/ports";
import {
  FakeClock,
  FakeNotifier,
  FakeSmsSender,
  InMemoryPhotoStore,
  InMemoryRepository,
} from "../core/fakes";
import {
  controlChars,
  emptyAndLong,
  nonAsciiLookalikes,
  nonStrings,
  protocolAndAt,
  slashBackslash,
} from "../test/malicious-inputs";
import { createStripeGateway } from "./stripe-gateway.server";

const secretKey = process.env.STRIPE_SECRET_KEY;

/**
 * sandbox 两组的超时（#1561）：走真实 Stripe 网络，一条用例会连发好几次
 * 请求（部分退款重放那条实测约 3.5 秒），默认的 5 秒在网络慢时会误报超时。
 * 设在 describe 上，paymentGatewayContract 里嵌套的用例继承同一个值；
 * describe 的 { timeout } 管不到 hook（hook 默认 10 秒），make() 的
 * beforeEach 经契约的 hookTimeoutMs 一起放宽（#2127）。
 */
const SANDBOX_TEST_TIMEOUT_MS = 30_000;

// 离线打桩用：在 SDK 资源的原型上打桩（实例上没有这些方法），不发网络请求。
function protoOf<T extends object>(resource: T): T {
  return Object.getPrototypeOf(resource) as T;
}

// #1366 / #1922 / #1987：幂等冲突的分类夹具，createCustomer /
// createSetupIntent / createTopUpPaymentIntent 三处共用。错误对象用 SDK
// 自己的 StripeError.generate 按 HTTP 状态码生成，和真实请求走同一条分类：
// 409 得到的是 StripeAPIError（不是 StripeIdempotencyError），400 同键不同
// 参才是 StripeIdempotencyError；两种都要归到端口的
// GatewayIdempotencyConflictError。去掉转换逻辑，或改回只认
// StripeIdempotencyError，用到它们的用例要红。
const idempotencyConflicts = [
  {
    label: "409 同键请求处理中",
    statusCode: 409,
    sdkClass: "StripeAPIError",
  },
  {
    label: "400 同键不同参",
    statusCode: 400,
    sdkClass: "StripeIdempotencyError",
  },
];
function sdkIdempotencyError(statusCode: number, id: string): Error {
  return Stripe.errors.StripeError.generate({
    type: "idempotency_error",
    statusCode,
    message: `Keys for idempotent requests can only be used for one request at a time (${id})`,
  });
}

// 幂等冲突以外的网关故障照旧原样抛：把「该重试的冲突」和「网关自己出故障」
// 分开，吞掉的话网关故障会被调用方当成可重试的冲突。
const otherGatewayErrors = [
  {
    label: "网关故障 StripeAPIError",
    error: new Stripe.errors.StripeAPIError({
      message: "Internal server error.",
    }),
  },
  {
    label: "网络故障 StripeConnectionError",
    error: new Stripe.errors.StripeConnectionError({
      message: "connection error",
    }),
  },
];

describe("createStripeGateway（不需要密钥的行为）", () => {
  it("payout 抛错：真实 Payout 见 #24", async () => {
    const gateway = createStripeGateway("sk_test_构造不调用 API");
    await expect(gateway.payout("worker-1", 1_000)).rejects.toThrow(
      /Stripe 适配器不支持 payout/,
    );
  });

  // findSucceededPaymentIntentByJob 把 jobId 拼进 Search 查询串
  // （#1033 的兜底查询）：形状先过 isPlausibleId，恶意/异常值直接抛错、
  // 不发网络请求。jobId 本来自仓库（randomUUID），挡的是数据异常与
  // 查询注入；去掉这道检查这些值就会进查询语句（红）。
  it.each([
    ...controlChars,
    ...slashBackslash,
    ...protocolAndAt,
    ...nonAsciiLookalikes,
    ...emptyAndLong,
    ...nonStrings,
  ])("$label：形状非法的 jobId 拒绝且不发 Search 请求", async ({ value }) => {
    const gateway = createStripeGateway("sk_test_构造不调用 API");
    await expect(
      gateway.findSucceededPaymentIntentByJob(value as string),
    ).rejects.toThrow("findSucceededPaymentIntentByJob: implausible job id");
  });

  // 合法 jobId 的查询形状与结果筛选（#1033 审查补测）：在 SDK 的
  // PaymentIntent 资源原型上给 search 打桩，不发网络请求。锁住三件事：
  // 查询串按 metadata.jobId 精确匹配、只返回 succeeded 的那条、一条
  // succeeded 都没有时返回 undefined。
  describe("findSucceededPaymentIntentByJob（离线打桩 Search）", () => {
    const jobId = "job-1033_ok";
    function intent(id: string, status: Stripe.PaymentIntent.Status) {
      return {
        id,
        status,
        amount: 10_530,
        metadata: { jobId },
        client_secret: null,
      } as unknown as Stripe.PaymentIntent;
    }
    function stubSearch(data: Stripe.PaymentIntent[]) {
      const proto = Object.getPrototypeOf(
        new Stripe("sk_test_构造不调用 API").paymentIntents,
      ) as Stripe.PaymentIntentResource;
      return vi
        .spyOn(proto, "search")
        .mockResolvedValue({ data } as unknown as Awaited<
          ReturnType<Stripe.PaymentIntentResource["search"]>
        >);
    }

    afterEach(() => {
      vi.restoreAllMocks();
    });

    it("查询串是 metadata['jobId']:'<jobId>'，结果里只取 succeeded 的那条", async () => {
      const search = stubSearch([
        intent("pi_failed", "requires_payment_method"),
        intent("pi_ok", "succeeded"),
        intent("pi_processing", "processing"),
      ]);
      const gateway = createStripeGateway("sk_test_构造不调用 API");

      const found = await gateway.findSucceededPaymentIntentByJob(jobId);

      expect(search).toHaveBeenCalledTimes(1);
      expect(search.mock.calls[0][0]).toEqual({
        query: `metadata['jobId']:'${jobId}'`,
      });
      expect(found).toMatchObject({
        id: "pi_ok",
        jobId,
        amount: 10_530,
        status: "succeeded",
      });
    });

    it("没有 succeeded 的意图：返回 undefined", async () => {
      stubSearch([
        intent("pi_failed", "requires_payment_method"),
        intent("pi_canceled", "canceled"),
      ]);
      const gateway = createStripeGateway("sk_test_构造不调用 API");

      expect(await gateway.findSucceededPaymentIntentByJob(jobId)).toBe(
        undefined,
      );
    });

    // #1986：metadata 带 topUpId 的意图是 Top-up 的补付，不是首次付款。
    // 同一 Job 只剩 Top-up 成功时必须返回 undefined——去掉这个排除判断，
    // 下面第一条就把 Top-up 的钱当首次付款返回（红）。
    it("metadata 带 topUpId 的 succeeded 意图被跳过：只剩 Top-up 成功时返回 undefined", async () => {
      stubSearch([
        {
          ...intent("pi_topup_ok", "succeeded"),
          metadata: { jobId, topUpId: "topup-1986" },
        } as unknown as Stripe.PaymentIntent,
        intent("pi_first", "requires_payment_method"),
      ]);
      const gateway = createStripeGateway("sk_test_构造不调用 API");

      expect(await gateway.findSucceededPaymentIntentByJob(jobId)).toBe(
        undefined,
      );
    });

    // 首次付款也成功了：找回的是首次付款那条，不是 Top-up 的
    it("首次付款与 Top-up 都 succeeded：返回首次付款那条", async () => {
      stubSearch([
        {
          ...intent("pi_topup_ok", "succeeded"),
          metadata: { jobId, topUpId: "topup-1986" },
        } as unknown as Stripe.PaymentIntent,
        intent("pi_first_ok", "succeeded"),
      ]);
      const gateway = createStripeGateway("sk_test_构造不调用 API");

      expect(
        (await gateway.findSucceededPaymentIntentByJob(jobId))?.id,
      ).toBe("pi_first_ok");
    });

    // topUpId 不是非空字符串的意图不算 Top-up（与 webhook 的判型一致）
    it("metadata.topUpId 是空串的 succeeded 意图不算 Top-up，照常找回", async () => {
      stubSearch([
        {
          ...intent("pi_empty_topup", "succeeded"),
          metadata: { jobId, topUpId: "" },
        } as unknown as Stripe.PaymentIntent,
      ]);
      const gateway = createStripeGateway("sk_test_构造不调用 API");

      expect(
        (await gateway.findSucceededPaymentIntentByJob(jobId))?.id,
      ).toBe("pi_empty_topup");
    });
  });

  // #1122：离线扣款的请求形状与被拒转状态的分支，离线打桩锁住（sandbox
  // 的真实被拒用例在契约里，本地配密钥才跑）。SDK 的资源方法在原型上，
  // 给 create 打桩不发网络请求。
  describe("createPaymentIntent 离线扣款（离线打桩）", () => {
    const jobId = "job-1122_off_session";
    function declinedIntent(status: Stripe.PaymentIntent.Status) {
      return {
        id: "pi_declined_1122",
        status,
        amount: 5_000,
        metadata: { jobId },
        client_secret: "pi_declined_1122_secret_x",
      } as unknown as Stripe.PaymentIntent;
    }
    function paymentIntentProto() {
      return Object.getPrototypeOf(
        new Stripe("sk_test_构造不调用 API").paymentIntents,
      ) as Stripe.PaymentIntentResource;
    }
    function stubCreate(errorToThrow: unknown) {
      return vi
        .spyOn(paymentIntentProto(), "create")
        .mockRejectedValue(errorToThrow);
    }
    function cardError(raw: {
      decline_code?: string;
      code?: string;
      payment_intent?: Stripe.PaymentIntent;
    }) {
      return new Stripe.errors.StripeCardError({
        message: "Your card was declined.",
        ...raw,
      });
    }

    afterEach(() => {
      vi.restoreAllMocks();
    });

    async function chargeOffline(gateway: ReturnType<typeof createStripeGateway>) {
      return gateway.createPaymentIntent({
        jobId,
        amount: 5_000,
        customer: { customerId: "cus_1", paymentMethodId: "pm_1" },
      });
    }

    it("请求形状：customer、payment_method、金额、NZD、metadata.jobId、off_session + confirm，幂等键是 jobId", async () => {
      const create = vi
        .spyOn(paymentIntentProto(), "create")
        .mockResolvedValue({
          ...declinedIntent("processing"),
          client_secret: null,
        } as unknown as Awaited<
          ReturnType<Stripe.PaymentIntentResource["create"]>
        >);
      const gateway = createStripeGateway("sk_test_构造不调用 API");

      const intent = await chargeOffline(gateway);

      expect(create).toHaveBeenCalledTimes(1);
      const [params, options] = create.mock.calls[0];
      expect(params).toEqual({
        amount: 5_000,
        currency: "nzd",
        transfer_group: jobId,
        metadata: { jobId },
        customer: "cus_1",
        payment_method: "pm_1",
        off_session: true,
        confirm: true,
        // 没有 automatic_payment_methods（它开着时 confirm 要 return_url），
        // 付款方式限卡与 NZ BECS
        allowed_payment_method_types: ["card", "nz_bank_account"],
      });
      expect(options).toEqual({ idempotencyKey: jobId });
      expect(intent).toEqual({
        id: "pi_declined_1122",
        jobId,
        amount: 5_000,
        status: "processing",
        clientSecret: null,
      });
    });

    it("在线付款（不带 customer）的请求形状：只开卡（不开 automatic_payment_methods，Klarna 等跳转式付款方式不出现），不 confirm（#1012）", async () => {
      const create = vi
        .spyOn(paymentIntentProto(), "create")
        .mockResolvedValue({
          ...declinedIntent("requires_payment_method"),
        } as unknown as Awaited<
          ReturnType<Stripe.PaymentIntentResource["create"]>
        >);
      const gateway = createStripeGateway("sk_test_构造不调用 API");

      await gateway.createPaymentIntent({ jobId, amount: 5_000 });

      expect(create).toHaveBeenCalledTimes(1);
      const [params, options] = create.mock.calls[0];
      expect(params).toEqual({
        amount: 5_000,
        currency: "nzd",
        transfer_group: jobId,
        metadata: { jobId },
        allowed_payment_method_types: ["card"],
      });
      expect(options).toEqual({ idempotencyKey: jobId });
    });

    it("StripeCardError 带 PaymentIntent：转 requires_payment_method + declineCode，不抛", async () => {
      stubCreate(
        cardError({
          decline_code: "insufficient_funds",
          code: "card_declined",
          payment_intent: declinedIntent("requires_payment_method"),
        }),
      );
      const gateway = createStripeGateway("sk_test_构造不调用 API");

      const declined = await chargeOffline(gateway);

      // 错误码取 decline_code，不取 code、不取 message
      expect(declined).toEqual({
        id: "pi_declined_1122",
        jobId,
        amount: 5_000,
        status: "requires_payment_method",
        clientSecret: "pi_declined_1122_secret_x",
        declineCode: "insufficient_funds",
      });
    });

    it("SDK 把缺 decline_code 的卡错误归一成空串时回落到 code", async () => {
      stubCreate(
        cardError({
          code: "card_declined",
          payment_intent: declinedIntent("requires_payment_method"),
        }),
      );
      const gateway = createStripeGateway("sk_test_构造不调用 API");

      const declined = await chargeOffline(gateway);

      expect(declined.status).toBe("requires_payment_method");
      expect(declined.declineCode).toBe("card_declined");
    });

    // Stripe 离线扣款要求验证时的真实形状（sandbox 实跑）：402
    // StripeCardError，code 与 decline_code 都是 authentication_required，
    // 带的 PaymentIntent 是 requires_payment_method。适配器归一成
    // requires_action，否则生产永远拿不到「要求验证」
    it("authentication_required 的卡错误：归一成 requires_action，declineCode 仍是 authentication_required", async () => {
      stubCreate(
        cardError({
          decline_code: "authentication_required",
          code: "authentication_required",
          payment_intent: declinedIntent("requires_payment_method"),
        }),
      );
      const gateway = createStripeGateway("sk_test_构造不调用 API");

      const intent = await chargeOffline(gateway);

      expect(intent.status).toBe("requires_action");
      expect(intent.declineCode).toBe("authentication_required");
    });

    it("只有 code 是 authentication_required（decline_code 缺）也归一成 requires_action", async () => {
      stubCreate(
        cardError({
          code: "authentication_required",
          payment_intent: declinedIntent("requires_payment_method"),
        }),
      );
      const gateway = createStripeGateway("sk_test_构造不调用 API");

      const intent = await chargeOffline(gateway);

      expect(intent.status).toBe("requires_action");
      expect(intent.declineCode).toBe("authentication_required");
    });

    it("非卡错误照旧抛：网络错误不吞", async () => {
      stubCreate(new Error("network error"));
      const gateway = createStripeGateway("sk_test_构造不调用 API");

      await expect(chargeOffline(gateway)).rejects.toThrow(/network error/);
    });

    it("限流 StripeRateLimitError 归一成端口的 GatewayRateLimitedError（#3414）", async () => {
      stubCreate(
        new Stripe.errors.StripeRateLimitError({
          message: "Too many requests.",
        }),
      );
      const gateway = createStripeGateway("sk_test_构造不调用 API");

      await expect(chargeOffline(gateway)).rejects.toMatchObject({
        name: "GatewayRateLimitedError",
      });
    });

    it("rawType 是 rate_limit_error 但不是 StripeRateLimitError 子类：同样归一（#3414）", async () => {
      stubCreate(
        new Stripe.errors.StripeAPIError({
          message: "Too many requests.",
          type: "rate_limit_error",
        }),
      );
      const gateway = createStripeGateway("sk_test_构造不调用 API");

      await expect(chargeOffline(gateway)).rejects.toMatchObject({
        name: "GatewayRateLimitedError",
      });
    });

    it("非卡错误即使带 PaymentIntent 也照旧抛（如 StripeInvalidRequestError）", async () => {
      const error = new Stripe.errors.StripeInvalidRequestError({
        message: "Invalid request.",
        code: "parameter_invalid",
        payment_intent: declinedIntent("requires_payment_method"),
      });
      stubCreate(error);
      const gateway = createStripeGateway("sk_test_构造不调用 API");

      await expect(chargeOffline(gateway)).rejects.toBe(error);
    });

    it("卡错误但错误上没带 PaymentIntent：照旧抛（编造不出意图信息）", async () => {
      stubCreate(cardError({ decline_code: "insufficient_funds" }));
      const gateway = createStripeGateway("sk_test_构造不调用 API");

      await expect(chargeOffline(gateway)).rejects.toThrow(
        "Your card was declined.",
      );
    });
  });

  // #1986：Top-up 的请求形状与取消的状态分类，离线打桩锁住（sandbox 只
  // 看得到结果，看不到请求参数）。
  describe("Top-up（离线打桩）", () => {
    const sdk = new Stripe("sk_test_构造不调用 API");
    function topUpIntent(status: Stripe.PaymentIntent.Status) {
      return {
        id: "pi_topup_1986",
        status,
        amount: 1_200,
        metadata: { jobId: "job-1986", topUpId: "topup-1986" },
        client_secret: "pi_topup_1986_secret_x",
      } as unknown as Stripe.PaymentIntent;
    }
    function stubUnexpectedState() {
      return vi
        .spyOn(protoOf(sdk.paymentIntents), "cancel")
        .mockRejectedValue(
          new Stripe.errors.StripeInvalidRequestError({
            message:
              "This PaymentIntent could not be canceled because it has a status of succeeded.",
            code: "payment_intent_unexpected_state",
          }),
        );
    }

    afterEach(() => {
      vi.restoreAllMocks();
    });

    it("createTopUpPaymentIntent：幂等键是 topup:<topUpId>，metadata 带 jobId 与 topUpId，NZD、只开卡、不 confirm", async () => {
      const create = vi
        .spyOn(protoOf(sdk.paymentIntents), "create")
        .mockResolvedValue(
          topUpIntent("requires_payment_method") as unknown as Awaited<
            ReturnType<Stripe.PaymentIntentResource["create"]>
          >,
        );
      const gateway = createStripeGateway("sk_test_构造不调用 API");

      const intent = await gateway.createTopUpPaymentIntent({
        jobId: "job-1986",
        topUpId: "topup-1986",
        amount: 1_200,
      });

      expect(create).toHaveBeenCalledTimes(1);
      const [params, options] = create.mock.calls[0];
      // metadata 少 jobId（读不回意图）或少 topUpId（webhook 分派不了
      // #1987）、幂等键不是 topup: 前缀（同一 topUpId 重复创建会建出
      // 第二笔），任何一条去掉这条断言都红。
      expect(params).toEqual({
        amount: 1_200,
        currency: "nzd",
        transfer_group: "job-1986",
        metadata: { jobId: "job-1986", topUpId: "topup-1986" },
        allowed_payment_method_types: ["card"],
      });
      expect(options).toEqual({ idempotencyKey: "topup:topup-1986" });
      expect(intent).toEqual({
        id: "pi_topup_1986",
        jobId: "job-1986",
        amount: 1_200,
        status: "requires_payment_method",
        clientSecret: "pi_topup_1986_secret_x",
      });
    });

    it("cancelPaymentIntent：调 paymentIntents.cancel，取消成功返回 canceled", async () => {
      const cancel = vi
        .spyOn(protoOf(sdk.paymentIntents), "cancel")
        .mockResolvedValue(
          topUpIntent("canceled") as unknown as Awaited<
            ReturnType<Stripe.PaymentIntentResource["cancel"]>
          >,
        );
      const gateway = createStripeGateway("sk_test_构造不调用 API");

      expect(await gateway.cancelPaymentIntent("pi_topup_1986")).toEqual({
        outcome: "canceled",
      });
      expect(cancel).toHaveBeenCalledTimes(1);
      expect(cancel.mock.calls[0][0]).toBe("pi_topup_1986");
    });

    // 意图已经扣款成功时取消：Stripe 回 400 payment_intent_unexpected_
    // state，适配器读回真实状态交回明确的业务结果（不抛未分类的错），
    // 调用方据此改走退款（ADR 0018）。只认「读回是 succeeded / canceled」：
    // 其余状态不是「能取消而取消失败」，照旧抛。
    it("cancelPaymentIntent 遇 unexpected_state 且读回 succeeded：返回 succeeded，不抛", async () => {
      const cancel = stubUnexpectedState();
      const retrieve = vi
        .spyOn(protoOf(sdk.paymentIntents), "retrieve")
        .mockResolvedValue(
          topUpIntent("succeeded") as unknown as Awaited<
            ReturnType<Stripe.PaymentIntentResource["retrieve"]>
          >,
        );
      const gateway = createStripeGateway("sk_test_构造不调用 API");

      expect(await gateway.cancelPaymentIntent("pi_topup_1986")).toEqual({
        outcome: "succeeded",
      });
      expect(cancel).toHaveBeenCalledTimes(1);
      // 分类靠读回的真实状态：去掉 retrieve 这一步就没有依据（红）
      expect(retrieve).toHaveBeenCalledTimes(1);
      expect(retrieve.mock.calls[0][0]).toBe("pi_topup_1986");
    });

    it("cancelPaymentIntent 遇 unexpected_state 且读回 canceled：返回 canceled（重复取消）", async () => {
      stubUnexpectedState();
      vi.spyOn(protoOf(sdk.paymentIntents), "retrieve").mockResolvedValue(
        topUpIntent("canceled") as unknown as Awaited<
          ReturnType<Stripe.PaymentIntentResource["retrieve"]>
        >,
      );
      const gateway = createStripeGateway("sk_test_构造不调用 API");

      expect(await gateway.cancelPaymentIntent("pi_topup_1986")).toEqual({
        outcome: "canceled",
      });
    });

    it("cancelPaymentIntent 遇 unexpected_state 但读回的是别的状态：原样抛，不冒充业务结果", async () => {
      stubUnexpectedState();
      vi.spyOn(protoOf(sdk.paymentIntents), "retrieve").mockResolvedValue(
        topUpIntent("processing") as unknown as Awaited<
          ReturnType<Stripe.PaymentIntentResource["retrieve"]>
        >,
      );
      const gateway = createStripeGateway("sk_test_构造不调用 API");

      await expect(gateway.cancelPaymentIntent("pi_topup_1986")).rejects.toThrow(
        Stripe.errors.StripeInvalidRequestError,
      );
    });

    // 鉴权失败、网络故障这些网关自己的故障不是「已成功」，不能被归类
    // 成业务结果让调用方去退款
    it.each([
      {
        label: "别的 code 的 StripeInvalidRequestError",
        error: new Stripe.errors.StripeInvalidRequestError({
          message: "No such payment_intent: 'pi_topup_1986'",
          code: "resource_missing",
        }),
      },
      {
        label: "普通网络错误",
        error: new Error("network down"),
      },
    ])("cancelPaymentIntent 遇 $label：原样抛", async ({ error }) => {
      vi.spyOn(protoOf(sdk.paymentIntents), "cancel").mockRejectedValue(error);
      const gateway = createStripeGateway("sk_test_构造不调用 API");

      const caught: unknown = await gateway
        .cancelPaymentIntent("pi_topup_1986")
        .catch((caught: unknown) => caught);

      // 传进来的错误对象原样抛出，不是新包的错
      expect(caught).toBe(error);
    });

    // #1987：createTopUpPaymentIntent 遇幂等冲突（同一个 topUpId 换了金额
    // 再建）也归到端口的 GatewayIdempotencyConflictError，口径同
    // createCustomer / createSetupIntent（#1366 / #1922）：message 是固定
    // 文案，不带 Stripe 原始文案里的 id；去掉 try/catch 这几条要红。
    it.each(idempotencyConflicts)(
      "createTopUpPaymentIntent 遇幂等冲突（$label）：抛 GatewayIdempotencyConflictError，message 是固定文案不带 id（#1987）",
      async ({ statusCode, sdkClass }) => {
        const sdkError = sdkIdempotencyError(statusCode, "topup-1987");
        // 前提：SDK 对这个状态码生成的确实是这个类
        expect(sdkError.constructor.name).toBe(sdkClass);
        const create = vi
          .spyOn(protoOf(sdk.paymentIntents), "create")
          .mockRejectedValue(sdkError);
        const gateway = createStripeGateway("sk_test_构造不调用 API");

        const error: unknown = await gateway
          .createTopUpPaymentIntent({
            jobId: "job-1987",
            topUpId: "topup-1987",
            amount: 1_200,
          })
          .catch((caught: unknown) => caught);

        expect(create).toHaveBeenCalledTimes(1);
        expect(error).toBeInstanceOf(GatewayIdempotencyConflictError);
        expect((error as Error).name).toBe("GatewayIdempotencyConflictError");
        // 完整比对固定文案：Stripe 的原始 message 带 id，不能带出来。
        expect((error as Error).message).toBe(
          "payments gateway: idempotency conflict",
        );
        expect((error as Error).message).not.toContain("topup-1987");
      },
    );
    it.each(otherGatewayErrors)(
      "createTopUpPaymentIntent 遇其他错误原样抛，不归成幂等冲突：$label（#1987）",
      async ({ error }) => {
        const create = vi
          .spyOn(protoOf(sdk.paymentIntents), "create")
          .mockRejectedValue(error);
        const gateway = createStripeGateway("sk_test_构造不调用 API");

        const caught: unknown = await gateway
          .createTopUpPaymentIntent({
            jobId: "job-1987",
            topUpId: "topup-1987",
            amount: 1_200,
          })
          .catch((caught: unknown) => caught);

        expect(create).toHaveBeenCalledTimes(1);
        expect(caught).toBe(error);
        expect(caught).not.toBeInstanceOf(GatewayIdempotencyConflictError);
      },
    );
  });

  // #1122：绑定付款方式的请求形状与摘要裁剪，离线打桩锁住（sandbox 只
  // 看得到结果，看不到请求参数）。
  describe("绑定付款方式（离线打桩）", () => {
    const sdk = new Stripe("sk_test_构造不调用 API");

    afterEach(() => {
      vi.restoreAllMocks();
    });

    it("createCustomer：metadata 记 organizationId，幂等键是 org-customer:<orgId>，返回 Customer id（#1317）", async () => {
      const create = vi
        .spyOn(protoOf(sdk.customers), "create")
        .mockResolvedValue({ id: "cus_1122" } as unknown as Awaited<
          ReturnType<Stripe.CustomerResource["create"]>
        >);
      const gateway = createStripeGateway("sk_test_构造不调用 API");

      const result = await gateway.createCustomer({
        organizationId: "org-1122",
      });

      expect(create).toHaveBeenCalledTimes(1);
      expect(create.mock.calls[0][0]).toEqual({
        metadata: { organizationId: "org-1122" },
      });
      // 幂等键在第二参数、按 Organization 固定（#1317）：同一 Organization
      // 并发 / 重试发起绑定时网关回同一个 Customer，少留空 Customer。
      // 去掉这个参数（或键里不带 orgId）这条断言就红。
      expect(create.mock.calls[0][1]).toEqual({
        idempotencyKey: "org-customer:org-1122",
      });
      expect(result).toEqual({ customerId: "cus_1122" });
    });

    it("createSetupIntent：customer、usage off_session、付款方式限卡与 NZ BECS", async () => {
      const create = vi
        .spyOn(protoOf(sdk.setupIntents), "create")
        .mockResolvedValue({
          id: "seti_1122",
          status: "requires_payment_method",
          client_secret: "seti_1122_secret_x",
          customer: "cus_1122",
          payment_method: null,
        } as unknown as Awaited<
          ReturnType<Stripe.SetupIntentResource["create"]>
        >);
      const gateway = createStripeGateway("sk_test_构造不调用 API");

      const intent = await gateway.createSetupIntent("cus_1122");

      expect(create).toHaveBeenCalledTimes(1);
      expect(create.mock.calls[0][0]).toEqual({
        customer: "cus_1122",
        usage: "off_session",
        allowed_payment_method_types: ["card", "nz_bank_account"],
      });
      expect(intent).toEqual({
        id: "seti_1122",
        clientSecret: "seti_1122_secret_x",
        customerId: "cus_1122",
        status: "requires_payment_method",
      });
    });

    it("getSetupIntent：读回并裁成端口信息（id、clientSecret、Customer、状态、挂上的付款方式）", async () => {
      const retrieve = vi
        .spyOn(protoOf(sdk.setupIntents), "retrieve")
        .mockResolvedValue({
          id: "seti_1122",
          status: "succeeded",
          client_secret: "seti_1122_secret_x",
          customer: "cus_1122",
          payment_method: "pm_1122",
        } as unknown as Awaited<
          ReturnType<Stripe.SetupIntentResource["retrieve"]>
        >);
      const gateway = createStripeGateway("sk_test_构造不调用 API");

      const intent = await gateway.getSetupIntent("seti_1122");

      expect(retrieve).toHaveBeenCalledTimes(1);
      expect(retrieve).toHaveBeenCalledWith("seti_1122");
      expect(intent).toEqual({
        id: "seti_1122",
        clientSecret: "seti_1122_secret_x",
        customerId: "cus_1122",
        status: "succeeded",
        paymentMethodId: "pm_1122",
      });
    });

    // #1317：getSetupIntent 的错误分类。resource_missing 是 Stripe 明确
    // 回答「没有这个 SetupIntent」，归到端口的 SetupIntentNotFoundError；
    // 其余错误（别的 invalid_request、网络、鉴权、非 Stripe 错误）原样
    // 抛——吞掉的话网关故障会被调用方当成「id 不存在」，报成 400。
    it("getSetupIntent 遇 resource_missing：抛 SetupIntentNotFoundError，message 不带 id（#1317）", async () => {
      const retrieve = vi
        .spyOn(protoOf(sdk.setupIntents), "retrieve")
        .mockRejectedValue(
          new Stripe.errors.StripeInvalidRequestError({
            message: "No such setupintent: 'seti_missing_1317'",
            code: "resource_missing",
          }),
        );
      const gateway = createStripeGateway("sk_test_构造不调用 API");

      const error: unknown = await gateway
        .getSetupIntent("seti_missing_1317")
        .catch((caught: unknown) => caught);

      expect(retrieve).toHaveBeenCalledTimes(1);
      expect(retrieve).toHaveBeenCalledWith("seti_missing_1317");
      expect(error).toBeInstanceOf(SetupIntentNotFoundError);
      // Stripe 的原始 message 带 id：不能带出来（路由层会记日志）。
      expect((error as Error).message).not.toContain("seti_missing_1317");
    });

    it.each([
      {
        label: "code 不是 resource_missing 的 StripeInvalidRequestError",
        error: new Stripe.errors.StripeInvalidRequestError({
          message: "Lock timeout.",
          code: "lock_timeout",
        }),
      },
      {
        label: "没带 code 的 StripeInvalidRequestError",
        error: new Stripe.errors.StripeInvalidRequestError({
          message: "Invalid request.",
        }),
      },
      {
        label: "网络故障 StripeConnectionError",
        error: new Stripe.errors.StripeConnectionError({
          message: "connection error",
        }),
      },
      {
        label: "密钥不对 StripeAuthenticationError",
        error: new Stripe.errors.StripeAuthenticationError({
          message: "Invalid API Key provided.",
        }),
      },
      { label: "非 Stripe 错误", error: new Error("boom") },
    ])(
      "getSetupIntent 遇其他错误原样抛，不归成「不存在」：$label（#1317）",
      async ({ error }) => {
        const retrieve = vi
          .spyOn(protoOf(sdk.setupIntents), "retrieve")
          .mockRejectedValue(error);
        const gateway = createStripeGateway("sk_test_构造不调用 API");

        await expect(gateway.getSetupIntent("seti_1122")).rejects.toBe(error);
      },
    );

    it.each(idempotencyConflicts)(
      "createCustomer 遇幂等冲突（$label）：抛 GatewayIdempotencyConflictError，message 是固定文案不带 id（#1366）",
      async ({ statusCode, sdkClass }) => {
        const sdkError = sdkIdempotencyError(statusCode, "cus_1922");
        // 前提：SDK 对这个状态码生成的确实是这个类
        expect(sdkError.constructor.name).toBe(sdkClass);
        const create = vi
          .spyOn(protoOf(sdk.customers), "create")
          .mockRejectedValue(sdkError);
        const gateway = createStripeGateway("sk_test_构造不调用 API");

        const error: unknown = await gateway
          .createCustomer({ organizationId: "org-1922" })
          .catch((caught: unknown) => caught);

        expect(create).toHaveBeenCalledTimes(1);
        expect(error).toBeInstanceOf(GatewayIdempotencyConflictError);
        expect((error as Error).name).toBe("GatewayIdempotencyConflictError");
        // 完整比对固定文案：Stripe 的原始 message 带 id，不能带出来。
        expect((error as Error).message).toBe(
          "payments gateway: idempotency conflict",
        );
        expect((error as Error).message).not.toContain("cus_1922");
      },
    );

    it.each(idempotencyConflicts)(
      "createSetupIntent 遇幂等冲突（$label）：抛 GatewayIdempotencyConflictError，message 是固定文案不带 id（#1366）",
      async ({ statusCode, sdkClass }) => {
        const sdkError = sdkIdempotencyError(statusCode, "seti_1922");
        expect(sdkError.constructor.name).toBe(sdkClass);
        const create = vi
          .spyOn(protoOf(sdk.setupIntents), "create")
          .mockRejectedValue(sdkError);
        const gateway = createStripeGateway("sk_test_构造不调用 API");

        const error: unknown = await gateway
          .createSetupIntent("cus_1922")
          .catch((caught: unknown) => caught);

        expect(create).toHaveBeenCalledTimes(1);
        expect(error).toBeInstanceOf(GatewayIdempotencyConflictError);
        expect((error as Error).name).toBe("GatewayIdempotencyConflictError");
        expect((error as Error).message).toBe(
          "payments gateway: idempotency conflict",
        );
        expect((error as Error).message).not.toContain("seti_1922");
      },
    );

    it.each(otherGatewayErrors)(
      "createCustomer 遇其他错误原样抛，不归成幂等冲突：$label（#1922）",
      async ({ error }) => {
        const create = vi
          .spyOn(protoOf(sdk.customers), "create")
          .mockRejectedValue(error);
        const gateway = createStripeGateway("sk_test_构造不调用 API");

        const caught: unknown = await gateway
          .createCustomer({ organizationId: "org-1922" })
          .catch((e: unknown) => e);

        expect(create).toHaveBeenCalledTimes(1);
        expect(caught).toBe(error);
        expect(caught).not.toBeInstanceOf(GatewayIdempotencyConflictError);
      },
    );
    it.each(otherGatewayErrors)(
      "createSetupIntent 遇其他错误原样抛，不归成幂等冲突：$label（#1922）",
      async ({ error }) => {
        const create = vi
          .spyOn(protoOf(sdk.setupIntents), "create")
          .mockRejectedValue(error);
        const gateway = createStripeGateway("sk_test_构造不调用 API");

        const caught: unknown = await gateway
          .createSetupIntent("cus_1922")
          .catch((e: unknown) => e);

        expect(create).toHaveBeenCalledTimes(1);
        expect(caught).toBe(error);
        expect(caught).not.toBeInstanceOf(GatewayIdempotencyConflictError);
      },
    );

    it("getPaymentMethodSummary（卡）：完整 PaymentMethod 只挑 type / brand / last4", async () => {
      const retrieve = vi
        .spyOn(protoOf(sdk.paymentMethods), "retrieve")
        .mockResolvedValue({
          id: "pm_1122",
          object: "payment_method",
          type: "card",
          customer: "cus_1122",
          billing_details: {
            name: "Jane Doe",
            email: "jane@example.com",
            phone: "+64211234567",
            address: { line1: "1 Queen St", city: "Auckland" },
          },
          card: {
            brand: "visa",
            last4: "4242",
            exp_month: 12,
            exp_year: 2030,
            fingerprint: "fp_secret",
            country: "NZ",
            funding: "credit",
          },
          metadata: { organizationId: "org-1122" },
        } as unknown as Awaited<
          ReturnType<Stripe.PaymentMethodResource["retrieve"]>
        >);
      const gateway = createStripeGateway("sk_test_构造不调用 API");

      const summary = await gateway.getPaymentMethodSummary("pm_1122");

      expect(retrieve.mock.calls[0][0]).toBe("pm_1122");
      expect(summary).toEqual({ type: "card", brand: "visa", last4: "4242" });
    });

    it("getPaymentMethodSummary（NZ BECS）：只有 type / last4，不带银行与账号其余字段", async () => {
      vi.spyOn(protoOf(sdk.paymentMethods), "retrieve").mockResolvedValue({
        id: "pm_bank_1122",
        object: "payment_method",
        type: "nz_bank_account",
        billing_details: { name: "Jane Doe", email: "jane@example.com" },
        nz_bank_account: {
          bank_code: "11",
          bank_name: "ANZ",
          branch_code: "1111",
          last4: "0002",
          suffix: "00",
          account_holder_name: "Jane Doe",
        },
      } as unknown as Awaited<
        ReturnType<Stripe.PaymentMethodResource["retrieve"]>
      >);
      const gateway = createStripeGateway("sk_test_构造不调用 API");

      expect(await gateway.getPaymentMethodSummary("pm_bank_1122")).toEqual({
        type: "nz_bank_account",
        last4: "0002",
      });
    });

    // #1243：customer 未展开是 id 串、展开是对象、解绑后是 null
    it.each([
      ["id 串", "cus_1243", "cus_1243"],
      ["展开的对象", { id: "cus_1243" }, "cus_1243"],
      ["null（已解绑）", null, undefined],
    ])(
      "getPaymentMethodCustomerId：customer 为%s时读回 %s",
      async (_label, customer, expected) => {
        const retrieve = vi
          .spyOn(protoOf(sdk.paymentMethods), "retrieve")
          .mockResolvedValue({ id: "pm_1243", customer } as unknown as Awaited<
            ReturnType<Stripe.PaymentMethodResource["retrieve"]>
          >);
        const gateway = createStripeGateway("sk_test_构造不调用 API");

        expect(await gateway.getPaymentMethodCustomerId("pm_1243")).toBe(
          expected,
        );
        expect(retrieve.mock.calls[0][0]).toBe("pm_1243");
      },
    );

    it("detachPaymentMethod：调 paymentMethods.detach 解绑给定付款方式", async () => {
      const detach = vi
        .spyOn(protoOf(sdk.paymentMethods), "detach")
        .mockResolvedValue({ id: "pm_1122" } as unknown as Awaited<
          ReturnType<Stripe.PaymentMethodResource["detach"]>
        >);
      const gateway = createStripeGateway("sk_test_构造不调用 API");

      await gateway.detachPaymentMethod("pm_1122");

      expect(detach).toHaveBeenCalledTimes(1);
      expect(detach.mock.calls[0][0]).toBe("pm_1122");
    });
  });

  // #1341：失败后到账（gateway_error）的自动全额退款走这里。请求形状
  // 离线锁住（sandbox 只看得到结果，看不到请求参数）；错误分类只认
  // charge_already_refunded——Stripe 明确回答「这笔已全额退款」（幂等键
  // 只存 24 小时，过期后的重放网关不再认键），归到端口的
  // RefundAlreadyCompletedError，webhook 据此回 200、停止重投；卡错误与
  // 别的 invalid_request 是网关受理后明确拒绝，归到端口的
  // RefundRejectedError（#3633），派发规则据此停止重试。其余错误（网络、
  // 鉴权、限流、5xx、幂等冲突、非 Stripe 错误）原样抛：请求没被受理或
  // 结果未知，下一轮重试——归成「已退款」的话没退成的钱会被当成退了。
  describe("退款（离线打桩）", () => {
    const sdk = new Stripe("sk_test_构造不调用 API");
    // ledgerEntryId 为 null（#1416 失败后到账的全额退款没有分录）：
    // 下面第一条用例锁住「null 时请求里没有 metadata」
    const input = {
      paymentIntentId: "pi_1341",
      amount: 10_500,
      idempotencyKey: "pf-refund:job-1341",
      ledgerEntryId: null,
    };

    afterEach(() => {
      vi.restoreAllMocks();
    });

    it("refund：按给定金额退、带调用方的幂等键，返回网关的退款 id", async () => {
      const create = vi
        .spyOn(protoOf(sdk.refunds), "create")
        .mockResolvedValue({ id: "re_1341" } as unknown as Awaited<
          ReturnType<Stripe.RefundResource["create"]>
        >);
      const gateway = createStripeGateway("sk_test_构造不调用 API");

      const result = await gateway.refund(input);

      expect(create).toHaveBeenCalledTimes(1);
      // 幂等键在第二参数：重复投递只靠它去重（这笔钱从没入账，没有
      // gateway_refunds 可查）。去掉这个参数这条断言就红。
      expect(create.mock.calls[0][0]).toEqual({
        payment_intent: "pi_1341",
        amount: 10_500,
      });
      expect(create.mock.calls[0][1]).toEqual({
        idempotencyKey: "pf-refund:job-1341",
      });
      expect(result).toEqual({ reference: "re_1341" });
    });

    // #2945：退款当前状态与创建时间一起交回，派发规则据此对 pending 的
    // 退款不发 jobRefunded、先记 pending 事件（at 用网关创建时间，不用
    // 调用方的时钟）。status 判不出时不带这个字段，调用方按 succeeded
    // 处理；created 是秒，转成 Date。
    it("refund 网关回 pending：status 与 created（秒转 Date）一起返回（#2945）", async () => {
      vi.spyOn(protoOf(sdk.refunds), "create").mockResolvedValue({
        id: "re_2945",
        status: "pending",
        created: 1_765_000_000,
      } as unknown as Awaited<
        ReturnType<Stripe.RefundResource["create"]>
      >);
      const gateway = createStripeGateway("sk_test_构造不调用 API");

      const result = await gateway.refund(input);

      expect(result).toEqual({
        reference: "re_2945",
        status: "pending",
        createdAt: new Date(1_765_000_000 * 1000),
      });
    });

    it("refund 网关回 succeeded：同样带 status 与 createdAt（#2945）", async () => {
      vi.spyOn(protoOf(sdk.refunds), "create").mockResolvedValue({
        id: "re_2945_ok",
        status: "succeeded",
        created: 1_765_000_100,
      } as unknown as Awaited<
        ReturnType<Stripe.RefundResource["create"]>
      >);
      const gateway = createStripeGateway("sk_test_构造不调用 API");

      const result = await gateway.refund(input);

      expect(result).toEqual({
        reference: "re_2945_ok",
        status: "succeeded",
        createdAt: new Date(1_765_000_100 * 1000),
      });
    });

    // #1474：有分录的退款把分录 id 写进网关退款的 metadata，用来和
    // Stripe 对账——幂等键只存 24 小时，过期后的重放会真的再退一次，
    // 到时候靠它查出重复退款。只放分录 id，不放个人信息或金额。
    it("refund 带 ledgerEntryId：请求带 metadata.ledgerEntryId 等于它，幂等键照旧", async () => {
      const create = vi
        .spyOn(protoOf(sdk.refunds), "create")
        .mockResolvedValue({ id: "re_1474" } as unknown as Awaited<
          ReturnType<Stripe.RefundResource["create"]>
        >);
      const gateway = createStripeGateway("sk_test_构造不调用 API");

      const result = await gateway.refund({
        ...input,
        ledgerEntryId: "entry-1474",
      });

      expect(create).toHaveBeenCalledTimes(1);
      // 去掉 metadata 这个键这条断言就红
      expect(create.mock.calls[0][0]).toEqual({
        payment_intent: "pi_1341",
        amount: 10_500,
        metadata: { ledgerEntryId: "entry-1474" },
      });
      expect(create.mock.calls[0][1]).toEqual({
        idempotencyKey: "pf-refund:job-1341",
      });
      expect(result).toEqual({ reference: "re_1474" });
    });

    it("refund 遇 charge_already_refunded：抛 RefundAlreadyCompletedError，message 不带 intent id（#1341）", async () => {
      const create = vi
        .spyOn(protoOf(sdk.refunds), "create")
        .mockRejectedValue(
          new Stripe.errors.StripeInvalidRequestError({
            message: "Charge pi_1341_refunded has already been refunded.",
            code: "charge_already_refunded",
          }),
        );
      const gateway = createStripeGateway("sk_test_构造不调用 API");

      const error: unknown = await gateway
        .refund({ ...input, paymentIntentId: "pi_1341_refunded" })
        .catch((caught: unknown) => caught);

      expect(create).toHaveBeenCalledTimes(1);
      expect(error).toBeInstanceOf(RefundAlreadyCompletedError);
      // 端口错误的固定文案。Stripe 的原始 message 带 intent id，不能带
      // 出来：调用方把错误名和 message 记进告警日志。
      expect((error as Error).message).toBe(
        "refund: payment already fully refunded",
      );
    });

    // #3633：网关受理了请求但明确拒绝创建退款——卡错误与参数类错误
    // （「已全额退款」除外，上面已先行分支）重试只会每轮撞同一个错，
    // 归一成端口的 RefundRejectedError 让派发规则停止重试；code 带给
    // 对账的人。
    it.each([
      {
        label: "卡错误 StripeCardError",
        error: new Stripe.errors.StripeCardError({
          message: "Your card was declined.",
          code: "card_declined",
        }),
        code: "card_declined",
      },
      {
        label: "code 不是 charge_already_refunded 的 StripeInvalidRequestError",
        error: new Stripe.errors.StripeInvalidRequestError({
          message: "No such payment_intent: 'pi_1341'",
          code: "resource_missing",
        }),
        code: "resource_missing",
      },
      {
        label: "没带 code 的 StripeInvalidRequestError",
        error: new Stripe.errors.StripeInvalidRequestError({
          message: "Invalid request.",
        }),
        code: undefined,
      },
    ])(
      "refund 遇 $label：抛 RefundRejectedError、code 原样带出，message 不带 intent id（#3633）",
      async ({ error, code }) => {
        const create = vi
          .spyOn(protoOf(sdk.refunds), "create")
          .mockRejectedValue(error);
        const gateway = createStripeGateway("sk_test_构造不调用 API");

        const caught: unknown = await gateway
          .refund(input)
          .catch((error_: unknown) => error_);

        expect(create).toHaveBeenCalledTimes(1);
        expect(caught).toBeInstanceOf(RefundRejectedError);
        // 端口错误的固定文案。Stripe 的原始 message 带 intent id，不能
        // 带出来：调用方把错误名和 message 记进告警日志。
        expect((caught as Error).message).toBe(
          "refund: gateway rejected creating the refund",
        );
        expect((caught as RefundRejectedError).code).toBe(code);
      },
    );

    // #3776：平台余额不足（Stripe 回 balance_insufficient，HTTP 400 的
    // StripeInvalidRequestError）是暂时的，充值后就能退——不算拒绝，归到
    // 端口的 RefundBalanceInsufficientError 让派发规则按可重试处理（走
    // #3635 的指数退避），code 带给对账的人。它不能是 RefundRejectedError：
    // 派发规则先判拒绝，是的话直接转失败
    it("refund 遇 balance_insufficient：抛 RefundBalanceInsufficientError（不是 RefundRejectedError），code 原样带出，message 不带 intent id（#3776）", async () => {
      const create = vi
        .spyOn(protoOf(sdk.refunds), "create")
        .mockRejectedValue(
          new Stripe.errors.StripeInvalidRequestError({
            message: "Insufficient balance in the account to refund pi_1341.",
            code: "balance_insufficient",
            statusCode: 400,
          }),
        );
      const gateway = createStripeGateway("sk_test_构造不调用 API");

      const caught: unknown = await gateway
        .refund(input)
        .catch((error_: unknown) => error_);

      expect(create).toHaveBeenCalledTimes(1);
      expect(caught).toBeInstanceOf(RefundBalanceInsufficientError);
      // 归成拒绝的话派发规则会直接转失败（上面 #3633 的行为）
      expect(caught).not.toBeInstanceOf(RefundRejectedError);
      expect(isRefundRejectedError(caught)).toBe(false);
      // 端口错误的固定文案。Stripe 的原始 message 带 intent id，不能带
      // 出来：调用方把错误名和 message 记进告警日志。
      expect((caught as Error).message).toBe(
        "refund: platform balance is insufficient",
      );
      expect((caught as RefundBalanceInsufficientError).code).toBe(
        "balance_insufficient",
      );
    });

    it.each([
      {
        label: "网络故障 StripeConnectionError",
        error: new Stripe.errors.StripeConnectionError({
          message: "connection error",
        }),
      },
      {
        label: "密钥不对 StripeAuthenticationError",
        error: new Stripe.errors.StripeAuthenticationError({
          message: "Invalid API Key provided.",
        }),
      },
      {
        label: "限流 StripeRateLimitError",
        error: new Stripe.errors.StripeRateLimitError({
          message: "Too many requests.",
        }),
      },
      {
        label: "5xx StripeAPIError",
        error: new Stripe.errors.StripeAPIError({
          message: "internal error",
          statusCode: 500,
        }),
      },
      {
        label: "幂等冲突 StripeIdempotencyError",
        error: new Stripe.errors.StripeIdempotencyError({
          message: "Keys for idempotent requests can only be used with the same endpoints.",
        }),
      },
      { label: "非 Stripe 错误", error: new Error("boom") },
    ])(
      "refund 遇其他错误原样抛（可重试），不归成「已全额退款」或「被拒」：$label（#1341、#3633）",
      async ({ error }) => {
        const create = vi
          .spyOn(protoOf(sdk.refunds), "create")
          .mockRejectedValue(error);
        const gateway = createStripeGateway("sk_test_构造不调用 API");

        await expect(gateway.refund(input)).rejects.toBe(error);
      },
    );
  });

  // #2091：getRefund 按退款号取退款，退款对账的读侧。resource_missing
  // 归成 undefined（手工抄错退款号是正常输入，不是故障），网关自己的
  // 故障照旧原样抛——归成 undefined 的话网关出故障会被当成「对不上账」。
  describe("getRefund（离线打桩）", () => {
    const sdk = new Stripe("sk_test_构造不调用 API");

    afterEach(() => {
      vi.restoreAllMocks();
    });

    // SDK 桩读回的退款对象：payment_intent 不 expand 时是 id 字符串。
    // retrieve 的返回类型带 lastResponse（SDK 附加的响应元数据），桩对象
    // 不需要它，按本文件打桩的既有写法断言转型
    function stubbedRefund(
      overrides: Partial<Stripe.Refund> = {},
    ): Awaited<ReturnType<Stripe.RefundResource["retrieve"]>> {
      return {
        id: "re_2091",
        object: "refund",
        amount: 10_500,
        payment_intent: "pi_2091",
        status: "succeeded",
        ...overrides,
      } as unknown as Awaited<
        ReturnType<Stripe.RefundResource["retrieve"]>
      >;
    }

    it("getRefund：按退款号 retrieve，返回收款意图、金额与状态", async () => {
      const retrieve = vi
        .spyOn(protoOf(sdk.refunds), "retrieve")
        .mockResolvedValue(stubbedRefund());
      const gateway = createStripeGateway("sk_test_构造不调用 API");

      const refund = await gateway.getRefund("re_2091");

      expect(retrieve).toHaveBeenCalledTimes(1);
      expect(retrieve.mock.calls[0][0]).toBe("re_2091");
      expect(refund).toEqual({
        id: "re_2091",
        paymentIntentId: "pi_2091",
        amount: 10_500,
        status: "succeeded",
      });
    });

    it("getRefund：payment_intent 是展开的对象时统一取 id", async () => {
      vi.spyOn(protoOf(sdk.refunds), "retrieve").mockResolvedValue(
        stubbedRefund({
          payment_intent: {
            id: "pi_2091",
          } as unknown as Stripe.PaymentIntent,
        }),
      );
      const gateway = createStripeGateway("sk_test_构造不调用 API");

      expect((await gateway.getRefund("re_2091"))?.paymentIntentId).toBe(
        "pi_2091",
      );
    });

    it.each(["pending", "failed", "canceled", "requires_action"] as const)(
      "getRefund：状态 %s 原样返回，不筛成 succeeded（#2091）",
      async (status) => {
        vi.spyOn(protoOf(sdk.refunds), "retrieve").mockResolvedValue(
          stubbedRefund({ status }),
        );
        const gateway = createStripeGateway("sk_test_构造不调用 API");

        expect((await gateway.getRefund("re_2091"))?.status).toBe(status);
      },
    );

    it.each([
      { label: "null", status: null },
      { label: "SDK 之外的状态", status: "unexpected_refund_status" },
    ])("getRefund：状态是 $label 抛错，不编造状态", async ({ status }) => {
      vi.spyOn(protoOf(sdk.refunds), "retrieve").mockResolvedValue(
        stubbedRefund({ status: status as Stripe.Refund["status"] }),
      );
      const gateway = createStripeGateway("sk_test_构造不调用 API");

      await expect(gateway.getRefund("re_2091")).rejects.toThrow(
        /unexpected Refund status/,
      );
    });

    it("getRefund：payment_intent 读不出抛错，不编造收款意图", async () => {
      vi.spyOn(protoOf(sdk.refunds), "retrieve").mockResolvedValue(
        stubbedRefund({ payment_intent: null }),
      );
      const gateway = createStripeGateway("sk_test_构造不调用 API");

      await expect(gateway.getRefund("re_2091")).rejects.toThrow(
        /has no payment_intent/,
      );
    });

    it("getRefund 查网关上不存在的退款号：resource_missing 归成 undefined，不抛错", async () => {
      const retrieve = vi
        .spyOn(protoOf(sdk.refunds), "retrieve")
        .mockRejectedValue(
          new Stripe.errors.StripeInvalidRequestError({
            message: "No such refund: 're_missing'",
            code: "resource_missing",
          }),
        );
      const gateway = createStripeGateway("sk_test_构造不调用 API");

      expect(await gateway.getRefund("re_missing")).toBeUndefined();
      expect(retrieve).toHaveBeenCalledTimes(1);
    });

    it.each([
      {
        label: "code 不是 resource_missing 的 StripeInvalidRequestError",
        error: new Stripe.errors.StripeInvalidRequestError({
          message: "Charge pi_2091 has already been refunded.",
          code: "charge_already_refunded",
        }),
      },
      {
        label: "没带 code 的 StripeInvalidRequestError",
        error: new Stripe.errors.StripeInvalidRequestError({
          message: "Invalid request.",
        }),
      },
      {
        label: "网络故障 StripeConnectionError",
        error: new Stripe.errors.StripeConnectionError({
          message: "connection error",
        }),
      },
      {
        label: "密钥不对 StripeAuthenticationError",
        error: new Stripe.errors.StripeAuthenticationError({
          message: "Invalid API Key provided.",
        }),
      },
      {
        label: "限流 StripeRateLimitError",
        error: new Stripe.errors.StripeRateLimitError({
          message: "Too many requests.",
        }),
      },
      { label: "非 Stripe 错误", error: new Error("boom") },
    ])(
      "getRefund 遇其他错误原样抛，不归成「不存在」：$label（#2091）",
      async ({ error }) => {
        vi.spyOn(protoOf(sdk.refunds), "retrieve").mockRejectedValue(error);
        const gateway = createStripeGateway("sk_test_构造不调用 API");

        await expect(gateway.getRefund("re_2091")).rejects.toBe(error);
      },
    );
  });

  // #2131：listRefunds 按收款意图列退款，幂等键过期后重放的核对用。
  // 契约用例锁字段形状（fakes.test.ts 跑 Fake、沙箱组跑 Stripe），这里
  // 离线打桩锁对账依赖的三个结构点：按 payment_intent 过滤 + 单页上限、
  // has_more 翻页取全（少一页就是把「对得上」错报成「对不上」）、
  // metadata.ledgerEntryId 非空字符串才带（网关侧数据，不盲信形状）。
  describe("listRefunds（离线打桩）", () => {
    const sdk = new Stripe("sk_test_构造不调用 API");

    afterEach(() => {
      vi.restoreAllMocks();
    });

    // SDK 桩读回的退款对象：payment_intent 不 expand 时是 id 字符串。
    // retrieve 的返回类型带 lastResponse（SDK 附加的响应元数据），桩对象
    // 不需要它，按本文件打桩的既有写法断言转型
    function stubbedRefund(
      overrides: Partial<Stripe.Refund> = {},
    ): Stripe.Refund {
      return {
        id: `re_${crypto.randomUUID()}`,
        object: "refund",
        amount: 1_000,
        payment_intent: "pi_2131",
        status: "succeeded",
        ...overrides,
      } as unknown as Stripe.Refund;
    }

    function stubbedPage(data: Stripe.Refund[], hasMore: boolean) {
      return {
        object: "list",
        data,
        has_more: hasMore,
      } as unknown as Awaited<ReturnType<Stripe.RefundResource["list"]>>;
    }

    it("listRefunds：按 payment_intent 列表，单页拉满 100，返回读回的退款", async () => {
      const refunds = [stubbedRefund(), stubbedRefund()];
      const list = vi
        .spyOn(protoOf(sdk.refunds), "list")
        .mockResolvedValue(stubbedPage(refunds, false));
      const gateway = createStripeGateway("sk_test_构造不调用 API");

      const read = await gateway.listRefunds("pi_2131");

      expect(list).toHaveBeenCalledTimes(1);
      expect(list.mock.calls[0][0]).toEqual({
        payment_intent: "pi_2131",
        limit: 100,
      });
      expect(read.map(({ id }) => id)).toEqual(refunds.map(({ id }) => id));
    });

    it("listRefunds：has_more 时按上一页最后一笔的 id 翻页，取全才返回", async () => {
      const firstPage = [stubbedRefund(), stubbedRefund()];
      const secondPage = [stubbedRefund()];
      const list = vi
        .spyOn(protoOf(sdk.refunds), "list")
        .mockResolvedValueOnce(stubbedPage(firstPage, true))
        .mockResolvedValueOnce(stubbedPage(secondPage, false));
      const gateway = createStripeGateway("sk_test_构造不调用 API");

      const read = await gateway.listRefunds("pi_2131");

      expect(list).toHaveBeenCalledTimes(2);
      expect(list.mock.calls[1][0]).toEqual({
        payment_intent: "pi_2131",
        limit: 100,
        // 翻页从上一页最后一笔接着取：漏了这一页，核对会把「对得上」
        // 错报成「对不上」
        starting_after: firstPage[1]!.id,
      });
      expect(read).toHaveLength(3);
    });

    it("listRefunds：空页返回空数组，不再翻页", async () => {
      const list = vi
        .spyOn(protoOf(sdk.refunds), "list")
        .mockResolvedValue(stubbedPage([], true));
      const gateway = createStripeGateway("sk_test_构造不调用 API");

      expect(await gateway.listRefunds("pi_2131")).toEqual([]);
      expect(list).toHaveBeenCalledTimes(1);
    });

    it.each([
      { label: "没有 metadata", metadata: undefined },
      { label: "metadata 没有 ledgerEntryId", metadata: {} },
      {
        label: "ledgerEntryId 是空串",
        metadata: { ledgerEntryId: "" },
      },
      {
        label: "ledgerEntryId 不是字符串",
        metadata: { ledgerEntryId: 123 },
      },
      {
        label: "ledgerEntryId 是 null",
        metadata: { ledgerEntryId: null },
      },
    ])(
      "listRefunds：metadata 的 ledgerEntryId $label 时不带这个字段",
      async ({ metadata }) => {
        // metadata 的形状由 Stripe 保证，这里的脏值测的是适配器自己判型：
        // 桩对象的类型标注按 SDK 形状写，脏值显式断言进去
        vi.spyOn(protoOf(sdk.refunds), "list").mockResolvedValue(
          stubbedPage(
            [
              stubbedRefund({
                metadata: metadata as Stripe.Refund["metadata"],
              }),
            ],
            false,
          ),
        );
        const gateway = createStripeGateway("sk_test_构造不调用 API");

        const [refund] = await gateway.listRefunds("pi_2131");
        expect(refund?.ledgerEntryId).toBeUndefined();
      },
    );

    it("listRefunds：metadata.ledgerEntryId 是非空字符串时带上（#1474 写入的对账标记）", async () => {
      vi.spyOn(protoOf(sdk.refunds), "list").mockResolvedValue(
        stubbedPage(
          [stubbedRefund({ metadata: { ledgerEntryId: "entry-2131" } })],
          false,
        ),
      );
      const gateway = createStripeGateway("sk_test_构造不调用 API");

      expect(await gateway.listRefunds("pi_2131")).toEqual([
        {
          id: expect.any(String),
          paymentIntentId: "pi_2131",
          amount: 1_000,
          status: "succeeded",
          ledgerEntryId: "entry-2131",
        },
      ]);
    });

    // 契约用例「listRefunds 非 succeeded 状态原样返回」在 Stripe 侧运行时
    // 跳过，状态透传靠这一条：适配器要是只留 succeeded，对账会漏算
    // pending、把 failed / canceled 当成没有过的退款
    it.each(["pending", "failed", "canceled", "requires_action"] as const)(
      "listRefunds：状态 %s 原样交回，不被筛掉（#2219）",
      async (status) => {
        const succeeded = stubbedRefund({ amount: 600 });
        const other = stubbedRefund({ amount: 400, status });
        vi.spyOn(protoOf(sdk.refunds), "list").mockResolvedValue(
          stubbedPage([succeeded, other], false),
        );
        const gateway = createStripeGateway("sk_test_构造不调用 API");

        expect(await gateway.listRefunds("pi_2131")).toEqual([
          {
            id: succeeded.id,
            paymentIntentId: "pi_2131",
            amount: 600,
            status: "succeeded",
          },
          {
            id: other.id,
            paymentIntentId: "pi_2131",
            amount: 400,
            status,
          },
        ]);
      },
    );

    it("listRefunds：网关自己的故障原样抛，调用方据此和「对不上账」分开", async () => {
      vi.spyOn(protoOf(sdk.refunds), "list").mockRejectedValue(
        new Error("gateway down"),
      );
      const gateway = createStripeGateway("sk_test_构造不调用 API");

      await expect(gateway.listRefunds("pi_2131")).rejects.toThrow(
        "gateway down",
      );
    });
  });

  // 审查意见：Fake 的 getPaymentIntent 读回 declineCode，Stripe 也要从
  // last_payment_error 按同一规则（decline_code，没有时取 code，不取
  // message）读出来，否则业务代码按它判断被拒时 Fake 绿、生产拿不到。
  describe("getPaymentIntent 读回 declineCode（离线打桩）", () => {
    const jobId = "job-1122_read_back";
    function stubRetrieve(lastPaymentError: unknown) {
      const proto = Object.getPrototypeOf(
        new Stripe("sk_test_构造不调用 API").paymentIntents,
      ) as Stripe.PaymentIntentResource;
      return vi.spyOn(proto, "retrieve").mockResolvedValue({
        id: "pi_read_1122",
        status: "requires_payment_method",
        amount: 5_000,
        metadata: { jobId },
        client_secret: null,
        last_payment_error: lastPaymentError,
      } as unknown as Awaited<ReturnType<Stripe.PaymentIntentResource["retrieve"]>>);
    }

    afterEach(() => {
      vi.restoreAllMocks();
    });

    it("last_payment_error 带 decline_code：取 decline_code", async () => {
      stubRetrieve({
        decline_code: "insufficient_funds",
        code: "card_declined",
        message: "Your card has insufficient funds.",
      });
      const gateway = createStripeGateway("sk_test_构造不调用 API");

      const read = await gateway.getPaymentIntent("pi_read_1122");

      expect(read.declineCode).toBe("insufficient_funds");
    });

    it("last_payment_error 没有 decline_code：回落到 code", async () => {
      stubRetrieve({ code: "card_declined", message: "Your card was declined." });
      const gateway = createStripeGateway("sk_test_构造不调用 API");

      const read = await gateway.getPaymentIntent("pi_read_1122");

      expect(read.declineCode).toBe("card_declined");
    });

    it("没有 last_payment_error：declineCode 为 undefined", async () => {
      stubRetrieve(null);
      const gateway = createStripeGateway("sk_test_构造不调用 API");

      const read = await gateway.getPaymentIntent("pi_read_1122");

      expect(read.declineCode).toBeUndefined();
      expect("declineCode" in read).toBe(false);
    });
  });

  // #1451：可选的 API 地址（STRIPE_API_BASE，接线处经 parseApiBaseUrl 校验后
  // 传入）。带密钥的请求发到哪里由它决定，所以两头都要锁住：给了地址，SDK
  // 的请求确实发到这个地址；没给，SDK 用它自己的默认值（官方地址、https、
  // 443）。本机 http 地址给自动化测试里的替身用。
  describe("apiBase（#1451）：SDK 的请求发到给定的地址", () => {
    const key = "sk_test_1451_api_base";

    /** 替身收到的一个请求：方法、路径、Authorization 头。 */
    type Received = {
      method: string | undefined;
      url: string | undefined;
      authorization: string | undefined;
    };

    /** SDK 的 HTTP 客户端被要求发的一个请求：协议、主机、端口、请求行、Authorization。 */
    type WireCall = {
      protocol: string;
      host: string;
      port: string;
      path: string;
      method: string;
      authorization: unknown;
    };

    /** SDK 自带的 HTTP 客户端（类型取 SDK 的基类；实例在它的原型上打桩）。 */
    type SdkHttpClient = typeof Stripe.HttpClient.prototype;

    /** 在 127.0.0.1 的临时端口上起一个 Stripe 替身，记下收到的每一个请求。 */
    async function startFakeStripe() {
      const received: Received[] = [];
      const server = createServer((request, response) => {
        received.push({
          method: request.method,
          url: request.url,
          authorization: request.headers.authorization,
        });
        request.resume();
        request.on("end", () => {
          response.writeHead(200, { "content-type": "application/json" });
          response.end(
            JSON.stringify({
              id: "pi_1451",
              object: "payment_intent",
              status: "succeeded",
              amount: 5_000,
              currency: "nzd",
              metadata: { jobId: "job-1451" },
              client_secret: "pi_1451_secret",
            }),
          );
        });
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const address = server.address();
      if (address === null || typeof address === "string") {
        throw new Error("Stripe 替身没有拿到监听端口");
      }
      return {
        apiBase: new URL(`http://127.0.0.1:${address.port}`),
        received,
        close: () =>
          new Promise<void>((resolve, reject) => {
            // SDK 的连接是 keep-alive：先掐掉空闲连接，close() 的回调才会触发。
            server.closeAllConnections();
            server.close((error) => {
              if (error) reject(error);
              else resolve();
            });
          }),
      };
    }

    /**
     * 给 SDK 自带的 HTTP 客户端打桩（在它的原型上，同上面的离线打桩）：记下
     * 它要连的协议、主机、端口和请求行，不真发请求，也不依赖网络。
     */
    function captureWire(): WireCall[] {
      const calls: WireCall[] = [];
      const httpClient: SdkHttpClient = new Stripe(key).getApiField("httpClient");
      const proto = Object.getPrototypeOf(httpClient) as SdkHttpClient;
      vi.spyOn(proto, "makeRequest").mockImplementation(async (...args) => {
        const [host, port, path, method, headers, , protocol] = args;
        calls.push({ protocol, host, port, path, method, authorization: headers.Authorization });
        throw new Stripe.errors.StripeAuthenticationError({ message: "打桩：不真发请求" });
      });
      return calls;
    }

    afterEach(() => {
      vi.restoreAllMocks();
    });

    it("带了 apiBase：请求发到这个地址（GET /v1/payment_intents/<id>，带 Authorization），读回映射后的结果", async () => {
      const fake = await startFakeStripe();
      try {
        const gateway = createStripeGateway(key, { apiBase: fake.apiBase });

        const read = await gateway.getPaymentIntent("pi_1451");

        expect(fake.received).toEqual([
          {
            method: "GET",
            url: "/v1/payment_intents/pi_1451",
            authorization: `Bearer ${key}`,
          },
        ]);
        expect(read).toEqual({
          id: "pi_1451",
          jobId: "job-1451",
          amount: 5_000,
          status: "succeeded",
          clientSecret: "pi_1451_secret",
        });
      } finally {
        await fake.close();
      }
    });

    // 不真发请求，只看 SDK 被配置成连哪里：协议、主机、端口逐项比对。
    it.each([
      ["不传 apiBase", undefined, "https", "api.stripe.com", "443"],
      ["https 带端口", new URL("https://stripe-proxy.example:8443"), "https", "stripe-proxy.example", "8443"],
      ["https 没写端口（默认 443）", new URL("https://stripe-proxy.example"), "https", "stripe-proxy.example", "443"],
      ["本机 127.0.0.1 带端口", new URL("http://127.0.0.1:4010"), "http", "127.0.0.1", "4010"],
      ["本机 localhost 没写端口（按 URL 的含义是 80）", new URL("http://localhost"), "http", "localhost", "80"],
    ])("%s：SDK 连 %s://%s:%s", async (_label, apiBase, protocol, host, port) => {
      const calls = captureWire();
      const gateway = createStripeGateway(key, { apiBase });

      await expect(gateway.getPaymentIntent("pi_1451")).rejects.toThrow();

      // 打桩抛的错会被 SDK 当成连接错误并自动重试，所以只看它每一次想连
      // 哪里：至少发过一次，且每一次都一样。
      expect(calls.length).toBeGreaterThan(0);
      expect(calls).toEqual(
        calls.map(() => ({
          protocol,
          host,
          port,
          path: "/v1/payment_intents/pi_1451",
          method: "GET",
          authorization: `Bearer ${key}`,
        })),
      );
    });

    it("apiBase 的协议既不是 http 也不是 https：建网关时就抛错，不猜成其中一种", () => {
      expect(() => createStripeGateway(key, { apiBase: new URL("ftp://api.stripe.com") })).toThrow(
        "Stripe API 地址只支持 http 和 https 协议",
      );
    });
  });
});

// 只拿测试密钥跑：live 密钥（sk_live_）一律跳过，避免契约测试动真钱
describe.skipIf(!secretKey?.startsWith("sk_test_"))("StripePaymentGateway（sandbox 契约）", { timeout: SANDBOX_TEST_TIMEOUT_MS }, () => {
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
    // #1122 的绑定用例：SetupIntent 用测试卡 confirm 推成 succeeded
    // 并把付款方式挂到 Customer 上
    completeSetupIntent: async (id) => {
      await stripe().setupIntents.confirm(id, {
        payment_method: "pm_card_visa",
      });
    },
    // #1986：等 PaymentIntent Search 把这条意图已成功的状态变成按
    // metadata.jobId 可查（可查有约 1 分钟延迟）。等到「按 Job 能查到
    // 这条且已是 succeeded」才返回；一直查不到由 pollUntil 抛错让用例
    // 失败，不静默等到超时。
    waitForPaymentIntentSearch: async (jobId, intentId) => {
      await pollUntil(async () => {
        const page = await stripe().paymentIntents.search({
          query: `metadata['jobId']:'${jobId}'`,
        });
        return page.data.find(
          (item) => item.id === intentId && item.status === "succeeded",
        );
      }, {
        attempts: 30,
        intervalMs: 3_000,
        label: `Search 查不到已成功的意图 ${intentId}`,
      });
    },
    // #1122 离线扣款结果用的测试卡（Stripe 文档的内置测试付款方式，
    // 2026-12 sandbox 实跑核实）：
    // - pm_card_chargeCustomerFail（4000 0000 0000 0341）：SetupIntent
    //   绑卡成功，之后扣款 402 card_declined / generic_decline。
    //   pm_card_chargeDeclined 不行：绑卡时就被拒
    savedPaymentMethodThatDeclines: async () => {
      const gateway = createStripeGateway(secretKey!);
      const { customerId } = await gateway.createCustomer({
        organizationId: `org-${crypto.randomUUID()}`,
      });
      const setupIntent = await gateway.createSetupIntent(customerId);
      await stripe().setupIntents.confirm(setupIntent.id, {
        payment_method: "pm_card_chargeCustomerFail",
      });
      const { paymentMethodId } = await gateway.getSetupIntent(setupIntent.id);
      if (paymentMethodId === undefined) {
        throw new Error("绑定的 SetupIntent 应已挂上付款方式");
      }
      return { customerId, paymentMethodId };
    },
    // - pm_card_authenticationRequired（4000 0027 6000 3184）：任何扣款都
    //   要求 3DS，离线扣款 402 authentication_required。用它走 SetupIntent
    //   会停在 requires_action（API 完不成 3DS），所以直接 attach 到
    //   Customer——模拟「绑定时已验证，之后发卡行仍要求验证」
    savedPaymentMethodRequiringAuthentication: async () => {
      const gateway = createStripeGateway(secretKey!);
      const { customerId } = await gateway.createCustomer({
        organizationId: `org-${crypto.randomUUID()}`,
      });
      const paymentMethod = await stripe().paymentMethods.attach(
        "pm_card_authenticationRequired",
        { customer: customerId },
      );
      return { customerId, paymentMethodId: paymentMethod.id };
    },
    // #1474：用 SDK 把网关上这笔退款读回来，取 metadata.ledgerEntryId；
    // 没写这个键时 Stripe 回空对象，读出 undefined。空串在发请求之前
    // 挡下（#2127）：SDK 会把空串当列表接口（GET /v1/refunds/）请求，
    // 返回的列表对象读不出 metadata，handle 回 undefined，「找不到抛错」
    // 的口径对空串失效
    refundLedgerEntryId: async (reference) => {
      if (reference === "") {
        throw new Error("refundLedgerEntryId：reference 是空串，按找不到抛错");
      }
      return (await stripe().refunds.retrieve(reference)).metadata
        ?.ledgerEntryId;
    },
    // #2091：网关外退款造数——用 SDK 直接 create，平台 refund() 不经过
    // 它（没有幂等键和 metadata），等价于 Stripe 后台手工退。sandbox 里
    // 退款立即 succeeded；不是的话抛错，别让用例拿假数据空过。
    seedExternalRefund: async ({ paymentIntentId, amount }) => {
      const refund = await stripe().refunds.create({
        payment_intent: paymentIntentId,
        amount,
      });
      if (refund.status !== "succeeded") {
        throw new Error(
          `sandbox 造的退款状态是 ${String(refund.status)}，不是 succeeded`,
        );
      }
      if (typeof refund.payment_intent !== "string") {
        throw new Error("sandbox 造的退款 payment_intent 不是 id 字符串");
      }
      return {
        id: refund.id,
        paymentIntentId: refund.payment_intent,
        amount: refund.amount,
        status: "succeeded",
      };
    },
  }), { hookTimeoutMs: SANDBOX_TEST_TIMEOUT_MS });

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
    const ledgerEntryId = `entry-${crypto.randomUUID()}`;
    const first = await gateway.refund({
      paymentIntentId: intent.id,
      amount: 2_000,
      idempotencyKey: key,
      ledgerEntryId,
    });
    await gateway.refund({
      paymentIntentId: intent.id,
      amount: 2_000,
      idempotencyKey: key,
      ledgerEntryId,
    });

    const refund = await stripe().refunds.retrieve(first.reference);
    expect(refund.amount).toBe(2_000);
    expect(refund.payment_intent).toBe(intent.id);
    // 重放用的是同一个键、同一条分录：网关上那笔退款的 metadata 仍是它
    expect(refund.metadata?.ledgerEntryId).toBe(ledgerEntryId);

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

// publishJob 的全部输入校验都在创建 PaymentIntent 之前（#525，#23 验收
// 11）：真实 Stripe 适配器接进 InMemoryRepository 组装的 marketplace，
// createPaymentIntent 外面包一层计数 spy——被调到就直接抛错，既计了数，
// 又保证校验失守时也不会真的往 Stripe 发请求（sk_test_ 也是真账号）。
// 载体字段沿用核心用例（#525 决定 1）：categoryId 与 address.postcode。
describe.skipIf(!secretKey?.startsWith("sk_test_"))(
  "publishJob 的输入校验先于 Stripe createPaymentIntent（#525）",
  { timeout: SANDBOX_TEST_TIMEOUT_MS },
  () => {
    const NOW = new Date("2026-12-08T08:00:00.000Z");

    async function assemble() {
      const repo = new InMemoryRepository();
      const gateway = createStripeGateway(secretKey!);
      const createPaymentIntent = vi
        .spyOn(gateway, "createPaymentIntent")
        .mockImplementation(() => {
          throw new Error(
            "createPaymentIntent 不该被调用：输入校验必须先拒绝（#525）",
          );
        });
      const marketplace = createMarketplace({
        clock: new FakeClock(NOW),
        repo,
        payments: gateway,
        notifier: new FakeNotifier(),
        photos: new InMemoryPhotoStore(),
        sms: new FakeSmsSender(),
      });
      return { repo, createPaymentIntent, marketplace };
    }

    function baseInput(): PublishJobInput {
      return {
        requesterId: "r1",
        title: "Move a fridge",
        description: { text: "Fridge move", lang: "en" },
        price: 10_000,
        // 预置 Category（InMemoryRepository 构造时自带）
        categoryId: "plumbing",
        timeWindow: {
          start: new Date("2026-12-09T08:00:00.000Z"),
          end: new Date("2026-12-09T12:00:00.000Z"),
        },
      };
    }

    /**
     * 喂未校验的 categoryId（写法同 app/core/marketplace.test.ts）：经
     * { categoryId?: unknown } 超类型视图原样写入，值在类型上不再受限。
     */
    function withUntrustedCategoryId(
      input: PublishJobInput,
      categoryId: unknown,
    ): PublishJobInput {
      (input as { categoryId?: unknown }).categoryId = categoryId;
      return input;
    }

    async function expectRejectedBeforeIntent(input: PublishJobInput) {
      const { repo, createPaymentIntent, marketplace } = await assemble();
      await expect(marketplace.publishJob(input)).rejects.toThrow();
      expect(createPaymentIntent).not.toHaveBeenCalled();
      expect(await repo.listJobs()).toEqual([]);
    }

    describe("categoryId × 恶意输入用例集", () => {
      // nonStrings 里的 undefined 表示「没传 categoryId」（#316 的
      // categoryRequired），不在格式非法的 it.each 里。
      const nonStringCases = nonStrings.filter(
        (testCase) => testCase.value !== undefined,
      );

      it.each(controlChars)("$label：拒绝且不建 PaymentIntent", ({ value }) =>
        expectRejectedBeforeIntent(
          withUntrustedCategoryId(baseInput(), value),
        ),
      );

      it.each(slashBackslash)("$label：拒绝且不建 PaymentIntent", ({ value }) =>
        expectRejectedBeforeIntent(
          withUntrustedCategoryId(baseInput(), value),
        ),
      );

      it.each(protocolAndAt)("$label：拒绝且不建 PaymentIntent", ({ value }) =>
        expectRejectedBeforeIntent(
          withUntrustedCategoryId(baseInput(), value),
        ),
      );

      it.each(nonAsciiLookalikes)("$label：拒绝且不建 PaymentIntent", ({ value }) =>
        expectRejectedBeforeIntent(
          withUntrustedCategoryId(baseInput(), value),
        ),
      );

      it.each(emptyAndLong)("$label：拒绝且不建 PaymentIntent", ({ value }) =>
        expectRejectedBeforeIntent(
          withUntrustedCategoryId(baseInput(), value),
        ),
      );

      it.each(nonStringCases)("$label：拒绝且不建 PaymentIntent", ({ value }) =>
        expectRejectedBeforeIntent(
          withUntrustedCategoryId(baseInput(), value),
        ),
      );
    });

    describe("address.postcode × 恶意输入用例集", () => {
      function withPostcode(postcode: unknown): PublishJobInput {
        return {
          ...baseInput(),
          address: { street: "1 Main St", suburb: "Ōtāhuhu", city: "Auckland", postcode },
        };
      }

      it.each(controlChars)("$label：拒绝且不建 PaymentIntent", ({ value }) =>
        expectRejectedBeforeIntent(withPostcode(value)),
      );

      it.each(slashBackslash)("$label：拒绝且不建 PaymentIntent", ({ value }) =>
        expectRejectedBeforeIntent(withPostcode(value)),
      );

      it.each(protocolAndAt)("$label：拒绝且不建 PaymentIntent", ({ value }) =>
        expectRejectedBeforeIntent(withPostcode(value)),
      );

      it.each(nonAsciiLookalikes)("$label：拒绝且不建 PaymentIntent", ({ value }) =>
        expectRejectedBeforeIntent(withPostcode(value)),
      );

      it.each(emptyAndLong)("$label：拒绝且不建 PaymentIntent", ({ value }) =>
        expectRejectedBeforeIntent(withPostcode(value)),
      );

      it.each(nonStrings)("$label：拒绝且不建 PaymentIntent", ({ value }) =>
        expectRejectedBeforeIntent(withPostcode(value)),
      );
    });
  },
);
