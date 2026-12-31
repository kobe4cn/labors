// autoGrabRule 的到期行为（#1953，ADR 0014）：手动时段（当前开放阶段
// 开始 + manualGrabMinutes）过后，规则替启用 Worker 原子成交仍 open 的
// Job。测试用 InMemory 仓库 + FakeClock 推进后调 advanceToNow（结构照
// new-job-push-rule.test.ts），成交走 withInstantPayment 包装的
// marketplace 的同一个 grab。Worker 资料照同文件的 baseProfile：
// Mount Eden → Ōtāhuhu 约 10.51 km，Category / Equipment / Service
// Area 三项全匹配。Tier 输入用真实 Assignment 造（claimJob +
// transitionAssignment 到 accepted + saveRating），不用改仓库方法。
import { describe, expect, it, vi } from "vitest";

import { autoGrabPhaseStartAt, autoGrabRule } from "./auto-grab-rule";
import {
  FakeClock,
  FakeNotifier,
  FakePaymentGateway,
  FakeSmsSender,
  InMemoryPhotoStore,
  InMemoryRepository,
} from "./fakes";
import { withInstantPayment } from "./fakes/instant-payment";
import { localDayKey } from "../i18n/datetime";
import { createMarketplace, type PublishJobInput } from "./marketplace";
import type { VerifiedWorkers } from "./new-job-push";
import { paymentReconcileRule } from "./payment-reconcile";
import type { AutoGrabRule, JobStatus, NewJob, WorkerProfile } from "./ports";
import {
  DEFAULT_AUTO_GRAB_CONFIG,
  DEFAULT_OPEN_PHASE_CONFIG,
  type JobOpenPhase,
} from "./ports/open-phase";
import { countingProxy } from "../test/counting-proxy";

// NOW 是 Auckland 21:00；Time Window 在 48 小时后、同一 Auckland 本地日
// 的 11:00–12:00（周五），落在规则时段 09:00–18:00 内。

/** 工作权利门禁的 deps 形状（#2758）：autoGrabRule 可选的 workRights。 */
type WorkRightsLookup = NonNullable<
  Parameters<typeof autoGrabRule>[0]["workRights"]
>;
const NOW = new Date("2026-12-08T08:00:00.000Z");
const START = new Date("2026-12-10T22:00:00.000Z");
const END = new Date("2026-12-10T23:00:00.000Z");
const MINUTE_MS = 60_000;

/** 只数规则自己查库次数的 repo 包装（#2076）：过期提醒等内置到期规则
    共用同一个 repo 也查 listJobs，从 repo 上 spy 分不清是谁调的。其余
    属性原样转发。 */
function ruleRepoCounting(
  repo: InMemoryRepository,
  calls: {
    listJobs: number;
    listOpenJobs: number;
    getJobOpenPhase: number;
    listJobOpenPhases: number;
  },
): InMemoryRepository {
  return new Proxy(repo, {
    get(target, prop) {
      if (prop === "listJobs") {
        return () => {
          calls.listJobs += 1;
          return target.listJobs();
        };
      }
      if (prop === "listOpenJobs") {
        return () => {
          calls.listOpenJobs += 1;
          return target.listOpenJobs();
        };
      }
      if (prop === "getJobOpenPhase") {
        return (jobId: string) => {
          calls.getJobOpenPhase += 1;
          return target.getJobOpenPhase(jobId);
        };
      }
      if (prop === "listJobOpenPhases") {
        return (jobIds: readonly string[]) => {
          calls.listJobOpenPhases += 1;
          return target.listJobOpenPhases(jobIds);
        };
      }
      return Reflect.get(target, prop, target);
    },
  });
}

async function setup(
  options: {
    withPaymentReconcile?: boolean;
    /** 身份核验门禁谓词（#2568）：不传就不注入，规则不过滤。 */
    verifiedWorkers?: VerifiedWorkers;
    /** 工作权利门禁（#2758）：与 verifiedWorkers 二选一，注入后规则不再调 verifiedWorkers。 */
    workRights?: WorkRightsLookup;
    /** 候选顺序的 tiebreak 随机源（autoGrabRule.random）：测试注入固定序列得到确定顺序。 */
    random?: () => number;
  } = {},
) {
  const clock = new FakeClock(NOW);
  const repo = new InMemoryRepository();
  // 规则这轮查了几次全表 Job 与开放阶段：提前返回后两个都是 0（#2076）。
  const ruleRepoCalls = {
    listJobs: 0,
    listOpenJobs: 0,
    getJobOpenPhase: 0,
    listJobOpenPhases: 0,
  };
  const notifier = new FakeNotifier();
  const autoNotifier = new FakeNotifier();
  const sms = new FakeSmsSender();
  const payments = new FakePaymentGateway();
  // 记录规则查过谁 Reliability：newcomer 要在查 Reliability 之前挡掉
  //（规则的查询预算：Reliability 只对筛完剩下的候选逐个查）。
  const reliabilityCalls: string[] = [];
  // 让接下来的 remaining 次 Reliability 查询抛错（验收补充：失败不留缓存）。
  const reliabilityFault = { remaining: 0 };
  // 记录规则调了几次 grab：一人成交后必须停，不再对后面的候选调 grab。
  const grabCalls: string[] = [];
  const raw = createMarketplace({
    clock,
    repo,
    payments,
    // marketplace 自己的通知渠道（jobGrabbed 等）与规则的 autoGrabbed
    // 分开：autoNotifier 里只会有 autoGrabbed。
    notifier,
    photos: new InMemoryPhotoStore(),
    sms,
    // settle 闭包懒取下面的 marketplace（TDZ 在规则真正跑 advanceToNow
    // 时才解引用，写法照 marketplace.server.ts 的 paymentReconcileRule）。
    // withPaymentReconcile：对账规则排在 autoGrab 前（调度顺序同
    // marketplace.server.ts），同一轮先兜底确认、再自动抢（#2070）。
    dueRules: [
      ...(options.withPaymentReconcile === true
        ? [paymentReconcileRule({ repo, payments, settle: () => raw })]
        : []),
      autoGrabRule({
        repo: ruleRepoCounting(repo, ruleRepoCalls),
        notifier: autoNotifier,
        settle: () => ({
          grab: (...args) => {
            grabCalls.push(args[0]);
            return marketplace.grab(...args);
          },
          getReliability: async (workerId: string) => {
            reliabilityCalls.push(workerId);
            if (reliabilityFault.remaining > 0) {
              reliabilityFault.remaining -= 1;
              throw new TypeError("reliability unavailable");
            }
            return marketplace.getReliability(workerId);
          },
        }),
        verifiedWorkers: options.verifiedWorkers,
        workRights: options.workRights,
        random: options.random,
      }),
    ],
  });
  const marketplace = withInstantPayment(raw);
  return {
    clock,
    repo,
    marketplace,
    raw,
    notifier,
    autoNotifier,
    reliabilityCalls,
    reliabilityFault,
    grabCalls,
    sms,
    ruleRepoCalls,
    payments,
  };
}

/** 基准 Profile（照 new-job-push-rule.test.ts）：Mount Eden / Auckland，半径 15，plumbing，ute + trailer + car。 */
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

describe("autoGrabPhaseStartAt（阶段开始时刻）", () => {
  const job = { publishedAt: NOW };
  const full: JobOpenPhase = {
    favoriteUntil: new Date(NOW.getTime() + 30 * MINUTE_MS),
    priorityUntil: new Date(NOW.getTime() + 40 * MINUTE_MS),
  };

  it("没有阶段记录取发布时刻", () => {
    expect(
      autoGrabPhaseStartAt(undefined, job, new Date(NOW.getTime() + 60 * MINUTE_MS)),
    ).toEqual(NOW);
  });

  it("Favorite 专属期内有 startsAt（付款晚到转 open 时重算）取 startsAt（#2070）", () => {
    const startsAt = new Date(NOW.getTime() + 10 * MINUTE_MS);
    const late: JobOpenPhase = {
      favoriteUntil: new Date(startsAt.getTime() + 30 * MINUTE_MS),
      priorityUntil: new Date(startsAt.getTime() + 40 * MINUTE_MS),
      startsAt,
    };
    expect(
      autoGrabPhaseStartAt(late, job, new Date(startsAt.getTime() + MINUTE_MS)),
    ).toEqual(startsAt);
    // 过了专属期照旧取各阶段的截止时刻，不再看 startsAt。
    expect(autoGrabPhaseStartAt(late, job, late.favoriteUntil)).toEqual(late.favoriteUntil);
    expect(autoGrabPhaseStartAt(late, job, late.priorityUntil)).toEqual(late.priorityUntil);
  });

  it("Favorite 专属期内没有 startsAt 取发布时刻", () => {
    expect(
      autoGrabPhaseStartAt(full, job, new Date(NOW.getTime() + 10 * MINUTE_MS)),
    ).toEqual(NOW);
  });

  it("Favorite 专属期内取发布时刻，Priority Window 内取 favoriteUntil，之后取 priorityUntil", () => {
    expect(autoGrabPhaseStartAt(full, job, new Date(NOW.getTime() + 10 * MINUTE_MS))).toEqual(NOW);
    expect(autoGrabPhaseStartAt(full, job, new Date(NOW.getTime() + 30 * MINUTE_MS))).toEqual(
      full.favoriteUntil,
    );
    expect(autoGrabPhaseStartAt(full, job, new Date(NOW.getTime() + 40 * MINUTE_MS))).toEqual(
      full.priorityUntil,
    );
  });
});

