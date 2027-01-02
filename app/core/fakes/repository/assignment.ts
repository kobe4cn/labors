// 内存 Repository 的 Assignment 部分（原子 Grab、条件推进）（#466 从 fakes.ts 拆出）。

import type { LedgerEntry, NewLedgerEntry } from "../../ledger";
import type { Cents } from "../../money";
import { IN_PROGRESS_STATUSES, windowsOverlap } from "../../grab-limits";
import { GrabRejectedError } from "../../marketplace/assignments";
import { currentAssignmentForJob } from "../../marketplace/shared";
import { isPlausibleId, isPlausibleUserId } from "../../ids";
import { beforePhotoRefsOf } from "../../before-photos";
import { isValidPhotoRef } from "../../../photos/photo-ref";
import { isRatingSide } from "../../rating";
import {
  assertOperatorJobsPageQuery,
  type OperatorJobsFilter,
} from "../../ports";
import type {
  Assignment,
  AssignmentPrecondition,
  AssignmentStatus,
  AssignmentRepository,
  DistanceBand,
  GeoFix,
  LatestJobForWorker,
  Job,
  NewRating,
  Rating,
  RatingSide,
  TierRule,
  TimeWindow,
  TopUp,
  Variation,
  WorkerTierStats,
} from "../../ports";
import { RatingAlreadyExistsError } from "../../ports";
import { DEFAULT_TIER_RULES, validateTierRules } from "../../tier";
import { hasPendingVariation } from "../../variation";
import { copyJob, copyTopUp, InMemoryJobStore } from "./job";

/**
 * 存储里的 Assignment 是否仍满足条件更新的前置条件（见 ports.ts）。
 * Variation 两个条件（#18）：条数挡住同一快照上的两次提出互相覆盖，
 * 最后一条是否 pending 挡住「读快照后别人才提出」的并发窗口。
 * disputedAt 是否已设挡住 Dispute → Rework 后的旧快照（#659 review：ABA）。
 */
function matchesPrecondition(
  stored: Assignment,
  expected: AssignmentPrecondition,
): boolean {
  return (
    stored.status === expected.status &&
    stored.rejections.length === expected.rejections &&
    stored.variations.length === expected.variations &&
    hasPendingVariation(stored) === expected.variationPending &&
    (stored.disputedAt !== undefined) === expected.disputed
  );
}

/** 定位深拷贝：capturedAt 要新的 Date，其余是原始值（#165）。 */
function copyGeoFix(location: GeoFix): GeoFix {
  return { ...location, capturedAt: new Date(location.capturedAt) };
}

/**
 * Variation 待补付是否已失效（#2348，与 PG 的 leftJoin 条件同口径）：
 * 所属 Assignment 已不是 checkedIn（被拒、提交凭证、放弃都算），或按
 * variation_index 取的那一条已不是 pending（已批准 / 已拒绝；下标越界
 * 同口径）。只看这一条，不取最后一条——被拒后可能又提了新的
 * Variation。Job 状态不再参与：放弃后被重新 Grab 的单照作废。
 * Assignment 查不到按失效处理，对齐 PG leftJoin 的 NULL 行。
 */
function isInactiveVariationTopUp(
  topUp: { assignmentId: string; variationIndex: number },
  byId: Map<string, Assignment>,
): boolean {
  const assignment = byId.get(topUp.assignmentId);
  if (assignment === undefined) return true;
  if (assignment.status !== "checkedIn") return true;
  return assignment.variations[topUp.variationIndex]?.status !== "pending";
}

/** Variation 深拷贝（#18）：note 复制成新对象，三个时刻都要新的 Date。 */
function copyVariation(variation: Variation): Variation {
  return {
    ...variation,
    note: { ...variation.note },
    proposedAt: new Date(variation.proposedAt),
    // 已响应 / 已退出时才拷贝，pending 时不多出这两个键
    ...(variation.respondedAt === undefined
      ? {}
      : { respondedAt: new Date(variation.respondedAt) }),
    ...(variation.withdrawnAt === undefined
      ? {}
      : { withdrawnAt: new Date(variation.withdrawnAt) }),
  };
}

