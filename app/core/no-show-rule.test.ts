// noShowRule 的判定（#2546）：Time Window 开始 + Category 宽限分钟数已过、
// 仍是 grabbed 的 Assignment 转 withdrawn 并写 noShowAt。本票规则还没接进
// dueRules（#2547），测试直接调用规则函数；Job 与 Assignment 经
// createMarketplace 的公开命令造出。
import { describe, expect, it, vi } from "vitest";

import { checkInOpensAt } from "./check-in-rejected";
import type { PublishJobInput } from "./marketplace";
import { createMarketplace } from "./marketplace";
import { noShowDeadline, noShowRule, REOPEN_TRAVEL_MINUTES } from "./no-show-rule";
import {
  FakeClock,
  FakeNotifier,
  FakePaymentGateway,
  FakeSmsSender,
  InMemoryPhotoStore,
  InMemoryRepository,
} from "./fakes";
import { withInstantPayment } from "./fakes/instant-payment";

const NOW = new Date("2026-12-08T08:00:00.000Z");
const START = new Date("2026-12-09T08:00:00.000Z");
const MINUTE = 60_000;
/** 预置 Category 没写宽限，按默认 30 分钟。 */
const DEFAULT_DEADLINE = new Date(START.getTime() + 30 * MINUTE);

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
  return { clock, repo, notifier, marketplace, rule: noShowRule({ repo, notifier }) };
}

const NO_SHOW_KINDS: ReadonlySet<string> = new Set([
  "assignmentNoShow",
  "assignmentNoShowWorker",
]);

/** grab 时已给 Requester 发过 jobGrabbed，只挑两种 No-show 通知。 */
function noShowNotifications(ctx: ReturnType<typeof setup>) {
  return ctx.notifier.items
    .filter((n) => NO_SHOW_KINDS.has(n.event.kind))
    .map((n) => ({ userId: n.userId, event: n.event }));
}

/**
 * 「不动」用例的否定断言之前先确认 notifier 已接上：grab 时 Requester
 * 收到过 jobGrabbed，否则「没有 No-show 通知」可能是没接上而空过。
 */
function expectNoNoShowNotification(ctx: ReturnType<typeof setup>) {
  expect(ctx.notifier.items.some((n) => n.event.kind === "jobGrabbed")).toBe(true);
  expect(noShowNotifications(ctx)).toEqual([]);
}

function publishInput(categoryId: string): PublishJobInput {
  return {
    requesterId: "r1",
    title: "Move a sofa",
    description: { text: "Sofa move", lang: "en" },
    price: 10_000,
    categoryId,
    timeWindow: { start: START, end: new Date("2026-12-09T12:00:00.000Z") },
  };
}

/** 送货类（取货点 Check-in，GLOSSARY「Check-in」）的发布输入。 */
function deliveryInput(): PublishJobInput {
  return {
    ...publishInput("delivery"),
    address: {
      street: "12 Penrose Road",
      suburb: "Mount Wellington",
      city: "Auckland",
      postcode: "1060",
    },
    delivery: {
      dropoff: {
        street: "128 Ponsonby Road",
        suburb: "Ponsonby",
        city: "Auckland",
        postcode: "1011",
      },
      pickupReference: "PM-48213",
      cargoSize: "12 lengths of 4.8 m timber",
      cargoWeightKg: 180,
    },
  };
}

async function grabbed(
  ctx: ReturnType<typeof setup>,
  input: PublishJobInput = publishInput("moving"),
  workerId = "w1",
) {
  const job = await ctx.marketplace.publishJob(input);
  const assignment = await ctx.marketplace.grab(workerId, job.id);
  return { job, assignment };
}

/**
 * 重新放出的单（#2556）：发布后写 reopenedAt、延长 Time Window 结束（命令
 * 由 #2557 加），时钟拨到开始之后的 REOPEN_GRABBED_AT 再 Grab。
 */
const REOPEN_GRABBED_AT = new Date(START.getTime() + 2 * 60 * MINUTE);
/** 10:00Z 抢单 + 60 分钟路程 + 默认宽限 30 分钟。 */
const REOPEN_DEADLINE = new Date(REOPEN_GRABBED_AT.getTime() + 90 * MINUTE);

async function reopenedGrabbed(ctx: ReturnType<typeof setup>) {
  const published = await ctx.marketplace.publishJob(publishInput("moving"));
  const job = {
    ...published,
    reopenedAt: new Date(START.getTime() + 60 * MINUTE),
    timeWindow: { start: START, end: new Date("2026-12-09T14:00:00.000Z") },
  };
  await ctx.repo.updateJob(job);
  ctx.clock.set(REOPEN_GRABBED_AT);
  const assignment = await ctx.marketplace.grab("w1", job.id);
  return { job, assignment };
}

