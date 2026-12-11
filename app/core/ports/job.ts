// Job 领域类型与 JobRepository（#466 从 ports.ts 拆出）。

import type { EquipmentId } from "../equipment";
import type { NewLedgerEntry } from "../ledger";
import type { Cents } from "../money";
import type { CategorySnapshot } from "./category";
import type { LocalizedText, TimeWindow } from "./common";

/**
 * Job 的状态流转：open（发布后等 Grab）→ grabbed（某 Worker Grab 后）；
 * open → cancelled（Grab 前 Requester 取消，#389）；
 * open → expired（Time Window 开始仍无人 Grab，#391）。
 * pendingPayment（#580，Job 已落库、在等支付结果）与 paymentFailed（#580，
 * 支付失败、Job 不发布）都在 open 之前，转移方法由后续子票另加。
 * grabbed 之后 Job 状态不再变，履约推进看 Assignment。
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
}

/** 待持久化的 Job，id 由 Repository 分配。 */
export type NewJob = Omit<Job, "id">;

/** Job 的持久化（#466 从 Repository 拆出）。 */
export interface JobRepository {
  /** job.category 有值且其 categoryId 不存在时抛 CategoryNotFoundError。 */
  saveJob(job: NewJob): Promise<Job>;
  getJob(id: string): Promise<Job | undefined>;
  listJobs(): Promise<Job[]>;
  /** 用传入的 Job 整体覆盖同 id 的记录；Job 不存在时抛错。 */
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
}
