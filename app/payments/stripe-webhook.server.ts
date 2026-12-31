// Stripe webhook 的验签与事件解析（#860，真实收款 5d/11）：POST
// /payments/stripe/webhook 的核心逻辑。验签用 SDK 静态的
// Stripe.webhooks.constructEvent——不需要 API key、不需要 new Stripe
// （stripe.core.d.ts 的 static webhooks），默认 tolerance 300 秒。
// 缺签名头、头格式错、签名不符、时间戳过期、请求体为空，SDK 一律抛
// StripeSignatureVerificationError，由路由统一转成 400；这里不吞错，
// 也不把别的错误伪装成验签失败。
//
// 事件映射（#1227）：payment_intent.succeeded → succeeded；
// payment_intent.payment_failed / payment_intent.canceled → failed
// （转 paymentFailed、不记账，#517），但 payment_failed 只在 intent 带
// customer 时才算失败——带 customer 的是 Organization 的离线 off_session
// 扣款（ADR 0010），页面上没有人能重试，要立刻失败并通知；不带
// customer 的是在线付款页（PaymentIntent 创建时不带 customer，见
// stripe-gateway）的单次被拒：余额不足、卡被拒这类，发单方在付款页换卡
// 重试即可，Job 保持 pendingPayment，ignored 处理——判成失败会既发失败
// 通知、又让付款页消失，且 Stripe 那边 intent 没取消、旧标签页付成功后
// 状态来回跳。一直没付成功的单由待付款超时对账（#1033）转 paymentFailed。
// canceled 不论有没有 customer 都算 failed：intent 已取消，等不到成功。
//
// failed 事件另带 intentStatus（#3558）：路由按它经对账共用的
// failureReasonForSettledIntent 取原因码写进 job_payments.failure_reason。
// 只按事件类型推导——payment_failed 推导为 requires_payment_method
// （失败后意图回到初始态）、canceled 推导为 canceled；不读事件体里的
// object.status（事件体不可信，状态以事件类型为准），也不解析、不存
// declineCode 或网关原始消息（ADR 0010：只存机器码）。
// 其余事件、metadata.jobId 或 PaymentIntent id 缺失 / 不是非空字符串的
// 事件（不是本平台创建的意图，创建时都写了 metadata.jobId，见
// stripe-gateway），一律 ignored：路由返回 200 且不碰任何数据。jobId 的
// 形状校验不在这一层重复做——confirmJobPayment / failJobPayment 对找不到
// 的 Job 本来就是 no-op（PG 适配器另过 isPlausibleId），同一种校验全仓
// 只有一份。
//
// 金额与币种（#1126）：succeeded / failed 事件另带金额（最小货币单位的
// 非负整数）与 object.currency，缺失或类型不对时省略该字段。它们用于
// 付款记录没有 intent 时的兜底关联（#523 决定 1 (c)）：离线扣款时
// intent id 存库失败、Job 留在 pendingPayment，webhook 只能按
// metadata.jobId 找到本单，再核对金额、币种和 Stripe Customer（#1400）；
// 对不上不推进（#1125）。succeeded 且付款记录上 intent 一致时也按它们
// 核对金额币种（SYS-041）：金额少 1 分或币种不同的事件不确认、不记账，
// 与 intent 不一致同一处理（告警后回 200 不重试）。金额 succeeded 读
// object.amount_received、
// failed（payment_failed / canceled）读 object.amount：自动扣款时两者
// 相等，以后改手动 capture 时 amount 是授权额、amount_received 才是
// 实收；失败事件的 amount_received 通常是 0。
//
// Top-up（#1986）：metadata 带 topUpId 的意图是 Top-up 的补付（ADR
// 0018），路由按它分派到 Top-up 的推进（#1987），所以解析结果带出
// 可选的 topUpId——metadata 里是非空字符串才带，否则不带（jobId 缺失
// 时 ignored 的现有规则不变：Top-up 的意图创建时也写了 metadata.jobId）。
//
// 退款事件（#2130，#1996 人的决定）：refund.created / refund.updated /
// refund.failed → refund，交给 core 的 recordGatewayRefundEvent 落
// gateway_refund_events。退款对象上没有 metadata.jobId（已退口径按
// PaymentIntent 汇总），上面「缺 jobId 就 ignored」不适用；metadata 带
// 非空字符串 ledgerEntryId 的是退款派发规则发出的（stripe-gateway 的
// refund 写进去），其余按平台外。逐字段判型，任一不合格整条 ignored
// （不写库、回 200）：退款号要 re_ 开头、payment_intent 要 pi_ 开头
// （Stripe 展开成对象时不认，只认字符串）、两者之后只能是字母数字、
// _ 和 -，且有长度上限——它们会落库、进告警行；amount 是正的安全整数；
// status 在 GatewayRefundStatus 里；event.created（秒）是正的安全整数，
// 作为事件时间 at——同一退款号的乱序守卫按它比先后（Stripe 不保证投递
// 顺序），不用收到的时刻。

