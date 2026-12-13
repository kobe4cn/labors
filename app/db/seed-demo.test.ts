// 演示数据脚本：生产环境拒绝且不写库；开发环境按真实流程造出各状态的
// Job，重复执行幂等；缺种子账号时报错。
import { afterEach, describe, expect, it, vi } from "vitest";

import { DEFAULT_SERVICE_FEE_RATE, serviceFeeFor } from "../core/category";
import { InMemoryPhotoStore, InMemoryRepository } from "../core/fakes";
import { lookupSuburb } from "../core/nz-suburbs";
import { requesterJobRows } from "../requester/job-rows";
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

  it("给 worker-1 造出锁定中、待打款和 Payout 记录，worker-2 看不到 worker-1 的数", async () => {
    const repo = await seededRepo();
    await seedDemo(repo, new InMemoryPhotoStore(), NOW);

    const read = async (workerId: string) =>
      workerEarnings(
        workerId,
        await repo.listAssignments(),
        await repo.listLedgerEntries(),
        await repo.listPayouts(),
      );
    const w1 = await read("worker-1");
    expect(w1.locked).toBeGreaterThan(0);
    expect(w1.payable).toBeGreaterThan(0);
    expect(w1.paidTotal).toBeGreaterThan(0);
    expect(w1.payouts.length).toBeGreaterThanOrEqual(1);

    // worker-2 的单没有一张走到 Acceptance：待打款、已打款都是 0，
    // Payout 记录为空（locked 本来就大于 0，不断言它为 0）。
    const w2 = await read("worker-2");
    expect(w2.payable).toBe(0);
    expect(w2.paidTotal).toBe(0);
    expect(w2.payouts).toEqual([]);

    // 时间线自洽（#911 验收补）：Payout 晚于 worker-1 其他单进 PAYABLE
    // 的时刻，早于 afterPayout 单的证据与 Acceptance——否则收入页上
    // 「已打款」会早于它付掉的那笔，或新单的 Acceptance 早于 Payout。
    const [payout] = await repo.listPayouts();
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
  });
});