describe("autoGrabRule（advanceToNow 注入 dueRules）", () => {
  it("手动时段边界：开始时刻 + 时长 − 1ms 不分配，正好到点时分配；通知恰好一条 autoGrabbed，账本分录不变", async () => {
    const { clock, repo, marketplace, autoNotifier } = await setup();
    const requester = await repo.createUser({ phone: "+64210000001", role: "requester" });
    const worker = await workerWithProfile(repo, "+64210000002");
    await giveCompletedJobs(repo, worker.id, requester.id, 10, 5);
    await repo.saveAutoGrabRule(ruleFor(worker.id));
    // 让两段开放阶段真实开出（否则没有候选、阶段被压缩成直接公开，
    // 手动时段就从发布起算）。
    await seedFullPhases(repo, requester.id);
    const job = await marketplace.publishJob(publishInput(requester.id));
    const entriesBefore = await repo.listLedgerEntries();

    // 公开阶段的开始（发布 + 40 分钟）+ 2 分钟 − 1ms：还没到点，不分配。
    clock.set(new Date(NOW.getTime() + MANUAL_DEADLINE_MS - 1));
    await marketplace.advanceToNow();
    expect(await assignmentsFor(repo, job.id)).toEqual([]);
    expect(autoNotifier.items).toEqual([]);

    // 正好到点：分配，通知恰好一条，jobId 与 assignmentId 都对。
    clock.set(new Date(NOW.getTime() + MANUAL_DEADLINE_MS));
    await marketplace.advanceToNow();
    const assignments = await assignmentsFor(repo, job.id);
    expect(assignments).toHaveLength(1);
    const assignment = assignments[0]!;
    expect(assignment.workerId).toBe(worker.id);
    expect(assignment.jobId).toBe(job.id);
    expect((await marketplace.getJob(job.id))?.status).toBe("grabbed");
    expect(
      autoNotifier.items.map((n) => ({ userId: n.userId, event: n.event })),
    ).toEqual([
      {
        userId: worker.id,
        event: { kind: "autoGrabbed", jobId: job.id, assignmentId: assignment.id },
      },
    ]);

    // 和手动 Grab 一样不写账本分录：成交前后逐条相等。
    expect(await repo.listLedgerEntries()).toEqual(entriesBefore);
  });

  it("Favorite 专属期起算边界：发布 + 手动时段 − 1ms 不分配（Job 仍 open、没有 Assignment），正好到点分配给 Favorite", async () => {
    const { clock, repo, marketplace, autoNotifier } = await setup();
    const requester = await repo.createUser({ phone: "+64210000001", role: "requester" });
    const favorite = await workerWithProfile(repo, "+64210000002");
    await giveCompletedJobs(repo, favorite.id, requester.id, 10, 5);
    await repo.saveAutoGrabRule(ruleFor(favorite.id));
    // Favorite 标记让专属期真实开出：阶段开始就是发布时刻。
    await repo.setRequesterMark(requester.id, favorite.id, "favorite");
    const job = await marketplace.publishJob(publishInput(requester.id));
    const manualMs = DEFAULT_AUTO_GRAB_CONFIG.manualGrabMinutes * MINUTE_MS;

    clock.set(new Date(NOW.getTime() + manualMs - 1));
    await marketplace.advanceToNow();
    expect((await marketplace.getJob(job.id))?.status).toBe("open");
    expect(await assignmentsFor(repo, job.id)).toEqual([]);
    expect(autoNotifier.items).toEqual([]);

    clock.set(new Date(NOW.getTime() + manualMs));
    await marketplace.advanceToNow();
    expect(await assignmentsFor(repo, job.id)).toEqual([
      expect.objectContaining({ workerId: favorite.id, jobId: job.id }),
    ]);
    expect((await marketplace.getJob(job.id))?.status).toBe("grabbed");
    expect(autoNotifier.items.map((n) => n.userId)).toEqual([favorite.id]);
  });

  it("Priority Window 起算边界：favoriteUntil + 手动时段 − 1ms 不分配（Job 仍 open、没有 Assignment），正好到点分配给 senior", async () => {
    const { clock, repo, marketplace, autoNotifier } = await setup();
    const requester = await repo.createUser({ phone: "+64210000001", role: "requester" });
    const senior = await workerWithProfile(repo, "+64210000002");
    await giveCompletedJobs(repo, senior.id, requester.id, 50, 5);
    await repo.saveAutoGrabRule(ruleFor(senior.id));
    // Favorite 种子（无规则）让专属期真实开出：Priority Window 从
    // favoriteUntil（发布 + 30 分钟）起算，而不是从发布时刻。
    const favoriteSeed = await workerWithProfile(repo, "+64210000003");
    await repo.setRequesterMark(requester.id, favoriteSeed.id, "favorite");
    const job = await marketplace.publishJob(publishInput(requester.id));
    const favoriteUntilMs =
      NOW.getTime() + DEFAULT_OPEN_PHASE_CONFIG.favoriteMinutes * MINUTE_MS;
    const manualMs = DEFAULT_AUTO_GRAB_CONFIG.manualGrabMinutes * MINUTE_MS;

    clock.set(new Date(favoriteUntilMs + manualMs - 1));
    await marketplace.advanceToNow();
    expect((await marketplace.getJob(job.id))?.status).toBe("open");
    expect(await assignmentsFor(repo, job.id)).toEqual([]);
    expect(autoNotifier.items).toEqual([]);

    clock.set(new Date(favoriteUntilMs + manualMs));
    await marketplace.advanceToNow();
    expect(await assignmentsFor(repo, job.id)).toEqual([
      expect.objectContaining({ workerId: senior.id, jobId: job.id }),
    ]);
    expect((await marketplace.getJob(job.id))?.status).toBe("grabbed");
    expect(autoNotifier.items.map((n) => n.userId)).toEqual([senior.id]);
  });

  it("manualGrabMinutes 按配置取：5 分钟时段内不分配，到点分配", async () => {
    const { clock, repo, marketplace, autoNotifier } = await setup();
    await repo.saveAutoGrabConfig({ ...DEFAULT_AUTO_GRAB_CONFIG, manualGrabMinutes: 5 });
    const requester = await repo.createUser({ phone: "+64210000001", role: "requester" });
    const worker = await workerWithProfile(repo, "+64210000002");
    await giveCompletedJobs(repo, worker.id, requester.id, 10, 5);
    await repo.saveAutoGrabRule(ruleFor(worker.id));
    await seedFullPhases(repo, requester.id);
    const job = await marketplace.publishJob(publishInput(requester.id));

    // 公开阶段开始 + 5 分钟 − 1ms（发布 + 44 分 59 秒 999）：不分配。
    clock.set(new Date(NOW.getTime() + 45 * MINUTE_MS - 1));
    await marketplace.advanceToNow();
    expect(await assignmentsFor(repo, job.id)).toEqual([]);

    clock.set(new Date(NOW.getTime() + 45 * MINUTE_MS));
    await marketplace.advanceToNow();
    expect(await assignmentsFor(repo, job.id)).toHaveLength(1);
    expect(autoNotifier.items).toHaveLength(1);
  });

  it("手动时段内已被手动 Grab 的 Job 不分配，也不发 autoGrabbed", async () => {
    const { clock, repo, marketplace, autoNotifier } = await setup();
    const requester = await repo.createUser({ phone: "+64210000001", role: "requester" });
    const worker = await workerWithProfile(repo, "+64210000002");
    await giveCompletedJobs(repo, worker.id, requester.id, 10, 5);
    await repo.saveAutoGrabRule(ruleFor(worker.id));
    const job = await marketplace.publishJob(publishInput(requester.id));
    // 手动时段内另一位 Worker 手动抢走。
    const manual = await workerWithProfile(repo, "+64210000003");
    await marketplace.grab(manual.id, job.id);

    clock.set(new Date(NOW.getTime() + MANUAL_DEADLINE_MS));
    await marketplace.advanceToNow();

    const assignments = await assignmentsFor(repo, job.id);
    expect(assignments).toHaveLength(1);
    expect(assignments[0]?.workerId).toBe(manual.id);
    expect(autoNotifier.items).toEqual([]);
  });

  it("Favorite 专属期内非 Favorite 不分配（规则再符合也不行）；同一时段 Favorite 会被分配", async () => {
    const { clock, repo, marketplace, autoNotifier } = await setup();
    const requester = await repo.createUser({ phone: "+64210000001", role: "requester" });
    const outsider = await workerWithProfile(repo, "+64210000002");
    const favorite = await workerWithProfile(repo, "+64210000003");
    for (const worker of [outsider, favorite]) {
      await giveCompletedJobs(repo, worker.id, requester.id, 10, 5);
      await repo.saveAutoGrabRule(ruleFor(worker.id));
    }
    await repo.setRequesterMark(requester.id, favorite.id, "favorite");
    const job = await marketplace.publishJob(publishInput(requester.id));

    // 专属期内过了手动时段（发布 + 10 分钟）:只有 Favorite 有资格。
    clock.set(new Date(NOW.getTime() + 10 * MINUTE_MS));
    await marketplace.advanceToNow();
    expect(await assignmentsFor(repo, job.id)).toEqual([
      expect.objectContaining({ workerId: favorite.id, jobId: job.id }),
    ]);
    expect(
      autoNotifier.items.map((n) => n.userId),
    ).toEqual([favorite.id]);

    // 对照：没有 Favorite 标记时，同一时刻谁都不分配（非 Favorite 被阶段挡住）。
    const { clock: clock2, repo: repo2, marketplace: marketplace2, autoNotifier: auto2 } =
      await setup();
    const requester2 = await repo2.createUser({ phone: "+64210000001", role: "requester" });
    const outsider2 = await workerWithProfile(repo2, "+64210000002");
    await giveCompletedJobs(repo2, outsider2.id, requester2.id, 10, 5);
    await repo2.saveAutoGrabRule(ruleFor(outsider2.id));
    // 对照里也要真实开出 Favorite 专属期：标 favorite 的种子（无规则）。
    const favoriteSeed2 = await workerWithProfile(repo2, "+64210000003");
    await repo2.setRequesterMark(requester2.id, favoriteSeed2.id, "favorite");
    const job2 = await marketplace2.publishJob(publishInput(requester2.id));
    clock2.set(new Date(NOW.getTime() + 10 * MINUTE_MS));
    await marketplace2.advanceToNow();
    expect(await assignmentsFor(repo2, job2.id)).toEqual([]);
    expect(auto2.items).toEqual([]);
  });

  it("Priority Window 内 Tier 不够（skilled）的不分配，senior 会被分配", async () => {
    const { clock, repo, marketplace, autoNotifier } = await setup();
    const requester = await repo.createUser({ phone: "+64210000001", role: "requester" });
    const skilled = await workerWithProfile(repo, "+64210000002");
    const senior = await workerWithProfile(repo, "+64210000003");
    await giveCompletedJobs(repo, skilled.id, requester.id, 10, 5);
    await giveCompletedJobs(repo, senior.id, requester.id, 50, 5);
    for (const worker of [skilled, senior]) {
      await repo.saveAutoGrabRule(ruleFor(worker.id));
    }
    const job = await marketplace.publishJob(publishInput(requester.id));

    // Priority Window 内（发布 + 5 分钟；本例没有 Favorite 候选，窗口是
    // [发布, 发布 + 10 分钟)），手动时段（阶段开始 + 2 分钟）已过：
    // senior 有资格（tierAllowsPriority）被分配。
    clock.set(new Date(NOW.getTime() + 5 * MINUTE_MS));
    await marketplace.advanceToNow();
    const assignments = await assignmentsFor(repo, job.id);
    expect(assignments).toHaveLength(1);
    expect(assignments[0]).toEqual(
      expect.objectContaining({ workerId: senior.id, jobId: job.id }),
    );
    expect(autoNotifier.items.map((n) => n.userId)).toEqual([senior.id]);

    // 对照：只有 skilled（窗口内 waiting）时，同一时刻不分配。
    const { clock: clock2, repo: repo2, marketplace: marketplace2, autoNotifier: auto2 } =
      await setup();
    const requester2 = await repo2.createUser({ phone: "+64210000001", role: "requester" });
    const skilled2 = await workerWithProfile(repo2, "+64210000002");
    await giveCompletedJobs(repo2, skilled2.id, requester2.id, 10, 5);
    await repo2.saveAutoGrabRule(ruleFor(skilled2.id));
    // 对照里也要真实开出 Priority Window：senior 种子（无规则）。
    const seniorSeed2 = await workerWithProfile(repo2, "+64210000003");
    await giveCompletedJobs(repo2, seniorSeed2.id, requester2.id, 50, 5);
    const job2 = await marketplace2.publishJob(publishInput(requester2.id));
    clock2.set(new Date(NOW.getTime() + 5 * MINUTE_MS));
    await marketplace2.advanceToNow();
    expect(await assignmentsFor(repo2, job2.id)).toEqual([]);
    expect(auto2.items).toEqual([]);
  });

  it("newcomer 不分配（规则符合、通知也不发，且不查他的 Reliability）", async () => {
    const { clock, repo, marketplace, autoNotifier, reliabilityCalls } = await setup();
    const requester = await repo.createUser({ phone: "+64210000001", role: "requester" });
    const newcomer = await workerWithProfile(repo, "+64210000002");
    await repo.saveAutoGrabRule(ruleFor(newcomer.id));
    const job = await marketplace.publishJob(publishInput(requester.id));

    clock.set(new Date(NOW.getTime() + MANUAL_DEADLINE_MS));
    await marketplace.advanceToNow();

    expect(await assignmentsFor(repo, job.id)).toEqual([]);
    expect(autoNotifier.items).toEqual([]);
    // newcomer 在查 Reliability 之前就被 Tier 挡掉（查询预算）。
    expect(reliabilityCalls).toEqual([]);
    expect(
      (await repo.listJobs()).every((listed) => listed.status === "open"),
    ).toBe(true);
  });

  it("Reliability 低于规则门槛的不分配（门槛是 Auto-Grab 配置，不是 grab 的 60 分下限）", async () => {
    const { clock, repo, marketplace, autoNotifier } = await setup();
    // 门槛抬到 90：Worker 分数 70（一次开始后放弃，100 − 30）够 grab
    // 自己的 minScoreToGrab（60）、不够规则门槛——只有规则这一层能挡住
    // 他，这条测试才真的钉住规则的资格判定。
    await repo.saveAutoGrabConfig({ ...DEFAULT_AUTO_GRAB_CONFIG, minReliability: 90 });
    const requester = await repo.createUser({ phone: "+64210000001", role: "requester" });
    const worker = await workerWithProfile(repo, "+64210000002");
    await giveCompletedJobs(repo, worker.id, requester.id, 10, 5);
    // 一条开始后放弃：扣 30。一次不触发暂停（7 天内 3 次才暂停）。
    const day = new Date(NOW.getTime() - 5 * 24 * 3600_000);
    const abandonedJob = await repo.saveJob(historyJob(requester.id, "abandoned-0", day));
    const claimed = await repo.claimJob(abandonedJob.id, worker.id, NOW);
    if (claimed === undefined) throw new Error("前置 claimJob 意外返回 undefined");
    await repo.transitionAssignment(
      {
        ...claimed,
        abandonedAt: new Date(day.getTime() + 3600_000),
      },
      {
        status: "grabbed",
        rejections: 0,
        variations: 0,
        variationPending: false,
        disputed: false,
      },
    );
    await repo.saveAutoGrabRule(ruleFor(worker.id));
    const job = await marketplace.publishJob(publishInput(requester.id));

    clock.set(new Date(NOW.getTime() + MANUAL_DEADLINE_MS));
    await marketplace.advanceToNow();

    // 目标 Job 没有被分配，只有那条抛弃用的 Assignment。
    expect(await assignmentsFor(repo, job.id)).toEqual([]);
    const abandoned = (await repo.listAssignments()).filter(
      (a) => a.abandonedAt !== undefined,
    );
    expect(abandoned).toHaveLength(1);
    expect(autoNotifier.items).toEqual([]);
  });

  it("被 Ban 的 Worker 不分配（Ban 期间 Auto-Grab Rule 不触发）：不查他的 Reliability、不对他调 grab，另一位候选成交", async () => {
    const { clock, repo, marketplace, autoNotifier, reliabilityCalls, grabCalls } =
      await setup();
    const requester = await repo.createUser({ phone: "+64210000001", role: "requester" });
    const operator = await repo.createUser({ phone: "+64210000009", role: "operator" });
    // 被 Ban 的是 senior、另一位是 skilled：不排除 Ban 时 senior 按
    // Tier 排在前面会先被尝试，下面的否定断言才挡得住。
    const banned = await workerWithProfile(repo, "+64210000002");
    const other = await workerWithProfile(repo, "+64210000003");
    await giveCompletedJobs(repo, banned.id, requester.id, 50, 5);
    await giveCompletedJobs(repo, other.id, requester.id, 10, 5);
    for (const worker of [banned, other]) {
      await repo.saveAutoGrabRule(ruleFor(worker.id));
    }
    await repo.banWorker({
      workerId: banned.id,
      operatorId: operator.id,
      reason: "test ban",
      expiresAt: null,
      at: NOW,
    });
    const job = await marketplace.publishJob(publishInput(requester.id));

    clock.set(new Date(NOW.getTime() + MANUAL_DEADLINE_MS));
    await marketplace.advanceToNow();

    // 先钉住另一位候选确实被查过、被分配了，而且只有一位。
    expect(reliabilityCalls).toContain(other.id);
    expect(grabCalls).toEqual([other.id]);
    expect(await assignmentsFor(repo, job.id)).toEqual([
      expect.objectContaining({ workerId: other.id, jobId: job.id }),
    ]);
    expect(autoNotifier.items.map((n) => n.userId)).toEqual([other.id]);
    // 再断言被 Ban 的 Worker 既没被查 Reliability，也没被尝试 grab。
    expect(reliabilityCalls).not.toContain(banned.id);
    expect(grabCalls).not.toContain(banned.id);
  });

  it("被 Requester Block 的 Worker 不分配（规则再符合也不行）；没被 Block 的候选成交", async () => {
    const { clock, repo, marketplace, autoNotifier } = await setup();
    const requester = await repo.createUser({ phone: "+64210000001", role: "requester" });
    // 被 Block 的是 senior、另一位是 skilled：不排除 Block 时 senior 按
    // Tier 排在前面、必然成交，用例才能锁住 Block 排除。
    const blocked = await workerWithProfile(repo, "+64210000002");
    await giveCompletedJobs(repo, blocked.id, requester.id, 50, 5);
    await repo.saveAutoGrabRule(ruleFor(blocked.id));
    const other = await workerWithProfile(repo, "+64210000003");
    await giveCompletedJobs(repo, other.id, requester.id, 10, 4);
    await repo.saveAutoGrabRule(ruleFor(other.id));
    await repo.setRequesterMark(requester.id, blocked.id, "block");
    const job = await marketplace.publishJob(publishInput(requester.id));

    clock.set(new Date(NOW.getTime() + MANUAL_DEADLINE_MS));
    await marketplace.advanceToNow();

    const assignments = await assignmentsFor(repo, job.id);
    expect(assignments.map((a) => a.workerId)).toEqual([other.id]);
    expect(autoNotifier.items.map((n) => n.userId)).toEqual([other.id]);
  });

  it("首位候选成交后即停：grab 只调一次，后面的候选不再尝试；Requester 照常收到 jobGrabbed", async () => {
    const { clock, repo, marketplace, notifier, grabCalls } = await setup();
    const requester = await repo.createUser({ phone: "+64210000001", role: "requester" });
    const first = await workerWithProfile(repo, "+64210000002");
    await giveCompletedJobs(repo, first.id, requester.id, 50, 5);
    await repo.saveAutoGrabRule(ruleFor(first.id));
    const second = await workerWithProfile(repo, "+64210000003");
    await giveCompletedJobs(repo, second.id, requester.id, 10, 4);
    await repo.saveAutoGrabRule(ruleFor(second.id));
    const job = await marketplace.publishJob(publishInput(requester.id));

    clock.set(new Date(NOW.getTime() + MANUAL_DEADLINE_MS));
    await marketplace.advanceToNow();

    expect(grabCalls).toEqual([first.id]);
    expect(
      notifier.items.filter(
        (n) => n.userId === requester.id && n.event.kind === "jobGrabbed",
      ),
    ).toHaveLength(1);
  });

  it("被 Requester Block 的唯一候选不分配，也不发 autoGrabbed", async () => {
    const { clock, repo, marketplace, autoNotifier } = await setup();
    const requester = await repo.createUser({ phone: "+64210000001", role: "requester" });
    const blocked = await workerWithProfile(repo, "+64210000002");
    await giveCompletedJobs(repo, blocked.id, requester.id, 10, 5);
    await repo.saveAutoGrabRule(ruleFor(blocked.id));
    await repo.setRequesterMark(requester.id, blocked.id, "block");
    const job = await marketplace.publishJob(publishInput(requester.id));

    clock.set(new Date(NOW.getTime() + MANUAL_DEADLINE_MS));
    await marketplace.advanceToNow();

    expect(await assignmentsFor(repo, job.id)).toEqual([]);
    expect(autoNotifier.items).toEqual([]);
  });

  it("Job 的 Requester 本人不分配（即使他也启用了规则）；换另一位候选成交", async () => {
    const { clock, repo, marketplace, autoNotifier } = await setup();
    const requester = await repo.createUser({ phone: "+64210000001", role: "requester" });
    // self 是启用规则的 senior，Job 的 requesterId 改成他：不排除
    // Requester 本人时他按 Tier 排在 skilled 的 other 前面、必然成交。
    const self = await workerWithProfile(repo, "+64210000002");
    await giveCompletedJobs(repo, self.id, requester.id, 50, 5);
    await repo.saveAutoGrabRule(ruleFor(self.id));
    const other = await workerWithProfile(repo, "+64210000003");
    await giveCompletedJobs(repo, other.id, requester.id, 10, 4);
    await repo.saveAutoGrabRule(ruleFor(other.id));
    // 发布后把 requesterId 改成 self（只改归属，其余字段与阶段记录照旧），
    // 不必让 Worker 走发布流程。
    const published = await marketplace.publishJob(publishInput(requester.id));
    const job = await repo.updateJob({ ...published, requesterId: self.id });

    clock.set(new Date(NOW.getTime() + MANUAL_DEADLINE_MS));
    await marketplace.advanceToNow();

    const assignments = await assignmentsFor(repo, job.id);
    expect(assignments.map((a) => a.workerId)).toEqual([other.id]);
    expect(autoNotifier.items.map((n) => n.userId)).toEqual([other.id]);
  });

  it("候选按顺序依次尝试：Favorite 优先成交；Favorite 被拒（时间窗重叠）换下一位", async () => {
    const { clock, repo, marketplace, autoNotifier } = await setup();
    const requester = await repo.createUser({ phone: "+64210000001", role: "requester" });
    const favorite = await workerWithProfile(repo, "+64210000002");
    const other = await workerWithProfile(repo, "+64210000003");
    for (const worker of [favorite, other]) {
      await giveCompletedJobs(repo, worker.id, requester.id, 10, 5);
      await repo.saveAutoGrabRule(ruleFor(worker.id));
    }
    await repo.setRequesterMark(requester.id, favorite.id, "favorite");

    // Favorite 优先：两人都符合时成交给 Favorite。
    const job = await marketplace.publishJob(publishInput(requester.id));
    clock.set(new Date(NOW.getTime() + MANUAL_DEADLINE_MS));
    await marketplace.advanceToNow();
    expect(await assignmentsFor(repo, job.id)).toEqual([
      expect.objectContaining({ workerId: favorite.id, jobId: job.id }),
    ]);
    expect(autoNotifier.items.map((n) => n.userId)).toEqual([favorite.id]);

    // 换下一位：Favorite 手里已有一张同时段的单（手动抢的），grab 被
    // timeWindowOverlap 拒，轮到另一位成交。
    const {
      clock: clock2,
      repo: repo2,
      marketplace: marketplace2,
      autoNotifier: auto2,
    } = await setup();
    const requester2 = await repo2.createUser({ phone: "+64210000001", role: "requester" });
    const favorite2 = await workerWithProfile(repo2, "+64210000002");
    const other2 = await workerWithProfile(repo2, "+64210000003");
    for (const worker of [favorite2, other2]) {
      await giveCompletedJobs(repo2, worker.id, requester2.id, 10, 5);
      await repo2.saveAutoGrabRule(ruleFor(worker.id));
    }
    await repo2.setRequesterMark(requester2.id, favorite2.id, "favorite");
    const jobA2 = await marketplace2.publishJob(publishInput(requester2.id));
    const held = await marketplace2.publishJob(publishInput(requester2.id));
    await marketplace2.grab(favorite2.id, held.id);

    clock2.set(new Date(NOW.getTime() + MANUAL_DEADLINE_MS));
    await marketplace2.advanceToNow();

    // 换下一位成交：jobA 给了 other2，held 还是 Favorite 的手动单。
    expect(await assignmentsFor(repo2, jobA2.id)).toEqual([
      expect.objectContaining({ workerId: other2.id, jobId: jobA2.id }),
    ]);
    expect(await assignmentsFor(repo2, held.id)).toEqual([
      expect.objectContaining({ workerId: favorite2.id, jobId: held.id }),
    ]);
    // 只给成交的另一位发 autoGrabbed，Favorite 没有收到。
    expect(auto2.items.map((n) => n.userId)).toEqual([other2.id]);
    expect(auto2.items.map((n) => n.event)).toEqual([
      {
        kind: "autoGrabbed",
        jobId: jobA2.id,
        assignmentId: expect.any(String),
      },
    ]);
  });

  it("受两单最小间隔限制：同一 Worker 抢到第一张后，第二张换下一位候选（按开放先后处理，#1998）", async () => {
    const { clock, repo, marketplace, autoNotifier, grabCalls } = await setup();
    const requester = await repo.createUser({ phone: "+64210000001", role: "requester" });
    const first = await workerWithProfile(repo, "+64210000002");
    const second = await workerWithProfile(repo, "+64210000003");
    // first 是 Favorite：两位都符合时排序确定 first 先被试（照 :595 的
    // 去随机写法，断言不靠运气）。
    await repo.setRequesterMark(requester.id, first.id, "favorite");
    for (const worker of [first, second]) {
      await giveCompletedJobs(repo, worker.id, requester.id, 10, 5);
      await repo.saveAutoGrabRule(ruleFor(worker.id));
    }
    // job1 先发布、先进入开放阶段：按开放先后先处理 job1。
    const job1 = await marketplace.publishJob(publishInput(requester.id));
    clock.set(new Date(NOW.getTime() + MINUTE_MS));
    // 第二张的 Time Window 在另一天（不重叠，claimJob 不拒），同样落在
    // 规则时段与同一本地日（周六 11:00–12:00）。
    const job2 = await marketplace.publishJob({
      ...publishInput(requester.id),
      title: "Move a sofa",
      timeWindow: {
        start: new Date(START.getTime() + 24 * 3600_000),
        end: new Date(END.getTime() + 24 * 3600_000),
      },
    });

    clock.set(new Date(NOW.getTime() + MANUAL_DEADLINE_MS));
    await marketplace.advanceToNow();

    // job1 给 first；同一轮处理 job2 时 first 刚成交、距 now 不足间隔
    //（60 分钟），跳过换 second 成交。
    expect(await assignmentsFor(repo, job1.id)).toEqual([
      expect.objectContaining({ workerId: first.id, jobId: job1.id }),
    ]);
    expect(await assignmentsFor(repo, job2.id)).toEqual([
      expect.objectContaining({ workerId: second.id, jobId: job2.id }),
    ]);
    // first 在 job2 上没被试过：筛选阶段就跳过，不是 grab 被拒。
    expect(grabCalls).toEqual([first.id, second.id]);
    expect(autoNotifier.items.map((n) => n.userId)).toEqual([first.id, second.id]);
    // 自动成交的 Assignment 记 autoGrabbedAt = 成交时刻（grab 里的
    // clock.now()，#1998）。
    const autoAssignment = (await assignmentsFor(repo, job1.id))[0];
    expect(autoAssignment?.autoGrabbedAt).toEqual(
      new Date(NOW.getTime() + MANUAL_DEADLINE_MS),
    );
  });

  it("dailyCap 到达后换人：间隔已过、只超每天上限（#1998）", async () => {
    const { clock, repo, marketplace, grabCalls } = await setup();
    const requester = await repo.createUser({ phone: "+64210000001", role: "requester" });
    const first = await workerWithProfile(repo, "+64210000002");
    const second = await workerWithProfile(repo, "+64210000003");
    await repo.setRequesterMark(requester.id, first.id, "favorite");
    for (const worker of [first, second]) {
      await giveCompletedJobs(repo, worker.id, requester.id, 10, 5);
    }
    // first 的规则每天只让自动抢 1 单；间隔仍是 60 分钟。
    await repo.saveAutoGrabRule({ ...ruleFor(first.id), dailyCap: 1 });
    await repo.saveAutoGrabRule(ruleFor(second.id));

    const job1 = await marketplace.publishJob(publishInput(requester.id));
    clock.set(new Date(NOW.getTime() + MANUAL_DEADLINE_MS));
    await marketplace.advanceToNow();
    expect(await assignmentsFor(repo, job1.id)).toEqual([
      expect.objectContaining({ workerId: first.id, jobId: job1.id }),
    ]);

    // 第二轮在 61 分钟后：间隔（60 分钟）已过；first 当天已有 1 张自动
    // 单、dailyCap 1 已到，job2 跳过 first、换 second 成交。上一轮的
    // 成交记录按 autoGrabbedAt 从仓库读回，跨轮仍然有效。
    const job2 = await marketplace.publishJob({
      ...publishInput(requester.id),
      title: "Move a sofa",
      timeWindow: {
        start: new Date(START.getTime() + 24 * 3600_000),
        end: new Date(END.getTime() + 24 * 3600_000),
      },
    });
    clock.set(new Date(NOW.getTime() + MANUAL_DEADLINE_MS + 61 * MINUTE_MS));
    await marketplace.advanceToNow();

    expect(await assignmentsFor(repo, job2.id)).toEqual([
      expect.objectContaining({ workerId: second.id, jobId: job2.id }),
    ]);
    expect(grabCalls).toEqual([first.id, second.id]);
    const secondAssignment = (await assignmentsFor(repo, job2.id))[0];
    expect(secondAssignment?.autoGrabbedAt).toEqual(
      new Date(NOW.getTime() + MANUAL_DEADLINE_MS + 61 * MINUTE_MS),
    );
  });

  it("回看窗口覆盖超过 25 小时的规则间隔：26 小时前的自动成交仍踩 30 小时间隔（#1998）", async () => {
    const { clock, repo, marketplace, grabCalls } = await setup();
    const requester = await repo.createUser({
      phone: "+64210000001",
      role: "requester",
    });
    const first = await workerWithProfile(repo, "+64210000002");
    const second = await workerWithProfile(repo, "+64210000003");
    await repo.setRequesterMark(requester.id, first.id, "favorite");
    for (const worker of [first, second]) {
      await giveCompletedJobs(repo, worker.id, requester.id, 10, 5);
    }
    await repo.saveAutoGrabRule({
      ...ruleFor(first.id),
      minIntervalMinutes: 30 * 60,
    });
    await repo.saveAutoGrabRule(ruleFor(second.id));

    const job1 = await marketplace.publishJob(publishInput(requester.id));
    clock.set(new Date(NOW.getTime() + MANUAL_DEADLINE_MS));
    await marketplace.advanceToNow();
    expect(await assignmentsFor(repo, job1.id)).toEqual([
      expect.objectContaining({ workerId: first.id }),
    ]);

    // 26 小时后已是另一本地日（每天上限不拦），但仍在 first 的 30 小时
    // 间隔内：回看窗口必须取到 26 小时前那单，job2 换 second。
    clock.set(new Date(NOW.getTime() + 26 * 3600_000));
    const job2 = await marketplace.publishJob({
      ...publishInput(requester.id),
      title: "Move a sofa",
      timeWindow: {
        start: new Date(START.getTime() + 24 * 3600_000),
        end: new Date(END.getTime() + 24 * 3600_000),
      },
    });
    clock.set(new Date(NOW.getTime() + 26 * 3600_000 + MANUAL_DEADLINE_MS));
    await marketplace.advanceToNow();
    expect(await assignmentsFor(repo, job2.id)).toEqual([
      expect.objectContaining({ workerId: second.id }),
    ]);
    expect(grabCalls).toEqual([first.id, second.id]);
  });

  it("夏令时结束日：同一本地日 24.5 小时前的自动成交仍计入每天上限（#1998）", async () => {
    const { clock, repo, marketplace, grabCalls } = await setup();
    const requester = await repo.createUser({
      phone: "+64210000001",
      role: "requester",
    });
    const first = await workerWithProfile(repo, "+64210000002");
    const second = await workerWithProfile(repo, "+64210000003");
    await repo.setRequesterMark(requester.id, first.id, "favorite");
    for (const worker of [first, second]) {
      await giveCompletedJobs(repo, worker.id, requester.id, 10, 5);
    }
    await repo.saveAutoGrabRule({ ...ruleFor(first.id), dailyCap: 1 });
    await repo.saveAutoGrabRule(ruleFor(second.id));
    // helper 的 Credential 在 NOW + 90 天过期，四月要换一份有效的。
    for (const worker of [first, second]) {
      await repo.createWorkerCredential({
        id: `wc-plumber-dst-${worker.id}`,
        workerId: worker.id,
        typeId: "plumber",
        licenceNumber: `PL-DST-${worker.id}`,
        photoRef: "photo-1",
        status: "verified",
        expiresAt: new Date("2028-01-01T00:00:00.000Z"),
        reviewedBy: "operator-1",
        reviewedAt: NOW,
        submittedAt: NOW,
      });
    }

    // 2027-04-04 Auckland 本地日从 2027-04-03T11:00Z（NZDT）到
    // 2027-04-04T12:00Z（NZST），长 25 小时。第一单在本地零点成交。
    const dayStart = new Date("2027-04-03T11:00:00.000Z").getTime();
    const window = {
      start: new Date("2027-04-10T22:00:00.000Z"),
      end: new Date("2027-04-10T23:00:00.000Z"),
    };
    clock.set(new Date(dayStart - MANUAL_DEADLINE_MS));
    const job1 = await marketplace.publishJob({
      ...publishInput(requester.id),
      timeWindow: window,
    });
    clock.set(new Date(dayStart));
    await marketplace.advanceToNow();
    expect(await assignmentsFor(repo, job1.id)).toEqual([
      expect.objectContaining({ workerId: first.id }),
    ]);

    // 24.5 小时后仍是同一本地日：first 的 dailyCap 1 已到，job2 换 second。
    const later = dayStart + 24.5 * 3600_000;
    clock.set(new Date(later - MANUAL_DEADLINE_MS));
    const job2 = await marketplace.publishJob({
      ...publishInput(requester.id),
      title: "Move a sofa",
      timeWindow: {
        start: new Date(window.start.getTime() + 24 * 3600_000),
        end: new Date(window.end.getTime() + 24 * 3600_000),
      },
    });
    clock.set(new Date(later));
    await marketplace.advanceToNow();
    expect(await assignmentsFor(repo, job2.id)).toEqual([
      expect.objectContaining({ workerId: second.id }),
    ]);
    expect(grabCalls).toEqual([first.id, second.id]);
  });

  it("手动 Grab 的单不计入：先手动抢一张，自动照样成交，手动单不带 autoGrabbedAt（#1998）", async () => {
    const { clock, repo, marketplace, autoNotifier } = await setup();
    const requester = await repo.createUser({ phone: "+64210000001", role: "requester" });
    const worker = await workerWithProfile(repo, "+64210000002");
    await giveCompletedJobs(repo, worker.id, requester.id, 10, 5);
    // dailyCap 1：手动那张不占自动配额（间隔同样不看手动单）。
    await repo.saveAutoGrabRule({ ...ruleFor(worker.id), dailyCap: 1 });
    // 手动抢一张窗口不重叠的 Job（两天后）。
    const manualJob = await marketplace.publishJob({
      ...publishInput(requester.id),
      title: "Manual one",
      timeWindow: {
        start: new Date(START.getTime() + 48 * 3600_000),
        end: new Date(END.getTime() + 48 * 3600_000),
      },
    });
    const manual = await marketplace.grab(worker.id, manualJob.id);
    expect("autoGrabbedAt" in manual).toBe(false);

    const job = await marketplace.publishJob(publishInput(requester.id));
    clock.set(new Date(NOW.getTime() + MANUAL_DEADLINE_MS));
    await marketplace.advanceToNow();

    // 手动单没占每天上限：同一 Worker 的自动成交照常发生。
    expect(await assignmentsFor(repo, job.id)).toEqual([
      expect.objectContaining({ workerId: worker.id, jobId: job.id }),
    ]);
    expect(autoNotifier.items.map((n) => n.userId)).toEqual([worker.id]);
    const auto = (await assignmentsFor(repo, job.id))[0];
    expect(auto?.autoGrabbedAt).toEqual(new Date(NOW.getTime() + MANUAL_DEADLINE_MS));
    expect("autoGrabbedAt" in manual).toBe(false);
  });

  it("Tier 并发上限照常生效：首位候选满载被拒（concurrencyLimit），换下一位成交", async () => {
    const { clock, repo, marketplace, autoNotifier } = await setup();
    const requester = await repo.createUser({ phone: "+64210000001", role: "requester" });
    const first = await workerWithProfile(repo, "+64210000002");
    const second = await workerWithProfile(repo, "+64210000003");
    for (const worker of [first, second]) {
      await giveCompletedJobs(repo, worker.id, requester.id, 10, 5);
      await repo.saveAutoGrabRule(ruleFor(worker.id));
    }
    // second 多一条开始后放弃（−30）：Reliability 70 低于 first 的 100，
    // 同为 skilled 时排序可靠地先试 first（去随机、断言不靠运气）。
    const day = new Date(NOW.getTime() - 5 * 24 * 3600_000);
    const abandonedJob = await repo.saveJob(historyJob(requester.id, "abandoned-0", day));
    const abandonedClaim = await repo.claimJob(abandonedJob.id, second.id, NOW);
    if (abandonedClaim === undefined) throw new Error("前置 claimJob 意外返回 undefined");
    await repo.transitionAssignment(
      { ...abandonedClaim, abandonedAt: new Date(day.getTime() + 3600_000) },
      {
        status: "grabbed",
        rejections: 0,
        variations: 0,
        variationPending: false,
        disputed: false,
      },
    );
    // first 手里已有 5 张进行中单（skilled 上限 5）：只 claim 不推进，
    // 停在 grabbed。窗口取再往前 5 天（giveCompletedJobs 用了 NOW 前
    // 1–10 天）、两两不重叠也不与目标 Job 重叠——并发上限正是这样在
    // 真实里触发的（同窗口的单会被重叠检查先挡住，到不了上限）。
    for (let i = 0; i < 5; i += 1) {
      const heldJob = await repo.saveJob(
        historyJob(requester.id, `held-${i}`, new Date(NOW.getTime() - (11 + i) * 24 * 3600_000)),
      );
      const heldClaim = await repo.claimJob(heldJob.id, first.id, NOW);
      if (heldClaim === undefined) throw new Error(`前置 claimJob 意外返回 undefined（${i}）`);
    }
    const job = await marketplace.publishJob(publishInput(requester.id));

    clock.set(new Date(NOW.getTime() + 2 * MINUTE_MS));
    await marketplace.advanceToNow();

    // first 满载被拒，轮到 second 成交；first 名下进行中的还是那 5 张
    // 持有单（10 张历史单已 accepted，不在进行中）。
    expect(await assignmentsFor(repo, job.id)).toEqual([
      expect.objectContaining({ workerId: second.id, jobId: job.id }),
    ]);
    expect(
      (await repo.listAssignments())
        .filter(
          (assignment) =>
            assignment.workerId === first.id && assignment.status === "grabbed",
        )
        .map((assignment) => assignment.jobId),
    ).toHaveLength(5);
    expect(autoNotifier.items.map((n) => n.userId)).toEqual([second.id]);
  });

  it("pendingPayment 的 Job 不分配（只认 open）", async () => {
    const { clock, repo, marketplace, raw, autoNotifier } = await setup();
    const requester = await repo.createUser({ phone: "+64210000001", role: "requester" });
    const worker = await workerWithProfile(repo, "+64210000002");
    await giveCompletedJobs(repo, worker.id, requester.id, 10, 5);
    await repo.saveAutoGrabRule(ruleFor(worker.id));
    // 不套 withInstantPayment 的发布：Job 停在 pendingPayment。
    const pending = await raw.publishJob(publishInput(requester.id));

    clock.set(new Date(NOW.getTime() + MANUAL_DEADLINE_MS));
    await marketplace.advanceToNow();

    expect(await assignmentsFor(repo, pending.id)).toEqual([]);
    expect(autoNotifier.items).toEqual([]);
  });

  it("webhook 路径：付款比发布晚 10 分钟确认，阶段按确认时刻重算并带 startsAt；确认后第一轮不自动抢，确认 + 手动时段才抢（#2070）", async () => {
    const { clock, repo, marketplace, raw, autoNotifier, payments } = await setup();
    const requester = await repo.createUser({ phone: "+64210000001", role: "requester" });
    const worker = await workerWithProfile(repo, "+64210000002");
    await giveCompletedJobs(repo, worker.id, requester.id, 10, 5);
    await repo.saveAutoGrabRule(ruleFor(worker.id));
    await seedFullPhases(repo, requester.id);
    // 不套 withInstantPayment：Job 停在 pendingPayment，等 webhook 确认。
    const job = await raw.publishJob(publishInput(requester.id));
    expect((await marketplace.getJob(job.id))?.status).toBe("pendingPayment");
    const intent = payments.paymentIntents.find((item) => item.jobId === job.id);
    expect(intent).toBeDefined();

    const confirmedAt = new Date(NOW.getTime() + 10 * MINUTE_MS);
    clock.set(confirmedAt);
    await raw.confirmJobPayment(job.id, intent!.id);
    expect((await marketplace.getJob(job.id))?.status).toBe("open");
    const recomputed = {
      favoriteUntil: new Date(confirmedAt.getTime() + 30 * MINUTE_MS),
      priorityUntil: new Date(confirmedAt.getTime() + 40 * MINUTE_MS),
      startsAt: confirmedAt,
    };
    expect(await repo.getJobOpenPhase(job.id)).toEqual(recomputed);

    // 5 分钟后 webhook 重投同一事件：Job 已 open、没转移，阶段不再重算。
    clock.set(new Date(confirmedAt.getTime() + 5 * MINUTE_MS));
    await raw.confirmJobPayment(job.id, intent!.id);
    expect(await repo.getJobOpenPhase(job.id)).toEqual(recomputed);
    clock.set(confirmedAt);

    // 确认后的第一个调度轮：不分配。
    await marketplace.advanceToNow();
    expect(await assignmentsFor(repo, job.id)).toEqual([]);
    expect(autoNotifier.items).toEqual([]);

    // 按发布时刻算早已过了手动时段（发布 + 42 分钟），按确认时刻还差 1ms：不分配。
    clock.set(new Date(confirmedAt.getTime() + MANUAL_DEADLINE_MS - 1));
    await marketplace.advanceToNow();
    expect(await assignmentsFor(repo, job.id)).toEqual([]);
    expect(autoNotifier.items).toEqual([]);

    clock.set(new Date(confirmedAt.getTime() + MANUAL_DEADLINE_MS));
    await marketplace.advanceToNow();
    const assignments = await assignmentsFor(repo, job.id);
    expect(assignments.map((a) => a.workerId)).toEqual([worker.id]);
    expect(autoNotifier.items.map((n) => n.event)).toEqual([
      { kind: "autoGrabbed", jobId: job.id, assignmentId: assignments[0]!.id },
    ]);
  });

  it("付款晚到转 open 时重算阶段出错：确认照常完成（Job 转 open、记账），阶段记录保持发布时的、只记 jobId 与错误名，不往外抛（#2114 代理验收）", async () => {
    const { clock, repo, marketplace, raw, payments } = await setup();
    const requester = await repo.createUser({
      phone: "+64210000001",
      role: "requester",
    });
    await seedFullPhases(repo, requester.id);
    const job = await raw.publishJob(publishInput(requester.id));
    const intent = payments.paymentIntents.find(
      (item) => item.jobId === job.id,
    );
    expect(intent).toBeDefined();
    const phaseAtPublish = await repo.getJobOpenPhase(job.id);
    expect(phaseAtPublish).toBeDefined();
    const ledgerBefore = await repo.listLedgerEntries();

    const saveJobOpenPhase = repo.saveJobOpenPhase.bind(repo);
    repo.saveJobOpenPhase = () => Promise.reject(new Error("db down"));
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      clock.set(new Date(NOW.getTime() + 10 * MINUTE_MS));
      // 抛出去会让 webhook 回 5xx 被重投：这里必须正常返回。
      await expect(
        raw.confirmJobPayment(job.id, intent!.id),
      ).resolves.toBeUndefined();
      expect((await marketplace.getJob(job.id))?.status).toBe("open");
      expect((await repo.listLedgerEntries()).length).toBeGreaterThan(
        ledgerBefore.length,
      );
      expect(await repo.getJobOpenPhase(job.id)).toEqual(phaseAtPublish);
      expect(errors).toHaveBeenCalledWith(
        `open phase on payment confirm ${job.id}: Error`,
      );
    } finally {
      errors.mockRestore();
      repo.saveJobOpenPhase = saveJobOpenPhase;
    }
  });

  it("对账路径：在发布 + 24h 兜底确认的 Job，同一轮先确认、后跑自动抢但不分配；Favorite 专属期内从确认时刻起算手动时段（#2070）", async () => {
    const { clock, repo, marketplace, raw, autoNotifier, payments } = await setup({
      withPaymentReconcile: true,
    });
    const requester = await repo.createUser({ phone: "+64210000001", role: "requester" });
    const worker = await workerWithProfile(repo, "+64210000002");
    await giveCompletedJobs(repo, worker.id, requester.id, 10, 5);
    await repo.saveAutoGrabRule(ruleFor(worker.id));
    await seedFullPhases(repo, requester.id);
    // 规则 Worker 也是 Favorite：专属期内他就有资格，手动时段的起点只能
    // 是阶段记录的 startsAt；退回 publishedAt（24h 前）会在同一轮被抢。
    await repo.setRequesterMark(requester.id, worker.id, "favorite");
    const manualMs = DEFAULT_AUTO_GRAB_CONFIG.manualGrabMinutes * MINUTE_MS;
    const job = await raw.publishJob(publishInput(requester.id));
    const intent = payments.paymentIntents.find((item) => item.jobId === job.id);
    expect(intent).toBeDefined();
    await payments.succeed(intent!.id);

    // 本文件的 START 晚于发布 + 24h：对账截止时刻就是发布 + 24h。
    const deadline = new Date(NOW.getTime() + 24 * 60 * MINUTE_MS);
    clock.set(deadline);
    await marketplace.advanceToNow();
    expect((await marketplace.getJob(job.id))?.status).toBe("open");
    expect((await repo.getJobOpenPhase(job.id))?.startsAt).toEqual(deadline);
    expect(await assignmentsFor(repo, job.id)).toEqual([]);
    expect(autoNotifier.items).toEqual([]);

    clock.set(new Date(deadline.getTime() + manualMs - 1));
    await marketplace.advanceToNow();
    expect(await assignmentsFor(repo, job.id)).toEqual([]);
    expect(autoNotifier.items).toEqual([]);

    clock.set(new Date(deadline.getTime() + manualMs));
    await marketplace.advanceToNow();
    const assignments = await assignmentsFor(repo, job.id);
    expect(assignments.map((a) => a.workerId)).toEqual([worker.id]);
    expect(autoNotifier.items.map((n) => n.event)).toEqual([
      { kind: "autoGrabbed", jobId: job.id, assignmentId: assignments[0]!.id },
    ]);
  });

  it("按时付款（发布同一时刻确认）的 Job：阶段记录不重算、不带 startsAt（#2070）", async () => {
    const { repo, marketplace } = await setup();
    const requester = await repo.createUser({ phone: "+64210000001", role: "requester" });
    await seedFullPhases(repo, requester.id);
    const job = await marketplace.publishJob(publishInput(requester.id));
    expect((await marketplace.getJob(job.id))?.status).toBe("open");
    const phase = await repo.getJobOpenPhase(job.id);
    expect(phase).toMatchObject({
      favoriteUntil: new Date(NOW.getTime() + 30 * MINUTE_MS),
      priorityUntil: new Date(NOW.getTime() + 40 * MINUTE_MS),
    });
    expect(phase).not.toHaveProperty("startsAt");
  });

  it("直接 open 的 Job（不经过 pendingPayment）：晚些再来一次付款确认也不重算阶段、不带 startsAt（#2070）", async () => {
    const { clock, repo, raw } = await setup();
    const requester = await repo.createUser({ phone: "+64210000001", role: "requester" });
    const job = await repo.saveJob(historyJob(requester.id, "direct-open", NOW));
    const seeded: JobOpenPhase = {
      favoriteUntil: new Date(NOW.getTime() + 30 * MINUTE_MS),
      priorityUntil: new Date(NOW.getTime() + 40 * MINUTE_MS),
    };
    await repo.saveJobOpenPhase(job.id, seeded);

    clock.set(new Date(NOW.getTime() + 10 * MINUTE_MS));
    await raw.confirmJobPayment(job.id);

    const phase = await repo.getJobOpenPhase(job.id);
    expect(phase).toMatchObject(seeded);
    expect(phase).not.toHaveProperty("startsAt");
  });

  it("放弃过这张 Job 的 Worker 不再被自动分配：换下一位候选；别的 Job 他照常是候选（#1999）", async () => {
    const { clock, repo, marketplace, autoNotifier, grabCalls } = await setup();
    const requester = await repo.createUser({ phone: "+64210000001", role: "requester" });
    const first = await workerWithProfile(repo, "+64210000002");
    const second = await workerWithProfile(repo, "+64210000003");
    // first 是 Favorite：不排除时排序确定他先被试（照 #1998 的间隔
    // 用例去随机写法，对照结论不靠运气）。
    await repo.setRequesterMark(requester.id, first.id, "favorite");
    for (const worker of [first, second]) {
      await giveCompletedJobs(repo, worker.id, requester.id, 10, 5);
      await repo.saveAutoGrabRule(ruleFor(worker.id));
    }
    const job1 = await marketplace.publishJob(publishInput(requester.id));

    // Time Window 开始前（START 在 48 小时后）：first 在 Favorite 专属
    // 期内手动 Grab 再放弃。手动单没有 autoGrabbedAt，不占每天上限与
    // 两单间隔（否则间隔本身就会挡掉他，排除与否看不出区别）；放弃
    // 不重置开放阶段记录，Job 回 open 后下一轮就能自动分配。
    clock.set(new Date(NOW.getTime() + MINUTE_MS));
    const manual = await marketplace.grab(first.id, job1.id);
    clock.set(new Date(NOW.getTime() + 2 * MINUTE_MS));
    const abandoned = await marketplace.abandon(first.id, manual.id);
    expect(abandoned).toMatchObject({ status: "withdrawn" });
    expect(abandoned.abandonedAt).toBeDefined();
    expect((await marketplace.getJob(job1.id))?.status).toBe("open");

    // job2 同场景（Time Window 另一天不重叠），没人放弃过。
    const job2 = await marketplace.publishJob({
      ...publishInput(requester.id),
      title: "Move a sofa",
      timeWindow: {
        start: new Date(START.getTime() + 24 * 3600_000),
        end: new Date(END.getTime() + 24 * 3600_000),
      },
    });

    clock.set(new Date(NOW.getTime() + MANUAL_DEADLINE_MS));
    await marketplace.advanceToNow();

    // job1 派给 second；Job 名下两条 Assignment：first 的放弃单与
    // second 的自动成交单。
    expect(await assignmentsFor(repo, job1.id)).toEqual([
      expect.objectContaining({ workerId: first.id, status: "withdrawn" }),
      expect.objectContaining({
        workerId: second.id,
        status: "grabbed",
        autoGrabbedAt: new Date(NOW.getTime() + MANUAL_DEADLINE_MS),
      }),
    ]);
    // 对照（同一轮）：job2 没人放弃过，first 照常中标——排除只作用于
    // 放弃过的那张 Job，也证明不排除时 first 确实先于 second 被派。
    expect(await assignmentsFor(repo, job2.id)).toEqual([
      expect.objectContaining({
        workerId: first.id,
        status: "grabbed",
        autoGrabbedAt: new Date(NOW.getTime() + MANUAL_DEADLINE_MS),
      }),
    ]);
    // first 在 job1 上没被试过：筛选阶段就跳过，不是 grab 被拒。
    expect(grabCalls).toEqual([second.id, first.id]);
    expect(autoNotifier.items.map((n) => n.userId)).toEqual([second.id, first.id]);
  });

  it("只有放弃者一个候选时：下一轮没有新 Assignment，他仍可手动 Grab（ADR 0014「放弃后回到可抢」，#1999）", async () => {
    const { clock, repo, marketplace, grabCalls } = await setup();
    const requester = await repo.createUser({ phone: "+64210000001", role: "requester" });
    const first = await workerWithProfile(repo, "+64210000002");
    await repo.setRequesterMark(requester.id, first.id, "favorite");
    await giveCompletedJobs(repo, first.id, requester.id, 10, 5);
    await repo.saveAutoGrabRule(ruleFor(first.id));
    const job = await marketplace.publishJob(publishInput(requester.id));

    // Time Window 开始前手动 Grab 再放弃（手动单不占上限与间隔）。
    clock.set(new Date(NOW.getTime() + MINUTE_MS));
    const manual = await marketplace.grab(first.id, job.id);
    clock.set(new Date(NOW.getTime() + 2 * MINUTE_MS));
    await marketplace.abandon(first.id, manual.id);

    clock.set(new Date(NOW.getTime() + MANUAL_DEADLINE_MS));
    await marketplace.advanceToNow();

    // 唯一候选放弃过这张 Job：没有新 Assignment，Job 名下只剩那条
    // withdrawn，Job 仍 open。
    const rows = await assignmentsFor(repo, job.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ workerId: first.id, status: "withdrawn" });
    expect((await marketplace.getJob(job.id))?.status).toBe("open");
    expect(grabCalls).toEqual([]);

    // 规则不派给他，但手动 Grab 不受限：放弃后本人能再抢回，手动单
    // 不带 autoGrabbedAt。
    const again = await marketplace.grab(first.id, job.id);
    expect(again).toMatchObject({
      jobId: job.id,
      workerId: first.id,
      status: "grabbed",
    });
    expect(again.autoGrabbedAt).toBeUndefined();
  });

  it("listAbandonedWorkers 每轮只调一次，不随 due Job 数增长（#1999）", async () => {
    const { clock, repo, marketplace } = await setup();
    const requester = await repo.createUser({ phone: "+64210000001", role: "requester" });
    const first = await workerWithProfile(repo, "+64210000002");
    const second = await workerWithProfile(repo, "+64210000003");
    await repo.setRequesterMark(requester.id, first.id, "favorite");
    for (const worker of [first, second]) {
      await giveCompletedJobs(repo, worker.id, requester.id, 10, 5);
      await repo.saveAutoGrabRule(ruleFor(worker.id));
    }
    const job1 = await marketplace.publishJob(publishInput(requester.id));
    clock.set(new Date(NOW.getTime() + MINUTE_MS));
    const job2 = await marketplace.publishJob({
      ...publishInput(requester.id),
      title: "Move a sofa",
      timeWindow: {
        start: new Date(START.getTime() + 24 * 3600_000),
        end: new Date(END.getTime() + 24 * 3600_000),
      },
    });

    const spy = vi.spyOn(repo, "listAbandonedWorkers");
    clock.set(new Date(NOW.getTime() + MANUAL_DEADLINE_MS));
    await marketplace.advanceToNow();

    // 两张 due Job 一轮也只查一次（一次查出，#1101）。
    expect(spy).toHaveBeenCalledTimes(1);
    expect(await assignmentsFor(repo, job1.id)).toHaveLength(1);
    expect(await assignmentsFor(repo, job2.id)).toHaveLength(1);
    spy.mockRestore();
  });

  it("开放阶段一轮只批量查一次 listJobOpenPhases，不再逐张调 getJobOpenPhase，到期判断不变（#2077）", async () => {
    const { clock, repo, marketplace, ruleRepoCalls } = await setup();
    const requester = await repo.createUser({ phone: "+64210000001", role: "requester" });
    const worker = await workerWithProfile(repo, "+64210000002");
    await giveCompletedJobs(repo, worker.id, requester.id, 10, 5);
    // 间隔清零、上限放宽：两张 due Job 同一轮都成交。
    await repo.saveAutoGrabConfig({
      ...DEFAULT_AUTO_GRAB_CONFIG,
      minIntervalMinutes: 0,
      dailyCap: 10,
    });
    await repo.saveAutoGrabRule({
      ...ruleFor(worker.id),
      minIntervalMinutes: 0,
      dailyCap: 10,
    });
    const job1 = await marketplace.publishJob(publishInput(requester.id));
    // 隔一分钟发布：due 按开始时刻升序处理，两张都到点。
    clock.advance(MINUTE_MS);
    const job2 = await marketplace.publishJob({
      ...publishInput(requester.id),
      title: "Move a sofa",
      timeWindow: {
        start: new Date(START.getTime() + 24 * 3600_000),
        end: new Date(END.getTime() + 24 * 3600_000),
      },
    });

    clock.set(new Date(NOW.getTime() + MANUAL_DEADLINE_MS + MINUTE_MS));
    await marketplace.advanceToNow();

    // 多张 open Job 一轮也只批量查一次阶段：逐张的 getJobOpenPhase 是
    // 0 次（#2077 的查询预算），到期判断照旧——两张都成交。
    expect(ruleRepoCalls).toEqual({
      // 候选只读 open 单（#3619）：不再全表 listJobs，改 listOpenJobs
      // 且一轮只批量查一次；逐张的 getJobOpenPhase 是 0 次。
      listJobs: 0,
      listOpenJobs: 1,
      getJobOpenPhase: 0,
      listJobOpenPhases: 1,
    });
    expect(await assignmentsFor(repo, job1.id)).toEqual([
      expect.objectContaining({ workerId: worker.id, status: "grabbed" }),
    ]);
    expect(await assignmentsFor(repo, job2.id)).toEqual([
      expect.objectContaining({ workerId: worker.id, status: "grabbed" }),
    ]);
  });

  it("单张 Job 出错（抛非预期错误）只记日志、不影响同一轮的其他 Job：出错的不成交、下一轮照常分配（#2076）", async () => {
    const { clock, repo, marketplace } = await setup();
    const requester = await repo.createUser({ phone: "+64210000001", role: "requester" });
    const worker = await workerWithProfile(repo, "+64210000002");
    await giveCompletedJobs(repo, worker.id, requester.id, 10, 5);
    // 间隔清零、上限放宽：同一轮成交两张、下一轮再成交第三张。
    await repo.saveAutoGrabConfig({
      ...DEFAULT_AUTO_GRAB_CONFIG,
      minIntervalMinutes: 0,
      dailyCap: 10,
    });
    await repo.saveAutoGrabRule({
      ...ruleFor(worker.id),
      minIntervalMinutes: 0,
      dailyCap: 10,
    });
    const first = await marketplace.publishJob(publishInput(requester.id));
    // 隔一分钟发布：due 按开始时刻升序处理，同刻发布时按 id 排（随机
    // UUID），先抛错的是哪张就不确定了。
    clock.advance(MINUTE_MS);
    const second = await marketplace.publishJob({
      ...publishInput(requester.id),
      title: "Move a sofa",
      timeWindow: {
        start: new Date(START.getTime() + 24 * 3600_000),
        end: new Date(END.getTime() + 24 * 3600_000),
      },
    });

    const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
    // 第一张 Job 筛候选的第一次查库（Requester 标记）抛非预期错误；
    // 第二张的同名调用放行。
    vi.spyOn(repo, "listRequesterMarks").mockImplementationOnce(() => {
      throw new TypeError("boom");
    });

    clock.set(new Date(NOW.getTime() + MANUAL_DEADLINE_MS + MINUTE_MS));
    await marketplace.advanceToNow();

    // 日志恰好一次、文案完整等于 job id + 错误类型；不打 message（可能
    // 带地址等隐私），也不带手机号。
    expect(errorLog).toHaveBeenCalledTimes(1);
    expect(errorLog).toHaveBeenCalledWith(
      `auto grab failed for job ${first.id}: TypeError`,
    );
    expect(errorLog.mock.calls.flat().join(" ")).not.toContain("boom");
    expect(errorLog.mock.calls.flat().join(" ")).not.toContain("Queen St");
    expect(errorLog.mock.calls.flat().join(" ")).not.toContain("+6421");
    errorLog.mockRestore();

    // 出错的第一张没有 Assignment、仍 open；同一轮的第二张照常成交。
    expect(await assignmentsFor(repo, first.id)).toHaveLength(0);
    expect((await marketplace.getJob(first.id))?.status).toBe("open");
    expect(await assignmentsFor(repo, second.id)).toEqual([
      expect.objectContaining({
        workerId: worker.id,
        status: "grabbed",
        autoGrabbedAt: new Date(NOW.getTime() + MANUAL_DEADLINE_MS + MINUTE_MS),
      }),
    ]);

    // 下一轮出错的第一张被照常分配（不标记、不重试记号，自然重试）。
    clock.advance(MINUTE_MS);
    await marketplace.advanceToNow();
    expect(await assignmentsFor(repo, first.id)).toEqual([
      expect.objectContaining({ workerId: worker.id, status: "grabbed" }),
    ]);
  });

  it("没有任何启用的 Auto-Grab Rule 时整轮直接返回：不查全表 Job、不查开放阶段（#2076）", async () => {
    const { clock, repo, marketplace, ruleRepoCalls } = await setup();
    const requester = await repo.createUser({ phone: "+64210000001", role: "requester" });
    // 有 open Job 也没用：没有启用的规则，这轮没有要成交的东西。
    await marketplace.publishJob(publishInput(requester.id));

    clock.set(new Date(NOW.getTime() + MANUAL_DEADLINE_MS));
    await marketplace.advanceToNow();

    expect(ruleRepoCalls).toEqual({
      listJobs: 0,
      listOpenJobs: 0,
      getJobOpenPhase: 0,
      listJobOpenPhases: 0,
    });
  });

  it("同一轮里同一个 Worker 的 Reliability 只算一次（他是两张到期 Job 的候选也只查 1 次），下一轮重新计算（#2076）", async () => {
    const { clock, repo, marketplace, reliabilityCalls } = await setup();
    const requester = await repo.createUser({ phone: "+64210000001", role: "requester" });
    const worker = await workerWithProfile(repo, "+64210000002");
    await giveCompletedJobs(repo, worker.id, requester.id, 10, 5);
    // 间隔清零、上限放宽：同一轮成交两张、下一轮再成交第三张。
    await repo.saveAutoGrabConfig({
      ...DEFAULT_AUTO_GRAB_CONFIG,
      minIntervalMinutes: 0,
      dailyCap: 10,
    });
    await repo.saveAutoGrabRule({
      ...ruleFor(worker.id),
      minIntervalMinutes: 0,
      dailyCap: 10,
    });
    const job1 = await marketplace.publishJob(publishInput(requester.id));
    const job2 = await marketplace.publishJob({
      ...publishInput(requester.id),
      title: "Move a sofa",
      timeWindow: {
        start: new Date(START.getTime() + 24 * 3600_000),
        end: new Date(END.getTime() + 24 * 3600_000),
      },
    });

    clock.set(new Date(NOW.getTime() + MANUAL_DEADLINE_MS));
    await marketplace.advanceToNow();

    // 两张都派给同一位 Worker，他是两张的候选；Reliability 只算一次。
    expect(await assignmentsFor(repo, job1.id)).toEqual([
      expect.objectContaining({ workerId: worker.id, status: "grabbed" }),
    ]);
    expect(await assignmentsFor(repo, job2.id)).toEqual([
      expect.objectContaining({ workerId: worker.id, status: "grabbed" }),
    ]);
    expect(reliabilityCalls).toEqual([worker.id]);

    // 下一轮不继承上一轮的缓存：新到点的 Job 重新算一次。
    clock.advance(MINUTE_MS);
    const job3 = await marketplace.publishJob({
      ...publishInput(requester.id),
      title: "Move a bed",
      timeWindow: {
        start: new Date(START.getTime() + 48 * 3600_000),
        end: new Date(END.getTime() + 48 * 3600_000),
      },
    });
    clock.set(new Date(NOW.getTime() + 2 * MANUAL_DEADLINE_MS + MINUTE_MS));
    await marketplace.advanceToNow();

    expect(await assignmentsFor(repo, job3.id)).toEqual([
      expect.objectContaining({ workerId: worker.id, status: "grabbed" }),
    ]);
    expect(reliabilityCalls).toEqual([worker.id, worker.id]);
  });

  it("同一轮里 Reliability 查询失败不留缓存：这张 Job 只记日志，同一轮后面以同一 Worker 为候选的 Job 重新查、照常成交（#2076 代理验收）", async () => {
    const { clock, repo, marketplace, reliabilityCalls, reliabilityFault } =
      await setup();
    const requester = await repo.createUser({
      phone: "+64210000001",
      role: "requester",
    });
    const worker = await workerWithProfile(repo, "+64210000002");
    await giveCompletedJobs(repo, worker.id, requester.id, 10, 5);
    await repo.saveAutoGrabConfig({
      ...DEFAULT_AUTO_GRAB_CONFIG,
      minIntervalMinutes: 0,
      dailyCap: 10,
    });
    await repo.saveAutoGrabRule({
      ...ruleFor(worker.id),
      minIntervalMinutes: 0,
      dailyCap: 10,
    });
    const job1 = await marketplace.publishJob(publishInput(requester.id));
    const job2 = await marketplace.publishJob({
      ...publishInput(requester.id),
      title: "Move a sofa",
      timeWindow: {
        start: new Date(START.getTime() + 24 * 3600_000),
        end: new Date(END.getTime() + 24 * 3600_000),
      },
    });

    const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
    reliabilityFault.remaining = 1;
    clock.set(new Date(NOW.getTime() + MANUAL_DEADLINE_MS));
    await marketplace.advanceToNow();

    // 第一次查询失败的那张只记一条日志、不成交；另一张重新查（不复用
    // 失败的结果）并成交。哪张先处理不重要，只看「恰好一张成交」。
    expect(errorLog).toHaveBeenCalledTimes(1);
    expect(reliabilityCalls).toEqual([worker.id, worker.id]);
    const grabbed = [
      ...(await assignmentsFor(repo, job1.id)),
      ...(await assignmentsFor(repo, job2.id)),
    ].filter((a) => a.status === "grabbed");
    expect(grabbed).toEqual([
      expect.objectContaining({ workerId: worker.id, status: "grabbed" }),
    ]);
    errorLog.mockRestore();
  });
});

