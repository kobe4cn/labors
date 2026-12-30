// paymentIntentReplayRule 的离线扣款补存 intent id 行为（#1127，#523 决定
// 1 (c)）：离线扣款时网关已建好 PaymentIntent、但 setJobPaymentIntent 没
// 落库的付款记录，由调度进程在 createdAt 距今不到 24 小时内用同一 jobId
// 幂等键、price + fee 与发布时存下的 customer 重放 createPaymentIntent 拿回
// 同一个 id 补存；达到或超过 24 小时不再重放，只记告警交给人 / webhook。
// 补存成功后，若重放返回的意图状态是 requires_action 或
// requires_payment_method，按发布时口径调 failJobPayment；succeeded /
// processing 不在这里推进。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  FakeClock,
  FakeNotifier,
  FakePaymentGateway,
  FakeSmsSender,
  InMemoryPhotoStore,
  InMemoryRepository,
} from "./fakes";
import { createMarketplace } from "./marketplace";
import { paymentIntentReplayRule } from "./payment-intent-replay";
import { paymentReconcileRule } from "./payment-reconcile";
import { PaymentIntentConflictError, type SavedPaymentMethod } from "./ports";

const NOW = new Date("2026-12-08T08:00:00.000Z");
const HOUR_MS = 60 * 60 * 1000;
const LATE_START = new Date("2026-12-12T08:00:00.000Z");
const EARLY_START = new Date("2026-12-08T20:00:00.000Z");

const SAVED_CUSTOMER: SavedPaymentMethod = {
  customerId: "cus_org_saved_1",
  paymentMethodId: "pm_org_saved_1",
};

async function setup(options?: { withReconcile?: boolean }) {
  const clock = new FakeClock(NOW);
  const repo = new InMemoryRepository();
  const payments = new FakePaymentGateway();
  const notifier = new FakeNotifier();
  const dueRules = [
    paymentIntentReplayRule({ repo, payments, settle: () => marketplace }),
    ...(options?.withReconcile
      ? [paymentReconcileRule({ repo, payments, settle: () => marketplace })]
      : []),
  ];
  const marketplace = createMarketplace({
    clock,
    repo,
    payments,
    notifier,
    photos: new InMemoryPhotoStore(),
    sms: new FakeSmsSender(),
    dueRules,
  });
  return { clock, repo, payments, notifier, marketplace };
}

/** 构造一张卡在 pendingPayment、无 intent id 的 Job（默认带 customer）。 */
async function stuckPendingJob(
  repo: InMemoryRepository,
  options?: {
    requesterId?: string;
    price?: number;
    fee?: number;
    paymentFee?: number;
    customer?: SavedPaymentMethod;
    start?: Date;
  },
) {
  const price = options?.price ?? 10_000;
  const fee = options?.fee ?? 530;
  const start = options?.start ?? LATE_START;
  return repo.saveJobAwaitingPayment(
    {
      requesterId: options?.requesterId ?? "org-1",
      title: "Fix leaking tap",
      description: { text: "Kitchen tap leaks", lang: "en" },
      price,
      timeWindow: {
        start,
        end: new Date(start.getTime() + 4 * HOUR_MS),
      },
      status: "pendingPayment",
      publishedAt: NOW,
    },
    {
      price,
      fee,
      ...(options?.paymentFee === undefined
        ? {}
        : { paymentFee: options.paymentFee }),
      ...(options?.customer === undefined ? {} : { customer: options.customer }),
    },
  );
}

function opsAlertLines(spy: { mock: { calls: unknown[][] } }): string[] {
  return spy.mock.calls
    .map((call) => call.join(" "))
    .filter((line) => line.startsWith("[ops-alert]"));
}

