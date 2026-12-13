// 新 Job 推送（#648 拆 2/5）：pushNewJob 按可见性判定挑 Worker、经
// claimJobPush 去重后发 newJobAvailable。可见性三条件各留一条「只改
// 一个字段就收不到」的用例（夹具沿用 worker-visibility.test.ts 的基准
// Job + Profile：Mount Eden → Ōtāhuhu 约 10.51 km）。
import { describe, expect, it } from "vitest";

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
});
