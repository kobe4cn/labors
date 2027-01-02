// Assignment 领域类型与 AssignmentRepository（#466 从 ports.ts 拆出）。

import type { NewLedgerEntry } from "../ledger";
import type { Cents } from "../money";
import type { GeoFix, LocalizedText, TimeWindow } from "./common";
import type { Job } from "./job";

/**
 * Assignment 的状态流转（GLOSSARY：Assignment）：
 * grabbed → checkedIn（Check-in）→ evidenceSubmitted（Completion Evidence）
 * ⇄ rejected（Rework：打回后重交再回 evidenceSubmitted）
 * → accepted（Acceptance）；
 * rejected / evidenceSubmitted → disputed（Dispute，等 Operator 裁决，见 #22）；
 * checkedIn →（最后一条 Variation 被拒绝后）withdrawn，终态（#402 的
 * withdrawAfterRejectedVariation：免责退出，Job 同时转 cancelled，#963）；
 * grabbed / checkedIn →（Abandonment，Worker 放弃履约）withdrawn +
 * abandonedAt，终态（#631 的 abandon，见 AssignmentCommands）。
 */
export type AssignmentStatus =
  | "grabbed"
  | "checkedIn"
  | "evidenceSubmitted"
  | "rejected"
  | "accepted"
  | "disputed"
  | "withdrawn";

/**
 * Variation 的状态（GLOSSARY：Variation）：Worker 提出后 pending，
 * Requester 批准 / 拒绝后终态。批准时仍是 pending、只记一笔待补付
 * Top-up，到账才改 approved（ADR 0018）；回应窗口内没到账的自动关闭为
 * expiredUnpaid（#3760，写入逻辑在 #3762），业务处理同 rejected。免责退出（#402）不新增 withdrawn 状态：最后一条保持
 * rejected，退出只写该条的 withdrawnAt。同一 Assignment 的 variations
 * 里只有最后一条可能是 pending——有待批准项时不允许再提、也不允许
 * 提交完工。
 */
export type VariationStatus =
  | "pending"
  | "approved"
  | "rejected"
  | "expiredUnpaid";

/**
 * 发布后追加金额的申请（GLOSSARY：Variation）；提出在 #18（本票），
 * 审批在后续票。说明是用户内容，照 CompletionEvidence.note 用
 * LocalizedText 保存原文和原文语言。
 */
export interface Variation {
  amount: Cents;
  status: VariationStatus;
  note: LocalizedText;
  proposedAt: Date;
  /**
   * 原文不是英文时的英文译文（#809、#931）：有约束力的版本，
   * 提出（proposeVariation）时就写入，审批与后续读取都以它为准；
   * 原文是英文时无此键。
   */
  noteEn?: string;
  /** 批准 / 拒绝的时刻；仍为 pending 时无此键。 */
  respondedAt?: Date;
  /**
   * Worker 被拒后免责退出的时刻（#402）：由 withdrawAfterRejectedVariation
   * 写在最后一条 Variation 上（同一次转移里把 Assignment 置为 withdrawn
   * 并记 Call-out Fee / Refund 两笔账）；页面展示在 #403。同样只有
   * 退出后才出现。
   */
  withdrawnAt?: Date;
}

/** Worker 提交的完工证据（GLOSSARY：Completion Evidence）。 */
export interface CompletionEvidence {
  photoRefs: string[];
  /**
   * 每张完工照片的拍摄时间（#412）：与 photoRefs 按下标一一对应，
   * 提交时已通过 checkCapturedAt 核对（#409）。旧数据没有这个键，
   * 读路径要容忍 undefined。
   */
  photoCapturedAt?: Date[];
  note: LocalizedText;
  submittedAt: Date;
  /** 提交时的浏览器定位（#165）：未提供时无此键。 */
  location?: GeoFix;
}

/**
 * Requester 的一次打回记录（GLOSSARY：Rework）：理由是用户内容，
 * 照 CompletionEvidence.note 用 LocalizedText 保存原文和语言。
 */
export interface Rejection {
  reason: LocalizedText;
  photoRefs: string[];
  rejectedAt: Date;
  /**
   * 打回时那一版 evidence 的照片 ref 快照（#321）：返工重交会整个
   * 覆盖 evidence，历史完工照片靠这里保留引用。旧数据没有这个键，
   * 读路径要容忍 undefined。
   */
  evidencePhotoRefs?: string[];
  /**
   * 打回时那一版 evidence 的提交时刻（#3327）：重交会覆盖
   * evidence.submittedAt，「每次提交完工凭证都出行」的历史行靠这里。
   * 旧数据没有这个键（已被覆盖的提交时刻补不回），读路径要容忍
   * undefined。
   */
  evidenceSubmittedAt?: Date;
  /**
   * 打回的操作成员（#3796，ACC-021）的 userId：企业单是动手的那位
   * Member，个人单是发单方本人。Job 归 Organization 所有，Assignment
   * 的 requesterId 存的是 orgId（ADR 0007），成员要另外记在这里。旧
   * 数据没有这个键，读回不带，显示时回落企业名（#3797）。
   */
  rejectedBy?: string;
}

/**
 * 定位清理时保留的距离档（#3325 第 7 项，GLOSSARY：Data Retention）：清理
 * 坐标那一刻按当时还存着的两边坐标算好落库。只有「有精确坐标」的相
 * 才有真实档位；suburb 中心点估算或无对比点按 ADR 0017 不做判定，
 * 清理时记 unavailable（不猜距离）。
 */
