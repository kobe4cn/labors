import { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";

import type { Assignment, NewJob } from "../core/ports";
import { repositoryContract } from "../core/repository-contract";
import { PostgresRepository } from "./postgres-repository";
import { runMigrations } from "./migrate";
import { describePg, truncateAll } from "./test-db";

const GRAB_AT = new Date("2026-01-05T08:30:00.000Z");

function openJob(title: string): NewJob {
  return {
    requesterId: "requester-1",
    title,
    description: { text: "并发用例的 Job", lang: "zh" },
    price: 10_000,
    timeWindow: {
      start: new Date("2026-01-05T09:00:00.000Z"),
      end: new Date("2026-01-05T12:00:00.000Z"),
    },
    status: "open",
    publishedAt: new Date("2026-01-01T08:00:00.000Z"),
  };
}

describePg("迁移", () => {
  let pool: Pool;

  beforeAll(async () => {
    pool = new Pool({ connectionString: process.env.DATABASE_URL });
    await runMigrations(pool);
  });

  afterAll(async () => {
    await pool.end();
  });

  it("重复运行迁移不报错（幂等）", async () => {
    await runMigrations(pool);
  });

  it("建出 Marketplace Core 的五张表", async () => {
    const result = await pool.query<{ table_name: string }>(
      "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'",
    );
    const names = result.rows.map((row) => row.table_name);
    expect(names).toEqual(
      expect.arrayContaining([
        "jobs",
        "assignments",
        "ledger_entries",
        "payouts",
        "system_state",
      ]),
    );
  });

  it("ledger_entries 只允许插入：改写与移除都被拒绝", async () => {
    await pool.query(
      `INSERT INTO ledger_entries (id, at, from_account, to_account, amount, memo)
       VALUES ('migration-check', now(), 'REQUESTER:r1', 'FEE', 500, 'migration check')`,
    );
    await expect(
      pool.query("UPDATE ledger_entries SET memo = 'x' WHERE id = 'migration-check'"),
    ).rejects.toThrow(/append-only/);
    await expect(
      pool.query("DELETE FROM ledger_entries WHERE id = 'migration-check'"),
    ).rejects.toThrow(/append-only/);
    // 触发器拒的是整条语句，行原样保留（amount 走原生 SQL 是 bigint 字符串）。
    const after = await pool.query(
      "SELECT id, from_account, to_account, amount, memo FROM ledger_entries WHERE id = 'migration-check'",
    );
    expect(after.rows).toEqual([
      {
        id: "migration-check",
        from_account: "REQUESTER:r1",
        to_account: "FEE",
        amount: "500",
        memo: "migration check",
      },
    ]);
    // 全表清空不触发行级触发器，清回测试数据。
    await truncateAll(pool);
  });
});

// 契约与并发用例都连同一个库，只能放在这一个文件里：
// Vitest 多文件并行，拆开的话会互相 TRUNCATE 掉对方的数据。
describePg("PostgresRepository 契约", () => {
  let pool: Pool;

  beforeAll(async () => {
    pool = new Pool({ connectionString: process.env.DATABASE_URL });
    await runMigrations(pool);
  });

  afterAll(async () => {
    await pool.end();
  });

  repositoryContract("PostgresRepository", async () => ({
    repo: new PostgresRepository(pool),
    reset: () => truncateAll(pool),
  }));
});

describePg("PostgresRepository 并发（ADR 0005 条件 UPDATE）", () => {
  let pool: Pool;
  let repo: PostgresRepository;

  beforeAll(async () => {
    pool = new Pool({ connectionString: process.env.DATABASE_URL });
    await runMigrations(pool);
    repo = new PostgresRepository(pool);
  });

  beforeEach(async () => {
    await truncateAll(pool);
  });

  afterAll(async () => {
    await pool.end();
  });

  it("两个 claimJob（Promise.all）抢同一 Job，只有一人拿到 Assignment，另一人得到 undefined", async () => {
    const job = await repo.saveJob(openJob("并发 Grab"));
    const results = await Promise.all([
      repo.claimJob(job.id, "worker-1", GRAB_AT),
      repo.claimJob(job.id, "worker-2", GRAB_AT),
    ]);
    const winner = results.find((r) => r !== undefined);
    expect(winner).toBeDefined();
    expect(results.filter((r) => r === undefined)).toHaveLength(1);
    expect(results.filter((r) => r !== undefined)).toHaveLength(1);

    const assignments = await repo.listAssignments();
    expect(assignments).toHaveLength(1);
    expect(assignments[0]).toEqual(winner);
    expect(await repo.getJob(job.id)).toEqual({ ...job, status: "grabbed" });
  });

  it("两个 transitionAssignment（Promise.all）推进同一 Assignment，只有一次成功", async () => {
    const job = await repo.saveJob(openJob("并发推进"));
    const claimed = await repo.claimJob(job.id, "worker-1", GRAB_AT);
    if (claimed === undefined) {
      throw new Error("前置 claimJob 意外返回 undefined");
    }
    const advance = (n: number): Assignment => ({
      ...claimed,
      status: "checkedIn",
      checkedInAt: new Date(GRAB_AT.getTime() + n * 60_000),
      beforePhotoRef: `photo-${n}`,
    });
    const results = await Promise.all([
      repo.transitionAssignment(advance(1), "grabbed"),
      repo.transitionAssignment(advance(2), "grabbed"),
    ]);
    const winner = results.find((r) => r !== undefined);
    expect(winner).toBeDefined();
    expect(results.filter((r) => r === undefined)).toHaveLength(1);
    expect(results.filter((r) => r !== undefined)).toHaveLength(1);

    // 存储里正是成功那一次写入的值，失败的一次没有覆盖它。
    const stored = await repo.getAssignment(claimed.id);
    expect(stored).toEqual(winner);
    expect(stored?.status).toBe("checkedIn");
  });
});
