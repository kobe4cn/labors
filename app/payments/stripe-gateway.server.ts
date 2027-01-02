// Stripe 适配器（ADR 0010：separate charges and transfers，平台是收款方，
// 不用 on_behalf_of，也不用 transfer_data；#515 收款三方法；#1122 加
// Organization 绑定付款方式的 SetupIntent 操作与离线扣款结果；#1317 加
// Customer 幂等键与 SetupIntent 不存在的错误分类；#1474 退款的 metadata
// 带账本分录 id；#1922 幂等冲突归到端口的 GatewayIdempotencyConflictError；
// #1986 加 Top-up 的收款意图创建与取消，兜底查询跳过 Top-up 的意图，
// ADR 0018；#1987 Top-up 的幂等冲突也归到同一个端口错误；#2091 加按
// 退款号取退款 getRefund，退款对账读侧；#2131 加按收款意图列退款的
// listRefunds（列表接口强一致、翻页取全），重放核对用）。
// #1010 起由 app/core/marketplace.server.ts 接线；#1452 起 dev 和生产都用
// 本适配器（只有 Vitest 经 PAYMENT_GATEWAY=fake 用 Fake）。#1451 起接线处
// 把可选的 STRIPE_API_BASE 经 parseApiBaseUrl 校验后作为 apiBase 传入：
// 配了就把 SDK 的请求发到这个地址（本机 http 地址给测试替身用），不配用
// SDK 的官方地址。注意 host 只影响 api.stripe.com 上的接口：文件上传
//（files.stripe.com）、Connect OAuth（connect.stripe.com）等走 Stripe 的
// 专用主机，不受它影响；本适配器目前用不到这些接口，以后接入时要另想
// 怎么指向替身。
//
// payout（真实 Payout，#24）不在 #23 范围内，调用直接抛错，不做任何替代
// 实现；加价补付（Top-up）走 createTopUpPaymentIntent 的在线付款
//（#1491 / #1986，ADR 0018）。

import Stripe from "stripe";

import { isPlausibleId } from "../core/ids";
import {
  GatewayIdempotencyConflictError,
  GatewayRateLimitedError,
  RefundAlreadyCompletedError,
  RefundBalanceInsufficientError,
  RefundRejectedError,
  SetupIntentNotFoundError,
} from "../core/ports";
import type {
  CancelPaymentIntentResult,
  CreatePaymentIntentInput,
  CreateTopUpPaymentIntentInput,
  GatewayIntentStatus,
  GatewayRefundInfo,
  GatewayRefundStatus,
  PaymentGateway,
  PaymentIntentInfo,
  PaymentMethodSummary,
  RefundInput,
  RefundResult,
  SetupIntentInfo,
} from "../core/ports";

/** 端口定义的状态子集（见 ports/payments.ts），SDK 状态先过这一关再用。 */
const PAYMENT_INTENT_STATUSES: ReadonlySet<string> = new Set<GatewayIntentStatus>([
  "requires_payment_method",
  "requires_confirmation",
  "requires_action",
  "processing",
  "succeeded",
  "canceled",
]);

function isPortStatus(status: string): status is GatewayIntentStatus {
  return PAYMENT_INTENT_STATUSES.has(status);
}

/**
 * Refund 的状态全集（见 ports/payments.ts 的 GatewayRefundStatus），
 * SDK 状态先过这一关再用。
 */
const GATEWAY_REFUND_STATUSES: ReadonlySet<string> = new Set<GatewayRefundStatus>([
  "succeeded",
  "pending",
  "failed",
  "canceled",
  "requires_action",
]);

/** 也给 webhook 的退款事件判型用（#2130）：同一种校验全仓只有一份。 */
export function isGatewayRefundStatus(
  status: unknown,
): status is GatewayRefundStatus {
  return typeof status === "string" && GATEWAY_REFUND_STATUSES.has(status);
}

