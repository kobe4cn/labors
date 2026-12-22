// 新 Job 推送（#648 拆 2/5）：pushNewJob 按可见性判定挑 Worker、经
// claimJobPush 去重后发 newJobAvailable。可见性三条件各留一条「只改
// 一个字段就收不到」的用例（夹具沿用 worker-visibility.test.ts 的基准
// Job + Profile：Mount Eden → Ōtāhuhu 约 10.51 km）。
import { describe, expect, it, vi } from "vitest";

import { localDayKey } from "../i18n/datetime";
import { FakeClock, FakeNotifier, InMemoryRepository } from "./fakes";
import type { Job, NotificationEvent, Notifier, WorkerProfile } from "./ports";
import { NEW_JOB_PUSH_DAILY_LIMIT, pushNewJob } from "./new-job-push";

const NOW = new Date("2026-12-08T08:00:00.000Z");

/** 基准 Job：Ōtāhuhu / Auckland，plumbing，要求 ute + trailer。 */
function baseJob(overrides: Partial<Job> = {}): Job {
  return {
    id: "job-1",
    requesterId: "requester-1",
    title: "Move a fridge",
    description: { text: "Fridge move", lang: "en" },
    price: 10_000,
    timeWindow: { start: NOW, end: new Date("2026-12-09T12:00:00.000Z") },
    status: "open",
    publishedAt: NOW,
    addressStreet: "2/15 Queen St",
    addressSuburb: "Ōtāhuhu",
    addressCity: "Auckland",
    addressPostcode: "1062",
    category: {
      categoryId: "plumbing",
      callOutFee: 8_000,
      minPhotos: 2,
      priceGuide: { min: 15_000, max: 60_000 },
      warrantyDays: 90,
      serviceFeeRate: { bps: 500, fixed: 30 },
      evidenceType: "before-after",
    },
    requiredEquipment: ["ute", "trailer"],
    ...overrides,
  };
}

/** 基准 Profile：Mount Eden / Auckland，半径 15，plumbing，ute + trailer + car。 */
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

/** 只对指定 Worker 发送失败的通知渠道：验证一人失败不拖垮其他人。 */
class NotifierFailingFor implements Notifier {
  private readonly inner = new FakeNotifier();
  constructor(private readonly failFor: string) {}
  async publish(userId: string, event: NotificationEvent): Promise<void> {
    if (userId === this.failFor) {
      throw new Error("模拟短信渠道故障");
    }
    return this.inner.publish(userId, event);
  }
  listFor(
    userId: string,
    page: { limit: number; before?: string },
  ) {
    return this.inner.listFor(userId, page);
  }
  listPageFor(
    userId: string,
    page: { limit: number; before?: string },
  ) {
    return this.inner.listPageFor(userId, page);
  }
  unreadCount(userId: string) {
    return this.inner.unreadCount(userId);
  }
  markRead(userId: string, id: string) {
    return this.inner.markRead(userId, id);
  }
  findFor(userId: string, id: string) {
    return this.inner.findFor(userId, id);
  }
}

