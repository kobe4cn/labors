// autoGrabPauseRule 的到期行为（#1956，ADR 0014）：Reliability 掉到门槛
// 以下时，启用中的 Auto-Grab Rule 视为自动暂停，给 Worker 发一次
// autoGrabPaused 站内通知（#1951）；同一次下跌期间不重复通知（#1955 的
// 「暂停已通知」标记），恢复资格后清掉标记，再跌时再通知一次。测试用
// InMemory 仓库 + FakeClock 推进后调 advanceToNow（结构照
// auto-grab-rule.test.ts），Reliability 下跌照同文件「Reliability 低于
// 规则门槛的不分配」的造法：门槛抬到 90，一条开始后放弃得 70 分（仍够
// grab 自己的 60 分下限，只有规则这一层挡得住）。「已暂停」不改
// enabled（#1908），每个用例都断言规则还是启用状态。
import { describe, expect, it } from "vitest";

import { autoGrabPauseRule } from "./auto-grab-pause-rule";
import { autoGrabRule } from "./auto-grab-rule";
import {
  FakeClock,
  FakeNotifier,
  FakePaymentGateway,
  FakeSmsSender,
  InMemoryPhotoStore,
  InMemoryRepository,
} from "./fakes";
import { withInstantPayment } from "./fakes/instant-payment";
import { createMarketplace, type PublishJobInput } from "./marketplace";
import type { AutoGrabRule, NewJob, WorkerProfile } from "./ports";
import { DEFAULT_AUTO_GRAB_CONFIG } from "./ports/open-phase";

// NOW 是 Auckland 21:00；Time Window 在 48 小时后、同一 Auckland 本地日
// 的 11:00–12:00（周五），落在规则时段 09:00–18:00 内。
const NOW = new Date("2026-12-08T08:00:00.000Z");
const START = new Date("2026-12-10T22:00:00.000Z");
const END = new Date("2026-12-10T23:00:00.000Z");
const MINUTE_MS = 60_000;

async function setup(opts: { autoGrab?: boolean } = {}) {
  const clock = new FakeClock(NOW);
  const repo = new InMemoryRepository();
  const notifier = new FakeNotifier();
  // 规则的通知单独收集：marketplace 自己的通知渠道（jobGrabbed 等）不
  // 会混进来，断言不用按渠道过滤。
  const ruleNotifier = new FakeNotifier();
  const sms = new FakeSmsSender();
  const payments = new FakePaymentGateway();
  // 记录暂停规则查过谁 Reliability：newcomer 要在查 Reliability 之前挡
  // 掉（查询预算：Reliability 只对不是 newcomer、没被 Ban 的人查）。
  const reliabilityCalls: string[] = [];
  const raw = createMarketplace({
    clock,
    repo,
    payments,
    notifier,
    photos: new InMemoryPhotoStore(),
    sms,
    // settle 闭包懒取下面的 marketplace（TDZ 在规则真正跑 advanceToNow
    // 时才解引用，写法照 marketplace.server.ts 的 paymentReconcileRule）。
    dueRules: [
      autoGrabPauseRule({
        repo,
        notifier: ruleNotifier,
        settle: () => ({
          getReliability: async (workerId: string) => {
            reliabilityCalls.push(workerId);
            return marketplace.getReliability(workerId);
          },
        }),
      }),
      // 暂停期间不被自动分配的用例把 autoGrabRule 也放进同一轮，顺序与
      // 生产接线一致：暂停通知规则在前，自动抢单在后。
      ...(opts.autoGrab
        ? [
            autoGrabRule({
              repo,
              notifier: ruleNotifier,
              settle: () => marketplace,
            }),
          ]
        : []),
    ],
  });
  const marketplace = withInstantPayment(raw);
  return { clock, repo, marketplace, notifier, ruleNotifier, reliabilityCalls, sms };
}

/** 基准 Profile（照 auto-grab-rule.test.ts）：Mount Eden / Auckland，半径 15，plumbing，ute + trailer + car。 */
function baseProfile(overrides: Partial<WorkerProfile> = {}): WorkerProfile {
  return {
    userId: "worker-1",
    homeSuburb: "Mount Eden",
    homeCity: "Auckland",
    radiusKm: 15,
    categoryIds: ["plumbing"],
    equipment: ["ute", "trailer", "car"],
    ...overrides,
  };
}