// 身份核验门禁（#2568，ADR 0021）：Auto-Grab 直接调 settle().grab、不经
// 命令层的核验门槛，规则自己筛掉核验没通过的 Worker；谓词每轮只调一次。
describe("autoGrabRule 跳过核验没通过的 Worker（#2568）", () => {
  /** 只放行 allowed 里的 Worker 的谓词替身，记下每次调用的参数。 */
  function verifiedOnly(allowed: () => readonly string[]) {
    return vi.fn<VerifiedWorkers>(async (ids) => {
      const set = new Set(allowed());
      return new Set(ids.filter((id) => set.has(id)));
    });
  }

  it("核验没通过的 Worker 不触发：不查他的 Reliability、不对他调 grab、没有他的 Assignment、没收到 autoGrabbed；同一轮已核验的 Worker 照常成交", async () => {
    let verifiedIds: string[] = [];
    const verifiedWorkers = verifiedOnly(() => verifiedIds);
    const { clock, repo, marketplace, autoNotifier, reliabilityCalls, grabCalls } =
      await setup({ verifiedWorkers });
    const requester = await repo.createUser({ phone: "+64210000001", role: "requester" });
    // 未核验的是 senior、已核验的是 skilled：不筛核验时 senior 按 Tier
    // 排在前面会先被尝试并成交，下面的断言才挡得住。
    const unverified = await workerWithProfile(repo, "+64210000002");
    const verified = await workerWithProfile(repo, "+64210000003");
    await giveCompletedJobs(repo, unverified.id, requester.id, 50, 5);
    await giveCompletedJobs(repo, verified.id, requester.id, 10, 5);
    for (const worker of [unverified, verified]) {
      await repo.saveAutoGrabRule(ruleFor(worker.id));
    }
    verifiedIds = [verified.id];
    const job = await marketplace.publishJob(publishInput(requester.id));

    const at = new Date(NOW.getTime() + MANUAL_DEADLINE_MS);
    clock.set(at);
    await marketplace.advanceToNow();

    // 先钉住已核验的 Worker 确实被查过、成交了，而且只有他一位。
    expect(reliabilityCalls).toContain(verified.id);
    expect(grabCalls).toEqual([verified.id]);
    expect(await assignmentsFor(repo, job.id)).toEqual([
      expect.objectContaining({ workerId: verified.id, jobId: job.id }),
    ]);
    expect(autoNotifier.items.map((n) => n.userId)).toEqual([verified.id]);
    // 再逐一断言未核验的 Worker：没查 Reliability、没调 grab、全表没有
    // 他的 Assignment（造 Tier 用的历史单除外——历史单的 Job 不是这张）。
    expect(reliabilityCalls).not.toContain(unverified.id);
    expect(grabCalls).not.toContain(unverified.id);
    expect(
      (await repo.listAssignments()).filter(
        (a) => a.workerId === unverified.id && a.jobId === job.id,
      ),
    ).toEqual([]);
    // 谓词收到的是全部规则的 Worker，today 是奥克兰本地日。
    expect(verifiedWorkers).toHaveBeenCalledTimes(1);
    const [ids, today] = verifiedWorkers.mock.calls[0]!;
    expect([...ids].sort()).toEqual([unverified.id, verified.id].sort());
    expect(today).toBe(localDayKey(at));
  });

  it("传入 verifiedWorkers 的 today 是奥克兰本地日：奥克兰已是早上、UTC 仍是前一天时按奥克兰日期（#2648）", async () => {
    const verifiedWorkers = verifiedOnly(() => []);
    const { clock, repo, marketplace } = await setup({ verifiedWorkers });
    const worker = await workerWithProfile(repo, "+64210000002");
    await repo.saveAutoGrabRule(ruleFor(worker.id));

    // 2026-12-08T19:30Z 是奥克兰（NZDT，UTC+13）2026-12-09 早上 8:30。
    const at = new Date("2026-12-08T19:30:00.000Z");
    expect(at.toISOString().slice(0, 10)).toBe("2026-12-08");
    clock.set(at);
    await marketplace.advanceToNow();

    expect(verifiedWorkers).toHaveBeenCalledTimes(1);
    expect(verifiedWorkers.mock.calls[0]![1]).toBe("2026-12-09");
  });

  it("1 条规则时每轮只调一次 verifiedWorkers", async () => {
    const verifiedWorkers = verifiedOnly(() => []);
    const { clock, repo, marketplace } = await setup({ verifiedWorkers });
    const requester = await repo.createUser({ phone: "+64210000001", role: "requester" });
    const worker = await workerWithProfile(repo, "+64210000002");
    await repo.saveAutoGrabRule(ruleFor(worker.id));
    // 两张到期 Job：调用次数也不随 Job 数增长。
    await marketplace.publishJob(publishInput(requester.id));
    await marketplace.publishJob(publishInput(requester.id));

    clock.set(new Date(NOW.getTime() + MANUAL_DEADLINE_MS));
    await marketplace.advanceToNow();

    expect(verifiedWorkers).toHaveBeenCalledTimes(1);
    expect(verifiedWorkers.mock.calls[0]![0]).toEqual([worker.id]);
  });

  it("3 条规则时每轮也只调一次 verifiedWorkers，一次传入 3 位 Worker", async () => {
    const verifiedWorkers = verifiedOnly(() => []);
    const { clock, repo, marketplace } = await setup({ verifiedWorkers });
    const requester = await repo.createUser({ phone: "+64210000001", role: "requester" });
    const workers = [
      await workerWithProfile(repo, "+64210000002"),
      await workerWithProfile(repo, "+64210000003"),
      await workerWithProfile(repo, "+64210000004"),
    ];
    for (const worker of workers) {
      await repo.saveAutoGrabRule(ruleFor(worker.id));
    }
    await marketplace.publishJob(publishInput(requester.id));
    await marketplace.publishJob(publishInput(requester.id));

    clock.set(new Date(NOW.getTime() + MANUAL_DEADLINE_MS));
    await marketplace.advanceToNow();

    expect(verifiedWorkers).toHaveBeenCalledTimes(1);
    expect([...verifiedWorkers.mock.calls[0]![0]].sort()).toEqual(
      workers.map((w) => w.id).sort(),
    );
  });

  it("没有启用的规则时整轮提前返回，一次都不调 verifiedWorkers", async () => {
    const verifiedWorkers = verifiedOnly(() => []);
    const { clock, repo, marketplace } = await setup({ verifiedWorkers });
    const requester = await repo.createUser({ phone: "+64210000001", role: "requester" });
    await marketplace.publishJob(publishInput(requester.id));

    clock.set(new Date(NOW.getTime() + MANUAL_DEADLINE_MS));
    await marketplace.advanceToNow();

    expect(verifiedWorkers).not.toHaveBeenCalled();
  });
});