/**
 * SetupIntent 与 PaymentIntent 的状态同名同义（端口取同一套相关子集，
 * 见 ports/payments.ts），复用同一个集合。
 */
function toSetupIntentInfo(intent: Stripe.SetupIntent): SetupIntentInfo {
  const status = intent.status;
  if (!isPortStatus(status)) {
    throw new Error(`unexpected SetupIntent status: ${status}`);
  }
  // clientSecret / customer 是本端口用法下必有：SetupIntent 由本适配器
  // 带 customer 创建，缺了说明不是本平台创建的，读不出就抛错，不编造
  if (typeof intent.client_secret !== "string" || intent.client_secret === "") {
    throw new Error(`SetupIntent ${intent.id} has no client_secret`);
  }
  if (typeof intent.customer !== "string") {
    throw new Error(`SetupIntent ${intent.id} has no customer`);
  }
  const { payment_method: paymentMethod } = intent;
  return {
    id: intent.id,
    clientSecret: intent.client_secret,
    customerId: intent.customer,
    status,
    // 没 expand 时是 id 字符串；succeeded 之前为 null
    ...(typeof paymentMethod === "string" ? { paymentMethodId: paymentMethod } : {}),
  };
}

/**
 * 付款方式转对外摘要：只挑品牌与末 4 位，完整 PaymentMethod 带账单
 * 地址、指纹等敏感字段，不出端口（#1122）。本平台只绑卡与
 * NZ BECS Direct Debit（ADR 0010），别的类型读不出摘要就抛错。
 */
function toPaymentMethodSummary(
  paymentMethod: Stripe.PaymentMethod,
): PaymentMethodSummary {
  if (paymentMethod.type === "card") {
    const { card } = paymentMethod;
    if (card == null) {
      throw new Error(`PaymentMethod ${paymentMethod.id} has no card details`);
    }
    return { type: "card", brand: card.brand, last4: card.last4 };
  }
  if (paymentMethod.type === "nz_bank_account") {
    const { nz_bank_account: bank } = paymentMethod;
    if (bank == null) {
      throw new Error(
        `PaymentMethod ${paymentMethod.id} has no nz_bank_account details`,
      );
    }
    return { type: "nz_bank_account", last4: bank.last4 };
  }
  throw new Error(
    `unsupported payment method type: ${String(paymentMethod.type)}`,
  );
}

/**
 * 错误码取法（#1122）：decline_code，没有时取 code，不取 message。
 * SDK 把缺 decline_code 的卡错误归一成空串，两种「没有」都要落到 code；
 * 两者都没有时返回 undefined。抛出的 StripeCardError 与意图上的
 * last_payment_error 共用这一条规则。
 */
function declineCodeOf(error: {
  decline_code?: string | null;
  code?: string | null;
}): string | undefined {
  return error.decline_code || error.code || undefined;
}

/**
 * 发卡行要求验证的错误码。依据 Stripe 文档「Charge a saved card
 * off-session」与 sandbox 实跑（#1122 审查）：off_session + confirm 的
 * 扣款被要求 3DS 验证时，Stripe 不会让意图停在 requires_action，而是
 * 回 402 StripeCardError，code 与 decline_code 都是
 * authentication_required，错误上带的 PaymentIntent 状态是
 * requires_payment_method（与普通被拒同一状态）。只有靠这个码才能把
 * 「要求验证」与「被拒」分开。
 */
const AUTHENTICATION_REQUIRED = "authentication_required";

function isAuthenticationRequired(
  error: Stripe.errors.StripeCardError,
): boolean {
  return (
    error.code === AUTHENTICATION_REQUIRED ||
    error.decline_code === AUTHENTICATION_REQUIRED
  );
}

/**
 * 离线扣款被发卡行拒绝是业务结果，不是异常（#1122 决定 A）：从
 * StripeCardError 提取错误码（decline_code，没有时取 code，不取
 * message）交回状态，并标出是否「要求验证」。错误上没带 PaymentIntent
 * （如构造不出对象）时返回 undefined，调用方照旧抛。
 */
