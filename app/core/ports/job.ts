// Job 领域类型与 JobRepository（#466 从 ports.ts 拆出）。

import type { EquipmentId } from "../equipment";
import type { NewLedgerEntry } from "../ledger";
import type { Cents } from "../money";
import type { CategorySnapshot } from "./category";
import type { LocalizedText, TimeWindow } from "./common";
import type { JobOpenPhase } from "./open-phase";
import type { SavedPaymentMethod } from "./payments";

/**
 * Job 的状态流转：open（发布后等 Grab）→ grabbed（某 Worker Grab 后）；
 * open → cancelled（Grab 前 Requester 取消，#389）；
 * open → expired（Time Window 开始仍无人 Grab，#391）；
 * grabbed → cancelled（Grab 后 Requester 取消，#19：Assignment 转
 * withdrawn、不写 abandonedAt——Abandonment 才写，#631）；
 * grabbed → open（Time Window 开始前 Worker Abandonment，#631：
 * Assignment 转 withdrawn + abandonedAt，重新开放的 Job 从公开阶段
 * 开始、别的 Worker 可再 Grab）；
 * grabbed → expired（Time Window 开始后 Worker Abandonment，#631：
 * Job 过期并退 Secured Amount 净额，Service Fee 不退）。
 * pendingPayment（#580，Job 已落库、在等支付结果）与 paymentFailed（#580，
 * 支付失败、Job 不发布）都在 open 之前，转移方法由后续子票另加。
 * 履约推进看 Assignment。
 */
export type JobStatus =
  | "open"
  | "grabbed"
  | "cancelled"
  | "expired"
  | "pendingPayment"
  | "paymentFailed";

export interface Job {
  id: string;
  requesterId: string;
  title: string;
  description: LocalizedText;
  /** Job 价格（Worker 到手），不含 Service Fee（ADR 0004 价格透明）。 */
  price: Cents;
  timeWindow: TimeWindow;
  status: JobStatus;
  publishedAt: Date;
  /**
   * 地址（#163）：分字段保存，四个字段要么都有、要么都没有。
   * 扁平字段（不是嵌套对象）让 fake 的 copyJob 用展开就能复制。
   * 隐私数据（#40 人的决定）：不进日志和错误信息；查询门面按
   * 查看者裁剪，见 app/core/job-view.ts。
   */
  addressStreet?: string;
  addressSuburb?: string;
  addressCity?: string;
  addressPostcode?: string;
  /**
   * 送货类 Job 的送达地址（#473，#12 的决定 2：现有地址四列是取货
   * 地址，Service Area 照旧按它判断）。隐私数据：Grab 前对 Worker 不
   * 下发（restricted，见 app/core/job-view.ts），不进日志和错误信息。
   */
  dropoffStreet?: string;
  dropoffSuburb?: string;
  dropoffCity?: string;
  dropoffPostcode?: string;
  /**
   * 取货/送达地址的门牌级坐标（#1830，ADR 0017）：可空，请求方选中
   * AddressFinder 建议并回查成功才有（手改 / 手输 / 回查失败都没有，
   * 只由服务端按地址 id 回查填入，不接受浏览器提交；本票只管存取，
   * 写入由回查子票接上）。扁平字段，copyJob 靠展开就能复制。隐私
   * 数据（ADR 0017）：不进日志和错误信息，按查看者裁剪见
   * app/core/job-view.ts。
   */
  addressLat?: number;
  addressLng?: number;
  dropoffLat?: number;
  dropoffLng?: number;
  /**
   * Pickup Reference（提货单号，#473，#12 的决定 4）：送货类 Job 在
   * 取货点出示的参考号。隐私数据：Grab 前对 Worker 不下发，不进日志。
   */
  pickupReference?: string;
  /**
   * 货物大致尺寸（#473，#12 的决定 3：自由文本）：对所有人公开，
   * Worker 靠它判断能不能拉。
   */
  cargoSize?: string;
  /** 货物重量（整数 kg，#12 的决定 3）：公开，与 cargoSize 同级。 */
  cargoWeightKg?: number;
  /** 发布时的 Category 参数快照（#173）：迁移前的旧 Job 没有该键。 */
  category?: CategorySnapshot;
  /**
   * 以 Organization 名义发布时的发布 Member 的用户 id（ADR 0007，
   * #184 只打通存取，写入在 #9 的后续子票）；个人发布的 Job 没有该键。
   */
  publishedBy?: string;
  /**
   * Job 要求的 Equipment（#380，GLOSSARY「Equipment」）：取值在
   * EQUIPMENT_IDS 白名单里，可为空数组（不要求）；旧 Job 没有该键，
   * 视为不要求任何 Equipment。
   */
  requiredEquipment?: EquipmentId[];
  /**
   * Job 要求接单 Worker 持有的 Credential（#498，GLOSSARY「Credential」）：
   * 取值是 Credential 类型的 id（CredentialType.id，存库、Operator 可
   * 新增，读写都不按预置白名单过滤），可为空数组（不要求）；旧 Job 没有
   * 该键，视为不要求任何 Credential。
   */
  requiredCredentials?: string[];
  /**
   * 过期前 24 小时的加价提醒已发送的时间（#392）：缺键 / NULL = 还没
   * 发过，一个 Job 只提醒一次。经 transitionOpenJobWithEntries 条件
   * 更新写入（不覆盖并发的 Grab / 取消，见 JobRepository）。
   */
  expiryReminderSentAt?: Date;
  /**
   * 过期提醒已尝试、但一条都没送达的轮数（#1533）：≥3 视为已放弃，
   * 不再提醒。省略 / 0 = 还没试过（旧 Job 没有该键，同省略）。经
   * transitionOpenJobWithEntries 条件更新写入，持久化在库里，重启
   * 不清零；值 0 读回不放键。
   */
  expiryReminderAttempts?: number;
  /**
   * 过期提醒上次尝试（一条都没送达）的时间（#3756）：重试按它退避——
   * 第 2 次至少隔 30 秒、第 3 次至少隔 2 分钟（见
   * marketplace/expiry-reminder-backoff.ts）。缺键 = 还没试过。经
   * transitionOpenJobWithEntries 条件更新写入，与 attempts 同步落库。
   */
  expiryReminderLastAttemptAt?: Date;
  /**
   * 新 Job 短信推送已执行的时间（#825，#649 拆 3a/5）：缺键 / NULL =
   * 还没推过，一个 Job 只推一轮。经 transitionOpenJobWithEntries 条件
   * 写入（entries 为空），不用 updateJob——那会冲掉并发的 Grab / 取消。
   */
  newJobPushedAt?: Date;
  /**
   * 支付失败的单被 Requester 隐藏的时间（#1409，#695 决定 Q2=A）：缺键 /
   * NULL = 没隐藏。只对 paymentFailed 的单有意义，只经 hideFailedJob
   * 条件写入——updateJob 等整体覆盖不碰这一列，保留已存的值。
   * recoverFailedJobPayment 生效时清空（#3342）；读的一方仍先看 status，
   * 防御清空规则落地前的旧数据。按状态隐藏的列表过滤在调用方做
   *（#695 后续子票）。
   */
  hiddenAt?: Date;
  /**
   * 重新放出的时刻（#2554，No-show 后 Requester 把过期的单再放出）：
   * 缺键 / NULL = 旧 Job / 未重新放出。写入由重新放出命令接上（#2556），
   * 本票只打通存取。
   */
  reopenedAt?: Date;
  /**
   * 第一次延长前的 Time Window 结束时间（#2554）：重新放出的单再延长
   * 时，上限按它算，不按已延长后的结束时间。缺键 / NULL = 旧 Job /
   * 未重新放出。写入由重新放出命令接上（#2556），本票只打通存取。
   */
  originalTimeWindowEnd?: Date;
}