beforeEach(() => {
  // JobPayment.createdAt 写的是 new Date()，只 fake Date 让它和 FakeClock 对齐
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("paymentIntentReplayRule（advanceToNow 注入 dueRules）", () => {
  it("23 小时内的 pending 无 intent 记录：用 jobId、price+fee、存下的 customer 重放并补存同一个 id（processing 不推进状态）", async () => {
    const { clock, repo, payments, notifier, marketplace } = await setup();
    const job = await stuckPendingJob(repo, { customer: SAVED_CUSTOMER });
    // 模拟发布时网关已建好意图、但 setJobPaymentIntent 失败
    const original = await payments.createPaymentIntent({
      jobId: job.id,
      amount: 10_530,
      customer: SAVED_CUSTOMER,
    });
    expect(original.status).toBe("processing");
    const createSpy = vi.spyOn(payments, "createPaymentIntent");
    const alert = vi.spyOn(console, "error").mockImplementation(() => {});

    clock.set(new Date(NOW.getTime() + 23 * HOUR_MS));
    await marketplace.advanceToNow();

    expect(createSpy).toHaveBeenCalledTimes(1);
    // 幂等参数逐字段等于发布时存下的付款记录，含完整的 customer
    expect(createSpy).toHaveBeenCalledWith({
      jobId: job.id,
      amount: 10_530,
      customer: SAVED_CUSTOMER,
    });
    expect(await repo.getJobPayment(job.id)).toMatchObject({
      paymentIntentId: original.id,
      status: "pending",
    });
    expect((await repo.getJobPayment(job.id))?.failureReason).toBeUndefined();
    // processing 不在这里推进，留给 webhook / 超时对账
    expect((await marketplace.getJob(job.id))?.status).toBe("pendingPayment");
    expect(await repo.listLedgerEntries()).toEqual([]);
    expect(notifier.items).toEqual([]);
    expect(opsAlertLines(alert)).toEqual([]);
  });

  it("23 小时内的 pending 无 intent 记录、paymentFee > 0：按三项合计（price + fee + paymentFee）重放并补存同一个 id（#2958）", async () => {
    const { clock, repo, payments, marketplace } = await setup();
    // 付款记录三项合计 = 10_000 + 530 + 370 = 10_900；发布时网关已按
    // 同一口径建好意图、但 setJobPaymentIntent 失败（收费接入后的形状）
    const job = await stuckPendingJob(repo, {
      customer: SAVED_CUSTOMER,
      paymentFee: 370,
    });
    const original = await payments.createPaymentIntent({
      jobId: job.id,
      amount: 10_900,
      customer: SAVED_CUSTOMER,
    });
    const createSpy = vi.spyOn(payments, "createPaymentIntent");
    const alert = vi.spyOn(console, "error").mockImplementation(() => {});

    clock.set(new Date(NOW.getTime() + 23 * HOUR_MS));
    await marketplace.advanceToNow();

    expect(createSpy).toHaveBeenCalledTimes(1);
    // 幂等参数逐字段等于发布时存下的付款记录：金额是三项合计
    expect(createSpy).toHaveBeenCalledWith({
      jobId: job.id,
      amount: 10_900,
      customer: SAVED_CUSTOMER,
    });
    expect(await repo.getJobPayment(job.id)).toMatchObject({
      paymentIntentId: original.id,
      status: "pending",
    });
    expect((await marketplace.getJob(job.id))?.status).toBe("pendingPayment");
    expect(opsAlertLines(alert)).toEqual([]);
  });

  it("距 createdAt 恰好差 1ms 到 24 小时仍重放；达到或超过 24 小时（24h / 25h）不重放，每轮只记一行固定告警（只带 jobId）", async () => {
    const { clock, repo, payments, marketplace } = await setup();
    const almostExpired = await stuckPendingJob(repo, {
      customer: SAVED_CUSTOMER,
    });
    const original = await payments.createPaymentIntent({
      jobId: almostExpired.id,
      amount: 10_530,
      customer: SAVED_CUSTOMER,
    });

    // 24h - 1ms：仍在窗口内，重放并补上 id
    clock.set(new Date(NOW.getTime() + 24 * HOUR_MS - 1));
    await marketplace.advanceToNow();
    expect((await repo.getJobPayment(almostExpired.id))?.paymentIntentId).toBe(
      original.id,
    );

    // 回到 NOW 建另外两张卡住的单，分别测恰好 24h 与 25h
    const at24h = await stuckPendingJob(repo, { customer: SAVED_CUSTOMER });
    const createSpy = vi.spyOn(payments, "createPaymentIntent");
    const alert = vi.spyOn(console, "error").mockImplementation(() => {});

    // 恰好 24 小时：不重放（>= 24h 重放会变成第二笔扣款），只记告警
    clock.set(new Date(NOW.getTime() + 24 * HOUR_MS));
    await marketplace.advanceToNow();

    expect(createSpy).toHaveBeenCalledTimes(0);
    expect((await repo.getJobPayment(at24h.id))?.paymentIntentId).toBeUndefined();
    expect((await marketplace.getJob(at24h.id))?.status).toBe("pendingPayment");
    expect(await repo.listLedgerEntries()).toEqual([]);
    expect(opsAlertLines(alert)).toEqual([
      `[ops-alert] payment-intent-replay-expired jobId=${at24h.id}`,
    ]);

    // 25 小时再跑一轮：仍不重放，每轮都打同一行告警，不泄露 customer / 金额
    alert.mockClear();
    clock.set(new Date(NOW.getTime() + 25 * HOUR_MS));
    await marketplace.advanceToNow();

    expect(createSpy).toHaveBeenCalledTimes(0);
    expect(opsAlertLines(alert)).toEqual([
      `[ops-alert] payment-intent-replay-expired jobId=${at24h.id}`,
    ]);
  });

  it("Organization 之后换绑付款方式：重放仍使用付款记录里发布时存下的 customer，不读当前绑定的卡", async () => {
    const { clock, repo, payments, marketplace } = await setup();
    const org = await repo.createOrganization({
      name: "Acme Ltd",
      nzbn: "9429000000001",
      createdAt: NOW,
    });
    await repo.setOrganizationStripeCustomer(org.id, "cus_org_new");
    await repo.setOrganizationPaymentMethod(org.id, "pm_org_new", null);
    const job = await stuckPendingJob(repo, {
      requesterId: org.id,
      customer: SAVED_CUSTOMER,
    });
    const original = await payments.createPaymentIntent({
      jobId: job.id,
      amount: 10_530,
      customer: SAVED_CUSTOMER,
    });
    const createSpy = vi.spyOn(payments, "createPaymentIntent");

    clock.set(new Date(NOW.getTime() + HOUR_MS));
    await marketplace.advanceToNow();

    expect(createSpy).toHaveBeenCalledTimes(1);
    expect(createSpy).toHaveBeenCalledWith({
      jobId: job.id,
      amount: 10_530,
      customer: SAVED_CUSTOMER,
    });
    expect((await repo.getJobPayment(job.id))?.paymentIntentId).toBe(
      original.id,
    );
  });

  it("没有 customer 的 pending 无 intent 记录（个人在线付款）：24h 内和超 24h 都不碰，不调用网关也不告警", async () => {
    const { clock, repo, payments, marketplace } = await setup();
    const personal = await stuckPendingJob(repo, { requesterId: "r1" });
    const createSpy = vi.spyOn(payments, "createPaymentIntent");
    const alert = vi.spyOn(console, "error").mockImplementation(() => {});

    clock.set(new Date(NOW.getTime() + HOUR_MS));
    await marketplace.advanceToNow();
    clock.set(new Date(NOW.getTime() + 25 * HOUR_MS));
    await marketplace.advanceToNow();

    expect(createSpy).toHaveBeenCalledTimes(0);
    expect(
      (await repo.getJobPayment(personal.id))?.paymentIntentId,
    ).toBeUndefined();
    expect(opsAlertLines(alert)).toEqual([]);
  });

  it("已经补上 intent id 的记录，下一轮推进不再调用网关", async () => {
    const { clock, repo, payments, marketplace } = await setup();
    const job = await stuckPendingJob(repo, { customer: SAVED_CUSTOMER });
    const original = await payments.createPaymentIntent({
      jobId: job.id,
      amount: 10_530,
      customer: SAVED_CUSTOMER,
    });
    const createSpy = vi.spyOn(payments, "createPaymentIntent");

    clock.set(new Date(NOW.getTime() + HOUR_MS));
    await marketplace.advanceToNow();
    expect(createSpy).toHaveBeenCalledTimes(1);
    expect((await repo.getJobPayment(job.id))?.paymentIntentId).toBe(
      original.id,
    );

    // 推进到下一轮：已补上 intent id，网关不再被调用
    clock.set(new Date(NOW.getTime() + 2 * HOUR_MS));
    await marketplace.advanceToNow();
    expect(createSpy).toHaveBeenCalledTimes(1);
  });

  it("逐条 try/catch：单条 createPaymentIntent 抛错不影响同一轮其余条，下一轮重试补上；告警只写 jobId 与错误名", async () => {
    const { clock, repo, payments, marketplace } = await setup();
    const first = await stuckPendingJob(repo, { customer: SAVED_CUSTOMER });
    const second = await stuckPendingJob(repo, { customer: SAVED_CUSTOMER });
    const intentFirst = await payments.createPaymentIntent({
      jobId: first.id,
      amount: 10_530,
      customer: SAVED_CUSTOMER,
    });
    const intentSecond = await payments.createPaymentIntent({
      jobId: second.id,
      amount: 10_530,
      customer: SAVED_CUSTOMER,
    });

    const realCreate = payments.createPaymentIntent.bind(payments);
    let failedOnce = false;
    const createSpy = vi
      .spyOn(payments, "createPaymentIntent")
      .mockImplementation(async (input) => {
        if (input.jobId === first.id && !failedOnce) {
          failedOnce = true;
          throw new TypeError(
            "network down for cus_org_saved_1 pm_org_saved_1 10530",
          );
        }
        return realCreate(input);
      });
    const alert = vi.spyOn(console, "error").mockImplementation(() => {});

    // 第一轮：first 抛错被兜住，second 照常补存
    clock.set(new Date(NOW.getTime() + HOUR_MS));
    await marketplace.advanceToNow();

    expect((await repo.getJobPayment(first.id))?.paymentIntentId).toBeUndefined();
    expect((await repo.getJobPayment(second.id))?.paymentIntentId).toBe(
      intentSecond.id,
    );
    expect(opsAlertLines(alert)).toEqual([
      `[ops-alert] payment-intent-replay-error jobId=${first.id} error=TypeError`,
    ]);

    // 下一轮：只重试 first 并补上，second 不再被调用
    createSpy.mockClear();
    alert.mockClear();
    clock.set(new Date(NOW.getTime() + 2 * HOUR_MS));
    await marketplace.advanceToNow();

    expect(createSpy).toHaveBeenCalledTimes(1);
    expect(createSpy).toHaveBeenCalledWith({
      jobId: first.id,
      amount: 10_530,
      customer: SAVED_CUSTOMER,
    });
    expect((await repo.getJobPayment(first.id))?.paymentIntentId).toBe(
      intentFirst.id,
    );
    expect(opsAlertLines(alert)).toEqual([]);
  });

  it("逐条 try/catch：单条 setJobPaymentIntent 抛错不影响同一轮其余条，下一轮重试补上", async () => {
    const { clock, repo, payments, marketplace } = await setup();
    const first = await stuckPendingJob(repo, { customer: SAVED_CUSTOMER });
    const second = await stuckPendingJob(repo, { customer: SAVED_CUSTOMER });
    const intentFirst = await payments.createPaymentIntent({
      jobId: first.id,
      amount: 10_530,
      customer: SAVED_CUSTOMER,
    });
    const intentSecond = await payments.createPaymentIntent({
      jobId: second.id,
      amount: 10_530,
      customer: SAVED_CUSTOMER,
    });

    const realSet = repo.setJobPaymentIntent.bind(repo);
    let failedOnce = false;
    vi.spyOn(repo, "setJobPaymentIntent").mockImplementation(
      async (jobId, intentId) => {
        if (jobId === first.id && !failedOnce) {
          failedOnce = true;
          throw new RangeError("db transient failure");
        }
        return realSet(jobId, intentId);
      },
    );
    const alert = vi.spyOn(console, "error").mockImplementation(() => {});

    clock.set(new Date(NOW.getTime() + HOUR_MS));
    await marketplace.advanceToNow();

    expect((await repo.getJobPayment(first.id))?.paymentIntentId).toBeUndefined();
    expect((await repo.getJobPayment(second.id))?.paymentIntentId).toBe(
      intentSecond.id,
    );
    expect(opsAlertLines(alert)).toEqual([
      `[ops-alert] payment-intent-replay-error jobId=${first.id} error=RangeError`,
    ]);

    alert.mockClear();
    clock.set(new Date(NOW.getTime() + 2 * HOUR_MS));
    await marketplace.advanceToNow();

    expect((await repo.getJobPayment(first.id))?.paymentIntentId).toBe(
      intentFirst.id,
    );
    expect(opsAlertLines(alert)).toEqual([]);
  });

  it("setJobPaymentIntent 抛 PaymentIntentConflictError：单独告警（只带 jobId）、不推进失败、不拖垮其余条", async () => {
    const { clock, repo, payments, notifier, marketplace } = await setup();
    const conflicted = await stuckPendingJob(repo, {
      customer: SAVED_CUSTOMER,
    });
    const healthy = await stuckPendingJob(repo, { customer: SAVED_CUSTOMER });
    // 故意让 conflicted 返回 requires_payment_method，证明冲突后不会误调 failJobPayment
    payments.declineNextOffSessionPayment("insufficient_funds");
    await payments.createPaymentIntent({
      jobId: conflicted.id,
      amount: 10_530,
      customer: SAVED_CUSTOMER,
    });
    const intentHealthy = await payments.createPaymentIntent({
      jobId: healthy.id,
      amount: 10_530,
      customer: SAVED_CUSTOMER,
    });

    const realSet = repo.setJobPaymentIntent.bind(repo);
    vi.spyOn(repo, "setJobPaymentIntent").mockImplementation(
      async (jobId, intentId) => {
        if (jobId === conflicted.id) {
          throw new PaymentIntentConflictError(jobId, intentId);
        }
        return realSet(jobId, intentId);
      },
    );
    const alert = vi.spyOn(console, "error").mockImplementation(() => {});

    clock.set(new Date(NOW.getTime() + HOUR_MS));
    await marketplace.advanceToNow();

    expect((await repo.getJobPayment(healthy.id))?.paymentIntentId).toBe(
      intentHealthy.id,
    );
    expect((await marketplace.getJob(conflicted.id))?.status).toBe(
      "pendingPayment",
    );
    expect((await repo.getJobPayment(conflicted.id))?.status).toBe("pending");
    expect((await repo.getJobPayment(conflicted.id))?.failureReason).toBeUndefined();
    expect(notifier.items).toEqual([]);
    expect(opsAlertLines(alert)).toEqual([
      `[ops-alert] payment-intent-replay-conflict jobId=${conflicted.id}`,
    ]);
  });

  it("补存成功后重放返回 requires_action：先补 intent id 再调 failJobPayment，Job 转 paymentFailed、reason 为 requires_action", async () => {
    const { clock, repo, payments, notifier, marketplace } = await setup();
    const job = await stuckPendingJob(repo, {
      requesterId: "r1",
      customer: SAVED_CUSTOMER,
    });
    payments.requireActionNextOffSessionPayment();
    const original = await payments.createPaymentIntent({
      jobId: job.id,
      amount: 10_530,
      customer: SAVED_CUSTOMER,
    });
    expect(original.status).toBe("requires_action");
    const alert = vi.spyOn(console, "error").mockImplementation(() => {});

    clock.set(new Date(NOW.getTime() + HOUR_MS));
    await marketplace.advanceToNow();

    expect((await marketplace.getJob(job.id))?.status).toBe("paymentFailed");
    expect(await repo.getJobPayment(job.id)).toMatchObject({
      paymentIntentId: original.id,
      status: "failed",
      failureReason: "requires_action",
    });
    expect(await repo.listLedgerEntries()).toEqual([]);
    expect(
      notifier.items.map((item) => ({ userId: item.userId, event: item.event })),
    ).toEqual([
      { userId: "r1", event: { kind: "jobPaymentFailed", jobId: job.id } },
    ]);
    // 先 setJobPaymentIntent 再 failJobPayment：绝不触发 payment-intent-mismatch
    expect(opsAlertLines(alert)).toEqual([]);
  });

  it("补存成功后重放返回 requires_payment_method：先补 intent id 再调 failJobPayment，Job 转 paymentFailed、reason 为 card_declined（不落原始 declineCode）", async () => {
    const { clock, repo, payments, notifier, marketplace } = await setup();
    const job = await stuckPendingJob(repo, {
      requesterId: "r1",
      customer: SAVED_CUSTOMER,
    });
    payments.declineNextOffSessionPayment("insufficient_funds");
    const original = await payments.createPaymentIntent({
      jobId: job.id,
      amount: 10_530,
      customer: SAVED_CUSTOMER,
    });
    expect(original.status).toBe("requires_payment_method");
    const alert = vi.spyOn(console, "error").mockImplementation(() => {});

    clock.set(new Date(NOW.getTime() + HOUR_MS));
    await marketplace.advanceToNow();

    expect((await marketplace.getJob(job.id))?.status).toBe("paymentFailed");
    expect(await repo.getJobPayment(job.id)).toMatchObject({
      paymentIntentId: original.id,
      status: "failed",
      failureReason: "card_declined",
    });
    expect(await repo.listLedgerEntries()).toEqual([]);
    expect(
      notifier.items.map((item) => ({ userId: item.userId, event: item.event })),
    ).toEqual([
      { userId: "r1", event: { kind: "jobPaymentFailed", jobId: job.id } },
    ]);
    expect(opsAlertLines(alert)).toEqual([]);
  });

  it("webhook 先判失败的单（failed、无原因码）不在重放范围：不补写原因码、也不再建 PaymentIntent（#3558 第 1 步核实现状）", async () => {
    const { clock, repo, payments, notifier, marketplace } = await setup();
    const job = await stuckPendingJob(repo, {
      customer: SAVED_CUSTOMER,
    });
    // 旧 webhook 判失败后的形状：付款记录已 failed、原因码为空
    //（重放规则只挑 pending 无 intent 的记录，failed 的单永远轮不到）
    expect(await repo.settleJobPayment(job.id, "failed", [])).toBe(true);
    const createSpy = vi.spyOn(payments, "createPaymentIntent");
    const alert = vi.spyOn(console, "error").mockImplementation(() => {});

    clock.set(new Date(NOW.getTime() + HOUR_MS));
    await marketplace.advanceToNow();

    const payment = await repo.getJobPayment(job.id);
    expect(payment).toMatchObject({ status: "failed" });
    expect(payment?.paymentIntentId).toBeUndefined();
    expect(payment).not.toHaveProperty("failureReason");
    expect((await marketplace.getJob(job.id))?.status).toBe("paymentFailed");
    expect(createSpy).not.toHaveBeenCalled();
    expect(notifier.items).toEqual([]);
    expect(opsAlertLines(alert)).toEqual([]);
  });

  it("补存成功后重放返回 succeeded：只补存 intent id，不在这里推进状态也不记账（留给 webhook 和超时对账）", async () => {
    const { clock, repo, payments, notifier, marketplace } = await setup();
    const job = await stuckPendingJob(repo, {
      requesterId: "r1",
      customer: SAVED_CUSTOMER,
    });
    const original = await payments.createPaymentIntent({
      jobId: job.id,
      amount: 10_530,
      customer: SAVED_CUSTOMER,
    });
    await payments.succeed(original.id);
    const alert = vi.spyOn(console, "error").mockImplementation(() => {});

    clock.set(new Date(NOW.getTime() + HOUR_MS));
    await marketplace.advanceToNow();

    expect((await repo.getJobPayment(job.id))?.paymentIntentId).toBe(
      original.id,
    );
    expect((await repo.getJobPayment(job.id))?.status).toBe("pending");
    expect((await marketplace.getJob(job.id))?.status).toBe("pendingPayment");
    expect(await repo.listLedgerEntries()).toEqual([]);
    expect(notifier.items).toEqual([]);
    expect(opsAlertLines(alert)).toEqual([]);
  });

  it("排在 paymentReconcileRule 之前时：已过 Time Window 且在 24h 内、网关已 succeeded 的无 intent 单，同一轮先补存 id 再由对账规则查 getPaymentIntent 确认成 open", async () => {
    const { clock, repo, payments, marketplace } = await setup({
      withReconcile: true,
    });
    const job = await stuckPendingJob(repo, {
      requesterId: "org-1",
      customer: SAVED_CUSTOMER,
      start: EARLY_START,
    });
    const original = await payments.createPaymentIntent({
      jobId: job.id,
      amount: 10_530,
      customer: SAVED_CUSTOMER,
    });
    await payments.succeed(original.id);
    const getSpy = vi.spyOn(payments, "getPaymentIntent");
    const searchSpy = vi.spyOn(payments, "findSucceededPaymentIntentByJob");

    // 推过 EARLY_START（12h，仍在 24h 重放窗口内）
    clock.set(EARLY_START);
    await marketplace.advanceToNow();

    expect((await repo.getJobPayment(job.id))?.paymentIntentId).toBe(
      original.id,
    );
    expect((await marketplace.getJob(job.id))?.status).toBe("open");
    // 先补存再对账：对账直接走 getPaymentIntent，不触发 Search API
    expect(getSpy).toHaveBeenCalledWith(original.id);
    expect(searchSpy).toHaveBeenCalledTimes(0);
    expect(
      (await repo.listLedgerEntries()).map((e) => [
        e.from,
        e.to,
        e.amount,
        e.memo,
      ]),
    ).toEqual([
      ["REQUESTER:org-1", `SECURED:${job.id}`, 10_000, "Secured Amount"],
      ["REQUESTER:org-1", "FEE", 530, "Service Fee"],
    ]);
  });

  it("真实发布闭环：publishJob 离线扣款时 setJobPaymentIntent 失败，调度推进后重放拿回同一个 id 并按 requires_action 判失败", async () => {
    const { clock, repo, payments, notifier, marketplace } = await setup();
    const org = await repo.createOrganizationWithAdmin(
      {
        name: "Acme Ltd",
        nzbn: "9429000000001",
        createdAt: NOW,
      },
      "member-1",
    );
    payments.requireActionNextOffSessionPayment();
    vi.spyOn(repo, "setJobPaymentIntent").mockRejectedValueOnce(
      new Error("db connection lost"),
    );
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});

    // 发布时 createPaymentIntent 成功建出意图，但 setJobPaymentIntent 失败：
    // 按 #523 决定 1 (c)，Job 留在 pendingPayment，付款记录无 intent id
    const job = await marketplace.publishJob({
      requesterId: org.id,
      publishedBy: "member-1",
      title: "Fix leaking tap",
      description: { text: "Kitchen tap leaks", lang: "en" },
      price: 10_000,
      categoryId: "plumbing",
      timeWindow: {
        start: LATE_START,
        end: new Date(LATE_START.getTime() + 4 * HOUR_MS),
      },
      customer: SAVED_CUSTOMER,
    });
    expect(job.status).toBe("pendingPayment");
    expect((await repo.getJobPayment(job.id))?.paymentIntentId).toBeUndefined();
    expect(payments.paymentIntents).toHaveLength(1);
    const createdIntentId = payments.paymentIntents[0].id;
    consoleError.mockClear();

    // 调度轮跑起来：用与 publishJob 逐字段一致的参数重放，拿回同一个 id 并判 requires_action
    clock.set(new Date(NOW.getTime() + HOUR_MS));
    await marketplace.advanceToNow();

    expect(payments.paymentIntents).toHaveLength(1);
    expect((await marketplace.getJob(job.id))?.status).toBe("paymentFailed");
    expect(await repo.getJobPayment(job.id)).toMatchObject({
      paymentIntentId: createdIntentId,
      status: "failed",
      failureReason: "requires_action",
    });
    // member-1 既是管理员又是发布人：只收一条 paymentVerificationRequired
    //（#1450），重放路径同样不再发 jobPaymentFailed
    expect(
      notifier.items.map((item) => ({ userId: item.userId, event: item.event })),
    ).toEqual([
      {
        userId: "member-1",
        event: {
          kind: "paymentVerificationRequired",
          jobId: job.id,
          orgId: org.id,
        },
      },
    ]);
    expect(opsAlertLines(consoleError)).toEqual([]);
  });
});
