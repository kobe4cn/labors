import {
  and,
  asc,
  desc,
  eq,
  inArray,
  isNull,
  like,
  ne,
  notExists,
  or,
  sql,
} from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import type { Pool } from "pg";

import {
  OPEN_WARRANTY_CLAIM_STATUSES,
  ACTIVE_WARRANTY_REPAIR_STATUSES,
  GuaranteeAmountError,
  WarrantyClaimAlreadyOpenError,
  WarrantyClaimStateError,
  WarrantyDisputeAlreadyExistsError,
  assertOpenWarrantyDisputePageQuery,
  guaranteePaidForJob,
  guaranteeRemaining,
  refundBindsDispute,
  groupRecoveryEventsByWorker,
  type GuaranteeCap,
  type NewWarrantyClaim,
  type NewWarrantyDispute,
  type NewWarrantyRepair,
  type NewWarrantyRecoveryEvent,
  type OpenWarrantyDisputePage,
  type WarrantyClaim,
  type WarrantyClaimStatus,
  type WarrantyClaimStore,
  type WarrantyClaimUpdate,
  type ConfirmDisputeRefund,
  type WarrantyDispute,
  type WarrantyDisputeVerdictKind,
  type WarrantyRecoveryEvent,
  type WarrantyRepair,
  type WarrantyRepairStatus,
} from "../core/warranty-claim";
import type { NewLedgerEntry } from "../core/ledger";
import { isPlausibleId } from "../core/ids";
import type { Cents } from "../core/money";
import { currentAmbientTx, type Db, type Tx } from "./ambient-transaction";
import * as schema from "./schema";
import {
  inTextArray,
  isUniqueViolationOn,
  ledgerValues,
} from "./postgres-repository";

/**
 * WarrantyClaimStore 的 PostgreSQL 适配器（ADR 0005：Drizzle 只出现在
 * app/db/）。行为对齐 InMemoryWarrantyClaimStore：listByStatuses 按 seq
 * （插入顺序）返回；条件更新按返回行数判断成败（#325 先例：形状不对的
 * id 不碰数据库，含 NUL 的 id 会让 PG 抛 500）。「同一 Assignment 至多
 * 一张未结 Claim」的并发最终防线是迁移 0014 的 partial unique index，
 * 插入撞 23505 转成与内存实现相同的业务错误。
 */

type WarrantyClaimRow = typeof schema.warrantyClaims.$inferSelect;
type WarrantyRepairRow = typeof schema.warrantyRepairs.$inferSelect;

/**
 * completeRepair 事务内部的哨兵错误（#459）：返修单前置不满足时抛出以
 * 触发回滚（Claim 的 UPDATE 已经写过，事务回调 return 只会提交它），
 * 在方法出口转成 undefined 返回，不向调用方冒泡。
 */
class RepairPreconditionFailedError extends Error {
  constructor() {
    super("warranty repair precondition failed");
    this.name = "RepairPreconditionFailedError";
  }
}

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
    // repair_photo_refs 是 notNull 的 jsonb（默认 '[]'），读回总是数组；
    // repair_note 可空，NULL 表示没写说明（不带该键，对齐内存实现）。
    repairPhotoRefs: row.repairPhotoRefs,
  };
  if (row.repairNote !== null) claim.repairNote = row.repairNote;
  if (row.respondedAt !== null) claim.respondedAt = row.respondedAt;
  if (row.repairSubmittedAt !== null) {
    claim.repairSubmittedAt = row.repairSubmittedAt;
  }
  if (row.closedAt !== null) claim.closedAt = row.closedAt;
  if (row.timedOutAt !== null) claim.timedOutAt = row.timedOutAt;
  if (row.recoverySettledAt !== null) {
    claim.recoverySettledAt = row.recoverySettledAt;
  }
  if (row.guaranteedBy !== null) claim.guaranteedBy = row.guaranteedBy;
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
  if (update.timedOutAt !== undefined) {
    columns.timedOutAt = update.timedOutAt;
  }
  if (update.repairPhotoRefs !== undefined) {
    columns.repairPhotoRefs = update.repairPhotoRefs;
  }
  if (update.repairNote !== undefined) {
    columns.repairNote = update.repairNote;
  }
  if (update.guaranteedBy !== undefined) {
    columns.guaranteedBy = update.guaranteedBy;
  }
  return columns;
}

function repairFromRow(row: WarrantyRepairRow): WarrantyRepair {
  const repair: WarrantyRepair = {
    id: row.id,
    claimId: row.claimId,
    jobId: row.jobId,
    workerId: row.workerId,
    fee: row.fee,
    status: row.status,
    assignedBy: row.assignedBy,
    assignedAt: row.assignedAt,
  };
  if (row.submittedAt !== null) repair.submittedAt = row.submittedAt;
  if (row.completedAt !== null) repair.completedAt = row.completedAt;
  if (row.endedAt !== null) repair.endedAt = row.endedAt;
  if (row.cancelledBy !== null) repair.cancelledBy = row.cancelledBy;
  if (row.recoveryEscalatedAt !== null) {
    repair.recoveryEscalatedAt = row.recoveryEscalatedAt;
  }
  if (row.recoverySettledAt !== null) {
    repair.recoverySettledAt = row.recoverySettledAt;
  }
  return repair;
}

type WarrantyDisputeRow = typeof schema.warrantyDisputes.$inferSelect;

function disputeFromRow(row: WarrantyDisputeRow): WarrantyDispute {
  // statement 是 jsonb（LocalizedText），里面没有 Date，不需要转回。
  const dispute: WarrantyDispute = {
    id: row.id,
    claimId: row.claimId,
    assignmentId: row.assignmentId,
    jobId: row.jobId,
    raisedBy: row.raisedBy,
    raisedAt: row.raisedAt,
    statement: row.statement,
    photoRefs: row.photoRefs,
  };
  if (row.verdictKind !== null) dispute.verdictKind = row.verdictKind;
  if (row.amountCents !== null) dispute.amountCents = row.amountCents;
  if (row.submittedBy !== null) dispute.submittedBy = row.submittedBy;
  if (row.submittedAt !== null) dispute.submittedAt = row.submittedAt;
  if (row.confirmedBy !== null) dispute.confirmedBy = row.confirmedBy;
  if (row.resolvedAt !== null) dispute.resolvedAt = row.resolvedAt;
  return dispute;
}

/**
 * 同一事务、同一把 Assignment 行锁内读该 Job 的 Guarantee 已占用额度
 * （#458）：已赔 / 已出资合计（GUARANTEE → REQUESTER:* / PAYABLE:*，过滤
 * 条件与 guaranteePaidForJob 同一份）+ 进行中返修单的返修费
 * （activeRepairFeesForJob 同一份）。transitionWithEntries 与
 * assignRepair 共用，保证「退款 vs 指派」互相占用同一把尺子。
 */
