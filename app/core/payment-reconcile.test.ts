// paymentReconcileRule 的待付款超时对账行为（#1033，#861 人的决定
// Q1=A、Q2=A1）：pendingPayment 超 min(Time Window 开始, 进入待付款 + 24h)
// 后，向网关查 PaymentIntent 的实际状态兜底推进——succeeded 走
// confirmJobPayment，requires_payment_method / canceled 走
// failJobPayment，其余状态不动。规则经 createMarketplace 的 dueRules
// 注入，在 advanceToNow 的 exclusive("advance") 锁里执行，测试用
// FakeClock 推进后调 advanceToNow 验证（结构同 job-expiry.test.ts，但
// 不包 withInstantPayment——Job 要停在 pendingPayment 才轮得到本规则）。
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  FakeClock,
  FakeNotifier,
  FakePaymentGateway,
  FakeSmsSender,
  InMemoryPhotoStore,
  InMemoryRepository,
} from "./fakes";
import { jobExpiryRule } from "./job-expiry";
import type { PublishJobInput } from "./marketplace";
import { createMarketplace } from "./marketplace";
import { PAYMENT_FAILURE_REASONS } from "./marketplace/jobs";
import { failureReasonForSettledIntent, paymentReconcileRule } from "./payment-reconcile";
import { countingProxy } from "../test/counting-proxy";
import type { InMemoryRepository as Repo } from "./fakes";
import type { Job, PaymentIntentInfo } from "./ports";
// 发布路径的支付手续费保持 0（#2959 前的口径）：账本/金额断言多数是两
// 笔口径写的；带 paymentFee 的记录走 #2958/#2959 专用用例。
import { useZeroPaymentFee } from "../test/fee-rate-fixtures";

const NOW = new Date("2026-12-08T08:00:00.000Z");
// Time Window 开始早于「发布 + 24h」（当天 20:00 vs 次日 08:00）：
// 超时边界是 Time Window 开始时间。
const EARLY_START = new Date("2026-12-08T20:00:00.000Z");
// Time Window 开始（12-12）晚于「发布 + 24h」：超时边界是发布 + 24h。
const LATE_START = new Date("2026-12-12T08:00:00.000Z");
const PUBLISH_PLUS_24H = new Date("2026-12-09T08:00:00.000Z");

async function setup() {
  const clock = new FakeClock(NOW);
  const repo = new InMemoryRepository();
  await useZeroPaymentFee(repo);
  const payments = new FakePaymentGateway();
  const notifier = new FakeNotifier();
  const marketplace = createMarketplace({
    clock,
    repo,
    payments,
    notifier,
    photos: new InMemoryPhotoStore(),
    sms: new FakeSmsSender(),
    // settle 懒取 marketplace：规则只在 advanceToNow 时执行，那时变量
    // 已赋值（生产接线 marketplace.server.ts 同款写法）
    dueRules: [
      paymentReconcileRule({ repo, payments, settle: () => marketplace }),
      jobExpiryRule({ repo, notifier }),
    ],
  });
  return { clock, repo, payments, marketplace };
}

function publishInput(requesterId: string, start: Date): PublishJobInput {
  return {
    requesterId,
    title: "Move a fridge",
    description: { text: "Fridge move", lang: "en" },
    // plumbing 预置跟随全局（#2884），生效费率 5% + $0：10000 的 Service Fee = 500
    price: 10_000,
    categoryId: "plumbing",
    timeWindow: {
      start,
      end: new Date(start.getTime() + 4 * 3600_000),
    },
  };
}

function intentFor(
  payments: FakePaymentGateway,
  jobId: string,
): PaymentIntentInfo {
  const intent = payments.paymentIntents.find((item) => item.jobId === jobId);
  if (intent === undefined) {
    throw new Error(`payment intent for job ${jobId} not found`);
  }
  return intent;
}

/** console.error 里 [ops-alert] 前缀的行（confirm / fail 出错也会打日志）。 */
function opsAlertLines(spy: { mock: { calls: unknown[][] } }): string[] {
  return spy.mock.calls
    .map((call) => call.join(" "))
    .filter((line) => line.startsWith("[ops-alert]"));
}

