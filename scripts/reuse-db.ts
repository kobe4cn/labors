// 复用库模式的清表 helper：e2e/run.ts 与 scripts/bench-worker-jobs.ts 共用，
// 白名单只维护这一份（迁移新加参考数据表时只改这里）。
// 不能 import vitest（也不能 import app/db/test-db.ts——它在顶层 import 了
// vitest），这里只依赖 pg 的类型。

import type { Pool } from "pg";

/** 判断是否为指定错误码的 pg 错误（写法同 postgres-repository.ts）。 */
export function isPgErrorCode(error: unknown, code: string): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { code?: unknown }).code === code
  );
}

/**
 * 复用库模式（角色没有 CREATEDB 且 E2E_REUSE_DB 有值、库名过护栏时）：
 * 清空 public 下全部业务表。
 * 表名来自服务端 catalog（都是我们自己的迁移建的 ASCII 标识符），拼进
 * TRUNCATE 前仍加引号。
 *
 * 护栏在调用方的建库段（scripts/e2e-guard.ts）：库名匹配
 * /(test|e2e|sandbox)/i，或 E2E_REUSE_DB 的值等于库名，任一满足才会走到
 * 这里；否则拒绝运行，不会 TRUNCATE 任何表。
 *
 * 迁移写入的参考数据表（categories 的 15 行预置、credential_types 的
 * 五行预置、tier_rules 的四档默认规则、open_phase_config 的单例行、
 * fee_rate_schedules 的 initial 初始费率行）不清：迁移日志在 drizzle schema 里不会被清，runMigrations
 * 不会重放 INSERT，清掉就永久丢了（复用库同时也是 Vitest 的测试库）。
 * jobs 对 categories 的外键只是单向引用，TRUNCATE ... CASCADE 不会波及。
 */
const PRESERVED_TABLES = new Set([
  "categories",
  "credential_types",
  // 全局费率排期（#2883）：迁移 0101 写入 initial 行，清掉后 PG 契约测试
  //「迁移后初始行存在」永久变红（#2935 门槛）。契约测试追加的排期都在
  // 2900 年以后，留着不影响 e2e 当前生效费率。
  "fee_rate_schedules",
  "open_phase_config",
  "tier_rules",
]);

export async function truncateAllTables(pool: Pool): Promise<void> {
  const { rows: allRows } = await pool.query<{ tablename: string }>(
    "SELECT tablename FROM pg_tables WHERE schemaname = 'public'",
  );
  const rows = allRows.filter((row) => !PRESERVED_TABLES.has(row.tablename));
  if (rows.length === 0) {
    return;
  }
  const tables = rows.map((row) => `"${row.tablename}"`).join(", ");
  await pool.query(`TRUNCATE TABLE ${tables} RESTART IDENTITY CASCADE`);
  // 复用库同时是 Vitest 的测试库：PG 契约测试建的 test- 前缀类目不进
  // truncateAll，留下来会让发布页类目下拉多出几项、e2e 断言变红（#1762）。
  // 预置类目的 id 没有 test- 前缀；引用它们的 jobs 上一句已清空。
  await pool.query("DELETE FROM categories WHERE id LIKE 'test-%'");
  // credential_types 同理：PG 契约测试和上一轮 e2e（#493 新增的
  // test-e2e-cred-* 行）都会留下 test- 前缀的行，发布页会把整张表渲染成
  // 复选框，残留的中英文名称会混进后续断言（#1079）。引用它的
  // worker_credentials 上面已清空；预置五行没有 test- 前缀。
  await pool.query("DELETE FROM credential_types WHERE id LIKE 'test-%'");
}