/** 待持久化的 Job，id 由 Repository 分配。 */
export type NewJob = Omit<Job, "id">;

/**
 * Job 付款记录的状态（#517，#23 的决定 Q1=A：先落库、后扣款）：
 * pending（Job 落库、等支付结果）→ succeeded / failed（由支付网关的
 * webhook 推进，结算入口是 settleJobPayment）。
 */
export type JobPaymentStatus = "pending" | "succeeded" | "failed";

/** Job 的付款记录（job_payments，每个 Job 一行，#517）。 */
export interface JobPayment {
  jobId: string;
  /** 支付网关的 Payment Intent id：落库时还没有、拿到后补写。 */
  paymentIntentId?: string;
  /** Job 价格（Worker 到手），不含 Service Fee（ADR 0004 价格透明）。 */
  price: Cents;
  /** Service Fee（平台收）。 */
  fee: Cents;
  /** 支付手续费（平台代收、覆盖 Stripe 成本，ADR 0033 §6）。 */
  paymentFee: Cents;
  status: JobPaymentStatus;
  createdAt: Date;
  /**
   * 发布那一刻用的 Organization 付款方式（Stripe Customer 与
   * PaymentMethod 的 id，#1121，ADR 0010）：落库时带 customer 才有，
   * 供离线扣款与调度重放用。只存 id，不存卡号等个人数据。
   */
  customer?: SavedPaymentMethod;
  /**
   * 结算失败的原因码（#1121）：只在 settleJobPayment 以 failed 生效时
   * 写入，succeeded 或没生效时不写。recoverFailedJobPayment 恢复成
   * succeeded 时清空（#3342），读的一方先看 status。只放机器码
   *（如 requires_action、card_declined），不放网关的原始错误消息。
   */
  failureReason?: string;
}

/**
 * setJobPaymentIntent 拒绝写入时抛（#519，真实收款 5a/11）：该 Job 的
 * 付款记录已持有不同的 Payment Intent id，或传入的 intent 已被另一张
 * Job 的付款记录占用。同一个值重复写入是幂等的，不抛。内存版与 PG
 * 版共用（PG 侧对应唯一约束 job_payments_payment_intent_id_unique，
 * 以及条件更新没够着已存在的不同 intent），调用方用 instanceof 判断。
 */
export class PaymentIntentConflictError extends Error {
  constructor(readonly jobId: string, readonly paymentIntentId: string) {
    super(
      `setJobPaymentIntent: ${paymentIntentId} conflicts with job ${jobId}`,
    );
    this.name = "PaymentIntentConflictError";
  }
}

/**
 * saveJobAwaitingPayment 带同一个 submissionToken 存第二次时抛（#1432，
 * #1128 追加要求，方案 A 已由人确认）：离线扣款当场扣钱，同一令牌的
 * 重复提交是重复发布、重复扣款。存储侧保证第二张 Job 与它的付款记录
 * 都不落库（PG 侧对应部分唯一索引 jobs_submission_token_unique，撞上
 * 即整个事务回滚）。调用方用 instanceof 判断，再用 findJobBySubmissionToken
 * 查回先落库的那张 Job 按归属处理（#1433）。令牌须满足 isPlausibleId，
 * 否则 findJobBySubmissionToken 查不到。
 */
export class JobSubmissionDuplicateError extends Error {
  constructor(readonly token: string) {
    super(`saveJobAwaitingPayment: submission token already used: ${token}`);
    this.name = "JobSubmissionDuplicateError";
  }
}

/**
 * saveJobPhotoRefs 给已有照片的 Job 再写一次时抛（#2264）：Job 照片只在
 * 发布时写一次，之后不增不改（#1492 的拍板）。存储侧保证第二次的 ref
 * 一条都不落库；PG 侧并发的第二次写入撞 job_photos 主键 (job_id,
 * position)，同样转成这个错误。
 */
/** 一张 Job 最多附几张照片（#1492 拍板）；存储层兜底，上传层另有校验。 */
export const JOB_PHOTO_LIMIT = 5;

