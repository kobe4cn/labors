// noShowAutoCancelRule 的行为（#2553）：判定后 2 小时或 Time Window 结束
//（取较早）Requester 仍不处理时整单取消、SECURED 与 FEE 全额退款。测试
// 直接调用规则函数（接线由 marketplace.server.test.ts 覆盖）；No-show
// 单照 marketplace.test.ts 的 noShowJudgedPlumbingAssignment 用公开命令
// 造：发布 → Grab → 跑一轮 noShowRule 判定。
import { afterEach, describe, expect, it, vi } from "vitest";

import { netForJob } from "./job-refund";
import { balances } from "./ledger";
import type { PublishJobInput } from "./marketplace";
import { createMarketplace } from "./marketplace";
import { preconditionOf } from "./marketplace/shared";
import { noShowAutoCancelRule } from "./no-show-auto-cancel-rule";
import { noShowRule } from "./no-show-rule";
import {
  FakeClock,
  FakeNotifier,
  FakePaymentGateway,
  FakeSmsSender,
  InMemoryPhotoStore,
  InMemoryRepository,
} from "./fakes";
import { withInstantPayment } from "./fakes/instant-payment";
import { countingProxy } from "../test/counting-proxy";

const NOW = new Date("2026-12-08T08:00:00.000Z");
const START = new Date("2026-12-09T08:00:00.000Z");
const END = new Date("2026-12-09T12:00:00.000Z");
/** 窗口 08:00–12:00Z，默认宽限 30 分钟：09:00 判定 → 2 小时先到（11:00）。 */
const JUDGED_TWO_HOURS_FIRST = new Date("2026-12-09T09:00:00.000Z");
const DEADLINE_TWO_HOURS_FIRST = new Date("2026-12-09T11:00:00.000Z");
/** 10:30 判定 → Time Window 结束先到（12:00）。 */
const JUDGED_WINDOW_END_FIRST = new Date("2026-12-09T10:30:00.000Z");
const DEADLINE_WINDOW_END_FIRST = END;

function setup() {
  const clock = new FakeClock(NOW);
  const repo = new InMemoryRepository();
  const notifier = new FakeNotifier(() => clock.now());
  const marketplace = withInstantPayment(
    createMarketplace({
      clock,
      repo,
      payments: new FakePaymentGateway(),
      notifier,
      photos: new InMemoryPhotoStore(),
      sms: new FakeSmsSender(),
    }),
  );
  return {
    clock,
    repo,
    notifier,
    marketplace,
    rule: noShowAutoCancelRule({ repo, notifier }),
  };
}

function publishInput(requesterId: string): PublishJobInput {
  return {
    requesterId,
    title: "Fix a tap",
    description: { text: "Leaky tap", lang: "en" },
    price: 10_000,
    categoryId: "plumbing",
    timeWindow: { start: START, end: END },
  };
}

/** plumbing 要求持牌（#717）：先给 Worker 造一张有效 credential。 */
async function grantPlumberCredential(repo: InMemoryRepository, workerId = "w1") {
  await repo.createWorkerCredential({
    id: `wc-plumber-for-grab-${workerId}`,
    workerId,
    typeId: "plumber",
    licenceNumber: "PL-GRAB",
    photoRef: "photo-plumber-grab",
    status: "verified",
    expiresAt: new Date(NOW.getTime() + 90 * 24 * 3_600_000),
    reviewedBy: "operator-1",
    reviewedAt: NOW,
    submittedAt: NOW,
  });
}

/**
 * 判定好的 No-show 单：发布（plumbing，FEE 530）→ Grab → judgedAt 跑一轮
 * noShowRule。断言判定成功，避免「没判定上导致后面不动」空过。
 */
async function noShowJudged(judgedAt: Date) {
  const ctx = setup();
  await grantPlumberCredential(ctx.repo);
  const job = await ctx.marketplace.publishJob(publishInput("r1"));
  const assignment = await ctx.marketplace.grab("w1", job.id);
  ctx.clock.set(judgedAt);
  await noShowRule({ repo: ctx.repo, notifier: new FakeNotifier() })(
    ctx.clock.now(),
  );
  const judged = await ctx.marketplace.getAssignment(assignment.id);
  expect(judged?.status).toBe("withdrawn");
  expect(judged?.noShowAt?.getTime()).toBe(judgedAt.getTime());
  return { ...ctx, job, assignment, judgedAt };
}

/**
 * 判定好的 No-show 企业单：creator 建组织（管理员），extraMembers 按顺序
 * 加入（管理员的通知顺序随加入顺序），发布人记为 publishedBy，照
 * no-show-rule.test.ts 的 Organization 用例：发布 → Grab → 跑一轮
 * noShowRule。断言判定成功，避免「没判定上导致后面不动」空过。
 */
async function orgNoShowJudged(
  ctx: ReturnType<typeof setup>,
  extraMembers: Array<{ userId: string; role: "member" | "admin" }>,
  publishedBy: string,
) {
  await grantPlumberCredential(ctx.repo);
  await ctx.repo.createUser({
    id: "creator",
    phone: "+64210000010",
    role: "requester",
  });
  const org = await ctx.repo.createOrganizationWithAdmin(
    { name: "Acme Ltd", nzbn: "1234567890123", createdAt: NOW },
    "creator",
  );
  for (let i = 0; i < extraMembers.length; i += 1) {
    const { userId, role } = extraMembers[i];
    await ctx.repo.createUser({
      id: userId,
      phone: `+6421000001${String(20 + i).padStart(2, "0")}`,
      role: "requester",
    });
    await ctx.repo.addOrganizationMember({ orgId: org.id, userId, role });
  }
  const job = await ctx.marketplace.publishJob({
    ...publishInput(org.id),
    publishedBy,
  });
  const assignment = await ctx.marketplace.grab("w1", job.id);
  ctx.clock.set(JUDGED_TWO_HOURS_FIRST);
  await noShowRule({ repo: ctx.repo, notifier: new FakeNotifier() })(
    ctx.clock.now(),
  );
  const judged = await ctx.marketplace.getAssignment(assignment.id);
  expect(judged?.status).toBe("withdrawn");
  return { org, job };
}

