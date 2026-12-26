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
} from "./fakes";
import { withInstantPayment } from "./fakes/instant-payment";
import { jobExpiryRule } from "./job-expiry";
import type { PublishJobInput } from "./marketplace";
import { createMarketplace } from "./marketplace";
import { newJobPushRule } from "./new-job-push-rule";
import type { WorkerProfile } from "./ports";
import { SmsNotifier } from "./sms-notifier";
// 支付手续费保持 0（#2959 前的口径）：账本行数断言是两笔口径写的；
// 三项合计本身由 marketplace.test.ts 的 #2959 用例专测。
import { useZeroPaymentFee } from "../test/fee-rate-fixtures";

// NOW 是 Auckland 21:00：baseProfile 没设免打扰时段，21:00 照推。Time
// Window 开始时间离 NOW 48 小时：过期前 24 小时的加价提醒（内置规则）
// 不会在本文件的推进时刻触发，sms.sent 里只会有新 Job 推送。
const NOW = new Date("2026-12-08T08:00:00.000Z");
const START = new Date("2026-12-10T08:00:00.000Z");
const END = new Date("2026-12-10T12:00:00.000Z");

/** 新 Job 推送短信的英文默认文案（SmsNotifier，#16 人的决定：不带细节）。 */
const NEW_JOB_SMS_EN =
  "A new job is available to grab. Open Worko to check details.";

async function setup(options: {
  /** 短信白名单的谓词（#2471），传给 newJobPushRule。 */
  smsAllows?: (phone: string) => boolean;
  /** 身份核验门禁的谓词（#2567），传给 newJobPushRule。 */
  verifiedWorkers?: (
    ids: readonly string[],
    today: string,
  ) => Promise<ReadonlySet<string>>;
} = {}) {
  const clock = new FakeClock(NOW);
  const repo = new InMemoryRepository();
  await useZeroPaymentFee(repo);
  const pushNotifier = new FakeNotifier();
  const sms = new FakeSmsSender();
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
      jobExpiryRule({ repo }),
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
      }),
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
    const first = await marketplace.publishJob(publishInput("r1"));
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
    expect((await marketplace.getJob(second.id))?.newJobPushedAt).toEqual(NOW);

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
      new Date(NOW.getTime() + 60_000),
    );
  });
});
