// topUpVoidRule 的调度行为（#2328 拆 3、#2296 拆 4、#2348，ADR 0018
// 「来源失效就作废」）：Price Change 的 pending Top-up 在 Job 已不是
// open（被 Grab、取消、过期）、Variation 的 pending Top-up 在所属
// Assignment 已不是 checkedIn（被拒、提交凭证、放弃）或那条 Variation
// 已不是 pending（批准 / 拒绝）时——Job 状态不再参与——由调度规则
// 「取消 PI 再作废」。规则
// 经 createMarketplace 的 dueRules 注入，在 advanceToNow 的
// exclusive("advance") 锁里执行；单测直接调规则函数（结构同
// job-expiry.test.ts），过期的场景走 advanceToNow 验证同一轮里先过
// 期、后作废。不包 withInstantPayment：加价与批准 Variation 都只记
// 待补付，Top-up 才会停在 pending（包了会被立即 confirmTopUp 生效）。
import { describe, expect, it, vi } from "vitest";

import { countingProxy } from "../test/counting-proxy";
import { checkInOpensAt } from "./check-in-rejected";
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
  const notifier = new FakeNotifier();
  const marketplace = createMarketplace({
    clock,
    repo,
    payments,
    notifier,
    photos: new InMemoryPhotoStore(),
    sms: new FakeSmsSender(),
    // 过期场景与接线同构：先过期、后作废（规则顺序与
    // marketplace.server.ts 注入的一致）
    dueRules: [
      jobExpiryRule({ repo, notifier }),
      topUpVoidRule({ repo, payments }),
    ],
  });
  return { clock, repo, payments, marketplace, notifier };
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

/**
 * checkedIn + 一笔待批 Variation + 一笔带 PI 的 pending Variation
 * Top-up（写法同 marketplace.test.ts 的 seedPendingVariationOn，但走
 * 真实流程：approveVariation 记待补付并建 PI，钱未到账）。general-
 * repair 的 Variation Service Fee 只收比例部分：1_500 × 5% = 75。
 */
async function checkedInWithPendingVariationTopUp(
  marketplace: Awaited<ReturnType<typeof setup>>["marketplace"],
  clock: Awaited<ReturnType<typeof setup>>["clock"],
  requesterId = "r1",
  workerId = "w1",
): Promise<{
  jobId: string;
  assignmentId: string;
  topUpId: string;
  paymentIntentId: string;
}> {
  const awaiting = await marketplace.publishJob(publishInput(requesterId));
  await marketplace.confirmJobPayment(awaiting.id);
  const grabbed = await marketplace.grab(workerId, awaiting.id);
  // 签到时间规则（#1541）：拨到开放时刻再签到
  clock.set(checkInOpensAt(awaiting.timeWindow));
  const checkedIn = await marketplace.checkIn(workerId, grabbed.id, {
    beforePhotos: [
      {
        data: new TextEncoder().encode("before-photo"),
        capturedAt: clock.now(),
      },
    ],
  });
  const assignment = await marketplace.proposeVariation(
    workerId,
    checkedIn.id,
    {
      amount: 1_500,
      note: { text: "Stairs involved", lang: "en" },
    },
  );
  const approved = await marketplace.approveVariation(
    requesterId,
    assignment.id,
  );
  assert(approved.kind === "topUpPending");
  const paymentIntentId = approved.topUp.paymentIntentId;
  assert(paymentIntentId !== undefined);
  return {
    jobId: awaiting.id,
    assignmentId: assignment.id,
    topUpId: approved.topUp.id,
    paymentIntentId,
  };
}

/**
 * 网关取消一律抛错时跑 fn（#2348 review）：「拒绝 / 提交凭证后 Top-up
 * 仍 pending」的前提这样造，不依赖 #2341 另一张子票（拒绝 / 提交凭证
 * 时就作废待补付）是否已合并——那张合并后取消失败照样留 pending。告警
 * 用 console.error spy 吞掉；fn 结束后两个 spy 都 restore。
 */
async function withGatewayCancelFailing<T>(
  payments: FakePaymentGateway,
  fn: () => Promise<T>,
): Promise<T> {
  const cancelSpy = vi
    .spyOn(payments, "cancelPaymentIntent")
    .mockRejectedValue(new Error("boom"));
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    return await fn();
  } finally {
    cancelSpy.mockRestore();
    error.mockRestore();
  }
}