import Stripe from "stripe";

import type { Cents } from "../core/money";
import type { GatewayRefundStatus } from "../core/ports";
import { isGatewayRefundStatus } from "./stripe-gateway.server";

/** PaymentIntent 事件（succeeded / failed）共同带出的字段。 */
interface PaymentIntentEventFields {
  jobId: string;
  paymentIntentId: string;
  /**
   * 事件体里的金额（最小货币单位）：succeeded 是实收 amount_received，
   * failed 是 amount；缺失或不是非负整数时省略，不回落到另一个。
   */
  amount?: number;
  /** 事件体里的币种码，原样带出；缺失或不是非空字符串时省略。 */
  currency?: string;
  /**
   * 事件体里 PaymentIntent 的 Stripe Customer id，原样带出；缺失或
   * 不是非空字符串时省略。只在兜底关联时供 Core 核对（#1400）。
   */
  customer?: string;
  /**
   * metadata 里的 Top-up id（#1986）：带它是 Top-up 的补付，路由按
   * 它分派到 Top-up 的推进（#1987）；缺失或不是非空字符串时省略
   * （那就是首次付款的意图）。
   */
  topUpId?: string;
}

/** 验签通过后路由要推进的动作（ignored = 返回 200 且什么都不做）。 */
export type StripeWebhookEvent =
  | { kind: "ignored" }
  | ({ kind: "succeeded" } & PaymentIntentEventFields)
  | {
      /**
       * 意图在失败终态上的状态（#3558）：只按事件类型推导，路由按它经
       * failureReasonForSettledIntent 取原因码。
       */
      kind: "failed";
      intentStatus: "requires_payment_method" | "canceled";
    } & PaymentIntentEventFields
  | {
      kind: "refund";
      /** Stripe 退款号（re_…）。 */
      refundId: string;
      paymentIntentId: string;
      amount: Cents;
      status: GatewayRefundStatus;
      /** 退款 metadata 里的账本分录 id：带它是退款派发规则发出的退款。 */
      ledgerEntryId?: string;
      /** 事件时间：Stripe 事件的 created。 */
      at: Date;
    };

const REFUND_EVENT_TYPES: ReadonlySet<string> = new Set([
  "refund.created",
  "refund.updated",
  "refund.failed",
]);

/** Stripe 对象 id 的形状：前缀之后只允许字母数字、_ 和 -，有长度上限。 */
const MAX_STRIPE_ID_LENGTH = 255;
const STRIPE_ID_BODY = /^[A-Za-z0-9_-]+$/;

function isStripeId(value: unknown, prefix: string): value is string {
  return (
    typeof value === "string" &&
    value.length > prefix.length &&
    value.length <= MAX_STRIPE_ID_LENGTH &&
    value.startsWith(prefix) &&
    STRIPE_ID_BODY.test(value.slice(prefix.length))
  );
}

function isPositiveSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function parseRefundEvent(
  object: unknown,
  createdSeconds: unknown,
): StripeWebhookEvent {
  if (!isRecord(object) || !isPositiveSafeInteger(createdSeconds)) {
    return { kind: "ignored" };
  }
  const { id, payment_intent: paymentIntent, amount, status } = object;
  if (
    !isStripeId(id, "re_") ||
    !isStripeId(paymentIntent, "pi_") ||
    !isPositiveSafeInteger(amount) ||
    !isGatewayRefundStatus(status)
  ) {
    return { kind: "ignored" };
  }
  const metadata: unknown = object.metadata;
  const ledgerEntryId: unknown = isRecord(metadata)
    ? metadata.ledgerEntryId
    : undefined;
  return {
    kind: "refund",
    refundId: id,
    paymentIntentId: paymentIntent,
    amount,
    status,
    ...(isNonEmptyString(ledgerEntryId) ? { ledgerEntryId } : {}),
    at: new Date(createdSeconds * 1000),
  };
}

