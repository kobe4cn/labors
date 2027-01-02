// Grab 与 Assignment 履约（Check-in、Completion Evidence）及查询的命令（#466 从 marketplace.ts 拆出）。

import {
  CheckInTooEarlyError,
  checkInOpensAt,
} from "../check-in-rejected";
import { validCredentialTypeIdsFor } from "../credential";
import { missingCredentials } from "../credential-requirement";
import { validateCompletionNote } from "../completion-note";
import type { DisputeLossEvent } from "../dispute";
import { EvidenceRejectedError } from "../evidence-rejected";
import { normalizeGeoFix } from "../geo-fix";
import { CheckInPastNoShowDeadlineError } from "../no-show-errors";
import { noShowDeadline } from "../no-show-rule";
// InMemory 与 PostgreSQL 两个仓库实现共用的 Grab 限制纯函数（#479 起）：
// grabBlockersFor 的时间窗比对与「进行中」口径用同一份，保证两边判定一致。
import { IN_PROGRESS_STATUSES, windowsOverlap } from "../grab-limits";
import { abandonmentVariationRefundEntries } from "../abandonment-variation-refund";
import { netForJob } from "../job-refund";
import type { NewLedgerEntry } from "../ledger";
import { assertCents, type Cents } from "../money";
import type {
  Assignment,
  Job,
  LocalizedText,
  Rating,
  RatingSide,
  Repository,
  TopUp,
} from "../ports";
import { checkCapturedAt } from "../photo-capture-time";
import {
  DEFAULT_MIN_PHOTOS,
  validateBeforePhotos,
  validateCompletionPhotos,
} from "../photo-limits";
import { rateAssignment as coreRateAssignment, type RateAssignmentInput } from "../rating";
import {
  abandonmentSeverity,
  reliabilityFor,
  withinReliabilityLookback,
  type ReliabilityAssessment,
  type ReliabilityEvent,
} from "../reliability";
import { DEFAULT_TIER_RULES, tierForWorkerOnce, type TierMemo } from "../tier";
import {
  hasPendingVariation,
  isVariationExpired,
  respondToLatestVariation,
  validateVariationInput,
  variationCapExceeded,
} from "../variation";
import { VariationRejectedError } from "../variation-rejected";
import type { WarrantyRecoveryEvent } from "../warranty-claim";
import { putPhoto, type MarketplaceContext, type PhotoUpload } from "./context";
import {
  cancelRejectedVariationTopUps,
  hasVariationTopUpFor,
  loadTopUpsForClosingVariations,
  publishVariationExpiredUnpaid,
} from "./acceptance";
import {
  currentAssignmentForJob,
  noShowGraceFor,
  preconditionOf,
  recipientsFor,
} from "./shared";
// 目标必须是 Worker 账号的校验与错误（#2820 reliabilityDetailFor 照
// workerBanHistory：形状 / 不存在 / 不是 Worker 都报 invalid_worker）。
import { requireBanTarget } from "./worker-ban";

/**
 * Grab 因平台限制被拒的原因码：#479 的时间段重叠、#482 的按 Tier
 * 并发上限、#624 缺少 Job 要求的 Credential、#898 的 Reliability
 * 暂停期与低分、#961 的 Job 价格已变（期望价格与当前价不一致）、
 * #1049 的 Priority Window 内 Tier 不够（由命令层判定抛出）、
 * #747 的 Worker 被 Ban（#1960）、身份核验未通过（#2519，由命令层判定
 * 抛出，ADR 0021）、#2757 的签证到期早于 Time Window 结束（由命令层
 * 判定抛出，ADR 0023）、#2659 的本 Job 已判 No-show、工作权利（签证）
 * 已过期（#3029，由命令层判定抛出：已核验但签证过期的 Worker 不再归为
 * 未核验，单独成受限原因）、工作权利过期但已重新提交、正在审核
 * （#3073，由命令层判定抛出：照旧拒绝，原因从「过期」换成「审核中」）。
 */
export type GrabRejectedCode =
  | "timeWindowOverlap"
  | "concurrencyLimit"
  | "credentialMissing"
  | "suspended"
  | "reliabilityLow"
  | "priceChanged"
  | "openPhase"
  | "banned"
  | "identityUnverified"
  | "workRightsExpired"
  | "workRightsPendingReview"
  | "visaExpiresBeforeJob"
  | "noShowOnThisJob";

const GRAB_REJECT_MESSAGES: Record<GrabRejectedCode, string> = {
  timeWindowOverlap:
    "worker has an in-progress assignment overlapping this job's time window",
  concurrencyLimit:
    "worker reached their tier's concurrent assignment limit",
  credentialMissing:
    "worker lacks a credential the job requires",
  suspended:
    "worker is suspended from grabbing after repeated abandonments",
  reliabilityLow:
    "worker's reliability score is below the minimum to grab",
  priceChanged:
    "job price changed since the worker viewed it",
  openPhase:
    "job is still in its priority window for higher-tier workers",
  banned: "worker is banned from grabbing new jobs",
  identityUnverified:
    "worker has no current verified identity",
  workRightsExpired:
    "worker's work rights (visa) have expired",
  workRightsPendingReview:
    "worker's work rights (visa) have expired but a new submission is pending review",
  visaExpiresBeforeJob:
    "worker's visa expires before the job's time window ends",
  noShowOnThisJob:
    "worker was marked a No-show on this job and cannot grab it again",
};

/**
 * grab 因 Grab 限制被拒（#479：与该 Worker 进行中 Assignment 的 Time
 * Window 重叠；#482：进行中 Assignment 数达到其 Tier 的并发上限；#961
 * 的 priceChanged，#854 起与上面两项一样在 claimJob 的原子段里报出）：
 * 抛出时 Job 保持 open、没有新 Assignment。#747 的 banned 先在 grab
 * 入口快速拒绝（报在其余原因之前），同时也在 claimJob 的原子段里
 * 兜底（#1962：与下 Ban 并发时按谁先提交来裁定，走 claimJob 的
 * Auto-Grab 成交同样被挡住）；#624 的 credentialMissing、#898 的
 * suspended / reliabilityLow 在 grab 的原子段外先查，missing 带
 * Job 上缺少的 Credential 类型 id、顺序与 Job 一致。界面提示在 #483；
 * 调用方用 isGrabRejectedError 判断，不要匹配错误文案。
 */
export class GrabRejectedError extends Error {
  readonly code: GrabRejectedCode;
  /** credentialMissing 时缺少的 Credential 类型 id（顺序同 Job）；其余 code 为 undefined。 */
  readonly missing?: readonly string[];

  constructor(code: GrabRejectedCode, missing?: readonly string[]) {
    super(GRAB_REJECT_MESSAGES[code]);
    this.name = "GrabRejectedError";
    this.code = code;
    this.missing = missing;
  }
}

/**
 * 判断是否 Grab 限制的拒绝错误：优先 instanceof；路由测试的
 * vi.resetModules() 会让 mock 里的 Core 与路由模块各持一份实例
 *（class 不是同一个），instanceof 失效时按 name 兜底——构造函数
 * 保证带 code，且 name 全仓唯一（写法同 isPublishJobRejectedError）。
 */
export function isGrabRejectedError(error: unknown): error is GrabRejectedError {
  if (error instanceof GrabRejectedError) {
    return true;
  }
  return error instanceof Error && error.name === "GrabRejectedError";
}

/**
 * 逐张核对照片拍摄时间（#409，缺拍摄时间改拒 #667）：有效期间是
 * grabbedAt 到服务端当前时刻、前后各容差 10 分钟（#20 人工决定 Q2）。
 * 任一张没有 capturedAt（含 Uint8Array / string 原始形式）抛
 * EvidenceRejectedError("capturedAtMissing")，越界（或值无效）抛
 * EvidenceRejectedError("capturedOutOfWindow")：逐张核对、遇到第一张
 * 不合格就抛，整单只报一个错误码。核对在定位校验和上传之前：被拒时
 * 不留任何写入。全部通过时按下标返回每张的拍摄时间（#412），调用方
 * 不必再对 capturedAt 做类型断言。
 */
function rejectInvalidCapture(
  photos: PhotoUpload[],
  window: { grabbedAt: Date; now: Date },
): Date[] {
  const capturedAt: Date[] = [];
  for (const photo of photos) {
    const raw =
      typeof photo === "object" && photo !== null && !(photo instanceof Uint8Array)
        ? photo.capturedAt
        : undefined;
    const verdict = checkCapturedAt(raw, window);
    if (verdict === "missing") {
      throw new EvidenceRejectedError("capturedAtMissing");
    }
    // checkCapturedAt 只对有效 Date 放行；这里再收窄一次换掉类型断言，
    // 万一两边规则走偏也按越界拒绝（fail-closed）
    if (verdict === "outOfWindow" || !(raw instanceof Date)) {
      throw new EvidenceRejectedError("capturedOutOfWindow");
    }
    capturedAt.push(new Date(raw.getTime()));
  }
  return capturedAt;
}

/**
 * reliabilityDetailFor 的返回（#2820）：assessment 与 getReliability
 * 同口径；overturnedNoShows 是已撤销的 No-show 行（id 与判定时刻），
 * 不在 assessment.factors 里（读取层跳过，#2692），由详情出口单独
 * 带出去展示。id 只用于把行和撤销对上，页面不下发。
 */
export interface ReliabilityDetail {
  readonly assessment: ReliabilityAssessment;
  readonly overturnedNoShows: ReadonlyArray<{
    assignmentId: string;
    noShowAt: Date;
  }>;
}