/** 手动落一张 pendingPayment 的 Job：start 可选（默认 EARLY_START）。 */
function noIntentJob(
  status: "no-record" | "record-without-intent",
  start: Date = EARLY_START,
  // 支付手续费（#2958）：收费接入前的核对口径用 paymentFee > 0 的记录造。
  paymentFee?: number,
) {
  return async (repo: Repo) => {
    const job = {
      requesterId: "r1",
      title: "Move a fridge",
      description: { text: "Fridge move", lang: "en" },
      price: 10_000,
      timeWindow: {
        start,
        end: new Date(start.getTime() + 4 * 3600_000),
      },
      status: "pendingPayment" as const,
      publishedAt: NOW,
    };
    return status === "no-record"
      ? repo.saveJob(job)
      : repo.saveJobAwaitingPayment(job, {
          price: 10_000,
          fee: 530,
          ...(paymentFee === undefined ? {} : { paymentFee }),
        });
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("paymentReconcileRule（advanceToNow 注入 dueRules）", () => {
  it("超时的 pendingPayment Job 网关显示 succeeded：转 open、按付款记录记两笔账（Secured Amount + Service Fee）", async () => {
    const { clock, repo, payments, marketplace } = await setup();
    // LATE_START：截止时间是发布 + 24h（早于 Time Window），确认成
    // open 后同一轮的 jobExpiryRule 不会接手，能单独断言本规则的结果
    const job = await marketplace.publishJob(publishInput("r1", LATE_START));
    await payments.succeed(intentFor(payments, job.id).id);

    clock.set(PUBLISH_PLUS_24H);
    await marketplace.advanceToNow();

    expect((await marketplace.getJob(job.id))?.status).toBe("open");
    expect(
      (await repo.listLedgerEntries()).map((e) => [
        e.from,
        e.to,
        e.amount,
        e.memo,
      ]),
    ).toEqual([
      ["REQUESTER:r1", `SECURED:${job.id}`, 10_000, "Secured Amount"],
      ["REQUESTER:r1", "FEE", 500, "Service Fee"],
    ]);
  });

  it("窄读（#3618）：候选只经 listJobsByStatus(\"pendingPayment\") 取、listJobs 0 次；不在候选状态或未到期的单不被读到，对账结果与没有这些单时逐项相同", async () => {
    const { repo, payments, marketplace } = await setup();
    // LATE_START：截止时间是发布 + 24h（同上一条用例），confirm 成 open
    // 后同轮的 jobExpiryRule 不会接手
    const job = await marketplace.publishJob(publishInput("r1", LATE_START));
    await payments.succeed(intentFor(payments, job.id).id);
    // 噪声单 repo 直存：grabbed（已被人抢走）/ cancelled / expired / open
    // 的截止时间（min(发布 + 24h, start)）都已到，只是 status 不在窄读候选里
    const saveNoise = (status: "grabbed" | "cancelled" | "expired" | "open") =>
      repo.saveJob({
        requesterId: "r1",
        title: "Noise",
        description: { text: "Noise", lang: "en" },
        price: 10_000,
        timeWindow: {
          start: EARLY_START,
          end: new Date(EARLY_START.getTime() + 4 * 3600_000),
        },
        status,
        publishedAt: NOW,
      });
    const grabbed = await saveNoise("grabbed");
    const cancelled = await saveNoise("cancelled");
    const expiredNoise = await saveNoise("expired");
    const openNoise = await saveNoise("open");
    // 还没到期的 pendingPayment（有付款记录、还没有 intent）：窄读会带回
    // （status 就是候选状态），截止时间（publishedAt + 24h）在推进时刻
    // 之后，规则端的到期判定必须跳过它——删掉判定它会被误对账（无
    // intent 时打 no-intent 告警），本用例变红
    const notDue = await repo.saveJobAwaitingPayment(
      {
        requesterId: "r1",
        title: "Not due yet",
        description: { text: "Noise", lang: "en" },
        price: 10_000,
        timeWindow: {
          start: LATE_START,
          end: new Date(LATE_START.getTime() + 4 * 3600_000),
        },
        status: "pendingPayment",
        publishedAt: new Date(NOW.getTime() + 3600_000),
      },
      { price: 10_000, fee: 500 },
    );

    const byStatusSpy = vi.spyOn(repo, "listJobsByStatus");
    const lookups = vi.spyOn(payments, "getPaymentIntent");
    const alert = vi.spyOn(console, "error").mockImplementation(() => {});
    const counted = countingProxy(repo);
    counted.reset();
    // 只把 proxy 交给被测规则：setup 里 marketplace 还挂着 jobExpiryRule、
    // advance 里还有内置 remindExpiryDue，同一个 repo 走 advance 会重复计数
    await paymentReconcileRule({
      repo: counted.proxy,
      payments,
      settle: () => marketplace,
    })(PUBLISH_PLUS_24H);

    // 整表读 0 次；窄读恰好 1 次、只按 pendingPayment 取
    expect(counted.calls.listJobs).toBeUndefined();
    expect(counted.calls.listJobsByStatus).toBe(1);
    expect(byStatusSpy).toHaveBeenCalledTimes(1);
    expect(byStatusSpy.mock.calls[0]![0]).toBe("pendingPayment");
    // 窄读返回值里没有噪声单：候选内的只有 due 单与还没到期的单
    const candidates: Job[] = await byStatusSpy.mock.results[0]!.value;
    expect(candidates.map((candidate) => candidate.id)).toEqual([
      job.id,
      notDue.id,
    ]);

    // 对账结果与没有噪声单时逐项相同：due 单确认收款转 open
    expect((await marketplace.getJob(job.id))?.status).toBe("open");
    // 网关查 intent 恰好 1 次、只查 due 单的：噪声单没被读、没到期的单
    // 被到期判定跳过，都不发生对账调用
    expect(lookups).toHaveBeenCalledTimes(1);
    expect(lookups.mock.calls[0]![0]).toBe(intentFor(payments, job.id).id);
    // 没有对账告警：没到期的单没被误处理（无 intent 的单被错误推进会
    // 打 payment-reconcile-no-intent）
    expect(opsAlertLines(alert)).toEqual([]);
    // 噪声单原样：状态没被碰
    expect((await marketplace.getJob(grabbed.id))?.status).toBe("grabbed");
    expect((await marketplace.getJob(cancelled.id))?.status).toBe("cancelled");
    expect((await marketplace.getJob(expiredNoise.id))?.status).toBe("expired");
    expect((await marketplace.getJob(openNoise.id))?.status).toBe("open");
    expect((await marketplace.getJob(notDue.id))?.status).toBe("pendingPayment");
    // 账本分录与没有噪声单时逐项相同：恰好 due 单的两笔托管账
    expect(
      (await repo.listLedgerEntries()).map((e) => [
        e.from,
        e.to,
        e.amount,
        e.memo,
      ]),
    ).toEqual([
      ["REQUESTER:r1", `SECURED:${job.id}`, 10_000, "Secured Amount"],
      ["REQUESTER:r1", "FEE", 500, "Service Fee"],
    ]);
  });

  it("succeeded 结算后再推进一轮、再以 webhook 同款调用重放：账本仍只有两笔（幂等靠状态条件转移）", async () => {
    const { clock, repo, payments, marketplace } = await setup();
    const job = await marketplace.publishJob(publishInput("r1", LATE_START));
    const intent = intentFor(payments, job.id);
    await payments.succeed(intent.id);

    clock.set(PUBLISH_PLUS_24H);
    await marketplace.advanceToNow();

    // 时间推 1ms 再推进一轮（同一时刻会因「时钟不动」短路）：
    // Job 已不是 pendingPayment，规则不重复处理
    clock.advance(1);
    await marketplace.advanceToNow();
    // webhook 重放同款调用（payments.stripe.webhook 对 succeeded 事件
    // 就是 confirmJobPayment(jobId, intentId)）
    await marketplace.confirmJobPayment(job.id, intent.id);

    expect((await marketplace.getJob(job.id))?.status).toBe("open");
    expect(await repo.listLedgerEntries()).toHaveLength(2);
  });

  it.each([
    {
      label:
        "requires_payment_method（没付过款 / 在线被拒后一直没付 / 支付失败后回到初始态）",
      reason: "card_declined",
      toFailed: async (payments: FakePaymentGateway, jobId: string) => {
        // Fake 网关发布出来的意图本来就是 requires_payment_method
        void intentFor(payments, jobId);
      },
    },
    {
      label: "canceled",
      reason: "payment_canceled",
      toFailed: (payments: FakePaymentGateway, jobId: string) =>
        payments.fail(intentFor(payments, jobId).id),
    },
  ])(
    "$label：转 paymentFailed、写原因码 $reason、不记账（Job 不发布，资金没动）",
    async ({ toFailed, reason }) => {
      const { clock, repo, payments, marketplace } = await setup();
      const job = await marketplace.publishJob(publishInput("r1", EARLY_START));
      await toFailed(payments, job.id);

      clock.set(EARLY_START);
      await marketplace.advanceToNow();

      expect((await marketplace.getJob(job.id))?.status).toBe("paymentFailed");
      const payment = await repo.getJobPayment(job.id);
      expect(payment?.status).toBe("failed");
      expect(payment?.failureReason).toBe(reason);
      expect(await repo.listLedgerEntries()).toEqual([]);
    },
  );

  it("PAYMENT_FAILURE_REASONS 白名单含对账写入的 payment_canceled（#3342）", () => {
    expect(PAYMENT_FAILURE_REASONS).toContain("payment_canceled");
  });

  it.each(["processing", "requires_action", "requires_confirmation"] as const)(
    "%s：保持 pendingPayment、不记账、不打告警，下一轮再查",
    async (status) => {
      const { clock, repo, payments, marketplace } = await setup();
      const job = await marketplace.publishJob(publishInput("r1", EARLY_START));
      intentFor(payments, job.id).status = status;
      const alert = vi.spyOn(console, "error").mockImplementation(() => {});

      clock.set(EARLY_START);
      await marketplace.advanceToNow();

      expect((await marketplace.getJob(job.id))?.status).toBe("pendingPayment");
      expect(await repo.listLedgerEntries()).toEqual([]);
      expect(opsAlertLines(alert)).toEqual([]);
    },
  );

  it("paymentFailed 的单不在扫描范围内：网关上意图已 succeeded 也不碰（恢复走 webhook，#519 决定 A）", async () => {
    const { clock, repo, payments, marketplace } = await setup();
    const job = await marketplace.publishJob(publishInput("r1", EARLY_START));
    const intent = intentFor(payments, job.id);
    await marketplace.failJobPayment(job.id, intent.id);
    await payments.succeed(intent.id);
    const lookups = vi.spyOn(payments, "getPaymentIntent");
    const alert = vi.spyOn(console, "error").mockImplementation(() => {});

    clock.set(EARLY_START);
    await marketplace.advanceToNow();

    expect((await marketplace.getJob(job.id))?.status).toBe("paymentFailed");
    expect(await repo.listLedgerEntries()).toEqual([]);
    expect(lookups).not.toHaveBeenCalled();
    expect(opsAlertLines(alert)).toEqual([]);
  });

  it("超时边界是 Time Window 开始时间（早于发布 + 24h 时）：早 1 毫秒不动，到点处理", async () => {
    const { clock, repo, payments, marketplace } = await setup();
    const job = await marketplace.publishJob(publishInput("r1", EARLY_START));
    // 网关已 succeeded：不动只能是因为还没到点
    await payments.succeed(intentFor(payments, job.id).id);

    clock.set(new Date(EARLY_START.getTime() - 1));
    await marketplace.advanceToNow();
    expect((await marketplace.getJob(job.id))?.status).toBe("pendingPayment");
    expect(await repo.listLedgerEntries()).toEqual([]);

    clock.set(EARLY_START);
    await marketplace.advanceToNow();
    // 到点这一轮先被本规则确认成 open（记两笔托管账）；Time Window
    // 同一刻已开始，同一轮排后面的 jobExpiryRule 随即把它转 expired
    // 并整单退款（生产接线同序，见 marketplace.server.test.ts 的用例）
    expect((await marketplace.getJob(job.id))?.status).toBe("expired");
    expect((await repo.listLedgerEntries()).map((e) => e.memo)).toEqual([
      "Secured Amount",
      "Service Fee",
      "Refund Secured Amount",
      "Refund Service Fee",
    ]);
  });

  it("超时边界是进入待付款后 24 小时（Time Window 更晚时）：早 1 毫秒不动，到点处理", async () => {
    const { clock, payments, marketplace } = await setup();
    const job = await marketplace.publishJob(publishInput("r1", LATE_START));
    await payments.succeed(intentFor(payments, job.id).id);

    clock.set(new Date(PUBLISH_PLUS_24H.getTime() - 1));
    await marketplace.advanceToNow();
    expect((await marketplace.getJob(job.id))?.status).toBe("pendingPayment");

    clock.set(PUBLISH_PLUS_24H);
    await marketplace.advanceToNow();
    // 过期规则也不动它：Time Window（12-12）还没开始
    expect((await marketplace.getJob(job.id))?.status).toBe("open");
  });

  it("某张单的 getPaymentIntent 抛错：这张单记一行 payment-reconcile-error 并停在 pendingPayment，同一轮其他单照常处理", async () => {
    const { clock, marketplace, payments } = await setup();
    // LATE_START：健康的单确认成 open 后不被同一轮的过期规则接手
    const broken = await marketplace.publishJob(publishInput("r1", LATE_START));
    const healthy = await marketplace.publishJob(
      publishInput("r2", LATE_START),
    );
    await payments.succeed(intentFor(payments, healthy.id).id);
    const failingIntentId = intentFor(payments, broken.id).id;
    const realGet = payments.getPaymentIntent.bind(payments);
    vi.spyOn(payments, "getPaymentIntent").mockImplementation(async (id) => {
      if (id === failingIntentId) {
        throw new TypeError("gateway unavailable");
      }
      return realGet(id);
    });
    const alert = vi.spyOn(console, "error").mockImplementation(() => {});

    clock.set(PUBLISH_PLUS_24H);
    await marketplace.advanceToNow();

    expect((await marketplace.getJob(broken.id))?.status).toBe("pendingPayment");
    expect((await marketplace.getJob(healthy.id))?.status).toBe("open");
    // 整行等于 jobId + 错误名：不含金额、Requester id 等个人数据
    expect(opsAlertLines(alert)).toEqual([
      `[ops-alert] payment-reconcile-error jobId=${broken.id} error=TypeError`,
    ]);
  });

  it.each([
    {
      label: "没有付款记录",
      save: noIntentJob("no-record"),
      // 记录都没有就没法补记 intent：不去网关按 Job 找
      findByJobCalled: false,
    },
    {
      label: "付款记录还没有 PaymentIntent id",
      save: noIntentJob("record-without-intent"),
      // 会按 Job 查一次网关（找已扣款的意图），网关上也没有 → undefined
      findByJobCalled: true,
    },
  ])(
    "$label：不查意图详情、不改状态，记一行 payment-reconcile-no-intent",
    async ({ save, findByJobCalled }) => {
      const { clock, repo, payments, marketplace } = await setup();
      const job = await save(repo);
      const getSpy = vi.spyOn(payments, "getPaymentIntent");
      const findByJob = vi.spyOn(
        payments,
        "findSucceededPaymentIntentByJob",
      );
      const alert = vi.spyOn(console, "error").mockImplementation(() => {});

      clock.set(EARLY_START);
      await marketplace.advanceToNow();

      expect((await marketplace.getJob(job.id))?.status).toBe("pendingPayment");
      expect(getSpy).not.toHaveBeenCalled();
      expect(findByJob).toHaveBeenCalledTimes(findByJobCalled ? 1 : 0);
      expect(await repo.listLedgerEntries()).toEqual([]);
      expect(opsAlertLines(alert)).toEqual([
        `[ops-alert] payment-reconcile-no-intent jobId=${job.id}`,
      ]);
    },
  );

  // #1034 审查发现的竞态（#1033 上 2026-12-13 的评论）：带 customer 的
  // off_session 扣款在创建意图时同步完成，succeeded webhook 可能比
  // setJobPaymentIntent 落库先到——webhook 对不上记录只告警返回 200，
  // Stripe 不再重投。超时后本规则要按 Job 把已扣款的意图找回来。
  it("付款记录还没落到 intent、网关上该 Job 的意图已 succeeded（webhook 先到的竞态）：补记 intent、转 open、记两笔账、不打告警", async () => {
    const { clock, repo, payments, marketplace } = await setup();
    // LATE_START：截止时间是发布 + 24h（早于 Time Window），确认成
    // open 后不被同一轮的过期规则接手
    const job = await noIntentJob("record-without-intent", LATE_START)(repo);
    // 竞态的终态：网关已创建并扣款成功，库里的付款记录还没有 intent id
    const intent = await payments.createPaymentIntent({
      jobId: job.id,
      amount: 10_530,
    });
    await payments.succeed(intent.id);
    const alert = vi.spyOn(console, "error").mockImplementation(() => {});

    clock.set(PUBLISH_PLUS_24H);
    await marketplace.advanceToNow();

    expect((await marketplace.getJob(job.id))?.status).toBe("open");
    // 补记：付款记录从此带上 intent id，后续 webhook 重放也对得上
    expect((await repo.getJobPayment(job.id))?.paymentIntentId).toBe(
      intent.id,
    );
    expect(
      (await repo.listLedgerEntries()).map((e) => [
        e.from,
        e.to,
        e.amount,
        e.memo,
      ]),
    ).toEqual([
      ["REQUESTER:r1", `SECURED:${job.id}`, 10_000, "Secured Amount"],
      ["REQUESTER:r1", "FEE", 530, "Service Fee"],
    ]);
    expect(opsAlertLines(alert)).toEqual([]);
  });

  it("网关按 Job 找回的意图不属于本单（metadata.jobId 对不上）：不补记、不推进，记一行 payment-reconcile-no-intent", async () => {
    const { clock, repo, payments, marketplace } = await setup();
    const job = await noIntentJob("record-without-intent", LATE_START)(repo);
    const intent = await payments.createPaymentIntent({
      jobId: job.id,
      amount: 10_530,
    });
    await payments.succeed(intent.id);
    // 查询实现漏水（返回了别的单的意图）：规则要自己核对 jobId
    vi.spyOn(payments, "findSucceededPaymentIntentByJob").mockResolvedValue({
      ...intent,
      jobId: "job-not-this-one",
    });
    const alert = vi.spyOn(console, "error").mockImplementation(() => {});

    clock.set(PUBLISH_PLUS_24H);
    await marketplace.advanceToNow();

    expect((await marketplace.getJob(job.id))?.status).toBe("pendingPayment");
    expect((await repo.getJobPayment(job.id))?.paymentIntentId).toBeUndefined();
    expect(await repo.listLedgerEntries()).toEqual([]);
    expect(opsAlertLines(alert)).toEqual([
      `[ops-alert] payment-reconcile-no-intent jobId=${job.id}`,
    ]);
  });

  it("按 Job 找回的意图金额对不上付款记录（Job 价格 + Service Fee）：不补记、不推进，记一行 payment-reconcile-amount-mismatch", async () => {
    const { clock, repo, payments, marketplace } = await setup();
    const job = await noIntentJob("record-without-intent", LATE_START)(repo);
    // 付款记录是 10_000 + 530，网关上这笔只扣了 10_000
    const intent = await payments.createPaymentIntent({
      jobId: job.id,
      amount: 10_000,
    });
    await payments.succeed(intent.id);
    const alert = vi.spyOn(console, "error").mockImplementation(() => {});

    clock.set(PUBLISH_PLUS_24H);
    await marketplace.advanceToNow();

    expect((await marketplace.getJob(job.id))?.status).toBe("pendingPayment");
    expect((await repo.getJobPayment(job.id))?.paymentIntentId).toBeUndefined();
    expect(await repo.listLedgerEntries()).toEqual([]);
    expect(opsAlertLines(alert)).toEqual([
      `[ops-alert] payment-reconcile-amount-mismatch jobId=${job.id}`,
    ]);
  });

  it("付款记录带支付手续费（paymentFee > 0）、按 Job 找回的意图金额等于三项合计：补记 intent、转 open、按付款记录记三笔账（#2958、#2959）", async () => {
    const { clock, repo, payments, marketplace } = await setup();
    // 付款记录三项合计 = 10_000 + 530 + 370 = 10_900；网关意图按同一
    // 口径建（收费接入后发布即如此，#2959）
    const job = await noIntentJob("record-without-intent", LATE_START, 370)(
      repo,
    );
    const intent = await payments.createPaymentIntent({
      jobId: job.id,
      amount: 10_900,
    });
    await payments.succeed(intent.id);
    const alert = vi.spyOn(console, "error").mockImplementation(() => {});

    clock.set(PUBLISH_PLUS_24H);
    await marketplace.advanceToNow();

    expect((await marketplace.getJob(job.id))?.status).toBe("open");
    expect((await repo.getJobPayment(job.id))?.paymentIntentId).toBe(intent.id);
    // 记账按付款记录的 price / fee / paymentFee 三笔（第三笔随 #2959 落地）
    expect(
      (await repo.listLedgerEntries()).map((e) => [e.to, e.amount]),
    ).toEqual([
      [`SECURED:${job.id}`, 10_000],
      ["FEE", 530],
      ["PAYMENT_FEE", 370],
    ]);
    expect(opsAlertLines(alert)).toEqual([]);
  });

  it("付款记录带支付手续费（paymentFee > 0）、按 Job 找回的意图金额只等于 price + fee：不补记、不推进，记一行 payment-reconcile-amount-mismatch（#2958）", async () => {
    const { clock, repo, payments, marketplace } = await setup();
    // 付款记录三项合计 10_900，网关上这笔只扣了 price + fee = 10_530
    const job = await noIntentJob("record-without-intent", LATE_START, 370)(
      repo,
    );
    const intent = await payments.createPaymentIntent({
      jobId: job.id,
      amount: 10_530,
    });
    await payments.succeed(intent.id);
    const alert = vi.spyOn(console, "error").mockImplementation(() => {});

    clock.set(PUBLISH_PLUS_24H);
    await marketplace.advanceToNow();

    expect((await marketplace.getJob(job.id))?.status).toBe("pendingPayment");
    expect((await repo.getJobPayment(job.id))?.paymentIntentId).toBeUndefined();
    expect(await repo.listLedgerEntries()).toEqual([]);
    expect(opsAlertLines(alert)).toEqual([
      `[ops-alert] payment-reconcile-amount-mismatch jobId=${job.id}`,
    ]);
  });

  it("付款记录无 intent、按 Job 查网关抛错（生产没配 Stripe 密钥时即如此）：记 payment-reconcile-error，同一轮其他单照常处理", async () => {
    const { clock, repo, payments, marketplace } = await setup();
    const broken = await noIntentJob("record-without-intent", LATE_START)(repo);
    // 健康单：有 intent 且已扣款，同一轮照常确认
    const healthy = await marketplace.publishJob(
      publishInput("r2", LATE_START),
    );
    await payments.succeed(intentFor(payments, healthy.id).id);
    vi.spyOn(
      payments,
      "findSucceededPaymentIntentByJob",
    ).mockRejectedValueOnce(new TypeError("search unavailable"));
    const alert = vi.spyOn(console, "error").mockImplementation(() => {});

    clock.set(PUBLISH_PLUS_24H);
    await marketplace.advanceToNow();

    expect((await marketplace.getJob(broken.id))?.status).toBe("pendingPayment");
    expect((await marketplace.getJob(healthy.id))?.status).toBe("open");
    expect(opsAlertLines(alert)).toEqual([
      `[ops-alert] payment-reconcile-error jobId=${broken.id} error=TypeError`,
    ]);
  });
});

// failureReasonForSettledIntent 的映射（#3558）：对账与 Stripe webhook
// 判付款失败共用，两边必须写同一个码。
describe("failureReasonForSettledIntent（对账与 webhook 共用的原因码映射）", () => {
  it.each([
    {
      status: "requires_payment_method" as const,
      reason: "card_declined",
    },
    {
      status: "canceled" as const,
      reason: "payment_canceled",
    },
  ])("$status → $reason", ({ status, reason }) => {
    expect(failureReasonForSettledIntent(status)).toBe(reason);
  });

  it.each([
    "requires_confirmation",
    "requires_action",
    "processing",
    "succeeded",
  ] as const)("%s → undefined（不是失败终态，succeeded 走 confirm）", (status) => {
    expect(failureReasonForSettledIntent(status)).toBeUndefined();
  });

  it("canceled 不映射成 gateway_error（confirmJobPayment 的自动退款分支只认 gateway_error，#3342）", () => {
    expect(failureReasonForSettledIntent("canceled")).not.toBe("gateway_error");
  });
});