// 事件类型 → 路由动作：failed 事件另带 intentStatus（#3558），只按
// 事件类型推导，不读事件体里的 object.status（不可信，见头注释）。
const KIND_BY_EVENT_TYPE: ReadonlyMap<
  string,
  | { kind: "succeeded" }
  | { kind: "failed"; intentStatus: "requires_payment_method" | "canceled" }
> = new Map([
  ["payment_intent.succeeded", { kind: "succeeded" }],
  [
    "payment_intent.payment_failed",
    { kind: "failed", intentStatus: "requires_payment_method" },
  ],
  ["payment_intent.canceled", { kind: "failed", intentStatus: "canceled" }],
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

/**
 * 签名合法但事件体不是本平台能处理的 Stripe 事件：体不是 JSON、事件壳
 * 不被 SDK 认识、event 本身不是对象（null、数组、数字等）、event.data
 * 不是对象。这不是验签失败，也不是本服务或数据库的问题——路由转成
 * 400 并打 ops-alert，让 Stripe 停止重投，不再冒成 500 触发重试风暴
 * （#3304，RFD-002）。
 */
export class StripeWebhookMalformedError extends Error {
  constructor(cause: unknown) {
    super("Stripe webhook payload is not a processable event");
    this.name = "StripeWebhookMalformedError";
    this.cause = cause;
  }
}

export function isStripeWebhookMalformed(error: unknown): boolean {
  return error instanceof StripeWebhookMalformedError;
}

/**
 * 验签并把事件映射成路由要推进的动作。rawBody 必须是原始请求体（签名
 * 覆盖字节，先验签再解析，不能先 JSON.parse）；signature 是
 * stripe-signature 头的值，缺失传 null——SDK 对空串与缺头同样抛验签错
 * （parseEventDetails 里 encodedHeader == null || ''），路由不需要区分。
 * 抛 StripeSignatureVerificationError（isStripeSignatureError 可判）或
 * StripeWebhookMalformedError（isStripeWebhookMalformed 可判），不抛别的。
 */
export function parseStripeEvent(
  rawBody: string,
  signature: string | null,
  secret: string,
): StripeWebhookEvent {
  let event: Stripe.Event;
  try {
    event = Stripe.webhooks.constructEvent(
      rawBody,
      signature ?? "",
      secret,
    );
  } catch (error) {
    // 验签失败原样抛（路由按它回 400）；其余都是「签名合法但解析不出
    // 事件」——JSON 解析失败的 SyntaxError、事件壳不被 SDK 认识的
    // Error（constructEventWithoutVerification 只认 Stripe / EventBridge /
    // Event Grid 三种壳），包成结构错误。
    if (isStripeSignatureError(error)) {
      throw error;
    }
    throw new StripeWebhookMalformedError(error);
  }
  // event 按类型是 Stripe.Event，但体是不可信输入（验签只保证没被篡改、
  // 不保证结构）：JSON null 过 SDK 构造后原样返回，下面的 event.data 会
  // TypeError 冒成 500；数组、数字靠 .data 恰好是 undefined 碰巧不炸，
  // 不该靠巧合。先收窄成 unknown 判型，非对象一律抛结构错误（#3375）。
  const raw: unknown = event;
  if (!isRecord(raw) || Array.isArray(raw)) {
    throw new StripeWebhookMalformedError(raw);
  }
  // event.data 按类型是 { object }，同样不可信：缺失或不是对象时视为
  // 「缺 data.object」（SYS-039 拍板口径：是事件壳但缺 type 或
  // data.object 按 ignored 回 200，包括空对象 {} 与 data 是 "x" 这类
  // 非对象；isRecord 对数组也返回 true，data: [] 同样落到下面 object
  // 缺失的 ignored）——不是本平台会发出的形状，但跟事件壳缺 data 一样
  // 没有可推进的内容，回 200 让 Stripe 停止重投即可；体本身不是 JSON、
  // 或整个体不是对象（[]、"x"、null、42）仍然抛结构错误回 400。
  const eventData: unknown = event.data;
  if (!isRecord(eventData)) {
    return { kind: "ignored" };
  }
  if (REFUND_EVENT_TYPES.has(event.type)) {
    // 同下：data.object 与 created 都是不可信输入，收窄成 unknown 判型
    const created: unknown = event.created;
    return parseRefundEvent(eventData.object, created);
  }
  const action = KIND_BY_EVENT_TYPE.get(event.type);
  if (action === undefined) {
    return { kind: "ignored" };
  }
  // data.object 的形状随事件类型变化（联合类型），且事件体是不可信输入：
  // 收窄成 unknown 逐字段判型，不做类型断言。
  const object: unknown = eventData.object;
  if (!isRecord(object)) {
    return { kind: "ignored" };
  }
  const metadata: unknown = object.metadata;
  const jobId = isRecord(metadata) ? metadata.jobId : undefined;
  if (
    !isNonEmptyString(jobId) ||
    !isNonEmptyString(object.id)
  ) {
    return { kind: "ignored" };
  }
  // 在线付款单次被拒不判失败（#1227）：在线 / 离线只看事件体里的
  // customer——事件体是不可信输入，只有非空字符串算离线（在线 intent
  // 创建时不带 customer；展开后的对象本平台不会出现，按在线忽略，仍有
  // 超时对账兜底）。
  if (
    event.type === "payment_intent.payment_failed" &&
    !isNonEmptyString(object.customer)
  ) {
    return { kind: "ignored" };
  }
  // 金额与币种（#1126，#523 决定 1 (c)）：在付款记录没有 intent 时供
  // Core 按 metadata.jobId 兜底关联；intent 一致的 succeeded 也由 Core
  // 按它们核对金额币种（SYS-041），对不上时只告警、不推进。缺失或类型不
  // 对时只省略该字段、不判 ignored——判成 ignored 会让带 intent 的正常
  // 付款事件被丢掉（Stripe 收到 200 后不再重投）。币种原样带出、不归
  // 一化：Core 只认小写 nzd，其余一律判不符。金额读哪个字段见头注释
  // （#1400）：amount_received 缺失或类型不对时不回落到 amount——那会
  // 把授权额当实收拿去核对。
  const amount: unknown =
    action.kind === "succeeded" ? object.amount_received : object.amount;
  const currency: unknown = object.currency;
  // Stripe Customer（#1400，#1340 验收后续）：兜底关联时 Core 要拿它与
  // 付款记录上的 Customer id 核对。判型同上面区分在线 / 离线的那一处：
  // 只有非空字符串才算有，其余省略、不判 ignored（带 intent 的正常付款
  // 事件不靠它）。
  const customer: unknown = object.customer;
  // Top-up 的分派键（#1986）：metadata 里是非空字符串才带出。事件体是
  // 不可信输入，判型同上——缺失或类型不对只省略字段、不判 ignored
  const topUpId: unknown = isRecord(metadata) ? metadata.topUpId : undefined;
  const fields = {
    jobId,
    paymentIntentId: object.id,
    ...(typeof amount === "number" &&
    Number.isSafeInteger(amount) &&
    amount >= 0
      ? { amount }
      : {}),
    ...(isNonEmptyString(currency) ? { currency } : {}),
    ...(isNonEmptyString(customer) ? { customer } : {}),
    ...(isNonEmptyString(topUpId) ? { topUpId } : {}),
  };
  // intentStatus 只按事件类型推导（见 KIND_BY_EVENT_TYPE 与头注释），
  // 事件体里的 object.status 不参与。
  return action.kind === "failed"
    ? { kind: "failed", intentStatus: action.intentStatus, ...fields }
    : { kind: "succeeded", ...fields };
}

/** 是否 Stripe 验签失败——路由只把这一种错误转成 400，其余照常 500 让 Stripe 重试。 */
export function isStripeSignatureError(error: unknown): boolean {
  return error instanceof Stripe.errors.StripeSignatureVerificationError;
}
