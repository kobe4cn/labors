// topUpVoidRule 的调度行为（#2328，ADR 0018「Job 状态一变就作废」）：
// Job 已不是 open（被 Grab、取消、过期）的 pending Price Change Top-up
// 由调度规则「取消 PI 再作废」。规则经 createMarketplace 的 dueRules
// 注入，在 advanceToNow 的 exclusive("advance") 锁里执行；单测直接调
// 规则函数（结构同 job-expiry.test.ts），过期的场景走 advanceToNow
// 验证同一轮里先过期、后作废。不包 withInstantPayment：加价只记待补
// 付，Top-up 才会停在 pending（包了会被立即 confirmTopUp 生效）。
import { describe, expect, it, vi } from "vitest";

import { countingProxy } from "../test/counting-proxy";
import { jobExpiryRule } from "./job-expiry";
import type { PublishJobInput } from "./marketplace";
import { createMarketplace } from "./marketplace";
import {
  FakeClock,
  FakeNotifier,
  FakePaymentGateway,
  FakeSmsSender,
  InMemoryPhotoStore,
  InMemoryRepository,
} from "./fakes";
import { topUpVoidRule } from "./top-up-void-rule";

const NOW = new Date("2026-12-08T08:00:00.000Z");
const START = new Date("2026-12-09T08:00:00.000Z");

function assert(condition: boolean): asserts condition {
  if (!condition) {
    throw new Error("assertion failed");
  }
}

async function setup() {
  const clock = new FakeClock(NOW);
  const repo = new InMemoryRepository();
  const payments = new FakePaymentGateway();
  const marketplace = createMarketplace({
    clock,
    repo,
    payments,
    notifier: new FakeNotifier(),
    photos: new InMemoryPhotoStore(),
    sms: new FakeSmsSender(),
    // 过期场景与接线同构：先过期、后作废（规则顺序与
    // marketplace.server.ts 注入的一致）
    dueRules: [jobExpiryRule({ repo }), topUpVoidRule({ repo, payments })],
  });
  return { clock, repo, payments, marketplace };
}

function publishInput(requesterId: string): PublishJobInput {
  return {
    requesterId,
    title: "Move a fridge",
    description: { text: "Fridge move", lang: "en" },
    // general-repair 预置费率 5% + $0.30、不要求证照（w1 能直接 Grab）：
    // 10000 的 Service Fee = 530、12000 的 = 630，加价 Top-up 的 fee
    // 差额是 100
    price: 10_000,
    categoryId: "general-repair",
    timeWindow: {
      start: START,
      end: new Date("2026-12-09T12:00:00.000Z"),
    },
  };
}

/** 已付款 open 的 Job 加价到 12_000：留一笔 pending 的 Top-up（带 PI）。 */
async function paidOpenJobWithPendingTopUp(
  marketplace: Awaited<ReturnType<typeof setup>>["marketplace"],
  requesterId = "r1",
): Promise<{ jobId: string; topUpId: string; paymentIntentId: string }> {
  const awaiting = await marketplace.publishJob(publishInput(requesterId));
  await marketplace.confirmJobPayment(awaiting.id);
  const result = await marketplace.changeJobPrice(requesterId, awaiting.id, 12_000);
  assert(result.kind === "topUpPending");
  const paymentIntentId = result.topUp.paymentIntentId;
  assert(paymentIntentId !== undefined);
  return { jobId: awaiting.id, topUpId: result.topUp.id, paymentIntentId };
}

