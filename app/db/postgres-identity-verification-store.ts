import { and, asc, desc, eq, inArray, isNotNull, isNull, or } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import type { Pool } from "pg";

import {
  type IdentityVerification,
  missingCiphertextOf,
  missingVisaCiphertextOf,
  type IdentityVerificationReview,
  type IdentityVerificationStore,
  type IdentityVerificationSubmission,
  type IdentityVerificationWriteResult,
  type LatestRejection,
  type RetentionHold,
  type WorkRightsType,
} from "../core/identity-verification";
import { isPlausibleId } from "../core/ids";
import { isValidPhotoRef } from "../photos/photo-ref";
import { currentAmbientTx, type Db } from "./ambient-transaction";
import * as schema from "./schema";
import { isUniqueViolationOn, redactedDbError } from "./postgres-repository";

/**
 * IdentityVerificationStore 的 PostgreSQL 适配器（ADR 0005：Drizzle 只
 * 出现在 app/db/）。行为对齐 InMemoryIdentityVerificationStore：列表按
 * seq 返回；「同一 Worker 至多一条 pending」的并发最终防线是部分唯一
 * 索引，插入撞 23505 转成与内存实现相同的 already-pending 结果；
 * review 先读待审记录（按提交值兜签证字段的完整性检查，#2751），再用
 * 「WHERE id AND status='pending'」的条件更新写入，影响 0 行（另一事务
 * 先审完）返回 not-pending。id 形状不对（含 NUL 的路由参数会让 PG
 * 抛 invalid byte sequence 的 500）按「没有」处理（#325 口径）。
 */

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
  if (row.workRightsType !== null) record.workRightsType = row.workRightsType;
  if (row.passportCountry !== null) record.passportCountry = row.passportCountry;
  if (row.workRightsProofRef !== null) {
    record.workRightsProofRef = row.workRightsProofRef;
  }
  if (row.workRightsProofDeletedAt !== null) {
    record.workRightsProofDeletedAt = row.workRightsProofDeletedAt;
  }
  if (row.visaExpiresOn !== null) record.visaExpiresOn = row.visaExpiresOn;
  if (row.visaNumberEnc !== null) record.visaNumberEnc = row.visaNumberEnc;
  if (row.workRightsExpiryNotifiedAt !== null) {
    record.workRightsExpiryNotifiedAt = row.workRightsExpiryNotifiedAt;
  }
  return record;
}

export class PostgresIdentityVerificationStore implements IdentityVerificationStore {
  /** 没有环境事务时的执行器；有环境事务时经下面的 getter 转入 tx。 */
  private readonly baseDb: Db;
  /** idPhotoPurgeDueWorkerIds 的一条聚合 SQL 直接用 pool 发（#2524）。 */
  private readonly pool: Pool;

  constructor(pool: Pool) {
    this.pool = pool;
    this.baseDb = drizzle(pool, { schema });
  }