// 工作权利的签证到期日门禁（#2758，ADR 0023）：开放工签到期日早于
// Time Window 结束日（新西兰当地日）的 Job 不自动派——不查他的
// Reliability、不对他调 grab、没有 Assignment、不发 autoGrabbed；同一
// 轮公民 Worker、以及到期日覆盖 Time Window 的 Worker 照常成交。
// workRights 每轮只调一次，注入后不再调 verifiedWorkers（#2568 的旧
// 用例保持不动）。
describe("autoGrabRule 跳过 Time Window 结束晚于签证到期日的 Job（#2758）", () => {
  /** 工作权利门禁替身：按 holder（workerId → 到期日，null = 公民 /
      居民签证）返回名单内的 Worker，记下每次调用的参数。holder 用对象
      是让测试先建 Worker、再往里填到期日。 */
  function workRightsOf(holder: () => Record<string, string | null>) {
    return vi.fn<WorkRightsLookup>(async (ids) => {
      const map = holder();
      return new Map(
        ids
          .filter((id) => id in map)
          .map((id): [string, { visaExpiresOn: string | null }] => [
            id,
            { visaExpiresOn: map[id] ?? null },
          ]),
      );
    });
  }

  /** 只注入、不该被调用的 verifiedWorkers 替身（#2568）：注入 workRights 后规则不再走它。 */
  function verifiedNever() {
    return vi.fn<VerifiedWorkers>(async () => new Set<string>());
  }

  it("开放工签到期日早于 Time Window 结束日的 Worker 被跳过：不查他的 Reliability、不对他调 grab、没有他的 Assignment、没收到 autoGrabbed；同一轮公民 Worker 照常成交", async () => {
    const expiryByWorker: Record<string, string | null> = {};
    const workRights = workRightsOf(() => expiryByWorker);
    const { clock, repo, marketplace, autoNotifier, reliabilityCalls, grabCalls } =
      await setup({ workRights });
    const requester = await repo.createUser({ phone: "+64210000001", role: "requester" });
    // 到期早的是 senior、公民是 skilled：不按到期日跳过时 senior 按 Tier
    // 排在前面会先被尝试并成交，下面的断言才挡得住。
    const expired = await workerWithProfile(repo, "+64210000002");
    const citizen = await workerWithProfile(repo, "+64210000003");
    await giveCompletedJobs(repo, expired.id, requester.id, 50, 5);
    await giveCompletedJobs(repo, citizen.id, requester.id, 10, 5);
    for (const worker of [expired, citizen]) {
      await repo.saveAutoGrabRule(ruleFor(worker.id));
    }
    // Time Window 结束 2026-12-10T23:00Z 是奥克兰（NZDT）2026-12-11：
    // 到期 2026-12-10 不覆盖；公民没有到期日（null）放行。
    expiryByWorker[expired.id] = "2026-12-10";
    expiryByWorker[citizen.id] = null;
    const job = await marketplace.publishJob(publishInput(requester.id));

    const at = new Date(NOW.getTime() + MANUAL_DEADLINE_MS);
    clock.set(at);
    await marketplace.advanceToNow();

    // 先钉住公民确实被查过、成交了，而且只有他一位。
    expect(reliabilityCalls).toContain(citizen.id);
    expect(grabCalls).toEqual([citizen.id]);
    expect(await assignmentsFor(repo, job.id)).toEqual([
      expect.objectContaining({ workerId: citizen.id, jobId: job.id }),
    ]);
    expect(autoNotifier.items.map((n) => n.userId)).toEqual([citizen.id]);
    // 再逐一断言到期早的 Worker：没查 Reliability、没调 grab、全表没有
    // 他的 Assignment（造 Tier 用的历史单除外——历史单的 Job 不是这张）。
    expect(reliabilityCalls).not.toContain(expired.id);
    expect(grabCalls).not.toContain(expired.id);
    expect(
      (await repo.listAssignments()).filter(
        (a) => a.workerId === expired.id && a.jobId === job.id,
      ),
    ).toEqual([]);
    // 谓词收到的是全部规则的 Worker，today 是奥克兰本地日。
    expect(workRights).toHaveBeenCalledTimes(1);
    const [ids, today] = workRights.mock.calls[0]!;
    expect([...ids].sort()).toEqual([expired.id, citizen.id].sort());
    expect(today).toBe(localDayKey(at));
  });

  it("到期日等于 Time Window 结束的奥克兰当地日时照常成交（到期当天算覆盖）", async () => {
    const expiryByWorker: Record<string, string | null> = {};
    const workRights = workRightsOf(() => expiryByWorker);
    const { clock, repo, marketplace, grabCalls } = await setup({ workRights });
    const requester = await repo.createUser({ phone: "+64210000001", role: "requester" });
    const worker = await workerWithProfile(repo, "+64210000002");
    await giveCompletedJobs(repo, worker.id, requester.id, 50, 5);
    await repo.saveAutoGrabRule(ruleFor(worker.id));
    // END = 2026-12-10T23:00Z 的奥克兰当地日是 2026-12-11，到期当天算覆盖。
    expiryByWorker[worker.id] = "2026-12-11";
    const job = await marketplace.publishJob(publishInput(requester.id));

    clock.set(new Date(NOW.getTime() + MANUAL_DEADLINE_MS));
    await marketplace.advanceToNow();

    expect(grabCalls).toEqual([worker.id]);
    expect(await assignmentsFor(repo, job.id)).toEqual([
      expect.objectContaining({ workerId: worker.id, jobId: job.id }),
    ]);
    expect(workRights).toHaveBeenCalledTimes(1);
  });

  it("1 条规则时每轮只调一次 workRights，注入后不再调 verifiedWorkers", async () => {
    const workRights = workRightsOf(() => ({}));
    const verifiedWorkers = verifiedNever();
    const { clock, repo, marketplace } = await setup({ workRights, verifiedWorkers });
    const requester = await repo.createUser({ phone: "+64210000001", role: "requester" });
    const worker = await workerWithProfile(repo, "+64210000002");
    await repo.saveAutoGrabRule(ruleFor(worker.id));
    // 两张到期 Job：调用次数也不随 Job 数增长。
    await marketplace.publishJob(publishInput(requester.id));
    await marketplace.publishJob(publishInput(requester.id));

    const at = new Date(NOW.getTime() + MANUAL_DEADLINE_MS);
    clock.set(at);
    await marketplace.advanceToNow();

    expect(workRights).toHaveBeenCalledTimes(1);
    expect(workRights.mock.calls[0]![0]).toEqual([worker.id]);
    expect(workRights.mock.calls[0]![1]).toBe(localDayKey(at));
    expect(verifiedWorkers).not.toHaveBeenCalled();
  });

  it("3 条规则时每轮也只调一次 workRights，一次传入 3 位 Worker，且不再调 verifiedWorkers", async () => {
    const workRights = workRightsOf(() => ({}));
    const verifiedWorkers = verifiedNever();
    const { clock, repo, marketplace } = await setup({ workRights, verifiedWorkers });
    const requester = await repo.createUser({ phone: "+64210000001", role: "requester" });
    const workers = [
      await workerWithProfile(repo, "+64210000002"),
      await workerWithProfile(repo, "+64210000003"),
      await workerWithProfile(repo, "+64210000004"),
    ];
    for (const worker of workers) {
      await repo.saveAutoGrabRule(ruleFor(worker.id));
    }
    await marketplace.publishJob(publishInput(requester.id));
    await marketplace.publishJob(publishInput(requester.id));

    clock.set(new Date(NOW.getTime() + MANUAL_DEADLINE_MS));
    await marketplace.advanceToNow();

    expect(workRights).toHaveBeenCalledTimes(1);
    expect([...workRights.mock.calls[0]![0]].sort()).toEqual(
      workers.map((w) => w.id).sort(),
    );
    expect(verifiedWorkers).not.toHaveBeenCalled();
  });

  it("没有启用的规则时整轮提前返回，一次都不调 workRights", async () => {
    const workRights = workRightsOf(() => ({}));
    const { clock, repo, marketplace } = await setup({ workRights });
    const requester = await repo.createUser({ phone: "+64210000001", role: "requester" });
    await marketplace.publishJob(publishInput(requester.id));

    clock.set(new Date(NOW.getTime() + MANUAL_DEADLINE_MS));
    await marketplace.advanceToNow();

    expect(workRights).not.toHaveBeenCalled();
  });
});

