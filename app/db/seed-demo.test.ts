// 演示数据脚本：生产环境拒绝且不写库；开发环境按真实流程造出各状态的
// Job，重复执行幂等；缺种子账号时报错。
import { afterEach, describe, expect, it, vi } from "vitest";

import { DEFAULT_SERVICE_FEE_RATE, serviceFeeFor } from "../core/category";
import { InMemoryPhotoStore, InMemoryRepository } from "../core/fakes";
import { jobDistancesKm } from "../core/job-distance";
import { lookupSuburb } from "../core/nz-suburbs";
import { isJobVisibleToWorker } from "../core/worker-visibility";
import { requesterJobRows } from "../requester/job-rows";
import { maskNzBankAccount } from "../worker/bank-account";
import { workerEarnings } from "../worker/earnings";
import { seed } from "./seed";
import { DEMO_JOBS, seedDemo } from "./seed-demo";

afterEach(() => {
  vi.unstubAllEnvs();
});

const NOW = new Date("2026-12-10T00:00:00Z");

async function seededRepo() {
  const repo = new InMemoryRepository();
  await seed(repo);
  return repo;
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

    expect(result).toEqual({ created: DEMO_JOBS.length, skipped: false });
    const rows = requesterJobRows(
      "requester-1",
      await repo.listJobs(),
      await repo.listAssignments(),
      await repo.listLedgerEntries(),
    );
    expect(rows).toHaveLength(DEMO_JOBS.length);
    expect(new Set(rows.map((row) => row.status))).toEqual(
      new Set([
        "open",
        "grabbed",
        "checkedIn",
        "evidenceSubmitted",
        "rejected",
        "accepted",
        "disputed",
      ]),
    );
    for (const row of rows) {
      expect(row.serviceFeeCents).toBe(
        serviceFeeFor(row.jobPriceCents, DEFAULT_SERVICE_FEE_RATE),
      );
    }
  });

  it("演示 Job 都带上 suburb 表里查得到的地址，至少一张带 Equipment 要求", async () => {
    const repo = await seededRepo();

    await seedDemo(repo, new InMemoryPhotoStore(), NOW);

    // 可见性过滤上线后，suburb 中心点查不到的 Job 对所有 Worker 都
    // 不可见（GLOSSARY「Service Area」）：演示 Job 的地址必须查得到，
    // 否则演示 Worker 在列表里看不到单。
    const jobs = await repo.listJobs();
    expect(jobs).toHaveLength(DEMO_JOBS.length);
    for (const job of jobs) {
      expect(lookupSuburb(job.addressSuburb, job.addressCity)).toBeDefined();
    }
    expect(
      jobs.some((job) => (job.requiredEquipment ?? []).length > 0),
    ).toBe(true);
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

  it("重复执行时跳过，不重复造 Job", async () => {
    const repo = await seededRepo();
    await seedDemo(repo, new InMemoryPhotoStore(), NOW);

    const again = await seedDemo(repo, new InMemoryPhotoStore(), NOW);

    expect(again).toEqual({ created: 0, skipped: true });
    expect(await repo.listJobs()).toHaveLength(DEMO_JOBS.length);
    expect(await repo.listPayouts()).toHaveLength(1);
    // 银行账户也只有一份（整批跳过，不会走到建批那一步）
    expect(await repo.listWorkerBankAccounts()).toHaveLength(1);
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
