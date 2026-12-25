// 演示数据脚本：生产环境拒绝且不写库；开发环境按真实流程造出各状态的
// Job，重复执行幂等；缺种子账号时报错。
import { afterEach, describe, expect, it, vi } from "vitest";

import { beforePhotoRefsOf } from "../core/before-photos";
import { serviceFeeFor } from "../core/category";
import {
  FakeClock,
  FakeNotifier,
  FakePaymentGateway,
  FakeSmsSender,
  InMemoryPhotoStore,
  InMemoryRepository,
} from "../core/fakes";
import { DEFAULT_FEE_RATES } from "../core/fee-rates";
import { jobDistancesKm } from "../core/job-distance";
import { lookupSuburb } from "../core/nz-suburbs";
import { createMarketplace } from "../core/marketplace";
import type { Repository } from "../core/ports";
import { isJobVisibleToWorker } from "../core/worker-visibility";
import { loadRequesterJobAccess } from "../requester/job-access";
import { requesterJobRows } from "../requester/job-rows";
import { maskNzBankAccount } from "../worker/bank-account";
import { workerEarnings } from "../worker/earnings";
import { seed } from "./seed";
import {
  DEMO_ABANDONED_JOB,
  DEMO_JOBS,
  DEMO_MEMBER,
  DEMO_ORG_JOB,
  seedDemo,
} from "./seed-demo";

afterEach(() => {
  vi.unstubAllEnvs();
});

const NOW = new Date("2026-12-10T00:00:00Z");

async function seededRepo() {
  const repo = new InMemoryRepository();
  await seed(repo);
  return repo;
}

/** 演示组织（seed.ts 建的 "Demo Organization Ltd"），没有就报错。 */
async function demoOrg(repo: Repository) {
  const org = (await repo.listOrganizationsForUser("requester-1")).find(
    (candidate) => candidate.name === "Demo Organization Ltd",
  );
  if (org === undefined) {
    throw new Error("seed 没有建出演示 Organization");
  }
  return org;
}

/** 挂在组织名下的 Job。 */
async function orgJobsOf(repo: Repository, orgId: string) {
  return (await repo.listJobs()).filter(
    (job) => job.requesterId === orgId,
  );
}

/** requester-1 名下标题为 DEMO_ABANDONED_JOB.title 的 Job（放弃单）。 */
async function abandonedJobOf(repo: Repository) {
  const [job] = (await repo.listJobs()).filter(
    (candidate) =>
      candidate.requesterId === "requester-1" &&
      candidate.title === DEMO_ABANDONED_JOB.title,
  );
  expect(job).toBeDefined();
  return job!;
}

/**
 * 读 worker-2 截至 NOW 的 Reliability 分数：getReliability 按 clock.now()
 * 现算，而 seedDemo 结束时时钟停在放弃那一刻（now−3d+1h），所以要另建
 * 一个配 FakeClock(NOW) 的 marketplace 读，口径才和页面一致。
 */
async function worker2Score(repo: Repository): Promise<number> {
  const marketplace = createMarketplace({
    clock: new FakeClock(NOW),
    repo,
    payments: new FakePaymentGateway(),
    notifier: new FakeNotifier(),
    photos: new InMemoryPhotoStore(),
    sms: new FakeSmsSender(),
  });
  return (await marketplace.getReliability("worker-2")).score;
}

