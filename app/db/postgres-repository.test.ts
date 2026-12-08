import { Pool } from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";

import { runMigrations } from "./migrate";
import { describePg, truncateAll } from "./test-db";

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
    // 全表清空不触发行级触发器，清回测试数据。
    await truncateAll(pool);
  });
});
