// refundDispatchRule 的退款派发行为（#862）：退给 Requester 的账本分录
// 逐条原路退回该 Job 的 PaymentIntent，幂等键是分录 id。规则经
// createMarketplace 的 dueRules 注入，与 jobExpiryRule 同一轮执行，测试
// 用 FakeClock 推进后调 advanceToNow 验证（结构同 job-expiry.test.ts）。
// 生产 dueRules 的接入是后续子票，本文件只验证规则本身。
import { describe, expect, it, vi } from "vitest";

import {
  FakeClock,
  FakeNotifier,
  FakePaymentGateway,
  FakeSmsSender,
  InMemoryPhotoStore,
  InMemoryRepository,
} from "./fakes";
import { withInstantPayment } from "./fakes/instant-payment";
import { jobExpiryRule } from "./job-expiry";
import type { PublishJobInput } from "./marketplace";
import { createMarketplace } from "./marketplace";
import { refundDispatchRule } from "./refund-dispatch";

const NOW = new Date("2026-12-08T08:00:00.000Z");
const START = new Date("2026-12-09T08:00:00.000Z");

async function setup() {
  const clock = new FakeClock(NOW);
  const repo = new InMemoryRepository();
  const payments = new FakePaymentGateway();
  const marketplace = withInstantPayment(createMarketplace({
    clock,
    repo,
    payments,
    notifier: new FakeNotifier(),
    photos: new InMemoryPhotoStore(),
    sms: new FakeSmsSender(),
    dueRules: [jobExpiryRule({ repo }), refundDispatchRule({ repo, payments })],
  }));
  return { clock, repo, payments, marketplace };
}

function publishInput(requesterId: string): PublishJobInput {
  return {
    requesterId,
    title: "Move a fridge",
    description: { text: "Fridge move", lang: "en" },
    // plumbing 预置费率 5% + $0.30：10000 的 Service Fee = 530
    price: 10_000,
    categoryId: "plumbing",
    timeWindow: {
      start: START,
      end: new Date("2026-12-09T12:00:00.000Z"),
    },
  };
}

/**
 * 发布并把 Fake 意图推进到 succeeded：withInstantPayment 只落账转
 * open，不会把 Fake 意图改成 succeeded，不先 succeed 的话 refund 会
 * 抛错。
 */
async function publishPaid(
  marketplace: ReturnType<typeof createMarketplace>,
  payments: FakePaymentGateway,
  requesterId: string,
) {
  const job = await marketplace.publishJob(publishInput(requesterId));
  const intent = payments.paymentIntents.find((item) => item.jobId === job.id);
  if (intent === undefined) {
    throw new Error(`payment intent for job ${job.id} not found`);
  }
  await payments.succeed(intent.id);
  return { job, intentId: intent.id };
}

/**
 * 日志行去掉按设计要写的分录 id、job id 之后的文案。id 是随机 UUID，
 * 可能碰巧带和金额相同的数字串，断言「日志不含金额」之前先去掉。
 */
function withoutIds(logged: string, ...ids: string[]): string {
  return ids.reduce((text, id) => text.replaceAll(id, ""), logged);
}