describe("seedDemo", () => {
  it("生产模式下抛错，且不写任何 Job", async () => {
    const repo = await seededRepo();
    vi.stubEnv("NODE_ENV", "production");

    await expect(
      seedDemo(repo, new InMemoryPhotoStore(), NOW),
    ).rejects.toThrow(/生产环境禁止运行演示数据脚本/);
    expect(await repo.listJobs()).toEqual([]);
  });

  it("缺少种子账号时报错，提示先跑 db:seed", async () => {
    await expect(
      seedDemo(new InMemoryRepository(), new InMemoryPhotoStore(), NOW),
    ).rejects.toThrow(/npm run db:seed/);
  });

  it("给 requester-1 造出覆盖各个状态的 Job，价格明细带 Service Fee", async () => {
    const repo = await seededRepo();

    const result = await seedDemo(repo, new InMemoryPhotoStore(), NOW);

    expect(result).toEqual({
      created: DEMO_JOBS.length,
      skipped: false,
      orgJobCreated: true,
      abandonedJobCreated: true,
    });
    const rows = requesterJobRows(
      "requester-1",
      await repo.listJobs(),
      await repo.listAssignments(),
      await repo.listLedgerEntries(),
    );
    // 放弃单（#1837）也在 requester-1 名下：没有在岗 Assignment，行状态
    // 回落到 Job 的 expired。
    expect(rows).toHaveLength(DEMO_JOBS.length + 1);
    expect(new Set(rows.map((row) => row.status))).toEqual(
      new Set([
        "open",
        "grabbed",
        "checkedIn",
        "evidenceSubmitted",
        "rejected",
        "accepted",
        "disputed",
        "expired",
      ]),
    );
    for (const row of rows) {
      expect(row.serviceFeeCents).toBe(
        serviceFeeFor(row.jobPriceCents, DEFAULT_FEE_RATES.serviceFee),
      );
    }
  });

  it("演示 Job 都带上 suburb 表里查得到的地址，至少一张带 Equipment 要求", async () => {
    const repo = await seededRepo();

    await seedDemo(repo, new InMemoryPhotoStore(), NOW);

    // 可见性过滤上线后，suburb 中心点查不到的 Job 对所有 Worker 都
    // 不可见（GLOSSARY「Service Area」）：演示 Job 的地址必须查得到，
    // 否则演示 Worker 在列表里看不到单。requester-1 名下按演示标题数
    // 加放弃单断言（Organization 演示单挂在组织名下，不算 requester-1
    // 的），全部 Job（含组织单）都要查得到 suburb。
    const jobs = await repo.listJobs();
    expect(
      jobs.filter((job) => job.requesterId === "requester-1"),
    ).toHaveLength(DEMO_JOBS.length + 1);
    for (const job of jobs) {
      expect(lookupSuburb(job.addressSuburb, job.addressCity)).toBeDefined();
    }
    expect(
      jobs.some((job) => (job.requiredEquipment ?? []).length > 0),
    ).toBe(true);
  });

  it("签到、完工与打回照片写入都带 contentType image/png 且字节非空（#1406）", async () => {
    const repo = await seededRepo();
    const photos = new InMemoryPhotoStore();

    await seedDemo(repo, photos, NOW);

    // 遍历演示 Assignment 的全部照片 ref：Before Photo（新旧两列合并）、
    // 完工证据、打回照片。裸字节写入不带 contentType（putPhoto 只对对象
    // 形式过白名单后存储），这里逐张断言存储里的类型与非空字节。
    const beforeRefs: string[] = [];
    const evidenceRefs: string[] = [];
    const rejectionRefs: string[] = [];
    for (const assignment of await repo.listAssignments()) {
      beforeRefs.push(...beforePhotoRefsOf(assignment));
      if (assignment.evidence !== undefined) {
        evidenceRefs.push(...assignment.evidence.photoRefs);
      }
      for (const rejection of assignment.rejections) {
        rejectionRefs.push(...rejection.photoRefs);
      }
    }
    // 防空遍历空过：Before Photo 与完工证据至少各有 1 张。
    expect(beforeRefs.length).toBeGreaterThan(0);
    expect(evidenceRefs.length).toBeGreaterThan(0);
    for (const ref of [...beforeRefs, ...evidenceRefs, ...rejectionRefs]) {
      const photo = await photos.get(ref);
      expect(photo?.contentType).toBe("image/png");
      expect(photo?.data.length ?? 0).toBeGreaterThan(0);
    }
  });

  it("worker-1 可抢列表里有一张 Mount Wellington 的普通单（非送货），可见且带大约距离（#1828 验收）", async () => {
    const repo = await seededRepo();
    await seedDemo(repo, new InMemoryPhotoStore(), NOW);

    // 浏览器验收要在 /worker/jobs 现场看到 Ōtāhuhu→Mount Wellington 普通单的
    // 「约 N km」（不带「到取货点」）：演示数据里得有这么一张 open 单，并且
    // 对 worker-1 可见（Category / Equipment / Service Area 都满足）。
    const profile = await repo.getWorkerProfile("worker-1");
    expect(profile).toBeDefined();
    const candidates = (await repo.listJobs()).filter(
      (job) =>
        job.status === "open" &&
        job.addressSuburb === "Mount Wellington" &&
        job.category?.categoryId !== "delivery",
    );
    expect(candidates).toHaveLength(1);
    const [job] = candidates;
    expect(job.category?.requiredCredential).toBeUndefined();
    expect(isJobVisibleToWorker(profile, job)).toBe(true);
    expect(jobDistancesKm(profile, job)).toEqual({
      toJobKm: expect.any(Number),
    });
  });

  it("给 worker-1 造出锁定中、待打款和一个待转账批次，worker-2 看不到 worker-1 的数", async () => {
    const repo = await seededRepo();
    await seedDemo(repo, new InMemoryPhotoStore(), NOW);

    const read = async (workerId: string) =>
      workerEarnings(
        workerId,
        await repo.listAssignments(),
        await repo.listLedgerEntries(),
        await repo.listPayouts(),
        [],
      );
    const w1 = await read("worker-1");
    expect(w1.locked).toBeGreaterThan(0);
    expect(w1.payable).toBeGreaterThan(0);
    // #1308：runPayout 建的是「待转账」批次，钱在转账中，没登记转账前
    // 不算已打款；新批次没有 jsonb lines，所以也没有 Payout 记录行。
    expect(w1.inTransfer).toBeGreaterThan(0);
    expect(w1.paidTotal).toBe(0);
    expect(w1.payouts).toEqual([]);

    // 批次里 worker-1 一行，待转账，带脚本存的银行账户快照。
    const [payout] = await repo.listPayouts();
    expect(payout!.operatorId).toBe("operator-1");
    expect(payout!.lines).toEqual([]);
    expect(await repo.listPayoutLines()).toEqual([
      {
        id: expect.any(String),
        payoutId: payout!.id,
        lineNo: 1,
        workerId: "worker-1",
        amount: w1.inTransfer,
        recovered: 0,
        status: "pending",
        accountName: expect.any(String),
        // 批次行只回掩码（#1722）：掩码等于脚本存的账号打点。
        accountNumberMasked: maskNzBankAccount("12-3456-0000000-001"),
        payableEntryIds: expect.any(Array<string>),
      },
    ]);
    const account = await repo.getWorkerBankAccount("worker-1");
    expect(account).toMatchObject({
      userId: "worker-1",
      accountNumberMasked: maskNzBankAccount("12-3456-0000000-001"),
    });

    // worker-2 的单没有一张走到 Acceptance：待打款、转账中、已打款都是
    // 0，Payout 记录为空（locked 本来就大于 0，不断言它为 0）；也没有
    // 银行账户、不进批次。
    const w2 = await read("worker-2");
    expect(w2.payable).toBe(0);
    expect(w2.inTransfer).toBe(0);
    expect(w2.paidTotal).toBe(0);
    expect(w2.payouts).toEqual([]);
    expect(await repo.getWorkerBankAccount("worker-2")).toBeUndefined();

    // 时间线自洽（#911 验收补）：Payout 晚于 worker-1 其他单进 PAYABLE
    // 的时刻，早于 afterPayout 单的证据与 Acceptance——否则收入页上
    // 「已打款」会早于它付掉的那笔，或新单的 Acceptance 早于 Payout。
    const jobs = await repo.listJobs();
    const moving = jobs.find(
      (job) => job.title === "Move packed boxes to a storage unit",
    );
    expect(moving).toBeDefined();
    const payableEntries = (await repo.listLedgerEntries()).filter(
      (entry) => entry.to === "PAYABLE:worker-1",
    );
    const before = payableEntries.filter((entry) => entry.jobId !== moving!.id);
    const after = payableEntries.filter((entry) => entry.jobId === moving!.id);
    expect(before.length).toBeGreaterThan(0);
    expect(after).toHaveLength(1);
    for (const entry of before) {
      expect(entry.at.getTime()).toBeLessThan(payout.at.getTime());
    }
    expect(after[0].at.getTime()).toBeGreaterThan(payout.at.getTime());
    const movingAssignment = (await repo.listAssignments()).find(
      (assignment) => assignment.jobId === moving!.id,
    );
    expect(movingAssignment?.acceptedAt?.getTime()).toBeGreaterThan(
      payout.at.getTime(),
    );
  });

  it("补建 Organization 演示段：Member 账号、成员关系与组织名义的单（worker-1 在岗）", async () => {
    const repo = await seededRepo();

    await seedDemo(repo, new InMemoryPhotoStore(), NOW);

    // Member 账号：requester-2 / +64210000006，带 displayName（不走
    // i18n 预置名）。
    expect(await repo.getUser(DEMO_MEMBER.id)).toMatchObject({
      id: DEMO_MEMBER.id,
      phone: DEMO_MEMBER.phone,
      role: "requester",
      displayName: DEMO_MEMBER.displayName,
    });
    // 成员关系：member 角色（requester-1 才是 admin）。
    const org = await demoOrg(repo);
    expect(await repo.getOrganizationMember(org.id, DEMO_MEMBER.id)).toEqual({
      orgId: org.id,
      userId: DEMO_MEMBER.id,
      role: "member",
      paymentLimitCents: undefined,
    });
    // Organization 单：requesterId 是组织 id、publishedBy 是 requester-1、
    // 已被 worker-1 接单（在岗 Assignment，没有 abandonedAt）。
    const orgJobList = await orgJobsOf(repo, org.id);
    expect(orgJobList).toHaveLength(1);
    const [orgJob] = orgJobList;
    expect(orgJob).toMatchObject({
      title: DEMO_ORG_JOB.title,
      publishedBy: "requester-1",
      status: "grabbed",
    });
    // Time Window 在未来：与 requester-1 名下演示单的「过去的时间线」
    // 区分开，浏览器验收时也是一张待办的单。
    expect(orgJob!.timeWindow.start.getTime()).toBeGreaterThan(NOW.getTime());
    const assignments = await repo.listAssignments();
    const orgAssignment = assignments.find(
      (assignment) => assignment.jobId === orgJob!.id,
    );
    expect(orgAssignment).toMatchObject({
      workerId: "worker-1",
      status: "grabbed",
    });
    expect(orgAssignment?.abandonedAt).toBeUndefined();
  });

  it("Member 能通过归属门访问 Organization 单，与 requester-1 同一行数据；非成员拿不到", async () => {
    const repo = await seededRepo();
    await seedDemo(repo, new InMemoryPhotoStore(), NOW);
    const org = await demoOrg(repo);
    const [orgJob] = await orgJobsOf(repo, org.id);

    // Member（member 角色，非 admin）放行，onBehalfOf 指向组织。
    const memberAccess = await loadRequesterJobAccess(
      repo,
      { id: DEMO_MEMBER.id },
      orgJob!.id,
    );
    expect(memberAccess?.onBehalfOf).toBe(org.id);
    expect(memberAccess?.row.status).toBe("grabbed");
    // requester-1（admin）看到同一行数据。
    const adminAccess = await loadRequesterJobAccess(
      repo,
      { id: "requester-1" },
      orgJob!.id,
    );
    expect(adminAccess?.onBehalfOf).toBe(org.id);
    expect(memberAccess?.row).toEqual(adminAccess?.row);
    // 非成员（worker-1 不是这个组织的 Member）拿不到——同一口径的 404。
    expect(
      await loadRequesterJobAccess(repo, { id: "worker-1" }, orgJob!.id),
    ).toBeUndefined();
  });

  it("补一张只剩已放弃 Assignment 的单：worker-2 开始后放弃，Job 转 expired（#1837）", async () => {
    const repo = await seededRepo();

    await seedDemo(repo, new InMemoryPhotoStore(), NOW);

    // 放弃单：Job 已转 expired（Time Window 开始后放弃，#1559 的决定）。
    const job = await abandonedJobOf(repo);
    expect(job.status).toBe("expired");
    // 这张单只剩已放弃的 Assignment：先断言总数是 1（防空过），再断言
    // abandonedAt 都有值、Worker 是 worker-2、放弃发生在窗口开始后。
    const assignments = (await repo.listAssignments()).filter(
      (assignment) => assignment.jobId === job.id,
    );
    expect(assignments).toHaveLength(1);
    expect(assignments[0]).toMatchObject({
      workerId: "worker-2",
      status: "withdrawn",
    });
    const abandonedAt = assignments[0]!.abandonedAt;
    expect(abandonedAt).toBeDefined();
    expect(abandonedAt!.getTime()).toBeGreaterThanOrEqual(
      job.timeWindow.start.getTime(),
    );
    // 走的是 marketplace.abandon 的记账（不直接写库）：SECURED 托管的
    // Job 价格全额退回 requester-1，Service Fee 不退（ADR 0004，Grab 后
    // 一律不退——付款时 FEE 已单另入账，不占 SECURED）。
    expect(
      (await repo.listLedgerEntries()).filter(
        (entry) =>
          entry.jobId === job.id &&
          entry.memo === "Refund Secured Amount (Abandonment)",
      ),
    ).toEqual([
      expect.objectContaining({
        from: `SECURED:${job.id}`,
        to: "REQUESTER:requester-1",
        amount: job.price,
      }),
    ]);
    // 退款分录当场用 seed 的 Fake 网关派发过（#1837）：演示数据里不留
    // 待派发退款分录，否则开发、沙箱的调度进程每轮都拿 pi_fake_ 去退款、
    // 每轮报错。条件同 refundDispatchRule 的待派发判断。
    const dispatched = await repo.listGatewayRefundEntryIds();
    expect(
      (await repo.listLedgerEntries()).filter(
        (entry) =>
          entry.jobId !== undefined &&
          entry.to.startsWith("REQUESTER:") &&
          (entry.from.startsWith("SECURED:") || entry.from === "FEE") &&
          !dispatched.has(entry.id),
      ),
    ).toEqual([]);
    expect(await repo.listGatewayRefunds()).toEqual([
      expect.objectContaining({ jobId: job.id, amount: job.price }),
    ]);
    // Reliability 照常按 abandonedAt 扣分：开始后放弃扣 30，disputed 的
    // carpet 单还没裁决——分数应为 70（<100 且 ≥60，不会被 grabBlock）。
    expect(await worker2Score(repo)).toBe(70);
  });

  it("重复执行时跳过，不重复造 Job，Organization 段也只有一份", async () => {
    const repo = await seededRepo();
    await seedDemo(repo, new InMemoryPhotoStore(), NOW);

    const again = await seedDemo(repo, new InMemoryPhotoStore(), NOW);

    expect(again).toEqual({
      created: 0,
      skipped: true,
      orgJobCreated: false,
      abandonedJobCreated: false,
    });
    expect(
      (await repo.listJobs()).filter(
        (job) => job.requesterId === "requester-1",
      ),
    ).toHaveLength(DEMO_JOBS.length + 1);
    expect(await repo.listPayouts()).toHaveLength(1);
    // 银行账户也只有一份（整批跳过，不会走到建批那一步）
    expect(await repo.listWorkerBankAccounts()).toHaveLength(1);
    // Organization 段：Member 账号、成员关系、组织单都只有一份。
    const org = await demoOrg(repo);
    expect(await repo.getUser(DEMO_MEMBER.id)).toMatchObject({
      id: DEMO_MEMBER.id,
      phone: DEMO_MEMBER.phone,
    });
    expect(await repo.listOrganizationMembers(org.id)).toEqual([
      { orgId: org.id, userId: "requester-1", role: "admin" },
      {
        orgId: org.id,
        userId: DEMO_MEMBER.id,
        role: "member",
        paymentLimitCents: undefined,
      },
    ]);
    expect(await orgJobsOf(repo, org.id)).toHaveLength(1);
    // 放弃段：单只有一张、已放弃的 Assignment 只有一条，worker-2 的分数
    // 不因重跑再扣。
    const abandonedJob = await abandonedJobOf(repo);
    const abandonedAssignments = (await repo.listAssignments()).filter(
      (assignment) => assignment.jobId === abandonedJob.id,
    );
    expect(abandonedAssignments).toHaveLength(1);
    expect(abandonedAssignments[0]!.abandonedAt).toBeDefined();
    expect(await worker2Score(repo)).toBe(70);
  });

  it("老库只有 requester-1 的演示 Job 时整批跳过，Organization 段照样补建", async () => {
    const repo = await seededRepo();
    // 老库（本票之前跑过 seed-demo）：requester-1 名下已有一张演示标题
    // 的 Job（触发整批跳过），但 Organization 段还没跑过。
    const HOUR = 60 * 60 * 1000;
    const DAY = 24 * HOUR;
    await repo.saveJob({
      requesterId: "requester-1",
      title: DEMO_JOBS[0].title,
      description: DEMO_JOBS[0].description,
      price: DEMO_JOBS[0].price,
      timeWindow: {
        start: new Date(NOW.getTime() + DAY),
        end: new Date(NOW.getTime() + DAY + 4 * HOUR),
      },
      status: "open",
      publishedAt: NOW,
    });

    const result = await seedDemo(repo, new InMemoryPhotoStore(), NOW);

    expect(result).toEqual({
      created: 0,
      skipped: true,
      orgJobCreated: true,
      abandonedJobCreated: true,
    });
    // Member、成员关系、Organization 单都补建了。
    expect(await repo.getUser(DEMO_MEMBER.id)).toMatchObject({
      id: DEMO_MEMBER.id,
      role: "requester",
    });
    const org = await demoOrg(repo);
    expect(await repo.getOrganizationMember(org.id, DEMO_MEMBER.id)).toMatchObject({
      role: "member",
    });
    const orgJobList = await orgJobsOf(repo, org.id);
    expect(orgJobList).toHaveLength(1);
    expect(orgJobList[0]).toMatchObject({
      title: DEMO_ORG_JOB.title,
      publishedBy: "requester-1",
      status: "grabbed",
    });
    const orgAssignment = (await repo.listAssignments()).find(
      (assignment) => assignment.jobId === orgJobList[0]!.id,
    );
    expect(orgAssignment).toMatchObject({ workerId: "worker-1" });
    expect(orgAssignment?.abandonedAt).toBeUndefined();
    // 放弃段不受整批开关控制，照样补建出来（走 marketplace.abandon）。
    const abandonedJob = await abandonedJobOf(repo);
    expect(abandonedJob.status).toBe("expired");
    const abandonedAssignments = (await repo.listAssignments()).filter(
      (assignment) => assignment.jobId === abandonedJob.id,
    );
    expect(abandonedAssignments).toHaveLength(1);
    expect(abandonedAssignments[0]).toMatchObject({
      workerId: "worker-2",
      status: "withdrawn",
    });
    expect(abandonedAssignments[0]!.abandonedAt).toBeDefined();
  });

  it("worker-1 已有银行账户时沿用，不覆盖成演示账号；批次行的快照是它（#1308）", async () => {
    const repo = await seededRepo();
    // 规范化的新西兰银行账号（后缀 3 位）：保存时要加密，只收规范值（#1461）。
    const mine = {
      userId: "worker-1",
      accountName: "Sam Hill",
      accountNumber: "03-1587-0098765-000",
    };
    await repo.saveWorkerBankAccount(mine, new Date(NOW.getTime() - 86_400_000));

    await seedDemo(repo, new InMemoryPhotoStore(), NOW);

    // 普通读取只回掩码（#1463）：保存后 get 不再原样返回存的账号。
    expect(await repo.getWorkerBankAccount("worker-1")).toEqual({
      userId: "worker-1",
      accountName: "Sam Hill",
      accountNumberMasked: maskNzBankAccount("03-1587-0098765-000"),
      updatedAt: new Date(NOW.getTime() - 86_400_000),
    });
    const lines = await repo.listPayoutLines();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      workerId: "worker-1",
      status: "pending",
      accountName: "Sam Hill",
      // 批次行只回掩码（#1722）：掩码等于建批时那份账号的打点。
      accountNumberMasked: maskNzBankAccount("03-1587-0098765-000"),
    });
  });
});