async function guaranteeOccupiedForJob(tx: Tx, jobId: string): Promise<number> {
  const sumRows = await tx
    .select({
      total: sql<string>`coalesce(sum(${schema.ledgerEntries.amount}), 0)`,
    })
    .from(schema.ledgerEntries)
    .where(
      and(
        eq(schema.ledgerEntries.fromAccount, "GUARANTEE"),
        or(
          like(schema.ledgerEntries.toAccount, "REQUESTER:%"),
          like(schema.ledgerEntries.toAccount, "PAYABLE:%"),
        ),
        eq(schema.ledgerEntries.jobId, jobId),
      ),
    );
  const repairRows = await tx
    .select({
      total: sql<string>`coalesce(sum(${schema.warrantyRepairs.fee}), 0)`,
    })
    .from(schema.warrantyRepairs)
    .where(
      and(
        eq(schema.warrantyRepairs.jobId, jobId),
        inArray(
          schema.warrantyRepairs.status,
          [...ACTIVE_WARRANTY_REPAIR_STATUSES],
        ),
      ),
    );
  return Number(sumRows[0]?.total ?? 0) + Number(repairRows[0]?.total ?? 0);
}

export class PostgresWarrantyClaimStore implements WarrantyClaimStore {
  /** 没有环境事务时的执行器；有环境事务时经下面的 getter 转入 tx。 */
  private readonly baseDb: Db;

  constructor(pool: Pool) {
    this.baseDb = drizzle(pool, { schema });
  }

  /**
   * 同 PostgresDisputeStore 的 getter（#3175）：环境事务里所有写（含
   * this.db.transaction 的原子段）落在外层 tx 上（savepoint），与审计
   * 行同事务提交 / 回滚（ADR 0027「存储」）；不在环境事务里时行为不变。
   * 局限同 PostgresRepository.db 的注释：环境事务里捕获写库错误再继续
   * 写同事务的路径不能用（tx 已 aborted）。
   */
  private get db(): Db {
    return currentAmbientTx() ?? this.baseDb;
  }

