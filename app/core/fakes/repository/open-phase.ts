// 内存 Repository 的开放阶段部分（#735）。

import {
  DEFAULT_AUTO_GRAB_CONFIG,
  DEFAULT_OPEN_PHASE_CONFIG,
  type AutoGrabConfig,
  type JobOpenPhase,
  type OpenPhaseConfig,
  type OpenPhaseRepository,
  type RequesterMark,
  type RequesterMarkKind,
} from "../../ports/open-phase";
import type { Job, OpenJobCandidate } from "../../ports/job";
import { isPlausibleUserId } from "../../ids";
import { InMemoryOtpStore } from "./otp";
import { copyJob } from "./job";

/** 存取都复制 Date，调用方改手里的 Date 不动存储（写法同 copyOtpChallenge）。 */
function copyJobOpenPhase(phase: JobOpenPhase): JobOpenPhase {
  const copy: JobOpenPhase = {
    favoriteUntil: new Date(phase.favoriteUntil),
    priorityUntil: new Date(phase.priorityUntil),
  };
  // startsAt 可选：有就复制成新 Date，没有时不放键（同 PG 的 NULL 语义，
  // 读出不带这个键）。
  if (phase.startsAt !== undefined) copy.startsAt = new Date(phase.startsAt);
  // pushed_at 同理（#3151）。
  if (phase.favoritePushedAt !== undefined) {
    copy.favoritePushedAt = new Date(phase.favoritePushedAt);
  }
  if (phase.priorityPushedAt !== undefined) {
    copy.priorityPushedAt = new Date(phase.priorityPushedAt);
  }
  return copy;
}

/** 同上：RequesterMark 的 Date 也复制。 */
function copyRequesterMark(mark: RequesterMark): RequesterMark {
  return { ...mark, createdAt: new Date(mark.createdAt) };
}

/**
 * Requester 标记的 Map 键：两个 id 用 NUL（^@）连接——NUL 不会出现在
 * plausible id 里，拼接不会撞键（`|` 之类可见字符做分隔就不保证）。
 */
function markKey(ownerId: string, workerId: string): string {
  return `${ownerId}\u0000${workerId}`;
}

