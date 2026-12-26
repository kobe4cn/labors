// FakePaymentGateway 的 Top-up 幂等语义（#1987）：与 Stripe 的幂等键
// 对齐——同一个 topUpId 同参数重放返回同一个意图，换了金额或换了 jobId
//（#2127）按「同键不同参数」抛端口的 GatewayIdempotencyConflictError，
// 调用方与真实网关用同一种方式分辨冲突。去掉这一归类，后两条要红。

import { describe, expect, it } from "vitest";

import { GatewayIdempotencyConflictError } from "../ports";
import { FAKE_REFUND_CREATED_AT, FakePaymentGateway } from "./payments";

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

  // #2127：Stripe 的幂等键是 topup:<topUpId>，换 jobId 也是换参数，
  // 同样是幂等冲突，不能拿旧意图静默顶回
  it("同一个 topUpId 换了 jobId 再调：抛 GatewayIdempotencyConflictError", async () => {
    const gateway = new FakePaymentGateway();
    await gateway.createTopUpPaymentIntent(input);

    const error: unknown = await gateway
      .createTopUpPaymentIntent({ ...input, jobId: "job-2038" })
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(GatewayIdempotencyConflictError);
    // 冲突的这次调用没有留下新的意图，原意图的 jobId 不被改动
    expect(gateway.paymentIntents).toHaveLength(1);
    expect(gateway.paymentIntents[0]?.jobId).toBe(input.jobId);
  });
});

// #2129：退款后来失败（failRefund）时钱回到 PaymentIntent，refund() 的
// 超额检查不再算它——退款派发「失败回扣」的用例靠这条才能退出加回的余额
describe("FakePaymentGateway.failRefund", () => {
  async function paidIntent(gateway: FakePaymentGateway) {
    const intent = await gateway.createTopUpPaymentIntent({
      jobId: "job-2129",
      topUpId: "topup-2129",
      amount: 1_000,
    });
    await gateway.succeed(intent.id);
    return intent.id;
  }

  it("失败的退款不再占可退额度，getRefund 读回 failed", async () => {
    const gateway = new FakePaymentGateway();
    const paymentIntentId = await paidIntent(gateway);
    const first = await gateway.refund({
      paymentIntentId,
      amount: 800,
      idempotencyKey: "entry-1",
      ledgerEntryId: "entry-1",
    });
    const overRefund = {
      paymentIntentId,
      amount: 1_000,
      idempotencyKey: "entry-2",
      ledgerEntryId: "entry-2",
    };
    await expect(gateway.refund(overRefund)).rejects.toThrow(
      "refund exceeds paid amount: 1800 > 1000",
    );

    gateway.failRefund(first.reference);

    expect((await gateway.getRefund(first.reference))?.status).toBe("failed");
    // 旋钮没设时默认回 succeeded；createdAt 是固定值（#2945）
    await expect(gateway.refund(overRefund)).resolves.toEqual({
      reference: expect.any(String),
      status: "succeeded",
      createdAt: FAKE_REFUND_CREATED_AT,
    });
  });

  it("不是 refund() 发出的退款号抛错", async () => {
    const gateway = new FakePaymentGateway();
    const paymentIntentId = await paidIntent(gateway);
    await gateway.seedExternalRefund({
      id: "re_manual",
      paymentIntentId,
      amount: 100,
      status: "succeeded",
    });
    expect(() => gateway.failRefund("re_manual")).toThrow(
      "failRefund: refund re_manual was not issued by refund()",
    );
    expect(() => gateway.failRefund("refund-404")).toThrow(
      "failRefund: refund refund-404 was not issued by refund()",
    );
  });
});

// #2945：pending 旋钮与 settle——refund() 默认回 succeeded，nextRefundPending
// 让下一次回 pending（网关侧 refundsById 一致），settleRefund 把 pending
// 改回 succeeded（对应 #2947 的 webhook 确认）。派发侧回归靠它。
describe("FakePaymentGateway.nextRefundPending / settleRefund", () => {
  async function paidIntent(gateway: FakePaymentGateway) {
    const intent = await gateway.createTopUpPaymentIntent({
      jobId: "job-2945",
      topUpId: "topup-2945",
      amount: 1_000,
    });
    await gateway.succeed(intent.id);
    return intent.id;
  }

  it("nextRefundPending：下一次 refund() 回 pending 且 getRefund 读回 pending；只作用一次，下一笔回 succeeded", async () => {
    const gateway = new FakePaymentGateway();
    const paymentIntentId = await paidIntent(gateway);
    gateway.nextRefundPending();
    const input = {
      paymentIntentId,
      amount: 400,
      idempotencyKey: "entry-p1",
      ledgerEntryId: "entry-p1",
    };
    const pending = await gateway.refund(input);
    expect(pending).toEqual({
      reference: expect.any(String),
      status: "pending",
      createdAt: FAKE_REFUND_CREATED_AT,
    });
    expect((await gateway.getRefund(pending.reference))?.status).toBe(
      "pending",
    );

    const next = await gateway.refund({
      ...input,
      amount: 100,
      idempotencyKey: "entry-p2",
      ledgerEntryId: "entry-p2",
    });
    expect(next.status).toBe("succeeded");
  });

  it("settleRefund：pending 改回 succeeded；非 pending 或非 refund() 发出的退款号抛错", async () => {
    const gateway = new FakePaymentGateway();
    const paymentIntentId = await paidIntent(gateway);
    gateway.nextRefundPending();
    const refund = await gateway.refund({
      paymentIntentId,
      amount: 400,
      idempotencyKey: "entry-s1",
      ledgerEntryId: "entry-s1",
    });

    gateway.settleRefund(refund.reference);
    expect((await gateway.getRefund(refund.reference))?.status).toBe(
      "succeeded",
    );

    expect(() => gateway.settleRefund(refund.reference)).toThrow(
      `settleRefund: refund ${refund.reference} is succeeded, only pending refunds can be settled`,
    );
    expect(() => gateway.settleRefund("refund-404")).toThrow(
      "settleRefund: refund refund-404 was not issued by refund()",
    );
  });
});

// #2345：幂等键过期旋钮——过期前同键重放拿回旧退款号；过期后同键新开
// 一笔、拿到新退款号。重新派发回归（refund-dispatch.test.ts）靠它。
describe("FakePaymentGateway.expireIdempotencyKeys", () => {
  it("过期前同键重放返回旧退款号；过期后同键新开一笔退款、退款号不同", async () => {
    const gateway = new FakePaymentGateway();
    const intent = await gateway.createTopUpPaymentIntent({
      jobId: "job-2345",
      topUpId: "topup-2345",
      amount: 1_000,
    });
    await gateway.succeed(intent.id);
    const input = {
      paymentIntentId: intent.id,
      amount: 400,
      idempotencyKey: "entry-2345",
      ledgerEntryId: "entry-2345",
    };
    const first = await gateway.refund(input);
    expect(await gateway.refund(input)).toEqual(first);
    expect(gateway.refunds).toHaveLength(1);

    gateway.expireIdempotencyKeys();
    const renewed = await gateway.refund(input);

    expect(renewed.reference).not.toBe(first.reference);
    expect(gateway.refunds.map((refund) => refund.reference)).toEqual([
      first.reference,
      renewed.reference,
    ]);
    // 新开的那笔之后照常幂等
    expect(await gateway.refund(input)).toEqual(renewed);
  });
});