describe("pushNewJob", () => {
  it("只给三条件都匹配的 Worker 发 newJobAvailable：Category / Equipment / Service Area 不匹配、没资料的用户、Job 的 Requester 都收不到", async () => {
    const repo = new InMemoryRepository();
    const requester = await repo.createUser({
      phone: "+64210000001",
      role: "requester",
    });
    const matching = await repo.createUser({
      phone: "+64210000002",
      role: "worker",
    });
    const wrongCategory = await repo.createUser({
      phone: "+64210000003",
      role: "worker",
    });
    const missingEquipment = await repo.createUser({
      phone: "+64210000004",
      role: "worker",
    });
    const tooFar = await repo.createUser({
      phone: "+64210000005",
      role: "worker",
    });
    // 没有资料的用户：不保存 profile。
    await repo.createUser({ phone: "+64210000006", role: "worker" });
    // Requester 本人：有完全匹配的 profile 也跳过（不给自己推）。
    const profiles: WorkerProfile[] = [
      baseProfile({ userId: requester.id }),
      baseProfile({ userId: matching.id }),
      baseProfile({ userId: wrongCategory.id, categoryIds: ["moving"] }),
      baseProfile({ userId: missingEquipment.id, equipment: ["ute", "car"] }),
      baseProfile({ userId: tooFar.id, radiusKm: 10 }),
    ];
    for (const profile of profiles) {
      await repo.saveWorkerProfile(profile);
    }
    const notifier = new FakeNotifier();
    const clock = new FakeClock(NOW);
    const job = baseJob({ requesterId: requester.id });

    const sent = await pushNewJob({ repo, notifier, clock }, job);

    expect(sent).toBe(1);
    expect(notifier.items.map((n) => n.userId)).toEqual([matching.id]);
    expect(notifier.items.map((n) => n.event)).toEqual([
      { kind: "newJobAvailable", jobId: job.id },
    ]);
  });

  it("同一个 Job 调两次：每个 Worker 仍然只收到一次，第二次返回 0", async () => {
    const repo = new InMemoryRepository();
    const worker1 = await repo.createUser({
      phone: "+64210000001",
      role: "worker",
    });
    const worker2 = await repo.createUser({
      phone: "+64210000002",
      role: "worker",
    });
    for (const worker of [worker1, worker2]) {
      await repo.saveWorkerProfile(baseProfile({ userId: worker.id }));
    }
    const notifier = new FakeNotifier();
    const clock = new FakeClock(NOW);
    const job = baseJob();

    expect(await pushNewJob({ repo, notifier, clock }, job)).toBe(2);
    expect(await pushNewJob({ repo, notifier, clock }, job)).toBe(0);

    expect(notifier.items).toHaveLength(2);
    expect(notifier.items.map((n) => n.userId).sort()).toEqual(
      [worker1.id, worker2.id].sort(),
    );
    for (const worker of [worker1, worker2]) {
      expect(
        notifier.items.filter((n) => n.userId === worker.id),
      ).toHaveLength(1);
    }
  });

  it("dayKey 用 clock.now() 的 Pacific/Auckland 日期（跨天后再推，新 Job 照常可推）", async () => {
    const repo = new InMemoryRepository();
    const worker = await repo.createUser({
      phone: "+64210000001",
      role: "worker",
    });
    await repo.saveWorkerProfile(baseProfile({ userId: worker.id }));
    const notifier = new FakeNotifier();
    const clock = new FakeClock(NOW);
    const firstJob = baseJob();
    await pushNewJob({ repo, notifier, clock }, firstJob);

    // 拨到本地次日凌晨（NOW 是 Auckland 21:00，拨 4 小时跨天）。
    clock.advance(4 * 3_600_000);
    const secondJob = baseJob({ id: "job-2" });
    const sent = await pushNewJob({ repo, notifier, clock }, secondJob);

    expect(localDayKey(clock.now())).not.toBe(localDayKey(NOW));
    expect(sent).toBe(1);
    expect(notifier.items.map((n) => n.event)).toEqual([
      { kind: "newJobAvailable", jobId: firstJob.id },
      { kind: "newJobAvailable", jobId: secondJob.id },
    ]);
  });

  it("某个 Worker 发送失败不拖垮其他人：失败者跳过，其余照常收到", async () => {
    const repo = new InMemoryRepository();
    const failing = await repo.createUser({
      phone: "+64210000001",
      role: "worker",
    });
    const healthy = await repo.createUser({
      phone: "+64210000002",
      role: "worker",
    });
    // 先存会失败的那个：推送顺序里它排在前，抛错后 healthy 仍要收到。
    await repo.saveWorkerProfile(baseProfile({ userId: failing.id }));
    await repo.saveWorkerProfile(baseProfile({ userId: healthy.id }));
    const notifier = new NotifierFailingFor(failing.id);
    const clock = new FakeClock(NOW);

    const sent = await pushNewJob({ repo, notifier, clock }, baseJob());

    expect(sent).toBe(1);
    const delivered = await notifier.listFor(healthy.id, { limit: 10 });
    expect(delivered).toHaveLength(1);
    expect(delivered[0]!.event).toEqual({
      kind: "newJobAvailable",
      jobId: "job-1",
    });
  });

  it("免打扰时段内的 Worker 不发也不写推送记录（claimJobPush 不被调用），时段外照发", async () => {
    const repo = new InMemoryRepository();
    const quiet = await repo.createUser({
      phone: "+64210000001",
      role: "worker",
    });
    const awake = await repo.createUser({
      phone: "+64210000002",
      role: "worker",
    });
    // NOW 是 Auckland 21:00：quiet 的免打扰从 21:00 开始（命中开始边界），
    // awake 的从 22:00 开始（21:00 不在时段内）。
    await repo.saveWorkerProfile(
      baseProfile({
        userId: quiet.id,
        quietStart: "21:00",
        quietEnd: "23:00",
      }),
    );
    await repo.saveWorkerProfile(
      baseProfile({ userId: awake.id, quietStart: "22:00", quietEnd: "23:00" }),
    );
    const original = repo.claimJobPush.bind(repo);
    const claimedFor: string[] = [];
    repo.claimJobPush = async (input) => {
      claimedFor.push(input.workerId);
      return original(input);
    };
    const notifier = new FakeNotifier();
    const clock = new FakeClock(NOW);

    const sent = await pushNewJob({ repo, notifier, clock }, baseJob());

    expect(sent).toBe(1);
    expect(notifier.items.map((n) => n.userId)).toEqual([awake.id]);
    // 免打扰命中时连 claimJobPush 都不调用：不抢占、不写推送记录
    //（#16 决定：跳过的推送直接丢弃，不补发也不记录）。
    expect(claimedFor).toEqual([awake.id]);
  });

  it("每日上限 1：同一天第二个 Job 不发，跨天（拨到次日凌晨）后再发", async () => {
    const repo = new InMemoryRepository();
    const worker = await repo.createUser({
      phone: "+64210000001",
      role: "worker",
    });
    await repo.saveWorkerProfile(
      baseProfile({ userId: worker.id, dailySmsLimit: 1 }),
    );
    const notifier = new FakeNotifier();
    const clock = new FakeClock(NOW);

    expect(await pushNewJob({ repo, notifier, clock }, baseJob())).toBe(1);
    expect(await pushNewJob({ repo, notifier, clock }, baseJob({ id: "job-2" }))).toBe(0);

    // 拨到本地次日凌晨（NOW 是 Auckland 21:00，拨 4 小时跨天）。
    clock.advance(4 * 3_600_000);
    expect(await pushNewJob({ repo, notifier, clock }, baseJob({ id: "job-3" }))).toBe(1);
    expect(notifier.items.map((n) => n.event)).toEqual([
      { kind: "newJobAvailable", jobId: "job-1" },
      { kind: "newJobAvailable", jobId: "job-3" },
    ]);
  });

  it("每日上限 0 表示不发；上限为空表示不限", async () => {
    const repo = new InMemoryRepository();
    const muted = await repo.createUser({
      phone: "+64210000001",
      role: "worker",
    });
    const unlimited = await repo.createUser({
      phone: "+64210000002",
      role: "worker",
    });
    await repo.saveWorkerProfile(
      baseProfile({ userId: muted.id, dailySmsLimit: 0 }),
    );
    await repo.saveWorkerProfile(baseProfile({ userId: unlimited.id }));
    const notifier = new FakeNotifier();
    const clock = new FakeClock(NOW);

    expect(await pushNewJob({ repo, notifier, clock }, baseJob())).toBe(1);
    expect(await pushNewJob({ repo, notifier, clock }, baseJob({ id: "job-2" }))).toBe(1);

    expect(notifier.items.filter((n) => n.userId === muted.id)).toHaveLength(0);
    expect(notifier.items.filter((n) => n.userId === unlimited.id)).toHaveLength(2);
  });

  it("#826：claimJobPush 一律带 dailyLimit：设了上限的传上限，没设的传 NEW_JOB_PUSH_DAILY_LIMIT（Infinity）", async () => {
    const repo = new InMemoryRepository();
    const limited = await repo.createUser({
      phone: "+64210000001",
      role: "worker",
    });
    const unlimited = await repo.createUser({
      phone: "+64210000002",
      role: "worker",
    });
    await repo.saveWorkerProfile(
      baseProfile({ userId: limited.id, dailySmsLimit: 2 }),
    );
    await repo.saveWorkerProfile(baseProfile({ userId: unlimited.id }));
    // 包一层记下入参（写法同「claimJobPush 抛错时」用例）。
    const claims: { workerId: string; dailyLimit?: number }[] = [];
    const original = repo.claimJobPush.bind(repo);
    repo.claimJobPush = async (input) => {
      claims.push({ workerId: input.workerId, dailyLimit: input.dailyLimit });
      return original(input);
    };
    const notifier = new FakeNotifier();
    const clock = new FakeClock(NOW);

    expect(await pushNewJob({ repo, notifier, clock }, baseJob())).toBe(2);

    // PG 版不传 dailyLimit 时既不加锁也不计数（仓库所有者的要求），
    // 所以每次调用都要传。listWorkerProfiles 的顺序契约上不保证，按
    // workerId 取值断言。
    expect(NEW_JOB_PUSH_DAILY_LIMIT).toBe(Number.POSITIVE_INFINITY);
    const byWorker = new Map(claims.map((c) => [c.workerId, c.dailyLimit]));
    expect(byWorker.get(limited.id)).toBe(2);
    expect(byWorker.get(unlimited.id)).toBe(NEW_JOB_PUSH_DAILY_LIMIT);
  });

  // ---- #881：推送与可抢列表、Grab 同口径，缺所需 Credential 的 Worker 不推 ----

  it.each([
    ["没有对应记录", "none"],
    ["记录在 pending 状态", "pending"],
    ["记录被 rejected", "rejected"],
    ["记录已过期", "expired"],
  ] as const)(
    "缺少所需 Credential（%s）的 Worker 不收推送：claimJobPush 不被调用，持有效 Credential 的 Worker 照常收到（#881）",
    async (_label, credentialState) => {
      const repo = new InMemoryRepository();
      const missing = await repo.createUser({
        phone: "+64210000001",
        role: "worker",
      });
      const valid = await repo.createUser({
        phone: "+64210000002",
        role: "worker",
      });
      await repo.saveWorkerProfile(baseProfile({ userId: missing.id }));
      await repo.saveWorkerProfile(baseProfile({ userId: valid.id }));
      if (credentialState !== "none") {
        await repo.createWorkerCredential({
          id: "wc-missing",
          workerId: missing.id,
          typeId: "plumber",
          licenceNumber: "PL-1",
          photoRef: "photo-1",
          status: credentialState === "expired" ? "verified" : credentialState,
          ...(credentialState === "expired"
            ? { expiresAt: new Date(NOW.getTime() - 24 * 3600_000) }
            : {}),
          ...(credentialState === "rejected"
            ? { reviewedBy: "operator-1", reviewedAt: NOW }
            : {}),
          submittedAt: NOW,
        });
      }
      // 对照组：持有效 plumber 的 Worker 照常收到。
      await repo.createWorkerCredential({
        id: "wc-valid",
        workerId: valid.id,
        typeId: "plumber",
        licenceNumber: "PL-2",
        photoRef: "photo-2",
        status: "verified",
        expiresAt: new Date(NOW.getTime() + 90 * 24 * 3600_000),
        reviewedBy: "operator-1",
        reviewedAt: NOW,
        submittedAt: NOW,
      });
      const original = repo.claimJobPush.bind(repo);
      const claimedFor: string[] = [];
      repo.claimJobPush = async (input) => {
        claimedFor.push(input.workerId);
        return original(input);
      };
      const notifier = new FakeNotifier();
      const clock = new FakeClock(NOW);

      const sent = await pushNewJob(
        { repo, notifier, clock },
        baseJob({ requiredCredentials: ["plumber"] }),
      );

      expect(sent).toBe(1);
      expect(notifier.items.map((n) => n.userId)).toEqual([valid.id]);
      // 缺资质和免打扰一样：连推送名额都不抢、不写推送记录。
      expect(claimedFor).toEqual([valid.id]);
    },
  );

  it("Job 要求两项、Worker 只有一项有效：收不到推送（#881）", async () => {
    const repo = new InMemoryRepository();
    const worker = await repo.createUser({
      phone: "+64210000001",
      role: "worker",
    });
    await repo.saveWorkerProfile(baseProfile({ userId: worker.id }));
    await repo.createWorkerCredential({
      id: "wc-plumber",
      workerId: worker.id,
      typeId: "plumber",
      licenceNumber: "PL-1",
      photoRef: "photo-1",
      status: "verified",
      expiresAt: new Date(NOW.getTime() + 90 * 24 * 3600_000),
      reviewedBy: "operator-1",
      reviewedAt: NOW,
      submittedAt: NOW,
    });
    const notifier = new FakeNotifier();
    const clock = new FakeClock(NOW);

    const sent = await pushNewJob(
      { repo, notifier, clock },
      baseJob({ requiredCredentials: ["gasfitter", "plumber"] }),
    );

    expect(sent).toBe(0);
    expect(notifier.items).toEqual([]);
  });

  it("不要求 Credential 的 Job：没有任何 Credential 的 Worker 照常收到（推送范围不变，#881）", async () => {
    const repo = new InMemoryRepository();
    const worker = await repo.createUser({
      phone: "+64210000001",
      role: "worker",
    });
    await repo.saveWorkerProfile(baseProfile({ userId: worker.id }));
    const notifier = new FakeNotifier();
    const clock = new FakeClock(NOW);

    const sent = await pushNewJob({ repo, notifier, clock }, baseJob());

    expect(sent).toBe(1);
    expect(notifier.items.map((n) => n.userId)).toEqual([worker.id]);
  });

  it("有效集合每次推送现查、不缓存（#881）：补上有效 Credential 后，同一 Worker 对同要求的新 Job 收到推送", async () => {
    const repo = new InMemoryRepository();
    const worker = await repo.createUser({
      phone: "+64210000001",
      role: "worker",
    });
    await repo.saveWorkerProfile(baseProfile({ userId: worker.id }));
    const notifier = new FakeNotifier();
    const clock = new FakeClock(NOW);

    expect(
      await pushNewJob(
        { repo, notifier, clock },
        baseJob({ requiredCredentials: ["plumber"] }),
      ),
    ).toBe(0);

    // 不换时钟、不重建 repo：中间补一张有效凭证，下一次推送就能收到，
    // 说明有效集合没有缓存。
    await repo.createWorkerCredential({
      id: "wc-plumber",
      workerId: worker.id,
      typeId: "plumber",
      licenceNumber: "PL-1",
      photoRef: "photo-1",
      status: "verified",
      expiresAt: new Date(NOW.getTime() + 90 * 24 * 3600_000),
      reviewedBy: "operator-1",
      reviewedAt: NOW,
      submittedAt: NOW,
    });

    expect(
      await pushNewJob(
        { repo, notifier, clock },
        baseJob({ id: "job-2", requiredCredentials: ["plumber"] }),
      ),
    ).toBe(1);
    expect(notifier.items.map((n) => n.event)).toEqual([
      { kind: "newJobAvailable", jobId: "job-2" },
    ]);
  });

  it("claimJobPush 抛错时也只跳过该 Worker，其他人照常收到", async () => {
    const repo = new InMemoryRepository();
    const worker1 = await repo.createUser({
      phone: "+64210000001",
      role: "worker",
    });
    const worker2 = await repo.createUser({
      phone: "+64210000002",
      role: "worker",
    });
    await repo.saveWorkerProfile(baseProfile({ userId: worker1.id }));
    await repo.saveWorkerProfile(baseProfile({ userId: worker2.id }));
    const original = repo.claimJobPush.bind(repo);
    repo.claimJobPush = async (input) => {
      if (input.workerId === worker1.id) {
        throw new Error("模拟写库失败");
      }
      return original(input);
    };
    const notifier = new FakeNotifier();
    const clock = new FakeClock(NOW);

    const sent = await pushNewJob({ repo, notifier, clock }, baseJob());

    expect(sent).toBe(1);
    expect(notifier.items.map((n) => n.userId)).toEqual([worker2.id]);
  });

  // ---- #652 拆 1/3：首轮推送只推推送时刻所处开放阶段里有资格 Grab 的
  // Worker（口径与可抢列表 / Grab 的 openPhaseAccessFor 一致，只有 open
  // 才推；hidden、waiting 都不推，且不抢名额、不写推送记录）----

  /** 基准阶段：NOW 发布，专属期到 NOW+30 分钟、Priority 到 NOW+40。 */
  function basePhase() {
    return {
      favoriteUntil: new Date(NOW.getTime() + 30 * 60_000),
      priorityUntil: new Date(NOW.getTime() + 40 * 60_000),
    };
  }

  /** 高 Tier 工人的统计（默认规则下 senior / certified 门槛：50 单、
   * 4.5 分）；stats 逐档由 caller 指定，没指定的是 newcomer。 */
  function statsFor(
    completedJobs: number,
    averageRating: number | null,
  ): { completedJobs: number; averageRating: number | null; ratingCount: number } {
    return { completedJobs, averageRating, ratingCount: completedJobs * 2 };
  }

  it("Favorite 专属期内只推 Requester 的 Favorite：非 Favorite 收不到，claimJobPush 也不被调用", async () => {
    const repo = new InMemoryRepository();
    const requester = await repo.createUser({
      phone: "+64210000001",
      role: "requester",
    });
    const favorite = await repo.createUser({
      phone: "+64210000002",
      role: "worker",
    });
    const outsider = await repo.createUser({
      phone: "+64210000003",
      role: "worker",
    });
    await repo.saveWorkerProfile(baseProfile({ userId: favorite.id }));
    await repo.saveWorkerProfile(baseProfile({ userId: outsider.id }));
    await repo.setRequesterMark(requester.id, favorite.id, "favorite");
    await repo.saveJobOpenPhase("job-1", basePhase());
    const original = repo.claimJobPush.bind(repo);
    const claimedFor: string[] = [];
    repo.claimJobPush = async (input) => {
      claimedFor.push(input.workerId);
      return original(input);
    };
    const notifier = new FakeNotifier();
    const clock = new FakeClock(NOW);

    const sent = await pushNewJob(
      { repo, notifier, clock },
      baseJob({ requesterId: requester.id }),
    );

    expect(sent).toBe(1);
    expect(notifier.items.map((n) => n.userId)).toEqual([favorite.id]);
    expect(notifier.items.map((n) => n.event)).toEqual([
      { kind: "newJobAvailable", jobId: "job-1" },
    ]);
    // 被跳过的 Worker 连推送名额都不抢、不写推送记录（同免打扰 #16）。
    expect(claimedFor).toEqual([favorite.id]);
  });

  it("Priority Window 内推 Favorite 与 senior / certified：newcomer / skilled 收不到，claimJobPush 也不被调用", async () => {
    const repo = new InMemoryRepository();
    const requester = await repo.createUser({
      phone: "+64210000001",
      role: "requester",
    });
    const favorite = await repo.createUser({
      phone: "+64210000002",
      role: "worker",
    });
    const senior = await repo.createUser({
      phone: "+64210000003",
      role: "worker",
    });
    const certified = await repo.createUser({
      phone: "+64210000004",
      role: "worker",
    });
    const skilled = await repo.createUser({
      phone: "+64210000005",
      role: "worker",
    });
    const newcomer = await repo.createUser({
      phone: "+64210000006",
      role: "worker",
    });
    for (const worker of [favorite, senior, certified, skilled, newcomer]) {
      await repo.saveWorkerProfile(baseProfile({ userId: worker.id }));
    }
    // 默认规则下：50 单 4.5 分是 senior，再加有效 Credential 是
    // certified，10 单 4.0 分是 skilled，没统计的是 newcomer。
    const originalStats = repo.workerTierStats.bind(repo);
    repo.workerTierStats = async (workerId) => {
      if (workerId === senior.id) return statsFor(50, 4.5);
      if (workerId === certified.id) return statsFor(50, 4.5);
      if (workerId === skilled.id) return statsFor(10, 4.0);
      return originalStats(workerId);
    };
    await repo.createWorkerCredential({
      id: "wc-certified",
      workerId: certified.id,
      typeId: "plumber",
      licenceNumber: "PL-1",
      photoRef: "photo-1",
      status: "verified",
      expiresAt: new Date(NOW.getTime() + 90 * 24 * 3600_000),
      reviewedBy: "operator-1",
      reviewedAt: NOW,
      submittedAt: NOW,
    });
    await repo.setRequesterMark(requester.id, favorite.id, "favorite");
    await repo.saveJobOpenPhase("job-1", basePhase());
    const original = repo.claimJobPush.bind(repo);
    const claimedFor: string[] = [];
    repo.claimJobPush = async (input) => {
      claimedFor.push(input.workerId);
      return original(input);
    };
    const notifier = new FakeNotifier();
    // 推送时刻 = favoriteUntil（边界算进入 Priority Window）：首轮推送
    // 可能发生在发布之后、专属期已过的时刻，按推送时刻判断。
    const clock = new FakeClock(new Date(NOW.getTime() + 30 * 60_000));

    const sent = await pushNewJob(
      { repo, notifier, clock },
      baseJob({ requesterId: requester.id }),
    );

    expect(sent).toBe(3);
    expect(notifier.items).toHaveLength(3);
    // listWorkerProfiles 的顺序契约上不保证，按集合断言（#826 同款写法）。
    expect(notifier.items.map((n) => n.userId).sort()).toEqual(
      [favorite.id, senior.id, certified.id].sort(),
    );
    expect(claimedFor.sort()).toEqual(
      [favorite.id, senior.id, certified.id].sort(),
    );
    // 没收到的两人确实一条都没有。
    expect(notifier.items.filter((n) => n.userId === skilled.id)).toHaveLength(0);
    expect(notifier.items.filter((n) => n.userId === newcomer.id)).toHaveLength(0);
  });

  it("已到公开阶段（过了 priorityUntil）或没有阶段记录：所有匹配 Worker 都收到", async () => {
    const repo = new InMemoryRepository();
    const requester = await repo.createUser({
      phone: "+64210000001",
      role: "requester",
    });
    const favorite = await repo.createUser({
      phone: "+64210000002",
      role: "worker",
    });
    const newcomer = await repo.createUser({
      phone: "+64210000003",
      role: "worker",
    });
    await repo.saveWorkerProfile(baseProfile({ userId: favorite.id }));
    await repo.saveWorkerProfile(baseProfile({ userId: newcomer.id }));
    await repo.setRequesterMark(requester.id, favorite.id, "favorite");
    await repo.saveJobOpenPhase("job-1", basePhase());
    const original = repo.claimJobPush.bind(repo);
    const claimedFor: string[] = [];
    repo.claimJobPush = async (input) => {
      claimedFor.push(input.workerId);
      return original(input);
    };
    const notifier = new FakeNotifier();
    // 推送时刻 = priorityUntil（边界算公开）：Favorite 标记不再影响范围。
    const clock = new FakeClock(new Date(NOW.getTime() + 40 * 60_000));

    const sent = await pushNewJob(
      { repo, notifier, clock },
      baseJob({ requesterId: requester.id }),
    );

    expect(sent).toBe(2);
    expect(notifier.items.map((n) => n.userId).sort()).toEqual(
      [favorite.id, newcomer.id].sort(),
    );
    expect(claimedFor.sort()).toEqual([favorite.id, newcomer.id].sort());
  });

  // ---- #875：被该 Job 的 requesterId 标为 Block 的 Worker 不推（GLOSSARY
  // 「Block」：被拉黑的 Worker 看不到该 Requester 的任何 Job）。标记的
  // owner 与 job.requesterId 同口径（ADR 0007：userId 或 orgId）。被跳过
  // 的 Worker 不抢名额、不写推送记录；标记每次推送现查，取消 Block 后
  // 下一张 Job 照常推 ----

  /** 包一层 claimJobPush，记下抢过推送名额的 Worker（写法同 #881 用例）。 */
  function recordClaims(repo: InMemoryRepository): string[] {
    const claimedFor: string[] = [];
    const original = repo.claimJobPush.bind(repo);
    repo.claimJobPush = async (input) => {
      claimedFor.push(input.workerId);
      return original(input);
    };
    return claimedFor;
  }

  it("个人 Requester 标为 Block 的 Worker 收不到推送：claimJobPush 不被调用，其他匹配 Worker 照常收到（#875）", async () => {
    const repo = new InMemoryRepository();
    const requester = await repo.createUser({
      phone: "+64210000001",
      role: "requester",
    });
    const blocked = await repo.createUser({
      phone: "+64210000002",
      role: "worker",
    });
    const other = await repo.createUser({
      phone: "+64210000003",
      role: "worker",
    });
    await repo.saveWorkerProfile(baseProfile({ userId: blocked.id }));
    await repo.saveWorkerProfile(baseProfile({ userId: other.id }));
    await repo.setRequesterMark(requester.id, blocked.id, "block");
    const claimedFor = recordClaims(repo);
    const notifier = new FakeNotifier();
    // 没有阶段记录：开放阶段判断对所有匹配 Worker 放行，只能靠 Block 拦。
    const job = baseJob({ requesterId: requester.id });

    const sent = await pushNewJob(
      { repo, notifier, clock: new FakeClock(NOW) },
      job,
    );

    expect(sent).toBe(1);
    expect(notifier.items.map((n) => n.userId)).toEqual([other.id]);
    expect(notifier.items.map((n) => n.event)).toEqual([
      { kind: "newJobAvailable", jobId: job.id },
    ]);
    // 被 Block 的 Worker 连推送名额都不抢、不写推送记录（同免打扰 #16）。
    expect(claimedFor).toEqual([other.id]);
  });

  it("以 Organization 名义发布（requesterId 是 orgId）：组织名义的 Block 同样跳过，被别的 owner 拉黑的不受影响（#875）", async () => {
    const repo = new InMemoryRepository();
    // 组织 id 直接给：pushNewJob 只拿 job.requesterId 查标记，不查组织本身。
    const orgId = "org-1";
    const otherOwner = await repo.createUser({
      phone: "+64210000001",
      role: "requester",
    });
    const blocked = await repo.createUser({
      phone: "+64210000002",
      role: "worker",
    });
    const other = await repo.createUser({
      phone: "+64210000003",
      role: "worker",
    });
    await repo.saveWorkerProfile(baseProfile({ userId: blocked.id }));
    await repo.saveWorkerProfile(baseProfile({ userId: other.id }));
    await repo.setRequesterMark(orgId, blocked.id, "block");
    // 对照：other 被别的 owner 拉黑，但组织没拉黑他——标记只按这张 Job
    // 的 requesterId 查，他照常收到。
    await repo.setRequesterMark(otherOwner.id, other.id, "block");
    const claimedFor = recordClaims(repo);
    const notifier = new FakeNotifier();
    const job = baseJob({ requesterId: orgId });

    const sent = await pushNewJob(
      { repo, notifier, clock: new FakeClock(NOW) },
      job,
    );

    expect(sent).toBe(1);
    expect(notifier.items.map((n) => n.userId)).toEqual([other.id]);
    expect(notifier.items.map((n) => n.event)).toEqual([
      { kind: "newJobAvailable", jobId: job.id },
    ]);
    expect(claimedFor).toEqual([other.id]);
  });

  it("取消 Block 后，下一张 Job 能正常推给他：标记每次推送现查、不缓存（#875）", async () => {
    const repo = new InMemoryRepository();
    const requester = await repo.createUser({
      phone: "+64210000001",
      role: "requester",
    });
    const worker = await repo.createUser({
      phone: "+64210000002",
      role: "worker",
    });
    await repo.saveWorkerProfile(baseProfile({ userId: worker.id }));
    await repo.setRequesterMark(requester.id, worker.id, "block");
    const claimedFor = recordClaims(repo);
    const notifier = new FakeNotifier();
    const deps = { repo, notifier, clock: new FakeClock(NOW) };

    // 还在 Block 中：收不到，也不抢名额。
    expect(
      await pushNewJob(deps, baseJob({ requesterId: requester.id })),
    ).toBe(0);
    expect(notifier.items).toEqual([]);
    expect(claimedFor).toEqual([]);

    await repo.removeRequesterMark(requester.id, worker.id);

    // 同一个 repo、不拨时钟：标记没有缓存，下一张 Job 照常推。
    expect(
      await pushNewJob(
        deps,
        baseJob({ id: "job-2", requesterId: requester.id }),
      ),
    ).toBe(1);
    expect(notifier.items.map((n) => n.userId)).toEqual([worker.id]);
    expect(notifier.items.map((n) => n.event)).toEqual([
      { kind: "newJobAvailable", jobId: "job-2" },
    ]);
    expect(claimedFor).toEqual([worker.id]);
  });

  it("没有阶段记录时标为 Favorite 的 Worker 照常收到：只有 Block 才跳过（#875）", async () => {
    const repo = new InMemoryRepository();
    const requester = await repo.createUser({
      phone: "+64210000001",
      role: "requester",
    });
    const favorite = await repo.createUser({
      phone: "+64210000002",
      role: "worker",
    });
    const plain = await repo.createUser({
      phone: "+64210000003",
      role: "worker",
    });
    const blocked = await repo.createUser({
      phone: "+64210000004",
      role: "worker",
    });
    for (const worker of [favorite, plain, blocked]) {
      await repo.saveWorkerProfile(baseProfile({ userId: worker.id }));
    }
    await repo.setRequesterMark(requester.id, favorite.id, "favorite");
    await repo.setRequesterMark(requester.id, blocked.id, "block");
    const claimedFor = recordClaims(repo);
    const notifier = new FakeNotifier();

    const sent = await pushNewJob(
      { repo, notifier, clock: new FakeClock(NOW) },
      baseJob({ requesterId: requester.id }),
    );

    expect(sent).toBe(2);
    // listWorkerProfiles 的顺序契约上不保证，按集合断言（#826 同款写法）。
    expect(notifier.items.map((n) => n.userId).sort()).toEqual(
      [favorite.id, plain.id].sort(),
    );
    expect(claimedFor.sort()).toEqual([favorite.id, plain.id].sort());
    // 被标 Favorite 的确实收到了这张 Job 的一条推送。
    expect(
      notifier.items.filter((n) => n.userId === favorite.id).map((n) => n.event),
    ).toEqual([{ kind: "newJobAvailable", jobId: "job-1" }]);
  });

  it("Block 判断在查库之前：Priority Window 内被 Block 的 Worker 不推，也不查 Credential 和 Tier（#875）", async () => {
    const repo = new InMemoryRepository();
    const requester = await repo.createUser({
      phone: "+64210000001",
      role: "requester",
    });
    const blocked = await repo.createUser({
      phone: "+64210000002",
      role: "worker",
    });
    const other = await repo.createUser({
      phone: "+64210000003",
      role: "worker",
    });
    await repo.saveWorkerProfile(baseProfile({ userId: blocked.id }));
    await repo.saveWorkerProfile(baseProfile({ userId: other.id }));
    // 两人都持有效 plumber、都是 senior：不看 Block 的话两人都能收到。
    for (const [index, worker] of [blocked, other].entries()) {
      await repo.createWorkerCredential({
        id: `wc-${worker.id}`,
        workerId: worker.id,
        typeId: "plumber",
        licenceNumber: `PL-${index}`,
        photoRef: `photo-${index}`,
        status: "verified",
        expiresAt: new Date(NOW.getTime() + 90 * 24 * 3600_000),
        reviewedBy: "operator-1",
        reviewedAt: NOW,
        submittedAt: NOW,
      });
    }
    const credentialQueried: string[] = [];
    const originalCredentials = repo.listWorkerCredentials.bind(repo);
    repo.listWorkerCredentials = async (workerId) => {
      credentialQueried.push(workerId);
      return originalCredentials(workerId);
    };
    const tierQueried: string[] = [];
    repo.workerTierStats = async (workerId) => {
      tierQueried.push(workerId);
      return statsFor(50, 4.5);
    };
    await repo.setRequesterMark(requester.id, blocked.id, "block");
    await repo.saveJobOpenPhase("job-1", basePhase());
    const claimedFor = recordClaims(repo);
    const notifier = new FakeNotifier();
    // 推送时刻 = favoriteUntil：Priority Window 内非 Favorite 要查 Tier
    // 才知道有没有资格。
    const clock = new FakeClock(new Date(NOW.getTime() + 30 * 60_000));

    const sent = await pushNewJob(
      { repo, notifier, clock },
      baseJob({
        requesterId: requester.id,
        requiredCredentials: ["plumber"],
      }),
    );

    expect(sent).toBe(1);
    expect(notifier.items.map((n) => n.userId)).toEqual([other.id]);
    expect(claimedFor).toEqual([other.id]);
    // 对照组确实被查过，下面两句「被 Block 者没查」不是空过。
    expect(credentialQueried).toContain(other.id);
    expect(tierQueried).toContain(other.id);
    expect(credentialQueried.filter((id) => id === blocked.id)).toEqual([]);
    expect(tierQueried.filter((id) => id === blocked.id)).toEqual([]);
  });

  // ---- #875：「Requester 本人不推」对齐以 Organization 名义发布（ADR
  // 0007：Job 归组织，另记发布的 Member）----

  it("组织 Job 的 publishedBy（发布的 Member）同时有匹配的 Worker 资料：收不到这张 Job 的推送，其他 Worker 照常收到；换一个 Member 发布的 Job 他照常收到（#875）", async () => {
    const repo = new InMemoryRepository();
    // 组织 id 直接给：pushNewJob 只拿 job.requesterId 查标记，不查组织本身。
    const orgId = "org-1";
    // 发布的 Member（理论上的边界情况）：同时有匹配的 Worker 资料。
    const publisher = await repo.createUser({
      phone: "+64210000001",
      role: "requester",
    });
    const other = await repo.createUser({
      phone: "+64210000002",
      role: "worker",
    });
    await repo.saveWorkerProfile(baseProfile({ userId: publisher.id }));
    await repo.saveWorkerProfile(baseProfile({ userId: other.id }));
    const claimedFor = recordClaims(repo);
    const notifier = new FakeNotifier();
    const deps = { repo, notifier, clock: new FakeClock(NOW) };
    const job = baseJob({ requesterId: orgId, publishedBy: publisher.id });

    const sent = await pushNewJob(deps, job);

    // requesterId 是 orgId，只比它拦不住发布的 Member。
    expect(sent).toBe(1);
    expect(notifier.items.map((n) => n.userId)).toEqual([other.id]);
    expect(notifier.items.map((n) => n.event)).toEqual([
      { kind: "newJobAvailable", jobId: job.id },
    ]);
    expect(claimedFor).toEqual([other.id]);

    // 只跳过本人发布的那张 Job：同一个组织换一个 Member 发布，他作为
    // Worker 照常收到。
    expect(
      await pushNewJob(
        deps,
        baseJob({ id: "job-2", requesterId: orgId, publishedBy: "member-2" }),
      ),
    ).toBe(2);
    expect(notifier.items).toHaveLength(3);
    expect(claimedFor.sort()).toEqual([other.id, other.id, publisher.id].sort());
    expect(
      notifier.items
        .filter((n) => n.userId === publisher.id)
        .map((n) => n.event),
    ).toEqual([{ kind: "newJobAvailable", jobId: "job-2" }]);
  });

  // ---- #2456：生效中的 Ban 期间不发新单推送（GLOSSARY「Ban」：Ban 期间
  // 不能 Grab、Auto-Grab Rule 不触发、不进 Priority Window，#747 / #2215
  // 已在抢单、自动抢单、开放阶段候选人拦住，推送同口径）。批量查 Ban
  //（listWorkersWithBan 一次调用），不逐人查。Ban 期间推送过的 Job 已
  // 占了推送名额（写了 newJobPushedAt），解除 Ban 后不补推这张单，只有
  // 之后的新单恢复推送 ----

  /** 造一个带资料的真实 Worker（listWorkersWithBan 只列 role=worker 的
   * users：必须先建用户再存资料，只存资料的 id 不会被 Ban 判到）。 */
  async function createWorker(
    repo: InMemoryRepository,
    phone: string,
  ): Promise<string> {
    const user = await repo.createUser({ phone, role: "worker" });
    await repo.saveWorkerProfile(baseProfile({ userId: user.id }));
    return user.id;
  }

  it("生效中的 Ban 不推：不抢推送名额、不发通知，未被 Ban 的 Worker 照常收到（#2456）", async () => {
    const repo = new InMemoryRepository();
    const requester = await repo.createUser({
      phone: "+64211000001",
      role: "requester",
    });
    const banned = await createWorker(repo, "+64211000002");
    const other = await createWorker(repo, "+64211000003");
    const operator = await repo.createUser({
      phone: "+64211000004",
      role: "operator",
    });
    expect(
      await repo.banWorker({
        workerId: banned,
        operatorId: operator.id,
        reason: "test ban",
        expiresAt: null,
        at: NOW,
      }),
    ).toBe(true);
    const claimedFor = recordClaims(repo);
    const notifier = new FakeNotifier();
    // 没有阶段记录：开放阶段判断对所有匹配 Worker 放行，只能靠 Ban 拦。
    const job = baseJob({ requesterId: requester.id });

    const sent = await pushNewJob(
      { repo, notifier, clock: new FakeClock(NOW) },
      job,
    );

    expect(sent).toBe(1);
    expect(notifier.items.map((n) => n.userId)).toEqual([other]);
    expect(notifier.items.map((n) => n.event)).toEqual([
      { kind: "newJobAvailable", jobId: job.id },
    ]);
    // 被 Ban 的 Worker 连推送名额都不抢、不写推送记录（同 Block、免打扰）。
    expect(claimedFor).toEqual([other]);
  });

  it("已到期的 Ban 照推：到期那一刻起不再拦（activeBanFromEvents 口径）（#2456）", async () => {
    const repo = new InMemoryRepository();
    const requester = await repo.createUser({
      phone: "+64211000001",
      role: "requester",
    });
    const banned = await createWorker(repo, "+64211000002");
    const operator = await repo.createUser({
      phone: "+64211000004",
      role: "operator",
    });
    expect(
      await repo.banWorker({
        workerId: banned,
        operatorId: operator.id,
        reason: "test ban",
        expiresAt: new Date(NOW.getTime() + 10 * 60_000),
        at: NOW,
      }),
    ).toBe(true);
    const notifier = new FakeNotifier();

    // 推送时刻已过到期时间（边界按「到期那一刻起不再拦」）。
    const sent = await pushNewJob(
      { repo, notifier, clock: new FakeClock(new Date(NOW.getTime() + 10 * 60_000)) },
      baseJob({ requesterId: requester.id }),
    );

    expect(sent).toBe(1);
    expect(notifier.items.map((n) => n.userId)).toEqual([banned]);
  });

  it("Ban 已解除照推（#2456）", async () => {
    const repo = new InMemoryRepository();
    const requester = await repo.createUser({
      phone: "+64211000001",
      role: "requester",
    });
    const banned = await createWorker(repo, "+64211000002");
    const operator = await repo.createUser({
      phone: "+64211000004",
      role: "operator",
    });
    expect(
      await repo.banWorker({
        workerId: banned,
        operatorId: operator.id,
        reason: "test ban",
        expiresAt: null,
        at: NOW,
      }),
    ).toBe(true);
    expect(
      await repo.unbanWorker({
        workerId: banned,
        operatorId: operator.id,
        reason: "test unban",
        at: new Date(NOW.getTime() + 5 * 60_000),
      }),
    ).toBe(true);
    const notifier = new FakeNotifier();

    const sent = await pushNewJob(
      { repo, notifier, clock: new FakeClock(new Date(NOW.getTime() + 10 * 60_000)) },
      baseJob({ requesterId: requester.id }),
    );

    expect(sent).toBe(1);
    expect(notifier.items.map((n) => n.userId)).toEqual([banned]);
  });

  it("Priority Window 内生效中的 Ban 不推：任何开放阶段都不发，也不查 Tier（#2456）", async () => {
    const repo = new InMemoryRepository();
    const requester = await repo.createUser({
      phone: "+64211000001",
      role: "requester",
    });
    const banned = await createWorker(repo, "+64211000002");
    const other = await createWorker(repo, "+64211000003");
    const operator = await repo.createUser({
      phone: "+64211000004",
      role: "operator",
    });
    await repo.banWorker({
      workerId: banned,
      operatorId: operator.id,
      reason: "test ban",
      expiresAt: null,
      at: NOW,
    });
    // 两人都是 senior：不看 Ban 的话 Priority Window 内两人都有资格。
    const tierQueried: string[] = [];
    repo.workerTierStats = async (workerId) => {
      tierQueried.push(workerId);
      return statsFor(50, 4.5);
    };
    await repo.saveJobOpenPhase("job-1", basePhase());
    const notifier = new FakeNotifier();
    // 推送时刻 = favoriteUntil：Priority Window 内非 Favorite 要查 Tier
    // 才知道有没有资格。
    const clock = new FakeClock(new Date(NOW.getTime() + 30 * 60_000));

    const sent = await pushNewJob(
      { repo, notifier, clock },
      baseJob({ requesterId: requester.id }),
    );

    expect(sent).toBe(1);
    expect(notifier.items.map((n) => n.userId)).toEqual([other]);
    // 对照组确实被查过 Tier，下面「被 Ban 者没查」不是空过。
    expect(tierQueried).toContain(other);
    expect(tierQueried.filter((id) => id === banned)).toEqual([]);
  });

  it("批量查 Ban：listWorkersWithBan 整轮 1 次，不逐人查 activeBanFor（#2456）", async () => {
    const repo = new InMemoryRepository();
    const requester = await repo.createUser({
      phone: "+64211000001",
      role: "requester",
    });
    const operator = await repo.createUser({
      phone: "+64211000004",
      role: "operator",
    });
    const bannedA = await createWorker(repo, "+64211000002");
    const bannedB = await createWorker(repo, "+64211000005");
    const plainC = await createWorker(repo, "+64211000006");
    const plainD = await createWorker(repo, "+64211000007");
    for (const worker of [bannedA, bannedB]) {
      expect(
        await repo.banWorker({
          workerId: worker,
          operatorId: operator.id,
          reason: "test ban",
          expiresAt: null,
          at: NOW,
        }),
      ).toBe(true);
    }
    const notifier = new FakeNotifier();

    const banBatch = vi.spyOn(repo, "listWorkersWithBan");
    const perWorker = vi.spyOn(repo, "activeBanFor");
    const sent = await pushNewJob(
      { repo, notifier, clock: new FakeClock(NOW) },
      baseJob({ requesterId: requester.id }),
    );

    // 候选判定只批量查一次 Ban：查库次数不随 Worker 数增长（#2215 同款）。
    expect(banBatch).toHaveBeenCalledTimes(1);
    expect(perWorker).not.toHaveBeenCalled();
    expect(sent).toBe(2);
    expect(notifier.items.map((n) => n.userId).sort()).toEqual(
      [plainC, plainD].sort(),
    );
  });

  it("Ban 判断在查库之前：被 Ban 的 Worker 不查 Credential（#2456）", async () => {
    const repo = new InMemoryRepository();
    const requester = await repo.createUser({
      phone: "+64211000001",
      role: "requester",
    });
    const banned = await createWorker(repo, "+64211000002");
    const other = await createWorker(repo, "+64211000003");
    const operator = await repo.createUser({
      phone: "+64211000004",
      role: "operator",
    });
    await repo.banWorker({
      workerId: banned,
      operatorId: operator.id,
      reason: "test ban",
      expiresAt: null,
      at: NOW,
    });
    // 两人都持有效 plumber：不看 Ban 的话两人都会被查 Credential 并收到。
    for (const [index, worker] of [banned, other].entries()) {
      await repo.createWorkerCredential({
        id: `wc-2456-${worker}`,
        workerId: worker,
        typeId: "plumber",
        licenceNumber: `PL-2456-${index}`,
        photoRef: `photo-2456-${index}`,
        status: "verified",
        expiresAt: new Date(NOW.getTime() + 90 * 24 * 3600_000),
        reviewedBy: "operator-1",
        reviewedAt: NOW,
        submittedAt: NOW,
      });
    }
    const credentialQueried: string[] = [];
    const originalCredentials = repo.listWorkerCredentials.bind(repo);
    repo.listWorkerCredentials = async (workerId) => {
      credentialQueried.push(workerId);
      return originalCredentials(workerId);
    };
    const notifier = new FakeNotifier();

    const sent = await pushNewJob(
      { repo, notifier, clock: new FakeClock(NOW) },
      baseJob({ requesterId: requester.id, requiredCredentials: ["plumber"] }),
    );

    expect(sent).toBe(1);
    expect(notifier.items.map((n) => n.userId)).toEqual([other]);
    // 对照组确实被查过，下面「被 Ban 者没查」不是空过。
    expect(credentialQueried).toContain(other);
    expect(credentialQueried.filter((id) => id === banned)).toEqual([]);
  });

  // 短信白名单（2/2，#2471）：配了名单时名单外的 Worker 在抢推送名额
  // 之前整条跳过——不写推送记录、不占当日上限、不发站内通知。名单以
  // 谓词注入（core 不依赖 sms 适配器层，marketplace.server.ts 用
  // smsAllowlistFromEnv 组装）；User.phone 已是 E.164，谓词按原值比较。
  // 记录 claimJobPush 收到的 workerId（#2471 与 #2567 的「不写推送
  // 记录」共用）：被整条跳过的 Worker 不该出现在这里。
  async function claimSpied(repo: InMemoryRepository): Promise<string[]> {
    const claimedFor: string[] = [];
    const original = repo.claimJobPush.bind(repo);
    repo.claimJobPush = async (input) => {
      claimedFor.push(input.workerId);
      return original(input);
    };
    return claimedFor;
  }

  describe("smsAllows（#2471 短信白名单）", () => {

    it("配了名单：名单外的 Worker 不写推送记录（claimJobPush 不被调用）、不发通知、不计入 sent；名单内的照常", async () => {
      const repo = new InMemoryRepository();
      const inside = await repo.createUser({
        phone: "+64210000001",
        role: "worker",
      });
      const outside = await repo.createUser({
        phone: "+64210000002",
        role: "worker",
      });
      await repo.saveWorkerProfile(baseProfile({ userId: inside.id }));
      await repo.saveWorkerProfile(baseProfile({ userId: outside.id }));
      const claimedFor = await claimSpied(repo);
      const notifier = new FakeNotifier();
      const clock = new FakeClock(NOW);

      const sent = await pushNewJob(
        {
          repo,
          notifier,
          clock,
          smsAllows: (phone) => phone === "+64210000001",
        },
        baseJob(),
      );

      expect(sent).toBe(1);
      expect(claimedFor).toEqual([inside.id]);
      expect(notifier.items.map((n) => n.userId)).toEqual([inside.id]);
    });

    it("名单外的 Worker 不占当日上限：dailySmsLimit 1 被跳过后，名单放进他，同一天下一张 Job 照常收到", async () => {
      const repo = new InMemoryRepository();
      const worker = await repo.createUser({
        phone: "+64210000001",
        role: "worker",
      });
      await repo.saveWorkerProfile(
        baseProfile({ userId: worker.id, dailySmsLimit: 1 }),
      );
      const clock = new FakeClock(NOW);

      // 第一轮名单里没有他：整条跳过，当日名额不被消耗。
      const sentSkipped = await pushNewJob(
        { repo, notifier: new FakeNotifier(), clock, smsAllows: () => false },
        baseJob(),
      );
      expect(sentSkipped).toBe(0);

      // 同一天第二轮名单放进他：dailySmsLimit 1 还没用掉，照常推送。
      const notifier = new FakeNotifier();
      const sent = await pushNewJob(
        {
          repo,
          notifier,
          clock,
          smsAllows: (phone) => phone === "+64210000001",
        },
        baseJob({ id: "job-2" }),
      );
      expect(sent).toBe(1);
      expect(notifier.items.map((n) => n.event)).toEqual([
        { kind: "newJobAvailable", jobId: "job-2" },
      ]);
    });

    it("没配名单（不传 smsAllows）：行为不变，两人都推，且不查用户号码（getUsersByIds 不被调用）", async () => {
      const repo = new InMemoryRepository();
      const a = await repo.createUser({
        phone: "+64210000001",
        role: "worker",
      });
      const b = await repo.createUser({
        phone: "+64210000002",
        role: "worker",
      });
      await repo.saveWorkerProfile(baseProfile({ userId: a.id }));
      await repo.saveWorkerProfile(baseProfile({ userId: b.id }));
      const getUsersByIds = vi.spyOn(repo, "getUsersByIds");
      const notifier = new FakeNotifier();

      const sent = await pushNewJob(
        { repo, notifier, clock: new FakeClock(NOW) },
        baseJob(),
      );

      expect(sent).toBe(2);
      expect(notifier.items.map((n) => n.userId).sort()).toEqual(
        [a.id, b.id].sort(),
      );
      expect(getUsersByIds).not.toHaveBeenCalled();
    });

    it("配了名单：号码整轮一次批量查（getUsersByIds 只调一次），查库次数不随 Worker 数增长", async () => {
      const repo = new InMemoryRepository();
      for (const phone of ["+64210000001", "+64210000002", "+64210000003"]) {
        const worker = await repo.createUser({ phone, role: "worker" });
        await repo.saveWorkerProfile(baseProfile({ userId: worker.id }));
      }
      const getUsersByIds = vi.spyOn(repo, "getUsersByIds");
      const notifier = new FakeNotifier();

      await pushNewJob(
        {
          repo,
          notifier,
          clock: new FakeClock(NOW),
          smsAllows: (phone) => phone === "+64210000001",
        },
        baseJob(),
      );

      expect(getUsersByIds).toHaveBeenCalledTimes(1);
    });
  });

  describe("verifiedWorkers（#2567 身份核验门禁）", () => {
    it("核验没通过的 Worker 整条跳过：不发通知、不写推送记录；同一批里已核验的照常收到", async () => {
      const repo = new InMemoryRepository();
      const verified = await repo.createUser({
        phone: "+64210000001",
        role: "worker",
      });
      const unverified = await repo.createUser({
        phone: "+64210000002",
        role: "worker",
      });
      await repo.saveWorkerProfile(baseProfile({ userId: verified.id }));
      await repo.saveWorkerProfile(baseProfile({ userId: unverified.id }));
      const claimedFor = await claimSpied(repo);
      const notifier = new FakeNotifier();
      const verifiedWorkers = vi.fn(
        async (_ids: readonly string[], _today: string) =>
          new Set([verified.id]),
      );

      const sent = await pushNewJob(
        { repo, notifier, clock: new FakeClock(NOW), verifiedWorkers },
        baseJob(),
      );

      expect(sent).toBe(1);
      // 未核验的：没有站内通知、没有推送记录（claimJobPush 没对他调用）。
      expect(notifier.items.map((n) => n.userId)).toEqual([verified.id]);
      expect(claimedFor).toEqual([verified.id]);
      // 批量查询收到的 id 是全部候选 Worker（含未核验的），判定留给谓词。
      expect([...verifiedWorkers.mock.calls[0]![0]].sort()).toEqual(
        [verified.id, unverified.id].sort(),
      );
    });

    it("核验没通过的 Worker 不占当日上限：dailySmsLimit 1 被跳过后核验通过，同一天下一张 Job 照常收到", async () => {
      const repo = new InMemoryRepository();
      const worker = await repo.createUser({
        phone: "+64210000001",
        role: "worker",
      });
      await repo.saveWorkerProfile(
        baseProfile({ userId: worker.id, dailySmsLimit: 1 }),
      );
      const claimedFor = await claimSpied(repo);
      const clock = new FakeClock(NOW);
      const verifiedWorkers = vi.fn(
        async (_ids: readonly string[], _today: string) => new Set<string>(),
      );

      // 第一轮核验没通过：整条跳过，当日名额不被消耗、无推送记录。
      const sentSkipped = await pushNewJob(
        { repo, notifier: new FakeNotifier(), clock, verifiedWorkers },
        baseJob(),
      );
      expect(sentSkipped).toBe(0);
      expect(claimedFor).toEqual([]);

      // 同一天第二轮核验已通过：dailySmsLimit 1 还没用掉，照常推送。
      verifiedWorkers.mockImplementation(async () => new Set([worker.id]));
      const notifier = new FakeNotifier();
      const sent = await pushNewJob(
        { repo, notifier, clock, verifiedWorkers },
        baseJob({ id: "job-2" }),
      );
      expect(sent).toBe(1);
      expect(notifier.items.map((n) => n.event)).toEqual([
        { kind: "newJobAvailable", jobId: "job-2" },
      ]);
    });

    it("verifiedWorkers 整轮只调一次，不随候选数增长：1 个候选与 3 个候选各 toHaveBeenCalledTimes(1)", async () => {
      const makeRepoWithWorkers = async (count: number) => {
        const repo = new InMemoryRepository();
        for (let i = 0; i < count; i += 1) {
          const worker = await repo.createUser({
            phone: `+6421000000${i + 1}`,
            role: "worker",
          });
          await repo.saveWorkerProfile(baseProfile({ userId: worker.id }));
        }
        return repo;
      };

      // 1 个候选。
      const one = await makeRepoWithWorkers(1);
      const verifiedWorkersOne = vi.fn(
        async (ids: readonly string[], _today: string) => new Set(ids),
      );
      await pushNewJob(
        {
          repo: one,
          notifier: new FakeNotifier(),
          clock: new FakeClock(NOW),
          verifiedWorkers: verifiedWorkersOne,
        },
        baseJob(),
      );
      expect(verifiedWorkersOne).toHaveBeenCalledTimes(1);

      // 3 个候选。
      const three = await makeRepoWithWorkers(3);
      const verifiedWorkersThree = vi.fn(
        async (ids: readonly string[], _today: string) => new Set(ids),
      );
      await pushNewJob(
        {
          repo: three,
          notifier: new FakeNotifier(),
          clock: new FakeClock(NOW),
          verifiedWorkers: verifiedWorkersThree,
        },
        baseJob(),
      );
      expect(verifiedWorkersThree).toHaveBeenCalledTimes(1);
    });

    it("传入的 today 等于 localDayKey(clock.now())：UTC 日期与奥克兰本地日跨日时按本地日（证件到期当天口径一致）", async () => {
      const repo = new InMemoryRepository();
      const worker = await repo.createUser({
        phone: "+64210000001",
        role: "worker",
      });
      await repo.saveWorkerProfile(baseProfile({ userId: worker.id }));
      // 12 月的 12:00 UTC 是奥克兰（UTC+13）次日凌晨 1 点：toISOString
      // 的日期与 localDayKey 差一天，写错口径这条会红。
      const now = new Date("2026-12-08T12:00:00.000Z");
      const clock = new FakeClock(now);
      const verifiedWorkers = vi.fn(
        async (ids: readonly string[], _today: string) => new Set(ids),
      );

      await pushNewJob(
        { repo, notifier: new FakeNotifier(), clock, verifiedWorkers },
        baseJob(),
      );

      expect(verifiedWorkers.mock.calls[0]![1]).toBe(localDayKey(now));
    });
  });
});
