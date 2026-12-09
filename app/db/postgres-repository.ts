import { and, eq } from "drizzle-orm";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import type { Pool } from "pg";

import type { LedgerEntry, NewLedgerEntry } from "../core/ledger";
import type {
  Assignment,
  AssignmentStatus,
  CompletionEvidence,
  Job,
  NewJob,
  Payout,
  Repository,
  SystemState,
} from "../core/ports";
import * as schema from "./schema";

/**
 * Repository 的 PostgreSQL 适配器（ADR 0005）：Core 只依赖
 * app/core/ports.ts 的接口，Drizzle 只出现在 app/db/。行为对齐
 * InMemoryRepository，同一套契约用例（app/core/repository-contract.ts）
 * 两个实现都跑。
 *
 * Grab 与 Assignment 推进的原子性靠带条件的 UPDATE（不是先读后写）：
 * 并发的第二个事务会被行锁挡住，等第一个提交后重新检查条件、更新 0 行，
 * 于是只有一次成功。账本没有 update / delete（表级触发器强制只插入）。
 */

type Db = NodePgDatabase<typeof schema>;

type JobRow = typeof schema.jobs.$inferSelect;
type AssignmentRow = typeof schema.assignments.$inferSelect;
type LedgerRow = typeof schema.ledgerEntries.$inferSelect;
type PayoutRow = typeof schema.payouts.$inferSelect;

function jobFromRow(row: JobRow): Job {
  return {
    id: row.id,
    requesterId: row.requesterId,
    title: row.title,
    description: row.description,
    price: row.price,
    timeWindow: { start: row.timeWindowStart, end: row.timeWindowEnd },
    status: row.status,
    publishedAt: row.publishedAt,
  };
}

function assignmentFromRow(row: AssignmentRow): Assignment {
  const assignment: Assignment = {
    id: row.id,
    jobId: row.jobId,
    workerId: row.workerId,
    requesterId: row.requesterId,
    status: row.status,
    grabbedAt: row.grabbedAt,
    variations: row.variations,
  };
  // 可空列是 NULL 就不放键，与 fake 的返回形状一致（契约用 toEqual 比较）。
  if (row.checkedInAt !== null) assignment.checkedInAt = row.checkedInAt;
  if (row.beforePhotoRef !== null) assignment.beforePhotoRef = row.beforePhotoRef;
  if (row.evidence !== null) assignment.evidence = evidenceFromJson(row.evidence);
  if (row.acceptedAt !== null) assignment.acceptedAt = row.acceptedAt;
  return assignment;
}

/** jsonb 里没有 Date：evidence.submittedAt 读回来是字符串，要转回 Date。 */
function evidenceFromJson(value: CompletionEvidence): CompletionEvidence {
  return { ...value, submittedAt: new Date(value.submittedAt) };
}

function ledgerEntryFromRow(row: LedgerRow): LedgerEntry {
  const entry: LedgerEntry = {
    id: row.id,
    at: row.at,
    from: row.fromAccount,
    to: row.toAccount,
    amount: row.amount,
    memo: row.memo,
  };
  if (row.jobId !== null) entry.jobId = row.jobId;
  return entry;
}

function payoutFromRow(row: PayoutRow): Payout {
  return {
    id: row.id,
    at: row.at,
    operatorId: row.operatorId,
    lines: row.lines,
  };
}

export class PostgresRepository implements Repository {
  private readonly db: Db;

  constructor(pool: Pool) {
    this.db = drizzle(pool, { schema });
  }

  async saveJob(job: NewJob): Promise<Job> {
    const rows = await this.db
      .insert(schema.jobs)
      .values({
        id: crypto.randomUUID(),
        requesterId: job.requesterId,
        title: job.title,
        description: job.description,
        price: job.price,
        timeWindowStart: job.timeWindow.start,
        timeWindowEnd: job.timeWindow.end,
        status: job.status,
        publishedAt: job.publishedAt,
      })
      .returning();
    return jobFromRow(rows[0]);
  }

  async getJob(id: string): Promise<Job | undefined> {
    const rows = await this.db
      .select()
      .from(schema.jobs)
      .where(eq(schema.jobs.id, id));
    return rows.length === 0 ? undefined : jobFromRow(rows[0]);
  }

  async listJobs(): Promise<Job[]> {
    // seq 是插入序号（bigserial），对齐 fake 的「保存顺序即列表顺序」。
    const rows = await this.db.select().from(schema.jobs).orderBy(schema.jobs.seq);
    return rows.map(jobFromRow);
  }

