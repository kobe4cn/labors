import { and, asc, eq, isNotNull, isNull, sql } from "drizzle-orm";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import type { Pool } from "pg";

import type { NewLedgerEntry } from "../core/ledger";
import {
  DisputeAlreadyExistsError,
  type DisputeLossEvent,
  type DisputeRaiseFields,
  type DisputeRecord,
  type DisputeReworkOrder,
  DisputeStateError,
  type DisputeStore,
  type DisputeVerdictConfirmation,
  type DisputeVerdictSubmission,
} from "../core/dispute";
import { isPlausibleId } from "../core/ids";
import * as schema from "./schema";
import { isUniqueViolationOn, ledgerValues } from "./postgres-repository";

/**
 * DisputeStore 的 PostgreSQL 适配器（ADR 0005：Drizzle 只出现在 app/db/）。
 * 行为对齐 InMemoryDisputeStore：listAll 按 seq（插入顺序）返回；条件更新
 * 按返回行数判断成败（#325 先例：形状不对的 id 不碰数据库，含 NUL 的 id
 * 会让 PG 抛 500）。「每个 Assignment 至多一条 Dispute」的并发最终防线是
 * assignment_id 主键，插入撞 23505 转成与内存实现相同的业务错误。前置
 * 条件只比「已提交 / 已确认」的单向状态位（见 DisputeStore 端口注释），
 * 不需要防同一状态两次出现。
 */

type Db = NodePgDatabase<typeof schema>;
type DisputeRow = typeof schema.disputes.$inferSelect;

function recordFromRow(row: DisputeRow): DisputeRecord {
  // 可空列 NULL 表示没有该值，读回时不带该键（对齐内存实现，写法同
  // postgres-warranty-claim-store.ts 的 claimFromRow）。statement 是
  // jsonb（LocalizedText），里面没有 Date，不需要转回。
  const record: DisputeRecord = {
    assignmentId: row.assignmentId,
    jobId: row.jobId,
    photoRefs: [...row.photoRefs],
  };
  if (row.raisedBy !== null) record.raisedBy = row.raisedBy;
  if (row.statement !== null) record.statement = row.statement;
  if (row.reworkOrderedBy !== null) record.reworkOrderedBy = row.reworkOrderedBy;
  if (row.reworkOrderedAt !== null) record.reworkOrderedAt = row.reworkOrderedAt;
  if (row.verdictKind !== null) record.verdictKind = row.verdictKind;
  if (row.workerBps !== null) record.workerBps = row.workerBps;
  if (row.submittedBy !== null) record.submittedBy = row.submittedBy;
  if (row.submittedAt !== null) record.submittedAt = row.submittedAt;
  if (row.confirmedBy !== null) record.confirmedBy = row.confirmedBy;
  if (row.confirmedAt !== null) record.confirmedAt = row.confirmedAt;
  if (row.resolvedAt !== null) record.resolvedAt = row.resolvedAt;
  return record;
}

export class PostgresDisputeStore implements DisputeStore {
  private readonly db: Db;

  constructor(pool: Pool) {
    this.db = drizzle(pool, { schema });
  }

  async get(assignmentId: string): Promise<DisputeRecord | undefined> {
    if (!isPlausibleId(assignmentId)) return undefined;
    const rows = await this.db
      .select()
      .from(schema.disputes)
      .where(eq(schema.disputes.assignmentId, assignmentId));
    return rows[0] === undefined ? undefined : recordFromRow(rows[0]);
  }

  // photo_refs 是 jsonb（不是 text[]），不能用 = ANY；@> jsonb_build_array
  // 做包含判断（jsonb 数组包含 = 元素完整相等，与内存实现逐条相等一致）。
  // ref 走参数绑定，不拼字符串。每个请求固定 1 次查询（#236）。
  async findByPhotoRef(ref: string): Promise<DisputeRecord | undefined> {
    const rows = await this.db
      .select()
      .from(schema.disputes)
      .where(
        sql`${schema.disputes.photoRefs} @> jsonb_build_array(${ref}::text)`,
      )
      .limit(1);
    return rows[0] === undefined ? undefined : recordFromRow(rows[0]);
  }

