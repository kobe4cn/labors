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
  crossedOpenPhaseBoundary,
  openPhasePushRule,
} from "./open-phase-push-rule";
import type { PublishJobInput } from "./marketplace";
import { createMarketplace } from "./marketplace";
import { newJobPushRule } from "./new-job-push-rule";
import type { WorkerProfile } from "./ports";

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
});

describe("crossedOpenPhaseBoundary（纯函数）", () => {
  const from = new Date("2026-12-08T09:00:00.000Z");
  const now = new Date("2026-12-08T10:00:00.000Z");

  it("两个边界都在 (from, now] 里时取最早的 favoriteUntil", () => {
    expect(
      crossedOpenPhaseBoundary({
        phase: {
          favoriteUntil: minutes(from, 10),
          priorityUntil: minutes(from, 20),
        },
        from,
        now,
      }),
    ).toEqual(minutes(from, 10));
  });

  it("只有 priorityUntil 在窗里时取它", () => {
    expect(
      crossedOpenPhaseBoundary({
        phase: { favoriteUntil: from, priorityUntil: minutes(now, -5) },
        from,
        now,
      }),
    ).toEqual(minutes(now, -5));
  });

  it("边界等于 from（左开）不算跨过；两段都跳过（都等于 from）返回 undefined", () => {
    expect(
      crossedOpenPhaseBoundary({
        phase: { favoriteUntil: from, priorityUntil: from },
        from,
        now,
      }),
    ).toBeUndefined();
    expect(
      crossedOpenPhaseBoundary({
        phase: { favoriteUntil: minutes(now, 1), priorityUntil: minutes(now, 2) },
        from,
        now,
      }),
    ).toBeUndefined();
  });

  it("被跳过的阶段（截止时刻早于 from）不算边界；没有阶段记录返回 undefined", () => {
    expect(
      crossedOpenPhaseBoundary({
        phase: {
          favoriteUntil: minutes(from, -30),
          priorityUntil: minutes(from, -20),
        },
        from,
        now,
      }),
    ).toBeUndefined();
    expect(
      crossedOpenPhaseBoundary({ phase: undefined, from, now }),
    ).toBeUndefined();
  });
});