function declinedIntentFromCardError(error: unknown):
  | {
      intent: Stripe.PaymentIntent;
      declineCode: string;
      authenticationRequired: boolean;
    }
  | undefined {
  if (!(error instanceof Stripe.errors.StripeCardError)) {
    return undefined;
  }
  const { payment_intent: paymentIntent } = error;
  if (!paymentIntent || typeof paymentIntent === "string") {
    return undefined;
  }
  const declineCode = declineCodeOf(error);
  if (declineCode === undefined) {
    return undefined;
  }
  return {
    intent: paymentIntent,
    declineCode,
    authenticationRequired: isAuthenticationRequired(error),
  };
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
  // 读回时也带上最近一次付款错误的码，与 Fake 一致（审查意见）
  const declineCode = intent.last_payment_error
    ? declineCodeOf(intent.last_payment_error)
    : undefined;
  return {
    id: intent.id,
    jobId,
    amount: intent.amount,
    status,
    clientSecret: intent.client_secret ?? null,
    ...(declineCode !== undefined ? { declineCode } : {}),
  };
}

/**
 * 是否 Top-up 的意图（#1986）：本适配器为 Top-up 建意图时在 metadata
 * 里写了非空的 topUpId。事件体、Search 结果里的 metadata 都是不可信
 * 输入，只有非空字符串才算数。
 */
function isTopUpIntent(intent: {
  metadata?: Stripe.Metadata | null;
}): boolean {
  const topUpId = intent.metadata?.topUpId;
  return typeof topUpId === "string" && topUpId !== "";
}

/**
 * 退款转对外信息（#2091）：状态不筛——对账要看网关上这笔退款现在的
 * 真实状态，pending / failed 原样交回调用方。payment_intent 不 expand
 * 时是 id 字符串、expand 了是对象，统一取 id；读不出说明不是本平台
 * 流程里的退款，抛错不编造。
 */
function toGatewayRefundInfo(refund: Stripe.Refund): GatewayRefundInfo {
  const { payment_intent: paymentIntent } = refund;
  const paymentIntentId =
    typeof paymentIntent === "string" ? paymentIntent : paymentIntent?.id;
  if (typeof paymentIntentId !== "string" || paymentIntentId === "") {
    throw new Error(`Refund ${refund.id} has no payment_intent`);
  }
  const status = refund.status;
  if (status === null || !isGatewayRefundStatus(status)) {
    throw new Error(`unexpected Refund status: ${String(status)}`);
  }
  const info: GatewayRefundInfo = {
    id: refund.id,
    paymentIntentId,
    amount: refund.amount,
    status,
  };
  // metadata.ledgerEntryId 是退款派发写进网关的对账标记（#1474）：
  // listRefunds 读回时据此认出「这笔退款是规则退的」（#2131）。metadata
  // 是网关侧数据，不盲信形状：非空字符串才带上，其余（缺键、null、空串、
  // 非字符串）按「没有这个 metadata」处理
  const { ledgerEntryId } = refund.metadata ?? {};
  if (typeof ledgerEntryId === "string" && ledgerEntryId !== "") {
    info.ledgerEntryId = ledgerEntryId;
  }
  return info;
}

/**
 * 把地址翻成 SDK 的构造配置：只取协议、主机、端口（路径由 SDK 自己拼）。
 * 端口总是显式给：SDK 不传 port 时固定连 443、不分协议，http 地址没写
 * 端口（按 URL 的含义是 80）就会被连到 443。
 */
function stripeConfigFor(apiBase: URL): Stripe.StripeConfig {
  const scheme = apiBase.protocol;
  // parseApiBaseUrl 只放行 http、https：走到这里说明调用方绕过了它。
  // 不猜成其中一种——猜错就是把带密钥的请求发到另一种传输上。
  if (scheme !== "http:" && scheme !== "https:") {
    throw new Error("Stripe API 地址只支持 http 和 https 协议");
  }
  const isHttp = scheme === "http:";
  return {
    protocol: isHttp ? "http" : "https",
    host: apiBase.hostname,
    port: apiBase.port === "" ? (isHttp ? "80" : "443") : apiBase.port,
  };
}