  async updateJob(job: Job): Promise<Job> {
    const rows = await this.db
      .update(schema.jobs)
      .set({
        requesterId: job.requesterId,
        title: job.title,
        description: job.description,
        price: job.price,
        timeWindowStart: job.timeWindow.start,
        timeWindowEnd: job.timeWindow.end,
        status: job.status,
        publishedAt: job.publishedAt,
      })
      .where(eq(schema.jobs.id, job.id))
      .returning();
    if (rows.length === 0) {
      throw new Error(`job ${job.id} not found`);
    }
    return jobFromRow(rows[0]);
  }

  async claimJob(
    jobId: string,
    workerId: string,
    at: Date,
  ): Promise<Assignment | undefined> {
    return this.db.transaction(async (tx) => {
      // 条件 UPDATE 抢占：只有仍为 open 才置为 grabbed，
      // 并发的第二次会更新 0 行而失败（ADR 0005）。
      const grabbed = await tx
        .update(schema.jobs)
        .set({ status: "grabbed" })
        .where(and(eq(schema.jobs.id, jobId), eq(schema.jobs.status, "open")))
        .returning({ requesterId: schema.jobs.requesterId });
      if (grabbed.length === 0) {
        return undefined;
      }
      const rows = await tx
        .insert(schema.assignments)
        .values({
          id: crypto.randomUUID(),
          jobId,
          workerId,
          requesterId: grabbed[0].requesterId,
          status: "grabbed",
          grabbedAt: at,
          variations: [],
        })
        .returning();
      return assignmentFromRow(rows[0]);
    });
  }

  async getAssignment(id: string): Promise<Assignment | undefined> {
    const rows = await this.db
      .select()
      .from(schema.assignments)
      .where(eq(schema.assignments.id, id));
    return rows.length === 0 ? undefined : assignmentFromRow(rows[0]);
  }

  async transitionAssignment(
    next: Assignment,
    expectedStatus: AssignmentStatus,
  ): Promise<Assignment | undefined> {
    const rows = await this.db
      .update(schema.assignments)
      .set({
        jobId: next.jobId,
        workerId: next.workerId,
        requesterId: next.requesterId,
        status: next.status,
        grabbedAt: next.grabbedAt,
        checkedInAt: next.checkedInAt ?? null,
        beforePhotoRef: next.beforePhotoRef ?? null,
        evidence: next.evidence ?? null,
        variations: next.variations,
        acceptedAt: next.acceptedAt ?? null,
      })
      .where(
        and(
          eq(schema.assignments.id, next.id),
          eq(schema.assignments.status, expectedStatus),
        ),
      )
      .returning();
    return rows.length === 0 ? undefined : assignmentFromRow(rows[0]);
  }

  async listAssignments(): Promise<Assignment[]> {
    const rows = await this.db
      .select()
      .from(schema.assignments)
      .orderBy(schema.assignments.seq);
    return rows.map(assignmentFromRow);
  }

  async appendLedgerEntry(entry: NewLedgerEntry): Promise<LedgerEntry> {
    const rows = await this.db
      .insert(schema.ledgerEntries)
      .values({
        id: crypto.randomUUID(),
        at: entry.at,
        fromAccount: entry.from,
        toAccount: entry.to,
        amount: entry.amount,
        jobId: entry.jobId ?? null,
        memo: entry.memo,
      })
      .returning();
    return ledgerEntryFromRow(rows[0]);
  }

  async listLedgerEntries(): Promise<LedgerEntry[]> {
    const rows = await this.db
      .select()
      .from(schema.ledgerEntries)
      .orderBy(schema.ledgerEntries.seq);
    return rows.map(ledgerEntryFromRow);
  }

  async savePayout(payout: Omit<Payout, "id">): Promise<Payout> {
    const rows = await this.db
      .insert(schema.payouts)
      .values({
        id: crypto.randomUUID(),
        at: payout.at,
        operatorId: payout.operatorId,
        lines: payout.lines,
      })
      .returning();
    return payoutFromRow(rows[0]);
  }

  async listPayouts(): Promise<Payout[]> {
    const rows = await this.db
      .select()
      .from(schema.payouts)
      .orderBy(schema.payouts.seq);
    return rows.map(payoutFromRow);
  }

  async getSystemState(): Promise<SystemState | undefined> {
    const rows = await this.db
      .select()
      .from(schema.systemState)
      .where(eq(schema.systemState.id, 1));
    return rows.length === 0
      ? undefined
      : { lastAdvancedAt: rows[0].lastAdvancedAt };
  }

  async saveSystemState(state: SystemState): Promise<void> {
    // 单行表（id=1，CHECK 约束）：upsert 覆盖 lastAdvancedAt。
    await this.db
      .insert(schema.systemState)
      .values({ id: 1, lastAdvancedAt: state.lastAdvancedAt })
      .onConflictDoUpdate({
        target: schema.systemState.id,
        set: { lastAdvancedAt: state.lastAdvancedAt },
      });
  }
}