export type DistanceBand = "within500m" | "500mTo2km" | "beyond2km" | "unavailable";

/** Job 被某个 Worker Grab 后形成的履约关系（GLOSSARY：Assignment）。 */
export interface Assignment {
  id: string;
  jobId: string;
  workerId: string;
  requesterId: string;
  status: AssignmentStatus;
  grabbedAt: Date;
  /** Check-in 时刻与 Before Photo 引用。 */
  checkedInAt?: Date;
  beforePhotoRef?: string;
  /**
   * #20：多张 Check-in 照片。旧数据只有 beforePhotoRef（本票不改写），
   * 读取用 beforePhotoRefsOf 合并两列；还没有写入命令时无此键。
   */
  beforePhotoRefs?: string[];
  /**
   * #412：Check-in 照片的拍摄时间，与 beforePhotoRefs 按下标一一对应。
   * 旧单值列 beforePhotoRef 没有拍摄时间；Check-in 前无此键。
   */
  beforePhotoCapturedAt?: Date[];
  /** Check-in 时的浏览器定位（#165）：隐私数据，未提供时无此键。 */
  checkInLocation?: GeoFix;
  /**
   * 定位清理时写入的距离档（#3325 第 7 项，1/4）：清理时按当时还
   * 存着的坐标算好落库，让「清理过」和「从未提供」分得开。未清理、
   * 或清理时该相本来就没有定位时无此键（Worker 没给定位的清理后
   * 仍显示「未提供定位」）。
   */
  checkInDistanceBand?: DistanceBand;
  evidenceDistanceBand?: DistanceBand;
  evidence?: CompletionEvidence;
  /** 本票恒为空数组；已批准项在 Acceptance 时计入 Worker 应付。 */
  variations: Variation[];
  /** 打回记录（GLOSSARY：Rework）；从未打回过时为空数组。 */
  rejections: Rejection[];
  /**
   * 进入 Dispute（GLOSSARY：Dispute）的时刻；未进入过则无。进入路径：
   * 第二次打回（#102）、Worker 发起或打回后 48 小时自动（#103）。
   */
  disputedAt?: Date;
  /** 平台向 Requester 发出验收提醒（Acceptance Reminder）的时刻。 */
  reminderSentAt?: Date;
  /**
   * 验收提醒已尝试、但一条都没送达的轮数（#1533）：≥3 视为已放弃；
   * 重新提交证据时清零。省略等于 0，0 读回不放键。
   */
  acceptanceReminderAttempts?: number;
  acceptedAt?: Date;
  /**
   * 验收方式（#3318）：acceptance 写入，manual（发单方手动验收）或
   * auto（72h 窗口自动验收）。旧数据没有这个键，读回不带，事件
   * 记录按 72h 窗口推断显示。
   */
  acceptanceMethod?: "manual" | "auto";
  /**
   * 验收的操作成员（#3796，ACC-021）的 userId，口径同 Rejection.rejectedBy。
   * 只有发单方手动验收才写；72h 自动验收没有操作成员，不写。旧数据
   * 没有这个键，读回不带，显示时回落企业名（#3797）。
   */
  acceptedBy?: string;
  /**
   * 重新放出时刻（#3318）：No-show 后这条 Assignment 被重新放出
   *（reopenAfterNoShow）的时刻，一条 Assignment 至多被放出一次。
   * 旧数据没有这个键，读回不带，事件记录只显示 job.reopenedAt 那条。
   */
  reopenedAt?: Date;
  /**
   * Abandonment（#19、#629）的时刻：仅 Abandonment 写入；有值即这条
   * Assignment 进入 withdrawn 的原因是 Abandonment。旧数据没有这个
   * 值，读回不带这个键（有值时不占 Job 的唯一索引位，Job 可再被
   * Grab；No-show 的 noShowAt 有值时同样不占位，#2555）。
   */
  abandonedAt?: Date;
  /**
   * No-show 判定时刻（#2546，GLOSSARY「No-show」、ADR 0022）：有值即
   * 这条 Assignment 因 No-show 进入 withdrawn（Time Window 开始 + 该
   * Category 宽限分钟数已过仍未 Check-in）。与 abandonedAt 互斥：
   * No-show 不写 abandonedAt，Job 保持 grabbed 等 Requester 处理。
   * 没有值时读回不带这个键。
   */
  noShowAt?: Date;
  /**
   * 自动抢到（Auto Grab）的成交时刻（ADR 0014「上限和间隔怎么算」，
   * #1997）：claimJob 带 { auto: true } 时写入，手动 Grab 不写、读回
   * 无此键。每天上限和两单最小间隔只按有这个时刻的单计数，状态推进
   * （含放弃转 withdrawn）不改它。
   */
  autoGrabbedAt?: Date;
}

/**
 * 条件更新 Assignment 的前置条件（transitionAssignment /
 * transitionAssignmentWithEntries）：存储里该 id 的 Assignment 必须
 * status 与 rejections 条数都同调用方读到的快照一致才算「没被并发
 * 推进」。只比 status 不够：Rework 让状态能转一圈回到原值
 * （evidenceSubmitted → rejected → evidenceSubmitted），要把 rejections
 * 条数一起比，条件更新才认得出这种并发覆盖（#102 review：ABA）。
 * Variation（#18）加两个字段：variations 条数挡住「同一快照上两次
 * 提出，第二次把第一笔悄悄覆盖」；最后一条是否 pending 挡住
 * 「读快照时还没有待批准项、落库前别人提了一笔」——否则待批准期间
 * 禁止提交完工的判断会被旧快照绕过。
 */
