// parseStripeEvent 的单元测试（#860）：签名用 SDK 的
// Stripe.webhooks.generateTestHeaderString 造，不需要 Stripe 密钥
// （CI 只用 Fake，不配 STRIPE_*）。事件体手写最小结构——constructEvent
// 验签通过后不校验结构，字段由 parseStripeEvent 自己判型。
import { describe, expect, it } from "vitest";
import Stripe from "stripe";

import {
  isStripeSignatureError,
  parseStripeEvent,
} from "./stripe-webhook.server";
import { nonStrings } from "../test/malicious-inputs";

const SECRET = "whsec_单元测试";

/** 造一份已签名的事件：签名对当前时间生效（默认 tolerance 300 秒）。 */
function signedEvent(
  event: Record<string, unknown>,
  secret: string = SECRET,
  timestampSeconds: number = Math.floor(Date.now() / 1000),
): { body: string; signature: string } {
  const body = JSON.stringify(event);
  return {
    body,
    signature: Stripe.webhooks.generateTestHeaderString({
      payload: body,
      secret,
      timestamp: timestampSeconds,
    }),
  };
}

/** 一个 PaymentIntent 事件体（metadata / id / customer 可覆盖成缺失形态）。 */
function intentEvent(
  type: string,
  overrides: { metadata?: unknown; id?: unknown; customer?: unknown } = {},
): Record<string, unknown> {
  const object: Record<string, unknown> = {
    id: "id" in overrides ? overrides.id : "pi_860",
    metadata:
      "metadata" in overrides ? overrides.metadata : { jobId: "job-860" },
  };
  // undefined 会被 JSON.stringify 丢掉，正好是「customer 缺失」的形态。
  if ("customer" in overrides) {
    object.customer = overrides.customer;
  }
  return {
    id: "evt_860",
    type,
    data: { object },
  };
}

describe("parseStripeEvent：事件类型映射", () => {
  it("payment_intent.succeeded → succeeded，带 metadata.jobId 与 PaymentIntent id", () => {
    const { body, signature } = signedEvent(intentEvent("payment_intent.succeeded"));
    expect(parseStripeEvent(body, signature, SECRET)).toEqual({
      kind: "succeeded",
      jobId: "job-860",
      paymentIntentId: "pi_860",
    });
  });

  it.each(["payment_intent.payment_failed", "payment_intent.canceled"])(
    "%s 带 customer → failed（离线 off_session 扣款，ADR 0010）",
    (type) => {
      const { body, signature } = signedEvent(
        intentEvent(type, { customer: "cus_x" }),
      );
      expect(parseStripeEvent(body, signature, SECRET)).toEqual({
        kind: "failed",
        jobId: "job-860",
        paymentIntentId: "pi_860",
      });
    },
  );

  it.each([
    "charge.succeeded",
    "payment_intent.created",
    "payment_intent.processing",
    "invoice.paid",
    "不是已知事件类型",
  ])("%s → ignored（返回 200 且不碰数据）", (type) => {
    const { body, signature } = signedEvent(intentEvent(type));
    expect(parseStripeEvent(body, signature, SECRET)).toEqual({ kind: "ignored" });
  });
});

describe("parseStripeEvent：payment_failed 按有无 customer 区分在线 / 离线（#1227）", () => {
  it.each([undefined, null, "", { id: "cus_x" }, 42])(
    "payment_intent.payment_failed 不带 customer 字符串 id（%p，在线付款页）→ ignored：单次被拒不判失败，交给待付款超时对账（#1033）",
    (customer) => {
      const { body, signature } = signedEvent(
        intentEvent("payment_intent.payment_failed", { customer }),
      );
      expect(parseStripeEvent(body, signature, SECRET)).toEqual({
        kind: "ignored",
      });
    },
  );

  it("payment_intent.payment_failed 带 customer → failed（离线扣款页面上没人重试，立刻失败）", () => {
    const { body, signature } = signedEvent(
      intentEvent("payment_intent.payment_failed", { customer: "cus_x" }),
    );
    expect(parseStripeEvent(body, signature, SECRET)).toEqual({
      kind: "failed",
      jobId: "job-860",
      paymentIntentId: "pi_860",
    });
  });

  it.each([undefined, "cus_x"])(
    "payment_intent.canceled customer 是 %p → failed（intent 已取消，等不到成功，不区分在线 / 离线）",
    (customer) => {
      const overrides =
        customer === undefined ? {} : { customer };
      const { body, signature } = signedEvent(
        intentEvent("payment_intent.canceled", overrides),
      );
      expect(parseStripeEvent(body, signature, SECRET)).toEqual({
        kind: "failed",
        jobId: "job-860",
        paymentIntentId: "pi_860",
      });
    },
  );
});

