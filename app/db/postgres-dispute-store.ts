import {
  and,
  asc,
  desc,
  eq,
  gte,
  inArray,
  isNotNull,
  isNull,
  lt,
  lte,
  ne,
  or,
  sql,
} from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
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
  type DisputeVerdictRejection,
  type DisputeVerdictSubmission,
  assertPendingAcceptanceDisputePageQuery,
  groupLossEventsByWorker,
  isDisputeVerdictKind,
  isNoShowVerdictKind,
  type NoShowVerdictKind,
  type PendingAcceptanceDisputePage,
} from "../core/dispute";
import { isPlausibleId } from "../core/ids";
import { matchesAssignmentPrecondition } from "../core/marketplace/shared";
import type { AssignmentPrecondition } from "../core/ports";
import { currentAmbientTx, type Db, type Tx } from "./ambient-transaction";
import * as schema from "./schema";
import {
  assignmentFromRow,
  inTextArray,
  isUniqueViolationOn,
  ledgerValues,
} from "./postgres-repository";

/**
 * DisputeStore 的 PostgreSQL 适配器（ADR 0005：Drizzle 只出现在 app/db/）。
 * 行为对齐 InMemoryDisputeStore：listAll 按 seq（插入顺序）返回；条件更新
 * 按返回行数判断成败（#325 先例：形状不对的 id 不碰数据库，含 NUL 的 id
 * 会让 PG 抛 500）。「每个 Assignment 至多一条 Dispute」的并发最终防线是
 * assignment_id 主键，插入撞 23505 转成与内存实现相同的业务错误。裁决
 * 提交与确认的前置只比「已提交 / 已确认」的单向状态位（见 DisputeStore
 * 端口注释；驳回例外，#2395：submit 留痕可被另一位财务驳回清空、同一
 * 列再写一次，驳回与确认都按读到的提交时刻做条件）；Rework 是跨表的
 * 原子写入（#785：锁 assignments 行 → 写 disputes 留痕 → 条件转移到
 * rejected），确认与驳回侧同样先锁 assignments 行并要求仍是 disputed。
 * 两边加锁顺序都是先 assignments 后 disputes，反着来会死锁。
 */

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

/**
 * 事务内锁住 Assignment 行（FOR UPDATE）并读出原子写入要核对的状态
 * （#785）：orderReworkAndReject 用全量前置字段、confirmWithEntries 只看
 * status。FOR UPDATE 的行锁到事务结束才放，锁内读到的就是最新提交值，
 * 并发的推进（Rework 退回、72h 自动 Acceptance）要么已在锁前提交（这里
 * 看得到）、要么等在本查询上。锁不到行（Assignment 不存在）返回
 * undefined，按 fail-closed 处理。
 */
async function lockAssignmentStatus(
  tx: Tx,
  assignmentId: string,
): Promise<
  | {
      status: typeof schema.assignments.$inferSelect["status"];
      rejections: typeof schema.assignments.$inferSelect["rejections"];
      variations: typeof schema.assignments.$inferSelect["variations"];
      disputedAt: typeof schema.assignments.$inferSelect["disputedAt"];
      noShowAt: typeof schema.assignments.$inferSelect["noShowAt"];
    }
  | undefined
