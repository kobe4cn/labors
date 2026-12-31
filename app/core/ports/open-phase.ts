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
  /**
   * Job 转 open 的时刻（#2063）；没有时读取方退回 `job.publishedAt`。
   * 可选：发布路径没写它的调用方（旧行为）读出来是 undefined，不是 null。
   */
  startsAt?: Date;
  /**
   * Favorite 专属期边界推完的时刻（#3151）：openPhasePushRule 的每轮
   * 额度截断一批时留空，推完才写；额度截断的边界下一轮按它续推。没有
   * （NULL / 键不存在）= 还没推完。
   */
  favoritePushedAt?: Date;
  /** Priority Window 边界推完的时刻（#3151），语义同 favoritePushedAt。 */
  priorityPushedAt?: Date;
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
  /** 标记人（#3707）：以企业名义标记时是操作者 userId；不带标记人的写入与已有行是 null。 */
  markedBy: string | null;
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

/**
 * 自动抢单的平台参数（#1894，ADR 0014）：Operator 之后可在配置页改
 * （#1896）；本票只做存储。minReliability 与 RELIABILITY_CONFIG.
 * minScoreToGrab（app/core/reliability.ts）同口径——还能手动 Grab 的
 * Worker 就够得上自动抢单门槛。
 */
export interface AutoGrabConfig {
  /** 每个开放阶段留给手动 Grab 的时长（分钟）。 */
  manualGrabMinutes: number;
  /** 每天自动抢单的平台上限（单数）。 */
  dailyCap: number;
  /** 两单之间的平台最低间隔（分钟）。 */
  minIntervalMinutes: number;
  /** 启用自动抢单的 Reliability 门槛（0–100）。 */
  minReliability: number;
}

/**
 * 默认配置（#1894）：迁移写入 auto_grab_config（drizzle/0071），内存
 * fake 构造时装入同一份常量（同 DEFAULT_OPEN_PHASE_CONFIG 的约定）。
 * 改这里的数值要连迁移一起改。门槛取 60：与 RELIABILITY_CONFIG.
 * minScoreToGrab 一致。
 */
export const DEFAULT_AUTO_GRAB_CONFIG: AutoGrabConfig = {
  manualGrabMinutes: 2,
  dailyCap: 3,
  minIntervalMinutes: 60,
  minReliability: 60,
};

/** 开放阶段的持久化（#735：只做存储，业务接线在后续子票）。 */
export interface OpenPhaseRepository {
  /**
   * 当前配置：单行表由迁移写入默认值，空表时回落 DEFAULT_OPEN_PHASE_CONFIG。
   * 每次读库，不在进程里缓存（多实例约束）。
   */
  getOpenPhaseConfig(): Promise<OpenPhaseConfig>;
  saveOpenPhaseConfig(config: OpenPhaseConfig): Promise<void>;
  /**
   * 自动抢单配置（#1894）：单行表由迁移写入默认值，空表时回落
   * DEFAULT_AUTO_GRAB_CONFIG。每次读库，不在进程里缓存（多实例约束）。
   */
  getAutoGrabConfig(): Promise<AutoGrabConfig>;
  saveAutoGrabConfig(config: AutoGrabConfig): Promise<void>;
  /** 按 jobId 覆盖保存（每张 Job 至多一条）。 */
  saveJobOpenPhase(jobId: string, phase: JobOpenPhase): Promise<void>;
  /** 该 Job 的开放阶段截止时间；没存过返回 undefined。 */
  getJobOpenPhase(jobId: string): Promise<JobOpenPhase | undefined>;
  /**
   * 一次查出多张 Job 的开放阶段（#2077，#1101：查库次数是常数，不随
   * open Job 数增长）：返回 jobId → 阶段的 Map，没存过的 Job 不在
   * Map 里；jobIds 为空时返回空 Map、不发查询。值是副本，改手里
   * 的 Date 不影响已存数据。
   */
  listJobOpenPhases(jobIds: readonly string[]): Promise<Map<string, JobOpenPhase>>;
  /**
   * 仍生效的开放阶段（#3299）：只含 status='open' 且 now < favoriteUntil
   * 或 now < priorityUntil 的 Job；jobId → 阶段（副本）。一条查询，行数
   * 只随「正在阶段中」的单数增长。已过两个 until 的阶段（判定上等价于
   * 没有记录）与非 open 的 Job 不返回。
   */
  listActiveOpenJobPhases(now: Date): Promise<Map<string, JobOpenPhase>>;
  /**
   * 把「边界推完了」写进对应列（#3151）：openPhasePushRule 一批推完后
   * 调，boundaries 里给出要标记的边界值。只有库里的边界值等于传入值时
   * 才写对应列、写 pushedAt——加价重开（saveJobOpenPhase 覆盖出新边界）
   * 与并发标记赛跑时，不把新边界误标成已推。按毫秒比较边界值，库里多
   * 出的微秒忽略（#3690）。没给或对不上的列不动；
   * Job 没有阶段记录时整条 no-op。
   */
  markJobOpenPhasePushed(
    jobId: string,
    boundaries: { favoriteUntil?: Date; priorityUntil?: Date },
    pushedAt: Date,
  ): Promise<void>;
  /** 同一 (ownerId, workerId) 只留一条：后写覆盖（含 kind 与 markedBy 一起覆盖，#3707）。 */
  setRequesterMark(
    ownerId: string,
    workerId: string,
    kind: RequesterMarkKind,
    markedBy?: string | null,
  ): Promise<void>;
  /** 当前标记的 kind；没标记过返回 undefined。 */
  getRequesterMark(
    ownerId: string,
    workerId: string,
  ): Promise<RequesterMarkKind | undefined>;
  /** 单条标记全量（#3707）：含 markedBy；没标记过返回 undefined。 */
  getRequesterMarkDetail(
    ownerId: string,
    workerId: string,
  ): Promise<RequesterMark | undefined>;
  /** 该 Worker 被各 owner 标的全部标记（#3299）：ownerId → kind，一条查询；没有标记的 owner 不在 Map 里。workerId 形状不合法返回空 Map。 */
  listRequesterMarksForWorker(
    workerId: string,
  ): Promise<Map<string, RequesterMarkKind>>;
  /** ownerId 名下的全部标记，按 workerId 升序。 */
  listRequesterMarks(ownerId: string): Promise<RequesterMark[]>;
  /** 删掉一条标记（没有标记时是 no-op）。 */
  removeRequesterMark(ownerId: string, workerId: string): Promise<void>;
}