/** Grab 与 Assignment 履约相关命令（#466）。 */
export interface AssignmentCommands {
  /**
   * Worker 按一口价 Grab（先到先得）；Job 已不是 open 时抛错。与该
   * Worker 进行中 Assignment 的 Time Window 重叠时抛 GrabRejectedError
   * （code timeWindowOverlap，#479）；进行中 Assignment 数达到其 Tier
   * 的并发上限时抛 GrabRejectedError（code concurrencyLimit，#482）；
   * 缺少 Job 要求的 Credential 时抛 GrabRejectedError（code
   * credentialMissing，#624，missing 带缺的类型 id）；Reliability 暂停
   * 期内或分数低于 minScoreToGrab 时抛 GrabRejectedError（code
   * suspended / reliabilityLow，#898，suspended 优先）；带 expectedPrice
   * 且与 Job 当前价格不一致时抛 GrabRejectedError（code priceChanged，
   * #961，防改价竞争；#854 起比价移进 claimJob 的原子段，与重叠、并发
   * 上限同段，报在 Credential / Reliability 之后）。五者 Job 都保持
   * open。界面提示在 #483。#1049 的 openPhase（Priority Window 内
   * Tier 不够、非该 owner 的 Favorite）不由本 core grab 抛：它在命令层
   *（app/auth/commands.ts 的 grab）用 openPhaseAccessFor 判为 waiting
   * 时抛，同样 Job 保持 open。opts.tierMemo（#1050）是命令层传入的
   * 请求内 Tier 缓存格：命令层开放阶段判定已算过 Tier 时这里复用，
   * 一次 Grab 整个请求只算一次；不传时现算，行为不变。opts.auto
   * （#1998）只有调度进程的 autoGrabRule 传：把这次成交标记为自动
   * （Assignment.autoGrabbedAt = 成交时刻，ADR 0014「上限和间隔怎么
   * 算」，每天上限与两单最小间隔只数有这个时刻的单）。手动 Grab 的
   * 命令层入口不暴露它，一律不带。
   */
  grab(
    workerId: string,
    jobId: string,
    opts?: { expectedPrice?: Cents; tierMemo?: TierMemo; auto?: true },
  ): Promise<Assignment>;
  /**
   * 该 Assignment 的 Worker 到场 Check-in（附多张 Before Photo，至少 1
   * 张，#408）：grabbed → checkedIn。签到时刻早于 Time Window 开始前 1
   * 小时（开放时刻）抛 CheckInTooEarlyError（带 opensAt，#1618）——严格
   * 早于才拒，恰在开放时刻放行，窗口已开始或已结束的迟到签到不拦
   * （已过 No-show 截止的除外，见下）；已判 No-show（noShowAt 有值）
   * 或已过截止（Time Window 开始 + 宽限分钟数，宽限读 Category 当前
   * 值）但规则还没跑时抛 CheckInPastNoShowDeadlineError（带 deadline，
   * #2547）——判定后的单子 status 已是 withdrawn，固定错误要在普通
   * 的状态检查之前抛；
   * 0 张抛
   * EvidenceRejectedError("tooFewPhotos")；照片拍摄时间要落在
   * [grabbedAt − 10 分钟, 提交时刻 + 10 分钟] 内（#409）；缺拍摄时间（含
   * Uint8Array / string 原始形式）抛 EvidenceRejectedError("capturedAtMissing"，
   * #667），越界抛
   * EvidenceRejectedError("capturedOutOfWindow")。被拒时不上传、不推进
   * 状态。
   */
  checkIn(
    workerId: string,
    assignmentId: string,
    input: {
      beforePhotos: PhotoUpload[];
      /**
       * 浏览器定位（#165）：可选，拒绝授权或拿不到时不传（「未提供
       * 定位」）。字段是未校验的外部输入（浏览器 API 直通），由
       * normalizeGeoFix 在上传照片、推进状态前校验，非法即整单拒绝、
       * 不产生副作用。精度上限 100000 米、采集时间不得晚于服务端
       * 时间 24h 以上（#240）。
       */
      location?: unknown;
    },
  ): Promise<Assignment>;
  /**
   * 该 Assignment 的 Worker 在 Check-in 之后提出 Variation（#18，
   * GLOSSARY：Variation）：追加金额（正整数分，单笔不超过
   * MAX_JOB_PRICE_CENTS；累计上已批准 + 待批准 + 本笔合计不超过该
   * Job 的 Job 价格——#530 的决定，超限抛
   * VariationRejectedError("cumulativeCapExceeded")）与说明，追加为
   * variations 里最后一条 pending。金额与说明在写库前经
   * validateVariationInput 校验，不合规不写入。#931 起（#809 决定 A）
   * 说明原文不是英文时必须带非空 noteEn（英文译文，有约束力的版本），
   * 缺失或只有空白抛 VariationRejectedError("englishVersionUnavailable")；
   * 原文是英文时不写 noteEn（即使输入里带了）。译文要不要调用翻译、
   * 拿不到译文怎么办，由调用方经 resolveVariationNoteEn 先行处理。
   * 未超时的 pending Variation 期间不能提交完工（见
   * submitCompletionEvidence；超时还没被 advanceToNow 推进的在同一
   * 次转移里视为拒绝）；审批（批准 / 拒绝 / 超时视为拒绝）见
   * approveVariation / rejectVariation。
   */
  proposeVariation(
    workerId: string,
    assignmentId: string,
    input: { amount: Cents; note: LocalizedText; noteEn?: string },
  ): Promise<Assignment>;
  /**
   * Worker 提交 Completion Evidence：checkedIn → evidenceSubmitted。照片
   * 先过类型与张数上限校验（#138，validateCompletionPhotos：元素须为
   * PhotoUpload，最多 MAX_PHOTOS 张）。张数不得少于该 Job 发布时
   * Category 快照的 minPhotos（默认 DEFAULT_MIN_PHOTOS，#405），不足抛
   * EvidenceRejectedError("tooFewPhotos")；照片拍摄时间要落在
   * [grabbedAt − 10 分钟, 提交时刻 + 10 分钟] 内（#409）；缺拍摄时间（含
   * Uint8Array / string 原始形式）抛 EvidenceRejectedError("capturedAtMissing"，
   * #667），越界抛
   * EvidenceRejectedError("capturedOutOfWindow")。说明（note）在写库与
   * 上传之前经 validateCompletionNote 校验（#753）：text 须为字符串、
   * trim 后非空、除 TAB/LF/CR 外无控制字符（多行说明放行，口径同
   * Variation 说明）；不设长度上限、存储不 trim，长度由表单层管，不
   * 合规抛普通 Error。被拒时不上传照片、不推进状态。未超时的 pending
   * Variation 时拒绝（#18）：追加金额还没定，完工金额无从算起；已超时
   * 但还没被 advanceToNow 推进的，在同一次转移里先视为拒绝再收凭证
   *（#811，口径同免责退出 #402 decided 第 1 条）。
   */
  submitCompletionEvidence(
    workerId: string,
    assignmentId: string,
    input: {
      photos: PhotoUpload[];
      note: LocalizedText;
      /** 同 checkIn 的 location（#165）：可选，非法整单拒绝。 */
      location?: unknown;
    },
  ): Promise<Assignment>;
  getAssignment(id: string): Promise<Assignment | undefined>;
  /**
   * 给 Assignment 的对方评分（#587，转调 core 的 rateAssignment，规则
   * 与错误码见 app/core/rating.ts）：可评状态（accepted，或 disputed 且
   * Dispute 已结案——结案与否读 ctx.disputes）的 Assignment、该单的
   * Worker（side=worker）或该 Job 的 Requester（side=requester）各能评
   * 一次 1–5 的整数分，被拒抛 RatingRejectedError。命令层（commands.ts）
   * 拿不到 repo，评分必须走这里。
   */
  rateAssignment(input: RateAssignmentInput): Promise<Rating>;
  /**
   * 读某一方对某张 Assignment 的评分（#588，页面显示「已评分」用）：
   * 直接转调 repo（同 getAssignment，不另加规则），已评分返回该条，
   * 未评分、Assignment 不存在、id / side 形状非法都返回 undefined。
   */
  getRating(
    assignmentId: string,
    raterSide: RatingSide,
  ): Promise<Rating | undefined>;
  /**
   * 该 Job 的在用 Assignment（#164）：一个 Job 可有一条被放弃的旧记录
   *（#629 Abandonment 写 abandonedAt）加一条重新 Grab 的在用记录，跳过
   * abandonedAt 有值的，只取在用的那条，没有则 undefined。给查询门面裁
   * 剪地址用，Repository 端口上没有按 jobId 取的方法，不为此加。必须按
   * abandonedAt 筛、不能按 status：#402 免责退出和 #19 Grab 后取消也是
   * withdrawn、不写 abandonedAt，那条仍是本 Job 的当前记录。No-show
   * 行（withdrawn + noShowAt，不写 abandonedAt）同理；重新放出后被新
   * Worker Grab，两条都在时取最新成交的那条（currentAssignmentForJob，
   * #2602 / #3063）。
   */
  getAssignmentForJob(jobId: string): Promise<Assignment | undefined>;
  /**
   * 该 Worker 在这个 Job 上是否有过任何 Assignment（#3424）：含 withdrawn、
   * abandonedAt 有值的放弃行与 No-show 行——工人本人有过 Assignment 的
   * 历史单照旧能看完整详情，即使 getAssignmentForJob 已跳过被放弃的行
   *（myAssignmentId 为 null）。按人一条查询，不随全表增长。
   */
  workerHasAssignmentOnJob(workerId: string, jobId: string): Promise<boolean>;
  /**
   * Worker Abandonment（GLOSSARY「Abandonment」，#631 的 Core 命令）：
   * 该 Assignment 的 Worker 放弃履约。Time Window 开始前放弃：
   * Assignment 转 withdrawn 并写 abandonedAt、Job 回 open（重新开放
   * 的 Job 从公开阶段开始，不重走 Favorite 专属期——#19 的决定，别的
   * Worker 可再 Grab，靠部分唯一索引兜底）、不记账。Time Window
   * 开始后放弃（含恰好开始那一刻，>= 的口径同 abandonmentSeverity 与
   * 过期规则）：Job 转 expired、SECURED 净额全额退给 Requester（金额
   * 按账本净额算、不按 job.price；Service Fee 不退——Grab 后一律
   * 不退，ADR 0004；净额为 0 时不生成分录）。待批准的 Variation
   * 不挡放弃：Assignment 已 withdrawn，这笔 Variation 自然失效
   *（#632 同款决定）。Assignment 不存在、别的 Worker、状态不是
   * grabbed / checkedIn、已放弃过（abandonedAt 有值）抛普通 Error，
   * 不产生任何写入。扣 Reliability 在 #633、命令层接入在 #774、
   * 放弃落地后通知 Job 名下的 Requester：开始前放弃（Job 回 open）
   * 发 assignmentAbandoned（#1783），开始后放弃（Job 转 expired、
   * 不重新开放）发 assignmentAbandonedExpired（#1825）。
   */
  abandon(workerId: string, assignmentId: string): Promise<Assignment>;
  /**
   * 读该 Worker 截至当前时刻的 Reliability（#897，GLOSSARY
   * 「Reliability」）：输入三类——该 Worker 所有 abandonedAt 有值的
   * Assignment（按对应 Job 的 timeWindow.start 用 abandonmentSeverity
   * 分档）、noShowAt 有值的 Assignment（No-show，#2548，与 abandonedAt
   * 互斥，优先于 Abandonment）、Dispute 败诉事件
   * （lossEventsForWorker，#437）加 Recovery 事件
   * （recoveryEventsForWorker，拒绝返修重于返修超时，#1047）。
   * 只读查询、不缓存（多实例约束）：每次按 clock.now() 现算，恢复靠
   * 90 天窗口
   * 与暂停到期在读取时自动生效（#19 的决定：不起定时任务）。grabBlock
   * 有值时 grab 拒绝（#898）；Worker 页面展示在 #635。必须按
   * abandonedAt 筛、不能按 status：免责退出（#402）和 Grab 后取消
   * （#19）也是 withdrawn、不写 abandonedAt。
   */
  getReliability(workerId: string): Promise<ReliabilityAssessment>;
  /**
   * 该 Assignment 的 No-show 截止时刻（#2816 X10 的迟到提示用）：口径与
   * checkIn 的截止后拒签、noShowRule 完全相同——noShowDeadline + 宽限读
   * Category 当前值（noShowGraceFor）。只回给本单 Worker：Assignment 或
   * Job 不存在、调用者不是该 Assignment 的 Worker 时返回 undefined。
   * 只读，不写库、不发通知。
   */
  noShowDeadlineFor(workerId: string, assignmentId: string): Promise<Date | undefined>;
  /**
   * 批量读多个 Worker 的 Reliability（#2818 Bonus 候选名单）：结果与逐个
   * 调 getReliability 相同。Assignment 走 listAssignmentsForWorkers 一条
   * 查询、按人共用（#3544，逐个 getReliability 会每人读一次本人行）；
   * 剩余查询里可以批量的也整批读（#3621）：放弃分档要的 Job 按 jobId
   * 去重后 getJobsByIds 一条查出、No-show 撤销集合对全部工人的 No-show
   * 行一次查出、Dispute 败诉事件对全部工人一次查出（#3861，store 提供
   * lossEventsForWorkers 时）、Recovery 事件对全部工人一次查出（#3862，
   * store 提供 recoveryEventsForWorkers 时）——这四类查询各至多 1 次
   * （没有 No-show 行时不查撤销集合、没有放弃记录时不查 Job），与放弃
   * 记录条数和工人数无关，查库次数是常数。store 没有批量读法时（只带
   * 逐人读法的旧桩、没注入存储的缺省兜底）这类事件退回逐人查询、分批
   * 并发，同时在跑的不超过 4 个（#3621：并发请求会占满连接池——默认
   * max 10、取连接超时 5000ms——抛 DrizzleQueryError；分批是函数内局部
   * 分批，不是跨请求限流）。空数组直接返回空 Map、不读库。入参里重复
   * 的 id 会先去重，返回的 Map 每个 id 一项。
   */
  getReliabilities(
    workerIds: readonly string[],
  ): Promise<Map<string, ReliabilityAssessment>>;
  /**
   * 读该 Worker 的 Reliability 明细（#2820 运营 Worker 详情页）：
   * assessment 与 getReliability 同一次现算、同口径；另带已撤销的
   * No-show 行（id 与判定时刻）——它们在读取层被跳过、不在
   * assessment.factors 里（#2692 的口径不变），撤销还原的信息由这里
   * 单独带出去展示「已撤销，已还分」。只读查询、每次现算；查库次数
   * 与 getReliability 相同，不按 Assignment 逐条查。workerId 形状
   * 不合格、不存在或不是 Worker 账号时抛 WorkerBanError 的
   * invalid_worker（照 workerBanHistory，路由统一转 404）。
   */
  reliabilityDetailFor(workerId: unknown): Promise<ReliabilityDetail>;
  /**
   * 事先评估该 Worker 现在不能 Grab 该 Job 的全部原因（#746）：逐项与
   * grab 的判定同口径——banned 排第一（#1971，只带码不带理由与到期日）、
   * 本 Job 已判 No-show 的 noShowOnThisJob（#2659 的判定，#3062 接进
   * 事先评估，展示顺位紧跟 banned）、credentialMissing 带 missing（缺的
   * 类型 id，顺序
   * 与 Job 的 requiredCredentials 一致）、suspended / reliabilityLow 复用
   * Reliability 计算的 grabBlock、按当前 Tier 的并发上限、与进行中
   * Assignment 的时间窗重叠。不含 openPhase（Priority Window 由命令层
   * 加，#1049）与 priceChanged（提交时比价，#961）。codes 按
   * GRAB_BLOCKER_PRIORITY 的顺序排（app/core/grab-eligibility.ts，banned
   * 在表里也是第一位，#1971；多个原因只显示哪个由 primaryGrabBlocker
   * 取，这里负责收集全）。只读查询、
   * 不缓存（多实例约束）：每次按 clock.now() 现算，响应只带原因码与缺的
   * Credential 类型 id，不带分数、暂停到期日、事件详情。Job 不存在或不
   * 是 open 时返回空数组——Job 本来就抢不了，谈不上「不能 Grab 的原因」
   *（grab 照旧交给 claimJob 报错）。评估顺序与 claimJob 原子段内部的
   * 判定顺序不同是有意的（展示优先级 ≠ 占单原子段的先后），不要为了一致
   * 去改 claimJob（有契约用例锁定）。opts.tierMemo（#1050）是命令层
   * 传入的请求内 Tier 缓存格：同一请求里开放阶段判定已算过 Tier 时这里
   * 复用；不传时现算，行为不变。
   */
  grabBlockersFor(
    workerId: string,
    jobId: string,
    opts?: { tierMemo?: TierMemo },
  ): Promise<{ codes: GrabRejectedCode[]; missing?: string[] }>;
}

