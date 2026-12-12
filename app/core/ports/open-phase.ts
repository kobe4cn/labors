// 开放阶段的配置、Job 阶段截止时间与 Requester 对 Worker 的标记
// （#735 从 ports.ts 的新文件，GLOSSARY「Favorite」「Priority Window」）。

/**
 * 开放阶段时长配置（#735）：Favorite 专属期与 Priority Window 的分钟数。
 * Operator 之后可在配置页改（后续子票）；本票只做存储。
 */
export interface OpenPhaseConfig {
  /** Favorite 专属期（分钟）：发布后先只对该 Requester 的 Favorite 开放。 */
  favoriteMinutes: number;
  /** Priority Window（分钟）：之后高 Tier Worker 优先的时段。 */
  priorityMinutes: number;
}

/** 一张 Job 的开放阶段截止时间（#735）：发布时按配置算出并存下。 */
export interface JobOpenPhase {
  /** Favorite 专属期截止：发布时刻起算，按 computeOpenPhases 算（含压缩与跳过）。 */
  favoriteUntil: Date;
  /** Priority Window 截止：顺接 favoriteUntil（GLOSSARY：接在专属期之后），按 computeOpenPhases 算。 */
  priorityUntil: Date;
}

/** Requester 标记的种类（#735，GLOSSARY「Favorite」「Block」）。 */
export type RequesterMarkKind = "favorite" | "block";

/**
 * 一条 Requester 标记（#735）：同一 (ownerId, workerId) 至多一条，
 * 后写覆盖（含 kind 改变）。ownerId 与 jobs.requesterId 同口径
 * （ADR 0007：可能是 userId 也可能是 orgId）。
 */
export interface RequesterMark {
  ownerId: string;
  workerId: string;
  kind: RequesterMarkKind;
  /** 本轮标记的设置时刻（仓库写库时取，重复设置会更新）。 */
  createdAt: Date;
}

/**
 * 默认配置（#735）：迁移写入 open_phase_config（drizzle/0036），内存
 * fake 构造时装入同一份常量（同 DEFAULT_TIER_RULES 的约定）。改这里的
 * 数值要连迁移一起改。
 */
export const DEFAULT_OPEN_PHASE_CONFIG: OpenPhaseConfig = {
  favoriteMinutes: 30,
  priorityMinutes: 10,
};

/** 开放阶段的持久化（#735：只做存储，业务接线在后续子票）。 */
export interface OpenPhaseRepository {
  /**
   * 当前配置：单行表由迁移写入默认值，空表时回落 DEFAULT_OPEN_PHASE_CONFIG。
   * 每次读库，不在进程里缓存（多实例约束）。
   */
  getOpenPhaseConfig(): Promise<OpenPhaseConfig>;
  saveOpenPhaseConfig(config: OpenPhaseConfig): Promise<void>;
  /** 按 jobId 覆盖保存（每张 Job 至多一条）。 */
  saveJobOpenPhase(jobId: string, phase: JobOpenPhase): Promise<void>;
  /** 该 Job 的开放阶段截止时间；没存过返回 undefined。 */
  getJobOpenPhase(jobId: string): Promise<JobOpenPhase | undefined>;
  /** 同一 (ownerId, workerId) 只留一条：后写覆盖（含 kind 改变）。 */
  setRequesterMark(
    ownerId: string,
    workerId: string,
    kind: RequesterMarkKind,
  ): Promise<void>;
  /** 当前标记的 kind；没标记过返回 undefined。 */
  getRequesterMark(
    ownerId: string,
    workerId: string,
  ): Promise<RequesterMarkKind | undefined>;
  /** ownerId 名下的全部标记。顺序不做保证，调用方别依赖。 */
  listRequesterMarks(ownerId: string): Promise<RequesterMark[]>;
  /** 删掉一条标记（没有标记时是 no-op）。 */
  removeRequesterMark(ownerId: string, workerId: string): Promise<void>;
}
