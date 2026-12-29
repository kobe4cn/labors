// #3414（#3341 第 1 部分）：withCreateIntentRetry 的退避重试。网关一律
// 用 FakePaymentGateway（dev / e2e 也走假网关，复现不了 429，只能靠单测）；
// sleep 注入空实现，测间隔只看收到的毫秒数，不真等。
import { describe, expect, it, vi } from "vitest";

import { FakePaymentGateway } from "./fakes/payments";
import { withCreateIntentRetry } from "./payment-retry";
import { GatewayRateLimitedError } from "./ports";
import type { CreatePaymentIntentInput } from "./ports";

/** 记录每一次到达底层网关的 createPaymentIntent 调用参数。 */
function recordCalls(gateway: FakePaymentGateway): {
  calls: CreatePaymentIntentInput[];
} {
  const calls: CreatePaymentIntentInput[] = [];
  const real = gateway.createPaymentIntent.bind(gateway);
  vi.spyOn(gateway, "createPaymentIntent").mockImplementation(
    async (input) => {
      calls.push(input);
      return real(input);
    },
  );
  return { calls };
}

describe("withCreateIntentRetry", () => {
  it("先失败 2 次后成功：返回意图，恰好调用 3 次且 jobId 每次相同，sleep 收到 [200, 400]", async () => {
    const gateway = new FakePaymentGateway();
    gateway.failNextPaymentIntents(2, new GatewayRateLimitedError());
    const { calls } = recordCalls(gateway);
    const sleeps: number[] = [];
    const wrapped = withCreateIntentRetry(gateway, {
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });

    const intent = await wrapped.createPaymentIntent({
      jobId: "job-3414",
      amount: 1_000,
    });

    expect(intent.jobId).toBe("job-3414");
    // 重试成功后网关上只有一条意图：失败的尝试没建出意图，成功的
    // 那次只建一次
    expect(gateway.paymentIntents).toHaveLength(1);
    expect(calls).toHaveLength(3);
    // 每次都原样转发同一个 input，幂等键（jobId）不变（ADR 0010）
    expect(calls.map((input) => input.jobId)).toEqual([
      "job-3414",
      "job-3414",
      "job-3414",
    ]);
    expect(sleeps).toEqual([200, 400]);
  });

  it("一直失败：恰好尝试 3 次后抛 GatewayRateLimitedError，最后一次的错误原样抛出", async () => {
    const gateway = new FakePaymentGateway();
    const rateLimited = new GatewayRateLimitedError();
    gateway.failNextPaymentIntents(10, rateLimited);
    const { calls } = recordCalls(gateway);
    const wrapped = withCreateIntentRetry(gateway, {
      sleep: async () => {},
    });

    await expect(
      wrapped.createPaymentIntent({ jobId: "job-3414", amount: 1_000 }),
    ).rejects.toBe(rateLimited);
    expect(gateway.paymentIntents).toEqual([]);
    expect(calls).toHaveLength(3);
  });

  it("普通 Error 不重试：只调用 1 次，不 sleep，原样抛出", async () => {
    const gateway = new FakePaymentGateway();
    gateway.failNextPaymentIntents(1);
    const { calls } = recordCalls(gateway);
    const sleeps: number[] = [];
    const wrapped = withCreateIntentRetry(gateway, {
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });

    await expect(
      wrapped.createPaymentIntent({ jobId: "job-3414", amount: 1_000 }),
    ).rejects.toThrow(/createPaymentIntent failed/);
    expect(calls).toHaveLength(1);
    expect(sleeps).toEqual([]);
  });

  it("首次就成功：只调用 1 次，不 sleep", async () => {
    const gateway = new FakePaymentGateway();
    const { calls } = recordCalls(gateway);
    const sleeps: number[] = [];
    const wrapped = withCreateIntentRetry(gateway, {
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });

    const intent = await wrapped.createPaymentIntent({
      jobId: "job-3414",
      amount: 1_000,
    });

    expect(intent.jobId).toBe("job-3414");
    expect(calls).toHaveLength(1);
    expect(sleeps).toEqual([]);
  });

  it("其余方法原样转发：getPaymentIntent 直达底层网关", async () => {
    const gateway = new FakePaymentGateway();
    const created = await gateway.createPaymentIntent({
      jobId: "job-3414",
      amount: 1_000,
    });
    const wrapped = withCreateIntentRetry(gateway, {
      sleep: async () => {},
    });

    await expect(wrapped.getPaymentIntent(created.id)).resolves.toMatchObject({
      id: created.id,
      jobId: "job-3414",
    });
  });
});
