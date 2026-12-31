// openPhasePushRule 的到期行为（#652 拆 2/3、#1230；NOTIFY 回调 #1231）：
// advanceToNow 每一轮把「open 且已推过（newJobPushedAt 有值，首轮归
// newJobPushRule）」的 Job 里刚跨过开放阶段边界的挑出来，经 pushNewJob
// 的 newlyOpenSince 只补推「新获得资格」的匹配 Worker：边界前一刻就有
// 资格的人不补推（含首轮因免打扰被跳过的，#16），免打扰与每日上限在
// pushNewJob 里照常生效（#650）。规则经 createMarketplace 的 dueRules
// 注入（排 newJobPushRule 之后），FakeClock 推进后调 advanceToNow 验证；
// 搭法照 new-job-push-rule.test.ts（Worker 资料照它的 baseProfile：
// Mount Eden → Ōtāhuhu 约 10.51 km）。
import { describe, expect, it, vi } from "vitest";

import {
  FakeClock,
  FakeNotifier,
  FakePaymentGateway,
  FakeSmsSender,
  InMemoryPhotoStore,
  InMemoryRepository,
} from "./fakes";
import { withInstantPayment } from "./fakes/instant-payment";
import {
  openPhasePushRule,
  unpushedOpenPhaseBoundaries,
} from "./open-phase-push-rule";
import type { PublishJobInput } from "./marketplace";
import { createMarketplace } from "./marketplace";
import { jobExpiryRule } from "./job-expiry";
import { newJobPushRule } from "./new-job-push-rule";
import type { NewJob, WorkerProfile } from "./ports";
import { countingProxy } from "../test/counting-proxy";

// NOW 是 Auckland 21:00：免打扰用例据此设 21:00–23:00（NOW 命中、NOW+35
// 分钟仍命中）。Time Window 开始离 NOW 48 小时：发布算出的开放阶段是
// 默认配置的 30 / 10 分钟（压缩只在可用时长不足时发生）。
const NOW = new Date("2026-12-08T08:00:00.000Z");
const START = new Date("2026-12-10T08:00:00.000Z");
const END = new Date("2026-12-10T12:00:00.000Z");
const FAVORITE_UNTIL = new Date(NOW.getTime() + 30 * 60_000);
const PRIORITY_UNTIL = new Date(NOW.getTime() + 40 * 60_000);
const minutes = (base: Date, n: number) => new Date(base.getTime() + n * 60_000);

async function setup(options: {
  /** 短信白名单的谓词（#2471），传给 openPhasePushRule。 */
  smsAllows?: (phone: string) => boolean;
  /** 身份核验门禁的谓词（#2567），传给两条推送规则。 */
  verifiedWorkers?: (
    ids: readonly string[],
    today: string,
  ) => Promise<ReadonlySet<string>>;
  /** 单轮发送上限（#3151），只传给 openPhasePushRule（首轮推送不限额，
   * 免得截断发生在首轮、边界被当成发布时跳过的阶段）。 */
  maxPublishesPerRound?: number;
} = {}) {
  const clock = new FakeClock(NOW);
  const repo = new InMemoryRepository();
  const notifier = new FakeNotifier();
  const payments = new FakePaymentGateway();
  const advanced: string[] = [];
  // 回调默认只记录；要模拟抛错的用例换掉 handleAdvanced（接线在 setup
  // 里固定，测试改委托目标）。
  let handleAdvanced: (jobId: string) => Promise<void> = async (jobId) => {
    advanced.push(jobId);
  };
  const raw = createMarketplace({
    clock,
    repo,
    payments,
    // marketplace 自己的通知渠道与推送规则的渠道分开：notifier 里只会
    // 有 newJobAvailable（推送不走短信包装，短信断言归 new-job-push 的
    // 用例）。
    notifier: new FakeNotifier(),
    photos: new InMemoryPhotoStore(),
    sms: new FakeSmsSender(),
    dueRules: [
      // 过期规则排最前（与 marketplace.server.ts 的接线一致）：同一轮里
      // 到期的单先过期，推送规则看到的是最新状态。过期通知（#3313）本
      // 文件不断言，单独给一个实例，不混进推送渠道的断言里。
      jobExpiryRule({ repo, notifier: new FakeNotifier() }),
      // smsAllows、verifiedWorkers 两条规则都透传（与 marketplace.server.ts
      // 的接线一致）：首轮推送归 newJobPushRule，补推归 openPhasePushRule。
      newJobPushRule({
        repo,
        notifier,
        clock,
        smsAllows: options.smsAllows,
        verifiedWorkers: options.verifiedWorkers,
      }),
      openPhasePushRule({
        repo,
        notifier,
        clock,
        onPhaseAdvanced: (jobId) => handleAdvanced(jobId),
        smsAllows: options.smsAllows,
        verifiedWorkers: options.verifiedWorkers,
        maxPublishesPerRound: options.maxPublishesPerRound,
      }),
    ],
  });
  const marketplace = withInstantPayment(raw);
  return {
    clock,
    repo,
    marketplace,
    notifier,
    advanced,
    failAdvancedFor(jobId: string): void {
      const next = handleAdvanced;
      handleAdvanced = async (id) => {
        if (id === jobId) throw new TypeError("boom");
        await next(id);
      };
    },
  };
}

/** 基准 Profile（照 new-job-push.test.ts）：Mount Eden / Auckland，半径 15，plumbing，ute + trailer + car。 */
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

/** 建一个带资料的 Worker 用户（本文件发布的是 plumbing Job，预置
 * Category 要求 plumber（#717），每个 Worker 都要有有效 plumber 凭证
 * 才过推送的资质过滤；凭证同时是 certified 的 Tier 条件）。 */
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

