// 内存 Repository 的 Job 部分（含 Grab 前改价 / 取消的条件更新）（#466 从 fakes.ts 拆出）。

import type { LedgerEntry, NewLedgerEntry } from "../../ledger";
import type { Cents } from "../../money";
import { isPlausibleId } from "../../ids";
import {
  assertRequesterJobsPageQuery,
  CategoryNotFoundError,
  JOB_PHOTO_LIMIT,
  JobPhotosAlreadySavedError,
  JobSubmissionDuplicateError,
  PaymentIntentConflictError,
  TopUpPaymentIntentConflictError,
  validateRefundDispatchAttemptInput,
  validateRefundDispatchListNow,
} from "../../ports";
import type { RefundDispatchAttempt } from "../../ports";
import { hiddenFromRequesterList } from "../../../requester/list-visibility";
import type {
  CategorySnapshot,
  Job,
  JobFundingSource,
  JobPayment,
  JobRepository,
  JobStatus,
  NewJob,
  NewTopUp,
  RegistrableRefundEntry,
  TopUp,
  TopUpStatus,
} from "../../ports";
import { isDispatchableGuaranteePayout } from "../../guarantee-refund";
import { JobPriceChangedError } from "../../marketplace/job-price-changed";
import { refundEntrySource } from "../../ports";
import type { SavedPaymentMethod } from "../../ports/payments";
import { PAYMENT_FEE_ACCOUNT } from "../../payment-fee";
import { InMemoryCategoryStore } from "./category";
import { isEffectiveTopUp, refundedByIntent } from "../../refund-ledger";

/**
 * 退款分录的形状（#3432）：与 PG 的 refundEntryShapeConditions 同口径
 * ——to 进 REQUESTER，from 是 SECURED:% / FEE / PAYMENT_FEE_ACCOUNT，
 * 或新格式 Guarantee 赔付。jobId 非空由调用方各自判；取「该 Job 最后
 * 一条退款分录」只用形状，不含「已处理」，否则已退满的分录被排除，
 * 取不到键。
 */
function refundEntryShape(entry: {
  from: string;
  to: string;
  memo: string;
}): boolean {
  return (
    entry.to.startsWith("REQUESTER:") &&
    (entry.from.startsWith("SECURED:") ||
      entry.from === "FEE" ||
      entry.from === PAYMENT_FEE_ACCOUNT ||
      isDispatchableGuaranteePayout(entry))
  );
}

/** 退避状态读回时复制一份（时间也是新对象）：调用方改了不影响存储，与 PG 读回一致。 */
function copyRefundDispatchAttempt(attempt: {
  attempts: number;
  nextAttemptAt: Date;
  lastErrorKind: string;
  balanceRetryN: number;
}): RefundDispatchAttempt {
  return {
    attempts: attempt.attempts,
    nextAttemptAt: new Date(attempt.nextAttemptAt.getTime()),
    lastErrorKind: attempt.lastErrorKind,
    balanceRetryN: attempt.balanceRetryN,
  };
}

/** 存取都复制，避免调用方拿到 Map 里的原对象后改到内部状态。 */
export function copyJob(job: Job): Job {
  return {
    ...job,
    description: { ...job.description },
    timeWindow: {
      start: new Date(job.timeWindow.start),
      end: new Date(job.timeWindow.end),
    },
    publishedAt: new Date(job.publishedAt),
    // hiddenAt（#1409）同理换新 Date：hideFailedJob 写入的时间不被调用方
    // 改副本时动到存储。
    ...(job.hiddenAt === undefined ? {} : { hiddenAt: new Date(job.hiddenAt) }),
    // 重新放出两列（#2554）同理换新 Date：随 updateJob 整体写入。
    ...(job.reopenedAt === undefined
      ? {}
      : { reopenedAt: new Date(job.reopenedAt) }),
    ...(job.originalTimeWindowEnd === undefined
      ? {}
      : { originalTimeWindowEnd: new Date(job.originalTimeWindowEnd) }),
    ...(job.category === undefined
      ? {}
      : { category: copyCategorySnapshot(job.category) }),
    // requiredEquipment 数组复制成新数组：调用方改副本不动存储（#380）。
    ...(job.requiredEquipment === undefined
      ? {}
      : { requiredEquipment: [...job.requiredEquipment] }),
    // requiredCredentials 同理（#498）。
    ...(job.requiredCredentials === undefined
      ? {}
      : { requiredCredentials: [...job.requiredCredentials] }),
  };
}

/**
 * 整体写入前的整理（#1409）：hiddenAt 只由 hideFailedJob 写——PG 的
 * jobColumns 不含这一列，saveJob / saveJobAwaitingPayment 新建行时传入的
 * hiddenAt 不落库，updateJob 覆盖时沿用已存的值（stored 是读出来的那
 * 条；新建传 undefined），传入 Job 里的（可能是隐藏前读出的旧副本）不采信。
 */
function withStoredHiddenAt(job: NewJob, stored: Job | undefined): NewJob {
  const next: NewJob = { ...job };
  // 没有已存的值就删键：存进去的 Job 不带这个键，读回的形状与 PG 一致。
  if (stored?.hiddenAt === undefined) {
    delete next.hiddenAt;
  } else {
    next.hiddenAt = stored.hiddenAt;
  }
  return next;
}

/**
 * 同上，坐标（#1831）：四个坐标字段只在发布时写入一次，updateJob 与
 * transitionOpenJobWithEntries 整体覆盖时沿用已存的值（已存没有就删键），
 * 传入 Job 里的坐标不采信。只给这两个更新方法用：saveJob /
 * saveJobAwaitingPayment 是新建（stored 为 undefined），并进去会把发布
 * 时的坐标删掉，所以不进 withStoredHiddenAt。
 */
function withStoredCoordinates(job: NewJob, stored: Job | undefined): NewJob {
  const next: NewJob = { ...job };
  for (const key of [
    "addressLat",
    "addressLng",
    "dropoffLat",
    "dropoffLng",
  ] as const) {
    const value = stored?.[key];
    // 同 withStoredHiddenAt：没有已存的值就删键，不能赋 undefined。
    if (value === undefined) {
      delete next[key];
    } else {
      next[key] = value;
    }
  }
  return next;
}

/** 同上：Job 里的 Category 参数快照深拷贝。 */
function copyCategorySnapshot(snapshot: CategorySnapshot): CategorySnapshot {
  const copy: CategorySnapshot = {
    categoryId: snapshot.categoryId,
    callOutFee: snapshot.callOutFee,
    minPhotos: snapshot.minPhotos,
    warrantyDays: snapshot.warrantyDays,
    serviceFeeRate: { ...snapshot.serviceFeeRate },
    evidenceType: snapshot.evidenceType,
  };
  if (snapshot.priceGuide !== undefined) {
    copy.priceGuide = { ...snapshot.priceGuide };
  }
  // 接单所需 Credential（#717）：字符串值直接拷贝，只在有值时写键。
  if (snapshot.requiredCredential !== undefined) {
    copy.requiredCredential = snapshot.requiredCredential;
  }
  // 支付手续费快照（#2939）：只在有值时写键，旧 Job 的快照没有该键
  // （与 priceGuide 同款写法）。
  if (snapshot.paymentFeeRate !== undefined) {
    copy.paymentFeeRate = { ...snapshot.paymentFeeRate };
  }
  return copy;
}

/** 付款记录的深拷贝（#517）：createdAt 换新 Date，调用方改副本不动存储。 */
function copyJobPayment(payment: JobPayment): JobPayment {
  return {
    ...payment,
    // customer 浅拷成新对象（#1121）：改副本里的付款方式不动存储。
    ...(payment.customer === undefined
      ? {}
      : { customer: { ...payment.customer } }),
    createdAt: new Date(payment.createdAt),
  };
}

