// FakePaymentGateway 的 Top-up 幂等语义（#1987）：与 Stripe 的幂等键
// 对齐——同一个 topUpId 同参数重放返回同一个意图，换了金额按「同键不同
// 参数」抛端口的 GatewayIdempotencyConflictError，调用方与真实网关用同
// 一种方式分辨冲突。去掉这一归类，第二条要红。

import { describe, expect, it } from "vitest";

import { GatewayIdempotencyConflictError } from "../ports";
import { FakePaymentGateway } from "./payments";

describe("FakePaymentGateway.createTopUpPaymentIntent", () => {
  const input = {
    jobId: "job-2037",
    topUpId: "topup-2037",
    amount: 1_200,
  };

  it("同一个 topUpId 同金额再调：返回同一个 intent", async () => {
    const gateway = new FakePaymentGateway();

    const first = await gateway.createTopUpPaymentIntent(input);
    const second = await gateway.createTopUpPaymentIntent(input);

    expect(second).toEqual(first);
    expect(gateway.paymentIntents).toHaveLength(1);
  });

  it("同一个 topUpId 不同金额再调：抛 GatewayIdempotencyConflictError", async () => {
    const gateway = new FakePaymentGateway();
    await gateway.createTopUpPaymentIntent(input);

    const error: unknown = await gateway
      .createTopUpPaymentIntent({ ...input, amount: 3_456 })
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(GatewayIdempotencyConflictError);
    expect((error as Error).message).toBe(
      "payments gateway: idempotency conflict",
    );
    // 冲突的这次调用没有留下新的意图
    expect(gateway.paymentIntents).toHaveLength(1);
  });
});
