// newJobPushRule 的到期行为（#825，#649 拆 3a/5）：advanceToNow 每一轮把
// 「open 且未推过」的 Job 推给匹配的 Worker（可见性判定、免打扰、每日
// 上限、按 Worker 去重都在 pushNewJob），推完经条件更新写 newJobPushedAt，
// 同一个 Job 不会再推。规则经 createMarketplace 的 dueRules 注入，在
// exclusive("advance") 锁里执行，测试用 FakeClock 推进后调 advanceToNow
// 验证（结构照 job-expiry.test.ts；Worker 资料照 new-job-push.test.ts 的
// baseProfile：Mount Eden → Ōtāhuhu 约 10.51 km）。
import { describe, expect, it, vi } from "vitest";

import {
  FakeClock,
  FakeNotifier,
  FakePaymentGateway,
  FakeSmsSender,
  InMemoryPhotoStore,
  InMemoryRepository,
  type SentSms,
} from "./fakes";
import { withInstantPayment } from "./fakes/instant-payment";
import { jobExpiryRule } from "./job-expiry";
import type { PublishJobInput } from "./marketplace";
import { createMarketplace } from "./marketplace";
import { newJobPushRule } from "./new-job-push-rule";
import type { NewJob, SmsSender, WorkerProfile } from "./ports";
import { SmsNotifier } from "./sms-notifier";
// 支付手续费保持 0（#2959 前的口径）：账本行数断言是两笔口径写的；
// 三项合计本身由 marketplace.test.ts 的 #2959 用例专测。
import { useZeroPaymentFee } from "../test/fee-rate-fixtures";
import { countingProxy } from "../test/counting-proxy";

// NOW 是 Auckland 21:00：baseProfile 没设免打扰时段，21:00 照推。Time
// Window 开始时间离 NOW 48 小时：过期前 24 小时的加价提醒（内置规则）
// 不会在本文件的推进时刻触发，sms.sent 里只会有新 Job 推送。
const NOW = new Date("2026-12-08T08:00:00.000Z");
const START = new Date("2026-12-10T08:00:00.000Z");
const END = new Date("2026-12-10T12:00:00.000Z");

/** 新 Job 推送短信的英文默认文案（SmsNotifier，#16 人的决定：不带细节）。 */
const NEW_JOB_SMS_EN =
  "A new job is available to grab. Open Worko to check details.";

/** 每条短信延迟 delayMs 的短信渠道（SYS-016）：量「占锁时间 = 条数 × 延迟」用。 */
class DelayedSmsSender implements SmsSender {
  readonly sent: SentSms[] = [];

  private readonly delayMs: number;

  constructor(delayMs: number) {
    this.delayMs = delayMs;
  }

  async sendSms(phone: string, message: string): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, this.delayMs));
    this.sent.push({ phone, message });
  }
}

/** 能取 sent 做断言的短信渠道：FakeSmsSender 与注入的延迟短信都满足。 */
type RecordingSmsSender = SmsSender & { readonly sent: SentSms[] };