/** createStripeGateway 的可选项。 */
export interface StripeGatewayOptions {
  /**
   * SDK 的请求地址（#1451 的 STRIPE_API_BASE）。必须是 parseApiBaseUrl
   * （app/config/api-base-url.ts）放行的地址：带密钥的请求发到哪里由它
   * 决定，校验只在那个函数里做，这里不再查。不传用 SDK 的官方地址。
   */
  apiBase?: URL;
}

/**
 * 网关是否明确回答「幂等键冲突」（#1366 / #1922）。stripe-node 23.3.0 的
 * generateV1Error 只在 400 / 404 且 type 为 idempotency_error 时生成
 * StripeIdempotencyError；同键请求还在处理中的 409 会落到 StripeAPIError
 * （SDK 可能先对 409 自动重试，仍冲突才抛）。两种都带 rawType
 * "idempotency_error"，所以按 rawType 判断，不按子类、也不按 error.name
 * （真实 SDK 下是 "Error"）。
 */
function isIdempotencyConflict(error: unknown): boolean {
  return (
    error instanceof Stripe.errors.StripeError &&
    error.rawType === "idempotency_error"
  );
}

/**
 * 网关是否明确回答「请求太多」（#3414，#3341 第 1 部分）。SDK 对 429
 * （或 400 且 code rate_limit）抛 StripeRateLimitError，其 rawType 来自
 * 错误体的 "rate_limit_error"：按子类判断，rawType 兜底（与
 * isIdempotencyConflict 按 rawType 判断的理由一致——真实 SDK 下
 * error.name 都是 "Error"，调用方没法按 name 分辨）。限流时请求没被
 * 受理，归一成端口的 GatewayRateLimitedError 让调用方按同一幂等键
 * 退避重试。
 */
function isRateLimited(error: unknown): boolean {
  return (
    error instanceof Stripe.errors.StripeRateLimitError ||
    (error instanceof Stripe.errors.StripeError &&
      error.rawType === "rate_limit_error")
  );
}

/**
 * 用给定的 Stripe 密钥建 PaymentGateway。密钥由调用方传入（接线票从
 * 环境读）；这里不读 process.env，也不在模块顶层做任何事。
 */