/** 建一个带资料与有效 plumber 凭证的 Worker（#717 的 Grab 门禁）。 */
async function workerWithProfile(
  repo: InMemoryRepository,
  phone: string,
  overrides: Partial<WorkerProfile> = {},
) {
  const user = await repo.createUser({ phone, role: "worker" });
  await repo.saveWorkerProfile(baseProfile({ userId: user.id, ...overrides }));
  await repo.createWorkerCredential({
    id: `wc-plumber-${user.id}`,
    workerId: user.id,
    typeId: "plumber",
    licenceNumber: `PL-${phone.slice(-4)}`,
    photoRef: "photo-1",
    status: "verified",
    expiresAt: new Date(NOW.getTime() + 90 * 24 * 3600_000),
    reviewedBy: "operator-1",
    reviewedAt: NOW,
    submittedAt: NOW,
  });
  return user;
}

/** 用真实 Assignment 造 Tier 历史：count 张 accepted 单 + 一条 Requester 评分。
    10 单 4.0 分是 skilled（够启用资格），50 单 4.5 分是 senior（Priority
    Window 有资格）。历史单的 Time Window 都在过去、互不重叠。 */
async function giveCompletedJobs(
  repo: InMemoryRepository,
  workerId: string,
  requesterId: string,
  count: number,
  ratingScore: number | null,
) {
  let lastAssignmentId: string | undefined;
  for (let i = 0; i < count; i += 1) {
    const day = new Date(NOW.getTime() - (i + 1) * 24 * 3600_000);
    const job = await repo.saveJob(historyJob(requesterId, `history-${i}`, day));
    const claimed = await repo.claimJob(job.id, workerId, day);
    if (claimed === undefined) {
      throw new Error(`前置 claimJob 意外返回 undefined（${i}）`);
    }
    const next = await repo.transitionAssignment(
      { ...claimed, status: "accepted", acceptedAt: day },
      {
        status: "grabbed",
        rejections: 0,
        variations: 0,
        variationPending: false,
        disputed: false,
      },
    );
    if (next === undefined) {
      throw new Error(`前置 transitionAssignment 意外返回 undefined（${i}）`);
    }
    lastAssignmentId = next.id;
  }
  if (ratingScore !== null && lastAssignmentId !== undefined) {
    await repo.saveRating({
      assignmentId: lastAssignmentId,
      raterSide: "requester",
      raterId: requesterId,
      rateeId: workerId,
      score: ratingScore,
      createdAt: NOW,
    });
  }
}

/** 历史 / 抛弃用的过去单：只经仓库直接 claim，不走发布与可见性。 */
function historyJob(requesterId: string, title: string, day: Date): NewJob {
  return {
    requesterId,
    title,
    description: { text: "history", lang: "en" },
    price: 10_000,
    timeWindow: { start: day, end: new Date(day.getTime() + 3600_000) },
    status: "open",
    publishedAt: day,
  };
}

/** 一条开始后放弃的历史单：Reliability 扣 30（10 单 100 分 − 30 = 70），
    门槛 90 时掉到门槛以下、改回 60 时仍在门槛之上。 */
async function abandonOnce(
  repo: InMemoryRepository,
  requesterId: string,
  workerId: string,
) {
  const day = new Date(NOW.getTime() - 5 * 24 * 3600_000);
  const job = await repo.saveJob(historyJob(requesterId, "abandoned-0", day));
  const claimed = await repo.claimJob(job.id, workerId, NOW);
  if (claimed === undefined) throw new Error("前置 claimJob 意外返回 undefined");
  await repo.transitionAssignment(
    { ...claimed, abandonedAt: new Date(day.getTime() + 3600_000) },
    {
      status: "grabbed",
      rejections: 0,
      variations: 0,
      variationPending: false,
      disputed: false,
    },
  );
}