/** opsAlert 打一行 [ops-alert] 前缀的 console.error：只挑告警行断言。 */
function opsAlertLines(spy: { mock: { calls: unknown[][] } }): string[] {
  return spy.mock.calls
    .map((call) => call.join(" "))
    .filter((line) => line.startsWith("[ops-alert]"));
}

/**
 * 夹具里 publish、grab 等也往同一个 FakeNotifier 写通知（如 jobGrabbed），
 * 断言自动取消通知前按 kind 过滤。
 */
function autoCancelledNotifications(notifier: FakeNotifier) {
  return notifier.items
    .filter((item) => item.event.kind === "jobNoShowAutoCancelled")
    .map((item) => ({ userId: item.userId, event: item.event }));
}

function capture<T>(
  p: Promise<T>,
): Promise<{ ok: true; value: T } | { ok: false; error: unknown }> {
  return p.then(
    (value) => ({ ok: true as const, value }),
    (error) => ({ ok: false as const, error }),
  );
}

describe("noShowAutoCancelRule", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("2 小时先到：判定 09:00 到 11:00 整单取消，SECURED 与 FEE 按账本净额全退 REQUESTER，借贷平衡，Assignment 保留 withdrawn", async () => {
    const { clock, marketplace, job, assignment, rule } =
      await noShowJudged(JUDGED_TWO_HOURS_FIRST);
    const ledgerBefore = await marketplace.getLedger();
    const { securedNet, feeNet } = netForJob(job.id, ledgerBefore);
    // 净额非零才有得退（夹具本身有效的守卫，避免 0 额断言空过）。
    expect(securedNet).toBeGreaterThan(0);
    expect(feeNet).toBeGreaterThan(0);

    clock.set(DEADLINE_TWO_HOURS_FIRST);
    await rule(clock.now());

    expect((await marketplace.getJob(job.id))?.status).toBe("cancelled");
    const entries = await marketplace.getLedger();
    expect(entries.filter((e) => e.memo === "Refund Secured Amount")).toEqual([
      expect.objectContaining({
        at: DEADLINE_TWO_HOURS_FIRST,
        from: `SECURED:${job.id}`,
        to: "REQUESTER:r1",
        amount: securedNet,
        jobId: job.id,
      }),
    ]);
    expect(entries.filter((e) => e.memo === "Refund Service Fee")).toEqual([
      expect.objectContaining({
        at: DEADLINE_TWO_HOURS_FIRST,
        from: "FEE",
        to: "REQUESTER:r1",
        amount: feeNet,
        jobId: job.id,
      }),
    ]);
    // 不是 Grab 后取消的普通「Refund」（那条不退 FEE）。
    expect(entries.filter((e) => e.memo === "Refund")).toEqual([]);
    // 借贷平衡：SECURED 与 FEE 归零，全账户代数和为 0。
    const accountBalances = balances(entries);
    expect(accountBalances.get(`SECURED:${job.id}`)).toBe(0);
    expect(accountBalances.get("FEE")).toBe(0);
    let sumOfAll = 0;
    for (const balance of accountBalances.values()) {
      sumOfAll += balance;
    }
    expect(sumOfAll).toBe(0);
    // Assignment 原样保留 withdrawn：noShowAt 不动、不写 abandonedAt。
    const after = await marketplace.getAssignment(assignment.id);
    expect(after).toMatchObject({ status: "withdrawn" });
    expect(after?.noShowAt?.getTime()).toBe(JUDGED_TWO_HOURS_FIRST.getTime());
    expect(after?.abandonedAt).toBeUndefined();
  });

  it("取消成功后恰好一条 jobNoShowAutoCancelled 给 Requester；再跑一轮不重发", async () => {
    const { clock, marketplace, notifier, job, rule } =
      await noShowJudged(JUDGED_TWO_HOURS_FIRST);

    clock.set(DEADLINE_TWO_HOURS_FIRST);
    await rule(clock.now());

    expect((await marketplace.getJob(job.id))?.status).toBe("cancelled");
    // 夹具的 grab 等也写通知，按 kind 过滤后恰好一条、收件人是 Requester 本人。
    expect(autoCancelledNotifications(notifier)).toEqual([
      {
        userId: "r1",
        event: { kind: "jobNoShowAutoCancelled", jobId: job.id },
      },
    ]);

    // 重复推进：通知不重复（取消只发生一次）。
    clock.advance(3_600_000);
    await rule(clock.now());
    expect(autoCancelledNotifications(notifier)).toHaveLength(1);
  });

  it("Time Window 结束先到：判定 10:30、时限 12:00（窗口结束）到点整单取消并全额退款", async () => {
    const { clock, marketplace, job, rule } = await noShowJudged(
      JUDGED_WINDOW_END_FIRST,
    );
    const ledgerBefore = await marketplace.getLedger();
    const { securedNet, feeNet } = netForJob(job.id, ledgerBefore);
    expect(securedNet).toBeGreaterThan(0);
    expect(feeNet).toBeGreaterThan(0);

    clock.set(DEADLINE_WINDOW_END_FIRST);
    await rule(clock.now());

    expect((await marketplace.getJob(job.id))?.status).toBe("cancelled");
    const entries = await marketplace.getLedger();
    expect(
      entries.filter((e) => e.memo === "Refund Secured Amount"),
    ).toEqual([
      expect.objectContaining({ from: `SECURED:${job.id}`, amount: securedNet }),
    ]);
    expect(entries.filter((e) => e.memo === "Refund Service Fee")).toEqual([
      expect.objectContaining({ from: "FEE", amount: feeNet }),
    ]);
  });

  it.each([
    {
      name: "2 小时先到",
      judgedAt: JUDGED_TWO_HOURS_FIRST,
      deadline: DEADLINE_TWO_HOURS_FIRST,
    },
    {
      name: "Time Window 结束先到",
      judgedAt: JUDGED_WINDOW_END_FIRST,
      deadline: DEADLINE_WINDOW_END_FIRST,
    },
  ])(
    "时限早 1 毫秒不动（$name）：Job 仍 grabbed、账本不追加、不发通知",
    async ({ judgedAt, deadline }) => {
      const { clock, marketplace, job, rule, notifier } =
        await noShowJudged(judgedAt);
      const ledgerBefore = await marketplace.getLedger();

      await rule(new Date(deadline.getTime() - 1));

      expect((await marketplace.getJob(job.id))?.status).toBe("grabbed");
      expect(await marketplace.getLedger()).toEqual(ledgerBefore);
      expect(autoCancelledNotifications(notifier)).toEqual([]);
    },
  );

  it("Requester 已手动取消的不动：再推进不追加分录、无告警", async () => {
    const { clock, marketplace, job, rule } =
      await noShowJudged(JUDGED_TWO_HOURS_FIRST);
    await marketplace.cancelJob("r1", job.id);
    const ledgerAfterCancel = await marketplace.getLedger();
    const alert = vi.spyOn(console, "error").mockImplementation(() => {});

    clock.set(DEADLINE_TWO_HOURS_FIRST);
    await rule(clock.now());

    expect((await marketplace.getJob(job.id))?.status).toBe("cancelled");
    expect(await marketplace.getLedger()).toEqual(ledgerAfterCancel);
    expect(opsAlertLines(alert)).toEqual([]);
  });

  it("Requester 已重新放出的不动：Job 回 open（还没被再 Grab）不被取消，不发通知", async () => {
    const { clock, repo, marketplace, job, rule, notifier } =
      await noShowJudged(JUDGED_TWO_HOURS_FIRST);
    // 重新放出（#2557 的页面做的事，照 #2598 契约测试直接改 Job 状态）。
    await repo.updateJob({
      ...job,
      status: "open",
      reopenedAt: new Date("2026-12-09T10:00:00.000Z"),
    });
    const ledgerAfterReopen = await marketplace.getLedger();

    clock.set(DEADLINE_TWO_HOURS_FIRST);
    await rule(clock.now());

    expect((await marketplace.getJob(job.id))?.status).toBe("open");
    expect(await marketplace.getLedger()).toEqual(ledgerAfterReopen);
    expect(autoCancelledNotifications(notifier)).toEqual([]);
  });

  it("重新放出后又被别的 Worker 再 Grab：规则拿到的旧快照不触发取消（取消前重新核对当前 Assignment）", async () => {
    const { clock, repo, marketplace, job, assignment, rule } =
      await noShowJudged(JUDGED_TWO_HOURS_FIRST);
    const ledgerBefore = await marketplace.getLedger();
    // 规则读候选时先拿到真实（旧）快照，再造「重新放出 → 再 Grab」，
    // 模拟「快照拍下之后 Job 被重新放出又被抢」：粗筛结果已过时。
    const realList = repo.listUnresolvedNoShows.bind(repo);
    const spy = vi
      .spyOn(repo, "listUnresolvedNoShows")
      .mockImplementationOnce(async () => {
        const stale = await realList();
        expect(stale.map((item) => item.assignment.id)).toEqual([assignment.id]);
        await repo.updateJob({
          ...job,
          status: "open",
          reopenedAt: new Date("2026-12-09T10:00:00.000Z"),
        });
        await grantPlumberCredential(repo, "w2");
        await marketplace.grab("w2", job.id);
        return stale;
      });

    clock.set(DEADLINE_TWO_HOURS_FIRST);
    await rule(clock.now());
    expect(spy).toHaveBeenCalledTimes(1);

    // Job 与新 Assignment 都没被动：W2 继续做单，账本分录数不变。
    expect((await marketplace.getJob(job.id))?.status).toBe("grabbed");
    const assignments = await repo.listAssignments();
    const w2 = assignments.filter((a) => a.workerId === "w2");
    expect(w2).toHaveLength(1);
    expect(w2[0]?.status).toBe("grabbed");
    expect(await marketplace.getLedger()).toEqual(ledgerBefore);
  });

  it("重新放出、再 Grab 后新 Worker 也被判 No-show：旧快照不提前取消整单，新 Assignment 按自己的时限推进", async () => {
    const { clock, repo, marketplace, job, assignment, rule } =
      await noShowJudged(JUDGED_TWO_HOURS_FIRST);
    // 旧快照在重新放出之前拍下（只有旧行 A1）。
    const staleCandidates = await repo.listUnresolvedNoShows();
    expect(staleCandidates.map((item) => item.assignment.id)).toEqual([
      assignment.id,
    ]);
    // 重新放出（#2557 的页面做的事，照 #2598 契约测试直接改 Job 状态并
    // 延长窗口）→ W2 10:00 再 Grab → 拨到重开单的 No-show 截止
    //（grabbedAt 10:00 + 60 分钟路程 + 宽限 30 = 11:30）把 W2 也判成
    // No-show。当前 Assignment 变成 W2 的 withdrawn 行：状态与旧快照行
    // 相同，只有按 id 核对才挡得住用旧快照提前取消。
    const reopenedEnd = new Date("2026-12-09T14:00:00.000Z");
    clock.set(new Date("2026-12-09T10:00:00.000Z"));
    await repo.updateJob({
      ...job,
      status: "open",
      reopenedAt: new Date("2026-12-09T09:30:00.000Z"),
      timeWindow: { start: START, end: reopenedEnd },
    });
    await grantPlumberCredential(repo, "w2");
    await marketplace.grab("w2", job.id);
    clock.set(new Date("2026-12-09T11:30:00.000Z"));
    await noShowRule({ repo, notifier: new FakeNotifier() })(clock.now());
    const assignmentsAfterJudge = await repo.listAssignments();
    const w2Row = assignmentsAfterJudge.find((a) => a.workerId === "w2");
    expect(w2Row?.status).toBe("withdrawn");
    expect(w2Row?.noShowAt?.getTime()).toBe(
      new Date("2026-12-09T11:30:00.000Z").getTime(),
    );
    const ledgerBefore = await marketplace.getLedger();

    // 规则此刻拿到的候选是旧快照（W2 的行按它自己的时限 11:30 + 2 小时
    // = 13:30 才到期）：不许按旧行 A1 提前把整单取消。
    const spy = vi
      .spyOn(repo, "listUnresolvedNoShows")
      .mockImplementationOnce(async () => staleCandidates);
    await rule(clock.now());
    expect(spy).toHaveBeenCalledTimes(1);

    expect((await marketplace.getJob(job.id))?.status).toBe("grabbed");
    expect(await marketplace.getLedger()).toEqual(ledgerBefore);

    // 到 W2 自己的时限（2 小时先到：13:30 < 延长后的窗口结束 14:00）才取消。
    clock.set(new Date("2026-12-09T13:30:00.000Z"));
    await rule(clock.now());
    expect((await marketplace.getJob(job.id))?.status).toBe("cancelled");
    const entries = await marketplace.getLedger();
    expect(
      entries.filter((e) => e.memo === "Refund Secured Amount"),
    ).toHaveLength(1);
    expect(
      entries.filter((e) => e.memo === "Refund Service Fee"),
    ).toHaveLength(1);
  });

  it("重复推进只取消一次：第二轮不再追加分录", async () => {
    const { clock, marketplace, job, rule } =
      await noShowJudged(JUDGED_TWO_HOURS_FIRST);

    clock.set(DEADLINE_TWO_HOURS_FIRST);
    await rule(clock.now());
    // 第一轮确实取消了、两笔退款都写出来了（否则下面的「不追加」空过）。
    const ledgerAfterFirst = await marketplace.getLedger();
    expect(
      ledgerAfterFirst.filter((e) => e.memo === "Refund Secured Amount"),
    ).toHaveLength(1);
    expect(
      ledgerAfterFirst.filter((e) => e.memo === "Refund Service Fee"),
    ).toHaveLength(1);

    clock.advance(3_600_000);
    await rule(clock.now());

    expect((await marketplace.getJob(job.id))?.status).toBe("cancelled");
    expect(await marketplace.getLedger()).toEqual(ledgerAfterFirst);
  });

  it("与 Requester 手动取消并发（Promise.all）：只取消一次，两笔退款各 1 条，无告警", async () => {
    const { clock, marketplace, job, rule } =
      await noShowJudged(JUDGED_TWO_HOURS_FIRST);
    const alert = vi.spyOn(console, "error").mockImplementation(() => {});
    clock.set(DEADLINE_TWO_HOURS_FIRST);

    const [ruleDone, manual] = await Promise.all([
      capture(rule(clock.now())),
      capture(marketplace.cancelJob("r1", job.id)),
    ]);
    // 规则内部兜 concurrent state change，不该整轮失败。
    expect(ruleDone.ok).toBe(true);

    expect((await marketplace.getJob(job.id))?.status).toBe("cancelled");
    // 恰好一方成功；无论谁赢，退款分录只写一次（各 1 条）。
    if (!manual.ok) {
      expect(
        manual.error instanceof Error &&
          /concurrent state change/.test(manual.error.message),
      ).toBe(true);
    }
    const entries = await marketplace.getLedger();
    expect(
      entries.filter((e) => e.memo === "Refund Secured Amount"),
    ).toHaveLength(1);
    expect(
      entries.filter((e) => e.memo === "Refund Service Fee"),
    ).toHaveLength(1);
    expect(opsAlertLines(alert)).toEqual([]);
  });

  it("输给手动取消（核对通过后、写库前被手动取消抢先）：静默跳过，账本只有手动取消那一套，不发通知，无告警", async () => {
    // Promise.all 那条在 InMemory 下总是规则先写成，走不到这条分支；这里
    // 在规则核对当前 Assignment 之后、cancelNoShowJob 写库之前确定性地插
    // 进一次手动取消：规则手上仍是旧的 withdrawn 行、能通过核对，随后
    // cancelNoShowJob 条件不满足抛 concurrent state change。
    const { clock, repo, marketplace, job, rule, notifier } =
      await noShowJudged(JUDGED_TWO_HOURS_FIRST);
    const alert = vi.spyOn(console, "error").mockImplementation(() => {});
    // #3539 起规则的核对读走 listAssignmentsForJobs，插桩换到同一个
    // 位置（核对读返回后、cancelNoShowJob 写库前）。
    const realForJobs = repo.listAssignmentsForJobs.bind(repo);
    let ledgerAfterManual: Awaited<ReturnType<typeof marketplace.getLedger>> | undefined;
    vi.spyOn(repo, "listAssignmentsForJobs").mockImplementationOnce(
      async (jobIds) => {
        const snapshot = await realForJobs(jobIds);
        await marketplace.cancelJob("r1", job.id);
        ledgerAfterManual = await marketplace.getLedger();
        return snapshot;
      },
    );
    clock.set(DEADLINE_TWO_HOURS_FIRST);

    await expect(rule(clock.now())).resolves.toBeUndefined();

    // 插桩确实生效、手动取消写了两笔退款（否则下面的整体比对可能空过）。
    expect(ledgerAfterManual).toBeDefined();
    expect(
      ledgerAfterManual?.filter((e) => e.memo === "Refund Secured Amount"),
    ).toHaveLength(1);
    expect(
      ledgerAfterManual?.filter((e) => e.memo === "Refund Service Fee"),
    ).toHaveLength(1);
    expect((await marketplace.getJob(job.id))?.status).toBe("cancelled");
    // 规则一条分录没加：账本与手动取消后整体相同。
    expect(await marketplace.getLedger()).toEqual(ledgerAfterManual);
    // 被手动取消抢先：不发自动取消通知。
    expect(autoCancelledNotifications(notifier)).toEqual([]);
    expect(opsAlertLines(alert)).toEqual([]);
  });

  it("取消抛非并发错误：恰好一条告警（完整文案），规则不抛、Job 不动、不发通知", async () => {
    const { clock, repo, marketplace, job, rule, notifier } =
      await noShowJudged(JUDGED_TWO_HOURS_FIRST);
    const ledgerBefore = await marketplace.getLedger();
    const alert = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(repo, "listLedgerEntriesForJob").mockRejectedValueOnce(
      new Error("ledger down"),
    );

    clock.set(DEADLINE_TWO_HOURS_FIRST);
    await expect(rule(clock.now())).resolves.toBeUndefined();

    expect(opsAlertLines(alert)).toEqual([
      `[ops-alert] no-show-auto-cancel-failed jobId=${job.id} error=Error`,
    ]);
    expect((await marketplace.getJob(job.id))?.status).toBe("grabbed");
    expect(await marketplace.getLedger()).toEqual(ledgerBefore);
    expect(autoCancelledNotifications(notifier)).toEqual([]);
  });

  it("输给重新放出 + 再 Grab（核对通过后、写库前 Job 被重新放出又被别的 Worker Grab）：静默跳过，Job 仍 grabbed、A2 不变、账本不变，无告警（#2657）", async () => {
    const { clock, repo, marketplace, job, assignment, rule } =
      await noShowJudged(JUDGED_TWO_HOURS_FIRST);
    const ledgerBefore = await marketplace.getLedger();
    const alert = vi.spyOn(console, "error").mockImplementation(() => {});
    await grantPlumberCredential(repo, "w2");
    const realListLedgerEntries = repo.listLedgerEntriesForJob.bind(repo);
    let second: Awaited<ReturnType<typeof marketplace.getAssignment>> | undefined;
    // cancelNoShowJob 在条件更新之前读一次账本：在这条缝里插入「重新
    // 放出 + 再 Grab」。此刻规则的核对（listAssignments）已经通过、
    // 手上还是旧的 withdrawn A1，存储里 Job 又回到 grabbed——没有仓储
    // 条件时旧快照会把整单取消。
    vi.spyOn(repo, "listLedgerEntriesForJob").mockImplementationOnce(
      async (jobId) => {
        await repo.updateJob({ ...job, status: "open", reopenedAt: clock.now() });
        second = await marketplace.grab("w2", job.id);
        return realListLedgerEntries(jobId);
      },
    );
    clock.set(DEADLINE_TWO_HOURS_FIRST);

    await expect(rule(clock.now())).resolves.toBeUndefined();

    // 插桩确实生效：A2 真的长出来了（否则下面的「不变」空过）。
    expect(second).toBeDefined();
    expect((await marketplace.getJob(job.id))?.status).toBe("grabbed");
    expect(await marketplace.getAssignment(second!.id)).toEqual(
      expect.objectContaining({ id: second!.id, status: "grabbed" }),
    );
    // A1 的 withdrawn 快照原样保留，退款分录一笔没写。
    expect(await marketplace.getAssignment(assignment.id)).toEqual(
      expect.objectContaining({
        status: "withdrawn",
        noShowAt: JUDGED_TWO_HOURS_FIRST,
      }),
    );
    expect(await marketplace.getLedger()).toEqual(ledgerBefore);
    expect(opsAlertLines(alert)).toEqual([]);
  });

  it("快照之后同一条 Assignment 状态变了（不再是 withdrawn）：规则跳过，不取消、不追加分录，无告警（#2657）", async () => {
    const { clock, repo, marketplace, job, assignment, rule } =
      await noShowJudged(JUDGED_TWO_HOURS_FIRST);
    const ledgerBefore = await marketplace.getLedger();
    const alert = vi.spyOn(console, "error").mockImplementation(() => {});
    const realListUnresolvedNoShows = repo.listUnresolvedNoShows.bind(repo);
    let changed = false;
    // 候选快照取完立刻把同一条 Assignment 推进到别的状态（存储层直接
    // 条件更新）：规则的核对会读到新状态，走 current.status !==
    // "withdrawn" 分支静默跳过。
    vi.spyOn(repo, "listUnresolvedNoShows").mockImplementationOnce(async () => {
      const snapshot = await realListUnresolvedNoShows();
      const stored = await repo.getAssignment(assignment.id);
      if (stored === undefined) {
        throw new Error("判定好的 Assignment 意外消失");
      }
      changed =
        (await repo.transitionAssignment(
          { ...stored, status: "checkedIn", checkedInAt: clock.now() },
          preconditionOf("withdrawn", stored),
        )) !== undefined;
      return snapshot;
    });
    clock.set(DEADLINE_TWO_HOURS_FIRST);

    await expect(rule(clock.now())).resolves.toBeUndefined();

    expect(changed).toBe(true);
    expect((await marketplace.getJob(job.id))?.status).toBe("grabbed");
    expect(await marketplace.getLedger()).toEqual(ledgerBefore);
    expect(opsAlertLines(alert)).toEqual([]);
  });

  it("多条到期、其中一条取消报错：恰好一条告警（完整文案），报错的仍 grabbed，其余照常取消（#2657）", async () => {
    const ctx = setup();
    await grantPlumberCredential(ctx.repo, "w1");
    await grantPlumberCredential(ctx.repo, "w2");
    const job1 = await ctx.marketplace.publishJob(publishInput("r1"));
    const a1 = await ctx.marketplace.grab("w1", job1.id);
    const job2 = await ctx.marketplace.publishJob(publishInput("r2"));
    const a2 = await ctx.marketplace.grab("w2", job2.id);
    ctx.clock.set(JUDGED_TWO_HOURS_FIRST);
    await noShowRule({ repo: ctx.repo, notifier: new FakeNotifier() })(
      ctx.clock.now(),
    );
    // 两条都判定上了（夹具守卫，否则后面的「照常取消」空过）。
    expect((await ctx.marketplace.getAssignment(a1.id))?.status).toBe(
      "withdrawn",
    );
    expect((await ctx.marketplace.getAssignment(a2.id))?.status).toBe(
      "withdrawn",
    );
    const ledgerBefore = await ctx.marketplace.getLedger();
    const alert = vi.spyOn(console, "error").mockImplementation(() => {});
    // 候选按 seq 升序，job1 的 A1 在前：只有第一条报错，第二条走真数据。
    vi.spyOn(ctx.repo, "listLedgerEntriesForJob").mockRejectedValueOnce(
      new Error("ledger down"),
    );
    ctx.clock.set(DEADLINE_TWO_HOURS_FIRST);
    await expect(ctx.rule(ctx.clock.now())).resolves.toBeUndefined();

    expect(opsAlertLines(alert)).toEqual([
      `[ops-alert] no-show-auto-cancel-failed jobId=${job1.id} error=Error`,
    ]);
    expect((await ctx.marketplace.getJob(job1.id))?.status).toBe("grabbed");
    expect((await ctx.marketplace.getJob(job2.id))?.status).toBe("cancelled");
    const entries = await ctx.marketplace.getLedger();
    expect(
      entries.filter(
        (e) => e.jobId === job2.id && e.memo === "Refund Secured Amount",
      ),
    ).toHaveLength(1);
    expect(
      entries.filter(
        (e) => e.jobId === job2.id && e.memo === "Refund Service Fee",
      ),
    ).toHaveLength(1);
    // job1 一笔没加：它名下的分录与规则跑之前相同。
    expect(entries.filter((e) => e.jobId === job1.id)).toEqual(
      ledgerBefore.filter((e) => e.jobId === job1.id),
    );
  });

  it("Organization 名下 Job：发布 Member 与全部 Org Admin 各收一条，普通 Member 与 orgId 不收（#3346 口径）", async () => {
    const ctx = setup();
    const { org, job } = await orgNoShowJudged(
      ctx,
      [
        { userId: "m1", role: "member" },
        { userId: "m2", role: "member" },
      ],
      "m1",
    );

    ctx.clock.set(DEADLINE_TWO_HOURS_FIRST);
    await ctx.rule(ctx.clock.now());

    // 守卫：确实取消了（否则「只发给两人」可能空过）。
    expect((await ctx.marketplace.getJob(job.id))?.status).toBe("cancelled");
    // 整表比对：发布 Member 在前、管理员按加入顺序；事件只有 {kind, jobId}
    //（#27 红线，不带金额）。
    expect(autoCancelledNotifications(ctx.notifier)).toEqual([
      {
        userId: "m1",
        event: { kind: "jobNoShowAutoCancelled", jobId: job.id },
      },
      {
        userId: "creator",
        event: { kind: "jobNoShowAutoCancelled", jobId: job.id },
      },
    ]);
    // 非发布人的普通 Member 与 orgId 本身一条通知都不收。
    expect(
      ctx.notifier.items.filter(
        (item) => item.userId === "m2" || item.userId === org.id,
      ),
    ).toEqual([]);
  });

  it("企业单发单人本身是 Org Admin 时只收一条，不重复（#3346 口径）", async () => {
    const ctx = setup();
    const { job } = await orgNoShowJudged(
      ctx,
      [{ userId: "org-admin2", role: "admin" }],
      "creator",
    );

    ctx.clock.set(DEADLINE_TWO_HOURS_FIRST);
    await ctx.rule(ctx.clock.now());

    expect((await ctx.marketplace.getJob(job.id))?.status).toBe("cancelled");
    // 发布人就是管理员：Set 去重后恰好一人一条，另一名管理员照收。
    expect(autoCancelledNotifications(ctx.notifier)).toEqual([
      {
        userId: "creator",
        event: { kind: "jobNoShowAutoCancelled", jobId: job.id },
      },
      {
        userId: "org-admin2",
        event: { kind: "jobNoShowAutoCancelled", jobId: job.id },
      },
    ]);
  });

  it("企业单取消后重放（再跑一轮规则）不重发 jobNoShowAutoCancelled", async () => {
    const ctx = setup();
    const { job } = await orgNoShowJudged(
      ctx,
      [{ userId: "m1", role: "member" }],
      "m1",
    );

    ctx.clock.set(DEADLINE_TWO_HOURS_FIRST);
    await ctx.rule(ctx.clock.now());
    expect(autoCancelledNotifications(ctx.notifier)).toEqual([
      {
        userId: "m1",
        event: { kind: "jobNoShowAutoCancelled", jobId: job.id },
      },
      {
        userId: "creator",
        event: { kind: "jobNoShowAutoCancelled", jobId: job.id },
      },
    ]);

    // 重复推进：企业单同样只取消一次、通知不重发（沿用状态守卫）。
    ctx.clock.advance(3_600_000);
    await ctx.rule(ctx.clock.now());
    expect((await ctx.marketplace.getJob(job.id))?.status).toBe("cancelled");
    expect(autoCancelledNotifications(ctx.notifier)).toHaveLength(2);
  });

  it("publish 抛错只记日志（完整文案）：Job 照常 cancelled、无 ops 告警、通知一条没发", async () => {
    const { clock, marketplace, notifier, job, rule } =
      await noShowJudged(JUDGED_TWO_HOURS_FIRST);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const publish = vi
      .spyOn(notifier, "publish")
      .mockRejectedValueOnce(new TypeError("notifier down"));

    clock.set(DEADLINE_TWO_HOURS_FIRST);
    try {
      await expect(rule(clock.now())).resolves.toBeUndefined();

      expect((await marketplace.getJob(job.id))?.status).toBe("cancelled");
      expect(opsAlertLines(error)).toEqual([]);
      expect(error.mock.calls).toEqual([
        [`notification jobNoShowAutoCancelled ${job.id}: TypeError`],
      ]);
      expect(autoCancelledNotifications(notifier)).toEqual([]);
    } finally {
      publish.mockRestore();
      error.mockRestore();
    }
  });

  it("查收件人抛错（getOrganization 失败）只记日志（完整文案）：Job 照常 cancelled、无 ops 告警、一条没发", async () => {
    const { clock, repo, marketplace, notifier, job, rule } =
      await noShowJudged(JUDGED_TWO_HOURS_FIRST);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const getOrganization = vi
      .spyOn(repo, "getOrganization")
      .mockRejectedValueOnce(new Error("org down"));

    clock.set(DEADLINE_TWO_HOURS_FIRST);
    try {
      await expect(rule(clock.now())).resolves.toBeUndefined();

      expect((await marketplace.getJob(job.id))?.status).toBe("cancelled");
      expect(opsAlertLines(error)).toEqual([]);
      expect(error.mock.calls).toEqual([
        [`notification jobNoShowAutoCancelled ${job.id}: Error`],
      ]);
      expect(autoCancelledNotifications(notifier)).toEqual([]);
    } finally {
      getOrganization.mockRestore();
      error.mockRestore();
    }
  });

  it("不注入 notifier：取消照常成功、不发通知、不报错", async () => {
    const { clock, repo, marketplace, notifier, job } =
      await noShowJudged(JUDGED_TWO_HOURS_FIRST);
    const rule = noShowAutoCancelRule({ repo });

    clock.set(DEADLINE_TWO_HOURS_FIRST);
    await expect(rule(clock.now())).resolves.toBeUndefined();

    expect((await marketplace.getJob(job.id))?.status).toBe("cancelled");
    expect(autoCancelledNotifications(notifier)).toEqual([]);
  });
});

