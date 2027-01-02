// FakePaymentGateway 的 Top-up 幂等语义（#1987）：与 Stripe 的幂等键
// 对齐——同一个 topUpId 同参数重放返回同一个意图，换了金额或换了 jobId
//（#2127）按「同键不同参数」抛端口的 GatewayIdempotencyConflictError，
// 调用方与真实网关用同一种方式分辨冲突。去掉这一归类，后两条要红。

import { describe, expect, it } from "vitest";

import {
  GatewayIdempotencyConflictError,
  RefundAlreadyCompletedError,
  RefundBalanceInsufficientError,
  RefundRejectedError,
} from "../ports";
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

// #3776：Stripe 在 API 开始执行后缓存结果，400 错误也算——同一个幂等键
// 重放拿到同一个错误。余额不足（balance_insufficient）的退款靠它才测得
// 出「同一个键重试，充值后也恢复不了」；去掉这份缓存，下面第一条要红。
describe("FakePaymentGateway 按幂等键缓存的网关拒绝（#3776）", () => {
  /** 一笔已付款的 Top-up 上的退款入参 */
  async function refundInput(gateway: FakePaymentGateway, key: string) {
    const intent = await gateway.createTopUpPaymentIntent({
      jobId: "job-3776",
      topUpId: "topup-3776",
      amount: 1_000,
    });
    await gateway.succeed(intent.id);
    return {
      paymentIntentId: intent.id,
      amount: 400,
      idempotencyKey: key,
      ledgerEntryId: "entry-3776",
    };
  }

  it.each([
    ["余额不足", new RefundBalanceInsufficientError("balance_insufficient")],
    ["拒绝", new RefundRejectedError("card_declined")],
    ["已全额退款", new RefundAlreadyCompletedError()],
  ])(
    "拒绝旋钮注入的%s：清掉旋钮后同一个键重放还是抛它，换了键才真正退款",
    async (_, error) => {
      const gateway = new FakePaymentGateway();
      const input = await refundInput(gateway, "entry-3776");

      gateway.rejectRefundsFor(input.paymentIntentId, error);
      await expect(gateway.refund(input)).rejects.toThrow(error);

      // 「充值」：旋钮清掉，网关不再拒绝。旧键上缓存的还是那次拒绝
      gateway.clearRefundRejections();
      await expect(gateway.refund(input)).rejects.toThrow(error);
      // 重放的这一次同样算一次被拒的调用
      expect(gateway.refundRejectionAttempts.get(input.paymentIntentId)).toBe(2);
      expect(gateway.refunds).toEqual([]);

      // 新键（派发规则追加 :b<n> 后的样子）才真正打到网关
      const renewed = await gateway.refund({ ...input, idempotencyKey: `${input.idempotencyKey}:b1` });
      expect(renewed.status).toBe("succeeded");
      expect(gateway.refunds.map((refund) => refund.idempotencyKey)).toEqual([
        `${input.idempotencyKey}:b1`,
      ]);
      expect(gateway.refundRejectionAttempts.get(input.paymentIntentId)).toBe(2);
    },
  );

  it("模拟网络错误的普通 Error 不缓存：清掉旋钮后同一个键照常退款成功", async () => {
    const gateway = new FakePaymentGateway();
    const input = await refundInput(gateway, "entry-3776-net");

    gateway.rejectRefundsFor(input.paymentIntentId, new Error("gateway timeout"));
    await expect(gateway.refund(input)).rejects.toThrow("gateway timeout");

    gateway.clearRefundRejections();
    expect((await gateway.refund(input)).status).toBe("succeeded");
    expect(gateway.refunds.map((refund) => refund.idempotencyKey)).toEqual([input.idempotencyKey]);
  });

  it("expireIdempotencyKeys 也清掉缓存的拒绝：Stripe 的缓存随幂等键一起过期", async () => {
    const gateway = new FakePaymentGateway();
    const input = await refundInput(gateway, "entry-3776-expire");
    const error = new RefundBalanceInsufficientError("balance_insufficient");

    gateway.rejectRefundsFor(input.paymentIntentId, error);
    await expect(gateway.refund(input)).rejects.toThrow(error);
    gateway.clearRefundRejections();
    gateway.expireIdempotencyKeys();

    expect((await gateway.refund(input)).status).toBe("succeeded");
    expect(gateway.refunds.map((refund) => refund.idempotencyKey)).toEqual([input.idempotencyKey]);
  });

  it("只作用一次的 failNextRefund 不缓存：请求整个没被网关受理，下一次同一个键照常成功", async () => {
    const gateway = new FakePaymentGateway();
    const input = await refundInput(gateway, "entry-3776-once");

    gateway.failNextRefund(new RefundBalanceInsufficientError("balance_insufficient"));
    await expect(gateway.refund(input)).rejects.toThrow(RefundBalanceInsufficientError);

    expect((await gateway.refund(input)).status).toBe("succeeded");
  });
});
