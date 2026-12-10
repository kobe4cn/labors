// 演示数据脚本：生产环境拒绝且不写库；开发环境按真实流程造出各状态的
// Job，重复执行幂等；缺种子账号时报错。
import { afterEach, describe, expect, it, vi } from "vitest";

import { DEFAULT_SERVICE_FEE_RATE, serviceFeeFor } from "../core/category";
import { InMemoryPhotoStore, InMemoryRepository } from "../core/fakes";
import { requesterJobRows } from "../requester/job-rows";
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

  it("重复执行时跳过，不重复造 Job", async () => {
    const repo = await seededRepo();
    await seedDemo(repo, new InMemoryPhotoStore(), NOW);

    const again = await seedDemo(repo, new InMemoryPhotoStore(), NOW);

    expect(again).toEqual({ created: 0, skipped: true });
    expect(await repo.listJobs()).toHaveLength(DEMO_JOBS.length);
  });
});
