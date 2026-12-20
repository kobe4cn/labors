import type { APIRequestContext } from "@playwright/test";
import Stripe from "stripe";

// 用和服务进程同一个 STRIPE_WEBHOOK_SECRET（e2e/run.ts 显式给的
// whsec_e2e）签一条 Stripe 事件，POST 到真实的 webhook 路由，返回状态码。
export async function postStripeWebhookEvent(
  request: APIRequestContext,
  event: { id: string; type: string; object: unknown; created?: number },
): Promise<number> {
  const secret = process.env.STRIPE_WEBHOOK_SECRET ?? "whsec_e2e";
  const payload = JSON.stringify({
    id: event.id,
    object: "event",
    type: event.type,
    ...(event.created === undefined ? {} : { created: event.created }),
    data: { object: event.object },
  });
  const response = await request.post("/payments/stripe/webhook", {
    headers: {
      "content-type": "application/json",
      "stripe-signature": Stripe.webhooks.generateTestHeaderString({
        payload,
        secret,
      }),
    },
    data: payload,
  });
  return response.status();
}