/** 规则跑之前显式断言：Top-up 仍 pending、PI 仍未取消（#2348 review）。 */
async function expectTopUpStillPending(
  repo: InMemoryRepository,
  payments: FakePaymentGateway,
  seed: { topUpId: string; paymentIntentId: string },
): Promise<void> {
  expect((await repo.getTopUp(seed.topUpId))?.status).toBe("pending");
  expect((await payments.getPaymentIntent(seed.paymentIntentId)).status).toBe(
    "requires_payment_method",
  );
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
    // webhook 到后 confirmTopUp 因 Job 已不是 open 全额退回。金额是 PI
    // 的三项合计 2187 = 价差 2000 + Fee 差额 100 + paymentFee 87
    //（2100 × 2.7% = 56.7 → 57 + 30，#2964）。
    await marketplace.confirmTopUp(topUpId, paymentIntentId);
    expect((await repo.getTopUp(topUpId))?.status).toBe("refunded");
    expect(payments.refunds).toHaveLength(1);
    expect(payments.refunds[0]?.amount).toBe(2_187);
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

      // 整行精确相等：恰好一条告警，只有 topUpId、kind、intentId 与错
      // 误名（断言放在 restore 之前：mockRestore 会清空 mock.calls）
      expect(error.mock.calls).toEqual([
        [
          `[ops-alert] topup-void-failed topUpId=${topUpId} kind=price_change intentId=${paymentIntentId} error=Error`,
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
        [
          `[ops-alert] topup-void-failed topUpId=${noIntent.id} kind=price_change error=Error`,
        ],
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
    // Variation 的候选同轮也在里面：checkedIn、Variation 被拒的那笔
    //（#2348）
    const variation = await checkedInWithPendingVariationTopUp(
      marketplace,
      clock,
      "r2",
      "w2",
    );
    await withGatewayCancelFailing(payments, () =>
      marketplace.rejectVariation("r2", variation.assignmentId),
    );
    await expectTopUpStillPending(repo, payments, variation);
    const counted = countingProxy(repo);
    counted.reset();

    await topUpVoidRule({ repo: counted.proxy, payments })(clock.now());

    expect(counted.calls.listPendingTopUpsForInactiveJobs).toBe(1);
    expect(counted.calls.listJobs).toBeUndefined();
    expect(counted.calls.getTopUpsByJobIds).toBeUndefined();
    // open Job 的待补付不动，被 Grab 的与 Variation 被拒的转 void
    //（顺带锁住候选筛选）
    expect(counted.calls.voidPendingTopUp).toBe(2);
  });

  it("Job 在补付期间被 Grab、之后补付才到账：Top-up 先 void、到账转 refunded，价格与账本不变（#482，ADR 0018）", async () => {
    const { clock, repo, payments, marketplace } = await setup();
    const awaiting = await marketplace.publishJob(publishInput("r1"));
    await marketplace.confirmJobPayment(awaiting.id);
    const jobId = awaiting.id;
    // 未包装的 marketplace：加价只记待补付。加价读账本时插入 Grab
    //（写法同 marketplace.test.ts #482 的并发用例）：Job 按旧价 grabbed
    const original = repo.listLedgerEntriesForJob.bind(repo);
    vi.spyOn(repo, "listLedgerEntriesForJob").mockImplementationOnce(
      async (jobId) => {
        const snapshot = await original(jobId);
        await marketplace.grab("w1", jobId);
        return snapshot;
      },
    );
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

    // 网关收到恰好一笔全额退款（amount 2_000 + fee 100 + paymentFee 87
    // = PI 的三项合计，#2964），幂等键 topup-refund:<topUpId>；Job 价格
    // 不变、账本分录不变；Top-up 转 refunded
    expect(payments.refunds).toHaveLength(1);
    const refund = payments.refunds[0];
    assert(refund !== undefined);
    expect(refund.paymentIntentId).toBe(paymentIntentId);
    expect(refund.amount).toBe(2_187);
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

  it("Variation 待补付期间 Job 被取消：规则跑过后 Top-up 转 void、网关 PI 取消；Job 仍是 grabbed 的 Variation Top-up 不动（#2296）", async () => {
    const { clock, repo, payments, marketplace } = await setup();
    const cancelled = await checkedInWithPendingVariationTopUp(
      marketplace,
      clock,
    );
    // 对照：另一张仍 grabbed 的（补付还没到账、Variation 还待批，规则不动）；
    // 换 w2——w1 在前一张单里有进行中的 Assignment、时间窗重叠抢不了
    const grabbed = await checkedInWithPendingVariationTopUp(
      marketplace,
      clock,
      "r2",
      "w2",
    );

    await marketplace.cancelJob("r1", cancelled.jobId);
    await topUpVoidRule({ repo, payments })(clock.now());

    expect((await marketplace.getJob(cancelled.jobId))?.status).toBe(
      "cancelled",
    );
    expect((await repo.getTopUp(cancelled.topUpId))?.status).toBe("void");
    expect(
      (await payments.getPaymentIntent(cancelled.paymentIntentId)).status,
    ).toBe("canceled");
    expect((await repo.getTopUp(grabbed.topUpId))?.status).toBe("pending");
    expect((await payments.getPaymentIntent(grabbed.paymentIntentId)).status).toBe(
      "requires_payment_method",
    );
    expect((await marketplace.getJob(grabbed.jobId))?.status).toBe("grabbed");
  });

  it("Variation 待补付期间 Worker 在开始前放弃、Job 回到 open：规则跑过后 Top-up 转 void、网关 PI 取消（#2340 代理验收补充）", async () => {
    const { clock, repo, payments, marketplace } = await setup();
    const seed = await checkedInWithPendingVariationTopUp(marketplace, clock);

    // 签到开放在开始前 1 小时，此刻仍在开始前：放弃后 Job 回 open
    const abandoned = await marketplace.abandon("w1", seed.assignmentId);
    expect(abandoned.status).toBe("withdrawn");
    expect((await marketplace.getJob(seed.jobId))?.status).toBe("open");

    await topUpVoidRule({ repo, payments })(clock.now());

    expect((await repo.getTopUp(seed.topUpId))?.status).toBe("void");
    expect((await payments.getPaymentIntent(seed.paymentIntentId)).status).toBe(
      "canceled",
    );
    expect((await marketplace.getJob(seed.jobId))?.status).toBe("open");
  });

  it("Variation 待补付被作废后钱才到账：confirmVariationTopUp 全额退回，Variation 不批准、账本不变、不发批准通知（#2296）", async () => {
    const { clock, repo, payments, marketplace, notifier } = await setup();
    const seed = await checkedInWithPendingVariationTopUp(marketplace, clock);
    await marketplace.cancelJob("r1", seed.jobId);
    await topUpVoidRule({ repo, payments })(clock.now());
    expect((await repo.getTopUp(seed.topUpId))?.status).toBe("void");
    const ledgerAfterCancel = await marketplace.getLedger();
    const notificationsAfterCancel = notifier.items.length;
    // 作废本身不发 variationResponded（批准 / 拒绝才发）
    expect(
      notifier.items.filter((n) => n.event.kind === "variationResponded"),
    ).toHaveLength(0);

    // 之后钱才到账（Requester 那边已扣款）：void 的补付全额退回
    await payments.succeed(seed.paymentIntentId);
    await marketplace.confirmTopUp(seed.topUpId, seed.paymentIntentId);

    expect(payments.refunds).toHaveLength(1);
    const refund = payments.refunds[0];
    assert(refund !== undefined);
    expect(refund.paymentIntentId).toBe(seed.paymentIntentId);
    // 差额 1_500 + Service Fee 75 + 支付手续费 73（1_575 × 2.7% ≈ 43，
    // 加固定 30）：原路全额退回三项合计、无分录（钱从没入账，#2965）
    expect(refund.amount).toBe(1_648);
    expect(refund.idempotencyKey).toBe(`topup-refund:${seed.topUpId}`);
    expect(refund.ledgerEntryId).toBeNull();
    // Variation 不批准：Assignment 已 withdrawn、那笔 Variation 仍 pending
    const assignment = await repo.getAssignment(seed.assignmentId);
    assert(assignment !== undefined);
    expect(assignment.status).toBe("withdrawn");
    expect(assignment.variations[0]?.status).toBe("pending");
    // 账本不变：到账只退款，不加分录
    expect(await marketplace.getLedger()).toEqual(ledgerAfterCancel);
    // 不发批准通知：从作废到退款一条通知都没加（variationResponded 逐条断言）
    expect(notifier.items).toHaveLength(notificationsAfterCancel);
    expect(
      notifier.items.filter((n) => n.event.kind === "variationResponded"),
    ).toHaveLength(0);
    const topUp = await repo.getTopUp(seed.topUpId);
    expect(topUp?.status).toBe("refunded");
    expect(topUp?.refundReference).toBe(refund.reference);
  });

  it("Variation 取消时网关说 PI 已扣款成功：不作废、不告警、留 pending；到账后 confirmVariationTopUp 因 Job 已取消全额退回（#2296）", async () => {
    const { clock, repo, payments, marketplace, notifier } = await setup();
    const seed = await checkedInWithPendingVariationTopUp(marketplace, clock);
    await marketplace.cancelJob("r1", seed.jobId);
    // Requester 正在付款的竞态：规则跑之前钱已扣到网关
    await payments.succeed(seed.paymentIntentId);
    const ledgerAfterCancel = await marketplace.getLedger();
    const notificationsAfterCancel = notifier.items.length;
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await topUpVoidRule({ repo, payments })(clock.now());
      // 断言放在 restore 之前：mockRestore 会清空 mock.calls
      expect(error).not.toHaveBeenCalled();
    } finally {
      error.mockRestore();
    }

    expect((await repo.getTopUp(seed.topUpId))?.status).toBe("pending");
    expect(
      (await payments.getPaymentIntent(seed.paymentIntentId)).status,
    ).toBe("succeeded");

    // webhook 到后 confirmVariationTopUp：Assignment 已 withdrawn（Job
    // 已取消），Variation 不批准，全额退回
    await marketplace.confirmTopUp(seed.topUpId, seed.paymentIntentId);
    expect(payments.refunds).toHaveLength(1);
    const refund = payments.refunds[0];
    assert(refund !== undefined);
    // 三项合计：差额 1_500 + Service Fee 75 + 支付手续费 73（#2965）
    expect(refund.amount).toBe(1_648);
    expect((await repo.getTopUp(seed.topUpId))?.status).toBe("refunded");
    const assignment = await repo.getAssignment(seed.assignmentId);
    assert(assignment !== undefined);
    expect(assignment.status).toBe("withdrawn");
    expect(assignment.variations[0]?.status).toBe("pending");
    expect(await marketplace.getLedger()).toEqual(ledgerAfterCancel);
    expect(notifier.items).toHaveLength(notificationsAfterCancel);
  });

  it("Variation 取消时网关出错：告警带 kind / assignmentId / variationIndex，Top-up 留 pending、PI 不动；下一轮恢复转 void（#2296）", async () => {
    const { clock, repo, payments, marketplace } = await setup();
    const seed = await checkedInWithPendingVariationTopUp(marketplace, clock);
    await marketplace.cancelJob("r1", seed.jobId);
    const cancelSpy = vi
      .spyOn(payments, "cancelPaymentIntent")
      .mockRejectedValueOnce(new Error("boom"));
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    try {
      await topUpVoidRule({ repo, payments })(clock.now());

      // 整行精确相等：Variation 的告警多带 assignmentId 与 variationIndex
      expect(error.mock.calls).toEqual([
        [
          `[ops-alert] topup-void-failed topUpId=${seed.topUpId} kind=variation assignmentId=${seed.assignmentId} variationIndex=0 intentId=${seed.paymentIntentId} error=Error`,
        ],
      ]);
      expect(cancelSpy).toHaveBeenCalledTimes(1);
    } finally {
      error.mockRestore();
    }

    // PI 状态未知就留在 pending，下一轮再试
    expect((await repo.getTopUp(seed.topUpId))?.status).toBe("pending");
    expect(
      (await payments.getPaymentIntent(seed.paymentIntentId)).status,
    ).toBe("requires_payment_method");

    await topUpVoidRule({ repo, payments })(clock.now());
    expect((await repo.getTopUp(seed.topUpId))?.status).toBe("void");
    expect(
      (await payments.getPaymentIntent(seed.paymentIntentId)).status,
    ).toBe("canceled");
  });

  it("Variation 被 Requester 拒绝：待补付转 void、网关 PI 取消；checkedIn 且 Variation 仍 pending 的对照不作废（#2348）", async () => {
    const { clock, repo, payments, marketplace } = await setup();
    const seed = await checkedInWithPendingVariationTopUp(marketplace, clock);
    // 对照：另一张 checkedIn、Variation 仍 pending 的（Job 还 grabbed
    // 时仍可能到账生效）。换 w2——w1 在前一张单里有进行中的
    // Assignment、时间窗重叠抢不了
    const pending = await checkedInWithPendingVariationTopUp(
      marketplace,
      clock,
      "r2",
      "w2",
    );

    const rejected = await withGatewayCancelFailing(payments, () =>
      marketplace.rejectVariation("r1", seed.assignmentId),
    );
    // 手动拒绝不改 Assignment 状态：只把那条 Variation 改 rejected
    expect(rejected.status).toBe("checkedIn");
    expect(rejected.variations[0]?.status).toBe("rejected");
    // 规则跑之前待补付还在：作废只能来自规则
    await expectTopUpStillPending(repo, payments, seed);

    await topUpVoidRule({ repo, payments })(clock.now());

    expect((await repo.getTopUp(seed.topUpId))?.status).toBe("void");
    expect(
      (await payments.getPaymentIntent(seed.paymentIntentId)).status,
    ).toBe("canceled");
    // 对照原样：Top-up 仍 pending、Assignment 仍 checkedIn、Variation
    // 仍 pending、PI 未动
    expect((await repo.getTopUp(pending.topUpId))?.status).toBe("pending");
    const untouched = await repo.getAssignment(pending.assignmentId);
    assert(untouched !== undefined);
    expect(untouched.status).toBe("checkedIn");
    expect(untouched.variations[0]?.status).toBe("pending");
    expect(
      (await payments.getPaymentIntent(pending.paymentIntentId)).status,
    ).toBe("requires_payment_method");
  });

  it("Worker 提交完工凭证、已批准但补付超时未到账的 Variation 同一次转移里改 expiredUnpaid：Assignment 是 evidenceSubmitted、Variation 是 expiredUnpaid，待补付转 void（#2348、#3762）", async () => {
    const { clock, repo, payments, marketplace } = await setup();
    const seed = await checkedInWithPendingVariationTopUp(marketplace, clock);
    // 拨过 2 小时回应窗口（从提出时刻起算）：超时的 pending 就地关闭
    // （已批准未付款写 expiredUnpaid），提交才被放行
    clock.set(new Date("2026-12-09T12:00:00.000Z"));
    const submitted = await withGatewayCancelFailing(payments, () =>
      marketplace.submitCompletionEvidence("w1", seed.assignmentId, {
        photos: [
          {
            data: new TextEncoder().encode("after-photo-1"),
            capturedAt: clock.now(),
          },
          {
            data: new TextEncoder().encode("after-photo-2"),
            capturedAt: clock.now(),
          },
        ],
        note: { text: "Fridge moved.", lang: "en" },
      }),
    );
    expect(submitted.status).toBe("evidenceSubmitted");
    // 已批准、名下有待补付但窗口内没到账：写 expiredUnpaid 而不是
    // rejected（#3762），业务判断与 rejected 一致
    expect(submitted.variations[0]?.status).toBe("expiredUnpaid");
    // 规则跑之前待补付还在：作废只能来自规则
    await expectTopUpStillPending(repo, payments, seed);

    await topUpVoidRule({ repo, payments })(clock.now());

    expect((await repo.getTopUp(seed.topUpId))?.status).toBe("void");
    expect(
      (await payments.getPaymentIntent(seed.paymentIntentId)).status,
    ).toBe("canceled");
    // Job 没被规则动：Worker 仍在验收流程里
    expect((await marketplace.getJob(seed.jobId))?.status).toBe("grabbed");
  });

  it("Worker 开始前放弃、Job 被别的 Worker 重新 Grab：留下的待补付转 void（A 的 Assignment 是 withdrawn、Job 又是 grabbed）（#2348）", async () => {
    const { clock, repo, payments, marketplace } = await setup();
    const seed = await checkedInWithPendingVariationTopUp(marketplace, clock);

    const abandoned = await marketplace.abandon("w1", seed.assignmentId);
    expect(abandoned.status).toBe("withdrawn");
    // 别的 Worker 重新 Grab：Job 又是 grabbed——旧口径「Job 不是
    // grabbed」下这笔漏掉，#2348 补上
    const regrabbed = await marketplace.grab("w2", seed.jobId);
    expect(regrabbed.status).toBe("grabbed");
    expect((await marketplace.getJob(seed.jobId))?.status).toBe("grabbed");

    await topUpVoidRule({ repo, payments })(clock.now());

    // 作废只看 A 那笔 Top-up 自己的 Assignment：B 的新 Assignment 不被
    // 误伤，Job 也不动
    expect((await repo.getTopUp(seed.topUpId))?.status).toBe("void");
    expect(
      (await payments.getPaymentIntent(seed.paymentIntentId)).status,
    ).toBe("canceled");
    const bAssignment = await repo.getAssignment(regrabbed.id);
    assert(bAssignment !== undefined);
    expect(bAssignment.status).toBe("grabbed");
    expect(bAssignment.variations).toEqual([]);
    expect((await marketplace.getJob(seed.jobId))?.status).toBe("grabbed");
  });

  it("Variation 被拒后待补付被作废、钱才到账：confirmVariationTopUp 全额退回，Variation 保持 rejected、账本不变、不发批准通知（#2348）", async () => {
    const { clock, repo, payments, marketplace, notifier } = await setup();
    const seed = await checkedInWithPendingVariationTopUp(marketplace, clock);
    await withGatewayCancelFailing(payments, () =>
      marketplace.rejectVariation("r1", seed.assignmentId),
    );
    await expectTopUpStillPending(repo, payments, seed);
    await topUpVoidRule({ repo, payments })(clock.now());
    expect((await repo.getTopUp(seed.topUpId))?.status).toBe("void");
    const ledgerBefore = await marketplace.getLedger();
    const notificationsBefore = notifier.items.length;

    // 之后钱才到账（Requester 那边已扣款）：void 的补付全额退回
    await payments.succeed(seed.paymentIntentId);
    await marketplace.confirmTopUp(seed.topUpId, seed.paymentIntentId);

    expect(payments.refunds).toHaveLength(1);
    const refund = payments.refunds[0];
    assert(refund !== undefined);
    expect(refund.paymentIntentId).toBe(seed.paymentIntentId);
    // 差额 1_500 + Service Fee 75 + 支付手续费 73（1_575 × 2.7% ≈ 43，
    // 加固定 30）：原路全额退回三项合计、无分录（钱从没入账，#2965）
    expect(refund.amount).toBe(1_648);
    expect(refund.idempotencyKey).toBe(`topup-refund:${seed.topUpId}`);
    expect(refund.ledgerEntryId).toBeNull();
    // Variation 不批准：保持 rejected（Assignment 仍是 checkedIn）
    const assignment = await repo.getAssignment(seed.assignmentId);
    assert(assignment !== undefined);
    expect(assignment.status).toBe("checkedIn");
    expect(assignment.variations[0]?.status).toBe("rejected");
    // 账本不变：到账只退款，不加分录
    expect(await marketplace.getLedger()).toEqual(ledgerBefore);
    // 不发批准通知：从作废到退款一条通知都没加；已有的 variationResponded
    // 只有 rejectVariation 落下的那条拒绝（approved: false），没有批准的
    expect(notifier.items).toHaveLength(notificationsBefore);
    expect(
      notifier.items.filter(
        (n) =>
          n.event.kind === "variationResponded" && n.event.approved === true,
      ),
    ).toHaveLength(0);
    const topUp = await repo.getTopUp(seed.topUpId);
    expect(topUp?.status).toBe("refunded");
    expect(topUp?.refundReference).toBe(refund.reference);
  });
});
