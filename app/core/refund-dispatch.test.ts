// refundDispatchRule 的退款派发行为（#862）：退给 Requester 的账本分录
// 逐条原路退回该 Job 的 PaymentIntent，幂等键是分录 id。规则经
// createMarketplace 的 dueRules 注入，与 jobExpiryRule 同一轮执行，测试
// 用 FakeClock 推进后调 advanceToNow 验证（结构同 job-expiry.test.ts）。
// 生产 dueRules 的接入在 marketplace.server.test.ts 验证（#863）。
import { randomUUID } from "node:crypto";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  FAKE_REFUND_CREATED_AT,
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
import { recordGatewayRefundEvent } from "./gateway-refund-events";
import type { LedgerEntry } from "./ledger";
import { refundDispatchRule } from "./refund-dispatch";
import type { JobFundingSource } from "./ports";
import {
  RefundAlreadyCompletedError,
  RefundBalanceInsufficientError,
  RefundRejectedError,
} from "./ports";
// 支付手续费保持 0（#2959 前的口径）：退款可退余额/封顶的金额断言都是
// 两相加口径写的；三项合计本身由 marketplace.test.ts 的 #2959 用例专测。
import { useZeroPaymentFee } from "../test/fee-rate-fixtures";

// 用例里的 vi.spyOn（console.error、网关的 refund、Repository 的落记录）
// 用完就还原：不还原的话 console.error 的替身会漏到后面的用例，后面
// 用例里真正的失败日志被吞掉、断言「没打日志」也会空过
afterEach(() => {
  vi.restoreAllMocks();
});

const NOW = new Date("2026-12-08T08:00:00.000Z");
const START = new Date("2026-12-09T08:00:00.000Z");
// #2974：网关同步返回 failed / canceled 时桩里用的退款号（形同 Stripe
// 的 re_ 前缀，过得了仓库的 id 形状检查）
const SYNC_FAILED_REFERENCE = "re_sync_failed_1";

async function setup(options: { limit?: number } = {}) {
  const clock = new FakeClock(NOW);
  const repo = new InMemoryRepository();
  await useZeroPaymentFee(repo);
  const payments = new FakePaymentGateway();
  // 退款派发规则的 jobRefunded 站内通知（#2886）落在这里；与
  // createMarketplace 的通知渠道是两个实例，断言各看各的
  const notifier = new FakeNotifier();
  const marketplace = withInstantPayment(createMarketplace({
    clock,
    repo,
    payments,
    notifier: new FakeNotifier(),
    photos: new InMemoryPhotoStore(),
    sms: new FakeSmsSender(),
    dueRules: [
      jobExpiryRule({ repo, notifier }),
      refundDispatchRule({
        repo,
        payments,
        notifier,
        // 生产接线不传（走常量），这里只给限量用例覆盖
        ...(options.limit === undefined ? {} : { limit: options.limit }),
      }),
    ],
  }));
  return { clock, repo, payments, marketplace, notifier };
}

function publishInput(requesterId: string): PublishJobInput {
  return {
    requesterId,
    title: "Move a fridge",
    description: { text: "Fridge move", lang: "en" },
    // plumbing 预置费率 跟随全局 5% + $0（#2884）：10000 的 Service Fee = 500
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

/**
 * 退款派发规则发出的 jobRefunded 通知（#2886），只取断言关心的两个字段：
 * id 与 createdAt 是替身生成的，不进断言。
 */
function notificationsOf(notifier: FakeNotifier) {
  return notifier.items.map((item) => ({
    userId: item.userId,
    event: item.event,
  }));
}

/**
 * 不经业务命令、直接在账本里造一条退给 Requester 的分录（形如改价后
 * 取消、Dispute 的退款）：用来造出超过 PaymentIntent 可退余额的金额。
 * at 默认 NOW；「分录产生时来源集合固定」的用例要造出 Top-up 生效之前
 * / 之后的分录，显式传 at。
 */
function appendRefundEntry(
  repo: InMemoryRepository,
  jobId: string,
  requesterId: string,
  amount: number,
  at: Date = NOW,
) {
  return repo.appendLedgerEntry({
    at,
    from: `SECURED:${jobId}`,
    to: `REQUESTER:${requesterId}`,
    amount,
    jobId,
    memo: "Refund Secured Amount",
  });
}

/**
 * 不经业务命令、直接在账本里造一条新格式的 Guarantee 赔付分录（#3037，
 * 形同 warranty-claim 的 confirmDisputeVerdict / guarantee 写入）：可被
 * 退款派发挑中。claimId 形状不参与判断，用个固定的就行。
 */
function appendGuaranteePayoutEntry(
  repo: InMemoryRepository,
  jobId: string,
  requesterId: string,
  amount: number,
  at: Date = NOW,
) {
  return repo.appendLedgerEntry({
    at,
    from: "GUARANTEE",
    to: `REQUESTER:${requesterId}`,
    amount,
    jobId,
    memo: "Guarantee payout for warranty claim 0c9b6c2e-1c1d-4f4a-9f6e-2b7c8d9e0f1a",
  });
}

/**
 * 造一笔已 applied、PI 已 succeeded 的加价 Top-up（口径同
 * repository-contract 的 settledJobWithTopUps）：PI 先在 Fake 网关里
 * 建出并 succeed，再落 Top-up 记录、落 PI、转 applied。entries 传空：
 * Top-up 自己的两笔账（Secured Amount、Service Fee）不进账本，不影响
 * 退款派发扫的分录。currentPrice 是转 applied 前提条件里的 Job 现价。
 */
async function applyPaidTopUp(
  repo: InMemoryRepository,
  payments: FakePaymentGateway,
  jobId: string,
  currentPrice: number,
  topUp: { amount: number; fee: number },
  // 生效时间显式传（#2087 review）：生产走注入时钟，Fake 的 updated_at
  // 也要可预言——退款派发按「effectiveAt <= 分录 at」筛来源
  appliedAt: Date,
): Promise<{ paymentIntentId: string }> {
  const saved = await repo.savePendingTopUp({
    jobId,
    kind: "price_change",
    newPrice: currentPrice + topUp.amount,
    amount: topUp.amount,
    fee: topUp.fee,
  });
  const intent = await payments.createTopUpPaymentIntent({
    jobId,
    topUpId: saved.id,
    amount: topUp.amount + topUp.fee,
  });
  await payments.succeed(intent.id);
  await repo.setTopUpPaymentIntent(saved.id, intent.id);
  await repo.applyTopUpPriceChange(
    saved.id,
    { status: "open", price: currentPrice },
    [],
    appliedAt,
  );
  return { paymentIntentId: intent.id };
}

/**
 * 按来源的 PaymentIntent 读回补付（#3781），只取断言关心的三个字段：
 * status、退款凭据 refundReference、生效时间 appliedAt。读不到直接抛，
 * 断言不空过。
 */
async function topUpStateOf(
  repo: InMemoryRepository,
  paymentIntentId: string,
) {
  const topUp = await repo.getTopUpByPaymentIntent(paymentIntentId);
  if (topUp === undefined) {
    throw new Error(`top-up for payment intent ${paymentIntentId} not found`);
  }
  return {
    status: topUp.status,
    refundReference: topUp.refundReference,
    appliedAt: topUp.appliedAt,
  };
}

/**
 * 网关上幂等键为 `<分录 id>:<PI id>` 的那笔退款的退款号（#3781）；
 * 找不到直接抛，断言不空过。
 */
function gatewayReferenceOf(
  payments: FakePaymentGateway,
  entryId: string,
  paymentIntentId: string,
): string {
  const refund = payments.refunds.find(
    (candidate) => candidate.idempotencyKey === `${entryId}:${paymentIntentId}`,
  );
  if (refund === undefined) {
    throw new Error(`refund ${entryId}:${paymentIntentId} not found on gateway`);
  }
  return refund.reference;
}

/**
 * Stripe 对派发同步成功的退款投递 refund.created（succeeded）：同步成功
 * 的 part 派发不写事件，事件落库前它的网关状态为空、按在途算（#3981）；
 * 多轮退满的用例在两轮之间补上这一步。走 webhook 那条路（带 topUps，同
 * 生产路由），按分录 id 与 PI 找网关上那笔退款，找不到直接抛。
 */
async function deliverRefundCreated(
  repo: InMemoryRepository,
  payments: FakePaymentGateway,
  refunded: readonly { entryId: string; paymentIntentId: string }[],
  at: Date,
): Promise<void> {
  for (const { entryId, paymentIntentId } of refunded) {
    const refund = payments.refunds.find(
      (candidate) => candidate.idempotencyKey === `${entryId}:${paymentIntentId}`,
    );
    if (refund === undefined) {
      throw new Error(`refund ${entryId}:${paymentIntentId} not found on gateway`);
    }
    await recordGatewayRefundEvent(
      { repo, topUps: repo },
      {
        refundId: refund.reference,
        paymentIntentId,
        amount: refund.amount,
        status: "succeeded",
        ledgerEntryId: entryId,
        at,
      },
    );
  }
}

/**
 * 造出「作废并重新派发」的局面（REF-039）：推进一轮让这条分录真正退
 * 出去（新退款号），再让网关上这笔退款失败、落 failed 事件，等满 24 小时
 * 后作废。clock 停在作废那一刻。可以连着调：每调一次这条分录多一个
 * 作废号，之后重派的幂等键多一个作废次数（:v<n>）。
 */
async function dispatchThenFailAndVoid(
  ctx: Awaited<ReturnType<typeof setup>>,
  refund: { jobId: string; entry: LedgerEntry; intentId: string; amount: number },
): Promise<string> {
  const { clock, repo, payments, marketplace } = ctx;
  const { jobId, entry, intentId, amount } = refund;
  clock.advance(3_600_000);
  const issuedAt = clock.now();
  await marketplace.advanceToNow();
  // 未作废的退款记录只有刚发出去的这一笔（作废过的不在返回里）
  const [record] = await repo.listGatewayRefunds();
  const failedReference = record!.reference;
  payments.failRefund(failedReference);
  await repo.recordGatewayRefundEvent({
    refundId: failedReference,
    paymentIntentId: intentId,
    amount,
    origin: "platform",
    status: "failed",
    at: clock.now(),
  });
  clock.set(new Date(issuedAt.getTime() + 24 * 3_600_000));
  await marketplace.voidGatewayRefund({
    jobId,
    ledgerEntryId: entry.id,
    refundId: failedReference,
    reason: "Refund failed on Stripe",
    operatorId: "op-finance",
  });
  return failedReference;
}

/**
 * 让接下来几次网关调用按顺序拿回给定的已作废旧退款号（网关侧异常
 * 回放，#2375）：桩只拦 references 这么多次，之后不再拦，下一轮用
 * :v<n> 键真正重发。返回调用 spy，用例按它断言每轮之后的确切调用次数。
 */
function stubReplayedVoidedReferences(
  payments: FakePaymentGateway,
  /** 按调用顺序排；null 表示这一次不拦，透传给替身真正退款 */
  references: readonly (string | null)[],
) {
  // 先存下原方法：spyOn 之后 payments.refund 就是 spy 自己了
  const realRefund = payments.refund.bind(payments);
  const refundCalls = vi.spyOn(payments, "refund");
  for (const reference of references) {
    if (reference === null) {
      refundCalls.mockImplementationOnce((input) => realRefund(input));
      continue;
    }
    refundCalls.mockResolvedValueOnce({
      reference,
      status: "succeeded",
      createdAt: FAKE_REFUND_CREATED_AT,
    });
  }
  return refundCalls;
}

/** console.error 的替身（吞掉输出）；日志行用 refundLogLines 取。 */
function spyConsoleError() {
  return vi.spyOn(console, "error").mockImplementation(() => {});
}

/**
 * console.error 里带 refund 的日志行，整行、按顺序取出来比对：告警
 * 之外不许冒出别的（refund dispatch failed、uncertain 的 deferred）。
 */
function refundLogLines(error: ReturnType<typeof spyConsoleError>): string[] {
  return error.mock.calls
    .map(([message]) => String(message))
    .filter((line) => line.includes("refund"));
}

/** 退避期内跳过分录时打的那一行（#3766）：只带分录、PI 两个 id 与下一次可试时间。 */
function backoffDeferredLine(
  entryId: string,
  paymentIntentId: string,
  until: Date,
): string {
  return `refund deferred for entry ${entryId} (paymentIntent ${paymentIntentId}): replayed voided refund, backing off until ${until.toISOString()}`;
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

    // 取消写了两笔退款分录：Secured Amount 10000 与 Service Fee 500
    const refundEntries = (await marketplace.getLedger()).filter(
      (entry) => entry.to === "REQUESTER:r1",
    );
    expect(refundEntries).toHaveLength(2);

    // 每笔分录都对同一个 PaymentIntent 发了退款，金额等于分录金额
    // （不扣支付手续费），幂等键是分录 id
    expect(payments.refunds).toHaveLength(2);
    expect(
      payments.refunds.map((refund) => refund.amount).sort((a, b) => a - b),
    ).toEqual([500, 10_000]);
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

  // #1014：每轮限量（REFUND_DISPATCH_BATCH_LIMIT，这里用 deps.limit 覆盖
  // 成 2）。超出上限的分录留到下一轮继续派；同一分录的幂等键与金额不因
  // 分轮而变——和同场景不限量的一次派发逐条对齐。
  it("limit=2 时 3 条退款分录分两轮派完：第一轮正好调 2 次、是写入顺序的前两条，第二轮再调 1 次，第三轮 0 次；每条分录的幂等键和金额与不限量时一致", async () => {
    const { clock, repo, marketplace, payments } = await setup({ limit: 2 });
    const paid = [];
    for (const requesterId of ["r1", "r2", "r3"]) {
      paid.push(await publishPaid(marketplace, payments, requesterId));
    }
    // 每张 Job 各种一条退款分录，金额互不相同：断言各轮派的是写入顺序
    // 里的对应条目，不会错位。写入顺序 = 追加顺序
    const entries = [];
    for (const [index, { job }] of paid.entries()) {
      entries.push(
        await appendRefundEntry(
          repo,
          job.id,
          job.requesterId,
          1_000 * (index + 1),
        ),
      );
    }
    const refundCalls = vi.spyOn(payments, "refund");
    const callAt = (n: number) => refundCalls.mock.calls[n]?.[0];

    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    // 第一轮：正好上限 2 条，按写入顺序，各退各的 PaymentIntent
    expect(refundCalls).toHaveBeenCalledTimes(2);
    expect(callAt(0)).toMatchObject({
      idempotencyKey: entries[0]?.id,
      amount: 1_000,
      paymentIntentId: paid[0]?.intentId,
    });
    expect(callAt(1)).toMatchObject({
      idempotencyKey: entries[1]?.id,
      amount: 2_000,
      paymentIntentId: paid[1]?.intentId,
    });

    // 第二轮：剩下的 1 条接着派，幂等键与金额不变
    clock.advance(3_600_000);
    await marketplace.advanceToNow();
    expect(refundCalls).toHaveBeenCalledTimes(3);
    expect(callAt(2)).toMatchObject({
      idempotencyKey: entries[2]?.id,
      amount: 3_000,
      paymentIntentId: paid[2]?.intentId,
    });

    // 第三轮：没有待派发的了，不再调网关
    clock.advance(3_600_000);
    await marketplace.advanceToNow();
    expect(refundCalls).toHaveBeenCalledTimes(3);

    // 同场景不限量（生产走常量 50）：一轮派完，每条分录的金额顺序与
    // 分轮派发完全一致——限量只改变节奏，不改变退了什么
    const unlimited = await setup();
    const unlimitedPaid = [];
    for (const requesterId of ["r1", "r2", "r3"]) {
      unlimitedPaid.push(
        await publishPaid(
          unlimited.marketplace,
          unlimited.payments,
          requesterId,
        ),
      );
    }
    for (const [index, { job }] of unlimitedPaid.entries()) {
      await appendRefundEntry(
        unlimited.repo,
        job.id,
        job.requesterId,
        1_000 * (index + 1),
      );
    }
    unlimited.clock.advance(3_600_000);
    await unlimited.marketplace.advanceToNow();
    expect(unlimited.payments.refunds.map((refund) => refund.amount)).toEqual([
      1_000, 2_000, 3_000,
    ]);
    expect(
      refundCalls.mock.calls.map(([request]) => request.amount),
    ).toEqual(unlimited.payments.refunds.map((refund) => refund.amount));
  });

  // #1014 watch-out：同一个 PaymentIntent 的分录被限量拆到两轮时，第二轮
  // 按落库的 gateway_refunds 重算可退余额——上一轮退掉的不再可退，余额
  // 耗尽后的分录只写差额记录、不再调网关。
  it("limit=1 时同一 Job 的三条分录分三轮派完：第二轮按落库退款重算余额退满 Service Fee，第三轮余额为 0 只写差额、不再调网关", async () => {
    const { clock, repo, marketplace, payments } = await setup({ limit: 1 });
    const { job, intentId } = await publishPaid(marketplace, payments, "r1");
    await marketplace.cancelJob("r1", job.id);
    // 取消写的两条之外再种一条 500：三条合计 11000，超出 PI 实收 10500
    const extra = await appendRefundEntry(repo, job.id, "r1", 500);
    const [securedEntry, feeEntry] = (await marketplace.getLedger()).filter(
      (entry) => entry.to === "REQUESTER:r1",
    );
    if (securedEntry === undefined || feeEntry === undefined) {
      throw new Error("refund entries for r1 not found");
    }
    expect(securedEntry.amount).toBe(10_000);
    expect(feeEntry.amount).toBe(500);
    const refundCalls = vi.spyOn(payments, "refund");
    const callAt = (n: number) => refundCalls.mock.calls[n]?.[0];
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});

    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    // 第一轮：只派 Secured Amount 那条
    expect(refundCalls).toHaveBeenCalledTimes(1);
    expect(callAt(0)).toMatchObject({
      idempotencyKey: securedEntry.id,
      amount: 10_000,
      paymentIntentId: intentId,
    });

    // 第二轮：Service Fee 那条，可退余额按落库的 gateway_refunds 重算
    // （10500 − 已落库的 10000 = 500），退满 500，幂等键不变
    clock.advance(3_600_000);
    await marketplace.advanceToNow();
    expect(refundCalls).toHaveBeenCalledTimes(2);
    expect(callAt(1)).toMatchObject({
      idempotencyKey: feeEntry.id,
      amount: 500,
      paymentIntentId: intentId,
    });

    // 第三轮：余额已被前两轮退尽（可退 0），不调网关，只写差额记录
    clock.advance(3_600_000);
    await marketplace.advanceToNow();
    expect(refundCalls).toHaveBeenCalledTimes(2);
    const shortfalls = (await repo.listGatewayRefundOutcomes([job.id]))
      .shortfalls;
    expect(shortfalls).toHaveLength(1);
    expect(shortfalls[0]).toMatchObject({
      ledgerEntryId: extra.id,
      jobId: job.id,
      paymentIntentId: intentId,
      entryAmount: 500,
      refundedAmount: 0,
      shortfall: 500,
    });

    // 第四轮：差额记录是终态，这条分录不再出现在待派发里，无新动作
    clock.advance(3_600_000);
    await marketplace.advanceToNow();
    expect(refundCalls).toHaveBeenCalledTimes(2);
    expect(
      (await repo.listGatewayRefundOutcomes([job.id])).shortfalls,
    ).toHaveLength(1);
    // 第三轮取满上限 1 条、只写成差额记录：写成差额也算推进，四轮都不打
    // stalled 告警（#2225 代理验收补充）
    expect(errorLog.mock.calls.flat().join(" ")).not.toContain(
      "refund dispatch batch stalled",
    );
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
    ).toBe(10_500);
  });

  it("某一条网关退款失败时只打一次「refund dispatch failed」、其余 PaymentIntent 的分录照常派发；同一 PaymentIntent 剩下的分录本轮静默跳过，失败的那条下次 advance 连同它们一起补发，总数不重复", async () => {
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
    // 同一张 Job 的 Service Fee 分录（同一个 PaymentIntent）：本轮被挡
    const deferredEntry = (await marketplace.getLedger()).find(
      (entry) => entry.to === "REQUESTER:r1" && entry.from === "FEE",
    );
    if (deferredEntry === undefined) {
      throw new Error("fee refund entry for r1 not found");
    }

    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const refundCalls = vi.spyOn(payments, "refund").mockRejectedValueOnce(
      new Error("gateway unavailable"),
    );
    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    // 第一条失败（mockRejectedValueOnce 只拦一次）。网关调用抛错时这笔
    // 钱可能其实已经退出去、已退金额不确定：同一 PaymentIntent 剩下的
    // 分录（第一张 Job 的 Service Fee）本轮不派发、静默跳过（可重试的
    // 失败让整个 Job 进退避，不再打「refund deferred」，#3635）；另一张
    // Job 的两条照常发出。网关被调用 3 次：失败的那次，加另一张 Job 的两条
    expect(refundCalls).toHaveBeenCalledTimes(3);
    expect(payments.refunds.map((refund) => refund.amount)).toEqual([
      10_000, 500,
    ]);
    expect(
      payments.refunds.map((refund) => refund.paymentIntentId),
    ).toEqual([second.intentId, second.intentId]);

    // 日志只打失败那一条：写分录 id、job id、PaymentIntent id 与错误类型，
    // 不打金额和 message。被挡的那条没有「refund deferred」（#3635），也
    // 不打「refund succeeded but record failed」：那是退款已发出的告警
    expect(error).toHaveBeenCalledTimes(1);
    expect(error).toHaveBeenCalledWith(
      `refund dispatch failed for entry ${failedEntry.id} (job ${first.job.id}, paymentIntent ${first.intentId}): Error`,
    );
    expect(error).not.toHaveBeenCalledWith(
      `refund deferred for entry ${deferredEntry.id} (paymentIntent ${first.intentId}): refunded amount uncertain this round`,
    );
    const logged = error.mock.calls.flat().join(" ");
    expect(logged).not.toContain("refund succeeded but record failed");
    expect(logged).not.toContain("gateway unavailable");
    expect(
      withoutIds(
        logged,
        failedEntry.id,
        deferredEntry.id,
        first.job.id,
        first.intentId,
      ),
    ).not.toContain(String(failedEntry.amount));

    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    // 失败那条补发，金额不变；第一张 Job 的 Service Fee 同一轮才跟上：
    // 两张 Job 各两笔，没有重复（幂等键互不相同）
    expect(payments.refunds).toHaveLength(4);
    expect(
      payments.refunds
        .filter((refund) => refund.paymentIntentId === first.intentId)
        .map((refund) => [refund.idempotencyKey, refund.amount]),
    ).toEqual([
      [failedEntry.id, failedEntry.amount],
      [expect.any(String), 500],
    ]);
    const keys = payments.refunds.map((refund) => refund.idempotencyKey);
    expect(new Set(keys).size).toBe(4);
    // 补发成功，不再有新告警（第一轮只有一条 dispatch failed；被挡的
    // 那条没有 deferred 日志，#3635）
    expect(error).toHaveBeenCalledTimes(1);
  });

  // #2202：一轮取满上限且零推进时打 stalled 告警交值班人工处理。前两条
  // 分录持续失败（不同 PaymentIntent，互不 defer）：本轮一笔都没推进，
  // 轮末告警；第三条被上限挡住，本轮没机会派发。
  it("limit=2 时前两条分录持续失败：本轮零推进，打两条「refund dispatch failed」和一条「refund dispatch batch stalled」，第三条不被派发；告警不带金额、job id、PaymentIntent id、message", async () => {
    const { clock, repo, marketplace, payments } = await setup({ limit: 2 });
    const paid: Awaited<ReturnType<typeof publishPaid>>[] = [];
    for (const requesterId of ["r1", "r2", "r3"]) {
      paid.push(await publishPaid(marketplace, payments, requesterId));
    }
    const entries: Awaited<ReturnType<typeof appendRefundEntry>>[] = [];
    for (const [index, { job }] of paid.entries()) {
      entries.push(
        await appendRefundEntry(
          repo,
          job.id,
          job.requesterId,
          1_000 * (index + 1),
        ),
      );
    }
    // 持续失败而不是 mockRejectedValueOnce 的只失败一次：三条分录在三个
    // PaymentIntent 上，失败不会互相挡
    const refundCalls = vi
      .spyOn(payments, "refund")
      .mockImplementation(() =>
        Promise.reject(new Error("gateway unavailable")),
      );
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    // 上限 2 条都试过且都失败：第三条的 PaymentIntent / 幂等键本轮没被调
    expect(refundCalls).toHaveBeenCalledTimes(2);
    expect(
      refundCalls.mock.calls.map(([request]) => request.paymentIntentId),
    ).toEqual([paid[0]?.intentId, paid[1]?.intentId]);
    expect(
      refundCalls.mock.calls.map(([request]) => request.idempotencyKey),
    ).toEqual([entries[0]?.id, entries[1]?.id]);

    // 两条 dispatch failed 加一条 stalled，按完整文案比对：告警带的是
    // 被挡住的第一条分录 id 与本轮条数
    expect(errorLog).toHaveBeenCalledTimes(3);
    expect(errorLog).toHaveBeenCalledWith(
      `refund dispatch failed for entry ${entries[0]?.id} (job ${paid[0]?.job.id}, paymentIntent ${paid[0]?.intentId}): Error`,
    );
    expect(errorLog).toHaveBeenCalledWith(
      `refund dispatch failed for entry ${entries[1]?.id} (job ${paid[1]?.job.id}, paymentIntent ${paid[1]?.intentId}): Error`,
    );
    expect(errorLog).toHaveBeenCalledWith(
      `refund dispatch batch stalled for entry ${entries[0]?.id} (2 entries this round): no entry advanced`,
    );
    // 告警不带 job id、PaymentIntent id、message 是靠上面按完整文案的
    // 比对锁住的（整行只有分录 id 与条数）；这里再锁金额与 message：id 先去掉
    // ——UUID 可能碰巧带和金额相同的数字串，金额断言才不会被误判
    const stalledLine = errorLog.mock.calls
      .flat()
      .find((line) => line.includes("refund dispatch batch stalled"));
    if (stalledLine === undefined) {
      throw new Error("stalled alarm not logged");
    }
    const stripped = withoutIds(
      stalledLine,
      entries[0]?.id,
      paid[0]?.job.id,
      paid[1]?.job.id,
      paid[2]?.job.id,
      paid[0]?.intentId,
      paid[1]?.intentId,
      paid[2]?.intentId,
    );
    expect(stripped).not.toContain("1000");
    expect(stripped).not.toContain("2000");
    expect(stripped).not.toContain("3000");
    expect(stripped).not.toContain("gateway unavailable");

    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    // 下一轮失败的两条没落记录、还是 pending，仍然取满上限 2 条：继续零
    // 推进，告警每轮重复打，第三条继续派不出去——这正是要人工介入的
    // stalled 状态
    expect(refundCalls).toHaveBeenCalledTimes(4);
    expect(
      refundCalls.mock.calls.every(([request]) =>
        [paid[0]?.intentId, paid[1]?.intentId].includes(
          request.paymentIntentId,
        ),
      ),
    ).toBe(true);
    expect(errorLog).toHaveBeenCalledTimes(6);
  });

  // #2202：同一场景只要有一条推进（第二条落库成功）就不打 stalled 告警。
  it("limit=2 时第一条失败、第二条成功：只打一条「refund dispatch failed」，第二条已落退款记录，不打 stalled 告警；第三条仍不被派发", async () => {
    const { clock, repo, marketplace, payments } = await setup({ limit: 2 });
    const paid: Awaited<ReturnType<typeof publishPaid>>[] = [];
    for (const requesterId of ["r1", "r2", "r3"]) {
      paid.push(await publishPaid(marketplace, payments, requesterId));
    }
    const entries: Awaited<ReturnType<typeof appendRefundEntry>>[] = [];
    for (const [index, { job }] of paid.entries()) {
      entries.push(
        await appendRefundEntry(
          repo,
          job.id,
          job.requesterId,
          1_000 * (index + 1),
        ),
      );
    }
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
    // 只拦第一次调用（第一条分录的 PaymentIntent）：第二条照常发出
    const refundCalls = vi
      .spyOn(payments, "refund")
      .mockRejectedValueOnce(new Error("gateway unavailable"));
    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    expect(refundCalls).toHaveBeenCalledTimes(2);
    expect(
      refundCalls.mock.calls.map(([request]) => request.paymentIntentId),
    ).toEqual([paid[0]?.intentId, paid[1]?.intentId]);
    // 第二条已落退款记录、进已处理集合；失败的第一条不在里面
    expect(await repo.listGatewayRefundEntryIds()).toEqual(
      new Set([entries[1]?.id]),
    );

    expect(errorLog).toHaveBeenCalledTimes(1);
    expect(errorLog).toHaveBeenCalledWith(
      `refund dispatch failed for entry ${entries[0]?.id} (job ${paid[0]?.job.id}, paymentIntent ${paid[0]?.intentId}): Error`,
    );
    expect(errorLog.mock.calls.flat().join(" ")).not.toContain(
      "refund dispatch batch stalled",
    );
  });

  // #2202：refund deferred 也不算推进——同 PaymentIntent 失败后跳过的
  // 分录与 dispatch failed 一样把本轮卡成零推进。
  it("limit=2 时同一 Job 的两条分录一条失败、另一条静默跳过（不打 refund deferred）：本轮零推进，打 stalled 告警", async () => {
    const { clock, marketplace, payments } = await setup({ limit: 2 });
    const { job, intentId } = await publishPaid(marketplace, payments, "r1");
    await marketplace.cancelJob("r1", job.id);
    // 取消按写入顺序写两条退款分录：Secured Amount 在前、Service Fee 在后
    const refundEntries = (await marketplace.getLedger()).filter(
      (entry) => entry.to === "REQUESTER:r1",
    );
    expect(refundEntries).toHaveLength(2);
    const [securedEntry, feeEntry] = refundEntries;
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
    const refundCalls = vi
      .spyOn(payments, "refund")
      .mockRejectedValueOnce(new Error("gateway unavailable"));
    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    // 第一条调了网关且失败；第二条属于同一个 Job、本轮因退避静默跳过
    // （#3635：不再打「refund deferred」），没调网关。网关失败的这一轮
    // 仍按原口径判 stalled：零推进且取满上限 → stalled 告警，带的是本轮
    // 被挡住的第一条（Secured Amount 那条）的分录 id
    expect(refundCalls).toHaveBeenCalledTimes(1);
    expect(errorLog).toHaveBeenCalledTimes(2);
    expect(errorLog).toHaveBeenCalledWith(
      `refund dispatch failed for entry ${securedEntry?.id} (job ${job.id}, paymentIntent ${intentId}): Error`,
    );
    expect(errorLog).toHaveBeenCalledWith(
      `refund dispatch batch stalled for entry ${securedEntry?.id} (2 entries this round): no entry advanced`,
    );
    expect(
      errorLog.mock.calls.filter(([message]) => message.startsWith("refund deferred")),
    ).toHaveLength(0);
  });

  it("查付款记录抛错：这条分录打「refund dispatch failed」时还拿不到 PaymentIntent id，不写这个字段、也不调网关；下一轮重试补发，总数不重复", async () => {
    const { clock, repo, payments, marketplace } = await setup();
    const { job, intentId } = await publishPaid(marketplace, payments, "r1");
    await marketplace.cancelJob("r1", job.id);
    const refundEntries = (await marketplace.getLedger()).filter(
      (entry) => entry.to === "REQUESTER:r1",
    );
    expect(refundEntries).toHaveLength(2);
    // 账本按插入顺序处理：第一条（Secured Amount）查付款记录时抛错，
    // mockRejectedValueOnce 只拦这一次；第二条重新查得到
    const failedEntry = refundEntries[0];
    if (failedEntry === undefined) {
      throw new Error("refund entry for r1 not found");
    }

    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const paymentLookup = vi
      .spyOn(repo, "getJobPayment")
      .mockRejectedValueOnce(new Error("db down"));
    const refundCalls = vi.spyOn(payments, "refund");
    clock.advance(3_600_000);
    await expect(marketplace.advanceToNow()).resolves.toBeUndefined();

    // 第一条没调网关：查不到付款记录就不知道退到哪个 PaymentIntent。第二条
    // 重新查到了付款记录，照常发出
    expect(paymentLookup).toHaveBeenCalledTimes(2);
    expect(refundCalls).toHaveBeenCalledTimes(1);
    expect(
      payments.refunds.map((refund) => [
        refund.paymentIntentId,
        refund.idempotencyKey,
        refund.amount,
      ]),
    ).toEqual([[intentId, refundEntries[1]?.id, 500]]);
    // 只告警一次。PaymentIntent id 还没拿到：告警里不写这个字段，其余
    // （分录 id、job id、错误类型）照写
    expect(error).toHaveBeenCalledTimes(1);
    expect(error).toHaveBeenCalledWith(
      `refund dispatch failed for entry ${failedEntry.id} (job ${job.id}): Error`,
    );
    expect(error.mock.calls.flat().join(" ")).not.toContain("paymentIntent");
    expect(error.mock.calls.flat().join(" ")).not.toContain(intentId);

    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    // 下一轮重试：第一条补发到同一个 PaymentIntent。两条各退一次，没有
    // 重复；补发成功，不再告警
    expect(refundCalls).toHaveBeenCalledTimes(2);
    expect(payments.refunds).toHaveLength(2);
    expect(await repo.listGatewayRefundEntryIds()).toEqual(
      new Set(refundEntries.map((entry) => entry.id)),
    );
    expect(error).toHaveBeenCalledTimes(1);
  });

  it("网关退款成功但落记录失败：只打一次「refund succeeded but record failed」、不打「refund dispatch failed」，其余 PaymentIntent 的分录照常派发；同一 PaymentIntent 剩下的分录本轮跳过，下一轮同幂等键重放补落记录，不重复退款", async () => {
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
    // 同一张 Job 的 Service Fee 分录（同一个 PaymentIntent）：本轮被挡
    const deferredEntry = refundEntries.find(
      (entry) => entry.from === "FEE" && entry.jobId === first.job.id,
    );
    if (deferredEntry === undefined) {
      throw new Error("fee refund entry for r1 not found");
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

    // 三笔网关退款成功（包括落记录失败的那条）。已退金额不确定：同一
    // PaymentIntent 剩下的分录（第一张 Job 的 Service Fee）本轮不派发，
    // 打一条「refund deferred」（#1996 验收 6）；另一张 Job 的两条照常
    // 发出、记录照常落下
    expect(refundCalls).toHaveBeenCalledTimes(3);
    expect(payments.refunds).toHaveLength(3);
    expect(record).toHaveBeenCalledTimes(3);
    expect(await repo.listGatewayRefundEntryIds()).toEqual(
      new Set(
        refundEntries
          .filter((entry) => entry.jobId !== first.job.id)
          .map((entry) => entry.id),
      ),
    );
    const refunded = payments.refunds.find(
      (refund) => refund.idempotencyKey === failedEntry.id,
    );
    if (refunded === undefined) {
      throw new Error(`refund for entry ${failedEntry.id} not found`);
    }

    // 两条日志：落记录失败的新文案（和「退款没发出」的 refund dispatch
    // failed 分开），加被挡分录的「refund deferred」
    expect(error).toHaveBeenCalledTimes(2);
    expect(error).toHaveBeenCalledWith(
      `refund succeeded but record failed for entry ${failedEntry.id} (job ${first.job.id}, paymentIntent ${first.intentId}, reference ${refunded.reference}): Error`,
    );
    expect(error).toHaveBeenCalledWith(
      `refund deferred for entry ${deferredEntry.id} (paymentIntent ${first.intentId}): refunded amount uncertain this round`,
    );
    // 不写金额和 message
    const logged = error.mock.calls.flat().join(" ");
    expect(logged).not.toContain("refund dispatch failed");
    expect(logged).not.toContain(message);
    expect(
      withoutIds(
        logged,
        failedEntry.id,
        deferredEntry.id,
        first.job.id,
        first.intentId,
      ),
    ).not.toContain(String(failedEntry.amount));

    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    // 网关又收到同一个幂等键、同一个金额的退款请求（重放），没有新增
    // 退款；重放的记录补落之后，第一张 Job 的 Service Fee 才派发
    expect(refundCalls).toHaveBeenCalledTimes(5);
    expect(
      refundCalls.mock.calls
        .slice(3)
        .map(([input]) => [input.idempotencyKey, input.amount]),
    ).toEqual([
      [failedEntry.id, failedEntry.amount],
      [expect.any(String), 500],
    ]);
    expect(payments.refunds).toHaveLength(4);
    expect(await repo.listGatewayRefundEntryIds()).toEqual(
      new Set(refundEntries.map((entry) => entry.id)),
    );
    // 记录补落，落的是网关原来那笔退款的 reference：这条分录一共落了
    // 两次记录，第一次失败、这一次成功
    const recordsForFailed = record.mock.calls.filter(
      ([recorded]) => recorded.ledgerEntryId === failedEntry.id,
    );
    expect(recordsForFailed).toHaveLength(2);
    expect(recordsForFailed[1]).toEqual([
      {
        ledgerEntryId: failedEntry.id,
        jobId: first.job.id,
        paymentIntentId: first.intentId,
        amount: failedEntry.amount,
        reference: refunded.reference,
        createdAt: expect.any(Date),
      },
    ]);
    // 补落以后不再有新告警（第一轮的一条 record failed、一条 deferred
    // 保持不变）
    expect(error).toHaveBeenCalledTimes(2);
  });

  it("没有付款记录、付款记录还没有 PaymentIntent id 的 Job，以及带 by operator 的旧格式 Guarantee 赔付分录：跳过，不退款也不落记录", async () => {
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

    // #3035 之前带 by operator 的旧格式 Guarantee 赔付分录：存量截止，
    // 即使 Job 付过款也不派发
    const paid = await publishPaid(marketplace, payments, "r1");
    await repo.appendLedgerEntry({
      at: NOW,
      from: "GUARANTEE",
      to: "REQUESTER:r1",
      amount: 5_000,
      jobId: paid.job.id,
      memo: "Guarantee payout for warranty claim c1 by operator op1",
    });

    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    expect(payments.refunds).toEqual([]);
    expect((await repo.listGatewayRefundEntryIds()).size).toBe(0);
    // 是跳过不是失败：不写错误日志（失败会按条兜住并记日志）
    expect(error).not.toHaveBeenCalled();
  });
});

describe("refundDispatchRule 纳入 Guarantee 赔付分录（#3037）", () => {
  it("新格式 Guarantee 赔付分录按原路径原路退回该 Job 的 PaymentIntent，金额等于分录金额并落记录；再推一轮不重复退款", async () => {
    const { clock, repo, payments, marketplace } = await setup();
    const { job, intentId } = await publishPaid(marketplace, payments, "r1");
    const entry = await appendGuaranteePayoutEntry(repo, job.id, "r1", 5_000);
    const refundCalls = vi.spyOn(payments, "refund");

    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    // Guarantee 赔付平台余额出资，但退款仍走这条 Job 的 PaymentIntent，
    // 幂等键、metadata.ledgerEntryId 与普通退款分录同一套
    expect(refundCalls).toHaveBeenCalledTimes(1);
    expect(refundCalls.mock.calls[0]?.[0]).toMatchObject({
      paymentIntentId: intentId,
      amount: 5_000,
      idempotencyKey: entry.id,
      ledgerEntryId: entry.id,
    });
    const [record] = await repo.listGatewayRefunds();
    expect(record).toMatchObject({
      ledgerEntryId: entry.id,
      jobId: job.id,
      paymentIntentId: intentId,
      amount: 5_000,
    });

    clock.advance(3_600_000);
    await marketplace.advanceToNow();
    expect(refundCalls).toHaveBeenCalledTimes(1);
    expect(payments.refunds).toHaveLength(1);
  });

  it("新格式 Guarantee 赔付分录超过 PaymentIntent 可退余额：封顶到可退余额，差额写一条 shortfall 并告警", async () => {
    const { clock, repo, payments, marketplace } = await setup();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const { job, intentId } = await publishPaid(marketplace, payments, "r1");
    // 已收 10_500，赔付分录要退 12_000：只退 10_500，差额 1_500 写 shortfall
    const entry = await appendGuaranteePayoutEntry(repo, job.id, "r1", 12_000);
    const shortfallRecord = vi.spyOn(repo, "recordGatewayRefundShortfall");

    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    expect(shortfallRecord).toHaveBeenCalledTimes(1);
    expect(shortfallRecord).toHaveBeenCalledWith({
      ledgerEntryId: entry.id,
      jobId: job.id,
      paymentIntentId: intentId,
      entryAmount: 12_000,
      refundedAmount: 10_500,
      shortfall: 1_500,
    });
    expect(error).toHaveBeenCalledWith(
      `refund capped for entry ${entry.id} (job ${job.id}, paymentIntent ${intentId}): shortfall recorded for manual handling`,
    );

    // 下一轮不再派发：shortfall 是终止状态
    clock.advance(3_600_000);
    await marketplace.advanceToNow();
    expect(shortfallRecord).toHaveBeenCalledTimes(1);
    expect(payments.refunds.map((refund) => refund.amount)).toEqual([10_500]);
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

  it("退款分录超过 PaymentIntent 可退余额：只向网关退可退余额，差额写一条差额记录并告警一次；其余分录照常派发，第二轮 advance 网关调用次数和日志条数都不增加", async () => {
    const { clock, repo, payments, marketplace } = await setup();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const first = await publishPaid(marketplace, payments, "r1");
    const second = await publishPaid(marketplace, payments, "r2");
    // 已收 10500，分录要退 12000（加价部分不在 PaymentIntent 上）
    const over = await appendRefundEntry(
      repo,
      first.job.id,
      "r1",
      12_000,
    );
    await marketplace.cancelJob("r2", second.job.id);
    const refundCalls = vi.spyOn(payments, "refund");
    const shortfallRecord = vi.spyOn(repo, "recordGatewayRefundShortfall");

    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    // 网关只收到可退余额 10500；幂等键和 metadata 仍是这条分录的 id
    expect(refundCalls).toHaveBeenCalledTimes(3);
    expect(refundCalls).toHaveBeenCalledWith({
      paymentIntentId: first.intentId,
      amount: 10_500,
      idempotencyKey: over.id,
      ledgerEntryId: over.id,
    });
    const [gatewayRefund] = payments.refunds.filter(
      (refund) => refund.paymentIntentId === first.intentId,
    );
    if (gatewayRefund === undefined) {
      throw new Error(`refund for entry ${over.id} not found`);
    }
    // gateway_refunds 记的是实际退出去的金额
    expect(
      (await repo.listGatewayRefunds()).filter(
        (record) => record.paymentIntentId === first.intentId,
      ),
    ).toEqual([
      {
        ledgerEntryId: over.id,
        jobId: first.job.id,
        paymentIntentId: first.intentId,
        amount: 10_500,
        reference: gatewayRefund.reference,
        createdAt: expect.any(Date),
      },
    ]);
    // 差额 1500 写一条 gateway_refund_shortfalls（终止状态）
    expect(shortfallRecord).toHaveBeenCalledTimes(1);
    expect(shortfallRecord).toHaveBeenCalledWith({
      ledgerEntryId: over.id,
      jobId: first.job.id,
      paymentIntentId: first.intentId,
      entryAmount: 12_000,
      refundedAmount: 10_500,
      shortfall: 1_500,
    });
    // 三条分录（超额的这条 + 另一张 Job 的两条）都处理完了
    const refundEntries = (await marketplace.getLedger()).filter((entry) =>
      entry.to.startsWith("REQUESTER:"),
    );
    expect(refundEntries).toHaveLength(3);
    expect(await repo.listGatewayRefundEntryIds()).toEqual(
      new Set(refundEntries.map((entry) => entry.id)),
    );

    // 只告警一次，文案和「refund dispatch failed」区分得开
    expect(error).toHaveBeenCalledTimes(1);
    expect(error).toHaveBeenCalledWith(
      `refund capped for entry ${over.id} (job ${first.job.id}, paymentIntent ${first.intentId}): shortfall recorded for manual handling`,
    );
    const logged = error.mock.calls.flat().join(" ");
    expect(logged).not.toContain("refund dispatch failed");
    // 不写金额和 message：去掉 id 以后日志里没有数字
    expect(withoutIds(logged, over.id, first.job.id, first.intentId)).not.toMatch(
      /\d/,
    );

    // 另一张 Job 的两条分录不受影响，照常全额退回
    expect(
      payments.refunds
        .filter((refund) => refund.paymentIntentId === second.intentId)
        .reduce((sum, refund) => sum + refund.amount, 0),
    ).toBe(10_500);

    // 第二轮：这条分录不再派发，网关调用次数和日志条数都不增加
    clock.advance(3_600_000);
    await marketplace.advanceToNow();
    expect(refundCalls).toHaveBeenCalledTimes(3);
    expect(error).toHaveBeenCalledTimes(1);
    expect(shortfallRecord).toHaveBeenCalledTimes(1);
  });
});

describe("refundDispatchRule 封顶到 PaymentIntent 可退余额（决定 1B，#1037）", () => {
  it("同一 PaymentIntent 两条分录：第一条全额退，第二条按扣掉本轮已退金额后的余额只退剩余部分，差额写一条差额记录", async () => {
    const { clock, repo, payments, marketplace } = await setup();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const { job, intentId } = await publishPaid(marketplace, payments, "r1");
    // 已收 10500；两条退款分录合计 16000，都落在这一个 PaymentIntent 上
    const first = await appendRefundEntry(repo, job.id, "r1", 8_000);
    const second = await appendRefundEntry(repo, job.id, "r1", 8_000);
    const refundCalls = vi.spyOn(payments, "refund");
    const shortfallRecord = vi.spyOn(repo, "recordGatewayRefundShortfall");

    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    // 第一条全额退 8000；第二条的可退余额是 10500 - 8000 = 2500（本轮刚
    // 退出去的 8000 也要算进去），只退 2500。多退的话网关会按超额拒绝
    expect(
      refundCalls.mock.calls.map(([input]) => [input.idempotencyKey, input.amount]),
    ).toEqual([
      [first.id, 8_000],
      [second.id, 2_500],
    ]);
    expect(payments.refunds.map((refund) => refund.amount)).toEqual([8_000, 2_500]);
    // gateway_refunds 两条都记实际退出去的金额
    expect(await repo.listGatewayRefunds()).toEqual([
      {
        ledgerEntryId: first.id,
        jobId: job.id,
        paymentIntentId: intentId,
        amount: 8_000,
        reference: payments.refunds[0]?.reference,
        createdAt: expect.any(Date),
      },
      {
        ledgerEntryId: second.id,
        jobId: job.id,
        paymentIntentId: intentId,
        amount: 2_500,
        reference: payments.refunds[1]?.reference,
        createdAt: expect.any(Date),
      },
    ]);
    // 只有被封顶的第二条有差额记录：8000 - 2500 = 5500
    expect(shortfallRecord).toHaveBeenCalledTimes(1);
    expect(shortfallRecord).toHaveBeenCalledWith({
      ledgerEntryId: second.id,
      jobId: job.id,
      paymentIntentId: intentId,
      entryAmount: 8_000,
      refundedAmount: 2_500,
      shortfall: 5_500,
    });
    // 告警也只有第二条那一次
    expect(error).toHaveBeenCalledTimes(1);
    expect(error).toHaveBeenCalledWith(
      `refund capped for entry ${second.id} (job ${job.id}, paymentIntent ${intentId}): shortfall recorded for manual handling`,
    );
  });

  // #2129：网关外退款事件（Stripe 后台手工退、没登记）也扣可退余额
  it("首次付款上有一笔网关外退款事件：退款分录按「实收 − 已退 − 外部退款」封顶，网关只调一次，差额写一条差额记录（#2129）", async () => {
    const { clock, repo, payments, marketplace } = await setup();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const { job, intentId } = await publishPaid(marketplace, payments, "r1");
    await repo.recordGatewayRefundEvent({
      refundId: "re_manual_2129",
      paymentIntentId: intentId,
      amount: 3_000,
      origin: "external",
      status: "succeeded",
      at: NOW,
    });
    const entry = await appendRefundEntry(repo, job.id, "r1", 8_000);
    const refundCalls = vi.spyOn(payments, "refund");

    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    // 10_500 − 3_000 = 7_500；不扣外部退款的话会照 8_000 去退（Stripe 拒）
    expect(
      refundCalls.mock.calls.map(([input]) => [
        input.paymentIntentId,
        input.idempotencyKey,
        input.amount,
      ]),
    ).toEqual([[intentId, entry.id, 7_500]]);
    expect(await repo.listGatewayRefunds()).toEqual([
      {
        ledgerEntryId: entry.id,
        jobId: job.id,
        paymentIntentId: intentId,
        amount: 7_500,
        reference: payments.refunds[0]?.reference,
        createdAt: expect.any(Date),
      },
    ]);
    expect((await repo.listGatewayRefundOutcomes([job.id])).shortfalls).toEqual([
      {
        ledgerEntryId: entry.id,
        jobId: job.id,
        paymentIntentId: intentId,
        entryAmount: 8_000,
        refundedAmount: 7_500,
        shortfall: 500,
      },
    ]);
    expect(error).toHaveBeenCalledTimes(1);
    expect(error).toHaveBeenCalledWith(
      `refund capped for entry ${entry.id} (job ${job.id}, paymentIntent ${intentId}): shortfall recorded for manual handling`,
    );
  });

  it("付款记录带支付手续费（paymentFee > 0）：可退上限按三项合计（price + fee + paymentFee），分录等于三项合计时全额退、无差额记录（#2958）", async () => {
    const { clock, repo, payments, marketplace } = await setup();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    // 直接造「付款记录带支付手续费」的已付款单（收费接入前发布走不到，
    // 核对口径用 paymentFee > 0 的记录造）：三项合计 10_000 + 500 + 370
    const job = await repo.saveJobAwaitingPayment(
      {
        requesterId: "r1",
        title: "Move a fridge",
        description: { text: "Fridge move", lang: "en" },
        price: 10_000,
        timeWindow: {
          start: START,
          end: new Date("2026-12-09T12:00:00.000Z"),
        },
        status: "pendingPayment" as const,
        publishedAt: NOW,
      },
      { price: 10_000, fee: 500, paymentFee: 370 },
    );
    const intent = await payments.createPaymentIntent({
      jobId: job.id,
      amount: 10_870,
    });
    await repo.setJobPaymentIntent(job.id, intent.id);
    await payments.succeed(intent.id);
    await marketplace.confirmJobPayment(job.id, intent.id);
    // 退款分录恰好等于三项合计：可退上限包含支付手续费才能全额退出
    const entry = await appendRefundEntry(repo, job.id, "r1", 10_870);
    const shortfallRecord = vi.spyOn(repo, "recordGatewayRefundShortfall");

    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    expect(payments.refunds).toEqual([
      {
        paymentIntentId: intent.id,
        amount: 10_870,
        idempotencyKey: entry.id,
        ledgerEntryId: entry.id,
        reference: expect.any(String),
      },
    ]);
    expect(await repo.listGatewayRefunds()).toEqual([
      {
        ledgerEntryId: entry.id,
        jobId: job.id,
        paymentIntentId: intent.id,
        amount: 10_870,
        reference: payments.refunds[0]?.reference,
        createdAt: expect.any(Date),
      },
    ]);
    // 上限够：不写差额记录、不告警
    expect(shortfallRecord).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
  });

  // #2129 / #1996 人的决定：refund.failed 回扣、不自动重新派发
  it("已登记的平台退款收到 failed 事件：下一轮不给这条分录重发，同一 PaymentIntent 后面的分录的可退余额把失败的那笔加回来（#2129）", async () => {
    const { clock, repo, payments, marketplace } = await setup();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const { job, intentId } = await publishPaid(marketplace, payments, "r1");
    const failedEntry = await appendRefundEntry(repo, job.id, "r1", 4_000);
    clock.advance(3_600_000);
    await marketplace.advanceToNow();
    const failedReference = payments.refunds[0]!.reference;
    expect(payments.refunds.map((refund) => refund.amount)).toEqual([4_000]);
    // 网关上这笔退款失败、钱回到 PI；webhook 落一条 failed 事件
    payments.failRefund(failedReference);
    await repo.recordGatewayRefundEvent({
      refundId: failedReference,
      paymentIntentId: intentId,
      amount: 4_000,
      origin: "platform",
      status: "failed",
      at: clock.now(),
    });

    const laterEntry = await appendRefundEntry(repo, job.id, "r1", 10_000, clock.now());
    const refundCalls = vi.spyOn(payments, "refund");
    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    // 可退余额 10_500 − (4_000 − 4_000) = 10_500：后面的分录全额退，
    // 不加回的话只能退 6_500、写差额。失败那条不重发（调用里没有它）
    expect(
      refundCalls.mock.calls.map(([input]) => [input.idempotencyKey, input.amount]),
    ).toEqual([[laterEntry.id, 10_000]]);
    expect(
      (await repo.listGatewayRefunds()).map((record) => [
        record.ledgerEntryId,
        record.amount,
      ]),
    ).toEqual([
      [failedEntry.id, 4_000],
      [laterEntry.id, 10_000],
    ]);
    expect((await repo.listGatewayRefundOutcomes([job.id])).shortfalls).toEqual([]);
    expect(error).not.toHaveBeenCalled();

    // 再推一轮：两条都已处理，不再调网关
    clock.advance(3_600_000);
    await marketplace.advanceToNow();
    expect(refundCalls).toHaveBeenCalledTimes(1);
  });

  it("平台退款收到 failed 事件、满 24 小时后作废（#2345）：下一轮给这条分录按原路径发起新退款并落新行（网关幂等键已过期），再下一轮不再退款；网关退款调用合计恰好两次，refunded 只算新的那一笔", async () => {
    const { clock, repo, payments, marketplace } = await setup();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const refundCalls = vi.spyOn(payments, "refund");
    const { job, intentId } = await publishPaid(marketplace, payments, "r1");
    const entry = await appendRefundEntry(repo, job.id, "r1", 4_000);

    // 第一轮派发：原路径落 gateway_refunds 的 createdAt 取派发时注入的
    // now（与拆分路径一致），不再需要把系统时间对齐到替身时钟
    clock.advance(3_600_000);
    const issuedAt = clock.now();
    await marketplace.advanceToNow();
    const [firstRecord] = await repo.listGatewayRefunds();
    expect(firstRecord).toMatchObject({
      ledgerEntryId: entry.id,
      amount: 4_000,
      createdAt: issuedAt,
    });
    const failedReference = firstRecord!.reference;

    payments.failRefund(failedReference);
    await repo.recordGatewayRefundEvent({
      refundId: failedReference,
      paymentIntentId: intentId,
      amount: 4_000,
      origin: "platform",
      status: "failed",
      at: clock.now(),
    });

    // 作废之前：失败的那笔仍占着这条分录，不重发
    clock.advance(3_600_000);
    await marketplace.advanceToNow();
    expect(refundCalls).toHaveBeenCalledTimes(1);

    // 满 24 小时作废；Stripe 的幂等键此时已过期
    clock.set(new Date(issuedAt.getTime() + 24 * 3_600_000));
    await marketplace.voidGatewayRefund({
      jobId: job.id,
      ledgerEntryId: entry.id,
      refundId: failedReference,
      reason: "Refund failed on Stripe",
      operatorId: "op-finance",
    });
    payments.expireIdempotencyKeys();

    clock.advance(3_600_000);
    const reissuedAt = clock.now();
    await marketplace.advanceToNow();

    expect(refundCalls).toHaveBeenCalledTimes(2);
    // 作废一次后重派：幂等键带 :v1 后缀（REF-039），Stripe 当成新请求
    // 真正重退，不再撞 idempotency_error
    expect(refundCalls.mock.calls[1]?.[0]).toMatchObject({
      paymentIntentId: intentId,
      amount: 4_000,
      idempotencyKey: `${entry.id}:v1`,
    });
    const records = await repo.listGatewayRefunds();
    expect(records).toHaveLength(1);
    // 重新派发落的新行同样取派发轮注入的 now
    expect(records[0]).toMatchObject({
      ledgerEntryId: entry.id,
      amount: 4_000,
      createdAt: reissuedAt,
    });
    expect(records[0]!.reference).not.toBe(failedReference);
    expect(payments.refunds.map((refund) => refund.reference)).toEqual([
      failedReference,
      records[0]!.reference,
    ]);

    // 再下一轮：分录已有新的未作废行，不再调网关
    clock.advance(3_600_000);
    await marketplace.advanceToNow();
    expect(refundCalls).toHaveBeenCalledTimes(2);

    // 失败并作废的旧退款不算已退：refunded 只是新的那一笔
    const sources = (await repo.getJobFundingSources([job.id])).get(job.id)!;
    expect(sources).toHaveLength(1);
    expect(sources[0]).toMatchObject({
      paymentIntentId: intentId,
      refunded: 4_000,
    });
    // 跨过 Job 的时间窗口后到期规则会打自己的日志（与本用例无关）；退款
    // 派发不应告警
    expect(
      error.mock.calls.filter(([message]) => String(message).includes("refund")),
    ).toEqual([]);
  });

  it("作废 2 次后重派：幂等键是 <分录 id>:v2（REF-039），每次作废各推一位；网关退款调用合计三次", async () => {
    const { clock, repo, payments, marketplace } = await setup();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const refundCalls = vi.spyOn(payments, "refund");
    const { job, intentId } = await publishPaid(marketplace, payments, "r1");
    const entry = await appendRefundEntry(repo, job.id, "r1", 4_000);

    // 把当前未作废的退款改成 failed、记 failed 事件、满 24 小时作废
    const failAndVoid = async () => {
      const [record] = await repo.listGatewayRefunds();
      const reference = record!.reference;
      payments.failRefund(reference);
      await repo.recordGatewayRefundEvent({
        refundId: reference,
        paymentIntentId: intentId,
        amount: 4_000,
        origin: "platform",
        status: "failed",
        at: clock.now(),
      });
      clock.set(new Date(clock.now().getTime() + 24 * 3_600_000));
      await marketplace.voidGatewayRefund({
        jobId: job.id,
        ledgerEntryId: entry.id,
        refundId: reference,
        reason: "Refund failed on Stripe",
        operatorId: "op-finance",
      });
    };

    clock.advance(3_600_000);
    await marketplace.advanceToNow();
    await failAndVoid();

    // 作废 1 次后重派：:v1
    clock.advance(3_600_000);
    await marketplace.advanceToNow();
    expect(refundCalls).toHaveBeenCalledTimes(2);
    expect(refundCalls.mock.calls[1]?.[0]).toMatchObject({
      paymentIntentId: intentId,
      idempotencyKey: `${entry.id}:v1`,
    });
    await failAndVoid();

    // 作废 2 次后重派：:v2
    clock.advance(3_600_000);
    await marketplace.advanceToNow();
    expect(refundCalls).toHaveBeenCalledTimes(3);
    expect(refundCalls.mock.calls[2]?.[0]).toMatchObject({
      paymentIntentId: intentId,
      amount: 4_000,
      idempotencyKey: `${entry.id}:v2`,
    });
    expect(
      error.mock.calls.filter(([message]) => String(message).includes("refund")),
    ).toEqual([]);
  });

  it("作废后当轮就用 :v1 键真正重退（幂等键没过期、不调 expireIdempotencyKeys，REF-039）：网关落一笔新退款、分录落新行，不再等键过期", async () => {
    const { clock, repo, payments, marketplace } = await setup();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const refundCalls = vi.spyOn(payments, "refund");
    const { job, intentId } = await publishPaid(marketplace, payments, "r1");
    const entry = await appendRefundEntry(repo, job.id, "r1", 4_000);

    clock.advance(3_600_000);
    const issuedAt = clock.now();
    await marketplace.advanceToNow();
    const [firstRecord] = await repo.listGatewayRefunds();
    const failedReference = firstRecord!.reference;
    payments.failRefund(failedReference);
    await repo.recordGatewayRefundEvent({
      refundId: failedReference,
      paymentIntentId: intentId,
      amount: 4_000,
      origin: "platform",
      status: "failed",
      at: clock.now(),
    });

    // 满 24 小时作废；不调 expireIdempotencyKeys：Stripe 侧的键还没清理
    clock.set(new Date(issuedAt.getTime() + 24 * 3_600_000));
    await marketplace.voidGatewayRefund({
      jobId: job.id,
      ledgerEntryId: entry.id,
      refundId: failedReference,
      reason: "Refund failed on Stripe",
      operatorId: "op-finance",
    });

    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    // 重派的键带 :v1，Stripe 当成新请求真正重退：网关上有两笔、站内落
    // 新行，不用等 24 小时键过期
    expect(refundCalls).toHaveBeenCalledTimes(2);
    expect(refundCalls.mock.calls[1]?.[0]).toMatchObject({
      paymentIntentId: intentId,
      amount: 4_000,
      idempotencyKey: `${entry.id}:v1`,
    });
    expect(payments.refunds).toHaveLength(2);
    expect(payments.refunds[1]!.reference).not.toBe(failedReference);
    const records = await repo.listGatewayRefunds();
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      ledgerEntryId: entry.id,
      amount: 4_000,
    });
    expect(records[0]!.reference).toBe(payments.refunds[1]!.reference);
    // 分录已处理完，不再待派发
    expect(
      (await repo.listPendingRefundEntries(100)).map((pending) => pending.id),
    ).not.toContain(entry.id);
    expect(
      error.mock.calls.filter(([message]) => String(message).includes("refund")),
    ).toEqual([]);
  });

  it("作废后 :v1 重派落库前崩溃、下一轮重试（REF-039）：两轮都用同一把 :v1 键，网关只多出一笔新退款，不重复退款", async () => {
    const { clock, repo, payments, marketplace } = await setup();
    vi.spyOn(console, "error").mockImplementation(() => {});
    const refundCalls = vi.spyOn(payments, "refund");
    const { job, intentId } = await publishPaid(marketplace, payments, "r1");
    const entry = await appendRefundEntry(repo, job.id, "r1", 4_000);
    clock.advance(3_600_000);
    const issuedAt = clock.now();
    await marketplace.advanceToNow();
    const failedReference = (await repo.listGatewayRefunds())[0]!.reference;
    payments.failRefund(failedReference);
    await repo.recordGatewayRefundEvent({
      refundId: failedReference,
      paymentIntentId: intentId,
      amount: 4_000,
      origin: "platform",
      status: "failed",
      at: clock.now(),
    });
    clock.set(new Date(issuedAt.getTime() + 24 * 3_600_000));
    await marketplace.voidGatewayRefund({
      jobId: job.id,
      ledgerEntryId: entry.id,
      refundId: failedReference,
      reason: "Refund failed on Stripe",
      operatorId: "op-finance",
    });

    // 网关已退、落库失败（模拟进程在 Stripe 调用后、写库前崩溃），下一轮重试
    vi.spyOn(repo, "recordGatewayRefund").mockRejectedValueOnce(
      new Error("crash"),
    );
    clock.advance(3_600_000);
    await marketplace.advanceToNow().catch(() => {});
    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    const keys = refundCalls.mock.calls
      .slice(1)
      .map(([input]) => input.idempotencyKey);
    expect(keys.length).toBeGreaterThanOrEqual(2);
    expect(new Set(keys)).toEqual(new Set([`${entry.id}:v1`]));
    expect(payments.refunds).toHaveLength(2);
    const records = await repo.listGatewayRefunds();
    expect(records).toHaveLength(1);
    expect(records[0]!.reference).toBe(payments.refunds[1]!.reference);
  });

  it("作废后网关异常回放已作废的旧退款号（#2375）：原路径不写 gateway_refunds、打一条 refund-replayed-voided 告警、分录留在待派发；下一轮重发落新行、告警不再增加", async () => {
    const { clock, repo, payments, marketplace } = await setup();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const refundCalls = vi.spyOn(payments, "refund");
    const { job, intentId } = await publishPaid(marketplace, payments, "r1");
    const entry = await appendRefundEntry(repo, job.id, "r1", 4_000);

    clock.advance(3_600_000);
    const issuedAt = clock.now();
    await marketplace.advanceToNow();
    const [firstRecord] = await repo.listGatewayRefunds();
    const failedReference = firstRecord!.reference;
    payments.failRefund(failedReference);
    await repo.recordGatewayRefundEvent({
      refundId: failedReference,
      paymentIntentId: intentId,
      amount: 4_000,
      origin: "platform",
      status: "failed",
      at: clock.now(),
    });

    clock.set(new Date(issuedAt.getTime() + 24 * 3_600_000));
    await marketplace.voidGatewayRefund({
      jobId: job.id,
      ledgerEntryId: entry.id,
      refundId: failedReference,
      reason: "Refund failed on Stripe",
      operatorId: "op-finance",
    });
    // 不调 expireIdempotencyKeys 也无所谓：重派的键带 :v1 后缀（REF-039），
    // Fake 网关不会再按原键重放旧退款号。这个分支兜的是网关侧异常回放
    // 旧号的情形（#2375），用桩直接返回旧号触发
    refundCalls.mockResolvedValueOnce({
      reference: failedReference,
      status: "succeeded",
      createdAt: FAKE_REFUND_CREATED_AT,
    });

    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    // 网关确实被调用、拿回的是旧号（重放不往 payments.refunds 追加）
    expect(refundCalls).toHaveBeenCalledTimes(2);
    expect(refundCalls.mock.calls[1]?.[0]).toMatchObject({
      paymentIntentId: intentId,
      idempotencyKey: `${entry.id}:v1`,
    });
    await expect(refundCalls.mock.results[1]!.value).resolves.toMatchObject({
      reference: failedReference,
    });
    expect(payments.refunds).toHaveLength(1);
    // 没有落新的未作废行、没写差额
    expect(await repo.listGatewayRefunds()).toEqual([]);
    expect(
      (await repo.listGatewayRefundOutcomes([job.id])).shortfalls,
    ).toEqual([]);
    // 告警整行固定文案、恰好一次，只带三个 id
    const alertLine = `[ops-alert] refund-replayed-voided ledgerEntryId=${entry.id} jobId=${job.id} paymentIntentId=${intentId}`;
    expect(
      error.mock.calls.filter((call) => call[0] === alertLine),
    ).toHaveLength(1);
    expect(
      error.mock.calls.filter(([message]) => String(message).includes("refund")),
    ).toEqual([[alertLine]]);
    // 分录仍在待派发
    expect(
      (await repo.listPendingRefundEntries(100)).map((pending) => pending.id),
    ).toContain(entry.id);

    // 下一轮重试：桩只拦一次，:v1 键真正重发并落新行，告警次数不变
    clock.advance(3_600_000);
    await marketplace.advanceToNow();
    expect(refundCalls).toHaveBeenCalledTimes(3);
    const records = await repo.listGatewayRefunds();
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ ledgerEntryId: entry.id, amount: 4_000 });
    expect(records[0]!.reference).not.toBe(failedReference);
    expect(
      error.mock.calls.filter((call) => call[0] === alertLine),
    ).toHaveLength(1);
    expect(
      (await repo.listPendingRefundEntries(100)).map((pending) => pending.id),
    ).not.toContain(entry.id);
  });

  it("网关回放已作废旧退款号不标 uncertain（#2389 代理验收补充）：同一 PaymentIntent 上后面的分录本轮照常派发、落记录", async () => {
    const { clock, repo, payments, marketplace } = await setup();
    vi.spyOn(console, "error").mockImplementation(() => {});
    const refundCalls = vi.spyOn(payments, "refund");
    const { job, intentId } = await publishPaid(marketplace, payments, "r1");
    const entry = await appendRefundEntry(repo, job.id, "r1", 4_000);

    clock.advance(3_600_000);
    const issuedAt = clock.now();
    await marketplace.advanceToNow();
    const [firstRecord] = await repo.listGatewayRefunds();
    const failedReference = firstRecord!.reference;
    payments.failRefund(failedReference);
    await repo.recordGatewayRefundEvent({
      refundId: failedReference,
      paymentIntentId: intentId,
      amount: 4_000,
      origin: "platform",
      status: "failed",
      at: clock.now(),
    });
    clock.set(new Date(issuedAt.getTime() + 24 * 3_600_000));
    await marketplace.voidGatewayRefund({
      jobId: job.id,
      ledgerEntryId: entry.id,
      refundId: failedReference,
      reason: "Refund failed on Stripe",
      operatorId: "op-finance",
    });
    // 同一 PaymentIntent 上、排在被重放分录之后的另一条分录。重派的键
    // 带 :v1 后缀后 Fake 网关不会重放了，用桩让这条分录拿回旧号、触发
    // 重放识别（#2389）
    refundCalls.mockResolvedValueOnce({
      reference: failedReference,
      status: "succeeded",
      createdAt: FAKE_REFUND_CREATED_AT,
    });
    const later = await appendRefundEntry(repo, job.id, "r1", 500, clock.now());

    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    const records = await repo.listGatewayRefunds();
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      ledgerEntryId: later.id,
      paymentIntentId: intentId,
      amount: 500,
    });
    const pending = (await repo.listPendingRefundEntries(100)).map(
      (item) => item.id,
    );
    expect(pending).toContain(entry.id);
    expect(pending).not.toContain(later.id);
  });

  it("已作废退款号重放的告警限频与退避（#3766）：同一分录连续命中同一个作废号，一小时内只告警一条、网关调用按 10/20/40 分钟退避并封顶 1 小时；停掉重放后到点用同一把键真正重发并落记录", async () => {
    const ctx = await setup();
    const { clock, repo, payments, marketplace } = ctx;
    const error = spyConsoleError();
    const { job, intentId } = await publishPaid(marketplace, payments, "r1");
    const entry = await appendRefundEntry(repo, job.id, "r1", 4_000);
    const failedReference = await dispatchThenFailAndVoid(ctx, {
      jobId: job.id,
      entry,
      intentId,
      amount: 4_000,
    });
    // 前五次重试网关都异常回放旧退款号，之后不再拦
    const refundCalls = stubReplayedVoidedReferences(
      payments,
      Array.from({ length: 5 }, () => failedReference),
    );
    const alertLine = `[ops-alert] refund-replayed-voided ledgerEntryId=${entry.id} jobId=${job.id} paymentIntentId=${intentId}`;
    const MINUTE = 60_000;

    // 第一次命中：立即告警
    clock.advance(3_600_000);
    const firstHitAt = clock.now();
    await marketplace.advanceToNow();
    expect(refundCalls).toHaveBeenCalledTimes(1);
    let expectedLines = [alertLine];
    expect(refundLogLines(error)).toEqual(expectedLines);
    // 退避期内这一行只带分录、PI 两个 id 和下一次可试时间，不含告警 key
    const skipped = (minutes: number) =>
      backoffDeferredLine(
        entry.id,
        intentId,
        new Date(firstHitAt.getTime() + minutes * MINUTE),
      );
    /** 拨 stepMs 跑一轮，断言这一轮之后的确切调用次数与带 refund 的日志行 */
    const runRound = async (
      stepMs: number,
      expectedCalls: number,
      newLines: string[] = [],
    ) => {
      clock.advance(stepMs);
      await marketplace.advanceToNow();
      expectedLines = [...expectedLines, ...newLines];
      expect(refundCalls).toHaveBeenCalledTimes(expectedCalls);
      expect(refundLogLines(error)).toEqual(expectedLines);
    };

    // 退避 10 分钟：到点前 1 毫秒都不调网关，每轮只打一行 deferred
    await runRound(10_000, 1, [skipped(10)]);
    await runRound(10 * MINUTE - 10_000 - 1, 1, [skipped(10)]);
    // 第二次命中（+10 分钟）：告警窗口内不再告警，下次 20 分钟后
    await runRound(1, 2);
    await runRound(20 * MINUTE - 1, 2, [skipped(30)]);
    // 第三次命中（+30 分钟）：窗口内真调并命中 3 次，告警仍只有一条
    await runRound(1, 3);
    await runRound(40 * MINUTE - 1, 3, [skipped(70)]);
    // 第四次命中（+70 分钟）：距上一次告警满一小时，再告警一条；再翻倍
    // 是 80 分钟，封顶 1 小时
    await runRound(1, 4, [alertLine]);
    await runRound(60 * MINUTE - 1, 4, [skipped(130)]);
    // 第五次命中（+130 分钟）：又满一小时，第三条告警
    await runRound(1, 5, [alertLine]);
    await runRound(60 * MINUTE - 1, 5, [skipped(190)]);

    // 桩已用完：到点后真正重发并落记录，不再告警
    await runRound(1, 6);
    // 六次都是同一把 :v1 键：退避只是推迟重试，键不变
    expect(
      refundCalls.mock.calls.map(([input]) => input.idempotencyKey),
    ).toEqual(
      Array.from({ length: 6 }, () => `${entry.id}:v1`),
    );
    const records = await repo.listGatewayRefunds();
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      ledgerEntryId: entry.id,
      paymentIntentId: intentId,
      amount: 4_000,
    });
    expect(records[0]!.reference).not.toBe(failedReference);
    expect(
      (await repo.listGatewayRefundOutcomes([job.id])).shortfalls,
    ).toEqual([]);
    expect(
      (await repo.listPendingRefundEntries(100)).map((item) => item.id),
    ).not.toContain(entry.id);
  });

  it("网关回放的是另一个作废号时（#3766）：不满一小时也立即再告警一条、退避从头算（10 分钟后重试）；之后仍是这个作废号就继续限频", async () => {
    const ctx = await setup();
    const { clock, repo, payments, marketplace } = ctx;
    const error = spyConsoleError();
    const { job, intentId } = await publishPaid(marketplace, payments, "r1");
    const entry = await appendRefundEntry(repo, job.id, "r1", 4_000);
    const refund = { jobId: job.id, entry, intentId, amount: 4_000 };
    // 作废两次：这条分录有两个作废号，重派的键带 :v2
    const firstVoided = await dispatchThenFailAndVoid(ctx, refund);
    const secondVoided = await dispatchThenFailAndVoid(ctx, refund);
    // 三次重试依次拿回：第一个作废号、第二个作废号、第二个作废号
    const refundCalls = stubReplayedVoidedReferences(payments, [
      firstVoided,
      secondVoided,
      secondVoided,
    ]);
    const alertLine = `[ops-alert] refund-replayed-voided ledgerEntryId=${entry.id} jobId=${job.id} paymentIntentId=${intentId}`;
    const MINUTE = 60_000;
    /** 拨 stepMs 跑一轮，断言这一轮之后的确切调用次数与带 refund 的日志行 */
    let expectedLines: string[] = [];
    const runRound = async (
      stepMs: number,
      expectedCalls: number,
      newLines: string[] = [],
    ) => {
      clock.advance(stepMs);
      await marketplace.advanceToNow();
      expectedLines = [...expectedLines, ...newLines];
      expect(refundCalls).toHaveBeenCalledTimes(expectedCalls);
      expect(refundLogLines(error)).toEqual(expectedLines);
    };
    const skipped = (until: Date) =>
      backoffDeferredLine(entry.id, intentId, until);

    // 第一个作废号：立即告警，10 分钟后重试
    await runRound(3_600_000, 1, [alertLine]);
    const firstHitAt = clock.now();
    const firstBackoffEndsAt = new Date(firstHitAt.getTime() + 10 * MINUTE);
    await runRound(10_000, 1, [skipped(firstBackoffEndsAt)]);

    // 10 分钟后重试拿回的是另一个作废号：距上一条告警才 10 分钟，也立即
    // 再告警一条；退避从头算
    await runRound(10 * MINUTE - 10_000, 2, [alertLine]);
    const secondHitAt = clock.now();
    const secondBackoffEndsAt = new Date(secondHitAt.getTime() + 10 * MINUTE);
    // 退避已重置：到点前 1 毫秒不调，到点（+10 分钟，不是 +20 分钟）就调
    await runRound(10 * MINUTE - 1, 2, [skipped(secondBackoffEndsAt)]);
    // 还是这个作废号：距上一条告警 10 分钟，不再告警，下次 20 分钟后
    await runRound(1, 3);
    await runRound(20 * MINUTE - 1, 3, [
      skipped(new Date(secondHitAt.getTime() + 30 * MINUTE)),
    ]);

    // 桩已用完：到点后用 :v2 键真正重发并落记录（新退款号），不再告警
    await runRound(1, 4);
    expect(
      refundCalls.mock.calls.map(([input]) => input.idempotencyKey),
    ).toEqual(Array.from({ length: 4 }, () => `${entry.id}:v2`));
    const records = await repo.listGatewayRefunds();
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      ledgerEntryId: entry.id,
      paymentIntentId: intentId,
      amount: 4_000,
    });
    expect([firstVoided, secondVoided]).not.toContain(records[0]!.reference);
    expect(
      (await repo.listPendingRefundEntries(100)).map((item) => item.id),
    ).not.toContain(entry.id);
  });

  it("退避期内被跳过的分录（#3766）：不落 gateway_refunds、不标 uncertain（同一 PaymentIntent 上后面的分录照常派发）、不发 jobRefunded；到点后用同一把键重试并落记录", async () => {
    const ctx = await setup();
    const { clock, repo, payments, marketplace, notifier } = ctx;
    const error = spyConsoleError();
    const { job, intentId } = await publishPaid(marketplace, payments, "r1");
    const entry = await appendRefundEntry(repo, job.id, "r1", 4_000);
    const failedReference = await dispatchThenFailAndVoid(ctx, {
      jobId: job.id,
      entry,
      intentId,
      amount: 4_000,
    });
    // 只拦一次：之后的重试真正重发
    const refundCalls = stubReplayedVoidedReferences(payments, [failedReference]);
    const alertLine = `[ops-alert] refund-replayed-voided ledgerEntryId=${entry.id} jobId=${job.id} paymentIntentId=${intentId}`;
    // 首次退款落库那一轮已经发过一条 jobRefunded，下面只数之后的轮次。
    // 只取 userId 与 event：id、createdAt 是替身生成的，不进断言
    const jobRefundedNotices = () =>
      notifier.items
        .filter((item) => item.event.kind === "jobRefunded")
        .map((item) => ({ userId: item.userId, event: item.event }));
    const earlierNotices = jobRefundedNotices().length;

    // 命中：立即告警
    clock.advance(3_600_000);
    const hitAt = clock.now();
    await marketplace.advanceToNow();
    expect(refundCalls).toHaveBeenCalledTimes(1);
    expect(refundLogLines(error)).toEqual([alertLine]);

    // 同一 PaymentIntent 上、排在被挡分录后面的另一条分录
    const later = await appendRefundEntry(repo, job.id, "r1", 500, clock.now());
    clock.advance(10_000);
    await marketplace.advanceToNow();

    // 退避中的分录没再调网关；后面的分录照常派发（没被标 uncertain 挡住）
    expect(
      refundCalls.mock.calls.map(([input]) => [
        input.ledgerEntryId,
        input.amount,
        input.idempotencyKey,
      ]),
    ).toEqual([
      [entry.id, 4_000, `${entry.id}:v1`],
      [later.id, 500, later.id],
    ]);
    // 没落这条分录的记录，只有后面那条的；它自己留在待派发
    const records = await repo.listGatewayRefunds();
    expect(records.map((record) => record.ledgerEntryId)).toEqual([later.id]);
    const pending = (await repo.listPendingRefundEntries(100)).map(
      (item) => item.id,
    );
    expect(pending).toContain(entry.id);
    expect(pending).not.toContain(later.id);
    // 这一轮只多一行退避的 deferred：没有新告警，也没有 uncertain 的 deferred
    expect(refundLogLines(error)).toEqual([
      alertLine,
      backoffDeferredLine(
        entry.id,
        intentId,
        new Date(hitAt.getTime() + 10 * 60_000),
      ),
    ]);
    // 这条分录被挡住，本轮不给这个 Job 发 jobRefunded
    expect(jobRefundedNotices()).toHaveLength(earlierNotices);

    // 到点（首次命中后 10 分钟）重试：桩已用完，:v1 键真正重发并落记录
    clock.advance(10 * 60_000 - 10_000);
    await marketplace.advanceToNow();
    expect(refundCalls).toHaveBeenCalledTimes(3);
    expect(refundCalls.mock.calls[2]![0]).toMatchObject({
      ledgerEntryId: entry.id,
      amount: 4_000,
      idempotencyKey: `${entry.id}:v1`,
    });
    const after = await repo.listGatewayRefunds();
    expect(after).toHaveLength(2);
    const landed = after.find((record) => record.ledgerEntryId === entry.id);
    expect(landed).toMatchObject({
      paymentIntentId: intentId,
      amount: 4_000,
    });
    expect(landed!.reference).not.toBe(failedReference);
    expect(refundLogLines(error)).toHaveLength(2);
    // 两条都退完落库后才发 jobRefunded，恰好一条
    expect(jobRefundedNotices().slice(earlierNotices)).toEqual([
      { userId: "r1", event: { kind: "jobRefunded", jobId: job.id } },
    ]);
  });

  it("退避期内被跳过的分录不算推进（#3766）：取满上限又只有它在退避时照样打 refund dispatch batch stalled；到点重发落记录后不再打", async () => {
    const ctx = await setup({ limit: 1 });
    const { clock, repo, payments, marketplace } = ctx;
    const error = spyConsoleError();
    const { job, intentId } = await publishPaid(marketplace, payments, "r1");
    const entry = await appendRefundEntry(repo, job.id, "r1", 4_000);
    const failedReference = await dispatchThenFailAndVoid(ctx, {
      jobId: job.id,
      entry,
      intentId,
      amount: 4_000,
    });
    const refundCalls = stubReplayedVoidedReferences(payments, [failedReference]);
    const stalledLine = `refund dispatch batch stalled for entry ${entry.id} (1 entries this round): no entry advanced`;
    const alertLine = `[ops-alert] refund-replayed-voided ledgerEntryId=${entry.id} jobId=${job.id} paymentIntentId=${intentId}`;

    // 命中那一轮：没推进
    clock.advance(3_600_000);
    const hitAt = clock.now();
    await marketplace.advanceToNow();
    expect(refundLogLines(error)).toEqual([alertLine, stalledLine]);

    // 退避期内的下一轮：没调网关，同样不算推进，stalled 再打一条
    clock.advance(10_000);
    await marketplace.advanceToNow();
    expect(refundCalls).toHaveBeenCalledTimes(1);
    expect(refundLogLines(error)).toEqual([
      alertLine,
      stalledLine,
      backoffDeferredLine(
        entry.id,
        intentId,
        new Date(hitAt.getTime() + 10 * 60_000),
      ),
      stalledLine,
    ]);

    // 到点重发落记录：这一轮推进了，不再打
    clock.advance(10 * 60_000 - 10_000);
    await marketplace.advanceToNow();
    expect(refundCalls).toHaveBeenCalledTimes(2);
    const records = await repo.listGatewayRefunds();
    expect(records.map((record) => record.ledgerEntryId)).toEqual([entry.id]);
    expect(refundLogLines(error)).toHaveLength(4);
  });

  it("hold 没存上时（#3766）：命中照样算重放——告警照打、不落记录、不标 uncertain（同一 PaymentIntent 上后面的分录照常派发）、不打 refund dispatch failed；下一轮没有退避，照常再调网关再告警", async () => {
    const ctx = await setup();
    const { clock, repo, payments, marketplace } = ctx;
    const error = spyConsoleError();
    const { job, intentId } = await publishPaid(marketplace, payments, "r1");
    const entry = await appendRefundEntry(repo, job.id, "r1", 4_000);
    const failedReference = await dispatchThenFailAndVoid(ctx, {
      jobId: job.id,
      entry,
      intentId,
      amount: 4_000,
    });
    // 同一 PaymentIntent 上、排在后面的另一条分录：hold 存失败不能连带
    // 挡住它
    const later = await appendRefundEntry(repo, job.id, "r1", 500);
    // 这一轮两次网关调用（这条分录、后面的分录）加下一轮的一次：第一
    // 轮重放作废号、后面的分录真正退、下一轮又重放——存不上 hold 就
    // 没有退避
    const refundCalls = stubReplayedVoidedReferences(payments, [
      failedReference,
      null,
      failedReference,
    ]);
    const save = vi
      .spyOn(repo, "saveGatewayRefundReplayHold")
      .mockRejectedValue(new Error("db down"));
    const alertLine = `[ops-alert] refund-replayed-voided ledgerEntryId=${entry.id} jobId=${job.id} paymentIntentId=${intentId}`;
    // 存失败只打这一行固定文案：不带告警 key、金额和退款号
    const saveFailedLine = `refund replay hold save failed for entry ${entry.id}: Error`;
    const pendingIds = async () =>
      (await repo.listPendingRefundEntries(100)).map((item) => item.id);
    const callKeys = () =>
      refundCalls.mock.calls.map(([input]) => [
        input.ledgerEntryId,
        input.idempotencyKey,
      ]);

    // 命中：告警照打，存失败的日志不带出别的告警；后面的分录照常派发
    clock.advance(3_600_000);
    await marketplace.advanceToNow();
    expect(callKeys()).toEqual([
      [entry.id, `${entry.id}:v1`],
      [later.id, later.id],
    ]);
    expect(save).toHaveBeenCalledTimes(1);
    expect(refundLogLines(error)).toEqual([alertLine, saveFailedLine]);
    expect(
      (await repo.listGatewayRefunds()).map(
        (record) => record.ledgerEntryId,
      ),
    ).toEqual([later.id]);
    expect(await pendingIds()).toEqual([entry.id]);

    // 下一轮离 10 分钟的退避还远：没有 hold 可读，照常重试（同一把键）、
    // 照常再告警——退回到没有退避时的行为，不影响账
    clock.advance(60_000);
    await marketplace.advanceToNow();
    expect(refundCalls).toHaveBeenCalledTimes(3);
    expect(refundCalls.mock.calls[2]![0]).toMatchObject({
      ledgerEntryId: entry.id,
      amount: 4_000,
      idempotencyKey: `${entry.id}:v1`,
    });
    expect(refundLogLines(error)).toEqual([
      alertLine,
      saveFailedLine,
      alertLine,
      saveFailedLine,
    ]);
    expect(
      (await repo.listGatewayRefunds()).map(
        (record) => record.ledgerEntryId,
      ),
    ).toEqual([later.id]);
    expect(await pendingIds()).toEqual([entry.id]);
  });

  it("作废重派过的分录遇到网关临时错误（#3908）：不当重放处理——标 uncertain、打 refund dispatch failed，不写重放退避 hold；下一轮不按重放退避，用同一把键照常再调网关并落记录", async () => {
    const ctx = await setup();
    const { clock, repo, payments, marketplace } = ctx;
    const { job, intentId } = await publishPaid(marketplace, payments, "r1");
    const entry = await appendRefundEntry(repo, job.id, "r1", 4_000);
    const failedReference = await dispatchThenFailAndVoid(ctx, {
      jobId: job.id,
      entry,
      intentId,
      amount: 4_000,
    });
    // 作废之后再加：同一 PaymentIntent 上、排在后面的另一条分录。它自己
    // 没作废过，用来看出前面那条这一轮被标了 uncertain（它不调网关）
    const later = await appendRefundEntry(repo, job.id, "r1", 500, clock.now());
    const error = spyConsoleError();
    const saveHold = vi.spyOn(repo, "saveGatewayRefundReplayHold");
    // 只拦这一次：没有「临时错误」这个类，普通 Error 走的就是临时错误
    // 那条分支；之后透传给替身真正退款
    const refundCalls = vi
      .spyOn(payments, "refund")
      .mockRejectedValueOnce(new Error("gateway unavailable"));
    const failedLine = `refund dispatch failed for entry ${entry.id} (job ${job.id}, paymentIntent ${intentId}): Error`;
    /** 分录 id:金额:幂等键，按调用顺序 */
    const callKeys = () =>
      refundCalls.mock.calls.map(([input]) => [
        input.ledgerEntryId,
        input.amount,
        input.idempotencyKey,
      ]);
    const pendingIds = async () =>
      (await repo.listPendingRefundEntries(100)).map((item) => item.id);

    // 网关临时出错的那一轮
    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    // 出错的确实是作废重派过的那条分录：重派的键带 :v1，作废号在它的
    // 作废号集合里——下面断言「没写 hold」才不是空过
    expect(callKeys()).toEqual([[entry.id, 4_000, `${entry.id}:v1`]]);
    expect(
      (await repo.listGatewayRefundVoidedReferences([entry.id])).get(entry.id),
    ).toContain(failedReference);
    // 临时错误抛给分录级的兜底：打 refund dispatch failed、标了 uncertain
    //（后面那条同一个 Job 的分录因退避静默跳过、没调网关，也不打
    // refund deferred，#3635）；不是重放，没有告警
    expect(refundLogLines(error)).toEqual([failedLine]);
    expect(await repo.listGatewayRefundReplayHolds([entry.id])).toEqual(
      new Map(),
    );
    expect(saveHold).toHaveBeenCalledTimes(0);
    expect(await pendingIds()).toEqual([entry.id, later.id]);
    // 网关抛错记下 #3635 的重试退避：1 次、10 秒后再试（重放 hold 是
    // 另一张表，仍然没写）
    expect(await repo.getRefundDispatchAttempt(entry.id)).toMatchObject({
      attempts: 1,
      nextAttemptAt: new Date(clock.now().getTime() + 10_000),
      lastErrorKind: "Error",
    });

    // 下一轮（60 秒后）离重放退避的 10 分钟还远：没有 hold，不按重放退避
    //——同一把键、同一金额再调网关并落记录；后面那条也跟着退完。派发
    // 成功后重试退避记录也一并清掉
    clock.advance(60_000);
    await marketplace.advanceToNow();
    expect(callKeys()).toEqual([
      [entry.id, 4_000, `${entry.id}:v1`],
      [entry.id, 4_000, `${entry.id}:v1`],
      [later.id, 500, later.id],
    ]);
    expect(
      (await repo.listGatewayRefunds())
        .map((record) => `${record.ledgerEntryId}:${record.amount}`)
        .sort(),
    ).toEqual([`${entry.id}:4000`, `${later.id}:500`].sort());
    expect(await pendingIds()).toEqual([]);
    expect(await repo.getRefundDispatchAttempt(entry.id)).toBeNull();
    // 这一轮没有新的日志行，hold 仍然没写
    expect(refundLogLines(error)).toEqual([failedLine]);
    expect(saveHold).toHaveBeenCalledTimes(0);
  });

  it("可退余额为 0（上一轮已经全额退回）：不调网关、不写 gateway_refunds，只写 refundedAmount 为 0 的差额记录并告警一次；下一轮不再派发", async () => {
    const { clock, repo, payments, marketplace } = await setup();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const { job, intentId } = await publishPaid(marketplace, payments, "r1");
    await marketplace.cancelJob("r1", job.id);

    // 第一轮：取消的两笔退款把这个 PaymentIntent 实收的 10500 全额退回
    clock.advance(3_600_000);
    await marketplace.advanceToNow();
    expect(
      payments.refunds
        .map((refund) => refund.amount)
        .reduce((sum, amount) => sum + amount, 0),
    ).toBe(10_500);

    // 之后又出现一条退给 Requester 的分录（例如改价部分的 Dispute 退款）
    const extra = await appendRefundEntry(repo, job.id, "r1", 2_000);
    const refundCalls = vi.spyOn(payments, "refund");
    const shortfallRecord = vi.spyOn(repo, "recordGatewayRefundShortfall");

    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    // 可退余额是 0：没调网关，gateway_refunds 还是取消那两条
    expect(refundCalls).not.toHaveBeenCalled();
    const records = await repo.listGatewayRefunds();
    expect(records).toHaveLength(2);
    expect(records.some((record) => record.ledgerEntryId === extra.id)).toBe(
      false,
    );
    // 差额记录：一分没退，2000 全是差额
    expect(shortfallRecord).toHaveBeenCalledTimes(1);
    expect(shortfallRecord).toHaveBeenCalledWith({
      ledgerEntryId: extra.id,
      jobId: job.id,
      paymentIntentId: intentId,
      entryAmount: 2_000,
      refundedAmount: 0,
      shortfall: 2_000,
    });
    expect(error).toHaveBeenCalledTimes(1);
    expect(error).toHaveBeenCalledWith(
      `refund capped for entry ${extra.id} (job ${job.id}, paymentIntent ${intentId}): shortfall recorded for manual handling`,
    );
    expect(await repo.listGatewayRefundEntryIds()).toEqual(
      new Set([extra.id, ...records.map((record) => record.ledgerEntryId)]),
    );

    // 下一轮这条分录不再派发、不再打日志
    clock.advance(3_600_000);
    await marketplace.advanceToNow();
    expect(refundCalls).not.toHaveBeenCalled();
    expect(shortfallRecord).toHaveBeenCalledTimes(1);
    expect(error).toHaveBeenCalledTimes(1);
  });

  it("部分退款后差额记录写失败：退款记录已经落下，只打一次「refund shortfall record failed」，下一轮不再派发也不再打日志", async () => {
    const { clock, repo, payments, marketplace } = await setup();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const { job, intentId } = await publishPaid(marketplace, payments, "r1");
    const over = await appendRefundEntry(repo, job.id, "r1", 12_000);
    // message 里带金额和差额：日志一旦写了 message，金额跟着泄露
    const message =
      "insert into gateway_refund_shortfalls failed: amount 10500, shortfall 1500 violates constraint";
    const shortfallRecord = vi
      .spyOn(repo, "recordGatewayRefundShortfall")
      .mockRejectedValueOnce(new Error(message));
    const refundCalls = vi.spyOn(payments, "refund");

    clock.advance(3_600_000);
    // 规则不向外抛错
    await expect(marketplace.advanceToNow()).resolves.toBeUndefined();

    // 钱照常退出去：网关收到可退余额，退款记录写成了
    expect(refundCalls).toHaveBeenCalledTimes(1);
    expect(
      (await repo.listGatewayRefunds()).map((record) => [
        record.ledgerEntryId,
        record.amount,
      ]),
    ).toEqual([[over.id, 10_500]]);
    // 单独一种告警，和另外三种区分得开；不带金额和 message
    expect(error).toHaveBeenCalledTimes(1);
    expect(error).toHaveBeenCalledWith(
      `refund shortfall record failed for entry ${over.id} (job ${job.id}, paymentIntent ${intentId}): Error`,
    );
    const logged = error.mock.calls.flat().join(" ");
    expect(logged).not.toContain("refund dispatch failed");
    expect(logged).not.toContain("refund succeeded but record failed");
    expect(logged).not.toContain("refund capped");
    expect(logged).not.toContain(message);
    expect(
      withoutIds(logged, over.id, job.id, intentId),
    ).not.toMatch(/\d/);

    // 下一轮：退款记录已经在并集里，这条分录不再派发、不再打日志
    clock.advance(3_600_000);
    await marketplace.advanceToNow();
    expect(refundCalls).toHaveBeenCalledTimes(1);
    expect(error).toHaveBeenCalledTimes(1);
  });

  it("可退余额为 0 时差额记录写失败：什么都没落下，打「refund dispatch failed」，下一轮重试写成后才打封顶告警", async () => {
    const { clock, repo, payments, marketplace } = await setup();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const { job, intentId } = await publishPaid(marketplace, payments, "r1");
    await marketplace.cancelJob("r1", job.id);
    clock.advance(3_600_000);
    await marketplace.advanceToNow();
    expect(payments.refunds).toHaveLength(2);

    const extra = await appendRefundEntry(repo, job.id, "r1", 2_000);
    const refundCalls = vi.spyOn(payments, "refund");
    const shortfallRecord = vi
      .spyOn(repo, "recordGatewayRefundShortfall")
      .mockRejectedValueOnce(new Error("db down"));

    clock.advance(3_600_000);
    await expect(marketplace.advanceToNow()).resolves.toBeUndefined();

    // 没调网关，也没有任何记录：下一轮必须重来，不能悄悄丢掉
    expect(refundCalls).not.toHaveBeenCalled();
    expect((await repo.listGatewayRefundEntryIds()).has(extra.id)).toBe(false);
    // 是「没退出去、没记上」那一种告警，不是封顶告警
    expect(error).toHaveBeenCalledTimes(1);
    expect(error).toHaveBeenCalledWith(
      `refund dispatch failed for entry ${extra.id} (job ${job.id}, paymentIntent ${intentId}): Error`,
    );

    // 下一轮重试：差额记录写成，这时才打封顶告警
    clock.advance(3_600_000);
    await marketplace.advanceToNow();
    expect(shortfallRecord).toHaveBeenCalledTimes(2);
    expect((await repo.listGatewayRefundEntryIds()).has(extra.id)).toBe(
      true,
    );
    expect(error).toHaveBeenCalledTimes(2);
    expect(error).toHaveBeenLastCalledWith(
      `refund capped for entry ${extra.id} (job ${job.id}, paymentIntent ${intentId}): shortfall recorded for manual handling`,
    );

    // 再下一轮不再派发、不再打日志
    clock.advance(3_600_000);
    await marketplace.advanceToNow();
    expect(shortfallRecord).toHaveBeenCalledTimes(2);
    expect(error).toHaveBeenCalledTimes(2);
  });

  it("同一 PaymentIntent 前一条退款记录写失败：本轮跳过后面的分录；下一轮重放的金额和幂等键不变，后面的分录按剩余余额封顶", async () => {
    const { clock, repo, payments, marketplace } = await setup();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const { job, intentId } = await publishPaid(marketplace, payments, "r1");
    // 已收 10500；第一条退款记录写失败时已退金额不确定，第二条（本身
    // 也要封顶）如果本轮照常算，下一轮第一条的余额就对不上
    const first = await appendRefundEntry(repo, job.id, "r1", 8_000);
    const second = await appendRefundEntry(repo, job.id, "r1", 8_000);
    vi.spyOn(repo, "recordGatewayRefund").mockRejectedValueOnce(
      new Error("db down"),
    );
    const refundCalls = vi.spyOn(payments, "refund");
    const shortfallRecord = vi.spyOn(repo, "recordGatewayRefundShortfall");

    clock.advance(3_600_000);
    await expect(marketplace.advanceToNow()).resolves.toBeUndefined();

    // 只派发了第一条；第二条本轮不调网关、不写差额记录，打一条
    // 「refund deferred」（#1996 验收 6）
    expect(refundCalls).toHaveBeenCalledTimes(1);
    expect(shortfallRecord).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledTimes(2);
    expect(error).toHaveBeenCalledWith(
      `refund succeeded but record failed for entry ${first.id} (job ${job.id}, paymentIntent ${intentId}, reference ${payments.refunds[0]?.reference}): Error`,
    );
    expect(error).toHaveBeenCalledWith(
      `refund deferred for entry ${second.id} (paymentIntent ${intentId}): refunded amount uncertain this round`,
    );

    clock.advance(3_600_000);
    await expect(marketplace.advanceToNow()).resolves.toBeUndefined();

    // 下一轮第一条用同一个幂等键重放，金额必须还是 8000：金额变了，网关
    // 会按「同一幂等键换了别的退款」拒绝、打 refund dispatch failed。
    // 重放的记录补落之后，第二条按剩下的 2500 封顶
    expect(
      refundCalls.mock.calls.map(([input]) => [input.idempotencyKey, input.amount]),
    ).toEqual([
      [first.id, 8_000],
      [first.id, 8_000],
      [second.id, 2_500],
    ]);
    expect(payments.refunds.map((refund) => refund.amount)).toEqual([8_000, 2_500]);
    expect(await repo.listGatewayRefundEntryIds()).toEqual(
      new Set([first.id, second.id]),
    );
    expect(shortfallRecord).toHaveBeenCalledTimes(1);
    expect(shortfallRecord).toHaveBeenCalledWith({
      ledgerEntryId: second.id,
      jobId: job.id,
      paymentIntentId: intentId,
      entryAmount: 8_000,
      refundedAmount: 2_500,
      shortfall: 5_500,
    });
    // 第二轮只多一条封顶告警，没有 refund dispatch failed（第一轮的
    // record failed、deferred 保持不变）
    expect(error).toHaveBeenCalledTimes(3);
    expect(error).toHaveBeenLastCalledWith(
      `refund capped for entry ${second.id} (job ${job.id}, paymentIntent ${intentId}): shortfall recorded for manual handling`,
    );
    expect(error.mock.calls.flat().join(" ")).not.toContain(
      "refund dispatch failed",
    );
  });

  it("部分退款时网关抛错：本轮不写差额记录也不写退款记录，只打「refund dispatch failed」；下一轮用同一幂等键、同一金额重试，成功后才写差额记录并告警", async () => {
    const { clock, repo, payments, marketplace } = await setup();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const { job, intentId } = await publishPaid(marketplace, payments, "r1");
    // 已收 10500，分录要退 12000：要封顶，同时网关第一次调用抛错
    const over = await appendRefundEntry(repo, job.id, "r1", 12_000);
    const refundCalls = vi
      .spyOn(payments, "refund")
      .mockRejectedValueOnce(new Error("gateway timeout"));
    const shortfallRecord = vi.spyOn(repo, "recordGatewayRefundShortfall");

    clock.advance(3_600_000);
    await expect(marketplace.advanceToNow()).resolves.toBeUndefined();

    // 差额记录必须在网关成功之后才写：先写的话这条分录进了并集，以后
    // 再也不派发，能退的 10500 一分都退不出去
    expect(refundCalls).toHaveBeenCalledTimes(1);
    expect(shortfallRecord).not.toHaveBeenCalled();
    expect(await repo.listGatewayRefundEntryIds()).toEqual(new Set());
    expect(error).toHaveBeenCalledTimes(1);
    expect(error).toHaveBeenCalledWith(
      `refund dispatch failed for entry ${over.id} (job ${job.id}, paymentIntent ${intentId}): Error`,
    );

    clock.advance(3_600_000);
    await expect(marketplace.advanceToNow()).resolves.toBeUndefined();

    // 下一轮重试：同一幂等键、同一金额；退出去之后才写差额记录并告警
    expect(
      refundCalls.mock.calls.map(([input]) => [
        input.idempotencyKey,
        input.amount,
      ]),
    ).toEqual([
      [over.id, 10_500],
      [over.id, 10_500],
    ]);
    expect(payments.refunds.map((refund) => refund.amount)).toEqual([10_500]);
    expect(shortfallRecord).toHaveBeenCalledTimes(1);
    expect(shortfallRecord).toHaveBeenCalledWith({
      ledgerEntryId: over.id,
      jobId: job.id,
      paymentIntentId: intentId,
      entryAmount: 12_000,
      refundedAmount: 10_500,
      shortfall: 1_500,
    });
    expect(error).toHaveBeenCalledTimes(2);
    expect(error).toHaveBeenLastCalledWith(
      `refund capped for entry ${over.id} (job ${job.id}, paymentIntent ${intentId}): shortfall recorded for manual handling`,
    );
  });
});

describe("按资金来源拆退款（ADR 0018）", () => {
  // Top-up 生效在分录产生之前（appliedAt <= NOW）：生效时间是注入的，
  // 与分录的 at 同源比较
  const FIRST_TOP_UP_AT = new Date(NOW.getTime() - 120_000);
  const SECOND_TOP_UP_AT = new Date(NOW.getTime() - 60_000);
  // 发布价 10_000 + Service Fee 500，Top-up 分别 1_200 + 62 与
  // 3_400 + 173：三笔来源的实收是 10_500、1_262、3_573，整单退款分录
  // 15_335 拆三笔正好退完
  async function setupJobWithTopUps(options: { limit?: number } = {}) {
    const ctx = await setup(options);
    const paid = await publishPaid(ctx.marketplace, ctx.payments, "r1");
    const first = await applyPaidTopUp(
      ctx.repo,
      ctx.payments,
      paid.job.id,
      10_000,
      { amount: 1_200, fee: 62 },
      FIRST_TOP_UP_AT,
    );
    const second = await applyPaidTopUp(
      ctx.repo,
      ctx.payments,
      paid.job.id,
      11_200,
      { amount: 3_400, fee: 173 },
      SECOND_TOP_UP_AT,
    );
    return {
      ...ctx,
      job: paid.job,
      initialIntentId: paid.intentId,
      firstTopUpIntentId: first.paymentIntentId,
      secondTopUpIntentId: second.paymentIntentId,
    };
  }

  it("有首次付款和两笔 applied Top-up 的 Job：一条整单退款分录按「最新 Top-up → 较早 Top-up → 首次付款」拆成三次网关退款，每次金额不超过这笔 PI 的剩余额，幂等键含分录 id 与 PI id、各写一行 gateway_refund_parts；第二轮 advance 不再调网关", async () => {
    const { clock, repo, payments, marketplace, job, ...intents } =
      await setupJobWithTopUps();
    const entry = await appendRefundEntry(repo, job.id, "r1", 15_335);
    // 数调用次数而不只数 refunds 记录：Fake 网关对同一幂等键的重放会
    // 静默去重，只有调用数能证明第二轮真的没有重发
    const refundCalls = vi.spyOn(payments, "refund");
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    // 三次网关退款，顺序「最新 Top-up → 较早 Top-up → 首次付款」，金额
    // 各等于该笔来源的实收。每次不超过这笔 PI 的剩余额由 Fake 网关保证：
    // 累计退款超过实收会抛错，退成功即证未超
    expect(refundCalls).toHaveBeenCalledTimes(3);
    expect(
      payments.refunds.map((refund) => [refund.paymentIntentId, refund.amount]),
    ).toEqual([
      [intents.secondTopUpIntentId, 3_573],
      [intents.firstTopUpIntentId, 1_262],
      [intents.initialIntentId, 10_500],
    ]);
    // 幂等键各不相同，都由分录 id 与对应 PI id 拼成；网关侧 metadata 带
    // 的 ledgerEntryId 也是这条分录的 id（#1474，对账用）
    expect(
      new Set(payments.refunds.map((refund) => refund.idempotencyKey)).size,
    ).toBe(3);
    for (const refund of payments.refunds) {
      expect(refund.idempotencyKey).toBe(
        `${entry.id}:${refund.paymentIntentId}`,
      );
      expect(refund.ledgerEntryId).toBe(entry.id);
    }
    // 每次退款各写一行 gateway_refund_parts，记在这条分录上
    const parts = await repo.listGatewayRefundParts([job.id]);
    expect(parts).toHaveLength(3);
    const partByIntent = new Map(
      parts.map((part) => [part.paymentIntentId, part.amount]),
    );
    expect(partByIntent.get(intents.secondTopUpIntentId)).toBe(3_573);
    expect(partByIntent.get(intents.firstTopUpIntentId)).toBe(1_262);
    expect(partByIntent.get(intents.initialIntentId)).toBe(10_500);
    for (const part of parts) {
      expect(part.ledgerEntryId).toBe(entry.id);
      expect(part.jobId).toBe(job.id);
    }

    // 第二轮 advance：分录的 parts 已合计满额，不再调网关
    const paymentLookups = vi.spyOn(repo, "getJobPayment");
    const fundingLookups = vi.spyOn(repo, "getJobFundingSources");
    const partsLookups = vi.spyOn(repo, "listGatewayRefundParts");
    clock.advance(3_600_000);
    await marketplace.advanceToNow();
    expect(refundCalls).toHaveBeenCalledTimes(3);
    expect(payments.refunds).toHaveLength(3);
    // 已退满的分录不能被当成「来源退完还不够」：不写差额记录，也不打
    // 「refund capped」等任何告警
    expect((await repo.listGatewayRefundOutcomes([job.id])).shortfalls).toEqual(
      [],
    );
    // 已处理集合把 parts 合计满额的分录并了进来（#2088）：整条不再留在
    // 待派发列表里，第二轮也不为它查付款记录（getJobPayment）或调网关
    expect(await repo.listGatewayRefundEntryIds()).toEqual(
      new Set([entry.id]),
    );
    expect(paymentLookups).not.toHaveBeenCalled();
    // 拆分路径本来就不查 getJobPayment，上面那条拦不住「满额分录又回到
    // 待派发」：第二轮也不能再为这个 Job 查资金来源或 parts（#2120 代理验收）
    expect(
      fundingLookups.mock.calls.some(([jobIds]) => jobIds.includes(job.id)),
    ).toBe(false);
    expect(
      partsLookups.mock.calls.some(([jobIds]) => jobIds.includes(job.id)),
    ).toBe(false);
    expect(error).not.toHaveBeenCalled();
  });

  it("新格式 Guarantee 赔付分录同样按「最新 Top-up → 较早 Top-up → 首次付款」拆成三次网关退款，各写一行 parts；第二轮 advance 不再调网关（#3037）", async () => {
    const { clock, repo, payments, marketplace, job, ...intents } =
      await setupJobWithTopUps();
    const entry = await appendGuaranteePayoutEntry(repo, job.id, "r1", 15_335);
    const refundCalls = vi.spyOn(payments, "refund");
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    // 拆分路径不看出资账户：三笔来源、金额、幂等键、parts 与普通整单
    // 退款分录同一套（上面的拆分用例逐字段断言过，这里断同构的关键项）
    expect(refundCalls).toHaveBeenCalledTimes(3);
    expect(
      payments.refunds.map((refund) => [refund.paymentIntentId, refund.amount]),
    ).toEqual([
      [intents.secondTopUpIntentId, 3_573],
      [intents.firstTopUpIntentId, 1_262],
      [intents.initialIntentId, 10_500],
    ]);
    for (const refund of payments.refunds) {
      expect(refund.idempotencyKey).toBe(
        `${entry.id}:${refund.paymentIntentId}`,
      );
      expect(refund.ledgerEntryId).toBe(entry.id);
    }
    const parts = await repo.listGatewayRefundParts([job.id]);
    expect(
      parts.map((part) => part.amount).sort((a, b) => a - b),
    ).toEqual([1_262, 3_573, 10_500]);
    expect((await repo.listGatewayRefundOutcomes([job.id])).shortfalls).toEqual(
      [],
    );

    clock.advance(3_600_000);
    await marketplace.advanceToNow();
    expect(refundCalls).toHaveBeenCalledTimes(3);
    expect(error).not.toHaveBeenCalled();
  });

  it("limit=1 时一条分录本轮拆成三笔来源全部落 parts：落 part 算推进，不打 stalled 告警（#2225 代理验收补充）", async () => {
    const { clock, repo, payments, marketplace, job } =
      await setupJobWithTopUps({ limit: 1 });
    const entry = await appendRefundEntry(repo, job.id, "r1", 15_335);
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
    const refundCalls = vi.spyOn(payments, "refund");
    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    // 取满上限 1 条、三笔来源都退成并落了 parts：本轮有推进
    expect(refundCalls).toHaveBeenCalledTimes(3);
    expect(await repo.listGatewayRefundEntryIds()).toEqual(new Set([entry.id]));
    expect(errorLog.mock.calls.flat().join(" ")).not.toContain(
      "refund dispatch batch stalled",
    );
  });

  it("拆分退款只写 gateway_refund_parts、不为同一笔钱再写 gateway_refunds：getJobFundingSources 每笔来源的 refunded 恰好等于实际退给这笔 PI 的金额，没有翻倍", async () => {
    const { clock, repo, marketplace, job, ...intents } =
      await setupJobWithTopUps();
    const entry = await appendRefundEntry(repo, job.id, "r1", 15_335);

    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    // 同一笔钱只记一次：gateway_refunds 没有记录；已处理集合并进 parts
    // 合计满额的分录（#2088），退款派发靠它整条跳过、不再写
    // gateway_refunds 来凑已处理
    expect(await repo.listGatewayRefunds()).toEqual([]);
    expect(await repo.listGatewayRefundEntryIds()).toEqual(
      new Set([entry.id]),
    );
    // 每笔来源的 refunded 按来源逐笔断言：恰好等于实际退给这笔 PI 的
    // part 金额。三笔合计 15_335 等于分录金额——翻了倍就会是 30_670
    const sources = (await repo.getJobFundingSources([job.id])).get(job.id)!;
    expect(sources).toHaveLength(3);
    const refundedByIntent = new Map(
      sources.map((source) => [source.paymentIntentId, source.refunded]),
    );
    expect(refundedByIntent.get(intents.secondTopUpIntentId)).toBe(3_573);
    expect(refundedByIntent.get(intents.firstTopUpIntentId)).toBe(1_262);
    expect(refundedByIntent.get(intents.initialIntentId)).toBe(10_500);
    expect(
      [...refundedByIntent.values()].reduce((sum, n) => sum + n, 0),
    ).toBe(15_335);
  });

  it("同一轮里没有 Top-up 的 Job 仍走原路径：幂等键仍是分录 id、仍写 gateway_refunds，与有 Top-up 的 Job 的拆分路径互不影响", async () => {
    const { clock, repo, payments, marketplace } = await setup();
    // r1 有两笔 applied Top-up：走拆分路径
    const withTopUps = await publishPaid(marketplace, payments, "r1");
    await applyPaidTopUp(
      repo,
      payments,
      withTopUps.job.id,
      10_000,
      { amount: 1_200, fee: 62 },
      FIRST_TOP_UP_AT,
    );
    await applyPaidTopUp(
      repo,
      payments,
      withTopUps.job.id,
      11_200,
      { amount: 3_400, fee: 173 },
      SECOND_TOP_UP_AT,
    );
    const splitEntry = await appendRefundEntry(
      repo,
      withTopUps.job.id,
      "r1",
      15_335,
    );
    // r2 没有 Top-up：走原路径
    const plain = await publishPaid(marketplace, payments, "r2");
    await marketplace.cancelJob("r2", plain.job.id);

    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    // r2：两张退款分录（Secured Amount 10_000 与 Service Fee 500）都退
    // 回首次付款 PI，幂等键仍是分录 id，仍写 gateway_refunds
    const plainEntries = (await marketplace.getLedger()).filter(
      (ledgerEntry) =>
        ledgerEntry.jobId === plain.job.id &&
        ledgerEntry.to === "REQUESTER:r2",
    );
    expect(plainEntries).toHaveLength(2);
    expect(
      payments.refunds.filter(
        (refund) => refund.paymentIntentId === plain.intentId,
      ),
    ).toHaveLength(2);
    for (const refund of payments.refunds) {
      if (refund.paymentIntentId !== plain.intentId) {
        continue;
      }
      expect(plainEntries.some((e) => e.id === refund.idempotencyKey)).toBe(
        true,
      );
      expect(refund.ledgerEntryId).toBe(refund.idempotencyKey);
    }
    const refunds = await repo.listGatewayRefunds();
    expect(refunds).toHaveLength(2);
    expect(refunds.every((record) => record.jobId === plain.job.id)).toBe(true);
    // r1：走拆分路径，parts 记在拆分分录上，gateway_refunds 里没有它的记录
    const parts = await repo.listGatewayRefundParts([withTopUps.job.id]);
    expect(parts).toHaveLength(3);
    expect(parts.every((part) => part.ledgerEntryId === splitEntry.id)).toBe(
      true,
    );
  });

  it("同一轮里同一个 Job 有两条待退分录：第一条把最新 Top-up 部分退掉，第二条从最新 Top-up 剩下的部分接着退、再退较早的来源，每笔不超过剩余额", async () => {
    const { clock, repo, payments, marketplace, job, ...intents } =
      await setupJobWithTopUps();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    // 第一条 2_000 只退掉最新 Top-up（实收 3_573）的一部分；第二条 5_000
    // 要先接着退最新 Top-up 剩下的 1_573，再退较早 Top-up 1_262，最后
    // 首次付款 2_165。不扣本轮已退的话第二条会向最新 Top-up 再退 3_573
    const firstEntry = await appendRefundEntry(repo, job.id, "r1", 2_000);
    const secondEntry = await appendRefundEntry(repo, job.id, "r1", 5_000);
    const refundCalls = vi.spyOn(payments, "refund");

    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    expect(refundCalls).toHaveBeenCalledTimes(4);
    expect(
      payments.refunds.map((refund) => [
        refund.ledgerEntryId,
        refund.paymentIntentId,
        refund.amount,
      ]),
    ).toEqual([
      [firstEntry.id, intents.secondTopUpIntentId, 2_000],
      [secondEntry.id, intents.secondTopUpIntentId, 1_573],
      [secondEntry.id, intents.firstTopUpIntentId, 1_262],
      [secondEntry.id, intents.initialIntentId, 2_165],
    ]);
    // 每次退款各一行 parts，记在各自的分录上
    const parts = await repo.listGatewayRefundParts([job.id]);
    expect(
      parts
        .map((part) => [part.ledgerEntryId, part.paymentIntentId, part.amount])
        .sort(),
    ).toEqual(
      [
        [firstEntry.id, intents.secondTopUpIntentId, 2_000],
        [secondEntry.id, intents.secondTopUpIntentId, 1_573],
        [secondEntry.id, intents.firstTopUpIntentId, 1_262],
        [secondEntry.id, intents.initialIntentId, 2_165],
      ].sort(),
    );
    // 每笔来源的 refunded：最新 Top-up 恰好退满、没有超额
    const sources = (await repo.getJobFundingSources([job.id])).get(job.id)!;
    const refundedByIntent = new Map(
      sources.map((source) => [source.paymentIntentId, source.refunded]),
    );
    expect(refundedByIntent.get(intents.secondTopUpIntentId)).toBe(3_573);
    expect(refundedByIntent.get(intents.firstTopUpIntentId)).toBe(1_262);
    expect(refundedByIntent.get(intents.initialIntentId)).toBe(2_165);
    // 没有「refund dispatch failed」，也没有差额记录与封顶告警；两条
    // 分录的 parts 都合计满额，都进了已处理集合（#2088）
    expect(error).not.toHaveBeenCalled();
    expect(await repo.listGatewayRefundEntryIds()).toEqual(
      new Set([firstEntry.id, secondEntry.id]),
    );
  });

  // #2129：拆分路径的来源余额同样扣网关外退款（getJobFundingSources 的 refunded）
  it("首次付款上有一笔网关外退款事件：拆分到首次付款时按「实收 − 已退 − 外部退款」封顶，每笔 PI 只调一次网关，差额写一条差额记录（#2129）", async () => {
    const { clock, repo, payments, marketplace, job, ...intents } =
      await setupJobWithTopUps();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    await repo.recordGatewayRefundEvent({
      refundId: "re_manual_2129_split",
      paymentIntentId: intents.initialIntentId,
      amount: 3_000,
      origin: "external",
      status: "succeeded",
      at: NOW,
    });
    const entry = await appendRefundEntry(repo, job.id, "r1", 15_335);
    const refundCalls = vi.spyOn(payments, "refund");

    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    // 两笔 Top-up 退满 3_573、1_262；首次付款只剩 10_500 − 3_000 = 7_500
    expect(
      refundCalls.mock.calls.map(([input]) => [
        input.paymentIntentId,
        input.idempotencyKey,
        input.amount,
      ]),
    ).toEqual([
      [intents.secondTopUpIntentId, `${entry.id}:${intents.secondTopUpIntentId}`, 3_573],
      [intents.firstTopUpIntentId, `${entry.id}:${intents.firstTopUpIntentId}`, 1_262],
      [intents.initialIntentId, `${entry.id}:${intents.initialIntentId}`, 7_500],
    ]);
    expect(await repo.listGatewayRefunds()).toEqual([]);
    expect((await repo.listGatewayRefundOutcomes([job.id])).shortfalls).toEqual([
      {
        ledgerEntryId: entry.id,
        jobId: job.id,
        paymentIntentId: intents.initialIntentId,
        entryAmount: 15_335,
        refundedAmount: 12_335,
        shortfall: 3_000,
      },
    ]);
    expect(error).toHaveBeenCalledTimes(1);
    expect(error).toHaveBeenCalledWith(
      `refund capped for entry ${entry.id} (job ${job.id}, paymentIntent ${intents.initialIntentId}): shortfall recorded for manual handling`,
    );
  });

  it("拆分路径的差额 30.00 被首次付款上 succeeded 的网关外退款 30.00 全部吸收：按差额（不是已退的 123.35）比较，发单方恰好收到一条 jobRefunded（#3717）", async () => {
    const { clock, repo, payments, marketplace, notifier, job, ...intents } =
      await setupJobWithTopUps();
    vi.spyOn(console, "error").mockImplementation(() => {});
    await repo.recordGatewayRefundEvent({
      refundId: "re_manual_3717_split",
      paymentIntentId: intents.initialIntentId,
      amount: 3_000,
      origin: "external",
      status: "succeeded",
      at: NOW,
    });
    await appendRefundEntry(repo, job.id, "r1", 15_335);

    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    expect(
      (await repo.listGatewayRefundOutcomes([job.id])).shortfalls.map(
        (record) => [record.refundedAmount, record.shortfall],
      ),
    ).toEqual([[12_335, 3_000]]);
    expect(notificationsOf(notifier)).toEqual([
      { userId: "r1", event: { kind: "jobRefunded", jobId: job.id } },
    ]);
  });

  it("本轮开始前来源已有退款记录：这笔来源只退「实收 − 已退」，不够的部分顺延到下一个来源", async () => {
    const { clock, repo, payments, marketplace, job, ...intents } =
      await setupJobWithTopUps();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    // 上一轮：4_000 退满最新 Top-up 3_573、较早 Top-up 退掉 427，落下
    // parts，本轮开始时这两笔来源的 refunded 分别是 3_573 与 427
    const earlierEntry = await appendRefundEntry(repo, job.id, "r1", 4_000);
    clock.advance(3_600_000);
    await marketplace.advanceToNow();
    expect(
      payments.refunds.map((refund) => [refund.paymentIntentId, refund.amount]),
    ).toEqual([
      [intents.secondTopUpIntentId, 3_573],
      [intents.firstTopUpIntentId, 427],
    ]);

    // 本轮：5_000 跳过已退满的最新 Top-up，较早 Top-up 只退剩下的 835，
    // 余下 4_165 顺延到首次付款
    const laterEntry = await appendRefundEntry(repo, job.id, "r1", 5_000);
    const refundCalls = vi.spyOn(payments, "refund");
    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    expect(refundCalls).toHaveBeenCalledTimes(2);
    expect(
      payments.refunds
        .slice(2)
        .map((refund) => [
          refund.ledgerEntryId,
          refund.paymentIntentId,
          refund.amount,
        ]),
    ).toEqual([
      [laterEntry.id, intents.firstTopUpIntentId, 835],
      [laterEntry.id, intents.initialIntentId, 4_165],
    ]);
    const parts = await repo.listGatewayRefundParts([job.id]);
    expect(
      parts
        .map((part) => [part.ledgerEntryId, part.paymentIntentId, part.amount])
        .sort(),
    ).toEqual(
      [
        [earlierEntry.id, intents.secondTopUpIntentId, 3_573],
        [earlierEntry.id, intents.firstTopUpIntentId, 427],
        [laterEntry.id, intents.firstTopUpIntentId, 835],
        [laterEntry.id, intents.initialIntentId, 4_165],
      ].sort(),
    );
    const sources = (await repo.getJobFundingSources([job.id])).get(job.id)!;
    const refundedByIntent = new Map(
      sources.map((source) => [source.paymentIntentId, source.refunded]),
    );
    expect(refundedByIntent.get(intents.secondTopUpIntentId)).toBe(3_573);
    expect(refundedByIntent.get(intents.firstTopUpIntentId)).toBe(1_262);
    expect(refundedByIntent.get(intents.initialIntentId)).toBe(4_165);
    expect(error).not.toHaveBeenCalled();
    // 两条分录的 parts 都合计满额，都进了已处理集合（#2088）
    expect(await repo.listGatewayRefundEntryIds()).toEqual(
      new Set([earlierEntry.id, laterEntry.id]),
    );
  });

  /** 一笔来源里断言关心的六项（kind、topUpId、PI、实收、已退、生效时间）。 */
  const sourceShape = (source: JobFundingSource) => [
    source.kind,
    source.topUpId,
    source.paymentIntentId,
    source.amount,
    source.refunded,
    source.effectiveAt,
  ] as const;

  it("整单退款分录拆三笔全部退回：两笔 Top-up 都标成 refunded、refundReference 是各自那笔网关退款的退款号、appliedAt 不变；标之前与之后 getJobFundingSources 里这笔 Top-up 来源的 amount、refunded、effectiveAt 一致；再推一轮不再标、退款号不被覆盖、不打日志（#3781）", async () => {
    const { clock, repo, payments, marketplace, job, ...intents } =
      await setupJobWithTopUps();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    // 退前：两笔都 applied、没有退款凭据；三笔来源的已退都是 0
    const firstTopUp = (await repo.getTopUpByPaymentIntent(intents.firstTopUpIntentId))!;
    const secondTopUp = (await repo.getTopUpByPaymentIntent(intents.secondTopUpIntentId))!;
    expect({
      first: await topUpStateOf(repo, intents.firstTopUpIntentId),
      second: await topUpStateOf(repo, intents.secondTopUpIntentId),
    }).toEqual({
      first: {
        status: "applied",
        refundReference: undefined,
        appliedAt: FIRST_TOP_UP_AT,
      },
      second: {
        status: "applied",
        refundReference: undefined,
        appliedAt: SECOND_TOP_UP_AT,
      },
    });
    const sourcesBefore = (await repo.getJobFundingSources([job.id])).get(
      job.id,
    )!;
    expect(sourcesBefore.map((source) => source.refunded)).toEqual([0, 0, 0]);

    // 标 refunded 的那一刻（状态还没改）抓一份来源快照，按退款号存：
    // 两个 Top-up 各一份
    const markOriginal = repo.markTopUpRefunded.bind(repo);
    const sourcesAtMark = new Map<string, JobFundingSource[]>();
    const mark = vi
      .spyOn(repo, "markTopUpRefunded")
      .mockImplementation(async (id, reference) => {
        sourcesAtMark.set(
          reference,
          (await repo.getJobFundingSources([job.id])).get(job.id)!,
        );
        return markOriginal(id, reference);
      });
    const entry = await appendRefundEntry(repo, job.id, "r1", 15_335);

    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    const secondReference = gatewayReferenceOf(
      payments,
      entry.id,
      intents.secondTopUpIntentId,
    );
    const firstReference = gatewayReferenceOf(
      payments,
      entry.id,
      intents.firstTopUpIntentId,
    );
    // 每笔 Top-up 恰好标一次，退款号是它自己 PI 上那笔网关退款的；
    // 只改 status 与 refundReference，appliedAt 原样
    expect(mark.mock.calls).toEqual([
      [secondTopUp.id, secondReference],
      [firstTopUp.id, firstReference],
    ]);
    const expectedStates = {
      second: {
        status: "refunded",
        refundReference: secondReference,
        appliedAt: SECOND_TOP_UP_AT,
      },
      first: {
        status: "refunded",
        refundReference: firstReference,
        appliedAt: FIRST_TOP_UP_AT,
      },
    };
    expect({
      first: await topUpStateOf(repo, intents.firstTopUpIntentId),
      second: await topUpStateOf(repo, intents.secondTopUpIntentId),
    }).toEqual(expectedStates);

    // 来源在标之前（各自标记那一刻的快照：这笔 Top-up 的 part 已落、状态
    // 还没改）、之后一致：标成 refunded 不改这笔来源的 amount、refunded、
    // effectiveAt（#3779：退满的补付仍是已生效的资金来源）
    const sourcesAfter = (await repo.getJobFundingSources([job.id])).get(
      job.id,
    )!;
    const sourceOf = (sources: readonly JobFundingSource[], paymentIntentId: string) =>
      sources.find((source) => source.paymentIntentId === paymentIntentId);
    for (const paymentIntentId of [
      intents.secondTopUpIntentId,
      intents.firstTopUpIntentId,
    ]) {
      const reference = gatewayReferenceOf(payments, entry.id, paymentIntentId);
      expect(sourcesAtMark.get(reference)).toHaveLength(3);
      expect(sourceOf(sourcesAfter, paymentIntentId)).toEqual(
        sourceOf(sourcesAtMark.get(reference)!, paymentIntentId),
      );
    }
    expect(sourcesAfter.map(sourceShape)).toEqual([
      ["top_up", secondTopUp.id, intents.secondTopUpIntentId, 3_573, 3_573, SECOND_TOP_UP_AT],
      ["top_up", firstTopUp.id, intents.firstTopUpIntentId, 1_262, 1_262, FIRST_TOP_UP_AT],
      ["initial_payment", undefined, intents.initialIntentId, 10_500, 10_500, expect.any(Date)],
    ]);
    // 与退前比：amount 与生效时间不变（已退从 0 变成各自退出去的金额）
    expect(sourcesBefore.map((source) => [source.amount, source.effectiveAt])).toEqual(
      sourcesAfter.map((source) => [source.amount, source.effectiveAt]),
    );

    // 再推一轮：分录已退满进了已处理集合，不再标、退款号不被覆盖、
    // 不打日志
    clock.advance(3_600_000);
    await marketplace.advanceToNow();
    expect(mark).toHaveBeenCalledTimes(2);
    expect({
      first: await topUpStateOf(repo, intents.firstTopUpIntentId),
      second: await topUpStateOf(repo, intents.secondTopUpIntentId),
    }).toEqual(expectedStates);
    expect(error).not.toHaveBeenCalled();
  });

  it("第一轮只退掉较早 Top-up 的一部分：它保持 applied、没有退款凭据，同轮退满的最新 Top-up 照常标 refunded；两笔的 refund.created 落库后，第二轮补足时标 refunded、退款号是补足那一笔网关退款的；再推一轮不再标、退款号不变、不打日志（#3781、#3981）", async () => {
    const { clock, repo, payments, marketplace, job, ...intents } =
      await setupJobWithTopUps();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const mark = vi.spyOn(repo, "markTopUpRefunded");
    const firstTopUp = (await repo.getTopUpByPaymentIntent(intents.firstTopUpIntentId))!;
    const secondTopUp = (await repo.getTopUpByPaymentIntent(intents.secondTopUpIntentId))!;

    // 第一轮：4_000 退满最新 Top-up（实收 3_573），较早 Top-up（实收
    // 1_262）只退掉 427
    const earlierEntry = await appendRefundEntry(repo, job.id, "r1", 4_000);
    clock.advance(3_600_000);
    await marketplace.advanceToNow();
    expect(
      payments.refunds.map((refund) => [refund.paymentIntentId, refund.amount]),
    ).toEqual([
      [intents.secondTopUpIntentId, 3_573],
      [intents.firstTopUpIntentId, 427],
    ]);
    const secondReference = gatewayReferenceOf(
      payments,
      earlierEntry.id,
      intents.secondTopUpIntentId,
    );
    // 没退满的那笔不改状态；退满的那笔照常标
    expect({
      first: await topUpStateOf(repo, intents.firstTopUpIntentId),
      second: await topUpStateOf(repo, intents.secondTopUpIntentId),
    }).toEqual({
      first: {
        status: "applied",
        refundReference: undefined,
        appliedAt: FIRST_TOP_UP_AT,
      },
      second: {
        status: "refunded",
        refundReference: secondReference,
        appliedAt: SECOND_TOP_UP_AT,
      },
    });
    expect(mark.mock.calls).toEqual([[secondTopUp.id, secondReference]]);
    // Stripe 对这一轮同步成功的两笔投递 refund.created（#3981：事件落库
    // 前 part 的网关状态为空、按在途算，第二轮要把它算作已到账得先有事
    // 件）。webhook 这条路读到的仍是「较早 Top-up 只退了一部分」，不标；
    // 最新 Top-up 已是 refunded，也不再标
    await deliverRefundCreated(
      repo,
      payments,
      [
        { entryId: earlierEntry.id, paymentIntentId: intents.secondTopUpIntentId },
        { entryId: earlierEntry.id, paymentIntentId: intents.firstTopUpIntentId },
      ],
      clock.now(),
    );
    expect(mark.mock.calls).toEqual([[secondTopUp.id, secondReference]]);

    // 第二轮：新分录 5_000 先把较早 Top-up 剩下的 835 退满，再退首次付款
    // 4_165
    const laterEntry = await appendRefundEntry(repo, job.id, "r1", 5_000);
    clock.advance(3_600_000);
    await marketplace.advanceToNow();
    expect(
      payments.refunds
        .slice(2)
        .map((refund) => [refund.paymentIntentId, refund.amount]),
    ).toEqual([
      [intents.firstTopUpIntentId, 835],
      [intents.initialIntentId, 4_165],
    ]);
    const firstReference = gatewayReferenceOf(
      payments,
      laterEntry.id,
      intents.firstTopUpIntentId,
    );
    const expectedStates = {
      first: {
        status: "refunded",
        refundReference: firstReference,
        appliedAt: FIRST_TOP_UP_AT,
      },
      second: {
        status: "refunded",
        refundReference: secondReference,
        appliedAt: SECOND_TOP_UP_AT,
      },
    };
    expect({
      first: await topUpStateOf(repo, intents.firstTopUpIntentId),
      second: await topUpStateOf(repo, intents.secondTopUpIntentId),
    }).toEqual(expectedStates);
    // 最新 Top-up 第二轮没有再标：每笔 Top-up 一共标了一次
    expect(mark.mock.calls).toEqual([
      [secondTopUp.id, secondReference],
      [firstTopUp.id, firstReference],
    ]);

    // 再推一轮：两条分录都退满进了已处理集合，不再标、退款号不被覆盖、
    // 标记这一步不报错
    clock.advance(3_600_000);
    await marketplace.advanceToNow();
    expect(mark).toHaveBeenCalledTimes(2);
    expect({
      first: await topUpStateOf(repo, intents.firstTopUpIntentId),
      second: await topUpStateOf(repo, intents.secondTopUpIntentId),
    }).toEqual(expectedStates);
    // 别的规则的日志不在本议题范围（第三轮前后 jobExpiryRule 会打到
    // 期日志），只数退款与补付相关的行
    expect(
      error.mock.calls
        .flat()
        .map((line) => String(line))
        .filter((line) => line.includes("refund") || line.includes("top-up")),
    ).toEqual([]);
  });

  // 这一笔没到账（pending：钱还没出去）或不会到账（网关同步回 failed）
  // 的两种形状，安排在「最新 Top-up」那一笔上
  const unsettledLatestTopUpRefund = [
    {
      name: "网关回 pending",
      arrange: (payments: FakePaymentGateway) => payments.nextRefundPending(),
    },
    {
      name: "网关同步返回 failed",
      arrange: (payments: FakePaymentGateway) =>
        vi.spyOn(payments, "refund").mockResolvedValueOnce({
          reference: SYNC_FAILED_REFERENCE,
          status: "failed",
          createdAt: FAKE_REFUND_CREATED_AT,
        }),
    },
  ] as const;

  it.each(unsettledLatestTopUpRefund)(
    "最新 Top-up 那笔退款$name：这笔 Top-up 保持 applied、没有退款凭据；同一轮里确定到账、退满的较早 Top-up 照常标 refunded（#3781）",
    async ({ arrange }) => {
      const { clock, repo, payments, marketplace, job, ...intents } =
        await setupJobWithTopUps();
      // 同步 failed 的财务告警由 #2974 的用例断言，这里用替身吞掉
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      const mark = vi.spyOn(repo, "markTopUpRefunded");
      const firstTopUp = (await repo.getTopUpByPaymentIntent(
        intents.firstTopUpIntentId,
      ))!;
      const entry = await appendRefundEntry(repo, job.id, "r1", 15_335);
      arrange(payments);

      clock.advance(3_600_000);
      await marketplace.advanceToNow();

      // 三笔来源各落了一行 part（没到账 / 失败的那笔照常落库），后两笔
      // 真实退出去
      expect(
        (await repo.listGatewayRefundParts([job.id]))
          .map((part) => part.paymentIntentId)
          .sort(),
      ).toEqual(
        [
          intents.secondTopUpIntentId,
          intents.firstTopUpIntentId,
          intents.initialIntentId,
        ].sort(),
      );
      const firstReference = gatewayReferenceOf(
        payments,
        entry.id,
        intents.firstTopUpIntentId,
      );
      expect({
        first: await topUpStateOf(repo, intents.firstTopUpIntentId),
        second: await topUpStateOf(repo, intents.secondTopUpIntentId),
      }).toEqual({
        first: {
          status: "refunded",
          refundReference: firstReference,
          appliedAt: FIRST_TOP_UP_AT,
        },
        second: {
          status: "applied",
          refundReference: undefined,
          appliedAt: SECOND_TOP_UP_AT,
        },
      });
      expect(mark.mock.calls).toEqual([[firstTopUp.id, firstReference]]);
    },
  );

  it("同一轮两条分录退同一笔 Top-up、第一条网关同步返回 failed：失败的那笔不算进已退，第二条只退掉剩余的一部分，没退满的补付不误标 refunded；同步成功那笔的 refund.created 落库后，下一轮新分录把剩下的退满才标，退款号是补满那一笔的（#3781、#3981）", async () => {
    const { clock, repo, payments, marketplace, job, ...intents } =
      await setupJobWithTopUps();
    // 同步 failed 的财务告警由 #2974 的用例断言，这里用替身吞掉
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const mark = vi.spyOn(repo, "markTopUpRefunded");
    const secondTopUp = (await repo.getTopUpByPaymentIntent(
      intents.secondTopUpIntentId,
    ))!;
    // 第一条 1_000 从最新 Top-up（实收 3_573）退，网关同步回 failed
    await appendRefundEntry(repo, job.id, "r1", 1_000);
    vi.spyOn(payments, "refund").mockResolvedValueOnce({
      reference: SYNC_FAILED_REFERENCE,
      status: "failed",
      createdAt: FAKE_REFUND_CREATED_AT,
    });
    // 第二条 3_000：最新 Top-up 这一轮按封顶口径只剩 2_573 可退（失败的
    // 1_000 还占着额度），余下 427 从较早 Top-up 退
    const secondEntry = await appendRefundEntry(repo, job.id, "r1", 3_000);
    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    expect(
      payments.refunds.map((refund) => [refund.paymentIntentId, refund.amount]),
    ).toEqual([
      [intents.secondTopUpIntentId, 2_573],
      [intents.firstTopUpIntentId, 427],
    ]);
    // 最新 Top-up 实际只退出去 2_573：按封顶口径算（含失败的 1_000）
    // 会当成退满而误标；按确定到账的累计不够，不标。较早 Top-up 同理
    expect({
      first: await topUpStateOf(repo, intents.firstTopUpIntentId),
      second: await topUpStateOf(repo, intents.secondTopUpIntentId),
    }).toEqual({
      first: {
        status: "applied",
        refundReference: undefined,
        appliedAt: FIRST_TOP_UP_AT,
      },
      second: {
        status: "applied",
        refundReference: undefined,
        appliedAt: SECOND_TOP_UP_AT,
      },
    });
    expect(mark).not.toHaveBeenCalled();
    // Stripe 对这一轮同步成功的两笔投递 refund.created（#3981：事件落库
    // 前 part 的网关状态为空、按在途算）；同步 failed 那笔的事件派发已
    // 经写过，不重投。两笔 Top-up 都没退满，webhook 这条路也不标
    await deliverRefundCreated(
      repo,
      payments,
      [
        { entryId: secondEntry.id, paymentIntentId: intents.secondTopUpIntentId },
        { entryId: secondEntry.id, paymentIntentId: intents.firstTopUpIntentId },
      ],
      clock.now(),
    );
    expect(mark).not.toHaveBeenCalled();

    // 下一轮：失败的 1_000 已从已退里回扣，新分录 1_000 把最新 Top-up
    // 退满
    const completingEntry = await appendRefundEntry(repo, job.id, "r1", 1_000);
    clock.advance(3_600_000);
    await marketplace.advanceToNow();
    expect(
      payments.refunds
        .slice(2)
        .map((refund) => [refund.paymentIntentId, refund.amount]),
    ).toEqual([[intents.secondTopUpIntentId, 1_000]]);
    const completingReference = gatewayReferenceOf(
      payments,
      completingEntry.id,
      intents.secondTopUpIntentId,
    );
    expect(await topUpStateOf(repo, intents.secondTopUpIntentId)).toEqual({
      status: "refunded",
      refundReference: completingReference,
      appliedAt: SECOND_TOP_UP_AT,
    });
    expect(await topUpStateOf(repo, intents.firstTopUpIntentId)).toEqual({
      status: "applied",
      refundReference: undefined,
      appliedAt: FIRST_TOP_UP_AT,
    });
    expect(mark.mock.calls).toEqual([
      [secondTopUp.id, completingReference],
    ]);
    // 除了同步 failed 的财务告警，没有别的日志（标记这一步没报错）
    expect(
      error.mock.calls.filter(
        ([message]) => !String(message).startsWith("[ops-alert]"),
      ),
    ).toEqual([]);
  });

  it("markTopUpRefunded 抛错只打一行日志，不影响派发：分录照常退满落库、进已处理集合，jobRefunded 照常发；另一笔 Top-up 照常标（#3781）", async () => {
    const { clock, repo, payments, marketplace, notifier, job, ...intents } =
      await setupJobWithTopUps();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const secondTopUp = (await repo.getTopUpByPaymentIntent(
      intents.secondTopUpIntentId,
    ))!;
    const firstTopUp = (await repo.getTopUpByPaymentIntent(intents.firstTopUpIntentId))!;
    const entry = await appendRefundEntry(repo, job.id, "r1", 15_335);
    // 最先标的那一笔（最新 Top-up）落库抛错；之后回落到原实现
    const mark = vi
      .spyOn(repo, "markTopUpRefunded")
      .mockRejectedValueOnce(new Error("db down"));

    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    // 三笔网关退款、三行 part、分录进了已处理集合：标记抛错没打断派发
    expect(payments.refunds).toHaveLength(3);
    expect(await repo.listGatewayRefundParts([job.id])).toHaveLength(3);
    expect(await repo.listGatewayRefundEntryIds()).toEqual(new Set([entry.id]));
    expect(notificationsOf(notifier)).toEqual([
      { userId: "r1", event: { kind: "jobRefunded", jobId: job.id } },
    ]);
    // 只打这一行日志：带 top-up、job、PaymentIntent 的 id 与错误类型，
    // 不带错误 message
    expect(error.mock.calls.map(([message]) => message)).toEqual([
      `top-up refunded mark failed for top-up ${secondTopUp.id} (job ${job.id}, paymentIntent ${intents.secondTopUpIntentId}): Error`,
    ]);
    // 抛错的那笔没标成（没有下一轮补标，#3781 已知缺口）；另一笔照常
    expect({
      first: await topUpStateOf(repo, intents.firstTopUpIntentId),
      second: await topUpStateOf(repo, intents.secondTopUpIntentId),
    }).toEqual({
      first: {
        status: "refunded",
        refundReference: gatewayReferenceOf(payments, entry.id, intents.firstTopUpIntentId),
        appliedAt: FIRST_TOP_UP_AT,
      },
      second: {
        status: "applied",
        refundReference: undefined,
        appliedAt: SECOND_TOP_UP_AT,
      },
    });
    expect(mark.mock.calls).toEqual([
      [secondTopUp.id, gatewayReferenceOf(payments, entry.id, intents.secondTopUpIntentId)],
      [firstTopUp.id, gatewayReferenceOf(payments, entry.id, intents.firstTopUpIntentId)],
    ]);

    // 再推一轮：分录已退满，不再标（抛错的那笔也不补标）、不再打日志
    clock.advance(3_600_000);
    await marketplace.advanceToNow();
    expect(mark).toHaveBeenCalledTimes(2);
    expect(error).toHaveBeenCalledTimes(1);
  });

  it("markTopUpRefunded 返回 false（另一个实例已经先标过）：静默跳过，不打日志，不影响派发（#3781）", async () => {
    const { clock, repo, payments, marketplace, notifier, job } =
      await setupJobWithTopUps();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    // 两笔 Top-up 各标一次都返回 false（本实例的仓库没改状态，模拟状态
    // 已被别的实例改掉）
    const mark = vi.spyOn(repo, "markTopUpRefunded").mockResolvedValue(false);
    const entry = await appendRefundEntry(repo, job.id, "r1", 15_335);

    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    expect(mark).toHaveBeenCalledTimes(2);
    expect(payments.refunds).toHaveLength(3);
    expect(await repo.listGatewayRefundParts([job.id])).toHaveLength(3);
    expect(await repo.listGatewayRefundEntryIds()).toEqual(new Set([entry.id]));
    expect(notificationsOf(notifier)).toEqual([
      { userId: "r1", event: { kind: "jobRefunded", jobId: job.id } },
    ]);
    expect(error).not.toHaveBeenCalled();
  });

  // 之前轮次已落库、网关还没确认到账的退款不算退满（#3946）：来源的
  // refunded 是封顶口径，pending 的 part 也在里面，直接拿它判「退满」
  // 会把钱还没到的 Top-up 标成 refunded（宁可不标，也不标错）。先
  // pending、后到账的补标由退款 webhook 那条路径接上（#3947）
  it("第一轮 Top-up 那笔退款网关回 pending（500）、第二轮新分录同步成功退 762：合计等于实收 1262 也不标 refunded，补付保持 applied、没有退款凭据；再推一轮也不标（#3946）", async () => {
    const { clock, repo, payments, marketplace } = await setup();
    const firstTopUpAt = new Date(NOW.getTime() - 120_000);
    const paid = await publishPaid(marketplace, payments, "r1");
    const { paymentIntentId: topUpIntentId } = await applyPaidTopUp(
      repo,
      payments,
      paid.job.id,
      10_000,
      { amount: 1_200, fee: 62 },
      firstTopUpAt,
    );
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const mark = vi.spyOn(repo, "markTopUpRefunded");
    const partsOfTopUp = async () =>
      (await repo.listGatewayRefundParts([paid.job.id]))
        .filter((part) => part.paymentIntentId === topUpIntentId)
        .map((part) => [
          part.ledgerEntryId,
          part.amount,
          part.reference,
          part.gatewayStatus,
        ]);

    // 第一轮：分录 500 从 Top-up（实收 1262）退，网关受理了但没到账
    const pendingEntry = await appendRefundEntry(repo, paid.job.id, "r1", 500);
    payments.nextRefundPending();
    clock.advance(3_600_000);
    await marketplace.advanceToNow();
    const pendingReference = gatewayReferenceOf(
      payments,
      pendingEntry.id,
      topUpIntentId,
    );
    // 前提：这笔退款在网关上是 pending，part 照常落库、带 pending 状态
    expect(await payments.getRefund(pendingReference)).toMatchObject({
      paymentIntentId: topUpIntentId,
      amount: 500,
      status: "pending",
    });
    expect(await partsOfTopUp()).toEqual([
      [pendingEntry.id, 500, pendingReference, "pending"],
    ]);
    expect(mark).not.toHaveBeenCalled();

    // 第二轮：新分录 762 把 Top-up 剩下的退完，网关同步成功
    const completingEntry = await appendRefundEntry(repo, paid.job.id, "r1", 762);
    clock.advance(3_600_000);
    await marketplace.advanceToNow();
    const completingReference = gatewayReferenceOf(
      payments,
      completingEntry.id,
      topUpIntentId,
    );
    // 两笔退款都落了 part：先 pending 的 500 这时在网关上还是 pending
    //（没人确认过），确定到账的只有 762
    expect(await partsOfTopUp()).toEqual([
      [pendingEntry.id, 500, pendingReference, "pending"],
      [completingEntry.id, 762, completingReference, undefined],
    ]);
    expect(await payments.getRefund(pendingReference)).toMatchObject({
      status: "pending",
    });
    // 500 + 762 虽然等于实收 1262，钱没到的 500 不算：不标
    expect(mark).not.toHaveBeenCalled();
    expect(await topUpStateOf(repo, topUpIntentId)).toEqual({
      status: "applied",
      refundReference: undefined,
      appliedAt: firstTopUpAt,
    });

    // 再推一轮：两条分录都已退满，没有新的入口来标
    clock.advance(3_600_000);
    await marketplace.advanceToNow();
    expect(mark).not.toHaveBeenCalled();
    expect(await topUpStateOf(repo, topUpIntentId)).toEqual({
      status: "applied",
      refundReference: undefined,
      appliedAt: firstTopUpAt,
    });
    // 别的规则的日志不在本议题范围（jobExpiryRule 会打到期的日志），
    // 只数退款与补付相关的行
    expect(
      error.mock.calls
        .flat()
        .map((line) => String(line))
        .filter((line) => line.includes("refund") || line.includes("top-up")),
    ).toEqual([]);
  });

  // 同一个口径的另一半：网关外退款事件（Stripe 后台手工退的）还没落库、
  // 状态还是 pending 时，来源的 refunded 里同样算了它——也不算退满
  it("开轮前 Top-up 上有一笔网关外的 pending 退款事件（500、没落库）：本轮新分录同步成功退 762，合计等于实收 1262 也不标 refunded，补付保持 applied、没有退款凭据（#3946）", async () => {
    const { clock, repo, payments, marketplace } = await setup();
    const firstTopUpAt = new Date(NOW.getTime() - 120_000);
    const paid = await publishPaid(marketplace, payments, "r1");
    const { paymentIntentId: topUpIntentId } = await applyPaidTopUp(
      repo,
      payments,
      paid.job.id,
      10_000,
      { amount: 1_200, fee: 62 },
      firstTopUpAt,
    );
    // Stripe 后台手工退了 500，网关还没到账；webhook 事件已落库（退款
    // 不带分录 id，origin=external）
    await payments.seedExternalRefund({
      id: "re_ext_3946_pending",
      paymentIntentId: topUpIntentId,
      amount: 500,
      status: "pending",
    });
    await repo.recordGatewayRefundEvent({
      refundId: "re_ext_3946_pending",
      paymentIntentId: topUpIntentId,
      amount: 500,
      origin: "external",
      status: "pending",
      at: clock.now(),
    });
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const mark = vi.spyOn(repo, "markTopUpRefunded");

    // 新分录 762：Top-up 按封顶口径只剩 762（网关外那笔 pending 也占
    // 额度），全从 Top-up 退，网关同步成功
    const entry = await appendRefundEntry(repo, paid.job.id, "r1", 762);
    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    const reference = gatewayReferenceOf(payments, entry.id, topUpIntentId);
    expect(await repo.listGatewayRefundParts([paid.job.id])).toEqual([
      expect.objectContaining({
        ledgerEntryId: entry.id,
        paymentIntentId: topUpIntentId,
        amount: 762,
        reference,
      }),
    ]);
    // 前提：网关外那笔到这时还是 pending，钱没到
    expect(await payments.getRefund("re_ext_3946_pending")).toMatchObject({
      status: "pending",
    });
    expect(mark).not.toHaveBeenCalled();
    expect(await topUpStateOf(repo, topUpIntentId)).toEqual({
      status: "applied",
      refundReference: undefined,
      appliedAt: firstTopUpAt,
    });
    expect(
      error.mock.calls
        .flat()
        .map((line) => String(line))
        .filter((line) => line.includes("refund") || line.includes("top-up")),
    ).toEqual([]);
  });

  // 只扣分得清「钱没到」的（pending / requires_action），以及没有任何事
  // 件的（#3981，见下一条用例）。之前轮次落库的退款网关状态 succeeded
  // 时照旧算已到账——把快照改成「之前轮次落库的一律扣」，这条变红
  it("之前轮次 Top-up 那笔退款（500）网关状态 succeeded（先 pending，webhook 确认到账后事件已更新）：第二轮新分录同步成功退 762 时照旧计入，合计达到实收 1262，标 refunded、退款号是第二轮那一笔网关退款的（#3946）", async () => {
    const { clock, repo, payments, marketplace } = await setup();
    const firstTopUpAt = new Date(NOW.getTime() - 120_000);
    const paid = await publishPaid(marketplace, payments, "r1");
    const { paymentIntentId: topUpIntentId } = await applyPaidTopUp(
      repo,
      payments,
      paid.job.id,
      10_000,
      { amount: 1_200, fee: 62 },
      firstTopUpAt,
    );
    const topUp = (await repo.getTopUpByPaymentIntent(topUpIntentId))!;
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const mark = vi.spyOn(repo, "markTopUpRefunded");

    // 第一轮：分录 500 从 Top-up 退，网关回 pending
    const earlierEntry = await appendRefundEntry(repo, paid.job.id, "r1", 500);
    payments.nextRefundPending();
    clock.advance(3_600_000);
    await marketplace.advanceToNow();
    const earlierReference = gatewayReferenceOf(
      payments,
      earlierEntry.id,
      topUpIntentId,
    );
    expect(mark).not.toHaveBeenCalled();
    // webhook 确认到账：网关侧转 succeeded，事件行跟着更新
    payments.settleRefund(earlierReference);
    await repo.recordGatewayRefundEvent({
      refundId: earlierReference,
      paymentIntentId: topUpIntentId,
      amount: 500,
      origin: "platform",
      status: "succeeded",
      at: clock.now(),
    });
    // 前提：第一轮那条 part 落库了，带的网关状态正是这一条要的形状
    const earlierParts = async () =>
      (await repo.listGatewayRefundParts([paid.job.id])).map((part) => [
        part.ledgerEntryId,
        part.amount,
        part.gatewayStatus,
      ]);
    expect(await earlierParts()).toEqual([
      [earlierEntry.id, 500, "succeeded"],
    ]);

    // 第二轮：新分录 762 把 Top-up 剩下的退完，网关同步成功
    const completingEntry = await appendRefundEntry(repo, paid.job.id, "r1", 762);
    clock.advance(3_600_000);
    await marketplace.advanceToNow();
    const completingReference = gatewayReferenceOf(
      payments,
      completingEntry.id,
      topUpIntentId,
    );
    expect(await earlierParts()).toEqual([
      [earlierEntry.id, 500, "succeeded"],
      [completingEntry.id, 762, undefined],
    ]);
    // 之前那笔 500 照旧算已到账：合计达到实收，标了，退款号是这一笔的
    expect(mark.mock.calls).toEqual([[topUp.id, completingReference]]);
    expect(await topUpStateOf(repo, topUpIntentId)).toEqual({
      status: "refunded",
      refundReference: completingReference,
      appliedAt: firstTopUpAt,
    });
    // 没有退款 / 补付相关的日志
    expect(
      error.mock.calls
        .flat()
        .map((line) => String(line))
        .filter((line) => line.includes("refund") || line.includes("top-up")),
    ).toEqual([]);
  });

  // #3981（#3980 审核后续）：之前轮次的 part 没有任何事件时网关状态是空
  // 的——两种来由落到库里是同一种形状，分不清钱到没到：网关回了
  // pending、pending 事件写入失败（派发先写 part、后写事件）；网关同步
  // 成功、Stripe 的 refund.created 还没落库（同步成功派发不写事件）。状
  // 态为空按在途算（和 webhook 侧的标记同一条口径）：不然本轮新分录同
  // 步成功、两笔凑够实收就标了，可那笔的钱没到（多标）。只漏标：之后
  // 两笔的事件都到 succeeded，webhook 路径补标。把快照改回「状态为空算
  // 已到账」，这两条变红
  const earlierPartWithoutEvent = [
    {
      how: "网关回 pending、pending 事件写入失败",
      gatewayPending: true,
      eventFailedLog: true,
    },
    {
      how: "网关同步成功、Stripe 的 refund.created 还没落库",
      gatewayPending: false,
      eventFailedLog: false,
    },
  ] as const;

  it.each(earlierPartWithoutEvent)(
    "之前轮次 Top-up 那笔退款（500）$how（part 网关状态为空）：第二轮新分录同步成功退 762，合计达到实收 1262 也不标 refunded，补付保持 applied、没有退款凭据；再推一轮也不标；之后 webhook 把两笔都确认 succeeded 才标，退款号是让它退满的那一笔（#3981 验收标准 2）",
    async ({ gatewayPending, eventFailedLog }) => {
      const { clock, repo, payments, marketplace } = await setup();
      const firstTopUpAt = new Date(NOW.getTime() - 120_000);
      const paid = await publishPaid(marketplace, payments, "r1");
      const { paymentIntentId: topUpIntentId } = await applyPaidTopUp(
        repo,
        payments,
        paid.job.id,
        10_000,
        { amount: 1_200, fee: 62 },
        firstTopUpAt,
      );
      const topUp = (await repo.getTopUpByPaymentIntent(topUpIntentId))!;
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      const mark = vi.spyOn(repo, "markTopUpRefunded");
      const appliedState = {
        status: "applied",
        refundReference: undefined,
        appliedAt: firstTopUpAt,
      };
      const refundLines = () =>
        error.mock.calls
          .flat()
          .map((line) => String(line))
          .filter((line) => line.includes("refund") || line.includes("top-up"));

      // 第一轮：分录 500 从 Top-up 退
      const earlierEntry = await appendRefundEntry(repo, paid.job.id, "r1", 500);
      if (gatewayPending) {
        // 网关回 pending，pending 事件写入失败
        payments.nextRefundPending();
        vi.spyOn(repo, "recordGatewayRefundEvent").mockRejectedValueOnce(
          new Error("event insert failed"),
        );
      }
      clock.advance(3_600_000);
      await marketplace.advanceToNow();
      const earlierReference = gatewayReferenceOf(
        payments,
        earlierEntry.id,
        topUpIntentId,
      );
      const partsOfTopUp = async () =>
        (await repo.listGatewayRefundParts([paid.job.id])).map((part) => [
          part.ledgerEntryId,
          part.amount,
          part.gatewayStatus,
        ]);
      // 前提：part 落了，没有任何事件，网关状态为空；网关回 pending 那条
      // 在网关上还是 pending（钱没到）
      expect(await partsOfTopUp()).toEqual([[earlierEntry.id, 500, undefined]]);
      expect(await payments.getRefund(earlierReference)).toMatchObject({
        status: gatewayPending ? "pending" : "succeeded",
      });
      expect(mark).not.toHaveBeenCalled();

      // 第二轮：新分录 762 把 Top-up 剩下的退完，网关同步成功
      const completingEntry = await appendRefundEntry(repo, paid.job.id, "r1", 762);
      clock.advance(3_600_000);
      await marketplace.advanceToNow();
      const completingReference = gatewayReferenceOf(
        payments,
        completingEntry.id,
        topUpIntentId,
      );
      expect(await partsOfTopUp()).toEqual([
        [earlierEntry.id, 500, undefined],
        [completingEntry.id, 762, undefined],
      ]);
      // 500 + 762 等于实收 1262，但 500 那笔没有事件、说不清到没到账：不标
      expect(mark).not.toHaveBeenCalled();
      expect(await topUpStateOf(repo, topUpIntentId)).toEqual(appliedState);

      // 再推一轮：两条分录都已退满，没有新的入口来标
      clock.advance(3_600_000);
      await marketplace.advanceToNow();
      expect(mark).not.toHaveBeenCalled();
      expect(await topUpStateOf(repo, topUpIntentId)).toEqual(appliedState);
      // 除了事件写入失败那一行（有的话），没有别的退款 / 补付相关日志
      expect(refundLines()).toEqual(
        eventFailedLog
          ? [
              `refund pending event record failed for entry ${earlierEntry.id} (reference ${earlierReference}): Error`,
            ]
          : [],
      );

      // 之后 webhook 到了：先把同步成功的 762 记成 succeeded——另一笔还没
      // 有事件，仍然不标
      await deliverRefundCreated(
        repo,
        payments,
        [{ entryId: completingEntry.id, paymentIntentId: topUpIntentId }],
        clock.now(),
      );
      expect(await partsOfTopUp()).toEqual([
        [earlierEntry.id, 500, undefined],
        [completingEntry.id, 762, "succeeded"],
      ]);
      expect(mark).not.toHaveBeenCalled();
      // 500 那笔网关确认到账：两笔都有事件、都 succeeded，才标，退款号是它
      if (gatewayPending) {
        payments.settleRefund(earlierReference);
      }
      await deliverRefundCreated(
        repo,
        payments,
        [{ entryId: earlierEntry.id, paymentIntentId: topUpIntentId }],
        clock.now(),
      );
      expect(await partsOfTopUp()).toEqual([
        [earlierEntry.id, 500, "succeeded"],
        [completingEntry.id, 762, "succeeded"],
      ]);
      expect(mark.mock.calls).toEqual([[topUp.id, earlierReference]]);
      expect(await topUpStateOf(repo, topUpIntentId)).toEqual({
        status: "refunded",
        refundReference: earlierReference,
        appliedAt: firstTopUpAt,
      });
      expect(refundLines()).toHaveLength(eventFailedLog ? 1 : 0);
    },
  );

  // #3981 打回（合入 #3998 之后）：撤回原来直接取标记条件的反。作废重
  // 派后新派那笔同步成功、事件还没落库（状态为空），按标记口径算在途；
  // 这时 Stripe 重投旧那笔的 failed 事件，撤回就会把派发刚标的 refunded
  // 撤回 applied——钱在网关上其实已经退满，之后放弃时会多退。撤回只认
  // pending / requires_action 是在途，没有事件的 part 按已到账计。把撤回
  // 改回「有没有事件的 part 就撤回」，这条在重投那一步变红
  it("整笔从 Top-up 退、网关同步成功（派发当场标 refunded）→ 这笔 failed：撤回 applied → Operator 作废、下一轮重派同步成功（派发再标 refunded，新 part 还没有事件）→ Stripe 重投旧那笔的 failed：补付保持 refunded、退款凭据还是重派那笔，不撤回；之后重派那笔在网关上真的失败才撤回（#3981 打回）", async () => {
    const { clock, repo, payments, marketplace } = await setup();
    const topUpAt = new Date(NOW.getTime() - 120_000);
    const paid = await publishPaid(marketplace, payments, "r1");
    const { paymentIntentId: topUpIntentId } = await applyPaidTopUp(
      repo,
      payments,
      paid.job.id,
      10_000,
      { amount: 1_200, fee: 62 },
      topUpAt,
    );
    const topUp = (await repo.getTopUpByPaymentIntent(topUpIntentId))!;
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    // 实收 1_262，一条分录整笔从 Top-up 退
    const entry = await appendRefundEntry(repo, paid.job.id, "r1", 1_262);
    const partsOfTopUp = async () =>
      (await repo.listGatewayRefundParts([paid.job.id])).map((part) => [
        part.reference,
        part.gatewayStatus,
      ]);
    /** webhook 路由里那次调用（repo、topUps 同一仓储），事件时间取当前时刻。 */
    const webhook = (refundId: string, status: "succeeded" | "failed") => {
      clock.advance(60_000);
      return recordGatewayRefundEvent(
        { repo, topUps: repo },
        {
          refundId,
          paymentIntentId: topUpIntentId,
          amount: 1_262,
          status,
          ledgerEntryId: entry.id,
          at: clock.now(),
        },
      );
    };

    // 第一轮：网关同步成功，part 落库、事件还没到，派发当场标 refunded
    clock.advance(3_600_000);
    const issuedAt = clock.now();
    await marketplace.advanceToNow();
    const voided = gatewayReferenceOf(payments, entry.id, topUpIntentId);
    expect(await partsOfTopUp()).toEqual([[voided, undefined]]);
    expect(await topUpStateOf(repo, topUpIntentId)).toEqual({
      status: "refunded",
      refundReference: voided,
      appliedAt: topUpAt,
    });
    // Stripe 的 refund.created（succeeded）到了：已是 refunded，不变
    await webhook(voided, "succeeded");
    expect(await partsOfTopUp()).toEqual([[voided, "succeeded"]]);
    expect(await topUpStateOf(repo, topUpIntentId)).toEqual({
      status: "refunded",
      refundReference: voided,
      appliedAt: topUpAt,
    });

    // 这笔退款在网关上失败、webhook 收到 failed：已确认的已退不够实收，
    // 撤回 applied（这一步是对的）
    payments.failRefund(voided);
    await webhook(voided, "failed");
    expect(await topUpStateOf(repo, topUpIntentId)).toEqual({
      status: "applied",
      refundReference: undefined,
      appliedAt: topUpAt,
    });

    // 满 24 小时后 Operator 作废这笔退款，下一轮重派：网关同步成功，新
    // part 落库、事件还没到（状态为空），旧那笔作废后不再列出；派发当
    // 场再标 refunded，凭据是重派的那笔
    clock.set(new Date(issuedAt.getTime() + 24 * 3_600_000));
    await marketplace.voidGatewayRefund({
      jobId: paid.job.id,
      ledgerEntryId: entry.id,
      refundId: voided,
      reason: "Refund failed on Stripe",
      operatorId: "op-finance",
    });
    payments.expireIdempotencyKeys();
    clock.advance(3_600_000);
    await marketplace.advanceToNow();
    const reissued = (await repo.listGatewayRefundParts([paid.job.id]))[0]!
      .reference;
    expect(reissued).not.toBe(voided);
    expect(await partsOfTopUp()).toEqual([[reissued, undefined]]);
    const refundedByRedispatch = {
      status: "refunded",
      refundReference: reissued,
      appliedAt: topUpAt,
    };
    expect(await topUpStateOf(repo, topUpIntentId)).toEqual(
      refundedByRedispatch,
    );

    // Stripe 重投旧那笔的 failed 事件：新 part 没有事件，按已到账计——
    // 已确认的仍够实收，不撤回
    const revert = vi.spyOn(repo, "revertTopUpRefund");
    await webhook(voided, "failed");
    expect(revert).not.toHaveBeenCalled();
    expect(await topUpStateOf(repo, topUpIntentId)).toEqual(
      refundedByRedispatch,
    );

    // 对照：重派那笔后来在网关上真的失败、failed 事件到了——这时才撤回
    payments.failRefund(reissued);
    await webhook(reissued, "failed");
    expect(revert.mock.calls).toEqual([[topUp.id]]);
    expect(await topUpStateOf(repo, topUpIntentId)).toEqual({
      status: "applied",
      refundReference: undefined,
      appliedAt: topUpAt,
    });
    // 退款失败的告警只有两次「首次转失败」，旧那笔 failed 的重投、撤回
    // 自己都不打日志（推了 24 小时之后派发轮里别的告警与这里无关，只看
    // 退款失败的）
    expect(
      error.mock.calls
        .map((args) => String(args[0]))
        .filter((line) => line.includes("refund-failed")),
    ).toEqual([
      `[ops-alert] refund-failed refundId=${voided} paymentIntentId=${topUpIntentId} origin=platform`,
      `[ops-alert] refund-failed refundId=${reissued} paymentIntentId=${topUpIntentId} origin=platform`,
    ]);
  });

  // 一条分录走哪条路径、从哪些来源拆，必须在它产生时就固定下来
  //（#2087 review）：派发按「Top-up 的 effectiveAt <= 分录 at」筛这条
  // 分录的来源。筛完没有 Top-up 的分录照旧走原路径，哪怕这个 Job 现在
  // 已经有了 Top-up——否则第一次退款失败后（钱可能其实已退、记录没落
  // 下），Top-up 一生效路径就换掉、拆分键再退一次，旧键又永远不再重
  // 放，就是重复退款；拆分路径内部换拆法同理。
  it("分录产生时还没有 Top-up、第一轮原路径退款抛错，之后 Top-up 才生效：下一轮仍走原路径按分录 id 重放，不用拆分键再退一次，也不写 gateway_refund_parts", async () => {
    const { clock, repo, payments, marketplace } = await setup();
    const paid = await publishPaid(marketplace, payments, "r1");
    const job = paid.job;
    const initialIntentId = paid.intentId;
    // 第二轮重放成功后会按「可退余额 < 分录金额」补差额记录并打一次
    // 「refund capped」告警（原路径既有行为），日志用替身吞掉
    vi.spyOn(console, "error").mockImplementation(() => {});
    const refundCalls = vi.spyOn(payments, "refund");
    // 分录 E 产生时 Job 还没有 Top-up：原路径退回首次付款，网关抛错
    //（钱可能其实已经退出去），E 没落记录
    const entry = await appendRefundEntry(repo, job.id, "r1", 15_335);
    payments.failNextRefund();
    clock.advance(3_600_000);
    await marketplace.advanceToNow();
    expect(refundCalls).toHaveBeenCalledTimes(1);
    expect(payments.refunds).toHaveLength(0);

    // E 落记录之前，一笔 Top-up 生效：effectiveAt 晚于 E.at
    const topUp = await applyPaidTopUp(
      repo,
      payments,
      job.id,
      10_000,
      { amount: 1_200, fee: 62 },
      new Date(NOW.getTime() + 60_000),
    );
    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    // E 仍按原路径重放：同一个键 entry.id、同一笔 PI、同一个金额
    expect(refundCalls).toHaveBeenCalledTimes(2);
    expect(payments.refunds).toHaveLength(1);
    expect(payments.refunds[0]).toMatchObject({
      paymentIntentId: initialIntentId,
      amount: 10_500,
      idempotencyKey: entry.id,
    });
    // 没有任何「分录 id:PI id」形式的拆分键碰到网关，Top-up 的 PI 一次
    // 都没退，也没写 gateway_refund_parts
    for (const refund of payments.refunds) {
      expect(refund.idempotencyKey).not.toBe(
        `${entry.id}:${topUp.paymentIntentId}`,
      );
      expect(refund.paymentIntentId).not.toBe(topUp.paymentIntentId);
    }
    expect(await repo.listGatewayRefundParts([job.id])).toEqual([]);
    // gateway_refunds 落的是原路径的记录，下一轮不再派发
    const refunds = await repo.listGatewayRefunds();
    expect(refunds.map((record) => record.ledgerEntryId)).toEqual([entry.id]);
  });

  it("分录在较早 Top-up 上退款抛错、更新的 Top-up 之后才生效：下一轮不从更新的 Top-up 退，仍按「分录 id:较早 PI」重放同一个金额", async () => {
    const { clock, repo, payments, marketplace } = await setup();
    const paid = await publishPaid(marketplace, payments, "r1");
    const job = paid.job;
    const initialIntentId = paid.intentId;
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const refundCalls = vi.spyOn(payments, "refund");
    // 来源 [Y（1_262）, 首次付款（10_500）] 在分录 A 产生之前就齐了
    const topUpY = await applyPaidTopUp(
      repo,
      payments,
      job.id,
      10_000,
      { amount: 1_200, fee: 62 },
      new Date(NOW.getTime() - 60_000),
    );
    const entry = await appendRefundEntry(repo, job.id, "r1", 11_762);
    // 第一轮：A 在 Y 上退款抛错（钱可能其实已经退出去），parts 没落下
    payments.failNextRefund();
    clock.advance(3_600_000);
    await marketplace.advanceToNow();
    expect(refundCalls).toHaveBeenCalledTimes(1);
    expect(error).toHaveBeenCalledTimes(1);
    expect(refundCalls.mock.calls[0]?.[0]).toMatchObject({
      paymentIntentId: topUpY.paymentIntentId,
      amount: 1_262,
      idempotencyKey: `${entry.id}:${topUpY.paymentIntentId}`,
    });

    // A 落记录之前，更新的 Top-up Z 生效：effectiveAt 晚于 A.at
    const topUpZ = await applyPaidTopUp(
      repo,
      payments,
      job.id,
      11_200,
      { amount: 3_400, fee: 173 },
      new Date(NOW.getTime() + 60_000),
    );
    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    // A 的来源集合不变：仍先在 Y 上按同一个键、同一个金额重放，再退
    // 首次付款；Z 一次都没碰到
    expect(refundCalls).toHaveBeenCalledTimes(3);
    expect(refundCalls.mock.calls[1]?.[0]).toMatchObject({
      paymentIntentId: topUpY.paymentIntentId,
      amount: 1_262,
      idempotencyKey: `${entry.id}:${topUpY.paymentIntentId}`,
    });
    expect(refundCalls.mock.calls[2]?.[0]).toMatchObject({
      paymentIntentId: initialIntentId,
      amount: 10_500,
      idempotencyKey: `${entry.id}:${initialIntentId}`,
    });
    for (const call of refundCalls.mock.calls) {
      expect(call[0]?.paymentIntentId).not.toBe(topUpZ.paymentIntentId);
    }
    const parts = await repo.listGatewayRefundParts([job.id]);
    expect(
      parts.map((part) => [part.ledgerEntryId, part.paymentIntentId]),
    ).toEqual([
      [entry.id, topUpY.paymentIntentId],
      [entry.id, initialIntentId],
    ]);
    // Z 没退过：refunded 是 0
    const sources = (await repo.getJobFundingSources([job.id])).get(job.id)!;
    const refundedByIntent = new Map(
      sources.map((source) => [source.paymentIntentId, source.refunded]),
    );
    expect(refundedByIntent.get(topUpZ.paymentIntentId)).toBe(0);
    // 第二轮没有新告警（第一轮那条 dispatch failed 是预期的）；分录的
    // parts 合计满额，进了已处理集合（#2088）
    expect(error).toHaveBeenCalledTimes(1);
    expect(await repo.listGatewayRefundEntryIds()).toEqual(
      new Set([entry.id]),
    );
  });

  it("同一个 Job：Top-up 生效之前的分录走原路径（键是分录 id、写 gateway_refunds），生效之后的分录走拆分（键含 PI、写 parts），两边的退款互不串", async () => {
    const { clock, repo, payments, marketplace } = await setup();
    const paid = await publishPaid(marketplace, payments, "r1");
    const job = paid.job;
    const initialIntentId = paid.intentId;
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    // E1 在 Top-up 生效之前产生：走原路径
    const beforeEntry = await appendRefundEntry(repo, job.id, "r1", 2_000);
    // Top-up 生效（effectiveAt 在 E1 之后、E2 之前）
    const topUp = await applyPaidTopUp(
      repo,
      payments,
      job.id,
      10_000,
      { amount: 1_200, fee: 62 },
      new Date(NOW.getTime() + 60_000),
    );
    // E2 在生效之后产生：走拆分路径，1_262 正好退满这笔 Top-up
    const afterEntry = await appendRefundEntry(
      repo,
      job.id,
      "r1",
      1_262,
      new Date(NOW.getTime() + 120_000),
    );

    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    expect(payments.refunds).toHaveLength(2);
    expect(payments.refunds[0]).toMatchObject({
      paymentIntentId: initialIntentId,
      amount: 2_000,
      idempotencyKey: beforeEntry.id,
    });
    expect(payments.refunds[1]).toMatchObject({
      paymentIntentId: topUp.paymentIntentId,
      amount: 1_262,
      idempotencyKey: `${afterEntry.id}:${topUp.paymentIntentId}`,
    });
    // 两张表的划分：E1 进 gateway_refunds，E2 只写 parts
    const refunds = await repo.listGatewayRefunds();
    expect(refunds.map((record) => record.ledgerEntryId)).toEqual([
      beforeEntry.id,
    ]);
    const parts = await repo.listGatewayRefundParts([job.id]);
    expect(
      parts.map((part) => [part.ledgerEntryId, part.paymentIntentId]),
    ).toEqual([[afterEntry.id, topUp.paymentIntentId]]);
    // 每笔来源的 refunded：首次付款只承担 E1，Top-up 恰好退满 E2
    const sources = (await repo.getJobFundingSources([job.id])).get(job.id)!;
    const refundedByIntent = new Map(
      sources.map((source) => [source.paymentIntentId, source.refunded]),
    );
    expect(refundedByIntent.get(initialIntentId)).toBe(2_000);
    expect(refundedByIntent.get(topUp.paymentIntentId)).toBe(1_262);
    expect(error).not.toHaveBeenCalled();
    // 已处理集合里两条都有：E1 由 gateway_refunds 记了，E2 的 parts
    // 合计满额、也被并了进来（#2088），下一轮整条不再派发
    expect(await repo.listGatewayRefundEntryIds()).toEqual(
      new Set([beforeEntry.id, afterEntry.id]),
    );
  });

  it("同一轮里原路径先退、拆分后退同一笔首次付款：拆分那条的可退余额已经扣掉原路径本轮退的，网关一次就退成（#1996 验收 5）", async () => {
    const { clock, repo, payments, marketplace } = await setup();
    const paid = await publishPaid(marketplace, payments, "r1");
    const job = paid.job;
    const initialIntentId = paid.intentId;
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const refundCalls = vi.spyOn(payments, "refund");
    // E1 在 Top-up 生效之前产生：走原路径，从首次付款退 9_000
    const beforeEntry = await appendRefundEntry(repo, job.id, "r1", 9_000);
    // Top-up 生效在 E1 之后、E2 之前
    const topUp = await applyPaidTopUp(
      repo,
      payments,
      job.id,
      10_000,
      { amount: 1_200, fee: 62 },
      new Date(NOW.getTime() + 60_000),
    );
    // E2 在生效之后产生：走拆分，3_262 = Top-up 1_262 + 首次付款 2_000。
    // 两条分录要从首次付款退 9_000 + 2_000 = 11_000，超过实收 10_500：
    // 本轮已退不互相计入的话，E2 会照 2_000 调网关、被 Fake 拒
    const afterEntry = await appendRefundEntry(
      repo,
      job.id,
      "r1",
      3_262,
      new Date(NOW.getTime() + 120_000),
    );

    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    // 网关三次全部受理：E1 退 9_000；E2 先退满 Top-up，再从首次付款退
    // 1_500（10_500 − E1 已退的 9_000），不是 2_000、没有被拒
    expect(refundCalls).toHaveBeenCalledTimes(3);
    expect(
      payments.refunds.map((refund) => [refund.paymentIntentId, refund.amount]),
    ).toEqual([
      [initialIntentId, 9_000],
      [topUp.paymentIntentId, 1_262],
      [initialIntentId, 1_500],
    ]);
    expect(refundCalls.mock.calls[2]?.[0]).toMatchObject({
      paymentIntentId: initialIntentId,
      amount: 1_500,
      idempotencyKey: `${afterEntry.id}:${initialIntentId}`,
    });
    // 没有失败告警；E2 超出可退余额的 500 走封顶差额
    expect(error).toHaveBeenCalledTimes(1);
    expect(error).toHaveBeenCalledWith(
      `refund capped for entry ${afterEntry.id} (job ${job.id}, paymentIntent ${initialIntentId}): shortfall recorded for manual handling`,
    );
    // 落库：E1 进 gateway_refunds；E2 写两条 parts 加一条差额记录
    const refunds = await repo.listGatewayRefunds();
    expect(refunds.map((record) => [record.ledgerEntryId, record.amount])).toEqual([
      [beforeEntry.id, 9_000],
    ]);
    const parts = await repo.listGatewayRefundParts([job.id]);
    expect(
      parts.map((part) => [
        part.ledgerEntryId,
        part.paymentIntentId,
        part.amount,
      ]),
    ).toEqual([
      [afterEntry.id, topUp.paymentIntentId, 1_262],
      [afterEntry.id, initialIntentId, 1_500],
    ]);
    const outcomes = await repo.listGatewayRefundOutcomes([job.id]);
    expect(outcomes.shortfalls).toEqual([
      {
        ledgerEntryId: afterEntry.id,
        jobId: job.id,
        paymentIntentId: initialIntentId,
        entryAmount: 3_262,
        refundedAmount: 2_762,
        shortfall: 500,
      },
    ]);
    // 落库口径与网关一致：首次付款退满 10_500、Top-up 退满 1_262
    const sources = (await repo.getJobFundingSources([job.id])).get(job.id)!;
    const refundedByIntent = new Map(
      sources.map((source) => [source.paymentIntentId, source.refunded]),
    );
    expect(refundedByIntent.get(initialIntentId)).toBe(10_500);
    expect(refundedByIntent.get(topUp.paymentIntentId)).toBe(1_262);
  });

  // #2141 代理验收补充：原路径在首次付款上网关抛错（钱可能已退）之后，
  // 同一个 Job 排在后面的分录本轮静默跳过（#3635：可重试的失败让 Job
  // 进退避，不再打「refund deferred」），不能照没扣这笔的余额再调网关。
  // 别的 Job 在同一笔首次付款上的分录仍由共用的 uncertain 表挡住
  it("同一轮里原路径在首次付款上网关抛错：同一个 Job 排在后面的拆分分录整条静默跳过，不调网关、不打 refund deferred；退避到期后两条一起派发（#2141 代理验收补充）", async () => {
    const { clock, repo, payments, marketplace } = await setup();
    const paid = await publishPaid(marketplace, payments, "r1");
    const job = paid.job;
    const initialIntentId = paid.intentId;
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const refundCalls = vi
      .spyOn(payments, "refund")
      .mockRejectedValueOnce(new Error("gateway timeout"));
    const beforeEntry = await appendRefundEntry(repo, job.id, "r1", 9_000);
    const topUp = await applyPaidTopUp(
      repo,
      payments,
      job.id,
      10_000,
      { amount: 1_200, fee: 62 },
      new Date(NOW.getTime() + 60_000),
    );
    const afterEntry = await appendRefundEntry(
      repo,
      job.id,
      "r1",
      3_262,
      new Date(NOW.getTime() + 120_000),
    );

    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    // 网关只调了一次：E1 抛错的那次。E2 属于同一个 Job，本轮静默跳过，
    // 连 Top-up 那份也没退。日志只有 E1 的 dispatch failed，没有 deferred
    expect(refundCalls).toHaveBeenCalledTimes(1);
    expect(
      refundCalls.mock.calls.map((call) => call[0].paymentIntentId),
    ).toEqual([initialIntentId]);
    expect(payments.refunds).toEqual([]);
    expect(error).toHaveBeenCalledTimes(1);
    expect(error).toHaveBeenCalledWith(
      `refund dispatch failed for entry ${beforeEntry.id} (job ${job.id}, paymentIntent ${initialIntentId}): Error`,
    );
    expect(await repo.listGatewayRefunds()).toEqual([]);

    // 退避（10 秒）到期后的下一轮：E1 用同一把幂等键补发；E2 按「Top-up
    // 在先」退两份，首次付款只退扣掉 E1 之后剩下的 1_500，不超退
    clock.advance(10_000);
    await marketplace.advanceToNow();
    expect(
      refundCalls.mock.calls.map((call) => [
        call[0].ledgerEntryId,
        call[0].paymentIntentId,
        call[0].amount,
      ]),
    ).toEqual([
      [beforeEntry.id, initialIntentId, 9_000],
      [beforeEntry.id, initialIntentId, 9_000],
      [afterEntry.id, topUp.paymentIntentId, 1_262],
      [afterEntry.id, initialIntentId, 1_500],
    ]);
    expect(await repo.getRefundDispatchAttempt(beforeEntry.id)).toBeNull();
    // 第二轮只多一条 E2 的差额告警（3_262 只退得出 2_762），没有新的
    // dispatch failed 或 deferred
    expect(
      error.mock.calls.filter((call) => /refund dispatch failed|refund deferred/.test(call[0])),
    ).toEqual([
      [`refund dispatch failed for entry ${beforeEntry.id} (job ${job.id}, paymentIntent ${initialIntentId}): Error`],
    ]);
    expect(error).toHaveBeenCalledTimes(2);
  });

  it("同一轮里拆分先退、原路径后退同一笔首次付款：原路径那条的可退余额已经扣掉拆分本轮退的，网关一次就退成（#1996 验收 5）", async () => {
    const { clock, repo, payments, marketplace } = await setup();
    const paid = await publishPaid(marketplace, payments, "r1");
    const job = paid.job;
    const initialIntentId = paid.intentId;
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const refundCalls = vi.spyOn(payments, "refund");
    // Top-up 先生效；E1 在生效之后产生：走拆分，3_262 = Top-up 1_262 +
    // 首次付款 2_000
    const topUp = await applyPaidTopUp(
      repo,
      payments,
      job.id,
      10_000,
      { amount: 1_200, fee: 62 },
      new Date(NOW.getTime() + 60_000),
    );
    const afterEntry = await appendRefundEntry(
      repo,
      job.id,
      "r1",
      3_262,
      new Date(NOW.getTime() + 120_000),
    );
    // E2 虽然产生在生效之前、走原路径，但插进账本时排在 E1 后面：本轮
    // 先拆分、后原路径。9_000 加上 E1 已从首次付款退的 2_000 = 11_000，
    // 超过实收 10_500：不互相计入的话，E2 会照 9_000 调网关、被 Fake 拒
    const beforeEntry = await appendRefundEntry(repo, job.id, "r1", 9_000);

    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    // 网关三次全部受理：E1 先退满 Top-up、再退首次付款 2_000；E2 从
    // 首次付款退 8_500（10_500 − E1 已退的 2_000），不是 9_000、没有被拒
    expect(refundCalls).toHaveBeenCalledTimes(3);
    expect(
      payments.refunds.map((refund) => [refund.paymentIntentId, refund.amount]),
    ).toEqual([
      [topUp.paymentIntentId, 1_262],
      [initialIntentId, 2_000],
      [initialIntentId, 8_500],
    ]);
    expect(refundCalls.mock.calls[2]?.[0]).toMatchObject({
      paymentIntentId: initialIntentId,
      amount: 8_500,
      idempotencyKey: beforeEntry.id,
    });
    // 没有失败告警；E2 的 500 差额走封顶
    expect(error).toHaveBeenCalledTimes(1);
    expect(error).toHaveBeenCalledWith(
      `refund capped for entry ${beforeEntry.id} (job ${job.id}, paymentIntent ${initialIntentId}): shortfall recorded for manual handling`,
    );
    // 落库：E1 写两条 parts；E2 进 gateway_refunds 加一条差额记录
    const parts = await repo.listGatewayRefundParts([job.id]);
    expect(
      parts.map((part) => [
        part.ledgerEntryId,
        part.paymentIntentId,
        part.amount,
      ]),
    ).toEqual([
      [afterEntry.id, topUp.paymentIntentId, 1_262],
      [afterEntry.id, initialIntentId, 2_000],
    ]);
    const refunds = await repo.listGatewayRefunds();
    expect(refunds.map((record) => [record.ledgerEntryId, record.amount])).toEqual([
      [beforeEntry.id, 8_500],
    ]);
    const outcomes = await repo.listGatewayRefundOutcomes([job.id]);
    expect(outcomes.shortfalls).toEqual([
      {
        ledgerEntryId: beforeEntry.id,
        jobId: job.id,
        paymentIntentId: initialIntentId,
        entryAmount: 9_000,
        refundedAmount: 8_500,
        shortfall: 500,
      },
    ]);
    // 落库口径与网关一致：首次付款退满 10_500、Top-up 退满 1_262
    const sources = (await repo.getJobFundingSources([job.id])).get(job.id)!;
    const refundedByIntent = new Map(
      sources.map((source) => [source.paymentIntentId, source.refunded]),
    );
    expect(refundedByIntent.get(initialIntentId)).toBe(10_500);
    expect(refundedByIntent.get(topUp.paymentIntentId)).toBe(1_262);
  });

  it("Top-up 的生效时间与分录 at 恰好相同（同一次读时钟）：这笔 Top-up 算进分录的来源，走拆分、先退 Top-up（#2100 代理验收）", async () => {
    const { clock, repo, payments, marketplace } = await setup();
    const paid = await publishPaid(marketplace, payments, "r1");
    const job = paid.job;
    const same = new Date(NOW.getTime() + 60_000);
    const topUp = await applyPaidTopUp(
      repo,
      payments,
      job.id,
      10_000,
      { amount: 1_200, fee: 62 },
      same,
    );
    const entry = await appendRefundEntry(repo, job.id, "r1", 1_262, same);

    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    expect(payments.refunds).toHaveLength(1);
    expect(payments.refunds[0]).toMatchObject({
      paymentIntentId: topUp.paymentIntentId,
      amount: 1_262,
      idempotencyKey: `${entry.id}:${topUp.paymentIntentId}`,
    });
    expect(await repo.listGatewayRefunds()).toEqual([]);
  });

  it("前一条分录让 Top-up 的已退金额变得不确定：同一轮后面的分录不跳过它去退首次付款，整条留到下一轮按「最新 Top-up 在先」退（#2100 代理验收）", async () => {
    const { clock, repo, payments, marketplace } = await setup();
    const paid = await publishPaid(marketplace, payments, "r1");
    const job = paid.job;
    const initialIntentId = paid.intentId;
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const refundCalls = vi.spyOn(payments, "refund");
    // 来源 [Y（1_262）, 首次付款]，两条分录都在 Y 生效之后产生
    const topUpY = await applyPaidTopUp(
      repo,
      payments,
      job.id,
      10_000,
      { amount: 1_200, fee: 62 },
      new Date(NOW.getTime() - 60_000),
    );
    const first = await appendRefundEntry(repo, job.id, "r1", 500);
    const second = await appendRefundEntry(repo, job.id, "r1", 500);

    // 第一轮：第一条在 Y 上抛错（钱可能已退），Y 本轮不确定；第二条
    // 不能绕过 Y 去退首次付款，否则下一轮它会改从 Y 退、换了键（#3635
    // 之后：同一个 Job 的第二条本轮整条跳过，下一轮才派发）
    payments.failNextRefund();
    clock.advance(3_600_000);
    await marketplace.advanceToNow();
    expect(refundCalls).toHaveBeenCalledTimes(1);
    // 第一条打「refund dispatch failed」；第二条属于同一个 Job，因可重试
    // 失败进入退避而整条静默跳过（#3635：不再打「refund deferred」）
    expect(error).toHaveBeenCalledTimes(1);
    expect(error.mock.calls[0]?.[0]).toBe(
      `refund dispatch failed for entry ${first.id} (job ${job.id}, paymentIntent ${topUpY.paymentIntentId}): Error`,
    );

    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    const keys = refundCalls.mock.calls.map((call) => call[0]?.idempotencyKey);
    expect(keys).toEqual([
      `${first.id}:${topUpY.paymentIntentId}`,
      `${first.id}:${topUpY.paymentIntentId}`,
      `${second.id}:${topUpY.paymentIntentId}`,
    ]);
    expect(keys).not.toContain(`${second.id}:${initialIntentId}`);
    // 第二轮不再有新日志：两条分录都推进完了
    expect(error).toHaveBeenCalledTimes(1);
  });

  it("原路径的分录遇可重试错误后：同一个 Job 排在后面的分录本轮静默跳过，不调网关、不打 refund deferred；退避到期后下一轮一起补发（#1996 验收 6，#3635 起调整）", async () => {
    const { clock, repo, payments, marketplace } = await setup();
    const paid = await publishPaid(marketplace, payments, "r1");
    const job = paid.job;
    const initialIntentId = paid.intentId;
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const refundCalls = vi.spyOn(payments, "refund");
    // 两条分录都产生在 Top-up 生效之前：都走原路径、同一笔首次付款。
    // E1 的网关调用抛错（可重试）→ 这个 Job 进入退避；E2 属于同一个
    // Job，本轮不再调网关（也不打 dispatch failed），静默跳过、不打
    //「refund deferred」（#1996 验收 6 原来要求打这条，#3635 起改为不打）
    const topUp = await applyPaidTopUp(
      repo,
      payments,
      job.id,
      10_000,
      { amount: 1_200, fee: 62 },
      new Date(NOW.getTime() + 60_000),
    );
    const first = await appendRefundEntry(repo, job.id, "r1", 500);
    const second = await appendRefundEntry(repo, job.id, "r1", 500);

    payments.failNextRefund();
    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    expect(refundCalls).toHaveBeenCalledTimes(1);
    expect(error).toHaveBeenCalledTimes(1);
    expect(error.mock.calls[0]?.[0]).toBe(
      `refund dispatch failed for entry ${first.id} (job ${job.id}, paymentIntent ${initialIntentId}): Error`,
    );
    expect(
      error.mock.calls.filter(([message]) => message.startsWith("refund deferred")),
    ).toHaveLength(0);
    // 记下退避：1 次，10 秒后再试
    expect(await repo.getRefundDispatchAttempt(first.id)).toMatchObject({
      attempts: 1,
      nextAttemptAt: new Date(clock.now().getTime() + 10_000),
    });

    // 第二轮（退避到期后）：E1 重放退成，E2 正常退，没有新的日志
    clock.advance(10_000);
    await marketplace.advanceToNow();

    const keys = refundCalls.mock.calls.map((call) => call[0]?.idempotencyKey);
    expect(keys).toEqual([first.id, first.id, second.id]);
    // 第一次调用被旋钮拦下、没进网关的 refunds：落库的是后两次
    expect(refundCalls.mock.calls.map((call) => call[0]?.amount)).toEqual([
      500, 500, 500,
    ]);
    // 三次都落在首次付款上，Top-up 的 PI 没被碰
    for (const call of refundCalls.mock.calls) {
      expect(call[0]?.paymentIntentId).toBe(initialIntentId);
    }
    // 派发成功后退避记录清掉
    expect(await repo.getRefundDispatchAttempt(first.id)).toBeNull();
    expect(error).toHaveBeenCalledTimes(1);
  });

  it("拆分时某笔来源退款成功但落记录失败：本轮不再碰后面的来源，下一轮先按同一个键重放这笔、补上记录再接着退（#2100 代理验收）", async () => {
    const { clock, repo, payments, marketplace } = await setup();
    const paid = await publishPaid(marketplace, payments, "r1");
    const job = paid.job;
    const initialIntentId = paid.intentId;
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const refundCalls = vi.spyOn(payments, "refund");
    // 来源 [Y（1_262）, 首次付款]，分录 2_000 要拆到两笔上
    const topUpY = await applyPaidTopUp(
      repo,
      payments,
      job.id,
      10_000,
      { amount: 1_200, fee: 62 },
      new Date(NOW.getTime() - 60_000),
    );
    const entry = await appendRefundEntry(repo, job.id, "r1", 2_000);

    // 第一轮：Y 上退款成功、落记录失败，本轮停在 Y
    vi.spyOn(repo, "recordGatewayRefundPart").mockRejectedValueOnce(
      new Error("db down"),
    );
    clock.advance(3_600_000);
    await marketplace.advanceToNow();
    expect(refundCalls).toHaveBeenCalledTimes(1);
    expect(error).toHaveBeenCalledTimes(1);
    // 完整文案与次数（#2088）：带分录、Job、PI、reference 与错误类型
    expect(error).toHaveBeenCalledWith(
      `refund succeeded but record failed for entry ${entry.id} (job ${job.id}, paymentIntent ${topUpY.paymentIntentId}, reference ${payments.refunds[0]?.reference}): Error`,
    );

    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    expect(
      refundCalls.mock.calls.map((call) => [
        call[0]?.idempotencyKey,
        call[0]?.amount,
      ]),
    ).toEqual([
      [`${entry.id}:${topUpY.paymentIntentId}`, 1_262],
      [`${entry.id}:${topUpY.paymentIntentId}`, 1_262],
      [`${entry.id}:${initialIntentId}`, 738],
    ]);
    const parts = await repo.listGatewayRefundParts([job.id]);
    expect(parts.map((part) => [part.paymentIntentId, part.amount])).toEqual([
      [topUpY.paymentIntentId, 1_262],
      [initialIntentId, 738],
    ]);
    expect(error).toHaveBeenCalledTimes(1);
  });

  it("拆分中途某次网关退款失败：已经成功的来源下一轮不重退，从失败那笔接着退，幂等键和金额都和上一轮相同（#2088）", async () => {
    const { clock, repo, payments, marketplace, job, ...intents } =
      await setupJobWithTopUps();
    const entry = await appendRefundEntry(repo, job.id, "r1", 15_335);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    // 第一轮：最新、较早两笔 Top-up 退成并落了 parts，轮到首次付款时
    // 抛错（钱可能其实已经退出去）。failNextRefund 挡的是下一次调用，
    // 这里要第三次才失败，用 mock 队列前两次放行
    const realRefund = payments.refund.bind(payments);
    const refundCalls = vi
      .spyOn(payments, "refund")
      .mockImplementationOnce(async (input) => realRefund(input))
      .mockImplementationOnce(async (input) => realRefund(input))
      .mockRejectedValueOnce(new Error("gateway down"));
    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    expect(refundCalls).toHaveBeenCalledTimes(3);
    // 前两笔退成并落了记录；失败那笔网关侧没有记录
    expect(payments.refunds.map((refund) => refund.paymentIntentId)).toEqual([
      intents.secondTopUpIntentId,
      intents.firstTopUpIntentId,
    ]);
    expect(error).toHaveBeenCalledTimes(1);
    expect(error).toHaveBeenCalledWith(
      `refund dispatch failed for entry ${entry.id} (job ${job.id}, paymentIntent ${intents.initialIntentId}): Error`,
    );

    // 第二轮：只有失败那笔的网关调用——已经退出去的两笔不重退；重试
    // 用的幂等键和金额与上一轮那次一模一样
    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    expect(refundCalls).toHaveBeenCalledTimes(4);
    expect(refundCalls.mock.calls[2]?.[0]).toEqual({
      paymentIntentId: intents.initialIntentId,
      amount: 10_500,
      idempotencyKey: `${entry.id}:${intents.initialIntentId}`,
      ledgerEntryId: entry.id,
    });
    expect(refundCalls.mock.calls[3]?.[0]).toEqual(
      refundCalls.mock.calls[2]?.[0],
    );
    // 三笔 parts 齐了，各来源一笔
    const parts = await repo.listGatewayRefundParts([job.id]);
    expect(parts.map((part) => [part.paymentIntentId, part.amount])).toEqual([
      [intents.secondTopUpIntentId, 3_573],
      [intents.firstTopUpIntentId, 1_262],
      [intents.initialIntentId, 10_500],
    ]);
    // 第二轮没有新告警；分录的 parts 已合计满额，进已处理集合
    expect(error).toHaveBeenCalledTimes(1);
    expect(await repo.listGatewayRefundEntryIds()).toEqual(
      new Set([entry.id]),
    );
  });

  it("分录金额超过所有来源合计：三笔来源各自退满（封顶按所有来源的总额算，不只按首次付款），差额记录的 refundedAmount 是所有来源合计（#2088）", async () => {
    const { clock, repo, payments, marketplace, job, ...intents } =
      await setupJobWithTopUps();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const shortfallRecord = vi.spyOn(repo, "recordGatewayRefundShortfall");
    const refundCalls = vi.spyOn(payments, "refund");
    // 三笔来源实收合计 15_335（首次付款只占 10_500），分录要退 16_000：
    // 全部退满还差 665
    const entry = await appendRefundEntry(repo, job.id, "r1", 16_000);

    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    expect(refundCalls).toHaveBeenCalledTimes(3);
    expect(
      payments.refunds.map((refund) => [refund.paymentIntentId, refund.amount]),
    ).toEqual([
      [intents.secondTopUpIntentId, 3_573],
      [intents.firstTopUpIntentId, 1_262],
      [intents.initialIntentId, 10_500],
    ]);
    // 差额记录：refundedAmount 是所有来源合计退出的 15_335，差额 665，
    // 落在首次付款的 PI 上（表里每条分录只放一个 PI，来源顺序里它最后）
    expect(shortfallRecord).toHaveBeenCalledTimes(1);
    expect(shortfallRecord).toHaveBeenCalledWith({
      ledgerEntryId: entry.id,
      jobId: job.id,
      paymentIntentId: intents.initialIntentId,
      entryAmount: 16_000,
      refundedAmount: 15_335,
      shortfall: 665,
    });
    expect(error).toHaveBeenCalledTimes(1);
    expect(error).toHaveBeenCalledWith(
      `refund capped for entry ${entry.id} (job ${job.id}, paymentIntent ${intents.initialIntentId}): shortfall recorded for manual handling`,
    );

    // 第二轮：分录经差额记录进已处理集合，不再派发、不再告警
    clock.advance(3_600_000);
    await marketplace.advanceToNow();
    expect(refundCalls).toHaveBeenCalledTimes(3);
    expect(shortfallRecord).toHaveBeenCalledTimes(1);
    expect(error).toHaveBeenCalledTimes(1);
    expect(await repo.listGatewayRefundEntryIds()).toEqual(
      new Set([entry.id]),
    );
  });

  it("上一轮已退一部分（落了 parts）、这一轮续退到来源耗尽：差额记录的 refundedAmount 含上一轮的 parts（#2120 代理验收）", async () => {
    const { clock, repo, payments, marketplace, job, ...intents } =
      await setupJobWithTopUps();
    vi.spyOn(console, "error").mockImplementation(() => {});
    const shortfallRecord = vi.spyOn(repo, "recordGatewayRefundShortfall");
    // 分录 16_000 超过三笔来源合计 15_335。第一轮第二笔（较早 Top-up）
    // 网关抛错：只有最新 Top-up 那笔 3_573 落了 parts，本轮不记差额
    const entry = await appendRefundEntry(repo, job.id, "r1", 16_000);
    const realRefund = payments.refund.bind(payments);
    vi.spyOn(payments, "refund")
      .mockImplementationOnce(async (input) => realRefund(input))
      .mockRejectedValueOnce(new Error("gateway down"));

    clock.advance(3_600_000);
    await marketplace.advanceToNow();
    expect(shortfallRecord).not.toHaveBeenCalled();
    expect(
      (await repo.listGatewayRefundParts([job.id])).map((part) => [
        part.paymentIntentId,
        part.amount,
      ]),
    ).toEqual([[intents.secondTopUpIntentId, 3_573]]);

    // 第二轮续退较早 Top-up 与首次付款，退完还差 665：refundedAmount 是
    // 两轮合计 15_335，不是只算本轮的 11_762
    clock.advance(3_600_000);
    await marketplace.advanceToNow();
    expect(shortfallRecord).toHaveBeenCalledTimes(1);
    expect(shortfallRecord).toHaveBeenCalledWith({
      ledgerEntryId: entry.id,
      jobId: job.id,
      paymentIntentId: intents.initialIntentId,
      entryAmount: 16_000,
      refundedAmount: 15_335,
      shortfall: 665,
    });
  });

  it("落 parts 返回的金额或参考号与本次发出的一致时不打日志；不一致时打一条只带分录与 PI 的 mismatch 日志，派发不受影响（#2088）", async () => {
    const { clock, repo, payments, marketplace, job, ...intents } =
      await setupJobWithTopUps();
    const entry = await appendRefundEntry(repo, job.id, "r1", 15_335);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    // 第一次落 parts 时返回被改过 amount 的记录（模拟库里的记录与网关
    // 发出的对不上）；InMemory 的原方法先绑出来绕过 spy
    const realRecordPart = repo.recordGatewayRefundPart.bind(repo);
    vi.spyOn(repo, "recordGatewayRefundPart").mockImplementationOnce(
      async (record) => ({
        ...(await realRecordPart(record)),
        amount: record.amount + 1,
      }),
    );

    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    // 只有被改的那笔打一条，后两笔落库与发出一致、不打；文案只带分录
    // id 与 PaymentIntent id，不带金额（金额靠这两个 id 查库）
    expect(error).toHaveBeenCalledTimes(1);
    expect(error).toHaveBeenCalledWith(
      `refund part record mismatch for entry ${entry.id} (paymentIntent ${intents.secondTopUpIntentId}): recorded amount or reference differs from the dispatched refund`,
    );
    const logged = error.mock.calls.flat().join(" ");
    expect(
      withoutIds(logged, entry.id, intents.secondTopUpIntentId),
    ).not.toMatch(/\d/);
    // 日志不改变派发：三笔 parts 照常落库，金额就是发出的金额
    const parts = await repo.listGatewayRefundParts([job.id]);
    expect(parts.map((part) => [part.paymentIntentId, part.amount])).toEqual([
      [intents.secondTopUpIntentId, 3_573],
      [intents.firstTopUpIntentId, 1_262],
      [intents.initialIntentId, 10_500],
    ]);

    // 第二轮照常：parts 合计满额，不再派发
    const refundCalls = vi.spyOn(payments, "refund");
    clock.advance(3_600_000);
    await marketplace.advanceToNow();
    expect(refundCalls).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledTimes(1);
  });

  it("落 parts 返回的参考号与本次发出的不一致（金额一致）时也打一条只带分录与 PI 的 mismatch 日志（#2088）", async () => {
    const { clock, repo, payments, marketplace, job, ...intents } =
      await setupJobWithTopUps();
    const entry = await appendRefundEntry(repo, job.id, "r1", 15_335);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    // 第一次落 parts 时返回参考号被改过、金额不变的记录；InMemory 的原
    // 方法先绑出来绕过 spy
    const realRecordPart = repo.recordGatewayRefundPart.bind(repo);
    vi.spyOn(repo, "recordGatewayRefundPart").mockImplementationOnce(
      async (record) => ({
        ...(await realRecordPart(record)),
        reference: "re_other",
      }),
    );

    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    expect(error).toHaveBeenCalledTimes(1);
    expect(error).toHaveBeenCalledWith(
      `refund part record mismatch for entry ${entry.id} (paymentIntent ${intents.secondTopUpIntentId}): recorded amount or reference differs from the dispatched refund`,
    );
    const logged = error.mock.calls.flat().join(" ");
    expect(
      withoutIds(logged, entry.id, intents.secondTopUpIntentId),
    ).not.toMatch(/\d/);
    // 不带参考号：既不带库里返回的，也不带网关发出的
    expect(logged).not.toContain("re_other");
    const dispatchedReference = payments.refunds[0]!.reference;
    expect(logged).not.toContain(dispatchedReference);
    // 派发不受影响：三笔照常退出
    expect(
      payments.refunds.map((refund) => [refund.paymentIntentId, refund.amount]),
    ).toEqual([
      [intents.secondTopUpIntentId, 3_573],
      [intents.firstTopUpIntentId, 1_262],
      [intents.initialIntentId, 10_500],
    ]);
  });

  it("落 parts 返回的金额比本次发出的少 1 分（参考号一致）时，退没退满按库里那条 part 的金额算：这笔 Top-up 保持 applied、没有退款凭据，mismatch 日志恰好一条；同轮落库与发出一致的另一笔 Top-up 照常标，派发不受影响（#3945）", async () => {
    const { clock, repo, payments, marketplace, job, ...intents } =
      await setupJobWithTopUps();
    const entry = await appendRefundEntry(repo, job.id, "r1", 15_335);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    // 最新 Top-up 那笔（3_573）落 parts 时返回被改小 1 分的记录（模拟
    // 库里落的金额与网关发出的对不上）；InMemory 的原方法先绑出来绕过 spy
    const realRecordPart = repo.recordGatewayRefundPart.bind(repo);
    vi.spyOn(repo, "recordGatewayRefundPart").mockImplementationOnce(
      async (record) => ({
        ...(await realRecordPart(record)),
        amount: record.amount - 1,
      }),
    );
    const mark = vi.spyOn(repo, "markTopUpRefunded");
    const secondTopUp = (await repo.getTopUpByPaymentIntent(intents.secondTopUpIntentId))!;
    const firstTopUp = (await repo.getTopUpByPaymentIntent(intents.firstTopUpIntentId))!;

    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    // 网关上这笔 Top-up 确实退满了（3_573）：下面不标不是因为没退
    const secondReference = gatewayReferenceOf(
      payments,
      entry.id,
      intents.secondTopUpIntentId,
    );
    expect(
      payments.refunds.find((refund) => refund.reference === secondReference),
    ).toMatchObject({ amount: 3_573 });
    // 只给较早那笔 Top-up 标过一次，退款号是它自己那笔网关退款
    const firstReference = gatewayReferenceOf(
      payments,
      entry.id,
      intents.firstTopUpIntentId,
    );
    expect(mark.mock.calls).toEqual([[firstTopUp.id, firstReference]]);
    // 库里记的 3_572 不到实收 3_573：差着的 1 分不算退满，不标、不写凭据
    expect(await topUpStateOf(repo, intents.secondTopUpIntentId)).toEqual({
      status: "applied",
      refundReference: undefined,
      appliedAt: SECOND_TOP_UP_AT,
    });
    expect(await topUpStateOf(repo, intents.firstTopUpIntentId)).toEqual({
      status: "refunded",
      refundReference: firstReference,
      appliedAt: FIRST_TOP_UP_AT,
    });
    // mismatch 日志恰好一条，文案完整：交人工按分录与 PI 查库对账
    expect(error).toHaveBeenCalledTimes(1);
    expect(error).toHaveBeenCalledWith(
      `refund part record mismatch for entry ${entry.id} (paymentIntent ${intents.secondTopUpIntentId}): recorded amount or reference differs from the dispatched refund`,
    );
    // 派发不受影响：三笔照常退出
    expect(
      payments.refunds.map((refund) => [refund.paymentIntentId, refund.amount]),
    ).toEqual([
      [intents.secondTopUpIntentId, 3_573],
      [intents.firstTopUpIntentId, 1_262],
      [intents.initialIntentId, 10_500],
    ]);
  });

  it("落 parts 返回的参考号与本次发出的不一致（金额一致）时，退满的 Top-up 照常标 refunded，退款凭据写库里那条 part 的参考号、不是本次发出的网关退款号；mismatch 日志恰好一条，派发不受影响（#3945）", async () => {
    const { clock, repo, payments, marketplace, job, ...intents } =
      await setupJobWithTopUps();
    const entry = await appendRefundEntry(repo, job.id, "r1", 15_335);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    // 最新 Top-up 那笔落 parts 时返回参考号被改过、金额不变的记录（模拟
    // 库里落的参考号与网关发出的对不上）；InMemory 的原方法先绑出来绕
    // 过 spy
    const realRecordPart = repo.recordGatewayRefundPart.bind(repo);
    vi.spyOn(repo, "recordGatewayRefundPart").mockImplementationOnce(
      async (record) => ({
        ...(await realRecordPart(record)),
        reference: "re_other",
      }),
    );
    const mark = vi.spyOn(repo, "markTopUpRefunded");
    const secondTopUp = (await repo.getTopUpByPaymentIntent(intents.secondTopUpIntentId))!;
    const firstTopUp = (await repo.getTopUpByPaymentIntent(intents.firstTopUpIntentId))!;

    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    // 前提：网关发出的退款号与库里返回的不是同一个
    const dispatchedReference = gatewayReferenceOf(
      payments,
      entry.id,
      intents.secondTopUpIntentId,
    );
    expect(dispatchedReference).not.toBe("re_other");
    // 金额一致就是退满：照常标，每笔恰好一次；有出入的那笔退款凭据是
    // 库里的参考号，另一笔是它自己那笔网关退款的
    const firstReference = gatewayReferenceOf(
      payments,
      entry.id,
      intents.firstTopUpIntentId,
    );
    expect(mark.mock.calls).toEqual([
      [secondTopUp.id, "re_other"],
      [firstTopUp.id, firstReference],
    ]);
    expect(await topUpStateOf(repo, intents.secondTopUpIntentId)).toEqual({
      status: "refunded",
      refundReference: "re_other",
      appliedAt: SECOND_TOP_UP_AT,
    });
    expect(await topUpStateOf(repo, intents.firstTopUpIntentId)).toEqual({
      status: "refunded",
      refundReference: firstReference,
      appliedAt: FIRST_TOP_UP_AT,
    });
    // mismatch 日志恰好一条，文案完整：交人工按分录与 PI 查库对账
    expect(error).toHaveBeenCalledTimes(1);
    expect(error).toHaveBeenCalledWith(
      `refund part record mismatch for entry ${entry.id} (paymentIntent ${intents.secondTopUpIntentId}): recorded amount or reference differs from the dispatched refund`,
    );
    // 派发不受影响：三笔照常退出
    expect(
      payments.refunds.map((refund) => [refund.paymentIntentId, refund.amount]),
    ).toEqual([
      [intents.secondTopUpIntentId, 3_573],
      [intents.firstTopUpIntentId, 1_262],
      [intents.initialIntentId, 10_500],
    ]);
  });

  it("已有 part 的来源跳过：续退不会拿这笔来源的幂等键、按重算的金额再退它（删掉跳过判断的变异会被这一条抓住）（#2088）", async () => {
    const { clock, repo, payments, marketplace } = await setup();
    const paid = await publishPaid(marketplace, payments, "r1");
    const job = paid.job;
    const initialIntentId = paid.intentId;
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const refundCalls = vi.spyOn(payments, "refund");
    // 来源 [Y（1_262）, 首次付款]，分录 1_500。造「较早来源没退满、
    // 这条分录已有它的 part」的续退数据：parts 里记着 Y 上已退 500
    //（分录剩余 1_000），Y 还剩 762 可退
    const topUpY = await applyPaidTopUp(
      repo,
      payments,
      job.id,
      10_000,
      { amount: 1_200, fee: 62 },
      new Date(NOW.getTime() - 60_000),
    );
    const entry = await appendRefundEntry(repo, job.id, "r1", 1_500);
    await repo.recordGatewayRefundPart({
      ledgerEntryId: entry.id,
      jobId: job.id,
      paymentIntentId: topUpY.paymentIntentId,
      amount: 500,
      reference: "re_previous_round",
      createdAt: NOW,
    });
    // 第一轮在「后面的来源」（首次付款）上落记录失败：本轮停在那
    vi.spyOn(repo, "recordGatewayRefundPart").mockRejectedValueOnce(
      new Error("db down"),
    );

    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    // 已有 part 的 Y 被跳过，直接退首次付款 1_000；落记录失败、告警
    expect(refundCalls).toHaveBeenCalledTimes(1);
    expect(refundCalls.mock.calls[0]?.[0]).toEqual({
      paymentIntentId: initialIntentId,
      amount: 1_000,
      idempotencyKey: `${entry.id}:${initialIntentId}`,
      ledgerEntryId: entry.id,
    });
    expect(error).toHaveBeenCalledTimes(1);

    // 第二轮：跳过判断还在，Y 不会被再碰（它还有 762 可退、同一把键
    // 再退就是按不同金额重放），只有首次付款按同一个键、同一个金额
    // 重放补记录。删掉「已有 part 的来源跳过」的话，第二轮会先从 Y
    // 退 762（键 entry:Y 第一次真用，网关照样退），剩 238 再拿键
    // entry:initial 按 238 重放——这把键第一轮已按 1_000 用过，Fake
    // 网关抛错，这里的调用序列与告警数就红了
    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    expect(
      refundCalls.mock.calls.map((call) => [
        call[0]?.idempotencyKey,
        call[0]?.amount,
      ]),
    ).toEqual([
      [`${entry.id}:${initialIntentId}`, 1_000],
      [`${entry.id}:${initialIntentId}`, 1_000],
    ]);
    // Y 上从未有过网关退款
    expect(
      payments.refunds.filter(
        (refund) => refund.paymentIntentId === topUpY.paymentIntentId,
      ),
    ).toEqual([]);
    expect(error).toHaveBeenCalledTimes(1);
    // 分录的 parts 补齐满额：Y 的 500 + 首次付款的 1_000
    const parts = await repo.listGatewayRefundParts([job.id]);
    expect(
      parts.map((part) => [part.paymentIntentId, part.amount]),
    ).toEqual([
      [topUpY.paymentIntentId, 500],
      [initialIntentId, 1_000],
    ]);
    expect(await repo.listGatewayRefundEntryIds()).toEqual(
      new Set([entry.id]),
    );
  });

  it("首次付款上登记了差额（部分退款，#2274）的分录：派发不再派发它，网关退款调用 0 次；对照组的未登记分录照常派发", async () => {
    const { clock, repo, payments, marketplace } = await setup();
    const registered = await publishPaid(marketplace, payments, "r1");
    const control = await publishPaid(marketplace, payments, "r2");
    const entry = await appendRefundEntry(repo, registered.job.id, "r1", 10_500);
    const controlEntry = await appendRefundEntry(
      repo,
      control.job.id,
      "r2",
      10_500,
    );
    const refundId = `re_${randomUUID().replaceAll("-", "")}`;
    await payments.seedExternalRefund({
      id: refundId,
      paymentIntentId: registered.intentId,
      amount: 10_000,
      status: "succeeded",
    });
    await marketplace.registerExternalRefund({
      jobId: registered.job.id,
      ledgerEntryId: entry.id,
      refundId,
      reason: "Refunded manually in the Stripe dashboard",
      operatorId: "op1",
      acceptShortfall: true,
    });
    const refundCalls = vi.spyOn(payments, "refund");

    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    // 差额是终止状态：登记差额的分录对网关 0 次调用，只派发对照组那条
    expect(
      refundCalls.mock.calls.filter(
        ([call]) => call.ledgerEntryId === entry.id,
      ),
    ).toEqual([]);
    expect(refundCalls).toHaveBeenCalledTimes(1);
    expect(refundCalls.mock.calls[0]?.[0]).toMatchObject({
      paymentIntentId: control.intentId,
      ledgerEntryId: controlEntry.id,
    });
    const outcomes = await repo.listGatewayRefundOutcomes([registered.job.id]);
    expect(outcomes.refunds.map((refund) => refund.amount)).toEqual([10_000]);
    expect(outcomes.shortfalls.map((item) => item.shortfall)).toEqual([500]);
  });

  it("网关外登记占住 Top-up 来源：派发只向其余来源退款，不再对已登记的 PI 调网关；登满后分录从候选消失（#2096）", async () => {
    const { clock, repo, payments, marketplace } = await setup();
    const paid = await publishPaid(marketplace, payments, "r1");
    const job = paid.job;
    const initialIntentId = paid.intentId;
    const refundCalls = vi.spyOn(payments, "refund");
    // 拆分路径：Top-up Y 在分录产生前已生效，分录 15_780 = Y 5_280 +
    // 首次付款 10_500
    const topUpY = await applyPaidTopUp(
      repo,
      payments,
      job.id,
      10_000,
      { amount: 5_000, fee: 280 },
      new Date(NOW.getTime() - 60_000),
    );
    const entry = await appendRefundEntry(repo, job.id, "r1", 15_780);
    // Y 上的退款已在 Stripe 后台手工退掉并登记：金额是该来源本应退的
    // 5_280（实收 5_000 + 280），核对与写库走登记命令
    const refundId = `re_${randomUUID().replaceAll("-", "")}`;
    await payments.seedExternalRefund({
      id: refundId,
      paymentIntentId: topUpY.paymentIntentId,
      amount: 5_280,
      status: "succeeded",
    });
    await marketplace.registerExternalRefund({
      jobId: job.id,
      ledgerEntryId: entry.id,
      refundId,
      reason: "Refunded manually in the Stripe dashboard",
      operatorId: "op1",
    });
    // 登记后候选带已登记 / 剩余金额
    expect(await repo.listRegistrableRefundEntries(job.id)).toEqual([
      {
        id: entry.id,
        amount: 15_780,
        at: NOW,
        memo: "Refund Secured Amount",
        source: "jobPrice",
        path: "split",
        registeredAmount: 5_280,
        remainingAmount: 10_500,
      },
    ]);

    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    // 派发只退首次付款 10_500：Y 已有 part 被跳过，不对它调网关——
    // 调用数与 PI 都断言（数 refunds 记录会被幂等去重糊弄过去）
    expect(refundCalls).toHaveBeenCalledTimes(1);
    expect(refundCalls.mock.calls[0]?.[0]).toEqual({
      paymentIntentId: initialIntentId,
      amount: 10_500,
      idempotencyKey: `${entry.id}:${initialIntentId}`,
      ledgerEntryId: entry.id,
    });
    expect(
      payments.refunds.filter(
        (refund) => refund.paymentIntentId === topUpY.paymentIntentId,
      ),
    ).toEqual([]);
    // 手工登记的 part 原样在，派发补上首次付款的 part：合计满额
    const parts = await repo.listGatewayRefundParts([job.id]);
    expect(
      parts.map((part) => [part.paymentIntentId, part.amount]),
    ).toEqual([
      [topUpY.paymentIntentId, 5_280],
      [initialIntentId, 10_500],
    ]);
    // 全部来源登满：分录从候选消失、进已处理集合
    expect(await repo.listRegistrableRefundEntries(job.id)).toEqual([]);
    expect(await repo.listGatewayRefundEntryIds()).toEqual(
      new Set([entry.id]),
    );
  });

  it("全部来源都在网关外登满：分录先从候选消失，派发不再对它调网关（#2096）", async () => {
    const { clock, repo, payments, marketplace } = await setup();
    const paid = await publishPaid(marketplace, payments, "r1");
    const job = paid.job;
    const initialIntentId = paid.intentId;
    const refundCalls = vi.spyOn(payments, "refund");
    const topUpY = await applyPaidTopUp(
      repo,
      payments,
      job.id,
      10_000,
      { amount: 5_000, fee: 280 },
      new Date(NOW.getTime() - 60_000),
    );
    const entry = await appendRefundEntry(repo, job.id, "r1", 15_780);
    // 两个来源都手工退掉并登记：Y 5_280 + 首次付款 10_500 = 分录全额
    const refundY = `re_${randomUUID().replaceAll("-", "")}`;
    await payments.seedExternalRefund({
      id: refundY,
      paymentIntentId: topUpY.paymentIntentId,
      amount: 5_280,
      status: "succeeded",
    });
    const refundInitial = `re_${randomUUID().replaceAll("-", "")}`;
    await payments.seedExternalRefund({
      id: refundInitial,
      paymentIntentId: initialIntentId,
      amount: 10_500,
      status: "succeeded",
    });
    await marketplace.registerExternalRefund({
      jobId: job.id,
      ledgerEntryId: entry.id,
      refundId: refundY,
      reason: "Refunded manually in the Stripe dashboard",
      operatorId: "op1",
    });
    await marketplace.registerExternalRefund({
      jobId: job.id,
      ledgerEntryId: entry.id,
      refundId: refundInitial,
      reason: "Refunded manually in the Stripe dashboard",
      operatorId: "op1",
    });
    // 登满即处理完：派发还没跑，候选就已经空了
    expect(await repo.listRegistrableRefundEntries(job.id)).toEqual([]);

    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    // 派发不再对这条分录调网关：两个 PI 都没有新的退款调用
    expect(refundCalls).not.toHaveBeenCalled();
    expect(await repo.listGatewayRefunds()).toEqual([]);
    const parts = await repo.listGatewayRefundParts([job.id]);
    expect(
      // 顺序不作契约，按金额排后再比
      parts
        .map((part) => [part.paymentIntentId, part.amount] as const)
        .sort((a, b) => a[1] - b[1]),
    ).toEqual([
      [topUpY.paymentIntentId, 5_280],
      [initialIntentId, 10_500],
    ]);
    expect(await repo.listGatewayRefundEntryIds()).toEqual(
      new Set([entry.id]),
    );
  });

  it("原路径的封顶把 gateway_refund_parts 算进去：上一轮拆分路径已从首次付款退掉的部分，这一轮原路径分录按扣掉之后的余额封顶（#2088）", async () => {
    const { clock, repo, payments, marketplace } = await setup();
    const paid = await publishPaid(marketplace, payments, "r1");
    const job = paid.job;
    const initialIntentId = paid.intentId;
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    // 拆分路径的分录（产生时 Top-up 已生效）：3_000 拆成 Y 1_262 +
    // 首次付款 1_738，第一轮全部退完
    const topUpY = await applyPaidTopUp(
      repo,
      payments,
      job.id,
      10_000,
      { amount: 1_200, fee: 62 },
      new Date(NOW.getTime() - 60_000),
    );
    await appendRefundEntry(repo, job.id, "r1", 3_000);
    clock.advance(3_600_000);
    await marketplace.advanceToNow();
    expect(
      payments.refunds.map((refund) => [refund.paymentIntentId, refund.amount]),
    ).toEqual([
      [topUpY.paymentIntentId, 1_262],
      [initialIntentId, 1_738],
    ]);

    // 原路径的分录（产生在 Top-up 生效之前）：9_000 只落在首次付款上。
    // 封顶算上拆分分录留在首次付款的 parts 1_738：只退 8_762、差额 238
    // 记差额记录；不算的话会退 9_000，累计 10_738 超过实收被网关拒绝
    const beforeEntry = await appendRefundEntry(
      repo,
      job.id,
      "r1",
      9_000,
      new Date(NOW.getTime() - 120_000),
    );
    const refundCalls = vi.spyOn(payments, "refund");

    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    expect(refundCalls).toHaveBeenCalledTimes(1);
    expect(refundCalls.mock.calls[0]?.[0]).toEqual({
      paymentIntentId: initialIntentId,
      amount: 8_762,
      idempotencyKey: beforeEntry.id,
      ledgerEntryId: beforeEntry.id,
    });
    const outcomes = await repo.listGatewayRefundOutcomes([job.id]);
    expect(outcomes.shortfalls).toEqual([
      {
        ledgerEntryId: beforeEntry.id,
        jobId: job.id,
        paymentIntentId: initialIntentId,
        entryAmount: 9_000,
        refundedAmount: 8_762,
        shortfall: 238,
      },
    ]);
    expect(error).toHaveBeenCalledTimes(1);
    expect(error).toHaveBeenCalledWith(
      `refund capped for entry ${beforeEntry.id} (job ${job.id}, paymentIntent ${initialIntentId}): shortfall recorded for manual handling`,
    );
    // 首次付款的实收 10_500 退满、分毫不差：parts 1_738 + 原路径 8_762
    const sources = (await repo.getJobFundingSources([job.id])).get(job.id)!;
    const refundedByIntent = new Map(
      sources.map((source) => [source.paymentIntentId, source.refunded]),
    );
    expect(refundedByIntent.get(initialIntentId)).toBe(10_500);
    expect(refundedByIntent.get(topUpY.paymentIntentId)).toBe(1_262);
  });

  // #2151 代理验收补充（#2130）：parts 上的退款失败，两条路径的封顶都把它加回来
  async function splitRefundThenFailInitialPart() {
    const ctx = await setup();
    const paid = await publishPaid(ctx.marketplace, ctx.payments, "r1");
    const topUpY = await applyPaidTopUp(
      ctx.repo,
      ctx.payments,
      paid.job.id,
      10_000,
      { amount: 1_200, fee: 62 },
      new Date(NOW.getTime() - 60_000),
    );
    // 拆分路径的分录：3_000 拆成 Y 1_262 + 首次付款 1_738，第一轮退完
    const splitEntry = await appendRefundEntry(ctx.repo, paid.job.id, "r1", 3_000);
    ctx.clock.advance(3_600_000);
    await ctx.marketplace.advanceToNow();
    expect(
      ctx.payments.refunds.map((refund) => [refund.paymentIntentId, refund.amount]),
    ).toEqual([
      [topUpY.paymentIntentId, 1_262],
      [paid.intentId, 1_738],
    ]);
    // 首次付款上那笔 parts 退款在网关上失败、钱回到 PI；webhook 落 failed
    const failedReference = ctx.payments.refunds[1]!.reference;
    expect(
      (await ctx.repo.listGatewayRefundParts([paid.job.id])).map(
        (part) => part.reference,
      ),
    ).toContain(failedReference);
    ctx.payments.failRefund(failedReference);
    await ctx.repo.recordGatewayRefundEvent({
      refundId: failedReference,
      paymentIntentId: paid.intentId,
      amount: 1_738,
      origin: "platform",
      status: "failed",
      at: ctx.clock.now(),
    });
    return {
      ...ctx,
      job: paid.job,
      initialIntentId: paid.intentId,
      splitEntry,
    };
  }

  it("拆分路径上已落库的 parts 退款收到 failed 事件：这条分录不重退，同一 PI 后面拆分分录的可退余额把失败那笔加回来（#2130）", async () => {
    const { clock, repo, payments, marketplace, job, initialIntentId, splitEntry } =
      await splitRefundThenFailInitialPart();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    // 同样走拆分（产生在 Top-up 生效之后）：Y 已退满，首次付款可退
    // 10_500 − 1_738 + 1_738 = 10_500；不加回的话只能退 8_762 并写差额
    const laterEntry = await appendRefundEntry(repo, job.id, "r1", 10_500, clock.now());
    const refundCalls = vi.spyOn(payments, "refund");

    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    expect(
      refundCalls.mock.calls.map(([input]) => [
        input.paymentIntentId,
        input.amount,
        input.ledgerEntryId,
      ]),
    ).toEqual([[initialIntentId, 10_500, laterEntry.id]]);
    expect(
      refundCalls.mock.calls.some(([input]) => input.ledgerEntryId === splitEntry.id),
    ).toBe(false);
    expect((await repo.listGatewayRefundOutcomes([job.id])).shortfalls).toEqual([]);
    expect(error).not.toHaveBeenCalled();

    // 再推一轮：失败那条仍不重发
    clock.advance(3_600_000);
    await marketplace.advanceToNow();
    expect(refundCalls).toHaveBeenCalledTimes(1);
  });

  it("原路径的封顶把 parts 上失败的退款加回来：退款号落在 gateway_refund_parts.reference 的 failed 事件同样计入（#2130）", async () => {
    const { clock, repo, payments, marketplace, job, initialIntentId, splitEntry } =
      await splitRefundThenFailInitialPart();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    // 原路径的分录（产生在 Top-up 生效之前）：只落在首次付款上，封顶
    // 10_500 − 1_738 + 1_738 = 10_500，全额退、不写差额；不加回的话只退
    // 8_762 并写差额
    const beforeEntry = await appendRefundEntry(
      repo,
      job.id,
      "r1",
      10_500,
      new Date(NOW.getTime() - 120_000),
    );
    const refundCalls = vi.spyOn(payments, "refund");

    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    expect(refundCalls.mock.calls.map(([input]) => input)).toEqual([
      {
        paymentIntentId: initialIntentId,
        amount: 10_500,
        idempotencyKey: beforeEntry.id,
        ledgerEntryId: beforeEntry.id,
      },
    ]);
    expect(
      refundCalls.mock.calls.some(([input]) => input.ledgerEntryId === splitEntry.id),
    ).toBe(false);
    expect((await repo.listGatewayRefundOutcomes([job.id])).shortfalls).toEqual([]);
    expect(error).not.toHaveBeenCalled();
  });

  it("拆分路径某来源的 part 收到 failed 事件、满 24 小时作废后：下一轮只给这个来源按「分录 id:PI」重新退款并落新 part，其他来源不重复退；再下一轮不再退款（#2373）", async () => {
    const { clock, repo, payments, marketplace, job, initialIntentId, splitEntry } =
      await splitRefundThenFailInitialPart();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    // Y 那份在 helper 里已退成：它的 PI 之后不该再被调用
    const topUpIntentId = payments.refunds[0]!.paymentIntentId;
    // 失败的是首次付款那份 part：createdAt 取派发轮注入的 now
    const failedPart = (await repo.listGatewayRefundParts([job.id])).find(
      (part) => part.paymentIntentId === initialIntentId,
    )!;
    expect(failedPart.createdAt).toEqual(clock.now());

    const refundCalls = vi.spyOn(payments, "refund");

    // 作废之前：失败的 part 仍占着这条分录（parts 合计已满额），不重退
    clock.advance(3_600_000);
    await marketplace.advanceToNow();
    expect(refundCalls).not.toHaveBeenCalled();

    // 满 24 小时作废（按 part 的 createdAt 判）；Stripe 的幂等键此时已过期
    clock.set(new Date(failedPart.createdAt.getTime() + 24 * 3_600_000));
    await marketplace.voidGatewayRefund({
      jobId: job.id,
      ledgerEntryId: splitEntry.id,
      refundId: failedPart.reference,
      reason: "Refund failed on Stripe",
      operatorId: "op-finance",
    });
    payments.expireIdempotencyKeys();

    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    // 这一轮只补退首次付款那份：金额 1_738，幂等键是「分录 id:PI:v1」
    // （作废一次，REF-039）；Y 没有再被调用
    expect(refundCalls).toHaveBeenCalledTimes(1);
    expect(refundCalls.mock.calls[0]?.[0]).toMatchObject({
      paymentIntentId: initialIntentId,
      amount: 1_738,
      idempotencyKey: `${splitEntry.id}:${initialIntentId}:v1`,
      ledgerEntryId: splitEntry.id,
    });
    expect(
      refundCalls.mock.calls.some(([input]) => input.paymentIntentId === topUpIntentId),
    ).toBe(false);
    // 旧 part 已作废（不在未作废 parts 里），新 part 落下、未作废
    const parts = await repo.listGatewayRefundParts([job.id]);
    expect(
      parts.some((part) => part.reference === failedPart.reference),
    ).toBe(false);
    expect(parts).toHaveLength(2);
    const newPart = parts.find(
      (part) =>
        part.paymentIntentId === initialIntentId &&
        part.reference !== failedPart.reference,
    )!;
    expect(newPart).toMatchObject({
      ledgerEntryId: splitEntry.id,
      amount: 1_738,
    });

    // 再下一轮：分录的 parts 合计又满额，不再调网关
    clock.advance(3_600_000);
    await marketplace.advanceToNow();
    expect(refundCalls).toHaveBeenCalledTimes(1);

    // 作废的那笔不算已退：refunded 是 Y 1_262 和重新退的 1_738
    const sources = (await repo.getJobFundingSources([job.id])).get(job.id)!;
    expect(
      sources.map((source) => [source.paymentIntentId, source.refunded]),
    ).toEqual([
      [topUpIntentId, 1_262],
      [initialIntentId, 1_738],
    ]);
    // 跨过 Job 的时间窗口后到期规则会打自己的日志（与本用例无关）；退款
    // 派发不应告警
    expect(
      error.mock.calls.filter(([message]) => String(message).includes("refund")),
    ).toEqual([]);
  });

  it("拆分路径按来源分开计作废次数（REF-039）：首次付款作废 2 次重派用 :v2，Y 作废 1 次用 :v1，Y 的键不随首次付款的作废次数走", async () => {
    const { clock, repo, payments, marketplace, job, initialIntentId, splitEntry } =
      await splitRefundThenFailInitialPart();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const topUpIntentId = payments.refunds[0]!.paymentIntentId;
    const refundCalls = vi.spyOn(payments, "refund");

    // helper 里只把首次付款那份置成 failed；Y 的 part 也要失败，两个
    // 来源各自作废重派，才能分别看到两把键
    const yReference = payments.refunds.find(
      (refund) => refund.paymentIntentId === topUpIntentId,
    )!.reference;
    payments.failRefund(yReference);
    await repo.recordGatewayRefundEvent({
      refundId: yReference,
      paymentIntentId: topUpIntentId,
      amount: 1_262,
      origin: "platform",
      status: "failed",
      at: clock.now(),
    });

    // 两个 part 各作废一次
    const failedInitialPart = (await repo.listGatewayRefundParts([job.id])).find(
      (part) => part.paymentIntentId === initialIntentId,
    )!;
    const failedYPart = (await repo.listGatewayRefundParts([job.id])).find(
      (part) => part.paymentIntentId === topUpIntentId,
    )!;
    clock.set(new Date(failedInitialPart.createdAt.getTime() + 24 * 3_600_000));
    await marketplace.voidGatewayRefund({
      jobId: job.id,
      ledgerEntryId: splitEntry.id,
      refundId: failedInitialPart.reference,
      reason: "Refund failed on Stripe",
      operatorId: "op-finance",
    });
    await marketplace.voidGatewayRefund({
      jobId: job.id,
      ledgerEntryId: splitEntry.id,
      refundId: failedYPart.reference,
      reason: "Refund failed on Stripe",
      operatorId: "op-finance",
    });

    // 作废 1 次后重派：两个来源各按「分录 id:PI:v1」重退（按整条分录
    // 计数的话 Y 会错拿 :v2）
    clock.advance(3_600_000);
    await marketplace.advanceToNow();
    expect(refundCalls).toHaveBeenCalledTimes(2);
    expect(refundCalls.mock.calls[0]?.[0]).toMatchObject({
      paymentIntentId: topUpIntentId,
      amount: 1_262,
      idempotencyKey: `${splitEntry.id}:${topUpIntentId}:v1`,
    });
    expect(refundCalls.mock.calls[1]?.[0]).toMatchObject({
      paymentIntentId: initialIntentId,
      amount: 1_738,
      idempotencyKey: `${splitEntry.id}:${initialIntentId}:v1`,
    });

    // 两笔又都失败；这次只把首次付款那份再作废一次
    const round2Parts = await repo.listGatewayRefundParts([job.id]);
    const initial2 = round2Parts.find(
      (part) => part.paymentIntentId === initialIntentId,
    )!;
    const y2 = round2Parts.find(
      (part) => part.paymentIntentId === topUpIntentId,
    )!;
    for (const [part, intentId] of [
      [initial2, initialIntentId],
      [y2, topUpIntentId],
    ] as const) {
      payments.failRefund(part.reference);
      await repo.recordGatewayRefundEvent({
        refundId: part.reference,
        paymentIntentId: intentId,
        amount: intentId === initialIntentId ? 1_738 : 1_262,
        origin: "platform",
        status: "failed",
        at: clock.now(),
      });
    }
    clock.set(new Date(clock.now().getTime() + 24 * 3_600_000));
    await marketplace.voidGatewayRefund({
      jobId: job.id,
      ledgerEntryId: splitEntry.id,
      refundId: initial2.reference,
      reason: "Refund failed on Stripe",
      operatorId: "op-finance",
    });

    // 作废 2 次后重派：首次付款按 :v2 重退；Y 的 part 还在（failed 未
    // 作废）不重退——它的作废次数停在 1，不随首次付款的次数走
    clock.advance(3_600_000);
    await marketplace.advanceToNow();
    expect(refundCalls).toHaveBeenCalledTimes(3);
    expect(refundCalls.mock.calls[2]?.[0]).toMatchObject({
      paymentIntentId: initialIntentId,
      amount: 1_738,
      idempotencyKey: `${splitEntry.id}:${initialIntentId}:v2`,
    });
    // 第 3 轮（calls[2] 起）没有再调 Y
    expect(
      refundCalls.mock.calls
        .slice(2)
        .some(([input]) => input.paymentIntentId === topUpIntentId),
    ).toBe(false);
    expect(
      error.mock.calls.filter(([message]) => String(message).includes("refund")),
    ).toEqual([]);
  });

  it("来源 X 作废后、来源 Y 的键不变（REF-039）：同一轮两个来源都派发时，作废过的 Top-up 用「分录 id:PI:v1」，从没作废过的首次付款仍用不带后缀的「分录 id:PI」", async () => {
    const { clock, repo, payments, marketplace } = await setup();
    const paid = await publishPaid(marketplace, payments, "r1");
    const job = paid.job;
    const initialIntentId = paid.intentId;
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    // 拆分路径按来源顺序（Top-up 在先、首次付款最后）只推进前缀，所以
    // 作废的来源 X 取排在前面的 Top-up，来源 Y 取首次付款
    const topUpX = await applyPaidTopUp(
      repo,
      payments,
      job.id,
      10_000,
      { amount: 1_200, fee: 62 },
      new Date(NOW.getTime() - 60_000),
    );
    const splitEntry = await appendRefundEntry(repo, job.id, "r1", 3_000);
    // spyOn 之前先拿住真实实现，桩里转调它（转调 spy 本身会无限递归）
    const realRefund = payments.refund.bind(payments);
    const refundCalls = vi.spyOn(payments, "refund");

    // 首轮：X 正常退成落 part；Y 的网关调用抛普通错误（不是
    // RefundRejectedError），Y 的 part 不落库、也不留作废记录
    refundCalls.mockImplementation(async (input) => {
      if (input.paymentIntentId === initialIntentId) {
        throw new Error("network down");
      }
      return realRefund(input);
    });
    clock.advance(3_600_000);
    await marketplace.advanceToNow();
    refundCalls.mockReset();
    refundCalls.mockImplementation(realRefund);
    expect(
      (await repo.listGatewayRefundParts([job.id])).map((part) => [
        part.paymentIntentId,
        part.amount,
      ]),
    ).toEqual([[topUpX.paymentIntentId, 1_262]]);

    // X 那笔在网关上失败，满 24 小时作废一次；Y 一次都没作废过
    const xPart = (await repo.listGatewayRefundParts([job.id]))[0]!;
    payments.failRefund(xPart.reference);
    await repo.recordGatewayRefundEvent({
      refundId: xPart.reference,
      paymentIntentId: topUpX.paymentIntentId,
      amount: 1_262,
      origin: "platform",
      status: "failed",
      at: clock.now(),
    });
    clock.set(new Date(xPart.createdAt.getTime() + 24 * 3_600_000));
    await marketplace.voidGatewayRefund({
      jobId: job.id,
      ledgerEntryId: splitEntry.id,
      refundId: xPart.reference,
      reason: "Refund failed on Stripe",
      operatorId: "op-finance",
    });

    error.mockClear();
    // 同一轮两个来源都派发：X 带 :v1，Y 用原键（借用 X 的次数或按整条
    // 分录计数的话 Y 会错拿 :v1）
    clock.advance(3_600_000);
    await marketplace.advanceToNow();
    expect(
      refundCalls.mock.calls.map(([input]) => [
        input.paymentIntentId,
        input.amount,
        input.idempotencyKey,
      ]),
    ).toEqual([
      [topUpX.paymentIntentId, 1_262, `${splitEntry.id}:${topUpX.paymentIntentId}:v1`],
      [initialIntentId, 1_738, `${splitEntry.id}:${initialIntentId}`],
    ]);
    // 两份都落了新 part，分录退满
    expect(
      (await repo.listGatewayRefundParts([job.id]))
        .map((part) => [part.paymentIntentId, part.amount])
        .sort((a, b) => Number(a[1]) - Number(b[1])),
    ).toEqual([
      [topUpX.paymentIntentId, 1_262],
      [initialIntentId, 1_738],
    ]);
    // 再下一轮：分录已退满，不再调网关
    clock.advance(3_600_000);
    await marketplace.advanceToNow();
    expect(refundCalls).toHaveBeenCalledTimes(2);
    // 首轮的网关抛错打过 refund dispatch failed（已清掉），重派及之后不该再告警
    expect(
      error.mock.calls.filter(([message]) => String(message).includes("refund")),
    ).toEqual([]);
  });

  it("拆分路径某来源的 part 作废后网关异常回放已作废的旧退款号（#2375）：不写新 part、打一条 refund-replayed-voided 告警、分录留在待派发，Y 来源不被再退；下一轮重发落新 part", async () => {
    const { clock, repo, payments, marketplace, job, initialIntentId, splitEntry } =
      await splitRefundThenFailInitialPart();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const topUpIntentId = payments.refunds[0]!.paymentIntentId;
    const failedPart = (await repo.listGatewayRefundParts([job.id])).find(
      (part) => part.paymentIntentId === initialIntentId,
    )!;
    const refundCalls = vi.spyOn(payments, "refund");

    clock.set(new Date(failedPart.createdAt.getTime() + 24 * 3_600_000));
    await marketplace.voidGatewayRefund({
      jobId: job.id,
      ledgerEntryId: splitEntry.id,
      refundId: failedPart.reference,
      reason: "Refund failed on Stripe",
      operatorId: "op-finance",
    });
    // 重派的键带 :v1 后缀后 Fake 网关不会重放了（REF-039）；这个分支兜
    // 网关侧异常回放旧号的情形（#2375），用桩直接返回旧号触发
    refundCalls.mockResolvedValueOnce({
      reference: failedPart.reference,
      status: "succeeded",
      createdAt: FAKE_REFUND_CREATED_AT,
    });

    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    expect(refundCalls).toHaveBeenCalledTimes(1);
    expect(refundCalls.mock.calls[0]?.[0]).toMatchObject({
      paymentIntentId: initialIntentId,
      idempotencyKey: `${splitEntry.id}:${initialIntentId}:v1`,
    });
    await expect(refundCalls.mock.results[0]!.value).resolves.toMatchObject({
      reference: failedPart.reference,
    });
    expect(
      refundCalls.mock.calls.some(([input]) => input.paymentIntentId === topUpIntentId),
    ).toBe(false);
    // 只剩 Y 那份未作废 part，没有带旧退款号的新 part
    const parts = await repo.listGatewayRefundParts([job.id]);
    expect(parts.map((part) => part.paymentIntentId)).toEqual([topUpIntentId]);
    expect(
      (await repo.listGatewayRefundOutcomes([job.id])).shortfalls,
    ).toEqual([]);
    const alertLine = `[ops-alert] refund-replayed-voided ledgerEntryId=${splitEntry.id} jobId=${job.id} paymentIntentId=${initialIntentId}`;
    expect(
      error.mock.calls.filter((call) => call[0] === alertLine),
    ).toHaveLength(1);
    expect(
      error.mock.calls.filter(([message]) => String(message).includes("refund")),
    ).toEqual([[alertLine]]);
    expect(
      (await repo.listPendingRefundEntries(100)).map((pending) => pending.id),
    ).toContain(splitEntry.id);

    // 下一轮重试：桩只拦一次，:v1 键只补退首次付款那份并落新 part，告警
    // 次数不变
    clock.advance(3_600_000);
    await marketplace.advanceToNow();
    expect(refundCalls).toHaveBeenCalledTimes(2);
    expect(refundCalls.mock.calls[1]?.[0]).toMatchObject({
      paymentIntentId: initialIntentId,
      amount: 1_738,
    });
    const after = await repo.listGatewayRefundParts([job.id]);
    expect(after).toHaveLength(2);
    expect(
      after.some((part) => part.reference === failedPart.reference),
    ).toBe(false);
    expect(
      error.mock.calls.filter((call) => call[0] === alertLine),
    ).toHaveLength(1);
  });

  it("拆分路径网关回放已作废旧退款号不标 uncertain（#2389 代理验收补充）：同一 PaymentIntent 上后面的拆分分录本轮照常派发、落 part", async () => {
    const {
      clock,
      repo,
      payments,
      marketplace,
      job,
      initialIntentId,
      splitEntry,
    } = await splitRefundThenFailInitialPart();
    vi.spyOn(console, "error").mockImplementation(() => {});
    const failedPart = (await repo.listGatewayRefundParts([job.id])).find(
      (part) => part.paymentIntentId === initialIntentId,
    )!;
    clock.set(new Date(failedPart.createdAt.getTime() + 24 * 3_600_000));
    await marketplace.voidGatewayRefund({
      jobId: job.id,
      ledgerEntryId: splitEntry.id,
      refundId: failedPart.reference,
      reason: "Refund failed on Stripe",
      operatorId: "op-finance",
    });
    // 重派的键带 :v1 后缀后 Fake 网关不会重放了（REF-039）；用桩让这条
    // 分录拿回旧号、触发重放识别，桩不真正占用可退余额（#2389）
    const refundCalls = vi.spyOn(payments, "refund");
    refundCalls.mockResolvedValueOnce({
      reference: failedPart.reference,
      status: "succeeded",
      createdAt: FAKE_REFUND_CREATED_AT,
    });
    // 同样走拆分（产生在 Top-up 生效之后）：Y 已退满，只能从首次付款退
    const laterEntry = await appendRefundEntry(
      repo,
      job.id,
      "r1",
      500,
      clock.now(),
    );

    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    const laterParts = (await repo.listGatewayRefundParts([job.id])).filter(
      (part) => part.ledgerEntryId === laterEntry.id,
    );
    expect(
      laterParts.map((part) => [part.paymentIntentId, part.amount]),
    ).toEqual([[initialIntentId, 500]]);
    const pending = (await repo.listPendingRefundEntries(100)).map(
      (item) => item.id,
    );
    expect(pending).toContain(splitEntry.id);
    expect(pending).not.toContain(laterEntry.id);
  });

  it("拆分路径退避期内被跳过的分录（#3766）：不调网关、不写新 part、Y 来源不被再退，同一 PI 上后面的分录照常派发；到点后用同一把键重试，只补退首次付款那份并落新 part", async () => {
    const { clock, repo, payments, marketplace, job, initialIntentId, splitEntry } =
      await splitRefundThenFailInitialPart();
    const error = spyConsoleError();
    const topUpIntentId = payments.refunds[0]!.paymentIntentId;
    const failedPart = (await repo.listGatewayRefundParts([job.id])).find(
      (part) => part.paymentIntentId === initialIntentId,
    )!;
    clock.set(new Date(failedPart.createdAt.getTime() + 24 * 3_600_000));
    await marketplace.voidGatewayRefund({
      jobId: job.id,
      ledgerEntryId: splitEntry.id,
      refundId: failedPart.reference,
      reason: "Refund failed on Stripe",
      operatorId: "op-finance",
    });
    // 只拦一次：之后的重试真正重发
    const refundCalls = stubReplayedVoidedReferences(payments, [
      failedPart.reference,
    ]);
    const alertLine = `[ops-alert] refund-replayed-voided ledgerEntryId=${splitEntry.id} jobId=${job.id} paymentIntentId=${initialIntentId}`;
    /** 分录 id:PI id:金额，排序后比对（parts 的返回顺序不作约定） */
    const partKeys = async () =>
      (await repo.listGatewayRefundParts([job.id]))
        .map((part) => `${part.ledgerEntryId}:${part.paymentIntentId}:${part.amount}`)
        .sort();

    // 命中：立即告警
    clock.advance(3_600_000);
    const hitAt = clock.now();
    await marketplace.advanceToNow();
    expect(refundCalls).toHaveBeenCalledTimes(1);
    expect(refundLogLines(error)).toEqual([alertLine]);

    // 同一首次付款 PI 上、排在后面的另一条拆分分录（Y 已退满，只能从
    // 首次付款退）
    const laterEntry = await appendRefundEntry(
      repo,
      job.id,
      "r1",
      500,
      clock.now(),
    );
    clock.advance(10_000);
    await marketplace.advanceToNow();

    // 退避中的分录没再调网关、Y 没被再退；后面的分录照常派发
    expect(
      refundCalls.mock.calls.map(([input]) => [
        input.ledgerEntryId,
        input.paymentIntentId,
        input.amount,
      ]),
    ).toEqual([
      [splitEntry.id, initialIntentId, 1_738],
      [laterEntry.id, initialIntentId, 500],
    ]);
    // 没有带旧退款号的新 part：Y 那份原样还在，只有后面的分录落了自己的一份
    expect(await partKeys()).toEqual(
      [
        `${splitEntry.id}:${topUpIntentId}:1262`,
        `${laterEntry.id}:${initialIntentId}:500`,
      ].sort(),
    );
    const pending = (await repo.listPendingRefundEntries(100)).map(
      (item) => item.id,
    );
    expect(pending).toContain(splitEntry.id);
    expect(pending).not.toContain(laterEntry.id);
    // 这一轮只多一行退避的 deferred：没有新告警，也没有 uncertain 的 deferred
    expect(refundLogLines(error)).toEqual([
      alertLine,
      backoffDeferredLine(
        splitEntry.id,
        initialIntentId,
        new Date(hitAt.getTime() + 10 * 60_000),
      ),
    ]);

    // 到点（首次命中后 10 分钟）重试：桩已用完，:v1 键只补退首次付款
    // 那份并落新 part
    clock.advance(10 * 60_000 - 10_000);
    await marketplace.advanceToNow();
    expect(refundCalls).toHaveBeenCalledTimes(3);
    expect(refundCalls.mock.calls[2]![0]).toMatchObject({
      ledgerEntryId: splitEntry.id,
      paymentIntentId: initialIntentId,
      amount: 1_738,
      idempotencyKey: `${splitEntry.id}:${initialIntentId}:v1`,
    });
    expect(await partKeys()).toEqual(
      [
        `${splitEntry.id}:${topUpIntentId}:1262`,
        `${laterEntry.id}:${initialIntentId}:500`,
        `${splitEntry.id}:${initialIntentId}:1738`,
      ].sort(),
    );
    const after = await repo.listGatewayRefundParts([job.id]);
    expect(after).toHaveLength(3);
    expect(after.some((part) => part.reference === failedPart.reference)).toBe(
      false,
    );
    expect(
      (await repo.listPendingRefundEntries(100)).map((item) => item.id),
    ).not.toContain(splitEntry.id);
    expect(refundLogLines(error)).toHaveLength(2);
  });

  it("拆分路径上作废重派过的分录遇到网关临时错误（#3908）：不当重放处理——标 uncertain、打 refund dispatch failed，不写退避 hold；下一轮不退避，用同一把键照常再调网关、只补退首次付款那份并落新 part", async () => {
    const { clock, repo, payments, marketplace, job, initialIntentId, splitEntry } =
      await splitRefundThenFailInitialPart();
    const topUpIntentId = payments.refunds[0]!.paymentIntentId;
    const failedPart = (await repo.listGatewayRefundParts([job.id])).find(
      (part) => part.paymentIntentId === initialIntentId,
    )!;
    clock.set(new Date(failedPart.createdAt.getTime() + 24 * 3_600_000));
    await marketplace.voidGatewayRefund({
      jobId: job.id,
      ledgerEntryId: splitEntry.id,
      refundId: failedPart.reference,
      reason: "Refund failed on Stripe",
      operatorId: "op-finance",
    });
    // 作废之后再加：同样走拆分路径的另一条分录。Y 已退满，它只能从首次
    // 付款退——用来看出前面那条这一轮把首次付款 PI 标了 uncertain
    const laterEntry = await appendRefundEntry(
      repo,
      job.id,
      "r1",
      500,
      clock.now(),
    );
    const error = spyConsoleError();
    const saveHold = vi.spyOn(repo, "saveGatewayRefundReplayHold");
    // 只拦这一次：没有「临时错误」这个类，普通 Error 走的就是临时错误
    // 那条分支；之后透传给替身真正退款
    const refundCalls = vi
      .spyOn(payments, "refund")
      .mockRejectedValueOnce(new Error("gateway unavailable"));
    // 分录级兜底那一行带的是出错的来源（首次付款）的 PaymentIntent
    const failedLine = `refund dispatch failed for entry ${splitEntry.id} (job ${job.id}, paymentIntent ${initialIntentId}): Error`;
    /** 分录 id:PI id:金额:幂等键，按调用顺序 */
    const callKeys = () =>
      refundCalls.mock.calls.map(([input]) => [
        input.ledgerEntryId,
        input.paymentIntentId,
        input.amount,
        input.idempotencyKey,
      ]);
    /** 分录 id:PI id:金额，排序后比对（parts 的返回顺序不作约定） */
    const partKeys = async () =>
      (await repo.listGatewayRefundParts([job.id]))
        .map((part) => `${part.ledgerEntryId}:${part.paymentIntentId}:${part.amount}`)
        .sort();
    const pendingIds = async () =>
      (await repo.listPendingRefundEntries(100)).map((item) => item.id);

    // 网关临时出错的那一轮
    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    // 出错的确实是作废重派过的那份：重派的键带 :v1，作废号在这条分录的
    // 作废号集合里——下面断言「没写 hold」才不是空过
    expect(callKeys()).toEqual([
      [splitEntry.id, initialIntentId, 1_738, `${splitEntry.id}:${initialIntentId}:v1`],
    ]);
    expect(
      (await repo.listGatewayRefundVoidedReferences([splitEntry.id])).get(
        splitEntry.id,
      ),
    ).toContain(failedPart.reference);
    // 临时错误抛给分录级的兜底：打 refund dispatch failed、标了 uncertain
    //（后面那条同一个 Job 的分录因退避静默跳过、没调网关，也不打
    // refund deferred，#3635）；不是重放，没有告警
    expect(refundLogLines(error)).toEqual([failedLine]);
    expect(await repo.listGatewayRefundReplayHolds([splitEntry.id])).toEqual(
      new Map(),
    );
    expect(saveHold).toHaveBeenCalledTimes(0);
    // 没写新 part：Y 那份原样还在
    expect(await partKeys()).toEqual([`${splitEntry.id}:${topUpIntentId}:1262`]);
    expect(await pendingIds()).toEqual([splitEntry.id, laterEntry.id]);

    // 下一轮（60 秒后）离重放退避的 10 分钟还远：没有 hold，不按重放退避
    //——同一把键、同一金额再调网关，只补退首次付款那份并落新 part；
    // 后面那条也跟着退完。派发成功后 #3635 的重试退避记录清掉
    clock.advance(60_000);
    await marketplace.advanceToNow();
    expect(callKeys()).toEqual([
      [splitEntry.id, initialIntentId, 1_738, `${splitEntry.id}:${initialIntentId}:v1`],
      [splitEntry.id, initialIntentId, 1_738, `${splitEntry.id}:${initialIntentId}:v1`],
      [laterEntry.id, initialIntentId, 500, `${laterEntry.id}:${initialIntentId}`],
    ]);
    expect(await partKeys()).toEqual(
      [
        `${splitEntry.id}:${topUpIntentId}:1262`,
        `${splitEntry.id}:${initialIntentId}:1738`,
        `${laterEntry.id}:${initialIntentId}:500`,
      ].sort(),
    );
    const after = await repo.listGatewayRefundParts([job.id]);
    expect(after.some((part) => part.reference === failedPart.reference)).toBe(
      false,
    );
    expect(await pendingIds()).toEqual([]);
    expect(await repo.getRefundDispatchAttempt(splitEntry.id)).toBeNull();
    // 这一轮没有新的日志行，hold 仍然没写
    expect(refundLogLines(error)).toEqual([failedLine]);
    expect(saveHold).toHaveBeenCalledTimes(0);
  });

  it("有 parts 的分录不再走原路径（防御）：来源集合里已经没有 Top-up 时也不调网关、不查付款记录（#2088）", async () => {
    const { clock, repo, payments, marketplace } = await setup();
    const paid = await publishPaid(marketplace, payments, "r1");
    const job = paid.job;
    const initialIntentId = paid.intentId;
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    // 生产里造不出这种数据（分录产生时 Top-up 还没生效，账本里却已经有
    // 它的 parts——Top-up 生效后没有代码会把它从来源集合里挪走）：防的
    // 是来源口径变化之后，同一条分录拿分录 id 当幂等键、绕过 parts 从
    // 首次付款再退一次。分录 at 在 Top-up 生效之前、parts 直接落库
    const entry = await appendRefundEntry(repo, job.id, "r1", 2_000);
    await repo.recordGatewayRefundPart({
      ledgerEntryId: entry.id,
      jobId: job.id,
      paymentIntentId: initialIntentId,
      amount: 500,
      reference: "re_defensive",
      createdAt: NOW,
    });
    await applyPaidTopUp(
      repo,
      payments,
      job.id,
      10_000,
      { amount: 1_200, fee: 62 },
      new Date(NOW.getTime() + 60_000),
    );
    const refundCalls = vi.spyOn(payments, "refund");
    const paymentLookups = vi.spyOn(repo, "getJobPayment");

    clock.advance(3_600_000);
    await marketplace.advanceToNow();
    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    // 两轮都不调网关、不查付款记录、不落 gateway_refunds：分录的 parts
    // 不满额、不在已处理集合，每轮跳过等人工处理，每轮打一条只带分录
    // 与 PI 的「refund deferred」信号（#1996 验收 6，以前静默）
    expect(refundCalls).not.toHaveBeenCalled();
    expect(paymentLookups).not.toHaveBeenCalled();
    expect(payments.refunds).toHaveLength(0);
    expect(error).toHaveBeenCalledTimes(2);
    expect(error).toHaveBeenCalledWith(
      `refund deferred for entry ${entry.id} (paymentIntent ${initialIntentId}): entry already has refund parts, waiting for manual handling`,
    );
    expect(await repo.listGatewayRefunds()).toEqual([]);
    const parts = await repo.listGatewayRefundParts([job.id]);
    expect(parts.map((part) => [part.ledgerEntryId, part.amount])).toEqual([
      [entry.id, 500],
    ]);
    expect(await repo.listGatewayRefundEntryIds()).toEqual(new Set());
  });

  it("拆分路径一分都没退、写差额记录又失败：「refund dispatch failed」告警带上 PaymentIntent id（#2088）", async () => {
    const { clock, repo, payments, marketplace, job, ...intents } =
      await setupJobWithTopUps();
    // 三笔来源都已退满（直接落 gateway_refunds 造「来源已退满」）：分录
    // 每笔来源的可退余额都是 0，一分没退，落到写差额分支
    await repo.recordGatewayRefund({
      ledgerEntryId: "seed-second",
      jobId: job.id,
      paymentIntentId: intents.secondTopUpIntentId,
      amount: 3_573,
      reference: "re_seed_second",
    });
    await repo.recordGatewayRefund({
      ledgerEntryId: "seed-first",
      jobId: job.id,
      paymentIntentId: intents.firstTopUpIntentId,
      amount: 1_262,
      reference: "re_seed_first",
    });
    await repo.recordGatewayRefund({
      ledgerEntryId: "seed-initial",
      jobId: job.id,
      paymentIntentId: intents.initialIntentId,
      amount: 10_500,
      reference: "re_seed_initial",
    });
    const entry = await appendRefundEntry(repo, job.id, "r1", 15_335);
    // 差额记录写失败：一分没退、什么都没落下，抛给分录级的兜底告警
    vi.spyOn(repo, "recordGatewayRefundShortfall").mockRejectedValue(
      new Error("db down"),
    );
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const refundCalls = vi.spyOn(payments, "refund");

    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    // 网关一次都不调；告警的完整文案带首次付款的 PI（差额记在它上面）
    expect(refundCalls).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledTimes(1);
    expect(error).toHaveBeenCalledWith(
      `refund dispatch failed for entry ${entry.id} (job ${job.id}, paymentIntent ${intents.initialIntentId}): Error`,
    );
    // 没落下任何东西：分录不在已处理集合（seed 的三条在），下一轮重试
    expect(await repo.listGatewayRefundEntryIds()).toEqual(
      new Set(["seed-second", "seed-first", "seed-initial"]),
    );
  });
});

// 幂等键过期后重放的核对（#2131）：网关答 RefundAlreadyCompletedError
// 时不再每轮重试——向网关查这笔 PI 实际已退的金额，和账上核对。一致
// 当作已退完、补落记录；不一致写差额终止重试并告警；核对本身抛错退回
// 「refund dispatch failed」兜底。Fake 网关自己不会抛「已全额退款」，
// 都用 failNextRefund 注入；网关侧的退款用第一轮的「退款成功、落记录
// 失败」造出来。
describe("幂等键过期后重放：向网关核对实际已退金额（#2131）", () => {
  // 错误断言只数退款派发的行：advanceToNow 同一轮还会跑 jobExpiryRule，
  // 第三轮前后会打「expiry reminder given up」之类的到期日志，与本案
  // 无关（告警行本身带 refund-reconcile-mismatch，也命中 refund）
  const refundErrorLines = (calls: readonly unknown[][]): string[] =>
    calls
      .flat()
      .map((line) => String(line))
      .filter(
        (line) => line.includes("refund") || line.includes("[ops-alert]"),
      );

  it("原路径：核对一致（网关已退 = 账上已退 + 这次要退的金额）时按网关那笔退款补落 gateway_refunds、计入本轮已退，不打「refund dispatch failed」；下一轮不再调网关", async () => {
    const { clock, repo, payments, marketplace } = await setup();
    const { job, intentId } = await publishPaid(marketplace, payments, "r1");
    const entry = await appendRefundEntry(repo, job.id, "r1", 4_000);

    // 第一轮：网关退成功、落记录失败——真实场景里这个缺口拖过 24 小时，
    // 幂等键过期，重放时网关不再认键
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const record = vi
      .spyOn(repo, "recordGatewayRefund")
      .mockRejectedValueOnce(new Error("db down"));
    const refundCalls = vi.spyOn(payments, "refund");
    const listCalls = vi.spyOn(payments, "listRefunds");
    clock.advance(3_600_000);
    await marketplace.advanceToNow();
    expect(refundCalls).toHaveBeenCalledTimes(1);
    expect(record).toHaveBeenCalledTimes(1);
    expect(refundErrorLines(error.mock.calls)).toHaveLength(1);

    // 第二轮：模拟幂等键过期后重放——网关答「已全额退款」
    payments.failNextRefund(new RefundAlreadyCompletedError());
    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    // 向网关核对了一次，拿的是这笔 PI 的退款列表
    expect(listCalls).toHaveBeenCalledTimes(1);
    expect(listCalls).toHaveBeenCalledWith(intentId);
    // 没有重试出第二笔退款：网关上还是第一轮那一笔
    expect(refundCalls).toHaveBeenCalledTimes(2);
    expect(payments.refunds).toHaveLength(1);
    // 补落的是网关原来那笔退款（metadata 带本分录 id）的退款号，金额
    // 是这次要退的金额
    const gatewayReference = payments.refunds[0]!.reference;
    expect(record).toHaveBeenCalledTimes(2);
    expect(record.mock.calls[1]).toEqual([
      {
        ledgerEntryId: entry.id,
        jobId: job.id,
        paymentIntentId: intentId,
        amount: 4_000,
        reference: gatewayReference,
        // 补落记录的 createdAt 同样取派发轮注入的 now
        createdAt: clock.now(),
      },
    ]);
    // 核对吞掉了「已全额退款」：没有 dispatch failed、没有告警
    expect(refundErrorLines(error.mock.calls)).toHaveLength(1);
    const logged = error.mock.calls.flat().join(" ");
    expect(logged).not.toContain("refund dispatch failed");
    expect(logged).not.toContain("[ops-alert]");

    // 第三轮：分录已在已处理集合里，不再调网关、不再核对、不再打日志
    clock.advance(3_600_000);
    await marketplace.advanceToNow();
    expect(refundCalls).toHaveBeenCalledTimes(2);
    expect(listCalls).toHaveBeenCalledTimes(1);
    expect(await repo.listGatewayRefundEntryIds()).toEqual(
      new Set([entry.id]),
    );
    expect((await repo.listGatewayRefundOutcomes([job.id])).shortfalls).toEqual(
      [],
    );
    expect(refundErrorLines(error.mock.calls)).toHaveLength(1);
  });

  it("limit=1 时第一轮退款成功但落记录失败算零推进、打 stalled 告警；第二轮重放核对一致补落记录算推进，不再打 stalled 告警（#2225 代理验收补充）", async () => {
    const { clock, repo, payments, marketplace } = await setup({ limit: 1 });
    const { job } = await publishPaid(marketplace, payments, "r1");
    const entry = await appendRefundEntry(repo, job.id, "r1", 4_000);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(repo, "recordGatewayRefund").mockRejectedValueOnce(
      new Error("db down"),
    );
    const stalledLines = () =>
      error.mock.calls
        .flat()
        .map((line) => String(line))
        .filter((line) => line.includes("refund dispatch batch stalled"));
    clock.advance(3_600_000);
    await marketplace.advanceToNow();
    expect(stalledLines()).toEqual([
      `refund dispatch batch stalled for entry ${entry.id} (1 entries this round): no entry advanced`,
    ]);

    payments.failNextRefund(new RefundAlreadyCompletedError());
    clock.advance(3_600_000);
    await marketplace.advanceToNow();
    // 补落成功：分录进已处理集合，stalled 告警仍只有第一轮那一条
    expect(await repo.listGatewayRefundEntryIds()).toEqual(new Set([entry.id]));
    expect(stalledLines()).toHaveLength(1);
  });

  it("原路径：核对不一致（网关上有一笔账上不知道的退款）时写 refundedAmount 为 0 的差额记录终止重试，打一条 opsAlert（只带分录与 PI 的 id、不带金额）；下一轮不再派发", async () => {
    const { clock, repo, payments, marketplace } = await setup();
    const { job, intentId } = await publishPaid(marketplace, payments, "r1");
    const entry = await appendRefundEntry(repo, job.id, "r1", 4_000);

    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const record = vi
      .spyOn(repo, "recordGatewayRefund")
      .mockRejectedValueOnce(new Error("db down"));
    const refundCalls = vi.spyOn(payments, "refund");
    const listCalls = vi.spyOn(payments, "listRefunds");
    clock.advance(3_600_000);
    await marketplace.advanceToNow();
    expect(record).toHaveBeenCalledTimes(1);

    // 第二轮：网关上多了一笔账上不知道的退款（Stripe 后台手工退、
    // webhook 漏掉的那种），重放时网关答「已全额退款」
    await payments.seedExternalRefund({
      id: "re_ext_2131",
      paymentIntentId: intentId,
      amount: 1_000,
      status: "succeeded",
    });
    payments.failNextRefund(new RefundAlreadyCompletedError());
    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    expect(listCalls).toHaveBeenCalledTimes(1);
    // gateway_refunds 不补落：对不上账的不能当成退完
    expect(record).toHaveBeenCalledTimes(1);
    // 差额记录终止重试：一分没退、差额是整条分录金额
    const { refunds, shortfalls } = await repo.listGatewayRefundOutcomes([
      job.id,
    ]);
    expect(refunds).toEqual([]);
    expect(shortfalls).toEqual([
      {
        ledgerEntryId: entry.id,
        jobId: job.id,
        paymentIntentId: intentId,
        entryAmount: 4_000,
        refundedAmount: 0,
        shortfall: 4_000,
      },
    ]);
    // 两条日志：差额写成后的「refund capped」加告警行（第一轮的
    // record failed 一条，共三条）
    expect(refundErrorLines(error.mock.calls)).toHaveLength(3);
    const alertLine = `[ops-alert] refund-reconcile-mismatch ledgerEntryId=${entry.id} paymentIntentId=${intentId} sourcePaymentIntentId=${intentId} ownRefundFound=yes`;
    expect(
      error.mock.calls.filter((call) => call[0] === alertLine),
    ).toHaveLength(1);
    expect(error).toHaveBeenCalledWith(
      `refund capped for entry ${entry.id} (job ${job.id}, paymentIntent ${intentId}): shortfall recorded for manual handling`,
    );
    // 告警与日志都不带金额
    const logged = error.mock.calls.flat().join(" ");
    expect(
      withoutIds(logged, entry.id, job.id, intentId),
    ).not.toContain(String(4_000));
    expect(
      withoutIds(logged, entry.id, job.id, intentId),
    ).not.toContain(String(1_000));

    // 第三轮：差额记录把分录标成已处理，不再派发、不再打日志
    clock.advance(3_600_000);
    await marketplace.advanceToNow();
    expect(refundCalls).toHaveBeenCalledTimes(2);
    expect(listCalls).toHaveBeenCalledTimes(1);
    expect(refundErrorLines(error.mock.calls)).toHaveLength(3);
  });

  it("原路径：对上的合计里恰好一笔金额相等的网关外退款时，补落的 reference 用它的退款号——之后事件到达已退不翻倍、改 failed 减回（#2221）", async () => {
    const { clock, repo, payments, marketplace } = await setup();
    const { job, intentId } = await publishPaid(marketplace, payments, "r1");
    const entry = await appendRefundEntry(repo, job.id, "r1", 4_000);

    // 网关上有一笔账上不知道的退款，金额恰好等于这条分录要退的：核对
    // 能对上，列表里没有 metadata 带本分录 id 的退款，按 #2221 用这笔
    // 网关外退款的退款号作 reference
    await payments.seedExternalRefund({
      id: "re_ext_2221_match",
      paymentIntentId: intentId,
      amount: 4_000,
      status: "succeeded",
    });
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const record = vi.spyOn(repo, "recordGatewayRefund");
    const refundCalls = vi.spyOn(payments, "refund");
    // 列表里混进别的 PI 上金额也相等的退款（Fake 的列表按 PI 过滤，跨
    // PI 的行只能注入列表模拟）：候选只取本 PI 的，去掉 PI 条件它会凑成
    // 第二笔候选、这里变红
    const listCalls = vi.spyOn(payments, "listRefunds").mockResolvedValue([
      {
        id: "re_2221_decoy_other_pi",
        paymentIntentId: "pi_other_job",
        amount: 4_000,
        status: "succeeded",
      },
      {
        id: "re_ext_2221_match",
        paymentIntentId: intentId,
        amount: 4_000,
        status: "succeeded",
      },
    ]);
    // 第一轮派发就撞「已全额退款」（这笔 PI 已被表外退款退满）
    payments.failNextRefund(new RefundAlreadyCompletedError());
    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    expect(listCalls).toHaveBeenCalledTimes(1);
    expect(listCalls).toHaveBeenCalledWith(intentId);
    expect(refundCalls).toHaveBeenCalledTimes(1);
    // 钱是从网关外那笔退的，平台没有再发退款
    expect(payments.refunds).toHaveLength(0);
    expect(record).toHaveBeenCalledTimes(1);
    expect(record.mock.calls[0]).toEqual([
      {
        ledgerEntryId: entry.id,
        jobId: job.id,
        paymentIntentId: intentId,
        amount: 4_000,
        reference: "re_ext_2221_match",
        createdAt: expect.any(Date),
      },
    ]);
    expect(refundErrorLines(error.mock.calls)).toHaveLength(0);
    expect(await repo.listGatewayRefundEntryIds()).toEqual(new Set([entry.id]));

    // 之后那笔退款的事件（origin=external）到达：退款号已是落库
    // reference，已退不翻倍——reference 还是 reconciled 占位的话这里会
    // 是 8000
    await repo.recordGatewayRefundEvent({
      refundId: "re_ext_2221_match",
      paymentIntentId: intentId,
      amount: 4_000,
      origin: "external",
      status: "succeeded",
      at: NOW,
    });
    const sources = (await repo.getJobFundingSources([job.id])).get(job.id)!;
    expect(
      new Map(sources.map((s) => [s.paymentIntentId, s.refunded])),
    ).toEqual(new Map([[intentId, 4_000]]));

    // 事件之后改 failed（同一 refundId 的 at 要更晚，乱序守卫）：钱回到
    // PI，已退减回 0
    await repo.recordGatewayRefundEvent({
      refundId: "re_ext_2221_match",
      paymentIntentId: intentId,
      amount: 4_000,
      origin: "external",
      status: "failed",
      at: new Date(NOW.getTime() + 60_000),
    });
    const sourcesAfterFailed = (await repo.getJobFundingSources([job.id])).get(
      job.id,
    )!;
    expect(
      new Map(sourcesAfterFailed.map((s) => [s.paymentIntentId, s.refunded])),
    ).toEqual(new Map([[intentId, 0]]));

    // 下一轮：分录已处理，不再调网关、不再核对
    clock.advance(3_600_000);
    await marketplace.advanceToNow();
    expect(refundCalls).toHaveBeenCalledTimes(1);
    expect(listCalls).toHaveBeenCalledTimes(1);
    expect(refundErrorLines(error.mock.calls)).toHaveLength(0);
  });

  it("原路径：对上的合计由两笔金额都不相等的网关外退款凑齐（候选 0 笔）时，补落的记录仍用 reconciled:<paymentIntentId> 占位（#2221）", async () => {
    const { clock, repo, payments, marketplace } = await setup();
    const { job, intentId } = await publishPaid(marketplace, payments, "r1");
    const entry = await appendRefundEntry(repo, job.id, "r1", 4_000);

    // 两笔网关外退款 2000 + 2000 凑出合计 4000：核对能对上，但没有一笔
    // 金额等于这次要退的，候选 0 笔，说不清是哪笔钱凑的合计
    await payments.seedExternalRefund({
      id: "re_ext_2221_zero_a",
      paymentIntentId: intentId,
      amount: 2_000,
      status: "succeeded",
    });
    await payments.seedExternalRefund({
      id: "re_ext_2221_zero_b",
      paymentIntentId: intentId,
      amount: 2_000,
      status: "succeeded",
    });
    const record = vi.spyOn(repo, "recordGatewayRefund");
    vi.spyOn(console, "error").mockImplementation(() => {});
    payments.failNextRefund(new RefundAlreadyCompletedError());
    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    expect(record).toHaveBeenCalledTimes(1);
    expect(record.mock.calls[0]).toEqual([
      {
        ledgerEntryId: entry.id,
        jobId: job.id,
        paymentIntentId: intentId,
        amount: 4_000,
        reference: `reconciled:${intentId}`,
        createdAt: expect.any(Date),
      },
    ]);
    expect((await repo.listGatewayRefundOutcomes([job.id])).shortfalls).toEqual(
      [],
    );
  });

  it("原路径：网关外退款挂本 PI、有效、无分录 id、未被落库用掉，但金额不等于这次要退的（唯一一笔）时，不是候选，补落仍用 reconciled 占位（#2221）", async () => {
    const { clock, repo, payments, marketplace } = await setup();
    const { job, intentId } = await publishPaid(marketplace, payments, "r1");
    const entry = await appendRefundEntry(repo, job.id, "r1", 4_000);

    // 合计 3000（网关外、四个条件都满足、只有金额不等）+ 1000（带另一
    // 条分录 id，不满足「没有分录 id」）= 4000，核对一致。满足四个条件
    // 的恰好一笔，只靠「金额等于这次要退的」把它排除：去掉金额条件就会
    // 取它的退款号作 reference
    vi.spyOn(payments, "refund").mockRejectedValueOnce(
      new RefundAlreadyCompletedError(),
    );
    vi.spyOn(payments, "listRefunds").mockResolvedValueOnce([
      {
        id: "re_ext_2221_amount_mismatch",
        paymentIntentId: intentId,
        amount: 3_000,
        status: "succeeded",
      },
      {
        id: "re_2221_other_entry",
        paymentIntentId: intentId,
        amount: 1_000,
        status: "succeeded",
        ledgerEntryId: "le_2221_other_entry",
      },
    ]);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const record = vi.spyOn(repo, "recordGatewayRefund");
    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    expect(record).toHaveBeenCalledTimes(1);
    expect(record.mock.calls[0]).toEqual([
      {
        ledgerEntryId: entry.id,
        jobId: job.id,
        paymentIntentId: intentId,
        amount: 4_000,
        reference: `reconciled:${intentId}`,
        createdAt: expect.any(Date),
      },
    ]);
    expect((await repo.listGatewayRefundOutcomes([job.id])).shortfalls).toEqual(
      [],
    );
    expect(refundErrorLines(error.mock.calls)).toHaveLength(0);
  });

  it("原路径：金额相等的网关外退款有两笔、其一开轮时已作为 external 事件计入账上已退时，它不是候选，补落取另一笔的退款号；下一轮账上已退是两笔合计、不少算（#2302 代理验收）", async () => {
    const { clock, repo, payments, marketplace } = await setup();
    const { job, intentId } = await publishPaid(marketplace, payments, "r1");
    const entry = await appendRefundEntry(repo, job.id, "r1", 4_000);

    // a 已按事件落库（计入账上口径 4000），b 的事件还没到。落库合计 0、
    // 网关合计 8000 = 账上 4000 + 这次要退的 4000，核对一致。a 已在账上
    // 那一侧，凑出这次要退的只能是 b。要是取了 a 的退款号，下一轮 a 的
    // 事件按 reference 被排除，账上已退只剩 4000（实际 8000）
    await repo.recordGatewayRefundEvent({
      refundId: "re_ext_2221_two_a",
      paymentIntentId: intentId,
      amount: 4_000,
      origin: "external",
      status: "succeeded",
      at: NOW,
    });
    await payments.seedExternalRefund({
      id: "re_ext_2221_two_a",
      paymentIntentId: intentId,
      amount: 4_000,
      status: "succeeded",
    });
    await payments.seedExternalRefund({
      id: "re_ext_2221_two_b",
      paymentIntentId: intentId,
      amount: 4_000,
      status: "succeeded",
    });
    const record = vi.spyOn(repo, "recordGatewayRefund");
    vi.spyOn(console, "error").mockImplementation(() => {});
    payments.failNextRefund(new RefundAlreadyCompletedError());
    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    expect(record).toHaveBeenCalledTimes(1);
    expect(record.mock.calls[0]).toEqual([
      {
        ledgerEntryId: entry.id,
        jobId: job.id,
        paymentIntentId: intentId,
        amount: 4_000,
        reference: "re_ext_2221_two_b",
        createdAt: expect.any(Date),
      },
    ]);
    const refundedFor = async () =>
      new Map(
        (await repo.getJobFundingSources([job.id]))
          .get(job.id)!
          .map((source) => [source.paymentIntentId, source.refunded]),
      );
    expect((await refundedFor()).get(intentId)).toBe(8_000);
    // b 的事件后到：按 reference 排除，不翻倍
    await repo.recordGatewayRefundEvent({
      refundId: "re_ext_2221_two_b",
      paymentIntentId: intentId,
      amount: 4_000,
      origin: "external",
      status: "succeeded",
      at: new Date(NOW.getTime() + 1_000),
    });
    expect((await refundedFor()).get(intentId)).toBe(8_000);
    // a 之后改 failed：它不是落库 reference，按网关外退款失败不再计入，
    // 已退回到 b 那笔的 4000
    await repo.recordGatewayRefundEvent({
      refundId: "re_ext_2221_two_a",
      paymentIntentId: intentId,
      amount: 4_000,
      origin: "external",
      status: "failed",
      at: new Date(NOW.getTime() + 2_000),
    });
    expect((await refundedFor()).get(intentId)).toBe(4_000);
  });

  it("原路径：唯一一笔金额相等的网关外退款开轮时已作为 external 事件计入账上已退时，它不是候选，补落用 reconciled 占位；下一轮已退不少算（#2302 代理验收）", async () => {
    const { clock, repo, payments, marketplace } = await setup();
    const { job, intentId } = await publishPaid(marketplace, payments, "r1");
    const entry = await appendRefundEntry(repo, job.id, "r1", 4_000);

    // x（4000）已按事件落库，账上已退 4000；另两笔网关外退款 1500 +
    // 2500 凑出这次要退的 4000，事件都还没到。网关合计 8000 = 账上
    // 4000 + 4000，核对一致。金额等于 4000 的只有 x，但它已在账上那一
    // 侧——取它的话下一轮它的事件被按 reference 排除，已退只剩 4000
    await repo.recordGatewayRefundEvent({
      refundId: "re_ext_2302_x",
      paymentIntentId: intentId,
      amount: 4_000,
      origin: "external",
      status: "succeeded",
      at: NOW,
    });
    for (const [id, amount] of [
      ["re_ext_2302_x", 4_000],
      ["re_ext_2302_y", 1_500],
      ["re_ext_2302_z", 2_500],
    ] as const) {
      await payments.seedExternalRefund({
        id,
        paymentIntentId: intentId,
        amount,
        status: "succeeded",
      });
    }
    const record = vi.spyOn(repo, "recordGatewayRefund");
    vi.spyOn(console, "error").mockImplementation(() => {});
    payments.failNextRefund(new RefundAlreadyCompletedError());
    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    expect(record).toHaveBeenCalledTimes(1);
    expect(record.mock.calls[0]![0].reference).toBe(`reconciled:${intentId}`);
    const sources = (await repo.getJobFundingSources([job.id])).get(job.id)!;
    expect(
      new Map(sources.map((s) => [s.paymentIntentId, s.refunded])).get(
        intentId,
      ),
    ).toBe(8_000);
  });

  it("原路径：两笔金额相等、都没计入账上的网关外退款都够格当候选时，说不清是哪笔，补落仍用 reconciled 占位（#2221）", async () => {
    const { clock, repo, payments, marketplace } = await setup();
    const { job, intentId } = await publishPaid(marketplace, payments, "r1");
    // 第一条先正常退掉（落库 4000，账上已退 4000）
    await appendRefundEntry(repo, job.id, "r1", 4_000);
    clock.advance(3_600_000);
    await marketplace.advanceToNow();
    const entry = await appendRefundEntry(repo, job.id, "r1", 4_000);

    // 第二条撞「已全额退款」。注入的列表只有两笔金额相等、都没落事件的
    // 网关外退款，合计 8000 = 账上 4000 + 这次要退的 4000，核对一致；
    // 两笔都够格，挑不出哪一笔
    vi.spyOn(payments, "listRefunds").mockResolvedValue([
      {
        id: "re_ext_2221_two_c",
        paymentIntentId: intentId,
        amount: 4_000,
        status: "succeeded",
      },
      {
        id: "re_ext_2221_two_d",
        paymentIntentId: intentId,
        amount: 4_000,
        status: "succeeded",
      },
    ]);
    const record = vi.spyOn(repo, "recordGatewayRefund");
    vi.spyOn(console, "error").mockImplementation(() => {});
    payments.failNextRefund(new RefundAlreadyCompletedError());
    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    expect(record).toHaveBeenCalledTimes(1);
    expect(record.mock.calls[0]).toEqual([
      {
        ledgerEntryId: entry.id,
        jobId: job.id,
        paymentIntentId: intentId,
        amount: 4_000,
        reference: `reconciled:${intentId}`,
        createdAt: expect.any(Date),
      },
    ]);
  });

  it("原路径：分录按余额封顶（toRefund 小于分录金额）时，候选按封顶后的金额比——网关外退款恰好等于封顶后的金额就取它的退款号，差额照常补写（#2221）", async () => {
    const { clock, repo, payments, marketplace } = await setup();
    const { job, intentId } = await publishPaid(marketplace, payments, "r1");
    // 已收 10500。第一轮只退第一条 4000，退成并落记录
    await appendRefundEntry(repo, job.id, "r1", 4_000);
    clock.advance(3_600_000);
    await marketplace.advanceToNow();
    const ownRefundId = (await repo.listGatewayRefunds())[0]!.reference;

    // 第二轮前：网关上除第一笔自家退款（带分录 id）外又多了一笔金额
    // 恰好等于封顶后要退的 6530 的网关外退款
    await payments.seedExternalRefund({
      id: "re_ext_2221_cap",
      paymentIntentId: intentId,
      amount: 6_500,
      status: "succeeded",
    });
    // 第二轮：第二条 8000 按剩余 6530 封顶，重放撞「已全额退款」。核对
    // 合计 10500 = 账上已退 4000 + 这次要退（封顶后）的 6530，一致；
    // 候选按封顶后的 6530 比——按分录金额 8000 比就找不到候选、误落
    // 占位，这里变红
    const entry = await appendRefundEntry(repo, job.id, "r1", 8_000);
    vi.spyOn(payments, "refund").mockRejectedValueOnce(
      new RefundAlreadyCompletedError(),
    );
    const listCalls = vi.spyOn(payments, "listRefunds");
    const record = vi.spyOn(repo, "recordGatewayRefund");
    vi.spyOn(console, "error").mockImplementation(() => {});
    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    expect(listCalls).toHaveBeenCalledTimes(1);
    expect(ownRefundId).not.toBe("re_ext_2221_cap");
    // 第一条的记录在上一轮已落（spy 是这轮才装的），这轮只有第二条走
    // 核对补落：reference 取网关外退款号
    expect(record).toHaveBeenCalledTimes(1);
    expect(record.mock.calls[0]).toEqual([
      {
        ledgerEntryId: entry.id,
        jobId: job.id,
        paymentIntentId: intentId,
        amount: 6_500,
        reference: "re_ext_2221_cap",
        createdAt: expect.any(Date),
      },
    ]);
    // 封顶过的分录照常补写差额：entryAmount 8000、退了 6530、差 1500
    expect((await repo.listGatewayRefundOutcomes([job.id])).shortfalls).toEqual(
      [
        {
          ledgerEntryId: entry.id,
          jobId: job.id,
          paymentIntentId: intentId,
          entryAmount: 8_000,
          refundedAmount: 6_500,
          shortfall: 1_500,
        },
      ],
    );
  });

  it("原路径：同一轮同一 PI 两条分录先后核对、只有一笔金额相等的候选时，退款号只被第一条用掉，第二条落 reconciled:<paymentIntentId> 占位（#2221）", async () => {
    const { clock, repo, payments, marketplace } = await setup();
    const { job, intentId } = await publishPaid(marketplace, payments, "r1");
    const first = await appendRefundEntry(repo, job.id, "r1", 4_000);
    const second = await appendRefundEntry(repo, job.id, "r1", 4_000);
    // 第三条只是给列表里那笔带分录 id 的退款一个出处（它的元数据写在
    // mock 列表里），金额不影响本用例的核对
    const third = await appendRefundEntry(repo, job.id, "r1", 1_000);

    // 同一轮两条分录都撞「已全额退款」，先后向网关核对。两次列表都含
    // 同一笔金额相等的网关外退款；第二条的列表多出第三条分录自家的
    // 退款（带分录 id、金额也相等）——它因带分录 id 而不是候选，要不
    // 是这样第二条就会另有候选可挑。第二条的核对基准含第一条刚补落的
    // 4000（本轮已退），真实 fake 跑不出来，列表只能注入模拟
    const externalRefund = {
      id: "re_ext_2221_round",
      paymentIntentId: intentId,
      amount: 4_000,
      status: "succeeded" as const,
    };
    vi.spyOn(payments, "refund")
      .mockRejectedValueOnce(new RefundAlreadyCompletedError())
      .mockRejectedValueOnce(new RefundAlreadyCompletedError());
    const listCalls = vi
      .spyOn(payments, "listRefunds")
      .mockResolvedValueOnce([externalRefund])
      .mockResolvedValueOnce([
        externalRefund,
        {
          id: "re_2221_third_own",
          paymentIntentId: intentId,
          amount: 4_000,
          status: "succeeded",
          ledgerEntryId: third.id,
        },
      ]);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const record = vi.spyOn(repo, "recordGatewayRefund");
    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    // 第一条取退款号并记进本轮已用掉的集合；第二条再核对时同一退款号
    // 不再是候选（列表没变、变的是集合），落 reconciled 占位。去掉集合
    // 的话第二条会把同一退款号再落一次，两条记录同一 reference
    expect(listCalls).toHaveBeenCalledTimes(2);
    expect(record).toHaveBeenCalledTimes(3);
    expect(record.mock.calls[0]).toEqual([
      {
        ledgerEntryId: first.id,
        jobId: job.id,
        paymentIntentId: intentId,
        amount: 4_000,
        reference: "re_ext_2221_round",
        createdAt: expect.any(Date),
      },
    ]);
    expect(record.mock.calls[1]).toEqual([
      {
        ledgerEntryId: second.id,
        jobId: job.id,
        paymentIntentId: intentId,
        amount: 4_000,
        reference: `reconciled:${intentId}`,
        createdAt: expect.any(Date),
      },
    ]);
    // 第三条走正常派发（网关退成功、按自家退款号落记录），不进差额
    expect(record.mock.calls[2]![0].ledgerEntryId).toBe(third.id);
    expect(record.mock.calls[2]![0].reference).not.toBe("re_ext_2221_round");
    expect((await repo.listGatewayRefundOutcomes([job.id])).shortfalls).toEqual(
      [],
    );
    expect(refundErrorLines(error.mock.calls)).toHaveLength(0);
  });

  it("拆分路径：对上的合计里恰好一笔金额相等的网关外退款时，part 的 reference 用它的退款号，事件到达不翻倍、改 failed 减回（#2221）", async () => {
    const { clock, repo, payments, marketplace } = await setup();
    const firstTopUpAt = new Date(NOW.getTime() - 120_000);
    const paid = await publishPaid(marketplace, payments, "r1");
    const { paymentIntentId: topUpIntentId } = await applyPaidTopUp(
      repo,
      payments,
      paid.job.id,
      10_000,
      { amount: 1_200, fee: 62 },
      firstTopUpAt,
    );
    // 分录 2000，按来源拆成 Top-up 1262 + 首次付款 738
    const entry = await appendRefundEntry(repo, paid.job.id, "r1", 2_000);

    // 第一轮：Top-up 份额退成并落 part，首次付款份额网关故障没发出
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const record = vi.spyOn(repo, "recordGatewayRefundPart");
    const realRefund = payments.refund.bind(payments);
    vi.spyOn(payments, "refund")
      .mockImplementationOnce((input) => realRefund(input))
      .mockRejectedValueOnce(new Error("gateway unavailable"));
    clock.advance(3_600_000);
    await marketplace.advanceToNow();
    expect(record).toHaveBeenCalledTimes(1);

    // 两轮之间首次付款的 PI 上来了一笔金额恰好相等的网关外退款：第二轮
    // 重放撞「已全额退款」，核对合计 738 = 账上 0 + 这次要退的 738，
    // 唯一候选，part 的 reference 用它的退款号
    await payments.seedExternalRefund({
      id: "re_ext_2221_split",
      paymentIntentId: paid.intentId,
      amount: 738,
      status: "succeeded",
    });
    payments.failNextRefund(new RefundAlreadyCompletedError());
    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    expect(record).toHaveBeenCalledTimes(2);
    expect(record.mock.calls[1]).toEqual([
      {
        ledgerEntryId: entry.id,
        jobId: paid.job.id,
        paymentIntentId: paid.intentId,
        amount: 738,
        reference: "re_ext_2221_split",
        createdAt: expect.any(Date),
      },
    ]);
    expect(await repo.listGatewayRefundEntryIds()).toEqual(new Set([entry.id]));
    expect(
      (await repo.listGatewayRefundOutcomes([paid.job.id])).shortfalls,
    ).toEqual([]);
    expect(refundErrorLines(error.mock.calls)).toHaveLength(1);

    // 事件到达：首次付款 PI 的已退是 738 不是 1476；改 failed 后减回 0
    //（Top-up 份额的 1262 不受影响）
    await repo.recordGatewayRefundEvent({
      refundId: "re_ext_2221_split",
      paymentIntentId: paid.intentId,
      amount: 738,
      origin: "external",
      status: "succeeded",
      at: NOW,
    });
    await repo.recordGatewayRefundEvent({
      refundId: "re_ext_2221_split",
      paymentIntentId: paid.intentId,
      amount: 738,
      origin: "external",
      status: "failed",
      at: new Date(NOW.getTime() + 60_000),
    });
    const sources = (await repo.getJobFundingSources([paid.job.id])).get(
      paid.job.id,
    )!;
    expect(
      new Map(sources.map((s) => [s.paymentIntentId, s.refunded])),
    ).toEqual(
      new Map([
        [paid.intentId, 0],
        [topUpIntentId, 1_262],
      ]),
    );
  });

  it("原路径：同一 PI 之前已有分录退过、这条又按余额封顶时，核对基准是账上已退加这次要退的金额——一致就补落记录并补写封顶差额（#2210 代理验收补充）", async () => {
    const { clock, repo, payments, marketplace } = await setup();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const { job, intentId } = await publishPaid(marketplace, payments, "r1");
    // 已收 10500：第一条退 8000 并落记录；第二条按剩余 2500 封顶，网关
    // 退成功但落记录失败
    const first = await appendRefundEntry(repo, job.id, "r1", 8_000);
    const second = await appendRefundEntry(repo, job.id, "r1", 8_000);
    const realRecord = repo.recordGatewayRefund.bind(repo);
    let failedOnce = false;
    const record = vi
      .spyOn(repo, "recordGatewayRefund")
      .mockImplementation(async (input) => {
        if (input.ledgerEntryId === second.id && !failedOnce) {
          failedOnce = true;
          throw new Error("db down");
        }
        return realRecord(input);
      });
    const listCalls = vi.spyOn(payments, "listRefunds");

    clock.advance(3_600_000);
    await marketplace.advanceToNow();
    expect(payments.refunds.map((refund) => refund.amount)).toEqual([
      8_000, 2_500,
    ]);
    expect(await repo.listGatewayRefundEntryIds()).toEqual(new Set([first.id]));

    // 第二轮：第二条重放时网关答「已全额退款」。网关已退 10500 = 账上
    // 已退 8000 + 这次要退的 2500，核对一致
    payments.failNextRefund(new RefundAlreadyCompletedError());
    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    expect(listCalls).toHaveBeenCalledTimes(1);
    expect(listCalls).toHaveBeenCalledWith(intentId);
    // 没有多退：网关上仍是两笔
    expect(payments.refunds).toHaveLength(2);
    expect(record).toHaveBeenLastCalledWith({
      ledgerEntryId: second.id,
      jobId: job.id,
      paymentIntentId: intentId,
      amount: 2_500,
      reference: payments.refunds[1]!.reference,
      createdAt: expect.any(Date),
    });
    expect(await repo.listGatewayRefundEntryIds()).toEqual(
      new Set([first.id, second.id]),
    );
    // 封顶差额照常补写，且只有一条
    expect((await repo.listGatewayRefundOutcomes([job.id])).shortfalls).toEqual(
      [
        {
          ledgerEntryId: second.id,
          jobId: job.id,
          paymentIntentId: intentId,
          entryAmount: 8_000,
          refundedAmount: 2_500,
          shortfall: 5_500,
        },
      ],
    );
    const logged = error.mock.calls.flat().join(" ");
    expect(logged).not.toContain("refund dispatch failed");
    expect(logged).not.toContain("refund-reconcile-mismatch");
  });

  it("原路径：自家那笔退款已 failed、合计由网关外退款凑齐时，补落的 reference 不取那笔 failed 的退款号，取金额相等的网关外退款（#2210 代理验收补充、#2221）", async () => {
    const { clock, repo, payments, marketplace } = await setup();
    const { job, intentId } = await publishPaid(marketplace, payments, "r1");
    const entry = await appendRefundEntry(repo, job.id, "r1", 4_000);
    vi.spyOn(console, "error").mockImplementation(() => {});
    const record = vi
      .spyOn(repo, "recordGatewayRefund")
      .mockRejectedValueOnce(new Error("db down"));

    // 第一轮：网关退成功、落记录失败
    clock.advance(3_600_000);
    await marketplace.advanceToNow();
    const ownReference = payments.refunds[0]!.reference;

    // 之后自家那笔退款失败了，运营在网关后台手工补退了同样金额（webhook
    // 漏掉，账上不知道）
    payments.failRefund(ownReference);
    await payments.seedExternalRefund({
      id: "re_ext_2210",
      paymentIntentId: intentId,
      amount: 4_000,
      status: "succeeded",
    });

    // 第二轮重放撞「已全额退款」：合计 4000（failed 的不计）= 账上 0 +
    // 这次要退的 4000，核对一致。#2221 起恰好一笔金额相等的网关外退款
    // 够格当候选，reference 用它的退款号；failed 的自家退款不是候选
    payments.failNextRefund(new RefundAlreadyCompletedError());
    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    expect(record).toHaveBeenCalledTimes(2);
    expect(record.mock.calls[1]![0].reference).not.toBe(ownReference);
    expect(record.mock.calls[1]![0].reference).toBe("re_ext_2210");
  });

  it("核对本身抛错（listRefunds 网关故障）：退回「refund dispatch failed」兜底并标记 uncertain——同一 PI 后面的分录本轮打 refund deferred 跳过，下一轮重放补落", async () => {
    const { clock, repo, payments, marketplace } = await setup();
    const { job, intentId } = await publishPaid(marketplace, payments, "r1");
    const first = await appendRefundEntry(repo, job.id, "r1", 4_000);
    const second = await appendRefundEntry(repo, job.id, "r1", 1_000);

    // 第一轮：两条分录的退款都发出去、记录都没落下（同一 PI，第二条
    // 被第一条的 uncertain 挡住，只发出一条退款）
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const record = vi
      .spyOn(repo, "recordGatewayRefund")
      .mockRejectedValueOnce(new Error("db down"));
    const refundCalls = vi.spyOn(payments, "refund");
    const listCalls = vi
      .spyOn(payments, "listRefunds")
      .mockRejectedValueOnce(new Error("gateway down"));
    clock.advance(3_600_000);
    await marketplace.advanceToNow();
    expect(refundCalls).toHaveBeenCalledTimes(1);
    expect(record).toHaveBeenCalledTimes(1);
    expect(refundErrorLines(error.mock.calls)).toHaveLength(2);

    // 第二轮：重放撞「已全额退款」，核对时网关故障
    payments.failNextRefund(new RefundAlreadyCompletedError());
    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    // 退回现有兜底：打「refund dispatch failed」（核对抛的错按现有格式
    // 带 PaymentIntent id），并标记 uncertain——第二条分录本轮打
    // refund deferred 跳过、不再调网关
    expect(listCalls).toHaveBeenCalledTimes(1);
    expect(refundCalls).toHaveBeenCalledTimes(2);
    expect(refundErrorLines(error.mock.calls)).toHaveLength(4);
    expect(error).toHaveBeenCalledWith(
      `refund dispatch failed for entry ${first.id} (job ${job.id}, paymentIntent ${intentId}): Error`,
    );
    expect(error).toHaveBeenCalledWith(
      `refund deferred for entry ${second.id} (paymentIntent ${intentId}): refunded amount uncertain this round`,
    );
    // 什么都没落下：记录没补、差额没写
    expect(record).toHaveBeenCalledTimes(1);
    expect((await repo.listGatewayRefundOutcomes([job.id])).shortfalls).toEqual(
      [],
    );

    // 第三轮：网关恢复，同幂等键重放成功，两条分录的记录都补上
    clock.advance(3_600_000);
    await marketplace.advanceToNow();
    expect(refundCalls).toHaveBeenCalledTimes(4);
    expect(
      refundCalls.mock.calls.slice(2).map(([input]) => input.idempotencyKey),
    ).toEqual([first.id, second.id]);
    expect(await repo.listGatewayRefundEntryIds()).toEqual(
      new Set([first.id, second.id]),
    );
    expect(refundErrorLines(error.mock.calls)).toHaveLength(4);
  });

  it("拆分路径：核对一致时按网关那笔退款补落 gateway_refund_parts、续完分录剩下的来源；下一轮分录进已处理集合，不再调网关", async () => {
    const { clock, repo, payments, marketplace } = await setup();
    const firstTopUpAt = new Date(NOW.getTime() - 120_000);
    const paid = await publishPaid(marketplace, payments, "r1");
    const { paymentIntentId: topUpIntentId } = await applyPaidTopUp(
      repo,
      payments,
      paid.job.id,
      10_000,
      { amount: 1_200, fee: 62 },
      firstTopUpAt,
    );
    // 分录 2000，按来源拆成 Top-up 1262 + 首次付款 738
    const entry = await appendRefundEntry(repo, paid.job.id, "r1", 2_000);

    // 第一轮：两笔拆分退款都发出去，Top-up 那笔落了记录、首次付款那笔
    // 落记录失败（真实场景里缺口拖过 24 小时，幂等键过期）
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    // 只让第二次落库失败（首次付款那笔；Top-up 那笔照常落库）：用计数
    // 的 mockImplementation，mockRejectedValueOnce 只能挡第一次
    const recordOriginal = repo.recordGatewayRefundPart.bind(repo);
    let recordAttempts = 0;
    const record = vi
      .spyOn(repo, "recordGatewayRefundPart")
      .mockImplementation(async (input) => {
        recordAttempts += 1;
        if (recordAttempts === 2) {
          throw new Error("db down");
        }
        return recordOriginal(input);
      });
    const refundCalls = vi.spyOn(payments, "refund");
    const listCalls = vi.spyOn(payments, "listRefunds");
    clock.advance(3_600_000);
    await marketplace.advanceToNow();
    expect(refundCalls).toHaveBeenCalledTimes(2);
    expect(record).toHaveBeenCalledTimes(2);
    expect(refundErrorLines(error.mock.calls)).toHaveLength(1);

    // 第二轮：重放撞「已全额退款」
    payments.failNextRefund(new RefundAlreadyCompletedError());
    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    // Top-up 来源的份额第一轮已落库（跳过不重发），核对落在首次付款
    // 来源上：查的是首次付款那笔 PI 的退款列表
    expect(listCalls).toHaveBeenCalledTimes(1);
    expect(listCalls).toHaveBeenCalledWith(paid.intentId);
    expect(refundCalls).toHaveBeenCalledTimes(3);
    expect(refundCalls.mock.calls[2]).toEqual([
      {
        paymentIntentId: paid.intentId,
        amount: 738,
        idempotencyKey: `${entry.id}:${paid.intentId}`,
        ledgerEntryId: entry.id,
      },
    ]);
    // 补落的是网关原来那笔退款（metadata 带本分录 id）的退款号
    const gatewayReference = payments.refunds.find(
      (refund) => refund.paymentIntentId === paid.intentId,
    )!.reference;
    expect(record).toHaveBeenCalledTimes(3);
    expect(record.mock.calls[2]).toEqual([
      {
        ledgerEntryId: entry.id,
        jobId: paid.job.id,
        paymentIntentId: paid.intentId,
        amount: 738,
        reference: gatewayReference,
        createdAt: expect.any(Date),
      },
    ]);
    // 核对吞掉了「已全额退款」：没有 dispatch failed、没有告警
    expect(refundErrorLines(error.mock.calls)).toHaveLength(1);
    const logged = error.mock.calls.flat().join(" ");
    expect(logged).not.toContain("refund dispatch failed");
    expect(logged).not.toContain("[ops-alert]");

    // 分录的 parts 已合计满额（1262 + 738 = 2000），进已处理集合：
    // 第三轮不再调网关、不再核对、不再打日志
    const parts = await repo.listGatewayRefundParts([paid.job.id]);
    expect(parts).toHaveLength(2);
    expect(
      parts.find((part) => part.paymentIntentId === paid.intentId),
    ).toEqual({
      ledgerEntryId: entry.id,
      jobId: paid.job.id,
      paymentIntentId: paid.intentId,
      amount: 738,
      reference: gatewayReference,
      createdAt: expect.any(Date),
    });
    clock.advance(3_600_000);
    await marketplace.advanceToNow();
    expect(refundCalls).toHaveBeenCalledTimes(3);
    expect(listCalls).toHaveBeenCalledTimes(1);
    expect(await repo.listGatewayRefundEntryIds()).toEqual(
      new Set([entry.id]),
    );
    expect(refundErrorLines(error.mock.calls)).toHaveLength(1);
  });

  it("拆分路径：Top-up 那笔退款成功、落 part 失败，下一轮重放核对一致补落 part 时，补付标成 refunded、退款号是网关原来那笔（不是重放时的占位）；再推一轮不再标、退款号不变（#3781）", async () => {
    const { clock, repo, payments, marketplace } = await setup();
    const firstTopUpAt = new Date(NOW.getTime() - 120_000);
    const paid = await publishPaid(marketplace, payments, "r1");
    const { paymentIntentId: topUpIntentId } = await applyPaidTopUp(
      repo,
      payments,
      paid.job.id,
      10_000,
      { amount: 1_200, fee: 62 },
      firstTopUpAt,
    );
    const topUp = (await repo.getTopUpByPaymentIntent(topUpIntentId))!;
    // 分录 2000，按来源拆成 Top-up 1262 + 首次付款 738
    const entry = await appendRefundEntry(repo, paid.job.id, "r1", 2_000);

    // 第一轮：Top-up 那笔退款在网关上成功了、落 part 失败（真实场景里
    // 缺口拖过 24 小时，幂等键过期），后面的来源本轮不再发
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(repo, "recordGatewayRefundPart").mockRejectedValueOnce(
      new Error("db down"),
    );
    const mark = vi.spyOn(repo, "markTopUpRefunded");
    const refundCalls = vi.spyOn(payments, "refund");
    clock.advance(3_600_000);
    await marketplace.advanceToNow();
    expect(refundCalls).toHaveBeenCalledTimes(1);
    // 钱退了、part 没落：没有落库的 part 就没有可写的退款号，这一轮不标
    expect(mark).not.toHaveBeenCalled();
    expect(await topUpStateOf(repo, topUpIntentId)).toEqual({
      status: "applied",
      refundReference: undefined,
      appliedAt: firstTopUpAt,
    });
    // 第一轮只打了「退款成功、落记录失败」那一行
    expect(refundErrorLines(error.mock.calls)).toHaveLength(1);

    // 第二轮：重放撞「已全额退款」，核对一致，按网关原来那笔退款补落
    // part、续完剩下的来源
    payments.failNextRefund(new RefundAlreadyCompletedError());
    clock.advance(3_600_000);
    await marketplace.advanceToNow();
    const gatewayReference = payments.refunds.find(
      (refund) => refund.paymentIntentId === topUpIntentId,
    )!.reference;
    // 第二轮重放 Top-up 那笔（1_262）撞「已全额退款」，核对补记后只补发
    // 首次付款那笔（738）
    expect(refundCalls).toHaveBeenCalledTimes(3);
    expect(refundCalls.mock.calls[1]).toEqual([
      {
        paymentIntentId: topUpIntentId,
        amount: 1_262,
        idempotencyKey: `${entry.id}:${topUpIntentId}`,
        ledgerEntryId: entry.id,
      },
    ]);
    expect(refundCalls.mock.calls[2]).toEqual([
      {
        paymentIntentId: paid.intentId,
        amount: 738,
        idempotencyKey: `${entry.id}:${paid.intentId}`,
        ledgerEntryId: entry.id,
      },
    ]);
    expect(
      (await repo.listGatewayRefundParts([paid.job.id])).find(
        (part) => part.paymentIntentId === topUpIntentId,
      ),
    ).toMatchObject({
      ledgerEntryId: entry.id,
      amount: 1_262,
      reference: gatewayReference,
    });
    // 每笔 Top-up 恰好标一次，退款号是网关那笔退款的；appliedAt 原样
    expect(mark.mock.calls).toEqual([[topUp.id, gatewayReference]]);
    const expectedState = {
      status: "refunded",
      refundReference: gatewayReference,
      appliedAt: firstTopUpAt,
    };
    expect(await topUpStateOf(repo, topUpIntentId)).toEqual(expectedState);
    // 核对补记这一步没报错：退款相关的日志还是第一轮那一行
    expect(await repo.listGatewayRefundEntryIds()).toEqual(
      new Set([entry.id]),
    );
    expect(refundErrorLines(error.mock.calls)).toHaveLength(1);

    // 第三轮：分录已退满进了已处理集合，不再标、退款号不被覆盖
    clock.advance(3_600_000);
    await marketplace.advanceToNow();
    expect(refundCalls).toHaveBeenCalledTimes(3);
    expect(mark).toHaveBeenCalledTimes(1);
    expect(await topUpStateOf(repo, topUpIntentId)).toEqual(expectedState);
  });

  it("拆分路径：重放核对对得上、但没有一笔网关退款的金额等于这次要退的（part 落 reconciled:<PI> 占位）时，退满的补付不标 refunded、保持 applied——占位不是网关退款号，不写进退款凭据（#3781）", async () => {
    const { clock, repo, payments, marketplace } = await setup();
    const firstTopUpAt = new Date(NOW.getTime() - 120_000);
    const paid = await publishPaid(marketplace, payments, "r1");
    const { paymentIntentId: topUpIntentId } = await applyPaidTopUp(
      repo,
      payments,
      paid.job.id,
      10_000,
      { amount: 1_200, fee: 62 },
      firstTopUpAt,
    );
    // 分录 2000，按来源拆成 Top-up 1262 + 首次付款 738
    await appendRefundEntry(repo, paid.job.id, "r1", 2_000);
    // Top-up 的 PI 上有两笔网关外退款 600 + 662，合计正好是这次要退的
    // 1262：核对对得上，但没有一笔金额相等
    await payments.seedExternalRefund({
      id: "re_ext_3781_a",
      paymentIntentId: topUpIntentId,
      amount: 600,
      status: "succeeded",
    });
    await payments.seedExternalRefund({
      id: "re_ext_3781_b",
      paymentIntentId: topUpIntentId,
      amount: 662,
      status: "succeeded",
    });
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const mark = vi.spyOn(repo, "markTopUpRefunded");
    payments.failNextRefund(new RefundAlreadyCompletedError());

    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    // part 落的是占位 reference（#2221 的既有行为）
    expect(
      (await repo.listGatewayRefundParts([paid.job.id])).find(
        (part) => part.paymentIntentId === topUpIntentId,
      ),
    ).toMatchObject({
      amount: 1_262,
      reference: `reconciled:${topUpIntentId}`,
    });
    // 补付保持 applied、没有退款凭据；没有下一轮补标（#3781 已知缺口）
    expect(mark).not.toHaveBeenCalled();
    expect(await topUpStateOf(repo, topUpIntentId)).toEqual({
      status: "applied",
      refundReference: undefined,
      appliedAt: firstTopUpAt,
    });
    expect(refundErrorLines(error.mock.calls)).toEqual([]);
  });

  it("拆分路径：Top-up 那笔退款网关回 pending、落 part 失败，下一轮重放核对一致补落 part 时，自家那笔退款在网关上还是 pending（钱没到）——退满的补付不标 refunded、保持 applied、没有退款凭据；part 照常补落、剩下的来源照常续退，再推一轮也不标（#3945）", async () => {
    const { clock, repo, payments, marketplace } = await setup();
    const firstTopUpAt = new Date(NOW.getTime() - 120_000);
    const paid = await publishPaid(marketplace, payments, "r1");
    const { paymentIntentId: topUpIntentId } = await applyPaidTopUp(
      repo,
      payments,
      paid.job.id,
      10_000,
      { amount: 1_200, fee: 62 },
      firstTopUpAt,
    );
    // 分录 2000，按来源拆成 Top-up 1262 + 首次付款 738
    const entry = await appendRefundEntry(repo, paid.job.id, "r1", 2_000);

    // 第一轮：Top-up 那笔退款网关受理了但没到账（pending）、落 part 失
    // 败，后面的来源本轮不再发
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    payments.nextRefundPending();
    vi.spyOn(repo, "recordGatewayRefundPart").mockRejectedValueOnce(
      new Error("db down"),
    );
    const mark = vi.spyOn(repo, "markTopUpRefunded");
    const refundCalls = vi.spyOn(payments, "refund");
    clock.advance(3_600_000);
    await marketplace.advanceToNow();
    expect(refundCalls).toHaveBeenCalledTimes(1);
    const gatewayReference = gatewayReferenceOf(
      payments,
      entry.id,
      topUpIntentId,
    );
    // 前提：网关上这笔退款是 pending，不是 succeeded
    expect(await payments.getRefund(gatewayReference)).toMatchObject({
      paymentIntentId: topUpIntentId,
      amount: 1_262,
      ledgerEntryId: entry.id,
      status: "pending",
    });
    // 钱没到、part 也没落：这一轮不标
    expect(mark).not.toHaveBeenCalled();

    // 第二轮：重放撞「已全额退款」，核对一致（pending 计入网关合计），
    // 按网关那笔 pending 的退款补落 part、续完剩下的来源
    payments.failNextRefund(new RefundAlreadyCompletedError());
    clock.advance(3_600_000);
    await marketplace.advanceToNow();
    // 确实走到了核对补落：part 落上了，退款号是网关那笔；首次付款那
    // 笔（738）也续退了，分录进已处理集合
    expect(
      (await repo.listGatewayRefundParts([paid.job.id])).find(
        (part) => part.paymentIntentId === topUpIntentId,
      ),
    ).toMatchObject({
      ledgerEntryId: entry.id,
      amount: 1_262,
      reference: gatewayReference,
    });
    expect(refundCalls).toHaveBeenCalledTimes(3);
    expect(refundCalls.mock.calls[2]).toEqual([
      {
        paymentIntentId: paid.intentId,
        amount: 738,
        idempotencyKey: `${entry.id}:${paid.intentId}`,
        ledgerEntryId: entry.id,
      },
    ]);
    expect(await repo.listGatewayRefundEntryIds()).toEqual(
      new Set([entry.id]),
    );
    // 补落的那笔在网关上还是 pending：退满的补付不标，保持 applied、
    // 没有退款凭据
    expect((await payments.getRefund(gatewayReference))?.status).toBe(
      "pending",
    );
    expect(mark).not.toHaveBeenCalled();
    const appliedState = {
      status: "applied",
      refundReference: undefined,
      appliedAt: firstTopUpAt,
    };
    expect(await topUpStateOf(repo, topUpIntentId)).toEqual(appliedState);
    // 退款相关的日志只有第一轮「退款成功、落记录失败」那一行：没有
    // 「top-up refunded mark failed」
    expect(refundErrorLines(error.mock.calls)).toEqual([
      `refund succeeded but record failed for entry ${entry.id} (job ${paid.job.id}, paymentIntent ${topUpIntentId}, reference ${gatewayReference}): Error`,
    ]);

    // 第三轮：分录已退满进了已处理集合，不再调网关，也不标
    clock.advance(3_600_000);
    await marketplace.advanceToNow();
    expect(refundCalls).toHaveBeenCalledTimes(3);
    expect(mark).not.toHaveBeenCalled();
    expect(await topUpStateOf(repo, topUpIntentId)).toEqual(appliedState);
  });

  it("拆分路径：出问题的来源恰好是首次付款、核对不一致时对这条分录写差额记录（记在首次付款的 PI 上，refundedAmount 是这条分录之前各来源已退的合计）终止重试并告警；同一 PI 后面的分录本轮按 uncertain 跳过", async () => {
    const { clock, repo, payments, marketplace } = await setup();
    const firstTopUpAt = new Date(NOW.getTime() - 120_000);
    const paid = await publishPaid(marketplace, payments, "r1");
    await applyPaidTopUp(
      repo,
      payments,
      paid.job.id,
      10_000,
      { amount: 1_200, fee: 62 },
      firstTopUpAt,
    );
    const first = await appendRefundEntry(repo, paid.job.id, "r1", 2_000);
    const second = await appendRefundEntry(repo, paid.job.id, "r1", 1_000);

    // 第一轮：第一条分录的 Top-up 份额退成、落了记录，首次付款份额
    // 退成但落记录失败；第二条分录本轮被 uncertain 挡住
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    // 只让第二次落库失败（首次付款那笔；Top-up 那笔照常落库）：用计数
    // 的 mockImplementation，mockRejectedValueOnce 只能挡第一次
    const recordOriginal = repo.recordGatewayRefundPart.bind(repo);
    let recordAttempts = 0;
    const record = vi
      .spyOn(repo, "recordGatewayRefundPart")
      .mockImplementation(async (input) => {
        recordAttempts += 1;
        if (recordAttempts === 2) {
          throw new Error("db down");
        }
        return recordOriginal(input);
      });
    const refundCalls = vi.spyOn(payments, "refund");
    const listCalls = vi.spyOn(payments, "listRefunds");
    clock.advance(3_600_000);
    await marketplace.advanceToNow();
    expect(refundCalls).toHaveBeenCalledTimes(2);
    expect(record).toHaveBeenCalledTimes(2);
    expect(refundErrorLines(error.mock.calls)).toHaveLength(2);

    // 第二轮：首次付款的 PI 上多了一笔账上不知道的退款，重放撞
    // 「已全额退款」
    await payments.seedExternalRefund({
      id: "re_ext_2131_split",
      paymentIntentId: paid.intentId,
      amount: 500,
      status: "succeeded",
    });
    payments.failNextRefund(new RefundAlreadyCompletedError());
    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    // 差额记录终止这条分录的重试，记在首次付款的 PI 上（#2088 口径）。
    // refundedAmount 与拆分路径其他差额同口径：这条分录所有来源合计退
    // 出的金额——Top-up 那份 1262 已退且落了 part，不能写 0，否则人工
    // 照差额处理会把 1262 再退一遍
    const { shortfalls } = await repo.listGatewayRefundOutcomes([paid.job.id]);
    expect(shortfalls).toEqual([
      {
        ledgerEntryId: first.id,
        jobId: paid.job.id,
        paymentIntentId: paid.intentId,
        entryAmount: 2_000,
        refundedAmount: 1_262,
        shortfall: 738,
      },
    ]);
    // parts 不补落：对不上账的不能当成退完（还差 1262 之外的来源份额
    // 与网关侧对不上，整条交人工）
    expect(record).toHaveBeenCalledTimes(2);
    expect(
      (await repo.listGatewayRefundParts([paid.job.id])).filter(
        (part) => part.paymentIntentId === paid.intentId,
      ),
    ).toEqual([]);
    // 五条日志：第一轮「refund succeeded but record failed」加第二条
    // 分录的「refund deferred」；第二轮「refund capped」加告警加第二条
    // 分录的「refund deferred」（uncertain 挡同一 PI 的分录）
    expect(refundErrorLines(error.mock.calls)).toHaveLength(5);
    const alertLine = `[ops-alert] refund-reconcile-mismatch ledgerEntryId=${first.id} paymentIntentId=${paid.intentId} sourcePaymentIntentId=${paid.intentId} ownRefundFound=yes`;
    expect(
      error.mock.calls.filter((call) => call[0] === alertLine),
    ).toHaveLength(1);
    expect(error).toHaveBeenCalledWith(
      `refund capped for entry ${first.id} (job ${paid.job.id}, paymentIntent ${paid.intentId}): shortfall recorded for manual handling`,
    );
    expect(error).toHaveBeenCalledWith(
      `refund deferred for entry ${second.id} (paymentIntent ${paid.intentId}): refunded amount uncertain this round`,
    );
  });

  it("拆分路径：出问题的是 Top-up 来源、核对不一致时差额记录挂在首次付款的 PI 上（refundedAmount 为 0），告警 paymentIntentId 是首次付款 PI、sourcePaymentIntentId 是该 Top-up 的 PI；本轮按 uncertain 跳过的仍是 Top-up 的 PI", async () => {
    const { clock, repo, payments, marketplace } = await setup();
    const firstTopUpAt = new Date(NOW.getTime() - 120_000);
    const paid = await publishPaid(marketplace, payments, "r1");
    const { paymentIntentId: topUpIntentId } = await applyPaidTopUp(
      repo,
      payments,
      paid.job.id,
      10_000,
      { amount: 1_200, fee: 62 },
      firstTopUpAt,
    );
    // 分录 2000，按来源拆成 Top-up 1262 + 首次付款 738；第二条分录只
    // 用来看 uncertain 挡在哪笔 PI 上
    const entry = await appendRefundEntry(repo, paid.job.id, "r1", 2_000);
    const second = await appendRefundEntry(repo, paid.job.id, "r1", 1_000);

    // 第一轮：Top-up 那份退成但落 part 失败；第二条分录被 Top-up PI 的
    // uncertain 挡住
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const record = vi
      .spyOn(repo, "recordGatewayRefundPart")
      .mockRejectedValueOnce(new Error("db down"));
    const refundCalls = vi.spyOn(payments, "refund");
    const listCalls = vi.spyOn(payments, "listRefunds");
    clock.advance(3_600_000);
    await marketplace.advanceToNow();
    expect(refundCalls).toHaveBeenCalledTimes(1);
    expect(record).toHaveBeenCalledTimes(1);
    expect(refundErrorLines(error.mock.calls)).toHaveLength(2);

    // 第二轮：Top-up 的 PI 上多了一笔账上不知道的退款，重放撞「已全额
    // 退款」
    await payments.seedExternalRefund({
      id: "re_ext_2237_topup",
      paymentIntentId: topUpIntentId,
      amount: 500,
      status: "succeeded",
    });
    payments.failNextRefund(new RefundAlreadyCompletedError());
    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    expect(listCalls).toHaveBeenCalledTimes(1);
    expect(listCalls).toHaveBeenCalledWith(topUpIntentId);
    // 差额挂首次付款的 PI（#2088）；Top-up 是第一个来源，之前一分没记
    // 上，refundedAmount 为 0
    const { shortfalls } = await repo.listGatewayRefundOutcomes([paid.job.id]);
    expect(shortfalls).toEqual([
      {
        ledgerEntryId: entry.id,
        jobId: paid.job.id,
        paymentIntentId: paid.intentId,
        entryAmount: 2_000,
        refundedAmount: 0,
        shortfall: 2_000,
      },
    ]);
    expect(record).toHaveBeenCalledTimes(1);
    expect(await repo.listGatewayRefundParts([paid.job.id])).toEqual([]);
    // 五条日志：第一轮 record failed + 第二条分录 deferred；第二轮
    // refund capped + 告警 + 第二条分录 deferred（仍挡在 Top-up PI 上）
    expect(refundErrorLines(error.mock.calls)).toHaveLength(5);
    const alertLine = `[ops-alert] refund-reconcile-mismatch ledgerEntryId=${entry.id} paymentIntentId=${paid.intentId} sourcePaymentIntentId=${topUpIntentId} ownRefundFound=yes`;
    expect(
      error.mock.calls.filter((call) => call[0] === alertLine),
    ).toHaveLength(1);
    expect(error).toHaveBeenCalledWith(
      `refund capped for entry ${entry.id} (job ${paid.job.id}, paymentIntent ${paid.intentId}): shortfall recorded for manual handling`,
    );
    const deferredLine = `refund deferred for entry ${second.id} (paymentIntent ${topUpIntentId}): refunded amount uncertain this round`;
    expect(
      error.mock.calls.filter((call) => call[0] === deferredLine),
    ).toHaveLength(2);
    // 告警与日志都不带金额
    const logged = withoutIds(
      error.mock.calls.flat().join(" "),
      entry.id,
      second.id,
      paid.job.id,
      paid.intentId,
      topUpIntentId,
    );
    for (const amount of [2_000, 1_262, 738, 500, 1_000]) {
      expect(logged).not.toContain(String(amount));
    }
  });

  it("原路径：第一次派发就撞「已全额退款」、网关上没有本分录自家的退款、只有网关外退款时，告警 ownRefundFound=no，sourcePaymentIntentId 与 paymentIntentId 相同", async () => {
    const { clock, repo, payments, marketplace } = await setup();
    const { job, intentId } = await publishPaid(marketplace, payments, "r1");
    const entry = await appendRefundEntry(repo, job.id, "r1", 4_000);
    await payments.seedExternalRefund({
      id: "re_ext_2237_none",
      paymentIntentId: intentId,
      amount: 1_000,
      status: "succeeded",
    });

    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const listCalls = vi.spyOn(payments, "listRefunds");
    payments.failNextRefund(new RefundAlreadyCompletedError());
    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    expect(listCalls).toHaveBeenCalledTimes(1);
    const { refunds, shortfalls } = await repo.listGatewayRefundOutcomes([
      job.id,
    ]);
    expect(refunds).toEqual([]);
    expect(shortfalls).toEqual([
      {
        ledgerEntryId: entry.id,
        jobId: job.id,
        paymentIntentId: intentId,
        entryAmount: 4_000,
        refundedAmount: 0,
        shortfall: 4_000,
      },
    ]);
    // refund capped + 告警，共两条
    expect(refundErrorLines(error.mock.calls)).toEqual([
      `refund capped for entry ${entry.id} (job ${job.id}, paymentIntent ${intentId}): shortfall recorded for manual handling`,
      `[ops-alert] refund-reconcile-mismatch ledgerEntryId=${entry.id} paymentIntentId=${intentId} sourcePaymentIntentId=${intentId} ownRefundFound=no`,
    ]);
    const logged = withoutIds(
      error.mock.calls.flat().join(" "),
      entry.id,
      job.id,
      intentId,
    );
    expect(logged).not.toContain(String(4_000));
    expect(logged).not.toContain(String(1_000));
  });

  // 验收：网关已退取 status 为 succeeded / pending 的金额之和。pending
  // 的钱已经在路上、要算进合计；failed 的钱回到了 PI、不能算。下面两条
  // 用 seed 出来的 pending 与 failed 退款锁住这个口径：只认 succeeded
  // 或把 failed 也算进去，合计都对不上、会走差额告警
  it("原路径：网关已退按 succeeded / pending 之和算——pending 的金额算进合计、failed 的不算，对上时补落 gateway_refunds、不告警；pending 又恰好是唯一金额相等的候选，reference 取它的退款号（#2221）", async () => {
    const { clock, repo, payments, marketplace } = await setup();
    const { job, intentId } = await publishPaid(marketplace, payments, "r1");
    const entry = await appendRefundEntry(repo, job.id, "r1", 4_000);

    // 网关上一笔还在处理中的退款，金额恰好是这条分录要退的；另一笔
    // 已失败的退款（钱回到 PI），金额也相等——failed 的既不算进合计、
    // 也不是候选，去掉候选的状态过滤它会凑成第二笔候选、这里变红
    await payments.seedExternalRefund({
      id: "re_ext_2131_pending",
      paymentIntentId: intentId,
      amount: 4_000,
      status: "pending",
    });
    await payments.seedExternalRefund({
      id: "re_ext_2131_failed",
      paymentIntentId: intentId,
      amount: 4_000,
      status: "failed",
    });
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const record = vi.spyOn(repo, "recordGatewayRefund");
    const refundCalls = vi.spyOn(payments, "refund");
    const listCalls = vi.spyOn(payments, "listRefunds");
    payments.failNextRefund(new RefundAlreadyCompletedError());
    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    expect(refundCalls).toHaveBeenCalledTimes(1);
    expect(listCalls).toHaveBeenCalledTimes(1);
    // 合计 = pending 4000（failed 4000 不算）= 账上已退 0 + 这次要退的
    // 4000：对上，补落。pending 的那笔恰好是唯一金额相等的候选，
    // reference 用它的退款号——落成 reference 后它转 succeeded / failed
    // 的事件都不会把已退重复计
    expect(record).toHaveBeenCalledTimes(1);
    expect(record.mock.calls[0]).toEqual([
      {
        ledgerEntryId: entry.id,
        jobId: job.id,
        paymentIntentId: intentId,
        amount: 4_000,
        reference: "re_ext_2131_pending",
        createdAt: expect.any(Date),
      },
    ]);
    expect((await repo.listGatewayRefundOutcomes([job.id])).shortfalls).toEqual(
      [],
    );
    expect(refundErrorLines(error.mock.calls)).toHaveLength(0);
  });

  it("拆分路径：网关已退按 succeeded / pending 之和算——Top-up 来源上 pending 的金额算进合计、failed 的不算，对上时补落 part、续退首次付款、不告警；pending 又恰好是唯一金额相等的候选，part 的 reference 取它的退款号（#2221）", async () => {
    const { clock, repo, payments, marketplace } = await setup();
    const firstTopUpAt = new Date(NOW.getTime() - 120_000);
    const paid = await publishPaid(marketplace, payments, "r1");
    const { paymentIntentId: topUpIntentId } = await applyPaidTopUp(
      repo,
      payments,
      paid.job.id,
      10_000,
      { amount: 1_200, fee: 62 },
      firstTopUpAt,
    );
    // 分录 2000，按来源拆成 Top-up 1262 + 首次付款 738
    const entry = await appendRefundEntry(repo, paid.job.id, "r1", 2_000);

    await payments.seedExternalRefund({
      id: "re_ext_2131_split_pending",
      paymentIntentId: topUpIntentId,
      amount: 1_262,
      status: "pending",
    });
    await payments.seedExternalRefund({
      id: "re_ext_2131_split_failed",
      paymentIntentId: topUpIntentId,
      amount: 300,
      status: "failed",
    });
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const record = vi.spyOn(repo, "recordGatewayRefundPart");
    const refundCalls = vi.spyOn(payments, "refund");
    const listCalls = vi.spyOn(payments, "listRefunds");
    // 第一次网关调用（Top-up 来源）撞「已全额退款」
    payments.failNextRefund(new RefundAlreadyCompletedError());
    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    expect(listCalls).toHaveBeenCalledTimes(1);
    expect(listCalls).toHaveBeenCalledWith(topUpIntentId);
    // 合计 = pending 1262（failed 300 不算）= 账上已退 0 + 1262：对上，
    // 补落 Top-up 的 part，再续退首次付款 738
    expect(refundCalls).toHaveBeenCalledTimes(2);
    expect(refundCalls.mock.calls[1]).toEqual([
      {
        paymentIntentId: paid.intentId,
        amount: 738,
        idempotencyKey: `${entry.id}:${paid.intentId}`,
        ledgerEntryId: entry.id,
      },
    ]);
    expect(record).toHaveBeenCalledTimes(2);
    expect(record.mock.calls[0]).toEqual([
      {
        ledgerEntryId: entry.id,
        jobId: paid.job.id,
        paymentIntentId: topUpIntentId,
        amount: 1_262,
        reference: "re_ext_2131_split_pending",
        createdAt: expect.any(Date),
      },
    ]);
    expect(
      (await repo.listGatewayRefundOutcomes([paid.job.id])).shortfalls,
    ).toEqual([]);
    expect(refundErrorLines(error.mock.calls)).toHaveLength(0);
  });

  it("原路径：网关外退款已作为 gateway_refund_events（origin=external）落库后再撞「已全额退款」，外部退款计入账上口径、判一致并补落 gateway_refunds，不告警", async () => {
    const { clock, repo, payments, marketplace } = await setup();
    const { job, intentId } = await publishPaid(marketplace, payments, "r1");
    const entry = await appendRefundEntry(repo, job.id, "r1", 4_000);

    // 第一轮：网关退成功、落记录失败——缺口拖过 24 小时，幂等键过期
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const record = vi
      .spyOn(repo, "recordGatewayRefund")
      .mockRejectedValueOnce(new Error("db down"));
    const refundCalls = vi.spyOn(payments, "refund");
    const listCalls = vi.spyOn(payments, "listRefunds");
    clock.advance(3_600_000);
    await marketplace.advanceToNow();
    expect(record).toHaveBeenCalledTimes(1);
    expect(refundErrorLines(error.mock.calls)).toHaveLength(1);

    // 第二轮前：Stripe 后台手工退了 1000（webhook 漏掉），已按事件落库，
    // 网关侧是同一个退款号
    await repo.recordGatewayRefundEvent({
      refundId: "re_ext_2218_events",
      paymentIntentId: intentId,
      amount: 1_000,
      origin: "external",
      status: "succeeded",
      at: NOW,
    });
    await payments.seedExternalRefund({
      id: "re_ext_2218_events",
      paymentIntentId: intentId,
      amount: 1_000,
      status: "succeeded",
    });
    payments.failNextRefund(new RefundAlreadyCompletedError());
    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    // 核对一致：网关合计 5000（自家 4000 + 外部 1000）= 账上已退 1000
    // （事件计入）+ 这次要退的 4000。外部事件不计入账上口径的话这里会
    // 对不上、走差额告警
    expect(listCalls).toHaveBeenCalledTimes(1);
    expect(listCalls).toHaveBeenCalledWith(intentId);
    expect(refundCalls).toHaveBeenCalledTimes(2);
    expect(payments.refunds).toHaveLength(1);
    const gatewayReference = payments.refunds[0]!.reference;
    expect(record).toHaveBeenCalledTimes(2);
    expect(record.mock.calls[1]).toEqual([
      {
        ledgerEntryId: entry.id,
        jobId: job.id,
        paymentIntentId: intentId,
        amount: 4_000,
        reference: gatewayReference,
        // 补落记录的 createdAt 同样取派发轮注入的 now
        createdAt: clock.now(),
      },
    ]);
    expect((await repo.listGatewayRefundOutcomes([job.id])).shortfalls).toEqual(
      [],
    );
    // 核对吞掉了「已全额退款」：没有 dispatch failed、没有告警
    expect(refundErrorLines(error.mock.calls)).toHaveLength(1);
    const logged = error.mock.calls.flat().join(" ");
    expect(logged).not.toContain("refund dispatch failed");
    expect(logged).not.toContain("[ops-alert]");

    // 第三轮：分录进已处理集合，不再调网关、不再核对
    clock.advance(3_600_000);
    await marketplace.advanceToNow();
    expect(refundCalls).toHaveBeenCalledTimes(2);
    expect(listCalls).toHaveBeenCalledTimes(1);
    expect(await repo.listGatewayRefundEntryIds()).toEqual(new Set([entry.id]));
    expect(refundErrorLines(error.mock.calls)).toHaveLength(1);
  });

  it("原路径：核对一致但补落 gateway_refunds 失败（recordFailed）：本轮不打告警，下一轮重新核对、补落成功", async () => {
    const { clock, repo, payments, marketplace } = await setup();
    const { job, intentId } = await publishPaid(marketplace, payments, "r1");
    const entry = await appendRefundEntry(repo, job.id, "r1", 4_000);

    // 前两轮的落记录都失败：第一轮是派发后的落库，第二轮是对账补落
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const record = vi
      .spyOn(repo, "recordGatewayRefund")
      .mockRejectedValueOnce(new Error("db down"))
      .mockRejectedValueOnce(new Error("db down"));
    const refundCalls = vi.spyOn(payments, "refund");
    const listCalls = vi.spyOn(payments, "listRefunds");
    clock.advance(3_600_000);
    await marketplace.advanceToNow();
    expect(refundErrorLines(error.mock.calls)).toHaveLength(1);

    // 第二轮：重放撞「已全额退款」，核对一致但补落又失败
    payments.failNextRefund(new RefundAlreadyCompletedError());
    clock.advance(3_600_000);
    await marketplace.advanceToNow();
    expect(listCalls).toHaveBeenCalledTimes(1);
    expect(listCalls).toHaveBeenCalledWith(intentId);
    expect(record).toHaveBeenCalledTimes(2);
    // 补落失败只打「refund succeeded but record failed」：本轮不打告警，
    // 分录也不进已处理集合（下一轮重新核对）
    expect(refundErrorLines(error.mock.calls)).toHaveLength(2);
    const logged = error.mock.calls.flat().join(" ");
    expect(logged).not.toContain("refund dispatch failed");
    expect(logged).not.toContain("[ops-alert]");
    expect(await repo.listGatewayRefundEntryIds()).toEqual(new Set());

    // 第三轮：重新核对一次，这次补落成功
    payments.failNextRefund(new RefundAlreadyCompletedError());
    clock.advance(3_600_000);
    await marketplace.advanceToNow();
    expect(listCalls).toHaveBeenCalledTimes(2);
    expect(record).toHaveBeenCalledTimes(3);
    expect(record.mock.calls[2]).toEqual([
      {
        ledgerEntryId: entry.id,
        jobId: job.id,
        paymentIntentId: intentId,
        amount: 4_000,
        reference: payments.refunds[0]!.reference,
        createdAt: expect.any(Date),
      },
    ]);
    expect(await repo.listGatewayRefundEntryIds()).toEqual(new Set([entry.id]));
    expect((await repo.listGatewayRefundOutcomes([job.id])).shortfalls).toEqual(
      [],
    );
    expect(refundErrorLines(error.mock.calls)).toHaveLength(2);
  });

  it("原路径：核对一致但补落失败（recordFailed）时，同一 PI 本轮剩下的分录按 uncertain 跳过、不调网关（#2235 代理验收补充）", async () => {
    const { clock, repo, payments, marketplace } = await setup();
    const { job, intentId } = await publishPaid(marketplace, payments, "r1");
    const first = await appendRefundEntry(repo, job.id, "r1", 2_000);
    clock.advance(1_000);
    const second = await appendRefundEntry(repo, job.id, "r1", 1_000);

    // 第一轮：first 退款发出但落库失败 → 本轮 uncertain，second 被挡住
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(repo, "recordGatewayRefund")
      .mockRejectedValueOnce(new Error("db down"))
      .mockRejectedValueOnce(new Error("db down"));
    const refundCalls = vi.spyOn(payments, "refund");
    clock.advance(3_600_000);
    await marketplace.advanceToNow();
    expect(refundCalls).toHaveBeenCalledTimes(1);

    // 第二轮：first 重放撞「已全额退款」，核对一致但补落又失败（recordFailed）
    // ——同一 PI 的 second 本轮仍要跳过，不调网关
    payments.failNextRefund(new RefundAlreadyCompletedError());
    error.mockClear();
    clock.advance(3_600_000);
    await marketplace.advanceToNow();
    expect(refundCalls).toHaveBeenCalledTimes(2);
    expect(refundCalls.mock.calls[1]![0]).toMatchObject({
      paymentIntentId: intentId,
    });
    expect(error).toHaveBeenCalledWith(
      `refund deferred for entry ${second.id} (paymentIntent ${intentId}): refunded amount uncertain this round`,
    );
    expect(await repo.listGatewayRefundEntryIds()).toEqual(new Set());
    expect(first.id).not.toBe(second.id);
  });

  it("拆分路径：核对一致但补落 gateway_refund_parts 失败（recordFailed）：本轮不打告警，下一轮重新核对、补落成功并续退剩下的来源", async () => {
    const { clock, repo, payments, marketplace } = await setup();
    const firstTopUpAt = new Date(NOW.getTime() - 120_000);
    const paid = await publishPaid(marketplace, payments, "r1");
    const { paymentIntentId: topUpIntentId } = await applyPaidTopUp(
      repo,
      payments,
      paid.job.id,
      10_000,
      { amount: 1_200, fee: 62 },
      firstTopUpAt,
    );
    // 分录 2000，按来源拆成 Top-up 1262 + 首次付款 738
    const entry = await appendRefundEntry(repo, paid.job.id, "r1", 2_000);

    // 前两轮的落记录都失败：第一轮是派发后的落库，第二轮是对账补落
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const record = vi
      .spyOn(repo, "recordGatewayRefundPart")
      .mockRejectedValueOnce(new Error("db down"))
      .mockRejectedValueOnce(new Error("db down"));
    const refundCalls = vi.spyOn(payments, "refund");
    const listCalls = vi.spyOn(payments, "listRefunds");
    clock.advance(3_600_000);
    await marketplace.advanceToNow();
    expect(refundCalls).toHaveBeenCalledTimes(1);
    expect(record).toHaveBeenCalledTimes(1);
    expect(refundErrorLines(error.mock.calls)).toHaveLength(1);

    // 第二轮：Top-up 来源重放撞「已全额退款」，核对一致但补落又失败
    payments.failNextRefund(new RefundAlreadyCompletedError());
    clock.advance(3_600_000);
    await marketplace.advanceToNow();
    expect(listCalls).toHaveBeenCalledTimes(1);
    expect(listCalls).toHaveBeenCalledWith(topUpIntentId);
    expect(record).toHaveBeenCalledTimes(2);
    expect(refundCalls).toHaveBeenCalledTimes(2);
    // 本轮不打告警，分录也还没进已处理集合
    expect(refundErrorLines(error.mock.calls)).toHaveLength(2);
    const logged = error.mock.calls.flat().join(" ");
    expect(logged).not.toContain("refund dispatch failed");
    expect(logged).not.toContain("[ops-alert]");
    expect(await repo.listGatewayRefundEntryIds()).toEqual(new Set());

    // 第三轮：重新核对、补落成功，接着续退首次付款的 738
    payments.failNextRefund(new RefundAlreadyCompletedError());
    clock.advance(3_600_000);
    await marketplace.advanceToNow();
    expect(listCalls).toHaveBeenCalledTimes(2);
    expect(refundCalls).toHaveBeenCalledTimes(4);
    expect(refundCalls.mock.calls[3]).toEqual([
      {
        paymentIntentId: paid.intentId,
        amount: 738,
        idempotencyKey: `${entry.id}:${paid.intentId}`,
        ledgerEntryId: entry.id,
      },
    ]);
    expect(record).toHaveBeenCalledTimes(4);
    expect(await repo.listGatewayRefundEntryIds()).toEqual(new Set([entry.id]));
    const parts = await repo.listGatewayRefundParts([paid.job.id]);
    expect(parts.map((part) => [part.paymentIntentId, part.amount])).toEqual([
      [topUpIntentId, 1_262],
      [paid.intentId, 738],
    ]);
    // 对账补落的 part 按网关那笔退款（metadata 带本分录 id）的退款号落
    // reference，不是 reconciled:<PI> 占位；首次付款份额走正常派发，
    // reference 是自己那笔退款的退款号
    const topUpPart = parts.find(
      (part) => part.paymentIntentId === topUpIntentId,
    );
    expect(topUpPart!.reference).toBe(
      payments.refunds.find(
        (refund) => refund.paymentIntentId === topUpIntentId,
      )!.reference,
    );
    expect(topUpPart!.reference).not.toMatch(/^reconciled:/);
    const initialPart = parts.find(
      (part) => part.paymentIntentId === paid.intentId,
    );
    expect(initialPart!.reference).toBe(
      payments.refunds.find(
        (refund) => refund.paymentIntentId === paid.intentId,
      )!.reference,
    );
    expect(initialPart!.reference).not.toMatch(/^reconciled:/);
    expect(refundErrorLines(error.mock.calls)).toHaveLength(2);
  });

  it("原路径：核对不一致时同一 PI 本轮剩下的分录按 uncertain 跳过、不再调网关；差额记录的 refundedAmount 为 0、差额是整条分录金额", async () => {
    const { clock, repo, payments, marketplace } = await setup();
    const { job, intentId } = await publishPaid(marketplace, payments, "r1");
    const first = await appendRefundEntry(repo, job.id, "r1", 4_000);
    const second = await appendRefundEntry(repo, job.id, "r1", 1_000);

    // 第一轮：第一条分录退款发出去、记录没落下；第二条被同一 PI 的
    // uncertain 挡住
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const record = vi
      .spyOn(repo, "recordGatewayRefund")
      .mockRejectedValueOnce(new Error("db down"));
    const refundCalls = vi.spyOn(payments, "refund");
    const listCalls = vi.spyOn(payments, "listRefunds");
    clock.advance(3_600_000);
    await marketplace.advanceToNow();
    expect(refundCalls).toHaveBeenCalledTimes(1);
    expect(record).toHaveBeenCalledTimes(1);
    expect(refundErrorLines(error.mock.calls)).toHaveLength(2);

    // 第二轮：网关上多了一笔账上不知道的退款（只 seed 网关侧、不落
    // 事件——账上口径没有它，核对才会对不上），重放撞「已全额退款」
    await payments.seedExternalRefund({
      id: "re_ext_2218_skip",
      paymentIntentId: intentId,
      amount: 1_000,
      status: "succeeded",
    });
    payments.failNextRefund(new RefundAlreadyCompletedError());
    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    // 核对只落在第一条分录上：第二条被 uncertain 挡住、网关不再调用
    // ——两次退款调用都是第一条分录的（第一轮发出 + 第二轮重放）
    expect(listCalls).toHaveBeenCalledTimes(1);
    expect(listCalls).toHaveBeenCalledWith(intentId);
    expect(refundCalls).toHaveBeenCalledTimes(2);
    expect(
      refundCalls.mock.calls.map(([input]) => input.idempotencyKey),
    ).toEqual([first.id, first.id]);
    // 差额记录记在第一条分录上：refundedAmount 为 0（原路径口径）、
    // 差额是整条分录金额
    const { shortfalls } = await repo.listGatewayRefundOutcomes([job.id]);
    expect(shortfalls).toEqual([
      {
        ledgerEntryId: first.id,
        jobId: job.id,
        paymentIntentId: intentId,
        entryAmount: 4_000,
        refundedAmount: 0,
        shortfall: 4_000,
      },
    ]);
    // 五条日志：第一轮「refund succeeded but record failed」加第二条
    // 分录的「refund deferred」；第二轮「refund capped」加告警加第二条
    // 分录的「refund deferred」
    expect(refundErrorLines(error.mock.calls)).toHaveLength(5);
    const alertLine = `[ops-alert] refund-reconcile-mismatch ledgerEntryId=${first.id} paymentIntentId=${intentId} sourcePaymentIntentId=${intentId} ownRefundFound=yes`;
    expect(
      error.mock.calls.filter((call) => call[0] === alertLine),
    ).toHaveLength(1);
    expect(error).toHaveBeenCalledWith(
      `refund deferred for entry ${second.id} (paymentIntent ${intentId}): refunded amount uncertain this round`,
    );
  });

  it("原路径：核对不一致、refundedAmount 为 0 且差额记录写不成时走「refund dispatch failed」兜底，不打 refund-reconcile-mismatch 告警", async () => {
    const { clock, repo, payments, marketplace } = await setup();
    const { job, intentId } = await publishPaid(marketplace, payments, "r1");
    const entry = await appendRefundEntry(repo, job.id, "r1", 4_000);

    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const record = vi
      .spyOn(repo, "recordGatewayRefund")
      .mockRejectedValueOnce(new Error("db down"));
    const shortfallRecord = vi
      .spyOn(repo, "recordGatewayRefundShortfall")
      .mockRejectedValueOnce(new Error("db down"));
    const listCalls = vi.spyOn(payments, "listRefunds");
    clock.advance(3_600_000);
    await marketplace.advanceToNow();
    // 第一轮只是补落失败：差额记录还轮不到写
    expect(record).toHaveBeenCalledTimes(1);
    expect(shortfallRecord).not.toHaveBeenCalled();
    expect(refundErrorLines(error.mock.calls)).toHaveLength(1);

    // 第二轮：网关上多了一笔账上不知道的退款，重放撞「已全额退款」，
    // 核对对不上、差额记录也写不成
    await payments.seedExternalRefund({
      id: "re_ext_2218_shortfail",
      paymentIntentId: intentId,
      amount: 1_000,
      status: "succeeded",
    });
    payments.failNextRefund(new RefundAlreadyCompletedError());
    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    // 差额记录按原路径口径（refundedAmount 为 0）试写了一次、失败抛回
    expect(listCalls).toHaveBeenCalledTimes(1);
    expect(shortfallRecord).toHaveBeenCalledTimes(1);
    expect(shortfallRecord).toHaveBeenCalledWith({
      ledgerEntryId: entry.id,
      jobId: job.id,
      paymentIntentId: intentId,
      entryAmount: 4_000,
      refundedAmount: 0,
      shortfall: 4_000,
    });
    // 抛回分录级兜底：打「refund dispatch failed」。refundedAmount 为 0
    // 时差额写不成就抛，走不到告警——不打 mismatch 告警、不打 capped，
    // 下一轮重试
    expect(record).toHaveBeenCalledTimes(1);
    expect((await repo.listGatewayRefundOutcomes([job.id])).shortfalls).toEqual(
      [],
    );
    expect(refundErrorLines(error.mock.calls)).toHaveLength(2);
    expect(error).toHaveBeenCalledWith(
      `refund dispatch failed for entry ${entry.id} (job ${job.id}, paymentIntent ${intentId}): Error`,
    );
    const logged = error.mock.calls.flat().join(" ");
    expect(logged).not.toContain("refund-reconcile-mismatch");
    expect(logged).not.toContain("refund capped");
  });

  it("拆分路径：核对本身抛错（listRefunds 网关故障）时退回「refund dispatch failed」兜底并标记 uncertain，下一轮重放补落", async () => {
    const { clock, repo, payments, marketplace } = await setup();
    const firstTopUpAt = new Date(NOW.getTime() - 120_000);
    const paid = await publishPaid(marketplace, payments, "r1");
    const { paymentIntentId: topUpIntentId } = await applyPaidTopUp(
      repo,
      payments,
      paid.job.id,
      10_000,
      { amount: 1_200, fee: 62 },
      firstTopUpAt,
    );
    // 分录 2000，按来源拆成 Top-up 1262 + 首次付款 738
    const entry = await appendRefundEntry(repo, paid.job.id, "r1", 2_000);

    // 第一轮：两笔拆分退款都发出去，Top-up 那笔落了记录、首次付款那笔
    // 落记录失败
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const recordOriginal = repo.recordGatewayRefundPart.bind(repo);
    let recordAttempts = 0;
    const record = vi
      .spyOn(repo, "recordGatewayRefundPart")
      .mockImplementation(async (input) => {
        recordAttempts += 1;
        if (recordAttempts === 2) {
          throw new Error("db down");
        }
        return recordOriginal(input);
      });
    const refundCalls = vi.spyOn(payments, "refund");
    const listCalls = vi
      .spyOn(payments, "listRefunds")
      .mockRejectedValueOnce(new Error("gateway down"));
    clock.advance(3_600_000);
    await marketplace.advanceToNow();
    expect(refundCalls).toHaveBeenCalledTimes(2);
    expect(record).toHaveBeenCalledTimes(2);
    expect(refundErrorLines(error.mock.calls)).toHaveLength(1);

    // 第二轮：Top-up 份额第一轮已落库（跳过不重发），重放首次付款的
    // 份额撞「已全额退款」，核对时网关故障
    payments.failNextRefund(new RefundAlreadyCompletedError());
    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    // 退回现有兜底：打「refund dispatch failed」（核对抛的错按现有格式
    // 带首次付款的 PI id），part 不补落、差额也不写
    expect(listCalls).toHaveBeenCalledTimes(1);
    expect(listCalls).toHaveBeenCalledWith(paid.intentId);
    expect(refundCalls).toHaveBeenCalledTimes(3);
    expect(refundErrorLines(error.mock.calls)).toHaveLength(2);
    expect(error).toHaveBeenCalledWith(
      `refund dispatch failed for entry ${entry.id} (job ${paid.job.id}, paymentIntent ${paid.intentId}): Error`,
    );
    expect(record).toHaveBeenCalledTimes(2);
    expect(
      (await repo.listGatewayRefundOutcomes([paid.job.id])).shortfalls,
    ).toEqual([]);

    // 第三轮：网关恢复，同幂等键重放成功、part 补上，分录进已处理集合
    clock.advance(3_600_000);
    await marketplace.advanceToNow();
    expect(refundCalls).toHaveBeenCalledTimes(4);
    expect(refundCalls.mock.calls[3]).toEqual([
      {
        paymentIntentId: paid.intentId,
        amount: 738,
        idempotencyKey: `${entry.id}:${paid.intentId}`,
        ledgerEntryId: entry.id,
      },
    ]);
    expect(record).toHaveBeenCalledTimes(3);
    const gatewayReference = payments.refunds.find(
      (refund) => refund.paymentIntentId === paid.intentId,
    )!.reference;
    expect(
      (await repo.listGatewayRefundParts([paid.job.id])).find(
        (part) => part.paymentIntentId === paid.intentId,
      ),
    ).toEqual({
      ledgerEntryId: entry.id,
      jobId: paid.job.id,
      paymentIntentId: paid.intentId,
      amount: 738,
      reference: gatewayReference,
      createdAt: expect.any(Date),
    });
    expect(await repo.listGatewayRefundEntryIds()).toEqual(new Set([entry.id]));
    expect(refundErrorLines(error.mock.calls)).toHaveLength(2);
  });

  it("拆分路径：核对本身抛错（listRefunds 网关故障）时同一 PI 后面的分录本轮打 refund deferred 跳过、不调网关（#2247）", async () => {
    const { clock, repo, payments, marketplace } = await setup();
    const firstTopUpAt = new Date(NOW.getTime() - 120_000);
    const paid = await publishPaid(marketplace, payments, "r1");
    const { paymentIntentId: topUpIntentId } = await applyPaidTopUp(
      repo,
      payments,
      paid.job.id,
      10_000,
      { amount: 1_200, fee: 62 },
      firstTopUpAt,
    );
    // 分录 2000，按来源拆成 Top-up 1262 + 首次付款 738；Top-up 的 1262
    // 被 first 用完，second 的退款只落到首次付款的 PI 上
    const first = await appendRefundEntry(repo, paid.job.id, "r1", 2_000);
    const second = await appendRefundEntry(repo, paid.job.id, "r1", 1_000);

    // 第一轮：first 的两笔拆分退款都发出去，Top-up 那笔落了记录、首次
    // 付款那笔落记录失败；second 在首次付款 PI 上被 uncertain 挡住
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const recordOriginal = repo.recordGatewayRefundPart.bind(repo);
    let recordAttempts = 0;
    const record = vi
      .spyOn(repo, "recordGatewayRefundPart")
      .mockImplementation(async (input) => {
        recordAttempts += 1;
        if (recordAttempts === 2) {
          throw new Error("db down");
        }
        return recordOriginal(input);
      });
    const refundCalls = vi.spyOn(payments, "refund");
    const listCalls = vi
      .spyOn(payments, "listRefunds")
      .mockRejectedValueOnce(new Error("gateway down"));
    clock.advance(3_600_000);
    await marketplace.advanceToNow();
    expect(refundCalls).toHaveBeenCalledTimes(2);
    expect(record).toHaveBeenCalledTimes(2);
    // first 落记录失败 + second 被 uncertain 挡住
    expect(refundErrorLines(error.mock.calls)).toHaveLength(2);

    // 第二轮：first 重放首次付款的份额撞「已全额退款」，核对时网关故障
    payments.failNextRefund(new RefundAlreadyCompletedError());
    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    // 核对抛错把首次付款的 PI 标成本轮已退金额不确定：first 退回
    // 「refund dispatch failed」兜底，同一 PI 上的 second 打 refund
    // deferred 跳过、本轮不再调网关
    expect(listCalls).toHaveBeenCalledTimes(1);
    expect(listCalls).toHaveBeenCalledWith(paid.intentId);
    expect(refundCalls).toHaveBeenCalledTimes(3);
    // 发出的退款只有 first 的三笔（Top-up、首次付款、首次付款重放）：
    // second 在首次付款 PI 上没有退款调用
    expect(
      refundCalls.mock.calls.map(([input]) => input.ledgerEntryId),
    ).toEqual([first.id, first.id, first.id]);
    expect(refundErrorLines(error.mock.calls)).toHaveLength(4);
    expect(error).toHaveBeenCalledWith(
      `refund dispatch failed for entry ${first.id} (job ${paid.job.id}, paymentIntent ${paid.intentId}): Error`,
    );
    expect(error).toHaveBeenCalledWith(
      `refund deferred for entry ${second.id} (paymentIntent ${paid.intentId}): refunded amount uncertain this round`,
    );
    // 什么都没落下：part 没补、差额没写，两条分录都没进已处理集合
    expect(record).toHaveBeenCalledTimes(2);
    expect(
      (await repo.listGatewayRefundParts([paid.job.id])).map((part) => [
        part.paymentIntentId,
        part.amount,
      ]),
    ).toEqual([[topUpIntentId, 1_262]]);
    expect(
      (await repo.listGatewayRefundOutcomes([paid.job.id])).shortfalls,
    ).toEqual([]);
    expect(await repo.listGatewayRefundEntryIds()).toEqual(new Set());
  });

  it("拆分路径：列表里混进别的 PI 上带同一分录 id 的退款时，只取本 PI 那笔——补落金额与 reference 都来自本 PI", async () => {
    const { clock, repo, payments, marketplace } = await setup();
    const firstTopUpAt = new Date(NOW.getTime() - 120_000);
    const paid = await publishPaid(marketplace, payments, "r1");
    const { paymentIntentId: topUpIntentId } = await applyPaidTopUp(
      repo,
      payments,
      paid.job.id,
      10_000,
      { amount: 1_200, fee: 62 },
      firstTopUpAt,
    );
    // 分录 2000，按来源拆成 Top-up 1262 + 首次付款 738
    const entry = await appendRefundEntry(repo, paid.job.id, "r1", 2_000);

    // 第一轮：两笔拆分退款都发出去，Top-up 那笔落了记录、首次付款那笔
    // 落记录失败
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const recordOriginal = repo.recordGatewayRefundPart.bind(repo);
    let recordAttempts = 0;
    const record = vi
      .spyOn(repo, "recordGatewayRefundPart")
      .mockImplementation(async (input) => {
        recordAttempts += 1;
        if (recordAttempts === 2) {
          throw new Error("db down");
        }
        return recordOriginal(input);
      });
    const refundCalls = vi.spyOn(payments, "refund");
    clock.advance(3_600_000);
    await marketplace.advanceToNow();
    expect(refundCalls).toHaveBeenCalledTimes(2);
    expect(record).toHaveBeenCalledTimes(2);
    expect(refundErrorLines(error.mock.calls)).toHaveLength(1);

    // 第二轮：列表里混进一笔挂在 Top-up PI 上、带同一分录 id 的退款
    // （Fake 的列表按 PI 过滤，跨 PI 的行只能注入列表模拟）。核对合计按
    // PI 过滤（#2247）：Top-up PI 上的这笔 900 不算进首次付款 PI 的网关
    // 合计，合计 738 = 账上 0 + 这次要退的 738，照样判一致——本用例同时
    // 锁「合计按 PI 过滤」和「reference 只取本 PI」两件事：去掉 PI 过滤
    // 合计变 1638、判对不上，去掉按分录 id 选 ownRefund 的 PI 条件
    // reference 会变成 re_ext_2218_decoy，都会变红（#2235 代理验收）
    const ownReference = payments.refunds.find(
      (refund) => refund.paymentIntentId === paid.intentId,
    )!.reference;
    // 别的 PI 那笔故意排在第一个：选 reference 时若不看 PI、只按分录 id
    // 取第一笔，reference 就会变成 re_ext_2218_decoy，下面的断言会变红
    const listCalls = vi.spyOn(payments, "listRefunds").mockResolvedValue([
      {
        // 别的 PI（Top-up）上带同一分录 id 的退款：不能当成 reference
        id: "re_ext_2218_decoy",
        paymentIntentId: topUpIntentId,
        amount: 900,
        status: "succeeded",
        ledgerEntryId: entry.id,
      },
      {
        id: ownReference,
        paymentIntentId: paid.intentId,
        amount: 738,
        status: "succeeded",
        ledgerEntryId: entry.id,
      },
    ]);
    payments.failNextRefund(new RefundAlreadyCompletedError());
    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    // 核对落在首次付款的 PI 上；补落的是本 PI 那笔（738、reference 是
    // 本 PI 的退款号），不是 Top-up PI 上带同一分录 id 的那笔（900）
    expect(listCalls).toHaveBeenCalledTimes(1);
    expect(listCalls).toHaveBeenCalledWith(paid.intentId);
    expect(record).toHaveBeenCalledTimes(3);
    expect(record.mock.calls[2]).toEqual([
      {
        ledgerEntryId: entry.id,
        jobId: paid.job.id,
        paymentIntentId: paid.intentId,
        amount: 738,
        reference: ownReference,
        createdAt: expect.any(Date),
      },
    ]);
    expect(await repo.listGatewayRefundEntryIds()).toEqual(new Set([entry.id]));
    expect(refundErrorLines(error.mock.calls)).toHaveLength(1);
    expect(error.mock.calls.flat().join(" ")).not.toContain("[ops-alert]");

    // 第三轮：分录已处理，不再调网关、不再核对
    clock.advance(3_600_000);
    await marketplace.advanceToNow();
    expect(listCalls).toHaveBeenCalledTimes(1);
    expect(record).toHaveBeenCalledTimes(3);
  });

  it("拆分路径：核对时账上已有网关外退款（gateway_refund_events），按「账上已退 + 这次要退」判一致并补落 part（#2247 代理验收补充）", async () => {
    const { clock, repo, payments, marketplace } = await setup();
    const firstTopUpAt = new Date(NOW.getTime() - 120_000);
    const paid = await publishPaid(marketplace, payments, "r1");
    await applyPaidTopUp(
      repo,
      payments,
      paid.job.id,
      10_000,
      { amount: 1_200, fee: 62 },
      firstTopUpAt,
    );
    // 分录 2000，按来源拆成 Top-up 1262 + 首次付款 738
    const entry = await appendRefundEntry(repo, paid.job.id, "r1", 2_000);

    // 第一轮：两笔拆分退款都发出去，首次付款那笔落记录失败
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const recordOriginal = repo.recordGatewayRefundPart.bind(repo);
    let recordAttempts = 0;
    const record = vi
      .spyOn(repo, "recordGatewayRefundPart")
      .mockImplementation(async (input) => {
        recordAttempts += 1;
        if (recordAttempts === 2) {
          throw new Error("db down");
        }
        return recordOriginal(input);
      });
    clock.advance(3_600_000);
    await marketplace.advanceToNow();
    expect(record).toHaveBeenCalledTimes(2);

    // 两轮之间首次付款的 PI 上来了一笔网关外退款 900，事件已落库：账上
    // 已退 900。网关列表同时有这笔 900（没有分录 id）和本分录自家的 738，
    // 合计 1638 = 账上 900 + 这次要退的 738，应判一致、补落 738。核对时
    // 「账上已退」若漏算网关外退款事件（只算本轮已退），738 ≠ 1638 会被
    // 误判对不上、写差额并告警，这里变红
    await repo.recordGatewayRefundEvent({
      refundId: "re_ext_2247_ledger",
      paymentIntentId: paid.intentId,
      amount: 900,
      origin: "external",
      status: "succeeded",
      at: NOW,
    });
    const ownReference = payments.refunds.find(
      (refund) => refund.paymentIntentId === paid.intentId,
    )!.reference;
    const listCalls = vi.spyOn(payments, "listRefunds").mockResolvedValue([
      {
        id: "re_ext_2247_ledger",
        paymentIntentId: paid.intentId,
        amount: 900,
        status: "succeeded",
      },
      {
        id: ownReference,
        paymentIntentId: paid.intentId,
        amount: 738,
        status: "succeeded",
        ledgerEntryId: entry.id,
      },
    ]);
    payments.failNextRefund(new RefundAlreadyCompletedError());
    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    expect(listCalls).toHaveBeenCalledTimes(1);
    expect(listCalls).toHaveBeenCalledWith(paid.intentId);
    expect(record).toHaveBeenCalledTimes(3);
    expect(record.mock.calls[2]).toEqual([
      {
        ledgerEntryId: entry.id,
        jobId: paid.job.id,
        paymentIntentId: paid.intentId,
        amount: 738,
        reference: ownReference,
        createdAt: expect.any(Date),
      },
    ]);
    expect(await repo.listGatewayRefundEntryIds()).toEqual(new Set([entry.id]));
    expect(error.mock.calls.flat().join(" ")).not.toContain("[ops-alert]");
  });

  it("limit=1 时拆分路径写成一笔 part 后后面的来源失败：落 part 算推进，不打 stalled 告警（#2225 代理验收补充）", async () => {
    const { clock, repo, payments, marketplace } = await setup({ limit: 1 });
    const firstTopUpAt = new Date(NOW.getTime() - 120_000);
    const paid = await publishPaid(marketplace, payments, "r1");
    const { paymentIntentId: topUpIntentId } = await applyPaidTopUp(
      repo,
      payments,
      paid.job.id,
      10_000,
      { amount: 1_200, fee: 62 },
      firstTopUpAt,
    );
    // 分录 2000，按来源拆成 Top-up 1262 + 首次付款 738
    const entry = await appendRefundEntry(repo, paid.job.id, "r1", 2_000);

    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    // 第一笔退款（Top-up 来源）照常发出，第二笔（首次付款）网关故障
    const realRefund = payments.refund.bind(payments);
    const refundCalls = vi
      .spyOn(payments, "refund")
      .mockImplementationOnce((input) => realRefund(input))
      .mockRejectedValueOnce(new Error("gateway unavailable"));
    const stalledLines = () =>
      error.mock.calls
        .flat()
        .map((line) => String(line))
        .filter((line) => line.includes("refund dispatch batch stalled"));
    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    // Top-up 份额落成 part：本轮算推进，虽然取满了上限（1 条）也不打
    // stalled——只打首次付款那笔的「refund dispatch failed」
    expect(refundCalls).toHaveBeenCalledTimes(2);
    expect(refundErrorLines(error.mock.calls)).toEqual([
      `refund dispatch failed for entry ${entry.id} (job ${paid.job.id}, paymentIntent ${paid.intentId}): Error`,
    ]);
    expect(
      (await repo.listGatewayRefundParts([paid.job.id])).map((part) => [
        part.paymentIntentId,
        part.amount,
      ]),
    ).toEqual([[topUpIntentId, 1_262]]);
    expect(stalledLines()).toEqual([]);

    // 第二轮：Top-up 份额已落库（跳过不重发），首次付款份额重发成功，
    // 分录进已处理集合；stalled 告警始终没有
    clock.advance(3_600_000);
    await marketplace.advanceToNow();
    expect(refundCalls).toHaveBeenCalledTimes(3);
    expect(
      (await repo.listGatewayRefundParts([paid.job.id])).map((part) => [
        part.paymentIntentId,
        part.amount,
      ]),
    ).toEqual([
      [topUpIntentId, 1_262],
      [paid.intentId, 738],
    ]);
    expect(await repo.listGatewayRefundEntryIds()).toEqual(new Set([entry.id]));
    expect(stalledLines()).toEqual([]);
  });

  it("limit=1 时拆分路径差额写入失败（refundedAmount > 0）：不算推进，打 stalled 告警（#2225 代理验收补充）", async () => {
    const { clock, repo, payments, marketplace } = await setup({ limit: 1 });
    const firstTopUpAt = new Date(NOW.getTime() - 120_000);
    const paid = await publishPaid(marketplace, payments, "r1");
    const { paymentIntentId: topUpIntentId } = await applyPaidTopUp(
      repo,
      payments,
      paid.job.id,
      10_000,
      { amount: 1_200, fee: 62 },
      firstTopUpAt,
    );
    // 分录 3000，按来源拆成 Top-up 1262 + 首次付款 1738
    const entry = await appendRefundEntry(repo, paid.job.id, "r1", 3_000);

    // 第一轮：两笔拆分退款都发出去，Top-up 那笔落了记录、首次付款那笔
    // 落记录失败——落了 part 算推进，不打 stalled
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const recordOriginal = repo.recordGatewayRefundPart.bind(repo);
    let recordAttempts = 0;
    const record = vi
      .spyOn(repo, "recordGatewayRefundPart")
      .mockImplementation(async (input) => {
        recordAttempts += 1;
        if (recordAttempts === 2) {
          throw new Error("db down");
        }
        return recordOriginal(input);
      });
    const shortfallRecord = vi
      .spyOn(repo, "recordGatewayRefundShortfall")
      .mockRejectedValueOnce(new Error("db down"));
    const listCalls = vi.spyOn(payments, "listRefunds");
    clock.advance(3_600_000);
    await marketplace.advanceToNow();
    expect(record).toHaveBeenCalledTimes(2);
    expect(
      error.mock.calls
        .flat()
        .map((line) => String(line))
        .filter((line) => line.includes("refund dispatch batch stalled")),
    ).toEqual([]);

    // 第二轮：首次付款的 PI 上多了一笔账上不知道的退款，重放撞
    // 「已全额退款」，核对对不上、差额记录也写不成
    await payments.seedExternalRefund({
      id: "re_ext_2218_shortfail_split",
      paymentIntentId: paid.intentId,
      amount: 500,
      status: "succeeded",
    });
    payments.failNextRefund(new RefundAlreadyCompletedError());
    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    // 差额记录按拆分口径（refundedAmount 是已落库 part 的合计 1262）
    // 试写了一次、失败不抛——只打日志
    expect(listCalls).toHaveBeenCalledTimes(1);
    expect(listCalls).toHaveBeenCalledWith(paid.intentId);
    expect(shortfallRecord).toHaveBeenCalledTimes(1);
    expect(shortfallRecord).toHaveBeenCalledWith({
      ledgerEntryId: entry.id,
      jobId: paid.job.id,
      paymentIntentId: paid.intentId,
      entryAmount: 3_000,
      refundedAmount: 1_262,
      shortfall: 1_738,
    });
    // part 不补落：对不上账的不能当成退完
    expect(record).toHaveBeenCalledTimes(2);
    expect(
      (await repo.listGatewayRefundOutcomes([paid.job.id])).shortfalls,
    ).toEqual([]);
    expect(await repo.listGatewayRefundParts([paid.job.id])).toHaveLength(1);
    // 四条日志：第一轮「refund succeeded but record failed」；第二轮
    // 「refund shortfall record failed」、mismatch 告警、stalled——差额
    // 写成失败不算推进，本轮零推进、又取满了上限
    expect(refundErrorLines(error.mock.calls)).toHaveLength(4);
    expect(error).toHaveBeenCalledWith(
      `refund shortfall record failed for entry ${entry.id} (job ${paid.job.id}, paymentIntent ${paid.intentId}): Error`,
    );
    const alertLine = `[ops-alert] refund-reconcile-mismatch ledgerEntryId=${entry.id} paymentIntentId=${paid.intentId} sourcePaymentIntentId=${paid.intentId} ownRefundFound=yes`;
    expect(
      error.mock.calls.filter((call) => call[0] === alertLine),
    ).toHaveLength(1);
    expect(error).toHaveBeenCalledWith(
      `refund dispatch batch stalled for entry ${entry.id} (1 entries this round): no entry advanced`,
    );
  });

  it("limit=1 时拆分路径第一轮落 part 失败零推进、打 stalled 告警；第二轮对账补落成功但续退首次付款失败，只靠对账补落算推进、不再打 stalled 告警；第三轮重发成功（#2225 代理验收补充）", async () => {
    const { clock, repo, payments, marketplace } = await setup({ limit: 1 });
    const firstTopUpAt = new Date(NOW.getTime() - 120_000);
    const paid = await publishPaid(marketplace, payments, "r1");
    const { paymentIntentId: topUpIntentId } = await applyPaidTopUp(
      repo,
      payments,
      paid.job.id,
      10_000,
      { amount: 1_200, fee: 62 },
      firstTopUpAt,
    );
    // 分录 2000，按来源拆成 Top-up 1262 + 首次付款 738
    const entry = await appendRefundEntry(repo, paid.job.id, "r1", 2_000);

    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const record = vi
      .spyOn(repo, "recordGatewayRefundPart")
      .mockRejectedValueOnce(new Error("db down"));
    const refundCalls = vi.spyOn(payments, "refund");
    const listCalls = vi.spyOn(payments, "listRefunds");
    const stalledLines = () =>
      error.mock.calls
        .flat()
        .map((line) => String(line))
        .filter((line) => line.includes("refund dispatch batch stalled"));
    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    // 第一轮：Top-up 份额退成、part 落库失败——零推进，取满了上限，
    // 打 stalled 告警
    expect(refundCalls).toHaveBeenCalledTimes(1);
    expect(record).toHaveBeenCalledTimes(1);
    expect(stalledLines()).toEqual([
      `refund dispatch batch stalled for entry ${entry.id} (1 entries this round): no entry advanced`,
    ]);

    // 第二轮：重放撞「已全额退款」，对账补落成功；接着续退首次付款的
    // 份额时网关故障——本轮唯一的推进就是拆分路径的对账补落，不打
    // stalled。原实现从原型上取：payments.refund 此时已是 spy，bind 它
    // 会递归
    payments.failNextRefund(new RefundAlreadyCompletedError());
    refundCalls
      .mockImplementationOnce((input) =>
        FakePaymentGateway.prototype.refund.call(payments, input),
      )
      .mockRejectedValueOnce(new Error("gateway unavailable"));
    clock.advance(3_600_000);
    await marketplace.advanceToNow();
    expect(listCalls).toHaveBeenCalledTimes(1);
    expect(listCalls).toHaveBeenCalledWith(topUpIntentId);
    expect(refundCalls).toHaveBeenCalledTimes(3);
    // stalled 告警仍只有第一轮那一条
    expect(stalledLines()).toEqual([
      `refund dispatch batch stalled for entry ${entry.id} (1 entries this round): no entry advanced`,
    ]);
    expect(
      refundErrorLines(error.mock.calls).filter((line) =>
        line.startsWith("refund dispatch failed"),
      ),
    ).toEqual([
      `refund dispatch failed for entry ${entry.id} (job ${paid.job.id}, paymentIntent ${paid.intentId}): Error`,
    ]);
    const topUpRoundParts = await repo.listGatewayRefundParts([paid.job.id]);
    expect(
      topUpRoundParts.map((part) => [part.paymentIntentId, part.amount]),
    ).toEqual([[topUpIntentId, 1_262]]);
    // 对账补落的 part 按网关那笔退款的退款号落 reference，不是
    // reconciled:<PI> 占位
    const topUpPart = topUpRoundParts.find(
      (part) => part.paymentIntentId === topUpIntentId,
    );
    expect(topUpPart!.reference).toBe(
      payments.refunds.find(
        (refund) => refund.paymentIntentId === topUpIntentId,
      )!.reference,
    );
    expect(topUpPart!.reference).not.toMatch(/^reconciled:/);
    expect(await repo.listGatewayRefundEntryIds()).toEqual(new Set());

    // 第三轮：Top-up 份额已落库（跳过不重发），首次付款份额重发成功，
    // 分录进已处理集合；stalled 仍只有第一轮那一条
    clock.advance(3_600_000);
    await marketplace.advanceToNow();
    expect(refundCalls).toHaveBeenCalledTimes(4);
    expect(await repo.listGatewayRefundEntryIds()).toEqual(new Set([entry.id]));
    const parts = await repo.listGatewayRefundParts([paid.job.id]);
    expect(parts.map((part) => [part.paymentIntentId, part.amount])).toEqual([
      [topUpIntentId, 1_262],
      [paid.intentId, 738],
    ]);
    expect(
      parts.find((part) => part.paymentIntentId === paid.intentId)!.reference,
    ).toBe(
      payments.refunds.find(
        (refund) => refund.paymentIntentId === paid.intentId,
      )!.reference,
    );
    expect(stalledLines()).toHaveLength(1);
  });

  it("limit=2 时只有一条分录且持续失败：零推进但没取满上限，不打 stalled 告警（#2225 代理验收补充）", async () => {
    const { clock, repo, payments, marketplace } = await setup({ limit: 2 });
    const { job, intentId } = await publishPaid(marketplace, payments, "r1");
    const entry = await appendRefundEntry(repo, job.id, "r1", 4_000);

    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const refundCalls = vi
      .spyOn(payments, "refund")
      .mockImplementation(() =>
        Promise.reject(new Error("gateway unavailable")),
      );
    clock.advance(3_600_000);
    await marketplace.advanceToNow();
    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    // 两轮都只打「refund dispatch failed」：due 没取满上限（1 条 < 2），
    // 零推进也不打 stalled
    expect(refundCalls).toHaveBeenCalledTimes(2);
    expect(refundErrorLines(error.mock.calls)).toEqual([
      `refund dispatch failed for entry ${entry.id} (job ${job.id}, paymentIntent ${intentId}): Error`,
      `refund dispatch failed for entry ${entry.id} (job ${job.id}, paymentIntent ${intentId}): Error`,
    ]);
    expect(await repo.listGatewayRefundEntryIds()).toEqual(new Set());
  });

  it("拆分路径：Job 没有首次付款来源时，重放核对对不上的差额退回挂出问题的来源 PI，告警 paymentIntentId 与 sourcePaymentIntentId 都是它（#2244 代理验收补充）", async () => {
    const { clock, repo, payments, marketplace } = await setup();
    const firstTopUpAt = new Date(NOW.getTime() - 120_000);
    const paid = await publishPaid(marketplace, payments, "r1");
    const { paymentIntentId: topUpIntentId } = await applyPaidTopUp(
      repo,
      payments,
      paid.job.id,
      10_000,
      { amount: 1_200, fee: 62 },
      firstTopUpAt,
    );
    // 分录 2000，但只有 Top-up 一个来源可退：份额 1262
    const entry = await appendRefundEntry(repo, paid.job.id, "r1", 2_000);

    // Job 没有首次付款来源（端口允许）：把 getJobFundingSources 结果里
    // 的 initial_payment 过滤掉。先 bind 原方法再 spyOn，否则替身会递归
    // 调到自己
    const listFundingSources = repo.getJobFundingSources.bind(repo);
    vi.spyOn(repo, "getJobFundingSources").mockImplementation(
      async (jobIds) => {
        const funding = await listFundingSources(jobIds);
        for (const [jobId, sources] of funding) {
          funding.set(
            jobId,
            sources.filter((source) => source.kind !== "initial_payment"),
          );
        }
        return funding;
      },
    );

    // 第一轮：Top-up 那份退成但落 part 失败
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const record = vi
      .spyOn(repo, "recordGatewayRefundPart")
      .mockRejectedValueOnce(new Error("db down"));
    const listCalls = vi.spyOn(payments, "listRefunds");
    clock.advance(3_600_000);
    await marketplace.advanceToNow();
    expect(record).toHaveBeenCalledTimes(1);
    expect(refundErrorLines(error.mock.calls)).toHaveLength(1);

    // 第二轮：Top-up 的 PI 上多了一笔账上不知道的退款，重放撞「已全额
    // 退款」，核对对不上
    await payments.seedExternalRefund({
      id: "re_ext_2248_noinitial",
      paymentIntentId: topUpIntentId,
      amount: 500,
      status: "succeeded",
    });
    payments.failNextRefund(new RefundAlreadyCompletedError());
    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    // 核对落在出问题的 Top-up PI 上
    expect(listCalls).toHaveBeenCalledTimes(1);
    expect(listCalls).toHaveBeenCalledWith(topUpIntentId);
    // 差额退回挂出问题的来源 PI：没有首次付款 PI 可挂，按
    // shortfallPaymentIntentId ?? paymentIntentId 回退
    const { shortfalls, refunds } = await repo.listGatewayRefundOutcomes([
      paid.job.id,
    ]);
    expect(refunds).toEqual([]);
    expect(shortfalls).toEqual([
      {
        ledgerEntryId: entry.id,
        jobId: paid.job.id,
        paymentIntentId: topUpIntentId,
        entryAmount: 2_000,
        refundedAmount: 0,
        shortfall: 2_000,
      },
    ]);
    expect(record).toHaveBeenCalledTimes(1);
    expect(await repo.listGatewayRefundParts([paid.job.id])).toEqual([]);
    // 三条日志：第一轮 record failed；第二轮 capped + 告警。没有
    // dispatch failed：回退生效时差额写成，核对吞掉的结果不进兜底
    expect(refundErrorLines(error.mock.calls)).toHaveLength(3);
    const alertLine = `[ops-alert] refund-reconcile-mismatch ledgerEntryId=${entry.id} paymentIntentId=${topUpIntentId} sourcePaymentIntentId=${topUpIntentId} ownRefundFound=yes`;
    expect(
      error.mock.calls.filter((call) => call[0] === alertLine),
    ).toHaveLength(1);
    expect(error).toHaveBeenCalledWith(
      `refund capped for entry ${entry.id} (job ${paid.job.id}, paymentIntent ${topUpIntentId}): shortfall recorded for manual handling`,
    );
    expect(error.mock.calls.flat().join(" ")).not.toContain(
      "refund dispatch failed",
    );
  });

  it("拆分路径：Top-up 来源核对对不上、差额挂首次付款 PI 时，uncertain 只记来源 PI——本轮另一条只退首次付款的分录照常退款、不被 defer（#2244 代理验收补充）", async () => {
    const { clock, repo, payments, marketplace } = await setup();
    const firstTopUpAt = new Date(NOW.getTime() - 120_000);
    const paid = await publishPaid(marketplace, payments, "r1");
    const { paymentIntentId: topUpIntentId } = await applyPaidTopUp(
      repo,
      payments,
      paid.job.id,
      10_000,
      { amount: 1_200, fee: 62 },
      firstTopUpAt,
    );
    // 分录 2000，按来源拆成 Top-up 1262 + 首次付款 738
    const entry = await appendRefundEntry(repo, paid.job.id, "r1", 2_000);

    // 第一轮：Top-up 那份退成但落 part 失败
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const record = vi
      .spyOn(repo, "recordGatewayRefundPart")
      .mockRejectedValueOnce(new Error("db down"));
    const refundCalls = vi.spyOn(payments, "refund");
    const listCalls = vi.spyOn(payments, "listRefunds");
    clock.advance(3_600_000);
    await marketplace.advanceToNow();
    expect(refundCalls).toHaveBeenCalledTimes(1);
    expect(record).toHaveBeenCalledTimes(1);
    expect(refundErrorLines(error.mock.calls)).toHaveLength(1);

    // early 分录在第一轮之后追加：派发按追加顺序升序（不按 at），等第
    // 一条分录核对对不上之后它才派发，否则第一轮就退完、断言空过。at
    // 早于 Top-up 生效，只走首次付款的原路径
    const early = await appendRefundEntry(
      repo,
      paid.job.id,
      "r1",
      500,
      new Date(NOW.getTime() - 180_000),
    );

    // 第二轮：Top-up 的 PI 上多了一笔账上不知道的退款，重放撞「已全额
    // 退款」，核对对不上、差额挂首次付款 PI
    await payments.seedExternalRefund({
      id: "re_ext_2248_uncertain",
      paymentIntentId: topUpIntentId,
      amount: 500,
      status: "succeeded",
    });
    payments.failNextRefund(new RefundAlreadyCompletedError());
    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    expect(listCalls).toHaveBeenCalledTimes(1);
    expect(listCalls).toHaveBeenCalledWith(topUpIntentId);
    // 差额挂首次付款的 PI（#2088），refundedAmount 为 0（Top-up 是第一
    // 个来源，之前一分没记上）
    const { shortfalls, refunds } = await repo.listGatewayRefundOutcomes([
      paid.job.id,
    ]);
    expect(shortfalls).toEqual([
      {
        ledgerEntryId: entry.id,
        jobId: paid.job.id,
        paymentIntentId: paid.intentId,
        entryAmount: 2_000,
        refundedAmount: 0,
        shortfall: 2_000,
      },
    ]);
    // uncertain 只把出问题的 Top-up PI 记进去（差额挂的首次付款 PI 不
    // 记）：early 分录照常向首次付款的 PI 发退款、落记录
    expect(refundCalls).toHaveBeenCalledTimes(3);
    expect(refundCalls.mock.calls[2]).toEqual([
      {
        paymentIntentId: paid.intentId,
        amount: 500,
        idempotencyKey: early.id,
        ledgerEntryId: early.id,
      },
    ]);
    expect(refunds).toEqual([
      {
        ledgerEntryId: early.id,
        jobId: paid.job.id,
        paymentIntentId: paid.intentId,
        amount: 500,
        reference: payments.refunds.find(
          (refund) => refund.paymentIntentId === paid.intentId,
        )?.reference,
        createdAt: expect.any(Date),
      },
    ]);
    // 先断言日志集合非空（capped 与告警各一条），再做否定断言：early
    // 没有被打「refund deferred」
    expect(refundErrorLines(error.mock.calls)).toHaveLength(3);
    const alertLine = `[ops-alert] refund-reconcile-mismatch ledgerEntryId=${entry.id} paymentIntentId=${paid.intentId} sourcePaymentIntentId=${topUpIntentId} ownRefundFound=yes`;
    expect(
      error.mock.calls.filter((call) => call[0] === alertLine),
    ).toHaveLength(1);
    expect(error).toHaveBeenCalledWith(
      `refund capped for entry ${entry.id} (job ${paid.job.id}, paymentIntent ${paid.intentId}): shortfall recorded for manual handling`,
    );
    expect(
      error.mock.calls.filter((call) =>
        String(call[0]).startsWith(
          `refund deferred for entry ${early.id} (paymentIntent `,
        ),
      ),
    ).toEqual([]);
  });

  it("拆分路径：核对不一致、refundedForEntry 为 0 且差额记录写不成时抛出、走「refund dispatch failed」兜底，日志带出问题的来源 PI（#2244 代理验收补充）", async () => {
    const { clock, repo, payments, marketplace } = await setup();
    const firstTopUpAt = new Date(NOW.getTime() - 120_000);
    const paid = await publishPaid(marketplace, payments, "r1");
    const { paymentIntentId: topUpIntentId } = await applyPaidTopUp(
      repo,
      payments,
      paid.job.id,
      10_000,
      { amount: 1_200, fee: 62 },
      firstTopUpAt,
    );
    // 分录 2000，Top-up 份额 1262
    const entry = await appendRefundEntry(repo, paid.job.id, "r1", 2_000);

    // 第一轮：Top-up 那份退成但落 part 失败
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const record = vi
      .spyOn(repo, "recordGatewayRefundPart")
      .mockRejectedValueOnce(new Error("db down"));
    const listCalls = vi.spyOn(payments, "listRefunds");
    clock.advance(3_600_000);
    await marketplace.advanceToNow();
    expect(record).toHaveBeenCalledTimes(1);
    expect(refundErrorLines(error.mock.calls)).toHaveLength(1);

    // 第二轮：重放撞「已全额退款」，核对对不上、差额记录也写不成
    await payments.seedExternalRefund({
      id: "re_ext_2248_shortfail",
      paymentIntentId: topUpIntentId,
      amount: 500,
      status: "succeeded",
    });
    payments.failNextRefund(new RefundAlreadyCompletedError());
    const shortfallRecord = vi
      .spyOn(repo, "recordGatewayRefundShortfall")
      .mockRejectedValueOnce(new Error("db down"));
    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    // 差额按拆分路径口径试写一次：挂首次付款的 PI（#2088）、
    // refundedForEntry 为 0（Top-up 是第一个来源，之前一分没记上）
    expect(listCalls).toHaveBeenCalledTimes(1);
    expect(listCalls).toHaveBeenCalledWith(topUpIntentId);
    expect(shortfallRecord).toHaveBeenCalledTimes(1);
    expect(shortfallRecord).toHaveBeenCalledWith({
      ledgerEntryId: entry.id,
      jobId: paid.job.id,
      paymentIntentId: paid.intentId,
      entryAmount: 2_000,
      refundedAmount: 0,
      shortfall: 2_000,
    });
    // 一分没退、差额也没写成：抛给分录级兜底，日志带出问题的来源 PI
    // （Top-up 的 PI），下一轮重试。不告警、不 capped
    expect(refundErrorLines(error.mock.calls)).toHaveLength(2);
    expect(error).toHaveBeenCalledWith(
      `refund dispatch failed for entry ${entry.id} (job ${paid.job.id}, paymentIntent ${topUpIntentId}): Error`,
    );
    expect(
      (await repo.listGatewayRefundOutcomes([paid.job.id])).shortfalls,
    ).toEqual([]);
    const logged = error.mock.calls.flat().join(" ");
    expect(logged).not.toContain("refund-reconcile-mismatch");
    expect(logged).not.toContain("refund capped");
  });

  // ownRefundFound=no 的三种形态（#2249）：网关上没有本分录自家的
  // succeeded / pending 退款时都是 no。拆分路径同样成立；自家退款在
  // 网关上已 failed / canceled 的也不算（#2210）。告警行断言完整文案
  // 恰好出现一次，不用「不含 yes」代替
  it("拆分路径：第一次派发就撞「已全额退款」、Top-up 来源上只有金额对不上的网关外退款时，告警 ownRefundFound=no（差额挂首次付款 PI、来源 PI 是 Top-up）", async () => {
    const { clock, repo, payments, marketplace } = await setup();
    const firstTopUpAt = new Date(NOW.getTime() - 120_000);
    const paid = await publishPaid(marketplace, payments, "r1");
    const { paymentIntentId: topUpIntentId } = await applyPaidTopUp(
      repo,
      payments,
      paid.job.id,
      10_000,
      { amount: 1_200, fee: 62 },
      firstTopUpAt,
    );
    // 分录 2000，按来源拆成 Top-up 1262 + 首次付款 738
    const entry = await appendRefundEntry(repo, paid.job.id, "r1", 2_000);
    // Top-up 的 PI 上只有一笔账上不知道、金额也对不上的网关外退款：
    // 网关上没有带本分录 id 的自家退款
    await payments.seedExternalRefund({
      id: "re_ext_2249_split",
      paymentIntentId: topUpIntentId,
      amount: 500,
      status: "succeeded",
    });

    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const listCalls = vi.spyOn(payments, "listRefunds");
    payments.failNextRefund(new RefundAlreadyCompletedError());
    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    expect(listCalls).toHaveBeenCalledTimes(1);
    expect(listCalls).toHaveBeenCalledWith(topUpIntentId);
    // 差额挂首次付款的 PI（#2088），refundedAmount 为 0（Top-up 是第一
    // 个来源，之前一分没记上）
    const { refunds, shortfalls } = await repo.listGatewayRefundOutcomes([
      paid.job.id,
    ]);
    expect(refunds).toEqual([]);
    expect(shortfalls).toEqual([
      {
        ledgerEntryId: entry.id,
        jobId: paid.job.id,
        paymentIntentId: paid.intentId,
        entryAmount: 2_000,
        refundedAmount: 0,
        shortfall: 2_000,
      },
    ]);
    // refund capped + 告警，共两条；告警行完整文案恰好一次
    expect(refundErrorLines(error.mock.calls)).toHaveLength(2);
    const alertLine = `[ops-alert] refund-reconcile-mismatch ledgerEntryId=${entry.id} paymentIntentId=${paid.intentId} sourcePaymentIntentId=${topUpIntentId} ownRefundFound=no`;
    expect(
      error.mock.calls.filter((call) => call[0] === alertLine),
    ).toHaveLength(1);
    expect(error).toHaveBeenCalledWith(
      `refund capped for entry ${entry.id} (job ${paid.job.id}, paymentIntent ${paid.intentId}): shortfall recorded for manual handling`,
    );
  });

  it("原路径：自家那笔退款已 failed、网关外退款凑不齐合计时，核对对不上并告警 ownRefundFound=no（failed 的自家退款不算）", async () => {
    const { clock, repo, payments, marketplace } = await setup();
    const { job, intentId } = await publishPaid(marketplace, payments, "r1");
    const entry = await appendRefundEntry(repo, job.id, "r1", 4_000);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const record = vi
      .spyOn(repo, "recordGatewayRefund")
      .mockRejectedValueOnce(new Error("db down"));

    // 第一轮：网关退成功、落记录失败
    clock.advance(3_600_000);
    await marketplace.advanceToNow();
    const ownReference = payments.refunds[0]!.reference;

    // 之后自家那笔退款失败了，运营在网关后台手工补退了 1000（webhook
    // 漏掉，账上不知道）
    payments.failRefund(ownReference);
    await payments.seedExternalRefund({
      id: "re_ext_2249_failed",
      paymentIntentId: intentId,
      amount: 1_000,
      status: "succeeded",
    });

    // 第二轮重放撞「已全额退款」：failed 的自家退款不计入合计，1000 ≠
    // 账上 0 + 这次要退的 4000，对不上——自家那笔是 failed，告警
    // ownRefundFound=no
    const listCalls = vi.spyOn(payments, "listRefunds");
    payments.failNextRefund(new RefundAlreadyCompletedError());
    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    expect(listCalls).toHaveBeenCalledTimes(1);
    const { refunds, shortfalls } = await repo.listGatewayRefundOutcomes([
      job.id,
    ]);
    expect(refunds).toEqual([]);
    expect(shortfalls).toEqual([
      {
        ledgerEntryId: entry.id,
        jobId: job.id,
        paymentIntentId: intentId,
        entryAmount: 4_000,
        refundedAmount: 0,
        shortfall: 4_000,
      },
    ]);
    // 第一轮 record failed + 第二轮 refund capped + 告警，共三条；告警
    // 行完整文案恰好一次
    expect(refundErrorLines(error.mock.calls)).toHaveLength(3);
    const alertLine = `[ops-alert] refund-reconcile-mismatch ledgerEntryId=${entry.id} paymentIntentId=${intentId} sourcePaymentIntentId=${intentId} ownRefundFound=no`;
    expect(
      error.mock.calls.filter((call) => call[0] === alertLine),
    ).toHaveLength(1);
    expect(error).toHaveBeenCalledWith(
      `refund capped for entry ${entry.id} (job ${job.id}, paymentIntent ${intentId}): shortfall recorded for manual handling`,
    );
  });

  it("原路径：列表里本 PI 上带本分录 id 的自家退款是 canceled 时，告警 ownRefundFound=no——把它排除的是状态，不是 PI 或分录对不上", async () => {
    const { clock, repo, payments, marketplace } = await setup();
    const { job, intentId } = await publishPaid(marketplace, payments, "r1");
    const entry = await appendRefundEntry(repo, job.id, "r1", 4_000);

    // Fake 造不出 canceled（failRefund 只写 failed、seedExternalRefund
    // 不带 ledgerEntryId），mock 网关列表：canceled 的那笔必须是本 PI、
    // 带本分录 id——去掉状态过滤它会进合计、判一致，告警消失、测试变红
    const listCalls = vi.spyOn(payments, "listRefunds").mockResolvedValue([
      {
        id: "re_ext_2249_canceled",
        paymentIntentId: intentId,
        amount: 4_000,
        status: "canceled",
        ledgerEntryId: entry.id,
      },
    ]);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    payments.failNextRefund(new RefundAlreadyCompletedError());
    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    expect(listCalls).toHaveBeenCalledTimes(1);
    expect(listCalls).toHaveBeenCalledWith(intentId);
    const { refunds, shortfalls } = await repo.listGatewayRefundOutcomes([
      job.id,
    ]);
    expect(refunds).toEqual([]);
    expect(shortfalls).toEqual([
      {
        ledgerEntryId: entry.id,
        jobId: job.id,
        paymentIntentId: intentId,
        entryAmount: 4_000,
        refundedAmount: 0,
        shortfall: 4_000,
      },
    ]);
    // refund capped + 告警，共两条；告警行完整文案恰好一次
    expect(refundErrorLines(error.mock.calls)).toHaveLength(2);
    const alertLine = `[ops-alert] refund-reconcile-mismatch ledgerEntryId=${entry.id} paymentIntentId=${intentId} sourcePaymentIntentId=${intentId} ownRefundFound=no`;
    expect(
      error.mock.calls.filter((call) => call[0] === alertLine),
    ).toHaveLength(1);
    expect(error).toHaveBeenCalledWith(
      `refund capped for entry ${entry.id} (job ${job.id}, paymentIntent ${intentId}): shortfall recorded for manual handling`,
    );
  });
});

describe("refundDispatchRule 的 jobRefunded 通知（#2886）", () => {
  it("取消产生的两条分录同一轮全部退回并落库后，Requester 恰好收到一条 jobRefunded；再推一轮不重复发", async () => {
    const { clock, marketplace, payments, notifier } = await setup();
    const { job } = await publishPaid(marketplace, payments, "r1");
    await marketplace.cancelJob("r1", job.id);

    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    // Secured Amount 与 Service Fee 两条分录同轮退满并落库：恰好一条，
    // 收件人是 Requester 本人，事件只带 jobId
    expect(notificationsOf(notifier)).toEqual([
      { userId: "r1", event: { kind: "jobRefunded", jobId: job.id } },
    ]);

    // 两条分录已派发完，下一轮 due 为空：不重发
    clock.advance(3_600_000);
    await marketplace.advanceToNow();
    expect(notifier.items).toHaveLength(1);
  });

  // #3298：分录被 REFUND_DISPATCH_BATCH_LIMIT 切到后一轮时，旧逻辑两轮
  // 各发一条（现象：STR-008 的 260 条里多出 10 条重复）。跨批的第一轮
  // 不发（还有待派发分录），只在最后一轮发一条；去重键含本轮最后一条
  // 分录 id，多进程处理同批分录时也只能占到一次
  it("limit=1 时取消的两条分录分两轮派发：第一轮不发，第二轮恰好一条；再推一轮不重发", async () => {
    const { clock, marketplace, payments, notifier } = await setup({
      limit: 1,
    });
    const { job } = await publishPaid(marketplace, payments, "r1");
    await marketplace.cancelJob("r1", job.id);

    // 第一轮只派 Secured Amount 那条，Job 还有待派发的 Service Fee 分录
    clock.advance(3_600_000);
    await marketplace.advanceToNow();
    expect(notifier.items).toHaveLength(0);

    // 第二轮派完最后一条分录：恰好一条
    clock.advance(3_600_000);
    await marketplace.advanceToNow();
    expect(notificationsOf(notifier)).toEqual([
      { userId: "r1", event: { kind: "jobRefunded", jobId: job.id } },
    ]);

    // 分录都已派发完，再推一轮不重发
    clock.advance(3_600_000);
    await marketplace.advanceToNow();
    expect(notifier.items).toHaveLength(1);
  });

  // #4027：两个进程并发派发同一 Job 时 B 的开轮快照撕裂——B 的 due 里还
  // 有 e1，但 B 读 outcomes 时 A 已经把 e1 落库。旧逻辑 B 按扣过 e1 的余额
  // 去退 e1，同键不同金额撞 idempotency_error，被当可重试写 Job 级退避
  //（#4021），两轮都没人占位、0 条通知。用 barrier 钉死交错，不靠时序：
  // A 的 recordGatewayRefund 等 B 的 listPendingRefundEntries 返回后才落库；
  // B 的 listGatewayRefundOutcomes 等 A 落完才读。两个 Proxy 共用同一个
  // InMemoryRepository，只在第一轮生效
  it("快照撕裂（B 的 due 含 e1、outcomes 已见 A 落的 e1）：恰好一条 jobRefunded，e1 不留退避，网关每条分录只调一次（#4027）", async () => {
    const { clock, repo, marketplace, payments } = await setup();
    const { job } = await publishPaid(marketplace, payments, "r1");
    const e1 = await appendRefundEntry(repo, job.id, "r1", 8_000);
    const e2 = await appendRefundEntry(repo, job.id, "r1", 2_000);
    clock.advance(3_600_000);
    const at = clock.now();

    let releaseBListed!: () => void;
    const bListed = new Promise<void>((resolve) => {
      releaseBListed = resolve;
    });
    let releaseARecorded!: () => void;
    const aRecorded = new Promise<void>((resolve) => {
      releaseARecorded = resolve;
    });
    let aHooked = false;
    let bListHooked = false;
    let bOutcomesHooked = false;
    const bound = (name: PropertyKey) => {
      const value = Reflect.get(repo, name, repo) as unknown;
      return typeof value === "function" ? value.bind(repo) : value;
    };
    const repoA = new Proxy(repo, {
      get(_target, name) {
        if (name === "recordGatewayRefund") {
          return async (
            ...args: Parameters<InMemoryRepository["recordGatewayRefund"]>
          ) => {
            if (aHooked) {
              return repo.recordGatewayRefund(...args);
            }
            aHooked = true;
            await bListed;
            await repo.recordGatewayRefund(...args);
            releaseARecorded();
          };
        }
        return bound(name);
      },
    });
    const repoB = new Proxy(repo, {
      get(_target, name) {
        if (name === "listPendingRefundEntries") {
          return async (
            ...args: Parameters<InMemoryRepository["listPendingRefundEntries"]>
          ) => {
            const result = await repo.listPendingRefundEntries(...args);
            if (!bListHooked) {
              bListHooked = true;
              releaseBListed();
            }
            return result;
          };
        }
        if (name === "listGatewayRefundOutcomes") {
          return async (
            ...args: Parameters<InMemoryRepository["listGatewayRefundOutcomes"]>
          ) => {
            if (!bOutcomesHooked) {
              bOutcomesHooked = true;
              await aRecorded;
            }
            return repo.listGatewayRefundOutcomes(...args);
          };
        }
        return bound(name);
      },
    });
    const notifierA = new FakeNotifier();
    const notifierB = new FakeNotifier();
    const ruleA = refundDispatchRule({
      repo: repoA,
      payments,
      notifier: notifierA,
      limit: 1,
    });
    const ruleB = refundDispatchRule({
      repo: repoB,
      payments,
      notifier: notifierB,
    });
    vi.spyOn(console, "error").mockImplementation(() => {});

    await Promise.all([ruleA(at), ruleB(at)]);
    await Promise.all([ruleA(at), ruleB(at)]);

    // barrier 都走到了：确实造出了撕裂的快照
    expect([aHooked, bListHooked, bOutcomesHooked]).toEqual([true, true, true]);
    expect([
      ...notificationsOf(notifierA),
      ...notificationsOf(notifierB),
    ]).toEqual([
      { userId: "r1", event: { kind: "jobRefunded", jobId: job.id } },
    ]);
    // 每条分录恰好一条退款记录
    expect(
      (await repo.listGatewayRefunds())
        .map((refund) => refund.ledgerEntryId)
        .sort(),
    ).toEqual([e1.id, e2.id].sort());
    // e1 没有被误记退避
    expect(await repo.getRefundDispatchAttempt(e1.id)).toBeNull();
    // 网关每条分录只调用一次
    expect(payments.refunds.map((call) => call.ledgerEntryId).sort()).toEqual(
      [e1.id, e2.id].sort(),
    );
  });

  // 去重键是 (jobId, 本轮最后一条分录 id) 不是单一 jobId：同一 Job 后来
  // 又产生新的退款（先降价退一部分、之后取消退剩余）要有新分录就能再发
  // 一条，不能去重过头
  it("先降价退款发出一条，之后取消退款再发出一条：共 2 条", async () => {
    const { clock, marketplace, payments, notifier } = await setup();
    const { job } = await publishPaid(marketplace, payments, "r1");
    // 降价 2_000 立即生效退差价：第一轮发出第一条
    await marketplace.changeJobPrice("r1", job.id, 8_000);

    clock.advance(3_600_000);
    await marketplace.advanceToNow();
    expect(notifier.items).toHaveLength(1);

    // 之后取消：两条新分录退剩余，再发一条
    await marketplace.cancelJob("r1", job.id);
    clock.advance(3_600_000);
    await marketplace.advanceToNow();
    expect(notificationsOf(notifier)).toEqual([
      { userId: "r1", event: { kind: "jobRefunded", jobId: job.id } },
      { userId: "r1", event: { kind: "jobRefunded", jobId: job.id } },
    ]);
  });

  it("新格式 Guarantee 赔付分录退满并落库后 Requester 恰好收到一条 jobRefunded；再推一轮不重发（#3037）", async () => {
    const { clock, repo, marketplace, payments, notifier } = await setup();
    const { job } = await publishPaid(marketplace, payments, "r1");
    await appendGuaranteePayoutEntry(repo, job.id, "r1", 5_000);

    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    expect(notificationsOf(notifier)).toEqual([
      { userId: "r1", event: { kind: "jobRefunded", jobId: job.id } },
    ]);

    clock.advance(3_600_000);
    await marketplace.advanceToNow();
    expect(notifier.items).toHaveLength(1);
  });

  it("新格式 Guarantee 赔付分录网关失败的那轮不发通知，下一轮补退成功后发一条（#3037）", async () => {
    const { clock, repo, marketplace, payments, notifier } = await setup();
    const paid = await publishPaid(marketplace, payments, "r1");
    await appendGuaranteePayoutEntry(repo, paid.job.id, "r1", 5_000);

    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(payments, "refund").mockRejectedValueOnce(
      new Error("gateway unavailable"),
    );
    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    // 分录留在待派发：failed 不发通知、仍算处理中
    expect(payments.refunds).toHaveLength(0);
    expect(await repo.listGatewayRefundEntryIds()).toEqual(new Set());
    expect(notifier.items).toHaveLength(0);

    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    expect(notificationsOf(notifier)).toEqual([
      { userId: "r1", event: { kind: "jobRefunded", jobId: paid.job.id } },
    ]);
  });

  it("新格式 Guarantee 赔付分录同步 failed：该轮不发；运营作废后重派成功的那轮才发恰好一条（#3037）", async () => {
    const { clock, repo, marketplace, payments, notifier } = await setup();
    const { job, intentId } = await publishPaid(marketplace, payments, "r1");
    const entry = await appendGuaranteePayoutEntry(repo, job.id, "r1", 5_000);
    // 种 1 分的 Secured Amount 退款分录，让过期规则按「托管净额 ≠
    // 价格」的并发检查跳过这个 Job（与 :1239 的用例同一手法）：不然
    // 推进跨过 Time Window 开始后整单过期退款会混进本用例的断言
    await appendRefundEntry(repo, job.id, "r1", 1);
    // 第一轮退款同步回 failed：记录照常落库（用网关返回的退款号）、
    // 事件落 platform/failed，该轮不发通知
    const refundSpy = vi.spyOn(payments, "refund").mockResolvedValueOnce({
      reference: SYNC_FAILED_REFERENCE,
      status: "failed",
      createdAt: FAKE_REFUND_CREATED_AT,
    });
    vi.spyOn(console, "error").mockImplementation(() => {});

    clock.advance(3_600_000);
    const issuedAt = clock.now();
    await marketplace.advanceToNow();

    // Guarantee 那笔同步 failed、1 分那笔照常退成：两条记录都在
    expect(
      (await repo.listGatewayRefunds()).map((refund) => refund.reference),
    ).toEqual([SYNC_FAILED_REFERENCE, "refund-1"]);
    expect(notifier.items).toHaveLength(0);

    // 满 24 小时运营作废（refund-void 不看出资账户），幂等键已过期
    clock.set(new Date(issuedAt.getTime() + 24 * 3_600_000));
    await marketplace.voidGatewayRefund({
      jobId: job.id,
      ledgerEntryId: entry.id,
      refundId: SYNC_FAILED_REFERENCE,
      reason: "Guarantee refund failed on gateway",
      operatorId: "op-finance",
    });
    payments.expireIdempotencyKeys();

    // 重派成功的那轮：恰好一条 jobRefunded； Guarantee 那笔的网关调用
    // 合计两次（第一次同步失败、第二次重发）
    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    const guaranteeRefundCalls = refundSpy.mock.calls.filter(
      ([input]) => input.idempotencyKey.startsWith(entry.id),
    );
    expect(guaranteeRefundCalls).toHaveLength(2);
    // 第二次是作废后的重派：幂等键带 :v1 后缀（REF-039）
    expect(
      guaranteeRefundCalls.map(([input]) => input.idempotencyKey),
    ).toEqual([entry.id, `${entry.id}:v1`]);
    for (const [input] of guaranteeRefundCalls) {
      expect(input).toMatchObject({
        paymentIntentId: intentId,
        amount: 5_000,
      });
    }
    expect(
      payments.refunds.filter((refund) => refund.amount === 5_000),
    ).toHaveLength(1);
    expect(notificationsOf(notifier)).toEqual([
      { userId: "r1", event: { kind: "jobRefunded", jobId: job.id } },
    ]);

    // 再推一轮不重发
    clock.advance(3_600_000);
    await marketplace.advanceToNow();
    expect(notifier.items).toHaveLength(1);
  });

  it("网关退款失败的那轮一条都不发（失败与被 uncertain 挡住的两条都不算退满），下一轮补退成功后发一条", async () => {
    const { clock, repo, marketplace, payments, notifier } = await setup();
    const paid = await publishPaid(marketplace, payments, "r1");
    await marketplace.cancelJob("r1", paid.job.id);

    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(payments, "refund").mockRejectedValueOnce(
      new Error("gateway unavailable"),
    );
    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    // 先确认两条分录确实被挡：Secured Amount 网关失败、Service Fee 被
    // uncertain 挡住，退款记录一条没落、分录都留在待派发
    expect(payments.refunds).toHaveLength(0);
    expect(await repo.listGatewayRefundEntryIds()).toEqual(new Set());
    // 被挡的那轮不发通知
    expect(notifier.items).toHaveLength(0);

    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    // 下一轮两条分录都退满并落库：补发恰好一条
    expect((await repo.listGatewayRefundEntryIds()).size).toBe(2);
    expect(notificationsOf(notifier)).toEqual([
      { userId: "r1", event: { kind: "jobRefunded", jobId: paid.job.id } },
    ]);
  });

  it("退款成功但落记录失败的那轮一条都不发，下一轮补落记录并退满后发一条", async () => {
    const { clock, repo, marketplace, payments, notifier } = await setup();
    const paid = await publishPaid(marketplace, payments, "r1");
    await marketplace.cancelJob("r1", paid.job.id);

    vi.spyOn(repo, "recordGatewayRefund").mockRejectedValueOnce(
      new Error("insert failed"),
    );
    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    // 先确认被挡：钱已退到网关但 gateway_refunds 一条没落，两条分录都
    // 留在待派发；被挡的那轮不发通知
    expect(payments.refunds).toHaveLength(1);
    expect(await repo.listGatewayRefundEntryIds()).toEqual(new Set());
    expect(notifier.items).toHaveLength(0);

    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    // 下一轮同幂等键重放补落记录、Service Fee 接着退满：补发一条
    expect((await repo.listGatewayRefundEntryIds()).size).toBe(2);
    expect(notificationsOf(notifier)).toEqual([
      { userId: "r1", event: { kind: "jobRefunded", jobId: paid.job.id } },
    ]);
  });

  it("差额 shortfall 的分录算被挡：该 Job 一条都不发，下一轮也不补发（差额是终止状态，交人工处理）", async () => {
    const { clock, repo, marketplace, payments, notifier } = await setup();
    const paid = await publishPaid(marketplace, payments, "r1");
    // 分录 12_000 超出 PaymentIntent 可退余额 10_500：只退 10_500，差额
    // 1_500 写一条 shortfall（终止状态）
    const over = await appendRefundEntry(repo, paid.job.id, "r1", 12_000);
    vi.spyOn(console, "error").mockImplementation(() => {});
    const shortfallRecord = vi.spyOn(repo, "recordGatewayRefundShortfall");

    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    // 先确认分录确实被挡：退款记录已落（封顶的 10_500）且差额已写
    expect(await repo.listGatewayRefundEntryIds()).toEqual(new Set([over.id]));
    expect(shortfallRecord).toHaveBeenCalledTimes(1);
    // 钱没退满：不发「退款已完成」的通知
    expect(notifier.items).toHaveLength(0);

    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    // shortfall 下一轮不再派发，通知也不补发
    expect(shortfallRecord).toHaveBeenCalledTimes(1);
    expect(notifier.items).toHaveLength(0);
  });

  it("同一 Job 一条分录退满落库、另一条网关失败被挡：这一轮不发，下一轮补退成功后发恰好一条", async () => {
    const { clock, repo, marketplace, payments, notifier } = await setup();
    const paid = await publishPaid(marketplace, payments, "r1");
    // 取消产生 Secured Amount 与 Service Fee 两条分录，同一笔 PaymentIntent
    await marketplace.cancelJob("r1", paid.job.id);

    vi.spyOn(console, "error").mockImplementation(() => {});
    const refundCalls = vi.spyOn(payments, "refund");
    // 第一次照常退，第二次网关失败
    const refundOriginal = FakePaymentGateway.prototype.refund;
    refundCalls
      .mockImplementationOnce((input) => refundOriginal.call(payments, input))
      .mockRejectedValueOnce(new Error("gateway unavailable"));
    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    // 原路径的幂等键就是分录 id
    expect(refundCalls).toHaveBeenCalledTimes(2);
    const firstId = refundCalls.mock.calls[0]?.[0]?.idempotencyKey;
    const secondId = refundCalls.mock.calls[1]?.[0]?.idempotencyKey;
    expect(firstId).toBeDefined();
    expect(secondId).toBeDefined();
    expect(firstId).not.toBe(secondId);
    // 先确认部分被挡：第一条退满落库，第二条没落
    const refunded = await repo.listGatewayRefundEntryIds();
    expect(refunded).toEqual(new Set([firstId]));
    expect(refunded.has(secondId as string)).toBe(false);
    // 有分录本轮被挡：这一轮不发
    expect(notifier.items).toEqual([]);

    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    // 下一轮第二条补退成功：恰好一条
    expect(await repo.listGatewayRefundEntryIds()).toEqual(
      new Set([firstId, secondId]),
    );
    expect(notificationsOf(notifier)).toEqual([
      { userId: "r1", event: { kind: "jobRefunded", jobId: paid.job.id } },
    ]);
  });

  it("同一 Job 一条分录退满落库、另一条退款成功但落记录失败：这一轮不发，下一轮补落记录后发恰好一条", async () => {
    const { clock, repo, marketplace, payments, notifier } = await setup();
    const paid = await publishPaid(marketplace, payments, "r1");
    await marketplace.cancelJob("r1", paid.job.id);

    vi.spyOn(console, "error").mockImplementation(() => {});
    const record = vi.spyOn(repo, "recordGatewayRefund");
    const recordOriginal = InMemoryRepository.prototype.recordGatewayRefund;
    // 第一次照常落库，第二次落记录失败
    record
      .mockImplementationOnce((input) => recordOriginal.call(repo, input))
      .mockRejectedValueOnce(new Error("insert failed"));
    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    expect(record).toHaveBeenCalledTimes(2);
    const firstId = record.mock.calls[0]?.[0]?.ledgerEntryId;
    const secondId = record.mock.calls[1]?.[0]?.ledgerEntryId;
    expect(firstId).toBeDefined();
    expect(secondId).toBeDefined();
    expect(firstId).not.toBe(secondId);
    // 先确认部分被挡：两条都退到了网关，只有第一条落库
    expect(payments.refunds).toHaveLength(2);
    const refunded = await repo.listGatewayRefundEntryIds();
    expect(refunded).toEqual(new Set([firstId]));
    expect(refunded.has(secondId as string)).toBe(false);
    expect(notifier.items).toEqual([]);

    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    // 下一轮同幂等键重放补落第二条：恰好一条
    expect(await repo.listGatewayRefundEntryIds()).toEqual(
      new Set([firstId, secondId]),
    );
    expect(notificationsOf(notifier)).toEqual([
      { userId: "r1", event: { kind: "jobRefunded", jobId: paid.job.id } },
    ]);
  });

  it("同一 Job 原路径分录退满落库、拆分路径分录在 Top-up 上失败且后一条本轮静默跳过（不打 refund deferred）：这一轮不发，下一轮补退成功后发恰好一条", async () => {
    const { clock, repo, marketplace, payments, notifier } = await setup();
    const paid = await publishPaid(marketplace, payments, "r1");
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    // 第一条分录产生在 Top-up 生效之前：走原路径、退首次付款
    const first = await appendRefundEntry(repo, paid.job.id, "r1", 500);
    const topUpY = await applyPaidTopUp(
      repo,
      payments,
      paid.job.id,
      10_000,
      { amount: 1_200, fee: 62 },
      new Date(NOW.getTime() + 60_000),
    );
    // 后两条产生在 Top-up 生效之后：走拆分路径，先退 Y
    const after = new Date(NOW.getTime() + 120_000);
    const second = await appendRefundEntry(repo, paid.job.id, "r1", 500, after);
    const third = await appendRefundEntry(repo, paid.job.id, "r1", 500, after);

    const refundCalls = vi.spyOn(payments, "refund");
    const refundOriginal = FakePaymentGateway.prototype.refund;
    // 第一次（原路径）照常退，第二次（拆分路径在 Y 上）网关失败
    refundCalls
      .mockImplementationOnce((input) => refundOriginal.call(payments, input))
      .mockRejectedValueOnce(new Error("gateway unavailable"));
    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    // 先确认部分被挡：第一条退满落库；第二条失败、第三条属于同一个 Job
    // 本轮因退避静默跳过（#3635：不打 refund deferred），都没落
    const keys = refundCalls.mock.calls.map((call) => call[0]?.idempotencyKey);
    expect(keys).toEqual([first.id, `${second.id}:${topUpY.paymentIntentId}`]);
    expect(error.mock.calls.map((call) => call[0])).toContain(
      `refund dispatch failed for entry ${second.id} (job ${paid.job.id}, paymentIntent ${topUpY.paymentIntentId}): Error`,
    );
    expect(error.mock.calls).toHaveLength(1);
    expect(await repo.listGatewayRefundEntryIds()).toEqual(new Set([first.id]));
    expect(await repo.listGatewayRefundParts([paid.job.id])).toEqual([]);
    expect(notifier.items).toEqual([]);

    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    // 下一轮后两条在 Y 上补退成功（各落一行 parts）：恰好一条
    const parts = await repo.listGatewayRefundParts([paid.job.id]);
    expect(parts.map((part) => part.ledgerEntryId).sort()).toEqual(
      [second.id, third.id].sort(),
    );
    expect(notificationsOf(notifier)).toEqual([
      { userId: "r1", event: { kind: "jobRefunded", jobId: paid.job.id } },
    ]);
  });

  it("拆分路径三笔来源全部退满并落 parts：也发恰好一条 jobRefunded", async () => {
    const { clock, repo, marketplace, payments, notifier } = await setup();
    const paid = await publishPaid(marketplace, payments, "r1");
    // 两笔 applied Top-up 都生效在分录产生（NOW）之前：来源集合固定，
    // 整单退款分录走拆分路径
    await applyPaidTopUp(
      repo,
      payments,
      paid.job.id,
      10_000,
      { amount: 1_200, fee: 62 },
      new Date(NOW.getTime() - 120_000),
    );
    await applyPaidTopUp(
      repo,
      payments,
      paid.job.id,
      11_200,
      { amount: 3_400, fee: 173 },
      new Date(NOW.getTime() - 60_000),
    );
    // 整单退款分录 15_335 = 三笔来源实收合计（10_500 + 1_262 + 3_573），
    // 拆三笔正好退完
    await appendRefundEntry(repo, paid.job.id, "r1", 15_335);

    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    // 先确认确实退满：三笔来源各落一行 parts，没有差额记录
    const parts = await repo.listGatewayRefundParts([paid.job.id]);
    expect(
      parts.map((part) => part.amount).sort((a, b) => a - b),
    ).toEqual([1_262, 3_573, 10_500]);
    expect((await repo.listGatewayRefundOutcomes([paid.job.id])).shortfalls).toEqual([]);
    expect(notificationsOf(notifier)).toEqual([
      { userId: "r1", event: { kind: "jobRefunded", jobId: paid.job.id } },
    ]);
  });

  it("Organization 名下 Job：jobRefunded 发给发布 Member，企业全部 Org Admin 也各收一条（同 kind、同 jobId），orgId 不收（ADR 0007、#3429）", async () => {
    const { clock, repo, marketplace, payments, notifier } = await setup();
    await repo.createUser({ id: "creator", phone: "+64210000010", role: "requester" });
    await repo.createUser({ id: "m1", phone: "+64210000012", role: "requester" });
    await repo.createUser({ id: "a2", phone: "+64210000013", role: "requester" });
    const org = await repo.createOrganizationWithAdmin(
      { name: "Acme Ltd", nzbn: "1234567890123", createdAt: NOW },
      "creator",
    );
    await repo.addOrganizationMember({ orgId: org.id, userId: "m1", role: "member" });
    await repo.addOrganizationMember({ orgId: org.id, userId: "a2", role: "admin" });
    const job = await marketplace.publishJob({
      ...publishInput(org.id),
      publishedBy: "m1",
    });
    const intent = payments.paymentIntents.find(
      (item) => item.jobId === job.id,
    );
    if (intent === undefined) {
      throw new Error(`payment intent for job ${job.id} not found`);
    }
    await payments.succeed(intent.id);
    await appendRefundEntry(repo, job.id, org.id, 10_000);

    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    expect((await repo.listGatewayRefundEntryIds()).size).toBe(1);
    // 整表比对：每人恰好 1 条、事件与发布 Member 的 kind/jobId 一致且只有
    // {kind, jobId}（不带金额字段）；发布 Member 在前、管理员按加入顺序
    // （creator 建企业即管理员、a2 后加），orgId 本身一条不收
    expect(notificationsOf(notifier)).toEqual([
      { userId: "m1", event: { kind: "jobRefunded", jobId: job.id } },
      { userId: "creator", event: { kind: "jobRefunded", jobId: job.id } },
      { userId: "a2", event: { kind: "jobRefunded", jobId: job.id } },
    ]);
  });

  it("企业单发单人本人是管理员：只收一条 jobRefunded，不重复（#3429）", async () => {
    const { clock, repo, marketplace, payments, notifier } = await setup();
    await repo.createUser({ id: "creator", phone: "+64210000010", role: "requester" });
    await repo.createUser({ id: "a2", phone: "+64210000013", role: "requester" });
    const org = await repo.createOrganizationWithAdmin(
      { name: "Acme Ltd", nzbn: "1234567890123", createdAt: NOW },
      "creator",
    );
    await repo.addOrganizationMember({ orgId: org.id, userId: "a2", role: "admin" });
    const job = await marketplace.publishJob({
      ...publishInput(org.id),
      publishedBy: "creator",
    });
    const intent = payments.paymentIntents.find(
      (item) => item.jobId === job.id,
    );
    if (intent === undefined) {
      throw new Error(`payment intent for job ${job.id} not found`);
    }
    await payments.succeed(intent.id);
    await appendRefundEntry(repo, job.id, org.id, 10_000);

    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    // creator 既是发布人又是管理员：收件人完整序列 [发布人, 其他管理员]，
    // creator 恰好 1 条
    expect(notificationsOf(notifier)).toEqual([
      { userId: "creator", event: { kind: "jobRefunded", jobId: job.id } },
      { userId: "a2", event: { kind: "jobRefunded", jobId: job.id } },
    ]);
  });

  it("查收件人抛错：第一轮标失败不发，下一轮重发恰好一条，再推一轮不重发；分录照常退满落库、只记一条日志（不打 userId 与错误文本）", async () => {
    const { clock, repo, marketplace, payments, notifier } = await setup();
    const paid = await publishPaid(marketplace, payments, "r1");
    await marketplace.cancelJob("r1", paid.job.id);
    vi.spyOn(repo, "getOrganization").mockRejectedValueOnce(
      new TypeError("secret detail"),
    );
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    // 第一轮：查收件人抛错，通知标失败，0 条；派发结果不受影响
    clock.advance(3_600_000);
    // 通知侧的失败不影响派发结果：规则照常返回，落库照常写成
    await expect(marketplace.advanceToNow()).resolves.toBeUndefined();
    expect((await repo.listGatewayRefundEntryIds()).size).toBe(2);
    expect(notifier.items).toHaveLength(0);

    // 第二轮：把失败的占位重新占回并重发，恰好一条
    clock.advance(3_600_000);
    await marketplace.advanceToNow();
    expect(notificationsOf(notifier)).toEqual([
      { userId: "r1", event: { kind: "jobRefunded", jobId: paid.job.id } },
    ]);

    // 第三轮：已重发成功，不再重发
    clock.advance(3_600_000);
    await marketplace.advanceToNow();
    expect(notifier.items).toHaveLength(1);

    // 三轮合计只记第一轮那条日志，完整文案恰好一次
    expect(error.mock.calls).toEqual([
      [`notification jobRefunded ${paid.job.id}: TypeError`],
    ]);
  });

  it("publish 抛错：第一轮标失败不发，下一轮重发恰好一条，再推一轮不重发；分录照常退满落库、只记一条日志", async () => {
    const { clock, repo, marketplace, payments, notifier } = await setup();
    const paid = await publishPaid(marketplace, payments, "r1");
    await marketplace.cancelJob("r1", paid.job.id);
    vi.spyOn(notifier, "publish").mockRejectedValueOnce(
      new TypeError("sink down"),
    );
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    // 第一轮：publish 抛错，通知标失败，0 条；派发结果不受影响
    clock.advance(3_600_000);
    await expect(marketplace.advanceToNow()).resolves.toBeUndefined();
    expect((await repo.listGatewayRefundEntryIds()).size).toBe(2);
    expect(notifier.items).toHaveLength(0);

    // 第二轮：重新占回并重发，恰好一条
    clock.advance(3_600_000);
    await marketplace.advanceToNow();
    expect(notificationsOf(notifier)).toEqual([
      { userId: "r1", event: { kind: "jobRefunded", jobId: paid.job.id } },
    ]);

    // 第三轮：不再重发
    clock.advance(3_600_000);
    await marketplace.advanceToNow();
    expect(notifier.items).toHaveLength(1);

    // 三轮合计只记第一轮那条日志，完整文案恰好一次
    expect(error.mock.calls).toEqual([
      [`notification jobRefunded ${paid.job.id}: TypeError`],
    ]);
  });

  it("重发轮次不调网关、不写 ledger、不改变派发结果：重发前后网关调用、账本、已处理集合都不变，也没有 stalled 告警", async () => {
    const { clock, repo, marketplace, payments, notifier } = await setup();
    const paid = await publishPaid(marketplace, payments, "r1");
    await marketplace.cancelJob("r1", paid.job.id);
    vi.spyOn(notifier, "publish").mockRejectedValueOnce(
      new TypeError("sink down"),
    );
    const refund = vi.spyOn(payments, "refund");
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    // 第一轮：publish 抛错，通知标失败；两条分录已退满落库
    clock.advance(3_600_000);
    await marketplace.advanceToNow();
    expect(notifier.items).toHaveLength(0);
    const refundsAfterFirstRound = refund.mock.calls.length;
    const ledgerAfterFirstRound = (await repo.listLedgerEntries()).length;
    const gatewayIdsAfterFirstRound = (
      await repo.listGatewayRefundEntryIds()
    ).size;
    expect(refundsAfterFirstRound).toBe(2);

    // 第二、三轮：只重发通知，不重派退款
    clock.advance(3_600_000);
    await marketplace.advanceToNow();
    clock.advance(3_600_000);
    await marketplace.advanceToNow();
    expect(notificationsOf(notifier)).toEqual([
      { userId: "r1", event: { kind: "jobRefunded", jobId: paid.job.id } },
    ]);
    expect(refund.mock.calls).toHaveLength(refundsAfterFirstRound);
    expect((await repo.listLedgerEntries()).length).toBe(ledgerAfterFirstRound);
    expect((await repo.listGatewayRefundEntryIds()).size).toBe(
      gatewayIdsAfterFirstRound,
    );
    // 三轮只有第一轮 publish 抛错那一条日志：重发不算派发失败，
    // 零推进的重发轮次也不打 stalled 告警
    expect(error.mock.calls).toEqual([
      [`notification jobRefunded ${paid.job.id}: TypeError`],
    ]);
  });

  it("重发上限：limit=1 时两条失败占位分两轮重发，每轮恰好一条", async () => {
    const { clock, marketplace, payments, notifier } = await setup({
      limit: 1,
    });
    const first = await publishPaid(marketplace, payments, "r1");
    const second = await publishPaid(marketplace, payments, "r1");
    await marketplace.cancelJob("r1", first.job.id);
    await marketplace.cancelJob("r1", second.job.id);
    // 四次 publish 抛错：两个 Job 占位后的发送，加上失败占位在第三、
    // 四轮的重发（limit=1 时每轮只派一条分录，两个 Job 先后占位）
    vi.spyOn(notifier, "publish")
      .mockRejectedValueOnce(new TypeError("sink down"))
      .mockRejectedValueOnce(new TypeError("sink down"))
      .mockRejectedValueOnce(new TypeError("sink down"))
      .mockRejectedValueOnce(new TypeError("sink down"));
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    // 前四轮把两条分录×两 Job 派完，两个占位都停在被标失败的状态
    for (let round = 0; round < 4; round++) {
      clock.advance(3_600_000);
      await marketplace.advanceToNow();
    }
    expect(notifier.items).toHaveLength(0);

    // 第五轮：两条失败占位只重发先标失败的那条（上限 1），后一条留到
    // 下一轮——没有上限的话这里就会发出两条
    clock.advance(3_600_000);
    await marketplace.advanceToNow();
    expect(notificationsOf(notifier)).toEqual([
      { userId: "r1", event: { kind: "jobRefunded", jobId: first.job.id } },
    ]);

    // 第六轮：重发剩下那条
    clock.advance(3_600_000);
    await marketplace.advanceToNow();
    expect(notificationsOf(notifier)).toEqual([
      { userId: "r1", event: { kind: "jobRefunded", jobId: first.job.id } },
      { userId: "r1", event: { kind: "jobRefunded", jobId: second.job.id } },
    ]);

    // 再推一轮不重发
    clock.advance(3_600_000);
    await marketplace.advanceToNow();
    expect(notifier.items).toHaveLength(2);

    // 四次失败各记一条日志：前三次是 first（占位后发送与两轮重发），
    // 最后一次是 second（占位后发送）
    expect(error.mock.calls).toEqual([
      [`notification jobRefunded ${first.job.id}: TypeError`],
      [`notification jobRefunded ${first.job.id}: TypeError`],
      [`notification jobRefunded ${first.job.id}: TypeError`],
      [`notification jobRefunded ${second.job.id}: TypeError`],
    ]);
  });

  it("不注入 notifier：派发照常工作，只是不发通知（seed-demo 等调用方不传）", async () => {
    const clock = new FakeClock(NOW);
    const repo = new InMemoryRepository();
    // 默认夹具支付手续费为 0：本用例只关注 notifier 不注入，不关心
    // PAYMENT_FEE 那笔（#2967）。
    await useZeroPaymentFee(repo);
    const payments = new FakePaymentGateway();
    const marketplace = withInstantPayment(createMarketplace({
      clock,
      repo,
      payments,
      notifier: new FakeNotifier(),
      photos: new InMemoryPhotoStore(),
      sms: new FakeSmsSender(),
      dueRules: [refundDispatchRule({ repo, payments })],
    }));
    const paid = await publishPaid(marketplace, payments, "r1");
    await marketplace.cancelJob("r1", paid.job.id);

    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    // 两条分录照常退满落库
    expect((await repo.listGatewayRefundEntryIds()).size).toBe(2);
    expect(payments.refunds).toHaveLength(2);
  });

  it("网关回 pending 的退款：分录照常退满落库、该轮不发 jobRefunded，events 落 platform/pending、at 取网关创建时间（#2945）", async () => {
    const { clock, repo, marketplace, payments, notifier } = await setup();
    const paid = await publishPaid(marketplace, payments, "r1");
    await marketplace.cancelJob("r1", paid.job.id);
    // 两条分录各退一笔：先派发的那笔回 pending，另一笔回 succeeded——
    // 只要有一条没到账，该 Job 本轮就不发
    payments.nextRefundPending();

    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    // 分录照常退满落库：gateway_refunds 两条、金额账本口径不变（对照
    // #2886 的用例，只多出 pending 的差异）
    expect((await repo.listGatewayRefundEntryIds()).size).toBe(2);
    expect(payments.refunds).toHaveLength(2);
    // 该 Job 本轮不发 jobRefunded
    expect(notifier.items).toHaveLength(0);
    // gateway_refund_events 里恰好一行：pending 那笔，origin platform、
    // status pending，at 是网关侧退款创建时间（FAKE_REFUND_CREATED_AT），
    // 不是派发时钟；succeeded 那笔不写事件
    const pendingReference = payments.refunds[0]!.reference;
    const events = await repo.listGatewayRefundEvents();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      refundId: pendingReference,
      origin: "platform",
      status: "pending",
    });
    expect(events[0]!.recordedAt).toEqual(FAKE_REFUND_CREATED_AT);
    expect(events[0]!.updatedAt).toEqual(FAKE_REFUND_CREATED_AT);

    // 随后到达的 refund.updated(succeeded)：事件时间晚于网关创建时间、
    // 早于派发时钟，乱序守卫（updated_at <= at）必须接受它；若 pending
    // 行的 at 取了派发时钟，这条会被当成旧事件丢掉
    const webhookResult = await repo.recordGatewayRefundEvent({
      refundId: pendingReference,
      paymentIntentId: events[0]!.paymentIntentId,
      amount: events[0]!.amount,
      origin: "platform",
      status: "succeeded",
      at: new Date(clock.now().getTime() - 30 * 60_000),
    });
    expect(webhookResult).toEqual({
      previousStatus: "pending",
      status: "succeeded",
    });

    // settle 之后也不补发（通知由 #2947 的 webhook 入口接）：下一轮
    // 分录已处理完，due 为空
    payments.settleRefund(pendingReference);
    clock.advance(3_600_000);
    await marketplace.advanceToNow();
    expect(notifier.items).toHaveLength(0);
  });

  it("拆分路径三笔来源全部退满并落 parts：有一笔回 pending 就不发通知，events 落那笔的 platform/pending（#2945）", async () => {
    const { clock, repo, marketplace, payments, notifier } = await setup();
    const paid = await publishPaid(marketplace, payments, "r1");
    // 两笔 applied Top-up 都生效在分录产生（NOW）之前：来源集合固定，
    // 整单退款分录走拆分路径（同 #2886 的拆分用例）
    await applyPaidTopUp(
      repo,
      payments,
      paid.job.id,
      10_000,
      { amount: 1_200, fee: 62 },
      new Date(NOW.getTime() - 120_000),
    );
    await applyPaidTopUp(
      repo,
      payments,
      paid.job.id,
      11_200,
      { amount: 3_400, fee: 173 },
      new Date(NOW.getTime() - 60_000),
    );
    await appendRefundEntry(repo, paid.job.id, "r1", 15_335);
    // 三笔来源里先派发的那笔回 pending，其余 succeeded——只要有一笔
    // 没到账，该 Job 本轮就不发
    payments.nextRefundPending();

    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    // parts 照常三行落库、没有差额
    const parts = await repo.listGatewayRefundParts([paid.job.id]);
    expect(
      parts.map((part) => part.amount).sort((a, b) => a - b),
    ).toEqual([1_262, 3_573, 10_500]);
    expect(
      (await repo.listGatewayRefundOutcomes([paid.job.id])).shortfalls,
    ).toEqual([]);
    // 该 Job 本轮不发 jobRefunded；events 恰好一行：pending 那笔
    expect(notifier.items).toHaveLength(0);
    const pendingReference = payments.refunds[0]!.reference;
    const events = await repo.listGatewayRefundEvents();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      refundId: pendingReference,
      origin: "platform",
      status: "pending",
    });
  });

  it("幂等键过期后的重放走对账、自家退款是 pending：同样不发通知，记录照常补落、同轮 succeeded 的另一条分录照常退满（#2945）", async () => {
    const { clock, repo, marketplace, payments, notifier } = await setup();
    const paid = await publishPaid(marketplace, payments, "r1");
    await marketplace.cancelJob("r1", paid.job.id);
    // 第一轮：pending 退款发出但落库失败，分录留在待派发（Service Fee
    // 那条被 uncertain 挡住、没调网关）
    payments.nextRefundPending();
    vi.spyOn(repo, "recordGatewayRefund").mockRejectedValueOnce(
      new Error("insert failed"),
    );
    clock.advance(3_600_000);
    await marketplace.advanceToNow();
    expect(payments.refunds).toHaveLength(1);
    expect(await repo.listGatewayRefunds()).toHaveLength(0);
    expect(notifier.items).toHaveLength(0);

    // 幂等键过期；重放直接撞「这笔已全额退款」→ 走 reconcileAlreadyCompleted
    payments.expireIdempotencyKeys();
    payments.failNextRefund(new RefundAlreadyCompletedError());
    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    // 对账一致（succeeded 与 pending 都计入合计）：记录照常补落，第一
    // 条的 reference 是网关那笔 pending 退款号；Service Fee 那条同轮
    // 照常退满落库
    expect((await repo.listGatewayRefundEntryIds()).size).toBe(2);
    const refunds = await repo.listGatewayRefunds();
    expect(refunds).toHaveLength(2);
    expect(refunds.map((refund) => refund.reference)).toContain(
      payments.refunds[0]!.reference,
    );
    // 该 Job 本轮不发 jobRefunded：pending（对账）与 succeeded 混合也不发
    expect(notifier.items).toHaveLength(0);
  });

  it("写 pending 事件失败只记一行日志：不算派发失败、分录照常退满落库（#2945）", async () => {
    const { clock, repo, marketplace, payments, notifier } = await setup();
    const paid = await publishPaid(marketplace, payments, "r1");
    await marketplace.cancelJob("r1", paid.job.id);
    payments.nextRefundPending();
    vi.spyOn(repo, "recordGatewayRefundEvent").mockRejectedValueOnce(
      new Error("event insert failed"),
    );
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    // 分录照常落库、通知不发（pending 不发不受事件写失败影响）
    expect((await repo.listGatewayRefundEntryIds()).size).toBe(2);
    expect(notifier.items).toHaveLength(0);
    // 日志恰好一行，只带分录 id 与退款号，不带金额与错误 message。
    // 旋钮只作用一次：先派发的那条分录拿 pending（refund-0），另一条
    // succeeded 不写事件
    expect(error.mock.calls).toHaveLength(1);
    expect(error.mock.calls[0]![0]).toMatch(
      /^refund pending event record failed for entry .+ \(reference refund-1\): Error$/,
    );
    expect(error.mock.calls[0]![0]).not.toContain("insert failed");
  });

  // #2974：网关同步返回 failed / canceled 的退款不当成已到账——本轮不发
  // jobRefunded，退款记录照常落库，事件按已有的失败处理路径走（core 的
  // recordGatewayRefundEvent：首次转失败告警财务、refund-ledger 读侧
  // 回扣已退口径）
  it.each([{ status: "failed" }, { status: "canceled" }] as const)(
    "网关同步返回 $status 的退款：分录照常退满落库、该轮不发 jobRefunded，events 落 platform/$status、at 取网关创建时间（#2974）",
    async ({ status }) => {
      const { clock, repo, marketplace, payments, notifier } = await setup();
      const paid = await publishPaid(marketplace, payments, "r1");
      await marketplace.cancelJob("r1", paid.job.id);
      // 先派发的那笔（Secured Amount）同步回失败状态，另一笔（Service
      // Fee）照常走真实替身回 succeeded
      vi.spyOn(payments, "refund").mockResolvedValueOnce({
        reference: SYNC_FAILED_REFERENCE,
        status,
        createdAt: FAKE_REFUND_CREATED_AT,
      });
      // 首次转失败的告警行不进测试输出（告警本身由下面的专用用例断言）
      vi.spyOn(console, "error").mockImplementation(() => {});

      clock.advance(3_600_000);
      await marketplace.advanceToNow();

      // 分录照常退满落库：失败那笔的记录也落了（两条退款记录，失败那笔
      // 用的是网关返回的退款号）；Service Fee 那笔真的调了网关（替身只
      // 记到它这一次，金额 500）——整轮没有因为这笔失败而中断
      expect((await repo.listGatewayRefundEntryIds()).size).toBe(2);
      const refunds = await repo.listGatewayRefunds();
      expect(refunds.map((refund) => refund.reference).sort()).toEqual(
        [SYNC_FAILED_REFERENCE, "refund-1"].sort(),
      );
      expect(payments.refunds.map((refund) => refund.amount)).toEqual([500]);
      // 该 Job 本轮不发 jobRefunded（同步失败不算 refunded）
      expect(notifier.items).toHaveLength(0);
      // events 恰好一行：失败那笔，origin platform、status 实际状态、
      // 挂本分录的 PaymentIntent；at 是网关侧退款创建时间
      //（FAKE_REFUND_CREATED_AT），不是派发时钟；succeeded 那笔不写事件
      const events = await repo.listGatewayRefundEvents();
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        refundId: SYNC_FAILED_REFERENCE,
        paymentIntentId: paid.intentId,
        amount: 10_000,
        origin: "platform",
        status,
      });
      expect(events[0]!.recordedAt).toEqual(FAKE_REFUND_CREATED_AT);
      expect(events[0]!.updatedAt).toEqual(FAKE_REFUND_CREATED_AT);
    },
  );

  it("网关同步返回 canceled 且没带创建时间：事件 at 取规则时钟（#2974）", async () => {
    const { clock, repo, marketplace, payments } = await setup();
    const paid = await publishPaid(marketplace, payments, "r1");
    await marketplace.cancelJob("r1", paid.job.id);
    vi.spyOn(payments, "refund").mockResolvedValueOnce({
      reference: SYNC_FAILED_REFERENCE,
      status: "canceled",
    });
    vi.spyOn(console, "error").mockImplementation(() => {});

    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    const events = await repo.listGatewayRefundEvents();
    expect(events).toHaveLength(1);
    expect(events[0]!.status).toBe("canceled");
    expect(events[0]!.recordedAt).toEqual(clock.now());
    expect(events[0]!.updatedAt).toEqual(clock.now());
  });

  it("拆分路径三笔来源里一笔同步返回 failed：parts 照常三行落库、其余来源照常退满、该轮不发 jobRefunded，同轮别的 Job 照常发，events 落 platform/failed（#2974）", async () => {
    const { clock, repo, marketplace, payments, notifier } = await setup();
    const paid = await publishPaid(marketplace, payments, "r1");
    // 两笔 applied Top-up 都生效在分录产生（NOW）之前：来源集合固定，
    // 整单退款分录走拆分路径（同 #2945 的拆分用例）
    await applyPaidTopUp(
      repo,
      payments,
      paid.job.id,
      10_000,
      { amount: 1_200, fee: 62 },
      new Date(NOW.getTime() - 120_000),
    );
    await applyPaidTopUp(
      repo,
      payments,
      paid.job.id,
      11_200,
      { amount: 3_400, fee: 173 },
      new Date(NOW.getTime() - 60_000),
    );
    await appendRefundEntry(repo, paid.job.id, "r1", 15_335);
    // 同轮的另一个 Job（原路径，没有 Top-up）：不受拆分路径那笔失败的
    // 影响，照常退满、照常发通知
    const other = await publishPaid(marketplace, payments, "r2");
    await marketplace.cancelJob("r2", other.job.id);
    // 三笔来源里先派发的那笔（最新 Top-up，3,573）同步回 failed，其余
    // 照常走真实替身回 succeeded
    vi.spyOn(payments, "refund").mockResolvedValueOnce({
      reference: SYNC_FAILED_REFERENCE,
      status: "failed",
      createdAt: FAKE_REFUND_CREATED_AT,
    });
    vi.spyOn(console, "error").mockImplementation(() => {});

    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    // 先断言别的 Job 恰好收到 1 条，再断言失败那单 0 条
    expect(notificationsOf(notifier)).toEqual([
      { userId: "r2", event: { kind: "jobRefunded", jobId: other.job.id } },
    ]);
    // parts 照常三行落库（失败那笔的 part 也落了）、没有差额
    const parts = await repo.listGatewayRefundParts([paid.job.id]);
    expect(
      parts.map((part) => part.amount).sort((a, b) => a - b),
    ).toEqual([1_262, 3_573, 10_500]);
    expect(parts.map((part) => part.reference)).toContain(
      SYNC_FAILED_REFERENCE,
    );
    expect(
      (await repo.listGatewayRefundOutcomes([paid.job.id])).shortfalls,
    ).toEqual([]);
    // events 恰好一行：失败那笔
    const events = await repo.listGatewayRefundEvents();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      refundId: SYNC_FAILED_REFERENCE,
      origin: "platform",
      status: "failed",
    });
  });

  it("同一轮里别的 Job 照常发 jobRefunded：同步 failed 只挡它自己的 Job（#2974）", async () => {
    const { clock, repo, marketplace, payments, notifier } = await setup();
    const first = await publishPaid(marketplace, payments, "r1");
    const second = await publishPaid(marketplace, payments, "r2");
    await marketplace.cancelJob("r1", first.job.id);
    await marketplace.cancelJob("r2", second.job.id);
    // 先派发的第一张 Job 的 Secured Amount 同步回 failed，其余三笔照常
    vi.spyOn(payments, "refund").mockResolvedValueOnce({
      reference: SYNC_FAILED_REFERENCE,
      status: "failed",
      createdAt: FAKE_REFUND_CREATED_AT,
    });
    vi.spyOn(console, "error").mockImplementation(() => {});

    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    // 先断言别的 Job 恰好收到 1 条（否则下面的 0 条可能是整轮没发），
    // 再断言失败那单 0 条
    expect(notificationsOf(notifier)).toEqual([
      { userId: "r2", event: { kind: "jobRefunded", jobId: second.job.id } },
    ]);
    // 失败那单的记录照常落库（两条），事件恰好一条
    expect((await repo.listGatewayRefundEntryIds()).size).toBe(4);
    expect(await repo.listGatewayRefundEvents()).toHaveLength(1);
    expect(await repo.listGatewayRefundEvents()).toMatchObject([
      { refundId: SYNC_FAILED_REFERENCE, status: "failed" },
    ]);
  });

  it("同步 failed 的事件写入抛错只打一行日志：不算派发失败、告警不发、同轮另一 Job 照常发（#2974）", async () => {
    const { clock, repo, marketplace, payments, notifier } = await setup();
    const first = await publishPaid(marketplace, payments, "r1");
    const second = await publishPaid(marketplace, payments, "r2");
    await marketplace.cancelJob("r1", first.job.id);
    await marketplace.cancelJob("r2", second.job.id);
    vi.spyOn(payments, "refund").mockResolvedValueOnce({
      reference: SYNC_FAILED_REFERENCE,
      status: "failed",
      createdAt: FAKE_REFUND_CREATED_AT,
    });
    vi.spyOn(repo, "recordGatewayRefundEvent").mockRejectedValueOnce(
      new Error("event insert failed"),
    );
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    // 别的 Job 照常发（先断言它，再断言失败那单的 0 条）
    expect(notificationsOf(notifier)).toEqual([
      { userId: "r2", event: { kind: "jobRefunded", jobId: second.job.id } },
    ]);
    // 失败那单的分录照常落库、事件落不了
    expect((await repo.listGatewayRefundEntryIds()).size).toBe(4);
    expect(await repo.listGatewayRefundEvents()).toHaveLength(0);
    // 日志恰好一行，只带分录 id 与退款号、错误类型名，不带金额与错误
    // message；告警不发（写入没成功，不算「首次转失败」落库）
    expect(error.mock.calls).toHaveLength(1);
    expect(error.mock.calls[0]![0]).toMatch(
      /^refund failed event record failed for entry .+ \(reference re_sync_failed_1\): Error$/,
    );
    expect(error.mock.calls[0]![0]).not.toContain("insert failed");
    expect(
      error.mock.calls.filter((call) =>
        String(call[0]).startsWith("[ops-alert]"),
      ),
    ).toHaveLength(0);
  });

  it("同步 failed 首次转失败告警财务恰好一次：只带退款号、PaymentIntent 与发起方，不带金额与 userId（#2974）", async () => {
    const { clock, repo, marketplace, payments } = await setup();
    const paid = await publishPaid(marketplace, payments, "r1");
    await marketplace.cancelJob("r1", paid.job.id);
    vi.spyOn(payments, "refund").mockResolvedValueOnce({
      reference: SYNC_FAILED_REFERENCE,
      status: "failed",
      createdAt: FAKE_REFUND_CREATED_AT,
    });
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    // 事件落库成功才告警，恰好一次；字段顺序即 opsAlert 的输出顺序
    expect(error.mock.calls).toHaveLength(1);
    expect(error.mock.calls[0]![0]).toBe(
      `[ops-alert] refund-failed refundId=${SYNC_FAILED_REFERENCE} paymentIntentId=${paid.intentId} origin=platform`,
    );
    // 事件按失败路径落库
    expect(await repo.listGatewayRefundEvents()).toMatchObject([
      { refundId: SYNC_FAILED_REFERENCE, origin: "platform", status: "failed" },
    ]);
  });

  it("同步 failed 的已退口径回扣：落库记录在，但 funding source 的 refunded 不计这笔（#2974）", async () => {
    const { clock, repo, marketplace, payments } = await setup();
    const paid = await publishPaid(marketplace, payments, "r1");
    await marketplace.cancelJob("r1", paid.job.id);
    // Secured Amount（10,000）同步 failed、Service Fee（500）照常
    vi.spyOn(payments, "refund").mockResolvedValueOnce({
      reference: SYNC_FAILED_REFERENCE,
      status: "failed",
      createdAt: FAKE_REFUND_CREATED_AT,
    });
    vi.spyOn(console, "error").mockImplementation(() => {});

    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    // 记录在：同一 PaymentIntent 落了两笔退款记录（10,000 + 500）
    const outcomes = await repo.listGatewayRefundOutcomes([paid.job.id]);
    expect(
      outcomes.refunds
        .filter((refund) => refund.paymentIntentId === paid.intentId)
        .reduce((sum, refund) => sum + refund.amount, 0),
    ).toBe(10_500);
    // 事件口径回扣：failed 且退款号是落库记录的 10,000 不算已退，
    // funding source 的 refunded 只剩 Service Fee 那笔 500（不回扣的话
    // 是 10,500）
    const sources = (await repo.getJobFundingSources([paid.job.id])).get(
      paid.job.id,
    );
    const initial = sources?.find(
      (source) => source.kind === "initial_payment",
    );
    expect(initial).toBeDefined();
    expect(initial!.refunded).toBe(500);
  });

  it("同步 failed 之后 refund.failed webhook 到达：不再回扣、不再告警，下一轮也不自动重新派发（#2974）", async () => {
    const { clock, repo, marketplace, payments, notifier } = await setup();
    const paid = await publishPaid(marketplace, payments, "r1");
    await marketplace.cancelJob("r1", paid.job.id);
    vi.spyOn(payments, "refund").mockResolvedValueOnce({
      reference: SYNC_FAILED_REFERENCE,
      status: "failed",
      createdAt: FAKE_REFUND_CREATED_AT,
    });
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    clock.advance(3_600_000);
    await marketplace.advanceToNow();
    const failed = (await repo.listGatewayRefunds()).find(
      (refund) => refund.reference === SYNC_FAILED_REFERENCE,
    );
    expect(failed?.ledgerEntryId).toBeDefined();

    // Stripe 随后推来同一笔退款的 refund.failed（metadata 带分录 id），
    // 走 webhook 同一个入口
    await recordGatewayRefundEvent(
      { repo },
      {
        refundId: SYNC_FAILED_REFERENCE,
        paymentIntentId: paid.intentId,
        amount: 10_000,
        status: "failed",
        ledgerEntryId: failed!.ledgerEntryId,
        at: new Date(clock.now().getTime() + 60_000),
      },
    );

    // 告警全程恰好一次（派发那次），webhook 重复的 failed 不再告警
    expect(
      error.mock.calls.filter((call) =>
        String(call[0]).startsWith("[ops-alert] refund-failed"),
      ),
    ).toHaveLength(1);
    // 事件仍是同一行，已退口径只回扣一次：refunded 仍是 500
    expect(await repo.listGatewayRefundEvents()).toMatchObject([
      { refundId: SYNC_FAILED_REFERENCE, origin: "platform", status: "failed" },
    ]);
    const initial = (await repo.getJobFundingSources([paid.job.id]))
      .get(paid.job.id)
      ?.find((source) => source.kind === "initial_payment");
    expect(initial!.refunded).toBe(500);

    // 下一轮不自动重新派发：网关不再被调用，也不补发 jobRefunded
    const refundCalls = payments.refunds.length;
    clock.advance(3_600_000);
    await marketplace.advanceToNow();
    expect(payments.refunds).toHaveLength(refundCalls);
    expect((await repo.listGatewayRefunds()).length).toBe(2);
    expect(notifier.items).toHaveLength(0);
  });

  // #3717（#3656 拆 2，方案 A 读侧抵扣）：订单 120.00 / 6.00 / 3.70，
  // 取消前网关外已 succeeded 退了 50.00。造数口径同 #2958 用例
  //（saveJobAwaitingPayment 带三项）：派发的可退余额已扣掉网关外那笔
  //（#2129），写出的差额正好是它——差额被全部吸收时照常发通知，
  // 派发与差额写法都不变
  async function setupPaidWithPaymentFee(
    marketplace: ReturnType<typeof createMarketplace>,
    payments: FakePaymentGateway,
    repo: InMemoryRepository,
  ) {
    const job = await repo.saveJobAwaitingPayment(
      {
        requesterId: "r1",
        title: "Move a fridge",
        description: { text: "Fridge move", lang: "en" },
        price: 12_000,
        timeWindow: {
          start: START,
          end: new Date("2026-12-09T12:00:00.000Z"),
        },
        status: "pendingPayment" as const,
        publishedAt: NOW,
      },
      { price: 12_000, fee: 600, paymentFee: 370 },
    );
    const intent = await payments.createPaymentIntent({
      jobId: job.id,
      amount: 12_970,
    });
    await repo.setJobPaymentIntent(job.id, intent.id);
    await payments.succeed(intent.id);
    await marketplace.confirmJobPayment(job.id, intent.id);
    return { job, intentId: intent.id };
  }

  it("网关外 succeeded 退款吸收全部差额：派发共退 79.70、shortfall 照写 40.30/6.00/3.70，发单方恰好收到一条 jobRefunded（#3717）", async () => {
    const { clock, repo, payments, marketplace, notifier } = await setup();
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { job, intentId } = await setupPaidWithPaymentFee(
      marketplace,
      payments,
      repo,
    );
    // 取消前网关外已退 50.00（Stripe 后台手工退、没登记）
    await repo.recordGatewayRefundEvent({
      refundId: "re_manual_3717",
      paymentIntentId: intentId,
      amount: 5_000,
      origin: "external",
      status: "succeeded",
      at: NOW,
    });
    await marketplace.cancelJob("r1", job.id);

    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    // 派发共退 129.70 − 50.00 = 79.70
    expect(payments.refunds.map((refund) => refund.amount)).toEqual([7_970]);
    // 差额照常写、写法不变：40.30 / 6.00 / 3.70，合计恰好是网关外的 50.00
    const refundEntries = (await repo.listLedgerEntries()).filter(
      (item) => item.jobId === job.id && item.memo.startsWith("Refund "),
    );
    const entryByMemo = (memo: string) =>
      refundEntries.find((item) => item.memo === memo)!;
    expect((await repo.listGatewayRefundOutcomes([job.id])).shortfalls).toEqual(
      [
        {
          ledgerEntryId: entryByMemo("Refund Secured Amount").id,
          jobId: job.id,
          paymentIntentId: intentId,
          entryAmount: 12_000,
          refundedAmount: 7_970,
          shortfall: 4_030,
        },
        {
          ledgerEntryId: entryByMemo("Refund Service Fee").id,
          jobId: job.id,
          paymentIntentId: intentId,
          entryAmount: 600,
          refundedAmount: 0,
          shortfall: 600,
        },
        {
          ledgerEntryId: entryByMemo("Refund Payment Fee").id,
          jobId: job.id,
          paymentIntentId: intentId,
          entryAmount: 370,
          refundedAmount: 0,
          shortfall: 370,
        },
      ],
    );
    // 差额被全部吸收：发单方恰好收到一条 jobRefunded
    expect(notificationsOf(notifier)).toEqual([
      { userId: "r1", event: { kind: "jobRefunded", jobId: job.id } },
    ]);
  });

  it("网关外 succeeded 30.00 加 pending 20.00：差额只被吸收一部分，不发 jobRefunded（#3717）", async () => {
    const { clock, repo, payments, marketplace, notifier } = await setup();
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { job, intentId } = await setupPaidWithPaymentFee(
      marketplace,
      payments,
      repo,
    );
    await repo.recordGatewayRefundEvent({
      refundId: "re_manual_3717_s",
      paymentIntentId: intentId,
      amount: 3_000,
      origin: "external",
      status: "succeeded",
      at: NOW,
    });
    await repo.recordGatewayRefundEvent({
      refundId: "re_manual_3717_p",
      paymentIntentId: intentId,
      amount: 2_000,
      origin: "external",
      status: "pending",
      at: NOW,
    });
    await marketplace.cancelJob("r1", job.id);

    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    // pending 的 20.00 也计入封顶口径（refundedByIntent：非失败的网关外
    // 事件都算已退），派发与差额和上一条用例相同；但能吸收差额的只有
    // succeeded 的 30.00：50.00 > 30.00，不发
    expect(payments.refunds.map((refund) => refund.amount)).toEqual([7_970]);
    expect(
      (await repo.listGatewayRefundOutcomes([job.id])).shortfalls,
    ).toHaveLength(3);
    expect(notifier.items).toEqual([]);
  });

  it("网关外 succeeded 45.00 加 pending 5.00：价格行差额 40.30 单算能吸收，算上可退余额为 0 的 6.00 / 3.70 合计 50.00 就不发（#3717）", async () => {
    const { clock, repo, payments, marketplace, notifier } = await setup();
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { job, intentId } = await setupPaidWithPaymentFee(
      marketplace,
      payments,
      repo,
    );
    await repo.recordGatewayRefundEvent({
      refundId: "re_manual_3717_s45",
      paymentIntentId: intentId,
      amount: 4_500,
      origin: "external",
      status: "succeeded",
      at: NOW,
    });
    await repo.recordGatewayRefundEvent({
      refundId: "re_manual_3717_p5",
      paymentIntentId: intentId,
      amount: 500,
      origin: "external",
      status: "pending",
      at: NOW,
    });
    await marketplace.cancelJob("r1", job.id);

    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    // 可退余额 129.70 − 50.00 = 79.70 全退给价格行；Service Fee 与
    // Payment Fee 两条可退余额为 0，差额整条照写
    expect(payments.refunds.map((refund) => refund.amount)).toEqual([7_970]);
    expect(
      (await repo.listGatewayRefundOutcomes([job.id])).shortfalls.map(
        (record) => record.shortfall,
      ),
    ).toEqual([4_030, 600, 370]);
    // 40.30 + 6.00 + 3.70 = 50.00 > succeeded 的 45.00：不发
    expect(notifier.items).toHaveLength(0);
  });

  // #3717 review：轮末比较的是「本轮差额 + 该 Job 已落库的差额」。
  // publishPaid 实收 105.00，取消前网关外 succeeded 退 50.00，再造一条
  // 80.00 的退款分录：可退余额 55.00，本轮差额 25.00，单算能被 50.00
  // 吸收。已落库的差额直接用 recordGatewayRefundShortfall 写在同一 PI
  // 上（形同早先轮次写下的、分录已派发过的差额），分录 id 不对应
  // 本轮分录，不影响派发
  async function setupRecordedShortfall(recordedShortfall: number) {
    const { clock, repo, payments, marketplace, notifier } = await setup();
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { job, intentId } = await publishPaid(marketplace, payments, "r1");
    await repo.recordGatewayRefundEvent({
      refundId: "re_manual_3717_recorded",
      paymentIntentId: intentId,
      amount: 5_000,
      origin: "external",
      status: "succeeded",
      at: NOW,
    });
    await repo.recordGatewayRefundShortfall({
      ledgerEntryId: randomUUID(),
      jobId: job.id,
      paymentIntentId: intentId,
      entryAmount: recordedShortfall,
      refundedAmount: 0,
      shortfall: recordedShortfall,
    });
    await appendRefundEntry(repo, job.id, "r1", 8_000);
    return { clock, repo, payments, marketplace, notifier, job, intentId };
  }

  it("本轮差额单算能被吸收、加上已落库的差额就超出网关外额度：不发 jobRefunded（#3717）", async () => {
    // 本轮 25.00 + 已落库 25.01 = 50.01 > 50.00
    const { clock, payments, marketplace, notifier } =
      await setupRecordedShortfall(2_501);

    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    expect(payments.refunds.map((refund) => refund.amount)).toEqual([5_500]);
    expect(notifier.items).toEqual([]);
  });

  it("本轮差额加已落库的差额正好等于网关外额度：发单方恰好收到一条 jobRefunded（#3717）", async () => {
    // 本轮 25.00 + 已落库 25.00 = 50.00，正好被吸收
    const { clock, payments, marketplace, notifier, job } =
      await setupRecordedShortfall(2_500);

    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    expect(payments.refunds.map((refund) => refund.amount)).toEqual([5_500]);
    expect(notificationsOf(notifier)).toEqual([
      { userId: "r1", event: { kind: "jobRefunded", jobId: job.id } },
    ]);
  });

  it("已落库差额挂在另一个 PI 上且没被吸收、本轮差额全部被吸收：不发 jobRefunded（#3717）", async () => {
    const { clock, repo, payments, marketplace, notifier } = await setup();
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { job, intentId } = await publishPaid(marketplace, payments, "r1");
    // 原 PI 上网关外 succeeded 退 50.00；80.00 的分录本轮差额 25.00，
    // 全部被吸收
    await repo.recordGatewayRefundEvent({
      refundId: "re_manual_3717_cross_pi",
      paymentIntentId: intentId,
      amount: 5_000,
      origin: "external",
      status: "succeeded",
      at: NOW,
    });
    await appendRefundEntry(repo, job.id, "r1", 8_000);
    // 加价 Top-up 的 PI 在分录之后才生效，不是本轮分录的来源；早先在
    // 它上面落库的 10.00 差额没有网关外退款吸收
    const topUp = await applyPaidTopUp(
      repo,
      payments,
      job.id,
      10_000,
      { amount: 1_000, fee: 50 },
      new Date(NOW.getTime() + 60_000),
    );
    await repo.recordGatewayRefundShortfall({
      ledgerEntryId: randomUUID(),
      jobId: job.id,
      paymentIntentId: topUp.paymentIntentId,
      entryAmount: 1_000,
      refundedAmount: 0,
      shortfall: 1_000,
    });

    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    expect(payments.refunds).toEqual([
      expect.objectContaining({ paymentIntentId: intentId, amount: 5_500 }),
    ]);
    expect(notifier.items).toEqual([]);
  });

  // #3848（#3717 的已知缺口）：派发轮末只认当时已 succeeded 的网关外退款。
  // 取消前那笔网关外退款还是 pending：轮末不算吸收、不发；之后 Stripe 推来
  // 它的 pending → succeeded，由 webhook 入口按同一套吸收判断补发——派发
  // 退出去的金额与写下的差额都不变
  it("网关外退款在派发轮末还是 pending：轮末不发；之后 webhook 推来它的 succeeded 50.00，发单方恰好收到一条 jobRefunded，重放与再跑一轮都不重发（#3848）", async () => {
    const { clock, repo, payments, marketplace, notifier } = await setup();
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { job, intentId } = await setupPaidWithPaymentFee(
      marketplace,
      payments,
      repo,
    );
    // 取消前 Stripe 后台手工退了 50.00：先到的是 pending
    await repo.recordGatewayRefundEvent({
      refundId: "re_manual_3848",
      paymentIntentId: intentId,
      amount: 5_000,
      origin: "external",
      status: "pending",
      at: NOW,
    });
    await marketplace.cancelJob("r1", job.id);

    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    // 派发与差额和 #3717 已 succeeded 的用例完全一样（pending 也计入封顶
    // 口径）：退 79.70，差额 40.30 / 6.00 / 3.70
    expect(payments.refunds.map((refund) => refund.amount)).toEqual([7_970]);
    expect(
      (await repo.listGatewayRefundOutcomes([job.id])).shortfalls.map(
        (record) => record.shortfall,
      ),
    ).toEqual([4_030, 600, 370]);
    // 轮末：pending 的网关外退款不算额度，差额没被吸收，不发
    expect(notifier.items).toEqual([]);

    // Stripe 推来它的 refund.updated（succeeded）：webhook 入口补发一条
    const confirmed = {
      refundId: "re_manual_3848",
      paymentIntentId: intentId,
      amount: 5_000,
      status: "succeeded" as const,
      at: clock.now(),
    };
    await recordGatewayRefundEvent(
      { repo, notify: { repo, notifier } },
      confirmed,
    );
    expect(notificationsOf(notifier)).toEqual([
      { userId: "r1", event: { kind: "jobRefunded", jobId: job.id } },
    ]);

    // 同一事件重放：不重发
    await recordGatewayRefundEvent(
      { repo, notify: { repo, notifier } },
      confirmed,
    );
    expect(notifier.items).toHaveLength(1);

    // 再跑一轮派发：没有新退款，轮末也不重发
    clock.advance(3_600_000);
    await marketplace.advanceToNow();
    expect(payments.refunds).toHaveLength(1);
    expect(notifier.items).toHaveLength(1);
  });

  it("两笔网关外退款在派发轮末都还是 pending：第一笔 succeeded 30.00 时差额 50.00 只被吸收一部分、不发；第二笔 succeeded 20.00 补齐后才发一条（#3848）", async () => {
    const { clock, repo, payments, marketplace, notifier } = await setup();
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { job, intentId } = await setupPaidWithPaymentFee(
      marketplace,
      payments,
      repo,
    );
    for (const [refundId, amount] of [
      ["re_manual_3848_a", 3_000],
      ["re_manual_3848_b", 2_000],
    ] as const) {
      await repo.recordGatewayRefundEvent({
        refundId,
        paymentIntentId: intentId,
        amount,
        origin: "external",
        status: "pending",
        at: NOW,
      });
    }
    await marketplace.cancelJob("r1", job.id);

    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    expect(payments.refunds.map((refund) => refund.amount)).toEqual([7_970]);
    expect(notifier.items).toEqual([]);

    // 第一笔确认 30.00：同一 PI 上三条差额合计 50.00 没吸收完，不发
    await recordGatewayRefundEvent(
      { repo, notify: { repo, notifier } },
      {
        refundId: "re_manual_3848_a",
        paymentIntentId: intentId,
        amount: 3_000,
        status: "succeeded",
        at: clock.now(),
      },
    );
    expect(notifier.items).toEqual([]);

    // 第二笔确认 20.00：差额被吸收完，发一条
    await recordGatewayRefundEvent(
      { repo, notify: { repo, notifier } },
      {
        refundId: "re_manual_3848_b",
        paymentIntentId: intentId,
        amount: 2_000,
        status: "succeeded",
        at: clock.now(),
      },
    );
    expect(notificationsOf(notifier)).toEqual([
      { userId: "r1", event: { kind: "jobRefunded", jobId: job.id } },
    ]);
  });

  // #3963（#3960 拆 2/2）：派发轮末漏发的竞态。开轮时网关外退款还是
  // pending；它的 succeeded 在开轮之后、写差额之前提交——webhook 入口读
  // outcomes 时差额还没写、shortfalls 为空，直接返回；轮末若还按开轮
  // 数据判定「没吸收完」也不发，两边都不发。轮末吸收判断前把涉及的
  // PaymentIntent 的网关外退款事件重读一次，之后恰好发一条
  it("网关外退款的 succeeded 在开轮之后、写差额之前提交：webhook 入口不发，派发轮末重读后发恰好一条，重放与再跑一轮都不重发（#3963）", async () => {
    const { clock, repo, payments, marketplace, notifier } = await setup();
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { job, intentId } = await setupPaidWithPaymentFee(
      marketplace,
      payments,
      repo,
    );
    await repo.recordGatewayRefundEvent({
      refundId: "re_manual_3963",
      paymentIntentId: intentId,
      amount: 5_000,
      origin: "external",
      status: "pending",
      at: NOW,
    });
    await marketplace.cancelJob("r1", job.id);

    // 第一条差额落库之前（调原实现之前）Stripe 推来它的 succeeded：走核心
    // 的 recordGatewayRefundEvent 并带 notify，和 webhook 路由同一个入口
    const confirmed = {
      refundId: "re_manual_3963",
      paymentIntentId: intentId,
      amount: 5_000,
      status: "succeeded" as const,
      at: clock.now(),
    };
    const recordShortfall = repo.recordGatewayRefundShortfall.bind(repo);
    // webhook 入口在那一刻发出了几条：undefined 表示 E 的 succeeded 还没提交
    let sendsWhenConfirmed: number | undefined;
    const recordShortfallSpy = vi
      .spyOn(repo, "recordGatewayRefundShortfall")
      .mockImplementation(async (input) => {
        // 这一轮会写 3 条差额，只在第一条之前写入；结果记下来到 spy 外面
        // 断言——spy 里抛出的断言错误会被 recordShortfall 的兜底吞掉
        if (sendsWhenConfirmed === undefined) {
          await recordGatewayRefundEvent(
            { repo, notify: { repo, notifier } },
            confirmed,
          );
          sendsWhenConfirmed = notifier.items.length;
        }
        return recordShortfall(input);
      });
    // 轮末重读：一轮只查一次，只查涉及的 PaymentIntent
    const reread = vi.spyOn(repo, "listExternalGatewayRefundEvents");

    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    // E 的 succeeded 确实赶在第一条差额落库之前提交，这一轮照常写了 3 条
    // 差额；那时 webhook 入口读不到差额，没发
    expect(sendsWhenConfirmed).toBe(0);
    expect(recordShortfallSpy).toHaveBeenCalledTimes(3);
    // 派发与差额和 #3848 的用例完全一样（封顶口径仍按开轮数据：pending
    // 也计入）：退 79.70，差额 40.30 / 6.00 / 3.70
    expect(payments.refunds.map((refund) => refund.amount)).toEqual([7_970]);
    expect(
      (await repo.listGatewayRefundOutcomes([job.id])).shortfalls.map(
        (record) => record.shortfall,
      ),
    ).toEqual([4_030, 600, 370]);
    // 轮末重读后：恰好一条
    expect(notificationsOf(notifier)).toEqual([
      { userId: "r1", event: { kind: "jobRefunded", jobId: job.id } },
    ]);
    expect(reread.mock.calls.map(([intentIds]) => intentIds)).toEqual([
      [intentId],
    ]);

    // 同一事件重放：不重发
    await recordGatewayRefundEvent(
      { repo, notify: { repo, notifier } },
      confirmed,
    );
    expect(notifier.items).toHaveLength(1);

    // 再跑一轮派发：没有新退款、没有新差额，不重读也不重发
    clock.advance(3_600_000);
    await marketplace.advanceToNow();
    expect(payments.refunds).toHaveLength(1);
    expect(reread).toHaveBeenCalledTimes(1);
    expect(notifier.items).toHaveLength(1);
  });

  // #3979 的造数：只剩 Payment Fee 那条分录待派发、可退余额已经被封顶
  // 压到 0。派发规则限量 2（setup({ limit: 2 })），第一轮把价格行与
  // Service Fee 行退满（落库退款 12 000 + 600）；之后 PI 上记两笔网关外
  // 退款：F（pending 50.00）和 E（succeeded 3.70，未登记）。封顶口径两笔
  // 都计入（#2129），第二轮的可退余额是负的、按 0 派：Payment Fee 行
  //（370）退 0、差额 370。这笔差额只有 E 的额度吸收得了（370 ≤ 370），
  // F 还在 pending 不算——所以只要 E 仍被当成未登记，按它判断就是「已
  // 吸收」；E 被登记掉之后要等 webhook 推来 F 的 succeeded 才吸收
  //（370 ≤ 5 000）。调用方负责把时钟再推进一轮后派发
  async function setupOnlyPaymentFeePending(
    marketplace: ReturnType<typeof createMarketplace>,
    payments: FakePaymentGateway,
    repo: InMemoryRepository,
    clock: FakeClock,
  ) {
    const { job, intentId } = await setupPaidWithPaymentFee(
      marketplace,
      payments,
      repo,
    );
    await marketplace.cancelJob("r1", job.id);
    clock.advance(3_600_000);
    await marketplace.advanceToNow();
    expect(payments.refunds.map((refund) => refund.amount)).toEqual([
      12_000, 600,
    ]);
    for (const event of [
      { refundId: "re_manual_3979_f", amount: 5_000, status: "pending" },
      { refundId: "re_manual_3979_e", amount: 370, status: "succeeded" },
    ] as const) {
      await repo.recordGatewayRefundEvent({
        ...event,
        paymentIntentId: intentId,
        origin: "external",
        at: clock.now(),
      });
    }
    const paymentFeeEntry = (await repo.listLedgerEntries()).find(
      (item) => item.jobId === job.id && item.memo === "Refund Payment Fee",
    );
    if (paymentFeeEntry === undefined) {
      throw new Error(`账本里缺 Payment Fee 退款分录：${job.id}`);
    }
    return { job, intentId, paymentFeeEntry };
  }

  it("财务在轮中把 succeeded 的网关外退款 E 登记到待派发的分录上：轮末现读 reference 后 E 不算额度，F 还在 pending 时不发；之后 webhook 推来 F 的 succeeded 恰好补发一条（#3979）", async () => {
    const { clock, repo, payments, marketplace, notifier } = await setup({
      limit: 2,
    });
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { job, intentId, paymentFeeEntry } =
      await setupOnlyPaymentFeePending(marketplace, payments, repo, clock);
    // 这一轮唯一一条差额落库之前，财务把 E 登记到这条分录上。登记结果
    // 记到 spy 外面断言：spy 里抛出的断言错误会被 recordShortfall 的
    // 兜底吞掉
    const recordShortfall = repo.recordGatewayRefundShortfall.bind(repo);
    let registration: Awaited<ReturnType<InMemoryRepository["registerExternalRefund"]>> | undefined;
    const recordShortfallSpy = vi
      .spyOn(repo, "recordGatewayRefundShortfall")
      .mockImplementation(async (input) => {
        if (registration === undefined) {
          registration = await repo.registerExternalRefund({
            ledgerEntryId: paymentFeeEntry.id,
            jobId: job.id,
            paymentIntentId: intentId,
            amount: 370,
            refundId: "re_manual_3979_e",
            reason: "Stripe 后台手工退的 Payment Fee",
            operatorId: "operator-1",
            at: clock.now(),
          });
        }
        return recordShortfall(input);
      });

    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    // 登记确实赶在差额落库之前成功；第二轮没有新的网关退款，只写了这
    // 一条差额 370
    expect(registration).toEqual({ ok: true });
    expect(recordShortfallSpy).toHaveBeenCalledTimes(1);
    expect(payments.refunds.map((refund) => refund.amount)).toEqual([
      12_000, 600,
    ]);
    const outcomes = await repo.listGatewayRefundOutcomes([job.id]);
    expect(outcomes.shortfalls).toEqual([
      {
        ledgerEntryId: paymentFeeEntry.id,
        jobId: job.id,
        paymentIntentId: intentId,
        entryAmount: 370,
        refundedAmount: 0,
        shortfall: 370,
      },
    ]);
    // E 已经在落库记录里：同一笔钱只算一次，吸收判断不能再把 E 的 370
    // 算进额度。F 还在 pending，差额 370 没被吸收，不发（去掉轮末的
    // reference 现读、还按开轮的 recordedReferences 判断，E 会被算进去，
    // 370 ≤ 370 判成已吸收，这一轮就提前发了）
    expect(
      outcomes.refunds.map((record) => record.reference),
    ).toContain("re_manual_3979_e");
    expect(notifier.items).toEqual([]);

    // 之后 webhook 推来 F 的 succeeded 50.00：吸收 370，补发恰好一条
    const fSucceeded = {
      refundId: "re_manual_3979_f",
      paymentIntentId: intentId,
      amount: 5_000,
      status: "succeeded" as const,
      at: clock.now(),
    };
    await recordGatewayRefundEvent(
      { repo, notify: { repo, notifier } },
      fSucceeded,
    );
    expect(notificationsOf(notifier)).toEqual([
      { userId: "r1", event: { kind: "jobRefunded", jobId: job.id } },
    ]);

    // 同一事件重放、再跑一轮派发：都不重发
    await recordGatewayRefundEvent(
      { repo, notify: { repo, notifier } },
      fSucceeded,
    );
    clock.advance(3_600_000);
    await marketplace.advanceToNow();
    expect(notifier.items).toHaveLength(1);
  });

  // #3979：重读失败即不发。三个读各失败一次：事件读只在轮末读（第一次
  // 就失败），落库退款与拆分开轮各读一次，失败的是轮末那一次
  const rereadFailures: readonly [
    string,
    (repo: InMemoryRepository) => void,
  ][] = [
    [
      "网关外退款事件",
      (repo) => {
        vi.spyOn(repo, "listExternalGatewayRefundEvents").mockRejectedValueOnce(
          new Error("db down"),
        );
      },
    ],
    [
      "落库退款",
      (repo) => {
        const outcomes = repo.listGatewayRefundOutcomes.bind(repo);
        const spy = vi.spyOn(repo, "listGatewayRefundOutcomes");
        spy.mockImplementation(async (jobIds) => {
          if (spy.mock.calls.length === 2) {
            throw new Error("db down");
          }
          return outcomes(jobIds);
        });
      },
    ],
    [
      "退款拆分",
      (repo) => {
        const parts = repo.listGatewayRefundParts.bind(repo);
        const spy = vi.spyOn(repo, "listGatewayRefundParts");
        spy.mockImplementation(async (jobIds) => {
          if (spy.mock.calls.length === 2) {
            throw new Error("db down");
          }
          return parts(jobIds);
        });
      },
    ],
  ];

  it.each(rereadFailures)("轮末重读%s失败即不发：只打一行带 PaymentIntent 的日志，按开轮数据够吸收也不发；之后 webhook 推来 F 的 succeeded 补发一条（#3963，#3979）", async (_name, failRoundEndRead) => {
    const { clock, repo, payments, marketplace, notifier } = await setup({
      limit: 2,
    });
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const { job, intentId, paymentFeeEntry } =
      await setupOnlyPaymentFeePending(marketplace, payments, repo, clock);
    // 开轮数据够吸收：E 开轮时就是 succeeded、没登记，额度 370 ≥ 差额
    // 370。退回开轮数据判断（#3978 之前的写法）这一轮就会发
    expect(
      (await repo.listExternalGatewayRefundEvents([intentId]))
        .map((event) => [event.refundId, event.status] as const)
        .sort(),
    ).toEqual([
      ["re_manual_3979_e", "succeeded"],
      ["re_manual_3979_f", "pending"],
    ]);
    failRoundEndRead(repo);

    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    // 第二轮没有新的网关退款，只写了 Payment Fee 行这一条差额
    expect(payments.refunds.map((refund) => refund.amount)).toEqual([
      12_000, 600,
    ]);
    expect(
      (await repo.listGatewayRefundOutcomes([job.id])).shortfalls,
    ).toEqual([
      {
        ledgerEntryId: paymentFeeEntry.id,
        jobId: job.id,
        paymentIntentId: intentId,
        entryAmount: 370,
        refundedAmount: 0,
        shortfall: 370,
      },
    ]);
    // 读不到就不发
    expect(notifier.items).toEqual([]);
    const rereadFailedLine = `refund shortfall absorption reread failed (paymentIntent ${intentId}): Error`;
    expect(
      error.mock.calls.filter(([line]) => line === rereadFailedLine),
    ).toEqual([[rereadFailedLine]]);

    // 重读只失败这一次：之后 webhook 推来 F 的 succeeded，入口自己读到
    // 它，补发一条（重读失败的轮次不占位、不留下失败占位，不会被下一轮
    // 重复发）
    const fSucceeded = {
      refundId: "re_manual_3979_f",
      paymentIntentId: intentId,
      amount: 5_000,
      status: "succeeded" as const,
      at: clock.now(),
    };
    await recordGatewayRefundEvent(
      { repo, notify: { repo, notifier } },
      fSucceeded,
    );
    expect(notificationsOf(notifier)).toEqual([
      { userId: "r1", event: { kind: "jobRefunded", jobId: job.id } },
    ]);
    await recordGatewayRefundEvent(
      { repo, notify: { repo, notifier } },
      fSucceeded,
    );
    clock.advance(3_600_000);
    await marketplace.advanceToNow();
    expect(notifier.items).toHaveLength(1);
  });

  it("轮末重读：两张 Job 各有差额时三个读一轮各只查一次、jobIds / PaymentIntent 一次带齐，不按 Job 逐个查（#3963，#3979）", async () => {
    const { clock, repo, payments, marketplace, notifier } = await setup();
    vi.spyOn(console, "error").mockImplementation(() => {});
    const jobs: { jobId: string; intentId: string }[] = [];
    for (const refundId of ["re_manual_3963_a", "re_manual_3963_b"]) {
      const { job, intentId } = await setupPaidWithPaymentFee(
        marketplace,
        payments,
        repo,
      );
      await repo.recordGatewayRefundEvent({
        refundId,
        paymentIntentId: intentId,
        amount: 5_000,
        origin: "external",
        status: "pending",
        at: NOW,
      });
      await marketplace.cancelJob("r1", job.id);
      jobs.push({ jobId: job.id, intentId });
    }
    const reread = vi.spyOn(repo, "listExternalGatewayRefundEvents");
    // 落库退款与拆分：开轮各读一次，轮末现读 reference 各再读一次
    const outcomesReads = vi.spyOn(repo, "listGatewayRefundOutcomes");
    const partsReads = vi.spyOn(repo, "listGatewayRefundParts");

    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    expect(payments.refunds.map((refund) => refund.amount)).toEqual([
      7_970, 7_970,
    ]);
    expect(reread).toHaveBeenCalledTimes(1);
    expect(reread.mock.calls[0]?.[0].slice().sort()).toEqual(
      jobs.map((job) => job.intentId).sort(),
    );
    const jobIds = jobs.map((job) => job.jobId).sort();
    expect(
      outcomesReads.mock.calls.map(([ids]) => ids.slice().sort()),
    ).toEqual([jobIds, jobIds]);
    expect(partsReads.mock.calls.map(([ids]) => ids.slice().sort())).toEqual([
      jobIds, jobIds,
    ]);
    // 两笔都还是 pending：都没吸收，两张 Job 都不发
    expect(notifier.items).toEqual([]);
  });

  it("已落库差额挂在另一个 PI 上、本轮那个 PI 没出差额：重读也带上它，两边的差额都被吸收时发恰好一条（#3963）", async () => {
    const { clock, repo, payments, marketplace, notifier } = await setup();
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { job, intentId } = await publishPaid(marketplace, payments, "r1");
    // 两个 PI 上各有一笔网关外 succeeded 退款：原 PI 上的 50.00 吸收本轮
    // 的差额 25.00（80.00 的分录只退得回 55.00），Top-up 的 PI 上的 10.00
    // 吸收早先落在它上面的差额 10.00
    await repo.recordGatewayRefundEvent({
      refundId: "re_manual_3963_cross_pi",
      paymentIntentId: intentId,
      amount: 5_000,
      origin: "external",
      status: "succeeded",
      at: NOW,
    });
    await appendRefundEntry(repo, job.id, "r1", 8_000);
    // 加价 Top-up 的 PI 在分录之后才生效，不是本轮分录的来源：它上面只
    // 有已落库的差额，本轮不会新出差额
    const topUp = await applyPaidTopUp(
      repo,
      payments,
      job.id,
      10_000,
      { amount: 1_000, fee: 50 },
      new Date(NOW.getTime() + 60_000),
    );
    await repo.recordGatewayRefundEvent({
      refundId: "re_manual_3963_topup",
      paymentIntentId: topUp.paymentIntentId,
      amount: 1_000,
      origin: "external",
      status: "succeeded",
      at: NOW,
    });
    await repo.recordGatewayRefundShortfall({
      ledgerEntryId: randomUUID(),
      jobId: job.id,
      paymentIntentId: topUp.paymentIntentId,
      entryAmount: 1_000,
      refundedAmount: 0,
      shortfall: 1_000,
    });
    const reread = vi.spyOn(repo, "listExternalGatewayRefundEvents");

    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    expect(payments.refunds).toEqual([
      expect.objectContaining({ paymentIntentId: intentId, amount: 5_500 }),
    ]);
    expect(notificationsOf(notifier)).toEqual([
      { userId: "r1", event: { kind: "jobRefunded", jobId: job.id } },
    ]);
    // 重读一次带上两个 PI：本轮出差额的原 PI，和只有已落库差额的 Top-up PI
    expect(
      reread.mock.calls.map(([intentIds]) => intentIds.slice().sort()),
    ).toEqual([[intentId, topUp.paymentIntentId].sort()]);
  });
});

// #3633（#3631 拆 1）：Stripe 明确拒绝创建退款（卡错误、参数错误这类
// 不可重试的错误）时只调网关一次——当「网关同步返回 failed」走 #2974
// 已有的落库路径：分录按落库记录跳过，下一轮不再重试、不再刷
// refund dispatch failed；恢复靠 Operator 作废后重派
// #3631 owner 补充：真实 SDK 下 Stripe 错误的 name 是 "Error"，派发失败
// 日志追加网关错误的 type/code/message，message 里的对象 ID 遮蔽
it("可重试的网关错误带 type/code 时，refund dispatch failed 日志追加 type/code/message 且遮蔽对象 ID（#3631）", async () => {
  const { clock, repo, marketplace, payments } = await setup();
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  const { job, intentId } = await publishPaid(marketplace, payments, "r1");
  const entry = await appendRefundEntry(repo, job.id, "r1", 4_000);
  const stripeLike = Object.assign(
    new Error("Request req_AbCdEf123456 for pi_3NabcDEF123456 failed"),
    { type: "StripeAPIError", code: "lock_timeout" },
  );
  vi.spyOn(payments, "refund").mockRejectedValueOnce(stripeLike);

  clock.advance(3_600_000);
  await marketplace.advanceToNow();

  expect(error).toHaveBeenCalledWith(
    `refund dispatch failed for entry ${entry.id} (job ${job.id}, paymentIntent ${intentId}): Error type=StripeAPIError code=lock_timeout message="Request req_*** for pi_*** failed"`,
  );
  // 可重试：没有落失败
  expect(await repo.listGatewayRefundEvents()).toEqual([]);
});

describe("refundDispatchRule 遇 RefundRejectedError：只调网关一次即转失败（#3633）", () => {
  it("原路径：网关抛 RefundRejectedError 时本轮只调网关 1 次，落一条 gateway 行和 platform/failed 事件、打 refund-failed 告警，不发 jobRefunded；再推进两轮不再调网关、不再刷 refund dispatch failed", async () => {
    const { clock, repo, marketplace, payments, notifier } = await setup();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const refundCalls = vi.spyOn(payments, "refund");
    const { job, intentId } = await publishPaid(marketplace, payments, "r1");
    const entry = await appendRefundEntry(repo, job.id, "r1", 4_000);
    payments.rejectRefundsFor(
      intentId,
      new RefundRejectedError("card_declined"),
    );

    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    // 本轮只调网关 1 次（被拒不重试）；钱确定没退出去
    expect(refundCalls).toHaveBeenCalledTimes(1);
    expect(payments.refundRejectionAttempts.get(intentId)).toBe(1);
    expect(payments.refunds).toHaveLength(0);
    // 该 Job 本轮不发 jobRefunded（被拒不算 refunded）
    expect(notifier.items).toHaveLength(0);
    // 落一条 gateway 行：合成退款号（Stripe 后台查不到），createdAt 取
    // 派发时钟——满 24 小时作废的判断才对得上派发时钟
    const records = await repo.listGatewayRefunds();
    expect(records).toHaveLength(1);
    const reference = records[0]!.reference;
    expect(reference).toMatch(/^rejected_/);
    expect(records[0]).toMatchObject({
      ledgerEntryId: entry.id,
      jobId: job.id,
      paymentIntentId: intentId,
      amount: 4_000,
      createdAt: clock.now(),
    });
    // platform/failed 事件恰好一条，at 同步取落库时钟
    expect(await repo.listGatewayRefundEvents()).toMatchObject([
      {
        refundId: reference,
        paymentIntentId: intentId,
        amount: 4_000,
        origin: "platform",
        status: "failed",
      },
    ]);
    // 首次转失败告警恰好一次，完整固定文案（字段顺序即 opsAlert 的输出
    // 顺序）；没有别的派发失败日志
    const alerts = error.mock.calls.filter(([message]) =>
      String(message).startsWith("[ops-alert] refund-failed"),
    );
    expect(alerts).toHaveLength(1);
    expect(alerts[0]![0]).toBe(
      `[ops-alert] refund-failed refundId=${reference} paymentIntentId=${intentId} origin=platform`,
    );
    expect(
      error.mock.calls.filter(([message]) =>
        String(message).includes("refund dispatch failed"),
      ),
    ).toEqual([]);
    // 被拒写一行带 Stripe 错误码的日志（#3631 owner 补充）
    expect(error).toHaveBeenCalledWith(
      `refund rejected by gateway for entry ${entry.id} (job ${job.id}, paymentIntent ${intentId}): RefundRejectedError type=- code=card_declined message="refund: gateway rejected creating the refund"`,
    );

    // 再推进两轮：分录按落库记录跳过，网关调用次数仍是 1，
    // refund dispatch failed 日志不再出现、告警也不再增加
    clock.advance(3_600_000);
    await marketplace.advanceToNow();
    clock.advance(3_600_000);
    await marketplace.advanceToNow();
    expect(refundCalls).toHaveBeenCalledTimes(1);
    expect(payments.refundRejectionAttempts.get(intentId)).toBe(1);
    expect(
      error.mock.calls.filter(([message]) =>
        String(message).includes("refund dispatch failed"),
      ),
    ).toEqual([]);
    expect(
      error.mock.calls.filter(([message]) =>
        String(message).startsWith("[ops-alert] refund-failed"),
      ),
    ).toHaveLength(1);
  });

  it("拆分路径：分录整条落在被拒的一笔来源上时本轮只调网关 1 次，part 行照落、事件与告警同原路径，不发 jobRefunded；再推进两轮不再调网关", async () => {
    const { clock, repo, marketplace, payments, notifier } = await setup();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const refundCalls = vi.spyOn(payments, "refund");
    const paid = await publishPaid(marketplace, payments, "r1");
    // 一笔生效的 Top-up（可退 1,262）：分录产生（NOW）时来源集合固定，
    // 走拆分路径，来源顺序是 Top-up 在前
    const topUp = await applyPaidTopUp(
      repo,
      payments,
      paid.job.id,
      10_000,
      { amount: 1_200, fee: 62 },
      new Date(NOW.getTime() - 60_000),
    );
    // 金额不超过 Top-up 来源的可退余额：整条分录只落到被拒的这笔来源上
    const entry = await appendRefundEntry(repo, paid.job.id, "r1", 500);
    payments.rejectRefundsFor(
      topUp.paymentIntentId,
      new RefundRejectedError("card_declined"),
    );

    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    // 本轮只调网关 1 次：分录金额整条落在被拒的这笔来源上（remaining
    // 归零），本轮不再试别的来源，被拒也不重试
    expect(refundCalls).toHaveBeenCalledTimes(1);
    expect(payments.refundRejectionAttempts.get(topUp.paymentIntentId)).toBe(
      1,
    );
    expect(notifier.items).toHaveLength(0);
    // part 行照落（拆分路径只写 parts、不写 gateway_refunds）
    const parts = await repo.listGatewayRefundParts([paid.job.id]);
    expect(parts).toHaveLength(1);
    expect(parts[0]).toMatchObject({
      ledgerEntryId: entry.id,
      paymentIntentId: topUp.paymentIntentId,
      amount: 500,
    });
    expect(parts[0]!.reference).toMatch(/^rejected_/);
    const reference = parts[0]!.reference;
    expect(await repo.listGatewayRefundEvents()).toMatchObject([
      {
        refundId: reference,
        paymentIntentId: topUp.paymentIntentId,
        amount: 500,
        origin: "platform",
        status: "failed",
      },
    ]);
    const alerts = error.mock.calls.filter(([message]) =>
      String(message).startsWith("[ops-alert] refund-failed"),
    );
    expect(alerts).toHaveLength(1);
    expect(alerts[0]![0]).toBe(
      `[ops-alert] refund-failed refundId=${reference} paymentIntentId=${topUp.paymentIntentId} origin=platform`,
    );
    expect(
      error.mock.calls.filter(([message]) =>
        String(message).includes("refund dispatch failed"),
      ),
    ).toEqual([]);

    // 再推进两轮：不再调网关、不再告警、也不刷 refund dispatch failed
    clock.advance(3_600_000);
    await marketplace.advanceToNow();
    clock.advance(3_600_000);
    await marketplace.advanceToNow();
    expect(refundCalls).toHaveBeenCalledTimes(1);
    expect(
      error.mock.calls.filter(([message]) =>
        String(message).includes("refund dispatch failed"),
      ),
    ).toEqual([]);
    expect(
      error.mock.calls.filter(([message]) =>
        String(message).startsWith("[ops-alert] refund-failed"),
      ),
    ).toHaveLength(1);
  });

  it("同一 PaymentIntent 上排在被拒分录后面的分录不被误标失败、也不重复退款：被拒分录落 platform/failed，后面那笔照常退款且 events 只有一行；下一轮不重试", async () => {
    const { clock, repo, marketplace, payments, notifier } = await setup();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const refundCalls = vi.spyOn(payments, "refund");
    const paid = await publishPaid(marketplace, payments, "r1");
    await marketplace.cancelJob("r1", paid.job.id);
    // 先派发的那笔（Secured Amount）被拒，同一 PaymentIntent 排在后面的
    // Service Fee 照常走真实替身退款
    refundCalls.mockRejectedValueOnce(
      new RefundRejectedError("card_declined"),
    );

    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    // 钱确定没退出去、不算 uncertain：后面的分录照常调网关退款恰好一次
    expect(refundCalls).toHaveBeenCalledTimes(2);
    // 不重复退款：真实退出去的只有 Service Fee 那笔 500
    expect(payments.refunds.map((refund) => refund.amount)).toEqual([500]);
    // 后面的分录不被误标失败：events 只有一行（被拒那笔），succeeded 的
    // Service Fee 不写事件
    const records = await repo.listGatewayRefunds();
    expect(records).toHaveLength(2);
    const rejected = records.find((record) =>
      record.reference.startsWith("rejected_"),
    );
    expect(rejected).toMatchObject({
      amount: 10_000,
      paymentIntentId: paid.intentId,
    });
    const events = await repo.listGatewayRefundEvents();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      refundId: rejected!.reference,
      paymentIntentId: paid.intentId,
      amount: 10_000,
      origin: "platform",
      status: "failed",
    });
    // 该 Job 本轮不发 jobRefunded
    expect(notificationsOf(notifier)).toEqual([]);

    // 下一轮：两条分录都按落库记录跳过，不重试也不重复退款
    clock.advance(3_600_000);
    await marketplace.advanceToNow();
    expect(refundCalls).toHaveBeenCalledTimes(2);
    expect(payments.refunds).toHaveLength(1);
    expect(
      error.mock.calls.filter(([message]) =>
        String(message).includes("refund dispatch failed"),
      ),
    ).toEqual([]);
  });

  it("被拒分录作废后（时钟推过 24 小时）重新进入待派发，重新派发成功后显示已退", async () => {
    const { clock, repo, marketplace, payments } = await setup();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const refundCalls = vi.spyOn(payments, "refund");
    const { job, intentId } = await publishPaid(marketplace, payments, "r1");
    const entry = await appendRefundEntry(repo, job.id, "r1", 4_000);
    payments.rejectRefundsFor(intentId, new RefundRejectedError("card_declined"));

    // 第一轮：被拒，合成 failed 落库（事件跟着落，作废的前提成立）
    clock.advance(3_600_000);
    const issuedAt = clock.now();
    await marketplace.advanceToNow();
    const [rejectedRecord] = await repo.listGatewayRefunds();
    expect(rejectedRecord).toMatchObject({
      ledgerEntryId: entry.id,
      amount: 4_000,
      createdAt: issuedAt,
    });
    const rejectedReference = rejectedRecord!.reference;
    expect(rejectedReference).toMatch(/^rejected_/);

    // 作废之前：被拒分录不重发
    clock.advance(3_600_000);
    await marketplace.advanceToNow();
    expect(refundCalls).toHaveBeenCalledTimes(1);

    // 满 24 小时作废；Stripe 的幂等键此时已过期
    clock.set(new Date(issuedAt.getTime() + 24 * 3_600_000));
    await marketplace.voidGatewayRefund({
      jobId: job.id,
      ledgerEntryId: entry.id,
      refundId: rejectedReference,
      reason: "Refund rejected by Stripe",
      operatorId: "op-finance",
    });
    payments.expireIdempotencyKeys();
    // 拒绝是确定性的：假设 Operator 已把原因处理掉（如换卡成功），清掉
    // 旋钮后重派才会走通
    payments.clearRefundRejections();

    clock.advance(3_600_000);
    const reissuedAt = clock.now();
    await marketplace.advanceToNow();

    expect(refundCalls).toHaveBeenCalledTimes(2);
    // 作废一次后重派：幂等键带 :v1 后缀（REF-039）
    expect(refundCalls.mock.calls[1]?.[0]).toMatchObject({
      paymentIntentId: intentId,
      amount: 4_000,
      idempotencyKey: `${entry.id}:v1`,
    });
    // 落的新行替换掉已作废的旧行，退款号不再是合成号
    const records = await repo.listGatewayRefunds();
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      ledgerEntryId: entry.id,
      amount: 4_000,
      createdAt: reissuedAt,
    });
    expect(records[0]!.reference).not.toBe(rejectedReference);
    expect(records[0]!.reference).not.toMatch(/^rejected_/);
    // 显示已退：被拒那笔按 failed 事件回扣、作废行不计，refunded 只是
    // 重派成功的这一笔
    const sources = (await repo.getJobFundingSources([job.id])).get(job.id)!;
    expect(sources).toHaveLength(1);
    expect(sources[0]).toMatchObject({
      paymentIntentId: intentId,
      refunded: 4_000,
    });
    // 派发不应告警（作废前的告警在第一轮已打过）
    expect(
      error.mock.calls.filter(
        ([message]) =>
          String(message).includes("refund dispatch failed") ||
          String(message).startsWith("[ops-alert] refund-failed"),
      ),
    ).toHaveLength(1);
  });
});

// #3635（拆 1）：可重试的网关失败按指数退避重试、超限核对后转失败。
// 第 k 次失败之后等 min(10 秒 × 2^(k−1), 1 小时)再调网关。间隔在这里
// 写死（RETRY_INTERVALS_MS[k − 1] 是第 k 次失败后的间隔），不从实现
// 导出的常量算——常量改了这些用例要跟着红。第 15 次失败之后不再重试，
// 所以一共 14 个间隔；从第 10 个起封顶 1 小时
const RETRY_INTERVALS_MS = [
  10_000, 20_000, 40_000, 80_000, 160_000, 320_000, 640_000, 1_280_000,
  2_560_000, 3_600_000, 3_600_000, 3_600_000, 3_600_000, 3_600_000,
];

describe("refundDispatchRule 遇可重试的网关失败：指数退避重试、超限核对后转失败（#3635）", () => {
  type RefundPath = "original" | "split";
  /** 两条派发路径各跑一遍：原路径（整条退在首次付款上）、拆分路径（整条落在 Top-up 上） */
  const refundPaths: [string, RefundPath][] = [
    ["原路径", "original"],
    ["拆分路径", "split"],
  ];
  /** 各用例第一轮派发的时刻（毫秒时间戳），退避从这里起算 */
  const FIRST_ROUND_AT = NOW.getTime() + 3_600_000;
  const HOUR_MS = 3_600_000;

  /** console.error 里以 [ops-alert] refund-failed 开头的告警行，整行、按顺序 */
  const refundFailedAlerts = (error: ReturnType<typeof spyConsoleError>) =>
    error.mock.calls
      .map(([message]) => String(message))
      .filter((line) => line.startsWith("[ops-alert] refund-failed"));

  /** 网关持续抛的可重试错误，和它在退避记录、失败日志里应有的样子 */
  interface GatewayFailure {
    error: Error;
    /** 退避记录 lastErrorKind 的预期值 */
    errorKind: string;
    /** 失败日志那一行里、错误类型名后面的网关错误明细，没有就是空串 */
    failedDetail: string;
    /**
     * 这种失败之后要不要换幂等键（#3776）：只有平台余额不足换，每次失败
     * 后换键计数 +1；别的可重试失败沿用原来的键
     */
    switchesKey: boolean;
    /** 第一轮除失败日志之外多打的退款日志行（按打出顺序，都排在失败日志之前） */
    firstRoundExtraLines: (ids: {
      entryId: string;
      jobId: string;
      paymentIntentId: string;
    }) => string[];
  }
  /** 普通错误：既不是拒绝，也不是「已全额退款」的重放 */
  const gatewayTimeout: GatewayFailure = {
    error: new Error("gateway timeout"),
    errorKind: "Error",
    failedDetail: "",
    switchesKey: false,
    firstRoundExtraLines: () => [],
  };
  /**
   * 平台余额不足（#3776）：适配器把它归成 RefundBalanceInsufficientError。
   * 退避记录的类别按错误码记；第一次遇到打一行告警，排在那一轮的失败
   * 日志之前。文案在这里写死，不从实现抄
   */
  const balanceInsufficient: GatewayFailure = {
    error: new RefundBalanceInsufficientError("balance_insufficient"),
    errorKind: "balance_insufficient",
    switchesKey: true,
    failedDetail:
      ' type=- code=balance_insufficient message="refund: platform balance is insufficient"',
    firstRoundExtraLines: ({ entryId, jobId, paymentIntentId }) => [
      `[ops-alert] refund-balance-insufficient ledgerEntryId=${entryId} jobId=${jobId} paymentIntentId=${paymentIntentId}`,
    ],
  };

  /**
   * 一条待派发的分录（500），网关对它要退的那笔 PaymentIntent 持续抛
   * 给定的可重试错误（默认是普通 Error：既不是拒绝，也不是「已全额
   * 退款」的重放）。
   * original：Job 没有 Top-up，整条退在首次付款上；split：先让一笔
   * Top-up 生效，分录整条落在 Top-up 上
   */
  async function failingRefund(
    path: RefundPath,
    failure: GatewayFailure = gatewayTimeout,
  ) {
    const ctx = await setup();
    const paid = await publishPaid(ctx.marketplace, ctx.payments, "r1");
    const intentId =
      path === "split"
        ? (
            await applyPaidTopUp(
              ctx.repo,
              ctx.payments,
              paid.job.id,
              10_000,
              { amount: 1_200, fee: 62 },
              // Top-up 在分录产生（NOW）之前生效：分录走拆分路径
              new Date(NOW.getTime() - 60_000),
            )
          ).paymentIntentId
        : paid.intentId;
    const entry = await appendRefundEntry(ctx.repo, paid.job.id, "r1", 500);
    ctx.payments.rejectRefundsFor(intentId, failure.error);
    const error = spyConsoleError();
    const refundCalls = vi.spyOn(ctx.payments, "refund");
    /** 每次真正调网关失败打的那一行：三个 id、错误类型与网关错误明细 */
    const failedLine = `refund dispatch failed for entry ${entry.id} (job ${paid.job.id}, paymentIntent ${intentId}): ${failure.error.name}${failure.failedDetail}`;
    return {
      ...ctx,
      job: paid.job,
      entry,
      intentId,
      error,
      failedLine,
      /** 退避记录里 lastErrorKind 的预期值 */
      errorKind: failure.errorKind,
      /** 第 n 次失败后退避记录里的换键计数：余额不足每失败一次 +1，别的失败不动 */
      balanceRetryNAfter: (attempt: number) =>
        failure.switchesKey ? attempt : 0,
      /**
       * 这条分录的幂等键（不含作废后缀、换键后缀）：原路径只带分录 id；
       * 拆分路径每个来源各退一笔，键带上这个来源的 PI
       */
      baseKey: path === "original" ? entry.id : `${entry.id}:${intentId}`,
      /** 调网关用过的幂等键，按调用顺序 */
      keys: () => refundCalls.mock.calls.map(([input]) => input.idempotencyKey),
      /** 第一轮除失败日志之外多打的退款日志行 */
      extraLines: failure.firstRoundExtraLines({
        entryId: entry.id,
        jobId: paid.job.id,
        paymentIntentId: intentId,
      }),
      /** 把时钟拨到指定时刻再推进一轮 */
      runAt: async (at: number) => {
        ctx.clock.set(new Date(at));
        await ctx.marketplace.advanceToNow();
      },
      /** 这条分录调网关的次数 */
      entryCallCount: () =>
        refundCalls.mock.calls.filter(
          ([input]) => input.ledgerEntryId === entry.id,
        ).length,
      /** 调网关时的入参，按调用顺序 */
      gatewayCalls: () => refundCalls.mock.calls.map(([input]) => input),
      /** 上面那一行失败日志打了几次 */
      failureCount: () =>
        error.mock.calls.filter(
          ([message]) => String(message) === failedLine,
        ).length,
      /**
       * 这条分录已落库的退款记录，每条是 [分录, PI, 金额, 退款号]（拆分路径
       * 只写 parts）
       */
      persisted: async (): Promise<[string, string, number, string][]> =>
        path === "split"
          ? (await ctx.repo.listGatewayRefundParts([paid.job.id])).map(
              (part) => [
                part.ledgerEntryId,
                part.paymentIntentId,
                part.amount,
                part.reference,
              ],
            )
          : (await ctx.repo.listGatewayRefunds()).map((record) => [
              record.ledgerEntryId,
              record.paymentIntentId,
              record.amount,
              record.reference,
            ]),
      /** 这条分录的退避记录 */
      attempt: () => ctx.repo.getRefundDispatchAttempt(entry.id),
    };
  }
  type RefundProbe = Awaited<ReturnType<typeof failingRefund>>;

  /**
   * 第一轮：调网关 1 次、失败；记 1 次退避、10 秒后再试；整轮只打一行
   * 失败日志
   */
  async function failFirst(probe: RefundProbe) {
    await probe.runAt(FIRST_ROUND_AT);
    expect(probe.entryCallCount()).toBe(1);
    expect(probe.payments.refundRejectionAttempts.get(probe.intentId)).toBe(1);
    expect(await probe.attempt()).toEqual({
      attempts: 1,
      nextAttemptAt: new Date(FIRST_ROUND_AT + 10_000),
      lastErrorKind: probe.errorKind,
      balanceRetryN: probe.balanceRetryNAfter(1),
    });
    // 多出的行（余额不足的首次告警）在记退避时打，早于抛给兜底的失败日志
    expect(refundLogLines(probe.error)).toEqual([
      ...probe.extraLines,
      probe.failedLine,
    ]);
  }

  /**
   * 第 attempt 次失败（发生在 failedAt）之后、到点前 1 毫秒推进一轮：
   * 不调网关、不打任何退款日志（别的规则打的与退款无关的行不算）；退避
   * 记录原样——次数不变，下次时间 = failedAt + interval
   */
  async function expectHeld(
    probe: RefundProbe,
    attempt: number,
    failedAt: number,
    interval: number,
  ) {
    const calls = probe.entryCallCount();
    const logs = refundLogLines(probe.error);
    await probe.runAt(failedAt + interval - 1);
    expect(probe.entryCallCount()).toBe(calls);
    expect(refundLogLines(probe.error)).toEqual(logs);
    expect(await probe.attempt()).toEqual({
      attempts: attempt,
      nextAttemptAt: new Date(failedAt + interval),
      lastErrorKind: probe.errorKind,
      balanceRetryN: probe.balanceRetryNAfter(attempt),
    });
  }

  /**
   * 第 attempt 次失败（发生在 failedAt）之后的一轮：先看到点前不调网关
   * （expectHeld），再到点（failedAt + 这一次的间隔）重试、又失败。断言
   * 恰好多调一次网关、多打一行失败日志，退避记录次数 +1、下次时间 =
   * 这一轮 + 再下一个间隔。返回这一次失败的时刻。只用到第 14 次失败
   * （第 15 次的处理由各用例自己断言）
   */
  async function retryAndFail(
    probe: RefundProbe,
    attempt: number,
    failedAt: number,
  ) {
    const interval = RETRY_INTERVALS_MS[attempt - 1]!;
    await expectHeld(probe, attempt, failedAt, interval);
    const retriedAt = failedAt + interval;
    await probe.runAt(retriedAt);
    expect(probe.entryCallCount()).toBe(attempt + 1);
    expect(probe.payments.refundRejectionAttempts.get(probe.intentId)).toBe(
      attempt + 1,
    );
    expect(await probe.attempt()).toEqual({
      attempts: attempt + 1,
      nextAttemptAt: new Date(retriedAt + RETRY_INTERVALS_MS[attempt]!),
      lastErrorKind: probe.errorKind,
      balanceRetryN: probe.balanceRetryNAfter(attempt + 1),
    });
    expect(probe.failureCount()).toBe(attempt + 1);
    expect(refundLogLines(probe.error)).toHaveLength(
      attempt + 1 + probe.extraLines.length,
    );
    return retriedAt;
  }

  /** 从第 1 次失败连着重试到第 14 次，返回第 14 次失败的时刻 */
  async function failToFourteenth(probe: RefundProbe) {
    await failFirst(probe);
    let failedAt = FIRST_ROUND_AT;
    for (let attempt = 1; attempt <= 13; attempt += 1) {
      failedAt = await retryAndFail(probe, attempt, failedAt);
    }
    expect(probe.entryCallCount()).toBe(14);
    return failedAt;
  }

  /**
   * 第 15 次失败：第 14 次（发生在 fourteenthAt）之后到点重试、又失败。
   * 到点前那一轮同样不调网关、不打日志。返回第 15 次失败的时刻
   */
  async function failFifteenth(probe: RefundProbe, fourteenthAt: number) {
    await expectHeld(probe, 14, fourteenthAt, HOUR_MS);
    const fifteenthAt = fourteenthAt + HOUR_MS;
    await probe.runAt(fifteenthAt);
    // 15 次失败、15 行失败日志
    expect(probe.entryCallCount()).toBe(15);
    expect(probe.payments.refundRejectionAttempts.get(probe.intentId)).toBe(15);
    expect(probe.failureCount()).toBe(15);
    return fifteenthAt;
  }

  /**
   * 四个已付款的 Job，各有一条待派发分录（a 有两条），账本插入顺序
   * a1、b1、a2、c1、d1 即待派发顺序；网关对 a 的 PaymentIntent 持续抛
   * 可重试的错误
   */
  async function fourJobs(limit: number) {
    const ctx = await setup({ limit });
    const a = await publishPaid(ctx.marketplace, ctx.payments, "r1");
    const b = await publishPaid(ctx.marketplace, ctx.payments, "r2");
    const c = await publishPaid(ctx.marketplace, ctx.payments, "r3");
    const d = await publishPaid(ctx.marketplace, ctx.payments, "r4");
    const a1 = await appendRefundEntry(ctx.repo, a.job.id, "r1", 4_000);
    const b1 = await appendRefundEntry(ctx.repo, b.job.id, "r2", 500);
    const a2 = await appendRefundEntry(ctx.repo, a.job.id, "r1", 500);
    const c1 = await appendRefundEntry(ctx.repo, c.job.id, "r3", 500);
    const d1 = await appendRefundEntry(ctx.repo, d.job.id, "r4", 500);
    ctx.payments.rejectRefundsFor(a.intentId, new Error("gateway timeout"));
    const error = spyConsoleError();
    const refundCalls = vi.spyOn(ctx.payments, "refund");
    return {
      ...ctx,
      a,
      b,
      c,
      d,
      a1,
      b1,
      a2,
      c1,
      d1,
      error,
      a1FailedLine: `refund dispatch failed for entry ${a1.id} (job ${a.job.id}, paymentIntent ${a.intentId}): Error`,
      /** 调过网关的分录，按调用顺序 */
      calledEntries: () =>
        refundCalls.mock.calls.map(([input]) => input.ledgerEntryId),
      /** 以 prefix 开头的日志行数 */
      lineCount: (prefix: string) =>
        error.mock.calls.filter(([message]) =>
          String(message).startsWith(prefix),
        ).length,
      runAt: async (at: number) => {
        ctx.clock.set(new Date(at));
        await ctx.marketplace.advanceToNow();
      },
    };
  }

  it.each(refundPaths)(
    "%s：第 1 次失败后记退避（attempts=1、下次 = now+10s）；到点前推进不调网关、不打日志；到点重试又失败，间隔依次 10s、20s、40s…，第 10 次失败起封顶 1 小时",
    async (_, path) => {
      const probe = await failingRefund(path);
      const { repo, payments, intentId, entry } = probe;

      // 第 1 次失败
      await probe.runAt(FIRST_ROUND_AT);
      expect(probe.entryCallCount()).toBe(1);
      expect(payments.refundRejectionAttempts.get(intentId)).toBe(1);
      expect(await repo.getRefundDispatchAttempt(entry.id)).toEqual({
        attempts: 1,
        nextAttemptAt: new Date(FIRST_ROUND_AT + 10_000),
        balanceRetryN: 0,
        lastErrorKind: "Error",
      });
      // 整轮的退款日志只有这一行（只数带 refund 的行：同一轮里别的规则
      // 打的与退款无关的日志不在这个议题的范围里，下同）
      expect(probe.failureCount()).toBe(1);
      expect(refundLogLines(probe.error)).toEqual([probe.failedLine]);

      // 第 attempt 次失败（发生在 failedAt）之后：到点前 1 毫秒推进一轮，
      // 不调网关、不打退款日志，退避记录不变；到点（failedAt + 这一次的
      // 间隔）再推进，恰好多调一次网关、多打一行失败日志，退避记录的
      // 次数 +1、下次时间 = 这一轮 + 再下一个间隔
      let failedAt = FIRST_ROUND_AT;
      for (let attempt = 1; attempt <= 10; attempt += 1) {
        const interval = RETRY_INTERVALS_MS[attempt - 1]!;
        const logs = refundLogLines(probe.error);
        await probe.runAt(failedAt + interval - 1);
        expect(probe.entryCallCount()).toBe(attempt);
        expect(refundLogLines(probe.error)).toEqual(logs);
        expect(await repo.getRefundDispatchAttempt(entry.id)).toEqual({
          attempts: attempt,
          nextAttemptAt: new Date(failedAt + interval),
          balanceRetryN: 0,
          lastErrorKind: "Error",
        });

        await probe.runAt(failedAt + interval);
        expect(probe.entryCallCount()).toBe(attempt + 1);
        expect(payments.refundRejectionAttempts.get(intentId)).toBe(
          attempt + 1,
        );
        expect(await repo.getRefundDispatchAttempt(entry.id)).toEqual({
          attempts: attempt + 1,
          nextAttemptAt: new Date(
            failedAt + interval + RETRY_INTERVALS_MS[attempt]!,
          ),
          balanceRetryN: 0,
          lastErrorKind: "Error",
        });
        expect(probe.failureCount()).toBe(attempt + 1);
        failedAt += interval;
      }
      // 第 10 次失败（attempt = 10）之后的间隔是封顶的 1 小时——上面比的
      // RETRY_INTERVALS_MS[9] 是写死的 3_600_000，不封顶会是 5_120_000

      // 11 次都失败：钱没退出去，什么都没落——没有退款记录、事件、告
      // 警，也不发通知；日志就是那 11 行失败
      expect(probe.entryCallCount()).toBe(11);
      expect(await probe.persisted()).toEqual([]);
      expect(await repo.listGatewayRefundEvents()).toEqual([]);
      expect(refundFailedAlerts(probe.error)).toEqual([]);
      expect(notificationsOf(probe.notifier)).toEqual([]);
      expect(probe.failureCount()).toBe(11);
      expect(refundLogLines(probe.error)).toHaveLength(11);
    },
  );

  it.each(refundPaths)(
    "%s：第 15 次仍失败时先向网关核对，PI 上没有本分录的退款（有一笔网关外的手工退款也不算）：落 retry_exhausted_ 合成号与 platform/failed 事件、打 refund-failed 告警，之后不再调网关；作废重派后第一次失败从 1 次重新计",
    async (_, path) => {
      const probe = await failingRefund(path);
      const { repo, payments, marketplace, job, entry, intentId, error } =
        probe;
      const listRefunds = vi.spyOn(payments, "listRefunds");
      const fourteenthAt = await failToFourteenth(probe);
      // 到第 14 次为止没有核对过
      expect(listRefunds).not.toHaveBeenCalled();

      // 网关上这笔 PI 有一笔别的退款（Stripe 后台手工退的，不带本分录的
      // metadata）：核对认的是「本分录自家的退款」，不能把它当成查到了
      await payments.seedExternalRefund({
        id: "re_external_manual",
        paymentIntentId: intentId,
        amount: 100,
        status: "succeeded",
      });

      const fifteenthAt = await failFifteenth(probe, fourteenthAt);

      // 核对恰好一次，查的是出错的这笔 PI
      expect(listRefunds.mock.calls).toEqual([[intentId]]);
      // 落一条合成号的记录（网关上查不到这个号）；退避记录清掉
      const reference = `retry_exhausted_${entry.id}_${fifteenthAt}`;
      expect(await probe.persisted()).toEqual([
        [entry.id, intentId, 500, reference],
      ]);
      expect(await probe.attempt()).toBeNull();
      // platform/failed 事件恰好一条
      expect(await repo.listGatewayRefundEvents()).toMatchObject([
        {
          refundId: reference,
          paymentIntentId: intentId,
          amount: 500,
          origin: "platform",
          status: "failed",
        },
      ]);
      // 转失败告警恰好一次，完整固定文案；整个过程的退款日志 = 15 行失败
      // + 这 1 行告警
      expect(refundFailedAlerts(error)).toEqual([
        `[ops-alert] refund-failed refundId=${reference} paymentIntentId=${intentId} origin=platform`,
      ]);
      expect(refundLogLines(error)).toHaveLength(16);
      // 转失败不算退完：不发 jobRefunded
      expect(notificationsOf(probe.notifier)).toEqual([]);

      // 之后不再调网关、不再核对、不再打退款日志
      await probe.runAt(fifteenthAt + HOUR_MS);
      await probe.runAt(fifteenthAt + 2 * HOUR_MS);
      expect(probe.entryCallCount()).toBe(15);
      expect(listRefunds).toHaveBeenCalledTimes(1);
      expect(refundLogLines(error)).toHaveLength(16);

      // 运营满 24 小时后作废这条失败记录，重新进入待派发。网关仍然失
      // 败：退避从 1 次重新计——转失败时退避记录已清掉，没清的话这一
      // 次失败直接又到上限
      probe.clock.set(new Date(fifteenthAt + 24 * HOUR_MS));
      await marketplace.voidGatewayRefund({
        jobId: job.id,
        ledgerEntryId: entry.id,
        refundId: reference,
        reason: "Refund failed after retries",
        operatorId: "op-finance",
      });
      // Stripe 的幂等键此时已过期，重派的键带作废次数（:v1）
      payments.expireIdempotencyKeys();
      const reissuedAt = fifteenthAt + 25 * HOUR_MS;
      await probe.runAt(reissuedAt);
      expect(probe.gatewayCalls()[15]).toMatchObject({
        ledgerEntryId: entry.id,
        paymentIntentId: intentId,
        amount: 500,
        idempotencyKey:
          path === "split" ? `${entry.id}:${intentId}:v1` : `${entry.id}:v1`,
      });
      expect(probe.entryCallCount()).toBe(16);
      expect(await repo.getRefundDispatchAttempt(entry.id)).toEqual({
        attempts: 1,
        nextAttemptAt: new Date(reissuedAt + 10_000),
        balanceRetryN: 0,
        lastErrorKind: "Error",
      });
      // 这一次失败照常打一行；转失败的告警没有再打
      expect(probe.failureCount()).toBe(16);
      expect(refundFailedAlerts(error)).toHaveLength(1);
      expect(listRefunds).toHaveBeenCalledTimes(1);
    },
  );

  it.each(refundPaths)(
    "%s：第 15 次仍失败、核对查到本分录自家的有效退款（同一 PI 上别的分录的、本分录挂在别的 PI 上的、本分录已取消的都不算）：照常补落那笔退款，不标失败、不告警，清掉退避记录，发 jobRefunded",
    async (_, path) => {
      const probe = await failingRefund(path);
      const { repo, payments, job, entry, intentId, error } = probe;
      const listRefunds = vi.spyOn(payments, "listRefunds");
      const fourteenthAt = await failToFourteenth(probe);
      // 网关的退款列表：四笔里只有最后一笔是本分录自家的（metadata 带本
      // 分录 id、挂在本 PI、succeeded / pending）。第一笔虽然带本分录
      // id、也挂在本 PI，但网关上已取消——钱没退出去，不算查到了
      listRefunds.mockResolvedValue([
        {
          id: "re_own_canceled",
          paymentIntentId: intentId,
          amount: 500,
          status: "canceled",
          ledgerEntryId: entry.id,
        },
        {
          id: "re_other_entry_same_intent",
          paymentIntentId: intentId,
          amount: 500,
          status: "succeeded",
          ledgerEntryId: randomUUID(),
        },
        {
          id: "re_same_entry_other_intent",
          paymentIntentId: "pi_other",
          amount: 500,
          status: "succeeded",
          ledgerEntryId: entry.id,
        },
        {
          id: "re_retry_landed",
          paymentIntentId: intentId,
          amount: 500,
          status: "succeeded",
          ledgerEntryId: entry.id,
        },
      ]);

      const fifteenthAt = await failFifteenth(probe, fourteenthAt);

      // 核对恰好一次，查的是出错的这笔 PI
      expect(listRefunds.mock.calls).toEqual([[intentId]]);
      // 补落的是网关上那笔退款；退避记录清掉
      expect(await probe.persisted()).toEqual([
        [entry.id, intentId, 500, "re_retry_landed"],
      ]);
      expect(await probe.attempt()).toBeNull();
      // 没有失败：没有事件、没有告警；退款日志就是那 15 行失败
      expect(await repo.listGatewayRefundEvents()).toEqual([]);
      expect(refundFailedAlerts(error)).toEqual([]);
      expect(refundLogLines(error)).toHaveLength(15);
      expect(notificationsOf(probe.notifier)).toEqual([
        { userId: "r1", event: { kind: "jobRefunded", jobId: job.id } },
      ]);

      // 分录退完了：下一轮不再调网关、不再核对
      await probe.runAt(fifteenthAt + HOUR_MS);
      expect(probe.entryCallCount()).toBe(15);
      expect(listRefunds).toHaveBeenCalledTimes(1);
    },
  );

  it.each(refundPaths)(
    "%s：第一次失败其实钱已经退出去（超时），退避后重试时网关答「已全额退款」——向网关核对一致，补落那笔退款，退避记录一并清掉",
    async (_, path) => {
      const probe = await failingRefund(path);
      const { repo, payments, job, entry, intentId, error } = probe;
      const listRefunds = vi.spyOn(payments, "listRefunds");
      await failFirst(probe);

      // 网关上其实有本分录自家的退款（第一次调用超时，钱已经退了）；到点
      // 重试时网关答「已全额退款」
      payments.clearRefundRejections();
      payments.failNextRefund(new RefundAlreadyCompletedError());
      listRefunds.mockResolvedValue([
        {
          id: "re_timeout_landed",
          paymentIntentId: intentId,
          amount: 500,
          status: "succeeded",
          ledgerEntryId: entry.id,
        },
      ]);
      await probe.runAt(FIRST_ROUND_AT + 10_000);

      // 核对恰好一次，查的是出错的这笔 PI；补落的是网关上那笔退款；
      // 退避记录清掉
      expect(probe.entryCallCount()).toBe(2);
      expect(listRefunds.mock.calls).toEqual([[intentId]]);
      expect(await probe.persisted()).toEqual([
        [entry.id, intentId, 500, "re_timeout_landed"],
      ]);
      expect(await probe.attempt()).toBeNull();
      // 没有新的失败日志（退款日志只有第一次失败那一行）、没有事件和
      // 告警；发 jobRefunded
      expect(refundLogLines(error)).toEqual([probe.failedLine]);
      expect(await repo.listGatewayRefundEvents()).toEqual([]);
      expect(refundFailedAlerts(error)).toEqual([]);
      expect(notificationsOf(probe.notifier)).toEqual([
        { userId: "r1", event: { kind: "jobRefunded", jobId: job.id } },
      ]);

      // 分录退完了：下一轮不再调网关、不再核对
      await probe.runAt(FIRST_ROUND_AT + 10_000 + HOUR_MS);
      expect(probe.entryCallCount()).toBe(2);
      expect(listRefunds).toHaveBeenCalledTimes(1);
    },
  );

  it.each(refundPaths)(
    "%s：退避中途重试成功——落那笔退款、清掉退避记录，不留失败（没有事件、告警），发 jobRefunded",
    async (_, path) => {
      const probe = await failingRefund(path);
      const { repo, payments, job, entry, intentId, error } = probe;
      const listRefunds = vi.spyOn(payments, "listRefunds");
      await failFirst(probe);
      let failedAt = FIRST_ROUND_AT;
      for (let attempt = 1; attempt <= 2; attempt += 1) {
        failedAt = await retryAndFail(probe, attempt, failedAt);
      }
      // 3 次失败，第 3 次之后等 40 秒

      // 网关恢复：到点前仍不调网关
      payments.clearRefundRejections();
      await expectHeld(probe, 3, failedAt, 40_000);

      // 到点重试成功
      await probe.runAt(failedAt + 40_000);
      expect(probe.entryCallCount()).toBe(4);
      // 落的是网关这次成功创建的那笔退款（不是合成号）；重试沿用同一把
      // 幂等键
      expect(await probe.persisted()).toEqual([
        [entry.id, intentId, 500, expect.stringMatching(/^refund-\d+$/)],
      ]);
      expect(payments.refunds.map((refund) => refund.idempotencyKey)).toEqual([
        path === "split" ? `${entry.id}:${intentId}` : entry.id,
      ]);
      // 退避记录清掉，不留失败：没有事件、没有告警；退款日志是 3 次失败
      // 的 3 行，成功这一轮没有新日志
      expect(await probe.attempt()).toBeNull();
      expect(await repo.listGatewayRefundEvents()).toEqual([]);
      expect(refundFailedAlerts(error)).toEqual([]);
      expect(refundLogLines(error)).toHaveLength(3);
      expect(notificationsOf(probe.notifier)).toEqual([
        { userId: "r1", event: { kind: "jobRefunded", jobId: job.id } },
      ]);
      // 没到上限，不需要核对
      expect(listRefunds).not.toHaveBeenCalled();
    },
  );

  it.each(refundPaths)(
    "%s：第 15 次仍失败、核对本身抛错——已退金额不确定，不转失败也不落库，打一行核对失败日志，退避记录留着；一小时后再调网关，成功后清掉退避记录",
    async (_, path) => {
      const probe = await failingRefund(path);
      const { repo, payments, job, entry, intentId, error } = probe;
      const listRefunds = vi
        .spyOn(payments, "listRefunds")
        .mockRejectedValueOnce(new Error("gateway list timeout"));
      const fourteenthAt = await failToFourteenth(probe);
      expect(listRefunds).not.toHaveBeenCalled();

      const fifteenthAt = await failFifteenth(probe, fourteenthAt);

      expect(listRefunds.mock.calls).toEqual([[intentId]]);
      // 这一轮的退款日志：15 行失败之后多一行核对失败（完整固定文案，
      // 只有三个 id 与错误类型）
      expect(refundLogLines(error)).toHaveLength(16);
      expect(refundLogLines(error)[15]).toBe(
        `refund retry exhausted reconcile failed for entry ${entry.id} (job ${job.id}, paymentIntent ${intentId}): Error`,
      );
      expect(await probe.persisted()).toEqual([]);
      expect(await repo.listGatewayRefundEvents()).toEqual([]);
      expect(refundFailedAlerts(error)).toEqual([]);
      expect(notificationsOf(probe.notifier)).toEqual([]);
      // 退避记录留着：15 次，一小时后再试
      expect(await probe.attempt()).toEqual({
        attempts: 15,
        nextAttemptAt: new Date(fifteenthAt + HOUR_MS),
        balanceRetryN: 0,
        lastErrorKind: "Error",
      });

      // 一小时内不再调网关、不再打退款日志
      await probe.runAt(fifteenthAt + HOUR_MS - 1);
      expect(probe.entryCallCount()).toBe(15);
      expect(refundLogLines(error)).toHaveLength(16);

      // 到点、网关恢复：重试成功，退避记录清掉，不再核对
      payments.clearRefundRejections();
      await probe.runAt(fifteenthAt + HOUR_MS);
      expect(probe.entryCallCount()).toBe(16);
      expect(await probe.persisted()).toEqual([
        [
          entry.id,
          intentId,
          500,
          expect.stringMatching(/^refund-\d+$/),
        ],
      ]);
      expect(await probe.attempt()).toBeNull();
      expect(listRefunds).toHaveBeenCalledTimes(1);
      expect(refundLogLines(error)).toHaveLength(16);
    },
  );

  it("limit=3：一个 Job 在退避中不影响别的 Job 派发、不计入 stalled；同一 Job 排在后面的分录不打 refund deferred；15 次失败正好打 15 行 refund dispatch failed", async () => {
    const fx = await fourJobs(3);
    const { repo, payments, a, b, c, d, a1, a2, b1, c1, d1, error } = fx;
    /** 期望的网关调用序列：a1 每重试一次多一个 */
    const expectedCalls = [a1.id, b1.id, c1.id, d1.id];
    /** b、c、d 各发恰好一条 jobRefunded；a 的分录没退出去，一条没有 */
    const refundedNotices = [
      { userId: "r2", event: { kind: "jobRefunded", jobId: b.job.id } },
      { userId: "r3", event: { kind: "jobRefunded", jobId: c.job.id } },
      { userId: "r4", event: { kind: "jobRefunded", jobId: d.job.id } },
    ];

    // 第 1 次失败。这一轮取满 3 条：a1 失败；b1 属于别的 Job，照常退；
    // a2 是同一个 Job 排在后面的分录，静默跳过（不调网关、不打
    // refund deferred）。b1 推进了，不算 stalled
    await fx.runAt(FIRST_ROUND_AT);
    expect(fx.calledEntries()).toEqual([a1.id, b1.id]);
    expect(refundLogLines(error)).toEqual([fx.a1FailedLine]);
    expect(await repo.getRefundDispatchAttempt(a1.id)).toEqual({
      attempts: 1,
      nextAttemptAt: new Date(FIRST_ROUND_AT + 10_000),
      balanceRetryN: 0,
      lastErrorKind: "Error",
    });

    // 退避期内（到点前 1 毫秒）的一轮：a 的两条分录都不进待派发，名额
    // 让给 c1、d1，两条都退出去；这一轮没有任何退款日志
    await fx.runAt(FIRST_ROUND_AT + 10_000 - 1);
    expect(fx.calledEntries()).toEqual(expectedCalls);
    expect(refundLogLines(error)).toEqual([fx.a1FailedLine]);
    expect(fx.lineCount("refund dispatch batch stalled")).toBe(0);
    expect(notificationsOf(fx.notifier)).toEqual(refundedNotices);

    // 第 2 到第 15 次失败：每次先在到点前推进一轮，不调网关、不打退款
    // 日志；到点那一轮 a1 重试、又失败（恰好多调一次网关、多打一行），
    // 排在后面的 a2 仍然静默跳过
    let failedAt = FIRST_ROUND_AT;
    for (let attempt = 1; attempt <= 14; attempt += 1) {
      const interval = RETRY_INTERVALS_MS[attempt - 1]!;
      await fx.runAt(failedAt + interval - 1);
      expect(fx.calledEntries()).toEqual(expectedCalls);
      expect(fx.lineCount("refund dispatch failed")).toBe(attempt);
      expect(refundLogLines(error)).toHaveLength(attempt);
      await fx.runAt(failedAt + interval);
      expectedCalls.push(a1.id);
      expect(fx.calledEntries()).toEqual(expectedCalls);
      failedAt += interval;
    }

    // 15 次失败：a1 调了 15 次网关，refund dispatch failed 正好 15 行；
    // a2 一次没调——包括第 15 次转失败的那一轮（a1 刚转失败，同一 Job
    // 排在后面的 a2 那一轮同样静默跳过，不发 a 的 jobRefunded）
    expect(payments.refundRejectionAttempts.get(a.intentId)).toBe(15);
    expect(fx.calledEntries().filter((id) => id === a1.id)).toHaveLength(15);
    expect(fx.lineCount("refund dispatch failed")).toBe(15);
    expect(fx.calledEntries()).not.toContain(a2.id);
    // 没有一条 refund deferred，也没有 stalled
    expect(fx.lineCount("refund deferred")).toBe(0);
    expect(fx.lineCount("refund dispatch batch stalled")).toBe(0);
    // 整个过程的退款日志只有这 15 行，加第 15 次转失败的 1 行告警
    expect(refundLogLines(error)).toHaveLength(16);
    expect(refundFailedAlerts(error)).toEqual([
      `[ops-alert] refund-failed refundId=retry_exhausted_${a1.id}_${failedAt} paymentIntentId=${a.intentId} origin=platform`,
    ]);
    expect(notificationsOf(fx.notifier)).toEqual(refundedNotices);
    expect(await repo.getRefundDispatchAttempt(a1.id)).toBeNull();
  });

  it("limit=2：退避中的 Job 不占名额——退避期内的那一轮名额全给了别的 Job（两条都退出去），不打 stalled", async () => {
    const fx = await fourJobs(2);
    const { repo, b, c, d, a1, b1, c1, d1, error } = fx;

    // 第 1 次失败。这一轮取满 2 条：a1 失败，b1 照常退（有推进，不算
    // stalled）
    await fx.runAt(FIRST_ROUND_AT);
    expect(fx.calledEntries()).toEqual([a1.id, b1.id]);
    expect(refundLogLines(error)).toEqual([fx.a1FailedLine]);

    // 退避期内的一轮：a 的 a1、a2 都不进待派发，取到的是 c1、d1——名额
    // 占满、两条都退出去（有推进），不算 stalled；a 没有新日志
    await fx.runAt(FIRST_ROUND_AT + 10_000 - 1);
    expect(fx.calledEntries()).toEqual([a1.id, b1.id, c1.id, d1.id]);
    expect(refundLogLines(error)).toEqual([fx.a1FailedLine]);
    expect(fx.lineCount("refund dispatch batch stalled")).toBe(0);
    expect(notificationsOf(fx.notifier)).toEqual([
      { userId: "r2", event: { kind: "jobRefunded", jobId: b.job.id } },
      { userId: "r3", event: { kind: "jobRefunded", jobId: c.job.id } },
      { userId: "r4", event: { kind: "jobRefunded", jobId: d.job.id } },
    ]);
    expect(await repo.getRefundDispatchAttempt(a1.id)).toEqual({
      attempts: 1,
      nextAttemptAt: new Date(FIRST_ROUND_AT + 10_000),
      balanceRetryN: 0,
      lastErrorKind: "Error",
    });
  });

  it("不是网关退款抛出的错误不计入退避：查付款记录抛错只打一行 refund dispatch failed、不写退避记录，下一轮马上重试（不用等 10 秒）", async () => {
    const { clock, repo, payments, marketplace } = await setup();
    const { job, intentId } = await publishPaid(marketplace, payments, "r1");
    const entry = await appendRefundEntry(repo, job.id, "r1", 500);
    const error = spyConsoleError();
    const recordAttempt = vi.spyOn(repo, "recordRefundDispatchAttempt");
    vi.spyOn(repo, "getJobPayment").mockRejectedValueOnce(new Error("db down"));

    clock.advance(3_600_000);
    await marketplace.advanceToNow();
    // 这一轮没有 PaymentIntent id，失败日志里不写这个字段
    expect(error.mock.calls).toEqual([
      [`refund dispatch failed for entry ${entry.id} (job ${job.id}): Error`],
    ]);
    expect(recordAttempt).not.toHaveBeenCalled();
    expect(await repo.getRefundDispatchAttempt(entry.id)).toBeNull();

    // 没有退避记录：1 秒后推进就重试，补发成功，不再打日志
    clock.advance(1_000);
    await marketplace.advanceToNow();
    expect(
      payments.refunds.map((refund) => [
        refund.paymentIntentId,
        refund.idempotencyKey,
      ]),
    ).toEqual([[intentId, entry.id]]);
    expect(recordAttempt).not.toHaveBeenCalled();
    expect(error.mock.calls).toHaveLength(1);
  });

  it.each(refundPaths)(
    "%s：网关拒绝（RefundRejectedError）不是可重试的错误——走转失败，不写退避记录、不打 refund dispatch failed",
    async (_, path) => {
      const probe = await failingRefund(path);
      const { entry, intentId } = probe;
      probe.payments.rejectRefundsFor(
        intentId,
        new RefundRejectedError("card_declined"),
      );
      const recordAttempt = vi.spyOn(
        probe.repo,
        "recordRefundDispatchAttempt",
      );

      await probe.runAt(FIRST_ROUND_AT);

      expect(probe.entryCallCount()).toBe(1);
      expect(recordAttempt).not.toHaveBeenCalled();
      expect(await probe.attempt()).toBeNull();
      // 合成号是拒绝的前缀（rejected_），不是重试超限的 retry_exhausted_
      expect(await probe.persisted()).toEqual([
        [entry.id, intentId, 500, `rejected_${entry.id}_${FIRST_ROUND_AT}`],
      ]);
      expect(probe.failureCount()).toBe(0);
      // 退款日志只有拒绝的那一行（#3633）和转失败的告警，没有失败日志
      expect(refundLogLines(probe.error)).toEqual([
        `refund rejected by gateway for entry ${entry.id} (job ${probe.job.id}, paymentIntent ${intentId}): RefundRejectedError type=- code=card_declined message="refund: gateway rejected creating the refund"`,
        `[ops-alert] refund-failed refundId=rejected_${entry.id}_${FIRST_ROUND_AT} paymentIntentId=${intentId} origin=platform`,
      ]);
    },
  );

  // #3776（拆 2）：平台余额不足是暂时的，按可重试处理——走上面的指数
  // 退避，第一次遇到打一行 refund-balance-insufficient 告警（只打一次，
  // 避免一直静默重试），持续到第 15 次照常转失败。

  /** console.error 里以 [ops-alert] refund-balance-insufficient 开头的行，整行、按顺序 */
  const balanceInsufficientAlerts = (
    error: ReturnType<typeof spyConsoleError>,
  ) =>
    error.mock.calls
      .map(([message]) => String(message))
      .filter((line) =>
        line.startsWith("[ops-alert] refund-balance-insufficient"),
      );
  /** n 行相同的内容 */
  const repeatedLines = (line: string, count: number) =>
    Array.from({ length: count }, () => line);

  it.each(refundPaths)(
    "%s：平台余额不足不转失败——写退避记录（lastErrorKind=balance_insufficient），第一次遇到打一行 refund-balance-insufficient 告警（完整文案），之后几次退避重试里告警保持 1 次（#3776）",
    async (_, path) => {
      const probe = await failingRefund(path, balanceInsufficient);
      const { repo, job, entry, intentId, error } = probe;
      const alertLine = `[ops-alert] refund-balance-insufficient ledgerEntryId=${entry.id} jobId=${job.id} paymentIntentId=${intentId}`;

      // 第 1 次：不转失败，记一次退避（10 秒后再试），类别按错误码记；
      // 告警只带三个 id，恰好一行
      await failFirst(probe);
      expect(await probe.attempt()).toEqual({
        attempts: 1,
        nextAttemptAt: new Date(FIRST_ROUND_AT + 10_000),
        lastErrorKind: "balance_insufficient",
        balanceRetryN: 1,
      });
      expect(balanceInsufficientAlerts(error)).toEqual([alertLine]);

      // 到点重试 3 次（第 2–4 次失败）都还是余额不足：每次多调一次网关、
      // 多一行失败日志，告警不再打
      let failedAt = FIRST_ROUND_AT;
      for (let attempt = 1; attempt <= 3; attempt += 1) {
        failedAt = await retryAndFail(probe, attempt, failedAt);
        expect(balanceInsufficientAlerts(error)).toEqual([alertLine]);
      }
      expect(probe.entryCallCount()).toBe(4);

      // 4 次都没转失败：没有退款记录、没有事件、没有 refund-failed 告警，
      // 也不发通知
      expect(await probe.persisted()).toEqual([]);
      expect(await repo.listGatewayRefundEvents()).toEqual([]);
      expect(refundFailedAlerts(error)).toEqual([]);
      expect(notificationsOf(probe.notifier)).toEqual([]);
      // 整个过程的退款日志：1 行告警 + 4 行失败日志，没有别的
      expect(refundLogLines(error)).toEqual([
        alertLine,
        ...repeatedLines(probe.failedLine, 4),
      ]);
    },
  );

  it.each(refundPaths)(
    "%s：先遇网络错误、后遇平台余额不足——换成余额不足的那一次才打告警，共 1 次；不转失败（#3776）",
    async (_, path) => {
      const probe = await failingRefund(path);
      const { repo, payments, job, entry, intentId, error } = probe;
      const alertLine = `[ops-alert] refund-balance-insufficient ledgerEntryId=${entry.id} jobId=${job.id} paymentIntentId=${intentId}`;
      const balanceFailedLine = `refund dispatch failed for entry ${entry.id} (job ${job.id}, paymentIntent ${intentId}): ${balanceInsufficient.error.name}${balanceInsufficient.failedDetail}`;

      // 第 1 次是网络错误：没有余额不足告警，退避记录的类别是错误名
      await failFirst(probe);
      expect(await probe.attempt()).toMatchObject({ lastErrorKind: "Error" });
      expect(balanceInsufficientAlerts(error)).toEqual([]);

      // 网关改成余额不足：到点重试的第 2 次失败才第一次告警
      payments.rejectRefundsFor(intentId, balanceInsufficient.error);
      const secondAt = FIRST_ROUND_AT + 10_000;
      await probe.runAt(secondAt);
      expect(probe.entryCallCount()).toBe(2);
      expect(await probe.attempt()).toEqual({
        attempts: 2,
        nextAttemptAt: new Date(secondAt + 20_000),
        lastErrorKind: "balance_insufficient",
        // 第一次是网络错误（不换键），换成余额不足后才 +1
        balanceRetryN: 1,
      });
      expect(balanceInsufficientAlerts(error)).toEqual([alertLine]);

      // 之后 3 次到点重试仍是余额不足：告警保持 1 次
      let failedAt = secondAt;
      for (const interval of [20_000, 40_000, 80_000]) {
        await probe.runAt(failedAt + interval);
        failedAt += interval;
        expect(balanceInsufficientAlerts(error)).toEqual([alertLine]);
      }
      expect(probe.entryCallCount()).toBe(5);
      expect(await probe.attempt()).toEqual({
        attempts: 5,
        nextAttemptAt: new Date(failedAt + 160_000),
        lastErrorKind: "balance_insufficient",
        balanceRetryN: 4,
      });

      // 5 次都没转失败
      expect(await probe.persisted()).toEqual([]);
      expect(await repo.listGatewayRefundEvents()).toEqual([]);
      expect(refundFailedAlerts(error)).toEqual([]);
      expect(notificationsOf(probe.notifier)).toEqual([]);
      // 退款日志：网络失败的 1 行、告警 1 行、余额不足失败的 4 行
      expect(refundLogLines(error)).toEqual([
        probe.failedLine,
        alertLine,
        ...repeatedLines(balanceFailedLine, 4),
      ]);
    },
  );

  it("instanceof 判不出的 RefundBalanceInsufficientError（只认 name）同样按余额不足处理：退避记录写 balance_insufficient、告警 1 次（#3776）", async () => {
    const probe = await failingRefund("original");
    const { payments, job, entry, intentId, error } = probe;
    // 模块被加载了两份（或错误跨进程边界序列化过）时 instanceof 判不出，
    // 端口的判断函数按 name 兜底
    const detached = new Error("refund: platform balance is insufficient");
    detached.name = "RefundBalanceInsufficientError";
    payments.rejectRefundsFor(intentId, detached);

    await probe.runAt(FIRST_ROUND_AT);

    expect(await probe.attempt()).toEqual({
      attempts: 1,
      nextAttemptAt: new Date(FIRST_ROUND_AT + 10_000),
      lastErrorKind: "balance_insufficient",
      balanceRetryN: 1,
    });
    expect(balanceInsufficientAlerts(error)).toEqual([
      `[ops-alert] refund-balance-insufficient ledgerEntryId=${entry.id} jobId=${job.id} paymentIntentId=${intentId}`,
    ]);
    expect(await probe.persisted()).toEqual([]);
  });

  it.each(refundPaths)(
    "%s：读旧退避记录抛错时看不出是不是第一次遇到余额不足——按第一次处理，照样告警 1 次（宁可多报一条，也不静默重试）（#3776）",
    async (_, path) => {
      const probe = await failingRefund(path, balanceInsufficient);
      const { job, entry, intentId, error } = probe;
      const readAttempt = vi
        .spyOn(probe.repo, "getRefundDispatchAttempt")
        .mockRejectedValue(new Error("db down"));

      await probe.runAt(FIRST_ROUND_AT);

      // 读失败自己记一行；旧次数按 0 算，这一次记成第 1 次、10 秒后再试
      readAttempt.mockRestore();
      expect(await probe.attempt()).toEqual({
        attempts: 1,
        nextAttemptAt: new Date(FIRST_ROUND_AT + 10_000),
        lastErrorKind: "balance_insufficient",
        // 读失败时计数按 0 + 1：换键计数在库里累加，不靠读出来的旧记录
        balanceRetryN: 1,
      });
      expect(balanceInsufficientAlerts(error)).toEqual([
        `[ops-alert] refund-balance-insufficient ledgerEntryId=${entry.id} jobId=${job.id} paymentIntentId=${intentId}`,
      ]);
      expect(await probe.persisted()).toEqual([]);
      expect(refundLogLines(error)).toEqual([
        `refund dispatch attempt read failed for entry ${entry.id} (job ${job.id}): Error`,
        `[ops-alert] refund-balance-insufficient ledgerEntryId=${entry.id} jobId=${job.id} paymentIntentId=${intentId}`,
        probe.failedLine,
      ]);
    },
  );

  it.each(refundPaths)(
    "%s：平台余额不足持续到第 15 次仍失败：先向网关核对，PI 上没有本分录的退款才转失败——落 retry_exhausted_ 合成号与 platform/failed 事件、打 refund-failed 告警；余额不足告警整个过程只有 1 次（#3776）",
    async (_, path) => {
      const probe = await failingRefund(path, balanceInsufficient);
      const { repo, payments, marketplace, job, entry, intentId, error } =
        probe;
      const alertLine = `[ops-alert] refund-balance-insufficient ledgerEntryId=${entry.id} jobId=${job.id} paymentIntentId=${intentId}`;
      const listRefunds = vi.spyOn(payments, "listRefunds");

      // 前 14 次：一直是余额不足，没转失败、没核对过，告警只有第一行
      const fourteenthAt = await failToFourteenth(probe);
      expect(listRefunds).not.toHaveBeenCalled();
      expect(await repo.listGatewayRefundEvents()).toEqual([]);
      expect(refundFailedAlerts(error)).toEqual([]);
      expect(balanceInsufficientAlerts(error)).toEqual([alertLine]);

      const fifteenthAt = await failFifteenth(probe, fourteenthAt);

      // 15 次每失败一次换一把键：原键 + :b1 … :b14。原键上 Stripe 只会重放
      // 缓存的 400（充值后也恢复不了），必须换键
      expect(probe.keys()).toEqual(balanceKeys(probe.baseKey, 15));

      // 核对恰好一次，查的是出错的这笔 PI；网关上没有本分录的退款 →
      // 转失败：落一条合成号的记录（网关上查不到这个号），退避记录清掉
      const reference = `retry_exhausted_${entry.id}_${fifteenthAt}`;
      expect(listRefunds.mock.calls).toEqual([[intentId]]);
      expect(await probe.persisted()).toEqual([
        [entry.id, intentId, 500, reference],
      ]);
      expect(await probe.attempt()).toBeNull();
      // platform/failed 事件恰好一条
      expect(await repo.listGatewayRefundEvents()).toMatchObject([
        {
          refundId: reference,
          paymentIntentId: intentId,
          amount: 500,
          origin: "platform",
          status: "failed",
        },
      ]);
      expect(refundFailedAlerts(error)).toEqual([
        `[ops-alert] refund-failed refundId=${reference} paymentIntentId=${intentId} origin=platform`,
      ]);
      // 转失败没有让余额不足告警再打
      expect(balanceInsufficientAlerts(error)).toEqual([alertLine]);
      // 整个过程的退款日志 = 15 行失败 + 余额不足告警 1 行 + refund-failed 1 行
      expect(refundLogLines(error)).toHaveLength(17);
      // 转失败不算退完：不发 jobRefunded
      expect(notificationsOf(probe.notifier)).toEqual([]);

      // 之后不再调网关、不再核对、不再打退款日志
      await probe.runAt(fifteenthAt + HOUR_MS);
      expect(probe.entryCallCount()).toBe(15);
      expect(listRefunds).toHaveBeenCalledTimes(1);
      expect(refundLogLines(error)).toHaveLength(17);
      expect(balanceInsufficientAlerts(error)).toEqual([alertLine]);

      // 运营作废这条失败记录后重派，又撞上余额不足：转失败时退避记录已
      // 清掉，算新的一次——再告警一条，退避从 1 次重新计
      probe.clock.set(new Date(fifteenthAt + 24 * HOUR_MS));
      await marketplace.voidGatewayRefund({
        jobId: job.id,
        ledgerEntryId: entry.id,
        refundId: reference,
        reason: "Refund failed after retries",
        operatorId: "op-finance",
      });
      payments.expireIdempotencyKeys();
      const reissuedAt = fifteenthAt + 25 * HOUR_MS;
      await probe.runAt(reissuedAt);
      expect(probe.entryCallCount()).toBe(16);
      expect(await probe.attempt()).toEqual({
        attempts: 1,
        nextAttemptAt: new Date(reissuedAt + 10_000),
        lastErrorKind: "balance_insufficient",
        // 退避记录清过：换键计数从 1 重新计
        balanceRetryN: 1,
      });
      expect(balanceInsufficientAlerts(error)).toEqual([alertLine, alertLine]);
      // 转失败的告警没有再打
      expect(refundFailedAlerts(error)).toHaveLength(1);
      // 作废后的键是 原键:v1；重派又被余额不足拒了，到点在它后面追加换键后缀
      expect(probe.keys().slice(15)).toEqual([`${probe.baseKey}:v1`]);
      await probe.runAt(reissuedAt + 10_000);
      expect(probe.entryCallCount()).toBe(17);
      expect(probe.keys().slice(15)).toEqual([
        `${probe.baseKey}:v1`,
        `${probe.baseKey}:v1:b1`,
      ]);
      expect(await probe.attempt()).toEqual({
        attempts: 2,
        nextAttemptAt: new Date(reissuedAt + 30_000),
        lastErrorKind: "balance_insufficient",
        balanceRetryN: 2,
      });
      // 一直是余额不足：告警不再打；也还没转失败
      expect(balanceInsufficientAlerts(error)).toEqual([alertLine, alertLine]);
      expect(refundFailedAlerts(error)).toHaveLength(1);
    },
  );

  // 换键（#4036 人审）：Stripe 在 API 开始执行后缓存结果，400 错误也算，
  // 同一个幂等键重放拿回同一个错误。所以余额不足每失败一次，下一次换一
  // 把新键；网络错误等其他可重试失败沿用原来的键（钱可能已经退出去，
  // 同键重放才拿得回那笔结果）。

  /** 连续 n 次余额不足用过的键：原键 + :b1 … :b(n-1) */
  function balanceKeys(baseKey: string, n: number): string[] {
    return Array.from({ length: n }, (_, i) =>
      i === 0 ? baseKey : `${baseKey}:b${i}`,
    );
  }

  it.each(refundPaths)(
    "%s：余额不足连续失败后充值——到点用新键重试才真正打到网关：退款成功、落库、清掉退避记录；每把旧键自始至终只调过一次（#3776）",
    async (_, path) => {
      const probe = await failingRefund(path, balanceInsufficient);
      const { repo, payments, job, entry, intentId, error } = probe;

      // 第 1–3 次都是余额不足：每失败一次换键计数 +1，下一次换一把新键
      await failFirst(probe);
      let failedAt = FIRST_ROUND_AT;
      for (const attempt of [1, 2]) {
        failedAt = await retryAndFail(probe, attempt, failedAt);
      }
      expect(probe.keys()).toEqual(balanceKeys(probe.baseKey, 3));
      expect(await probe.attempt()).toEqual({
        attempts: 3,
        nextAttemptAt: new Date(failedAt + 40_000),
        lastErrorKind: "balance_insufficient",
        balanceRetryN: 3,
      });

      // 充值：网关不再报余额不足。前三把键上缓存的拒绝还在（同 Stripe）
      payments.clearRefundRejections();
      const retriedAt = failedAt + 40_000;
      await probe.runAt(retriedAt);

      // 充值后到点那一次真的退成了：落网关那笔退款，退避记录清掉。不换
      // 键的话原键只会重放缓存的 400，这里就还是空的
      expect(await probe.persisted()).toEqual([
        [entry.id, intentId, 500, expect.stringMatching(/^refund-\d+$/)],
      ]);
      expect(await probe.attempt()).toBeNull();
      // 第 4 次用的是新键 :b3；之前三把键各只调过一次，没有再重放
      expect(probe.keys()).toEqual(balanceKeys(probe.baseKey, 4));
      expect(new Set(probe.keys()).size).toBe(4);
      // 没转失败：没有事件、没有 refund-failed 告警；余额不足告警只有
      // 第一次那一行
      expect(await repo.listGatewayRefundEvents()).toEqual([]);
      expect(refundFailedAlerts(error)).toEqual([]);
      expect(balanceInsufficientAlerts(error)).toHaveLength(1);
      // 分录退完：发 jobRefunded；退款日志 = 1 行告警 + 3 行失败
      expect(notificationsOf(probe.notifier)).toEqual([
        { userId: "r1", event: { kind: "jobRefunded", jobId: job.id } },
      ]);
      expect(refundLogLines(error)).toHaveLength(4);

      // 退完了：下一轮不再调网关
      await probe.runAt(retriedAt + HOUR_MS);
      expect(probe.entryCallCount()).toBe(4);
    },
  );

  it.each(refundPaths)(
    "%s：先余额不足、再网络错误、又余额不足——网络错误不换键（重试沿用当时那把键），再遇余额不足才再换；换键计数只在余额不足时 +1（#3776）",
    async (_, path) => {
      const probe = await failingRefund(path, balanceInsufficient);
      const { payments, error } = probe;

      // 第 1 次余额不足：下一次换到 :b1
      await failFirst(probe);
      expect(await probe.attempt()).toMatchObject({ balanceRetryN: 1 });

      // 第 2、3 次是网络错误：键停在 :b1 不动（钱可能已经退出去，同键重放
      // 才拿得回结果），换键计数也不动
      payments.clearRefundRejections();
      payments.rejectRefundsFor(probe.intentId, gatewayTimeout.error);
      await probe.runAt(FIRST_ROUND_AT + 10_000);
      await probe.runAt(FIRST_ROUND_AT + 30_000);
      expect(probe.entryCallCount()).toBe(3);
      expect(probe.keys()).toEqual([
        probe.baseKey,
        `${probe.baseKey}:b1`,
        `${probe.baseKey}:b1`,
      ]);
      expect(await probe.attempt()).toEqual({
        attempts: 3,
        nextAttemptAt: new Date(FIRST_ROUND_AT + 70_000),
        lastErrorKind: "Error",
        balanceRetryN: 1,
      });

      // 第 4 次又是余额不足：这一次算新的一次（上一次失败不是余额不足），
      // 再告警一条、计数 +1，下一次换到 :b2
      payments.clearRefundRejections();
      payments.rejectRefundsFor(probe.intentId, balanceInsufficient.error);
      await probe.runAt(FIRST_ROUND_AT + 70_000);
      expect(probe.keys()).toEqual([
        probe.baseKey,
        `${probe.baseKey}:b1`,
        `${probe.baseKey}:b1`,
        `${probe.baseKey}:b1`,
      ]);
      expect(await probe.attempt()).toEqual({
        attempts: 4,
        nextAttemptAt: new Date(FIRST_ROUND_AT + 150_000),
        lastErrorKind: "balance_insufficient",
        balanceRetryN: 2,
      });
      expect(balanceInsufficientAlerts(error)).toHaveLength(2);

      // 第 5 次用 :b2
      await probe.runAt(FIRST_ROUND_AT + 150_000);
      expect(probe.keys()[4]).toBe(`${probe.baseKey}:b2`);
      expect(await probe.attempt()).toMatchObject({
        attempts: 5,
        balanceRetryN: 3,
      });
    },
  );

  it.each(refundPaths)(
    "%s：余额不足一路换键到第 15 次仍失败，核对时 PI 上有本分录自家的退款——按 metadata 里的分录 id 认出来（与幂等键无关）：补落那笔、不标失败、不告警（#3776）",
    async (_, path) => {
      const probe = await failingRefund(path, balanceInsufficient);
      const { repo, payments, job, entry, intentId, error } = probe;
      const listRefunds = vi.spyOn(payments, "listRefunds");
      const fourteenthAt = await failToFourteenth(probe);
      // 第 15 把键（:b14）上那次请求网关其实建了退款、只是响应没回来
      listRefunds.mockResolvedValue([
        {
          id: "re_balance_landed",
          paymentIntentId: intentId,
          amount: 500,
          status: "succeeded",
          ledgerEntryId: entry.id,
        },
      ]);

      const fifteenthAt = await failFifteenth(probe, fourteenthAt);

      expect(probe.keys()).toEqual(balanceKeys(probe.baseKey, 15));
      // 核对恰好一次，查的是出错的这笔 PI；补落的是网关上那笔退款
      expect(listRefunds.mock.calls).toEqual([[intentId]]);
      expect(await probe.persisted()).toEqual([
        [entry.id, intentId, 500, "re_balance_landed"],
      ]);
      expect(await probe.attempt()).toBeNull();
      // 没有失败：没有事件、没有 refund-failed；余额不足告警只有第一行
      expect(await repo.listGatewayRefundEvents()).toEqual([]);
      expect(refundFailedAlerts(error)).toEqual([]);
      expect(balanceInsufficientAlerts(error)).toHaveLength(1);
      expect(notificationsOf(probe.notifier)).toEqual([
        { userId: "r1", event: { kind: "jobRefunded", jobId: job.id } },
      ]);

      // 分录退完了：下一轮不再调网关、不再核对
      await probe.runAt(fifteenthAt + HOUR_MS);
      expect(probe.entryCallCount()).toBe(15);
      expect(listRefunds).toHaveBeenCalledTimes(1);
    },
  );

  it.each(refundPaths)(
    "%s：派发前批量读换键计数抛错——不猜键：读抛出去、这一轮不调网关，不记次数、不调告警、不打失败日志；读恢复后按原来的计数换到 :b1，充值后的网关放行（#3776）",
    async (_, path) => {
      const probe = await failingRefund(path, balanceInsufficient);
      const { payments, error } = probe;
      await failFirst(probe);
      const firstRoundLines = refundLogLines(error);
      payments.clearRefundRejections();

      const listAttempts = vi
        .spyOn(probe.repo, "listRefundDispatchAttempts")
        .mockRejectedValue(new Error("db down"));
      const secondAt = FIRST_ROUND_AT + 10_000;
      await expect(probe.runAt(secondAt)).rejects.toThrow("db down");
      listAttempts.mockRestore();

      // 猜小了会回到换过的键：那一把如果其实已经把钱退出去，再换到下
      // 一把就是重复退款。所以读不到就不派发，退避记录原样
      expect(probe.keys()).toEqual([probe.baseKey]);
      expect(await probe.attempt()).toEqual({
        attempts: 1,
        nextAttemptAt: new Date(secondAt),
        lastErrorKind: "balance_insufficient",
        balanceRetryN: 1,
      });
      expect(refundLogLines(error)).toEqual(firstRoundLines);
      expect(await probe.persisted()).toEqual([]);

      // 读恢复：接着原来的计数换到 :b1，不重用被答过余额不足的原键
      await probe.runAt(secondAt + 1_000);
      expect(probe.keys()).toEqual([probe.baseKey, `${probe.baseKey}:b1`]);
      expect(await probe.persisted()).toEqual([
        [
          probe.entry.id,
          probe.intentId,
          500,
          expect.stringMatching(/^refund-\d+$/),
        ],
      ]);
      expect(await probe.attempt()).toBeNull();
    },
  );

  it.each(refundPaths)(
    "%s：两个调度进程同一轮都用原键拿到余额不足——换键计数只推到 1，下一轮用 :b1，不跳过没试过的键（#3776 人审，#3298 多实例）",
    async (_, path) => {
      const probe = await failingRefund(path, balanceInsufficient);
      const { repo, payments } = probe;
      // 两个规则实例共用同一个 repo 与网关替身，模拟多实例并发派发同一
      // 分录（#3298）：派发前不加锁。网关替身把两次调用拦在一起，保证两
      // 边都先读到计数 0、用原键调网关，再各自记余额不足
      const p1 = refundDispatchRule({ repo, payments });
      const p2 = refundDispatchRule({ repo, payments });
      const realRefund = FakePaymentGateway.prototype.refund;
      let release!: () => void;
      const bothCalled = new Promise<void>((resolve) => {
        release = resolve;
      });
      let arrived = 0;
      const gate = async (input: Parameters<typeof realRefund>[0]) => {
        arrived += 1;
        if (arrived === 2) release();
        await bothCalled;
        return realRefund.call(payments, input);
      };
      vi.mocked(payments.refund)
        .mockImplementationOnce(gate)
        .mockImplementationOnce(gate);
      const firstAt = new Date(FIRST_ROUND_AT);
      probe.clock.set(firstAt);
      await Promise.all([p1(firstAt), p2(firstAt)]);

      expect(probe.keys()).toEqual([probe.baseKey, probe.baseKey]);
      // 两次失败都记上次数，但答余额不足的都是原键（第 0 把）：计数只
      // 推到 1。旧写法在库里的值上各 +1 会推到 2，下一轮跳过 :b1 直接
      // 用一把从没试过的 :b2
      expect(await probe.attempt()).toMatchObject({
        attempts: 2,
        lastErrorKind: "balance_insufficient",
        balanceRetryN: 1,
      });

      // 充值后下一轮：换到 :b1，退款照常落库
      payments.clearRefundRejections();
      await probe.runAt(FIRST_ROUND_AT + HOUR_MS);
      expect(probe.keys()).toEqual([
        probe.baseKey,
        probe.baseKey,
        `${probe.baseKey}:b1`,
      ]);
      expect(await probe.persisted()).toEqual([
        [
          probe.entry.id,
          probe.intentId,
          500,
          expect.stringMatching(/^refund-\d+$/),
        ],
      ]);
    },
  );

  /**
   * 多来源分录的人审 N1 情形：Top-up X（可退 1_262）在前、首次付款 Y 在
   * 后，分录 2_000 拆成 X 1_262 + Y 738。换键计数按分录记：X 被答过一次
   * 余额不足之后，两个来源的幂等键都带同一个 :b<n>。先跑第 1 轮（X 余额
   * 不足，计数推到 1），再「充值」
   */
  async function topUpAndInitialAfterBalance() {
    const ctx = await setup();
    const paid = await publishPaid(ctx.marketplace, ctx.payments, "r1");
    const jobId = paid.job.id;
    const topUpX = await applyPaidTopUp(
      ctx.repo,
      ctx.payments,
      jobId,
      10_000,
      { amount: 1_200, fee: 62 },
      // Top-up 在分录产生（NOW）之前生效：分录走拆分路径
      new Date(NOW.getTime() - 60_000),
    );
    const initialY = paid.intentId;
    const entry = await appendRefundEntry(ctx.repo, jobId, "r1", 2_000);
    ctx.payments.rejectRefundsFor(
      topUpX.paymentIntentId,
      new RefundBalanceInsufficientError("balance_insufficient"),
    );
    const error = spyConsoleError();
    const realRefund = FakePaymentGateway.prototype.refund;
    const refundCalls = vi.spyOn(ctx.payments, "refund");
    /** 某个来源第 n 把键：n = 0 是原键 */
    const keyOf = (paymentIntentId: string, n: number) =>
      `${entry.id}:${paymentIntentId}${n > 0 ? `:b${n}` : ""}`;
    /** 调网关的入参，按调用顺序 */
    const calls = () =>
      refundCalls.mock.calls.map(([input]) => [
        input.paymentIntentId,
        input.amount,
        input.idempotencyKey,
      ]);
    /** 网关侧真实建出的退款：[PI, 金额, 幂等键]，按建出的顺序 */
    const gatewayRefunds = () =>
      ctx.payments.refunds.map((refund) => [
        refund.paymentIntentId,
        refund.amount,
        refund.idempotencyKey,
      ]);
    /** 账上落了的 parts：[PI, 金额] */
    const parts = async () =>
      (await ctx.repo.listGatewayRefundParts([jobId])).map((part) => [
        part.paymentIntentId,
        part.amount,
      ]);
    const runAt = async (at: number) => {
      ctx.clock.set(new Date(at));
      await ctx.marketplace.advanceToNow();
    };

    // 第 1 轮：X 用原键被答余额不足，换键计数推到 1
    await runAt(FIRST_ROUND_AT);
    expect(calls()).toEqual([[topUpX.paymentIntentId, 1_262, keyOf(topUpX.paymentIntentId, 0)]]);
    expect(await ctx.repo.getRefundDispatchAttempt(entry.id)).toEqual({
      attempts: 1,
      nextAttemptAt: new Date(FIRST_ROUND_AT + 10_000),
      lastErrorKind: "balance_insufficient",
      balanceRetryN: 1,
    });
    // 充值：网关不再报余额不足（X 原键上缓存的拒绝还在，同 Stripe）
    ctx.payments.clearRefundRejections();
    return {
      ...ctx,
      jobId,
      entry,
      topUpX,
      initialY,
      error,
      realRefund,
      keyOf,
      calls,
      gatewayRefunds,
      parts,
      runAt,
    };
  }

  /** 两种情形里整条分录退完之后应有的样子：网关与账上各一笔、键不回退 */
  async function expectEachSourceRefundedOnce(probe: Awaited<ReturnType<typeof topUpAndInitialAfterBalance>>) {
    const { topUpX, initialY, keyOf } = probe;
    const xKey1 = keyOf(topUpX.paymentIntentId, 1);
    const yKey1 = keyOf(initialY, 1);
    // 网关上每个来源只有一笔退款，都是 :b1 那把键建出来的：Y 的原键从
    // 没用过（第 1 轮失败的是 X）
    expect(probe.gatewayRefunds()).toEqual([
      [topUpX.paymentIntentId, 1_262, xKey1],
      [initialY, 738, yKey1],
    ]);
    expect(await probe.parts()).toEqual([
      [topUpX.paymentIntentId, 1_262],
      [initialY, 738],
    ]);
    // 整条分录退完，退避记录才清掉
    expect(await probe.repo.getRefundDispatchAttempt(probe.entry.id)).toBeNull();
    // 没转失败：没有事件、没有 refund-failed 告警
    expect(await probe.repo.listGatewayRefundEvents()).toEqual([]);
    expect(refundFailedAlerts(probe.error)).toEqual([]);
    expect(notificationsOf(probe.notifier)).toEqual([
      { userId: "r1", event: { kind: "jobRefunded", jobId: probe.jobId } },
    ]);
  }

  it("多来源分录：X 余额不足后用 :b1 退成，Y 用 :b1 在网关上已退成但调用超时——退避记录留在计数 1，下一轮 Y 仍用 :b1 重放补落记录；X、Y 在网关上各只有一笔退款，键不回退（#3776 人审 N1）", async () => {
    const probe = await topUpAndInitialAfterBalance();
    const { repo, payments, entry, jobId, topUpX, initialY, error, keyOf } =
      probe;
    const xKey1 = keyOf(topUpX.paymentIntentId, 1);
    const yKey1 = keyOf(initialY, 1);

    // 第 2 轮：X 用 :b1 退成、落 part。Y 用 :b1 在网关上也建出了退款，
    // 但调用方拿到的是超时（钱可能其实已经退出去）
    let timedOut = false;
    vi.mocked(payments.refund).mockImplementation(async (input) => {
      const result = await probe.realRefund.call(payments, input);
      if (input.paymentIntentId === initialY && !timedOut) {
        timedOut = true;
        throw new Error("gateway timeout");
      }
      return result;
    });
    const secondAt = FIRST_ROUND_AT + 10_000;
    await probe.runAt(secondAt);
    expect(probe.calls()).toEqual([
      [topUpX.paymentIntentId, 1_262, keyOf(topUpX.paymentIntentId, 0)],
      [topUpX.paymentIntentId, 1_262, xKey1],
      [initialY, 738, yKey1],
    ]);
    // 账上只落了 X 的 part；Y 在网关上有一笔、账上还没有
    expect(await probe.parts()).toEqual([[topUpX.paymentIntentId, 1_262]]);
    expect(error.mock.calls.map(([message]) => String(message))).toContain(
      `refund dispatch failed for entry ${entry.id} (job ${jobId}, paymentIntent ${initialY}): Error`,
    );
    // X 落了 part 不能把整条分录的退避记录清掉（Y 还没退完）；Y 的超时
    // 重新记的这一行，换键计数也必须还在 1——落回 0 的话下一轮 Y 会用
    // 从没用过的原键，而 :b1 那笔钱已经退了
    expect(await repo.getRefundDispatchAttempt(entry.id)).toEqual({
      attempts: 2,
      nextAttemptAt: new Date(secondAt + 20_000),
      lastErrorKind: "Error",
      balanceRetryN: 1,
    });

    // 第 3 轮：只重试 Y，用的还是 :b1——网关重放那笔已建出的退款
    await probe.runAt(secondAt + 20_000);
    expect(probe.calls()).toEqual([
      [topUpX.paymentIntentId, 1_262, keyOf(topUpX.paymentIntentId, 0)],
      [topUpX.paymentIntentId, 1_262, xKey1],
      [initialY, 738, yKey1],
      [initialY, 738, yKey1],
    ]);
    await expectEachSourceRefundedOnce(probe);
  });

  it("多来源分录：X 余额不足后用 :b1 退成，Y 用 :b1 在网关上退成了、但落 part 失败——退避记录不清，下一轮 Y 仍用 :b1 重放补落记录；X、Y 在网关上各只有一笔退款，键不回退（#3776 人审 N1）", async () => {
    const probe = await topUpAndInitialAfterBalance();
    const { repo, payments, entry, jobId, topUpX, initialY, error, keyOf } =
      probe;
    const xKey1 = keyOf(topUpX.paymentIntentId, 1);
    const yKey1 = keyOf(initialY, 1);

    // 第 2 轮：X 的 part 落库成功；Y 在网关上退成了，轮到它落 part 时
    // 数据库报错（X 那次放行，Y 那次失败）
    const realRecord = repo.recordGatewayRefundPart.bind(repo);
    vi.spyOn(repo, "recordGatewayRefundPart")
      .mockImplementationOnce((input) => realRecord(input))
      .mockRejectedValueOnce(new Error("db down"));
    const secondAt = FIRST_ROUND_AT + 10_000;
    await probe.runAt(secondAt);
    expect(probe.calls()).toEqual([
      [topUpX.paymentIntentId, 1_262, keyOf(topUpX.paymentIntentId, 0)],
      [topUpX.paymentIntentId, 1_262, xKey1],
      [initialY, 738, yKey1],
    ]);
    expect(await probe.parts()).toEqual([[topUpX.paymentIntentId, 1_262]]);
    expect(error.mock.calls.map(([message]) => String(message))).toContain(
      `refund succeeded but record failed for entry ${entry.id} (job ${jobId}, paymentIntent ${initialY}, reference ${payments.refunds[1]?.reference}): Error`,
    );
    // X 落了 part 不能把整条分录的退避记录清掉：Y 的 :b1 那笔钱已经退
    // 了，记录一清，下一轮 Y 就按计数 0 用从没用过的原键再退一次。这
    // 种情形没有新的失败可记，全靠这一行没被清
    expect(await repo.getRefundDispatchAttempt(entry.id)).toEqual({
      attempts: 1,
      nextAttemptAt: new Date(FIRST_ROUND_AT + 10_000),
      lastErrorKind: "balance_insufficient",
      balanceRetryN: 1,
    });

    // 第 3 轮（下次时间已过）：只重试 Y，用的还是 :b1——网关重放那笔
    // 已建出的退款
    await probe.runAt(secondAt + 60_000);
    expect(probe.calls()).toEqual([
      [topUpX.paymentIntentId, 1_262, keyOf(topUpX.paymentIntentId, 0)],
      [topUpX.paymentIntentId, 1_262, xKey1],
      [initialY, 738, yKey1],
      [initialY, 738, yKey1],
    ]);
    await expectEachSourceRefundedOnce(probe);
  });

  it("多来源分录：X 的份额重试超限转失败之后 Y 还没退——退避记录不清；Y 在网关上退成了、但落 part 失败，下一轮 Y 仍用同一把键重放补落记录，Y 在网关上只有一笔退款（#3776 人审 N1）", async () => {
    const probe = await topUpAndInitialAfterBalance();
    const { repo, payments, entry, jobId, topUpX, initialY, error, keyOf } =
      probe;
    const xKey1 = keyOf(topUpX.paymentIntentId, 1);

    // 把 X 的失败次数推到离上限只差一次（第 1 轮已记 1 次）；这一轮 X
    // 仍被答余额不足
    for (let i = 0; i < 13; i += 1) {
      await repo.recordRefundDispatchAttempt({
        ledgerEntryId: entry.id,
        jobId,
        nextAttemptAt: new Date(FIRST_ROUND_AT + 10_000),
        errorKind: "balance_insufficient",
        at: new Date(NOW),
        balanceRetryNUsed: 1,
      });
    }
    payments.rejectRefundsFor(
      topUpX.paymentIntentId,
      new RefundBalanceInsufficientError("balance_insufficient"),
    );

    // 第 2 轮：X 第 15 次失败，核对后转失败、落一条失败的 part——分录
    // 还没退完（Y 的 738 没退），退避记录不清。接着退 Y：X 这次被答余
    // 额不足，计数已推到 2，Y 的键跟着带 :b2（不是轮初的 :b1——下一轮
    // 也是按计数 2 算，两轮必须用同一把键）。Y 在网关上退成了，轮到它
    // 落 part 时数据库报错
    const realRecord = repo.recordGatewayRefundPart.bind(repo);
    vi.spyOn(repo, "recordGatewayRefundPart")
      .mockImplementationOnce((input) => realRecord(input))
      .mockRejectedValueOnce(new Error("db down"));
    const secondAt = FIRST_ROUND_AT + 10_000;
    await probe.runAt(secondAt);
    const failedReference = `retry_exhausted_${entry.id}_${secondAt}`;
    const yKey2 = keyOf(initialY, 2);
    expect(probe.calls()).toEqual([
      [topUpX.paymentIntentId, 1_262, keyOf(topUpX.paymentIntentId, 0)],
      [topUpX.paymentIntentId, 1_262, xKey1],
      [initialY, 738, yKey2],
    ]);
    expect(refundFailedAlerts(error)).toEqual([
      `[ops-alert] refund-failed refundId=${failedReference} paymentIntentId=${topUpX.paymentIntentId} origin=platform`,
    ]);
    expect(await probe.parts()).toEqual([
      [topUpX.paymentIntentId, 1_262],
    ]);
    // 网关上 X 没建出退款（一直是余额不足），Y 有一笔
    expect(probe.gatewayRefunds()).toEqual([[initialY, 738, yKey2]]);
    // 分录没退完：退避记录留着（失败次数已到上限），换键计数也还在
    // 这一轮推到的 2——清掉的话下一轮 Y 按计数 0 用从没用过的原键把
    // 738 再退一次
    expect(await repo.getRefundDispatchAttempt(entry.id)).toEqual({
      attempts: 15,
      nextAttemptAt: new Date(secondAt + HOUR_MS),
      lastErrorKind: "balance_insufficient",
      balanceRetryN: 2,
    });

    // 第 3 轮（下次时间已过）：失败的 X 不再调网关，只重试 Y，用的还
    // 是 :b2——网关重放那笔已建出的退款。整条分录记满，退避记录才清
    await probe.runAt(secondAt + HOUR_MS);
    expect(probe.calls()).toEqual([
      [topUpX.paymentIntentId, 1_262, keyOf(topUpX.paymentIntentId, 0)],
      [topUpX.paymentIntentId, 1_262, xKey1],
      [initialY, 738, yKey2],
      [initialY, 738, yKey2],
    ]);
    expect(probe.gatewayRefunds()).toEqual([[initialY, 738, yKey2]]);
    expect(await probe.parts()).toEqual([
      [topUpX.paymentIntentId, 1_262],
      [initialY, 738],
    ]);
    expect(await repo.getRefundDispatchAttempt(entry.id)).toBeNull();
  });
});