async function checkIn(ctx: ReturnType<typeof setup>, assignmentId: string) {
  ctx.clock.set(new Date(checkInOpensAt({ start: START, end: START }).getTime() + MINUTE));
  const photo = (text: string) => ({
    data: new TextEncoder().encode(text),
    capturedAt: ctx.clock.now(),
  });
  return ctx.marketplace.checkIn("w1", assignmentId, {
    beforePhotos: [photo("before-1"), photo("before-2")],
  });
}

async function assignmentOf(repo: InMemoryRepository, id: string) {
  return (await repo.listAssignments()).find((a) => a.id === id);
}

describe("noShowDeadline", () => {
  it("截止时刻 = Time Window 开始 + 宽限分钟数（宽限 0 即开始时刻）", async () => {
    const ctx = setup();
    const job = await ctx.marketplace.publishJob(publishInput("moving"));
    expect(noShowDeadline(job, { grabbedAt: NOW }, 30)).toEqual(DEFAULT_DEADLINE);
    expect(noShowDeadline(job, { grabbedAt: NOW }, 0)).toEqual(START);
  });

  it("重新放出的单：截止 = grabbedAt + 60 分钟 + 宽限（宽限 0 即 grabbedAt + 60），不看 Time Window 开始（#2556）", async () => {
    const ctx = setup();
    const { job, assignment } = await reopenedGrabbed(ctx);
    expect(REOPEN_TRAVEL_MINUTES).toBe(60);
    expect(noShowDeadline(job, assignment, 30)).toEqual(REOPEN_DEADLINE);
    expect(noShowDeadline(job, assignment, 0)).toEqual(
      new Date(REOPEN_GRABBED_AT.getTime() + 60 * MINUTE),
    );
  });
});