/**
 * Top-up 的深拷贝（#1985）：时间戳换新 Date，调用方改副本不动存储。
 * 落库的可选键（assignmentId / variationIndex / newPrice /
 * paymentIntentId / refundReference / appliedAt）没有值时都不带键（同
 * jobFromRow 的口径），展开拷贝不会带出 undefined 值的键。
 */
export function copyTopUp(topUp: TopUp): TopUp {
  return {
    ...topUp,
    createdAt: new Date(topUp.createdAt),
    updatedAt: new Date(topUp.updatedAt),
    ...(topUp.appliedAt === undefined
      ? {}
      : { appliedAt: new Date(topUp.appliedAt) }),
  };
}

/** variation 的 pending 槽位键：assignment_id + variation_index 定位一条。 */
function variationSlotKey(topUp: {
  assignmentId: string;
  variationIndex: number;
}): string {
  return `${topUp.assignmentId}\u0000${topUp.variationIndex}`;
}

/**
 * Job 层（#466）。browseOpenJobs 排除在 implements 之外（#3360）：它
 * 要同时读 jobs 与仍生效的开放阶段，阶段数据在继承链上层的
 * InMemoryOpenPhaseStore 里，方法实现在那一层；组合后的
 * InMemoryRepository implements Repository 仍会整链校验（写法同
 * InMemoryLedgerStore 的三个排除方法）。
 */