/** 开放阶段层（#735）。 */
export class InMemoryOpenPhaseStore
  extends InMemoryOtpStore
  implements OpenPhaseRepository
{
  /**
   * 开放阶段配置（#735）：与 tier_rules 一样是配置数据，构造时装入默认
   * 副本（与迁移写入的 PG 状态一致），reset 不清；saveOpenPhaseConfig
   * 覆盖。
   */
  private openPhaseConfig: OpenPhaseConfig = { ...DEFAULT_OPEN_PHASE_CONFIG };
  /**
   * 自动抢单配置（#1894）：与开放阶段配置一样是配置数据，构造时装入
   * 默认副本（与迁移写入的 PG 状态一致），reset 不清；saveAutoGrabConfig
   * 覆盖。
   */
  private autoGrabConfig: AutoGrabConfig = { ...DEFAULT_AUTO_GRAB_CONFIG };
  /** Job 的开放阶段截止时间：键是 jobId，每张 Job 至多一条。 */
  private readonly jobOpenPhases = new Map<string, JobOpenPhase>();
  /**
   * Requester 标记：键见 markKey。值完整存 RequesterMark（键冗余
   * ownerId 无妨）。
   */
  private readonly requesterMarks = new Map<string, RequesterMark>();

  async getOpenPhaseConfig(): Promise<OpenPhaseConfig> {
    return { ...this.openPhaseConfig };
  }

  async saveOpenPhaseConfig(config: OpenPhaseConfig): Promise<void> {
    this.openPhaseConfig = { ...config };
  }

  async getAutoGrabConfig(): Promise<AutoGrabConfig> {
    return { ...this.autoGrabConfig };
  }

  async saveAutoGrabConfig(config: AutoGrabConfig): Promise<void> {
    this.autoGrabConfig = { ...config };
  }

  async saveJobOpenPhase(jobId: string, phase: JobOpenPhase): Promise<void> {
    this.jobOpenPhases.set(jobId, copyJobOpenPhase(phase));
  }

  async getJobOpenPhase(jobId: string): Promise<JobOpenPhase | undefined> {
    const stored = this.jobOpenPhases.get(jobId);
    return stored === undefined ? undefined : copyJobOpenPhase(stored);
  }

  async listJobOpenPhases(
    jobIds: readonly string[],
  ): Promise<Map<string, JobOpenPhase>> {
    // 一次批量读（#2077）：没存过的 jobId 跳过，值是副本
    // （同 getJobOpenPhase），调用方改手里的 Date 不动存储。
    const phases = new Map<string, JobOpenPhase>();
    for (const jobId of jobIds) {
      const stored = this.jobOpenPhases.get(jobId);
      if (stored !== undefined) phases.set(jobId, copyJobOpenPhase(stored));
    }
    return phases;
  }

  /**
   * browseOpenJobs 的内存版（#3360，#3299）。放在开放阶段层而不是
   * job.ts：候选与本页完整行要读 jobs，仍生效阶段要读 jobOpenPhases，
   * 而 JobStore 在继承链上是这个类的祖先，拿不到子类的阶段数据；
   * 子类读祖先的 jobs 才顺（写法同 assignment.ts 的 this.jobs）。
   * 内存里没有事务，过滤天然是同一份状态；仍生效阶段与
   * listActiveOpenJobPhases 共用 activeOpenJobPhases。
   */
  async browseOpenJobs<R>(
    categoryIds: readonly string[],
    now: Date,
    pick: (input: {
      candidates: OpenJobCandidate[];
      activePhases: ReadonlyMap<string, JobOpenPhase>;
    }) => { pageIds: readonly string[]; result: R },
  ): Promise<{ result: R; pageJobs: Job[] }> {
    // categoryIds 为空时一张候选都不会有：不读任何聚合，直接同步走
    // pick（口径同 PG 的不查库，#3360）。
    if (categoryIds.length === 0) {
      const { result } = pick({ candidates: [], activePhases: new Map() });
      return { result, pageJobs: [] };
    }
    const wanted = new Set(categoryIds);
    // Map 保留插入顺序，顺序自然与 seq 一致（对齐 PG 按 seq 排）。
    // 候选只放窄列：可选字段缺键时不写键（同 jobFromRow 的 NULL 口径），
    // timeWindow / 数组都是副本，改返回值不动存储。
    const candidates: OpenJobCandidate[] = [];
    for (const job of this.jobs.values()) {
      const categoryId = job.category?.categoryId;
      if (
        job.status !== "open" ||
        categoryId === undefined ||
        !wanted.has(categoryId)
      ) {
        continue;
      }
      const candidate: OpenJobCandidate = {
        id: job.id,
        requesterId: job.requesterId,
        timeWindow: {
          start: new Date(job.timeWindow.start),
          end: new Date(job.timeWindow.end),
        },
      };
      if (job.addressSuburb !== undefined) {
        candidate.addressSuburb = job.addressSuburb;
      }
      if (job.addressCity !== undefined) {
        candidate.addressCity = job.addressCity;
      }
      if (job.dropoffSuburb !== undefined) {
        candidate.dropoffSuburb = job.dropoffSuburb;
      }
      if (job.dropoffCity !== undefined) {
        candidate.dropoffCity = job.dropoffCity;
      }
      if (job.category !== undefined) {
        candidate.category = { categoryId: job.category.categoryId };
      }
      if (job.requiredEquipment !== undefined) {
        candidate.requiredEquipment = [...job.requiredEquipment];
      }
      if (job.requiredCredentials !== undefined) {
        candidate.requiredCredentials = [...job.requiredCredentials];
      }
      candidates.push(candidate);
    }
    const activePhases = this.activeOpenJobPhases(now);
    const { pageIds, result } = pick({ candidates, activePhases });
    // 完整行按 pick 给的顺序取回；快照后消失的 id 跳过（同 PG 的
    // byId.get(id) ?? []，fake 里不会发生）。
    const pageJobs = pageIds.flatMap((id) => {
      const job = this.jobs.get(id);
      return job === undefined ? [] : [copyJob(job)];
    });
    return { result, pageJobs };
  }

  async listActiveOpenJobPhases(
    now: Date,
  ): Promise<Map<string, JobOpenPhase>> {
    return this.activeOpenJobPhases(now);
  }

  /** listActiveOpenJobPhases 的同步本体，browseOpenJobs 复用（#3360）。 */
  private activeOpenJobPhases(now: Date): Map<string, JobOpenPhase> {
    // 只留仍生效的（#3299）：Job 不是 open（含记录已不在 jobs 里）或
    // 专属期与 Priority Window 都已过的阶段不进结果——判定上等价于
    // 没有阶段记录（openPhaseAccess 对 undefined 判 open）。含端点口径
    // 与 openPhaseAccess 一致：now === favoriteUntil 仍算在阶段中，
    // now === priorityUntil 不算。值是副本（同 listJobOpenPhases）。
    const phases = new Map<string, JobOpenPhase>();
    for (const [jobId, stored] of this.jobOpenPhases) {
      if (this.jobs.get(jobId)?.status !== "open") continue;
      if (now < stored.favoriteUntil || now < stored.priorityUntil) {
        phases.set(jobId, copyJobOpenPhase(stored));
      }
    }
    return phases;
  }

  async markJobOpenPhasePushed(
    jobId: string,
    boundaries: { favoriteUntil?: Date; priorityUntil?: Date },
    pushedAt: Date,
  ): Promise<void> {
    // 与 PG 同口径（#3151）：只有库里的边界值等于传入值时才写对应列，
    // 加价重开覆盖出新边界后并发标记不会误标；没给或对不上的列不动。
    const stored = this.jobOpenPhases.get(jobId);
    if (stored === undefined) return;
    if (
      boundaries.favoriteUntil !== undefined &&
      stored.favoriteUntil.getTime() === boundaries.favoriteUntil.getTime()
    ) {
      stored.favoritePushedAt = new Date(pushedAt);
    }
    if (
      boundaries.priorityUntil !== undefined &&
      stored.priorityUntil.getTime() === boundaries.priorityUntil.getTime()
    ) {
      stored.priorityPushedAt = new Date(pushedAt);
    }
  }

  async setRequesterMark(
    ownerId: string,
    workerId: string,
    kind: RequesterMarkKind,
    markedBy?: string | null,
  ): Promise<void> {
    // createdAt 是本轮标记的设置时刻（仓库定，调用方不传；同 PG 的
    // onConflictDoUpdate 一起覆盖，重设标记会刷新它）。整条 set 替换：
    // 不传 markedBy 的覆盖写会清掉旧标记人（markedBy ?? null）。
    this.requesterMarks.set(markKey(ownerId, workerId), {
      ownerId,
      workerId,
      kind,
      createdAt: new Date(),
      markedBy: markedBy ?? null,
    });
  }

  async getRequesterMark(
    ownerId: string,
    workerId: string,
  ): Promise<RequesterMarkKind | undefined> {
    return this.requesterMarks.get(markKey(ownerId, workerId))?.kind;
  }

  async getRequesterMarkDetail(
    ownerId: string,
    workerId: string,
  ): Promise<RequesterMark | undefined> {
    const mark = this.requesterMarks.get(markKey(ownerId, workerId));
    return mark ? copyRequesterMark(mark) : undefined;
  }

  async listRequesterMarksForWorker(
    workerId: string,
  ): Promise<Map<string, RequesterMarkKind>> {
    // 形状不合法的 id 不查、返回空 Map（端口契约，同 PG 守卫）。
    if (!isPlausibleUserId(workerId)) return new Map();
    const marks = new Map<string, RequesterMarkKind>();
    for (const mark of this.requesterMarks.values()) {
      if (mark.workerId === workerId) marks.set(mark.ownerId, mark.kind);
    }
    return marks;
  }

  async listRequesterMarks(ownerId: string): Promise<RequesterMark[]> {
    // 与 PG 的 ORDER BY worker_id 一致：按 workerId 升序（端口契约）。
    // 不用 localeCompare：PG 的排序是字节序，localeCompare 会带本地化
    // 规则，两边可能不一致。
    return [...this.requesterMarks.values()]
      .filter((mark) => mark.ownerId === ownerId)
      .sort((a, b) => (a.workerId < b.workerId ? -1 : 1))
      .map(copyRequesterMark);
  }

  async removeRequesterMark(ownerId: string, workerId: string): Promise<void> {
    this.requesterMarks.delete(markKey(ownerId, workerId));
  }
}