/** 拔成 certified（默认规则：50 单 4.5 分 + 有效 Credential）。 */
function certifyWorker(repo: InMemoryRepository, workerId: string): void {
  const certifiedStats = {
    completedJobs: 50,
    averageRating: 4.5,
    ratingCount: 100,
  };
  // 推送路径按人读（workerTierStats，tierForWorkerOnce），发布时算阶段
  // 的候选判定走批量（listWorkerTierInputs，#1611）：两处都要看到高
  // Tier，否则发布算出的 Priority 段会被跳过、边界全部消失。
  const originalStats = repo.workerTierStats.bind(repo);
  repo.workerTierStats = async (id) =>
    id === workerId ? certifiedStats : originalStats(id);
  const originalInputs = repo.listWorkerTierInputs.bind(repo);
  repo.listWorkerTierInputs = async () =>
    (await originalInputs()).map((input) =>
      input.userId === workerId ? { ...input, stats: certifiedStats } : input,
    );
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

/** 干扰 / 抛弃用的单：只经仓库直接落库，不走发布与可见性（照
 * auto-grab-rule.test.ts 的 historyJob）。 */
function discardedJob(
  requesterId: string,
  title: string,
  overrides: Partial<NewJob> = {},
): NewJob {
  return {
    requesterId,
    title,
    description: { text: title, lang: "en" },
    price: 10_000,
    timeWindow: { start: START, end: END },
    status: "open",
    publishedAt: NOW,
    ...overrides,
  };
}

/** 记录 claimJobPush 的调用（抢名额 = 写推送记录的前一步），返回收集数组。 */
function claimSpy(repo: InMemoryRepository): string[] {
  const claimedFor: string[] = [];
  const original = repo.claimJobPush.bind(repo);
  repo.claimJobPush = async (input) => {
    claimedFor.push(input.workerId);
    return original(input);
  };
  return claimedFor;
}

/** 收到的 newJobAvailable 的收件人（按到达顺序）。 */
function recipients(notifier: FakeNotifier): string[] {
  return notifier.items.map((item) => item.userId);
}

/** 某张 Job 的 newJobAvailable 收件人（按到达顺序，多张单时按单分开数）。 */
function jobRecipients(notifier: FakeNotifier, jobId: string): string[] {
  return notifier.items
    .filter(
      (item) =>
        item.event.kind === "newJobAvailable" && item.event.jobId === jobId,
    )
    .map((item) => item.userId);
}

describe("openPhasePushRule（advanceToNow 注入 dueRules）", () => {
  it("专属期内首轮只推 Favorite；跨过 favoriteUntil 后 certified 补推、Favorite 不重推、newcomer 仍收不到；跨过 priorityUntil 后 newcomer 补推", async () => {
    const { clock, repo, marketplace, notifier, advanced } = await setup();
    const requester = await repo.createUser({
      phone: "+64210000001",
      role: "requester",
    });
    const favorite = await workerWithProfile(repo, "+64210000002");
    const certified = await workerWithProfile(repo, "+64210000003");
    const newcomer = await workerWithProfile(repo, "+64210000004");
    certifyWorker(repo, certified.id);
    await repo.setRequesterMark(requester.id, favorite.id, "favorite");
    const claimedFor = claimSpy(repo);
    const job = await marketplace.publishJob(publishInput(requester.id));
    // 发布按默认配置算出 30 / 10 分钟两段（后续轮次的边界都是它）。
    const phase = await repo.getJobOpenPhase(job.id);
    expect(phase?.favoriteUntil).toEqual(FAVORITE_UNTIL);
    expect(phase?.priorityUntil).toEqual(PRIORITY_UNTIL);

    // 第一轮（发布时刻）：专属期内只有 Favorite；没有上一轮推进记录，
    // 本规则不处理、不发信号。
    await marketplace.advanceToNow();
    expect(recipients(notifier)).toEqual([favorite.id]);
    expect(claimedFor).toEqual([favorite.id]);
    expect(advanced).toEqual([]);

    // 第二轮（专属期结束后 5 分钟，Priority Window 内）：certified 是
    // 新获得资格的人，补推；Favorite 在边界前一刻就有资格，不重推；
    // newcomer 在 Priority Window 里没资格，仍收不到。
    claimedFor.length = 0;
    clock.set(minutes(FAVORITE_UNTIL, 5));
    await marketplace.advanceToNow();
    expect(recipients(notifier)).toEqual([favorite.id, certified.id]);
    expect(claimedFor).toEqual([certified.id]);
    expect(advanced).toEqual([job.id]);

    // 第三轮（公开后 5 分钟）：newcomer 是新获得资格的人；前两位在
    // 边界（priorityUntil）前一刻都已有资格，不再收。
    claimedFor.length = 0;
    clock.set(minutes(PRIORITY_UNTIL, 5));
    await marketplace.advanceToNow();
    expect(recipients(notifier)).toEqual([
      favorite.id,
      certified.id,
      newcomer.id,
    ]);
    expect(claimedFor).toEqual([newcomer.id]);
    expect(advanced).toEqual([job.id, job.id]);
    // 阶段推进只补推，不动首轮的推送标记。
    expect((await marketplace.getJob(job.id))?.newJobPushedAt).toEqual(NOW);
  });

  it("短信白名单（#2471）：传了 smsAllows 时，名单外的 Worker 没有推送记录（claimJobPush 不被调用）——首轮的 Favorite 被跳过，补推轮里名单内的照常补推", async () => {
    const insidePhone = "+64210000003";
    const { clock, repo, marketplace, notifier } = await setup({
      smsAllows: (phone) => phone === insidePhone,
    });
    const requester = await repo.createUser({
      phone: "+64210000001",
      role: "requester",
    });
    // outside 是 Favorite（专属期有资格）、inside 是 certified
    //（Priority Window 才新获得资格）：首轮挡住名单外的 Favorite，
    // 补推轮挡不住名单内的 certified。
    const outside = await workerWithProfile(repo, "+64210000002");
    const inside = await workerWithProfile(repo, insidePhone);
    certifyWorker(repo, inside.id);
    // outsideCertified 与 inside 同为 certified、同在 Priority Window 才
    // 新获得资格，只是不在名单里：补推轮只有 openPhasePushRule 透传的
    // smsAllows 能挡住他（守住这条透传，#2471）。
    const outsideCertified = await workerWithProfile(repo, "+64210000004");
    certifyWorker(repo, outsideCertified.id);
    await repo.setRequesterMark(requester.id, outside.id, "favorite");
    const claimedFor = claimSpy(repo);
    const job = await marketplace.publishJob(publishInput(requester.id));
    expect(await repo.getJobOpenPhase(job.id)).toEqual({
      favoriteUntil: FAVORITE_UNTIL,
      priorityUntil: PRIORITY_UNTIL,
    });

    // 第一轮（发布时刻，专属期）：名单外的 Favorite 整条跳过——不抢
    // 名额、不写推送记录、不发通知；inside 没资格，本来就不推。
    await marketplace.advanceToNow();
    expect(recipients(notifier)).toEqual([]);
    expect(claimedFor).toEqual([]);

    // 第二轮（Priority Window 内）：inside 与 outsideCertified 同时新获得
    // 资格，名单内的照常补推，名单外的没有推送记录。
    clock.set(minutes(FAVORITE_UNTIL, 5));
    await marketplace.advanceToNow();
    expect(recipients(notifier)).toEqual([inside.id]);
    expect(claimedFor).toEqual([inside.id]);
    expect(claimedFor).not.toContain(outsideCertified.id);
  });

  it("身份核验门禁（#2567）：传了 verifiedWorkers 时，未核验的没有推送记录（claimJobPush 不被调用）——首轮的 Favorite 被跳过，补推轮里已核验的照常补推", async () => {
    // 谓词按这个集合判定，Worker 建好后把已核验的 id 放进去。
    const verifiedIds = new Set<string>();
    const { clock, repo, marketplace, notifier } = await setup({
      verifiedWorkers: async (ids) =>
        new Set([...ids].filter((id) => verifiedIds.has(id))),
    });
    const requester = await repo.createUser({
      phone: "+64210000001",
      role: "requester",
    });
    // unverified 是 Favorite（专属期有资格）、verified 是 certified
    //（Priority Window 才新获得资格）：首轮挡住未核验的 Favorite，
    // 补推轮放行已核验的 certified。
    const unverified = await workerWithProfile(repo, "+64210000002");
    const verified = await workerWithProfile(repo, "+64210000003");
    certifyWorker(repo, verified.id);
    verifiedIds.add(verified.id);
    await repo.setRequesterMark(requester.id, unverified.id, "favorite");
    const claimedFor = claimSpy(repo);
    const job = await marketplace.publishJob(publishInput(requester.id));

    // 第一轮（发布时刻，专属期）：未核验的 Favorite 整条跳过——不抢
    // 名额、不写推送记录、不发通知；verified 没资格，本来就不推。
    await marketplace.advanceToNow();
    expect(recipients(notifier)).toEqual([]);
    expect(claimedFor).toEqual([]);

    // 第二轮（Priority Window 内）：verified 新获得资格且已核验，照常
    // 补推；未核验的 Favorite 即使到了开放阶段也不补推。
    clock.set(minutes(FAVORITE_UNTIL, 5));
    await marketplace.advanceToNow();
    expect(recipients(notifier)).toEqual([verified.id]);
    expect(claimedFor).toEqual([verified.id]);
    expect(claimedFor).not.toContain(unverified.id);
  });

  it("一次拨过两个边界：新获得资格的每人只收到一条（b0 取最早的边界，差集按它前一刻判定）", async () => {
    const { clock, repo, marketplace, notifier, advanced } = await setup();
    const requester = await repo.createUser({
      phone: "+64210000001",
      role: "requester",
    });
    const favorite = await workerWithProfile(repo, "+64210000002");
    const certified = await workerWithProfile(repo, "+64210000003");
    const newcomer = await workerWithProfile(repo, "+64210000004");
    certifyWorker(repo, certified.id);
    await repo.setRequesterMark(requester.id, favorite.id, "favorite");
    const claimedFor = claimSpy(repo);
    const job = await marketplace.publishJob(publishInput(requester.id));

    await marketplace.advanceToNow();
    expect(recipients(notifier)).toEqual([favorite.id]);

    clock.set(minutes(PRIORITY_UNTIL, 5));
    await marketplace.advanceToNow();

    // certified 与 newcomer 都只在 favoriteUntil 这一个边界补推一条；
    // favorite 两个边界前都已有资格，不重收。
    expect(recipients(notifier)).toEqual([
      favorite.id,
      certified.id,
      newcomer.id,
    ]);
    expect(claimedFor.slice(1).sort()).toEqual(
      [certified.id, newcomer.id].sort(),
    );
    expect(advanced).toEqual([job.id]);
  });

  it("首轮因免打扰被跳过的 Favorite，进入下一阶段后不补推（#16 跳过的推送不补发）", async () => {
    const { clock, repo, marketplace, notifier } = await setup();
    const requester = await repo.createUser({
      phone: "+64210000001",
      role: "requester",
    });
    // 免打扰 21:00–22:00：首轮（21:00）命中，第二轮（22:05）已醒——
    // 第二轮只能靠差集挡住 Favorite，不是免打扰碰巧挡下。
    const favorite = await workerWithProfile(repo, "+64210000002", {
      quietStart: "21:00",
      quietEnd: "22:00",
    });
    const certified = await workerWithProfile(repo, "+64210000003");
    certifyWorker(repo, certified.id);
    await repo.setRequesterMark(requester.id, favorite.id, "favorite");
    const claimedFor = claimSpy(repo);
    const job = await marketplace.publishJob(publishInput(requester.id));

    await marketplace.advanceToNow();
    // 首轮免打扰：Favorite 被跳过，连推送名额都不抢。
    expect(recipients(notifier)).toEqual([]);
    expect(claimedFor).toEqual([]);

    clock.set(minutes(NOW, 65));
    await marketplace.advanceToNow();

    // 22:05 已公开、Favorite 已醒且有资格，但边界前一刻就有资格——
    // 不是新获得资格的人，不补推；certified 是新受众，补推。
    expect(recipients(notifier)).toEqual([certified.id]);
    expect(claimedFor).toEqual([certified.id]);
    expect(
      notifier.items.filter((item) => item.userId === favorite.id),
    ).toHaveLength(0);
    expect(job.id).toBeTruthy();
  });

  it("新获得资格的人处在免打扰时段内不推、不抢推送名额；每日上限 0 时不推（#650 照常生效）", async () => {
    const { clock, repo, marketplace, notifier } = await setup();
    const requester = await repo.createUser({
      phone: "+64210000001",
      role: "requester",
    });
    const favorite = await workerWithProfile(repo, "+64210000002");
    const control = await workerWithProfile(repo, "+64210000003");
    // 免打扰 21:00–23:00：第二轮（21:35）命中。
    const quiet = await workerWithProfile(repo, "+64210000004", {
      quietStart: "21:00",
      quietEnd: "23:00",
    });
    const limitZero = await workerWithProfile(repo, "+64210000005", {
      dailySmsLimit: 0,
    });
    certifyWorker(repo, control.id);
    certifyWorker(repo, quiet.id);
    certifyWorker(repo, limitZero.id);
    await repo.setRequesterMark(requester.id, favorite.id, "favorite");
    const claimedFor = claimSpy(repo);
    const job = await marketplace.publishJob(publishInput(requester.id));

    await marketplace.advanceToNow();
    expect(recipients(notifier)).toEqual([favorite.id]);
    claimedFor.length = 0;

    // 第二轮（21:35，Priority Window）：三个 certified 都是新获得资格
    // 的人——control 照推；quiet 命中免打扰、连名额都不抢；limitZero
    // 抢名额被当日上限挡下（有尝试、没记录、没短信）。
    clock.set(minutes(FAVORITE_UNTIL, 5));
    await marketplace.advanceToNow();
    expect(recipients(notifier)).toEqual([favorite.id, control.id]);
    expect(claimedFor.sort()).toEqual([control.id, limitZero.id].sort());
    expect(
      notifier.items.filter(
        (item) => item.userId === quiet.id || item.userId === limitZero.id,
      ),
    ).toHaveLength(0);
    expect(job.id).toBeTruthy();
  });

  it("同一时刻重复推进不重复推、不重复发信号", async () => {
    const { clock, repo, marketplace, notifier, advanced } = await setup();
    const requester = await repo.createUser({
      phone: "+64210000001",
      role: "requester",
    });
    const favorite = await workerWithProfile(repo, "+64210000002");
    const certified = await workerWithProfile(repo, "+64210000003");
    certifyWorker(repo, certified.id);
    await repo.setRequesterMark(requester.id, favorite.id, "favorite");
    const claimedFor = claimSpy(repo);
    const job = await marketplace.publishJob(publishInput(requester.id));

    await marketplace.advanceToNow();
    clock.set(FAVORITE_UNTIL);
    await marketplace.advanceToNow();
    expect(recipients(notifier)).toEqual([favorite.id, certified.id]);
    expect(advanced).toEqual([job.id]);

    // 时钟没动的第二轮 advanceToNow 幂等返回：不重跑规则。
    await marketplace.advanceToNow();
    expect(recipients(notifier)).toEqual([favorite.id, certified.id]);
    expect(claimedFor).toEqual([favorite.id, certified.id]);
    expect(advanced).toEqual([job.id]);
  });

  it("#745 加价把 favoriteUntil 覆盖成改价时刻：也被当成边界，按差集只推新获得资格的人，不多发", async () => {
    const { clock, repo, marketplace, notifier, advanced } = await setup();
    const requester = await repo.createUser({
      phone: "+64210000001",
      role: "requester",
    });
    const favorite = await workerWithProfile(repo, "+64210000002");
    const certified = await workerWithProfile(repo, "+64210000003");
    const newcomer = await workerWithProfile(repo, "+64210000004");
    certifyWorker(repo, certified.id);
    await repo.setRequesterMark(requester.id, favorite.id, "favorite");
    const claimedFor = claimSpy(repo);
    const job = await marketplace.publishJob(publishInput(requester.id));

    await marketplace.advanceToNow();
    expect(recipients(notifier)).toEqual([favorite.id]);

    // 模拟 reopenPriorityWindowForReprice 在改价时刻（NOW+10）写入的
    // 形状：favoriteUntil = 改价时刻、Priority 顺接 10 分钟。改价不清
    // 推送标记，newJobPushedAt 还是首轮的 NOW。
    await repo.saveJobOpenPhase(job.id, {
      favoriteUntil: minutes(NOW, 10),
      priorityUntil: minutes(NOW, 20),
    });

    claimedFor.length = 0;
    clock.set(minutes(NOW, 15));
    await marketplace.advanceToNow();

    // 覆盖后的 favoriteUntil（NOW+10）就是边界：certified 在它前一刻
    // 还没有资格（老专属期）、现在有（重开的 Priority Window），补推
    // 一条；favorite 前一刻就有资格，不重收；newcomer 在 Priority
    // Window 里没资格。首轮已推过的 certified 没有第二条。
    expect(recipients(notifier)).toEqual([favorite.id, certified.id]);
    expect(claimedFor).toEqual([certified.id]);
    expect(advanced).toEqual([job.id]);

    // 公开后 newcomer 补推，同样各只有一条。
    claimedFor.length = 0;
    clock.set(minutes(NOW, 25));
    await marketplace.advanceToNow();
    expect(recipients(notifier)).toEqual([
      favorite.id,
      certified.id,
      newcomer.id,
    ]);
    expect(claimedFor).toEqual([newcomer.id]);
    expect(advanced).toEqual([job.id, job.id]);
  });

  it("没有 Favorite 候选的 Job：favoriteUntil 等于发布时刻不算边界，公开后 newcomer 补推", async () => {
    const { clock, repo, marketplace, notifier, advanced } = await setup();
    const requester = await repo.createUser({
      phone: "+64210000001",
      role: "requester",
    });
    const certified = await workerWithProfile(repo, "+64210000002");
    const newcomer = await workerWithProfile(repo, "+64210000003");
    certifyWorker(repo, certified.id);
    const claimedFor = claimSpy(repo);
    const job = await marketplace.publishJob(publishInput(requester.id));
    // 专属期被跳过：截止时刻等于发布时刻（#15），Priority 顺接到 NOW+10。
    const phase = await repo.getJobOpenPhase(job.id);
    expect(phase?.favoriteUntil).toEqual(NOW);
    expect(phase?.priorityUntil).toEqual(minutes(NOW, 10));

    // 第一轮推送时刻已在 Priority Window 里：certified 直接收到。
    await marketplace.advanceToNow();
    expect(recipients(notifier)).toEqual([certified.id]);
    expect(advanced).toEqual([]);

    // 第二轮：跳过的 favoriteUntil（= 发布时刻）不晚于 from，落在窗外
    // 不算边界；priorityUntil 在窗内，newcomer 按它补推。
    clock.set(minutes(NOW, 15));
    await marketplace.advanceToNow();
    expect(recipients(notifier)).toEqual([certified.id, newcomer.id]);
    expect(claimedFor).toEqual([certified.id, newcomer.id]);
    expect(advanced).toEqual([job.id]);
  });

  it("回调只对跨过边界的 Job 调一次：没有阶段边界的 Job（提前量不足）不调", async () => {
    const { clock, repo, marketplace, notifier, advanced } = await setup();
    const requester = await repo.createUser({
      phone: "+64210000001",
      role: "requester",
    });
    const favorite = await workerWithProfile(repo, "+64210000002");
    const certified = await workerWithProfile(repo, "+64210000003");
    const newcomer = await workerWithProfile(repo, "+64210000004");
    certifyWorker(repo, certified.id);
    await repo.setRequesterMark(requester.id, favorite.id, "favorite");
    const claimedFor = claimSpy(repo);
    const phased = await marketplace.publishJob(publishInput(requester.id));
    // 提前量不足 1 小时的 Job：两段都被跳过（截止时刻 = 发布时刻），
    // 直接公开，永远没有边界。
    const flat = await marketplace.publishJob({
      ...publishInput(requester.id),
      timeWindow: {
        start: minutes(NOW, 30),
        end: minutes(NOW, 90),
      },
    });
    expect((await repo.getJobOpenPhase(flat.id))?.favoriteUntil).toEqual(NOW);

    await marketplace.advanceToNow();
    expect(advanced).toEqual([]);

    clock.set(minutes(FAVORITE_UNTIL, 5));
    await marketplace.advanceToNow();

    // 只有 phased 跨过边界；flat 没有边界，不推也不发信号（第一轮已把
    // 三个 Worker 都推过，claimJobPush 再兜一层去重）。第一轮收到的是
    // phased 的 Favorite + flat 的三个匹配 Worker（按资料创建顺序），
    // 第二轮只有 phased 的 certified 补推。
    expect(advanced).toEqual([phased.id]);
    expect(claimedFor.slice(4).sort()).toEqual([certified.id]);
    expect(recipients(notifier).slice(0, 4).sort()).toEqual(
      [favorite.id, favorite.id, certified.id, newcomer.id].sort(),
    );
    expect(recipients(notifier).slice(4)).toEqual([certified.id]);
  });

  it("回调抛错只记 job id 和错误类型，不影响同一轮其他 Job 的推送与信号", async () => {
    const { clock, repo, marketplace, notifier, advanced, failAdvancedFor } =
      await setup();
    const requester = await repo.createUser({
      phone: "+64210000001",
      role: "requester",
    });
    const favorite = await workerWithProfile(repo, "+64210000002");
    const certified = await workerWithProfile(repo, "+64210000003");
    certifyWorker(repo, certified.id);
    await repo.setRequesterMark(requester.id, favorite.id, "favorite");
    const first = await marketplace.publishJob(publishInput(requester.id));
    const second = await marketplace.publishJob(publishInput(requester.id));
    failAdvancedFor(first.id);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    await marketplace.advanceToNow();
    clock.set(minutes(FAVORITE_UNTIL, 5));
    await marketplace.advanceToNow();

    // 两张 Job 都跨过边界：第一张推送完成后回调抛错（推送已落地），
    // 第二张照常补推、照常发信号。
    expect(
      notifier.items.flatMap((item) =>
        item.event.kind === "newJobAvailable" ? [item.event.jobId] : [],
      ),
    ).toEqual([first.id, second.id, first.id, second.id]);
    expect(advanced).toEqual([second.id]);
    expect(error).toHaveBeenCalledTimes(1);
    expect(error).toHaveBeenCalledWith(
      `open phase push failed for job ${first.id}: TypeError`,
    );
    expect(error.mock.calls.flat().join(" ")).not.toContain("boom");
    error.mockRestore();
  });

  it("额度截断下轮续推、推完写标记（SYS-016 同款，#3151）：截断轮不写 favorite_pushed_at、不发信号；推完那轮写标记并发一次信号；之后不再重推（claimJobPush 去重）", async () => {
    const { clock, repo, marketplace, notifier, advanced } = await setup({
      maxPublishesPerRound: 5,
    });
    const requester = await repo.createUser({
      phone: "+64210000001",
      role: "requester",
    });
    const favorite = await workerWithProfile(repo, "+64210000002");
    const certifiedIds: string[] = [];
    for (let i = 3; i <= 14; i += 1) {
      certifiedIds.push(
        (
          await workerWithProfile(
            repo,
            `+64210000${String(i).padStart(4, "0")}`,
          )
        ).id,
      );
    }
    for (const id of certifiedIds) certifyWorker(repo, id);
    await repo.setRequesterMark(requester.id, favorite.id, "favorite");
    const job = await marketplace.publishJob(publishInput(requester.id));

    // 第一轮（发布时刻，专属期）：首轮推送只推 Favorite，额度归首轮规则。
    await marketplace.advanceToNow();
    expect(recipients(notifier)).toEqual([favorite.id]);

    // 第二轮（跨过 favoriteUntil）：12 个 certified 新获得资格，每轮额度
    // 5 只推 5 个——不写标记、不发信号，剩下的下一轮续推。
    clock.set(minutes(FAVORITE_UNTIL, 1));
    await marketplace.advanceToNow();
    expect(recipients(notifier)).toHaveLength(6);
    expect(advanced).toEqual([]);
    expect((await repo.getJobOpenPhase(job.id))?.favoritePushedAt).toBeUndefined();

    clock.set(minutes(FAVORITE_UNTIL, 2));
    await marketplace.advanceToNow();
    expect(recipients(notifier)).toHaveLength(11);
    expect(advanced).toEqual([]);
    expect((await repo.getJobOpenPhase(job.id))?.favoritePushedAt).toBeUndefined();

    // 第三轮：剩下 2 个推完（份额没用完）→ 写 favorite_pushed_at、
    // 发一次信号；priorityUntil 还没到，priority_pushed_at 不写。
    clock.set(minutes(FAVORITE_UNTIL, 3));
    await marketplace.advanceToNow();
    expect(recipients(notifier)).toHaveLength(13);
    expect(advanced).toEqual([job.id]);
    const phase = await repo.getJobOpenPhase(job.id);
    expect(phase?.favoritePushedAt).toEqual(minutes(FAVORITE_UNTIL, 3));
    expect(phase).not.toHaveProperty("priorityPushedAt");

    // 第四轮（跨过 priorityUntil）：favorite 和 certified 在边界前一刻都
    // 有资格，公开阶段没有新受众——发 0 条、写 priority_pushed_at、再发
    // 一次信号（推完那轮才调回调，中间轮次不发 NOTIFY）。
    clock.set(minutes(PRIORITY_UNTIL, 1));
    await marketplace.advanceToNow();
    expect(recipients(notifier)).toHaveLength(13);
    expect(advanced).toEqual([job.id, job.id]);
    expect(
      (await repo.getJobOpenPhase(job.id))?.priorityPushedAt,
    ).toEqual(minutes(PRIORITY_UNTIL, 1));

    // 第五轮：两个标记都写了，不再推、不再发信号。
    clock.set(minutes(PRIORITY_UNTIL, 2));
    await marketplace.advanceToNow();
    expect(recipients(notifier)).toHaveLength(13);
    expect(advanced).toEqual([job.id, job.id]);

    // 不重不漏：每个 Worker 恰好 1 条——certified 跨三轮续推每人一条，
    // favorite 只有首轮那条。
    const received = recipients(notifier);
    expect(new Set(received).size).toBe(13);
    expect([...received].sort()).toEqual(
      [...certifiedIds, favorite.id].sort(),
    );
  });

  it("每轮额度在待推 Job 之间均分（#3151，同 #3150）：两张单各 12 个新获得资格的 Worker、额度 20——一轮后各推 10 条、都不写标记；下一轮各推完剩下 2 个并写标记、各发一次信号", async () => {
    const { clock, repo, marketplace, notifier, advanced } = await setup({
      maxPublishesPerRound: 20,
    });
    const requesterA = await repo.createUser({
      phone: "+64210000001",
      role: "requester",
    });
    const requesterB = await repo.createUser({
      phone: "+64210000002",
      role: "requester",
    });
    const favoriteA = await workerWithProfile(repo, "+64210000003");
    const favoriteB = await workerWithProfile(repo, "+64210000004");
    const certifiedIds: string[] = [];
    for (let i = 5; i <= 16; i += 1) {
      certifiedIds.push(
        (
          await workerWithProfile(
            repo,
            `+64210000${String(i).padStart(4, "0")}`,
          )
        ).id,
      );
    }
    for (const id of certifiedIds) certifyWorker(repo, id);
    await repo.setRequesterMark(requesterA.id, favoriteA.id, "favorite");
    await repo.setRequesterMark(requesterB.id, favoriteB.id, "favorite");
    const jobA = await marketplace.publishJob(publishInput(requesterA.id));
    const jobB = await marketplace.publishJob(publishInput(requesterB.id));

    // 第一轮（发布时刻）：首轮推送各推各的 Favorite，额度归首轮规则。
    await marketplace.advanceToNow();
    expect(jobRecipients(notifier, jobA.id)).toEqual([favoriteA.id]);
    expect(jobRecipients(notifier, jobB.id)).toEqual([favoriteB.id]);

    // 第二轮（两张单同时跨过 favoriteUntil）：额度 20 ÷ 2 张单各分 10——
    // 都只推 10 个，都没推完、不写标记、不发信号。
    clock.set(minutes(FAVORITE_UNTIL, 1));
    await marketplace.advanceToNow();
    expect(jobRecipients(notifier, jobA.id)).toHaveLength(11);
    expect(jobRecipients(notifier, jobB.id)).toHaveLength(11);
    expect(advanced).toEqual([]);
    expect(
      (await repo.getJobOpenPhase(jobA.id))?.favoritePushedAt,
    ).toBeUndefined();
    expect(
      (await repo.getJobOpenPhase(jobB.id))?.favoritePushedAt,
    ).toBeUndefined();

    // 第三轮：A 推完剩下的 2 个（份额没用完）→ 写标记、发信号；B 分到
    // 剩余额度、同样推完写标记、发信号。
    clock.set(minutes(FAVORITE_UNTIL, 2));
    await marketplace.advanceToNow();
    expect(jobRecipients(notifier, jobA.id)).toHaveLength(13);
    expect(jobRecipients(notifier, jobB.id)).toHaveLength(13);
    expect(advanced).toEqual([jobA.id, jobB.id]);
    expect(
      (await repo.getJobOpenPhase(jobA.id))?.favoritePushedAt,
    ).toEqual(minutes(FAVORITE_UNTIL, 2));
    expect(
      (await repo.getJobOpenPhase(jobB.id))?.favoritePushedAt,
    ).toEqual(minutes(FAVORITE_UNTIL, 2));

    // 第四轮：标记都写了，不再推、不再发信号。
    clock.set(minutes(FAVORITE_UNTIL, 3));
    await marketplace.advanceToNow();
    expect(jobRecipients(notifier, jobA.id)).toHaveLength(13);
    expect(jobRecipients(notifier, jobB.id)).toHaveLength(13);
    expect(advanced).toEqual([jobA.id, jobB.id]);

    // 不重不漏：每个 certified 在每张单上恰好 1 条。
    for (const jobId of [jobA.id, jobB.id]) {
      const received = jobRecipients(notifier, jobId);
      expect(new Set(received).size).toBe(13);
      expect([...received].sort()).toEqual(
        [...certifiedIds, jobId === jobA.id ? favoriteA.id : favoriteB.id].sort(),
      );
    }
  });

  it("Job 被抢、取消、过期后不再续推（#3151）：额度截断停在半路的单，下一轮不再是 open 就直接跳过——剩下的人不推、标记不写、信号不发", async () => {
    const { clock, repo, marketplace, notifier, advanced } = await setup({
      maxPublishesPerRound: 3,
    });
    const requesters: { id: string }[] = [];
    for (const phone of ["+64210000001", "+64210000002", "+64210000003"]) {
      requesters.push(
        await repo.createUser({ phone, role: "requester" }),
      );
    }
    // 每张单一个 Favorite（保住 favoriteUntil 是真边界），两个 certified
    // 是跨过边界后各单共同的「新获得资格」受众。
    const favoriteA = await workerWithProfile(repo, "+64210000004");
    const favoriteB = await workerWithProfile(repo, "+64210000005");
    const favoriteC = await workerWithProfile(repo, "+64210000006");
    const certified1 = await workerWithProfile(repo, "+64210000007");
    const certified2 = await workerWithProfile(repo, "+64210000008");
    certifyWorker(repo, certified1.id);
    certifyWorker(repo, certified2.id);
    await repo.setRequesterMark(requesters[0].id, favoriteA.id, "favorite");
    await repo.setRequesterMark(requesters[1].id, favoriteB.id, "favorite");
    await repo.setRequesterMark(requesters[2].id, favoriteC.id, "favorite");
    const jobA = await marketplace.publishJob(publishInput(requesters[0].id));
    const jobB = await marketplace.publishJob(publishInput(requesters[1].id));
    const jobC = await marketplace.publishJob(publishInput(requesters[2].id));

    await marketplace.advanceToNow();
    // 第一轮只推各单的 Favorite（首轮归 newJobPushRule），certified 还
    // 没有收到任何推送。
    expect(jobRecipients(notifier, jobA.id)).toEqual([favoriteA.id]);
    expect(jobRecipients(notifier, jobB.id)).toEqual([favoriteB.id]);
    expect(jobRecipients(notifier, jobC.id)).toEqual([favoriteC.id]);

    // 第二轮（同时跨过 favoriteUntil）：额度 3 ÷ 3 张单，每张份额 1、
    // 各只推 1 个 certified（C1），全部截断：不写标记、不发信号。
    clock.set(minutes(FAVORITE_UNTIL, 1));
    await marketplace.advanceToNow();
    expect(
      jobRecipients(notifier, jobA.id).filter((id) => id === certified1.id),
    ).toHaveLength(1);
    expect(
      jobRecipients(notifier, jobB.id).filter((id) => id === certified1.id),
    ).toHaveLength(1);
    expect(
      jobRecipients(notifier, jobC.id).filter((id) => id === certified1.id),
    ).toHaveLength(1);
    expect(advanced).toEqual([]);

    // A 被 certified1 抢走、B 被 Requester 取消：都不再是 open。
    await marketplace.grab(certified1.id, jobA.id);
    await marketplace.cancelJob(requesters[1].id, jobB.id);
    expect((await marketplace.getJob(jobA.id))?.status).toBe("grabbed");
    expect((await marketplace.getJob(jobB.id))?.status).toBe("cancelled");

    // 下一轮只剩 C 待推：A、B 不续推（certified2 一条没收到、标记不写），
    // C 推完剩下的 certified2、写标记、发一次信号。
    clock.set(minutes(FAVORITE_UNTIL, 2));
    await marketplace.advanceToNow();
    expect(jobRecipients(notifier, jobA.id)).not.toContain(certified2.id);
    expect(jobRecipients(notifier, jobB.id)).not.toContain(certified2.id);
    expect(jobRecipients(notifier, jobC.id)).toContain(certified2.id);
    expect(advanced).toEqual([jobC.id]);
    expect(
      (await repo.getJobOpenPhase(jobA.id))?.favoritePushedAt,
    ).toBeUndefined();
    expect(
      (await repo.getJobOpenPhase(jobB.id))?.favoritePushedAt,
    ).toBeUndefined();
    expect(
      (await repo.getJobOpenPhase(jobC.id))?.favoritePushedAt,
    ).toEqual(minutes(FAVORITE_UNTIL, 2));

    // C 到 Time Window 开始仍没人 Grab → 过期：下一轮推送规则直接跳过
    // 它，不再推、不写 priority 标记、不发信号。
    clock.set(minutes(START, 1));
    await marketplace.advanceToNow();
    expect((await marketplace.getJob(jobC.id))?.status).toBe("expired");
    expect(advanced).toEqual([jobC.id]);
    expect(
      (await repo.getJobOpenPhase(jobC.id))?.priorityPushedAt,
    ).toBeUndefined();
    // 三个标记外的收件没有变化：certified2 只在 C 上收到过 1 条。
    expect(
      jobRecipients(notifier, jobC.id).filter((id) => id === certified2.id),
    ).toHaveLength(1);
    expect(jobRecipients(notifier, jobA.id)).not.toContain(certified2.id);
    expect(jobRecipients(notifier, jobB.id)).not.toContain(certified2.id);
  });

  it("一次跨过两个边界（#3151）：一批推完时两个 pushed_at 一起写上、只发一次信号；每阶段新受众并成一批、每人一条", async () => {
    const { clock, repo, marketplace, notifier, advanced } = await setup();
    const requester = await repo.createUser({
      phone: "+64210000001",
      role: "requester",
    });
    const favorite = await workerWithProfile(repo, "+64210000002");
    const certified1 = await workerWithProfile(repo, "+64210000003");
    const certified2 = await workerWithProfile(repo, "+64210000004");
    const newcomer = await workerWithProfile(repo, "+64210000005");
    certifyWorker(repo, certified1.id);
    certifyWorker(repo, certified2.id);
    await repo.setRequesterMark(requester.id, favorite.id, "favorite");
    const job = await marketplace.publishJob(publishInput(requester.id));

    await marketplace.advanceToNow();
    expect(recipients(notifier)).toEqual([favorite.id]);

    // 一次拨到公开之后：b0 = favoriteUntil，两阶段的新受众（2 个
    // certified + 1 个 newcomer）并成一批；额度足够 → 一批推完，两个
    // pushed_at 一起写、只发一次信号。
    clock.set(minutes(PRIORITY_UNTIL, 5));
    await marketplace.advanceToNow();
    expect(recipients(notifier)).toHaveLength(4);
    expect(advanced).toEqual([job.id]);
    const phase = await repo.getJobOpenPhase(job.id);
    expect(phase?.favoritePushedAt).toEqual(minutes(PRIORITY_UNTIL, 5));
    expect(phase?.priorityPushedAt).toEqual(minutes(PRIORITY_UNTIL, 5));

    // 再推一轮：标记都在，不重推、不再发信号，每人仍然只有 1 条。
    clock.set(minutes(PRIORITY_UNTIL, 6));
    await marketplace.advanceToNow();
    expect(recipients(notifier)).toHaveLength(4);
    expect(advanced).toEqual([job.id]);
    expect(new Set(recipients(notifier)).size).toBe(4);
  });

  it("窄读（#3619）：续推候选恰好调一次 listOpenJobs、不再调 listJobs；非 open 单不进候选，补推收件人、信号、阶段标记与没有这批单时逐项相同", async () => {
    // 两套 repo 逐项比对：baseline 不加干扰单，narrow 加一批非 open 单
    // （grabbed / cancelled / expired / pendingPayment / paymentFailed 各
    // 一张）。被测规则单独构造、repo 用 countingProxy 包给规则——setup
    // 共用的 repo 上还挂着 jobExpiryRule 与 newJobPushRule，包上去会把
    // 它们的 listJobs 算进来（#2076 同款问题）。
    async function runEnv(withInterference: boolean) {
      const clock = new FakeClock(NOW);
      const repo = new InMemoryRepository();
      const notifier = new FakeNotifier();
      const advanced: string[] = [];
      const raw = createMarketplace({
        clock,
        repo,
        payments: new FakePaymentGateway(),
        notifier: new FakeNotifier(),
        photos: new InMemoryPhotoStore(),
        sms: new FakeSmsSender(),
        dueRules: [],
      });
      const marketplace = withInstantPayment(raw);
      const requester = await repo.createUser({
        phone: "+64210000001",
        role: "requester",
      });
      const favorite = await workerWithProfile(repo, "+64210000002");
      const certified1 = await workerWithProfile(repo, "+64210000003");
      const certified2 = await workerWithProfile(repo, "+64210000004");
      certifyWorker(repo, certified1.id);
      certifyWorker(repo, certified2.id);
      await repo.setRequesterMark(requester.id, favorite.id, "favorite");
      const job = await marketplace.publishJob(publishInput(requester.id));
      // 首轮推送归 newJobPushRule：只推 Favorite、写 newJobPushedAt。
      await newJobPushRule({ repo, notifier, clock })(NOW);
      expect(jobRecipients(notifier, job.id)).toEqual([favorite.id]);
      const interferenceTitles: string[] = [];
      if (withInterference) {
        for (const status of [
          "grabbed",
          "cancelled",
          "expired",
          "pendingPayment",
          "paymentFailed",
        ] as const) {
          const title = `discarded ${status}`;
          interferenceTitles.push(title);
          await repo.saveJob(
            discardedJob(requester.id, title, { status }),
          );
        }
      }
      const counting = countingProxy(repo);
      const rule = openPhasePushRule({
        repo: counting.proxy,
        notifier,
        clock,
        onPhaseAdvanced: async (jobId) => {
          advanced.push(jobId);
        },
      });
      counting.reset();
      // pushNewJob 里的 shouldPush 按 deps.clock.now() 判免打扰与资格：
      // 时钟要拨到与规则的 now 一致（advanceToNow 的轮次里两者同源）。
      clock.set(minutes(FAVORITE_UNTIL, 1));
      await rule(minutes(FAVORITE_UNTIL, 1));
      const phase = await repo.getJobOpenPhase(job.id);
      const pushedJob = await marketplace.getJob(job.id);
      // id 是每套环境各自的随机 UUID：比对前按手机号 / 标题归一到稳定键。
      const phoneByUserId = new Map([
        [favorite.id, favorite.phone],
        [certified1.id, certified1.phone],
        [certified2.id, certified2.phone],
      ]);
      return {
        calls: counting.calls,
        recipients: jobRecipients(notifier, job.id).map(
          (id) => phoneByUserId.get(id) ?? id,
        ),
        advancedTitles: advanced.map((id) =>
          id === job.id ? job.title : `unknown:${id}`,
        ),
        favoritePushedAt: phase?.favoritePushedAt,
        jobPushedAt: pushedJob?.newJobPushedAt,
        interferenceStillUntouched: (await repo.listJobs())
          .filter((candidate) => interferenceTitles.includes(candidate.title))
          .every(
            (candidate) =>
              candidate.newJobPushedAt === undefined &&
              candidate.status !== "open",
          ),
      };
    }
    const baseline = await runEnv(false);
    const narrow = await runEnv(true);
    // 窄读恰好一次、全表读没有发生：没调过的方法在 calls 里没有键。
    expect(narrow.calls.listOpenJobs).toBe(1);
    expect(narrow.calls.listJobs).toBeUndefined();
    // 阶段批量读的预算不变（照 #2077 的口径顺手锁住）。
    expect(narrow.calls.listJobOpenPhases).toBe(1);
    // 两套环境逐项相同：跨过 favoriteUntil 后两个 certified 都补推
    //（favorite 不重推）、各发一次信号、favoritePushedAt 都写。
    expect(baseline.recipients).toEqual([
      "+64210000002",
      "+64210000003",
      "+64210000004",
    ]);
    expect(narrow.recipients).toEqual(baseline.recipients);
    expect(baseline.advancedTitles).toEqual(["Move a fridge"]);
    expect(narrow.advancedTitles).toEqual(baseline.advancedTitles);
    expect(baseline.favoritePushedAt).toBeDefined();
    expect(narrow.favoritePushedAt).toEqual(baseline.favoritePushedAt);
    expect(narrow.jobPushedAt).toEqual(NOW);
    // 干扰单没被读到：状态与标记原样（非 open、无推送标记）。
    expect(narrow.interferenceStillUntouched).toBe(true);
  });
});

describe("unpushedOpenPhaseBoundaries（纯函数）", () => {
  const pushedAt = new Date("2026-12-08T09:00:00.000Z");
  const now = new Date("2026-12-08T10:00:00.000Z");

  it("两个边界都已跨过且未标记时都返回，从早到晚（favoriteUntil 在前）", () => {
    expect(
      unpushedOpenPhaseBoundaries({
        phase: {
          favoriteUntil: minutes(pushedAt, 10),
          priorityUntil: minutes(pushedAt, 20),
        },
        pushedAt,
        now,
      }),
    ).toEqual([minutes(pushedAt, 10), minutes(pushedAt, 20)]);
  });

  it("只有 priorityUntil 跨过（favoriteUntil 未到）时只返回它", () => {
    expect(
      unpushedOpenPhaseBoundaries({
        phase: {
          favoriteUntil: minutes(now, 5),
          priorityUntil: minutes(now, -5),
        },
        pushedAt,
        now,
      }),
    ).toEqual([minutes(now, -5)]);
  });

  it("已标记（pushedAt 有值）的边界不算待推", () => {
    expect(
      unpushedOpenPhaseBoundaries({
        phase: {
          favoriteUntil: minutes(pushedAt, 10),
          priorityUntil: minutes(pushedAt, 20),
          favoritePushedAt: minutes(pushedAt, 12),
        },
        pushedAt,
        now,
      }),
    ).toEqual([minutes(pushedAt, 20)]);
  });

  it("边界等于 pushedAt（左开）不算待推；两段都等于 pushedAt（发布时跳过的阶段）返回空", () => {
    expect(
      unpushedOpenPhaseBoundaries({
        phase: { favoriteUntil: pushedAt, priorityUntil: pushedAt },
        pushedAt,
        now,
      }),
    ).toEqual([]);
    expect(
      unpushedOpenPhaseBoundaries({
        phase: {
          favoriteUntil: minutes(now, 1),
          priorityUntil: minutes(now, 2),
        },
        pushedAt,
        now,
      }),
    ).toEqual([]);
  });

  it("被跳过的阶段（截止时刻早于 pushedAt）不算待推；没有阶段记录返回空", () => {
    expect(
      unpushedOpenPhaseBoundaries({
        phase: {
          favoriteUntil: minutes(pushedAt, -30),
          priorityUntil: minutes(pushedAt, -20),
        },
        pushedAt,
        now,
      }),
    ).toEqual([]);
    expect(
      unpushedOpenPhaseBoundaries({ phase: undefined, pushedAt, now }),
    ).toEqual([]);
  });
});
