import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import type { Pool } from "pg";

// 锁编号任意，只需跨进程一致（取 "JOBS" 四个字母的 ASCII 字节拼成）。
const MIGRATION_ADVISORY_LOCK = 0x4a4f_4253;

/**
 * 在给定连接池上执行 drizzle/ 下的迁移。
 *
 * 先拿会话级咨询锁再迁移：Vitest 会多个测试文件并行起池跑迁移，
 * 不加锁的话并发执行同一批 DDL 会互相踩。
 */
export async function runMigrations(pool: Pool): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query("SELECT pg_advisory_lock($1)", [MIGRATION_ADVISORY_LOCK]);
    await migrate(drizzle(client), { migrationsFolder: "drizzle" });
  } finally {
    // 连接已断时解锁会再抛一个错，吞掉以免盖住迁移本身的错误。
    await client
      .query("SELECT pg_advisory_unlock($1)", [MIGRATION_ADVISORY_LOCK])
      .catch(() => {});
    client.release();
  }
}
