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
// 其余事件、metadata.jobId 或 PaymentIntent id 缺失 / 不是非空字符串的
// 事件（不是本平台创建的意图，创建时都写了 metadata.jobId，见
// stripe-gateway），一律 ignored：路由返回 200 且不碰任何数据。jobId 的
// 形状校验不在这一层重复做——confirmJobPayment / failJobPayment 对找不到
// 的 Job 本来就是 no-op（PG 适配器另过 isPlausibleId），同一种校验全仓
// 只有一份。
//
// 金额与币种（#1126）：succeeded / failed 事件另带 object.amount（最小
// 货币单位的非负整数）与 object.currency，缺失或类型不对时省略该字段。
// 它们只用于付款记录没有 intent 时的兜底关联（#523 决定 1 (c)）：离线
// 扣款时 intent id 存库失败、Job 留在 pendingPayment，webhook 只能按
// metadata.jobId 找到本单，再核对金额、币种；对不上不推进（#1125）。

import Stripe from "stripe";

/** 验签通过后路由要推进的动作（ignored = 返回 200 且什么都不做）。 */
export type StripeWebhookEvent =
  | { kind: "ignored" }
  | {
      kind: "succeeded" | "failed";
      jobId: string;
      paymentIntentId: string;
      /** 事件体里的扣款金额（最小货币单位）；缺失或不是非负整数时省略。 */
      amount?: number;
      /** 事件体里的币种码，原样带出；缺失或不是非空字符串时省略。 */
      currency?: string;
    };

const KIND_BY_EVENT_TYPE: ReadonlyMap<string, "succeeded" | "failed"> = new Map(
  [
    ["payment_intent.succeeded", "succeeded"],
    ["payment_intent.payment_failed", "failed"],
    ["payment_intent.canceled", "failed"],
  ],
);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

/**
 * 验签并把事件映射成路由要推进的动作。rawBody 必须是原始请求体（签名
 * 覆盖字节，先验签再解析，不能先 JSON.parse）；signature 是
 * stripe-signature 头的值，缺失传 null——SDK 对空串与缺头同样抛验签错
 * （parseEventDetails 里 encodedHeader == null || ''），路由不需要区分。
 * 只抛 StripeSignatureVerificationError（isStripeSignatureError 可判）。
 */
export function parseStripeEvent(
  rawBody: string,
  signature: string | null,
  secret: string,
): StripeWebhookEvent {
  const event = Stripe.webhooks.constructEvent(
    rawBody,
    signature ?? "",
    secret,
  );
  const kind = KIND_BY_EVENT_TYPE.get(event.type);
  if (kind === undefined) {
    return { kind: "ignored" };
  }
  // data.object 的形状随事件类型变化（联合类型），且事件体是不可信输入：
  // 收窄成 unknown 逐字段判型，不做类型断言。
  const object: unknown = event.data.object;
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
  // 金额与币种（#1126，#523 决定 1 (c)）：只在付款记录没有 intent 时
  // 供 Core 按 metadata.jobId 兜底关联，不是推进的依据。缺失或类型不
  // 对时只省略该字段、不判 ignored——判成 ignored 会让带 intent 的正常
  // 付款事件被丢掉（Stripe 收到 200 后不再重投）。币种原样带出、不归
  // 一化：Core 只认小写 nzd，其余一律判不符。
  const amount: unknown = object.amount;
  const currency: unknown = object.currency;
  return {
    kind,
    jobId,
    paymentIntentId: object.id,
    ...(typeof amount === "number" &&
    Number.isSafeInteger(amount) &&
    amount >= 0
      ? { amount }
      : {}),
    ...(isNonEmptyString(currency) ? { currency } : {}),
  };
}

/** 是否 Stripe 验签失败——路由只把这一种错误转成 400，其余照常 500 让 Stripe 重试。 */
export function isStripeSignatureError(error: unknown): boolean {
  return error instanceof Stripe.errors.StripeSignatureVerificationError;
}
