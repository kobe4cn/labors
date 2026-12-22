import { and, asc, desc, eq, inArray, or } from "drizzle-orm";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import type { Pool } from "pg";

import {
  type IdentityVerification,
  missingCiphertextOf,
  type IdentityVerificationReview,
  type IdentityVerificationStore,
  type IdentityVerificationSubmission,
  type IdentityVerificationWriteResult,
} from "../core/identity-verification";
import { isPlausibleId } from "../core/ids";
import { isValidPhotoRef } from "../photos/photo-ref";
import * as schema from "./schema";
import { isUniqueViolationOn, redactedDbError } from "./postgres-repository";

/**
 * IdentityVerificationStore 的 PostgreSQL 适配器（ADR 0005：Drizzle 只
 * 出现在 app/db/）。行为对齐 InMemoryIdentityVerificationStore：列表按
 * seq 返回；「同一 Worker 至多一条 pending」的并发最终防线是部分唯一
 * 索引，插入撞 23505 转成与内存实现相同的 already-pending 结果；
 * review 用「WHERE id AND status='pending'」的条件更新，影响 0 行时再
 * 区分 not-found 与 not-pending。id 形状不对（含 NUL 的路由参数会让 PG
 * 抛 invalid byte sequence 的 500）按「没有」处理（#325 口径）。
 */

type Db = NodePgDatabase<typeof schema>;
type Row = typeof schema.workerIdentityVerifications.$inferSelect;

function recordFromRow(row: Row): IdentityVerification {
  // 可空列 NULL 表示没有该值，读回时不带该键（对齐内存实现）。
  const record: IdentityVerification = {
    id: row.id,
    workerId: row.workerId,
    documentType: row.documentType,
    expiresOn: row.expiresOn,
    idPhotoRef: row.idPhotoRef,
    selfieRef: row.selfieRef,
    status: row.status,
    submittedAt: row.submittedAt,
    seq: row.seq,
  };
  if (row.rejectReason !== null) record.rejectReason = row.rejectReason;
  if (row.reviewedBy !== null) record.reviewedBy = row.reviewedBy;
  if (row.reviewedAt !== null) record.reviewedAt = row.reviewedAt;
  if (row.idPhotoDeletedAt !== null) record.idPhotoDeletedAt = row.idPhotoDeletedAt;
  if (row.legalNameEnc !== null) record.legalNameEnc = row.legalNameEnc;
  if (row.idNumberEnc !== null) record.idNumberEnc = row.idNumberEnc;
  return record;
}

export class PostgresIdentityVerificationStore implements IdentityVerificationStore {
  private readonly db: Db;

  constructor(pool: Pool) {
    this.db = drizzle(pool, { schema });
  }

  async submit(
    input: IdentityVerificationSubmission,
  ): Promise<IdentityVerificationWriteResult> {
    try {
      const rows = await this.db
        .insert(schema.workerIdentityVerifications)
        .values({
          id: input.id,
          workerId: input.workerId,
          documentType: input.documentType,
          expiresOn: input.expiresOn,
          idPhotoRef: input.idPhotoRef,
          selfieRef: input.selfieRef,
          status: "pending",
          submittedAt: input.submittedAt,
        })
        .returning();
      return { ok: true, record: recordFromRow(rows[0]) };
    } catch (error) {
      if (
        isUniqueViolationOn(
          error,
          "worker_identity_verifications_one_pending_per_worker",
        )
      ) {
        return { ok: false, error: "already-pending" };
      }
      // 原始 DrizzleQueryError 的 message / stack 带证件照 ref（#1307）。
      throw redactedDbError("submitIdentityVerification", error);
    }
  }

  async latestFor(workerId: string): Promise<IdentityVerification | undefined> {
    if (!isPlausibleId(workerId)) return undefined;
    const rows = await this.db
      .select()
      .from(schema.workerIdentityVerifications)
      .where(eq(schema.workerIdentityVerifications.workerId, workerId))
      .orderBy(desc(schema.workerIdentityVerifications.seq))
      .limit(1);
    return rows[0] === undefined ? undefined : recordFromRow(rows[0]);
  }

  async listPending(): Promise<IdentityVerification[]> {
    const rows = await this.db
      .select()
      .from(schema.workerIdentityVerifications)
      .where(eq(schema.workerIdentityVerifications.status, "pending"))
      .orderBy(asc(schema.workerIdentityVerifications.seq));
    return rows.map(recordFromRow);
  }