describe("topUpVoidRule（advanceToNow 注入 dueRules）", () => {
  it("Job 被 Grab 后：待补付转 void，网关 PI 取消，Worker 看到的价格仍是旧价", async () => {
    const { clock, repo, payments, marketplace } = await setup();
    const { jobId, topUpId, paymentIntentId } =
      await paidOpenJobWithPendingTopUp(marketplace);
    await marketplace.grab("w1", jobId);

    await topUpVoidRule({ repo, payments })(clock.now());

    expect((await repo.getTopUp(topUpId))?.status).toBe("void");
    expect((await payments.getPaymentIntent(paymentIntentId)).status).toBe(
      "canceled",
    );
    // Worker 按旧价成交：规则不动 Job
    const job = await marketplace.getJob(jobId);
    expect(job?.status).toBe("grabbed");
    expect(job?.price).toBe(10_000);
  });

  it("Job 被取消后：待补付转 void；Job 还是 open 的不动", async () => {
    const { clock, repo, payments, marketplace } = await setup();
    const { jobId, topUpId, paymentIntentId } =
      await paidOpenJobWithPendingTopUp(marketplace);
    // open 的对照：另一张已加价待补付、仍 open 的 Job
    const open = await paidOpenJobWithPendingTopUp(marketplace);

    await marketplace.cancelJob("r1", jobId);
    await topUpVoidRule({ repo, payments })(clock.now());

    expect((await repo.getTopUp(topUpId))?.status).toBe("void");
    // 网关上的 PI 也已取消（#2338 代理验收补充）
    expect((await payments.getPaymentIntent(paymentIntentId)).status).toBe(
      "canceled",
    );
    expect((await repo.getTopUp(open.topUpId))?.status).toBe("pending");
    expect((await marketplace.getJob(open.jobId))?.status).toBe("open");
  });

  it("Job 到 Time Window 过期：同一轮 advanceToNow 先 expired、后作废待补付", async () => {
    const { clock, repo, marketplace } = await setup();
    const { jobId, topUpId } = await paidOpenJobWithPendingTopUp(marketplace);

    clock.set(START);
    await marketplace.advanceToNow();

    expect((await marketplace.getJob(jobId))?.status).toBe("expired");
    expect((await repo.getTopUp(topUpId))?.status).toBe("void");
  });

  it("网关说 PI 已扣款成功：不作废、不告警，Top-up 留 pending；到账后 confirmTopUp 全额退回，价格与账本不变", async () => {
    const { clock, repo, payments, marketplace } = await setup();
    const { jobId, topUpId, paymentIntentId } =
      await paidOpenJobWithPendingTopUp(marketplace);
    await marketplace.grab("w1", jobId);
    // Requester 正在付款的竞态：规则跑之前钱已扣到网关
    await payments.succeed(paymentIntentId);
    const ledgerBefore = (await marketplace.getLedger()).length;
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await topUpVoidRule({ repo, payments })(clock.now());
      // 断言放在 restore 之前：mockRestore 会清空 mock.calls
      //（#2338 代理验收更正：原先放在 restore 之后，永远通过）
      expect(error).not.toHaveBeenCalled();
    } finally {
      error.mockRestore();
    }

    expect((await repo.getTopUp(topUpId))?.status).toBe("pending");
    expect((await payments.getPaymentIntent(paymentIntentId)).status).toBe(
      "succeeded",
    );

    // 真实网关上的到账链路（#2338 代理验收补充）：PI 先成功、规则跳过，
    // webhook 到后 confirmTopUp 因 Job 已不是 open 全额退回
    await marketplace.confirmTopUp(topUpId, paymentIntentId);
    expect((await repo.getTopUp(topUpId))?.status).toBe("refunded");
    expect(payments.refunds).toHaveLength(1);
    expect(payments.refunds[0]?.amount).toBe(2_100);
    expect((await marketplace.getJob(jobId))?.price).toBe(10_000);
    expect(await marketplace.getLedger()).toHaveLength(ledgerBefore);
  });

  it("取消时网关出错：打恰好一条固定告警，Top-up 留 pending、PI 不动，规则不抛错；恢复后再跑一轮转 void", async () => {
    const { clock, repo, payments, marketplace } = await setup();
    const { jobId, topUpId, paymentIntentId } =
      await paidOpenJobWithPendingTopUp(marketplace);
    await marketplace.grab("w1", jobId);
    const cancelSpy = vi
      .spyOn(payments, "cancelPaymentIntent")
      .mockRejectedValueOnce(new Error("boom"));
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    try {
      await topUpVoidRule({ repo, payments })(clock.now());

      // 整行精确相等：恰好一条告警，只有 topUpId、intentId 与错误名
      //（断言放在 restore 之前：mockRestore 会清空 mock.calls）
      expect(error.mock.calls).toEqual([
        [
          `[ops-alert] topup-void-failed topUpId=${topUpId} intentId=${paymentIntentId} error=Error`,
        ],
      ]);
      expect(cancelSpy).toHaveBeenCalledTimes(1);
    } finally {
      error.mockRestore();
    }

    // PI 状态未知就留在 pending：晚到的钱由 confirmTopUp 兜底
    expect((await repo.getTopUp(topUpId))?.status).toBe("pending");
    expect((await payments.getPaymentIntent(paymentIntentId)).status).toBe(
      "requires_payment_method",
    );

    // 下一轮恢复：同一笔再被选中，这次转 void
    await topUpVoidRule({ repo, payments })(clock.now());
    expect((await repo.getTopUp(topUpId))?.status).toBe("void");
  });

  it("没建 PI 的待补付作废时库抛错：告警只带 topUpId 与错误名、不带 intentId，留 pending；同一轮后面那笔照常作废（#2338 代理验收补充）", async () => {
    const { clock, repo, payments, marketplace } = await setup();
    // 第一笔：Job 已被 Grab、待补付没建 PI（建 PI 前中断）
    const first = await marketplace.publishJob(publishInput("r1"));
    await marketplace.confirmJobPayment(first.id);
    await marketplace.grab("w1", first.id);
    const noIntent = await repo.savePendingTopUp({
      jobId: first.id,
      kind: "price_change",
      newPrice: 12_000,
      amount: 2_000,
      fee: 100,
    });
    // 第二笔：另一张被取消的 Job，带 PI
    const second = await paidOpenJobWithPendingTopUp(marketplace);
    await marketplace.cancelJob("r1", second.jobId);
    const cancelSpy = vi.spyOn(payments, "cancelPaymentIntent");
    const voidSpy = vi
      .spyOn(repo, "voidPendingTopUp")
      .mockRejectedValueOnce(new Error("db unavailable"));
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    try {
      await topUpVoidRule({ repo, payments })(clock.now());

      expect(error.mock.calls).toEqual([
        [`[ops-alert] topup-void-failed topUpId=${noIntent.id} error=Error`],
      ]);
      expect(voidSpy).toHaveBeenCalledTimes(2);
      // 没 PI 的不碰网关，只有第二笔取消了 PI
      expect(cancelSpy).toHaveBeenCalledTimes(1);
      expect(cancelSpy).toHaveBeenCalledWith(second.paymentIntentId);
    } finally {
      error.mockRestore();
    }

    expect((await repo.getTopUp(noIntent.id))?.status).toBe("pending");
    expect((await repo.getTopUp(second.topUpId))?.status).toBe("void");
  });

  it("候选一次查出：listPendingTopUpsForInactiveJobs 只调一次，不扫全表 Job、不按 Job 逐个查 Top-up（#1101）", async () => {
    const { clock, repo, payments, marketplace } = await setup();
    // 一张非 open 的候选（被 Grab）加多张 open Job（各带一笔待补付）：
    // 全表 Job 多起来时规则仍只调一次候选查询
    const grabbed = await paidOpenJobWithPendingTopUp(marketplace);
    await marketplace.grab("w1", grabbed.jobId);
    for (let i = 0; i < 3; i++) {
      await paidOpenJobWithPendingTopUp(marketplace);
    }
    const counted = countingProxy(repo);
    counted.reset();

    await topUpVoidRule({ repo: counted.proxy, payments })(clock.now());

    expect(counted.calls.listPendingTopUpsForInactiveJobs).toBe(1);
    expect(counted.calls.listJobs).toBeUndefined();
    expect(counted.calls.getTopUpsByJobIds).toBeUndefined();
    // open Job 的待补付不动，被 Grab 的转 void（顺带锁住候选筛选）
    expect(counted.calls.voidPendingTopUp).toBe(1);
  });

  it("Job 在补付期间被 Grab、之后补付才到账：Top-up 先 void、到账转 refunded，价格与账本不变（#482，ADR 0018）", async () => {
    const { clock, repo, payments, marketplace } = await setup();
    const awaiting = await marketplace.publishJob(publishInput("r1"));
    await marketplace.confirmJobPayment(awaiting.id);
    const jobId = awaiting.id;
    // 未包装的 marketplace：加价只记待补付。加价读账本时插入 Grab
    //（写法同 marketplace.test.ts #482 的并发用例）：Job 按旧价 grabbed
    const original = repo.listLedgerEntries.bind(repo);
    vi.spyOn(repo, "listLedgerEntries").mockImplementationOnce(async () => {
      const snapshot = await original();
      await marketplace.grab("w1", jobId);
      return snapshot;
    });
    const result = await marketplace.changeJobPrice("r1", jobId, 12_000);
    assert(result.kind === "topUpPending");
    const topUpId = result.topUp.id;
    const paymentIntentId = result.topUp.paymentIntentId;
    assert(paymentIntentId !== undefined);
    const ledgerBefore = await marketplace.getLedger();

    // 规则跑过：Top-up 转 void，Worker 看到的价格始终是旧价
    await topUpVoidRule({ repo, payments })(clock.now());
    expect((await repo.getTopUp(topUpId))?.status).toBe("void");
    expect((await marketplace.getJob(jobId))?.price).toBe(10_000);

    // 之后钱才到账（Requester 那边已扣款）：confirmTopUp 全额退回
    await payments.succeed(paymentIntentId);
    await marketplace.confirmTopUp(topUpId, paymentIntentId);

    // 网关收到恰好一笔全额退款（amount 2_000 + fee 100），幂等键
    // topup-refund:<topUpId>；Job 价格不变、账本分录不变；Top-up 转 refunded
    expect(payments.refunds).toHaveLength(1);
    const refund = payments.refunds[0];
    assert(refund !== undefined);
    expect(refund.paymentIntentId).toBe(paymentIntentId);
    expect(refund.amount).toBe(2_100);
    expect(refund.idempotencyKey).toBe(`topup-refund:${topUpId}`);
    expect(refund.ledgerEntryId).toBeNull();
    expect((await marketplace.getJob(jobId))?.price).toBe(10_000);
    expect((await marketplace.getLedger()).map((e) => ({
      at: e.at,
      from: e.from,
      to: e.to,
      amount: e.amount,
      jobId: e.jobId,
      memo: e.memo,
    }))).toEqual(
      ledgerBefore.map((e) => ({
        at: e.at,
        from: e.from,
        to: e.to,
        amount: e.amount,
        jobId: e.jobId,
        memo: e.memo,
      })),
    );
    const topUp = await repo.getTopUp(topUpId);
    expect(topUp?.status).toBe("refunded");
    expect(topUp?.refundReference).toBe(refund.reference);
  });
});