// slotMode availability（#3113）：跟随规则的 slot 条件按可工作时间判
// （windowFitsAvailability，#3110），可工作时间随其他数据一轮批量读
// 一次。Job 窗口 publishInput 的 START/END 是奥克兰 2026-12-11（周五）
// 本地 11:00–12:00（day=5，日 key "2026-12-11"）。
describe("autoGrabRule 按跟随规则的可工作时间筛候选（#3113）", () => {
  /** 跟随规则：slotMode availability，其余字段同 ruleFor（days/startTime/
      endTime 在跟随时不起作用，保留是让测试锁住「不看它们」）。 */
  function availabilityRuleFor(workerId: string): AutoGrabRule {
    return { ...ruleFor(workerId), slotMode: "availability" };
  }

  it("A 的时段覆盖 Job、B 的当天是不可用日期：只给 A 抢", async () => {
    // 固定 tiebreak：第一次调用（A）拿 1、之后（B）拿 0 → B 排在 A 前。
    // 这样「去掉 availability 筛选」时 B 会先试并抢走（grab 本身不查
    // 可工作时间），测试确定变红，不靠默认顺序碰运气。
    const random = vi.fn(() => 0).mockReturnValueOnce(1);
    const { clock, repo, marketplace } = await setup({ random });
    const requester = await repo.createUser({ phone: "+64210000001", role: "requester" });
    const a = await workerWithProfile(repo, "+64210000002");
    const b = await workerWithProfile(repo, "+64210000003");
    for (const worker of [a, b]) {
      // 10 单 5 分都是 skilled：不满足会被 newcomer 挡掉，测不到 availability。
      await giveCompletedJobs(repo, worker.id, requester.id, 10, 5);
      await repo.saveAutoGrabRule(availabilityRuleFor(worker.id));
    }
    // 两人 weekly 相同；只有 B 把当天标为不可用。B 必须有 weekly——
    // weekly 为空时判不限制、不看不可用日期。
    await repo.saveWorkerAvailability({
      workerId: a.id,
      weekly: [{ day: 5, start: "09:00", end: "18:00" }],
      unavailableDates: [],
    });
    await repo.saveWorkerAvailability({
      workerId: b.id,
      weekly: [{ day: 5, start: "09:00", end: "18:00" }],
      unavailableDates: ["2026-12-11"],
    });
    const job = await marketplace.publishJob(publishInput(requester.id));

    clock.set(new Date(NOW.getTime() + MANUAL_DEADLINE_MS));
    await marketplace.advanceToNow();

    const rows = await assignmentsFor(repo, job.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ workerId: a.id, status: "grabbed" });
    expect(rows[0]?.autoGrabbedAt).toBeDefined();
    expect((await marketplace.getJob(job.id))?.status).toBe("grabbed");
  });

  it("listWorkerAvailabilities 每轮只调一次，3 条跟随规则时仍是 1 次", async () => {
    const { clock, repo, marketplace } = await setup();
    const requester = await repo.createUser({ phone: "+64210000001", role: "requester" });
    const workers = [
      await workerWithProfile(repo, "+64210000002"),
      await workerWithProfile(repo, "+64210000003"),
      await workerWithProfile(repo, "+64210000004"),
    ];
    for (const worker of workers) {
      await giveCompletedJobs(repo, worker.id, requester.id, 10, 5);
      await repo.saveAutoGrabRule(availabilityRuleFor(worker.id));
      await repo.saveWorkerAvailability({
        workerId: worker.id,
        weekly: [{ day: 5, start: "09:00", end: "18:00" }],
        unavailableDates: [],
      });
    }
    const job = await marketplace.publishJob(publishInput(requester.id));

    const spy = vi.spyOn(repo, "listWorkerAvailabilities");
    clock.set(new Date(NOW.getTime() + MANUAL_DEADLINE_MS));
    await marketplace.advanceToNow();

    expect(spy).toHaveBeenCalledTimes(1);
    // 三人时段都覆盖 Job：照常成交一张（一轮流程不被批量读改变）。
    const rows = await assignmentsFor(repo, job.id);
    expect(rows).toHaveLength(1);
    expect(workers.map((w) => w.id)).toContain(rows[0]?.workerId);
    spy.mockRestore();
  });
});