export class InMemoryJobStore
  extends InMemoryCategoryStore
  implements Omit<JobRepository, "browseOpenJobs">
{
  protected readonly jobs = new Map<string, Job>();
  /** 付款记录（#517）：每个 Job 一行，键是 jobId。读写都复制一份。 */
  protected readonly jobPayments = new Map<string, JobPayment>();
  /** Top-up（#1985）：读写都复制一份，插入顺序对应 PG 的 seq。 */
  protected readonly topUps = new Map<string, TopUp>();
  /**
   * 退款派发退避状态（#3634）：键是 ledgerEntryId，对应 PG 的
   * refund_dispatch_attempts（主键同）。读写都复制一份。
   */
  protected readonly refundDispatchAttempts = new Map<
    string,
    {
      jobId: string;
      attempts: number;
      nextAttemptAt: Date;
      lastErrorKind: string;
      balanceRetryN: number;
      updatedAt: Date;
    }
  >();
  /**
   * pending 槽位的索引（#1985）：对应 PG 的两个部分唯一索引
   * top_ups_price_change_pending_unique / top_ups_variation_pending_unique，
   * 值是占着这个槽位的 topUpId。Top-up 离开 pending 时删键。
   */
  private readonly pendingPriceChangeByJob = new Map<string, string>();
  private readonly pendingVariations = new Map<string, string>();
  /** 提交令牌 → jobId（#1432）：对应 PG 的 jobs_submission_token_unique。 */
  private readonly submissionTokens = new Map<string, string>();
  // Job 照片（#2264）：jobId → 按 position 排好的 ref；另存 ref → jobId
  // 的反查（对应 PG 的 ref 唯一索引）。
  private readonly jobPhotoRefs = new Map<string, readonly string[]>();
  private readonly jobIdByPhotoRef = new Map<string, string>();
  // jobRefunded 通知的占位（#3298）：对应 PG 的 job_refunded_notices
  // 主键 (job_id, last_entry_id)，键 `${jobId}:${lastEntryId}`——
  // lastEntryId 是 claim 时仓库内取的该 Job 最后一条退款分录 id（#3432）。
  private readonly claimedRefundedNoticeKeys = new Set<string>();
  // 发送失败的占位（#3433）：键同上，值是顺序号加键的两个组成部分——
  // 顺序号对应 PG 按 failed_at 排序；重复标记保留第一次的 seq，与 PG
  // 的 `failed_at is null` 条件更新一致。
  private readonly failedRefundedNoticeSeq = new Map<
    string,
    { seq: number; jobId: string; lastEntryId: string }
  >();
  private refundedNoticeFailSeq = 0;

  async saveJob(job: NewJob): Promise<Job> {
    // 与 PG 的外键 jobs_category_id_categories_id_fk 对齐：categoryId
    // 不存在时抛领域错误，检查在写入前（抛错时不留半条 Job）。
    if (job.category !== undefined && !this.categories.has(job.category.categoryId)) {
      throw new CategoryNotFoundError(job.category.categoryId);
    }
    const saved: Job = {
      ...withStoredHiddenAt(job, undefined),
      id: crypto.randomUUID(),
    };
    this.jobs.set(saved.id, copyJob(saved));
    return copyJob(saved);
  }

  async saveJobAwaitingPayment(
    job: NewJob,
    payment: {
      price: Cents;
      fee: Cents;
      paymentFee?: Cents;
      customer?: SavedPaymentMethod;
      submissionToken?: string;
    },
  ): Promise<Job> {
    // 同 saveJob 的检查；整个方法体同步执行（校验与两笔写入之间没有
    // await），与 PG 一个事务对齐：任一步失败两者都不留。
    if (job.category !== undefined && !this.categories.has(job.category.categoryId)) {
      throw new CategoryNotFoundError(job.category.categoryId);
    }
    // 提交令牌（#1432）在写入前检查、写入成功后才登记：重复令牌抛错
    // 时什么都不留（对齐 PG 撞唯一索引整个事务回滚）。
    if (
      payment.submissionToken !== undefined &&
      this.submissionTokens.has(payment.submissionToken)
    ) {
      throw new JobSubmissionDuplicateError(payment.submissionToken);
    }
    const saved: Job = {
      ...withStoredHiddenAt(job, undefined),
      id: crypto.randomUUID(),
      status: "pendingPayment",
    };
    this.jobs.set(saved.id, copyJob(saved));
    this.jobPayments.set(saved.id, copyJobPayment({
      jobId: saved.id,
      price: payment.price,
      fee: payment.fee,
      paymentFee: payment.paymentFee ?? 0,
      status: "pending",
      // 发布时用的付款方式（#1121）：带 customer 才写这个键。
      ...(payment.customer === undefined
        ? {}
        : { customer: { ...payment.customer } }),
      createdAt: new Date(),
    }));
    if (payment.submissionToken !== undefined) {
      this.submissionTokens.set(payment.submissionToken, saved.id);
    }
    return copyJob(saved);
  }

  async saveJobPhotoRefs(
    jobId: string,
    refs: readonly string[],
  ): Promise<void> {
    // 检查与写入之间不能 await（同 saveJobAwaitingPayment）：并发的第二
    // 次写入必须看到第一次的结果。全部检查完才写，失败时一条都不留
    // （对齐 PG 一条批量 insert 整体回滚）。
    if (refs.length === 0) return;
    if (refs.length > JOB_PHOTO_LIMIT) {
      throw new Error(`saveJobPhotoRefs: more than ${JOB_PHOTO_LIMIT} photos`);
    }
    if (!this.jobs.has(jobId)) {
      throw new Error(`saveJobPhotoRefs: job not found: ${jobId}`);
    }
    if (this.jobPhotoRefs.has(jobId)) {
      throw new JobPhotosAlreadySavedError(jobId);
    }
    const unique = new Set(refs);
    if (unique.size !== refs.length) {
      throw new Error("saveJobPhotoRefs: duplicate ref in batch");
    }
    for (const ref of refs) {
      if (this.jobIdByPhotoRef.has(ref)) {
        throw new Error(`saveJobPhotoRefs: ref already used: ${ref}`);
      }
    }
    this.jobPhotoRefs.set(jobId, [...refs]);
    for (const ref of refs) this.jobIdByPhotoRef.set(ref, jobId);
  }

  async listJobPhotoRefs(jobId: string): Promise<string[]> {
    return [...(this.jobPhotoRefs.get(jobId) ?? [])];
  }

  async findJobIdByPhotoRef(ref: string): Promise<string | undefined> {
    return this.jobIdByPhotoRef.get(ref);
  }

  async findJobBySubmissionToken(token: string): Promise<Job | undefined> {
    // 与 PG 同口径（#325）：非法形状的令牌按「不存在」返回。
    if (!isPlausibleId(token)) return undefined;
    const jobId = this.submissionTokens.get(token);
    if (jobId === undefined) return undefined;
    const job = this.jobs.get(jobId);
    return job === undefined ? undefined : copyJob(job);
  }

  async setJobPaymentIntent(jobId: string, paymentIntentId: string): Promise<void> {
    const payment = this.jobPayments.get(jobId);
    if (payment === undefined) return;
    // 检查与写入之间不能 await（同 settleJobPayment）：并发补写时
    // 只有一次能成。两处拒绝：本单已持有不同的 intent；intent 已被
    // 别的单占用。同一个值重复写入是幂等的。
    if (
      payment.paymentIntentId !== undefined &&
      payment.paymentIntentId !== paymentIntentId
    ) {
      throw new PaymentIntentConflictError(jobId, paymentIntentId);
    }
    for (const other of this.jobPayments.values()) {
      if (other.jobId !== jobId && other.paymentIntentId === paymentIntentId) {
        throw new PaymentIntentConflictError(jobId, paymentIntentId);
      }
    }
    this.jobPayments.set(jobId, copyJobPayment({ ...payment, paymentIntentId }));
  }

  async getJobPayment(jobId: string): Promise<JobPayment | undefined> {
    const payment = this.jobPayments.get(jobId);
    return payment === undefined ? undefined : copyJobPayment(payment);
  }

  async getJobPayments(
    jobIds: readonly string[],
  ): Promise<Map<string, JobPayment>> {
    // 契约（#1409）：只含有付款记录的 Job；重复的 id 由 Map 去重，
    // 不存在的（含形状非法的）查不到就是没有，不抛错。
    const payments = new Map<string, JobPayment>();
    for (const jobId of jobIds) {
      const payment = this.jobPayments.get(jobId);
      if (payment !== undefined) {
        payments.set(jobId, copyJobPayment(payment));
      }
    }
    return payments;
  }

  async listPendingRefundEntries(
    limit: number,
    now?: Date,
  ): Promise<(LedgerEntry & { jobId: string })[]> {
    // 与 PG 同口径：时间非法先拒，不碰存储
    validateRefundDispatchListNow(now);
    // 与 PG 同口径：不是正整数就不派发任何分录
    if (!Number.isInteger(limit) || limit <= 0) return [];
    // 已处理集合（gateway_refunds、shortfalls、满额 parts）整个用现成
    // 方法算；账本 this.listLedgerEntries() 的顺序就是插入顺序，对应
    // PG 的 seq。hasGatewayRecord 在父类里是 private，不走它
    const refunded = await this.listGatewayRefundEntryIds();
    // 退避中的 Job（#3634）：有任一分录 next_attempt_at > now 的 Job 整体
    // 排除——退避行按 Job 存冗余的 job_id，与 PG 的 NOT EXISTS 同一份
    // 口径。只在传了 now 时排除：claimJobRefundedNotice 不传 now（它
    // 的「还有待派发分录」判断不能把退避中的分录当已处理）
    const backoffJobs = new Set<string>();
    if (now !== undefined) {
      for (const attempt of this.refundDispatchAttempts.values()) {
        if (attempt.nextAttemptAt.getTime() > now.getTime()) {
          backoffJobs.add(attempt.jobId);
        }
      }
    }
    const pending: (LedgerEntry & { jobId: string })[] = [];
    for (const entry of await this.listLedgerEntries()) {
      if (pending.length >= limit) break;
      const { jobId } = entry;
      if (jobId === undefined || !refundEntryShape(entry) || refunded.has(entry.id)) {
        continue;
      }
      // 条件③（#1014）：付款记录还没拿到 PaymentIntent 的分录派发不了，
      // 不进结果——否则限量之后它每轮占住一个名额，后面的分录饿死
      if (this.jobPayments.get(jobId)?.paymentIntentId === undefined) {
        continue;
      }
      // 退避中的 Job 在查询阶段排除（#3634）：分录不占 limit 名额
      if (backoffJobs.has(jobId)) {
        continue;
      }
      pending.push({ ...entry, jobId });
    }
    return pending;
  }

  async recordRefundDispatchAttempt(input: {
    ledgerEntryId: string;
    jobId: string;
    nextAttemptAt: Date;
    errorKind: string;
    at: Date;
    balanceRetryNUsed?: number;
  }): Promise<{ attempts: number }> {
    // 与 PG 共用同一份校验（写在碰存储之前）：被拒时不留任何状态
    validateRefundDispatchAttemptInput(input);
    // 时间复制一份：调用方复用同一个 Date 对象改时间不会改到已存的行
    const existing = this.refundDispatchAttempts.get(input.ledgerEntryId);
    const attempts = (existing?.attempts ?? 0) + 1;
    this.refundDispatchAttempts.set(input.ledgerEntryId, {
      jobId: input.jobId,
      attempts,
      nextAttemptAt: new Date(input.nextAttemptAt.getTime()),
      lastErrorKind: input.errorKind,
      // 余额不足时按用的那把键取大（#3776，同 PG 的 GREATEST），别的
      // 失败沿用已存的计数
      balanceRetryN:
        input.balanceRetryNUsed === undefined
          ? (existing?.balanceRetryN ?? 0)
          : Math.max(existing?.balanceRetryN ?? 0, input.balanceRetryNUsed + 1),
      updatedAt: new Date(input.at.getTime()),
    });
    return { attempts };
  }

  async getRefundDispatchAttempt(
    ledgerEntryId: string,
  ): Promise<RefundDispatchAttempt | null> {
    const attempt = this.refundDispatchAttempts.get(ledgerEntryId);
    return attempt === undefined ? null : copyRefundDispatchAttempt(attempt);
  }

  async listRefundDispatchAttempts(
    ledgerEntryIds: readonly string[],
  ): Promise<Map<string, RefundDispatchAttempt>> {
    // 与 PG 同语义：非法形状的 id 按查无处理，整理后为空就是空结果
    const ids = new Set(ledgerEntryIds.filter(isPlausibleId));
    const result = new Map<string, RefundDispatchAttempt>();
    for (const id of ids) {
      const attempt = this.refundDispatchAttempts.get(id);
      if (attempt !== undefined) {
        result.set(id, copyRefundDispatchAttempt(attempt));
      }
    }
    return result;
  }

  async clearRefundDispatchAttempt(ledgerEntryId: string): Promise<void> {
    // 行不存在时什么都不做（与 PG 的 DELETE 0 行同口径），不抛错
    this.refundDispatchAttempts.delete(ledgerEntryId);
  }

  async claimJobRefundedNotice(
    jobId: string,
    expectedReferences?: readonly string[],
  ): Promise<string | null> {
    // reference 条件（#3985）：与 PG 同一份口径——只比这个 Job 未作废的
    // 记录（作废的已移出这两个 Map），按集合比：去重后大小相等、每个都
    // 在库里。对不上就不占：入口是按登记前的旧集合判的「差额已吸收」，
    // 占了就是提前发（宁可漏发，不可提前发）。不传时不核对（派发轮末
    // 不传）
    if (expectedReferences !== undefined) {
      const expected = new Set(expectedReferences);
      const registered = new Set<string>();
      for (const record of this.gatewayRefunds.values()) {
        if (record.jobId === jobId) {
          registered.add(record.reference);
        }
      }
      for (const part of this.gatewayRefundParts.values()) {
        if (part.jobId === jobId) {
          registered.add(part.reference);
        }
      }
      if (
        registered.size !== expected.size ||
        [...expected].some((reference) => !registered.has(reference))
      ) {
        return null;
      }
    }
    // 「还有待派发分录」与 PG 同一份口径：复用 listPendingRefundEntries
    // 的条件（MAX_SAFE_INTEGER 不限量），只筛这个 Job
    const pending = (
      await this.listPendingRefundEntries(Number.MAX_SAFE_INTEGER)
    ).filter((entry) => entry.jobId === jobId);
    if (pending.length > 0) {
      return null;
    }
    // 键由仓库在 claim 时取（#3432）：该 Job 当前最后一条满足形状的
    // 分录。listLedgerEntries 的顺序就是插入顺序，对应 PG 的 seq，
    // 倒序找到第一条即 seq 最大
    const entries = await this.listLedgerEntries();
    let lastEntryId: string | undefined;
    for (let i = entries.length - 1; i >= 0; i--) {
      const entry = entries[i];
      if (entry.jobId === jobId && refundEntryShape(entry)) {
        lastEntryId = entry.id;
        break;
      }
    }
    if (lastEntryId === undefined) {
      return null;
    }
    const key = `${jobId}:${lastEntryId}`;
    if (this.claimedRefundedNoticeKeys.has(key)) {
      return null;
    }
    this.claimedRefundedNoticeKeys.add(key);
    return lastEntryId;
  }

  async markJobRefundedNoticeFailed(
    jobId: string,
    lastEntryId: string,
  ): Promise<void> {
    // 只有已占位且尚未标失败的才记 seq（对应 PG 的 `failed_at is null`
    // 条件更新）；重复标记保留第一次的 seq，键不存在时什么都不写
    const key = `${jobId}:${lastEntryId}`;
    if (
      this.claimedRefundedNoticeKeys.has(key) &&
      !this.failedRefundedNoticeSeq.has(key)
    ) {
      this.failedRefundedNoticeSeq.set(key, {
        seq: ++this.refundedNoticeFailSeq,
        jobId,
        lastEntryId,
      });
    }
  }

  async listFailedJobRefundedNotices(
    limit: number,
  ): Promise<{ jobId: string; lastEntryId: string }[]> {
    // 按 seq 升序（对应 PG 的 order by failed_at, job_id, last_entry_id），
    // 取前 limit 个；Map 值里同时存了 jobId / lastEntryId，不用拆键
    return [...this.failedRefundedNoticeSeq.entries()]
      .sort((a, b) => a[1].seq - b[1].seq)
      .slice(0, limit)
      .map(([, notice]) => ({ jobId: notice.jobId, lastEntryId: notice.lastEntryId }));
  }

  async reclaimJobRefundedNotice(
    jobId: string,
    lastEntryId: string,
  ): Promise<boolean> {
    // 清失败标记并返回是否占到（对应 PG 的条件 UPDATE … RETURNING）；
    // claimed 集合里的键保留，claim 不会把重发中的占位再占一次
    const key = `${jobId}:${lastEntryId}`;
    return this.failedRefundedNoticeSeq.delete(key);
  }

  async listRegistrableRefundEntries(
    jobId: string,
  ): Promise<RegistrableRefundEntry[]> {
    if (!isPlausibleId(jobId)) {
      return [];
    }
    // 已拆退的合计按分录归拢（同 PG 的 partsTotal 子查询）；parts 的
    // jobId 与分录一致，按 jobId 先滤一遍少算无关分录。
    const partsByEntry = new Map<string, Cents>();
    for (const part of this.gatewayRefundParts.values()) {
      if (part.jobId !== jobId) continue;
      partsByEntry.set(
        part.ledgerEntryId,
        (partsByEntry.get(part.ledgerEntryId) ?? 0) + part.amount,
      );
    }
    const result: RegistrableRefundEntry[] = [];
    for (const entry of this.ledger) {
      // 形状口径与 PG 的 where 一致：本 Job、退给 Requester、
      // SECURED: / FEE / PAYMENT_FEE 出资
      if (
        entry.jobId !== jobId ||
        !entry.to.startsWith("REQUESTER:") ||
        !(
          entry.from.startsWith("SECURED:") ||
          entry.from === "FEE" ||
          entry.from === PAYMENT_FEE_ACCOUNT
        )
      ) {
        continue;
      }
      // 原路径已整条处理过的（gateway_refunds / 差额）不进候选
      if (
        this.gatewayRefunds.has(entry.id) ||
        this.gatewayRefundShortfalls.has(entry.id)
      ) {
        continue;
      }
      // 拆分路径的判断照退款派发的固定规则（不能用「有没有 parts」）：
      // 分录产生时已有已生效、落了 PI、生效时间（appliedAt，#3779）不晚
      // 于分录 at 的 Top-up，才按 PaymentIntent 逐笔登记。已生效的口径
      // 同资金来源（isEffectiveTopUp）：生效后退满标成 refunded 的仍算，
      // 分录的路径不能因为之后退了钱而变
      const split = [...this.topUps.values()].some(
        (topUp) =>
          topUp.jobId === jobId &&
          isEffectiveTopUp(topUp) &&
          topUp.paymentIntentId !== undefined &&
          topUp.appliedAt.getTime() <= entry.at.getTime(),
      );
      const partsTotal = partsByEntry.get(entry.id) ?? 0;
      // 原路径有任何 parts 都不算干净（parts 只会出自拆分路径，真出现
      // 就是脏数据，整条排除等人工，PG 同口径）；拆分路径拆满即处理完
      if (split ? partsTotal >= entry.amount : partsTotal > 0) {
        continue;
      }
      result.push({
        id: entry.id,
        amount: entry.amount,
        at: entry.at,
        memo: entry.memo,
        source: refundEntrySource(entry.from),
        path: split ? "split" : "original",
        registeredAmount: split ? partsTotal : 0,
        remainingAmount: entry.amount - (split ? partsTotal : 0),
      });
    }
    return result;
  }

  async listPendingPaymentsWithoutIntent(): Promise<JobPayment[]> {
    const pending: JobPayment[] = [];
    for (const payment of this.jobPayments.values()) {
      if (
        payment.status === "pending" &&
        payment.paymentIntentId === undefined &&
        payment.customer !== undefined
      ) {
        pending.push(copyJobPayment(payment));
      }
    }
    return pending;
  }

  // Top-up 补付（#1985，ADR 0018 先记待补付、到账再生效）。

  /** 这笔输入要占的 pending 槽位上已有的 Top-up；没有则 undefined。 */
  private pendingTopUpFor(input: NewTopUp): TopUp | undefined {
    let topUpId: string | undefined;
    if (input.kind === "price_change") {
      topUpId = this.pendingPriceChangeByJob.get(input.jobId);
    } else {
      topUpId = this.pendingVariations.get(variationSlotKey(input));
    }
    return topUpId === undefined ? undefined : this.topUps.get(topUpId);
  }

  /** 把 pending 的 Top-up 登记进槽位索引（新建与回滚恢复共用）。 */
  protected indexPendingTopUp(topUp: TopUp): void {
    if (topUp.status !== "pending") return;
    if (topUp.kind === "price_change") {
      this.pendingPriceChangeByJob.set(topUp.jobId, topUp.id);
    } else {
      this.pendingVariations.set(variationSlotKey(topUp), topUp.id);
    }
  }

  /** Top-up 离开 pending 时把槽位让出来（转 applied / void / refunded）。 */
  protected unindexPendingTopUp(topUp: TopUp): void {
    if (topUp.kind === "price_change") {
      // 槽位上的 id 不是这笔（脏数据）就不动：索引只是加速，误删会
      // 放开「一次只有一笔」的口子。
      if (this.pendingPriceChangeByJob.get(topUp.jobId) === topUp.id) {
        this.pendingPriceChangeByJob.delete(topUp.jobId);
      }
    } else if (
      this.pendingVariations.get(variationSlotKey(topUp)) === topUp.id
    ) {
      this.pendingVariations.delete(variationSlotKey(topUp));
    }
  }

  async savePendingTopUp(topUp: NewTopUp): Promise<TopUp> {
    // 并发改价比价（#3316，对齐 PG 的事务 + 行锁）：带 expectedJobPrice
    // 时当前价与它不同，抛 JobPriceChangedError——不新建也不沿用。只比
    // 价格不比状态：加价与 Grab 并发时价格没变、差额不会错，照旧留下
    // pending（#482，#2041），到账时 confirmTopUp 再按 Job 状态退回
    //（#2040）。检查与写入之间不能 await（同下方注释），比价通过后到
    // 写入之间价格不会再变。
    if (
      topUp.kind === "price_change" &&
      topUp.expectedJobPrice !== undefined
    ) {
      const job = this.jobs.get(topUp.jobId);
      if (job === undefined || job.price !== topUp.expectedJobPrice) {
        // Job 取不到时没有可报告的当前价，按 0 记（同调用方拿到的
        // recordedPrice 只用于展示）。
        throw new JobPriceChangedError(
          topUp.jobId,
          topUp.expectedJobPrice,
          job?.price ?? 0,
        );
      }
    }
    // 检查与写入之间不能 await（同 saveJobAwaitingPayment）：并发的第二
    // 次新建会看到已登记的槽位而沿用，不会建出第二笔 pending（对齐 PG
    // 撞部分唯一索引后读回先落库那笔）。
    const existing = this.pendingTopUpFor(topUp);
    if (existing !== undefined) {
      // 沿用：传入的金额与新价与已有值不同也不改写（#1987 由调用方比对）
      return copyTopUp(existing);
    }
    const now = new Date();
    // 两类来源的形状由 NewTopUp 的可辨识联合区分，按 kind 写各自的
    // 定位键（对齐 PG 的 top_ups_kind_shape_check）。
    const saved: TopUp =
      topUp.kind === "price_change"
        ? {
            id: crypto.randomUUID(),
            jobId: topUp.jobId,
            kind: topUp.kind,
            newPrice: topUp.newPrice,
            amount: topUp.amount,
            fee: topUp.fee,
            paymentFee: topUp.paymentFee ?? 0,
            status: "pending",
            createdAt: now,
            updatedAt: now,
          }
        : {
            id: crypto.randomUUID(),
            jobId: topUp.jobId,
            kind: topUp.kind,
            assignmentId: topUp.assignmentId,
            variationIndex: topUp.variationIndex,
            amount: topUp.amount,
            fee: topUp.fee,
            paymentFee: topUp.paymentFee ?? 0,
            status: "pending",
            createdAt: now,
            updatedAt: now,
          };
    this.topUps.set(saved.id, copyTopUp(saved));
    this.indexPendingTopUp(saved);
    return copyTopUp(saved);
  }

  async setTopUpPaymentIntent(
    topUpId: string,
    paymentIntentId: string,
  ): Promise<void> {
    // 同 PG：intent 形状非法抛错；Top-up id 形状非法按「不存在」处理
    //（#2030 验收）
    if (!isPlausibleId(paymentIntentId)) {
      throw new Error(
        `setTopUpPaymentIntent: invalid payment intent id for top-up ${topUpId}`,
      );
    }
    if (!isPlausibleId(topUpId)) return;
    const topUp = this.topUps.get(topUpId);
    // 同 setJobPaymentIntent：id 不存在时静默不写。
    if (topUp === undefined) return;
    // 检查与写入之间不能 await（同 setJobPaymentIntent）：并发补写时
    // 只有一次能成。两处拒绝：这笔已持有不同的 intent；intent 已被
    // 别的一笔占用。同一个值重复写入是幂等的。
    if (
      topUp.paymentIntentId !== undefined &&
      topUp.paymentIntentId !== paymentIntentId
    ) {
      throw new TopUpPaymentIntentConflictError(topUpId, paymentIntentId);
    }
    for (const other of this.topUps.values()) {
      if (
        other.id !== topUpId &&
        other.paymentIntentId === paymentIntentId
      ) {
        throw new TopUpPaymentIntentConflictError(topUpId, paymentIntentId);
      }
    }
    this.topUps.set(
      topUpId,
      // intent 是补写的凭据、不是业务状态：同值重放（webhook 重投）连
      // updatedAt 也不动，整行保持逐字段相等。
      copyTopUp({ ...topUp, paymentIntentId }),
    );
  }

  async getTopUp(id: string): Promise<TopUp | undefined> {
    // 同 getJob（#325）：非法形状按「不存在」处理，不碰存储。
    if (!isPlausibleId(id)) return undefined;
    const topUp = this.topUps.get(id);
    return topUp === undefined ? undefined : copyTopUp(topUp);
  }

  async getTopUpByPaymentIntent(
    paymentIntentId: string,
  ): Promise<TopUp | undefined> {
    if (!isPlausibleId(paymentIntentId)) return undefined;
    for (const topUp of this.topUps.values()) {
      if (topUp.paymentIntentId === paymentIntentId) {
        return copyTopUp(topUp);
      }
    }
    return undefined;
  }

  async findJobIdByPaymentIntent(
    paymentIntentId: string,
  ): Promise<string | undefined> {
    if (!isPlausibleId(paymentIntentId)) return undefined;
    // 首次付款在前、Top-up 在后（同 PG 的查询顺序）；两处各自唯一，
    // 先命中的就是唯一那张 Job
    for (const payment of this.jobPayments.values()) {
      if (payment.paymentIntentId === paymentIntentId) {
        return payment.jobId;
      }
    }
    for (const topUp of this.topUps.values()) {
      if (topUp.paymentIntentId === paymentIntentId) {
        return topUp.jobId;
      }
    }
    return undefined;
  }

  async getTopUpsByJobIds(
    jobIds: readonly string[],
  ): Promise<Map<string, TopUp[]>> {
    // 契约（#1101）：一次遍历出全部结果（这里天然一次；PG 一条 SELECT），
    // 不存在的（含形状非法的）与重复的 id 不进结果也不抛错，空数组不查。
    const plausible = new Set(jobIds.filter(isPlausibleId));
    const grouped = new Map<string, TopUp[]>();
    // Map 按插入顺序迭代（对齐 PG 的 ORDER BY seq）。
    for (const topUp of this.topUps.values()) {
      if (!plausible.has(topUp.jobId)) continue;
      const list = grouped.get(topUp.jobId);
      if (list === undefined) {
        grouped.set(topUp.jobId, [copyTopUp(topUp)]);
      } else {
        list.push(copyTopUp(topUp));
      }
    }
    return grouped;
  }

  async listPendingTopUpsForInactiveJobs(): Promise<TopUp[]> {
    // 契约同 PG 实现（#2328、#2296）：一次遍历出全部结果（这里天然
    // 一次），status = pending 且来源已失效——price_change 要 Job 不
    // 再 open；variation 的判断 AssignmentStore 整体覆盖了本方法（它
    // 按 Assignment / Variation 状态判断，#2348），这里的旧口径只给
    // 不带 Assignment 的 JobStore 用；Map 按插入顺序迭代（对齐 PG 的
    // ORDER BY seq）。
    const result: TopUp[] = [];
    for (const topUp of this.topUps.values()) {
      if (topUp.status !== "pending") continue;
      const job = this.jobs.get(topUp.jobId);
      if (job === undefined) continue;
      const inactive =
        topUp.kind === "price_change"
          ? this.isInactivePriceChangeTopUp(job)
          : job.status !== "grabbed";
      if (!inactive) continue;
      result.push(copyTopUp(topUp));
    }
    return result;
  }

  /** price_change 待补付是否已失效：Job 不再 open（被 Grab、取消、过期）。 */
  protected isInactivePriceChangeTopUp(job: Job): boolean {
    return job.status !== "open";
  }

  async getJobFundingSources(
    jobIds: readonly string[],
  ): Promise<Map<string, JobFundingSource[]>> {
    // 契约同 PG 实现：非法 id 按查无处理，整理后为空不遍历（对齐「不
    // 发 SQL」）；这里天然一次遍历出全部结果。
    const plausible = new Set(jobIds.filter(isPlausibleId));
    if (plausible.size === 0) {
      return new Map();
    }
    // 已退金额按 PI 汇总，口径同退款派发（refund-ledger.ts，#2129）：
    // gatewayRefunds 与 gatewayRefundParts 的合计，再按退款事件调整。这里
    // 不按 Job 筛记录——结果只取来源 PI 的值，reference 集合对齐 PG 的
    // EXISTS（全表判断退款号是否落过库）。
    const recorded = [
      ...this.gatewayRefunds.values(),
      ...this.gatewayRefundParts.values(),
    ];
    const recordedReferences = new Set(recorded.map((record) => record.reference));
    const refundedByPi = refundedByIntent(
      recorded,
      this.gatewayRefundEvents.values(),
      (refundId) => recordedReferences.has(refundId),
    );
    const grouped = new Map<string, JobFundingSource[]>();
    const push = (jobId: string, source: JobFundingSource) => {
      const list = grouped.get(jobId);
      if (list === undefined) {
        grouped.set(jobId, [source]);
      } else {
        list.push(source);
      }
    };
    // 已生效且落了 PI 的 Top-up 在前（口径见 isEffectiveTopUp，#3779：
    // applied_at 不为空、状态是 applied 或 refunded）：按插入顺序遍历、
    // 逐条 unshift（先倒成新→旧），再按 appliedAt 降序稳定排序——同毫秒
    // 时保留倒序后的插入顺序，对齐 PG 的 ORDER BY applied_at DESC, seq
    // DESC。不读 updatedAt：退满标成 refunded 时它被改成当前时间。
    const appliedTopUps: {
      topUp: TopUp;
      paymentIntentId: string;
      appliedAt: Date;
    }[] = [];
    for (const topUp of this.topUps.values()) {
      if (
        isEffectiveTopUp(topUp) &&
        topUp.paymentIntentId !== undefined &&
        plausible.has(topUp.jobId)
      ) {
        appliedTopUps.unshift({
          topUp,
          paymentIntentId: topUp.paymentIntentId,
          appliedAt: topUp.appliedAt,
        });
      }
    }
    appliedTopUps.sort((a, b) => b.appliedAt.getTime() - a.appliedAt.getTime());
    for (const { topUp, paymentIntentId, appliedAt } of appliedTopUps) {
      push(topUp.jobId, {
        kind: "top_up",
        topUpId: topUp.id,
        paymentIntentId,
        amount: topUp.amount + topUp.fee + topUp.paymentFee,
        effectiveAt: appliedAt,
        refunded: refundedByPi.get(paymentIntentId) ?? 0,
      });
    }
    // 首次付款统一放每个 Job 的最后；succeeded 但没落 PI 的不算来源。
    for (const payment of this.jobPayments.values()) {
      if (
        payment.status !== "succeeded" ||
        payment.paymentIntentId === undefined ||
        !plausible.has(payment.jobId)
      ) {
        continue;
      }
      push(payment.jobId, {
        kind: "initial_payment",
        paymentIntentId: payment.paymentIntentId,
        amount: payment.price + payment.fee + payment.paymentFee,
        effectiveAt: payment.createdAt,
        refunded: refundedByPi.get(payment.paymentIntentId) ?? 0,
      });
    }
    return grouped;
  }

  async voidTopUp(id: string): Promise<boolean> {
    return this.transitionTopUp(id, "void");
  }

  async voidPendingTopUp(id: string): Promise<boolean> {
    return this.transitionTopUp(id, "void", undefined, ["pending"]);
  }

  async markTopUpRefunded(id: string, refundReference: string): Promise<boolean> {
    return this.transitionTopUp(id, "refunded", refundReference);
  }

  /**
   * 生效过的 refunded 撤回 applied（#3952）：不走 transitionTopUp——它
   * 只收 void / refunded 两个目标，退款凭据是用 spread 写入的，清不掉。
   * 只认 status 是 refunded 且 appliedAt 非空的行：从没生效过的
   * refunded（pending / void 直接转来的）钱没进过账，撤回会让它被当成
   * 已生效的补付再退一次。检查与写入之间不能 await（同
   * transitionTopUp）：并发的两次撤回里只有一方够着 refunded 的行。
   * 不动 pending 索引：refunded 与 applied 都不在索引里。
   */
  revertTopUpRefund(id: string): Promise<boolean> {
    const previous = this.topUps.get(id);
    if (
      !isPlausibleId(id) ||
      previous === undefined ||
      previous.status !== "refunded" ||
      previous.appliedAt === undefined
    ) {
      return Promise.resolve(false);
    }
    // 退款凭据是不带这个键（同 copyTopUp 的口径），不留 undefined 值的键
    const { refundReference: _cleared, ...rest } = previous;
    this.topUps.set(
      id,
      copyTopUp({ ...rest, status: "applied", updatedAt: new Date() }),
    );
    return Promise.resolve(true);
  }

  /**
   * void / refunded 共用的转移（#1985）：允许的源状态默认按目标区分
   * ——转 void 只认 pending / applied（void 是终态，转过的不能再转）
   * ；转 refunded 认 pending / applied / void（#2038，ADR 0018「到账
   * 不能生效就退回」：作废过的补付事后到账由 #1987 退回）；显式传
   * sourceStatuses 时收窄到给定集合（voidPendingTopUp 只认 pending，
   * #2326）。refunded 也是终态，这里转不回去——生效过的 refunded 只
   * 经 revertTopUpRefund 撤回 applied（#3952）。检查与写入之间不能
   * await（同 settleJobPayment）：并发转移里只有一方够着源状态的行。
   */
  private transitionTopUp(
    id: string,
    status: "void" | "refunded",
    refundReference?: string,
    sourceStatuses?: readonly TopUpStatus[],
  ): Promise<boolean> {
    const allowedSources: readonly TopUpStatus[] =
      sourceStatuses ??
      (status === "void"
        ? ["pending", "applied"]
        : ["pending", "applied", "void"]);
    const previous = this.topUps.get(id);
    if (
      !isPlausibleId(id) ||
      previous === undefined ||
      !allowedSources.includes(previous.status)
    ) {
      return Promise.resolve(false);
    }
    this.topUps.set(
      id,
      copyTopUp({
        ...previous,
        status,
        updatedAt: new Date(),
        ...(refundReference === undefined
          ? {}
          : { refundReference }),
      }),
    );
    this.unindexPendingTopUp(previous);
    return Promise.resolve(true);
  }

  async applyTopUpPriceChange(
    topUpId: string,
    expected: { status: "open"; price: Cents },
    entries: NewLedgerEntry[],
    appliedAt: Date,
  ): Promise<Job | undefined> {
    const previousTopUp = this.topUps.get(topUpId);
    // 检查与写入之间不能 await（同 settleJobPayment）：并发的第二次生效
    // 会看到已转 applied 的 Top-up 或已改价的 Job 而返回 undefined，
    // 不重复改价、不重复记账。
    if (
      previousTopUp === undefined ||
      previousTopUp.status !== "pending" ||
      previousTopUp.kind !== "price_change" ||
      // 同 PG：期望价加实收差额必须正好等于 newPrice（#2030 验收）
      expected.price + previousTopUp.amount !== previousTopUp.newPrice
    ) {
      return undefined;
    }
    const previousJob = this.jobs.get(previousTopUp.jobId);
    if (
      previousJob === undefined ||
      previousJob.status !== expected.status ||
      previousJob.price !== expected.price
    ) {
      return undefined;
    }
    // 同 PG 一个事务的语义：改价、Top-up 转 applied 先落，账本随后写，
    // 账本写入抛错（测试用 failNextLedgerAppend 注入）时三样一起回滚。
    // 全程同步，没有 await。
    const nextJob = copyJob({
      ...previousJob,
      price: previousTopUp.newPrice,
    });
    this.jobs.set(previousTopUp.jobId, nextJob);
    this.topUps.set(
      topUpId,
      // 生效时间两处写同一个值（#3779）：appliedAt 之后不再变，updatedAt
      // 会在退满标 refunded 时被改掉
      copyTopUp({
        ...previousTopUp,
        status: "applied",
        updatedAt: appliedAt,
        appliedAt,
      }),
    );
    this.unindexPendingTopUp(previousTopUp);
    const appended: LedgerEntry[] = [];
    try {
      for (const entry of entries) {
        const saved: LedgerEntry = { ...entry, id: crypto.randomUUID() };
        this.appendLedger(saved);
        appended.push(saved);
      }
    } catch (error) {
      this.jobs.set(previousTopUp.jobId, previousJob);
      this.topUps.set(topUpId, previousTopUp);
      this.indexPendingTopUp(previousTopUp);
      // 撤回本次已落的账目：方法全程同步，尾部这些就是本次写的
      this.ledger.splice(this.ledger.length - appended.length, appended.length);
      throw error;
    }
    return copyJob(nextJob);
  }

  async getJob(id: string): Promise<Job | undefined> {
    const job = this.jobs.get(id);
    return job === undefined ? undefined : copyJob(job);
  }

  async getJobTitles(ids: readonly string[]): Promise<Map<string, string>> {
    // 契约（#1052）：查不到的 id（含形状非法的）不在结果里、不抛错。
    const titles = new Map<string, string>();
    for (const id of ids) {
      const job = this.jobs.get(id);
      if (job !== undefined) {
        titles.set(id, job.title);
      }
    }
    return titles;
  }

  async getJobSuburbs(ids: readonly string[]): Promise<Map<string, string>> {
    // 契约（#3314）：查不到的 id（含形状非法的）与 suburb 为空的（未填
    // 地址）不在结果里、不抛错，调用方回落不带城区的文案。
    const suburbs = new Map<string, string>();
    for (const id of ids) {
      const job = this.jobs.get(id);
      if (job !== undefined && job.addressSuburb !== undefined && job.addressSuburb !== "") {
        suburbs.set(id, job.addressSuburb);
      }
    }
    return suburbs;
  }

  async listJobs(): Promise<Job[]> {
    return [...this.jobs.values()].map(copyJob);
  }

  async listRequesterJobsPage(opts: {
    requesterIds: readonly string[];
    limit: number;
    offset: number;
  }): Promise<{ jobs: Job[]; total: number }> {
    assertRequesterJobsPageQuery(opts);
    // 口径同 requesterJobRows / hiddenFromRequesterList（#3623）：只看
    // 给定发布主体的单，Requester 隐藏过的支付失败单不进列表。
    const requesterIds = new Set(opts.requesterIds);
    const matched = [...this.jobs.values()].filter(
      (job) =>
        requesterIds.has(job.requesterId) && !hiddenFromRequesterList(job),
    );
    // publishedAt 倒序、id 升序（同秒稳定）；与 PG 的 order by 一致，
    // id 按字节序比（不用 localeCompare）。
    matched.sort(
      (a, b) =>
        b.publishedAt.getTime() - a.publishedAt.getTime() ||
        (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
    );
    const jobs = matched
      .slice(opts.offset, opts.offset + opts.limit)
      .map(copyJob);
    return { jobs, total: matched.length };
  }

  async listOpenJobs(): Promise<Job[]> {
    // Map 保留插入顺序，顺序自然与 seq 一致（对齐 PG 按 seq 排）。
    return [...this.jobs.values()]
      .filter((job) => job.status === "open")
      .map(copyJob);
  }

  async listOpenJobsStartingBy(until: Date): Promise<Job[]> {
    // 结果等于 listJobs 按「open 且 timeWindow.start ≤ until」过滤
    // （#3617），顺序同 Map 插入序（对齐 PG 按 seq 排）。
    return [...this.jobs.values()]
      .filter((job) => job.status === "open" && job.timeWindow.start <= until)
      .map(copyJob);
  }

  async listJobsByStatus(status: JobStatus): Promise<Job[]> {
    // 结果等于 listJobs 按状态过滤（#3617）。
    return [...this.jobs.values()]
      .filter((job) => job.status === status)
      .map(copyJob);
  }

  async listOpenJobsNotPushed(): Promise<Job[]> {
    // newJobPushedAt 为空 = 键不存在或 undefined（旧 Job 读回没有该键，
    // #825）。结果等于 listJobs 按「open 且未推送」过滤（#3617）。
    return [...this.jobs.values()]
      .filter((job) => job.status === "open" && job.newJobPushedAt === undefined)
      .map(copyJob);
  }

  async getJobsByIds(ids: readonly string[]): Promise<Job[]> {
    // 按 seq 顺序返回、重复 id 去重、不存在的 id 跳过（#3617）。
    const wanted = new Set(ids);
    return [...this.jobs.values()]
      .filter((job) => wanted.has(job.id))
      .map(copyJob);
  }

  async getLatestPublishedJobForRequester(
    requesterId: string,
  ): Promise<Job | undefined> {
    // 口径对齐 PG：publishedAt 降序、同值按 id 升序取第一张。
    const [latest] = [...this.jobs.values()]
      .filter(
        (job) =>
          job.requesterId === requesterId &&
          job.status !== "pendingPayment" &&
          job.status !== "paymentFailed",
      )
      .sort(
        (a, b) =>
          b.publishedAt.getTime() - a.publishedAt.getTime() ||
          (a.id < b.id ? -1 : 1),
      );
    return latest === undefined ? undefined : copyJob(latest);
  }

  async updateJob(job: Job): Promise<Job> {
    const previous = this.jobs.get(job.id);
    if (previous === undefined) {
      throw new Error(`job ${job.id} not found`);
    }
    // hiddenAt 沿用已存的值（见 withStoredHiddenAt，#1409）；坐标同理
    //（见 withStoredCoordinates，#1831）。坐标整理套在 hiddenAt 整理的
    // 结果上：两个 helper 都从传入 Job 拷贝，并列展开时后一个缺键删不
    // 掉前一个已展开的键，传入的坐标会漏过整理写回存储。
    const stored = copyJob({
      ...withStoredCoordinates(withStoredHiddenAt(job, previous), previous),
      id: job.id,
    });
    this.jobs.set(job.id, stored);
    return copyJob(stored);
  }

  async transitionOpenJobWithEntries(
    next: Job,
    expected: { status: "open"; price: Cents },
    entries: NewLedgerEntry[],
  ): Promise<Job | undefined> {
    const previous = this.jobs.get(next.id);
    // 检查与替换之间不能 await（同 claimJob）：并发的 Grab、第二次取消
    // 或改价会看到已推进的状态 / 不同的 price 而失败，不会重复记账。
    if (
      previous === undefined ||
      previous.status !== expected.status ||
      previous.price !== expected.price
    ) {
      return undefined;
    }
    // 同 PostgreSQL 一个事务的语义：状态先改、账本随后写，账本写入
    // 抛错（测试用 failNextLedgerAppend 注入）时状态与已落的账目一起
    // 回滚，两步要么都落、要么都不落。全程同步，没有 await。
    // hiddenAt 沿用已存的值（同 updateJob，见 withStoredHiddenAt，#1409）；
    // 坐标同理（见 withStoredCoordinates，#1831）。同 updateJob：坐标整理
    // 套在 hiddenAt 整理的结果上，并列展开会让传入的坐标漏过整理。
    const stored = copyJob({
      ...withStoredCoordinates(withStoredHiddenAt(next, previous), previous),
      id: next.id,
    });
    this.jobs.set(next.id, stored);
    const appended: LedgerEntry[] = [];
    try {
      for (const entry of entries) {
        const saved: LedgerEntry = { ...entry, id: crypto.randomUUID() };
        this.appendLedger(saved);
        appended.push(saved);
      }
    } catch (error) {
      this.jobs.set(next.id, previous);
      // 撤回本次已落的账目：方法全程同步，尾部这些就是本次写的
      this.ledger.splice(this.ledger.length - appended.length, appended.length);
      throw error;
    }
    return copyJob(stored);
  }

  async settleJobPayment(
    jobId: string,
    outcome: "succeeded" | "failed",
    entries: NewLedgerEntry[],
    failureReason?: string,
  ): Promise<boolean> {
    const previous = this.jobs.get(jobId);
    const previousPayment = this.jobPayments.get(jobId);
    // 检查与写入之间不能 await（同 transitionOpenJobWithEntries）：
    // 并发的第二次结算会看到已推进的状态而返回 false，不重复记账。
    if (previous === undefined || previous.status !== "pendingPayment") {
      return false;
    }
    // 同 PG 一个事务的语义：状态、付款记录先改，账本随后写，账本写入
    // 抛错（测试用 failNextLedgerAppend 注入）时三样一起回滚。全程
    // 同步，没有 await。
    const next = copyJob({
      ...previous,
      status: outcome === "succeeded" ? "open" : "paymentFailed",
    });
    this.jobs.set(jobId, next);
    if (previousPayment !== undefined) {
      // 失败原因码（#1121）：只在 failed 且本次生效时并入，succeeded
      // 或没生效（上面已提前返回 false）都不写。
      this.jobPayments.set(
        jobId,
        copyJobPayment({
          ...previousPayment,
          status: outcome,
          ...(outcome === "failed" && failureReason !== undefined
            ? { failureReason }
            : {}),
        }),
      );
    }
    const appended: LedgerEntry[] = [];
    try {
      // failed 不记账（#517：Job 不发布，资金没动）
      if (outcome === "succeeded") {
        for (const entry of entries) {
          const saved: LedgerEntry = { ...entry, id: crypto.randomUUID() };
          this.appendLedger(saved);
          appended.push(saved);
        }
      }
    } catch (error) {
      this.jobs.set(jobId, previous);
      if (previousPayment !== undefined) {
        this.jobPayments.set(jobId, previousPayment);
      }
      // 撤回本次已落的账目：方法全程同步，尾部这些就是本次写的
      this.ledger.splice(this.ledger.length - appended.length, appended.length);
      throw error;
    }
    return true;
  }

  async recoverFailedJobPayment(
    jobId: string,
    paymentIntentId: string,
    entries: NewLedgerEntry[],
  ): Promise<boolean> {
    const previous = this.jobs.get(jobId);
    const previousPayment = this.jobPayments.get(jobId);
    // 三项检查（paymentFailed、付款记录存在、intent 一致）全部同步
    // 做，检查与写入之间不能 await（同 settleJobPayment）：并发的重放
    // 会看到已推进的状态而返回 false，不重复记账。
    if (
      previous === undefined ||
      previous.status !== "paymentFailed" ||
      previousPayment === undefined ||
      previousPayment.paymentIntentId !== paymentIntentId
    ) {
      return false;
    }
    // 同 PG 一个事务的语义：状态、付款记录先改，账本随后写，账本写入
    // 抛错（测试用 failNextLedgerAppend 注入）时三样一起回滚。全程
    // 同步，没有 await。
    // 同一事务里清空 hiddenAt 与 failureReason（#3342，PAY-008 / 017）：
    // 解构剔掉两个键再写，读回不带键（契约用 not.toHaveProperty 断言）；
    // 赋 undefined 会留下值为 undefined 的键，不算清空。
    const { hiddenAt: _clearedHiddenAt, ...recoveredJob } = previous;
    const { failureReason: _clearedFailureReason, ...recoveredPayment } =
      previousPayment;
    this.jobs.set(jobId, copyJob({ ...recoveredJob, status: "open" }));
    this.jobPayments.set(
      jobId,
      copyJobPayment({ ...recoveredPayment, status: "succeeded" }),
    );
    const appended: LedgerEntry[] = [];
    try {
      for (const entry of entries) {
        const saved: LedgerEntry = { ...entry, id: crypto.randomUUID() };
        this.appendLedger(saved);
        appended.push(saved);
      }
    } catch (error) {
      this.jobs.set(jobId, previous);
      this.jobPayments.set(jobId, previousPayment);
      // 撤回本次已落的账目：方法全程同步，尾部这些就是本次写的
      this.ledger.splice(this.ledger.length - appended.length, appended.length);
      throw error;
    }
    return true;
  }

  async hideFailedJob(jobId: string, at: Date): Promise<boolean> {
    const previous = this.jobs.get(jobId);
    // 检查与写入之间不能 await（同 settleJobPayment）：并发的第二次
    // 隐藏会看到已写入的 hiddenAt 而返回 false，不会改写成别的时间。
    if (
      previous === undefined ||
      previous.status !== "paymentFailed" ||
      previous.hiddenAt !== undefined
    ) {
      return false;
    }
    this.jobs.set(jobId, copyJob({ ...previous, hiddenAt: at }));
    return true;
  }

  async clearJobCoordinates(jobIds: readonly string[]): Promise<number> {
    // 同步段内完成去键（同 clearAssignmentLocations 的约定，避免与
    // transition 交错）。用 delete 而不是赋 undefined：约定是「未提供时
    // 无此键」，copyJob 和契约的 toEqual 都依赖这一点。
    let cleared = 0;
    for (const id of jobIds) {
      const job = this.jobs.get(id);
      if (job === undefined) {
        continue;
      }
      const hadCoordinates =
        job.addressLat !== undefined ||
        job.addressLng !== undefined ||
        job.dropoffLat !== undefined ||
        job.dropoffLng !== undefined;
      delete job.addressLat;
      delete job.addressLng;
      delete job.dropoffLat;
      delete job.dropoffLng;
      if (hadCoordinates) {
        cleared += 1;
      }
    }
    return cleared;
  }
}