> {
  const rows = await tx
    .select({
      status: schema.assignments.status,
      rejections: schema.assignments.rejections,
      variations: schema.assignments.variations,
      disputedAt: schema.assignments.disputedAt,
      noShowAt: schema.assignments.noShowAt,
    })
    .from(schema.assignments)
    .where(eq(schema.assignments.id, assignmentId))
    .for("update");
  return rows[0];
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
  if (row.kind === "noShow") {
    // noShow 行（#2559）：kind 带出去、verdict 读进 noShowVerdict。
    // rejection 行不带 kind（缺省即 rejection，契约的「原样读回」要求）。
    record.kind = "noShow";
    if (row.verdictKind !== null && isNoShowVerdictKind(row.verdictKind)) {
      record.noShowVerdict = row.verdictKind;
    }
  } else if (
    row.verdictKind !== null &&
    isDisputeVerdictKind(row.verdictKind)
  ) {
    record.verdictKind = row.verdictKind;
  }
  if (row.raisedBy !== null) record.raisedBy = row.raisedBy;
  if (row.statement !== null) record.statement = row.statement;
  if (row.reworkOrderedBy !== null) record.reworkOrderedBy = row.reworkOrderedBy;
  if (row.reworkOrderedAt !== null) record.reworkOrderedAt = row.reworkOrderedAt;
  if (row.escalatedBy !== null) record.escalatedBy = row.escalatedBy;
  if (row.escalatedAt !== null) record.escalatedAt = row.escalatedAt;
  if (row.workerBps !== null) record.workerBps = row.workerBps;
  if (row.submittedBy !== null) record.submittedBy = row.submittedBy;
  if (row.submittedAt !== null) record.submittedAt = row.submittedAt;
  if (row.confirmedBy !== null) record.confirmedBy = row.confirmedBy;
  if (row.confirmedAt !== null) record.confirmedAt = row.confirmedAt;
  if (row.resolvedAt !== null) record.resolvedAt = row.resolvedAt;
  return record;
}

export class PostgresDisputeStore implements DisputeStore {
  /** 没有环境事务时的执行器；有环境事务时经下面的 getter 转入 tx。 */
  private readonly baseDb: Db;

  constructor(pool: Pool) {
    this.baseDb = drizzle(pool, { schema });
  }