describe("autoGrabRule 窄读（#3619）", () => {
  it("候选恰好调一次 listOpenJobs、不再调 listJobs；非 open 单不进候选，成交结果、顺序、通知与没有这批单时逐项相同", async () => {
    // 两套 repo 逐项比对：baseline 不加干扰单，narrow 加一批非 open 单
    // （grabbed / cancelled / expired / pendingPayment / paymentFailed 各
    // 一张）。规则单独构造、repo 用 countingProxy 包给规则——setup 共用
    // 的 repo 上其他内置到期规则仍查 listJobs，包上去会误红（#2076 同款）。
    async function runEnv(withInterference: boolean) {
      const clock = new FakeClock(NOW);
      const repo = new InMemoryRepository();
      const notifier = new FakeNotifier();
      const autoNotifier = new FakeNotifier();
      const raw = createMarketplace({
        clock,
        repo,
        payments: new FakePaymentGateway(),
        notifier,
        photos: new InMemoryPhotoStore(),
        sms: new FakeSmsSender(),
        dueRules: [],
      });
      const marketplace = withInstantPayment(raw);
      const requester = await repo.createUser({
        phone: "+64210000001",
        role: "requester",
      });
      const worker = await workerWithProfile(repo, "+64210000002");
      await giveCompletedJobs(repo, worker.id, requester.id, 10, 5);
      // 间隔清零、上限放宽：两张 due Job 同一轮都成交（照 #2077 用例）。
      await repo.saveAutoGrabConfig({
        ...DEFAULT_AUTO_GRAB_CONFIG,
        minIntervalMinutes: 0,
        dailyCap: 10,
      });
      await repo.saveAutoGrabRule({
        ...ruleFor(worker.id),
        minIntervalMinutes: 0,
        dailyCap: 10,
      });
      const first = await marketplace.publishJob(publishInput(requester.id));
      // 隔一分钟发布：due 按阶段开始时刻升序处理，顺序可断言。
      clock.advance(MINUTE_MS);
      const second = await marketplace.publishJob({
        ...publishInput(requester.id),
        title: "Move a sofa",
        timeWindow: {
          start: new Date(START.getTime() + 24 * 3600_000),
          end: new Date(END.getTime() + 24 * 3600_000),
        },
      });
      const interferenceSpecs: Array<{ title: string; status: JobStatus }> = [];
      if (withInterference) {
        for (const status of [
          "grabbed",
          "cancelled",
          "expired",
          "pendingPayment",
          "paymentFailed",
        ] as const) {
          const title = `discarded ${status}`;
          interferenceSpecs.push({ title, status });
          await repo.saveJob({ ...historyJob(requester.id, title, NOW), status });
        }
      }
      const counting = countingProxy(repo);
      const rule = autoGrabRule({
        repo: counting.proxy,
        notifier: autoNotifier,
        settle: () => marketplace,
        // random 只在候选比较全相同时起作用：固定序列让两套环境严格一致。
        random: () => 0,
      });
      counting.reset();
      clock.set(new Date(NOW.getTime() + MANUAL_DEADLINE_MS + MINUTE_MS));
      await rule(clock.now());
      // id 是每套环境各自的随机 UUID：比对前按手机号 / 标题归一到稳定键
      //（requester 收 jobGrabbed、worker 收 autoGrabbed，两边都要归一）。
      const phoneByUserId = new Map([
        [worker.id, worker.phone],
        [requester.id, requester.phone],
      ]);
      const titleByJobId = new Map([
        [first.id, first.title],
        [second.id, second.title],
      ]);
      const assignmentRows = async (jobId: string) =>
        (await assignmentsFor(repo, jobId)).map((assignment) => ({
          worker: phoneByUserId.get(assignment.workerId) ?? assignment.workerId,
          status: assignment.status,
        }));
      const allJobs = await repo.listJobs();
      // 干扰单没被成交：状态原样（非 open）、没有 Assignment。
      let interferenceClean = true;
      for (const spec of interferenceSpecs) {
        const job = allJobs.find((candidate) => candidate.title === spec.title);
        if (job === undefined || job.status !== spec.status) {
          interferenceClean = false;
        } else if ((await assignmentsFor(repo, job.id)).length !== 0) {
          interferenceClean = false;
        }
      }
      return {
        calls: counting.calls,
        firstRows: await assignmentRows(first.id),
        secondRows: await assignmentRows(second.id),
        autoNotifications: autoNotifier.items.map((n) => ({
          userId: phoneByUserId.get(n.userId) ?? n.userId,
          jobTitle:
            n.event.kind === "autoGrabbed"
              ? titleByJobId.get(n.event.jobId)
              : n.event.kind,
        })),
        marketplaceNotifications: notifier.items.map((n) => ({
          userId: phoneByUserId.get(n.userId) ?? n.userId,
          jobTitle:
            n.event.kind === "jobGrabbed"
              ? titleByJobId.get(n.event.jobId)
              : n.event.kind,
        })),
        interferenceClean,
      };
    }
    const baseline = await runEnv(false);
    const narrow = await runEnv(true);
    // 窄读恰好一次、全表读没有发生：没调过的方法在 calls 里没有键。
    expect(narrow.calls.listOpenJobs).toBe(1);
    expect(narrow.calls.listJobs).toBeUndefined();
    // 两套环境逐项相同：两张 due Job 同轮各成交一张（先发布的先成交）、
    // Requester 收到 jobGrabbed、Worker 收到 autoGrabbed。
    expect(baseline.firstRows).toEqual([
      { worker: "+64210000002", status: "grabbed" },
    ]);
    expect(baseline.secondRows).toEqual([
      { worker: "+64210000002", status: "grabbed" },
    ]);
    expect(narrow.firstRows).toEqual(baseline.firstRows);
    expect(narrow.secondRows).toEqual(baseline.secondRows);
    expect(narrow.autoNotifications).toEqual(baseline.autoNotifications);
    expect(narrow.marketplaceNotifications).toEqual(
      baseline.marketplaceNotifications,
    );
    expect(baseline.autoNotifications.length).toBeGreaterThan(0);
    // 干扰单没被读到：状态与 Assignment 原样。
    expect(narrow.interferenceClean).toBe(true);
  });
});
