import { and, eq, inArray, like, sql } from "drizzle-orm";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import type { Pool } from "pg";

import {
  OPEN_WARRANTY_CLAIM_STATUSES,
  GuaranteeAmountError,
  WarrantyClaimAlreadyOpenError,
  guaranteePaidForJob,
  type GuaranteeCap,
  type NewWarrantyClaim,
  type WarrantyClaim,
  type WarrantyClaimStatus,
  type WarrantyClaimStore,
  type WarrantyClaimUpdate,
} from "../core/warranty-claim";
import type { NewLedgerEntry } from "../core/ledger";
import { isPlausibleId } from "../core/ids";
import * as schema from "./schema";
import { isUniqueViolationOn } from "./postgres-repository";

/**
 * WarrantyClaimStore 的 PostgreSQL 适配器（ADR 0005：Drizzle 只出现在
 * app/db/）。行为对齐 InMemoryWarrantyClaimStore：listByStatuses 按 seq
 * （插入顺序）返回；条件更新按返回行数判断成败（#325 先例：形状不对的
 * id 不碰数据库，含 NUL 的 id 会让 PG 抛 500）。「同一 Assignment 至多
 * 一张未结 Claim」的并发最终防线是迁移 0014 的 partial unique index，
 * 插入撞 23505 转成与内存实现相同的业务错误。
 */

type Db = NodePgDatabase<typeof schema>;
type WarrantyClaimRow = typeof schema.warrantyClaims.$inferSelect;

function claimFromRow(row: WarrantyClaimRow): WarrantyClaim {
  // 可空时间列 NULL 表示没有该时间戳，读回时不带该键（对齐内存实现，
  // 写法同 postgres-repository.ts 的 checkedInAt）。
  const claim: WarrantyClaim = {
    id: row.id,
    assignmentId: row.assignmentId,
    jobId: row.jobId,
    requesterId: row.requesterId,
    workerId: row.workerId,
    // description 是 jsonb（LocalizedText），里面没有 Date，不需要转回。
    description: row.description,
    status: row.status,
    raisedAt: row.raisedAt,
  };
  if (row.respondedAt !== null) claim.respondedAt = row.respondedAt;
  if (row.repairSubmittedAt !== null) {
    claim.repairSubmittedAt = row.repairSubmittedAt;
  }
  if (row.closedAt !== null) claim.closedAt = row.closedAt;
  return claim;
}

/** 只写本次流转提供的列；其余列不可变（见 WarrantyClaimUpdate）。 */
function columnsOf(update: WarrantyClaimUpdate) {
  const columns: Partial<typeof schema.warrantyClaims.$inferInsert> = {
    status: update.status,
  };
  if (update.respondedAt !== undefined) {
    columns.respondedAt = update.respondedAt;
  }
  if (update.repairSubmittedAt !== undefined) {
    columns.repairSubmittedAt = update.repairSubmittedAt;
  }
  if (update.closedAt !== undefined) {
    columns.closedAt = update.closedAt;
  }
  return columns;
}

/**
 * ledger_entries 的列映射：私有复制自 postgres-repository.ts 的
 * ledgerValues（那边不是导出的，也不为本票扩大它的可见性）。
 */
function ledgerValues(entry: NewLedgerEntry) {
  return {
    id: crypto.randomUUID(),
    at: entry.at,
    fromAccount: entry.from,
    toAccount: entry.to,
    amount: entry.amount,
    jobId: entry.jobId ?? null,
    memo: entry.memo,
  };
}

export class PostgresWarrantyClaimStore implements WarrantyClaimStore {
  private readonly db: Db;

  constructor(pool: Pool) {
    this.db = drizzle(pool, { schema });
  }

  async insert(claim: NewWarrantyClaim): Promise<WarrantyClaim> {
    try {
      const rows = await this.db
        .insert(schema.warrantyClaims)
        .values({
          id: crypto.randomUUID(),
          assignmentId: claim.assignmentId,
          jobId: claim.jobId,
          requesterId: claim.requesterId,
          workerId: claim.workerId,
          description: claim.description,
          status: claim.status,
          raisedAt: claim.raisedAt,
          respondedAt: claim.respondedAt,
          repairSubmittedAt: claim.repairSubmittedAt,
          closedAt: claim.closedAt,
        })
        .returning();
      return claimFromRow(rows[0]);
    } catch (error) {
      // 并发下两张未结 Claim 同时插入：partial unique index 只放一张过
      if (isUniqueViolationOn(error, "warranty_claims_one_open_per_assignment")) {
        throw new WarrantyClaimAlreadyOpenError(claim.assignmentId);
      }
      throw error;
    }
  }

  async get(id: string): Promise<WarrantyClaim | undefined> {
    if (!isPlausibleId(id)) return undefined;
    const rows = await this.db
      .select()
      .from(schema.warrantyClaims)
      .where(eq(schema.warrantyClaims.id, id));
    return rows[0] === undefined ? undefined : claimFromRow(rows[0]);
  }