async function setup(options: {
  /** 短信白名单的谓词（#2471），传给 newJobPushRule。 */
  smsAllows?: (phone: string) => boolean;
  /** 身份核验门禁的谓词（#2567），传给 newJobPushRule。 */
  verifiedWorkers?: (
    ids: readonly string[],
    today: string,
  ) => Promise<ReadonlySet<string>>;
  /** 短信渠道（SYS-016 的延迟短信用它注入），省略时用 FakeSmsSender。 */
  sms?: RecordingSmsSender;
  /** 单轮发送限额（SYS-016），传给 newJobPushRule。 */
  maxPublishesPerRound?: number;
  /** 拼在 newJobPushRule 之后的探针规则（SYS-016：验证同轮照常执行）。 */
  extraRules?: Array<(now: Date) => Promise<void>>;
} = {}) {
  const clock = new FakeClock(NOW);
  const repo = new InMemoryRepository();
  await useZeroPaymentFee(repo);
  const pushNotifier = new FakeNotifier();
  const sms: RecordingSmsSender = options.sms ?? new FakeSmsSender();
  const payments = new FakePaymentGateway();
  const raw = createMarketplace({
    clock,
    repo,
    payments,
    // marketplace 自己的通知渠道（验收提醒、支付失败通知等）与推送规则
    // 的渠道分开：pushNotifier 里只会有 newJobAvailable。
    notifier: new FakeNotifier(),
    photos: new InMemoryPhotoStore(),
    sms,
    // 过期规则在前：同一轮里到 Time Window 的 Job 先 expired，推送规则
    // 只认 open（真实接线顺序归 #826，这里只验证规则对非 open 不推）。
    dueRules: [
      // 过期通知（#3313）本文件不断言，单独给一个实例，不混进
      // marketplace 渠道与推送渠道的断言里。
      jobExpiryRule({ repo, notifier: new FakeNotifier() }),
      newJobPushRule({
        repo,
        notifier: new SmsNotifier({
          inner: pushNotifier,
          sms,
          users: repo,
          clock,
        }),
        clock,
        smsAllows: options.smsAllows,
        verifiedWorkers: options.verifiedWorkers,
        maxPublishesPerRound: options.maxPublishesPerRound,
      }),
      ...(options.extraRules ?? []),
    ],
  });
  const marketplace = withInstantPayment(raw);
  return { clock, repo, payments, raw, marketplace, pushNotifier, sms };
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

/** 建一个带资料的 Worker 用户（手机号唯一，短信断言要用）。 */
async function workerWithProfile(
  repo: InMemoryRepository,
  phone: string,
  overrides: Partial<WorkerProfile> = {},
) {
  const user = await repo.createUser({ phone, role: "worker" });
  await repo.saveWorkerProfile(baseProfile({ userId: user.id, ...overrides }));
  // 本文件发布的是 plumbing Job，预置 Category 要求 plumber（#717），
  // 而推送与可抢列表同口径（#881）：每个 Worker 预置一张有效 plumber
  // 凭证（字段写法照 job-expiry.test.ts），否则推送用例全被资质过滤挡掉。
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

describe("newJobPushRule（advanceToNow 注入 dueRules）", () => {
  it("发布后推进：Category、Equipment、Service Area 匹配的 Worker 收到站内 newJobAvailable 和短信；不匹配的 Worker、没资料的用户、Requester 本人收不到", async () => {
    const { repo, marketplace, pushNotifier, sms } = await setup();
    const requester = await repo.createUser({
      phone: "+64210000001",
      role: "requester",
    });
    const matching = await workerWithProfile(repo, "+64210000002");
    await workerWithProfile(repo, "+64210000003", {
      categoryIds: ["moving"],
    });
    await workerWithProfile(repo, "+64210000004", { equipment: ["ute", "car"] });
    await workerWithProfile(repo, "+64210000005", { radiusKm: 5 });
    // 没有资料的用户：不保存 profile。
    await repo.createUser({ phone: "+64210000006", role: "worker" });
    // Requester 本人：资料完全匹配也不给自己推。
    await repo.saveWorkerProfile(baseProfile({ userId: requester.id }));
    const job = await marketplace.publishJob(publishInput(requester.id));

    await marketplace.advanceToNow();

    expect(
      pushNotifier.items.map((n) => ({ userId: n.userId, event: n.event })),
    ).toEqual([
      {
        userId: matching.id,
        event: { kind: "newJobAvailable", jobId: job.id },
      },
    ]);
    expect(sms.sent).toEqual([
      { phone: "+64210000002", message: NEW_JOB_SMS_EN },
    ]);
  });

  it("短信白名单（#2471）：传了 smsAllows 时名单外的 Worker 没有推送记录（claimJobPush 不被调用），站内和短信都不发；名单内的照常", async () => {
    const insidePhone = "+64210000002";
    const { repo, marketplace, pushNotifier, sms } = await setup({
      smsAllows: (phone) => phone === insidePhone,
    });
    const requester = await repo.createUser({
      phone: "+64210000001",
      role: "requester",
    });
    const inside = await workerWithProfile(repo, insidePhone);
    const outside = await workerWithProfile(repo, "+64210000003");
    const job = await marketplace.publishJob(publishInput(requester.id));
    const claimedFor: string[] = [];
    const originalClaim = repo.claimJobPush.bind(repo);
    repo.claimJobPush = async (input) => {
      claimedFor.push(input.workerId);
      return originalClaim(input);
    };

    await marketplace.advanceToNow();

    expect(claimedFor).toEqual([inside.id]);
    expect(pushNotifier.items.map((n) => n.userId)).toEqual([inside.id]);
    expect(sms.sent).toEqual([{ phone: insidePhone, message: NEW_JOB_SMS_EN }]);
  });

  it("身份核验门禁（#2567）：传了 verifiedWorkers 时未核验的 Worker 没有推送记录（claimJobPush 不被调用），站内和短信都不发；已核验的照常", async () => {
    // 谓词按这个集合判定，Worker 建好后把已核验的 id 放进去。
    const verifiedIds = new Set<string>();
    const { repo, marketplace, pushNotifier, sms } = await setup({
      verifiedWorkers: async (ids) =>
        new Set([...ids].filter((id) => verifiedIds.has(id))),
    });
    const requester = await repo.createUser({
      phone: "+64210000001",
      role: "requester",
    });
    const inside = await workerWithProfile(repo, "+64210000002");
    verifiedIds.add(inside.id);
    const outside = await workerWithProfile(repo, "+64210000003");
    const job = await marketplace.publishJob(publishInput(requester.id));
    const claimedFor: string[] = [];
    const originalClaim = repo.claimJobPush.bind(repo);
    repo.claimJobPush = async (input) => {
      claimedFor.push(input.workerId);
      return originalClaim(input);
    };

    await marketplace.advanceToNow();

    expect(claimedFor).toEqual([inside.id]);
    expect(pushNotifier.items.map((n) => n.userId)).toEqual([inside.id]);
    expect(sms.sent).toEqual([
      { phone: "+64210000002", message: NEW_JOB_SMS_EN },
    ]);
  });

  it("只发布、不推进：谁都收不到，Job 上也没有 newJobPushedAt", async () => {
    const { repo, marketplace, pushNotifier, sms } = await setup();
    await workerWithProfile(repo, "+64210000002");
    const job = await marketplace.publishJob(publishInput("r1"));

    expect(pushNotifier.items).toEqual([]);
    expect(sms.sent).toEqual([]);
    expect("newJobPushedAt" in (await marketplace.getJob(job.id))!).toBe(
      false,
    );
  });

  it("已 Grab 的 Job 不推", async () => {
    const { repo, marketplace, pushNotifier, sms } = await setup();
    // workerWithProfile 预置了有效 plumber 凭证（#717 的 Grab 门禁）。
    const worker = await workerWithProfile(repo, "+64210000002");
    const job = await marketplace.publishJob(publishInput("r1"));
    await marketplace.grab(worker.id, job.id);

    await marketplace.advanceToNow();

    expect((await marketplace.getJob(job.id))?.status).toBe("grabbed");
    expect(pushNotifier.items).toEqual([]);
    expect(sms.sent).toEqual([]);
  });

  it("已取消的 Job 不推", async () => {
    const { repo, marketplace, pushNotifier, sms } = await setup();
    await workerWithProfile(repo, "+64210000002");
    const job = await marketplace.publishJob(publishInput("r1"));
    await marketplace.cancelJob("r1", job.id);

    await marketplace.advanceToNow();

    expect((await marketplace.getJob(job.id))?.status).toBe("cancelled");
    expect(pushNotifier.items).toEqual([]);
    expect(sms.sent).toEqual([]);
  });

  it("pendingPayment 的 Job 不推（没走支付确认，不算发布）", async () => {
    const { repo, raw, pushNotifier, sms } = await setup();
    await workerWithProfile(repo, "+64210000002");
    // 不套 withInstantPayment 的 marketplace 发布：Job 停在 pendingPayment
    const job = await raw.publishJob(publishInput("r1"));

    await raw.advanceToNow();

    expect(job.status).toBe("pendingPayment");
    expect(pushNotifier.items).toEqual([]);
    expect(sms.sent).toEqual([]);
  });

  it("paymentFailed 的 Job 不推（网关失败时 Job 不发布）", async () => {
    const { repo, payments, marketplace, pushNotifier, sms } = await setup();
    await workerWithProfile(repo, "+64210000002");
    payments.failNextPaymentIntent();
    await expect(marketplace.publishJob(publishInput("r1"))).rejects.toThrow(
      /createPaymentIntent failed/,
    );
    const [job] = await repo.listJobs();
    expect(job?.status).toBe("paymentFailed");

    await marketplace.advanceToNow();

    expect(pushNotifier.items).toEqual([]);
    expect(sms.sent).toEqual([]);
  });

  it("过期的 Job 不推：同一轮里先 expired，推送规则不认", async () => {
    const { clock, repo, marketplace, pushNotifier, sms } = await setup();
    await workerWithProfile(repo, "+64210000002");
    const job = await marketplace.publishJob(publishInput("r1"));

    clock.set(START);
    await marketplace.advanceToNow();

    const expired = await marketplace.getJob(job.id);
    expect(expired?.status).toBe("expired");
    expect("newJobPushedAt" in expired!).toBe(false);
    expect(pushNotifier.items).toEqual([]);
    expect(sms.sent).toEqual([]);
  });

  it("推完经条件更新写 newJobPushedAt（entries 为空、账本不动）；再推进一轮不再推（listWorkerProfiles 不再被调用，消息条数不变）", async () => {
    const { clock, repo, marketplace, pushNotifier, sms } = await setup();
    await workerWithProfile(repo, "+64210000002");
    const job = await marketplace.publishJob(publishInput("r1"));
    // 发布时算开放阶段会调 listWorkerProfiles（#741），spy 放在发布之后，
    // 计数只反映推送规则的调用。
    const listProfiles = vi.spyOn(repo, "listWorkerProfiles");

    await marketplace.advanceToNow();

    // 账本只有发布（支付确认）时的两笔：Job 托管 + Service Fee，推送不记账
    expect(await marketplace.getLedger()).toHaveLength(2);
    expect((await marketplace.getJob(job.id))?.newJobPushedAt).toEqual(NOW);
    expect(listProfiles).toHaveBeenCalledTimes(1);
    expect(pushNotifier.items).toHaveLength(1);
    expect(sms.sent).toHaveLength(1);

    clock.advance(60_000);
    await marketplace.advanceToNow();

    // 第二轮不再推这个 Job：资料不再被读，消息不多发，标记不变
    expect(listProfiles).toHaveBeenCalledTimes(1);
    expect(pushNotifier.items).toHaveLength(1);
    expect(sms.sent).toHaveLength(1);
    expect((await marketplace.getJob(job.id))?.newJobPushedAt).toEqual(NOW);
  });

  it("没有匹配 Worker 的 Job 也要标记 newJobPushedAt：之后不再重试", async () => {
    const { repo, marketplace, pushNotifier, sms } = await setup();
    // 只有 Category 不匹配的 Worker：谁都不会收到，但 Job 仍算推过
    await workerWithProfile(repo, "+64210000002", {
      categoryIds: ["moving"],
    });
    const job = await marketplace.publishJob(publishInput("r1"));

    await marketplace.advanceToNow();

    expect(pushNotifier.items).toEqual([]);
    expect(sms.sent).toEqual([]);
    expect((await marketplace.getJob(job.id))?.newJobPushedAt).toEqual(NOW);
  });

  it("条件写被并发抢先（返回 undefined）时不处理：下一轮重推，claimJobPush 去重、Worker 不重复收到", async () => {
    const { clock, repo, marketplace, pushNotifier, sms } = await setup();
    await workerWithProfile(repo, "+64210000002");
    const job = await marketplace.publishJob(publishInput("r1"));
    // 模拟推送后、标记前 Job 被并发改价：条件更新落空、返回 undefined
    vi.spyOn(repo, "transitionOpenJobWithEntries").mockImplementationOnce(
      async () => undefined,
    );

    await marketplace.advanceToNow();

    // 推送本身完成，但 Job 没标记（下一轮还会再推它）
    expect(pushNotifier.items).toHaveLength(1);
    expect(sms.sent).toHaveLength(1);
    expect("newJobPushedAt" in (await marketplace.getJob(job.id))!).toBe(
      false,
    );

    clock.advance(60_000);
    await marketplace.advanceToNow();

    // 重推被 claimJobPush 去重：Worker 仍只收到一条，标记补上
    expect(pushNotifier.items).toHaveLength(1);
    expect(sms.sent).toHaveLength(1);
    expect((await marketplace.getJob(job.id))?.newJobPushedAt).toEqual(
      new Date(NOW.getTime() + 60_000),
    );
  });

  it("规则里某个 Job 推送抛错（listWorkerProfiles 抛错）不影响发布，也不影响同轮其他 Job：出错的不标记、下一轮重试，日志只写 job id 和错误类型", async () => {
    const { clock, repo, marketplace, pushNotifier } = await setup();
    await workerWithProfile(repo, "+64210000002");
    // 发布时刻错开：规则按发布时间从早到晚处理（#3150），first 先推
    const first = await marketplace.publishJob(publishInput("r1"));
    clock.advance(60_000);
    const second = await marketplace.publishJob(publishInput("r2"));

    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    // listJobs 按发布顺序处理：第一张 Job 推送时读 Worker 资料抛错
    vi.spyOn(repo, "listWorkerProfiles").mockImplementationOnce(() => {
      throw new TypeError("boom");
    });

    await marketplace.advanceToNow();

    // 推送出错不影响发布（推送本来就不在发布请求里执行）：两张都是
    // open，各自的托管与 Service Fee 两笔账本都已写入
    expect((await marketplace.getJob(first.id))?.status).toBe("open");
    expect((await marketplace.getJob(second.id))?.status).toBe("open");
    const ledger = await marketplace.getLedger();
    expect(ledger.filter((entry) => entry.jobId === first.id)).toHaveLength(2);
    expect(ledger.filter((entry) => entry.jobId === second.id)).toHaveLength(2);

    // 第二张照推；出错的第一张没推也不标记
    expect(
      pushNotifier.items.map((n) =>
        n.event.kind === "newJobAvailable" ? n.event.jobId : "other",
      ),
    ).toEqual([second.id]);
    expect("newJobPushedAt" in (await marketplace.getJob(first.id))!).toBe(
      false,
    );
    expect((await marketplace.getJob(second.id))?.newJobPushedAt).toEqual(
      new Date(NOW.getTime() + 60_000),
    );

    // 日志只写 job id 与错误类型，不打 message（可能含隐私）
    expect(error).toHaveBeenCalledTimes(1);
    expect(error).toHaveBeenCalledWith(
      `new job push failed for job ${first.id}: TypeError`,
    );
    expect(error.mock.calls.flat().join(" ")).not.toContain("boom");
    error.mockRestore();

    // 出错的 Job 下一轮重试：照常推送并标记
    clock.advance(60_000);
    await marketplace.advanceToNow();
    expect(
      pushNotifier.items.map((n) =>
        n.event.kind === "newJobAvailable" ? n.event.jobId : "other",
      ),
    ).toEqual([second.id, first.id]);
    expect((await marketplace.getJob(first.id))?.newJobPushedAt).toEqual(
      new Date(NOW.getTime() + 120_000),
    );
  });

  it("单轮限额（SYS-016）：30 个匹配 Worker、短信每条延迟 20ms——Infinity 一次发完 30 条耗时 ≥ 600ms；限额 5 一轮只发 5 条、耗时 < 500ms，排在推送之后的探针规则同一轮照常执行", async () => {
    // 旧行为对照：maxPublishesPerRound: Infinity 时一轮推完 30 人，
    // 占锁 ≈ 30 × 20ms（G6 压测里这个时间卡住了后面的规则和整个下一轮）。
    const unbounded = await setup({
      maxPublishesPerRound: Infinity,
      sms: new DelayedSmsSender(20),
    });
    for (let i = 2; i <= 31; i += 1) {
      await workerWithProfile(
        unbounded.repo,
        `+64210000${String(i).padStart(4, "0")}`,
      );
    }
    await unbounded.marketplace.publishJob(publishInput("r1"));
    const unboundedStart = Date.now();
    await unbounded.marketplace.advanceToNow();
    const unboundedMs = Date.now() - unboundedStart;
    console.log(`[SYS-016] 不限额：一轮发出 ${unbounded.sms.sent.length} 条短信，耗时 ${unboundedMs}ms`);
    expect(unbounded.sms.sent).toHaveLength(30);
    expect(unboundedMs).toBeGreaterThanOrEqual(30 * 20);

    // 限额 5：一轮只发 5 条就停（约 5 × 20ms），同轮排在推送之后的
    // 探针规则不再被推送卡住。
    let probeRuns = 0;
    const limited = await setup({
      maxPublishesPerRound: 5,
      sms: new DelayedSmsSender(20),
      extraRules: [
        async () => {
          probeRuns += 1;
        },
      ],
    });
    for (let i = 2; i <= 31; i += 1) {
      await workerWithProfile(
        limited.repo,
        `+64210000${String(i).padStart(4, "0")}`,
      );
    }
    await limited.marketplace.publishJob(publishInput("r1"));
    const limitedStart = Date.now();
    await limited.marketplace.advanceToNow();
    const limitedMs = Date.now() - limitedStart;
    console.log(`[SYS-016] 限额 5：一轮发出 ${limited.sms.sent.length} 条短信，耗时 ${limitedMs}ms`);
    expect(limited.sms.sent).toHaveLength(5);
    expect(probeRuns).toBe(1);
    expect(limitedMs).toBeLessThan(500);
  });

  it("限额未推完下轮续推（SYS-016）：连续推进到推完为止——中间轮次不写 newJobPushedAt、每轮正好用满限额；每个 Worker 恰好 1 条 newJobAvailable 和 1 条短信，推完后不再重推", async () => {
    const { clock, repo, marketplace, pushNotifier, sms } = await setup({
      maxPublishesPerRound: 5,
    });
    const phones: string[] = [];
    const workerIds: string[] = [];
    for (let i = 2; i <= 31; i += 1) {
      const phone = `+64210000${String(i).padStart(4, "0")}`;
      phones.push(phone);
      workerIds.push((await workerWithProfile(repo, phone)).id);
    }
    const job = await marketplace.publishJob(publishInput("r1"));

    // 30 人 ÷ 每轮 5 条 = 6 轮推完；额度用完的那轮不标记，第 7 轮
    // claimJobPush 全部落空、发 0 条后补标记。两轮之间必须推进时钟：
    // 时钟不动时 advanceToNow 幂等返回、不执行规则。
    const cumulativeSent: number[] = [];
    let rounds = 0;
    let pushedAt: Date | undefined;
    for (;;) {
      clock.advance(60_000);
      await marketplace.advanceToNow();
      rounds += 1;
      pushedAt = (await marketplace.getJob(job.id))?.newJobPushedAt;
      if (pushedAt !== undefined) break;
      // 反向验证：没推完的轮次绝不写 newJobPushedAt，且正好用满限额
      cumulativeSent.push(sms.sent.length);
      expect(sms.sent).toHaveLength(rounds * 5);
    }
    expect(rounds).toBe(7);
    expect(cumulativeSent).toEqual([5, 10, 15, 20, 25, 30]);
    expect(pushedAt).toEqual(new Date(NOW.getTime() + rounds * 60_000));

    // 不重复、不漏推：每个 Worker 恰好一条站内通知、一条短信
    expect(pushNotifier.items.map((n) => n.userId).sort()).toEqual(
      [...workerIds].sort(),
    );
    expect(sms.sent.map((s) => s.phone).sort()).toEqual([...phones].sort());

    // 推完之后再推进一轮：标记已写、claimJobPush 去重，不重复发
    clock.advance(60_000);
    await marketplace.advanceToNow();
    expect(pushNotifier.items).toHaveLength(30);
    expect(sms.sent).toHaveLength(30);
    expect((await marketplace.getJob(job.id))?.newJobPushedAt).toEqual(
      pushedAt,
    );
  });

  it("每轮额度在待推 Job 之间均分（#3150）：3 张单各 50 个合格 Worker、额度 30——一轮后三张单各推 10 条，按发布时间从早到晚轮转；都没推完、不写 newJobPushedAt", async () => {
    const { clock, repo, marketplace, pushNotifier, sms } = await setup({
      maxPublishesPerRound: 30,
    });
    for (let i = 2; i <= 51; i += 1) {
      await workerWithProfile(
        repo,
        `+64210000${String(i).padStart(4, "0")}`,
      );
    }
    // 发布时间从早到晚错开：额度按这个顺序轮转
    const jobs: string[] = [];
    for (const requesterId of ["r1", "r2", "r3"]) {
      jobs.push((await marketplace.publishJob(publishInput(requesterId))).id);
      clock.advance(60_000);
    }

    clock.advance(60_000);
    await marketplace.advanceToNow();

    // 均分：额度 30 ÷ 3 张单，每张单各推 10 条
    expect(newJobCounts(pushNotifier, jobs)).toEqual([10, 10, 10]);
    // 轮转顺序：先推完本单份额再轮到下一张（发布时间从早到晚）
    expect(
      pushNotifier.items.map((n) =>
        n.event.kind === "newJobAvailable" ? n.event.jobId : "other",
      ),
    ).toEqual([
      ...Array<string>(10).fill(jobs[0]),
      ...Array<string>(10).fill(jobs[1]),
      ...Array<string>(10).fill(jobs[2]),
    ]);
    // 额度用完的本轮三张单都没推完（各剩 40 个 Worker），不写标记，
    // 下一轮续推
    for (const id of jobs) {
      expect((await marketplace.getJob(id))?.newJobPushedAt).toBeUndefined();
    }
    expect(sms.sent).toHaveLength(30);
  });

  it("额度大于单张单所需时也先均分（#3150）：3 张单各 50 个合格 Worker、额度 100——第一轮三张单都有推送（份额向上取整 34/33/33）、都不写标记；续推到全部推完，每张单恰好 50 条、无重复", async () => {
    const { clock, repo, marketplace, pushNotifier, sms } = await setup({
      maxPublishesPerRound: 100,
    });
    const workerIds: string[] = [];
    for (let i = 2; i <= 51; i += 1) {
      workerIds.push(
        (await workerWithProfile(repo, `+64210000${String(i).padStart(4, "0")}`))
          .id,
      );
    }
    const jobs: string[] = [];
    for (const requesterId of ["r1", "r2", "r3"]) {
      jobs.push((await marketplace.publishJob(publishInput(requesterId))).id);
      clock.advance(60_000);
    }

    // 第一轮：份额 = ceil(100/3) = 34 起，没用完的留给后面的单 → 34/33/33
    clock.advance(60_000);
    await marketplace.advanceToNow();
    expect(newJobCounts(pushNotifier, jobs)).toEqual([34, 33, 33]);
    for (const id of jobs) {
      expect((await marketplace.getJob(id))?.newJobPushedAt).toBeUndefined();
    }

    // 续推到全部推完：每张单恰好 50 条，每个 (Job, Worker) 恰好一次
    for (let round = 2; ; round += 1) {
      clock.advance(60_000);
      await marketplace.advanceToNow();
      const counts = newJobCounts(pushNotifier, jobs);
      if (counts.every((count) => count === 50)) {
        for (const id of jobs) {
          expect(
            (await marketplace.getJob(id))?.newJobPushedAt,
          ).toBeDefined();
        }
        break;
      }
      expect(round).toBeLessThan(10);
    }
    expect(pushNotifier.items).toHaveLength(150);
    expect(sms.sent).toHaveLength(150);
    for (const id of jobs) {
      const userIds = pushNotifier.items
        .filter(
          (n) => n.event.kind === "newJobAvailable" && n.event.jobId === id,
        )
        .map((n) => n.userId);
      expect(new Set(userIds).size).toBe(50);
      expect(userIds.every((userId) => workerIds.includes(userId))).toBe(true);
    }
  });

  it("额度为 Infinity（旧行为，#3150）：3 张错开发布的单各 3 个合格 Worker——一轮后三张单各推 3 条、三张都写 newJobPushedAt（不均分、不出现 NaN 额度）", async () => {
    const { clock, repo, marketplace, pushNotifier, sms } = await setup({
      maxPublishesPerRound: Infinity,
    });
    for (let i = 2; i <= 4; i += 1) {
      await workerWithProfile(
        repo,
        `+64210000${String(i).padStart(4, "0")}`,
      );
    }
    const jobs: string[] = [];
    for (const requesterId of ["r1", "r2", "r3"]) {
      jobs.push((await marketplace.publishJob(publishInput(requesterId))).id);
      clock.advance(60_000);
    }

    clock.advance(60_000);
    await marketplace.advanceToNow();

    expect(newJobCounts(pushNotifier, jobs)).toEqual([3, 3, 3]);
    expect(sms.sent).toHaveLength(9);
    for (const id of jobs) {
      expect((await marketplace.getJob(id))?.newJobPushedAt).toBeDefined();
    }
  });

  it("待推单数超过额度时轮换起点（#3322）：150 张单各 2 个合格 Worker、额度 100——第一轮前 100 张各推 1 条，第二轮先推没推过的第 101–150 张、再回头推第 1–50 张，两轮合计 150 张单都有推送", async () => {
    const { clock, repo, marketplace, pushNotifier, sms } = await setup({
      maxPublishesPerRound: 100,
    });
    // 两张单共用这两个合格 Worker：每张单要推 2 条，份额恰好用完的单
    // 不写标记（留到下一轮），这正是「后发的单长期等不到额度」的场景
    for (const phone of ["+642100000002", "+642100000003"]) {
      await workerWithProfile(repo, phone);
    }
    // 发布时间从早到晚错开：jobs[i] 的 publishedAt 严格递增
    const jobs: string[] = [];
    for (let i = 0; i < 150; i += 1) {
      jobs.push(
        (await marketplace.publishJob(publishInput(["r1", "r2", "r3"][i % 3])))
          .id,
      );
      clock.advance(60_000);
    }

    // 第一轮：份额 = ceil(100/150) = 1，前 100 张各推 1 条就用满额度，
    // 第 101–150 张分不到
    clock.advance(60_000);
    await marketplace.advanceToNow();
    const counts1 = newJobCounts(pushNotifier, jobs);
    expect(counts1.slice(0, 100)).toEqual(Array<number>(100).fill(1));
    expect(counts1.slice(100)).toEqual(Array<number>(50).fill(0));
    expect(
      pushNotifier.items
        .slice(0, 100)
        .map((n) =>
          n.event.kind === "newJobAvailable" ? n.event.jobId : "other",
        ),
    ).toEqual(jobs.slice(0, 100));
    expect(sms.sent).toHaveLength(100);

    // 第二轮：从上一轮最后分到额度的第 100 张之后开始——先推没推过的
    // 第 101–150 张，再回头推第 1–50 张的第二批
    clock.advance(60_000);
    await marketplace.advanceToNow();
    expect(
      pushNotifier.items
        .slice(100)
        .map((n) =>
          n.event.kind === "newJobAvailable" ? n.event.jobId : "other",
        ),
    ).toEqual([...jobs.slice(100), ...jobs.slice(0, 50)]);
    // 两轮合计：150 张单逐张至少 1 条 newJobAvailable
    const counts = newJobCounts(pushNotifier, jobs);
    expect(counts.filter((count) => count >= 1)).toHaveLength(150);
    expect(sms.sent).toHaveLength(200);
    // 每张单两轮都恰好用完份额（各剩 1 个 Worker），都不写标记——
    // 轮换只改顺序，不改「份额恰好用完不写 newJobPushedAt」的判定
    for (const id of jobs) {
      expect((await marketplace.getJob(id))?.newJobPushedAt).toBeUndefined();
    }
  });

  it("游标单在两轮之间被 Grab（不再 open）时，第二轮从发布时间晚于它的下一张开始，不报错（#3322）", async () => {
    const { clock, repo, marketplace, pushNotifier } = await setup({
      maxPublishesPerRound: 2,
    });
    // 两个合格 Worker：第一轮游标前的单各推了 1 个 Worker、还有剩，
    // 第二轮不轮换的话会先回头推它，轮换了就先推游标之后的单
    const workers = [];
    for (const phone of ["+642100000002", "+642100000003"]) {
      workers.push(await workerWithProfile(repo, phone));
    }
    // 4 张单错开发布：额度 2 够前两张各 1 条，游标落在第 2 张
    const jobs: string[] = [];
    for (const requesterId of ["r1", "r2", "r3", "r4"]) {
      jobs.push((await marketplace.publishJob(publishInput(requesterId))).id);
      clock.advance(60_000);
    }

    clock.advance(60_000);
    await marketplace.advanceToNow();
    expect(newJobCounts(pushNotifier, jobs)).toEqual([1, 1, 0, 0]);

    // 游标单（第 2 张）被另一个还没收到推送的 Worker Grab：第二轮 due
    // 里没有它，按发布时间找晚于它的第一张（第 3 张）做起点——第 3、
    // 4 张先推，第 1 张轮到最后
    await marketplace.grab(workers[1].id, jobs[1]);
    clock.advance(60_000);
    await marketplace.advanceToNow();
    expect(
      pushNotifier.items
        .slice(2)
        .map((n) =>
          n.event.kind === "newJobAvailable" ? n.event.jobId : "other",
        ),
    ).toEqual([jobs[2], jobs[3]]);
  });

  it("窄读（#3619）：待推候选恰好调一次 listOpenJobsNotPushed、不再调 listJobs；非 open 单与已推送的 open 单不进候选，推送收件人、顺序、短信与没有这批单时逐项相同", async () => {
    // 两套 repo 逐项比对：baseline 不加干扰单，narrow 加一批非 open 单
    // （grabbed / cancelled / expired / pendingPayment / paymentFailed 各
    // 一张）和一张已推送的 open 单。规则单独构造、repo 用 countingProxy
    // 包给规则——不包 marketplace 共用的 repo，否则同轮的内置到期规则
    // 仍查 listJobs，「listJobs 0 次」会误红（#2076 同款问题）。
    async function runEnv(withInterference: boolean) {
      const clock = new FakeClock(NOW);
      const repo = new InMemoryRepository();
      await useZeroPaymentFee(repo);
      const pushNotifier = new FakeNotifier();
      const sms = new FakeSmsSender();
      const raw = createMarketplace({
        clock,
        repo,
        payments: new FakePaymentGateway(),
        notifier: new FakeNotifier(),
        photos: new InMemoryPhotoStore(),
        sms,
        dueRules: [],
      });
      const marketplace = withInstantPayment(raw);
      const requester = await repo.createUser({
        phone: "+64210000001",
        role: "requester",
      });
      const worker = await workerWithProfile(repo, "+64210000002");
      const first = await marketplace.publishJob(publishInput(requester.id));
      // 隔一分钟发布：候选按发布时间从早到晚轮转（#3150），顺序可断言。
      clock.advance(60_000);
      const second = await marketplace.publishJob({
        ...publishInput(requester.id),
        title: "Move a sofa",
      });
      const interferenceStatuses = [
        "grabbed",
        "cancelled",
        "expired",
        "pendingPayment",
        "paymentFailed",
      ] as const;
      if (withInterference) {
        for (const status of interferenceStatuses) {
          await repo.saveJob(
            discardedJob(requester.id, `discarded ${status}`, { status }),
          );
        }
        // 已推送的 open 单：listOpenJobsNotPushed 的第二层过滤（#3617）
        // 要把它挡在候选外，一个 Job 只推一轮。
        await repo.saveJob(
          discardedJob(requester.id, "already pushed", {
            status: "open",
            newJobPushedAt: NOW,
          }),
        );
      }
      const counting = countingProxy(repo);
      const rule = newJobPushRule({
        repo: counting.proxy,
        notifier: new SmsNotifier({ inner: pushNotifier, sms, users: repo, clock }),
        clock,
      });
      counting.reset();
      await rule(NOW);
      const jobs = await repo.listJobs();
      // id 是每套环境各自的随机 UUID：比对前按手机号 / 标题归一到稳定键。
      const phoneByUserId = new Map([[worker.id, worker.phone]]);
      const titleByJobId = new Map(
        jobs.map((job) => [job.id, job.title]),
      );
      return {
        calls: counting.calls,
        notifications: pushNotifier.items.map((n) => ({
          userId: phoneByUserId.get(n.userId) ?? n.userId,
          jobTitle:
            n.event.kind === "newJobAvailable"
              ? titleByJobId.get(n.event.jobId)
              : n.event.kind,
        })),
        smsSent: [...sms.sent],
        pushedAt: new Map(
          jobs.map((job) => [job.title, job.newJobPushedAt]),
        ),
      };
    }
    const baseline = await runEnv(false);
    const narrow = await runEnv(true);
    // 窄读恰好一次、全表读没有发生：没调过的方法在 calls 里没有键。
    expect(narrow.calls.listOpenJobsNotPushed).toBe(1);
    expect(narrow.calls.listJobs).toBeUndefined();
    // 两套环境的推送收件人、顺序、短信逐项相同：干扰单没有影响结果。
    expect(narrow.notifications).toEqual(baseline.notifications);
    expect(narrow.smsSent).toEqual(baseline.smsSent);
    // 候选单推完写标记；干扰单没被读到（标记原样：非 open 单仍无标记，
    // 已推送的单还是原时刻、没有被重推）。
    expect(baseline.pushedAt.get("Move a fridge")).toEqual(NOW);
    expect(baseline.pushedAt.get("Move a sofa")).toEqual(NOW);
    for (const status of [
      "grabbed",
      "cancelled",
      "expired",
      "pendingPayment",
      "paymentFailed",
    ] as const) {
      expect(narrow.pushedAt.get(`discarded ${status}`)).toBeUndefined();
    }
    expect(narrow.pushedAt.get("already pushed")).toEqual(NOW);
  });
});

/** 按发布顺序统计每张 Job 收到的 newJobAvailable 条数（#3150 均分用例用）。 */
function newJobCounts(notifier: FakeNotifier, jobIds: readonly string[]): number[] {
  const counts = new Map<string, number>();
  for (const n of notifier.items) {
    if (n.event.kind === "newJobAvailable") {
      counts.set(n.event.jobId, (counts.get(n.event.jobId) ?? 0) + 1);
    }
  }
  return jobIds.map((id) => counts.get(id) ?? 0);
}
