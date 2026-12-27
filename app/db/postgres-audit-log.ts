import { and, desc, eq, getTableColumns, gte, lt, sql } from "drizzle-orm";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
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
} from "../core/audit-log";
import * as schema from "./schema";

/**
 * AuditLog 的 PostgreSQL 适配器（ADR 0005：Drizzle 只出现在 app/db/）。
 * 行为对齐 InMemoryAuditLog：record 整批先校验再一条 INSERT 写入（一条
 * 不合法整批拒绝，CHECK 兜底直接 SQL 的写入）；occurred_at、id 由数据库
 * now() / gen_random_uuid() 写入，同批全行同一时刻。list 按 occurred_at
 * desc、同刻按 id desc 排序，一条查询带 count(*) over () 拿 total（查库
 * 次数固定，不随数据量增长；整页为空时窗口拿不到总数，改发一条 count）。
 */

type Db = NodePgDatabase<typeof schema>;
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
    // 与内存实现同一套校验：动作码清单、操作人二选一、数据主体同空或
    // 同不空；CHECK 只兜直接 SQL 的写入
    for (const entry of entries) validateAuditEntry(entry);
    if (entries.length === 0) return;
    await this.db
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