  async transition(
    id: string,
    expected: readonly WarrantyClaimStatus[],
    update: WarrantyClaimUpdate,
  ): Promise<WarrantyClaim | undefined> {
    if (!isPlausibleId(id) || expected.length === 0) return undefined;
    const rows = await this.db
      .update(schema.warrantyClaims)
      .set(columnsOf(update))
      .where(
        and(
          eq(schema.warrantyClaims.id, id),
          // 前置状态条件防并发覆盖（ABA 见端口注释）
          inArray(schema.warrantyClaims.status, [...expected]),
        ),
      )
      .returning();
    return rows[0] === undefined ? undefined : claimFromRow(rows[0]);
  }

  async transitionWithEntries(
    id: string,
    expected: readonly WarrantyClaimStatus[],
    update: WarrantyClaimUpdate,
    entries: readonly NewLedgerEntry[],
    cap?: GuaranteeCap,
  ): Promise<WarrantyClaim | undefined> {
    if (!isPlausibleId(id) || expected.length === 0) return undefined;
    // Claim 状态与账本条目在同一个数据库事务里落库（安全与部署约定：
    // 不能状态变了账没记）。并发下第二个事务的 UPDATE 被行锁挡住，放行
    // 后重新判前置条件得 0 行，直接返回 undefined，不会重复记账。
    return this.db.transaction(async (tx) => {
      if (cap !== undefined) {
        // 同一 Job 的累计上限（#421）要防「两张 Claim 并发各赔一次」：
        // 先锁 Claim 对应的 Assignment 行（job_id unique，锁 Assignment
        // 等于锁 Job），同一 Job 的并发赔付在这里排队。不能反过来用 jobId
        // 锁 jobs 行：契约种子没有那一行，且账本按 Claim 的 jobId 过滤
        // （与写账一致）。
        const claimRows = await tx
          .select({ assignmentId: schema.warrantyClaims.assignmentId })
          .from(schema.warrantyClaims)
          .where(eq(schema.warrantyClaims.id, id));
        if (claimRows[0] === undefined) return undefined;
        await tx
          .select({ id: schema.assignments.id })
          .from(schema.assignments)
          .where(eq(schema.assignments.id, claimRows[0].assignmentId))
          .for("update");
      }
      // 拿到锁后先做带前置状态的条件 UPDATE，再查上限：状态不符时一律
      // 返回 undefined（与内存实现「先查状态、再查上限」一致），不会因为
      // 先到的事务已把账赔满而误抛 GuaranteeAmountError（#454 评审）。
      const rows = await tx
        .update(schema.warrantyClaims)
        .set(columnsOf(update))
        .where(
          and(
            eq(schema.warrantyClaims.id, id),
            inArray(schema.warrantyClaims.status, [...expected]),
          ),
        )
        .returning();
      if (rows[0] === undefined) return undefined;
      if (cap !== undefined) {
        // 仍在同一事务、同一把锁内：READ COMMITTED 每条语句取新快照，
        // sum 读到先提交事务已落的账，合计不会超上限。超了就抛错，
        // 事务回滚，上面的状态 UPDATE 一并撤销。
        // 过滤条件与 guaranteePaidForJob 同一份（GUARANTEE →
        // REQUESTER:*；#332 平台出资落地后两边一起改）。
        const sumRows = await tx
          .select({
            total: sql<string>`coalesce(sum(${schema.ledgerEntries.amount}), 0)`,
          })
          .from(schema.ledgerEntries)
          .where(
            and(
              eq(schema.ledgerEntries.fromAccount, "GUARANTEE"),
              like(schema.ledgerEntries.toAccount, "REQUESTER:%"),
              eq(schema.ledgerEntries.jobId, cap.jobId),
            ),
          );
        const paidSoFar = Number(sumRows[0]?.total ?? 0);
        if (paidSoFar + guaranteePaidForJob(entries, cap.jobId) > cap.limit) {
          throw new GuaranteeAmountError(
            `job ${cap.jobId} already paid ${paidSoFar} cents; this payout would exceed the per-job cap ${cap.limit}`,
          );
        }
      }
      for (const entry of entries) {
        await tx.insert(schema.ledgerEntries).values(ledgerValues(entry));
      }
      return claimFromRow(rows[0]);
    });
  }

  async findOpenByAssignment(
    assignmentId: string,
  ): Promise<WarrantyClaim | undefined> {
    if (!isPlausibleId(assignmentId)) return undefined;
    const rows = await this.db
      .select()
      .from(schema.warrantyClaims)
      .where(
        and(
          eq(schema.warrantyClaims.assignmentId, assignmentId),
          inArray(
            schema.warrantyClaims.status,
            [...OPEN_WARRANTY_CLAIM_STATUSES],
          ),
        ),
      )
      .orderBy(schema.warrantyClaims.seq);
    return rows[0] === undefined ? undefined : claimFromRow(rows[0]);
  }

  async listByStatuses(
    statuses: readonly WarrantyClaimStatus[],
  ): Promise<WarrantyClaim[]> {
    if (statuses.length === 0) return [];
    const rows = await this.db
      .select()
      .from(schema.warrantyClaims)
      .where(inArray(schema.warrantyClaims.status, [...statuses]))
      .orderBy(schema.warrantyClaims.seq);
    return rows.map(claimFromRow);
  }
}
