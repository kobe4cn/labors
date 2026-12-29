import {
  and,
  desc,
  eq,
  getTableColumns,
  gte,
  inArray,
  lt,
  notInArray,
  sql,
} from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import type { Pool } from "pg";

import {
  type AuditActor,
  type AuditEntry,
  type AuditFilter,
  type AuditLog,
  type AuditLogListResult,
  type AuditLogPage,
  type AuditRecord,
  validateAuditEntry,
  validateViewAuditEntry,
  VIEW_AUDIT_ACTIONS,
  VIEW_AUDIT_DEDUP_WINDOW_MS,
  viewAuditDedupKey,
  viewAuditDedupKeyOf,
} from "../core/audit-log";
import {
  currentAmbientTx,
  runAfterCommitCallbacks,
  runInAmbientTransaction,
  type AfterCommitCallback,
  type Db,
  type Tx,
} from "./ambient-transaction";
import * as schema from "./schema";

/**
 * AuditLog 的 PostgreSQL 适配器（ADR 0005：Drizzle 只出现在 app/db/）。
 * 行为对齐 InMemoryAuditLog：record 整批先校验再一条 INSERT 写入（一条
 * 不合法整批拒绝，CHECK 兜底直接 SQL 的写入）；occurred_at、id 由数据库
 * now() / gen_random_uuid() 写入，同批全行同一时刻。list 按 occurred_at
 * desc、同刻按 id desc 排序，一条查询带 count(*) over () 拿 total（查库
 * 次数固定，不随数据量增长；整页为空时窗口拿不到总数，改发一条 count）。
 *
 * runAudited（#3173）开外层事务把业务回调包进环境事务：fn 里经
 * currentAmbientTx() 的写和审计行在同一个 tx 里提交 / 回滚（ADR 0027
 * 「存储」）；条目校验在 fn 返回之后、同一个 tx 里做，校验或插入失败
 * 连业务写一起回滚。
 *
 * recordView（#3333）：查看类审计按 10 分钟窗口去重，口径与内存实现
 * 一致（合约用例锁）；窗口时间用数据库 now()，与写入同源。并发两请求
 * 同时查不到对方的行时各写一条，可接受（少去重，不丢审计），不加锁。
 */

type Row = typeof schema.auditLog.$inferSelect;

function actorFromRow(row: Row): AuditActor {
  if (row.actorKind === "system") return { kind: "system" };
  if (row.actorUserId !== null) {
    return { kind: "user", userId: row.actorUserId };
  }
  // CHECK audit_log_actor_check 保证走不到；坏行按错误处理，不静默丢操作人
  throw new Error(
    `audit_log row ${row.id} has actor_kind=user without actor_user_id`,
  );
}

function subjectFromRow(row: Row): AuditRecord["subject"] {
  if (row.subjectType === null) return null;
  if (row.subjectId !== null) {
    return { type: row.subjectType, id: row.subjectId };
  }
  // CHECK audit_log_subject_check 保证走不到
  throw new Error(
    `audit_log row ${row.id} has subject_type without subject_id`,
  );
}

function objectFromRow(row: Row): AuditRecord["object"] {
  if (row.objectType === null) return null;
  if (row.objectId !== null) return { type: row.objectType, id: row.objectId };
  throw new Error(
    `audit_log row ${row.id} has object_type without object_id`,
  );
}

function recordFromRow(row: Row): AuditRecord {
  return {
    id: row.id,
    occurredAt: row.occurredAt,
    actor: actorFromRow(row),
    action: row.action,
    subject: subjectFromRow(row),
    object: objectFromRow(row),
    scopeOrganizationId: row.scopeOrganizationId,
    reason: row.reason,
  };
}

export class PostgresAuditLog implements AuditLog {
  private readonly db: Db;

  constructor(pool: Pool) {
    this.db = drizzle(pool, { schema });
  }

  async record(entries: readonly AuditEntry[]): Promise<void> {
    await this.insertValidated(entries, this.db);
  }

