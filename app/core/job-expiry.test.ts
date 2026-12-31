// jobExpiryRule 的到期行为（#391）：Time Window 开始仍无人 Grab 的
// open Job 自动过期并整单退款。规则经 createMarketplace 的 dueRules
// 注入，在 advanceToNow 的 exclusive("advance") 锁里执行，测试用
// FakeClock 推进后调 advanceToNow 验证（与 warranty-claim 的超时
// 规则同一套结构）。
import { describe, expect, it, vi } from "vitest";

import { balances } from "./ledger";
import { jobExpiryRule } from "./job-expiry";
import type { PublishJobInput } from "./marketplace";
import type { Job } from "./ports";
import { createMarketplace } from "./marketplace";
import { countingProxy } from "../test/counting-proxy";
import {
  FakeClock,
  FakeNotifier,
  FakePaymentGateway,
  FakeSmsSender,
  InMemoryPhotoStore,
  InMemoryRepository,
} from "./fakes";
import { withInstantPayment } from "./fakes/instant-payment";
// 支付手续费保持 0（#2959 前的口径）：本文件的账本行数/金额断言都是
// 两笔口径写的；三项合计本身由 marketplace.test.ts 的 #2959 用例专测。
import { useZeroPaymentFee } from "../test/fee-rate-fixtures";

const NOW = new Date("2026-12-08T08:00:00.000Z");
const START = new Date("2026-12-09T08:00:00.000Z");

function assert(condition: boolean): asserts condition {
  if (!condition) {
    throw new Error("assertion failed");
  }
}

async function setup(options?: {
  zeroPaymentFee?: boolean;
  /** 传入计数代理（app/test/counting-proxy.ts）包好的 repo，供窄读用例断言查库方式。 */
  repo?: InMemoryRepository;
}) {
  const clock = new FakeClock(NOW);
  const repo = options?.repo ?? new InMemoryRepository();
  // 过期规则与 marketplace 共用同一个通知出口：断言直接看它（#3313）
  const notifier = new FakeNotifier();
  if (options?.zeroPaymentFee !== false) {
    await useZeroPaymentFee(repo);
  }
  const marketplace = withInstantPayment(createMarketplace({
    clock,
    repo,
    payments: new FakePaymentGateway(),
    notifier,
    photos: new InMemoryPhotoStore(),
    sms: new FakeSmsSender(),
    dueRules: [jobExpiryRule({ repo, notifier })],
  }));
  return { clock, repo, marketplace, notifier };
}

/** 过期通知按 kind 过滤（夹具的其他命令也会写通知）。 */
function expiredUnclaimedNotifications(notifier: FakeNotifier) {
  return notifier.items
    .filter((n) => n.event.kind === "jobExpiredUnclaimed")
    .map((n) => ({ userId: n.userId, event: n.event }));
}

function publishInput(requesterId: string): PublishJobInput {
  return {
    requesterId,
    title: "Move a fridge",
    description: { text: "Fridge move", lang: "en" },
    // plumbing 预置跟随全局（#2884），生效费率 5% + $0：10000 的 Service Fee = 500
    price: 10_000,
    categoryId: "plumbing",
    timeWindow: {
      start: START,
      end: new Date("2026-12-09T12:00:00.000Z"),
    },
  };
}