  /**
   * 同 PostgresDisputeStore 的 getter（#3175）：环境事务里 review 等写与
   * 审计行同事务提交 / 回滚（ADR 0027「存储」）；不在环境事务里时行为
   * 不变。局限同 PostgresRepository.db 的注释，另有一条本 store 特有的：
   * submit 捕获唯一冲突（23505）转 already-pending 后还在同一事务里继续
   * 走——放进 runAudited 之前要先查重，不能靠捕获异常（tx 已 aborted）。
   */
  private get db(): Db {
    return currentAmbientTx() ?? this.baseDb;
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
          // 护照签发国只有护照件可以非空（CHECK 兜底；其他证件类型传了
          // 丢弃，与内存实现一致）。签证字段提交时不收，列为空。
          ...(input.workRightsType !== undefined
            ? { workRightsType: input.workRightsType }
            : {}),
          ...(input.documentType === "passport" && input.passportCountry !== undefined
            ? { passportCountry: input.passportCountry }
            : {}),
          ...(input.workRightsProofRef !== undefined
            ? { workRightsProofRef: input.workRightsProofRef }
            : {}),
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

  async findById(id: string): Promise<IdentityVerification | undefined> {
    if (!isPlausibleId(id)) return undefined;
    const rows = await this.db
      .select()
      .from(schema.workerIdentityVerifications)
      .where(eq(schema.workerIdentityVerifications.id, id))
      .limit(1);
    return rows[0] === undefined ? undefined : recordFromRow(rows[0]);
  }

  async latestVerifiedFor(workerId: string): Promise<IdentityVerification | undefined> {
    if (!isPlausibleId(workerId)) return undefined;
    const rows = await this.db
      .select()
      .from(schema.workerIdentityVerifications)
      .where(
        and(
          eq(schema.workerIdentityVerifications.workerId, workerId),
          eq(schema.workerIdentityVerifications.status, "verified"),
        ),
      )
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
    // 先取待审记录：审核不给 workRightsType（保留提交值，#2591 的
    // expiresOn 同一口径）时，签证字段的完整性要按生效类型查——提交时
    // 已选 open_work_visa 的通过仍必须带签证到期日与密文，否则 UPDATE 会
    // 撞 CHECK 冒 500（内存实现同一检查、同一结果）。
    let pending: Row | undefined;
    try {
      const rows = await this.db
        .select()
        .from(schema.workerIdentityVerifications)
        .where(eq(schema.workerIdentityVerifications.id, id))
        .limit(1);
      pending = rows[0];
    } catch (error) {
      throw redactedDbError("reviewIdentityVerification", error);
    }
    if (pending === undefined) return { ok: false, error: "not-found" };
    if (pending.status !== "pending") return { ok: false, error: "not-pending" };
    const missingVisa = missingVisaCiphertextOf(review, pending.workRightsType ?? undefined);
    if (missingVisa !== undefined) return { ok: false, error: missingVisa };
    // 驳回时不存密文（传入的密文一律不落库），通过时才写两项密文。
    // expiresOn 只在通过时带（#2591）：给了才覆盖 expires_on，不给保留
    // 提交时的值；驳回时忽略，不改有效期。工作权利类型同样给了才覆盖；
    // 签证字段只在生效类型是 open_work_visa 的通过时写（公民 / 居民签证
    // 传入的一律不落库，CHECK 要求这两列为空）。
    const effectiveWorkRightsType =
      review.workRightsType ?? pending.workRightsType ?? undefined;
    const changes = review.verified
      ? {
          status: "verified" as const,
          reviewedBy: review.reviewerId,
          reviewedAt: review.at,
          legalNameEnc: review.legalNameEnc,
          idNumberEnc: review.idNumberEnc,
          rejectReason: null,
          ...(review.expiresOn !== undefined
            ? { expiresOn: review.expiresOn }
            : {}),
          ...(review.workRightsType !== undefined
            ? { workRightsType: review.workRightsType }
            : {}),
          ...(effectiveWorkRightsType === "open_work_visa"
            ? { visaExpiresOn: review.visaExpiresOn, visaNumberEnc: review.visaNumberEnc }
            : {}),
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
    // 条件更新影响 0 行：记录已被另一事务审完（终态）。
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
            // 工作权利证明文件 ref（#2751）：命中同样返回 kind "id"，
            // /photos 的访问控制与证件照相同。
            eq(schema.workerIdentityVerifications.workRightsProofRef, ref),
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
      kind:
        row.idPhotoRef === ref || row.workRightsProofRef === ref ? "id" : "selfie",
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

  async currentWorkRights(
    ids: readonly string[],
    today: string,
  ): Promise<
    Map<string, { type: WorkRightsType; visaExpiresOn: string | null }>
  > {
    // 只发一条 SQL（#1101），写法同 verifiedWorkerIds：DISTINCT ON 取每个
    // Worker 最新一条 verified，有效期过滤放在取完之后。不选 visa_number_enc
    // 等密文列——本查询不返回密文。
    const wanted = ids.filter((id) => isPlausibleId(id));
    const result = new Map<
      string,
      { type: WorkRightsType; visaExpiresOn: string | null }
    >();
    if (wanted.length === 0) return result;
    let rows: {
      workerId: string;
      expiresOn: string;
      workRightsType: WorkRightsType | null;
      visaExpiresOn: string | null;
    }[];
    try {
      rows = await this.db
        .selectDistinctOn([schema.workerIdentityVerifications.workerId], {
          workerId: schema.workerIdentityVerifications.workerId,
          expiresOn: schema.workerIdentityVerifications.expiresOn,
          workRightsType: schema.workerIdentityVerifications.workRightsType,
          visaExpiresOn: schema.workerIdentityVerifications.visaExpiresOn,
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
      throw redactedDbError("findCurrentWorkRights", error);
    }
    for (const row of rows) {
      // 身份已过期（expiresOn < today）不算当前有效：verifiedWorkerIds
      // 同口径。工作权利列为空（存量、只提交身份核验）读出「未提交」，
      // 不返回。
      if (row.expiresOn < today || row.workRightsType === null) continue;
      // 签证类按新西兰当地日比（#2750 decided 第 4 条）：早于 today 不
      // 返回，到期当天仍算；公民 / 居民没有到期日，返回 null。
      if (row.visaExpiresOn !== null && row.visaExpiresOn < today) continue;
      result.set(row.workerId, {
        type: row.workRightsType,
        visaExpiresOn: row.visaExpiresOn,
      });
    }
    return result;
  }

  async expiredWorkRightsToNotify(
    today: string,
  ): Promise<{ id: string; workerId: string; visaExpiresOn: string }[]> {
    // 只发一条 SQL（#1101），写法同 currentWorkRights：DISTINCT ON 取每个
    // Worker 最新一条 verified，类型 / 到期 / 已通知的过滤放在取完之后。
    // 不选 visa_number_enc 等密文列——本查询不返回密文。
    let rows: {
      id: string;
      workerId: string;
      workRightsType: WorkRightsType | null;
      visaExpiresOn: string | null;
      workRightsExpiryNotifiedAt: Date | null;
    }[];
    try {
      rows = await this.db
        .selectDistinctOn([schema.workerIdentityVerifications.workerId], {
          id: schema.workerIdentityVerifications.id,
          workerId: schema.workerIdentityVerifications.workerId,
          workRightsType: schema.workerIdentityVerifications.workRightsType,
          visaExpiresOn: schema.workerIdentityVerifications.visaExpiresOn,
          workRightsExpiryNotifiedAt:
            schema.workerIdentityVerifications.workRightsExpiryNotifiedAt,
        })
        .from(schema.workerIdentityVerifications)
        .where(eq(schema.workerIdentityVerifications.status, "verified"))
        .orderBy(
          asc(schema.workerIdentityVerifications.workerId),
          desc(schema.workerIdentityVerifications.seq),
        );
    } catch (error) {
      throw redactedDbError("findExpiredWorkRightsToNotify", error);
    }
    return rows.flatMap((row) =>
      row.workRightsType === "open_work_visa" &&
      row.visaExpiresOn !== null &&
      row.visaExpiresOn < today &&
      row.workRightsExpiryNotifiedAt === null
        ? [{ id: row.id, workerId: row.workerId, visaExpiresOn: row.visaExpiresOn }]
        : [],
    );
  }

  async latestRejectedFor(
    workerIds: readonly string[],
  ): Promise<Map<string, LatestRejection>> {
    // 只发一条 SQL（#1101）：DISTINCT ON 取每个 Worker seq 最大的一条
    // rejected，走 (worker_id, seq) 索引。只选理由与审核时刻两列。
    const wanted = workerIds.filter((id) => isPlausibleId(id));
    const result = new Map<string, LatestRejection>();
    if (wanted.length === 0) return result;
    let rows: { workerId: string; rejectReason: string | null; reviewedAt: Date | null }[];
    try {
      rows = await this.db
        .selectDistinctOn([schema.workerIdentityVerifications.workerId], {
          workerId: schema.workerIdentityVerifications.workerId,
          rejectReason: schema.workerIdentityVerifications.rejectReason,
          reviewedAt: schema.workerIdentityVerifications.reviewedAt,
        })
        .from(schema.workerIdentityVerifications)
        .where(
          and(
            inArray(schema.workerIdentityVerifications.workerId, [...wanted]),
            eq(schema.workerIdentityVerifications.status, "rejected"),
          ),
        )
        .orderBy(
          asc(schema.workerIdentityVerifications.workerId),
          desc(schema.workerIdentityVerifications.seq),
        );
    } catch (error) {
      // 驳回理由属于审核内容，不让原始错误带进日志。
      throw redactedDbError("findLatestRejections", error);
    }
    for (const row of rows) {
      const rejection: LatestRejection = { rejectReason: row.rejectReason ?? "" };
      if (row.reviewedAt !== null) rejection.reviewedAt = row.reviewedAt;
      result.set(row.workerId, rejection);
    }
    return result;
  }

  async listWorkersWithUndeletedIdPhotos(limit: number): Promise<string[]> {
    // PG 的 LIMIT 只收整数，非正整数在两边都按「没有」处理（与内存实现一致）。
    if (!Number.isInteger(limit) || limit <= 0) return [];
    let rows: { workerId: string }[];
    try {
      rows = await this.db
        .selectDistinct({ workerId: schema.workerIdentityVerifications.workerId })
        .from(schema.workerIdentityVerifications)
        .where(isNull(schema.workerIdentityVerifications.idPhotoDeletedAt))
        .orderBy(asc(schema.workerIdentityVerifications.workerId))
        .limit(limit);
    } catch (error) {
      throw redactedDbError("listWorkersWithUndeletedIdPhotos", error);
    }
    return rows.map((row) => row.workerId);
  }

  async idPhotoPurgeDueWorkerIds(cutoff: Date, limit: number): Promise<string[]> {
    // PG 的 LIMIT 只收整数，非正整数在两边都按「没有」处理（与内存实现一致）。
    if (!Number.isInteger(limit) || limit <= 0) return [];
    // 一条 SQL 同时算出「最后一次活动」并排除不该删的 Worker（#1101：
    // 查库次数是常数，不随 Worker 数增长；也不是先取一批再逐个查——
    // 那样有标记 / 未满期的 Worker 会永远占满每批 limit）。
    // WHERE 选中「有未删证件照或未删工作权利证明」的行（#2755，ADR 0023
    // 同一保留规则）；work_rights_proof_ref 必须 IS NOT NULL——存量记录
    // 该列全为 NULL，否则所有已删证件照的老 Worker 都会变成候选。WHERE
    // 同时决定 HAVING 里 MAX(v.reviewed_at) 统计哪些行：放宽只会把更晚
    // 的审核时间并进最大值（只会晚删、不会早删）。
    // 「最后一次活动」取该 Worker 下列时间的 GREATEST（PG 的 GREATEST
    // 忽略 NULL，空表聚合也是 NULL，全为 NULL 不删）：核验 reviewed_at、
    // assignments 的 grabbed_at（抢过的单哪怕之后被取消、没有任何结束
    // 时间，也算一次活动——只会晚删）/ accepted_at / abandoned_at / 最后一条 Variation 的
    // 退出时间（jsonb 里是 ISO 字符串，空数组 ->-1 为 NULL）、disputes
    // 的 resolved_at（经 assignments 找 worker）、warranty_claims 的
    // closed_at / responded_at、warranty_disputes 的 resolved_at（经
    // claim 的 worker_id）、另派返修 warranty_repairs 的 completed_at /
    // ended_at（按返修 Worker）。未结案件（有任一行命中就整人排除）：
    // 「调查中」标记、待审核核验、进行中的 Assignment、disputed 但没有
    // disputes 行或 resolved_at 为空的 Assignment、状态不属于 closed /
    // refused / timedOut / guaranteed 的 Warranty Claim（open /
    // accepted / repairSubmitted / reassigned / recoveryEscalated 都算
    // 未结）、状态为 assigned / submitted 的返修单、resolved_at 为空的
    // 质保期 Dispute（#2524 的 sandcastle:decided 口径：宽口径只会晚
    // 删、不会误删）。
    let workerIds: string[];
    try {
      // 到期清理查询，不在 Operator 命令路径上：有意走 pool、不经上面的
      // db getter（#3175）——不进环境事务，也不用占外层 tx 的连接。
      const result = await this.pool.query<{ worker_id: string }>(
        `SELECT v.worker_id
           FROM worker_identity_verifications v
           WHERE (v.id_photo_deleted_at IS NULL
                  OR (v.work_rights_proof_ref IS NOT NULL
                      AND v.work_rights_proof_deleted_at IS NULL))
           GROUP BY v.worker_id
           HAVING GREATEST(
                    MAX(v.reviewed_at),
                    (SELECT MAX(a.grabbed_at) FROM assignments a
                      WHERE a.worker_id = v.worker_id),
                    (SELECT MAX(a.checked_in_at) FROM assignments a
                      WHERE a.worker_id = v.worker_id),
                    (SELECT MAX(a.accepted_at) FROM assignments a
                      WHERE a.worker_id = v.worker_id),
                    -- 有些结束不在 Assignment / Warranty 上留时间：Requester
                    -- 取消已抢的单（withdrawn，不写 abandoned_at）、Operator
                    -- 直接改判 guaranteed。这些动作都会在该 Job 上记账，取
                    -- Worker 做过的 Job 的最晚账目时间兜底（同 Job 上别人的
                    -- 账目只会让删除更晚，不会更早）。
                    (SELECT MAX(le.at) FROM ledger_entries le
                       WHERE le.job_id IN (SELECT a.job_id FROM assignments a
                                             WHERE a.worker_id = v.worker_id)),
                    (SELECT MAX(a.abandoned_at) FROM assignments a
                      WHERE a.worker_id = v.worker_id),
                    (SELECT MAX((a.variations -> -1 ->> 'withdrawnAt')::timestamptz)
                       FROM assignments a WHERE a.worker_id = v.worker_id),
                    (SELECT MAX(d.resolved_at) FROM disputes d
                       JOIN assignments a ON a.id = d.assignment_id
                       WHERE a.worker_id = v.worker_id),
                    (SELECT MAX(c.closed_at) FROM warranty_claims c
                       WHERE c.worker_id = v.worker_id),
                    (SELECT MAX(c.responded_at) FROM warranty_claims c
                       WHERE c.worker_id = v.worker_id),
                    (SELECT MAX(wd.resolved_at) FROM warranty_disputes wd
                       JOIN warranty_claims c ON c.id = wd.claim_id
                       WHERE c.worker_id = v.worker_id),
                    (SELECT MAX(r.completed_at) FROM warranty_repairs r
                       WHERE r.worker_id = v.worker_id),
                    (SELECT MAX(r.ended_at) FROM warranty_repairs r
                       WHERE r.worker_id = v.worker_id)
                  ) <= $1
             AND NOT EXISTS (
                   SELECT 1 FROM worker_identity_retention_holds h
                     WHERE h.worker_id = v.worker_id)
             AND NOT EXISTS (
                   SELECT 1 FROM worker_identity_verifications p
                     WHERE p.worker_id = v.worker_id AND p.reviewed_at IS NULL)
             AND NOT EXISTS (
                   SELECT 1 FROM assignments a
                     WHERE a.worker_id = v.worker_id
                       AND a.abandoned_at IS NULL
                       AND a.status IN ('grabbed', 'checkedIn',
                                        'evidenceSubmitted', 'rejected'))
             AND NOT EXISTS (
                   SELECT 1 FROM assignments a
                     LEFT JOIN disputes d ON d.assignment_id = a.id
                     WHERE a.worker_id = v.worker_id
                       AND a.status = 'disputed'
                       AND d.resolved_at IS NULL)
             AND NOT EXISTS (
                   SELECT 1 FROM warranty_claims c
                     WHERE c.worker_id = v.worker_id
                       AND c.status NOT IN ('closed', 'refused', 'timedOut',
                                            'guaranteed'))
             AND NOT EXISTS (
                   SELECT 1 FROM warranty_repairs r
                     WHERE r.worker_id = v.worker_id
                       AND r.status IN ('assigned', 'submitted'))
             AND NOT EXISTS (
                   SELECT 1 FROM warranty_disputes wd
                     JOIN warranty_claims c ON c.id = wd.claim_id
                     WHERE c.worker_id = v.worker_id
                       AND wd.resolved_at IS NULL)
           ORDER BY v.worker_id
           LIMIT $2`,
        [cutoff, limit],
      );
      workerIds = result.rows.map((row) => row.worker_id);
    } catch (error) {
      // 原始错误的 message / stack 可能带证件照 ref，一律脱敏（#1307）。
      throw redactedDbError("idPhotoPurgeDueWorkerIds", error);
    }
    return workerIds;
  }

  async undeletedIdPhotosFor(
    workerId: string,
  ): Promise<{ id: string; idPhotoRef: string }[]> {
    if (!isPlausibleId(workerId)) return [];
    let rows: { id: string; idPhotoRef: string }[];
    try {
      rows = await this.db
        .select({
          id: schema.workerIdentityVerifications.id,
          idPhotoRef: schema.workerIdentityVerifications.idPhotoRef,
        })
        .from(schema.workerIdentityVerifications)
        .where(
          and(
            eq(schema.workerIdentityVerifications.workerId, workerId),
            isNull(schema.workerIdentityVerifications.idPhotoDeletedAt),
          ),
        )
        .orderBy(asc(schema.workerIdentityVerifications.seq));
    } catch (error) {
      // message / stack 可能带证件照 ref，一律脱敏（#1307）。
      throw redactedDbError("undeletedIdPhotosFor", error);
    }
    return rows;
  }

  async markIdPhotoDeleted(id: string, at: Date): Promise<void> {
    // 形状不对的 id（含 NUL 会让 PG 抛 invalid byte sequence 的 500）和
    // 不存在的 id 一样静默返回（幂等，#325 口径）。
    if (!isPlausibleId(id)) return;
    try {
      // id_photo_deleted_at IS NULL 条件：对已删记录不覆盖第一次的时间
      // （调度重试不改写审计信息）。
      await this.db
        .update(schema.workerIdentityVerifications)
        .set({ idPhotoDeletedAt: at })
        .where(
          and(
            eq(schema.workerIdentityVerifications.id, id),
            isNull(schema.workerIdentityVerifications.idPhotoDeletedAt),
          ),
        );
    } catch (error) {
      throw redactedDbError("markIdPhotoDeleted", error);
    }
  }

  async undeletedWorkRightsProofsFor(
    workerId: string,
  ): Promise<{ id: string; workRightsProofRef: string }[]> {
    if (!isPlausibleId(workerId)) return [];
    let rows: { id: string; workRightsProofRef: string | null }[];
    try {
      // ref IS NOT NULL：没有证明 ref 的记录（存量数据、只提交身份核验）
      // 不算，与内存实现一致。
      rows = await this.db
        .select({
          id: schema.workerIdentityVerifications.id,
          workRightsProofRef: schema.workerIdentityVerifications.workRightsProofRef,
        })
        .from(schema.workerIdentityVerifications)
        .where(
          and(
            eq(schema.workerIdentityVerifications.workerId, workerId),
            isNotNull(schema.workerIdentityVerifications.workRightsProofRef),
            isNull(schema.workerIdentityVerifications.workRightsProofDeletedAt),
          ),
        )
        .orderBy(asc(schema.workerIdentityVerifications.seq));
    } catch (error) {
      // message / stack 可能带证明文件 ref，一律脱敏（#1307）。
      throw redactedDbError("undeletedWorkRightsProofsFor", error);
    }
    // WHERE 已排除 NULL ref，这里只为收窄类型（列本身可空）。
    return rows.flatMap((row) =>
      row.workRightsProofRef === null
        ? []
        : [{ id: row.id, workRightsProofRef: row.workRightsProofRef }],
    );
  }

  async markWorkRightsProofDeleted(id: string, at: Date): Promise<void> {
    // 形状不对的 id 和不存在的 id 一样静默返回（幂等，同 markIdPhotoDeleted）。
    if (!isPlausibleId(id)) return;
    try {
      // work_rights_proof_deleted_at IS NULL 条件：对已删记录不覆盖第一
      // 次的时间（调度重试不改写审计信息）。
      await this.db
        .update(schema.workerIdentityVerifications)
        .set({ workRightsProofDeletedAt: at })
        .where(
          and(
            eq(schema.workerIdentityVerifications.id, id),
            isNull(schema.workerIdentityVerifications.workRightsProofDeletedAt),
          ),
        );
    } catch (error) {
      throw redactedDbError("markWorkRightsProofDeleted", error);
    }
  }

  async markWorkRightsExpiryNotified(id: string, at: Date): Promise<boolean> {
    // 形状不对的 id 和不存在的 id 一样返回 false（幂等，同
    // markWorkRightsProofDeleted）。
    if (!isPlausibleId(id)) return false;
    try {
      // work_rights_expiry_notified_at IS NULL 的条件更新（#2759）：已
      // 标记过的记录不覆盖第一次的标记时刻（调度重试不改写审计信息），
      // 返回 false 让上层知道这条没写成。
      const updated = await this.db
        .update(schema.workerIdentityVerifications)
        .set({ workRightsExpiryNotifiedAt: at })
        .where(
          and(
            eq(schema.workerIdentityVerifications.id, id),
            isNull(schema.workerIdentityVerifications.workRightsExpiryNotifiedAt),
          ),
        )
        .returning({ id: schema.workerIdentityVerifications.id });
      return updated.length > 0;
    } catch (error) {
      throw redactedDbError("markWorkRightsExpiryNotified", error);
    }
  }

  async setRetentionHold(workerId: string, hold: RetentionHold): Promise<void> {
    try {
      // upsert：每个 Worker 至多一条标记，再次 set 覆盖为新值（写法同
      // postgres-dispute-store.ts 的 ensure）。
      await this.db
        .insert(schema.workerIdentityRetentionHolds)
        .values({
          workerId,
          reason: hold.reason,
          setBy: hold.by,
          setAt: hold.at,
        })
        .onConflictDoUpdate({
          target: schema.workerIdentityRetentionHolds.workerId,
          set: { reason: hold.reason, setBy: hold.by, setAt: hold.at },
        });
    } catch (error) {
      // reason 可能含个人信息，原始错误的 message / stack 一律脱敏。
      throw redactedDbError("setRetentionHold", error);
    }
  }

  async clearRetentionHold(workerId: string): Promise<void> {
    if (!isPlausibleId(workerId)) return;
    try {
      await this.db
        .delete(schema.workerIdentityRetentionHolds)
        .where(eq(schema.workerIdentityRetentionHolds.workerId, workerId));
    } catch (error) {
      throw redactedDbError("clearRetentionHold", error);
    }
  }

  async retentionHoldFor(workerId: string): Promise<RetentionHold | null> {
    if (!isPlausibleId(workerId)) return null;
    let rows: { reason: string; setBy: string; setAt: Date }[];
    try {
      rows = await this.db
        .select({
          reason: schema.workerIdentityRetentionHolds.reason,
          setBy: schema.workerIdentityRetentionHolds.setBy,
          setAt: schema.workerIdentityRetentionHolds.setAt,
        })
        .from(schema.workerIdentityRetentionHolds)
        .where(eq(schema.workerIdentityRetentionHolds.workerId, workerId))
        .limit(1);
    } catch (error) {
      // reason 可能含个人信息，原始错误的 message / stack 一律脱敏。
      throw redactedDbError("retentionHoldFor", error);
    }
    const row = rows[0];
    return row === undefined
      ? null
      : { reason: row.reason, by: row.setBy, at: row.setAt };
  }
}