export class JobPhotosAlreadySavedError extends Error {
  constructor(readonly jobId: string) {
    super(`saveJobPhotoRefs: photos already saved for job: ${jobId}`);
    this.name = "JobPhotosAlreadySavedError";
  }
}

/**
 * Top-up 的状态（#1985，ADR 0018 先记待补付、到账再生效）：pending
 * （已记待补付、等付款到账）→ applied（到账，改价或批准已在同一事务
 * 生效）| void（作废：Job 状态已变、这笔补付不再能生效）|
 * refunded（钱已原路退回）。void 只从 pending 或 applied 转；refunded
 * 从 pending、applied 或 void 转（作废与退款都可能发生在到账前或到账
 * 后；void → refunded 是「到账不能生效就退回」：作废过的补付事后才
 * 到账，#2038、#1987）。转过的不再变：pending / applied 都到不了已
 * 终态的行，refunded 也转不回 void；唯一的例外是生效过的 refunded
 * 撤回 applied（revertTopUpRefund，#3952：标成 refunded 之后那笔退款
 * 才在网关失败，钱实际没退回去）。
 */
export type TopUpStatus = "pending" | "applied" | "void" | "refunded";

/** Top-up 的两类来源（#1985，ADR 0018）：Grab 前的 Price Change 加价、Variation 获批。 */
export type TopUpKind = "price_change" | "variation";

