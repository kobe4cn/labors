import { and, asc, desc, eq, isNotNull, isNull, ne, sql } from "drizzle-orm";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import type { Pool } from "pg";

import type { NewLedgerEntry } from "../core/ledger";
import {
  type BadFaithFlagEvent,
  type BadFaithFlagFields,
  type BadFaithFlagRevocation,
  DisputeAlreadyExistsError,
  type DisputeEscalation,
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
type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
type DisputeRow = typeof schema.disputes.$inferSelect;

/**
 * Bad-faith Flag 写入用的双 int 形式 advisory lock 的命名空间（"BADF"
 * 四个字母的 ASCII 字节拼成，须在 int4 范围内）。按 Requester 一把锁：
 * 打标记与撤销都在锁内写事件，同一 Requester 事件的 seq 顺序与提交顺序
 * 一致（序列值在 INSERT 时分配、并发事务可能乱序提交），撤销的「读最后
 * 一条再写」也不会与并发的打标记交错。与 exclusive（EXCL）、PUSH、TRNS
 * 以及 claimJob 的单参数 hashtext(workerId) 处在不同键空间，互不排队。
 */
const BAD_FAITH_FLAG_LOCK_NAMESPACE = 0x4241_4446;

/** 拿住该 Requester 的 Bad-faith Flag 事务级锁（事务结束自动释放）。 */
async function lockFlagEventsOf(tx: Tx, requesterId: string): Promise<void> {
  await tx.execute(
    sql`select pg_advisory_xact_lock(${BAD_FAITH_FLAG_LOCK_NAMESPACE}, hashtext(${requesterId}))`,
  );
}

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
  if (row.escalatedBy !== null) record.escalatedBy = row.escalatedBy;
  if (row.escalatedAt !== null) record.escalatedAt = row.escalatedAt;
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
          escalatedBy: record.escalatedBy ?? null,
          escalatedAt: record.escalatedAt ?? null,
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

  /**
   * 条件提交裁决：前置是还没提交过（verdict_kind 为空），裁决终局后不再
   * 放行。db 传事务时与后续的标记事件同一事务。
   */
  private async setVerdict(
    db: Db | Tx,
    assignmentId: string,
    submission: DisputeVerdictSubmission,
  ): Promise<DisputeRecord | undefined> {
    const rows = await db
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

  async submitVerdict(
    assignmentId: string,
    submission: DisputeVerdictSubmission,
    flag?: BadFaithFlagFields,
  ): Promise<DisputeRecord | undefined> {
    if (!isPlausibleId(assignmentId)) return undefined;
    if (flag === undefined) {
      // 单句条件 UPDATE，不需要事务：并发下第二个 UPDATE 被行锁挡住，
      // 放行后重新判前置条件得 0 行，返回 undefined
      return this.setVerdict(this.db, assignmentId, submission);
    }
    // 带 Bad-faith 标记（#438 拆 1/3）：裁决提交与 flag 事件在同一个
    // 数据库事务里落库，不能出现裁决提交了标记没记（或反过来）。先拿该
    // Requester 的事件锁再写（seq 顺序见 BAD_FAITH_FLAG_LOCK_NAMESPACE）；
    // 条件 UPDATE 得 0 行（已提交过 / 记录不存在）就直接返回，不插事件。
    return this.db.transaction(async (tx) => {
      await lockFlagEventsOf(tx, flag.requesterId);
      const next = await this.setVerdict(tx, assignmentId, submission);
      if (next === undefined) return undefined;
      await tx.insert(schema.badFaithFlagEvents).values({
        requesterId: flag.requesterId,
        action: "flag",
        assignmentId,
        operatorId: submission.submittedBy,
        reason: flag.reason,
        at: submission.submittedAt,
      });
      return next;
    });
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

  async recordEscalation(
    assignmentId: string,
    escalation: DisputeEscalation,
  ): Promise<DisputeRecord | undefined> {
    if (!isPlausibleId(assignmentId)) return undefined;
    // 前置：还没交过终裁（escalated_at 为空，同一个 Dispute 只能一次）。
    // 并发下第二个 UPDATE 被行锁挡住，放行后重新判前置条件得 0 行，返回
    // undefined
    const rows = await this.db
      .update(schema.disputes)
      .set({
        escalatedBy: escalation.escalatedBy,
        escalatedAt: escalation.escalatedAt,
      })
      .where(
        and(
          eq(schema.disputes.assignmentId, assignmentId),
          isNull(schema.disputes.escalatedAt),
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
            // 四眼原则（#1512，#1608）：确认人不能是提交人。判断写进这条
            // 条件 UPDATE、不先读再写，与写确认留痕、记账是同一个原子
            // 操作。submitted_by 为 NULL 时 <> 的结果是 NULL，UPDATE 同样
            // 得 0 行：提交人不明按拒绝处理（fail-closed）；正常数据不会
            // 出现（submitVerdict 一定写提交人）。
            ne(schema.disputes.submittedBy, confirm.confirmedBy),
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

  async revokeBadFaithFlag(revocation: BadFaithFlagRevocation): Promise<boolean> {
    // 含 NUL 的 id 会让 PG 抛错：形状不合法按「不在标记状态」返回，不碰库
    if (!isPlausibleId(revocation.requesterId)) return false;
    // 先拿该 Requester 的事务级锁再「读最后一条事件、是 flag 才插 revoke」
    // （写法参照 postgres-repository.ts 的 exclusive）：并发的两次撤销、
    // 撤销与打标记都排成先后，不会读到旧状态后把后来打的标记一并撤掉。
    return this.db.transaction(async (tx) => {
      await lockFlagEventsOf(tx, revocation.requesterId);
      const last = await tx
        .select({ action: schema.badFaithFlagEvents.action })
        .from(schema.badFaithFlagEvents)
        .where(eq(schema.badFaithFlagEvents.requesterId, revocation.requesterId))
        .orderBy(desc(schema.badFaithFlagEvents.seq))
        .limit(1);
      if (last[0]?.action !== "flag") return false;
      await tx.insert(schema.badFaithFlagEvents).values({
        requesterId: revocation.requesterId,
        action: "revoke",
        assignmentId: null,
        operatorId: revocation.operatorId,
        reason: revocation.reason,
        at: revocation.at,
      });
      return true;
    });
  }

  async badFaithFlagEventsFor(requesterId: string): Promise<BadFaithFlagEvent[]> {
    if (!isPlausibleId(requesterId)) return [];
    // 一次查询：(requester_id, seq) 索引同时管过滤与排序，不随表变大
    // 全表扫（#1324 的证据页每个请求查一次）
    const rows = await this.db
      .select()
      .from(schema.badFaithFlagEvents)
      .where(eq(schema.badFaithFlagEvents.requesterId, requesterId))
      .orderBy(asc(schema.badFaithFlagEvents.seq));
    return rows.map((row) => ({
      seq: row.seq,
      requesterId: row.requesterId,
      action: row.action,
      assignmentId: row.assignmentId,
      operatorId: row.operatorId,
      reason: row.reason,
      at: row.at,
    }));
  }
}