// #3539：核对读不再整表 listAssignments，换成只按到期候选 Job 的
// listAssignmentsForJobs。换上计数仓库后，加 100 条别的 Job 的
// Assignment 前后整份 repo 调用表一致——回归成整表读时变红。
describe("noShowAutoCancelRule 不再整表读取（#3539）", () => {
  it("加 100 条别的 Job 的 Assignment 前后整份 repo 调用一致；listAssignments 0 次，listAssignmentsForJobs 恰好 1 次且只收到期候选的 Job", async () => {
    const { clock, repo, marketplace, job, assignment } =
      await noShowJudged(JUDGED_TWO_HOURS_FIRST);
    // 规则换上计数代理（marketplace 的造数命令仍走原仓库）：候选固定为
    // 旧快照，Job 已重新放出且被别的 Worker 再 Grab——两轮的候选相同、
    // 都在「当前 Assignment 已换人」处跳过，前后调用表才可比。
    const counted = countingProxy(repo);
    const rule = noShowAutoCancelRule({ repo: counted.proxy });
    const stale = await repo.listUnresolvedNoShows();
    expect(stale.map((item) => item.assignment.id)).toEqual([assignment.id]);
    vi.spyOn(repo, "listUnresolvedNoShows").mockImplementation(
      async () => stale,
    );
    // 重新放出 → W2 再 Grab：当前 Assignment 换人，规则核对后跳过。
    await repo.updateJob({
      ...job,
      status: "open",
      reopenedAt: new Date("2026-12-09T10:00:00.000Z"),
    });
    await grantPlumberCredential(repo, "w2");
    await marketplace.grab("w2", job.id);
    // 记下 listAssignmentsForJobs 收到的 jobIds：只该有到期候选的 Job。
    const forJobsSpy = vi.spyOn(repo, "listAssignmentsForJobs");

    const runRule = async () => {
      clock.set(DEADLINE_TWO_HOURS_FIRST);
      counted.reset();
      await rule(clock.now());
      return { ...counted.calls };
    };

    const few = await runRule();
    expect(few.listUnresolvedNoShows).toBe(1);
    // #3539：核对读按 Job 读——整表 listAssignments 0 次，
    // listAssignmentsForJobs 恰好 1 次。
    expect(few.listAssignments).toBeUndefined();
    expect(few.listAssignmentsForJobs).toBe(1);
    // 跳过：Job 仍 grabbed、W2 的行没被动。
    expect((await marketplace.getJob(job.id))?.status).toBe("grabbed");
    expect(
      (await repo.listAssignments()).find((a) => a.workerId === "w2")?.status,
    ).toBe("grabbed");

    // 100 条别的 Job 的 Assignment：别的 Requester 的单（不在到期候选
    // 里，不该进 jobIds）逐张被 w2 直接走仓库层 Grab，slot 错开时间窗
    //（#479 的重叠拦截按工人算）。
    for (const slot of Array.from({ length: 100 }, (_, i) => i + 1)) {
      const offset = slot * 3 * 3_600_000;
      const otherJob = await repo.saveJob({
        requesterId: "requester-noise",
        title: `Someone else's job ${slot}`,
        description: { text: "Not due", lang: "en" },
        price: 9000,
        timeWindow: {
          start: new Date(new Date("2027-01-08T20:00:00Z").getTime() + offset),
          end: new Date(new Date("2027-01-08T22:00:00Z").getTime() + offset),
        },
        status: "open",
        publishedAt: new Date("2027-01-01T00:00:00Z"),
      });
      const claimed = await repo.claimJob(
        otherJob.id,
        "w2",
        new Date("2027-01-09T00:00:00Z"),
      );
      if (claimed === undefined) {
        throw new Error(`claimJob(第 ${slot} 张) 意外返回 undefined`);
      }
    }

    const many = await runRule();
    expect(many).toEqual(few);
    // 传入的 jobIds 只有到期候选的 Job（两轮各一次），100 张别人的单不在里面。
    expect(forJobsSpy).toHaveBeenCalledTimes(2);
    expect(forJobsSpy.mock.calls[0]![0]).toEqual([job.id]);
    expect(forJobsSpy.mock.calls[1]![0]).toEqual([job.id]);
  });

  // 语义等价（#3539）：核对读换成 listAssignmentsForJobs 后，两种多行
  // 历史下「当前 Assignment」与取消结果和改前（整表读）一致。
  it("放弃后再 Grab：判定与自动取消都落在新的 A2 上，放弃旧行不动，取消结果与改前一致", async () => {
    const { clock, repo, marketplace, notifier, rule } = setup();
    await grantPlumberCredential(repo);
    const job = await marketplace.publishJob(publishInput("r1"));
    const a1 = await marketplace.grab("w1", job.id);
    // 放弃（#629）：A1 withdrawn + abandonedAt、Job 回 open。
    const T_ABANDON = new Date("2026-12-08T09:00:00.000Z");
    clock.set(T_ABANDON);
    await marketplace.abandon("w1", a1.id);
    const abandoned = await marketplace.getAssignment(a1.id);
    expect(abandoned?.status).toBe("withdrawn");
    expect(abandoned?.abandonedAt?.getTime()).toBe(T_ABANDON.getTime());
    // W2 再 Grab：当前 Assignment 换成 A2。
    await grantPlumberCredential(repo, "w2");
    const a2 = await marketplace.grab("w2", job.id);

    // W2 被判 No-show：判定与 noShowAt 都在 A2 上。
    clock.set(JUDGED_TWO_HOURS_FIRST);
    await noShowRule({ repo, notifier: new FakeNotifier() })(clock.now());
    const judged = await marketplace.getAssignment(a2.id);
    expect(judged?.status).toBe("withdrawn");
    expect(judged?.noShowAt?.getTime()).toBe(JUDGED_TWO_HOURS_FIRST.getTime());
    // 放弃旧行原样：没有 noShowAt、abandonedAt 保留。
    const a1After = await marketplace.getAssignment(a1.id);
    expect(a1After?.noShowAt).toBeUndefined();
    expect(a1After?.abandonedAt?.getTime()).toBe(T_ABANDON.getTime());

    // 到 A2 的时限自动取消：整单取消、SECURED 与 FEE 各退一条、通知恰好
    // 一条给 Requester——与改前一致。
    clock.set(DEADLINE_TWO_HOURS_FIRST);
    await rule(clock.now());
    expect((await marketplace.getJob(job.id))?.status).toBe("cancelled");
    const entries = await marketplace.getLedger();
    expect(
      entries.filter((e) => e.memo === "Refund Secured Amount"),
    ).toHaveLength(1);
    expect(entries.filter((e) => e.memo === "Refund Service Fee")).toHaveLength(
      1,
    );
    expect(autoCancelledNotifications(notifier)).toEqual([
      {
        userId: "r1",
        event: { kind: "jobNoShowAutoCancelled", jobId: job.id },
      },
    ]);
  });

  it("No-show 重开：不许按旧行提前取消，到重开的 A2 自己的时限才取消，结果与改前一致", async () => {
    const { clock, repo, marketplace, notifier, job, assignment, rule } =
      await noShowJudged(JUDGED_TWO_HOURS_FIRST);
    // 重新放出（#2557 的页面做的事，照 #2598 契约测试直接改 Job 状态并
    // 延长窗口）→ W2 再 Grab。
    clock.set(new Date("2026-12-09T10:00:00.000Z"));
    await repo.updateJob({
      ...job,
      status: "open",
      reopenedAt: new Date("2026-12-09T09:30:00.000Z"),
      timeWindow: { start: START, end: new Date("2026-12-09T14:00:00.000Z") },
    });
    await grantPlumberCredential(repo, "w2");
    await marketplace.grab("w2", job.id);

    // 旧行 A1 的时限（11:00）已到：当前 Assignment 是 W2 的在用行，
    // 不许按旧行把整单取消。
    clock.set(DEADLINE_TWO_HOURS_FIRST);
    const ledgerBefore = await marketplace.getLedger();
    await rule(clock.now());
    expect((await marketplace.getJob(job.id))?.status).toBe("grabbed");
    // 没有取消分录：账本与跑规则前一致。
    expect(await marketplace.getLedger()).toEqual(ledgerBefore);

    // W2 11:30 也被判 No-show：判定在 A2 上，A1 原样（noShowAt 保留、
    // 无 abandonedAt）。
    clock.set(new Date("2026-12-09T11:30:00.000Z"));
    await noShowRule({ repo, notifier: new FakeNotifier() })(clock.now());
    const a2 = (await repo.listAssignments()).find((a) => a.workerId === "w2")!;
    expect(a2.status).toBe("withdrawn");
    expect(a2.noShowAt?.getTime()).toBe(
      new Date("2026-12-09T11:30:00.000Z").getTime(),
    );
    const a1 = await marketplace.getAssignment(assignment.id);
    expect(a1?.noShowAt?.getTime()).toBe(JUDGED_TWO_HOURS_FIRST.getTime());
    expect(a1?.abandonedAt).toBeUndefined();

    // 到 W2 自己的时限（2 小时先到：13:30 < 延长后的窗口结束 14:00）才
    // 取消：SECURED 与 FEE 各退一条、通知恰好一条给 Requester——与改前一致。
    clock.set(new Date("2026-12-09T13:30:00.000Z"));
    await rule(clock.now());
    expect((await marketplace.getJob(job.id))?.status).toBe("cancelled");
    const entries = await marketplace.getLedger();
    expect(
      entries.filter((e) => e.memo === "Refund Secured Amount"),
    ).toHaveLength(1);
    expect(entries.filter((e) => e.memo === "Refund Service Fee")).toHaveLength(
      1,
    );
    expect(autoCancelledNotifications(notifier)).toEqual([
      {
        userId: "r1",
        event: { kind: "jobNoShowAutoCancelled", jobId: job.id },
      },
    ]);
  });
});