  async insert(claim: NewWarrantyClaim): Promise<WarrantyClaim> {
    // 先锁 Assignment 行再插（与 assignRepair / transitionWithEntries 同一
    // 加锁顺序）：不锁时，插入先在 partial unique index 里占位，再在外键
    // 检查里对 Assignment 行取 KEY SHARE；而 assignRepair 已持 Assignment
    // 行的 FOR UPDATE、正要把 refused 推进 reassigned，它的唯一性检查等
    // 这次插入、这次插入的外键检查等它——死锁，PG 掐掉一边，发起返修申请
    // 冒成 500（CI 上 #1685 的并发用例偶发失败）。先排队拿同一把锁，
    // 指派提交后再插，就稳定撞唯一索引、转成 WarrantyClaimAlreadyOpenError。
    // 有意用 FOR UPDATE 而不是刚好够用的 KEY SHARE：与本文件其他路径同一
    // 把锁、不易被后续改动破坏；raise 低频，多排一会儿队可以接受。不变量：
    // 凡是会把 Claim 写进 partial index 状态集合的路径，都必须先锁 Assignment。
    try {
      const rows = await this.db.transaction(async (tx) => {
        await tx
          .select({ id: schema.assignments.id })
          .from(schema.assignments)
          .where(eq(schema.assignments.id, claim.assignmentId))
          .for("update");
        return tx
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
            // 返修凭证（#2802）：insert 不带时按空数组存（列默认 '[]'
            // 同构）；说明可空。
            repairPhotoRefs: claim.repairPhotoRefs ?? [],
            repairNote: claim.repairNote ?? null,
            respondedAt: claim.respondedAt,
            repairSubmittedAt: claim.repairSubmittedAt,
            closedAt: claim.closedAt,
          })
          .returning();
      });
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
    recoveryEvent?: NewWarrantyRecoveryEvent,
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
        // sum 读到先提交事务已落的账与返修单，合计不会超上限。超了就
        // 抛错，事务回滚，上面的状态 UPDATE 一并撤销。已赔 / 已出资 +
        // 进行中返修占用都在 guaranteeOccupiedForJob 里读（#458）。
        const occupied = await guaranteeOccupiedForJob(tx, cap.jobId);
        if (occupied + guaranteePaidForJob(entries, cap.jobId) > cap.limit) {
          throw new GuaranteeAmountError(
            `job ${cap.jobId} already paid ${occupied} cents; this payout would exceed the per-job cap ${cap.limit}`,
          );
        }
      }
      for (const entry of entries) {
        await tx.insert(schema.ledgerEntries).values(ledgerValues(entry));
      }
      // Recovery 事件与状态、账本同一事务（#1046）：走到这里说明 cap 检查
      // 与状态 UPDATE 都已通过；抛错 / 返回 undefined 的路径不经过这里。
      // claimId / workerId 取 RETURNING 行（该 Claim 自己的原 Worker）。
      if (recoveryEvent !== undefined) {
        await tx.insert(schema.warrantyRecoveryEvents).values({
          claimId: rows[0].id,
          workerId: rows[0].workerId,
          cause: recoveryEvent.cause,
          source: recoveryEvent.source,
          at: recoveryEvent.at,
        });
      }
      return claimFromRow(rows[0]);
    });
  }

  async assignRepair(
    claimId: string,
    expected: readonly WarrantyClaimStatus[],
    update: WarrantyClaimUpdate,
    repair: NewWarrantyRepair,
    cap: GuaranteeCap,
  ): Promise<WarrantyClaim | undefined> {
    if (!isPlausibleId(claimId) || expected.length === 0) return undefined;
    // 与 transitionWithEntries 同一事务骨架，但 Assignment 行**无条件**先
    // 锁：guarantee 只在带 cap 时锁（core 总是带），指派恒锁同一行，两边
    // 在同一把锁上排队，「指派 vs guarantee」的并发额度检查才成立
    //（#458；不锁的话两个事务各读各的旧占用，双双放行就超上限）。
    try {
      return await this.db.transaction(async (tx) => {
        const claimRows = await tx
          .select({ assignmentId: schema.warrantyClaims.assignmentId })
          .from(schema.warrantyClaims)
          .where(eq(schema.warrantyClaims.id, claimId));
        if (claimRows[0] === undefined) return undefined;
        await tx
          .select({ id: schema.assignments.id })
          .from(schema.assignments)
          .where(eq(schema.assignments.id, claimRows[0].assignmentId))
          .for("update");
        // 拿到锁后先做带前置状态的条件 UPDATE，再查占用（顺序与内存实现
        // 一致）：状态不符时返回 undefined，不因占用已满误抛
        // GuaranteeAmountError。WHERE 里的 NOT EXISTS（#1981，验收标准 3）
        // 是「Claim 有未结案（resolved_at 为空）的质保期 Dispute」的门禁：
        // 检查在锁后、并进同一条 UPDATE（ADR 0005，不能先读再判），按
        // Claim 过滤（#432 决定 2A）——别的 Claim 上的 Dispute 不拦这张。
        const rows = await tx
          .update(schema.warrantyClaims)
          .set(columnsOf(update))
          .where(
            and(
              eq(schema.warrantyClaims.id, claimId),
              inArray(schema.warrantyClaims.status, [...expected]),
              notExists(
                tx
                  .select({ one: sql`1` })
                  .from(schema.warrantyDisputes)
                  .where(
                    and(
                      eq(schema.warrantyDisputes.claimId, claimId),
                      isNull(schema.warrantyDisputes.resolvedAt),
                    ),
                  ),
              ),
            ),
          )
          .returning();
        if (rows[0] === undefined) return undefined;
        const occupied = await guaranteeOccupiedForJob(tx, cap.jobId);
        if (occupied + repair.fee > cap.limit) {
          throw new GuaranteeAmountError(
            `job ${cap.jobId} already paid ${occupied} cents; this repair would exceed the per-job cap ${cap.limit}`,
            // 剩余额度随错误带出（#3444）：occupied 就是已占用，不再多查。
            guaranteeRemaining(cap.limit, occupied),
          );
        }
        // 指派不写账本（#332 决定 4A）：返修费只在返修单上占用。
        await tx.insert(schema.warrantyRepairs).values({
          id: crypto.randomUUID(),
          claimId: repair.claimId,
          jobId: repair.jobId,
          workerId: repair.workerId,
          fee: repair.fee,
          status: repair.status,
          assignedBy: repair.assignedBy,
          assignedAt: repair.assignedAt,
          submittedAt: repair.submittedAt,
          completedAt: repair.completedAt,
          endedAt: repair.endedAt,
        });
        return claimFromRow(rows[0]);
      });
    } catch (error) {
      // 指派把本张推进 reassigned（挡住发起，#1685）：同一 Assignment 已有
      // 别的挡住发起的 Claim 时，上面的条件 UPDATE 撞 partial unique
      // index，转成 undefined（core 抛 WarrantyClaimStateError → 路由
      // 409），不再冒成 500。
      if (
        isUniqueViolationOn(error, "warranty_claims_one_open_per_assignment")
      ) {
        return undefined;
      }
      throw error;
    }
  }

  async getRepairByClaim(claimId: string): Promise<WarrantyRepair | undefined> {
    if (!isPlausibleId(claimId)) return undefined;
    // 最新的一张（#758 再派后旧单已超时 / 取消）：seq 倒序取第一张。
    const rows = await this.db
      .select()
      .from(schema.warrantyRepairs)
      .where(eq(schema.warrantyRepairs.claimId, claimId))
      .orderBy(desc(schema.warrantyRepairs.seq))
      .limit(1);
    return rows[0] === undefined ? undefined : repairFromRow(rows[0]);
  }

  async listRepairsByClaims(
    claimIds: readonly string[],
  ): Promise<WarrantyRepair[]> {
    // 混入非法 id 时忽略（#3668）；全部非法 / 为空不查库。
    const ids = [...new Set(claimIds.filter(isPlausibleId))];
    if (ids.length === 0) return [];
    // 一次 inArray 查询；assignedAt 升序，同刻按 seq（写入顺序）。
    const rows = await this.db
      .select()
      .from(schema.warrantyRepairs)
      .where(inArray(schema.warrantyRepairs.claimId, ids))
      .orderBy(
        asc(schema.warrantyRepairs.assignedAt),
        asc(schema.warrantyRepairs.seq),
      );
    return rows.map(repairFromRow);
  }

  async submitRepair(
    repairId: string,
    at: Date,
  ): Promise<WarrantyRepair | undefined> {
    if (!isPlausibleId(repairId)) return undefined;
    const rows = await this.db
      .update(schema.warrantyRepairs)
      .set({ status: "submitted", submittedAt: at })
      .where(
        and(
          eq(schema.warrantyRepairs.id, repairId),
          // 前置状态条件防并发覆盖（写法同 Claim 的 transition）
          eq(schema.warrantyRepairs.status, "assigned"),
        ),
      )
      .returning();
    return rows[0] === undefined ? undefined : repairFromRow(rows[0]);
  }

  async completeRepair(
    claimId: string,
    claimUpdate: WarrantyClaimUpdate & { closedAt: Date },
    entries: readonly NewLedgerEntry[],
    recoveryEvent?: NewWarrantyRecoveryEvent,
  ): Promise<WarrantyClaim | undefined> {
    if (!isPlausibleId(claimId)) return undefined;
    // 照 assignRepair：Assignment 行**无条件**先锁。本方法不做 cap 检查，
    // 但写入的 GUARANTEE → PAYABLE:* 出资账计入该 Job 的累计上限
    //（guaranteeOccupiedForJob）：不锁的话并发 assignRepair / guarantee
    // 在锁上排队不到本事务，会按旧的已赔合计放行而超上限。这把锁也让
    // 并发确认只记一次账：第二个事务的 Claim 条件 UPDATE 等行锁放行后
    // 重判前置（reassigned）得 0 行，返回 undefined。
    //
    // 返修单前置不满足时要抛哨兵错误回滚：事务回调里 return 只会提交
    // 已写的语句（那时 Claim 已被改成 closed），不能像单条件 UPDATE 的
    // 方法那样直接 return undefined。
    try {
      return await this.db.transaction(async (tx) => {
        const claimRows = await tx
          .select({ assignmentId: schema.warrantyClaims.assignmentId })
          .from(schema.warrantyClaims)
          .where(eq(schema.warrantyClaims.id, claimId));
        if (claimRows[0] === undefined) return undefined;
        await tx
          .select({ id: schema.assignments.id })
          .from(schema.assignments)
          .where(eq(schema.assignments.id, claimRows[0].assignmentId))
          .for("update");
        const claimUpdated = await tx
          .update(schema.warrantyClaims)
          .set(columnsOf(claimUpdate))
          .where(
            and(
              eq(schema.warrantyClaims.id, claimId),
              eq(schema.warrantyClaims.status, "reassigned"),
            ),
          )
          .returning();
        // 到这里为止本事务还没写过任何行，直接返回即可（无写入可回滚）
        if (claimUpdated[0] === undefined) return undefined;
        // 返修单 completedAt 取 claimUpdate.closedAt（同一确认时刻）
        const repairUpdated = await tx
          .update(schema.warrantyRepairs)
          .set({ status: "completed", completedAt: claimUpdate.closedAt })
          .where(
            and(
              eq(schema.warrantyRepairs.claimId, claimId),
              eq(schema.warrantyRepairs.status, "submitted"),
            ),
          )
          .returning();
        if (repairUpdated[0] === undefined) {
          throw new RepairPreconditionFailedError();
        }
        for (const entry of entries) {
          await tx.insert(schema.ledgerEntries).values(ledgerValues(entry));
        }
        // Recovery 事件与状态、账本同一事务（#1046）。cause 必须由命令层
        // 传入：RETURNING 拿到的 Claim 行 closedAt 已被本次 UPDATE 覆盖，
        // 在适配器里推会永远得到 timedOut。
        if (recoveryEvent !== undefined) {
          await tx.insert(schema.warrantyRecoveryEvents).values({
            claimId: claimUpdated[0].id,
            workerId: claimUpdated[0].workerId,
            cause: recoveryEvent.cause,
            source: recoveryEvent.source,
            at: recoveryEvent.at,
          });
        }
        return claimFromRow(claimUpdated[0]);
      });
    } catch (error) {
      if (error instanceof RepairPreconditionFailedError) return undefined;
      throw error;
    }
  }

  async releaseRepair(
    repairId: string,
    to: "timedOut" | "cancelled",
    at: Date,
    cancelledBy?: string,
  ): Promise<WarrantyRepair | undefined> {
    if (!isPlausibleId(repairId)) return undefined;
    // 事务骨架照 completeRepair：Assignment 行**无条件**先锁——释放会把
    // 返修费从进行中占用里拿掉（activeRepairFeesForJob 同一份 SQL），并发
    // assignRepair / guarantee 的额度检查必须与本事务在同一把锁上排队，
    // 否则两边各读各的占用就放行超上限。返修单与 Claim 的条件 UPDATE 任一
    // 0 行都抛哨兵错误回滚（那时另一边可能已写过，return 只会提交）。
    try {
      return await this.db.transaction(async (tx) => {
        const repairRows = await tx
          .select({ claimId: schema.warrantyRepairs.claimId })
          .from(schema.warrantyRepairs)
          .where(eq(schema.warrantyRepairs.id, repairId));
        if (repairRows[0] === undefined) return undefined;
        const claimRows = await tx
          .select({ assignmentId: schema.warrantyClaims.assignmentId })
          .from(schema.warrantyClaims)
          .where(eq(schema.warrantyClaims.id, repairRows[0].claimId));
        if (claimRows[0] === undefined) return undefined;
        await tx
          .select({ id: schema.assignments.id })
          .from(schema.assignments)
          .where(eq(schema.assignments.id, claimRows[0].assignmentId))
          .for("update");
        // 取消才写取消人（#884），与状态、endedAt 同一条 UPDATE 保持
        // 原子；timedOut 不碰这一列（保持 NULL）。
        const repairSet: {
          status: "timedOut" | "cancelled";
          endedAt: Date;
          cancelledBy?: string | null;
        } = { status: to, endedAt: at };
        if (to === "cancelled") repairSet.cancelledBy = cancelledBy ?? null;
        const repairUpdated = await tx
          .update(schema.warrantyRepairs)
          .set(repairSet)
          .where(
            and(
              eq(schema.warrantyRepairs.id, repairId),
              eq(schema.warrantyRepairs.status, "assigned"),
            ),
          )
          .returning();
        if (repairUpdated[0] === undefined) {
          throw new RepairPreconditionFailedError();
        }
        // Claim 退回状态在 SQL 里由 closed_at 推导（decided）：NULL →
        // refused（refused 从不写 closed_at），有值 → timedOut；closed_at
        // 等其余列一律不动。
        const claimUpdated = await tx
          .update(schema.warrantyClaims)
          .set({
            status: sql`case when ${schema.warrantyClaims.closedAt} is null then 'refused' else 'timedOut' end`,
          })
          .where(
            and(
              eq(schema.warrantyClaims.id, repairRows[0].claimId),
              eq(schema.warrantyClaims.status, "reassigned"),
            ),
          )
          .returning();
        if (claimUpdated[0] === undefined) {
          throw new RepairPreconditionFailedError();
        }
        return repairFromRow(repairUpdated[0]);
      });
    } catch (error) {
      if (error instanceof RepairPreconditionFailedError) return undefined;
      throw error;
    }
  }

  async listRepairsByStatuses(
    statuses: readonly WarrantyRepairStatus[],
  ): Promise<WarrantyRepair[]> {
    if (statuses.length === 0) return [];
    const rows = await this.db
      .select()
      .from(schema.warrantyRepairs)
      .where(inArray(schema.warrantyRepairs.status, [...statuses]))
      .orderBy(schema.warrantyRepairs.seq);
    return rows.map(repairFromRow);
  }

  async listEscalatableRepairs(): Promise<
    Array<{ repair: WarrantyRepair; originalWorkerId: string }>
  > {
    // 原 Worker 只在 Claim 上（返修单的 worker_id 是被指派的新 Worker），
    // inner join 顺带把 Claim 已不存在的返修单排除掉。
    const rows = await this.db
      .select({
        repair: schema.warrantyRepairs,
        originalWorkerId: schema.warrantyClaims.workerId,
      })
      .from(schema.warrantyRepairs)
      .innerJoin(
        schema.warrantyClaims,
        eq(schema.warrantyRepairs.claimId, schema.warrantyClaims.id),
      )
      .where(
        and(
          eq(schema.warrantyRepairs.status, "completed"),
          isNull(schema.warrantyRepairs.recoveryEscalatedAt),
          // 已结清的（#1023）不再进入升级候选
          isNull(schema.warrantyRepairs.recoverySettledAt),
        ),
      )
      .orderBy(schema.warrantyRepairs.seq);
    return rows.map((row) => ({
      repair: repairFromRow(row.repair),
      originalWorkerId: row.originalWorkerId,
    }));
  }

  async markRepairRecoveryEscalated(
    repairId: string,
    at: Date,
  ): Promise<WarrantyRepair | undefined> {
    if (!isPlausibleId(repairId)) return undefined;
    const rows = await this.db
      .update(schema.warrantyRepairs)
      .set({ recoveryEscalatedAt: at })
      .where(
        and(
          eq(schema.warrantyRepairs.id, repairId),
          // 前置条件防并发重复标记（写法同 submitRepair）
          eq(schema.warrantyRepairs.status, "completed"),
          isNull(schema.warrantyRepairs.recoveryEscalatedAt),
        ),
      )
      .returning();
    return rows[0] === undefined ? undefined : repairFromRow(rows[0]);
  }

  async listEscalatableClaims(): Promise<WarrantyClaim[]> {
    const rows = await this.db
      .select()
      .from(schema.warrantyClaims)
      .where(
        and(
          eq(schema.warrantyClaims.status, "guaranteed"),
          // 已结清的（#1023）不再扫描，候选列表只增不减的问题由此收口
          isNull(schema.warrantyClaims.recoverySettledAt),
        ),
      )
      .orderBy(schema.warrantyClaims.seq);
    return rows.map(claimFromRow);
  }

  async markClaimRecoverySettled(
    claimId: string,
    at: Date,
  ): Promise<WarrantyClaim | undefined> {
    if (!isPlausibleId(claimId)) return undefined;
    const rows = await this.db
      .update(schema.warrantyClaims)
      .set({ recoverySettledAt: at })
      .where(
        and(
          eq(schema.warrantyClaims.id, claimId),
          // 前置条件（仍是 guaranteed 且未结清）防并发重复写 / 覆盖
          eq(schema.warrantyClaims.status, "guaranteed"),
          isNull(schema.warrantyClaims.recoverySettledAt),
        ),
      )
      .returning();
    return rows[0] === undefined ? undefined : claimFromRow(rows[0]);
  }

  async markRepairRecoverySettled(
    repairId: string,
    at: Date,
  ): Promise<WarrantyRepair | undefined> {
    if (!isPlausibleId(repairId)) return undefined;
    const rows = await this.db
      .update(schema.warrantyRepairs)
      .set({ recoverySettledAt: at })
      .where(
        and(
          eq(schema.warrantyRepairs.id, repairId),
          // 不比状态：completed 是终态（滞留规则的候选里也只有 completed），
          // 结清时刻为空就是全部前置条件
          isNull(schema.warrantyRepairs.recoverySettledAt),
        ),
      )
      .returning();
    return rows[0] === undefined ? undefined : repairFromRow(rows[0]);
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

  async listByAssignment(assignmentId: string): Promise<WarrantyClaim[]> {
    // 形状不对的 id 不碰数据库（写法同 recoveryEventsForWorker）
    if (!isPlausibleId(assignmentId)) return [];
    // ORDER BY seq = 写入顺序，与内存实现的保存顺序对齐；含已结束的
    const rows = await this.db
      .select()
      .from(schema.warrantyClaims)
      .where(eq(schema.warrantyClaims.assignmentId, assignmentId))
      .orderBy(schema.warrantyClaims.seq);
    return rows.map(claimFromRow);
  }

  async listByWorker(workerId: string): Promise<WarrantyClaim[]> {
    if (!isPlausibleId(workerId)) return [];
    const rows = await this.db
      .select()
      .from(schema.warrantyClaims)
      .where(eq(schema.warrantyClaims.workerId, workerId))
      .orderBy(schema.warrantyClaims.seq);
    return rows.map(claimFromRow);
  }

  async listRepairsByWorker(
    workerId: string,
  ): Promise<Array<{ repair: WarrantyRepair; claim: WarrantyClaim }>> {
    if (!isPlausibleId(workerId)) return [];
    // inner join 一次带上每张返修单的 Claim（不逐条查），顺带把 Claim 已
    // 不存在的返修单排除掉，与内存实现对齐；worker_id 上没有索引，不另
    // 加迁移（#1594）。ORDER BY seq DESC = 最新派的在前，与内存实现的对齐。
    const rows = await this.db
      .select({ repair: schema.warrantyRepairs, claim: schema.warrantyClaims })
      .from(schema.warrantyRepairs)
      .innerJoin(
        schema.warrantyClaims,
        eq(schema.warrantyRepairs.claimId, schema.warrantyClaims.id),
      )
      .where(eq(schema.warrantyRepairs.workerId, workerId))
      .orderBy(desc(schema.warrantyRepairs.seq));
    return rows.map((row) => ({
      repair: repairFromRow(row.repair),
      claim: claimFromRow(row.claim),
    }));
  }

  async recoveryEventsForWorker(
    workerId: string,
  ): Promise<WarrantyRecoveryEvent[]> {
    // 形状不对的 id 不碰数据库（写法同 lossEventsForWorker）
    if (!isPlausibleId(workerId)) return [];
    // ORDER BY seq = 写入顺序，与内存实现的保存顺序对齐
    const rows = await this.db
      .select()
      .from(schema.warrantyRecoveryEvents)
      .where(eq(schema.warrantyRecoveryEvents.workerId, workerId))
      .orderBy(asc(schema.warrantyRecoveryEvents.seq));
    return rows.map((row) => ({
      claimId: row.claimId,
      workerId: row.workerId,
      cause: row.cause,
      source: row.source,
      at: row.at,
    }));
  }

  async recoveryEventsForWorkers(
    workerIds: readonly string[],
  ): Promise<Map<string, WarrantyRecoveryEvent[]>> {
    // 含 NUL 等形状不合法的 id 会让 PG 抛错：先过滤再去重，滤完为空
    // 不查库（#3862 契约：非法 id 返回空 Map、不碰存储）
    const ids = [...new Set(workerIds.filter(isPlausibleId))];
    if (ids.length === 0) return new Map();
    // 一条查询按 worker_id 取回全部候选人的事件（走
    // warranty_recovery_events_worker_id_idx），按 seq 排序后分组——分组
    // 不改变组内顺序，各人的事件自然按写入顺序。整份列表是同一个
    // text[] 参数（#3860），不用 inArray。
    const rows = await this.db
      .select()
      .from(schema.warrantyRecoveryEvents)
      .where(inTextArray(schema.warrantyRecoveryEvents.workerId, ids))
      .orderBy(asc(schema.warrantyRecoveryEvents.seq));
    return groupRecoveryEventsByWorker(
      rows.map((row) => ({
        claimId: row.claimId,
        workerId: row.workerId,
        cause: row.cause,
        source: row.source,
        at: row.at,
      })),
    );
  }

  async insertDispute(dispute: NewWarrantyDispute): Promise<WarrantyDispute> {
    try {
      return await this.db.transaction(async (tx) => {
        // 先按 claimId 找到 Claim 的 Assignment 行并锁住（#1981，验收标准
        // 1）：与 assignRepair / insert（Claim）锁同一行，发起 Dispute 与
        // 另派返修、开新 Claim 在同一把锁上排队，之后的状态复查才是「锁后
        // 复查」（ADR 0005）。锁的是 Claim 自己的 assignment_id（不是
        // payload 里的）——这正是 assignRepair 锁的那一行，payload 的
        // assignment_id 留给插行时的外键去验。Claim 不存在时没有行可锁，
        // 跳过状态检查，插行时撞外键抛原始错误（#1979 口径）；claimId
        // 形状不对（含 NUL 等）这条查询就抛原始错误，到不了后面。
        const claimRows = await tx
          .select({ assignmentId: schema.warrantyClaims.assignmentId })
          .from(schema.warrantyClaims)
          .where(eq(schema.warrantyClaims.id, dispute.claimId));
        if (claimRows[0] !== undefined) {
          await tx
            .select({ id: schema.assignments.id })
            .from(schema.assignments)
            .where(eq(schema.assignments.id, claimRows[0].assignmentId))
            .for("update");
          // 拿到锁后复查 Claim 仍是 refused / timedOut：并发下可能同时
          // 通过上层（facade）的前置检查，存储层再挡一道（与内存实现
          // 同型，core 转成同款业务错误）。状态要在锁之后重读——上面
          // 那条查询是拿锁地址用的，读到的状态可能已被排队的事务改掉。
          const statusRows = await tx
            .select({ status: schema.warrantyClaims.status })
            .from(schema.warrantyClaims)
            .where(eq(schema.warrantyClaims.id, dispute.claimId));
          const status = statusRows[0]?.status;
          if (
            status !== undefined &&
            status !== "refused" &&
            status !== "timedOut"
          ) {
            throw new WarrantyClaimStateError(
              dispute.claimId,
              `in status ${status}`,
            );
          }
        }
        const rows = await tx
          .insert(schema.warrantyDisputes)
          .values({
            id: crypto.randomUUID(),
            claimId: dispute.claimId,
            assignmentId: dispute.assignmentId,
            jobId: dispute.jobId,
            raisedBy: dispute.raisedBy,
            raisedAt: dispute.raisedAt,
            statement: dispute.statement,
            photoRefs: [...dispute.photoRefs],
            verdictKind: dispute.verdictKind ?? null,
            amountCents: dispute.amountCents ?? null,
            submittedBy: dispute.submittedBy ?? null,
            submittedAt: dispute.submittedAt ?? null,
            confirmedBy: dispute.confirmedBy ?? null,
            resolvedAt: dispute.resolvedAt ?? null,
          })
          .returning();
        return disputeFromRow(rows[0]!);
      });
    } catch (error) {
      // 并发下两次发起同时插入：claim_id 的唯一约束只放一张过（#432
      // 决定 2A），转成与内存实现相同的业务错误。唯一约束在插行时检查、
      // 外键是行后触发器，所以重复发起先于 assignment_id 的外键报错
      //（与内存实现的检查次序一致，#1979）。
      if (isUniqueViolationOn(error, "warranty_disputes_claim_id_unique")) {
        throw new WarrantyDisputeAlreadyExistsError(dispute.claimId);
      }
      throw error;
    }
  }

  async getDisputeByClaim(
    claimId: string,
  ): Promise<WarrantyDispute | undefined> {
    if (!isPlausibleId(claimId)) return undefined;
    const rows = await this.db
      .select()
      .from(schema.warrantyDisputes)
      .where(eq(schema.warrantyDisputes.claimId, claimId));
    return rows[0] === undefined ? undefined : disputeFromRow(rows[0]);
  }

  async listDisputesByAssignment(
    assignmentId: string,
  ): Promise<Array<{ dispute: WarrantyDispute; claim: WarrantyClaim }>> {
    if (!isPlausibleId(assignmentId)) return [];
    // 固定 1 次查询（inner join 带上每条 Dispute 的 Claim，不逐条查），
    // 顺带把 Claim 已不存在的 Dispute 排除掉，与内存实现对齐（写法同
    // listRepairsByWorker）。ORDER BY seq = Dispute 的写入顺序。
    const rows = await this.db
      .select({ dispute: schema.warrantyDisputes, claim: schema.warrantyClaims })
      .from(schema.warrantyDisputes)
      .innerJoin(
        schema.warrantyClaims,
        eq(schema.warrantyDisputes.claimId, schema.warrantyClaims.id),
      )
      .where(eq(schema.warrantyClaims.assignmentId, assignmentId))
      .orderBy(schema.warrantyDisputes.seq);
    return rows.map((row) => ({
      dispute: disputeFromRow(row.dispute),
      claim: claimFromRow(row.claim),
    }));
  }

  // photo_refs 是 jsonb（不是 text[]），不能用 = ANY；@> jsonb_build_array
  // 做包含判断（jsonb 数组包含 = 元素完整相等，与内存实现逐条相等一致，
  // 写法同 postgres-dispute-store.ts 的 findByPhotoRef）。ref 走参数绑定，
  // 不拼字符串。每个请求固定 1 次查询。
  async findDisputeByPhotoRef(
    ref: string,
  ): Promise<WarrantyDispute | undefined> {
    // ref 含 NUL 时 PG 直接抛 invalid byte sequence（同 get* 的做法，
    // #325）：形状不对的 ref 不碰库，按「没有 Dispute 引用它」返回
    if (!isPlausibleId(ref)) return undefined;
    const rows = await this.db
      .select()
      .from(schema.warrantyDisputes)
      .where(
        sql`${schema.warrantyDisputes.photoRefs} @> jsonb_build_array(${ref}::text)`,
      )
      .limit(1);
    return rows[0] === undefined ? undefined : disputeFromRow(rows[0]);
  }

  // 返修照片的 ref 查 Claim（#2802）：repair_photo_refs 同样是 jsonb
  //（不是 text[]），@> jsonb_build_array 做包含判断（完整相等才算命中，
  // 写法同上面的 findDisputeByPhotoRef）。ref 走参数绑定，不拼字符串。
  // 每个请求固定 1 次查询。
  async findClaimByRepairPhotoRef(
    ref: string,
  ): Promise<WarrantyClaim | undefined> {
    if (!isPlausibleId(ref)) return undefined;
    const rows = await this.db
      .select()
      .from(schema.warrantyClaims)
      .where(
        sql`${schema.warrantyClaims.repairPhotoRefs} @> jsonb_build_array(${ref}::text)`,
      )
      .limit(1);
    return rows[0] === undefined ? undefined : claimFromRow(rows[0]);
  }

  async listOpenDisputes(): Promise<WarrantyDispute[]> {
    const rows = await this.db
      .select()
      .from(schema.warrantyDisputes)
      // 未结案 = 财务还没确认（resolvedAt 为空）；ORDER BY seq = 写入顺序
      .where(isNull(schema.warrantyDisputes.resolvedAt))
      .orderBy(schema.warrantyDisputes.seq);
    return rows.map(disputeFromRow);
  }

  // count 与本页各一条（见端口注释）；limit = 0 只发 count。未结案 =
  // 财务还没确认（resolvedAt 为空）；ORDER BY seq = 写入顺序，与
  // listOpenDisputes 一致。
  async listOpenDisputesPage(params: {
    limit: number;
    offset: number;
  }): Promise<OpenWarrantyDisputePage> {
    assertOpenWarrantyDisputePageQuery({
      limit: params.limit,
      offset: params.offset,
    });
    const countRows = await this.db
      .select({ total: sql<string>`count(*)` })
      .from(schema.warrantyDisputes)
      .where(isNull(schema.warrantyDisputes.resolvedAt));
    const total = Number(countRows[0]?.total ?? 0);
    if (params.limit === 0) {
      return { disputes: [], total };
    }
    const rows = await this.db
      .select()
      .from(schema.warrantyDisputes)
      .where(isNull(schema.warrantyDisputes.resolvedAt))
      .orderBy(schema.warrantyDisputes.seq)
      .limit(params.limit)
      .offset(params.offset);
    return { disputes: rows.map(disputeFromRow), total };
  }

  // 条件写入裁决（#1337）：单条 UPDATE 只在未提交且未结案时命中
  //（submitted_at / resolved_at 都 IS NULL），并发下第二次提交 / 财务
  // 确认先到时 0 行，按 undefined 返回（写法同 transition：形状不对的
  // id 不碰数据库）。金额合法性（格式、>0、单次上限）由调用方在写库前
  // 校验；带 cap 且裁决是 refund 时（WAR-015）在同一事务里先判 Guarantee
  // 累计上限再写——先锁 Claim 的 Assignment 行（照 confirmDispute，与
  // assignRepair / transitionWithEntries / 并发确认在同一把锁上排队），
  // 用 guaranteeOccupiedForJob 读已占用额度，超了抛
  // GuaranteeAmountError、事务回滚、原记录不动；提交与确认之间仍可能
  // 有返修费被指派，confirmDispute 的累计检查保留。
  async submitDisputeVerdict(
    disputeId: string,
    verdict: {
      kind: WarrantyDisputeVerdictKind;
      amountCents?: Cents;
      submittedBy: string;
      submittedAt: Date;
    },
    cap?: GuaranteeCap,
  ): Promise<WarrantyDispute | undefined> {
    if (!isPlausibleId(disputeId)) return undefined;
    const write = (db: Db | Tx) =>
      db
        .update(schema.warrantyDisputes)
        .set({
          verdictKind: verdict.kind,
          amountCents: verdict.amountCents ?? null,
          submittedBy: verdict.submittedBy,
          submittedAt: verdict.submittedAt,
        })
        .where(
          and(
            eq(schema.warrantyDisputes.id, disputeId),
            // 前置条件防并发覆盖：已提交（submitted_at 非空）或已结案
            //（resolved_at 非空）的 Dispute 不再改
            isNull(schema.warrantyDisputes.submittedAt),
            isNull(schema.warrantyDisputes.resolvedAt),
          ),
        )
        .returning();
    if (cap === undefined || verdict.kind !== "refund") {
      const rows = await write(this.db);
      return rows[0] === undefined ? undefined : disputeFromRow(rows[0]);
    }
    return this.db.transaction(async (tx) => {
      // 先锁 Dispute 对应的 Assignment 行（写法同 confirmDispute）。
      const disputeRows = await tx
        .select({ assignmentId: schema.warrantyDisputes.assignmentId })
        .from(schema.warrantyDisputes)
        .where(eq(schema.warrantyDisputes.id, disputeId));
      if (disputeRows[0] === undefined) return undefined;
      await tx
        .select({ id: schema.assignments.id })
        .from(schema.assignments)
        .where(eq(schema.assignments.id, disputeRows[0].assignmentId))
        .for("update");
      // 仍在同一事务、同一把锁内：READ COMMITTED 每条语句取新快照，
      // occupied 读到先提交事务已落的账与返修单。已赔 / 已出资 + 进行中
      // 返修占用 + 本次 ≤ 上限才写（#421 / #458，ADR 0005）。
      const occupied = await guaranteeOccupiedForJob(tx, cap.jobId);
      if (occupied + (verdict.amountCents ?? 0) > cap.limit) {
        throw new GuaranteeAmountError(
          `job ${cap.jobId} already paid ${occupied} cents; this payout would exceed the per-job cap ${cap.limit}`,
          guaranteeRemaining(cap.limit, occupied),
        );
      }
      const rows = await write(tx);
      return rows[0] === undefined ? undefined : disputeFromRow(rows[0]);
    });
  }

  // 条件写入财务确认（#1337 拆 4c-1 / 4c-2a / 4c-2b，确认即结案）：单条
  // UPDATE 只在已提交、未结案、提交人 ≠ 确认人且裁决类型与 refund 参数
  // 一致（不带 refund 只结 verdict_kind = 'reject'，带 refund 只结
  // 'refund'，类型不符 0 行）时命中（submitted_at IS NOT NULL、
  // resolved_at IS NULL、submitted_by <> confirmed_by——submitted_by 为
  // NULL 时 <> 是 NULL、同样 0 行，fail-closed）。并发下第二个确认先在
  // Assignment 行锁上排队，放行后重判条件得 0 行，按 undefined 返回。
  // 驳回结案只写确认留痕：不动 Claim / Assignment、不写账本（形状不对
  // 的 id 不碰数据库，写法同 submit 时的注释）。refund（4c-2a）在 Dispute
  // 结案的同一个事务里（写法同 transitionWithEntries）：条件 UPDATE
  // Claim——0 行抛 WarrantyClaimStateError 让事务回滚（直接 return
  // undefined 会把前面的结案一起提交）；判累计上限，超了抛
  // GuaranteeAmountError；插 Guarantee 两条账；落 Recovery 事件。
  async confirmDispute(
    disputeId: string,
    confirm: { confirmedBy: string; expectedSubmittedAt: Date; resolvedAt: Date },
    refund?: ConfirmDisputeRefund,
  ): Promise<WarrantyDispute | undefined> {
    if (!isPlausibleId(disputeId)) return undefined;
    return this.db.transaction(async (tx) => {
      // 先锁 Claim 对应的 Assignment 行（照 transitionWithEntries）：
      // 结案放行另派（assignRepair 也锁这行）、直接赔付
      //（transitionWithEntries）与并发确认在同一把锁上排队，谁先到谁
      // 先改，后到的重判条件拿 0 行。
      const disputeRows = await tx
        .select({
          assignmentId: schema.warrantyDisputes.assignmentId,
          claimId: schema.warrantyDisputes.claimId,
          amountCents: schema.warrantyDisputes.amountCents,
        })
        .from(schema.warrantyDisputes)
        .where(eq(schema.warrantyDisputes.id, disputeId));
      if (disputeRows[0] === undefined) return undefined;
      await tx
        .select({ id: schema.assignments.id })
        .from(schema.assignments)
        .where(eq(schema.assignments.id, disputeRows[0].assignmentId))
        .for("update");
      // refund 参数与 Dispute 绑定（4d-2）：claimId 不是这张 Dispute 的
      // Claim、entries 为空或赔付合计对不上裁决金额，都不结案、不写。
      // 必须在下面的条件 UPDATE 之前判——UPDATE 一旦执行再 return
      // undefined 会把结案一起提交。
      if (
        refund !== undefined &&
        !refundBindsDispute(
          {
            claimId: disputeRows[0].claimId,
            amountCents: disputeRows[0].amountCents ?? undefined,
          },
          refund,
        )
      ) {
        return undefined;
      }
      const rows = await tx
        .update(schema.warrantyDisputes)
        .set({
          confirmedBy: confirm.confirmedBy,
          resolvedAt: confirm.resolvedAt,
        })
        .where(
          and(
            eq(schema.warrantyDisputes.id, disputeId),
            // submitted_at = expected（#3185 1/2，防 ABA，写法同
            // rejectDisputeVerdict）：相等隐含 IS NOT NULL；core 读到
            // 之后被驳回并重新提交的旧确认请求拿 0 行、走 undefined
            // 路径，事务回滚、账本不写。
            eq(schema.warrantyDisputes.submittedAt, confirm.expectedSubmittedAt),
            isNull(schema.warrantyDisputes.resolvedAt),
            ne(schema.warrantyDisputes.submittedBy, confirm.confirmedBy),
            eq(
              schema.warrantyDisputes.verdictKind,
              refund === undefined ? "reject" : "refund",
            ),
          ),
        )
        .returning();
      if (rows[0] === undefined) return undefined;
      if (refund === undefined) {
        return disputeFromRow(rows[0]);
      }
      // 同一事务、同一把 Assignment 行锁内（退款确认与直接赔付互相
      // 排队）：条件 UPDATE Claim，状态不符（含已被并发先赔付）0 行——
      // 抛错回滚整个事务，Dispute 的结案一并撤销。
      const claimRows = await tx
        .update(schema.warrantyClaims)
        .set(columnsOf(refund.update))
        .where(
          and(
            eq(schema.warrantyClaims.id, refund.claimId),
            inArray(schema.warrantyClaims.status, [...refund.expected]),
          ),
        )
        .returning();
      if (claimRows[0] === undefined) {
        throw new WarrantyClaimStateError(
          refund.claimId,
          `confirming a refund needs the claim in ${refund.expected.join(" / ")}`,
        );
      }
      // 仍在同一事务、同一把锁内：READ COMMITTED 每条语句取新快照，
      // sum 读到先提交事务已落的账与返修单。已赔 / 已出资 + 进行中返修
      // 占用 + 本次 ≤ 上限，超了抛，事务回滚、Dispute 不结案（#421 /
      // #458，ADR 0005）。
      const occupied = await guaranteeOccupiedForJob(tx, refund.cap.jobId);
      if (
        occupied + guaranteePaidForJob(refund.entries, refund.cap.jobId) >
        refund.cap.limit
      ) {
        throw new GuaranteeAmountError(
          `job ${refund.cap.jobId} already paid ${occupied} cents; this payout would exceed the per-job cap ${refund.cap.limit}`,
          guaranteeRemaining(refund.cap.limit, occupied),
        );
      }
      for (const entry of refund.entries) {
        await tx.insert(schema.ledgerEntries).values(ledgerValues(entry));
      }
      // Recovery 事件与状态、账本同一事务：走到这里说明 Claim 条件
      // UPDATE 与 cap 检查都已通过；抛错 / 返回 undefined 的路径不经过
      // 这里。workerId 取 Claim RETURNING 行（该 Claim 自己的原 Worker）。
      await tx.insert(schema.warrantyRecoveryEvents).values({
        claimId: refund.claimId,
        workerId: claimRows[0].workerId,
        cause: refund.recoveryEvent.cause,
        source: refund.recoveryEvent.source,
        at: refund.recoveryEvent.at,
      });
      return disputeFromRow(rows[0]);
    });
  }

  // 条件写入财务驳回（#3122 1/3，GLOSSARY「Dispute」：被驳回则回到未
  // 裁决、可以重新提交）：一个事务里先 FOR UPDATE 锁住 disputes 行再
  // 核对条件、插留痕、清裁决四列（#3242）。原来单条 UPDATE … WHERE 的
  // 条件全部在锁内核对，与旧 WHERE 等价：已提交、未结案、提交时刻与
  // expectedSubmittedAt 相等（防 ABA：读到之后被驳回并重新提交的旧请求
  // 驳回不了）、提交人 ≠ 驳回人（submitted_by 为 NULL 或 verdict_kind
  // 为 NULL 都按没提交过处理，fail-closed，写法同
  // PostgresDisputeStore.rejectSubmitted 的 #2559 收窄）。旧实现清列就
  // 拿不回旧值，留痕必须在清列前取：锁住再读，读到的是最新提交值。
  // 并发下驳回与确认 / 重提排队：先到者改行，后到者重判条件不通过，
  // 按 undefined 返回、什么都不写。驳回只清裁决四列：不动 Claim /
  // Assignment、不写账本（形状不对的 id 不碰数据库，写法同
  // submitDisputeVerdict）。
  async rejectDisputeVerdict(
    disputeId: string,
    reject: { rejectedBy: string; expectedSubmittedAt: Date; rejectedAt: Date },
  ): Promise<WarrantyDispute | undefined> {
    if (!isPlausibleId(disputeId)) return undefined;
    return this.db.transaction(async (tx) => {
      const locked = await tx
        .select()
        .from(schema.warrantyDisputes)
        .where(eq(schema.warrantyDisputes.id, disputeId))
        .for("update");
      const row = locked[0];
      if (
        row === undefined ||
        row.verdictKind === null ||
        row.submittedAt === null ||
        row.resolvedAt !== null ||
        row.submittedAt.getTime() !== reject.expectedSubmittedAt.getTime() ||
        row.submittedBy === null ||
        row.submittedBy === reject.rejectedBy
      ) {
        return undefined;
      }
      // 插入留痕与清空四列必须在同一个事务里（安全与部署约定）：不能
      // 出现留痕没写但列已清空（那次提交就无迹可查）、或留痕写了但列
      // 还在（驳回没生效却留了痕）。
      await tx.insert(schema.warrantyDisputeVerdictRejections).values({
        disputeId,
        claimId: row.claimId,
        verdictKind: row.verdictKind,
        amountCents: row.amountCents,
        submittedBy: row.submittedBy,
        submittedAt: row.submittedAt,
        rejectedBy: reject.rejectedBy,
        rejectedAt: reject.rejectedAt,
      });
      const cleared = await tx
        .update(schema.warrantyDisputes)
        .set({
          verdictKind: null,
          amountCents: null,
          submittedBy: null,
          submittedAt: null,
        })
        .where(eq(schema.warrantyDisputes.id, disputeId))
        .returning();
      return cleared[0] === undefined ? undefined : disputeFromRow(cleared[0]);
    });
  }
}