export function createAssignmentCommands(ctx: MarketplaceContext): AssignmentCommands {
  const { clock, repo, notifier, photos } = ctx;

  /**
   * getReliabilities 批量路径共享的预取结果（#3621）：撤销集合与放弃
   * 分档要的 Job 都已在入口对全部工人一次查出，这里按行 id / jobId 取
   * 用，不再逐人查。单人路径不传，走原来的逐条读法。
   */
  interface ReliabilityPrefetched {
    /** 放弃分档要的 Job，按 jobId 索引；缺行（Job 读不到）时跳过该条。 */
    readonly jobs: ReadonlyMap<string, Job>;
    /** 误判成立的 No-show 行 id（全部工人的合集）。 */
    readonly overturnedIds: ReadonlySet<string>;
    /**
     * Dispute 败诉事件，按 workerId 索引（#3861）：有值 = 已对全部工人
     * 一次批量查出，没有事件的人不在 Map 里。缺省（store 没有批量读法
     * 的旧桩、没注入 Dispute 存储的缺省兜底）时照旧逐人读。
     */
    readonly lossEvents?: ReadonlyMap<string, DisputeLossEvent[]>;
    /**
     * Recovery 事件，按 workerId 索引（#3862）：有值 = 已对全部工人一次
     * 批量查出，没有事件的人不在 Map 里。缺省（store 没有批量读法的
     * 旧桩、没注入 Recovery 存储的缺省兜底）时照旧逐人读。
     */
    readonly recoveryEvents?: ReadonlyMap<string, WarrantyRecoveryEvent[]>;
  }

  /**
   * 读该 Worker 截至当前时刻的 Reliability（#897 的 getReliability、
   * #898 grab 的拦截与 #746 grabBlockersFor 共用）：只读查询，每次现算、
   * 不缓存（多实例约束）。事件收集在 reliabilityEventsOf（#2820 拆出，
   * 与 reliabilityDetailFor 共用），这里只做 reliabilityFor 现算。
   * prefetchedAssignments 原样透传（#746），prefetched（#3621 批量路径
   * 的撤销集合与 Job）一并透传。
   */
  async function reliabilityOf(
    workerId: string,
    prefetchedAssignments?: Assignment[],
    prefetched?: ReliabilityPrefetched,
  ): Promise<ReliabilityAssessment> {
    const { events } = await reliabilityEventsOf(
      workerId,
      prefetchedAssignments,
      prefetched,
    );
    return reliabilityFor(events, clock.now());
  }

  /**
   * 收集 Reliability 的事件与已撤销的 No-show 行（#2820）：reliabilityOf
   * 与 reliabilityDetailFor 共用的内部函数，只查不写、每次现算。
   * overturnedNoShows 是误判成立的 No-show 行（id 与判定时刻）——它们
   * 不进 events（扣分与「7 天 3 次」计数一起撤销，#2692，过滤在读取层、
   * reliabilityFor 纯函数不改），由详情出口单独带出去展示。
   * Assignment 走 listAssignmentsForWorker 只读本人（#3299，一条查询、
   * 不随全表增长）；prefetchedAssignments 传入调用方已取的列表时原样
   * 透传（#746：assessment 批量路径与全表列表共用一次读取，不重复读）。
   * prefetched 传入时（getReliabilities 批量路径，#3621）撤销集合与
   * 放弃分档的 Job 都取自共享结果——撤销集合已对全部工人一次查出，
   * Job 已整批 getJobsByIds 读出（缺行照旧跳过该条放弃记录），这里
   * 两类查询各 0 次；败诉事件（#3861：prefetched.lossEvents 有值时）与
   * Recovery 事件（#3862：prefetched.recoveryEvents 有值时）同理，取自
   * 批量结果；不传时保持单人路径的逐条读法不变。
   */
  async function reliabilityEventsOf(
    workerId: string,
    prefetchedAssignments?: Assignment[],
    prefetched?: ReliabilityPrefetched,
  ): Promise<{
    events: ReliabilityEvent[];
    overturnedNoShows: Array<{ assignmentId: string; noShowAt: Date }>;
  }> {
    const assignments =
      prefetchedAssignments ?? (await repo.listAssignmentsForWorker(workerId));
    // 该 Worker 的 No-show 行（#2548 的形状，withdrawn + noShowAt）：
    // 撤销查询按 id 列表一次查（审计表没有 worker_id，不按 Worker 扫），
    // 查库次数按 Worker 固定一次、不随行数增长；没有 No-show 行时不查。
    // 批量路径的集合已按全部工人查出，这里直接取用、不再查（#3621）。
    const noShowRows: Array<{ assignmentId: string; noShowAt: Date }> = [];
    for (const assignment of assignments) {
      if (assignment.workerId === workerId && assignment.noShowAt !== undefined) {
        noShowRows.push({ assignmentId: assignment.id, noShowAt: assignment.noShowAt });
      }
    }
    // 没有注入撤销查询的旧桩按「没有撤销」处理（#2692 前的行为）。
    const overturnedIds =
      prefetched?.overturnedIds ??
      (noShowRows.length === 0
        ? new Set<string>()
        : ((await ctx.disputes.overturnedNoShowAssignmentIds?.(
            noShowRows.map((row) => row.assignmentId),
          )) ?? new Set<string>()));
    const events: ReliabilityEvent[] = [];
    for (const assignment of assignments) {
      if (assignment.workerId !== workerId) {
        continue;
      }
      // No-show 行（#2548，status 为 withdrawn、noShowAt 有值，与
      // abandonedAt 互斥）：按 noShowAt 计一条 noShow 事件后继续——
      // 不读 Job 分档，也不产生 abandonment 事件；优先于 Abandonment，
      // 同一行两列同时有值时只算 No-show。误判成立的（#2692）整行跳过：
      // 该次 No-show 本来就不产生 Abandonment。
      if (assignment.noShowAt !== undefined) {
        if (overturnedIds.has(assignment.id)) {
          continue;
        }
        events.push({
          kind: "noShow",
          at: assignment.noShowAt,
          assignmentId: assignment.id,
        });
        continue;
      }
      if (assignment.abandonedAt === undefined) {
        continue;
      }
      // 分档要按对应 Job 的 timeWindow.start；Job 读不到（防御性，
      // 正常不会发生）无从分档，跳过该条而不是抛错。批量路径查预取的
      // Map（整批一次 getJobsByIds 读出，缺行同样跳过，#3621）。
      const job = prefetched
        ? prefetched.jobs.get(assignment.jobId)
        : await repo.getJob(assignment.jobId);
      if (job === undefined) {
        continue;
      }
      events.push({
        kind: "abandonment",
        severity: abandonmentSeverity(
          assignment.abandonedAt,
          job.timeWindow.start,
        ),
        at: assignment.abandonedAt,
        assignmentId: assignment.id,
      });
    }
    // Dispute 败诉一侧（#437）：没注入 Dispute 存储时 context 已兜底
    // 成空列表，这里不用再判。批量路径已对全部工人一次查出（#3861）：
    // 从预取结果按人取用；store 没有批量读法时预取里没有这一项，照旧
    // 逐人读。
    const lossEvents =
      prefetched?.lossEvents !== undefined
        ? (prefetched.lossEvents.get(workerId) ?? [])
        : await ctx.disputes.lossEventsForWorker(workerId);
    for (const loss of lossEvents) {
      events.push({
        kind: "disputeLoss",
        at: loss.at,
        assignmentId: loss.assignmentId,
      });
    }
    // Recovery 一侧（#1047）：拒绝返修重于返修超时，扣分值在
    // reliabilityFor 里按 config 取；欠款余额（RECOVERY:<workerId>）不
    // 在这里读——有欠款本身不限制 Grab，只有事件扣出来的低分才拦。
    // 批量路径已对全部工人一次查出（#3862）：从预取结果按人取用，Map
    // 里没有这个人就是没有事件；store 没有批量读法时预取里没有这一
    // 项，照旧逐人读。
    const recoveryEvents =
      prefetched?.recoveryEvents !== undefined
        ? (prefetched.recoveryEvents.get(workerId) ?? [])
        : await ctx.recoveries.recoveryEventsForWorker(workerId);
    for (const recovery of recoveryEvents) {
      events.push({
        kind: "recovery",
        cause: recovery.cause,
        at: recovery.at,
        claimId: recovery.claimId,
      });
    }
    return {
      events,
      overturnedNoShows: noShowRows.filter((row) =>
        overturnedIds.has(row.assignmentId),
      ),
    };
  }

  /**
   * Worker 当前 Tier 的并发上限（#482，grab 与 grabBlockersFor 共用）：
   * tierForWorker 只读一次 listTierRules，顺带带回当前档的规则。
   * tierMemo（#1050）传入命令层局部新建的请求内缓存格时，同一请求里的
   * 多次评估（grabBlockersFor + grab）共用一次判定。saveTierRules 的
   * validateTierRules 保证四档齐全，缺档只可能是数据异常：退回
   * DEFAULT_TIER_RULES 里同档的默认上限（不让配置缺失变成不设限，
   * Worker 也不会被降档），并记一条固定文案日志（只带档名，不含
   * Worker id / 手机号等个人数据）。
   */
  async function maxConcurrentFor(
    workerId: string,
    tierMemo?: TierMemo,
  ): Promise<number> {
    const assessment = await tierForWorkerOnce(repo, workerId, clock.now(), tierMemo);
    if (assessment.rule === undefined) {
      console.error(
        `tier rule missing for ${assessment.tier}, falling back to default limit`,
      );
    }
    return (
      assessment.rule?.maxConcurrentAssignments ??
      (DEFAULT_TIER_RULES.find((item) => item.tier === assessment.tier) ??
        DEFAULT_TIER_RULES[0]).maxConcurrentAssignments
    );
  }

  /**
   * grabBlockersFor 的逐项评估（#746）：banned（#1960）→
   * noShowOnThisJob（#2659 的判定，#3062 接进）→ credentialMissing →
   * suspended / reliabilityLow → concurrencyLimit → timeWindowOverlap，
   * 按 GRAB_BLOCKER_PRIORITY 的顺序推入。一次 listAssignmentsForWorker
   * 供 noShowOnThisJob 判定、Reliability 与「进行中」计数 / 时间窗比对
   * 共用（查库次数只随该 Worker 自己的 Assignment 增长，不对全表 Job
   * 逐个查，也不整表读取，#3299）。
   */
  async function grabBlockersOf(
    workerId: string,
    jobId: string,
    tierMemo?: TierMemo,
  ): Promise<{ codes: GrabRejectedCode[]; missing?: string[] }> {
    const job = await repo.getJob(jobId);
    // Job 不存在或不是 open：grab 照旧交给 claimJob 报错（不存在 /
    // 已被抢走），这里没有「事先可知的原因」可报。
    if (job === undefined || job.status !== "open") {
      return { codes: [] };
    }
    const codes: GrabRejectedCode[] = [];
    let missing: string[] | undefined;
    // banned（#747，#1960）：Worker 被 Ban（GLOSSARY「Ban」）时排在
    // 其余原因之前。生效与否用 activeBanFor 按读取时刻的 clock.now()
    // 判断，到期即失效、不需要定时任务；每次现查、不缓存（多实例
    // 约束）。用户不存在（含 id 形状不合法）返回 null，按没有 Ban
    // 处理。
    if ((await repo.activeBanFor(workerId, clock.now())) !== null) {
      codes.push("banned");
    }
    // 按 Worker 一次读（#3299）：noShowOnThisJob 的判定、Reliability 的
    // Abandonment 分档与下面「进行中」的并发 / 时间窗评估共用（#746 的
    // 查库次数约束），后面三处都只用本工人的行。
    const assignments = await repo.listAssignmentsForWorker(workerId);
    // noShowOnThisJob（#2659 的判定，#3062 接进事先评估）：本 Job 上被
    // 判过 No-show（withdrawn + noShowAt 的行）的 Worker 不能再抢这一
    // 单——重新放出之后同样拒；别的 Worker 与别的 Job 不受影响。
    // noShowAt 写下后不会被清掉，这个拒绝只增不减，条件与 grab 的判定
    // 完全同口径。
    if (
      assignments.some(
        (assignment) =>
          assignment.jobId === jobId &&
          assignment.workerId === workerId &&
          assignment.noShowAt !== undefined,
      )
    ) {
      codes.push("noShowOnThisJob");
    }
    // credentialMissing（#624）：与 grab 的原子段外判定同口径——要求非空
    // 才查、missing 顺序与 Job 的 requiredCredentials 一致。Credential
    // 恰在评估与提交之间过期的竞争可以接受（#14 决定）。
    if ((job.requiredCredentials?.length ?? 0) > 0) {
      const valid = await validCredentialTypeIdsFor(repo, workerId, clock.now());
      const notHeld = missingCredentials(job.requiredCredentials, valid);
      if (notHeld.length > 0) {
        codes.push("credentialMissing");
        missing = notHeld;
      }
    }
    // suspended / reliabilityLow（#898）：复用 reliabilityOf 的计算，
    // 预取的列表传进去，不再第二次全量读。suspended 优先（reliabilityFor
    // 的口径），grabBlock 有值即二者取一。
    const { grabBlock } = await reliabilityOf(workerId, assignments);
    if (grabBlock !== undefined) {
      codes.push(grabBlock);
    }
    // concurrencyLimit（#482）：该 Worker 进行中 Assignment 数达到其
    // 当前 Tier 的上限。上限取法与 grab 同一 helper（缺档回落同口径）。
    const inProgress = assignments.filter(
      (assignment) =>
        assignment.workerId === workerId &&
        IN_PROGRESS_STATUSES.includes(assignment.status),
    );
    if (inProgress.length >= (await maxConcurrentFor(workerId, tierMemo))) {
      codes.push("concurrencyLimit");
    }
    // timeWindowOverlap（#479）：对该 Worker 每条进行中 Assignment 读对应
    // Job 的时间窗与目标 Job 比对；Job 读不到（防御性，正常不会发生）
    // 无从比对，跳过该条而不是抛错。命中一条即可，不用列全。
    for (const assignment of inProgress) {
      const held = await repo.getJob(assignment.jobId);
      if (held === undefined) {
        continue;
      }
      if (windowsOverlap(held.timeWindow, job.timeWindow)) {
        codes.push("timeWindowOverlap");
        break;
      }
    }
    return missing === undefined ? { codes } : { codes, missing };
  }

  return {
    async grab(workerId, jobId, opts) {
      // Job 快照只给下面的 Credential / Reliability 检查用；#961 的
      // expectedPrice 比价已移进 claimJob 的原子段（#854）：改价插不进
      // 「读到价格」和「占单」之间。Core 不校验 expectedPrice 本身合法
      //（400 校验在 #855）。
      const requiredJob = await repo.getJob(jobId);
      // #747 / #1960：被 Ban 的 Worker 直接拒绝，排在其余原因之前。
      // 生效与否用 activeBanFor 按读取时刻的 clock.now() 判断，到期即
      // 失效；每次现查、不缓存（多实例约束）。与下面的检查一样只在
      // Job open 时拦，不存在 / 已被抢走照旧交给 claimJob 报错。被拒
      // 不留任何写入、不发通知。
      if (
        requiredJob !== undefined &&
        requiredJob.status === "open" &&
        (await repo.activeBanFor(workerId, clock.now())) !== null
      ) {
        throw new GrabRejectedError("banned");
      }
      // #624：Job 要求的每一项 Credential 都必须是该 Worker 当前有效的
      //（verified 且未过期，clock.now()）。与 #482 的 Tier 一样在原子段
      // 外判：Credential 恰好在 Grab 瞬间过期的竞争可以接受（#14 决定），
      // Job 不存在或不是 open 时不查，照旧交给 claimJob 报错。被拒不留
      // 任何写入、不发通知，missing 的顺序与 Job 的 requiredCredentials
      // 一致（具体列出缺哪几项给用户看在 #501）。
      if (
        requiredJob !== undefined &&
        requiredJob.status === "open" &&
        (requiredJob.requiredCredentials?.length ?? 0) > 0
      ) {
        const valid = await validCredentialTypeIdsFor(repo, workerId, clock.now());
        const missing = missingCredentials(requiredJob.requiredCredentials, valid);
        if (missing.length > 0) {
          throw new GrabRejectedError("credentialMissing", missing);
        }
      }
      // #2659：本 Job 上被判过 No-show（withdrawn + noShowAt 的行）的
      // Worker 不能再抢这一单——重新放出之后同样拒；别的 Worker 与别的
      // Job 不受影响（#2557，ADR 0014 只保证 Abandonment 后本人可再抢，
      // No-show 不是 Abandonment）。noShowAt 写下后不会被清掉，这个事实
      // 只增不减，与「读到旧状态」无关，不进 claimJob 的原子段。Job 不是
      // open 时不查，照旧交给 claimJob 报错。被拒不留任何写入、不发通知；
      // Auto-Grab 也走 grab，同样被拒。按 Worker 一次读（#3299）与下面
      // 的 Reliability 检查共用（#746 的查库次数约束）。
      const openJobAssignments =
        requiredJob !== undefined && requiredJob.status === "open"
          ? await repo.listAssignmentsForWorker(workerId)
          : undefined;
      if (openJobAssignments !== undefined) {
        if (
          openJobAssignments.some(
            (assignment) =>
              assignment.jobId === jobId &&
              assignment.workerId === workerId &&
              assignment.noShowAt !== undefined,
          )
        ) {
          throw new GrabRejectedError("noShowOnThisJob");
        }
      }
      // #898：Reliability 暂停期内或分数低于 minScoreToGrab 时拒绝。
      // 与 Credential 一样在原子段外判：Reliability 只由历史事件决定
      //（ADR 0005：只有计数进原子段），读到什么就是什么，不与占单互斥。
      // 被拒不留任何写入、不发通知；suspended 优先于 reliabilityLow
      //（reliabilityFor 的口径）。Job 不是 open 时不查，照旧交给
      // claimJob 报「已被抢走」。上面的列表已取，传进去复用（同
      // grabBlockersFor 的写法）。
      if (openJobAssignments !== undefined) {
        const { grabBlock } = await reliabilityOf(workerId, openJobAssignments);
        if (grabBlock !== undefined) {
          throw new GrabRejectedError(grabBlock);
        }
      }
      // #482：按 Worker 当前 Tier 的并发上限拦截。Tier 与规则在原子段
      // 外取（tierForWorker 在内存 fake 里有 await，进不了同步段），
      // 只把算好的上限交给 claimJob，计数仍在原子段里（ADR 0005）。
      // Tier 按 Grab 时刻的 Credential 有效性判（#491，clock.now()），
      // 规则从仓库实时读（saveTierRules 改过立即生效），不写死默认值。
      // tierMemo（#1050）：命令层局部新建的请求内缓存格，命令层开放
      // 阶段判定 / grabBlockersFor 已算过 Tier 时这里复用。
      const maxConcurrent = await maxConcurrentFor(workerId, opts?.tierMemo);
      // claimJob 在原子段里做完 expectedPrice 比价、Time Window 重叠
      // 检查、并发上限检查与占单：比价抛 GrabRejectedError（code
      // priceChanged，#961/#854，Worker 看到的价格与当前不等）、重叠抛
      // code timeWindowOverlap（#479）、超限抛 code concurrencyLimit
      //（#482），都原样冒出，Job 保持 open；已不 open 时返回 undefined。
      const assignment = await repo.claimJob(
        jobId,
        workerId,
        clock.now(),
        { maxConcurrent },
        opts?.expectedPrice,
        // 自动成交（#1998）才传：claimJob 里只有这个参数影响
        // autoGrabbedAt 的写入，其余检查与手动完全一致。
        opts?.auto === true ? { auto: true } : undefined,
      );
      if (assignment === undefined) {
        throw new Error(`job ${jobId} is no longer open`);
      }
      // Organization 名下 Job 通知 Member 而不是 orgId（#187）。通知
      // 写入失败不影响 Grab 结果：每个收件人单独兜住，只记一条日志，
      // 一个失败不挡后面的收件人（#536，决定见 #468 的评论）。
      // 查收件人本身也兜住（#3874）：它在 claimJob 提交之后，高并发下
      // 撞上连接池超时 / 锁超时时 Assignment 已经写入——往外抛会让抢赢
      // 的 Worker 看到抢单失败。口径同 publish 失败：只记 error.name。
      let recipients: string[];
      try {
        recipients = await recipientsFor(ctx, assignment.requesterId, jobId);
      } catch (error) {
        const errorName = error instanceof Error ? error.name : typeof error;
        console.error(`notification jobGrabbed ${jobId}: ${errorName}`);
        return assignment;
      }
      for (const userId of recipients) {
        try {
          await notifier.publish(userId, { kind: "jobGrabbed", jobId });
        } catch (error) {
          const errorName = error instanceof Error ? error.name : typeof error;
          console.error(`notification jobGrabbed ${jobId}: ${errorName}`);
        }
      }
      return assignment;
    },

    async checkIn(workerId, assignmentId, input) {
      const current = await repo.getAssignment(assignmentId);
      if (current === undefined) {
        throw new Error(`assignment ${assignmentId} not found`);
      }
      // Job 提前到状态检查之前取（#2547）：No-show 截止时刻要由 Time
      // Window 与宽限推出，已判定的拒绝要赶在状态检查之前发生。
      const job = await repo.getJob(current.jobId);
      if (job === undefined) {
        throw new Error(`job ${current.jobId} not found`);
      }
      // No-show（#2547）：截止时刻 = Time Window 开始 + 宽限分钟数（重新
      // 放出的 Job 是 grabbedAt + 60 分钟 + 宽限，#2556），宽限
      // 读 Category 当前值（与 noShowRule 一致），没有 categoryId 或查
      // 不到时按默认 30 分钟。错误只带 deadline（由 Time Window 推出，
      // 不是提交值，#49 / #40 的定位隐私约定）。
      const deadline = noShowDeadline(job, current, await noShowGraceFor(repo, job));
      // 已判 No-show（noShowAt 有值，status 已是 withdrawn）：下面的状态
      // 检查只会抛无类型的普通 Error，调用方区分不了——赶在它之前抛
      // 固定错误。只拦本单 Worker；别人的单照旧走状态检查。
      if (current.workerId === workerId && current.noShowAt !== undefined) {
        throw new CheckInPastNoShowDeadlineError(deadline);
      }
      if (current.status !== "grabbed" || current.workerId !== workerId) {
        throw new Error(
          `assignment ${assignmentId} in status ${current.status} cannot be checked in by worker ${workerId}`,
        );
      }
      // 签到时间（#1618）：早于 Time Window 开始前 1 小时（开放时刻）
      // 整单拒绝。核对要在照片张数、拍摄时间、定位与上传之前，被拒时
      // 不留任何写入；错误只带 opensAt（由 Time Window 推出，不是提交
      // 值，#49 / #40 的定位隐私约定）。严格小于才拒：恰在开放时刻放
      // 行，窗口已开始或已结束的迟到签到不拦——已过 No-show 截止的
      // 除外（见下），签到是否落在窗口内仍由 callOutFeeFor 判定。
      // 送货类 Job 的取货走同一个命令（取货时间就是 checkedInAt），
      // 规则自动适用。
      const opensAt = checkInOpensAt(job.timeWindow);
      if (clock.now().getTime() < opensAt.getTime()) {
        throw new CheckInTooEarlyError(opensAt);
      }
      // 已过截止、规则还没跑（#2547）：同样拒绝，恰在截止整点即拒
      // （>=）。检查在照片上传与写库（定位随 transitionAssignment 一起
      // 写）之前：被拒时不写照片、不写定位。时刻用 clock.now()，不用
      // Date.now()。
      if (clock.now().getTime() >= deadline.getTime()) {
        throw new CheckInPastNoShowDeadlineError(deadline);
      }
      // 张数上限与元素形状（#1404，与完工 #138 同一规则）在下限之前
      // 核对：先查上限再查下限，与完工先 validateCompletionPhotos 再查
      // 最少张数的顺序一致。被拒时不留任何写入。
      validateBeforePhotos(input.beforePhotos);
      // 张数下限（#408：至少 1 张）在定位校验、上传之前：被拒时不能留
      // 任何写入。新数据只写 beforePhotoRefs，不再设旧列 beforePhotoRef
      // （#20 人工决定 3-B：旧列保留不动）。
      if (input.beforePhotos.length < 1) {
        throw new EvidenceRejectedError("tooFewPhotos");
      }
      // 拍摄时间在定位校验、上传之前核对（#409）：被拒时不留任何写入。
      // 核对过的拍摄时间按下标收好（#412），随 ref 一起写进 Assignment。
      const beforePhotoCapturedAt = rejectInvalidCapture(input.beforePhotos, {
        grabbedAt: current.grabbedAt,
        now: clock.now(),
      });
      // 定位在上传照片、推进状态前校验（#165）：非法时不留任何写入
      const location =
        input.location === undefined
          ? undefined
          : normalizeGeoFix(input.location, clock.now());
      // 状态与操作人校验通过后才上传照片：校验失败时不留任何写入
      const beforePhotoRefs: string[] = [];
      for (const photo of input.beforePhotos) {
        beforePhotoRefs.push(await putPhoto(photos, photo));
      }
      const next = await repo.transitionAssignment(
        {
          ...current,
          status: "checkedIn",
          checkedInAt: clock.now(),
          beforePhotoRefs,
          beforePhotoCapturedAt,
          ...(location === undefined ? {} : { checkInLocation: location }),
        },
        preconditionOf("grabbed", current),
      );
      if (next === undefined) {
        throw new Error(`assignment ${assignmentId} is no longer grabbed`);
      }
      return next;
    },

    async abandon(workerId, assignmentId) {
      const current = await repo.getAssignment(assignmentId);
      if (current === undefined) {
        throw new Error(`assignment ${assignmentId} not found`);
      }
      if (
        current.workerId !== workerId ||
        (current.status !== "grabbed" && current.status !== "checkedIn") ||
        current.abandonedAt !== undefined
      ) {
        throw new Error(
          `assignment ${assignmentId} in status ${current.status} cannot be abandoned by worker ${workerId}`,
        );
      }
      const job = await repo.getJob(current.jobId);
      if (job === undefined) {
        throw new Error(`job ${current.jobId} not found`);
      }
      // 恰好在 start 那一刻放弃算开始后（>=，口径同 abandonmentSeverity
      // 与 #391 的过期规则）；abandonedAt 与比较用同一个 now。
      const now = clock.now();
      const beforeStart = now.getTime() < job.timeWindow.start.getTime();
      // 开始后：SECURED 净额全额退给 Requester（#24 前只记账）。别用
      // refundEntriesForJob——它会连 Service Fee 一起退，Grab 后 Service
      // Fee 一律不退（ADR 0004）；金额从账本净额算、不按 job.price 重算
      //（同 cancelJob），净额为 0（没托管过）不生成。
      const entries: NewLedgerEntry[] = [];
      if (!beforeStart) {
        const { securedNet } = netForJob(
          job.id,
          await repo.listLedgerEntriesForJob(job.id),
        );
        if (securedNet > 0) {
          entries.push({
            at: now,
            from: `SECURED:${job.id}`,
            to: `REQUESTER:${current.requesterId}`,
            amount: assertCents(securedNet),
            jobId: job.id,
            memo: "Refund Secured Amount (Abandonment)",
          });
        }
      } else {
        // 开始前：该 Assignment 已付 Variation 三项（追加金额、Service
        // Fee、支付手续费）退给发单方（#3048，#3015 拆 1/4）——Job 回
        // open 后这笔钱不进新 Assignment 的价格，也不该留在平台手上。
        // 金额取 Top-up 记录值、不按费率重算（ADR 0018）；pending / void /
        // refunded 不退（pending 晚到的钱由 confirmTopUp 全额退回，
        // refunded 已退过）。这里只写分录、不调 markTopUpRefunded：放弃
        // 这一刻钱还没退，Top-up 保持 applied。与状态转移同一事务（下面
        // 的 transitionAssignmentAndJobWithEntries），并发两次放弃 / 放弃
        // 与 confirmTopUp 并发由条件更新兜住，只有一方成功。分录落账后由
        // refundDispatchRule 原路退回那笔 Variation 付款（ADR 0018），
        // Top-up 退满后由派发标 refunded（#3781），派发失败不回滚放弃。
        const topUps =
          (await repo.getTopUpsByJobIds([job.id])).get(job.id) ?? [];
        entries.push(
          ...abandonmentVariationRefundEntries({
            topUps,
            assignmentId: current.id,
            requesterId: current.requesterId,
            jobId: job.id,
            at: now,
          }),
        );
      }
      // Assignment 条件更新（checkedIn 时可能带待批准 Variation，必须用
      // preconditionOf，不要手写 expected）+ Job 离开 grabbed + 记账在
      // 同一个事务（#629 的方法）：与完工提交、Variation 批准 / 拒绝
      // 并发时只有一方成功。开始前 Job 回 open、开始后转 expired。
      // 待批准的 Variation 随放弃一并改为 rejected（#3321，同免责退出），
      // 不留一条再也批不了的 pending；前置条件仍按读到的 current 算。
      const responded = hasPendingVariation(current)
        ? respondToLatestVariation(current, "rejected", now)
        : current;
      const next = await repo.transitionAssignmentAndJobWithEntries(
        { ...responded, status: "withdrawn", abandonedAt: now },
        preconditionOf(current.status, current),
        beforeStart ? "open" : "expired",
        entries,
      );
      if (next === undefined) {
        throw new Error(`assignment ${assignmentId} is no longer abandonable`);
      }
      // 放弃落地后通知 Requester（#1534 拆 6/9、#1825）：Organization
      // 名下 Job 发给 Member 而不是 orgId（ADR 0007）。开始前放弃发
      // assignmentAbandoned（Job 回 open），开始后放弃发
      // assignmentAbandonedExpired（Job 转 expired、不会重新开放，不能
      // 复用开始前的文案）。通知写入失败不影响放弃结果：每个收件人单独
      // 兜住，只记一条日志，一个失败不挡后面的收件人（#536，决定见 #468
      // 的评论）。上面的拒绝路径都在条件更新之前，走到这里才发：被拒不
      // 发通知。
      const abandonedKind = beforeStart
        ? ("assignmentAbandoned" as const)
        : ("assignmentAbandonedExpired" as const);
      // 查收件人本身也兜住（#3890，同 #3874 的 Grab）：它在条件更新提交
      // 之后，高并发下撞上连接池超时 / 锁超时时放弃已经落地——往外抛会让
      // Worker 看到放弃失败。口径同 publish 失败：只记 error.name。
      let recipients: string[];
      try {
        recipients = await recipientsFor(
          ctx,
          current.requesterId,
          current.jobId,
        );
      } catch (error) {
        const errorName = error instanceof Error ? error.name : typeof error;
        console.error(
          `notification ${abandonedKind} ${assignmentId}: ${errorName}`,
        );
        return next;
      }
      for (const userId of recipients) {
        try {
          await notifier.publish(userId, {
            kind: abandonedKind,
            jobId: current.jobId,
            assignmentId,
          });
        } catch (error) {
          const errorName = error instanceof Error ? error.name : typeof error;
          console.error(
            `notification ${abandonedKind} ${assignmentId}: ${errorName}`,
          );
        }
      }
      return next;
    },

    async getReliability(workerId) {
      // 只读查询，每次现算（#897）：不缓存、不写库（多实例约束）。
      // 计算与 grab 的拦截共用 reliabilityOf（#898）。
      return reliabilityOf(workerId);
    },

    async noShowDeadlineFor(workerId, assignmentId) {
      const assignment = await repo.getAssignment(assignmentId);
      if (assignment === undefined || assignment.workerId !== workerId) {
        return undefined;
      }
      const job = await repo.getJob(assignment.jobId);
      if (job === undefined) {
        return undefined;
      }
      return noShowDeadline(job, assignment, await noShowGraceFor(repo, job));
    },

    async getReliabilities(workerIds) {
      // 批量读取（#2818，#3544 改按工人批量端口，#3621 再批掉逐人查询，
      // #3861 批掉 Dispute 败诉的逐人查，#3862 批掉 Recovery 事件的逐人
      // 查）：Assignment 一条查询、按人共用预取列表；放弃分档要的 Job、
      // No-show 撤销集合、Dispute 败诉事件、Recovery 事件各一条批量查询
      // 查出（次数与放弃记录条数、工人数无关）。store 有批量读法时查库
      // 次数是常数；没有时剩下的逐人查询按人数增长、不按全表增长，分批
      // 并发（每批 4 人）限住一个请求同时在跑的查询数——并发请求叠加时
      // 不再占满连接池。
      // 分批是函数内局部常量：不做跨请求限流、不引入模块级状态（多实例
      // 约束）。空数组不读库。reliabilityEventsOf 按 workerId 过滤，
      // 合并列表与改前的整表读等价。
      const unique = [...new Set(workerIds)];
      if (unique.length === 0) {
        return new Map();
      }
      const assignments = await repo.listAssignmentsForWorkers(unique);
      // 从预取列表收集两类共享查询的入参：No-show 行 id（撤销审计表
      // 没有 worker_id，按行 id 查）；放弃记录的 jobId（No-show 行不读
      // Job 分档，与 reliabilityEventsOf 的分支一致）。
      const noShowIds = new Set<string>();
      const abandonedJobIds = new Set<string>();
      for (const assignment of assignments) {
        if (assignment.noShowAt !== undefined) {
          noShowIds.add(assignment.id);
          continue;
        }
        if (assignment.abandonedAt !== undefined) {
          abandonedJobIds.add(assignment.jobId);
        }
      }
      // 没有注入撤销查询的旧桩按「没有撤销」处理（#2692 前的行为）；
      // 没有 No-show 行时不查。
      const overturnedIds =
        noShowIds.size === 0
          ? new Set<string>()
          : ((await ctx.disputes.overturnedNoShowAssignmentIds?.([
              ...noShowIds,
            ])) ?? new Set<string>());
      // 放弃分档要的 Job：去重后整批一次读（缺行时 reliabilityEventsOf
      // 按既有口径跳过该条放弃记录）。
      const jobs = new Map(
        abandonedJobIds.size === 0
          ? []
          : (await repo.getJobsByIds([...abandonedJobIds])).map(
              (job) => [job.id, job] as const,
            ),
      );
      // Dispute 败诉事件（#3861）：store 有批量读法时对全部工人一次查出
      //（一条查询），reliabilityEventsOf 从预取结果按人取用、不再逐人
      // 查。没有批量读法时（只带 lossEventsForWorker 的旧桩、没注入
      // Dispute 存储的缺省兜底）不设这一项，照旧逐人查、结果不变——所以
      // 按可选方法调用，查不到批量结果不能当成「没有事件」。
      const lossEvents = await ctx.disputes.lossEventsForWorkers?.(unique);
      // Recovery 事件（#3862）同理：store 有批量读法时对全部工人一次查
      // 出，没有时不设这一项、照旧逐人查——按可选方法调用，查不到批量
      // 结果不能当成「没有事件」。
      const recoveryEvents =
        await ctx.recoveries.recoveryEventsForWorkers?.(unique);
      const prefetched: ReliabilityPrefetched = {
        jobs,
        overturnedIds,
        ...(lossEvents === undefined ? {} : { lossEvents }),
        ...(recoveryEvents === undefined ? {} : { recoveryEvents }),
      };
      // 两类事件都已预取时，逐人计算不再有任何查库（Assignment、撤销
      // 集合、Job、败诉与 Recovery 事件都取自预取结果），没有要限住的
      // 并发查询：整批一次算完、不再分批（#3862）。否则（store 没有批量
      // 读法的旧桩、没注入存储的缺省兜底）照旧每批 4 人并发：一个请求
      // 同时在跑的逐人查询不超过 4 组（#3621）。
      // 某批失败时后面的批不再启动，仍是第一个错误整体 reject。
      const batchSize =
        lossEvents !== undefined && recoveryEvents !== undefined
          ? unique.length
          : 4;
      const results: Array<readonly [string, ReliabilityAssessment]> = [];
      for (let start = 0; start < unique.length; start += batchSize) {
        const batchResults = await Promise.all(
          unique.slice(start, start + batchSize).map(async (workerId) => {
            return [
              workerId,
              await reliabilityOf(workerId, assignments, prefetched),
            ] as const;
          }),
        );
        results.push(...batchResults);
      }
      return new Map(results);
    },

    async reliabilityDetailFor(workerId) {
      // 只读查询（#2820）：目标校验照 workerBanHistory（requireBanTarget：
      // 形状 / 不存在 / 不是 Worker 都报 invalid_worker，路由统一 404）。
      // 事件收集与 getReliability 共用 reliabilityEventsOf，查库次数相同。
      const id = await requireBanTarget(repo, workerId);
      const { events, overturnedNoShows } = await reliabilityEventsOf(id);
      const now = clock.now();
      return {
        assessment: reliabilityFor(events, now),
        // 与 factors 同一个 90 天窗口（共用 withinReliabilityLookback），
        // 窗口外撤销过的 No-show 不再带到运营页明细里。
        overturnedNoShows: overturnedNoShows.filter((row) =>
          withinReliabilityLookback(row.noShowAt, now),
        ),
      };
    },

    async grabBlockersFor(workerId, jobId, opts) {
      // 只读评估（#746）：不缓存、不写库、不发通知（多实例约束）。
      // tierMemo 只活在一个请求里（#1050），不跨请求。
      return grabBlockersOf(workerId, jobId, opts?.tierMemo);
    },

    async proposeVariation(workerId, assignmentId, input) {
      const current = await repo.getAssignment(assignmentId);
      if (current === undefined) {
        throw new Error(`assignment ${assignmentId} not found`);
      }
      // 只有该 Assignment 的 Worker 能提（#18）：报错文案不带输入值
      if (current.workerId !== workerId) {
        throw new Error(
          `assignment ${assignmentId} cannot receive a variation from worker ${workerId}`,
        );
      }
      // 只在 checkedIn 且没有待批准 Variation 时能提：状态不变、不写入
      if (current.status !== "checkedIn" || hasPendingVariation(current)) {
        throw new Error(
          `assignment ${assignmentId} in status ${current.status} cannot receive a variation`,
        );
      }
      // 输入在写库前整体校验（纯函数）：不合规不产生任何写入
      const validated = validateVariationInput(
        input.amount,
        (input.note as { text?: unknown } | null | undefined)?.text,
      );
      if (!validated.ok) {
        throw new Error(
          `variation input for assignment ${assignmentId} is invalid`,
        );
      }
      // 累计上限（#530 的决定，#642）：已批准 + 待批准 + 本笔只算追加的
      // Job 价格（不含 Service Fee，ADR 0004 价格分列），合计不得超过该
      // Job 的 Job 价格；已拒绝（含超时视为拒绝）不计入。超限在写库前
      // 拒绝：不落库、不发通知。
      const job = await repo.getJob(current.jobId);
      if (job === undefined) {
        throw new Error(`job ${current.jobId} not found`);
      }
      if (variationCapExceeded(job.price, current.variations, validated.amount)) {
        throw new VariationRejectedError("cumulativeCapExceeded");
      }
      // 英文版本（#809 决定 A，#931）：说明原文不是英文时必须带上
      // 非空 noteEn——它是审批与展示时有约束力的版本，拿不到就拒绝
      // 提交而不是降级存原文。只校验非空（trim 后），不套说明的长度
      // 上限与控制字符规则：那是翻译服务的输出，不是自由输入。
      let englishNote: string | undefined;
      if (input.note.lang !== "en") {
        englishNote =
          typeof input.noteEn === "string" ? input.noteEn.trim() : "";
        if (englishNote === "") {
          throw new VariationRejectedError("englishVersionUnavailable");
        }
      }
      const now = clock.now();
      // 不动状态、不记账：追加一条 pending 的 Variation。审批
      // （approveVariation）才会把金额补进 SECURED。条件更新带 variations 条数与 pending
      // 标志：两次并发提出只有一次成功（见 preconditionOf）。
      const next = await repo.transitionAssignment(
        {
          ...current,
          variations: [
            ...current.variations,
            {
              amount: validated.amount,
              status: "pending",
              note: { text: validated.note, lang: input.note.lang },
              ...(englishNote === undefined
                ? {}
                : { noteEn: englishNote }),
              proposedAt: now,
            },
          ],
        },
        preconditionOf("checkedIn", current),
      );
      if (next === undefined) {
        throw new Error(
          `assignment ${assignmentId} is no longer checkedIn without a pending variation`,
        );
      }
      // 提出落地后通知 Requester（#1534 拆 2/9）：Organization 名下 Job
      // 发给 Member 而不是 orgId（ADR 0007）。通知写入失败不影响提出
      // 结果：每个收件人单独兜住，只记一条日志，一个失败不挡后面的
      // 收件人（#536，决定见 #468 的评论）。上面的拒绝路径都在条件
      // 更新之前，走到这里才发：被拒时不发通知。
      // 查收件人本身也兜住（#3890，同 #3874 的 Grab）：它在条件更新提交
      // 之后，高并发下撞上连接池超时 / 锁超时时 Variation 已经 pending——
      // 往外抛会让 Worker 看到提出失败。口径同 publish 失败：只记
      // error.name。
      let recipients: string[];
      try {
        recipients = await recipientsFor(
          ctx,
          current.requesterId,
          current.jobId,
        );
      } catch (error) {
        const errorName = error instanceof Error ? error.name : typeof error;
        console.error(
          `notification variationProposed ${assignmentId}: ${errorName}`,
        );
        return next;
      }
      for (const userId of recipients) {
        try {
          await notifier.publish(userId, {
            kind: "variationProposed",
            jobId: current.jobId,
            assignmentId,
          });
        } catch (error) {
          const errorName = error instanceof Error ? error.name : typeof error;
          console.error(
            `notification variationProposed ${assignmentId}: ${errorName}`,
          );
        }
      }
      return next;
    },

    async submitCompletionEvidence(workerId, assignmentId, input) {
      const now = clock.now();
      const current = await repo.getAssignment(assignmentId);
      if (current === undefined) {
        throw new Error(`assignment ${assignmentId} not found`);
      }
      // checkedIn 首次提交，或 rejected 后 Rework 重交（#102）
      if (
        (current.status !== "checkedIn" && current.status !== "rejected") ||
        current.workerId !== workerId
      ) {
        throw new Error(
          `assignment ${assignmentId} in status ${current.status} cannot receive completion evidence from worker ${workerId}`,
        );
      }
      // 未超时的 pending Variation 不能提交完工（#18 原 AC1）：追加金额
      // 还没定，完工金额无从算起。拒绝时不产生任何写入（不上传照片、
      // 不推进状态、不记账）。已超时的见下面转移前的「视为拒绝」。
      if (hasPendingVariation(current) && !isVariationExpired(current, now)) {
        throw new Error(
          `assignment ${assignmentId} has a pending variation; completion evidence cannot be submitted until it is responded to`,
        );
      }
      // 完工说明先过 Core 层校验（#753）：必须在照片校验、上传和推进
      // 状态之前——表单层之外还有别的入口直调 Core（seed、脚本），说明
      // 的形状与底线（非空、除 TAB/LF/CR 外无控制字符）不能只靠表单把
      // 关。口径见 app/core/completion-note.ts（同 Variation 说明，
      // 多行放行；Core 不设长度上限）。
      validateCompletionNote(input.note);
      // 完工照片先过类型与张数上限校验（#138）：必须在下限检查、拍摄
      // 时间核对、定位解析和上传之前——伪造形状的 photos 若漏到
      // input.photos.length 或上传循环，会 TypeError 或留下孤儿照片。
      validateCompletionPhotos(input.photos);
      // 完工照片按发布时的 Category 快照检查最少张数（#405，
      // GLOSSARY「Completion Evidence」）：不足整单拒绝，不上传照片、
      // 不推进状态；旧 Job 没有 category 快照时按默认下限
      // DEFAULT_MIN_PHOTOS（与预置 Category 的 minPhotos 同一常量）。
      const job = await repo.getJob(current.jobId);
      if (
        input.photos.length < (job?.category?.minPhotos ?? DEFAULT_MIN_PHOTOS)
      ) {
        throw new EvidenceRejectedError("tooFewPhotos");
      }
      // 拍摄时间在定位校验、上传之前核对（#409）：被拒时不留任何写入。
      // Rework 重交可能离 Grab 已好几天，期间只看 grabbedAt 下界，不用
      // Job 的 Time Window。核对过的拍摄时间按下标收好（#412），随 ref
      // 一起写进 evidence。
      const photoCapturedAt = rejectInvalidCapture(input.photos, {
        grabbedAt: current.grabbedAt,
        now,
      });
      // 定位在上传照片、推进状态前校验（#165）：非法时不留任何写入
      const location =
        input.location === undefined
          ? undefined
          : normalizeGeoFix(input.location, now);
      const photoRefs: string[] = [];
      for (const photo of input.photos) {
        photoRefs.push(await putPhoto(photos, photo));
      }
      // 超时还没被 advanceToNow 推进的 pending 在同一次转移里先关掉
      // （#811，口径同免责退出 #402 decided 第 1 条）：槽位名下有 Variation
      // Top-up（不论 pending 还是已被 confirmTopUp 退回，#3910）说明发单方
      // 已批准但窗口内没到账，写 expiredUnpaid（VAR-009，#3688），否则
      // 只是没回应，写 rejected——与到期推进（autoRejectVariationDue）
      // 同一个判定，不因走的入口不同落成不同状态。条件更新按读到的
      // 快照（preconditionOf 用 current，带 variationPending），与并发的
      // 批准 / 拒绝互斥。Rework 重交（rejected）不会有 pending，这里恒为
      // current 本身。
      const closingPending = hasPendingVariation(current);
      const topUpsByJob = closingPending
        ? await loadTopUpsForClosingVariations(ctx, [current.id], [
            current.jobId,
          ])
        : undefined;
      const expiredUnpaid =
        topUpsByJob !== undefined && hasVariationTopUpFor(current, topUpsByJob);
      const base = closingPending
        ? respondToLatestVariation(
            current,
            expiredUnpaid ? "expiredUnpaid" : "rejected",
            now,
          )
        : current;
      const next = await repo.transitionAssignment(
        {
          ...base,
          status: "evidenceSubmitted",
          evidence: {
            photoRefs,
            photoCapturedAt,
            note: input.note,
            submittedAt: now,
            ...(location === undefined ? {} : { location }),
          },
          // 重交（含 Rework）开始新一轮提交：提醒尝试次数清零（#1777），
          // 否则带着上一轮的次数可能永远不再提醒
          acceptanceReminderAttempts: 0,
        },
        preconditionOf(current.status, current),
      );
      if (next === undefined) {
        throw new Error(
          `assignment ${assignmentId} is no longer ${current.status}`,
        );
      }
      // 就地关闭的那条 Variation 名下待补付 Top-up 同步作废（#2349，
      // 与超时推进 #2278、手动拒绝同一口径）：只有这次转移里关过
      // pending 才有待补付可作废，Rework 重交（rejected 后再交）不走进
      // 来。复用上面判定时查到的那份快照；查 Top-up 失败时没有快照，
      // 已经告警过，留 pending 不再作废。放在通知之前、helper 不抛错
      // （失败只发告警）：作废失败不影响提交凭证与后面的通知。
      if (closingPending) {
        if (expiredUnpaid) {
          // 到期未付款通知双方（自己兜住异常），排在下面的完工通知之前
          await publishVariationExpiredUnpaid(ctx, next);
        }
        if (topUpsByJob !== undefined) {
          await cancelRejectedVariationTopUps(ctx, [next], topUpsByJob);
        }
      }
      // 提交（含 Rework 重交）落地后通知 Requester（#104 验收标准①）；
      // Organization 名下 Job 发给 Member 而不是 orgId（#187）。通知
      // 写入失败不影响提交结果：每个收件人单独兜住，只记一条日志，
      // 一个失败不挡后面的收件人（#536，决定见 #468 的评论）。
      // 查收件人本身也兜住（#3890，同 #3874 的 Grab）：它在条件更新提交
      // 之后，高并发下撞上连接池超时 / 锁超时时凭证已经提交——往外抛会让
      // Worker 看到提交失败。口径同 publish 失败：只记 error.name。
      let recipients: string[];
      try {
        recipients = await recipientsFor(
          ctx,
          current.requesterId,
          current.jobId,
        );
      } catch (error) {
        const errorName = error instanceof Error ? error.name : typeof error;
        console.error(
          `notification evidenceSubmitted ${assignmentId}: ${errorName}`,
        );
        return next;
      }
      for (const userId of recipients) {
        try {
          await notifier.publish(userId, {
            kind: "evidenceSubmitted",
            jobId: current.jobId,
            assignmentId,
          });
        } catch (error) {
          const errorName = error instanceof Error ? error.name : typeof error;
          console.error(
            `notification evidenceSubmitted ${assignmentId}: ${errorName}`,
          );
        }
      }
      return next;
    },

    getAssignment(id) {
      return repo.getAssignment(id);
    },

    rateAssignment(input) {
      // 转调 core（#587）：规则全在 app/core/rating.ts，这里只补上
      // Marketplace 组装层的 Dispute 记录读取（ctx.disputes）与评分
      // 时间（ctx.clock，#977）。
      return coreRateAssignment(repo, ctx.disputes, clock, input);
    },

    getRating(assignmentId, raterSide) {
      return repo.getRating(assignmentId, raterSide);
    },

    async getAssignmentForJob(jobId) {
      // 只取在用的那条（接口注释）：abandonedAt 有值的是被放弃的旧
      // 记录，重新 Grab 后另有新的一条在用。No-show 后重新放出再被
      // Grab（#2598 放宽唯一索引）时，No-show 行和新 Grab 行都没写
      // abandonedAt，按 currentAssignmentForJob 取最后一条（#3063：
      // 取第一条会把新 Worker 当成「别人的单」，详情页 404）。
      // 按 Job 一次读（#3299，一条查询、不随全表增长）；
      // currentAssignmentForJob 取最后一条的规则不变，
      // listAssignmentsForJobs 按 seq 升序返回，与整表读的顺序口径一致。
      return currentAssignmentForJob(
        await repo.listAssignmentsForJobs([jobId]),
        jobId,
      );
    },

    async workerHasAssignmentOnJob(workerId, jobId) {
      // 含所有状态（接口注释）：放弃行、No-show 行都算「本人有过」。
      return (await repo.listAssignmentsForWorker(workerId)).some(
        (assignment) => assignment.jobId === jobId,
      );
    },
  };
}