describe("jobExpiryRule（advanceToNow 注入 dueRules）", () => {
  it("到 Time Window 开始仍无人 Grab：Job 变 expired，账本按净额追加两笔退款，账户清零", async () => {
    const { clock, marketplace } = await setup();
    const job = await marketplace.publishJob(publishInput("r1"));

    clock.set(START);
    await marketplace.advanceToNow();

    expect((await marketplace.getJob(job.id))?.status).toBe("expired");
    const entries = await marketplace.getLedger();
    expect(entries).toHaveLength(4);
    expect(entries[2]).toMatchObject({
      at: START,
      from: `SECURED:${job.id}`,
      to: "REQUESTER:r1",
      amount: 10_000,
      jobId: job.id,
      memo: "Refund Secured Amount",
    });
    expect(entries[3]).toMatchObject({
      at: START,
      from: "FEE",
      to: "REQUESTER:r1",
      amount: 500,
      jobId: job.id,
      memo: "Refund Service Fee",
    });

    // 整单退干净：托管、Service Fee 与 Requester 的账户余额都归零
    const after = balances(entries);
    expect(after.get(`SECURED:${job.id}`)).toBe(0);
    expect(after.get("FEE")).toBe(0);
    expect(after.get("REQUESTER:r1")).toBe(0);
  });

  it("窄读（#3577）：只按本轮到期 Job 的 id 批量读分录，整表读 0 次；别的 Job 的分录在场时退款金额逐项不变", async () => {
    const repo = new InMemoryRepository();
    // spy 挂在原 repo 上，proxy 透传到它：countingProxy 只计数不带参数
    const forJobsSpy = vi.spyOn(repo, "listLedgerEntriesForJobs");
    const counted = countingProxy(repo);
    const { clock, marketplace } = await setup({ repo: counted.proxy });
    const job = await marketplace.publishJob(publishInput("r1"));
    // 另一张不到期的 Job（Time Window 更晚）也带分录：规则不该把它读进快照
    const laterJob = await marketplace.publishJob({
      ...publishInput("r2"),
      title: "Not due yet",
      timeWindow: {
        start: new Date("2026-12-19T08:00:00.000Z"),
        end: new Date("2026-12-19T12:00:00.000Z"),
      },
    });
    await repo.appendLedgerEntry({
      at: NOW,
      from: "REQUESTER:r2",
      to: `SECURED:${laterJob.id}`,
      amount: 777,
      jobId: laterJob.id,
      memo: "Secured Amount",
    });

    clock.set(START);
    counted.reset();
    await marketplace.advanceToNow();

    expect((await marketplace.getJob(job.id))?.status).toBe("expired");
    // 整表读 0 次；按单批量读恰好 1 次、只带本轮到期 Job 的 id
    expect(counted.calls.listLedgerEntries).toBeUndefined();
    expect(forJobsSpy).toHaveBeenCalledTimes(1);
    expect(forJobsSpy.mock.calls[0]![0]).toEqual([job.id]);
    // 退款分录与首条用例逐项相等（publish 两笔 + laterJob 两笔 + noise 一笔之后是 [5][6]）
    const entries = await marketplace.getLedger();
    expect(entries).toHaveLength(7);
    expect(entries[5]).toMatchObject({
      at: START,
      from: `SECURED:${job.id}`,
      to: "REQUESTER:r1",
      amount: 10_000,
      jobId: job.id,
      memo: "Refund Secured Amount",
    });
    expect(entries[6]).toMatchObject({
      at: START,
      from: "FEE",
      to: "REQUESTER:r1",
      amount: 500,
      jobId: job.id,
      memo: "Refund Service Fee",
    });
    // 不到期的 Job 原样：仍 open，只付过自己的分录，没被这轮推进碰
    expect((await marketplace.getJob(laterJob.id))?.status).toBe("open");
  });

  it("窄读（#3618）：候选只经 listOpenJobsStartingBy 取、listJobs 0 次；不在候选状态或未到期的单不被读到，处理结果与没有这些单时逐项相同", async () => {
    const { repo, marketplace, notifier } = await setup();
    const job = await marketplace.publishJob(publishInput("r1"));
    // 噪声单 repo 直存（不带分录）：grabbed（已被人抢走）/ cancelled /
    // expired 的 Time Window 都已到期，只是 status 不在窄读候选里
    const noiseWindow = {
      start: START,
      end: new Date(START.getTime() + 4 * 3600_000),
    };
    const saveNoise = (
      status: "grabbed" | "cancelled" | "expired" | "open",
      timeWindow: { start: Date; end: Date },
    ) =>
      repo.saveJob({
        requesterId: "r2",
        title: "Noise",
        description: { text: "Noise", lang: "en" },
        price: 10_000,
        timeWindow,
        status,
        publishedAt: NOW,
      });
    const grabbed = await saveNoise("grabbed", noiseWindow);
    const cancelled = await saveNoise("cancelled", noiseWindow);
    const expiredNoise = await saveNoise("expired", noiseWindow);
    // 还没开始的 open 单：start 在本轮推进时刻之后，窄读（start ≤ now）
    // 不带回
    const futureOpen = await saveNoise("open", {
      start: new Date("2026-12-19T08:00:00.000Z"),
      end: new Date("2026-12-19T12:00:00.000Z"),
    });
    // 重新放出的 open 单（#2556）：start 已过、（延长后的）end 未到——
    // 窄读会带回（start ≤ now），但 expiresAt 取 end 还没到，规则端的
    // JS 过滤必须留下它：删掉过滤它会被误过期，本用例变红
    const reopenedNoise = await marketplace.publishJob(publishInput("r2"));
    await repo.updateJob({
      ...reopenedNoise,
      reopenedAt: new Date("2026-12-09T09:00:00.000Z"),
      timeWindow: {
        start: START,
        end: new Date("2026-12-09T14:00:00.000Z"),
      },
    });

    const startingBySpy = vi.spyOn(repo, "listOpenJobsStartingBy");
    const forJobsSpy = vi.spyOn(repo, "listLedgerEntriesForJobs");
    const counted = countingProxy(repo);
    counted.reset();
    // 只把 proxy 交给被测规则：marketplace 里还挂着内置 remindExpiryDue，
    // 同一个 repo 走 advance 会让「恰好 1 次」变成 2 次
    await jobExpiryRule({ repo: counted.proxy, notifier })(START);

    // 整表读 0 次；窄读恰好 1 次，参数就是本轮推进时刻
    expect(counted.calls.listJobs).toBeUndefined();
    expect(counted.calls.listOpenJobsStartingBy).toBe(1);
    expect(startingBySpy).toHaveBeenCalledTimes(1);
    expect(startingBySpy.mock.calls[0]![0]).toEqual(START);
    // 窄读返回值里没有噪声单：只有候选内的两张（due 单与 reopen 单）
    const candidates: Job[] = await startingBySpy.mock.results[0]!.value;
    expect(candidates.map((candidate) => candidate.id)).toEqual([
      job.id,
      reopenedNoise.id,
    ]);

    // 处理结果与没有噪声单时逐项相同：due 单过期、噪声单原样没被碰
    expect((await marketplace.getJob(job.id))?.status).toBe("expired");
    expect((await marketplace.getJob(grabbed.id))?.status).toBe("grabbed");
    expect((await marketplace.getJob(cancelled.id))?.status).toBe("cancelled");
    expect((await marketplace.getJob(expiredNoise.id))?.status).toBe("expired");
    expect((await marketplace.getJob(futureOpen.id))?.status).toBe("open");
    expect((await marketplace.getJob(reopenedNoise.id))?.status).toBe("open");
    // 后续按单读分录恰好 1 次、只带 due 单的 id，噪声单 id 不进参数
    expect(forJobsSpy).toHaveBeenCalledTimes(1);
    expect(forJobsSpy.mock.calls[0]![0]).toEqual([job.id]);
    expect(counted.calls.listLedgerEntries).toBeUndefined();
    // 账本分录：due 单发布两笔 + reopen 噪声单发布两笔 + due 单退款两笔，
    // 退款金额与没有噪声单时逐项相同
    const entries = await marketplace.getLedger();
    expect(entries).toHaveLength(6);
    expect(entries[4]).toMatchObject({
      at: START,
      from: `SECURED:${job.id}`,
      to: "REQUESTER:r1",
      amount: 10_000,
      jobId: job.id,
      memo: "Refund Secured Amount",
    });
    expect(entries[5]).toMatchObject({
      at: START,
      from: "FEE",
      to: "REQUESTER:r1",
      amount: 500,
      jobId: job.id,
      memo: "Refund Service Fee",
    });
    // 通知与没有噪声单时逐项相同：恰好一条给 r1
    expect(expiredUnclaimedNotifications(notifier)).toEqual([
      { userId: "r1", event: { kind: "jobExpiredUnclaimed", jobId: job.id } },
    ]);
  });

  it("初始费率（270/30）的 Job 过期：退 Service Fee 时一并退支付手续费，多一笔 Refund Payment Fee（#2967，ADR 0033 §6）", async () => {
    const { clock, marketplace } = await setup({ zeroPaymentFee: false });
    // plumbing 预置跟随全局（初始 5% + $0）：Service Fee 500；支付手续费
    // = (10000 + 500) × 2.7% = 283.5 → 进位 284 + 30 = 314。
    const job = await marketplace.publishJob(publishInput("r1"));

    clock.set(START);
    await marketplace.advanceToNow();

    expect((await marketplace.getJob(job.id))?.status).toBe("expired");
    const entries = await marketplace.getLedger();
    expect(entries).toHaveLength(6);
    expect(entries[5]).toMatchObject({
      at: START,
      from: "PAYMENT_FEE",
      to: "REQUESTER:r1",
      amount: 314,
      jobId: job.id,
      memo: "Refund Payment Fee",
    });

    // 三笔全退干净：PAYMENT_FEE 也归零
    const after = balances(entries);
    expect(after.get(`SECURED:${job.id}`)).toBe(0);
    expect(after.get("FEE")).toBe(0);
    expect(after.get("PAYMENT_FEE")).toBe(0);
    expect(after.get("REQUESTER:r1")).toBe(0);
  });

  it("改价后的 Job 过期：退款金额 = 账本净额（改后的价格与 Service Fee）", async () => {
    const { clock, marketplace } = await setup();
    const job = await marketplace.publishJob(publishInput("r1"));
    await marketplace.changeJobPrice("r1", job.id, 15_000);

    clock.set(START);
    await marketplace.advanceToNow();

    expect((await marketplace.getJob(job.id))?.status).toBe("expired");
    const refund = (await marketplace.getLedger()).filter((entry) =>
      entry.memo.startsWith("Refund"),
    );
    expect(refund).toHaveLength(2);
    expect(refund[0]).toMatchObject({
      from: `SECURED:${job.id}`,
      to: "REQUESTER:r1",
      amount: 15_000,
    });
    // 15000 的 Service Fee = 750，不是发布时 10000 的 500
    expect(refund[1]).toMatchObject({
      from: "FEE",
      to: "REQUESTER:r1",
      amount: 750,
    });
    const after = balances(await marketplace.getLedger());
    expect(after.get(`SECURED:${job.id}`)).toBe(0);
    expect(after.get("FEE")).toBe(0);
  });

  it("早 1 毫秒不动：仍是 open、账本不追加", async () => {
    const { clock, marketplace } = await setup();
    const job = await marketplace.publishJob(publishInput("r1"));

    clock.set(new Date(START.getTime() - 1));
    await marketplace.advanceToNow();

    expect((await marketplace.getJob(job.id))?.status).toBe("open");
    expect(await marketplace.getLedger()).toHaveLength(2);
  });

  it("已 Grab 的 Job 不动", async () => {
    const { clock, repo, marketplace, notifier } = await setup();
    // publishInput 发到 plumbing：预置要求 plumber（#717），先给 w1 造一张
    // 有效的（费率算式见上面 publishInput 的注释，不换 Category）。
    await repo.createWorkerCredential({
      id: "wc-plumber",
      workerId: "w1",
      typeId: "plumber",
      licenceNumber: "PL-1",
      photoRef: "photo-1",
      status: "verified",
      expiresAt: new Date(NOW.getTime() + 90 * 24 * 3600_000),
      reviewedBy: "operator-1",
      reviewedAt: NOW,
      submittedAt: NOW,
    });
    const job = await marketplace.publishJob(publishInput("r1"));
    await marketplace.grab("w1", job.id);

    clock.set(START);
    await marketplace.advanceToNow();

    expect((await marketplace.getJob(job.id))?.status).toBe("grabbed");
    expect(await marketplace.getLedger()).toHaveLength(2);
    // 被 Grab 抢先：没过期就不发 jobExpiredUnclaimed（#3313）
    expect(expiredUnclaimedNotifications(notifier)).toEqual([]);
  });

  it("读出后被抢先（条件更新返回 undefined）：不发 jobExpiredUnclaimed、Job 仍 open、账本不追加（#3313）", async () => {
    const { clock, repo, marketplace, notifier } = await setup();
    const job = await marketplace.publishJob(publishInput("r1"));
    // 模拟 Job 在 due 读出之后、条件更新之前被 Grab / 取消 / 改价抢先：
    // transitionOpenJobWithEntries 的条件写不命中，返回 undefined。
    vi.spyOn(repo, "transitionOpenJobWithEntries").mockResolvedValueOnce(
      undefined,
    );

    clock.set(START);
    await marketplace.advanceToNow();

    expect(expiredUnclaimedNotifications(notifier)).toEqual([]);
    expect((await marketplace.getJob(job.id))?.status).toBe("open");
    expect(await marketplace.getLedger()).toHaveLength(2);
  });

  it("#777 决定 A：开始前 Abandonment 回到 open 的 Job 到点过期：Service Fee 随 Job 价格照退、Worker 与平台都不留钱", async () => {
    const { clock, repo, marketplace } = await setup();
    // publishInput 发到 plumbing：预置要求 plumber（#717），先给 w1 造一张有效的
    await repo.createWorkerCredential({
      id: "wc-plumber-abandoned",
      workerId: "w1",
      typeId: "plumber",
      licenceNumber: "PL-ABANDONED",
      photoRef: "photo-1",
      status: "verified",
      expiresAt: new Date(NOW.getTime() + 90 * 24 * 3600_000),
      reviewedBy: "operator-1",
      reviewedAt: NOW,
      submittedAt: NOW,
    });
    const job = await marketplace.publishJob(publishInput("r1"));
    const assignment = await marketplace.grab("w1", job.id);

    // 放弃发生在窗口开始前：clock 还停在 NOW（12-08 08:00Z）
    clock.advance(60_000);
    const abandonedAt = clock.now();
    const abandoned = await marketplace.abandon("w1", assignment.id);
    expect(abandoned).toMatchObject({ status: "withdrawn", abandonedAt });
    expect((await marketplace.getJob(job.id))?.status).toBe("open");

    clock.set(START);
    await marketplace.advanceToNow();

    expect((await marketplace.getJob(job.id))?.status).toBe("expired");
    // 发布两笔 + 过期退款恰好两笔（Job 价格 10_000、Service Fee 500）
    const entries = await marketplace.getLedger();
    expect(entries).toHaveLength(4);
    expect(entries[2]).toMatchObject({
      at: START,
      from: `SECURED:${job.id}`,
      to: "REQUESTER:r1",
      amount: 10_000,
      jobId: job.id,
      memo: "Refund Secured Amount",
    });
    expect(entries[3]).toMatchObject({
      at: START,
      from: "FEE",
      to: "REQUESTER:r1",
      amount: 500,
      jobId: job.id,
      memo: "Refund Service Fee",
    });
    // 整单退干净：托管、Service Fee、Requester 余额归零，Worker 不留钱
    const after = balances(entries);
    expect(after.get(`SECURED:${job.id}`)).toBe(0);
    expect(after.get("FEE")).toBe(0);
    expect(after.get("REQUESTER:r1")).toBe(0);
    expect(after.get("PAYABLE:w1") ?? 0).toBe(0);
    expect(after.get("PAIDOUT:w1") ?? 0).toBe(0);
  });

  it("已取消的 Job 不动：取消时退过款，过期规则不再追加", async () => {
    const { clock, marketplace } = await setup();
    const job = await marketplace.publishJob(publishInput("r1"));
    await marketplace.cancelJob("r1", job.id);

    clock.set(START);
    await marketplace.advanceToNow();

    expect((await marketplace.getJob(job.id))?.status).toBe("cancelled");
    // 取消的两笔退款之外没有新增
    expect(await marketplace.getLedger()).toHaveLength(4);
  });

  // #581：待付款 / 支付失败的 Job 没走发布托管，过期规则只认 open，
  // 用 repo 直接存数据验证（真实收款链路里这两种状态在发布前出现）。
  it.each(["pendingPayment", "paymentFailed"] as const)(
    "%s 的 Job 不动：过期规则不处理（#581）",
    async (status) => {
      const { clock, repo, marketplace } = await setup();
      const job = await repo.saveJob({
        requesterId: "r1",
        title: "Move a fridge",
        description: { text: "Fridge move", lang: "en" },
        price: 10_000,
        timeWindow: {
          start: START,
          end: new Date("2026-12-09T12:00:00.000Z"),
        },
        status,
        publishedAt: NOW,
      });

      clock.set(START);
      await marketplace.advanceToNow();

      expect((await marketplace.getJob(job.id))?.status).toBe(status);
      expect(await marketplace.getLedger()).toHaveLength(0);
    },
  );

  it("连推两次只退一次", async () => {
    const { clock, marketplace } = await setup();
    const job = await marketplace.publishJob(publishInput("r1"));

    clock.set(START);
    await marketplace.advanceToNow();
    clock.advance(3_600_000);
    await marketplace.advanceToNow();

    expect((await marketplace.getJob(job.id))?.status).toBe("expired");
    expect(await marketplace.getLedger()).toHaveLength(4);
  });

  it("过期成功后恰好一条 jobExpiredUnclaimed 给 Requester、同一轮没有 jobRefunded；再跑一轮不重发（#3313）", async () => {
    const { clock, marketplace, notifier } = await setup();
    const job = await marketplace.publishJob(publishInput("r1"));

    clock.set(START);
    await marketplace.advanceToNow();

    expect((await marketplace.getJob(job.id))?.status).toBe("expired");
    // 逐条断言完整事件：收件人是 Requester 本人、只带 jobId（#27 红线，
    // 金额不进事件）。过期通知是新 kind，普通 jobRefunded 由退款派发
    // 规则发（网关到账时）——过期规则同一轮内不发 jobRefunded。
    expect(expiredUnclaimedNotifications(notifier)).toEqual([
      { userId: "r1", event: { kind: "jobExpiredUnclaimed", jobId: job.id } },
    ]);
    expect(
      notifier.items.filter((n) => n.event.kind === "jobRefunded"),
    ).toEqual([]);

    // 重复推进：过期只发生一次，通知不重发。
    clock.advance(3_600_000);
    await marketplace.advanceToNow();
    expect(expiredUnclaimedNotifications(notifier)).toHaveLength(1);
  });

  it("publish 抛错不影响已完成的过期与退款，日志只写 kind、jobId 与错误名（#3313）", async () => {
    const { clock, repo, marketplace, notifier } = await setup();
    const job = await marketplace.publishJob(publishInput("r1"));

    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(notifier, "publish").mockRejectedValue(new TypeError("boom"));

    clock.set(START);
    await marketplace.advanceToNow();

    // 过期与账本退款分录照常落地，通知失败只记日志
    expect((await marketplace.getJob(job.id))?.status).toBe("expired");
    expect(
      (await marketplace.getLedger()).filter((entry) => entry.jobId === job.id),
    ).toHaveLength(4);
    expect(error).toHaveBeenCalledWith(
      `notification jobExpiredUnclaimed ${job.id}: TypeError`,
    );
    expect(error.mock.calls.flat().join(" ")).not.toContain("boom");
    error.mockRestore();
  });

  it("企业单过期：发布 Member 与企业全部 Org Admin 各收一条 jobExpiredUnclaimed，orgId 不收（#3470）", async () => {
    const { clock, repo, marketplace, notifier } = await setup();
    const org = await repo.createOrganizationWithAdmin(
      { name: "Acme Ltd", nzbn: "1234567890123", createdAt: NOW },
      "org-admin",
    );
    await repo.addOrganizationMember({
      orgId: org.id,
      userId: "org-publisher",
      role: "member",
    });
    await repo.addOrganizationMember({
      orgId: org.id,
      userId: "org-admin2",
      role: "admin",
    });
    const job = await marketplace.publishJob({
      ...publishInput(org.id),
      publishedBy: "org-publisher",
    });

    clock.set(START);
    await marketplace.advanceToNow();

    expect((await marketplace.getJob(job.id))?.status).toBe("expired");
    // 整表比对：发布 Member 在前、管理员按加入顺序；事件与发布 Member
    // 的 kind/jobId 一致且只有 {kind, jobId}（#27 红线，不带金额），
    // orgId 本身一条不收
    expect(expiredUnclaimedNotifications(notifier)).toEqual([
      {
        userId: "org-publisher",
        event: { kind: "jobExpiredUnclaimed", jobId: job.id },
      },
      {
        userId: "org-admin",
        event: { kind: "jobExpiredUnclaimed", jobId: job.id },
      },
      {
        userId: "org-admin2",
        event: { kind: "jobExpiredUnclaimed", jobId: job.id },
      },
    ]);
  });

  it("企业单发布人本人是 Org Admin 时只收一条，不重复（#3470）", async () => {
    const { clock, repo, marketplace, notifier } = await setup();
    const org = await repo.createOrganizationWithAdmin(
      { name: "Acme Ltd", nzbn: "1234567890123", createdAt: NOW },
      "org-admin",
    );
    await repo.addOrganizationMember({
      orgId: org.id,
      userId: "org-admin2",
      role: "admin",
    });
    const job = await marketplace.publishJob({
      ...publishInput(org.id),
      publishedBy: "org-admin",
    });

    clock.set(START);
    await marketplace.advanceToNow();

    expect((await marketplace.getJob(job.id))?.status).toBe("expired");
    // 发布人就是管理员：Set 去重后恰好一人一条
    expect(expiredUnclaimedNotifications(notifier)).toEqual([
      {
        userId: "org-admin",
        event: { kind: "jobExpiredUnclaimed", jobId: job.id },
      },
      {
        userId: "org-admin2",
        event: { kind: "jobExpiredUnclaimed", jobId: job.id },
      },
    ]);
  });

  it("企业单查收件人失败不影响已完成的过期与退款，通知为空、日志只写 kind、jobId 与错误名（#3470）", async () => {
    const { clock, repo, marketplace, notifier } = await setup();
    const org = await repo.createOrganizationWithAdmin(
      { name: "Acme Ltd", nzbn: "1234567890123", createdAt: NOW },
      "org-admin",
    );
    await repo.addOrganizationMember({
      orgId: org.id,
      userId: "org-publisher",
      role: "member",
    });
    const job = await marketplace.publishJob({
      ...publishInput(org.id),
      publishedBy: "org-publisher",
    });

    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(repo, "listOrganizationMembers").mockRejectedValue(
      new TypeError("boom"),
    );

    clock.set(START);
    await marketplace.advanceToNow();

    // 过期与账本退款分录照常落地（分录数与个人单 publish 抛错用例相同），
    // 查收件人失败只记日志、一条通知都不发
    expect((await marketplace.getJob(job.id))?.status).toBe("expired");
    expect(
      (await marketplace.getLedger()).filter((entry) => entry.jobId === job.id),
    ).toHaveLength(4);
    expect(expiredUnclaimedNotifications(notifier)).toEqual([]);
    expect(error).toHaveBeenCalledWith(
      `notification jobExpiredUnclaimed ${job.id}: TypeError`,
    );
    expect(error.mock.calls.flat().join(" ")).not.toContain("boom");
    error.mockRestore();
  });

  it("过期的 Job 不再出现在 listOpenJobs", async () => {
    const { clock, marketplace } = await setup();
    const job = await marketplace.publishJob(publishInput("r1"));
    assert((await marketplace.listOpenJobs()).length === 1);

    clock.set(START);
    await marketplace.advanceToNow();

    expect(await marketplace.listOpenJobs()).toEqual([]);
  });

  it("一个 Job 处理失败（仓库抛错）不影响同一轮其他 Job，日志只写 job id 和错误类型", async () => {
    const { clock, repo, marketplace } = await setup();
    const first = await marketplace.publishJob(publishInput("r1"));
    const second = await marketplace.publishJob(publishInput("r2"));

    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    // 窄读按发布顺序（seq）返回：第一张 Job 落地时仓库抛错
    vi.spyOn(repo, "transitionOpenJobWithEntries").mockImplementationOnce(() => {
      throw new TypeError("boom");
    });

    clock.set(START);
    await marketplace.advanceToNow();

    // 第二张 Job 照样过期并整单退款
    expect((await marketplace.getJob(second.id))?.status).toBe("expired");
    expect(
      (await marketplace.getLedger()).filter(
        (entry) => entry.jobId === second.id,
      ),
    ).toHaveLength(4);
    // 失败的那张保持 open、账本不动
    expect((await marketplace.getJob(first.id))?.status).toBe("open");
    expect(
      (await marketplace.getLedger()).filter(
        (entry) => entry.jobId === first.id,
      ),
    ).toHaveLength(2);

    // 日志只写 job id 与错误类型，不打 message（可能含隐私）
    expect(error).toHaveBeenCalledTimes(1);
    expect(error).toHaveBeenCalledWith(
      `job expiry failed for job ${first.id}: TypeError`,
    );
    expect(error.mock.calls.flat().join(" ")).not.toContain("boom");
    error.mockRestore();

    // 失败的 Job 下一次推进重试：过期且只退一次
    clock.advance(3_600_000);
    await marketplace.advanceToNow();
    expect((await marketplace.getJob(first.id))?.status).toBe("expired");
    expect(
      (await marketplace.getLedger()).filter(
        (entry) => entry.jobId === first.id,
      ),
    ).toHaveLength(4);
  });
});