export interface AssignmentPrecondition {
  status: AssignmentStatus;
  /** 调用方读到的快照里 rejections 的条数。 */
  rejections: number;
  /** 调用方读到的快照里 variations 的条数。 */
  variations: number;
  /** 快照里最后一条 Variation 是否 pending（variations 为空时 false）。 */
  variationPending: boolean;
  /**
   * 快照里 disputedAt 是否已设（#659 review：ABA）。Rework 裁决把
   * Assignment 从 disputed 送回 rejected、rejections 条数不变，只多了
   * disputedAt；不比这一项，Dispute 前读到的 rejected 旧快照还能推进
   * （再发起一次 Dispute，违反「至多一次 Dispute」），或整体覆盖把
   * disputedAt 清空。放在端口层而不是只给 raiseDispute / autoDisputeDue
   * 加条件，所有拿旧快照的条件写入都一并挡住。
   */
  disputed: boolean;
}

/**
 * 评分的哪一方（GLOSSARY「Rating」）：Worker 给 Requester 的分是
 * worker，Requester 给 Worker 的分是 requester。
 */
export type RatingSide = "worker" | "requester";

/**
 * 一条评分（#480）：Assignment 进入 accepted 后，Worker 与 Requester
 * 各能给对方打一次 1–5 的整数分，提交后不能改。Worker 给 Requester 的
 * 分记在 Job 的 requesterId 名下（Organization 名下的 Job 就是 orgId），
 * rateeId 就是这个被评方 id。
 */
export interface Rating {
  id: string;
  assignmentId: string;
  raterSide: RatingSide;
  /** 评分一方：worker 侧是用户 id，requester 侧是 requesterId（用户 id 或 orgId）。 */
  raterId: string;
  /** 被评方 id：worker 评分时是 Assignment 的 requesterId，反之是 workerId。 */
  rateeId: string;
  /** 1–5 的整数；入库前过 parseRatingScore，表结构另有 CHECK 兜底。 */
  score: number;
  createdAt: Date;
}

/** saveRating 的输入；id 由仓库分配（同 Job / Assignment 的约定）。 */
export type NewRating = Omit<Rating, "id">;

/**
 * Worker 的四档 Tier（#481，GLOSSARY「Tier」）：从低到高，newcomer
 * 恒满足；certified 还要求持有任一有效 Credential（isCredentialValid）。
 */
export type Tier = "newcomer" | "skilled" | "senior" | "certified";

/**
 * 一档 Tier 的晋升条件与并发上限（#481）：Worker 的 Tier 是条件全部
 * 满足的最高一档。minAverageRating 为 null 表示这档不看平均分；
 * maxConcurrentAssignments 的执行（Grab 时按 Tier 限并发）在后续子票。
 */
export interface TierRule {
  tier: Tier;
  /** 最少完成（accepted）单数。 */
  minCompletedJobs: number;
  /** 最低平均分（1–5，一位小数，对齐 numeric(2,1) 列）；null 不看平均分。 */
  minAverageRating: number | null;
  /** 是否要求持有 Credential。 */
  requiresCredential: boolean;
  /** 并发（进行中）Assignment 上限。 */
  maxConcurrentAssignments: number;
}

/**
 * Worker 的 Tier 输入统计（#481）：completedJobs 是 status 为 accepted
 * 的 Assignment 数；平均分与条数只统计 raterSide = "requester" 的评分
 * （Requester 给 Worker 的分，#977 起不再与 ratingSummaryFor 同源）。
 */
export interface WorkerTierStats {
  completedJobs: number;
  averageRating: number | null;
  ratingCount: number;
}

/**
 * saveRating 时该 Assignment 的这一方已经评过（含并发下撞
 * (assignment_id, rater_side) 唯一约束）。调用方（app/core/rating.ts）
 * instanceof 之外按 name 兜底判断（测试的双模块注册表下 class 不同，
 * 现象同 isRatingRejectedError）。
 */
export class RatingAlreadyExistsError extends Error {
  constructor() {
    super("saveRating: this side has already rated the assignment");
    this.name = "RatingAlreadyExistsError";
  }
}

/**
 * 运营 Job 列表页（STR-015，#3086）的筛选字面量联合。core 不依赖 app
 * 层，所以在这里定义而不是从 app/operator/job-rows.ts import；语义与
 * 那边的 OperatorJobFilter 一致（#3087 接路由时由它转换 URL 参数）。
 */
export type OperatorJobsFilter = "all" | "open" | "inProgress";

/** listOperatorJobsPage 每页条数上限（页大小来自 URL，必须有上限）。 */
export const MAX_OPERATOR_JOBS_PAGE_LIMIT = 200;

/**
 * 校验 listOperatorJobsPage 的查询参数：filter 必须是三种字面量之一，
 * limit 必须是 1 到 MAX_OPERATOR_JOBS_PAGE_LIMIT 的整数，offset 必须是
 * 非负整数，否则抛 RangeError。Fake 与 PostgreSQL 两个实现开头都调用
 * 它（写法照 assertNotificationPageLimit），保证边界上行为一致；#3087
 * 的路由按 parseStatusFilter 先把 URL 参数转成 filter，这里再挡一道。
 */