  /**
   * 查看类写入（#3333）：与内存实现同一口径——整批校验后，一次查询取
   * 去重窗口内的候选行（条件按操作人 + 动作，走索引
   * audit_log_actor_user_id_occurred_at_idx，查库次数不随条目数增长），
   * 主体 / 对象在 JS 里按 viewAuditDedupKey 精确匹配并做批内去重，
   * 剩下的走 insertValidated；全部被去重时不发 INSERT。窗口条件以数据
   * 库 now() 为准（与写入同源）：距今严格小于 10 分钟才在窗口内，恰好
   * 10 分钟的记录不拦新写入。并发两请求同时查不到对方的行时各写一条，
   * 可接受（只是少去重，不丢审计），不加锁。
   */
  async recordView(entries: readonly AuditEntry[]): Promise<void> {
    // 先校验后查库：混进一条非法条目时整批抛错，不查库也不写
    for (const entry of entries) validateViewAuditEntry(entry);
    if (entries.length === 0) return;
    // 校验已保证操作人是 User（system 被 validateViewAuditEntry 拒绝）
    const userIds = [
      ...new Set(
        entries.map((entry) =>
          entry.actor.kind === "user" ? entry.actor.userId : "",
        ),
      ),
    ];
    const rows = await this.db
      .select({
        actorUserId: schema.auditLog.actorUserId,
        action: schema.auditLog.action,
        subjectType: schema.auditLog.subjectType,
        subjectId: schema.auditLog.subjectId,
        objectType: schema.auditLog.objectType,
        objectId: schema.auditLog.objectId,
      })
      .from(schema.auditLog)
      .where(
        and(
          inArray(schema.auditLog.actorUserId, userIds),
          inArray(schema.auditLog.action, [...VIEW_AUDIT_ACTIONS]),
          // 数字经 sql 模板绑定成参数：now() - ($1 * interval ...)
          sql`${schema.auditLog.occurredAt} > now() - (${VIEW_AUDIT_DEDUP_WINDOW_MS} * interval '1 millisecond')`,
        ),
      );
    const seen = new Set<string>();
    for (const row of rows) {
      seen.add(
        viewAuditDedupKey(
          row.actorUserId,
          row.action,
          row.subjectType,
          row.subjectId,
          row.objectType,
          row.objectId,
        ),
      );
    }
    const fresh: AuditEntry[] = [];
    for (const entry of entries) {
      const key = viewAuditDedupKeyOf(entry);
      // 窗口内已有同键记录，或本批前面已留了同键条目：跳过
      if (seen.has(key)) continue;
      seen.add(key);
      fresh.push(entry);
    }
    await this.insertValidated(fresh, this.db);
  }

  async runAudited<T>(
    entries: readonly AuditEntry[] | ((result: T) => readonly AuditEntry[]),
    fn: () => Promise<T>,
  ): Promise<T> {
    // 已在环境事务里（外层 runAudited 或之后接入的业务事务）再开一层，
    // 会把外层的提交点换成这里的：直接拒绝，嵌套调用由调用方拍平
    if (currentAmbientTx() !== undefined) {
      throw new Error("runAudited 不能嵌套：已经处在环境事务里");
    }
    // 提交后回调（#3237）：队列在事务外建，经 runInAmbientTransaction 进
    // ALS，事务里的 afterCommit 往里入队。回调必须在事务提交成功之后
    // （ALS 作用域之外）执行——事务里的回滚会撤销写，提前发的短信撤不
    // 回来；事务抛错则整队丢弃
    const afterCommitCallbacks: AfterCommitCallback[] = [];
    const result = await this.db.transaction((tx) =>
      runInAmbientTransaction(tx, afterCommitCallbacks, async () => {
        // 业务回调先跑；条目在 fn 返回之后再求值并校验（fn 产生的结果，
        // 如新分配的 id，可以直接进审计条目）。校验或插入失败抛错，
        // transaction 回滚 fn 里的全部业务写
        const result = await fn();
        const resolved =
          typeof entries === "function" ? entries(result) : entries;
        await this.insertValidated(resolved, tx);
        return result;
      }),
    );
    // 事务已提交：逐个 await 回调，单个失败只记日志（见
    // runAfterCommitCallbacks），不让它变成 runAudited 的 reject，也不
    // fire-and-forget——Web 进程不能有跨请求的后台任务
    await runAfterCommitCallbacks(afterCommitCallbacks);
    return result;
  }