describe("refundDispatchRule（advanceToNow 注入 dueRules）", () => {
  it("取消产生的退款分录（含 Service Fee）在 advance 后原路退回 PaymentIntent，金额等于分录金额；连推两次不重复退款", async () => {
    const { clock, repo, payments, marketplace } = await setup();
    const { job, intentId } = await publishPaid(marketplace, payments, "r1");
    await marketplace.cancelJob("r1", job.id);
    // 数调用次数而不只数 refunds 记录：Fake 网关对同一幂等键的重放会
    // 静默去重，只有调用数能证明规则靠 gateway_refunds 没有重发
    const refundCalls = vi.spyOn(payments, "refund");

    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    // 取消写了两笔退款分录：Secured Amount 10000 与 Service Fee 530
    const refundEntries = (await marketplace.getLedger()).filter(
      (entry) => entry.to === "REQUESTER:r1",
    );
    expect(refundEntries).toHaveLength(2);

    // 每笔分录都对同一个 PaymentIntent 发了退款，金额等于分录金额
    // （不扣支付手续费），幂等键是分录 id
    expect(payments.refunds).toHaveLength(2);
    expect(
      payments.refunds.map((refund) => refund.amount).sort((a, b) => a - b),
    ).toEqual([530, 10_000]);
    for (const refund of payments.refunds) {
      expect(refund.paymentIntentId).toBe(intentId);
      // 幂等键是分录 id；网关侧 metadata 带的 ledgerEntryId 也是这条分录
      // 的 id（#1474，对账用）。按分录 id 找到对应分录再比，不是只比
      // 退款记录自己的两个字段
      const entry = refundEntries.find(
        (item) => item.id === refund.idempotencyKey,
      );
      expect(entry).toBeDefined();
      expect(refund.ledgerEntryId).toBe(entry?.id);
    }
    expect(await repo.listGatewayRefundEntryIds()).toEqual(
      new Set(refundEntries.map((entry) => entry.id)),
    );
    expect(refundCalls).toHaveBeenCalledTimes(2);

    // 连推两次只退一次：不再对网关发起退款调用
    clock.advance(3_600_000);
    await marketplace.advanceToNow();
    expect(payments.refunds).toHaveLength(2);
    expect(refundCalls).toHaveBeenCalledTimes(2);
  });

  it("过期产生的退款分录在同一轮 advance 里派发：与 jobExpiryRule 组合，整单退回 PaymentIntent", async () => {
    const { clock, payments, marketplace } = await setup();
    const { job, intentId } = await publishPaid(marketplace, payments, "r1");

    clock.set(START);
    await marketplace.advanceToNow();

    expect((await marketplace.getJob(job.id))?.status).toBe("expired");
    expect(payments.refunds).toHaveLength(2);
    expect(
      payments.refunds
        .filter((refund) => refund.paymentIntentId === intentId)
        .reduce((sum, refund) => sum + refund.amount, 0),
    ).toBe(10_530);
  });

  it("某一条网关退款失败时只打一次「refund dispatch failed」、其余照常派发，失败的那条下次 advance 补发，总数不重复", async () => {
    const { clock, marketplace, payments } = await setup();
    const first = await publishPaid(marketplace, payments, "r1");
    const second = await publishPaid(marketplace, payments, "r2");
    await marketplace.cancelJob("r1", first.job.id);
    await marketplace.cancelJob("r2", second.job.id);

    // 账本按插入顺序处理：第一张 Job 的 Secured Amount 退款分录先失败
    const failedEntry = (await marketplace.getLedger()).find(
      (entry) =>
        entry.to === "REQUESTER:r1" && entry.from === `SECURED:${first.job.id}`,
    );
    if (failedEntry === undefined) {
      throw new Error("refund entry for r1 not found");
    }

    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(payments, "refund").mockRejectedValueOnce(
      new Error("gateway unavailable"),
    );
    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    // 第一条失败（mockRejectedValueOnce 只拦一次），其余三条照常发出
    expect(payments.refunds).toHaveLength(3);

    // 日志只写分录 id、job id 与错误类型，不打金额和 message。也不打
    // 「refund succeeded but record failed」：那是退款已发出的告警
    expect(error).toHaveBeenCalledTimes(1);
    expect(error).toHaveBeenCalledWith(
      `refund dispatch failed for entry ${failedEntry.id} (job ${first.job.id}): Error`,
    );
    const logged = error.mock.calls.flat().join(" ");
    expect(logged).not.toContain("refund succeeded but record failed");
    expect(logged).not.toContain("gateway unavailable");
    expect(withoutIds(logged, failedEntry.id, first.job.id)).not.toContain(
      String(failedEntry.amount),
    );

    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    // 失败那条补发：两张 Job 各两笔，没有重复（幂等键互不相同）
    expect(payments.refunds).toHaveLength(4);
    const keys = payments.refunds.map((refund) => refund.idempotencyKey);
    expect(new Set(keys).size).toBe(4);
  });

  it("网关退款成功但落记录失败：只打一次「refund succeeded but record failed」、不打「refund dispatch failed」，其余分录照常派发；下一轮同幂等键重放补落记录，不重复退款", async () => {
    const { clock, repo, marketplace, payments } = await setup();
    const first = await publishPaid(marketplace, payments, "r1");
    const second = await publishPaid(marketplace, payments, "r2");
    await marketplace.cancelJob("r1", first.job.id);
    await marketplace.cancelJob("r2", second.job.id);
    const refundEntries = (await marketplace.getLedger()).filter(
      (entry) => entry.to.startsWith("REQUESTER:"),
    );
    expect(refundEntries).toHaveLength(4);

    // 账本按插入顺序处理：第一张 Job 的 Secured Amount 退款分录最先落记录，
    // mockRejectedValueOnce 只拦这一次
    const failedEntry = refundEntries.find(
      (entry) => entry.from === `SECURED:${first.job.id}`,
    );
    if (failedEntry === undefined) {
      throw new Error("refund entry for r1 not found");
    }

    // message 里带金额：日志一旦写了 message，金额跟着泄露
    const message = `insert into gateway_refunds failed: amount ${failedEntry.amount} violates constraint`;
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const record = vi
      .spyOn(repo, "recordGatewayRefund")
      .mockRejectedValueOnce(new Error(message));
    const refundCalls = vi.spyOn(payments, "refund");
    clock.advance(3_600_000);
    // 规则不向外抛错：抛了 advanceToNow 会 reject，同轮其余分录也不会派发
    await expect(marketplace.advanceToNow()).resolves.toBeUndefined();

    // 四笔网关退款都成功了（包括落记录失败的那条）；其余三条的记录照常落下
    expect(payments.refunds).toHaveLength(4);
    expect(record).toHaveBeenCalledTimes(4);
    expect(await repo.listGatewayRefundEntryIds()).toEqual(
      new Set(
        refundEntries
          .filter((entry) => entry.id !== failedEntry.id)
          .map((entry) => entry.id),
      ),
    );
    const refunded = payments.refunds.find(
      (refund) => refund.idempotencyKey === failedEntry.id,
    );
    if (refunded === undefined) {
      throw new Error(`refund for entry ${failedEntry.id} not found`);
    }

    // 只告警一次，是新文案：和「退款没发出」的 refund dispatch failed 分开
    expect(error).toHaveBeenCalledTimes(1);
    expect(error).toHaveBeenCalledWith(
      `refund succeeded but record failed for entry ${failedEntry.id} (job ${first.job.id}, reference ${refunded.reference}): Error`,
    );
    // 不写金额和 message
    const logged = error.mock.calls.flat().join(" ");
    expect(logged).not.toContain("refund dispatch failed");
    expect(logged).not.toContain(message);
    expect(withoutIds(logged, failedEntry.id, first.job.id)).not.toContain(
      String(failedEntry.amount),
    );

    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    // 网关又收到同一个幂等键的退款请求（重放），但没有新增退款
    expect(refundCalls).toHaveBeenCalledTimes(5);
    expect(refundCalls).toHaveBeenLastCalledWith(
      expect.objectContaining({ idempotencyKey: failedEntry.id }),
    );
    expect(payments.refunds).toHaveLength(4);
    // 记录补落，落的是网关原来那笔退款的 reference
    expect((await repo.listGatewayRefundEntryIds()).has(failedEntry.id)).toBe(
      true,
    );
    expect(record).toHaveBeenLastCalledWith({
      ledgerEntryId: failedEntry.id,
      jobId: first.job.id,
      paymentIntentId: first.intentId,
      amount: failedEntry.amount,
      reference: refunded.reference,
    });
    // 补落以后不再告警
    expect(error).toHaveBeenCalledTimes(1);
  });

  it("没有付款记录、付款记录还没有 PaymentIntent id 的 Job，以及 Guarantee 赔付分录：跳过，不退款也不落记录", async () => {
    const { clock, repo, payments, marketplace } = await setup();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    // 本功能上线前发布的 Job：账本有退款形状的分录，但没有 job_payments 行
    await repo.appendLedgerEntry({
      at: NOW,
      from: "SECURED:job-legacy",
      to: "REQUESTER:r1",
      amount: 10_000,
      jobId: "job-legacy",
      memo: "Refund Secured Amount",
    });

    // 付款记录还没有 intent id（还在等支付结果）：同样跳过
    const pendingPayment = await repo.saveJobAwaitingPayment(
      {
        requesterId: "r9",
        title: "Awaiting payment",
        description: { text: "Awaiting payment", lang: "en" },
        price: 10_000,
        timeWindow: publishInput("r9").timeWindow,
        status: "pendingPayment",
        publishedAt: NOW,
      },
      { price: 10_000, fee: 530 },
    );
    await repo.appendLedgerEntry({
      at: NOW,
      from: `SECURED:${pendingPayment.id}`,
      to: "REQUESTER:r9",
      amount: 10_000,
      jobId: pendingPayment.id,
      memo: "Refund Secured Amount",
    });

    // Guarantee 赔付（GUARANTEE → REQUESTER）不纳入，即使 Job 付过款
    const paid = await publishPaid(marketplace, payments, "r1");
    await repo.appendLedgerEntry({
      at: NOW,
      from: "GUARANTEE",
      to: "REQUESTER:r1",
      amount: 5_000,
      jobId: paid.job.id,
      memo: "Guarantee payout",
    });

    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    expect(payments.refunds).toEqual([]);
    expect((await repo.listGatewayRefundEntryIds()).size).toBe(0);
    // 是跳过不是失败：不写错误日志（失败会按条兜住并记日志）
    expect(error).not.toHaveBeenCalled();
  });
});