/** 启用的 serviceArea 规则：plumbing、价格 ≥ 50、全周 09:00–18:00。 */
function ruleFor(workerId: string): AutoGrabRule {
  return {
    workerId,
    categoryIds: ["plumbing"],
    areaMode: "serviceArea",
    minPriceCents: 5000,
    days: [0, 1, 2, 3, 4, 5, 6],
    startTime: "09:00",
    endTime: "18:00",
    dailyCap: 3,
    minIntervalMinutes: 60,
    enabled: true,
  };
}

/** 发布输入：Ōtāhuhu / Auckland，plumbing，ute + trailer，与 baseProfile 三项都匹配。 */
function publishInput(requesterId: string): PublishJobInput {
  return {
    requesterId,
    title: "Move a fridge",
    description: { text: "Fridge move", lang: "en" },
    price: 10_000,
    categoryId: "plumbing",
    timeWindow: { start: START, end: END },
    address: {
      street: "2/15 Queen St",
      suburb: "Ōtāhuhu",
      city: "Auckland",
      postcode: "1062",
    },
    requiredEquipment: ["ute", "trailer"],
  };
}

/** 默认开放阶段（favorite 30 分钟、priority 10 分钟）下的公开时刻：
    发布 + 40 分钟进入公开阶段，手动时段（公开阶段起算 2 分钟）在
    发布 + 42 分钟结束。 */
const MANUAL_DEADLINE_MS = 42 * MINUTE_MS;

/** 某张 Job 的 Assignment（造 Tier 分数用的历史单不算）。 */
async function assignmentsFor(repo: InMemoryRepository, jobId: string) {
  const all = await repo.listAssignments();
  return all.filter((assignment) => assignment.jobId === jobId);
}

/** 阶段种子：发布时算阶段看「有没有候选」（openPhaseForNewJob），没有
    候选的段会被压缩成直接公开。给一个标 favorite 的 Worker 和一个
    senior（两者都不带 Auto-Grab Rule），Favorite 专属期与 Priority
    Window 就按默认配置真实开出 30 / 10 分钟，公开阶段从发布 + 40 分钟
    开始。种子自己不会被自动抢（没有规则）。 */
async function seedFullPhases(repo: InMemoryRepository, requesterId: string) {
  const favoriteSeed = await workerWithProfile(repo, "+64210000003");
  await repo.setRequesterMark(requesterId, favoriteSeed.id, "favorite");
  const seniorSeed = await workerWithProfile(repo, "+64210000004");
  await giveCompletedJobs(repo, seniorSeed.id, requesterId, 50, 5);
}

/** 规则通知里的 autoGrabPaused（按 Worker 过滤）。 */
function pausedFor(
  ruleNotifier: FakeNotifier,
  workerId: string,
): Array<{ userId: string; event: { kind: string } }> {
  return ruleNotifier.items
    .filter((n) => n.userId === workerId && n.event.kind === "autoGrabPaused")
    .map((n) => ({ userId: n.userId, event: { kind: n.event.kind } }));
}

/** 造齐「 skilled Worker 启用规则、Reliability 70、门槛 90」的下跌场景。 */
async function droppedWorker(repo: InMemoryRepository) {
  await repo.saveAutoGrabConfig({ ...DEFAULT_AUTO_GRAB_CONFIG, minReliability: 90 });
  const requester = await repo.createUser({ phone: "+64210000001", role: "requester" });
  const worker = await workerWithProfile(repo, "+64210000002");
  await giveCompletedJobs(repo, worker.id, requester.id, 10, 5);
  await abandonOnce(repo, requester.id, worker.id);
  await repo.saveAutoGrabRule(ruleFor(worker.id));
  return { requester, worker };
}