function copyAssignment(assignment: Assignment): Assignment {
  // 验收提醒轮数（#1533）：省略等于 0，0 读回不放键（与 PG 形状一致）；
  // ...assignment 会把显式写的 0 原样带进来，先摘出来再按值放回。
  // 验收的操作成员（#3796）同理：PG 的写法是 ?? null，显式 undefined
  // 也清成 NULL、读回不放键；不摘出来的话 ...rest 会把值为 undefined
  // 的键原样存下来，与 PG 的形状对不上。
  const { acceptanceReminderAttempts, acceptedBy, ...rest } = assignment;
  return {
    ...rest,
    grabbedAt: new Date(assignment.grabbedAt),
    checkedInAt:
      assignment.checkedInAt === undefined
        ? undefined
        : new Date(assignment.checkedInAt),
    // 未提供定位时不放键（#165「字段不存在」），下同
    ...(assignment.checkInLocation === undefined
      ? {}
      : { checkInLocation: copyGeoFix(assignment.checkInLocation) }),
    // #20：多张 Check-in 照片，数组深拷贝，没有时不放键
    ...(assignment.beforePhotoRefs === undefined
      ? {}
      : { beforePhotoRefs: [...assignment.beforePhotoRefs] }),
    // 拍摄时间逐项拷 Date（#412），两层深拷贝（新数组 + 每个 Date 新建）
    ...(assignment.beforePhotoCapturedAt === undefined
      ? {}
      : {
          beforePhotoCapturedAt: assignment.beforePhotoCapturedAt.map(
            (at) => new Date(at.getTime()),
          ),
        }),
    evidence:
      assignment.evidence === undefined
        ? undefined
        : {
            photoRefs: [...assignment.evidence.photoRefs],
            // 拍摄时间逐项拷 Date（#412），没有时不放键
            ...(assignment.evidence.photoCapturedAt === undefined
              ? {}
              : {
                  photoCapturedAt: assignment.evidence.photoCapturedAt.map(
                    (at) => new Date(at.getTime()),
                  ),
                }),
            note: { ...assignment.evidence.note },
            submittedAt: new Date(assignment.evidence.submittedAt),
            ...(assignment.evidence.location === undefined
              ? {}
              : { location: copyGeoFix(assignment.evidence.location) }),
          },
    variations: assignment.variations.map(copyVariation),
    rejections: assignment.rejections.map((r) => ({
      reason: { ...r.reason },
      photoRefs: [...r.photoRefs],
      rejectedAt: new Date(r.rejectedAt),
      // 旧数据没有 evidencePhotoRefs 时也不多出这个键（#321）
      ...(r.evidencePhotoRefs === undefined
        ? {}
        : { evidencePhotoRefs: [...r.evidencePhotoRefs] }),
      // 打回时快照的那一版提交时刻（#3327）：旧数据没有时也不放键
      ...(r.evidenceSubmittedAt === undefined
        ? {}
        : { evidenceSubmittedAt: new Date(r.evidenceSubmittedAt) }),
      // 打回的操作成员（#3796）：旧数据没有时也不放键
      ...(r.rejectedBy === undefined ? {} : { rejectedBy: r.rejectedBy }),
    })),
    disputedAt:
      assignment.disputedAt === undefined
        ? undefined
        : new Date(assignment.disputedAt),
    reminderSentAt:
      assignment.reminderSentAt === undefined
        ? undefined
        : new Date(assignment.reminderSentAt),
    acceptedAt:
      assignment.acceptedAt === undefined
        ? undefined
        : new Date(assignment.acceptedAt),
    // 验收方式（#3318）只在有值时拷贝，没有时不放键
    ...(assignment.acceptanceMethod === undefined
      ? {}
      : { acceptanceMethod: assignment.acceptanceMethod }),
    // 验收的操作成员（#3796）只在有值时拷贝，没有时不放键
    ...(acceptedBy === undefined ? {} : { acceptedBy }),
    // 重新放出时刻（#3318）只在有值时拷贝（新 Date），没有时不放键
    ...(assignment.reopenedAt === undefined
      ? {}
      : { reopenedAt: new Date(assignment.reopenedAt) }),
    // 有 Abandonment（#629）时刻才拷贝，没有时不放键
    ...(assignment.abandonedAt === undefined
      ? {}
      : { abandonedAt: new Date(assignment.abandonedAt) }),
    // No-show 时刻（#2546）只在有值时拷贝，没有时不放键
    ...(assignment.noShowAt === undefined
      ? {}
      : { noShowAt: new Date(assignment.noShowAt) }),
    // 自动成交时刻（#1997）只在有值时拷贝（新 Date），手动单不放键
    ...(assignment.autoGrabbedAt === undefined
      ? {}
      : { autoGrabbedAt: new Date(assignment.autoGrabbedAt) }),
    // 值 >0 才放键；0 与省略等价，都不放
    ...(acceptanceReminderAttempts === undefined ||
    acceptanceReminderAttempts === 0
      ? {}
      : { acceptanceReminderAttempts }),
  };
}

/** 这条在用的 Assignment 算不算「这位 owner 名下的 Job」（口径同端口注释
 *  的 listLatestJobsForWorkers）：个人 Job（requesterId 是这位 owner），或
 *  本人发布的 Organization Job（#2263：requesterId 在调用方传入的 orgIds
 *  里、publishedBy 是这位 owner）。listLatestJobsForWorkers 与
 *  listLatestJobsForWorkersByOwner（#3896）共用，两个方法的口径不漂移。 */
function belongsToOwner(
  assignment: Assignment,
  job: Job,
  ownerId: string,
  orgSet: ReadonlySet<string>,
): boolean {
  if (assignment.requesterId === ownerId) {
    return true;
  }
  return orgSet.has(assignment.requesterId) && job.publishedBy === ownerId;
}

/** Assignment 层（#466）。 */
export class InMemoryAssignmentStore extends InMemoryJobStore implements AssignmentRepository {
  private readonly assignments: Assignment[] = [];
  /** Rating 层（#480）：同一 (assignmentId, raterSide) 至多一条，去重在 saveRating。 */
  private readonly ratings: Rating[] = [];
  /**
   * Tier 规则（#481）：与 categories 一样是配置数据，构造时装入默认
   * 副本（与迁移写入的 PG 状态一致），reset 不清；saveTierRules 校验
   * 后整体替换。
   */
  private tierRules: TierRule[] = DEFAULT_TIER_RULES.map((rule) => ({
    ...rule,
  }));