  /**
   * 同 PostgresRepository 的 getter（#3174）：环境事务里所有写（含
   * this.db.transaction 的原子段）落在外层 tx 上（savepoint），与审计
   * 行同事务提交 / 回滚（ADR 0027「存储」）；不在环境事务里时行为不变。
   * 局限同 PostgresRepository.db 的注释：环境事务里捕获写库错误再继续
   * 写同事务的路径不能用（tx 已 aborted）。
   */
  private get db(): Db {
    return currentAmbientTx() ?? this.baseDb;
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
          // create 打开的是验收打回类 Dispute（#2559）：No-show 申诉走
          // openNoShowAppeal 的前置检查，不走这里
          kind: "rejection",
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

  // 当月候选范围的窄读（#3620）：口径见端口注释。confirmed_at 一旦写入
  // 不再清空（端口注释的条件位），verdict_kind = refundRequester 只命中
  // 全退裁决（noShow 裁定写的是 noShowOverturned / noShowUpheld）。
  async listFinanceConfirmedRefundsBetween(
    from: Date,
    to: Date,
  ): Promise<DisputeRecord[]> {
    const rows = await this.db
      .select()
      .from(schema.disputes)
      .where(
        and(
          eq(schema.disputes.verdictKind, "refundRequester"),
          gte(schema.disputes.confirmedAt, from),
          lt(schema.disputes.confirmedAt, to),
        ),
      )
      .orderBy(asc(schema.disputes.seq));
    return rows.map(recordFromRow);
  }

  async listPendingAcceptancePage(params: {
    limit: number;
    offset: number;
  }): Promise<PendingAcceptanceDisputePage> {
    // 非法参数在碰存储之前挡下（两个实现同一口径，见端口注释）
    assertPendingAcceptanceDisputePageQuery({
      limit: params.limit,
      offset: params.offset,
    });
    // 候选先收窄再过滤（#3626 Watch out：不对 assignments 全表 LEFT JOIN
    // 再过滤，5 万行量级会慢）：候选集从「disputed 的行 ∪ 有
    // rework_ordered_at 或 kind = noShow 记录的行」出发，去重后按主键
    // 回表（EXPLAIN 锁过：status 侧走 assignments_status_seq_idx 0126、
    // 回表走 assignments_pkey，assignments 无全表扫；No-show 申诉的
    // Assignment 已 withdrawn，只靠记录那一支命中）。UNION 不是 UNION
    // ALL：一个 Assignment 两条来源都命中（第二次打回后 disputed、
    // 记录还留着 Rework）只 join 一次，否则整行翻倍。
    const candidateIds = this.db
      .select({ id: schema.assignments.id })
      .from(schema.assignments)
      .where(eq(schema.assignments.status, "disputed"))
      .union(
        this.db
          .select({ id: schema.disputes.assignmentId })
          .from(schema.disputes)
          .where(
            or(
              isNotNull(schema.disputes.reworkOrderedAt),
              eq(schema.disputes.kind, "noShow"),
            ),
          ),
      )
      .as("candidate_ids");
    // 与 isPendingAcceptanceDispute 等价的 SQL，三支顺序与纯函数一致。
    // 记录不存在时 LEFT JOIN 的 disputes 侧全为 NULL：kind 用
    // IS DISTINCT FROM 'noShow'（NULL 也算「不是 noShow」）；第三支的
    // rework_ordered_at IS NOT NULL 同时是「记录存在」的判据。verdict
    // 共用 verdict_kind 列（noShow 行读进 noShowVerdict，见 recordFromRow）。
    const pendingOnly = sql`(
      (${schema.disputes.kind} = 'noShow' and ${schema.disputes.verdictKind} is null)
      or (
        ${schema.disputes.kind} is distinct from 'noShow'
        and ${schema.assignments.status} = 'disputed'
        and (${schema.disputes.assignmentId} is null or ${schema.disputes.resolvedAt} is null)
      )
      or (
        ${schema.disputes.kind} is distinct from 'noShow'
        and ${schema.disputes.reworkOrderedAt} is not null
        and ${schema.disputes.resolvedAt} is null
        and ${schema.assignments.acceptedAt} is null
        and ${schema.assignments.status} is distinct from 'withdrawn'
      )
    )`;
    // count 与本页各一条（见端口注释）；limit = 0 只发 count
    const countRows = await this.db
      .select({ total: sql<string>`count(*)` })
      .from(candidateIds)
      .innerJoin(
        schema.assignments,
        eq(schema.assignments.id, candidateIds.id),
      )
      .leftJoin(
        schema.disputes,
        eq(schema.disputes.assignmentId, schema.assignments.id),
      )
      .where(pendingOnly);
    const total = Number(countRows[0]?.total ?? 0);
    if (params.limit === 0) {
      return { entries: [], total };
    }
    const rows = await this.db
      .select({ assignment: schema.assignments, dispute: schema.disputes })
      .from(candidateIds)
      .innerJoin(
        schema.assignments,
        eq(schema.assignments.id, candidateIds.id),
      )
      .leftJoin(
        schema.disputes,
        eq(schema.disputes.assignmentId, schema.assignments.id),
      )
      .where(pendingOnly)
      .orderBy(asc(schema.assignments.seq))
      .limit(params.limit)
      .offset(params.offset);
    const entries = rows.map((row) => {
      const assignment = assignmentFromRow(row.assignment);
      const record =
        row.dispute === null ? undefined : recordFromRow(row.dispute);
      return record === undefined ? { assignment } : { assignment, record };
    });
    return { entries, total };
  }

  async listReworkExpiring(cutoff: Date): Promise<DisputeRecord[]> {
    // 一次查出（#2396）：过滤全在 WHERE 里，候选数不引发逐单补查
    const rows = await this.db
      .select()
      .from(schema.disputes)
      .where(
        and(
          isNotNull(schema.disputes.reworkOrderedAt),
          lte(schema.disputes.reworkOrderedAt, cutoff),
          isNull(schema.disputes.verdictKind),
          isNull(schema.disputes.confirmedAt),
        ),
      )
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

  async orderReworkAndReject(
    assignmentId: string,
    order: DisputeReworkOrder,
    expected: AssignmentPrecondition,
  ): Promise<DisputeRecord | undefined> {
    if (!isPlausibleId(assignmentId)) return undefined;
    // 原子 Rework（#785）：一个事务里锁 Assignment → 写留痕 → 转移到
    // rejected，任一步不满足整体不写。先锁 assignments 行再碰 disputes
    // 行（与 confirmWithEntries 同一顺序，反着来会死锁）。
    return this.db.transaction(async (tx) => {
      const locked = await lockAssignmentStatus(tx, assignmentId);
      if (
        locked === undefined ||
        // 按锁内读到的 Assignment 现状核对 expected，不按调用方的旧快照
        // 放行（语义同 updateAssignmentWhere 的条件）
        !matchesAssignmentPrecondition(locked, expected)
      ) {
        return undefined;
      }
      // 还没下过 Rework（rework_ordered_at 为空，同一个 Dispute 只能
      // 一次）且没提交过任何裁决（verdict_kind 为空）。并发下第二个
      // UPDATE 被行锁挡住，放行后重新判前置条件得 0 行，返回 undefined
      const rows = await tx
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
      if (rows[0] === undefined) return undefined;
      // 行已在本事务里锁住、前置已核对，直接改状态即可：保留 disputedAt
      //（#547：Rework 后不能再发起第二次 Dispute），不加打回条目、不写
      // verdictKind / resolvedAt、不动账本
      await tx
        .update(schema.assignments)
        .set({ status: "rejected" })
        .where(eq(schema.assignments.id, assignmentId));
      return recordFromRow(rows[0]);
    });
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
      // 同一事务里先锁 assignments 行并要求仍是 disputed（#785）：与
      // Rework 的原子转移谁先拿到锁谁生效——单子已退回 rejected 时确认
      // 在这里挡下，账本一条不多。escalate（#549）回 disputed 之后
      // rework_ordered_at 已设，不影响这里（确认不看 Rework 留痕）。
      const locked = await lockAssignmentStatus(tx, assignmentId);
      if (locked?.status !== "disputed") return undefined;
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
            // 按读到的那次提交记账（#2395 防ABA）：提交时刻与传入的
            // expectedSubmittedAt 相等才写——读与写之间裁决被驳回并
            // 重新提交的旧快照在这里得 0 行，账本一条不多。
            eq(schema.disputes.submittedAt, confirm.expectedSubmittedAt),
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

  async rejectSubmitted(
    assignmentId: string,
    rejection: {
      expectedSubmittedAt: Date;
      rejectedBy: string;
      rejectedAt: Date;
      reason?: string;
    },
  ): Promise<DisputeRecord | undefined> {
    if (!isPlausibleId(assignmentId)) return undefined;
    // 驳回与确认、Rework 是同一个排队口径（#785）：一个事务里先锁
    // assignments 行并要求仍是 disputed，再动 disputes 行（顺序反了会
    // 死锁）。确认抢先写入、Rework 已退回 rejected 时都在这里挡下。
    return this.db.transaction(async (tx) => {
      const locked = await lockAssignmentStatus(tx, assignmentId);
      if (locked?.status !== "disputed") return undefined;
      // 清空之后旧值就没了，留痕必须在清列前取：FOR UPDATE 拿住
      // disputes 行再读，读到的是最新提交值，前置在锁内核对（写法同
      // lockAssignmentStatus 的注释）。
      const current = await tx
        .select()
        .from(schema.disputes)
        .where(eq(schema.disputes.assignmentId, assignmentId))
        .for("update");
      const row = current[0];
      // verdictKind 收窄（#2559）：列上允许六种取值后，驳回留痕表仍只收
      // 四种资金 / Rework 裁定；No-show 单（kind = noShow）不走驳回，
      // verdict 对不上四种的按没提交过处理（fail-closed）。
      const verdictKind =
        row !== undefined &&
        row.verdictKind !== null &&
        isDisputeVerdictKind(row.verdictKind)
          ? row.verdictKind
          : null;
      if (
        row === undefined ||
        verdictKind === null ||
        row.submittedAt === null ||
        row.confirmedAt !== null ||
        // 按读到的那次提交驳回（#2395 防ABA）：提交时刻与传入的期望值
        // 不等（读到之后被驳回并重新提交）时拒绝。四眼原则：驳回人不能
        // 是提交人本人；submitted_by 为 NULL 时按拒绝处理（fail-closed）。
        row.submittedBy === null ||
        row.submittedBy === rejection.rejectedBy ||
        row.submittedAt.getTime() !== rejection.expectedSubmittedAt.getTime()
      ) {
        return undefined;
      }
      // 插入留痕与清空四列必须在同一个事务里（安全与部署约定）：不能
      // 出现留痕没写但列已清空（那次提交就无迹可查）、或留痕写了但列
      // 还在（驳回没生效却留了痕）。
      await tx.insert(schema.disputeVerdictRejections).values({
        assignmentId,
        verdictKind,
        workerBps: row.workerBps,
        submittedBy: row.submittedBy,
        submittedAt: row.submittedAt,
        rejectedBy: rejection.rejectedBy,
        rejectedAt: rejection.rejectedAt,
        // 没带原因写 NULL（旧留痕的形状）
        reason: rejection.reason ?? null,
      });
      const cleared = await tx
        .update(schema.disputes)
        .set({
          verdictKind: null,
          workerBps: null,
          submittedBy: null,
          submittedAt: null,
        })
        .where(eq(schema.disputes.assignmentId, assignmentId))
        .returning();
      return cleared[0] === undefined ? undefined : recordFromRow(cleared[0]);
    });
  }

  async openNoShowAppeal(
    record: DisputeRecord,
  ): Promise<DisputeRecord | undefined> {
    const assignmentId = record.assignmentId;
    if (!isPlausibleId(assignmentId)) return undefined;
    // 前置在 Assignment 上（withdrawn + noShowAt，#2533 decided D1）：
    // 一个事务里先锁 assignments 行再插入（顺序同 rejectSubmitted /
    // confirmWithEntries，反了会死锁）。Assignment 不是 withdrawn、没有
    // noShowAt 或不存在时返回 undefined，什么都不写。
    return this.db.transaction(async (tx) => {
      const locked = await lockAssignmentStatus(tx, assignmentId);
      if (locked?.status !== "withdrawn" || locked.noShowAt === null) {
        return undefined;
      }
      try {
        const rows = await tx
          .insert(schema.disputes)
          .values({
            assignmentId,
            jobId: record.jobId,
            // kind 按方法语义写死：走这个入口开出来的都是 noShow 单
            kind: "noShow",
            raisedBy: record.raisedBy ?? null,
            statement: record.statement ?? null,
            photoRefs: [...record.photoRefs],
          })
          .returning();
        return recordFromRow(rows[0]!);
      } catch (error) {
        // 并发下同一 Assignment 两条记录同时插入：主键只放一条过
        //（同 create；同一单已有验收打回类 Dispute 时同样进这里）
        if (isUniqueViolationOn(error, "disputes_pkey")) {
          throw new DisputeAlreadyExistsError(assignmentId);
        }
        throw error;
      }
    });
  }

  async resolveNoShowAppeal(
    assignmentId: string,
    resolution: {
      verdict: NoShowVerdictKind;
      operatorId: string;
      at: Date;
    },
  ): Promise<DisputeRecord | undefined> {
    if (!isPlausibleId(assignmentId)) return undefined;
    // 条件只在 disputes 行上（kind = noShow 且没裁过）：并发下第二个
    // UPDATE 被行锁挡住，放行后重新判前置条件得 0 行，返回 undefined、
    // 审计表一条不多。裁定与审计事件在同一个事务里（安全与部署约定：
    // 不能裁定了审计没记）；No-show 不动钱，不写 confirmed_*、不碰
    // 账本，也不需要锁 assignments。
    return this.db.transaction(async (tx) => {
      const rows = await tx
        .update(schema.disputes)
        .set({
          verdictKind: resolution.verdict,
          submittedBy: resolution.operatorId,
          submittedAt: resolution.at,
          resolvedAt: resolution.at,
        })
        .where(
          and(
            eq(schema.disputes.assignmentId, assignmentId),
            eq(schema.disputes.kind, "noShow"),
            isNull(schema.disputes.verdictKind),
          ),
        )
        .returning();
      if (rows[0] === undefined) return undefined;
      await tx.insert(schema.noShowVerdictEvents).values({
        assignmentId,
        verdictKind: resolution.verdict,
        operatorId: resolution.operatorId,
        at: resolution.at,
      });
      return recordFromRow(rows[0]);
    });
  }

  async overturnedNoShowAssignmentIds(
    ids: readonly string[],
  ): Promise<Set<string>> {
    // 含 NUL 等形状不合法的 id 会让 PG 抛错：先过滤，滤完为空不查库
    //（调用方按 Worker 的 No-show 行收集 id，没有行时零查库）
    const plausible = ids.filter((id) => isPlausibleId(id));
    if (plausible.length === 0) return new Set<string>();
    // 按 id 列表一次查出（审计表没有 worker_id，不按 Worker 扫全表）；
    // 同一 Assignment 至多一条事件（resolveNoShowAppeal 只在没裁过时
    // 写入），误判成立才计入
    const rows = await this.db
      .select({ assignmentId: schema.noShowVerdictEvents.assignmentId })
      .from(schema.noShowVerdictEvents)
      .where(
        and(
          inTextArray(schema.noShowVerdictEvents.assignmentId, plausible),
          eq(schema.noShowVerdictEvents.verdictKind, "noShowOverturned"),
        ),
      );
    return new Set(rows.map((row) => row.assignmentId));
  }

  async resolvedAssignmentIds(ids: readonly string[]): Promise<Set<string>> {
    // 含 NUL 等形状不合法的 id 会让 PG 抛错：先过滤，滤完为空不查库
    //（调用方按本页 disputed 行收集 id，没有行时零查库）
    const plausible = ids.filter((id) => isPlausibleId(id));
    if (plausible.length === 0) return new Set<string>();
    // 按 id 列表一次查出（不整表读 disputes）；kind 口径与详情页一致
    //（#3651 Watch out）：noShow 申诉裁定也写 resolved_at，同一 Job 旧
    // Assignment 的 noShow 申诉结案不能算到当前 disputed 行头上
    const rows = await this.db
      .select({ assignmentId: schema.disputes.assignmentId })
      .from(schema.disputes)
      .where(
        and(
          inArray(schema.disputes.assignmentId, [...plausible]),
          eq(schema.disputes.kind, "rejection"),
          isNotNull(schema.disputes.resolvedAt),
        ),
      );
    return new Set(rows.map((row) => row.assignmentId));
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

  async lossEventsForWorkers(
    workerIds: readonly string[],
  ): Promise<Map<string, DisputeLossEvent[]>> {
    // 含 NUL 等形状不合法的 id 会让 PG 抛错：先过滤再去重，滤完为空
    // 不查库（#3861 契约：非法 id 返回空 Map、不碰存储）
    const ids = [...new Set(workerIds.filter(isPlausibleId))];
    if (ids.length === 0) return new Map();
    // 一条查询按 worker_id 取回全部候选人的事件（走
    // dispute_loss_events_worker_id_idx），按 seq 排序后分组——分组不
    // 改变组内顺序，各人的事件自然按写入顺序升序。整份列表是同一个
    // text[] 参数（#3860），不用 inArray。
    const rows = await this.db
      .select()
      .from(schema.disputeLossEvents)
      .where(inTextArray(schema.disputeLossEvents.workerId, ids))
      .orderBy(asc(schema.disputeLossEvents.seq));
    return groupLossEventsByWorker(
      rows.map((row) => ({
        workerId: row.workerId,
        assignmentId: row.assignmentId,
        at: row.at,
      })),
    );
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

  async verdictRejectionsFor(
    assignmentId: string,
  ): Promise<DisputeVerdictRejection[]> {
    // 含 NUL 的 id 会让 PG 抛错：形状不合法按「没有留痕」返回空数组
    if (!isPlausibleId(assignmentId)) return [];
    // 一次查询：(assignment_id, seq) 索引同时管过滤与排序，不随表变大
    // 全表扫（#3645 的证据页每个请求查一次）
    const rows = await this.db
      .select()
      .from(schema.disputeVerdictRejections)
      .where(eq(schema.disputeVerdictRejections.assignmentId, assignmentId))
      .orderBy(asc(schema.disputeVerdictRejections.seq));
    return rows.map((row) => ({
      assignmentId: row.assignmentId,
      verdictKind: row.verdictKind,
      // 可空列 NULL 读回时不带该键（对齐 InMemory 的可选字段，契约的
      // toEqual 两端才一致）
      ...(row.workerBps === null ? {} : { workerBps: row.workerBps }),
      submittedBy: row.submittedBy,
      submittedAt: row.submittedAt,
      rejectedBy: row.rejectedBy,
      rejectedAt: row.rejectedAt,
      // reason 同理（#3813）：加列之前的旧留痕是 NULL，读回不带键
      ...(row.reason === null ? {} : { reason: row.reason }),
    }));
  }
}
