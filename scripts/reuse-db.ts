// 复用库模式的清表 helper：e2e/run.ts 与 scripts/bench-worker-jobs.ts 共用，
// 白名单只维护这一份（迁移新加参考数据表时只改这里）。
// 不能 import vitest（也不能 import app/db/test-db.ts——它在顶层 import 了
// vitest），这里只依赖 pg 的类型。

import type { Client, Pool } from "pg";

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
 * fee_rate_schedules 的 initial 初始费率行（#2883）不清：迁移日志在 drizzle schema 里不会被清，runMigrations
 * 不会重放 INSERT，清掉就永久丢了（复用库同时也是 Vitest 的测试库）。
 * jobs 对 categories 的外键只是单向引用，TRUNCATE ... CASCADE 不会波及。
 */
const PRESERVED_TABLES = new Set([
  "categories",
  "credential_types",
  "fee_rate_schedules",
  "open_phase_config",
  "tier_rules",
]);

/**
 * audit_log 挡全表清空的触发器（0121 迁移加，AUD-014）在不在：旧库还没跑
 * 0121 时跳过禁用，不报错。按名字查 pg_class / pg_trigger，不 cast regclass
 * ——表还不存在时 cast 会直接抛错。（与 app/db/test-db.ts 各有一份：那边的
 * 模块顶层 import 了 vitest，这边不能反向依赖。）
 */
async function auditLogNoTruncateTriggerExists(
  client: Pick<Client, "query">,
): Promise<boolean> {
  const result = await client.query(
    "SELECT 1 FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid WHERE c.relname = 'audit_log' AND t.tgname = 'audit_log_no_truncate_trigger'",
  );
  return (result.rowCount ?? 0) > 0;
}

export async function truncateAllTables(pool: Pool): Promise<void> {
  const { rows: allRows } = await pool.query<{ tablename: string }>(
    "SELECT tablename FROM pg_tables WHERE schemaname = 'public'",
  );
  const rows = allRows.filter((row) => !PRESERVED_TABLES.has(row.tablename));
  if (rows.length === 0) {
    return;
  }
  const tables = rows.map((row) => `"${row.tablename}"`).join(", ");
  // audit_log 被 0121 的语句级触发器挡住清空（AUD-014）：在本事务里先
  // DISABLE、清完再 ENABLE，出错 ROLLBACK 不会把禁用状态留在库里；TRUNCATE
  // 与两条 ALTER 在同一条连接上执行（DISABLE 持有 audit_log 的排他锁，换
  // 连接会等锁到死锁）。
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const hasTrigger = await auditLogNoTruncateTriggerExists(client);
    if (hasTrigger) {
      await client.query(
        "ALTER TABLE audit_log DISABLE TRIGGER audit_log_no_truncate_trigger",
      );
    }
    await client.query(`TRUNCATE TABLE ${tables} RESTART IDENTITY CASCADE`);
    if (hasTrigger) {
      await client.query(
        "ALTER TABLE audit_log ENABLE TRIGGER audit_log_no_truncate_trigger",
      );
    }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
  // 复用库同时是 Vitest 的测试库：PG 契约测试建的 test- 前缀类目不进
  // truncateAll，留下来会让发布页类目下拉多出几项、e2e 断言变红（#1762）。
  // 预置类目的 id 没有 test- 前缀；引用它们的 jobs 上一句已清空。
  await pool.query("DELETE FROM categories WHERE id LIKE 'test-%'");
  // credential_types 同理：PG 契约测试和上一轮 e2e（#493 新增的
  // test-e2e-cred-* 行）都会留下 test- 前缀的行，发布页会把整张表渲染成
  // 复选框，残留的中英文名称会混进后续断言（#1079）。引用它的
  // worker_credentials 上面已清空；预置五行没有 test- 前缀。
  await pool.query("DELETE FROM credential_types WHERE id LIKE 'test-%'");
  // fee_rate_schedules（#2883）：只留迁移写入的 initial 行；PG 契约测试
  // 追加的远期排期会让费率页「待生效」多出行。清法见 resetFeeRateSchedules。
  await resetFeeRateSchedules(pool);
}

/**
 * fee_rate_schedules 只追加（#3138，ADR 0033）：UPDATE / DELETE 被迁移
 * 0112 的触发器拒绝，本表清数据只能 TRUNCATE（行级触发器不拦 TRUNCATE）。
 * 清完立刻重插 initial（按 drizzle/0101 的原值，与 DEFAULT_FEE_RATES 一致，
 * 若已在则不动），保证它是表里第一行——契约用例「初始行排第一」与费率页
 * 当前生效都依赖它。
 */
export async function resetFeeRateSchedules(pool: Pool): Promise<void> {
  await pool.query("TRUNCATE fee_rate_schedules");
  await pool.query(
    `INSERT INTO fee_rate_schedules (id, effective_from, service_fee_bps, service_fee_fixed, payment_fee_bps, payment_fee_fixed, created_by, created_at)
     VALUES ('initial', '1970-01-01T00:00:00Z'::timestamptz, 500, 0, 270, 30, NULL, '1970-01-01T00:00:00Z'::timestamptz)
     ON CONFLICT (id) DO NOTHING`,
  );
}