  async create(record: DisputeRecord): Promise<DisputeRecord> {
    try {
      const rows = await this.db
        .insert(schema.disputes)
        .values({
          assignmentId: record.assignmentId,
          jobId: record.jobId,
          raisedBy: record.raisedBy ?? null,
          statement: record.statement ?? null,
          photoRefs: [...record.photoRefs],
          reworkOrderedBy: record.reworkOrderedBy ?? null,
          reworkOrderedAt: record.reworkOrderedAt ?? null,
          verdictKind: record.verdictKind ?? null,
          workerBps: record.workerBps ?? null,
          submittedBy: record.submittedBy ?? null,
          submittedAt: record.submittedAt ?? null,
          confirmedBy: record.confirmedBy ?? null,
          confirmedAt: record.confirmedAt ?? null,
          resolvedAt: record.resolvedAt ?? null,
        })
        .returning();
      return recordFromRow(rows[0]);
    } catch (error) {
      // 并发下同一 Assignment 两条记录同时插入：主键只放一条过
      if (isUniqueViolationOn(error, "disputes_pkey")) {
        throw new DisputeAlreadyExistsError(record.assignmentId);
      }
      throw error;
    }
  }

  async listAll(): Promise<DisputeRecord[]> {
    const rows = await this.db
      .select()
      .from(schema.disputes)
      .orderBy(asc(schema.disputes.seq));
    return rows.map(recordFromRow);
  }

  async recordRaise(
    assignmentId: string,
    fields: DisputeRaiseFields,
  ): Promise<DisputeRecord> {
    if (!isPlausibleId(assignmentId)) {
      // 含 NUL 的 id 会让 PG 抛 500，先挡成业务错误（不碰数据库）
      throw new DisputeStateError(assignmentId, "assignment id is not plausible");
    }
    // upsert（#657）：insert … on conflict (assignment_id) do update 写法同
    // create。正常路径命令层刚把 Assignment 推进 disputed、记录还不存在
    //（走 insert）；并发或记录已由 ensure 惰性建出时补写三个字段。
    const rows = await this.db
      .insert(schema.disputes)
      .values({
        assignmentId,
        jobId: fields.jobId,
        raisedBy: fields.raisedBy,
        statement: fields.statement,
        photoRefs: [...fields.photoRefs],
      })
      .onConflictDoUpdate({
        target: schema.disputes.assignmentId,
        set: {
          raisedBy: fields.raisedBy,
          statement: fields.statement,
          photoRefs: [...fields.photoRefs],
        },
      })
      .returning();
    return recordFromRow(rows[0]!);
  }

  async submitVerdict(
    assignmentId: string,
    submission: DisputeVerdictSubmission,
  ): Promise<DisputeRecord | undefined> {
    if (!isPlausibleId(assignmentId)) return undefined;
    // 前置：还没提交过（verdict_kind 为空），裁决终局后不再放行
    const rows = await this.db
      .update(schema.disputes)
      .set({
        verdictKind: submission.verdictKind,
        workerBps: submission.workerBps ?? null,
        submittedBy: submission.submittedBy,
        submittedAt: submission.submittedAt,
      })
      .where(
        and(
          eq(schema.disputes.assignmentId, assignmentId),
          isNull(schema.disputes.verdictKind),
        ),
      )
      .returning();
    return rows[0] === undefined ? undefined : recordFromRow(rows[0]);
  }