describe("noShowRule", () => {
  it("重新放出的单截止前 1 毫秒不动：开始 + 宽限早已过，仍是 grabbed、没有 noShowAt（#2556）", async () => {
    const ctx = setup();
    const { assignment } = await reopenedGrabbed(ctx);

    await ctx.rule(new Date(REOPEN_DEADLINE.getTime() - 1));

    const after = await assignmentOf(ctx.repo, assignment.id);
    expect(after?.status).toBe("grabbed");
    expect(after).not.toHaveProperty("noShowAt");
    expectNoNoShowNotification(ctx);
  });

  it("重新放出的单到 grabbedAt + 60 分钟 + 宽限判定：withdrawn、noShowAt = now，Job 仍 grabbed，账本不追加（#2556）", async () => {
    const ctx = setup();
    const { job, assignment } = await reopenedGrabbed(ctx);
    const ledgerBefore = await ctx.marketplace.getLedger();

    await ctx.rule(REOPEN_DEADLINE);

    const after = await assignmentOf(ctx.repo, assignment.id);
    expect(after?.status).toBe("withdrawn");
    expect(after?.noShowAt).toEqual(REOPEN_DEADLINE);
    expect((await ctx.marketplace.getJob(job.id))?.status).toBe("grabbed");
    expect(await ctx.marketplace.getLedger()).toEqual(ledgerBefore);
  });

  it("截止前 1 毫秒不动：仍是 grabbed、没有 noShowAt", async () => {
    const ctx = setup();
    const { assignment } = await grabbed(ctx);

    await ctx.rule(new Date(DEFAULT_DEADLINE.getTime() - 1));

    const after = await assignmentOf(ctx.repo, assignment.id);
    expect(after?.status).toBe("grabbed");
    expect(after).not.toHaveProperty("noShowAt");
    expectNoNoShowNotification(ctx);
  });

  it("到点判定：Assignment 变 withdrawn、noShowAt = now、abandonedAt 为空，Job 仍 grabbed，账本不追加", async () => {
    const ctx = setup();
    const { job, assignment } = await grabbed(ctx);
    const ledgerBefore = await ctx.marketplace.getLedger();

    await ctx.rule(DEFAULT_DEADLINE);

    const after = await assignmentOf(ctx.repo, assignment.id);
    expect(after?.status).toBe("withdrawn");
    expect(after?.noShowAt).toEqual(DEFAULT_DEADLINE);
    expect(after?.abandonedAt).toBeUndefined();
    expect((await ctx.marketplace.getJob(job.id))?.status).toBe("grabbed");
    expect(await ctx.marketplace.getLedger()).toEqual(ledgerBefore);
  });

  it("读 Category 当前宽限：改成 60 后 30 分钟不动、60 分钟才判；改成 0 时开始即判", async () => {
    const ctx = setup();
    const moving = await ctx.repo.getCategory("moving");
    const delivery = await ctx.repo.getCategory("delivery");
    if (moving === undefined || delivery === undefined) throw new Error("preset missing");
    const long = await grabbed(ctx);
    const zero = await grabbed(ctx, deliveryInput(), "w2");
    // 发布之后才改：判定读当前值、不读 Job 快照（#2533 D2）
    await ctx.repo.saveCategory({ ...moving, noShowGraceMinutes: 60 });
    await ctx.repo.saveCategory({ ...delivery, noShowGraceMinutes: 0 });

    await ctx.rule(new Date(START.getTime() - 1));
    expect((await assignmentOf(ctx.repo, zero.assignment.id))?.status).toBe("grabbed");

    await ctx.rule(START);
    expect((await assignmentOf(ctx.repo, zero.assignment.id))?.noShowAt).toEqual(START);

    await ctx.rule(DEFAULT_DEADLINE);
    expect((await assignmentOf(ctx.repo, long.assignment.id))?.status).toBe("grabbed");

    const sixty = new Date(START.getTime() + 60 * MINUTE);
    await ctx.rule(sixty);
    const after = await assignmentOf(ctx.repo, long.assignment.id);
    expect(after?.status).toBe("withdrawn");
    expect(after?.noShowAt).toEqual(sixty);
  });

  it("已 Check-in 的不动", async () => {
    const ctx = setup();
    const { assignment } = await grabbed(ctx);
    await checkIn(ctx, assignment.id);

    await ctx.rule(DEFAULT_DEADLINE);

    const after = await assignmentOf(ctx.repo, assignment.id);
    expect(after?.status).toBe("checkedIn");
    expect(after).not.toHaveProperty("noShowAt");
    expectNoNoShowNotification(ctx);
  });

  it("送货类在取货点 Check-in 的不动", async () => {
    const ctx = setup();
    const { assignment } = await grabbed(ctx, deliveryInput());
    await checkIn(ctx, assignment.id);

    await ctx.rule(DEFAULT_DEADLINE);

    const after = await assignmentOf(ctx.repo, assignment.id);
    expect(after?.status).toBe("checkedIn");
    expect(after).not.toHaveProperty("noShowAt");
    expectNoNoShowNotification(ctx);
  });

  it("已放弃的不动：abandonedAt 保持、不写 noShowAt", async () => {
    const ctx = setup();
    const { assignment } = await grabbed(ctx);
    const abandoned = await ctx.marketplace.abandon("w1", assignment.id);

    await ctx.rule(DEFAULT_DEADLINE);

    const after = await assignmentOf(ctx.repo, assignment.id);
    expect(after?.status).toBe("withdrawn");
    expect(after?.abandonedAt).toEqual(abandoned.abandonedAt);
    expect(after).not.toHaveProperty("noShowAt");
    expectNoNoShowNotification(ctx);
  });

  it("已判过 No-show 的不动：再跑一轮 noShowAt 仍是第一次的时刻", async () => {
    const ctx = setup();
    const { assignment } = await grabbed(ctx);
    await ctx.rule(DEFAULT_DEADLINE);
    const write = vi.spyOn(ctx.repo, "transitionAssignment");

    await ctx.rule(new Date(DEFAULT_DEADLINE.getTime() + 10 * MINUTE));

    expect(write).not.toHaveBeenCalled();
    expect((await assignmentOf(ctx.repo, assignment.id))?.noShowAt).toEqual(
      DEFAULT_DEADLINE,
    );
  });

  it("并发两轮只写一次：第二轮的条件更新被前置条件挡下", async () => {
    const ctx = setup();
    const { assignment } = await grabbed(ctx);
    const write = vi.spyOn(ctx.repo, "transitionAssignment");
    const later = new Date(DEFAULT_DEADLINE.getTime() + 1);

    await Promise.all([ctx.rule(DEFAULT_DEADLINE), ctx.rule(later)]);

    // 两轮都读到了候选、都尝试写，只有一次写成
    expect(write).toHaveBeenCalledTimes(2);
    const results = await Promise.all(write.mock.results.map((r) => r.value));
    expect(results.filter((r) => r !== undefined)).toHaveLength(1);
    expect((await assignmentOf(ctx.repo, assignment.id))?.noShowAt).toEqual(
      DEFAULT_DEADLINE,
    );
  });

  it("读出候选后被 Check-in 抢先：前置条件挡下，仍是 checkedIn、没有 noShowAt", async () => {
    const ctx = setup();
    const { assignment } = await grabbed(ctx);
    const stale = await ctx.repo.listOverdueGrabbedAssignments(DEFAULT_DEADLINE);
    expect(stale.map((c) => c.assignment.id)).toEqual([assignment.id]);
    await checkIn(ctx, assignment.id);
    vi.spyOn(ctx.repo, "listOverdueGrabbedAssignments").mockResolvedValue(stale);

    await ctx.rule(DEFAULT_DEADLINE);

    const after = await assignmentOf(ctx.repo, assignment.id);
    expect(after?.status).toBe("checkedIn");
    expect(after).not.toHaveProperty("noShowAt");
    expectNoNoShowNotification(ctx);
  });

  it("单条写库抛错不拖垮其他条：打一条只带 id 与错误名的告警，后一条照常判定", async () => {
    const ctx = setup();
    const first = await grabbed(ctx);
    const second = await grabbed(ctx, publishInput("moving"), "w2");
    const original = ctx.repo.transitionAssignment.bind(ctx.repo);
    vi.spyOn(ctx.repo, "transitionAssignment").mockImplementation(async (next, expected) => {
      if (next.id === first.assignment.id) throw new TypeError("secret detail");
      return original(next, expected);
    });
    const alert = vi.spyOn(console, "error").mockImplementation(() => {});

    await ctx.rule(DEFAULT_DEADLINE);

    expect((await assignmentOf(ctx.repo, first.assignment.id))?.status).toBe("grabbed");
    expect((await assignmentOf(ctx.repo, second.assignment.id))?.status).toBe("withdrawn");
    expect(alert).toHaveBeenCalledTimes(1);
    expect(alert.mock.calls[0].join(" ")).toBe(
      `[ops-alert] no-show-failed assignmentId=${first.assignment.id} jobId=${first.job.id} error=TypeError`,
    );
    alert.mockRestore();
  });

  it("判定后通知：Worker 恰好一条 assignmentNoShowWorker、Requester 恰好一条 assignmentNoShow，事件只带 jobId 与 assignmentId（#2613）", async () => {
    const ctx = setup();
    const { job, assignment } = await grabbed(ctx);
    const publish = vi.spyOn(ctx.notifier, "publish");

    await ctx.rule(DEFAULT_DEADLINE);

    // 看传给 publish 的原始事件（FakeNotifier 写入侧会按白名单挑字段）
    expect(publish.mock.calls).toEqual([
      ["w1", { kind: "assignmentNoShowWorker", jobId: job.id, assignmentId: assignment.id }],
      ["r1", { kind: "assignmentNoShow", jobId: job.id, assignmentId: assignment.id }],
    ]);
    expect(noShowNotifications(ctx)).toEqual([
      {
        userId: "w1",
        event: { kind: "assignmentNoShowWorker", jobId: job.id, assignmentId: assignment.id },
      },
      {
        userId: "r1",
        event: { kind: "assignmentNoShow", jobId: job.id, assignmentId: assignment.id },
      },
    ]);
  });

  it("再跑一轮不重复发：No-show 通知仍各一条（#2613）", async () => {
    const ctx = setup();
    await grabbed(ctx);
    await ctx.rule(DEFAULT_DEADLINE);
    expect(noShowNotifications(ctx)).toHaveLength(2);

    await ctx.rule(new Date(DEFAULT_DEADLINE.getTime() + 10 * MINUTE));

    expect(noShowNotifications(ctx).map((n) => [n.userId, n.event.kind])).toEqual([
      ["w1", "assignmentNoShowWorker"],
      ["r1", "assignmentNoShow"],
    ]);
  });

  it("并发两轮只发一次：条件更新没写成的那一轮不发通知（#2613）", async () => {
    const ctx = setup();
    await grabbed(ctx);

    await Promise.all([
      ctx.rule(DEFAULT_DEADLINE),
      ctx.rule(new Date(DEFAULT_DEADLINE.getTime() + 1)),
    ]);

    expect(noShowNotifications(ctx).map((n) => [n.userId, n.event.kind])).toEqual([
      ["w1", "assignmentNoShowWorker"],
      ["r1", "assignmentNoShow"],
    ]);
  });

  it("给 Worker 发送失败：Requester 照常收到，判定不回滚，只记一条带 kind、id 与错误名的日志（#2613）", async () => {
    const ctx = setup();
    const { job, assignment } = await grabbed(ctx);
    const original = ctx.notifier.publish.bind(ctx.notifier);
    vi.spyOn(ctx.notifier, "publish").mockImplementation(async (userId, event) => {
      if (userId === "w1") throw new TypeError("secret detail");
      return original(userId, event);
    });
    const log = vi.spyOn(console, "error").mockImplementation(() => {});

    await ctx.rule(DEFAULT_DEADLINE);

    const after = await assignmentOf(ctx.repo, assignment.id);
    expect(after?.status).toBe("withdrawn");
    expect(after?.noShowAt).toEqual(DEFAULT_DEADLINE);
    expect(noShowNotifications(ctx)).toEqual([
      {
        userId: "r1",
        event: { kind: "assignmentNoShow", jobId: job.id, assignmentId: assignment.id },
      },
    ]);
    expect(log.mock.calls).toEqual([
      [`notification assignmentNoShowWorker ${assignment.id}: TypeError`],
    ]);
    log.mockRestore();
  });

  it("给 Requester 发送失败：Worker 照常收到，判定不回滚，只记一条带 kind、id 与错误名的日志（#2613）", async () => {
    const ctx = setup();
    const { job, assignment } = await grabbed(ctx);
    const original = ctx.notifier.publish.bind(ctx.notifier);
    vi.spyOn(ctx.notifier, "publish").mockImplementation(async (userId, event) => {
      if (userId === "r1") throw new RangeError("secret detail");
      return original(userId, event);
    });
    const log = vi.spyOn(console, "error").mockImplementation(() => {});

    await ctx.rule(DEFAULT_DEADLINE);

    const after = await assignmentOf(ctx.repo, assignment.id);
    expect(after?.status).toBe("withdrawn");
    expect(after?.noShowAt).toEqual(DEFAULT_DEADLINE);
    expect(noShowNotifications(ctx)).toEqual([
      {
        userId: "w1",
        event: { kind: "assignmentNoShowWorker", jobId: job.id, assignmentId: assignment.id },
      },
    ]);
    expect(log.mock.calls).toEqual([
      [`notification assignmentNoShow ${assignment.id}: RangeError`],
    ]);
    log.mockRestore();
  });

  it("查 Requester 收件人抛错：Worker 照常收到，判定不回滚，只记一条日志（#2613）", async () => {
    const ctx = setup();
    const { job, assignment } = await grabbed(ctx);
    vi.spyOn(ctx.repo, "getOrganization").mockRejectedValue(new SyntaxError("secret detail"));
    const log = vi.spyOn(console, "error").mockImplementation(() => {});

    await ctx.rule(DEFAULT_DEADLINE);

    const after = await assignmentOf(ctx.repo, assignment.id);
    expect(after?.status).toBe("withdrawn");
    expect(after?.noShowAt).toEqual(DEFAULT_DEADLINE);
    expect(noShowNotifications(ctx)).toEqual([
      {
        userId: "w1",
        event: { kind: "assignmentNoShowWorker", jobId: job.id, assignmentId: assignment.id },
      },
    ]);
    expect(log.mock.calls).toEqual([
      [`notification assignmentNoShow ${assignment.id}: SyntaxError`],
    ]);
    log.mockRestore();
  });

  it("Organization 名下 Job：assignmentNoShow 只发给发布 Member，orgId 与管理员不收（#2613，ADR 0007）", async () => {
    const ctx = setup();
    await ctx.repo.createUser({ id: "creator", phone: "+64210000010", role: "requester" });
    await ctx.repo.createUser({ id: "m1", phone: "+64210000012", role: "requester" });
    const org = await ctx.repo.createOrganizationWithAdmin(
      { name: "Acme Ltd", nzbn: "1234567890123", createdAt: NOW },
      "creator",
    );
    await ctx.repo.addOrganizationMember({ orgId: org.id, userId: "m1", role: "member" });
    const { job, assignment } = await grabbed(ctx, {
      ...publishInput("moving"),
      requesterId: org.id,
      publishedBy: "m1",
    });

    await ctx.rule(DEFAULT_DEADLINE);

    expect(noShowNotifications(ctx)).toEqual([
      {
        userId: "w1",
        event: { kind: "assignmentNoShowWorker", jobId: job.id, assignmentId: assignment.id },
      },
      {
        userId: "m1",
        event: { kind: "assignmentNoShow", jobId: job.id, assignmentId: assignment.id },
      },
    ]);
  });
});
