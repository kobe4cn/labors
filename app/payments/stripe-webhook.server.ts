// Stripe webhook 的验签与事件解析（#860，真实收款 5d/11）：POST
// /payments/stripe/webhook 的核心逻辑。验签用 SDK 静态的
// Stripe.webhooks.constructEvent——不需要 API key、不需要 new Stripe
// （stripe.core.d.ts 的 static webhooks），默认 tolerance 300 秒。
// 缺签名头、头格式错、签名不符、时间戳过期、请求体为空，SDK 一律抛
// StripeSignatureVerificationError，由路由统一转成 400；这里不吞错，
// 也不把别的错误伪装成验签失败。
//
// 事件只认三类：payment_intent.succeeded → succeeded；
// payment_intent.payment_failed / payment_intent.canceled → failed
// （对 Job 的效果相同：转 paymentFailed、不记账，#517）。其余事件、
// metadata.jobId 或 PaymentIntent id 缺失 / 不是非空字符串的事件（不是
// 本平台创建的意图，创建时都写了 metadata.jobId，见 stripe-gateway），
// 一律 ignored：路由返回 200 且不碰任何数据。jobId 的形状校验不在这一层
// 重复做——confirmJobPayment / failJobPayment 对找不到的 Job 本来就是
// no-op（PG 适配器另过 isPlausibleId），同一种校验全仓只有一份。

import Stripe from "stripe";

/** 验签通过后路由要推进的动作（ignored = 返回 200 且什么都不做）。 */
export type StripeWebhookEvent =
  | { kind: "ignored" }
  | { kind: "succeeded" | "failed"; jobId: string; paymentIntentId: string };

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
  return { kind, jobId, paymentIntentId: object.id };
}

/** 是否 Stripe 验签失败——路由只把这一种错误转成 400，其余照常 500 让 Stripe 重试。 */
export function isStripeSignatureError(error: unknown): boolean {
  return error instanceof Stripe.errors.StripeSignatureVerificationError;
}