describe("jobExpiryRule：重新放出的 Job（#2556）", () => {
  /** 延长后的 Time Window 结束：比发布时的 12:00Z 晚两小时。 */
  const EXTENDED_END = new Date("2026-12-09T14:00:00.000Z");

  // 命令由 #2557 加：这里发布后直接写 reopenedAt 与延长后的结束时刻，
  // 不改 price（过期规则的 ABA 检查比托管净额与 price）。
  async function reopened(ctx: Awaited<ReturnType<typeof setup>>) {
    const published = await ctx.marketplace.publishJob(publishInput("r1"));
    const job = {
      ...published,
      reopenedAt: new Date("2026-12-09T09:00:00.000Z"),
      timeWindow: { start: START, end: EXTENDED_END },
    };
    await ctx.repo.updateJob(job);
    return job;
  }

  it("Time Window 开始已过、延长后的结束前 1 毫秒不动：仍是 open、账本不追加", async () => {
    const ctx = await setup();
    const job = await reopened(ctx);

    ctx.clock.set(START);
    await ctx.marketplace.advanceToNow();
    ctx.clock.set(new Date(EXTENDED_END.getTime() - 1));
    await ctx.marketplace.advanceToNow();

    expect((await ctx.marketplace.getJob(job.id))?.status).toBe("open");
    expect(await ctx.marketplace.getLedger()).toHaveLength(2);
  });

  it("到延长后的 Time Window 结束仍无人 Grab：expired，SECURED 与 FEE 各一笔全退 REQUESTER，与状态同一次条件写入、借贷平衡", async () => {
    const ctx = await setup();
    const job = await reopened(ctx);
    const write = vi.spyOn(ctx.repo, "transitionOpenJobWithEntries");

    ctx.clock.set(EXTENDED_END);
    await ctx.marketplace.advanceToNow();

    expect((await ctx.marketplace.getJob(job.id))?.status).toBe("expired");
    const entries = await ctx.marketplace.getLedger();
    expect(entries).toHaveLength(4);
    expect(entries[2]).toMatchObject({
      at: EXTENDED_END,
      from: `SECURED:${job.id}`,
      to: "REQUESTER:r1",
      amount: 10_000,
      jobId: job.id,
      memo: "Refund Secured Amount",
    });
    expect(entries[3]).toMatchObject({
      at: EXTENDED_END,
      from: "FEE",
      to: "REQUESTER:r1",
      amount: 500,
      jobId: job.id,
      memo: "Refund Service Fee",
    });
    // 状态与两笔退款经同一次 transitionOpenJobWithEntries（一个事务）落地
    expect(write).toHaveBeenCalledTimes(1);
    expect(write.mock.calls[0]?.[0]).toMatchObject({ id: job.id, status: "expired" });
    expect(write.mock.calls[0]?.[2]).toMatchObject([
      { from: `SECURED:${job.id}`, to: "REQUESTER:r1", amount: 10_000 },
      { from: "FEE", to: "REQUESTER:r1", amount: 500 },
    ]);
    expect(write.mock.calls[0]?.[1]).toEqual({ status: "open", price: 10_000 });

    const after = balances(entries);
    expect(after.get(`SECURED:${job.id}`)).toBe(0);
    expect(after.get("FEE")).toBe(0);
    expect(after.get("REQUESTER:r1")).toBe(0);
    expect([...after.values()].reduce((sum, amount) => sum + amount, 0)).toBe(0);
    // 重新放出的单到（延长后的）窗口结束仍没人抢，同样发新通知（#3313）
    expect(expiredUnclaimedNotifications(ctx.notifier)).toEqual([
      { userId: "r1", event: { kind: "jobExpiredUnclaimed", jobId: job.id } },
    ]);
  });

  it("连推两次只退一次", async () => {
    const ctx = await setup();
    const job = await reopened(ctx);

    ctx.clock.set(EXTENDED_END);
    await ctx.marketplace.advanceToNow();
    ctx.clock.advance(3_600_000);
    await ctx.marketplace.advanceToNow();

    expect((await ctx.marketplace.getJob(job.id))?.status).toBe("expired");
    expect(await ctx.marketplace.getLedger()).toHaveLength(4);
  });
});
