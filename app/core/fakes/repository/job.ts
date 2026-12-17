// 内存 Repository 的 Job 部分（含 Grab 前改价 / 取消的条件更新）（#466 从 fakes.ts 拆出）。

import type { LedgerEntry, NewLedgerEntry } from "../../ledger";
import type { Cents } from "../../money";
import { isPlausibleId } from "../../ids";
import {
  CategoryNotFoundError,
  JobSubmissionDuplicateError,
  PaymentIntentConflictError,
} from "../../ports";
import type {
  CategorySnapshot,
  Job,
  JobPayment,
  JobRepository,
  NewJob,
} from "../../ports";
import type { SavedPaymentMethod } from "../../ports/payments";
import { InMemoryCategoryStore } from "./category";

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

/** Job 层（#466）。 */
export class InMemoryJobStore extends InMemoryCategoryStore implements JobRepository {
  protected readonly jobs = new Map<string, Job>();
  /** 付款记录（#517）：每个 Job 一行，键是 jobId。读写都复制一份。 */
  protected readonly jobPayments = new Map<string, JobPayment>();
  /** 提交令牌 → jobId（#1432）：对应 PG 的 jobs_submission_token_unique。 */
  private readonly submissionTokens = new Map<string, string>();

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

  async listJobs(): Promise<Job[]> {
    return [...this.jobs.values()].map(copyJob);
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
    this.jobs.set(jobId, copyJob({ ...previous, status: "open" }));
    this.jobPayments.set(
      jobId,
      copyJobPayment({ ...previousPayment, status: "succeeded" }),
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