export function assertOperatorJobsPageQuery(opts: {
  filter: OperatorJobsFilter;
  limit: number;
  offset: number;
}): void {
  if (
    opts.filter !== "all" &&
    opts.filter !== "open" &&
    opts.filter !== "inProgress"
  ) {
    throw new RangeError(
      'listOperatorJobsPage 的 filter 必须是 "all" | "open" | "inProgress"',
    );
  }
  if (
    !Number.isInteger(opts.limit) ||
    opts.limit < 1 ||
    opts.limit > MAX_OPERATOR_JOBS_PAGE_LIMIT
  ) {
    throw new RangeError(
      `listOperatorJobsPage 的 limit 必须是 1 到 ${MAX_OPERATOR_JOBS_PAGE_LIMIT} 的整数`,
    );
  }
  if (!Number.isInteger(opts.offset) || opts.offset < 0) {
    throw new RangeError("listOperatorJobsPage 的 offset 必须是不小于 0 的整数");
  }
}

/**
 * listLatestJobsForWorkers 的一项（#2259）：Worker 给 owner 做过的最近
 * 一张 Job。requesterId 只给服务端选标记 owner 用，不下发给页面。
 */
export interface LatestJobForWorker {
  jobId: string;
  title: string;
  grabbedAt: Date;
  /** Job 的所属方（个人 Job 是 owner 本人，Organization Job 是 orgId，#3708）。 */
  requesterId: string;
}