  async orderRework(
    assignmentId: string,
    order: DisputeReworkOrder,
  ): Promise<DisputeRecord | undefined> {
    if (!isPlausibleId(assignmentId)) return undefined;
    // 前置：还没下过 Rework（rework_ordered_at 为空，同一个 Dispute 只能
    // 一次）且没提交过任何裁决（verdict_kind 为空）。并发下第二个
    // UPDATE 被行锁挡住，放行后重新判前置条件得 0 行，返回 undefined
    const rows = await this.db
      .update(schema.disputes)
      .set({
        reworkOrderedBy: order.reworkOrderedBy,
        reworkOrderedAt: order.reworkOrderedAt,
      })
      .where(
        and(
          eq(schema.disputes.assignmentId, assignmentId),
          isNull(schema.disputes.reworkOrderedAt),
          isNull(schema.disputes.verdictKind),
        ),
      )
      .returning();
    return rows[0] === undefined ? undefined : recordFromRow(rows[0]);
  }

  async clearReworkOrder(
    assignmentId: string,
    order: DisputeReworkOrder,
  ): Promise<boolean> {
    if (!isPlausibleId(assignmentId)) return false;
    // 条件带上 who 与 when（只撤回同一次写下的留痕，防 ABA），且之后没
    // 提交过裁决；并发下别的写入改过留痕时得 0 行，返回 false。
    const rows = await this.db
      .update(schema.disputes)
      .set({ reworkOrderedBy: null, reworkOrderedAt: null })
      .where(
        and(
          eq(schema.disputes.assignmentId, assignmentId),
          eq(schema.disputes.reworkOrderedBy, order.reworkOrderedBy),
          eq(schema.disputes.reworkOrderedAt, order.reworkOrderedAt),
          isNull(schema.disputes.verdictKind),
        ),
      )
      .returning({ assignmentId: schema.disputes.assignmentId });
    return rows[0] !== undefined;
  }

  async confirmWithEntries(
    assignmentId: string,
    confirm: DisputeVerdictConfirmation,
    entries: readonly NewLedgerEntry[],
    lossEvent?: DisputeLossEvent,
  ): Promise<DisputeRecord | undefined> {
    if (!isPlausibleId(assignmentId)) return undefined;
    // 确认留痕与账本分录在同一个数据库事务里落库（安全与部署约定：
    // 不能确认了账没记）。并发下第二个事务的 UPDATE 被行锁挡住，放行后
    // 重新判前置条件（已确认）得 0 行，直接返回 undefined，不会重复记账；
    // 败诉事件（#437）也在同一事务里：主键去重只是兜底，正常路径唯一
    // 的写入机会就在这个条件 UPDATE 成功之后。
    return this.db.transaction(async (tx) => {
      const rows = await tx
        .update(schema.disputes)
        .set({
          confirmedBy: confirm.confirmedBy,
          confirmedAt: confirm.confirmedAt,
          resolvedAt: confirm.resolvedAt,
        })
        .where(
          and(
            eq(schema.disputes.assignmentId, assignmentId),
            isNotNull(schema.disputes.submittedAt),
            isNull(schema.disputes.confirmedAt),
          ),
        )
        .returning();
      if (rows[0] === undefined) return undefined;
      for (const entry of entries) {
        await tx.insert(schema.ledgerEntries).values(ledgerValues(entry));
      }
      if (lossEvent !== undefined) {
        await tx.insert(schema.disputeLossEvents).values({
          assignmentId: lossEvent.assignmentId,
          workerId: lossEvent.workerId,
          at: lossEvent.at,
        });
      }
      return recordFromRow(rows[0]);
    });
  }

  async lossEventsForWorker(workerId: string): Promise<DisputeLossEvent[]> {
    if (!isPlausibleId(workerId)) return [];
    const rows = await this.db
      .select()
      .from(schema.disputeLossEvents)
      .where(eq(schema.disputeLossEvents.workerId, workerId))
      .orderBy(asc(schema.disputeLossEvents.seq));
    return rows.map((row) => ({
      workerId: row.workerId,
      assignmentId: row.assignmentId,
      at: row.at,
    }));
  }
}