export function createStripeGateway(
  secretKey: string,
  options: StripeGatewayOptions = {},
): PaymentGateway {
  const apiBase = options.apiBase;
  const stripe = new Stripe(secretKey, apiBase === undefined ? {} : stripeConfigFor(apiBase));

  return {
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
        // 在线付款（#1012 付款页）只开卡：Apple Pay / Google Pay 走卡这一
        // 类型，确认不整页跳转；automatic_payment_methods 会带出 Klarna 等
        // 跳转式付款方式，回跳 URL 带 payment_intent_client_secret 进访问
        // 日志（票面 Watch out 2）
        allowed_payment_method_types: ["card"],
      };
      if (input.customer) {
        // Organization 共享付款方式的离线扣款（ADR 0010），不开
        // automatic_payment_methods：它开着时 confirm 必须带 return_url，
        // 离线扣款没有回跳页
        params.customer = input.customer.customerId;
        params.payment_method = input.customer.paymentMethodId;
        params.off_session = true;
        params.confirm = true;
        // 与绑定时一致：卡与 NZ BECS Direct Debit（本 SDK 的 API 版本里
        // 限制付款方式的参数叫 allowed_payment_method_types）
        params.allowed_payment_method_types = ["card", "nz_bank_account"];
      }
      try {
        const intent = await stripe.paymentIntents.create(params, {
          // 幂等键就是 jobId：同一个 Job 重复创建返回同一个 PaymentIntent。
          // Stripe 幂等键缓存 24 小时，之后同键会真的重建，调用方不能
          // 依赖它做更长期的去重
          idempotencyKey: input.jobId,
        });
        return toPaymentIntentInfo(intent);
      } catch (error) {
        // 限流不吞（#3414）：请求没被受理，归一成端口的
        // GatewayRateLimitedError，重试装饰器按同一幂等键退避重试。
        // 卡错误、其他错误照旧走下面的分支
        if (isRateLimited(error)) {
          throw new GatewayRateLimitedError();
        }
        // 被拒转状态不抛（#1122）：off_session 确认失败时 Stripe 在
        // StripeCardError 上带被拒后的 PaymentIntent，状态总是
        // requires_payment_method。网络错误等非卡错误照旧抛
        const declined = declinedIntentFromCardError(error);
        if (declined === undefined) {
          throw error;
        }
        const info = {
          ...toPaymentIntentInfo(declined.intent),
          declineCode: declined.declineCode,
        };
        // 要求验证归一成端口的 requires_action（见 AUTHENTICATION_
        // REQUIRED 的注释）：Stripe 原样返回的 requires_payment_method
        // 分不出「被拒」与「要求验证」。只归一本次创建的返回值，
        // getPaymentIntent 读回的仍是 Stripe 上的真实状态
        // （requires_payment_method + declineCode authentication_required），
        // 待付款超时对账按它判失败，不会永远停在「待验证」
        if (declined.authenticationRequired) {
          return { ...info, status: "requires_action" };
        }
        return info;
      }
    },

    /**
     * 为 Top-up 建收款意图（#1986，ADR 0018）：在线付款，只开卡、不
     * confirm，客户端凭 clientSecret 在付款页完成；metadata 带 jobId 与
     * topUpId，幂等键 `topup:<topUpId>`——与首次付款的键（jobId）空间
     * 不同，同一 Job 的两笔意图互不命中。
     */
    async createTopUpPaymentIntent(
      input: CreateTopUpPaymentIntentInput,
    ): Promise<PaymentIntentInfo> {
      const params: Stripe.PaymentIntentCreateParams = {
        amount: input.amount,
        currency: "nzd",
        // 与首次付款同一对账分组：Top-up 也是这个 Job 的钱
        transfer_group: input.jobId,
        metadata: { jobId: input.jobId, topUpId: input.topUpId },
        // 不开 automatic_payment_methods，理由同首次付款的在线路径
        //（它开着时带出 Klarna 等跳转式付款方式，回跳 URL 带
        // payment_intent_client_secret 进访问日志）
        allowed_payment_method_types: ["card"],
      };
      let intent: Stripe.PaymentIntent;
      try {
        intent = await stripe.paymentIntents.create(params, {
          // 幂等键按 Top-up 固定：同一个 topUpId 重复创建（重试、重放）
          // 返回同一个意图。Stripe 幂等键缓存 24 小时，「一笔 Top-up 只
          // 建一次」的长期去重由调用方按库里的状态负责
          idempotencyKey: `topup:${input.topUpId}`,
        });
      } catch (error) {
        // 幂等冲突（#1987）：同一个 topUpId 换了金额再建，Stripe 对后到的
        // 请求回幂等冲突（判断见 isIdempotencyConflict），口径同
        // createCustomer。其余错误原样抛，不然网关出故障会被当成可重试
        // 的冲突。新错误的 message 是固定文案：Stripe 的原始文案带 id，
        // 会跟着路由层的日志走。
        if (isIdempotencyConflict(error)) {
          throw new GatewayIdempotencyConflictError();
        }
        throw error;
      }
      return toPaymentIntentInfo(intent);
    },

    async getPaymentIntent(id: string): Promise<PaymentIntentInfo> {
      return toPaymentIntentInfo(await stripe.paymentIntents.retrieve(id));
    },

    async cancelPaymentIntent(id: string): Promise<CancelPaymentIntentResult> {
      try {
        await stripe.paymentIntents.cancel(id);
      } catch (error) {
        // 已扣款成功的意图取消不了：Stripe 对状态不符的操作回 400
        // payment_intent_unexpected_state（webhook 与本调用并发时，意图
        // 可能刚好已经成功，#1986）。这是业务结果不是异常：只有明确
        // 回答这个码才读回真实状态分类——已成功交回 succeeded（调用方
        // 改走退款，ADR 0018），已取消交回 canceled；其余状态（如
        // processing）不是「能取消而取消失败」，原样抛，不冒充业务结果。
        // 别的码（鉴权、网络、限流）也照旧原样抛。
        if (
          !(error instanceof Stripe.errors.StripeInvalidRequestError) ||
          error.code !== "payment_intent_unexpected_state"
        ) {
          throw error;
        }
        const intent = await stripe.paymentIntents.retrieve(id);
        if (intent.status === "succeeded") {
          return { outcome: "succeeded" };
        }
        if (intent.status === "canceled") {
          return { outcome: "canceled" };
        }
        throw error;
      }
      // 取消成功的意图 Stripe 回 canceled 终态
      return { outcome: "canceled" };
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
      // Top-up 的意图（metadata 带 topUpId，#1986）不是首次付款：只有
      // Top-up 成功不算这个 Job 首次付款成功，把它当首次付款找回会重复
      // 记账。metadata 是不可信输入，判型同 isTopUpIntent
      const intent = page.data.find(
        (item) => item.status === "succeeded" && !isTopUpIntent(item),
      );
      return intent === undefined ? undefined : toPaymentIntentInfo(intent);
    },

    async refund(input: RefundInput): Promise<RefundResult> {
      const params: Stripe.RefundCreateParams = {
        payment_intent: input.paymentIntentId,
        amount: input.amount,
      };
      if (input.ledgerEntryId !== null) {
        // 分录 id 写进网关退款的 metadata，用来对账（#1474）：幂等键只存
        // 24 小时，过期后的重放会真的再退一次，到时候按它查出重复退款。
        // 只放分录 id，不放个人信息或金额；没有分录的路径传 null，整个
        // 不带 metadata
        params.metadata = { ledgerEntryId: input.ledgerEntryId };
      }
      let refund: Stripe.Refund;
      try {
        refund = await stripe.refunds.create(params, {
          idempotencyKey: input.idempotencyKey,
        });
      } catch (error) {
        // charge_already_refunded 是 Stripe 明确回答「这笔已经全额退过
        // 了」（#1341）：幂等键只存 24 小时，过期后的重放网关不再认键，
        // 调用方要据此停止重投，所以归到端口的
        // RefundAlreadyCompletedError。它必须先于下面的拒绝判断，
        // 不然「已全额退款」会被误判成失败退款。新错误的
        // message 不带 intent id：Stripe 的原始文案带，会跟着告警日志走。
        if (
          error instanceof Stripe.errors.StripeInvalidRequestError &&
          error.code === "charge_already_refunded"
        ) {
          throw new RefundAlreadyCompletedError();
        }
        // 平台余额不足（#3776）：形式上是 invalid_request，但原因是暂时
        // 的——充值后就能退。归一成端口的 RefundBalanceInsufficientError，
        // 派发规则按可重试处理（指数退避）并首次告警。必须先于下面的拒绝
        // 判断，并在那里排除掉这个 code，不然会被当成拒绝、直接转失败
        if (
          error instanceof Stripe.errors.StripeInvalidRequestError &&
          error.code === "balance_insufficient"
        ) {
          throw new RefundBalanceInsufficientError(error.code);
        }
        // 网关受理了请求但明确拒绝创建退款（#3633，#3631 拆 1）：卡错误
        // 与参数类错误重试只会每轮撞同一个错，归一成端口的
        // RefundRejectedError，让派发规则当「同步返回 failed」处理、停止
        // 重试（code 带给对账的人）。连接故障、限流、5xx（StripeAPIError）、
        // 幂等冲突与其他未知错误照旧原样抛——请求没被受理或结果未知，
        // 下一轮重试（判断写法同上面 isRateLimited：按错误子类）。
        if (
          error instanceof Stripe.errors.StripeCardError ||
          (error instanceof Stripe.errors.StripeInvalidRequestError &&
            error.code !== "charge_already_refunded" &&
            error.code !== "balance_insufficient")
        ) {
          throw new RefundRejectedError(error.code);
        }
        throw error;
      }
      // 网关退款当前状态与创建时间一起交回（#2945）：pending 的退款派发
      // 规则不发 jobRefunded、先记 pending 事件。status 判不出（SDK 加了
      // 新枚举而这里没跟上）时不带这个字段，调用方按 succeeded 处理；
      // created 是秒，转成 Date
      const result: RefundResult = { reference: refund.id };
      if (isGatewayRefundStatus(refund.status)) {
        result.status = refund.status;
      }
      if (typeof refund.created === "number") {
        result.createdAt = new Date(refund.created * 1000);
      }
      return result;
    },

    // #2091：按退款号取退款，退款对账的读侧。只读、不带幂等键；不缓存
    // （多实例约束，Web 进程里不保存跨请求状态），每次都读网关。
    async getRefund(
      refundId: string,
    ): Promise<GatewayRefundInfo | undefined> {
      let refund: Stripe.Refund;
      try {
        refund = await stripe.refunds.retrieve(refundId);
      } catch (error) {
        // resource_missing 是 Stripe 明确回答「没有这个退款号」（#2091）：
        // 手工抄进来的退款号抄错是正常输入，返回 undefined 由调用方按
        // 「网关上没有这笔退款」处理。只认这一种——鉴权、限流、网络故障、
        // 别的参数错都原样抛，不然网关出故障会被当成「对不上账」。
        if (
          error instanceof Stripe.errors.StripeInvalidRequestError &&
          error.code === "resource_missing"
        ) {
          return undefined;
        }
        throw error;
      }
      return toGatewayRefundInfo(refund);
    },

    // #2131：按收款意图列出全部退款，幂等键过期后重放的核对用：网关答
    // 「已全额退款」时，派发规则向网关查实际已退了多少，和账上核对后
    // 决定补落记录还是告警停手。用列表接口不用 Search：Search 数据可查
    // 有约 1 分钟延迟，对账要的是当下强一致的答案。翻页取全——核对比
    // 的是总额，少一页就是把「对得上」错报成「对不上」。只读、不缓存
    // （多实例约束）；网关自己的故障照旧原样抛，调用方据此把「核对
    // 不了」和「对不上账」分开。
    async listRefunds(paymentIntentId: string): Promise<GatewayRefundInfo[]> {
      const refunds: GatewayRefundInfo[] = [];
      let startingAfter: string | undefined;
      for (;;) {
        const page = await stripe.refunds.list({
          payment_intent: paymentIntentId,
          // Stripe 单页上限就是 100
          limit: 100,
          ...(startingAfter === undefined
            ? {}
            : { starting_after: startingAfter }),
        });
        for (const refund of page.data) {
          refunds.push(toGatewayRefundInfo(refund));
        }
        // 空页还报 has_more 就停： 防 startsAfter 取不到、死循环
        const last = page.data[page.data.length - 1];
        if (!page.has_more || last === undefined) {
          return refunds;
        }
        startingAfter = last.id;
      }
    },

    // #1122：Organization 绑定付款方式（ADR 0010）。每个 Organization
    // 一个 Customer，去重由调用方负责；metadata 记 organizationId 备查。
    async createCustomer(input: {
      organizationId: string;
    }): Promise<{ customerId: string }> {
      let customer: Stripe.Customer;
      try {
        customer = await stripe.customers.create(
          {
            metadata: { organizationId: input.organizationId },
          },
          {
            // 幂等键按 Organization 固定（#1317）：两个管理员同时发起绑定，
            // 两边都还没看到 Customer，带同一个键的第二个请求拿到的是同一
            // 个 Customer，不再各建一个、留一个空的。Stripe 的幂等键只缓存
            // 24 小时，长期去重仍由调用方查库负责。
            idempotencyKey: `org-customer:${input.organizationId}`,
          },
        );
      } catch (error) {
        // 幂等冲突（#1366）：并发绑定下 Stripe 对后到的请求回 409（判断
        // 见 isIdempotencyConflict）。其余错误原样抛，不然网关出故障会被
        // 当成可重试的冲突。新错误的 message 是固定文案：Stripe 的原始
        // 文案带 id，会跟着路由层的日志走。
        if (isIdempotencyConflict(error)) {
          throw new GatewayIdempotencyConflictError();
        }
        throw error;
      }
      return { customerId: customer.id };
    },

    async createSetupIntent(customerId: string): Promise<SetupIntentInfo> {
      let intent: Stripe.SetupIntent;
      try {
        intent = await stripe.setupIntents.create({
          customer: customerId,
          // 绑定的目的就是取得离线扣款授权（ADR 0010）
          usage: "off_session",
          // 平台只绑卡与 NZ BECS Direct Debit；Stripe 里 NZ BECS 的类型
          // 是 nz_bank_account，不是 au_becs_debit（本 SDK 的 API 版本里
          // 限制付款方式的参数叫 allowed_payment_method_types）
          allowed_payment_method_types: ["card", "nz_bank_account"],
        });
      } catch (error) {
        // 同 createCustomer：幂等冲突归到端口的 GatewayIdempotencyConflictError
        // （#1366），其余错误原样抛。本调用没显式传幂等键，但 SDK 对每个
        // POST 自动加键、重试复用同一个键，仍可能遇到 409。
        if (isIdempotencyConflict(error)) {
          throw new GatewayIdempotencyConflictError();
        }
        throw error;
      }
      return toSetupIntentInfo(intent);
    },

    async getSetupIntent(id: string): Promise<SetupIntentInfo> {
      let setupIntent: Stripe.SetupIntent;
      try {
        setupIntent = await stripe.setupIntents.retrieve(id);
      } catch (error) {
        // resource_missing 是 Stripe 明确回答「没有这个 SetupIntent」
        // （#1317）：归到端口的 SetupIntentNotFoundError，调用方按「调用
        // 方给错了 id」处理。只认这一种——鉴权、限流、网络故障、别的
        // 参数错都原样抛，不然网关出故障会被报成 400。新错误的 message
        // 不带 id：Stripe 的原始文案带，会跟着路由层的日志走。
        if (
          error instanceof Stripe.errors.StripeInvalidRequestError &&
          error.code === "resource_missing"
        ) {
          throw new SetupIntentNotFoundError();
        }
        throw error;
      }
      return toSetupIntentInfo(setupIntent);
    },

    async getPaymentMethodSummary(
      paymentMethodId: string,
    ): Promise<PaymentMethodSummary> {
      return toPaymentMethodSummary(
        await stripe.paymentMethods.retrieve(paymentMethodId),
      );
    },

    async getPaymentMethodCustomerId(
      paymentMethodId: string,
    ): Promise<string | undefined> {
      // customer 未展开时是 id 串，展开时是对象，解绑后是 null（#1243）
      const { customer } =
        await stripe.paymentMethods.retrieve(paymentMethodId);
      if (customer === null || customer === undefined) {
        return undefined;
      }
      return typeof customer === "string" ? customer : customer.id;
    },

    async detachPaymentMethod(paymentMethodId: string): Promise<void> {
      await stripe.paymentMethods.detach(paymentMethodId);
    },
  };
}