/** Assignment 的持久化，含原子 Grab 与条件推进（#466 从 Repository 拆出）。 */
export interface AssignmentRepository {
  /**
   * 原子 Grab（ADR 0005）：只有 Job 仍为 open 时才置为 grabbed
   * 并建出 Assignment 返回；否则返回 undefined。
   * #479 起 Worker 有进行中（IN_PROGRESS_STATUSES）且 Time Window 与
   * 这张 Job 重叠（半开区间）的 Assignment 时抛 GrabRejectedError
   *（code timeWindowOverlap），Job 保持 open；检查与占单在同一个原子
   * 段里，同一 Worker 并发抢两张重叠单只有一张成功。
   * #482 起可选传 limits：该 Worker 进行中（IN_PROGRESS_STATUSES）
   * Assignment 数 >= maxConcurrent 时抛 GrabRejectedError（code
   * concurrencyLimit），同样在原子段里检查、抛错回滚；不传就不限
   * 并发。两个检查的顺序固定为先重叠、再并发上限（契约用例锁定）。
   * #854 起可选传 expectedPrice（Worker 看到的价格）：与 Job 当前
   * price 不等时抛 GrabRejectedError（code priceChanged），抛错回滚、
   * Job 保持 open、不建 Assignment——改价插不进「读到价格」和「占单」
   * 之间。检查也在原子段里，顺序固定为 open → banned → priceChanged
   * → 重叠 → 并发上限（契约用例锁定）；不传就不比价。
   * #1962（Ban 2b-1）起 open 之后还查 Ban：有生效中的 Ban（到期按
   * 入参 at，expiresAt ≤ at 算已到期）就抛 GrabRejectedError（code
   * banned）。与下 Ban 并发时按谁先提交来裁定：Grab 先提交、Ban 随后
   * 生效，这单已有 Assignment、照常做完；Ban 先提交则 Grab 被拒——
   * 不会出现「Ban 已生效、Grab 仍成功」。
   * #1997 起可选传 opts：{ auto: true } 表示调度进程代抢的自动成交
   * （ADR 0014），建出的 Assignment 带 autoGrabbedAt = at；不传或
   * auto 不为 true 是手动 Grab，不写。两个实现的其他检查与置位顺序
   * 完全一致，auto 只影响这一列。
   * #6 的 PostgreSQL 适配器用带条件的 UPDATE 实现同一语义。
   */
  claimJob(
    jobId: string,
    workerId: string,
    at: Date,
    limits?: { maxConcurrent: number },
    expectedPrice?: Cents,
    opts?: { auto?: boolean },
  ): Promise<Assignment | undefined>;
  getAssignment(id: string): Promise<Assignment | undefined>;
  /**
   * 条件更新 Assignment（ADR 0005）：只有存储里该 id 的 Assignment 当前
   * 满足 expected（status 与 rejections 条数都一致）时才用 next 整体
   * 覆盖并返回新值；已被并发推进或 id 不存在时返回 undefined。
   * #6 的 PostgreSQL 适配器用带条件的 UPDATE 实现同一语义。
   */
  transitionAssignment(
    next: Assignment,
    expected: AssignmentPrecondition,
  ): Promise<Assignment | undefined>;
  /**
   * 条件更新 Assignment，并在同一事务里追加多笔账本条目（#18：原来
   * 一次只能记一笔，Variation 批准的「补付 + Service Fee」等多笔记账
   * 要原子落库）：只有该 id 的 Assignment 当前满足 expected（同
   * transitionAssignment）时才用 next 整体覆盖并追加 entries，两步
   * 要么都落库、要么都不落库（账本写入失败时状态更新一起回滚，重试
   * 可从原状态重做，不会留下「已验收但没记账」）。已被并发推进或
   * id 不存在时什么都不写、返回 undefined。Acceptance 的
   * 「evidenceSubmitted → accepted + 记 Acceptance 账」必须走它（#99）；
   * PostgreSQL 适配器用一个事务（同一连接）实现。
   */
  transitionAssignmentWithEntries(
    next: Assignment,
    expected: AssignmentPrecondition,
    entries: NewLedgerEntry[],
  ): Promise<Assignment | undefined>;
  /**
   * Variation Top-up 的到账生效（#1989，ADR 0018「到账再生效」）：在
   * 同一个原子写入里条件更新 Assignment（批准最新一条 Variation，整体
   * 覆盖）、追加多笔账本条目、把这笔 Top-up 从 pending 转 applied。
   * 前提：Top-up 存在、status 是 pending、kind 是 variation、
   * assignmentId 等于 next.id，且该 Assignment 满足 expected（同
   * transitionAssignment）；expected 里最后一条 Variation 必须 pending、
   * 且下标等于 Top-up 的 variationIndex（旧 Variation 被拒后它的 Top-up
   * 晚到，不能批准新提的那条，#2205 代理验收补充）；任一不符就整体不写（Top-up 状态、
   * Assignment、账本都不动）、返回 undefined。Top-up 的 updatedAt 与
   * appliedAt 都写传入的 appliedAt（同 applyTopUpPriceChange，
   * getJobFundingSources 拿 appliedAt 当 effectiveAt，#3779）。同一笔
   * Top-up 第二次调用（webhook 重投）因
   * 已不是 pending 而返回 undefined，不重复记账。ConfirmTopUp 的
   * Variation 分支走它；transitionAssignmentWithEntries 不处理
   * Top-up、applyTopUpPriceChange 只认 price_change，所以单独一条。
   * 不改 Job 价格：Variation 的差额在 Acceptance 计入 Worker 应付
   *（ADR 0004）。PostgreSQL 适配器用一个事务（同一连接）实现，fake
   * 在同步段里完成。
   */
  applyVariationTopUp(
    topUpId: string,
    next: Assignment,
    expected: AssignmentPrecondition,
    entries: NewLedgerEntry[],
    appliedAt: Date,
  ): Promise<Assignment | undefined>;
  /**
   * 条件更新 Assignment，并在同一原子写入里把它的 Job 从 grabbed
   * 转成 jobTo、追加多笔账本条目（#629，Worker Abandonment 的存储
   * 基础，命令是 AssignmentCommands.abandon，#631）：Job 用 next.jobId
   * 定位、前置状态固定 grabbed，Assignment 的条件同
   * transitionAssignment（存储里该条的 job_id 也必须等于 next.jobId），
   * 另外要求存储里这条 Assignment 未放弃（没有 abandonedAt）——已
   * 放弃的旧 Assignment 满足 withdrawn 的常规前置也不能再触发 Job
   * 转移，否则可能把已被别人重新 Grab 的 Job 改回去（#631 拆 4/4）。
   * 任一前置不符（Assignment 不满足 expected、Job 不是 grabbed、
   * id / Job 不存在）就整体不写、返回 undefined——Job 不会被单独改
   * 状态。Abandonment 走它把 Assignment 置为 withdrawn + abandonedAt：
   * Time Window 开始前 Job 回 open（此后别的 Worker 可再 Grab，靠
   * 部分唯一索引 assignments_job_id_live_unique 兜底），开始后
   * jobTo 为 expired、退 Secured Amount 净额（含已批准的 Variation）的账本分录一并落库；免责退出
   * （withdrawAfterRejectedVariation，#963）也走它，jobTo 传
   * "cancelled"：Job 不重新开放、直接终态；PostgreSQL 适配器
   * 用一个事务（同一连接）实现，fake 在同步段里完成。
   * jobPatch（可选，#2658）：Job 转移时一起写的补充字段：reopenedAt
   * （重新放出的时刻）、timeWindowEnd（延长后的结束时间，写进
   * timeWindow.end，#2705）、originalTimeWindowEnd（第一次延长前的
   * 结束时间，#2705）。只在 jobTo 为 "open" 时用——带这个补丁的转移
   * 就是把 Job 放回抢单列表。各键独立可选，不传的键对应的列一概
   * 不动；整个 jobPatch 不传时 Job 只写状态，其他列一概不动。
   */
  transitionAssignmentAndJobWithEntries(
    next: Assignment,
    expected: AssignmentPrecondition,
    jobTo: "open" | "expired" | "cancelled",
    entries: NewLedgerEntry[],
    jobPatch?: {
      reopenedAt?: Date;
      timeWindowEnd?: Date;
      originalTimeWindowEnd?: Date;
    },
  ): Promise<Assignment | undefined>;
  listAssignments(): Promise<Assignment[]>;
  /**
   * 按 ref 反查引用它的 Assignment（#3543，推翻 #236 的代拍板「不加
   * 端口、全表扫描就够」：photos 路由不再整表读取）。匹配五处引用：
   * Check-in 照片两列（beforePhotoRef、beforePhotoRefs）、
   * evidence.photoRefs，以及打回记录的 photoRefs / evidencePhotoRefs。
   * 多条命中返回 seq 最小的一条，不命中返回 undefined。ref 形状不合法
   *（非 36 位小写 UUID，isValidPhotoRef）不查库、返回 undefined。
   */
  findAssignmentByPhotoRef(ref: string): Promise<Assignment | undefined>;
  /** 该 Worker 的全部 Assignment（任何状态，含 withdrawn 与 No-show 行），按 seq 升序（#3299）。一条查询，不随全表增长。workerId 形状不合法返回 []。 */
  listAssignmentsForWorker(workerId: string): Promise<Assignment[]>;
  /** 这些 Job 上的全部 Assignment（任何状态），按 seq 升序（#3299）。一条查询；jobIds 为空不查库，形状不合法的 id 忽略。 */
  listAssignmentsForJobs(jobIds: readonly string[]): Promise<Assignment[]>;
  /** 这些 Worker 的全部 Assignment（任何状态，含 withdrawn 与 No-show 行），按 seq 升序（#3544）。一条查询，不随全表增长；workerIds 为空不查库，形状不合法的 id 忽略、去重后再查。 */
  listAssignmentsForWorkers(
    workerIds: readonly string[],
  ): Promise<Assignment[]>;
  /**
   * 后台到期规则的窄查询（#3540，#3541 接入）：status 在 statuses 里、
   * 或 id 在 ids 里的行，一条 SQL、seq 升序（写入顺序）。ids 命中的行
   * 不受状态限制——任何状态的行都可能因 ids 返回；OR 两侧同时命中的
   * 行只出现一次。statuses 与 ids 都为空不查库、返回 []，形状不合法的
   * id 忽略。规则跑在 exclusive("advance") 的环境事务里，实现只发这条
   * SELECT，内部不再起事务或加锁。
   */
  listAssignmentsByStatusOrIds(
    statuses: readonly AssignmentStatus[],
    ids: readonly string[],
  ): Promise<Assignment[]>;
  /**
   * 定位保留清理的窄查询（#3540，#3542 接入）：已验收（acceptedAt 有
   * 值）且不晚于 acceptedBefore、或 id 在 ids 里的行，一条 SQL、seq 升
   * 序。ids 命中的行不受 acceptedBefore 限制；OR 两侧同时命中的行只
   * 出现一次。acceptedBefore 与 ids 都为空（undefined / []）不查库、
   * 返回 []，形状不合法的 id 忽略。
   */
  listAssignmentsAcceptedBeforeOrIds(
    acceptedBefore: Date | undefined,
    ids: readonly string[],
  ): Promise<Assignment[]>;
  /**
   * 运营奖金候选月的窄查询（#3545）：三类条件 OR 的一条 SQL，取出纯函数
   * 筛选所需的超集，seq 升序（写入顺序）、同时命中的行只出现一次——
   * ① 时间：acceptedAt / noShowAt / abandonedAt 任一落在 [from, to)（当
   * 月完成、当月 No-show、当月放弃的行）；② id 在 ids 里（当月财务确认
   * 的全退 Dispute 对应的行，可能发生在别的月份，不受时间限制）；③
   * jobId 在 jobIds 里（当月有 GUARANTEE 赔付的 Job 的全部历史行——质
   * 保赔付归同 Job 最早 accepted 的那行，早于当月的行也要带回来）。时
   * 间不判 status、保持超集，筛选留给 core 的纯函数。from / to 必传；
   * ids / jobIds 形状不合法的 id 忽略，为空时对应条件不生效。
   */
  listAssignmentsForBonusMonth(opts: {
    from: Date;
    to: Date;
    ids: readonly string[];
    jobIds: readonly string[];
  }): Promise<Assignment[]>;
  /**
   * 运营 Job 列表页（STR-015，#3086）：按筛选分页取 Job，一次带回这
   * 一页 Job 的全部 Assignment（含 abandonedAt 有值的放弃行——#3087
   * 的路由要用 currentAssignmentForRow 重算 hasWorker，少了行会算错）
   * 和符合条件的总条数。数据库里只排序和切页，不再全量读取（STR-015
   * 压测：全量 operatorJobRows 随全表 Job 数增长）。
   * 筛选语义与 app/operator/job-rows.ts 的 operatorJobRows 一致：open
   * 只看 Job 状态；inProgress 要求 Job 是 grabbed 且「当前 Assignment」
   * （同 Job 的最后一条 abandonedAt 为空的行，currentAssignmentForJob）
   * 的状态在 IN_PROGRESS_STATUSES 里——Job 是 grabbed 但当前行是
   * withdrawn（#402 / #19）或已 accepted 时不算，没有 Assignment 行也
   * 不算；all 不过滤。排序 publishedAt 倒序、id 升序（发布同秒时稳定）。
   * assignments 按写入顺序（PG 的 seq）返回，只含本页 Job 的行；没有
   * 本页 Job 时是空数组、不发查询。查库次数固定（PG 三条查询），不随
   * 数据量增长（#1101）。参数先过 assertOperatorJobsPageQuery，非法
   * 抛 RangeError、不查库。
   */
  listOperatorJobsPage(opts: {
    filter: OperatorJobsFilter;
    limit: number;
    offset: number;
  }): Promise<{ jobs: Job[]; assignments: Assignment[]; total: number }>;
  /**
   * 一次查出 autoGrabbedAt >= since 的自动成交（#1997，ADR 0014）：
   * 给每天上限和两单最小间隔的核对用（#1998 接进调度规则）。只含
   * 自动抢到的单，手动 Grab 不在结果里；边界当刻算在内。结果按
   * autoGrabbedAt 升序。查库次数固定（一条查询），不随数据量增长
   * （#1101）。
   */
  listAutoGrabsSince(
    since: Date,
  ): Promise<Array<{ workerId: string; autoGrabbedAt: Date }>>;
  /**
   * 一次查出某 Worker 所有进行中 Assignment 的时间窗（#3115，Availability
   * 6/10）：「只看我有空的」过滤（#3116 接抢单列表入口）与调度规则
   * （#3118）共用，不再走 listAssignments() 全表扫 + 逐条 getJob。只含
   * 该 Worker 状态在 IN_PROGRESS_STATUSES（grabbed / checkedIn /
   * evidenceSubmitted / rejected）里的单——accepted 已交付完，disputed /
   * withdrawn 单子已脱离正常履约，都不再占 Worker 的时间段。结果按
   * seq（写入顺序）升序。查库次数固定（一条查询），不随数据量增长
   * （#1101）。
   */
  listInProgressAssignmentWindows(
    workerId: string,
  ): Promise<
    Array<{
      assignmentId: string;
      jobId: string;
      title: string;
      timeWindow: TimeWindow;
    }>
  >;
  /**
   * 一次查出这些 Job 上放弃过（abandonedAt 有值）的 Worker（#1999，
   * ADR 0014「放弃后回到可抢」）：Job 回 open 后自动分配不再派给
   * 他们，本人仍可手动 Grab。放弃不删行：Assignment 转 withdrawn 并
   * 写 abandonedAt；只按 abandonedAt 筛、不按 status——免责退出
   * （#402）与 Grab 后取消（#19）也是 withdrawn 但不算放弃。查库次数
   * 固定（一条查询），不随数据量增长（#1101）。
   */
  listAbandonedWorkers(
    jobIds: readonly string[],
  ): Promise<Array<{ jobId: string; workerId: string }>>;
  /**
   * No-show 规则（#2546）的候选粗筛，一条查询（#1101：查库次数是常数，
   * 不随全表 Job / Assignment 数增长）：Assignment 仍是 grabbed（没
   * Check-in）、noShowAt 与 abandonedAt 都为空，所属 Job 仍是 grabbed
   * 且 Time Window 开始 <= now（当刻算在内）。精确截止（开始 + 该
   * Category 宽限分钟数；重新放出的 Job 是 grabbedAt + 60 分钟 + 宽限，
   * #2556——重新放出时开始已过，粗筛不会漏）由规则按 noShowDeadline
   * 再算，这里不读宽限。
   * 按 Assignment 写入顺序（PG 的 seq）返回。
   */
  listOverdueGrabbedAssignments(
    now: Date,
  ): Promise<Array<{ assignment: Assignment; job: Job }>>;
  /**
   * 还没处理的 No-show（#2546，供 #2547 之后的 Requester 处理流程
   * 用），一条查询（#1101）：noShowAt 有值、abandonedAt 为空、所属
   * Job 仍是 grabbed，并且同一 Job 上没有比它更新（写入更晚，PG 按
   * seq）的 Assignment——Job 重新放出、被别人 Grab 后，旧的 No-show
   * 行不再被选中。按写入顺序返回。
   */
  listUnresolvedNoShows(): Promise<Array<{ assignment: Assignment; job: Job }>>;
  /**
   * 一次查出这些 Worker 给这位 owner 做过的最近一张 Job（#2259，
   * Requester 的 Favorite / Block 名单页用）：只认 abandonedAt 无值且
   * 属于这位 owner 的 Assignment——个人 Job（requesterId = ownerId），
   * 或 owner 在 Organization 名下发布的 Job（#2263：requesterId ∈
   * orgIds 且 job.publishedBy = ownerId）；Job 状态不限。同一 Worker
   * 有多条时按 grabbedAt 倒序取第一条，同刻按后 Grab 的（PG 的 seq
   * 大者）打平。放弃的那条必须排除，否则名单页按 jobId 撤销标记时会
   * 撤到别的 Worker 的 Job。orgIds 是 owner 当前所属的 Organization
   * 的 id，由调用方按成员关系现查传入（ADR 0007：成员关系每次实时查，
   * 仓库不查成员表，被移出后调用方传入的列表就不含该 Organization，
   * 名下的 Job 随之不算）；为空或不含某个 Organization 时该
   * Organization 的 Job 一律不算。没有 Job 的 Worker 不进结果（Map 里
   * 没有这个键）。一条查询、查库次数不随数据量增长（#1101）。
   * 每项带 requesterId（这张 Job 的所属方：个人 Job 是 ownerId，
   * Organization Job 是 orgId），名单页据此选读写个人还是企业的标记
   * （#3708 起企业单上的标记记在企业名下）。
   */
  listLatestJobsForWorkers(
    ownerId: string,
    workerIds: readonly string[],
    orgIds?: readonly string[],
  ): Promise<Map<string, LatestJobForWorker>>;
  /**
   * 按 (Worker, 所属方) 各取最近一张 Job（#3896）：哪些 Assignment 算、
   * 怎么排序打平都与 listLatestJobsForWorkers 同一口径，区别是同一
   * Worker 在每个所属方下各留一条最近 Job——个人方（内层 key 是
   * ownerId）与每个本人发布过 Job 的 Organization（内层 key 是 orgId）
   * 互不挤占。名单页的企业标记挂「本人在该 Organization 名下发布的最近
   * 一张」：旧方法每位 Worker 只留全局最近一张，Worker 后来又接了本人
   * 的个人单时企业那一方就查不到，这一行会从名单页消失（#3710 备注）。
   * 外层 Map 的 key 是 workerId，内层是所属方 id（即
   * LatestJobForWorker.requesterId）；某个所属方下没有 Job 时内层没有
   * 这个键，没有 Job 的 Worker 不进结果。一条查询、查库次数不随数据量
   * 增长（#1101）。
   */
  listLatestJobsForWorkersByOwner(
    ownerId: string,
    workerIds: readonly string[],
    orgIds?: readonly string[],
  ): Promise<Map<string, Map<string, LatestJobForWorker>>>;
  /**
   * 清掉这批 Assignment 的两组定位（#462 定位保存期限）：Check-in 的
   * checkInLocation 与 Completion Evidence 的 evidence.location（存储里
   * 共 8 列），照片、状态、金额、acceptedAt 等其他字段一概不动。
   * 返回其中原来确实有定位的条数，所以对同一批 id 重复调用返回 0。
   *
   * bands（#3325 第 7 项，1/4）可选：按 assignment id 给出清理时要
   * 留下的距离档。不传或空 Map 时行为与不传完全一致；只写本次确实
   * 清掉定位的行（本来就无定位的行连距离档也不写，保持「未提供」
   * 的口径）；某相未给值则该相的距离档列不动。
   */
  clearAssignmentLocations(
    ids: readonly string[],
    bands?: ReadonlyMap<string, { checkIn?: DistanceBand; evidence?: DistanceBand }>,
  ): Promise<number>;
  /**
   * 保存一条评分（#480）：同一 Assignment 的同一方（raterSide）只能
   * 评一次，重复（含并发下撞唯一约束）抛 RatingAlreadyExistsError。
   * 本票只有 core 的 rateAssignment 调它，分数、双方身份的校验都在
   * 那一层做，仓库只管存与去重。
   */
  saveRating(rating: NewRating): Promise<Rating>;
  /**
   * 被评方的评分聚合（#480，Tier 计算的输入）：average 无评分时为
   * null，count 无评分时为 0；不返回评分人 id（对被评方只暴露平均分
   * 与条数）。不按 raterSide 过滤，正确性依赖一个前提（#711 起在此
   * 写明，人已决定不改签名，见 #711 的 Decisions）：rateeId 的命名
   * 空间按角色互斥——Requester / Organization id 与 Worker id 不重叠，
   * 一个 rateeId 只可能是其中一种角色，聚合到的必然是评给该角色的分。
   * Worker 侧的 Tier 统计（workerTierStats）#977 起不复用本方法、自行
   * 只统计 raterSide = "requester" 的评分，本方法继续服务页面的评分
   * 汇总。以后若出现同一用户既当 Requester 又当 Worker，须加 side
   * 参数显式区分（届时另开票）。
   */
  ratingSummaryFor(rateeId: string): Promise<{
    average: number | null;
    count: number;
  }>;
  /**
   * 批量版（#3299）：rateeId → 聚合；每个传入 id 都有一项（无评分为
   * { average: null, count: 0 }），重复 id 合并成一项，非法形状的 id
   * 按无评分返回、不抛错（同 ratingSummaryFor）。一条查询，数值口径
   * 与逐个 ratingSummaryFor 一致。rateeId 的命名空间前提（Requester /
   * Organization id 与 Worker id 互斥）同 ratingSummaryFor。
   */
  ratingSummariesFor(
    rateeIds: readonly string[],
  ): Promise<Map<string, { average: number | null; count: number }>>;
  /**
   * 读某一方对某张 Assignment 的评分（#588，页面显示「已评分」用）：
   * 已评分返回该条 Rating（含 raterId / rateeId，给页面只下发 score），
   * 未评分、Assignment 不存在、另一方评过而这方没评都返回 undefined。
   * id 形状不过 isPlausibleId 或 raterSide 不过 isRatingSide（大小写
   * 不同、带空格、非字符串等）同样返回 undefined、不抛错，PG 侧不
   * 发查询（口径同 getAssignment / ratingSummaryFor）。
   */
  getRating(
    assignmentId: string,
    raterSide: RatingSide,
  ): Promise<Rating | undefined>;
  /**
   * 列出四档 Tier 规则（#481），按档位从低到高。默认值由迁移写入
   * （与 app/core/tier.ts 的 DEFAULT_TIER_RULES 一致），Operator 之后
   * 可在配置页改（后续子票）。
   */
  listTierRules(): Promise<TierRule[]>;
  /**
   * 整体替换四档 Tier 规则（#481）：输入先过 app/core/tier.ts 的
   * validateTierRules，非法（缺档 / 重复档、负数、并发上限 < 1、平均分
   * 不在 1–5、高一档门槛低于低一档）抛 TierRulesInvalidError，不落库。
   */
  saveTierRules(rules: TierRule[]): Promise<void>;
  /**
   * Worker 的 Tier 输入统计（#481）：只数 status 为 accepted 的
   * Assignment；平均分与条数只统计 raterSide = "requester" 的评分
   * （Requester 给 Worker 的分，#977）。id 形状不对（含 NUL 会让 PG
   * 抛错的串）按零统计返回，不抛错（同 ratingSummaryFor）。
   */
  workerTierStats(workerId: string): Promise<WorkerTierStats>;
}