  /** record 与 runAudited 共用的写入：整批校验后一条 INSERT。 */
  private async insertValidated(
    entries: readonly AuditEntry[],
    executor: Db | Tx,
  ): Promise<void> {
    // 与内存实现同一套校验：动作码清单、操作人二选一、数据主体同空或
    // 同不空；CHECK 只兜直接 SQL 的写入
    for (const entry of entries) validateAuditEntry(entry);
    if (entries.length === 0) return;
    await executor
      .insert(schema.auditLog)
      .values(
        entries.map((entry) => ({
          actorKind: entry.actor.kind,
          actorUserId: entry.actor.kind === "user" ? entry.actor.userId : null,
          action: entry.action,
          subjectType: entry.subject?.type ?? null,
          subjectId: entry.subject?.id ?? null,
          objectType: entry.object?.type ?? null,
          objectId: entry.object?.id ?? null,
          scopeOrganizationId: entry.scopeOrganizationId ?? null,
          reason: entry.reason ?? null,
        })),
      );
  }

  async list(
    filter: AuditFilter,
    page: AuditLogPage,
  ): Promise<AuditLogListResult> {
    const conditions = [
      filter.actorUserId !== undefined
        ? eq(schema.auditLog.actorUserId, filter.actorUserId)
        : undefined,
      filter.subjectId !== undefined
        ? eq(schema.auditLog.subjectId, filter.subjectId)
        : undefined,
      filter.action !== undefined
        ? eq(schema.auditLog.action, filter.action)
        : undefined,
      // excludeActions 在存储层排除（count 与 rows 共用同一个 where）。
      // 空数组时不加条件：drizzle 对空数组的 notInArray 行为别依赖
      filter.excludeActions !== undefined && filter.excludeActions.length > 0
        ? notInArray(schema.auditLog.action, [...filter.excludeActions])
        : undefined,
      filter.from !== undefined
        ? gte(schema.auditLog.occurredAt, filter.from)
        : undefined,
      filter.to !== undefined
        ? lt(schema.auditLog.occurredAt, filter.to)
        : undefined,
    ].filter((condition) => condition !== undefined);
    const where = conditions.length > 0 ? and(...conditions) : undefined;
    const orderBy = [desc(schema.auditLog.occurredAt), desc(schema.auditLog.id)];

    // 页码 / 页大小不合法与越界一样按空页处理，total 照常返回
    const valid =
      Number.isInteger(page.page) &&
      page.page >= 1 &&
      Number.isInteger(page.pageSize) &&
      page.pageSize >= 1;
    const rows = valid
      ? await this.db
          .select({
            ...getTableColumns(schema.auditLog),
            total: sql<number>`cast(count(*) over () as int)`,
          })
          .from(schema.auditLog)
          .where(where)
          .orderBy(...orderBy)
          .limit(page.pageSize)
          .offset((page.page - 1) * page.pageSize)
      : [];

    if (rows.length > 0) {
      return {
        rows: rows.map(({ total: _total, ...row }) => recordFromRow(row)),
        total: rows[0]!.total,
      };
    }
    // 空页（筛选无匹配或页码越界）拿不到窗口总数，单独数一次
    const counted = await this.db
      .select({ total: sql<number>`cast(count(*) as int)` })
      .from(schema.auditLog)
      .where(where);
    return { rows: [], total: counted[0]!.total };
  }
}