describe("autoGrabPauseRule（#1956）", () => {
  it("Reliability 掉到门槛以下时通知一次，连跑两轮不重复发", async () => {
    const { clock, repo, marketplace, ruleNotifier } = await setup();
    const { worker } = await droppedWorker(repo);

    // 两轮之间要推进时钟：advanceToNow 在时钟不动时直接返回（幂等）。
    clock.set(new Date(NOW.getTime() + MINUTE_MS));
    await marketplace.advanceToNow();
    clock.set(new Date(NOW.getTime() + 2 * MINUTE_MS));
    await marketplace.advanceToNow();

    const paused = pausedFor(ruleNotifier, worker.id);
    expect(paused).toHaveLength(1);
    // 事件不带业务数据（不写分数，#1951）：只有 kind 一个字段。
    expect(paused[0]?.event).toEqual({ kind: "autoGrabPaused" });
    // 「已暂停」不改 enabled：改了页面会显示「已停用」而不是「已暂停」。
    expect((await repo.getAutoGrabRule(worker.id))?.enabled).toBe(true);
  });

  it("恢复资格后清掉标记，再跌时再通知一次（共两条）", async () => {
    const { clock, repo, marketplace, ruleNotifier } = await setup();
    const { worker } = await droppedWorker(repo);

    clock.set(new Date(NOW.getTime() + MINUTE_MS));
    await marketplace.advanceToNow();
    expect(pausedFor(ruleNotifier, worker.id)).toHaveLength(1);

    // 门槛改回 60：70 分恢复资格，规则跑一轮清掉「暂停已通知」标记。
    await repo.saveAutoGrabConfig({ ...DEFAULT_AUTO_GRAB_CONFIG, minReliability: 60 });
    clock.set(new Date(NOW.getTime() + 2 * MINUTE_MS));
    await marketplace.advanceToNow();
    expect(pausedFor(ruleNotifier, worker.id)).toHaveLength(1);

    // 门槛再抬回 90：再跌，标记已清，再发一条。
    await repo.saveAutoGrabConfig({ ...DEFAULT_AUTO_GRAB_CONFIG, minReliability: 90 });
    clock.set(new Date(NOW.getTime() + 3 * MINUTE_MS));
    await marketplace.advanceToNow();

    const paused = pausedFor(ruleNotifier, worker.id);
    expect(paused).toHaveLength(2);
    expect(paused[0]?.event).toEqual({ kind: "autoGrabPaused" });
    expect(paused[1]?.event).toEqual({ kind: "autoGrabPaused" });
    expect((await repo.getAutoGrabRule(worker.id))?.enabled).toBe(true);
  });

  it("规则未启用时不发暂停通知", async () => {
    const { clock, repo, marketplace, ruleNotifier } = await setup();
    await repo.saveAutoGrabConfig({ ...DEFAULT_AUTO_GRAB_CONFIG, minReliability: 90 });
    const requester = await repo.createUser({ phone: "+64210000001", role: "requester" });
    const worker = await workerWithProfile(repo, "+64210000002");
    await giveCompletedJobs(repo, worker.id, requester.id, 10, 5);
    await abandonOnce(repo, requester.id, worker.id);
    await repo.saveAutoGrabRule({ ...ruleFor(worker.id), enabled: false });

    clock.set(new Date(NOW.getTime() + MINUTE_MS));
    await marketplace.advanceToNow();
    clock.set(new Date(NOW.getTime() + 2 * MINUTE_MS));
    await marketplace.advanceToNow();

    // listEnabledAutoGrabRules 不返回停用的规则：两轮一条都不发。
    expect(ruleNotifier.items).toEqual([]);
    expect((await repo.getAutoGrabRule(worker.id))?.enabled).toBe(false);
  });

  it("newcomer 不发暂停通知，也不查他的 Reliability", async () => {
    const { clock, repo, marketplace, ruleNotifier, reliabilityCalls } = await setup();
    await repo.saveAutoGrabConfig({ ...DEFAULT_AUTO_GRAB_CONFIG, minReliability: 90 });
    const requester = await repo.createUser({ phone: "+64210000001", role: "requester" });
    // 有资料、有 Credential，但没有任何完成单：tierOf 按 newcomer 兜底。
    const newcomer = await workerWithProfile(repo, "+64210000002");
    await repo.saveAutoGrabRule(ruleFor(newcomer.id));

    clock.set(new Date(NOW.getTime() + MINUTE_MS));
    await marketplace.advanceToNow();

    expect(ruleNotifier.items).toEqual([]);
    // newcomer 在查 Reliability 之前就被 Tier 挡掉（查询预算）。
    expect(reliabilityCalls).toEqual([]);
    expect((await repo.getAutoGrabRule(newcomer.id))?.enabled).toBe(true);
  });

  it("被 Ban 的 Worker 不发也不清标记（被 Ban 不是恢复资格，decided 选项 A）", async () => {
    const { clock, repo, marketplace, ruleNotifier, reliabilityCalls } = await setup();
    const { worker } = await droppedWorker(repo);
    const operator = await repo.createUser({ phone: "+64210000009", role: "operator" });

    clock.set(new Date(NOW.getTime() + MINUTE_MS));
    await marketplace.advanceToNow();
    expect(pausedFor(ruleNotifier, worker.id)).toHaveLength(1);

    // Ban 期间不查 Reliability：不发也不清（标记保持已通知）。
    await repo.banWorker({
      workerId: worker.id,
      operatorId: operator.id,
      reason: "test ban",
      expiresAt: null,
      at: new Date(NOW.getTime() + 2 * MINUTE_MS),
    });
    await repo.saveAutoGrabConfig({ ...DEFAULT_AUTO_GRAB_CONFIG, minReliability: 60 });
    clock.set(new Date(NOW.getTime() + 3 * MINUTE_MS));
    await marketplace.advanceToNow();
    expect(pausedFor(ruleNotifier, worker.id)).toHaveLength(1);
    // 查询预算：Ban 的一轮没再查他 Reliability（只有第一轮那一次）。
    expect(reliabilityCalls).toEqual([worker.id]);

    // 解除 Ban 后 Reliability 仍然偏低（门槛抬回 90）：标记还在，不再
    // 通知一次——Ban 期间不算「恢复」。
    await repo.unbanWorker({
      workerId: worker.id,
      operatorId: operator.id,
      reason: "test unban",
      at: new Date(NOW.getTime() + 4 * MINUTE_MS),
    });
    await repo.saveAutoGrabConfig({ ...DEFAULT_AUTO_GRAB_CONFIG, minReliability: 90 });
    clock.set(new Date(NOW.getTime() + 5 * MINUTE_MS));
    await marketplace.advanceToNow();

    expect(pausedFor(ruleNotifier, worker.id)).toHaveLength(1);
    expect(reliabilityCalls).toEqual([worker.id, worker.id]);
    expect((await repo.getAutoGrabRule(worker.id))?.enabled).toBe(true);
  });

  it("暂停期间该 Worker 不被自动分配（同一轮里暂停规则排在自动抢单之前）", async () => {
    const { clock, repo, marketplace, ruleNotifier } = await setup({ autoGrab: true });
    const { requester, worker } = await droppedWorker(repo);
    await seedFullPhases(repo, requester.id);
    const job = await marketplace.publishJob(publishInput(requester.id));

    clock.set(new Date(NOW.getTime() + MANUAL_DEADLINE_MS));
    await marketplace.advanceToNow();

    // 手动时段已过：Worker 掉到门槛以下，暂停通知发了，但没有 Assignment。
    expect(await assignmentsFor(repo, job.id)).toEqual([]);
    const paused = pausedFor(ruleNotifier, worker.id);
    expect(paused).toHaveLength(1);
    expect(paused[0]?.event).toEqual({ kind: "autoGrabPaused" });
    expect((await repo.getAutoGrabRule(worker.id))?.enabled).toBe(true);
  });

  it("对照：同一套夹具门槛降到 60 时会被自动分配，也不发暂停通知", async () => {
    // 正向对照：确认上一条用例没有 Assignment 是因为资格被暂停，而不是
    // 夹具本身匹配不上或自动抢单没跑。
    const { clock, repo, marketplace, ruleNotifier } = await setup({ autoGrab: true });
    const { requester, worker } = await droppedWorker(repo);
    await repo.saveAutoGrabConfig({ ...DEFAULT_AUTO_GRAB_CONFIG, minReliability: 60 });
    await seedFullPhases(repo, requester.id);
    const job = await marketplace.publishJob(publishInput(requester.id));

    clock.set(new Date(NOW.getTime() + MANUAL_DEADLINE_MS));
    await marketplace.advanceToNow();

    const assignments = await assignmentsFor(repo, job.id);
    expect(assignments).toHaveLength(1);
    expect(assignments[0]?.workerId).toBe(worker.id);
    expect(pausedFor(ruleNotifier, worker.id)).toHaveLength(0);
  });
});