describe("parseStripeEvent：metadata.jobId 与 PaymentIntent id 的判型", () => {
  it("没有 metadata 键、metadata 是 null、jobId 是空串 → ignored", () => {
    for (const metadata of [undefined, null, { jobId: "" }, {}]) {
      const { body, signature } = signedEvent(
        intentEvent("payment_intent.succeeded", { metadata }),
      );
      expect(parseStripeEvent(body, signature, SECRET)).toEqual({
        kind: "ignored",
      });
    }
  });

  it.each(nonStrings)("jobId 是非字符串（%s）→ ignored", ({ value }) => {
    const { body, signature } = signedEvent(
      intentEvent("payment_intent.succeeded", { metadata: { jobId: value } }),
    );
    expect(parseStripeEvent(body, signature, SECRET)).toEqual({ kind: "ignored" });
  });

  it.each([undefined, null, ""])("PaymentIntent id 是 %p → ignored", (id) => {
    const { body, signature } = signedEvent(
      intentEvent("payment_intent.succeeded", { id }),
    );
    expect(parseStripeEvent(body, signature, SECRET)).toEqual({ kind: "ignored" });
  });
});

/** 捕获 run 抛出的错误（不抛就返回 undefined），供 isStripeSignatureError 断言。 */
function thrownBy(run: () => unknown): unknown {
  try {
    run();
  } catch (error) {
    return error;
  }
  return undefined;
}

describe("parseStripeEvent：验签失败", () => {
  it("用别的 secret 造的签名 → 抛 StripeSignatureVerificationError", () => {
    const { body, signature } = signedEvent(
      intentEvent("payment_intent.succeeded"),
      "whsec_别人的密钥",
    );
    expect(() => parseStripeEvent(body, signature, SECRET)).toThrow(
      Stripe.errors.StripeSignatureVerificationError,
    );
  });

  it("缺 stripe-signature 头（null）→ 抛验签错，isStripeSignatureError 认得它", () => {
    const { body } = signedEvent(intentEvent("payment_intent.succeeded"));
    expect(() => parseStripeEvent(body, null, SECRET)).toThrow(
      Stripe.errors.StripeSignatureVerificationError,
    );
    expect(
      isStripeSignatureError(thrownBy(() => parseStripeEvent(body, null, SECRET))),
    ).toBe(true);
  });

  it("头格式不是 t=…,v1=… → 抛验签错", () => {
    const { body } = signedEvent(intentEvent("payment_intent.succeeded"));
    expect(() => parseStripeEvent(body, "garbage", SECRET)).toThrow(
      Stripe.errors.StripeSignatureVerificationError,
    );
  });

  it("时间戳过期（now 往前推 301 秒以上，默认 tolerance 300 秒）→ 抛验签错", () => {
    const { body, signature } = signedEvent(
      intentEvent("payment_intent.succeeded"),
      SECRET,
      Math.floor(Date.now() / 1000) - 301,
    );
    expect(() => parseStripeEvent(body, signature, SECRET)).toThrow(
      Stripe.errors.StripeSignatureVerificationError,
    );
  });

  it("空请求体 → 抛验签错", () => {
    const { signature } = signedEvent(intentEvent("payment_intent.succeeded"));
    expect(() => parseStripeEvent("", signature, SECRET)).toThrow(
      Stripe.errors.StripeSignatureVerificationError,
    );
  });

  it("isStripeSignatureError：普通 Error 不是验签错", () => {
    expect(isStripeSignatureError(new Error("别的错误"))).toBe(false);
  });
});