/** Top-up 里两类来源共用的字段：差额、Service Fee、状态与两枚时间戳。 */
export interface TopUpFields {
  /** 差额（Worker 到手部分的增量），不含 Service Fee（ADR 0004 价格透明）。 */
  amount: Cents;
  /** 这笔差额对应的 Service Fee（平台收）。 */
  fee: Cents;
  /** 支付手续费（平台代收、覆盖 Stripe 成本，ADR 0033 §6）。 */
  paymentFee: Cents;
  /** 支付网关的 Payment Intent id：先记待补付、后建 PI，拿到后补写。 */
  paymentIntentId?: string;
  status: TopUpStatus;
  /** 退款的网关凭据：转 refunded 时写入，其余状态为空。 */
  refundReference?: string;
  /**
   * 补付生效时间（#3779，VAR-015）：转 applied 时写入，与那一刻的
   * updatedAt 同值，之后不再变——退满后标成 refunded（#3781 / #3782）时
   * updatedAt 会被改成当前时间，「已生效资金来源」按 appliedAt 认定
   * （见 getJobFundingSources），不能拿 updatedAt 代替。没生效过的行
   * （pending、生效前就 void、未生效就整笔退回的 refunded）没有这个键。
   */
  appliedAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

/**
 * 一个 Job 的一笔资金来源（#2043，ADR 0018 退款按资金来源退）：一笔
 * 实际收过钱的 PaymentIntent——首次付款或一笔已生效的 Top-up——加上
 * 它上面已退的金额。退款派发按「最新 Top-up 在先、首次付款最后」把
 * 退款拆到这些来源上。
 */
export interface JobFundingSource {
  /**
   * initial_payment：首次付款（job_payments）；top_up：已生效的补付
   * （applied_at 不为空，状态是 applied 或生效后退满的 refunded）。
   */
  kind: "initial_payment" | "top_up";
  /** kind=top_up 时有值：这笔补付的 id。 */
  topUpId?: string;
  paymentIntentId: string;
  /**
   * 这笔来源收到的金额（含 Service Fee 与支付手续费，ADR 0004 /
   * ADR 0033）：首次付款是 price + fee + paymentFee，Top-up 是
   * amount + fee + paymentFee。
   */
  amount: Cents;
  /**
   * 生效时间：Top-up 取 applied_at（#3779；转 applied 时写入，之后
   * 不变——退满标成 refunded 后 updated_at 会变，所以不读它）；首次
   * 付款取付款记录的 createdAt。
   */
  effectiveAt: Date;
  /**
   * 已退的金额：gateway_refunds 与 gateway_refund_parts 记在这笔 PI 上的
   * 合计，再按 gateway_refund_events 加上没登记的网关外退款、减去失败的
   * 落库退款，下限 0（口径见 refund-ledger.ts，#2129）。
   */
  refunded: Cents;
}

/** 待持久化的 Price Change Top-up（#1985）：id 由 Repository 分配。 */
export interface NewPriceChangeTopUp {
  /** 这笔 Top-up 所属的 Job。 */
  jobId: string;
  kind: "price_change";
  /** 加价后的新价格（Job 到账后将改成的价格），旧价格不在记录里。 */
  newPrice: Cents;
  amount: Cents;
  fee: Cents;
  /** 支付手续费（ADR 0033 §6）：缺省 0。 */
  paymentFee?: Cents;
  /**
   * 并发改价条件（#3316）：调用方算差额时的 Job 价格。带了时写入前按它
   * 比价（见 savePendingTopUp），不符抛 JobPriceChangedError；缺省不比
   *（variation 路径与旧调用方行为不变）。
   */
  expectedJobPrice?: Cents;
}

/** 待持久化的 Variation Top-up：Variation 没有 id，用下标定位。 */
export interface NewVariationTopUp {
  jobId: string;
  kind: "variation";
  /** 这条 Variation 所在的 Assignment。 */
  assignmentId: string;
  /** 这条 Variation 在 Assignment.variations[] 里的下标。 */
  variationIndex: number;
  amount: Cents;
  fee: Cents;
  /** 支付手续费（ADR 0033 §6）：缺省 0。 */
  paymentFee?: Cents;
}

export type NewTopUp = NewPriceChangeTopUp | NewVariationTopUp;

/** 一笔 Top-up（top_ups，#1985）：读回的形状，可选键没有值时不带。 */
export type TopUp =
  | (NewPriceChangeTopUp & TopUpFields & { id: string })
  | (NewVariationTopUp & TopUpFields & { id: string });

/**
 * setTopUpPaymentIntent 拒绝写入时抛（#1985，语义同 setJobPaymentIntent
 * 的 PaymentIntentConflictError）：这笔 Top-up 已持有不同的 Payment
 * Intent id，或传入的 intent 已被另一笔 Top-up 占用。同一个值重复写入
 * 是幂等的，不抛。内存版与 PG 版共用（PG 侧对应唯一约束
 * top_ups_payment_intent_id_unique），调用方用 instanceof 判断。
 */
export class TopUpPaymentIntentConflictError extends Error {
  constructor(readonly topUpId: string, readonly paymentIntentId: string) {
    super(
      `setTopUpPaymentIntent: ${paymentIntentId} conflicts with top-up ${topUpId}`,
    );
    this.name = "TopUpPaymentIntentConflictError";
  }
}

/**
 * 浏览候选（#3299）：可见性 / Credential / Block / 排序 / 距离 /
 * 有空过滤要读的字段。窄列是刻意收口：street / postcode 等
 * restricted 字段（app/core/job-view.ts）不在候选里，后续判定也
 * 拿不到；完整行仍要走 pageJobs。
 */
export type OpenJobCandidate = Pick<
  Job,
  | "id"
  | "requesterId"
  | "timeWindow"
  | "addressSuburb"
  | "addressCity"
  | "dropoffSuburb"
  | "dropoffCity"
  | "requiredEquipment"
  | "requiredCredentials"
> & { category?: { categoryId: string } };

/** Job 的持久化（#466 从 Repository 拆出）。 */
export interface JobRepository {
  /** job.category 有值且其 categoryId 不存在时抛 CategoryNotFoundError。 */
  saveJob(job: NewJob): Promise<Job>;
  getJob(id: string): Promise<Job | undefined>;
  /**
   * 按 id 批量取 Job 标题（#1052，通知页一页只查一次）：存在的 id 返回
   * id→title；不存在的、形状非法的 id 不在结果里也不抛错（调用方回落
   * 显示编号）。只给展示层取标题用：不按 requesterId 过滤（Organization
   * 名义发布的 Job requesterId 是 orgId，ADR 0007），也不返回地址等
   * restricted 字段。
   */
  getJobTitles(ids: readonly string[]): Promise<Map<string, string>>;
  /**
   * 按 id 批量取 Job 城区（#3314，通知页一页只查一次）：存在的 id 返回
   * id→addressSuburb；不存在的、形状非法的 id 与 suburb 为空的（未填
   * 地址）不在结果里也不抛错（调用方回落不带城区的文案）。只给展示层
   * 取城区用：城区是 Worker 浏览开放 Job 时可见的字段（ADR 0019），
   * street / postcode 等 restricted 字段不返回，也不按 requesterId
   * 过滤（Organization 名义发布的 Job requesterId 是 orgId，ADR 0007）。
   */
  getJobSuburbs(ids: readonly string[]): Promise<Map<string, string>>;
  listJobs(): Promise<Job[]>;
  /**
   * 按 Requester 分页取 Job（#3623，#3616 拆 1）：requesterIds 传该
   * Requester 可见的全部发布主体（本人的 id 加上名下 Organization 的
   * requesterId，ADR 0007），只返回 requesterId 落在里面的 Job，并排除
   * Requester 隐藏过的支付失败单（hiddenFromRequesterList 的口径，排除
   * 在查询里做，total 同样不计）。排序 publishedAt 倒序、id 升序（同秒
   * 发布稳定）。返回当前页与符合条件的总数：查库次数固定（count 一条、
   * 本页一条），不随全表 Job 数增长。入口由 #3624（企业 Job 列表）与
   * #3625（发单方 Job 列表）接上。
   */
  listRequesterJobsPage(opts: {
    requesterIds: readonly string[];
    limit: number;
    offset: number;
  }): Promise<{ jobs: Job[]; total: number }>;
  /**
   * 只返回 status 为 open 的 Job，按 seq（插入顺序）排：与 listJobs()
   * 按 open 过滤后的结果一致（#2472）。抢单列表用它在数据库侧先把非
   * open 的单滤掉，不把全表读进内存再过滤。
   */
  listOpenJobs(): Promise<Job[]>;
  /**
   * 只返回 status 为 open 且 timeWindow.start ≤ until 的 Job，按 seq
   * （插入顺序）排：与 listJobs() 按「open 且 start ≤ until」过滤后的
   * 结果一致（#3617）。到期规则用它取超集，过期时刻（reopened 的单取
   * end）在规则端用 JS 判定，不写进 SQL。
   */
  listOpenJobsStartingBy(until: Date): Promise<Job[]>;
  /**
   * 只返回 status 等于给定值的 Job，按 seq（插入顺序）排：与 listJobs()
   * 按该状态过滤后的结果一致（#3617）。支付对账用它在数据库侧只取
   * pendingPayment 的单，不把全表读进内存再过滤。
   */
  listJobsByStatus(status: JobStatus): Promise<Job[]>;
  /**
   * 只返回 status 为 open 且 newJobPushedAt 为空（新单还没推送过）的
   * Job，按 seq（插入顺序）排：与 listJobs() 按「open 且未推送」过滤后
   * 的结果一致（#3617）。新单推送规则用它只取待推送的单。
   */
  listOpenJobsNotPushed(): Promise<Job[]>;
  /**
   * 按 id 批量取完整 Job，按 seq（插入顺序）排：存在的 id 各返回一次
   * （重复 id 去重），不存在的 id 跳过不抛错，ids 为空数组直接返回空
   * 数组不发查询（#3617）。结果与 listJobs() 按 id 集合过滤后一致。
   */
  getJobsByIds(ids: readonly string[]): Promise<Job[]>;
  /**
   * 抢单列表专用（#3299）：一个只读 REPEATABLE READ 事务内，先按工种
   * 粗筛取 open 单窄列候选（seq 升序）与仍生效的开放阶段（口径同
   * listActiveOpenJobPhases，#3361），交给同步的 pick 选出本页 id，
   * 再在同一快照里取回这些 id 的完整 Job（按 pick 给的顺序）。两次
   * 读取在同一快照里，候选与本页完整行一定对得上：不丢单，也不需要
   * 补取。categoryIds 为空时不查库：pick 拿到空候选与空阶段，pageJobs
   * 为空数组。pick 必须是同步纯计算：事务占着一个连接，pick 里再去
   * 拿连接会在高并发下把池子锁死。
   */
  browseOpenJobs<R>(
    categoryIds: readonly string[],
    now: Date,
    pick: (input: {
      candidates: OpenJobCandidate[];
      activePhases: ReadonlyMap<string, JobOpenPhase>;
    }) => { pageIds: readonly string[]; result: R },
  ): Promise<{ result: R; pageJobs: Job[] }>;
  /**
   * 返回该 Requester 最近一张已发布的 Job（地址补全推算偏好大区用，
   * #2830）：publishedAt 最新的那张，同值按 id 稳定排序。「已发布」指
   * 状态不是 pendingPayment / paymentFailed（open、grabbed、cancelled、
   * expired 都算）。只按 requesterId 匹配：以 Organization 名义发布的
   * Job requesterId 是 orgId（ADR 0007），不在结果里。没有 Job 或 id
   * 形状非法时返回 undefined，不抛错。一次查询查出，不把全表读进内存。
   */
  getLatestPublishedJobForRequester(requesterId: string): Promise<Job | undefined>;
  /**
   * 用传入的 Job 整体覆盖同 id 的记录；Job 不存在时抛错。整体覆盖但不碰
   * 坐标：坐标只在发布时写入一次（#1831），90 天定位清理清空后，拿着旧
   * Job 对象写回不能把已清掉的坐标又写回来。
   */
  updateJob(job: Job): Promise<Job>;
  /**
   * 条件更新 Job 并在同一事务里追加账本条目（#389）：只有该 id 的 Job
   * 当前 status 为 open 且 price 与 expected 一致时才用 next 整体覆盖
   * 并追加 entries，两步要么都落库、要么都不落库（账本写入失败时状态
   * 更新一起回滚，重试可从原状态重做）。已被并发推进（Grab、取消、
   * 改价）、price 不符或 id 不存在时什么都不写、返回 undefined。
   * price 进条件是为了防改价与取消的并发覆盖（同 Assignment 带
   * rejections 条数的理由）：#11 后续的改价、过期规则都复用它。
   */
  transitionOpenJobWithEntries(
    next: Job,
    expected: { status: "open"; price: Cents },
    entries: NewLedgerEntry[],
  ): Promise<Job | undefined>;
  /**
   * 落库待付款 Job（#517）：Job（status 固定为 pendingPayment，不看
   * 传入的 NewJob.status）与它的付款记录（status=pending）写在同一
   * 事务里，任一步失败两者都不落库。categoryId 不存在时抛
   * CategoryNotFoundError，与 saveJob 一致。payment.submissionToken
   * 可选（#1432，发布防重复提交）：带令牌时写入该 Job，同一令牌再
   * 存时整个事务回滚并抛 JobSubmissionDuplicateError；不带令牌时
   * 行为不变、可以重复保存。
   */
  saveJobAwaitingPayment(
    job: NewJob,
    payment: {
      price: Cents;
      fee: Cents;
      /** 支付手续费（ADR 0033 §6）：缺省 0（#2959 起才真正按费率算）。 */
      paymentFee?: Cents;
      customer?: SavedPaymentMethod;
      submissionToken?: string;
    },
  ): Promise<Job>;
  /**
   * 按提交令牌查 Job（#1432）：命令层用它把重复提交转成「返回已有的
   * 那张单」。令牌存在时返回带该令牌落库的那张 Job（至多一张，唯一
   * 索引保证）；不存在时返回 undefined。
   */
  findJobBySubmissionToken(token: string): Promise<Job | undefined>;
  /**
   * 写入 Job 发布时附的照片 ref（#2264）：按 refs 的顺序记 position，
   * 一次写完（PG 一条批量 insert）。只写一次——该 Job 已有照片时抛
   * JobPhotosAlreadySavedError、不写任何数据；refs 为空时不写、不抛。
   * Job 不存在、ref 已被任一 Job 用过（含同一批里重复）、refs 超过
   * JOB_PHOTO_LIMIT 张时抛错，同样一条都不写。调用方先存 Job 再写照片（job_id 外键）。
   */
  saveJobPhotoRefs(jobId: string, refs: readonly string[]): Promise<void>;
  /** Job 的照片 ref，按 position 升序；没有照片时返回空数组。返回副本。 */
  listJobPhotoRefs(jobId: string): Promise<string[]>;
  /**
   * 按照片 ref 精确查它属于哪张 Job（#2264，供 `photos/:ref` 授权用）：
   * 未知 ref（含空串）返回 undefined。可见范围的判断不在这里，见
   * GLOSSARY「Job」。
   */
  findJobIdByPhotoRef(ref: string): Promise<string | undefined>;
  /**
   * 补写付款记录的 Payment Intent id：只在记录的 intent 还是空、或与
   * 传入值相同时写入（同值幂等）。已有不同的 intent、或这个 intent 已
   * 被另一张 Job 的付款记录占用时抛 PaymentIntentConflictError，不写
   * 任何数据。jobId 没有付款记录时不写、不抛。
   */
  setJobPaymentIntent(jobId: string, paymentIntentId: string): Promise<void>;
  /** 付款记录；该 Job 没落过库（或没走待付款流程）时返回 undefined。 */
  getJobPayment(jobId: string): Promise<JobPayment | undefined>;
  /**
   * 按 id 批量取付款记录（#1409，Requester 列表用，免得逐张调
   * getJobPayment）：结果只含有付款记录的 Job（走了待付款流程的），
   * key 是 jobId，记录与 getJobPayment 读回的同形状；不存在的、形状
   * 非法的、重复的 id 不进结果也不抛错；传空数组时不查库，直接返回
   * 空 Map。
   */
  getJobPayments(jobIds: readonly string[]): Promise<Map<string, JobPayment>>;
  /**
   * 让 Requester 隐藏支付失败的单（#1409，#695 决定 Q2=A：支付失败的
   * 单只读、Requester 可以隐藏它）。只有该 Job 是 paymentFailed 且还没
   * 隐藏时写入 hiddenAt 并返回 true；已隐藏的、状态不是 paymentFailed
   * 的、id 不存在（含形状非法）的都返回 false，什么都不写。隐藏只是
   * 打标记：Job 与付款记录都保留，晚到的成功 webhook 仍经
   * recoverFailedJobPayment 把单转回 open（生效时同一事务清空 hiddenAt，
   * #3342），恢复的单重新出现在列表里。按状态隐藏的列表过滤在调用方做
   *（#695 后续子票）。
   */
  hideFailedJob(jobId: string, at: Date): Promise<boolean>;
  /**
   * 清空这批 Job 的取货/送达坐标（#1831，ADR 0017 保存期限）：
   * addressLat / addressLng / dropoffLat / dropoffLng 四个字段，其他字段
   * 一概不动。只统计原来至少有一个坐标的 Job，所以对同一批 id 重复调用
   * 返回 0；不存在的 id 跳过，空数组返回 0（不发查询）。定位清理一次
   * 传入所有 jobId，调用方不逐个 Job 清。
   */
  clearJobCoordinates(jobIds: readonly string[]): Promise<number>;
  /**
   * 列出所有待补存 Payment Intent id 的离线扣款记录（#1127）：只返回
   * status = pending、paymentIntentId 为空且 customer 有值的记录。不带
   * 时间过滤——超过 24 小时的记录由重放规则自己分流告警；结果集只含卡住
   * 的记录，不随全表增长。
   */
  listPendingPaymentsWithoutIntent(): Promise<JobPayment[]>;
  /**
   * 结算付款结果（#517）：同一事务里条件更新 Job（只在
   * pendingPayment 时生效）与付款记录，succeeded 时追加 entries。
   * failureReason（#1121）只在 outcome 为 failed 且本次结算生效时
   * 写入付款记录；succeeded 或结算没生效（返回 false）时完全不写。
   * 返回 true 表示本次结算生效；Job 已被结算过（或 id 不存在、
   * 不在 pendingPayment）返回 false、什么都不写，所以重复结算没有
   * 副作用。记账写入失败时整个事务回滚，Job 仍是 pendingPayment。
   */
  settleJobPayment(
    jobId: string,
    outcome: "succeeded" | "failed",
    entries: NewLedgerEntry[],
    failureReason?: string,
  ): Promise<boolean>;
  /**
   * 乱序恢复（#859，#519 决定 A）：webhook 乱序——failed 先到、
   * succeeded 后到——时把 paymentFailed 的 Job 转回 open。只有该
   * Job 是 paymentFailed、付款记录存在且 paymentIntentId 等于传入
   * 值时才生效：同一事务里 Job 转 open 并清空 hiddenAt、付款记录
   * 转 succeeded 并清空 failureReason（#3342），再追加 entries，
   * 返回 true。其他情况（不是 paymentFailed、没有
   * 付款记录、intent 不一致、id 不存在）返回 false、什么都不写，
   * 所以重放没有副作用。settleJobPayment 的签名和语义不变（它只认
   * pendingPayment、不查 intent），两个条件转移互补，由调用方按
   * 返回值依次尝试。记账写入失败时整个事务回滚，Job 仍是
   * paymentFailed，可从原状态重做。
   */
  recoverFailedJobPayment(
    jobId: string,
    paymentIntentId: string,
    entries: NewLedgerEntry[],
  ): Promise<boolean>;