  async review(
    id: string,
    review: IdentityVerificationReview,
  ): Promise<IdentityVerificationWriteResult> {
    // 入参校验先于查库（对齐内存实现）：缺密文的通过一律 missing-ciphertext。
    const missing = missingCiphertextOf(review);
    if (missing !== undefined) return { ok: false, error: missing };
    if (!isPlausibleId(id)) return { ok: false, error: "not-found" };
    // 驳回时不存密文（传入的密文一律不落库），通过时才写两项密文。
    const changes = review.verified
      ? {
          status: "verified" as const,
          reviewedBy: review.reviewerId,
          reviewedAt: review.at,
          legalNameEnc: review.legalNameEnc,
          idNumberEnc: review.idNumberEnc,
          rejectReason: null,
        }
      : {
          status: "rejected" as const,
          reviewedBy: review.reviewerId,
          reviewedAt: review.at,
          rejectReason: review.reason ?? null,
          legalNameEnc: null,
          idNumberEnc: null,
        };
    let rows: Row[];
    try {
      rows = await this.db
        .update(schema.workerIdentityVerifications)
        .set(changes)
        .where(
          and(
            eq(schema.workerIdentityVerifications.id, id),
            eq(schema.workerIdentityVerifications.status, "pending"),
          ),
        )
        .returning();
    } catch (error) {
      // 原始 DrizzleQueryError 的 message / stack 带两项密文（#1307）。
      throw redactedDbError("reviewIdentityVerification", error);
    }
    if (rows[0] !== undefined) return { ok: true, record: recordFromRow(rows[0]) };
    // 条件更新影响 0 行：记录不存在，或已终态（另一事务先审完）。
    const existing = await this.db
      .select({ id: schema.workerIdentityVerifications.id })
      .from(schema.workerIdentityVerifications)
      .where(eq(schema.workerIdentityVerifications.id, id))
      .limit(1);
    return existing[0] === undefined
      ? { ok: false, error: "not-found" }
      : { ok: false, error: "not-pending" };
  }

  async findByPhotoRef(
    ref: string,
  ): Promise<{ record: IdentityVerification; kind: "id" | "selfie" } | null> {
    // ref 形状不对（含 NUL 会让 PG 抛 invalid byte sequence 的 500）按
    // 「没有」处理（#325 口径）。用 isValidPhotoRef 而不是 isPlausibleId：
    // ref 是 UUID 形状，后者不放行 ref 里的 / 和 .。
    if (!isValidPhotoRef(ref)) return null;
    let rows: Row[];
    try {
      rows = await this.db
        .select()
        .from(schema.workerIdentityVerifications)
        .where(
          or(
            eq(schema.workerIdentityVerifications.idPhotoRef, ref),
            eq(schema.workerIdentityVerifications.selfieRef, ref),
          ),
        )
        // 同一 ref 出现在多条记录（重新提交复用同一上传 ref）时取最新一条。
        .orderBy(desc(schema.workerIdentityVerifications.seq))
        .limit(1);
    } catch (error) {
      // 原始 DrizzleQueryError 的 message / stack 带证件照 ref（#1307）。
      throw redactedDbError("findIdentityVerificationByPhotoRef", error);
    }
    const row = rows[0];
    if (row === undefined) return null;
    return {
      record: recordFromRow(row),
      kind: row.idPhotoRef === ref ? "id" : "selfie",
    };
  }

  async currentAvatarRef(workerId: string): Promise<string | null> {
    if (!isPlausibleId(workerId)) return null;
    let rows: { selfieRef: string }[];
    try {
      rows = await this.db
        .select({ selfieRef: schema.workerIdentityVerifications.selfieRef })
        .from(schema.workerIdentityVerifications)
        .where(
          and(
            eq(schema.workerIdentityVerifications.workerId, workerId),
            eq(schema.workerIdentityVerifications.status, "verified"),
          ),
        )
        .orderBy(desc(schema.workerIdentityVerifications.seq))
        .limit(1);
    } catch (error) {
      throw redactedDbError("findIdentityVerificationAvatarRef", error);
    }
    return rows[0]?.selfieRef ?? null;
  }

  async verifiedWorkerIds(
    ids: readonly string[],
    today: string,
  ): Promise<Set<string>> {
    // 形状不合格的 id 按没有处理：只发一条 SQL，查库次数不随传入的
    // id 数量增长（#1101）。
    const wanted = ids.filter((id) => isPlausibleId(id));
    const verified = new Set<string>();
    if (wanted.length === 0) return verified;
    // 口径同 identityStatusOf：每个 Worker 以**最新一条（seq 最大）
    // verified 记录**为准，只看这条的有效期——新证件取代旧证件，旧证件
    // 有效期再长也不算（PR #2540 审查）。DISTINCT ON 取每个 Worker 最新
    // 一条 verified，过期过滤放在取完之后，仍只发一条 SQL。
    let rows: { workerId: string; expiresOn: string }[];
    try {
      rows = await this.db
        .selectDistinctOn([schema.workerIdentityVerifications.workerId], {
          workerId: schema.workerIdentityVerifications.workerId,
          expiresOn: schema.workerIdentityVerifications.expiresOn,
        })
        .from(schema.workerIdentityVerifications)
        .where(
          and(
            inArray(schema.workerIdentityVerifications.workerId, [...wanted]),
            eq(schema.workerIdentityVerifications.status, "verified"),
          ),
        )
        .orderBy(
          asc(schema.workerIdentityVerifications.workerId),
          desc(schema.workerIdentityVerifications.seq),
        );
    } catch (error) {
      throw redactedDbError("findVerifiedWorkerIds", error);
    }
    for (const row of rows) {
      if (row.expiresOn >= today) verified.add(row.workerId);
    }
    return verified;
  }
}