describe("refundDispatchRule 纳入范围与超额（#971 验收补测）", () => {
  it("同一 Job 既有付给 Worker 的分录（SECURED → PAYABLE）又有退给 Requester 的分录：只退后者", async () => {
    const { clock, repo, payments, marketplace } = await setup();
    const { job, intentId } = await publishPaid(marketplace, payments, "r1");
    // Call-out 结算形状：一部分付给 Worker，其余退回 Requester
    await repo.appendLedgerEntry({
      at: NOW,
      from: `SECURED:${job.id}`,
      to: "PAYABLE:w1",
      amount: 4_000,
      jobId: job.id,
      memo: "Call-out Fee",
    });
    await repo.appendLedgerEntry({
      at: NOW,
      from: `SECURED:${job.id}`,
      to: "REQUESTER:r1",
      amount: 6_000,
      jobId: job.id,
      memo: "Refund Secured Amount",
    });

    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    expect(payments.refunds).toHaveLength(1);
    expect(payments.refunds[0]).toMatchObject({
      paymentIntentId: intentId,
      amount: 6_000,
    });
    expect((await repo.listGatewayRefundEntryIds()).size).toBe(1);
  });

  it("退款金额超过 PaymentIntent 已收金额：该条失败记日志、不落记录，其余分录照常派发；规则不自行封顶", async () => {
    const { clock, repo, payments, marketplace } = await setup();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const first = await publishPaid(marketplace, payments, "r1");
    const second = await publishPaid(marketplace, payments, "r2");
    // 已收 10530，退 12000 会被网关拒绝（加价部分不在 PaymentIntent 上）
    const over = await repo.appendLedgerEntry({
      at: NOW,
      from: `SECURED:${first.job.id}`,
      to: "REQUESTER:r1",
      amount: 12_000,
      jobId: first.job.id,
      memo: "Refund Secured Amount",
    });
    await marketplace.cancelJob("r2", second.job.id);

    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    expect(
      payments.refunds.filter((r) => r.paymentIntentId === first.intentId),
    ).toEqual([]);
    expect(
      payments.refunds
        .filter((r) => r.paymentIntentId === second.intentId)
        .reduce((sum, r) => sum + r.amount, 0),
    ).toBe(10_530);
    expect((await repo.listGatewayRefundEntryIds()).has(over.id)).toBe(false);
    expect(error).toHaveBeenCalledTimes(1);
  });
});