  async claimJob(
    jobId: string,
    workerId: string,
    at: Date,
    limits?: { maxConcurrent: number },
    expectedPrice?: Cents,
    opts?: { auto?: boolean },
  ): Promise<Assignment | undefined> {
    const job = this.jobs.get(jobId);
    if (job === undefined || job.status !== "open") {
      return undefined;
    }
    // #854：Worker 看到的价格（expectedPrice）与当前 price 不等时拒绝
    //（code priceChanged），改价插不进「读到价格」和「占单」之间。比价
    // 在 open 检查之后（已被抢走的 Job 照旧返回 undefined）、重叠检查
    // 之前，与 PG 适配器的顺序一致；同样在同步段里，不 await。
    if (expectedPrice !== undefined && job.price !== expectedPrice) {
      throw new GrabRejectedError("priceChanged");
    }
    // #479：与该 Worker 进行中 Assignment 的 Time Window 重叠时拒绝；
    // #482：同一轮循环数出进行中数量，达到 limits.maxConcurrent 也拒绝
    //（先重叠、再并发上限，与 PG 适配器的顺序一致）。两者都必须与置位
    // 同在同步段（不能 await，ADR 0005）：同一 Worker 并发抢单时，第二次
    // claim 才能看到第一次的 Assignment。
    let inProgress = 0;
    for (const assignment of this.assignments) {
      if (
        assignment.workerId !== workerId ||
        !IN_PROGRESS_STATUSES.includes(assignment.status)
      ) {
        continue;
      }
      inProgress += 1;
      const held = this.jobs.get(assignment.jobId);
      if (
        held !== undefined &&
        windowsOverlap(held.timeWindow, job.timeWindow)
      ) {
        throw new GrabRejectedError("timeWindowOverlap");
      }
    }
    if (limits !== undefined && inProgress >= limits.maxConcurrent) {
      throw new GrabRejectedError("concurrencyLimit");
    }
    // #2555：同一 Job 至多一条在岗（没有 abandonedAt / noShowAt）的
    // Assignment——被判 No-show 的那条不占位，Abandonment 的也不占
    // （#629）。模拟 PG 撞唯一索引 23505（PG 适配器不转这个错误、
    // 原样冒出，整事务回滚）：抛错时 Job 保持 open、不插新行。与置位
    // 同在同步段（不能 await），并发的第二次 claim 也能看到第一次占的位。
    for (const assignment of this.assignments) {
      if (
        assignment.jobId === jobId &&
        assignment.abandonedAt === undefined &&
        assignment.noShowAt === undefined
      ) {
        throw new Error(
          `unique violation on assignments_job_id_live_unique: job ${jobId} already has a live assignment`,
        );
      }
    }
    // 检查与置位之间不能 await（Grab 必须原子，ADR 0005）：
    // 同步段内完成，并发的第二次 claim 会看到 grabbed 而失败。
    this.jobs.set(jobId, { ...copyJob(job), status: "grabbed" });
    const assignment: Assignment = {
      id: crypto.randomUUID(),
      jobId,
      workerId,
      requesterId: job.requesterId,
      status: "grabbed",
      grabbedAt: new Date(at),
      variations: [],
      rejections: [],
      // 自动成交（#1997，ADR 0014）才记 autoGrabbedAt，手动单不放键
      ...(opts?.auto === true ? { autoGrabbedAt: new Date(at) } : {}),
    };
    this.assignments.push(assignment);
    return copyAssignment(assignment);
  }

  async getAssignment(id: string): Promise<Assignment | undefined> {
    const assignment = this.assignments.find((a) => a.id === id);
    return assignment === undefined ? undefined : copyAssignment(assignment);
  }

  async transitionAssignment(
    next: Assignment,
    expected: AssignmentPrecondition,
  ): Promise<Assignment | undefined> {
    const index = this.assignments.findIndex((a) => a.id === next.id);
    // 检查与替换之间不能 await（同 claimJob）：并发的第二次
    // transition 会看到已推进的状态而失败，不会重复记账。
    if (index === -1 || !matchesPrecondition(this.assignments[index], expected)) {
      return undefined;
    }
    const stored = copyAssignment(next);
    this.assignments[index] = stored;
    return copyAssignment(stored);
  }

  async transitionAssignmentWithEntries(
    next: Assignment,
    expected: AssignmentPrecondition,
    entries: NewLedgerEntry[],
  ): Promise<Assignment | undefined> {
    const index = this.assignments.findIndex((a) => a.id === next.id);
    if (index === -1 || !matchesPrecondition(this.assignments[index], expected)) {
      return undefined;
    }
    // 同 PostgreSQL 一个事务的语义：状态先改、账本随后写，账本写入
    // 抛错（测试用 failNextLedgerAppend 注入）时状态与已落的账目一起
    // 回滚，两步要么都落、要么都不落。全程同步，没有 await。
    const previous = this.assignments[index];
    const stored = copyAssignment(next);
    this.assignments[index] = stored;
    const appended: LedgerEntry[] = [];
    try {
      for (const entry of entries) {
        const saved: LedgerEntry = { ...entry, id: crypto.randomUUID() };
        this.appendLedger(saved);
        appended.push(saved);
      }
    } catch (error) {
      this.assignments[index] = previous;
      // 撤回本次已落的账目：方法全程同步，尾部这些就是本次写的
      this.ledger.splice(this.ledger.length - appended.length, appended.length);
      throw error;
    }
    return copyAssignment(stored);
  }

  override async listPendingTopUpsForInactiveJobs(): Promise<TopUp[]> {
    // 覆盖父类（#2348）：variation 候选按所属 Assignment / Variation
    // 状态判断（见 isInactiveVariationTopUp），price_change 沿用父类
    // 口径（Job 不再 open）。每次调用先建一次 id→Assignment 的 Map，
    // 不按候选逐个查（#1101）；Map 按插入顺序迭代（对齐 PG 的
    // ORDER BY seq）。
    const byId = new Map(this.assignments.map((a) => [a.id, a] as const));
    const result: TopUp[] = [];
    for (const topUp of this.topUps.values()) {
      if (topUp.status !== "pending") continue;
      const job = this.jobs.get(topUp.jobId);
      if (job === undefined) continue;
      const inactive =
        topUp.kind === "price_change"
          ? this.isInactivePriceChangeTopUp(job)
          : isInactiveVariationTopUp(topUp, byId);
      if (!inactive) continue;
      result.push(copyTopUp(topUp));
    }
    return result;
  }