  /**
   * 新建或沿用 pending 的 Top-up（#1985，ADR 0018「一次只有一笔」）：
   * 该槽位（price_change 按 Job、variation 按 assignmentId +
   * variationIndex）还没有 pending 时新建（id 由 Repository 分配，
   * status = pending）；已有 pending 时原样返回已有那笔——传入的
   * amount / fee / newPrice 与已有值不同也不改写，由调用方比对后决定
   * 沿用还是放弃（#1987）。同槽位并发新建只落一笔（PG 侧对应两个部分
   * 唯一索引 top_ups_price_change_pending_unique /
   * top_ups_variation_pending_unique），两边都拿到同一条记录。
   *
   * price_change 带 expectedJobPrice 时（#3316）写入前先按它比价：当前
   * price 与它不同，抛 JobPriceChangedError——不新建也不沿用已有
   * pending。只比价格不比状态：加价与 Grab 并发时价格没变、差额不会
   * 错，照旧留下 pending（#482，#2041）。检查与写入在同一事务里（PG
   * 对 Job 行加锁），比价通过后到写入之间价格不会再被并发改掉。
   */
  savePendingTopUp(topUp: NewTopUp): Promise<TopUp>;
  /**
   * 补写 Top-up 的 Payment Intent id（语义同 setJobPaymentIntent）：
   * 只在 intent 还是空、或与传入值相同时写入（同值幂等）。已有不同的
   * intent、或这个 intent 已被另一笔 Top-up 占用时抛
   * TopUpPaymentIntentConflictError，不写任何数据。id 不存在（含形状
   * 非法）时不写、不抛。paymentIntentId 形状非法时抛错、不写：intent
   * 来自网关，形状不对只会是适配器或调用方的 bug，不静默吞掉（#2030）。
   */
  setTopUpPaymentIntent(topUpId: string, paymentIntentId: string): Promise<void>;
  /** 按 id 读一笔 Top-up；不存在（含形状非法的 id）返回 undefined。 */
  getTopUp(id: string): Promise<TopUp | undefined>;
  /**
   * 按 Payment Intent id 读 Top-up（webhook 只带 intent id 的路径）：
   * 没有一笔 Top-up 持有它（或形状非法）返回 undefined。
   */
  getTopUpByPaymentIntent(paymentIntentId: string): Promise<TopUp | undefined>;
  /**
   * 按 Payment Intent id 查它属于哪张 Job（#3848，webhook 只带 intent id
   * 的路径）：先看首次付款（job_payments.payment_intent_id），没有再看
   * Top-up（top_ups.payment_intent_id）；两列各自唯一，一个 intent 最多
   * 对应一张 Job。没有 Job 持有它（或形状非法）返回 undefined。最多两
   * 条按唯一索引查的 SQL，查询次数不随全表数据量增长（#1101）。
   */
  findJobIdByPaymentIntent(
    paymentIntentId: string,
  ): Promise<string | undefined>;
  /**
   * 按一组 jobId 一次查出它们的全部 Top-up（#1101 查库次数约定：详情
   * 页与列表各只查一次，查询次数不随 Job 数增长）：key 是 jobId，
   * value 按创建顺序排（InMemory 按插入顺序，PG 按 seq），同一 Job 的
   * 各状态都在内；不存在的、形状非法的、重复的 id 不进结果也不抛错；
   * 传空数组时不查库，直接返回空 Map。
   */
  getTopUpsByJobIds(jobIds: readonly string[]): Promise<Map<string, TopUp[]>>;
  /**
   * 一次查出来源已失效的 pending Top-up（#2328 拆 4、#2296、#2348，
   * ADR 0018「来源失效就作废」）：给调度规则作废它们用，一条查询、
   * 不随全表 Job 数增长。条件：status = pending，且 kind = price_change
   * 时 Job 状态不是 open（被 Grab、取消、过期都算）；kind = variation
   * 时它所属的 Assignment 已不是 checkedIn（被拒、提交凭证、放弃都
   * 算），或按 variation_index 取的那条 Variation 已不是 pending（被
   * 批准 / 拒绝）——Job 状态不再参与：放弃后被重新 Grab（Job 又是
   * grabbed）也照作废。按创建顺序排（InMemory 按插入顺序，PG 按 seq）。
   */
  listPendingTopUpsForInactiveJobs(): Promise<TopUp[]>;
  /**
   * 作废一笔 Top-up（#1985，ADR 0018：Job 状态已变、这笔补付不再能
   * 生效）：只在 status 还是 pending 或 applied 时转 void 并返回
   * true；已转过（void / refunded）的、id 不存在（含形状非法）返回
   * false，什么都不写。void 是终态，转过的不能再转。
   */
  voidTopUp(id: string): Promise<boolean>;
  /**
   * 只作废仍是 pending 的 Top-up（#2326，ADR 0018）：条件更新——
   * status 还是 pending 时才转 void 并返回 true；applied / void /
   * refunded、id 不存在（含形状非法）都返回 false，什么都不写。
   * 「取消 PI 再作废」（cancelAndVoidTopUp）专用，不走允许
   * applied → void 的 voidTopUp：调用方手里的 pending 快照可能已经
   * 过时——同价改价沿用了这笔（补写 PI）、到账转 applied——把已生效
   * 的补付作废会动到真金白银。转没转成以返回值为准，不先读后写。
   */
  voidPendingTopUp(id: string): Promise<boolean>;
  /**
   * 把一笔 Top-up 记成已退款并写退款凭据（#1985，ADR 0018 退款按资金
   * 来源退）：status 是 pending、applied 或 void 时转 refunded、写入
   * refundReference 并返回 true——void 允许转是因为「到账不能生效就
   * 退回」（ADR 0018）：作废过的补付事后才到账，钱不能留在平台
   * （#1987）。refunded 对本方法是终态：已 refunded 的、id 不存在
   * （含形状非法）返回 false，什么都不写。网关退款失败时调用方不调
   * 本方法，状态保持原样、下次重投再试（#1987）。只改状态、退款凭据
   * 与 updated_at：生效过的 Top-up 的 appliedAt 原样保留，它仍是已
   * 生效的资金来源（#3779）。标成 refunded 之后网关才报这笔退款失败
   * 的，由 revertTopUpRefund 撤回（#3952）。
   */
  markTopUpRefunded(id: string, refundReference: string): Promise<boolean>;
  /**
   * 把标错的 refunded 撤回 applied（#3952）：退款先成功、补付被标成
   * refunded，之后这笔退款在网关转成 failed / canceled——钱实际没退
   * 回去。只对生效过的 refunded 起作用（status 是 refunded 且
   * appliedAt 非空）：转回 applied、清掉 refundReference、返回 true；
   * appliedAt 原样（它仍是生效时间），updatedAt 刷新。其余一律返回
   * false、什么都不写：不是 refunded 的、从没生效过的 refunded
   * （appliedAt 为空——pending / void 直接转来的，钱没进过账，撤回会
   * 让它被当成已生效的补付再退一次）、id 不存在（含形状非法）。撤回
   * 后一律是 applied，不记它标 refunded 之前是 applied 还是生效后作废
   * 的 void。
   *
   * 不写账本分录：撤回只是把状态改回「这笔钱还在平台上」，之后
   * Abandonment 写退款分录（abandonmentVariationRefundEntries 只认
   * applied）时自然会算上它。条件更新，重放幂等：已撤回的再撤回返回
   * false。
   */
  revertTopUpRefund(id: string): Promise<boolean>;
  /**
   * Price Change 的 Top-up 到账生效（#1985，ADR 0018）：一个事务里
   * 完成「Job 改成这笔 Top-up 的 newPrice、追加给定的账本分录、
   * Top-up 转 applied」三件事，一起成功（返回推进后的 Job）或一起
   * 不做。Job 的 status 不是 expected.status 或 price 不等于
   * expected.price（已被 Grab / 取消 / 并发改价）、expected.price 加
   * 这笔的 amount 不等于它的 newPrice（差额是按「旧价 → newPrice」收
   * 的，补付期间降过价时不能生效，否则少收；#2030）、或这笔 Top-up 不是
   * 能生效的 pending price_change（含 id 不存在、形状非法、kind 是
   * variation、已转过）时返回 undefined，价格、账本、Top-up 都不变，
   * 可从原状态重做。记账写入失败时整个事务回滚。到账时已不能生效的
   * 退款由调用方用 markTopUpRefunded 处理（#1987）。
   *
   * appliedAt 是生效时间，写进 top_ups.applied_at 和 top_ups.updated_at
   * （#3779：applied_at 之后不再变，updated_at 会在退满标 refunded 时被
   * 改掉），getJobFundingSources 的 top_up 来源拿 applied_at 当
   * effectiveAt。调用方传注入时钟的当前时刻，与同一事务里账本分录的
   * at 取自同一次读时钟：退款派发按「effectiveAt <= 分录 at」筛每条
   * 分录可用的来源，分录产生后来源集合不再变，重试之间的幂等键才稳
   * 定（#2087 review）。写宿主机时间的话两边时钟不同源，没法比较。
   */
  applyTopUpPriceChange(
    topUpId: string,
    expected: { status: "open"; price: Cents },
    entries: NewLedgerEntry[],
    appliedAt: Date,
  ): Promise<Job | undefined>;
  /**
   * 按一组 jobId 一次查出每个 Job 的资金来源（#2043，ADR 0018）：首次
   * 付款（succeeded 且有 PI 的 job_payments）加上已生效且有 PI 的
   * Top-up，各带 PI、金额（含 Service Fee）与已退金额。「已生效」按
   * applied_at 认定（#3779）：applied_at 不为空，且状态是 applied 或
   * refunded——生效后退满标成 refunded 的 Top-up 钱是从它收的、也从它
   * 退，仍是一个来源（已退金额跟着变）；没生效过的（pending、void、
   * applied_at 为空的 refunded）不算。每个 Job 的列表按「最新的
   * Top-up 在前，首次付款在最后」排序：Top-up 按 effectiveAt 新→旧，
   * 同一时刻按创建顺序新→旧兜底（PG 的 seq、InMemory 的插入顺序——
   * applied_at 只到毫秒，两笔可能同毫秒）。没有资金来源的 Job（没有
   * 付款记录、付款没成功、或都没有 PI）不进 Map，调用方按
   * `map.get(id) ?? []` 取；不存在的、形状非法的、重复的 id 不进结果
   * 也不抛错；传空数组（或整理后为空）不查库，直接返回空 Map。
   */
  getJobFundingSources(
    jobIds: readonly string[],
  ): Promise<Map<string, JobFundingSource[]>>;
  /**
   * 把一条 jobRefunded 通知占位标成发送失败（#3369 子议题 2，#3433）：
   * 置 failed_at，等下一轮重发。键与 claimJobRefundedNotice 的返回值
   * 同一格式（lastEntryId）。只有已占位且尚未标失败的占位才标；重复
   * 标记保留第一次的 failed_at（排序稳定），键不存在时什么都不写。
   */
  markJobRefundedNoticeFailed(jobId: string, lastEntryId: string): Promise<void>;
  /**
   * 列出标记为发送失败的占位（#3433）：按标记失败的先后排序（同一
   * 时刻并列时按 jobId、lastEntryId 定序），受 limit 限制，供派发规则
   * 每轮限量重发（#3434）。
   */
  listFailedJobRefundedNotices(
    limit: number,
  ): Promise<{ jobId: string; lastEntryId: string }[]>;
  /**
   * 原子重新占回一条发送失败的占位（#3433）：清 failed_at 并返回
   * true，调用方随即重发；并发进程只有一个能清到（行锁保证），落败
   * 的一方返回 false，不会重复发。占位没标失败、或键不存在时返回
   * false，什么都不写。清空后 claimJobRefundedNotice 仍返回 null——
   * 键还在表里，重发成功的不会再被当成待发。
   */
  reclaimJobRefundedNotice(
    jobId: string,
    lastEntryId: string,
  ): Promise<boolean>;
}

/** listRequesterJobsPage 每页条数上限（页大小来自调用方，必须有上限）。 */
export const MAX_REQUESTER_JOBS_PAGE_LIMIT = 200;

/**
 * 校验 listRequesterJobsPage 的查询参数：requesterIds 必须是非空数组且
 * 每项都是字符串（空列表没有可查的发布主体，调用方保证至少有本人
 * id），limit 必须是 1 到 MAX_REQUESTER_JOBS_PAGE_LIMIT 的整数，offset
 * 必须是非负整数，否则抛 RangeError。Fake 与 PostgreSQL 两个实现开头
 * 都调用它（写法照 assertOperatorJobsPageQuery），保证边界上行为一致：
 * 非法参数在查库之前就拒绝。
 */
export function assertRequesterJobsPageQuery(opts: {
  requesterIds: readonly string[];
  limit: number;
  offset: number;
}): void {
  if (
    !Array.isArray(opts.requesterIds) ||
    opts.requesterIds.length === 0 ||
    opts.requesterIds.some((id) => typeof id !== "string")
  ) {
    throw new RangeError(
      "listRequesterJobsPage 的 requesterIds 必须是非空的字符串数组",
    );
  }
  if (
    !Number.isInteger(opts.limit) ||
    opts.limit < 1 ||
    opts.limit > MAX_REQUESTER_JOBS_PAGE_LIMIT
  ) {
    throw new RangeError(
      `listRequesterJobsPage 的 limit 必须是 1 到 ${MAX_REQUESTER_JOBS_PAGE_LIMIT} 的整数`,
    );
  }
  if (!Number.isInteger(opts.offset) || opts.offset < 0) {
    throw new RangeError("listRequesterJobsPage 的 offset 必须是不小于 0 的整数");
  }
}