  async applyVariationTopUp(
    topUpId: string,
    next: Assignment,
    expected: AssignmentPrecondition,
    entries: NewLedgerEntry[],
    appliedAt: Date,
  ): Promise<Assignment | undefined> {
    // 同 PostgreSQL 一个事务的语义：全部前提在同步段查完再写，检查与
    // 写入之间不能 await（同 applyTopUpPriceChange）：并发的第二次生效
    // 会看到已转 applied 的 Top-up 或已推进的 Assignment 而返回
    // undefined，不重复记账。id 形状非法按「不存在」处理（同 getTopUp）。
    if (!isPlausibleId(topUpId)) return undefined;
    const previousTopUp = this.topUps.get(topUpId);
    const index = this.assignments.findIndex((a) => a.id === next.id);
    if (
      previousTopUp === undefined ||
      previousTopUp.status !== "pending" ||
      previousTopUp.kind !== "variation" ||
      // 挂在别的 Assignment 上的 Variation Top-up 不许改这一条
      previousTopUp.assignmentId !== next.id ||
      // 只许批准这笔 Top-up 对应的那条 Variation（#2205 代理验收补充，
      // 同 PostgreSQL 实现）
      !expected.variationPending ||
      previousTopUp.variationIndex !== expected.variations - 1 ||
      index === -1 ||
      !matchesPrecondition(this.assignments[index], expected)
    ) {
      return undefined;
    }
    const previous = this.assignments[index];
    const stored = copyAssignment(next);
    this.assignments[index] = stored;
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
      this.assignments[index] = previous;
      this.topUps.set(topUpId, previousTopUp);
      this.indexPendingTopUp(previousTopUp);
      // 撤回本次已落的账目：方法全程同步，尾部这些就是本次写的
      this.ledger.splice(this.ledger.length - appended.length, appended.length);
      throw error;
    }
    return copyAssignment(stored);
  }

  async transitionAssignmentAndJobWithEntries(
    next: Assignment,
    expected: AssignmentPrecondition,
    jobTo: "open" | "expired" | "cancelled",
    entries: NewLedgerEntry[],
    jobPatch?: {
      reopenedAt?: Date;
      timeWindowEnd?: Date;
      originalTimeWindowEnd?: Date;
    },
  ): Promise<Assignment | undefined> {
    // Assignment 与 Job 两个前置条件都在同步段查完再改（中间不能
    // await，同 transitionAssignment 的约定）：并发的第二次调用会看到
    // 已推进的 Assignment 或已离开 grabbed 的 Job 而失败。存储里这条
    // Assignment 的 job_id 必须等于 next.jobId（PG 的条件更新也带这一条）。
    // 已放弃的旧行（库里有 abandonedAt）也不许再触发 Job 转移（#631
    // 拆 4/4 纵深防御，#770 review）：Job 可能已被别的 Worker 重新 Grab，
    // 旧快照的 expected 全都吻合也挡不住，只能看库里的 abandoned_at；
    // 检查的是旧行而不是 next，Abandonment 本身（next 才带 abandonedAt、
    // 旧行还是 NULL）不受影响。同一 Job 上有下标更新且未放弃的行存在时
    // 同样拒绝（#2657，与 PG 的 NOT EXISTS 同口径）：No-show 的旧行仍是
    // withdrawn、Job 又回到 grabbed，旧快照会全部吻合而把被再 Grab 的
    // 整单取消。条件只加在本方法，transitionAssignment 仍能把
    // abandoned_at 覆盖回 NULL。
    const index = this.assignments.findIndex((a) => a.id === next.id);
    const job = this.jobs.get(next.jobId);
    if (
      index === -1 ||
      job === undefined ||
      job.status !== "grabbed" ||
      this.assignments[index].jobId !== next.jobId ||
      this.assignments[index].abandonedAt !== undefined ||
      !matchesPrecondition(this.assignments[index], expected) ||
      // 数组是插入顺序，下标比 index 大即 seq 更大（同 listUnresolvedNoShows）
      this.assignments.some(
        (a, i) =>
          i > index &&
          a.jobId === next.jobId &&
          a.abandonedAt === undefined,
      )
    ) {
      return undefined;
    }
    // 同 PostgreSQL 一个事务的语义（#629）：Assignment、Job、账本三步
    // 要么都落、要么都不落；账本写入抛错（测试用 failNextLedgerAppend
    // 注入）时前两步恢复原值、已落的账目撤回。
    const previousAssignment = this.assignments[index];
    const previousJob = job;
    const stored = copyAssignment(next);
    this.assignments[index] = stored;
    // jobPatch（#2658）：重新放出的转移把 reopenedAt 随状态一起写；
    // timeWindowEnd 换新 timeWindow 对象（不能就地改 copyJob 复制出的
    // Date），originalTimeWindowEnd 照写（#2705）。没传的键不动对应列。
    const copied = copyJob(job);
    this.jobs.set(next.jobId, {
      ...copied,
      status: jobTo,
      ...(jobPatch?.reopenedAt === undefined
        ? {}
        : { reopenedAt: jobPatch.reopenedAt }),
      ...(jobPatch?.timeWindowEnd === undefined
        ? {}
        : {
            timeWindow: {
              start: copied.timeWindow.start,
              end: new Date(jobPatch.timeWindowEnd),
            },
          }),
      ...(jobPatch?.originalTimeWindowEnd === undefined
        ? {}
        : { originalTimeWindowEnd: new Date(jobPatch.originalTimeWindowEnd) }),
    });
    const appended: LedgerEntry[] = [];
    try {
      for (const entry of entries) {
        const saved: LedgerEntry = { ...entry, id: crypto.randomUUID() };
        this.appendLedger(saved);
        appended.push(saved);
      }
    } catch (error) {
      this.assignments[index] = previousAssignment;
      this.jobs.set(next.jobId, previousJob);
      // 撤回本次已落的账目：方法全程同步，尾部这些就是本次写的
      this.ledger.splice(this.ledger.length - appended.length, appended.length);
      throw error;
    }
    return copyAssignment(stored);
  }

  async listAssignments(): Promise<Assignment[]> {
    return this.assignments.map(copyAssignment);
  }

  async findAssignmentByPhotoRef(
    ref: string,
  ): Promise<Assignment | undefined> {
    // ref 形状不合法不扫描（#3543）：与调用方（photos 路由）同一份
    // isValidPhotoRef 守卫，端口再挡一道。
    if (!isValidPhotoRef(ref)) return undefined;
    // this.assignments 本就按写入顺序（即 PG 的 seq）排列，.find 取
    // 第一条命中等价「多条命中取 seq 最小」。
    return this.assignments.find(
      (a) =>
        beforePhotoRefsOf(a).includes(ref) ||
        a.evidence?.photoRefs.includes(ref) === true ||
        a.rejections.some(
          (r) =>
            r.photoRefs.includes(ref) ||
            r.evidencePhotoRefs?.includes(ref) === true,
        ),
    );
  }

  async listAssignmentsForWorker(workerId: string): Promise<Assignment[]> {
    // 语义与 listAssignments 同口径、只按 workerId 过滤（#3299）：任何
    // 状态（含 withdrawn / No-show 行）都在；this.assignments 本就按
    // 写入顺序（即 PG 的 seq）排列。形状非法的 userId 不遍历（同
    // listInProgressAssignmentWindows 的守卫）。
    if (!isPlausibleUserId(workerId)) return [];
    return this.assignments
      .filter((a) => a.workerId === workerId)
      .map(copyAssignment);
  }

  async listAssignmentsForJobs(jobIds: readonly string[]): Promise<Assignment[]> {
    // 语义与 listAssignments 同口径、按 jobId 过滤（#3299）：任何状态
    //（含 abandonedAt 有值的放弃行与 No-show 行）都在；this.assignments
    // 本就按写入顺序（即 PG 的 seq）排列。空集合不遍历；形状非法的 id
    // 忽略、Set 顺带去重（同 plausibleIds 的口径）。
    const wanted = new Set(jobIds.filter(isPlausibleId));
    if (wanted.size === 0) return [];
    return this.assignments
      .filter((a) => wanted.has(a.jobId))
      .map(copyAssignment);
  }

  async listAssignmentsForWorkers(
    workerIds: readonly string[],
  ): Promise<Assignment[]> {
    // 语义与 listAssignments 同口径、按 workerId 过滤（#3544）：任何
    // 状态（含 withdrawn / No-show 行）都在；this.assignments 本就按
    // 写入顺序（即 PG 的 seq）排列。空集合不遍历；形状非法的 id
    //（同 listAssignmentsForWorker 的 isPlausibleUserId 守卫）忽略、
    // Set 顺带去重。
    const wanted = new Set(workerIds.filter(isPlausibleUserId));
    if (wanted.size === 0) return [];
    return this.assignments
      .filter((a) => wanted.has(a.workerId))
      .map(copyAssignment);
  }

  async listAssignmentsByStatusOrIds(
    statuses: readonly AssignmentStatus[],
    ids: readonly string[],
  ): Promise<Assignment[]> {
    // 窄查询（#3540）：id 命中的行不受状态限制（任何状态都返回），OR
    // 两侧同时命中的行只出现一次；this.assignments 本就按写入顺序（即
    // PG 的 seq）排列。两个集合都为空不遍历；形状非法的 id 忽略、Set
    // 顺带去重（同 listAssignmentsForJobs 的口径）。
    const wantedStatuses = new Set(statuses);
    const wantedIds = new Set(ids.filter(isPlausibleId));
    if (wantedStatuses.size === 0 && wantedIds.size === 0) return [];
    return this.assignments
      .filter((a) => wantedStatuses.has(a.status) || wantedIds.has(a.id))
      .map(copyAssignment);
  }

  async listAssignmentsAcceptedBeforeOrIds(
    acceptedBefore: Date | undefined,
    ids: readonly string[],
  ): Promise<Assignment[]> {
    // 窄查询（#3540）：id 命中的行不受 acceptedBefore 限制；时间一侧
    // 只收已验收（acceptedAt 有值）且不晚于 acceptedBefore 的行。两个
    // 条件都为空不遍历；形状非法的 id 忽略、Set 顺带去重。
    const wantedIds = new Set(ids.filter(isPlausibleId));
    if (acceptedBefore === undefined && wantedIds.size === 0) return [];
    return this.assignments
      .filter((a) => {
        if (wantedIds.has(a.id)) return true;
        return (
          acceptedBefore !== undefined &&
          a.acceptedAt !== undefined &&
          a.acceptedAt <= acceptedBefore
        );
      })
      .map(copyAssignment);
  }

  async listAssignmentsForBonusMonth(opts: {
    from: Date;
    to: Date;
    ids: readonly string[];
    jobIds: readonly string[];
  }): Promise<Assignment[]> {
    // 窄查询（#3545）：时间（acceptedAt / noShowAt / abandonedAt 任一落
    // 在 [from, to)，不判 status 保持超集）、id、jobId 三类条件 OR，同
    // 时命中只出现一次；数组本身即写入顺序（seq 升序）。形状非法的 id
    // 忽略、Set 顺带去重，为空时对应条件不生效。
    const wantedIds = new Set(opts.ids.filter(isPlausibleId));
    const wantedJobIds = new Set(opts.jobIds.filter(isPlausibleId));
    const inMonth = (at: Date | undefined): boolean =>
      at !== undefined && opts.from <= at && at < opts.to;
    return this.assignments
      .filter((a) => {
        if (wantedIds.has(a.id) || wantedJobIds.has(a.jobId)) return true;
        return (
          inMonth(a.acceptedAt) || inMonth(a.noShowAt) || inMonth(a.abandonedAt)
        );
      })
      .map(copyAssignment);
  }

  async listOperatorJobsPage(opts: {
    filter: OperatorJobsFilter;
    limit: number;
    offset: number;
  }): Promise<{ jobs: Job[]; assignments: Assignment[]; total: number }> {
    assertOperatorJobsPageQuery(opts);
    // 语义与 app/operator/job-rows.ts 的 operatorJobRows 一致（STR-015）：
    // inProgress 的「当前 Assignment」用 currentAssignmentForJob——Job 是
    // grabbed 时与 currentAssignmentForRow 同口径（后者只多排 Job 已回
    // open 的 No-show 行，这里过滤条件本就要求 grabbed）。
    const matched = [...this.jobs.values()].filter((job) => {
      if (opts.filter === "open") {
        return job.status === "open";
      }
      if (opts.filter === "inProgress") {
        if (job.status !== "grabbed") {
          return false;
        }
        const current = currentAssignmentForJob(this.assignments, job.id);
        return current !== undefined && IN_PROGRESS_STATUSES.includes(current.status);
      }
      return true;
    });
    // publishedAt 倒序、id 升序（同秒稳定）；与 PG 的 order by 一致。
    matched.sort(
      (a, b) =>
        b.publishedAt.getTime() - a.publishedAt.getTime() ||
        (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
    );
    const jobs = matched
      .slice(opts.offset, opts.offset + opts.limit)
      .map(copyJob);
    // 本页 Job 的全部 Assignment 行（含 abandoned），按写入顺序（即 seq）。
    const pageIds = new Set(jobs.map((job) => job.id));
    const assignments = this.assignments
      .filter((assignment) => pageIds.has(assignment.jobId))
      .map(copyAssignment);
    return { jobs, assignments, total: matched.length };
  }

  async listAutoGrabsSince(
    since: Date,
  ): Promise<Array<{ workerId: string; autoGrabbedAt: Date }>> {
    // 只数有 autoGrabbedAt 的行，边界当刻算在内（>=）；排序与 PG 一致
    //（autoGrabbedAt 升序），单次遍历，不随数据量分次查。
    const grabs: Array<{ workerId: string; autoGrabbedAt: Date }> = [];
    for (const assignment of this.assignments) {
      if (
        assignment.autoGrabbedAt !== undefined &&
        assignment.autoGrabbedAt.getTime() >= since.getTime()
      ) {
        grabs.push({
          workerId: assignment.workerId,
          autoGrabbedAt: new Date(assignment.autoGrabbedAt),
        });
      }
    }
    return grabs.sort(
      (a, b) => a.autoGrabbedAt.getTime() - b.autoGrabbedAt.getTime(),
    );
  }

  async listInProgressAssignmentWindows(
    workerId: string,
  ): Promise<
    Array<{
      assignmentId: string;
      jobId: string;
      title: string;
      timeWindow: TimeWindow;
    }>
  > {
    // 单次遍历（#1101：不随数据量分次查）；this.assignments 本就按写入
    // 顺序（即 PG 的 seq）排列，与 PG 的 orderBy(seq) 一致。timeWindow
    // 深拷贝（同 listAutoGrabsSince 的 Date 拷贝），不把内部态漏出去。
    const windows: Array<{
      assignmentId: string;
      jobId: string;
      title: string;
      timeWindow: TimeWindow;
    }> = [];
    for (const assignment of this.assignments) {
      if (
        assignment.workerId !== workerId ||
        !IN_PROGRESS_STATUSES.includes(assignment.status)
      ) {
        continue;
      }
      const job = this.jobs.get(assignment.jobId);
      if (job === undefined) continue;
      windows.push({
        assignmentId: assignment.id,
        jobId: assignment.jobId,
        title: job.title,
        timeWindow: {
          start: new Date(job.timeWindow.start),
          end: new Date(job.timeWindow.end),
        },
      });
    }
    return windows;
  }

  async listAbandonedWorkers(
    jobIds: readonly string[],
  ): Promise<Array<{ jobId: string; workerId: string }>> {
    // 单次遍历，不随数据量分次查；只认 abandonedAt，不认 status
    // （免责退出与 Grab 后取消也是 withdrawn 但不算放弃）。
    const ids = new Set(jobIds);
    const abandoned: Array<{ jobId: string; workerId: string }> = [];
    for (const assignment of this.assignments) {
      if (assignment.abandonedAt !== undefined && ids.has(assignment.jobId)) {
        abandoned.push({
          jobId: assignment.jobId,
          workerId: assignment.workerId,
        });
      }
    }
    return abandoned;
  }

  async listOverdueGrabbedAssignments(
    now: Date,
  ): Promise<Array<{ assignment: Assignment; job: Job }>> {
    // 单次遍历（#1101），口径同 PG 与端口注释；数组是插入顺序，与 seq 同序。
    const overdue: Array<{ assignment: Assignment; job: Job }> = [];
    for (const assignment of this.assignments) {
      if (
        assignment.status !== "grabbed" ||
        assignment.noShowAt !== undefined ||
        assignment.abandonedAt !== undefined
      ) {
        continue;
      }
      const job = this.jobs.get(assignment.jobId);
      if (
        job === undefined ||
        job.status !== "grabbed" ||
        job.timeWindow.start.getTime() > now.getTime()
      ) {
        continue;
      }
      overdue.push({ assignment: copyAssignment(assignment), job: copyJob(job) });
    }
    return overdue;
  }

  async listUnresolvedNoShows(): Promise<
    Array<{ assignment: Assignment; job: Job }>
  > {
    // 单次遍历（#1101）：倒着走，先记下每个 Job 已见过的最新一行，
    // 同一 Job 上有更新行的旧 No-show 不选（同 PG 的 NOT EXISTS）。
    const seenJobs = new Set<string>();
    const unresolved: Array<{ assignment: Assignment; job: Job }> = [];
    for (let index = this.assignments.length - 1; index >= 0; index -= 1) {
      const assignment = this.assignments[index];
      const hasNewer = seenJobs.has(assignment.jobId);
      seenJobs.add(assignment.jobId);
      if (
        hasNewer ||
        assignment.noShowAt === undefined ||
        assignment.abandonedAt !== undefined
      ) {
        continue;
      }
      const job = this.jobs.get(assignment.jobId);
      if (job === undefined || job.status !== "grabbed") {
        continue;
      }
      unresolved.push({ assignment: copyAssignment(assignment), job: copyJob(job) });
    }
    return unresolved.reverse();
  }

  async listLatestJobsForWorkers(
    ownerId: string,
    workerIds: readonly string[],
    orgIds: readonly string[] = [],
  ): Promise<Map<string, LatestJobForWorker>> {
    // 单次遍历（#1101：查库次数不随数据量分次查）。只认 abandonedAt
    // 无值、且归属这位 owner 的 Assignment（口径同端口注释）：个人 Job
    //（requesterId 是这位 owner），或本人发布的 Organization Job
    //（#2263：requesterId 在调用方传入的 orgIds 里、publishedBy 是这位
    // owner）。没有 Job 的 Worker 不放键。数组是插入顺序，与 PG 的 seq
    // 同序，Grab 时刻相同时按下标大的（后 Grab 的）打平，两个实现一致。
    const ids = new Set(workerIds);
    const orgSet = new Set(orgIds);
    const latest = new Map<string, LatestJobForWorker>();
    for (let index = 0; index < this.assignments.length; index += 1) {
      const assignment = this.assignments[index];
      if (
        assignment.abandonedAt !== undefined ||
        !ids.has(assignment.workerId)
      ) {
        continue;
      }
      const job = this.jobs.get(assignment.jobId);
      if (job === undefined) {
        continue;
      }
      if (!belongsToOwner(assignment, job, ownerId, orgSet)) {
        continue;
      }
      const current = latest.get(assignment.workerId);
      if (
        current !== undefined &&
        current.grabbedAt.getTime() > assignment.grabbedAt.getTime()
      ) {
        continue;
      }
      latest.set(assignment.workerId, {
        jobId: assignment.jobId,
        title: job.title,
        grabbedAt: new Date(assignment.grabbedAt),
        requesterId: assignment.requesterId,
      });
    }
    return latest;
  }

  async listLatestJobsForWorkersByOwner(
    ownerId: string,
    workerIds: readonly string[],
    orgIds: readonly string[] = [],
  ): Promise<Map<string, Map<string, LatestJobForWorker>>> {
    // 遍历、筛选与打平同 listLatestJobsForWorkers（单次遍历，#1101：查库
    // 次数不随数据量分次查），只是键从 workerId 变成 (workerId,
    // requesterId)：同一位 Worker 的个人单不挤掉企业那一方（#3896）。
    // 某个所属方下没有 Job 时不放内层的键；没有 Job 的 Worker 不放外层
    // 的键。
    const ids = new Set(workerIds);
    const orgSet = new Set(orgIds);
    const latest = new Map<string, Map<string, LatestJobForWorker>>();
    for (let index = 0; index < this.assignments.length; index += 1) {
      const assignment = this.assignments[index];
      if (
        assignment.abandonedAt !== undefined ||
        !ids.has(assignment.workerId)
      ) {
        continue;
      }
      const job = this.jobs.get(assignment.jobId);
      if (job === undefined || !belongsToOwner(assignment, job, ownerId, orgSet)) {
        continue;
      }
      let byOwner = latest.get(assignment.workerId);
      if (byOwner === undefined) {
        byOwner = new Map();
        latest.set(assignment.workerId, byOwner);
      }
      const current = byOwner.get(assignment.requesterId);
      if (
        current !== undefined &&
        current.grabbedAt.getTime() > assignment.grabbedAt.getTime()
      ) {
        continue;
      }
      byOwner.set(assignment.requesterId, {
        jobId: assignment.jobId,
        title: job.title,
        grabbedAt: new Date(assignment.grabbedAt),
        requesterId: assignment.requesterId,
      });
    }
    return latest;
  }

  async clearAssignmentLocations(
    ids: readonly string[],
    bands?: ReadonlyMap<string, { checkIn?: DistanceBand; evidence?: DistanceBand }>,
  ): Promise<number> {
    // 同步段内完成去键（同 claimJob 的约定，避免与 transition 交错）。
    // 用 delete 而不是赋 undefined：约定是「未提供时无此键」，
    // copyAssignment 和契约的 toEqual 都依赖这一点。
    let cleared = 0;
    for (const id of ids) {
      const assignment = this.assignments.find((a) => a.id === id);
      if (assignment === undefined) {
        continue;
      }
      const hadLocations =
        assignment.checkInLocation !== undefined ||
        assignment.evidence?.location !== undefined;
      // 距离档（#3325 第 7 项，1/4）：与 PG 同口径——只写这次确实
      // 清掉定位的行；某相没给值就不赋（不写 undefined，保持「无
      // 此键」），本来就无定位的行连距离档也不写。
      const band = bands?.get(id);
      if (hadLocations && band !== undefined) {
        if (band.checkIn !== undefined) {
          assignment.checkInDistanceBand = band.checkIn;
        }
        if (band.evidence !== undefined) {
          assignment.evidenceDistanceBand = band.evidence;
        }
      }
      delete assignment.checkInLocation;
      if (assignment.evidence !== undefined) {
        delete assignment.evidence.location;
      }
      if (hadLocations) {
        cleared += 1;
      }
    }
    return cleared;
  }

  async saveRating(rating: NewRating): Promise<Rating> {
    // assignmentId 必须指向已存在的 Assignment，与 PG 的外键
    // ratings_assignment_id_assignments_id_fk 行为一致（#975）。
    if (!this.assignments.some((a) => a.id === rating.assignmentId)) {
      throw new Error(
        `saveRating: assignment ${rating.assignmentId} not found`,
      );
    }
    // 重复判断与写入都在同步段（同 claimJob 的约定）：同一方并发提交
    // 两次时，第二次才看得到第一次的评分（#480）。
    const duplicate = this.ratings.some(
      (existing) =>
        existing.assignmentId === rating.assignmentId &&
        existing.raterSide === rating.raterSide,
    );
    if (duplicate) {
      throw new RatingAlreadyExistsError();
    }
    const stored: Rating = { ...rating, id: crypto.randomUUID() };
    this.ratings.push(stored);
    return { ...stored };
  }

  async ratingSummaryFor(rateeId: string): Promise<{
    average: number | null;
    count: number;
  }> {
    return ratingSummaryOf(this.ratings, rateeId);
  }

  // 批量版（#3357）：与 ratingSummaryFor 共用 ratingSummaryOf 的计算，
  // 不回头调 this.ratingSummaryFor——路由测试按仓库方法计数断言批量
  // 没有退化成逐个查（同 tierStatsFor 的做法）。
  async ratingSummariesFor(
    rateeIds: readonly string[],
  ): Promise<Map<string, { average: number | null; count: number }>> {
    const out = new Map<string, { average: number | null; count: number }>();
    for (const rateeId of rateeIds) {
      out.set(rateeId, ratingSummaryOf(this.ratings, rateeId));
    }
    return out;
  }

  async getRating(
    assignmentId: string,
    raterSide: RatingSide,
  ): Promise<Rating | undefined> {
    // 形状守卫（口径同 PG 的 get*）：非法 id / side 按「无评分」返回。
    if (!isPlausibleId(assignmentId) || !isRatingSide(raterSide)) {
      return undefined;
    }
    // 去重条件与 saveRating 一致：同一 (assignmentId, raterSide) 至多一条
    const found = this.ratings.find(
      (rating) =>
        rating.assignmentId === assignmentId &&
        rating.raterSide === raterSide,
    );
    return found === undefined ? undefined : { ...found };
  }

  async listTierRules(): Promise<TierRule[]> {
    return this.tierRules.map((rule) => ({ ...rule }));
  }

  async saveTierRules(rules: TierRule[]): Promise<void> {
    // 先校验再整体替换：非法输入抛错时不碰现有规则（同 PG 的事务语义）。
    this.tierRules = validateTierRules(rules).map((rule) => ({ ...rule }));
  }

  async workerTierStats(workerId: string): Promise<WorkerTierStats> {
    return tierStatsOf(this.assignments, this.ratings, workerId);
  }

  /**
   * 一批 Worker 的 Tier 统计（listWorkerTierInputs 用，#1611）：
   * Assignment 与评分是本类的 private 状态，子类 InMemoryWorkerProfileStore
   * 经这里取，口径与 workerTierStats 同一处定义（tierStatsOf）。不调
   * workerTierStats 本身：调用方靠 vi.spyOn(repo, "workerTierStats") 断言
   * 批量读取没有退化成逐人查。
   */
  protected tierStatsFor(
    userIds: readonly string[],
  ): Array<{ userId: string; stats: WorkerTierStats }> {
    return userIds.map((userId) => ({
      userId,
      stats: tierStatsOf(this.assignments, this.ratings, userId),
    }));
  }
}

/**
 * 一个 ratee 的评分聚合（ratingSummaryFor 与批量版 ratingSummariesFor
 * 共用）：无评分时 average 为 null、计数为 0，口径与 PG 实现一致。
 */
function ratingSummaryOf(
  ratings: readonly Rating[],
  rateeId: string,
): { average: number | null; count: number } {
  const scores = ratings
    .filter((rating) => rating.rateeId === rateeId)
    .map((rating) => rating.score);
  if (scores.length === 0) {
    return { average: null, count: 0 };
  }
  const sum = scores.reduce((total, score) => total + score, 0);
  return { average: sum / scores.length, count: scores.length };
}

/**
 * 一个 Worker 的 Tier 统计（workerTierStats 与批量版共用）：只数 status
 * 为 accepted 的 Assignment；平均分与条数只算 raterSide = "requester" 的
 * 评分。
 */
function tierStatsOf(
  assignments: readonly Assignment[],
  ratings: readonly Rating[],
  workerId: string,
): WorkerTierStats {
  const completedJobs = assignments.filter(
    (assignment) =>
      assignment.workerId === workerId && assignment.status === "accepted",
  ).length;
  // #977：Tier 统计只算 Requester 给 Worker 的分（raterSide =
  // "requester"），不复用 ratingSummaryFor（那边不分 side）。无评分时
  // average 为 null、计数为 0，口径同 ratingSummaryFor。
  const scores = ratings
    .filter(
      (rating) =>
        rating.rateeId === workerId && rating.raterSide === "requester",
    )
    .map((rating) => rating.score);
  if (scores.length === 0) {
    return { completedJobs, averageRating: null, ratingCount: 0 };
  }
  const sum = scores.reduce((total, score) => total + score, 0);
  return {
    completedJobs,
    averageRating: sum / scores.length,
    ratingCount: scores.length,
  };
}
