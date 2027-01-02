import { sql } from "drizzle-orm";
import {
  bigint,
  bigserial,
  boolean,
  check,
  date,
  doublePrecision,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

import type { Lang } from "../i18n";
import type {
  AuditAction,
  AuditActorKind,
  AuditSubjectType,
} from "../core/audit-log";
import type { EquipmentId } from "../core/equipment";
import type { SpokenLanguageId } from "../core/spoken-language";
import type {
  BadFaithFlagAction,
  DisputeKind,
  DisputeVerdictKind,
  NoShowVerdictKind,
} from "../core/dispute";
import type {
  IdentityDocumentType,
  IdentityVerificationStatus,
  PassportCountry,
  WorkRightsType,
} from "../core/identity-verification";
import type { WorkerBanAction } from "../core/worker-ban-state";
import type {
  CategoryFeeValue,
  GatewayRefundStatus,
  NotificationEvent,
} from "../core/ports";
import type { RequesterMarkKind } from "../core/ports/open-phase";
import type {
  AssignmentStatus,
  AutoGrabRule,
  AutoGrabSlotMode,
  CategoryEvidenceType,
  CategorySnapshot,
  CompletionEvidence,
  DistanceBand,
  JobPaymentStatus,
  JobStatus,
  LocalizedText,
  OperatorPermission,
  OrganizationMemberRole,
  PayoutLine,
  PayoutLineOutcome,
  PayoutLineStatus,
  RatingSide,
  Rejection,
  Tier,
  TopUpKind,
  TopUpStatus,
  UserRole,
  Variation,
  WorkerCredentialStatus,
  WorkerAvailabilitySlot,
} from "../core/ports";
import type {
  WarrantyClaimStatus,
  WarrantyDisputeVerdictKind,
  WarrantyRecoveryEvent,
  WarrantyRepairStatus,
} from "../core/warranty-claim";
import type { RecoveryActionKind } from "../core/recovery-actions";

/**
 * Marketplace Core 实体的 PostgreSQL 表结构（ADR 0005：Drizzle 只出现在
 * app/db/ 与迁移里）。列与 app/core/ports.ts、app/core/ledger.ts 的类型一一对应：
 * - `id` 一律 text 主键：Repository 的 id 是任意字符串（测试会用 "missing"
 *   这类非 uuid 的值查询），用 uuid 列会直接报语法错。
 * - 每张表带 `seq` bigserial 唯一列：内存 fake 按插入顺序返回，
 *   适配器用 `ORDER BY seq` 对齐行为。
 * - 金额用 bigint（mode: "number"，即 Cents 的分）。
 * - 时间用带时区的 timestamp（mode: "date"，映射为 Date）。
 * - 账本只追加的强制不在表结构里，见迁移 0001 的触发器。
 */

const cents = (name: string) => bigint(name, { mode: "number" }).notNull();
const at = (name: string) =>
  timestamp(name, { withTimezone: true, mode: "date" }).notNull();

/**
 * 预置服务类目（#173）：15 行由迁移写入（生产环境 seed() 抛错，
 * 预置只能放迁移），saveCategory 可按 id 覆盖。预置类目名称用字典
 * key（就是 id）；运营后台新增的类目名称存 names（ADR 0008）。
 * 金额用 integer（费用与区间远小于 bigint 上限）；没有 Retention 字段（ADR 0004）。
 */
export const categories = pgTable(
  "categories",
  {
    id: text("id").primaryKey(),
    sortOrder: integer("sort_order").notNull(),
    callOutFee: integer("call_out_fee").notNull(),
    minPhotos: integer("min_photos").notNull(),
    /** Price Guide 建议区间；占位为空（两列同 NULL 或同有值）。 */
    priceGuideMin: integer("price_guide_min"),
    priceGuideMax: integer("price_guide_max"),
    /** 质保期（天）。 */
    warrantyDays: integer("warranty_days").notNull(),
    /** Service Fee 费率：基点（500 = 5%）+ 固定额（分）。 */
    feeBps: integer("fee_bps").notNull(),
    feeFixed: integer("fee_fixed").notNull(),
    evidenceType: text("evidence_type").$type<CategoryEvidenceType>().notNull(),
    active: boolean("active").notNull().default(true),
    /** 按语言存的名称（ADR 0008，#182 方案 B）：预置 15 行为 NULL，继续用 i18n 字典。 */
    names: jsonb("names").$type<Record<string, string>>(),
    /** 接单所需的 Credential 类型 id（#183）：NULL 表示无门槛；只加列不回填（#716）。 */
    requiredCredential: text("required_credential"),
    /** No-show 宽限分钟数（#2544）：迁移回填 30，读取兜底也在 core/no-show.ts。 */
    noShowGraceMinutes: integer("no_show_grace_minutes").notNull().default(30),
    /**
     * Service Fee 费率是否跟随全局排期（#2884，ADR 0033）：false =
     * 单独设置（按本行的 fee_bps / fee_fixed 覆盖全局）；迁移 0102 把
     * 仍是旧默认值（500/30）的行改为 true。
     */
    feeFollowsGlobal: boolean("fee_follows_global").notNull().default(false),
    /**
     * 支付手续费覆盖模式（#3042）：custom = 按本行的 payment_fee_bps /
     * payment_fee_fixed 单独收；off = 不收（平台承担）；global（默认）=
     * 跟随全局排期。存量行走默认值即跟随全局，默认配置下行为不变。
     */
    paymentFeeMode: text("payment_fee_mode")
      .$type<"custom" | "off" | "global">()
      .notNull()
      .default("global"),
    /**
     * 自定义支付手续费费率（#3042）：只在 mode 为 custom 时有意义，
     * 其它模式写库时把两列写成 0。
     */
    paymentFeeBps: integer("payment_fee_bps").notNull().default(0),
    paymentFeeFixed: integer("payment_fee_fixed").notNull().default(0),
  },
  // 存储层兜底（#198）：evidence_type 只允许两种取值，写法照 system_state。
  (table) => [
    check(
      "categories_evidence_type_check",
      sql`${table.evidenceType} in ('pickup-delivery', 'before-after')`,
    ),
    // 支付手续费模式与费率下限（#3042），写法照 evidence_type 与
    // fee_rate_schedules 的金额 CHECK。
    check(
      "categories_payment_fee_mode_check",
      sql`${table.paymentFeeMode} in ('global', 'custom', 'off')`,
    ),
    check(
      "categories_payment_fee_bps_check",
      sql`${table.paymentFeeBps} >= 0`,
    ),
    check(
      "categories_payment_fee_fixed_check",
      sql`${table.paymentFeeFixed} >= 0`,
    ),
  ],
);

/**
 * Credential 类型（#492）：五个预置由迁移写入（生产环境 seed() 抛错，
 * 预置只能放迁移）。名称两种语言都必填、直接存 names（#14 的 decided
 * 决定：不像 Category 预置那样走 i18n 字典）。停用只置 active=false，
 * 不删行（历史申请仍引用该类型）。
 */
export const credentialTypes = pgTable("credential_types", {
  id: text("id").primaryKey(),
  names: jsonb("names").$type<{ en: string; "zh-CN": string }>().notNull(),
  active: boolean("active").notNull().default(true),
  sortOrder: integer("sort_order").notNull(),
});

export const jobs = pgTable("jobs", {
  id: text("id").primaryKey(),
  seq: bigserial("seq", { mode: "number" }).notNull().unique(),
  requesterId: text("requester_id").notNull(),
  title: text("title").notNull(),
  description: jsonb("description").$type<LocalizedText>().notNull(),
  /** Job 价格（Worker 到手），不含 Service Fee（ADR 0004 价格透明）。 */
  price: cents("price"),
  timeWindowStart: at("time_window_start"),
  timeWindowEnd: at("time_window_end"),
  status: text("status").$type<JobStatus>().notNull(),
  publishedAt: at("published_at"),
  /** 地址（#163）：分字段、可空——不带地址的 Job 照旧。隐私数据，不进日志。 */
  addressStreet: text("address_street"),
  addressSuburb: text("address_suburb"),
  addressCity: text("address_city"),
  addressPostcode: text("address_postcode"),
  /**
   * 送货类 Job 的送达地址与 Pickup Reference（#473）：全部可空——非
   * 送货类 Job 和旧 Job 都是 NULL。隐私数据（分级见 app/core/
   * job-view.ts：街道门牌、邮编、Pickup Reference 抢单前不下发；
   * suburb / city 在「Worker 浏览开放中的 Job」时可见，ADR 0019），
   * 不进日志和错误信息。
   */
  dropoffStreet: text("dropoff_street"),
  dropoffSuburb: text("dropoff_suburb"),
  dropoffCity: text("dropoff_city"),
  dropoffPostcode: text("dropoff_postcode"),
  pickupReference: text("pickup_reference"),
  /**
   * 取货/送达地址的门牌级坐标（#1830，ADR 0017）：全部可空——手改 /
   * 手输地址、回查失败和旧 Job 都是 NULL。隐私数据（与地址同级按受限
   * 处理，见 app/core/job-view.ts），不进日志和错误信息。
   */
  addressLat: doublePrecision("address_lat"),
  addressLng: doublePrecision("address_lng"),
  dropoffLat: doublePrecision("dropoff_lat"),
  dropoffLng: doublePrecision("dropoff_lng"),
  /** 货物大致尺寸（自由文本）与重量（整数 kg，#473）：对所有人公开。 */
  cargoSize: text("cargo_size"),
  cargoWeightKg: integer("cargo_weight_kg"),
  /**
   * 发布时的 Category 参数快照（#173）：categoryId 引用 categories.id，
   * snapshot 是参数的 jsonb 副本——之后 Category 参数怎么改，这张 Job
   * 仍按发布时的算。迁移前的旧 Job 两列都是 NULL。
   */
  categoryId: text("category_id").references(() => categories.id),
  categorySnapshot: jsonb("category_snapshot").$type<CategorySnapshot>(),
  /**
   * 以 Organization 名义发布时的发布 Member 的用户 id（ADR 0007，
   * #184）：个人发布的 Job 为 NULL。只打通存取，写入在 #9 的后续子票。
   */
  publishedBy: text("published_by"),
  /**
   * Job 要求的 Equipment（#378，GLOSSARY「Equipment」）：取值在
   * EQUIPMENT_IDS 白名单里，空数组 = 不要求，NULL（旧 Job）= 不要求。
   */
  requiredEquipment: jsonb("required_equipment").$type<EquipmentId[]>(),
  /**
   * Job 要求接单 Worker 持有的 Credential 类型的 id（#498）：空数组 =
   * 不要求，NULL（旧 Job）= 不要求。存的是 CredentialType.id，Credential
   * 类型存库且 Operator 可新增，所以不设白名单约束。
   */
  requiredCredentials: jsonb("required_credentials").$type<string[]>(),
  /**
   * 过期前 24 小时给 Requester 发过加价提醒的时间（#392）：NULL =
   * 还没发过，一个 Job 只提醒一次。写法照 assignments.reminderSentAt
   * （可空，不能用 notNull 的 at() 助手）。
   */
  expiryReminderSentAt: timestamp("expiry_reminder_sent_at", {
    withTimezone: true,
    mode: "date",
  }),
  /**
   * 过期提醒已尝试、但一条都没送达的轮数（#1533）：≥3 视为已放弃。
   * 旧 Job 视为 0（notNull + default），0 读回不放键。
   */
  expiryReminderAttempts: integer("expiry_reminder_attempts")
    .notNull()
    .default(0),
  /**
   * 过期提醒上次尝试的时间（#3756，JOB-050）：重试按它退避——第 2 次
   * 至少隔 30 秒、第 3 次至少隔 2 分钟。NULL = 还没试过。写法照上面的
   * expiryReminderSentAt（可空，不能用 notNull 的 at() 助手）。
   */
  expiryReminderLastAttemptAt: timestamp("expiry_reminder_last_attempt_at", {
    withTimezone: true,
    mode: "date",
  }),
  /**
   * 新 Job 短信推送已执行的时间（#825）：NULL = 还没推过，一个 Job
   * 只推一轮。写法照上面的 expiryReminderSentAt（#392）。
   */
  newJobPushedAt: timestamp("new_job_pushed_at", {
    withTimezone: true,
    mode: "date",
  }),
  /**
   * 重新放出的时刻（#2554，No-show 后 Requester 把过期的单再放出）：
   * NULL = 旧 Job / 未重新放出。可空列（不能用 notNull 的 at() 助手），
   * 写法照上面的 newJobPushedAt。
   */
  reopenedAt: timestamp("reopened_at", {
    withTimezone: true,
    mode: "date",
  }),
  /**
   * 第一次延长前的 Time Window 结束时间（#2554）：重新放出的单再延长
   * 时，上限按它算。NULL = 旧 Job / 未重新放出。
   */
  originalTimeWindowEnd: timestamp("original_time_window_end", {
    withTimezone: true,
    mode: "date",
  }),
  /**
   * 支付失败的单被 Requester 隐藏的时间（#1409，#695 决定 Q2=A）：
   * NULL = 没隐藏。只经 hideFailedJob 条件写入（paymentFailed 且还是
   * NULL 时），jobColumns 不含这一列——整体覆盖不碰它、保留已存的值。
   * 单被转回 open 后不清，读的一方先看 status。
   */
  hiddenAt: timestamp("hidden_at", { withTimezone: true, mode: "date" }),
  /**
   * 发布防重复提交的提交令牌（#1432，#1128 追加要求，方案 A 已由人
   * 确认）：saveJobAwaitingPayment 带令牌落库时写入。同一令牌第二次
   * 落库撞 jobs_submission_token_unique，整个事务回滚。只在这一个
   * insert 里写；jobColumns 不含这一列——updateJob 整体覆盖不碰它
   * （同 hidden_at 的理由，否则会把已存的令牌清成 NULL）。
   */
  submissionToken: text("submission_token"),
}, (table) => [
  // 部分唯一索引：NULL 不参与唯一（历史行与不带令牌的发布全为 NULL）。
  // 写法同 assignments_job_id_live_unique。
  uniqueIndex("jobs_submission_token_unique")
    .on(table.submissionToken)
    .where(sql`submission_token IS NOT NULL`),
  // Grab 列表（#2473）只取 status = 'open' 的单、按 seq 排序；部分索引
  // 只收开放单，历史单（绝大多数非 open）不进索引，表再大也不用扫全表。
  // 写法同 assignments_auto_grabbed_at_idx。
  index("jobs_open_seq_idx")
    .on(table.seq)
    .where(sql`status = 'open'`),
  // 运营 Job 列表分页（#3086 / STR-015）按 ORDER BY published_at DESC,
  // id ASC 排序切页，量级（1 万单）下没有索引会退化为全表扫描加排序。
  // DESC 显式补 nullsFirst：查询里 desc() 不带 nulls 选项，PostgreSQL
  // 的默认是 NULLS FIRST，索引要与它完全一致才能免排序（drizzle-kit
  // 对裸 .desc() 生成 NULLS LAST，顺序对不上规划器弃用）。
  index("jobs_published_at_id_idx").on(
    table.publishedAt.desc().nullsFirst(),
    table.id,
  ),
  // Requester 侧列表分页（#3623，#3616 拆 1）按 requester_id 等值过滤
  // 再按 ORDER BY published_at DESC, id ASC 切页：requester_id 在前吃掉
  // 等值条件，其余按序排，免全表排序。DESC 显式补 nullsFirst，写法与
  // 理由同 jobs_published_at_id_idx。
  index("jobs_requester_published_at_id_idx").on(
    table.requesterId,
    table.publishedAt.desc().nullsFirst(),
    table.id,
  ),
  // 到期规则与奖金按单读（#3617，#3615 拆 1）的三个窄读方法各配一个
  // 部分索引，写法同 jobs_open_seq_idx：只收各自查询要的那部分行。
  // listOpenJobsStartingBy（#3618 到期 / 提醒规则取超集）按
  // time_window_start 找 start ≤ until 的开放单。
  index("jobs_open_time_window_start_idx")
    .on(table.timeWindowStart)
    .where(sql`status = 'open'`),
  // listJobsByStatus('pendingPayment')（#3618 支付对账）：待支付单是
  // 少数，按 seq 扫它自己的索引。
  index("jobs_pending_payment_seq_idx")
    .on(table.seq)
    .where(sql`status = 'pendingPayment'`),
  // listOpenJobsNotPushed（#3619 新单推送）：只收还没推送过的开放单，
  // 推送过（new_job_pushed_at 有值）的历史单不进索引。
  index("jobs_open_unpushed_seq_idx")
    .on(table.seq)
    .where(sql`status = 'open' AND new_job_pushed_at IS NULL`),
]);

/**
 * Job 发布时附的照片 ref（#2264，#1492 拆 1/6）：发布时写一次，之后不增
 * 不改；Job 取消或过期也不删（#1492 Q3，S3 对象同样保留）。放独立表而
 * 不是 jobs 加数组列：`photos/:ref` 要按 ref 反查 Job（ref 唯一索引），
 * 且不改 Job 类型与 jobColumns。主键 (job_id, position)：同一 Job 的
 * 并发第二次写入撞主键，整条批量 insert 回滚。
 */
export const jobPhotos = pgTable(
  "job_photos",
  {
    jobId: text("job_id")
      .notNull()
      .references(() => jobs.id),
    ref: text("ref").notNull().unique(),
    position: integer("position").notNull(),
  },
  (table) => [primaryKey({ columns: [table.jobId, table.position] })],
);

/**
 * Job 的付款记录（#517，#23 的决定 Q1=A：先落库、后扣款）：每个 Job 一行，
 * 与 Job 在同一事务里落库（saveJobAwaitingPayment）；支付结果由支付网关
 * 的 webhook 推进（settleJobPayment）。price 是 Job 价格（Worker 到手）、
 * fee 是 Service Fee（平台收），分开存两列（ADR 0004 价格透明）。
 */
export const jobPayments = pgTable(
  "job_payments",
  {
    /** 主键就是 job_id：一个 Job 最多一条付款记录，外键指向 jobs。 */
    jobId: text("job_id")
      .primaryKey()
      .references(() => jobs.id),
    /** 支付网关的 Payment Intent id：落库时还没有（NULL），拿到后补写。 */
    paymentIntentId: text("payment_intent_id").unique(),
    price: cents("price"),
    fee: cents("fee"),
    // 支付手续费（ADR 0033 §6，费率 4a/6）：平台代收、覆盖 Stripe 成本，
    // 单独一列、与 price/fee 分开展示。本票先加列，恒为 0；真正收费由
    // #2959 接上。
    paymentFee: cents("payment_fee").default(0),
    status: text("status").$type<JobPaymentStatus>().notNull().default("pending"),
    // 发布那一刻用的 Organization 付款方式（Stripe 的两个 id，#1121，
    // ADR 0010）：落库带 customer 才写，可空。只存 id 不存卡号。
    customerId: text("customer_id"),
    paymentMethodId: text("payment_method_id"),
    // 结算失败的原因码（#1121）：只在 failed 结算生效时写，可空；
    // 恢复成 succeeded 时清空（#3342）。只放机器码不放网关原始消息。
    failureReason: text("failure_reason"),
    createdAt: at("created_at"),
  },
  // 存储层兜底（写法同 tier_rules，#216）：状态白名单，越界由调用方
  // 先挡，这里防绕过 core 直接写库。
  (table) => [
    check(
      "job_payments_status_check",
      sql`${table.status} in ('pending', 'succeeded', 'failed')`,
    ),
    // 支付手续费不为负（同 top_ups_amount_check 的金额兜底）。
    check(
      "job_payments_payment_fee_check",
      sql`${table.paymentFee} >= 0`,
    ),
  ],
);

/**
 * Top-up 补付记录（#1985，ADR 0018「先记待补付，到账再生效」）：Price
 * Change 加价或 Variation 获批后 Requester 另付的一笔差额。一次只有一笔
 * pending：同一个 Job 的 price_change、同一条 Variation
 * （assignment_id + variation_index）各由一个部分唯一索引挡并发，重复
 * 提交沿用已有那一笔（savePendingTopUp），pending 之外的状态不受限，
 * 同一个 Job 历史上可以有多笔 applied。amount 是差额（Worker 到手部分
 * 的增量）、fee 是对应的 Service Fee，分开存（ADR 0004 价格透明）。
 * payment_intent_id 先记待补付、后建 PI（NULL），拿到后补写；
 * refund_reference 是退款的网关凭据，转 refunded 时写；applied_at 是
 * 生效时间，转 applied 时写、之后不变（资金来源的 effectiveAt 读它）。
 */
export const topUps = pgTable(
  "top_ups",
  {
    id: text("id").primaryKey(),
    seq: bigserial("seq", { mode: "number" }).notNull().unique(),
    jobId: text("job_id")
      .notNull()
      .references(() => jobs.id),
    kind: text("kind").$type<TopUpKind>().notNull(),
    // kind=variation 时有值：Variation 没有 id，按它在
    // Assignment.variations[] 里的下标定位；price_change 时两列都是 NULL。
    assignmentId: text("assignment_id").references(() => assignments.id),
    variationIndex: integer("variation_index"),
    // kind=price_change 时有值：加价后的新价格（Job 到账后将改成的价格）。
    newPrice: bigint("new_price", { mode: "number" }),
    amount: cents("amount"),
    fee: cents("fee"),
    // 支付手续费（ADR 0033 §6，费率 4a/6）：覆盖这笔差额的 Stripe 成本，
    // 平台代收、单独一列。本票先加列，恒为 0；真正收费由 #2959 接上。
    paymentFee: cents("payment_fee").default(0),
    // 支付网关的 Payment Intent id（NULL）：跨表唯一，一个 intent 至多
    // 挂在一笔 Top-up 上（同 job_payments 的口径）。
    paymentIntentId: text("payment_intent_id").unique(),
    status: text("status").$type<TopUpStatus>().notNull().default("pending"),
    // 退款的网关凭据（幂等键在调用方，#1987）：转 refunded 时写，可空。
    refundReference: text("refund_reference"),
    // 补付生效时间（#3779，VAR-015）：转 applied 时与 updated_at 写同一个
    // 值，之后不再变——退满后标成 refunded 时 updated_at 会改成当前时间。
    // 「已生效资金来源」按它认定（不为空且状态是 applied 或 refunded），
    // 不能拿 updated_at 代替。没生效过的行（pending、void、未生效就整笔
    // 退回的 refunded）为 NULL。
    appliedAt: timestamp("applied_at", { withTimezone: true, mode: "date" }),
    createdAt: at("created_at"),
    updatedAt: at("updated_at"),
  },
  (table) => [
    // 存储层兜底（写法同 job_payments_status_check）：状态白名单，越界
    // 由调用方先挡，这里防绕过 core 直接写库。
    check(
      "top_ups_status_check",
      sql`${table.status} in ('pending', 'applied', 'void', 'refunded')`,
    ),
    // 两类来源的形状：price_change 用 new_price 改价、不带 Assignment；
    // variation 用 assignment_id + variation_index 定位、不带 new_price。
    check(
      "top_ups_kind_shape_check",
      sql`(${table.kind} = 'price_change' and ${table.assignmentId} is null and ${table.variationIndex} is null and ${table.newPrice} is not null) or (${table.kind} = 'variation' and ${table.assignmentId} is not null and ${table.variationIndex} is not null and ${table.newPrice} is null)`,
    ),
    // 金额取值兜底（同 payout_lines_amount_check，#2030 验收）：差额必须
    // 为正、Service Fee 不为负、新价为正、Variation 下标不为负。
    check(
      "top_ups_amount_check",
      sql`${table.amount} > 0 and ${table.fee} >= 0 and (${table.newPrice} is null or ${table.newPrice} > 0) and (${table.variationIndex} is null or ${table.variationIndex} >= 0)`,
    ),
    // 支付手续费不为负（同 job_payments_payment_fee_check）。
    check(
      "top_ups_payment_fee_check",
      sql`${table.paymentFee} >= 0`,
    ),
    // 一次只有一笔 pending（ADR 0018）：两个部分唯一索引，NULL 不参与
    // 唯一，非 pending 的行不受限。
    uniqueIndex("top_ups_price_change_pending_unique")
      .on(table.jobId)
      .where(sql`kind = 'price_change' and status = 'pending'`),
    uniqueIndex("top_ups_variation_pending_unique")
      .on(table.assignmentId, table.variationIndex)
      .where(sql`kind = 'variation' and status = 'pending'`),
  ],
);

export const assignments = pgTable(
  "assignments",
  {
    id: text("id").primaryKey(),
    seq: bigserial("seq", { mode: "number" }).notNull().unique(),
    /**
     * 一个 Job 至多一条在岗的 Assignment（#629 起放宽：Abandonment、
     * #2555 起再放宽：No-show 后同一个 Job 能被别的 Worker 再 Grab）。
     * 由表级部分唯一索引 assignments_job_id_live_unique（WHERE
     * abandoned_at IS NULL AND no_show_at IS NULL）保证，不再用列级
     * unique 约束。
     */
    jobId: text("job_id").notNull(),
    workerId: text("worker_id").notNull(),
    requesterId: text("requester_id").notNull(),
    status: text("status").$type<AssignmentStatus>().notNull(),
    grabbedAt: at("grabbed_at"),
    checkedInAt: timestamp("checked_in_at", { withTimezone: true, mode: "date" }),
    beforePhotoRef: text("before_photo_ref"),
    /**
     * #20 人工决定 3-B：多张 Check-in 照片存可空数组列，旧单值列保留
     * 不改写；读取用 beforePhotoRefsOf 合并。本票只有存储，无写入命令。
     */
    beforePhotoRefs: text("before_photo_refs").array(),
    /**
     * Check-in 照片的拍摄时间（#412）：与 before_photo_refs 按下标
     * 一一对应，可空数组列。Check-in 时写入，非当事人按隐私裁剪看不到
     * （#1277）；旧单值列 before_photo_ref 没有拍摄时间。
     */
    beforePhotoCapturedAt: timestamp("before_photo_captured_at", {
      withTimezone: true,
      mode: "date",
    }).array(),
    evidence: jsonb("evidence").$type<CompletionEvidence>(),
    /** 本期恒为空数组；已批准项在 Acceptance 时计入 Worker 应付。 */
    variations: jsonb("variations").$type<Variation[]>().notNull().default([]),
    /** 打回记录（#100）：时间存 jsonb 里是字符串，读回在适配器转 Date。 */
    rejections: jsonb("rejections").$type<Rejection[]>().notNull().default([]),
    disputedAt: timestamp("disputed_at", { withTimezone: true, mode: "date" }),
    reminderSentAt: timestamp("reminder_sent_at", {
      withTimezone: true,
      mode: "date",
    }),
    /**
     * 验收提醒已尝试、但一条都没送达的轮数（#1533）：≥3 视为已放弃。
     * 旧 Assignment 视为 0（notNull + default），0 读回不放键。
     */
    acceptanceReminderAttempts: integer("acceptance_reminder_attempts")
      .notNull()
      .default(0),
    /**
     * Check-in 定位（#165，#40 决定 2-A）：隐私数据，未提供时四列全 NULL。
     * 经纬度 4 位小数用 float8（numeric 读回是字符串，不用），精度是米
     * （入口 normalizeGeoFix 已限 0–100000，integer 不会溢出）。
     */
    checkInLat: doublePrecision("check_in_lat"),
    checkInLng: doublePrecision("check_in_lng"),
    checkInAccuracyM: integer("check_in_accuracy_m"),
    checkInLocatedAt: timestamp("check_in_located_at", {
      withTimezone: true,
      mode: "date",
    }),
    /** Completion Evidence 定位（#165）：同上，不进 evidence jsonb。 */
    evidenceLat: doublePrecision("evidence_lat"),
    evidenceLng: doublePrecision("evidence_lng"),
    evidenceAccuracyM: integer("evidence_accuracy_m"),
    evidenceLocatedAt: timestamp("evidence_located_at", {
      withTimezone: true,
      mode: "date",
    }),
    /**
     * 定位清理时保留的距离档（#3325 第 7 项，1/4）：清理坐标那一刻
     * 按当时还存着的两边坐标算好落库（ADR 0017：suburb 估算与无对比
     * 点记 unavailable，库里不判距离）。未清理（或清理时该相本来
     * 就没有定位）保持 NULL，读回不放键。
     */
    checkInDistanceBand: text("check_in_distance_band").$type<DistanceBand>(),
    evidenceDistanceBand: text("evidence_distance_band").$type<DistanceBand>(),
    acceptedAt: timestamp("accepted_at", { withTimezone: true, mode: "date" }),
    /**
     * 验收方式（#3318）：acceptance 写入，manual（发单方手动）或 auto
     *（72h 窗口自动）。旧行为 NULL，事件记录按 72h 窗口推断显示。
     */
    acceptanceMethod: text("acceptance_method").$type<"manual" | "auto">(),
    /**
     * 验收的操作成员的 userId（#3796，ACC-021）：只有发单方手动验收才
     * 写，72h 自动验收和旧数据为 NULL，事件记录回落显示企业名。
     * 无默认值、不回填。
     */
    acceptedBy: text("accepted_by"),
    /**
     * 重新放出时刻（#3318）：No-show 后该 Assignment 被重新放出
     *（reopenAfterNoShow）的时刻，一条 Assignment 至多被放出一次。
     * 旧行为 NULL，事件记录只显示 job.reopenedAt 那一条。
     */
    reopenedAt: timestamp("reopened_at", {
      withTimezone: true,
      mode: "date",
    }),
    /**
     * Abandonment（#19、#629）的时刻：仅 Abandonment 写入，有值即这条
     * Assignment 是因 Abandonment 进入 withdrawn 的。有值就不占 Job 的
     * 唯一索引位（Job 可再被 Grab）；旧数据全为 NULL，读回不带键。
     */
    abandonedAt: timestamp("abandoned_at", { withTimezone: true, mode: "date" }),
    // No-show 判定时刻（#2546）：有值即因 No-show 进入 withdrawn。可空、
    // 不参与 assignments_job_id_live_unique（#2533 D3，#2555 放宽）。
    noShowAt: timestamp("no_show_at", { withTimezone: true, mode: "date" }),
    /**
     * 自动抢到（Auto Grab）的成交时刻（#1997，ADR 0014「上限和间隔
     * 怎么算」）：调度进程代抢成交时写入，手动 Grab 保持 NULL。每天
     * 上限和两单最小间隔只按非 NULL 行计数；状态推进不改它。
     */
    autoGrabbedAt: timestamp("auto_grabbed_at", {
      withTimezone: true,
      mode: "date",
    }),
  },
  (table) => [
    // 每个 Job 至多一条在岗的 Assignment：Abandonment（#629）与
    // No-show（#2533 D3，#2555）的行都不再占位，Job 可再被 Grab。写法同
    // warranty_claims_one_open_per_assignment 的部分唯一索引；迁移
    // 0030 先建旧索引（只放宽到 abandoned_at 非空的行）、再删旧的
    // assignments_job_id_unique 列级约束，0095 换成下面这个（先建
    // assignments_job_id_live_unique 再删旧索引）。
    uniqueIndex("assignments_job_id_live_unique")
      .on(table.jobId)
      .where(sql`abandoned_at IS NULL AND no_show_at IS NULL`),
    // listAutoGrabsSince（#1997）按 auto_grabbed_at 取一段时间内的自动
    // 成交，调度进程每轮都查（#1998）；部分索引只收自动单（手动 Grab
    // 为 NULL），表再大也不用扫全表。
    index("assignments_auto_grabbed_at_idx")
      .on(table.autoGrabbedAt)
      .where(sql`auto_grabbed_at IS NOT NULL`),
    // 运营 Job 列表分页（#3086 / STR-015）：按 job_id IN (...) 取本页
    // 全部 Assignment 并按 seq 排序，以及 inProgress 过滤的相关子查询
    // （job_id = ? 的最后一行 abandoned_at 为空的行）都走本索引；
    // assignments_job_id_live_unique 是部分索引，这两处用不上。
    index("assignments_job_id_seq_idx").on(table.jobId, table.seq),
    // 抢单并发检查（按档位的在岗单数上限）与进行中时间窗
    // 查询（#3168）都按 worker_id + status 过滤 assignments：组合索引
    // 避免按 Worker 查时全表扫。
    index("assignments_worker_id_status_idx").on(
      table.workerId,
      table.status,
    ),
    // 后台到期规则（#3541）按 status 状态集合扫到期候选行（#3540 的
    // listAssignmentsByStatusOrIds）：前导列 status 过滤，seq 让结果
    // 免 Sort 按写入顺序出。
    index("assignments_status_seq_idx").on(table.status, table.seq),
    // 定位保留清理（#3542）按验收时刻取截止前的已验收行（#3540 的
    // listAssignmentsAcceptedBeforeOrIds）：部分索引只收已验收的行，
    // 绝大多数未验收行不进索引。
    index("assignments_accepted_at_idx")
      .on(table.acceptedAt)
      .where(sql`accepted_at IS NOT NULL`),
    // 运营奖金候选月份窄查询（#3545 的 listAssignmentsForBonusMonth）：
    // no_show_at / abandoned_at 各一个 IS NOT NULL 时间条件与 accepted_at
    // 的 OR 在一起，各配一个部分索引（#3602，写法照
    // assignments_accepted_at_idx），查询按 BitmapOr 逐条件走索引。
    index("assignments_no_show_at_idx")
      .on(table.noShowAt)
      .where(sql`no_show_at IS NOT NULL`),
    index("assignments_abandoned_at_idx")
      .on(table.abandonedAt)
      .where(sql`abandoned_at IS NOT NULL`),
    // 距离档取值白名单（#3325 第 7 项，1/4），写法照
    // categories_evidence_type_check。
    check(
      "assignments_check_in_distance_band_check",
      sql`${table.checkInDistanceBand} is null or ${table.checkInDistanceBand} in ('within500m', '500mTo2km', 'beyond2km', 'unavailable')`,
    ),
    check(
      "assignments_evidence_distance_band_check",
      sql`${table.evidenceDistanceBand} is null or ${table.evidenceDistanceBand} in ('within500m', '500mTo2km', 'beyond2km', 'unavailable')`,
    ),
  ],
);

/**
 * 质保期内 Requester 对 accepted Assignment 提出的返修请求（#355，
 * GLOSSARY：Warranty Claim；状态机见 app/core/warranty-claim.ts）。
 * 正文存原文和原文语言（LocalizedText）；NUL 等非法字符在 core 层
 * （validateClaimDescription）挡掉，不依赖数据库报错。「同一 Assignment
 * 至多一张挡住发起的 Claim」（open / accepted / repairSubmitted /
 * reassigned，#1685）由 partial unique index 兜底——应用层先查一遍，
 * 并发下同时插入时靠它保证只有一张（插入撞 23505 转业务错误）。
 */
export const warrantyClaims = pgTable(
  "warranty_claims",
  {
    id: text("id").primaryKey(),
    seq: bigserial("seq", { mode: "number" }).notNull().unique(),
    assignmentId: text("assignment_id")
      .notNull()
      .references(() => assignments.id),
    jobId: text("job_id").notNull(),
    requesterId: text("requester_id").notNull(),
    /** 原 Worker（提出时从 Assignment 复制，返修只找本人）。 */
    workerId: text("worker_id").notNull(),
    description: jsonb("description").$type<LocalizedText>().notNull(),
    status: text("status").$type<WarrantyClaimStatus>().notNull(),
    raisedAt: at("raised_at"),
    /** Worker 接受（accepted）或拒绝（refused）的时刻。 */
    respondedAt: timestamp("responded_at", { withTimezone: true, mode: "date" }),
    repairSubmittedAt: timestamp("repair_submitted_at", {
      withTimezone: true,
      mode: "date",
    }),
    /**
     * Worker 提交返修时附的说明（#2802）：原文和原文语言
     *（LocalizedText，说明选填），可空；NUL 等非法字符在 core 层
     *（validateDisputeStatement 同一规则）挡掉。
     */
    repairNote: jsonb("repair_note").$type<LocalizedText>(),
    /**
     * Worker 返修照片 refs（#2802）：与完工凭证同一个照片存储，上传
     * 后按顺序落这里；/photos/:ref 用 findClaimByRepairPhotoRef 授权。
     * 没提交返修凭证（input 必填之前的旧数据）就是空数组，不回填。
     */
    repairPhotoRefs: jsonb("repair_photo_refs")
      .$type<string[]>()
      .notNull()
      .default([]),
    /** Requester 确认关闭或超时的时刻；refused 时为 NULL（结束即 respondedAt）。 */
    closedAt: timestamp("closed_at", { withTimezone: true, mode: "date" }),
    /**
     * 超时规则标 timedOut 的时刻（#3319）：只由超时规则写入、之后不被
     * 覆盖（closed_at 在确认 / 赔付时改写成确认时刻）；可空，列加入前
     * 超时的存量不回填。
     */
    timedOutAt: timestamp("timed_out_at", { withTimezone: true, mode: "date" }),
    /**
     * Recovery 已结清的时刻（#1023）：该 Worker 的 RECOVERY 余额 ≥ 0 时由
     * 滞留规则写上，之后不再进入扫描范围（只新增列，不回填）；未结清
     * 为 NULL。
     */
    recoverySettledAt: timestamp("recovery_settled_at", {
      withTimezone: true,
      mode: "date",
    }),
    /**
     * 直接走 guarantee 赔付时执行操作的 Operator id（R5-19）：分录 memo
     * 不再带运营 id，操作人改落这里。经财务确认的 Dispute 路径操作人在
     * warranty_disputes.confirmed_by，不写本列；列加入前赔付的存量为
     * NULL（不回填）。
     */
    guaranteedBy: text("guaranteed_by"),
  },
  (table) => [
    index("warranty_claims_assignment_id_idx").on(table.assignmentId),
    // 「同一 Assignment 至多一张挡住发起的 Claim」（open / accepted /
    // repairSubmitted / reassigned，#1685）：迁移 0064 按新状态集合重建。
    uniqueIndex("warranty_claims_one_open_per_assignment")
      .on(table.assignmentId)
      .where(sql`status in ('open', 'accepted', 'repairSubmitted', 'reassigned')`),
  ],
);

/**
 * 返修单（#458，#332 决定 4A）：财务 Operator 对 refused / timedOut 的
 * Claim 指派另一名 Worker 返修。job_id 存 claim.job_id（额度按 Job 汇总，
 * 不设外键，同 warranty_claims.job_id）；fee 指派时只占 Guarantee 累计
 * 额度、不写账本（Requester 确认后入账，4b）。「一张 Claim 至多一张
 * 进行中返修单」由 partial unique index 兜底——应用层先做 Claim 的条件
 * 状态流转（reassigned 后不能再指派），并发下同时插入时靠它保证只有
 * 一张（与 warranty_claims_one_open_per_assignment 同一写法）。
 */
export const warrantyRepairs = pgTable(
  "warranty_repairs",
  {
    id: text("id").primaryKey(),
    seq: bigserial("seq", { mode: "number" }).notNull().unique(),
    claimId: text("claim_id")
      .notNull()
      .references(() => warrantyClaims.id),
    jobId: text("job_id").notNull(),
    /** 被指派的另一名 Worker（不是 Claim 存的原 Worker）。 */
    workerId: text("worker_id").notNull(),
    fee: cents("fee"),
    status: text("status").$type<WarrantyRepairStatus>().notNull(),
    assignedBy: text("assigned_by").notNull(),
    assignedAt: at("assigned_at"),
    submittedAt: timestamp("submitted_at", { withTimezone: true, mode: "date" }),
    completedAt: timestamp("completed_at", {
      withTimezone: true,
      mode: "date",
    }),
    /** 超时 / 取消（#758）的时刻；进行中（assigned / submitted）为 NULL。 */
    endedAt: timestamp("ended_at", { withTimezone: true, mode: "date" }),
    /** 财务 Operator 取消（#884）的操作人 id；超时结束与进行中为 NULL。 */
    cancelledBy: text("cancelled_by"),
    /**
     * 另派返修产生的 Recovery 满 90 天未扣回的升级时刻（#759）；
     * 未升级为 NULL。
     */
    recoveryEscalatedAt: timestamp("recovery_escalated_at", {
      withTimezone: true,
      mode: "date",
    }),
    /**
     * Recovery 已结清的时刻（#1023）：该 Worker 的 RECOVERY 余额 ≥ 0 时由
     * 滞留规则写上，之后不再进入扫描范围（只新增列，不回填）；未结清
     * 为 NULL。
     */
    recoverySettledAt: timestamp("recovery_settled_at", {
      withTimezone: true,
      mode: "date",
    }),
  },
  (table) => [
    index("warranty_repairs_claim_id_idx").on(table.claimId),
    uniqueIndex("warranty_repairs_one_active_per_claim")
      .on(table.claimId)
      .where(sql`status in ('assigned', 'submitted')`),
  ],
);

/**
 * Dispute 记录（#423，GLOSSARY「Dispute」）：每个 Assignment 至多一条
 *（assignment_id 是主键，GLOSSARY「每个 Assignment 至多一次 Dispute」）。
 * 裁决两步留痕：先提交（verdict_kind / worker_bps / submitted_*），
 * 涉及资金的由财务确认（confirmed_*）后才写账本；resolved_at 是结案
 * 时刻（确认后 Assignment 仍停在 disputed、不写 acceptedAt，#22 人工
 * 决定）。说明 / 照片 / Rework 指令的填写命令在后续票，本票只有存储。
 * kind 区分来路（#2559）：rejection 是验收打回的 Dispute，noShow 是
 * Worker 对 No-show 判定的误判申诉——同一张表、同一列 verdict_kind，
 * 两种裁定取值互不重叠（CHECK 不做跨列约束，写入路径保证一致）。
 */
export const disputes = pgTable(
  "disputes",
  {
    assignmentId: text("assignment_id")
      .primaryKey()
      .references(() => assignments.id),
    seq: bigserial("seq", { mode: "number" }).notNull().unique(),
    jobId: text("job_id").notNull(),
    /** Dispute 的来路（#2559）：验收打回（默认）或 No-show 误判申诉。 */
    kind: text("kind").$type<DisputeKind>().notNull().default("rejection"),
    raisedBy: text("raised_by"),
    statement: jsonb("statement").$type<LocalizedText>(),
    photoRefs: jsonb("photo_refs").$type<string[]>().notNull().default([]),
    reworkOrderedBy: text("rework_ordered_by"),
    reworkOrderedAt: timestamp("rework_ordered_at", {
      withTimezone: true,
      mode: "date",
    }),
    /** 交 Operator 终裁（escalate，#1349）：实际操作的用户——以
     * Organization 名义操作时记 Member 的 user id（ADR 0007），不是 orgId。 */
    escalatedBy: text("escalated_by"),
    escalatedAt: timestamp("escalated_at", {
      withTimezone: true,
      mode: "date",
    }),
    verdictKind: text("verdict_kind").$type<
      DisputeVerdictKind | NoShowVerdictKind
    >(),
    /** 拆分比例（基点，1–9999）；只有 verdict_kind = 'split' 时非空。 */
    workerBps: integer("worker_bps"),
    submittedBy: text("submitted_by"),
    submittedAt: timestamp("submitted_at", { withTimezone: true, mode: "date" }),
    confirmedBy: text("confirmed_by"),
    confirmedAt: timestamp("confirmed_at", {
      withTimezone: true,
      mode: "date",
    }),
    resolvedAt: timestamp("resolved_at", { withTimezone: true, mode: "date" }),
  },
  (table) => [
    // 存储层兜底：verdict_kind 只在六种裁定里（NULL = 还没裁定）。
    // #2559 起新增 No-show 的两种，已有四种不动（#2533 问题 3：只新增
    // 取值的超集，迁移先 DROP 再 ADD 同名约束，放行见
    // app/db/migration-safety.ts 的白名单）。
    check(
      "disputes_verdict_kind_check",
      sql`${table.verdictKind} in ('payWorker', 'refundRequester', 'split', 'rework', 'noShowOverturned', 'noShowUpheld')`,
    ),
    // 存储层兜底（#2559）：kind 只认两种来路，防绕过 core 直接写库。
    check(
      "disputes_kind_check",
      sql`${table.kind} in ('rejection', 'noShow')`,
    ),
  ],
);

/**
 * 被驳回的裁决提交留痕（#2395，GLOSSARY「Dispute」）：另一位财务权限的
 * Operator 驳回待确认的资金类裁决时，把被驳回的那次提交（种类、拆分
 * 比例、提交人、提交时刻）连同驳回人、驳回时刻原样写进来，再清空
 * disputes 表上的 submit 四列——两步在驳回的同一个事务里，这份表是那次
 * 提交唯一的留痕去处。一个 Dispute 可以反复「驳回 → 重新提交 → 再驳回」
 *（assignment_id 不是主键），表只插入不回改（只插入触发器在迁移 0088
 * 里手写，写法同 bad_faith_flag_events 的 0057）。#433 决定过「只存不
 * 显示」，#3645 起运营证据页按单读（DisputeStore.verdictRejectionsFor）。
 */
export const disputeVerdictRejections = pgTable(
  "dispute_verdict_rejections",
  {
    seq: bigserial("seq", { mode: "number" }).primaryKey(),
    assignmentId: text("assignment_id")
      .notNull()
      .references(() => assignments.id),
    verdictKind: text("verdict_kind").$type<DisputeVerdictKind>().notNull(),
    /** 拆分比例（基点，1–9999）；只有 verdict_kind = 'split' 时非空。 */
    workerBps: integer("worker_bps"),
    submittedBy: text("submitted_by").notNull(),
    submittedAt: timestamp("submitted_at", {
      withTimezone: true,
      mode: "date",
    }).notNull(),
    rejectedBy: text("rejected_by").notNull(),
    rejectedAt: timestamp("rejected_at", {
      withTimezone: true,
      mode: "date",
    }).notNull(),
    /**
     * 驳回原因（#3813）：core trim 后的原文，上限由 core 校验
     * （MAX_REJECTION_REASON_LENGTH），列上不加约束。可空且不回填：加列
     * 之前的留痕没有原因，页面入口接上之前的驳回也可以不带原因
     * （#3814 起必填）。
     */
    reason: text("reason"),
  },
  (table) => [
    // 按 Assignment 读一个 Dispute 的驳回历史并按发生顺序。
    index("dispute_verdict_rejections_assignment_id_seq_idx").on(
      table.assignmentId,
      table.seq,
    ),
    // 存储层兜底（#216）：只认四种裁决，worker_bps 与提交时的口径一致
    //（parseWorkerBps 的 1–9999，NULL = 非 split 裁决），防绕过 core
    // 直接写库。
    check(
      "dispute_verdict_rejections_verdict_kind_check",
      sql`${table.verdictKind} in ('payWorker', 'refundRequester', 'split', 'rework')`,
    ),
    check(
      "dispute_verdict_rejections_worker_bps_check",
      sql`${table.workerBps} is null or ${table.workerBps} between 1 and 9999`,
    ),
  ],
);

/**
 * No-show 裁定的审计事件（#2559，GLOSSARY「No-show」）：Operator 裁定
 * Worker 的 No-show 误判申诉（误判成立 / 不成立）时写一条，与 disputes
 * 行上的裁定写入在同一个事务里落库。只插入不回改（只插入触发器在迁移
 * 0096 里手写，写法同 dispute_verdict_rejections 的 0088）；No-show 不动
 * 钱、不走财务四眼，#2561 撤销 Reliability 扣分时以这份记录为准。
 * assignment_id 设外键（每个 Assignment 至多一条申诉，disputes 主键
 * 已保证），operator_id 不设：与 bad_faith_flag_events 同理。
 */
export const noShowVerdictEvents = pgTable(
  "no_show_verdict_events",
  {
    seq: bigserial("seq", { mode: "number" }).primaryKey(),
    assignmentId: text("assignment_id")
      .notNull()
      .references(() => assignments.id),
    verdictKind: text("verdict_kind").$type<NoShowVerdictKind>().notNull(),
    /** 裁定的 Operator。 */
    operatorId: text("operator_id").notNull(),
    at: at("at"),
  },
  (table) => [
    // 按 Assignment 读一个申诉的裁定历史并按发生顺序：照
    // dispute_verdict_rejections 的 (assignment_id, seq)。
    index("no_show_verdict_events_assignment_id_seq_idx").on(
      table.assignmentId,
      table.seq,
    ),
    // 存储层兜底（#216）：只认两种 No-show 裁定，防绕过 core 直接写库。
    check(
      "no_show_verdict_events_verdict_kind_check",
      sql`${table.verdictKind} in ('noShowOverturned', 'noShowUpheld')`,
    ),
  ],
);

/**
 * Dispute 败诉事件（#437，GLOSSARY「Reliability」）：裁决全退 Requester
 * 确认时给 Worker 记一条，与确认留痕在同一个事务里写入；扣分权重由
 * #19 的 Reliability 计算读取。Dispute 没有独立 id，assignment_id 就是
 * disputes 的主键；主键兼作兜底去重（一个 Dispute 至多一条败诉事件），
 * 正常路径的去重在 confirmWithEntries 的条件 UPDATE，靠捕获唯一冲突
 * 实现幂等会让「未确认却已记败诉」成为可能，不这么做。
 */
export const disputeLossEvents = pgTable(
  "dispute_loss_events",
  {
    assignmentId: text("assignment_id")
      .primaryKey()
      .references(() => assignments.id),
    seq: bigserial("seq", { mode: "number" }).notNull().unique(),
    workerId: text("worker_id").notNull(),
    at: at("at"),
  },
  // 按 Worker 查（Reliability 计算按 Worker 汇总），照 warranty_claims。
  (table) => [index("dispute_loss_events_worker_id_idx").on(table.workerId)],
);

/**
 * Bad-faith Flag 事件（#438 拆 1/3，GLOSSARY「Bad-faith Flag」）：Operator
 * 打标记、撤销各一条的审计记录，只插入不回改（只插入触发器在迁移 0057
 * 里手写，写法同 recovery_actions 的 0047）。Requester 当前是否被标记看
 * 他最后一条事件，不另存状态列。requester_id / operator_id /
 * assignment_id 都不设外键：Organization 名下的单 requester_id 是 orgId、
 * 不在 users 表里（ADR 0007），assignment_id 只有打标记时有值。
 */
export const badFaithFlagEvents = pgTable(
  "bad_faith_flag_events",
  {
    seq: bigserial("seq", { mode: "number" }).primaryKey(),
    requesterId: text("requester_id").notNull(),
    action: text("action").$type<BadFaithFlagAction>().notNull(),
    /** 打标记时的来源 Assignment（Dispute 所在的单）；撤销为 NULL。 */
    assignmentId: text("assignment_id"),
    /** 操作的 Operator（打标记时就是提交裁决的那个人）。 */
    operatorId: text("operator_id").notNull(),
    /** Operator 写明的理由（自由文本，只给 Operator 看，不进日志）。 */
    reason: text("reason").notNull(),
    at: at("at"),
  },
  (table) => [
    // 按 Requester 查事件并按发生顺序读：照 notifications 的 (user_id, seq)。
    index("bad_faith_flag_events_requester_id_seq_idx").on(
      table.requesterId,
      table.seq,
    ),
    // 存储层兜底（#216）：只认 flag / revoke，防绕过 core 直接写库。
    check(
      "bad_faith_flag_events_action_check",
      sql`${table.action} in ('flag', 'revoke')`,
    ),
  ],
);

/**
 * Worker Ban 事件（#1937，GLOSSARY「Ban」）：Operator 下 Ban / 解除各
 * 一条的审计记录，只插入不回改（只插入触发器在迁移 0073 里手写，写法
 * 同 bad_faith_flag_events 的 0057）。当前是否被 Ban 看最后一条事件，
 * 到期按读取时传入的当前时间判断，不另存状态列（app/core/
 * worker-ban-state.ts 的 activeBanFromEvents）。worker_id 设外键 users：
 * Ban 只针对真实存在的 Worker（orgId 之类不进来）；operator_id 不设，
 * 与 bad_faith_flag_events 同理。
 */
export const workerBanEvents = pgTable(
  "worker_ban_events",
  {
    seq: bigserial("seq", { mode: "number" }).primaryKey(),
    workerId: text("worker_id")
      .notNull()
      .references(() => users.id),
    action: text("action").$type<WorkerBanAction>().notNull(),
    /** 操作的 Operator。 */
    operatorId: text("operator_id").notNull(),
    /** Operator 写明的理由（自由文本，Worker 可见，不进日志）。 */
    reason: text("reason").notNull(),
    /** 到期时刻；不设到期（持续到解除）为 NULL。只有 ban 有值。 */
    expiresAt: timestamp("expires_at", { withTimezone: true, mode: "date" }),
    at: at("at"),
  },
  (table) => [
    // 按 Worker 查最后一条事件（状态判定）与全部历史（审计），照
    // bad_faith_flag_events 的 (requester_id, seq)。
    index("worker_ban_events_worker_id_seq_idx").on(table.workerId, table.seq),
    // 存储层兜底（#216）：只认 ban / unban，防绕过 core 直接写库。
    check(
      "worker_ban_events_action_check",
      sql`${table.action} in ('ban', 'unban')`,
    ),
  ],
);

/**
 * Audit Log 总表（#3098，ADR 0027「Audit Log」，GLOSSARY「Audit Log」）：
 * 平台对「谁对谁的什么数据做了什么」的统一记录，只追加不修改——只插入
 * 触发器在迁移里手写（写法同 worker_ban_events 的 0073）。它不是业务
 * 事件：业务规则读各业务自己的事件表，不读它。只存 ID 和动作，不复制
 * 数据内容，某类个人数据到期删除时不会和它冲突（Data Retention），所以
 * actor_user_id / subject_id / object_id / scope_organization_id 都不设
 * 外键。occurred_at 由数据库 now() 写入；操作人二选一（system 必须不带
 * userId、user 必须带）、数据主体两列同空或同不空、subject_type 只认
 * user / organization，都由 CHECK 兜底（#216）。索引照查询面：时间线、
 * 按操作人、按数据主体、按动作，全部带 occurred_at desc。
 */
export const auditLog = pgTable(
  "audit_log",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    occurredAt: timestamp("occurred_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
    /** 操作人种类：user（真实用户）或 system（Data Retention 到期删除等）。 */
    actorKind: text("actor_kind").$type<AuditActorKind>().notNull(),
    /** 操作的 User id；actor_kind=system 时必须为 NULL。 */
    actorUserId: text("actor_user_id"),
    action: text("action").$type<AuditAction>().notNull(),
    /** 数据主体（是谁的数据）；与 subject_id 同空或同不空。 */
    subjectType: text("subject_type").$type<AuditSubjectType>(),
    subjectId: text("subject_id"),
    /** 对象（被操作的实体）；类型是各领域自定的短标识，不设清单。 */
    objectType: text("object_type"),
    objectId: text("object_id"),
    /** 范围：某个 Organization；NULL 表示平台范围。 */
    scopeOrganizationId: text("scope_organization_id"),
    /** 有理由的操作才填（驳回、驳注销等）。 */
    reason: text("reason"),
  },
  (table) => [
    check(
      "audit_log_actor_kind_check",
      sql`${table.actorKind} in ('user', 'system')`,
    ),
    check(
      "audit_log_actor_check",
      sql`(${table.actorKind} = 'system' and ${table.actorUserId} is null) or (${table.actorKind} = 'user' and ${table.actorUserId} is not null)`,
    ),
    check(
      "audit_log_subject_type_check",
      sql`${table.subjectType} is null or ${table.subjectType} in ('user', 'organization')`,
    ),
    check(
      "audit_log_subject_check",
      sql`(${table.subjectType} is null and ${table.subjectId} is null) or (${table.subjectType} is not null and ${table.subjectId} is not null)`,
    ),
    index("audit_log_occurred_at_idx").on(table.occurredAt.desc()),
    index("audit_log_actor_user_id_occurred_at_idx").on(
      table.actorUserId,
      table.occurredAt.desc(),
    ),
    index("audit_log_subject_id_occurred_at_idx").on(
      table.subjectId,
      table.occurredAt.desc(),
    ),
    index("audit_log_action_occurred_at_idx").on(
      table.action,
      table.occurredAt.desc(),
    ),
  ],
);

/**
 * Warranty Recovery 事件（#1046，GLOSSARY「Recovery」）：Guarantee 赔付
 * （source = 'guarantee'）或另派返修经 Requester 确认（source =
 * 'reassignedRepair'）产生 Recovery 的那一刻，与状态流转、账本分录在
 * 同一次原子写入里记一条，供 Reliability 扣分（#19）按 worker_id 查。
 * 赔付后 Claim 变 guaranteed、确认会覆盖 closed_at，事后读表分不清原来
 * 是拒绝还是超时，所以 cause 只能由命令层在写入那一刻落（#335 decided；
 * PG 的 UPDATE ... RETURNING 拿到的是新值，适配器不能自己推）。
 * worker_id 是 Claim 的原 Worker；不设外键，事件只追加不回改。
 */
export const warrantyRecoveryEvents = pgTable(
  "warranty_recovery_events",
  {
    seq: bigserial("seq", { mode: "number" }).primaryKey(),
    claimId: text("claim_id").notNull(),
    workerId: text("worker_id").notNull(),
    cause: text("cause")
      .$type<WarrantyRecoveryEvent["cause"]>()
      .notNull(),
    source: text("source")
      .$type<WarrantyRecoveryEvent["source"]>()
      .notNull(),
    at: at("at"),
  },
  // 按 Worker 查（Reliability 扣分按 Worker 汇总），照 dispute_loss_events。
  (table) => [index("warranty_recovery_events_worker_id_idx").on(table.workerId)],
);

/**
 * 质保期 Dispute（#1334，GLOSSARY「Dispute」）：Requester 对质保期内
 * refused / timedOut 的 Warranty Claim 发起的争议。按 Claim 记录——
 * 同一个 Assignment 可以有多张 Claim，claim_id 唯一（#432 决定 2A：
 * 每个 Claim 至多一次）就是「每个 Claim 至多一次」的并发最终防线，
 * 插入撞 23505 转业务错误。不改 Claim、Assignment 的状态，也不动账本。
 * 说明 / 照片 / 提交 / 确认几组列的形状照 disputes 表；裁决列（verdict
 * 只在 refund / reject 两值里，金额为退款上限内的分数）由 #1337 使用，
 * 本票只建出来。
 */
export const warrantyDisputes = pgTable(
  "warranty_disputes",
  {
    id: text("id").primaryKey(),
    seq: bigserial("seq", { mode: "number" }).notNull().unique(),
    claimId: text("claim_id")
      .notNull()
      .unique()
      .references(() => warrantyClaims.id),
    assignmentId: text("assignment_id")
      .notNull()
      .references(() => assignments.id),
    // 不设外键，同 warranty_claims.job_id（快照的 Job id，不在 jobs 表
    // 之外维护引用）。
    jobId: text("job_id").notNull(),
    raisedBy: text("raised_by").notNull(),
    raisedAt: at("raised_at"),
    statement: jsonb("statement").$type<LocalizedText>().notNull(),
    photoRefs: jsonb("photo_refs").$type<string[]>().notNull().default([]),
    verdictKind: text("verdict_kind").$type<WarrantyDisputeVerdictKind>(),
    /** 裁决退款的金额（分）；只有 verdict_kind = 'refund' 时非空。 */
    amountCents: bigint("amount_cents", { mode: "number" }),
    submittedBy: text("submitted_by"),
    submittedAt: timestamp("submitted_at", { withTimezone: true, mode: "date" }),
    confirmedBy: text("confirmed_by"),
    resolvedAt: timestamp("resolved_at", { withTimezone: true, mode: "date" }),
  },
  // 存储层兜底（#216）：verdict_kind 只在两种裁决里（NULL = 还没提交）。
  (table) => [
    check(
      "warranty_disputes_verdict_kind_check",
      sql`${table.verdictKind} in ('refund', 'reject')`,
    ),
    // 运营 Dispute 列表（#3794）只取未结案（resolved_at IS NULL）的行、
    // 按 seq 排序；部分索引只收未结案行，已结案的历史行（绝大多数）不进
    // 索引，计数与分页都不用扫全表。写法同 jobs_open_seq_idx；谓词写字面
    // resolved_at IS NULL，不带表名前缀。
    index("warranty_disputes_open_seq_idx")
      .on(table.seq)
      .where(sql`resolved_at IS NULL`),
  ],
);

/**
 * 被驳回的质保期 Dispute 裁决留痕（#3242，GLOSSARY「Dispute」）：财务权限
 * 的另一位 Operator 驳回待确认裁决（#3122 1/3）时，把被清掉的裁决
 *（种类、金额、提交人、提交时刻）连同驳回人、驳回时刻原样写进来，再清空
 * warranty_disputes 上的裁决四列——两步在驳回的同一个事务里，这份表是
 * 那次提交唯一的留痕去处（审计表按 ADR 0027 只存 ID 与动作，没有
 * details）。一个 Dispute 可以反复「驳回 → 重新提交 → 再驳回」（dispute_id
 * 不是主键），表只插入不回改（只插入触发器在迁移 0114 里手写，写法同
 * dispute_verdict_rejections 的 0088）。#433 同款决定：留痕只存不显示，
 * core 端口上没有读，页面读不到。
 */
export const warrantyDisputeVerdictRejections = pgTable(
  "warranty_dispute_verdict_rejections",
  {
    seq: bigserial("seq", { mode: "number" }).primaryKey(),
    disputeId: text("dispute_id")
      .notNull()
      .references(() => warrantyDisputes.id),
    claimId: text("claim_id").notNull(),
    verdictKind: text("verdict_kind")
      .$type<WarrantyDisputeVerdictKind>()
      .notNull(),
    /** 被驳回的裁决退款金额（分）；只有 verdict_kind = 'refund' 时非空。 */
    amountCents: bigint("amount_cents", { mode: "number" }),
    submittedBy: text("submitted_by").notNull(),
    submittedAt: timestamp("submitted_at", {
      withTimezone: true,
      mode: "date",
    }).notNull(),
    rejectedBy: text("rejected_by").notNull(),
    rejectedAt: timestamp("rejected_at", {
      withTimezone: true,
      mode: "date",
    }).notNull(),
  },
  (table) => [
    // 按 Claim 读一个 Dispute 的驳回历史并按发生顺序：照
    // dispute_verdict_rejections 的 (assignment_id, seq)。
    index("warranty_dispute_verdict_rejections_claim_id_seq_idx").on(
      table.claimId,
      table.seq,
    ),
    // 存储层兜底（#216）：只认两种裁决，金额与提交时的口径一致
    //（refund 必须带金额，reject 必须没有），防绕过 core 直接写库。
    check(
      "warranty_dispute_verdict_rejections_verdict_kind_check",
      sql`${table.verdictKind} in ('refund', 'reject')`,
    ),
    check(
      "warranty_dispute_verdict_rejections_amount_cents_check",
      sql`(${table.verdictKind} = 'refund' and ${table.amountCents} is not null) or (${table.verdictKind} = 'reject' and ${table.amountCents} is null)`,
    ),
  ],
);

/**
 * Rating（#480，GLOSSARY「Rating」）：Assignment 进入 accepted 后，
 * Worker 与 Requester 各给对方打一次 1–5 的整数分，提交后不能改。
 * 「同一 Assignment 同一方只评一次」由 (assignment_id, rater_side) 唯一
 * 约束兜底——core 的 rateAssignment 先查后存，并发下同时插入时靠它
 * 保证只成功一次（插入撞 23505 转业务错误）。ratee_id 是被评方：
 * Worker 评分时是 Job 的 requesterId（Organization 名下就是 orgId），
 * Requester 评分时是 workerId；聚合（ratingSummaryFor）按它查。
 */
export const ratings = pgTable(
  "ratings",
  {
    id: text("id").primaryKey(),
    seq: bigserial("seq", { mode: "number" }).notNull().unique(),
    assignmentId: text("assignment_id")
      .notNull()
      .references(() => assignments.id),
    raterSide: text("rater_side").$type<RatingSide>().notNull(),
    raterId: text("rater_id").notNull(),
    rateeId: text("ratee_id").notNull(),
    score: integer("score").notNull(),
    createdAt: at("created_at"),
  },
  (table) => [
    // 存储层兜底（#216）：分数是 1–5 的整数，评分一方只在 worker /
    // requester 里。
    check(
      "ratings_rater_side_check",
      sql`${table.raterSide} in ('worker', 'requester')`,
    ),
    check("ratings_score_check", sql`${table.score} between 1 and 5`),
    unique("ratings_assignment_rater_side_unique").on(
      table.assignmentId,
      table.raterSide,
    ),
    // 按被评方聚合：ratingSummaryFor（不分 side）与 workerTierStats
    // （只算 raterSide = requester，Tier 计算的输入，#977）都走这个索引
    index("ratings_ratee_id_idx").on(table.rateeId),
  ],
);

/**
 * Tier 规则（#481，GLOSSARY「Tier」）：每档一行，默认四行由迁移写入
 * （数值与 app/core/tier.ts 的 DEFAULT_TIER_RULES 完全一致），
 * saveTierRules 可整体替换。min_average_rating 是全库第一个 numeric
 * 列，用 mode: "number" 让读回是 number（否则是字符串）。
 */
export const tierRules = pgTable(
  "tier_rules",
  {
    tier: text("tier").$type<Tier>().primaryKey(),
    /** 最少完成（accepted）单数。 */
    minCompletedJobs: integer("min_completed_jobs").notNull(),
    /** 最低平均分（1–5，一位小数）；NULL 表示这档不看平均分。 */
    minAverageRating: numeric("min_average_rating", {
      precision: 2,
      scale: 1,
      mode: "number",
    }),
    /** 是否要求持有任一有效 Credential（isCredentialValid）。 */
    requiresCredential: boolean("requires_credential").notNull(),
    /** 并发（进行中）Assignment 上限，执行在后续子票。 */
    maxConcurrentAssignments: integer("max_concurrent_assignments").notNull(),
  },
  // 存储层兜底（#216）：取值范围与档位白名单，越界由 core 的
  // validateTierRules 先挡，这里防绕过 core 直接写库。
  (table) => [
    check(
      "tier_rules_tier_check",
      sql`${table.tier} in ('newcomer', 'skilled', 'senior', 'certified')`,
    ),
    check(
      "tier_rules_min_completed_jobs_check",
      sql`${table.minCompletedJobs} >= 0`,
    ),
    check(
      "tier_rules_min_average_rating_check",
      sql`${table.minAverageRating} is null or ${table.minAverageRating} between 1 and 5`,
    ),
    check(
      "tier_rules_max_concurrent_assignments_check",
      sql`${table.maxConcurrentAssignments} >= 1`,
    ),
  ],
);

export const ledgerEntries = pgTable("ledger_entries", {
  id: text("id").primaryKey(),
  seq: bigserial("seq", { mode: "number" }).notNull().unique(),
  at: at("at"),
  /** 账户名（`REQUESTER:<id>`、`SECURED:<jobId>`、`FEE`、`PAYABLE:<id>`、`PAIDOUT:<id>`、`BONUS`），见 app/core/ledger.ts。 */
  fromAccount: text("from_account").notNull(),
  toAccount: text("to_account").notNull(),
  amount: cents("amount"),
  jobId: text("job_id"),
  memo: text("memo").notNull(),
  // 按单读账本分录（#3513）：claimJobRefundedNotice 的退款分录扫描、
  // 运营 Job 流水、发单方详情页资金明细都按 job_id 过滤并按 seq 排序；
  // 账本只追加不删，表线性增长，没有索引就是全表扫描。
}, (table) => [
  index("ledger_entries_job_id_seq_idx").on(table.jobId, table.seq),
  // 按账户读账本分录（#3574）：工人收入页、工人订单列表、Recovery 规则
  // 都按 from / to 账户过滤并按 seq 排序；from、to 各建一个
  // (account, seq) 索引，OR 查询走 BitmapOr 合并两路结果。
  index("ledger_entries_from_account_seq_idx").on(table.fromAccount, table.seq),
  index("ledger_entries_to_account_seq_idx").on(table.toAccount, table.seq),
]);

/**
 * 已对 PaymentIntent 发出的网关退款（#862）：幂等键是 ledger_entry_id
 * （外键指向 ledger_entries），退款派发规则靠它保证一条退款分录只发
 * 一次。金额等于账本分录金额（含 Service Fee，Stripe 手续费由平台
 * 承担）。
 *
 * 作废（#2342，refund.failed 重新派发的存储层）：refund.failed 之后把
 * 这条退款作废，行不删（#2096 Q3=C）、置 voided_at；作废的行不再算已
 * 处理，派发规则下一轮重新派发这条分录。「一条分录一条未作废退款」
 * 由部分唯一索引约束：UNIQUE (ledger_entry_id) WHERE voided_at IS
 * NULL——作废后同一分录能再写进新的退款记录。表上因此没有主键，
 * 「一个分录一行」的假设只对未作废行成立。谁、何时、为什么作废，
 * 只追加记 gateway_refund_voids。
 */
export const gatewayRefunds = pgTable("gateway_refunds", {
  /** 一条退款分录最多一条未作废的网关退款记录（部分唯一索引约束）。 */
  ledgerEntryId: text("ledger_entry_id")
    .notNull()
    .references(() => ledgerEntries.id),
  jobId: text("job_id").notNull(),
  paymentIntentId: text("payment_intent_id").notNull(),
  amount: cents("amount"),
  reference: text("reference").notNull(),
  createdAt: at("created_at"),
  /** 作废时刻（#2342）：非空即这条退款已作废，所有读路径跳过。 */
  voidedAt: timestamp("voided_at", { withTimezone: true, mode: "date" }),
}, (table) => [
  // 只约束未作废行：作废行不参与唯一，同一分录作废后能写进新的记录
  uniqueIndex("gateway_refunds_active_entry_unique")
    .on(table.ledgerEntryId)
    .where(sql`voided_at is null`),
  // getJobFundingSources 对每行退款事件用 EXISTS 按退款号比对 reference
  // （#2130），不加索引就随全表退款记录线性扫描
  index("gateway_refunds_reference_idx").on(table.reference),
]);

/**
 * 网关退款作废记录（#2342）：refund.failed 后 Operator 作废一条已发出
 * 的网关退款，refund.failed 重新派发流程的审计记录。只追加：UPDATE /
 * DELETE 由迁移 0085 的触发器拒绝（写法同 gateway_refund_registrations）。
 * gateway_refunds 的行不删（#2096 Q3=C），只置 voided_at，本表记下被
 * 作废的是哪笔退款（refund_id，即它的 reference）、谁（operator_id）、
 * 何时（at）、为什么（reason，不进日志）。refunded_at 是被作废那条
 * 记录的 created_at。同一分录作废后再派发、再作废，就再追加一条，
 * 所以 refund_id 不设唯一。
 */
export const gatewayRefundVoids = pgTable("gateway_refund_voids", {
  id: text("id").primaryKey(),
  ledgerEntryId: text("ledger_entry_id")
    .notNull()
    .references(() => ledgerEntries.id),
  /** 被作废的那笔退款号（原路径是 gateway_refunds 的 reference，拆分路径是 gateway_refund_parts 的 reference）。 */
  refundId: text("refund_id").notNull(),
  /** 被作废的退款金额（含 Service Fee，与 gateway_refunds 口径一致）。 */
  amount: cents("amount"),
  /** 被作废那条记录的 created_at。 */
  refundedAt: at("refunded_at"),
  operatorId: text("operator_id").notNull(),
  /** Operator 写明的作废原因（自由文本，不进日志）。 */
  reason: text("reason").notNull(),
  /** 作废时刻。 */
  at: at("at"),
}, (table) => [
  // 派发规则按分录批量查作废号识别重放的旧退款号（#2374）：不加索引
  // 就随全表作废记录线性扫描
  index("gateway_refund_voids_ledger_entry_id_idx").on(table.ledgerEntryId),
]);

/**
 * 已作废退款号被网关重放时的限频和退避状态（#3690，#3690
 * sandcastle:decided 第 2 条选 C：独立新表）：refund.failed 派发规则发现
 * 网关回的还是这条分录已作废的退款号时，按分录记下本轮命中的作废号、
 * 上次告警时间、下次允许调网关的时间和已重试次数。状态只能放库里：
 * 规则跑在多实例 Web / 独立调度进程，进程内存不算数。它不是事实来源
 *（事实在 gateway_refund_voids 与网关事件上），丢了最多多告警一次、
 * 多调一次网关，不影响账——所以这张表允许 UPDATE，不进账本、不加只追加
 * 触发器。只放 id、时间和次数，不放金额或个人数据。
 */
export const gatewayRefundReplayHolds = pgTable(
  "gateway_refund_replay_holds",
  {
    /** 主键就是 ledger_entry_id：一条退款分录最多一条状态（写法同 gateway_refund_shortfalls）。 */
    ledgerEntryId: text("ledger_entry_id")
      .primaryKey()
      .references(() => ledgerEntries.id),
    /** 本轮命中的作废退款号；网关回的是另一个作废号就算新一轮，整行重置。 */
    refundId: text("refund_id").notNull(),
    /** 这轮上一次告警的时刻，告警限频按它算。 */
    alertedAt: at("alerted_at"),
    /** 下一次允许为这条分录调网关的时刻，退避按它算。 */
    nextAttemptAt: at("next_attempt_at"),
    /** 这轮已经重试的次数。 */
    attempts: integer("attempts").notNull(),
  },
);

/**
 * 退款差额（#1036）：退款分录超出 PaymentIntent 可退余额、没退出去的
 * 部分。终止状态，等人工处理，不重试——退款派发规则靠幂等键
 * ledger_entry_id（主键，外键指向 ledger_entries，写法同 gateway_refunds）
 * 跳过这条分录。单独一张表而不往 gateway_refunds 加列：这部分根本没调
 * 网关、没有 reference，而 gateway_refunds.reference 是 NOT NULL。
 * shortfall = entry_amount - refunded_amount。
 */
export const gatewayRefundShortfalls = pgTable("gateway_refund_shortfalls", {
  /** 主键就是 ledger_entry_id：一条退款分录最多一条差额记录。 */
  ledgerEntryId: text("ledger_entry_id")
    .primaryKey()
    .references(() => ledgerEntries.id),
  jobId: text("job_id").notNull(),
  paymentIntentId: text("payment_intent_id").notNull(),
  /** 退款分录金额（含 Service Fee，与网关退款口径一致）。 */
  entryAmount: cents("entry_amount"),
  /** 这次实际退出去的金额（封顶到可退余额之后）。 */
  refundedAmount: cents("refunded_amount"),
  /** 没退出去的差额。 */
  shortfall: cents("shortfall"),
  createdAt: at("created_at"),
});

/**
 * 退款按资金来源退的拆分（#2042，ADR 0018）：一条退款分录退到哪几笔
 * PaymentIntent、各退多少。一条分录可能拆到首次付款和几笔 Top-up 上，
 * gateway_refunds 以 ledger_entry_id 为主键只能记一笔，拆分记这里。
 * gateway_refunds 的结构和已有数据不动（#1491 的决定）。job_id 不加
 * 外键，与 gateway_refunds 同口径。
 *
 * 「同一分录同一笔付款一条未作废 part」由部分唯一索引约束（#2343，
 * 口径同 gateway_refunds 的 voided_at）：UNIQUE (ledger_entry_id,
 * payment_intent_id) WHERE voided_at IS NULL——part 作废后同一分录、
 * 同一笔付款能再写进新的 part。表上因此没有主键，「一个 (分录, PI)
 * 一行」的假设只对未作废行成立。作废的审计（谁、何时、为什么）与
 * gateway_refunds 一起记 gateway_refund_voids。
 */
export const gatewayRefundParts = pgTable("gateway_refund_parts", {
  ledgerEntryId: text("ledger_entry_id")
    .notNull()
    .references(() => ledgerEntries.id),
  jobId: text("job_id").notNull(),
  paymentIntentId: text("payment_intent_id").notNull(),
  /** 这条分录退到这笔 PaymentIntent 上的金额（含 Service Fee）。 */
  amount: cents("amount"),
  reference: text("reference").notNull(),
  createdAt: at("created_at"),
  /** 作废时刻（#2343）：非空即这条 part 已作废，所有读路径跳过。 */
  voidedAt: timestamp("voided_at", { withTimezone: true, mode: "date" }),
}, (table) => [
  // 只约束未作废行：作废行不参与唯一，同一分录作废后能写进新的 part
  uniqueIndex("gateway_refund_parts_active_unique")
    .on(table.ledgerEntryId, table.paymentIntentId)
    .where(sql`voided_at is null`),
  // 同 gateway_refunds_reference_idx：EXISTS 按退款号比对（#2130）
  index("gateway_refund_parts_reference_idx").on(table.reference),
]);

/**
 * jobRefunded 站内通知的去重占位（#3298）：多个调度进程并发、或同一
 * Job 的退款分录被 REFUND_DISPATCH_BATCH_LIMIT 切到多轮派发时，同一批
 * 分录只发一条通知。主键 (job_id, last_entry_id)：last_entry_id 是
 * claim 那一轮该 Job 最后一条退款分录的 id，同批分录无论被几个进程、
 * 切成几轮处理都相同，只能占到一次；Job 后来又产生新的退款（先降价退
 * 一部分、再取消退剩余）会有新分录、新键，能再发一条。还有待派发分录
 * 时不写这张表（claim 里一并判断），跨批的第一轮自然不发。job_id /
 * last_entry_id 不加外键，与 gateway_refunds 同口径；只写不删，发送
 * 失败时置 failed_at、重新占回时清空，不删行，重复 claim 的
 * ON CONFLICT DO NOTHING 不改已有行。
 */
export const jobRefundedNotices = pgTable("job_refunded_notices", {
  jobId: text("job_id").notNull(),
  /** claim 那一轮该 Job 最后一条退款分录的 id。 */
  lastEntryId: text("last_entry_id").notNull(),
  createdAt: at("created_at"),
  /**
   * 发送失败时刻（#3433）：非空即这条占位的通知发送失败、等待重发，
   * 重新占回时清空。NULL 是已占位（正在发或已发出），已有的行都是
   * NULL，视为已发，不回填。
   */
  failedAt: timestamp("failed_at", { withTimezone: true }),
}, (table) => [
  primaryKey({ columns: [table.jobId, table.lastEntryId] }),
]);

/**
 * 网关外退款登记（#1995 退款对账，ADR 0018）：钱已经在 Stripe 后台手工
 * 退了、平台没有记录时，Operator 把那笔退款号登记到一条退款分录上。
 * 只追加：UPDATE / DELETE 由迁移 0080 的触发器拒绝（写法同
 * recovery_actions）。与 gateway_refunds 的那条记录在同一个事务里写入
 * （registerExternalRefund），派发规则随之跳过这条分录。refund_id 唯一：
 * 同一个 Stripe 退款号只能登记一次。job_id / operator_id 不加外键，与
 * gateway_refunds、payouts 同口径。
 */
export const gatewayRefundRegistrations = pgTable(
  "gateway_refund_registrations",
  {
    id: text("id").primaryKey(),
    ledgerEntryId: text("ledger_entry_id")
      .notNull()
      .references(() => ledgerEntries.id),
    jobId: text("job_id").notNull(),
    paymentIntentId: text("payment_intent_id").notNull(),
    /** 登记的退款金额（含 Service Fee，与 gateway_refunds 口径一致）。 */
    amount: cents("amount"),
    /** Stripe 退款号（re_…）。 */
    refundId: text("refund_id").notNull().unique(),
    /** Operator 写明的登记原因（自由文本，不进日志）。 */
    reason: text("reason").notNull(),
    operatorId: text("operator_id").notNull(),
    at: at("at"),
  },
);

/**
 * Guarantee 线下转账登记（#3055，1/6）：Guarantee 赔付原路退款失败
 * （failed / canceled，如卡过退款期）后停在「退款处理中」只能作废重派
 * （#2975 方案 A），这里提供兜底——财务登记「已线下转账」，登记后该笔
 * 视为已退，原失败退款记录保留不删、不可再作废（作废互斥由
 * listVoidableGatewayRefunds / voidGatewayRefund 在存储层兜底）。不复用
 * gateway_refund_registrations（ADR 0018）：那边要填 Stripe 退款号并调
 * 网关核对已成功，且只收没有任何网关记录的分录。只追加：UPDATE /
 * DELETE 由迁移 0109 的触发器拒绝（写法同 gateway_refund_registrations）。
 * ledger_entry_id 唯一：同一分录只能登记一次，UNIQUE 冲突由仓库映射为
 * 幂等的 alreadyRecorded（prep 拍板：加 ledger_entries 外键挡住登记到
 * 不存在分录；job_id / operator_id 不加外键，与
 * gateway_refund_registrations、payouts 同口径）。
 */
export const guaranteeOfflineTransfers = pgTable(
  "guarantee_offline_transfers",
  {
    id: text("id").primaryKey(),
    ledgerEntryId: text("ledger_entry_id")
      .notNull()
      .references(() => ledgerEntries.id)
      .unique("guarantee_offline_transfers_ledger_entry_id_unique"),
    jobId: text("job_id").notNull(),
    /** 线下转出的金额（含 Service Fee，与 Guarantee 赔付分录口径一致）。 */
    amount: cents("amount"),
    /** 线下转账的银行日（YYYY-MM-DD，新西兰当地日）。 */
    transferDate: date("transfer_date", { mode: "string" }).notNull(),
    /** 银行流水号 / 转账凭据（自由文本，不进日志）。 */
    bankReference: text("bank_reference").notNull(),
    /** Operator 的备注（自由文本，不进日志）。 */
    note: text("note").notNull().default(""),
    operatorId: text("operator_id").notNull(),
    at: at("at"),
  },
  // 存储层兜底（#216 同款）：登记金额必须为正。
  (table) => [
    check("guarantee_offline_transfers_amount_check", sql`amount > 0`),
  ],
);

/**
 * Stripe 退款事件（#1996 退款派发对账 3/6）：webhook 收到的
 * refund.created / refund.updated / refund.failed 落这里，每个 Stripe
 * 退款号一行、只记最新状态。origin 是发起方：platform——退款 metadata
 * 带 ledgerEntryId，是退款派发规则发出的；external——没带，例如 Stripe
 * 后台手工退款、refundFailedJobPayment 的自动全额退款。#2130（webhook
 * 接退款事件）往里写，#2129（已退金额口径）从里读；origin / amount /
 * payment_intent_id 首次写入后不再改，后续事件只更新 status。
 */
export const gatewayRefundEvents = pgTable(
  "gateway_refund_events",
  {
    /** 主键就是 Stripe 退款号（re_…）：一个退款号一行。 */
    refundId: text("refund_id").primaryKey(),
    paymentIntentId: text("payment_intent_id").notNull(),
    /** 退款金额（分，含 Service Fee，与 gateway_refunds 口径一致）。 */
    amount: cents("amount"),
    /** platform：退款 metadata 带 ledgerEntryId；external：没带。 */
    origin: text("origin").$type<"platform" | "external">().notNull(),
    /** Stripe Refund 的状态（GatewayRefundStatus 全集）。 */
    status: text("status").$type<GatewayRefundStatus>().notNull(),
    /** 首次记录这条退款的时刻（第一个事件的时间）。 */
    recordedAt: at("recorded_at"),
    /** 最近一次事件的时间；进入 failed / canceled 后不再变。 */
    updatedAt: at("updated_at"),
  },
  (table) => [
    // 存储层兜底（写法同 top_ups_status_check）：origin 与状态白名单，
    // 越界由调用方先挡，这里防绕过 core 直接写库。
    check(
      "gateway_refund_events_origin_check",
      sql`${table.origin} in ('platform', 'external')`,
    ),
    check(
      "gateway_refund_events_status_check",
      sql`${table.status} in ('succeeded', 'pending', 'failed', 'canceled', 'requires_action')`,
    ),
  ],
);

/**
 * 退款派发的可重试失败退避（#3634）：一条退款分录连续派发失败时按
 * Job 记下次重试时间与已试次数，待派发查询据此把仍在退避期内的 Job
 * 整体排除（同一 PaymentIntent 的其他分录一起暂停）。状态只能放库里：
 * 规则跑在多实例 Web / 独立调度进程，进程内存不算数。派发成功后由
 * 调用方删行，行不删历史也不算审计（转失败的最终状态在退款记录 /
 * shortfall 里，这里只是「还没退出去、先等等」的暂存）。
 */
export const refundDispatchAttempts = pgTable(
  "refund_dispatch_attempts",
  {
    /** 主键就是 ledger_entry_id：一条退款分录最多一条退避状态（写法同 gateway_refund_shortfalls）。 */
    ledgerEntryId: text("ledger_entry_id")
      .primaryKey()
      .references(() => ledgerEntries.id),
    /** 按 Job 排除退避中的分录用；账本分录的 job_id 不可变，这里存一份冗余，不必回连账本。 */
    jobId: text("job_id").notNull(),
    /** 已失败的派发次数（record 累加，首次为 1）；调用方按它算指数退避间隔、超限转失败。 */
    attempts: integer("attempts").notNull().default(0),
    /** 下次允许派发的时刻；到点（严格大于才排除）分录重新出现在待派发结果里。 */
    nextAttemptAt: timestamp("next_attempt_at", {
      withTimezone: true,
      mode: "date",
    }),
    /** 上次失败的错误类别（可重试网络 / 限流等，派发规则打日志与转失败判断用）。 */
    lastErrorKind: text("last_error_kind"),
    /**
     * 余额不足的换键计数（#3776）：网关每答一次 balance_insufficient 就 +1，
     * 别的失败不动它。Stripe 会按幂等键重放缓存的 400，派发规则按它给幂等键
     * 追加 `:b<n>`，充值后下一次重试才真正打到 Stripe。行清掉后从头算。
     */
    balanceRetryN: integer("balance_retry_n").notNull().default(0),
    /** 最后一次记录退避的时刻。 */
    updatedAt: at("updated_at"),
  },
  (table) => [
    // 待派发查询的 NOT EXISTS 按 job_id 等值 + next_attempt_at 范围探测，
    // 没有这条索引每轮都整表扫退避表（#3634 审核补）
    index("refund_dispatch_attempts_job_id_next_attempt_at_idx").on(
      table.jobId,
      table.nextAttemptAt,
    ),
  ],
);

/**
 * Recovery 处理记录（#1024，ADR 0012）：财务 Operator 按 Worker 的
 * `RECOVERY:<workerId>` 欠款余额做的核销（Write-off）/ 收回
 * （Collection）/ 催收中（Collecting）标记。只追加：UPDATE / DELETE 由
 * 迁移 0047 的触发器拒绝（写法同 ledger_entries）。核销 / 收回的账本
 * 条目（WRITEOFF / EXTERNAL_RECEIPT → RECOVERY:<workerId>）与本表在
 * 同一个事务里写入（recordRecoveryAction）；催收中只是标记，amount 为
 * 空、不记账。
 */
export const recoveryActions = pgTable(
  "recovery_actions",
  {
    id: text("id").primaryKey(),
    seq: bigserial("seq", { mode: "number" }).notNull().unique(),
    workerId: text("worker_id")
      .notNull()
      .references(() => users.id),
    kind: text("kind").$type<RecoveryActionKind>().notNull(),
    /** 催收中为空；核销 / 收回为正的处理金额（分），与欠款同币种同单位。 */
    amount: bigint("amount", { mode: "number" }),
    /** Operator 写明的处理原因（自由文本，不进日志）。 */
    reason: text("reason").notNull(),
    operatorId: text("operator_id")
      .notNull()
      .references(() => users.id),
    at: at("at"),
  },
  // 存储层兜底（#216）：kind 与金额规则由 core 校验，这里防绕过 core
  // 直接写库——催收中没有金额，核销 / 收回金额必须为正。
  (table) => [
    check(
      "recovery_actions_kind_check",
      sql`${table.kind} in ('write_off', 'collection', 'collecting')`,
    ),
    check(
      "recovery_actions_amount_check",
      sql`(${table.kind} = 'collecting' and ${table.amount} is null) or (${table.kind} in ('write_off', 'collection') and ${table.amount} is not null and ${table.amount} > 0)`,
    ),
  ],
);

export const payouts = pgTable("payouts", {
  id: text("id").primaryKey(),
  seq: bigserial("seq", { mode: "number" }).notNull().unique(),
  at: at("at"),
  operatorId: text("operator_id").notNull(),
  lines: jsonb("lines").$type<PayoutLine[]>().notNull(),
});

/**
 * Payout 批次行（#1307，GLOSSARY：Payout）：每位 Worker 一行，带转账
 * 状态、建批那一刻的收款户名与账号快照、这一行覆盖的 PAYABLE 账本
 * 条目 id。经 savePayoutWithLines 建批的批次明细在这里；payouts.jsonb
 * 的 lines 只留旧批次，新批次写空数组。账号存快照：导出文件按建批
 * 那一刻的账号，不随后续改绑付款方式变化（#24）。
 *
 * 应用层加密（#1719 → #1723，照 worker_bank_accounts 的
 * #1377 → #1461 → #1669）：库里只有密文列 account_number_ciphertext
 * （以该行 worker_id 作 AAD，与 worker_bank_accounts 口径一致）和掩码列
 * account_number_masked，savePayoutWithLines 建批时写；完整账号只在
 * getPayoutBatch 这个读法里解出（ADR 0015）。明文列 account_number 已在
 * 迁移 0067 删除（#1719 的回填先于它，见 #1721）。
 */
export const payoutLines = pgTable(
  "payout_lines",
  {
    id: text("id").primaryKey(),
    payoutId: text("payout_id")
      .notNull()
      .references(() => payouts.id),
    lineNo: integer("line_no").notNull(),
    workerId: text("worker_id")
      .notNull()
      .references(() => users.id),
    amount: cents("amount"),
    /** 本次扣回的未结 Recovery 扣减额（#333），没有扣回时 0。 */
    recovered: bigint("recovered", { mode: "number" }).notNull().default(0),
    status: text("status")
      .$type<PayoutLineStatus>()
      .notNull()
      .default("pending"),
    /** 建批那一刻的收款户名快照。 */
    accountName: text("account_name").notNull(),
    /** 完整账号的密文（`v<版本>:<iv>:<tag>:<密文>`），以该行 worker_id 作 AAD。 */
    accountNumberCiphertext: text("account_number_ciphertext").notNull(),
    /** 页面展示用的掩码（maskNzBankAccount 的结果）。 */
    accountNumberMasked: text("account_number_masked").notNull(),
    /** 这一行覆盖的 PAYABLE 账本条目 id。 */
    payableEntryIds: jsonb("payable_entry_ids").$type<string[]>().notNull(),
  },
  (table) => [
    // 按 Worker 读本人的批次行（#1704，listPayoutLinesForWorker），
    // 照 warranty_recovery_events_worker_id_idx。
    index("payout_lines_worker_id_idx").on(table.workerId),
    unique("payout_lines_payout_id_line_no_unique").on(
      table.payoutId,
      table.lineNo,
    ),
    // 存储层兜底（#216）：状态取值由 core 校验，这里防绕过 core 直接写库。
    check(
      "payout_lines_status_check",
      sql`${table.status} in ('pending', 'paid', 'failed')`,
    ),
    // 实付必须为正（零额的 Worker 不进批次）；扣回不为负。
    check("payout_lines_amount_check", sql`${table.amount} > 0`),
    check("payout_lines_recovered_check", sql`${table.recovered} >= 0`),
    check(
      "payout_lines_payable_entry_ids_check",
      sql`jsonb_typeof(${table.payableEntryIds}) = 'array'`,
    ),
  ],
);

/**
 * Payout 批次行的转账结果登记（#1311，ADR 0015）：财务把待转账的行登记
 * 为「已转账」（银行流水号选填）或「失败」（原因必填）。只追加：UPDATE /
 * DELETE 由迁移 0056 的触发器拒绝（写法同 recovery_actions）。登记记录、
 * 批次行改状态与账本条目在同一个事务里写入（recordPayoutLineResult）；
 * 一行只登记一次，由改行状态的条件更新挡下重复登记，UNIQUE
 * （payout_line_results_payout_line_id_unique）兜底绕过条件更新的直接写库。
 */
export const payoutLineResults = pgTable(
  "payout_line_results",
  {
    id: text("id").primaryKey(),
    seq: bigserial("seq", { mode: "number" }).notNull().unique(),
    payoutLineId: text("payout_line_id")
      .notNull()
      .references(() => payoutLines.id),
    outcome: text("outcome").$type<PayoutLineOutcome>().notNull(),
    /** 已转账时财务填的银行流水号；没填时为空。 */
    bankReference: text("bank_reference"),
    /** 失败原因（自由文本，不进日志）；已转账时为空。 */
    reason: text("reason"),
    operatorId: text("operator_id")
      .notNull()
      .references(() => users.id),
    at: at("at"),
  },
  // 存储层兜底（#216）：登记内容与 outcome 的搭配由 core 校验，这里防
  // 绕过 core 直接写库——已转账没有原因，失败必须带原因；一个批次行只
  // 有一条登记（#1393）。
  (table) => [
    unique("payout_line_results_payout_line_id_unique").on(table.payoutLineId),
    check(
      "payout_line_results_outcome_check",
      sql`${table.outcome} in ('paid', 'failed')`,
    ),
    check(
      "payout_line_results_reason_check",
      sql`(${table.outcome} = 'paid' and ${table.reason} is null) or (${table.outcome} = 'failed' and ${table.reason} is not null)`,
    ),
  ],
);

/**
 * Additional Bonus 审计记录（#1017，GLOSSARY「Additional Bonus」）：平台用
 * 自有资金发给 Worker 的奖励，不属于任何 Job 价格，所以不挂 jobId。只
 * 追加：UPDATE / DELETE 由迁移 0046 的触发器拒绝（写法同 ledger_entries）。
 */
export const additionalBonuses = pgTable(
  "additional_bonuses",
  {
    id: text("id").primaryKey(),
    workerId: text("worker_id")
      .notNull()
      .references(() => users.id),
    amount: cents("amount"),
    /** Operator 写明的发放原因（自由文本，不进日志）。 */
    reason: text("reason").notNull(),
    operatorId: text("operator_id")
      .notNull()
      .references(() => users.id),
    createdAt: at("created_at"),
    /**
     * 幂等键（#1222，可空）：带同一非空键的重复发放撞下面的唯一索引，
     * 适配器转成 AdditionalBonusDuplicateError。可空列加唯一索引在 PG
     * 里多个 NULL 互不冲突，不带键的发放照旧各记一笔，所以不加 .where。
     */
    idempotencyKey: text("idempotency_key"),
  },
  // 存储层兜底（#216）：金额为正由 core 校验（后续票），这里防绕过
  // core 直接写库；幂等键唯一（#1222）跨实例防重复发放。
  (table) => [
    check("additional_bonuses_amount_check", sql`${table.amount} > 0`),
    uniqueIndex("additional_bonuses_idempotency_key_unique").on(
      table.idempotencyKey,
    ),
  ],
);

export const systemState = pgTable(
  "system_state",
  {
    id: integer("id").primaryKey(),
    lastAdvancedAt: at("last_advanced_at"),
  },
  // 全表只有一行：id 固定为 1。
  (table) => [check("system_state_singleton", sql`${table.id} = 1`)],
);

/** 注册用户（#7）：手机号 E.164 全库唯一，一个手机号只对应一个角色。 */
export const users = pgTable("users", {
  id: text("id").primaryKey(),
  seq: bigserial("seq", { mode: "number" }).notNull().unique(),
  phone: text("phone").notNull().unique(),
  role: text("role").$type<UserRole>().notNull(),
  lang: text("lang").$type<Lang>(),
  /**
   * 账号姓名（ADR 0013）：选填，可空列、无默认值。注册不收集，已有
   * 账号不回填，只经 UserRepository.updateUserDisplayName 写入；
   * NULL 表示未填写 / 已清空。日志与错误信息不输出姓名。
   */
  displayName: text("display_name"),
  /**
   * Operator 的运营权限（ADR 0006）：general=普通运营，finance=财务。
   * 只对 role=operator 的行有意义，由 Repository 写库前校验；只能由
   * 种子 / 内部脚本设置，没有界面授予入口。NULL 时按普通运营对待。
   */
  operatorPermission: text("operator_permission").$type<OperatorPermission>(),
  // 会话版本号（#113）：登录时写进 cookie，退出时原子加 1，
  // 与 cookie 里的版本不一致就当未登录，退出前的旧 cookie 不复能用。
  sessionVersion: integer("session_version").notNull().default(0),
  createdAt: at("created_at"),
},
// 存储层兜底（#216）：取值只在白名单里；权限只挂在 operator 行上。
// 白名单定义在 app/core/ports.ts 的 OPERATOR_PERMISSIONS，改取值时
// 两边一起改（读回 fail-closed 见 postgres-repository.ts 的 userFromRow）。
(table) => [
  check(
    "users_operator_permission_check",
    sql`${table.operatorPermission} is null or ${table.operatorPermission} in ('general', 'finance')`,
  ),
  check(
    "users_operator_permission_role_check",
    sql`${table.operatorPermission} is null or ${table.role} = 'operator'`,
  ),
]);

/**
 * Assignment 下的平台内聊天（#27）：Grab 之后双方可聊，accepted 后只读。
 * 正文存原文和原文语言（LocalizedText）；NUL 等非法字符在 core 层
 * （app/core/chat.ts 的 validateChatBody）挡掉，不依赖数据库报错。
 */
export const chatMessages = pgTable(
  "chat_messages",
  {
    id: text("id").primaryKey(),
    seq: bigserial("seq", { mode: "number" }).notNull().unique(),
    assignmentId: text("assignment_id").notNull(),
    senderId: text("sender_id").notNull(),
    body: jsonb("body").$type<LocalizedText>().notNull(),
    sentAt: at("sent_at"),
  },
  (table) => [index("chat_messages_assignment_id_idx").on(table.assignmentId)],
);

/**
 * 站内通知（#536 的结构化事件，#538 落库）：事件拆成 kind 和 params
 * 两列存（params 是 kind 以外的字段，只有 id、布尔值和 number——number
 * 目前只有 payoutFailed 的金额一处，#2919；不存电话、地址、聊天正文，
 * #27 的红线）。id 用 text 而不是 uuid：契约会用 "no-such-id" 这类值调
 * markRead，uuid 列会直接报错。read_at 为空即未读；用户的通知箱按 seq
 * 倒序（新的在前）。
 */
export const notifications = pgTable(
  "notifications",
  {
    id: text("id").primaryKey(),
    seq: bigserial("seq", { mode: "number" }).notNull().unique(),
    userId: text("user_id").notNull(),
    kind: text("kind").$type<NotificationEvent["kind"]>().notNull(),
    // null 在白名单里（R5-02 的 jobAutoAcceptedRequester：无质保期时
    // warrantyEndsOn 存 JSON null），只是类型注解，不是数据迁移。
    params:
      jsonb("params").$type<Record<string, string | boolean | number | null>>().notNull(),
    createdAt: at("created_at"),
    /** 标记已读的时间；NULL 表示未读。 */
    readAt: timestamp("read_at", { withTimezone: true, mode: "date" }),
  },
  // 查询都带 user_id 并按 seq 排序（listFor 分页游标也是 user_id + seq，
  // #653）：复合索引让「本人的通知按 seq 倒序」不用额外排序。
  (table) => [index("notifications_user_id_seq_idx").on(table.userId, table.seq)],
);

/**
 * 以企业身份使用平台的 Requester（#184，GLOSSARY：Organization）。
 * name / nzbn / gstNumber 由 core 层校验（app/core/organization.ts）。
 */
export const organizations = pgTable("organizations", {
  id: text("id").primaryKey(),
  seq: bigserial("seq", { mode: "number" }).notNull().unique(),
  name: text("name").notNull(),
  /** 新西兰企业编号：13 位数字。 */
  nzbn: text("nzbn").notNull(),
  /** GST 号：可空，8–9 位数字。 */
  gstNumber: text("gst_number"),
  /**
   * Stripe Customer id（#1120，ADR 0010）：每个 Organization 一个网关侧
   * Customer。只存 id（cus_…），不存卡号、银行账号；掩码信息每次从网关
   * 取。null 表示还没建过 Customer。
   */
  stripeCustomerId: text("stripe_customer_id"),
  /**
   * 已绑定的付款方式 id（#1120，ADR 0010）。只存 id（pm_…）。null 表示
   * 没有绑定（或已解绑）；要写本列必须先有 stripeCustomerId。
   */
  stripePaymentMethodId: text("stripe_payment_method_id"),
  createdAt: at("created_at"),
},
// 存储层兜底（#248）：格式与 core 的 isValidNzbn / isValidGstNumber 一致。
// PG 正则用 [0-9] 不用 \d（PG 的 \d 可能按 locale 匹配非 ASCII 数字）。
// 同一 NZBN 只能有一个企业（#3300）：唯一约束是唯一判定点——并发的
// 「已存在」检查和插入不在同一个原子操作里会漏（UAT ORG-004 建出两个），
// 应用层不再写先查后插。
(table) => [
  unique("organizations_nzbn_unique").on(table.nzbn),
  check("organizations_nzbn_format", sql`${table.nzbn} ~ '^[0-9]{13}$'`),
  check(
    "organizations_gst_number_format",
    sql`${table.gstNumber} IS NULL OR ${table.gstNumber} ~ '^[0-9]{8,9}$'`,
  ),
]);

/**
 * Organization 的成员（#184，GLOSSARY：Member），只能是 requester。
 * (org_id, user_id) 唯一；外键（#248）用默认 ON DELETE no action：
 * 应用代码里没有删除 organizations / users 的路径。
 */
export const organizationMembers = pgTable(
  "organization_members",
  {
    orgId: text("org_id")
      .notNull()
      .references(() => organizations.id),
    userId: text("user_id")
      .notNull()
      .references(() => users.id),
    role: text("role").$type<OrganizationMemberRole>().notNull(),
    /**
     * 使用 Organization 付款方式的单张上限（#864，ADR 0010）：单位分。
     * NULL 表示未授权；不用 cents() 辅助函数（它自带 notNull）。
     */
    paymentLimitCents: bigint("payment_limit_cents", { mode: "number" }),
    seq: bigserial("seq", { mode: "number" }).notNull().unique(),
  },
  (table) => [
    unique("organization_members_org_user_unique").on(
      table.orgId,
      table.userId,
    ),
    // 存储层兜底（#248）：role 只在白名单里，与 core 的
    // OrganizationMemberRole 取值一致（app/core/ports.ts）。
    check(
      "organization_members_role_check",
      sql`${table.role} in ('admin', 'member')`,
    ),
    // 存储层兜底：上限只能是 NULL（未授权）或正数（ADR 0010）。
    check(
      "organization_members_payment_limit_positive",
      sql`${table.paymentLimitCents} IS NULL OR ${table.paymentLimitCents} > 0`,
    ),
  ],
);

/**
 * 验证码挑战（#7）：每个手机号一条，重发覆盖。只存哈希
 * （app/auth/otp.ts 的 hashCode），明文只出现在短信里。
 */
export const otpChallenges = pgTable("otp_challenges", {
  phone: text("phone").primaryKey(),
  codeHash: text("code_hash").notNull(),
  expiresAt: at("expires_at"),
  attempts: integer("attempts").notNull().default(0),
  lastSentAt: at("last_sent_at"),
});

/**
 * Worker 资料（#378，GLOSSARY「Service Area」）：每个 Worker 至多一条，
 * 按 user_id 覆盖保存（upsert）。常驻 suburb / city 是位置隐私数据，
 * 不写进日志。categoryIds 存 categories.id 的 jsonb 数组，不加外键
 * （Category 的存在性由设置页校验）；equipment 存 EQUIPMENT_IDS 白名单
 * 里的值。列表化展示按 user_id 直查，没有 seq。
 */
export const workerProfiles = pgTable(
  "worker_profiles",
  {
    userId: text("user_id")
      .primaryKey()
      .references(() => users.id),
    homeSuburb: text("home_suburb").notNull(),
    homeCity: text("home_city").notNull(),
    // 存储层兜底：接单半径必须是正整数公里（设置页表单校验在后续票）。
    radiusKm: integer("radius_km").notNull(),
    categoryIds: jsonb("category_ids").$type<string[]>().notNull().default([]),
    equipment: jsonb("equipment").$type<EquipmentId[]>().notNull().default([]),
    // 会说的语言（#2813，UAT 第四轮 Q4）：spoken_language.ts 白名单里的
    // id，jsonb 数组；空数组与缺键等价。取值校验在 core 层，不加 CHECK。
    spokenLanguages: jsonb("spoken_languages")
      .$type<SpokenLanguageId[]>()
      .notNull()
      .default([]),
    // 短信推送偏好（#650）：免打扰时段 [quiet_start, quiet_end) 与每日新
    // Job 推送上限。null 表示不设；HH:MM 是 Pacific/Auckland 本地墙钟，
    // 可跨午夜。取值校验在 #651 的表单解析里，这里不加 CHECK。
    quietStart: text("quiet_start"),
    quietEnd: text("quiet_end"),
    dailySmsLimit: integer("daily_sms_limit"),
    updatedAt: at("updated_at"),
  },
  (table) => [check("worker_profiles_radius_check", sql`${table.radiusKm} > 0`)],
);

/**
 * Worker 收款银行账户（#1305，ADR 0015）：每个 Worker 至多一条，
 * 按 user_id 覆盖保存（upsert）。独立于 worker_profiles 和 users
 * （saveWorkerProfile 整行覆盖且 home_suburb 必填，没填资料的 Worker
 * 也需要能先绑定银行账户）。完整账号是规范化后的 `BB-bbbb-AAAAAAA-SSS`，
 * 只有财务路由和导出能读完整账号（唯一的解密读取入口是
 * listWorkerBankAccountsForPayout），不进日志、不进错误信息，页面只显示
 * 掩码。应用层加密（#1329）的 expand 阶段（#1461）已加上密文列
 * account_number_ciphertext（以 userId 作 AAD）和掩码列
 * account_number_masked；contract 阶段（#1669，迁移 0063）已删除明文列
 * account_number，库里只留密文和掩码。
 */
export const workerBankAccounts = pgTable("worker_bank_accounts", {
  userId: text("user_id")
    .primaryKey()
    .references(() => users.id),
  accountName: text("account_name").notNull(),
  /** 完整账号的密文（`v<版本>:<iv>:<tag>:<密文>`），以 userId 作 AAD。 */
  accountNumberCiphertext: text("account_number_ciphertext").notNull(),
  /** 页面展示用的掩码（maskNzBankAccount 的结果）。 */
  accountNumberMasked: text("account_number_masked").notNull(),
  updatedAt: at("updated_at"),
});

/**
 * Worker 的 Auto-Grab Rule（#1905，ADR 0014，GLOSSARY「Auto-Grab Rule」）：
 * 每个 Worker 至多一条，按 user_id 覆盖保存（upsert）。独立于
 * worker_profiles（没填资料的 Worker 也要能先存规则）。category_ids /
 * days 存 jsonb 数组：Category 的存在性与资格、时段格式、与平台上限的
 * 关系由后续票的命令层校验，这里只兜底枚举与非负；业务校验不在仓库做。
 */
export const autoGrabRules = pgTable(
  "auto_grab_rules",
  {
    userId: text("user_id")
      .primaryKey()
      .references(() => users.id),
    categoryIds: jsonb("category_ids").$type<string[]>().notNull(),
    // 地区条件：沿用 Worker 资料的 Service Area，或按最大距离
    // （max_distance_km 只在 maxDistance 时非 NULL）。
    areaMode: text("area_mode").$type<AutoGrabRule["areaMode"]>().notNull(),
    maxDistanceKm: integer("max_distance_km"),
    minPriceCents: integer("min_price_cents").notNull(),
    // 0=周日 … 6=周六，Pacific/Auckland 本地。
    days: jsonb("days").$type<number[]>().notNull(),
    // "HH:MM" 定长的 Pacific/Auckland 本地墙钟（24 小时制）。
    startTime: text("start_time").notNull(),
    endTime: text("end_time").notNull(),
    dailyCap: integer("daily_cap").notNull(),
    minIntervalMinutes: integer("min_interval_minutes").notNull(),
    enabled: boolean("enabled").notNull().default(false),
    // 时段模式（#3110，Availability）：custom = 用本表自带的每周时段；
    // availability = 用 worker_availability 判定。存量行迁移后都是
    // custom；upsert 只在传入时更新这一列（表单覆盖保存不带它）。
    slotMode: text("slot_mode")
      .$type<AutoGrabSlotMode>()
      .notNull()
      .default("custom"),
    // 「暂停已通知」标记（#1955）：Reliability 掉到门槛以下、规则自动暂停
    // 并通知过 Worker 一次的时刻。只是通知去重用的标记，不是「已暂停」的
    // 事实来源（#1113：已暂停按 enabled 加资格实时算出）。saveAutoGrabRule
    // 的 upsert 不写这一列（覆盖保存规则不清标记），由
    // markAutoGrabPauseNotified / clearAutoGrabPauseNotified 维护。
    pauseNotifiedAt: timestamp("pause_notified_at", { withTimezone: true }),
    updatedAt: at("updated_at"),
  },
  (table) => [
    check(
      "auto_grab_rules_area_mode_check",
      sql`${table.areaMode} in ('serviceArea', 'maxDistance')`,
    ),
    check("auto_grab_rules_min_price_check", sql`${table.minPriceCents} >= 0`),
    check("auto_grab_rules_daily_cap_check", sql`${table.dailyCap} >= 0`),
    check(
      "auto_grab_rules_min_interval_check",
      sql`${table.minIntervalMinutes} >= 0`,
    ),
    check(
      "auto_grab_rules_slot_mode_check",
      sql`${table.slotMode} in ('custom', 'availability')`,
    ),
  ],
);

/**
 * Worker 的可工作时间（#3110，GLOSSARY「Availability」）：每周时间段与
 * 不可用日期，每个 Worker 至多一条，按 user_id 覆盖保存；没存过 =
 * 不限制。weekly / unavailable_dates 存 jsonb 数组：同日时段不重叠、
 * 条数上限、过去日期等业务校验在表单解析（#3111 / #3112）做，这里只
 * 兜底形状；判定在 worker-availability.ts 的 windowFitsAvailability。
 * 不挂在 worker_profiles 上：那张表整行覆盖保存且 home_suburb 必填。
 */
export const workerAvailability = pgTable("worker_availability", {
  userId: text("user_id")
    .primaryKey()
    .references(() => users.id),
  weekly: jsonb("weekly")
    .$type<WorkerAvailabilitySlot[]>()
    .notNull()
    .default([]),
  unavailableDates: jsonb("unavailable_dates")
    .$type<string[]>()
    .notNull()
    .default([]),
  updatedAt: at("updated_at"),
});

/**
 * 新 Job 推送记录（#648）：一个 Worker 对一个 Job 至多推一次，
 * (job_id, worker_id) 复合主键，用 insert … on conflict do nothing
 * 抢占（ADR 0005 条件写入），多实例并发也只成功一次。day_key 是推送
 * 时刻的 Pacific/Auckland 日期（localDayKey），按 (worker_id, day_key)
 * 建索引支撑「每天推送上限」计数；sent_at 是审计列。与 notifications
 * （站内通知箱）分开：那边按用户读流水，没有按 kind / jobId 查询的
 * 端口，不复用。
 */
export const jobPushDeliveries = pgTable(
  "job_push_deliveries",
  {
    jobId: text("job_id")
      .notNull()
      .references(() => jobs.id),
    workerId: text("worker_id")
      .notNull()
      .references(() => users.id),
    dayKey: text("day_key").notNull(),
    sentAt: at("sent_at"),
  },
  (table) => [
    primaryKey({ columns: [table.jobId, table.workerId] }),
    index("job_push_deliveries_worker_day_idx").on(table.workerId, table.dayKey),
  ],
);

/**
 * Worker Credential（#494，GLOSSARY「Credential」）：记录只追加——被驳回
 * 或过期后重新申请是再写一条新记录，状态不回退。执照号与证件照片 ref
 * 是隐私数据，不进日志。部分唯一索引挡「同一 Worker 同一类型重复
 * pending」的并发写入；有效性读取时判定（不跑后台任务），所以过期
 * 不改写本表。
 */
export const workerCredentials = pgTable(
  "worker_credentials",
  {
    id: text("id").primaryKey(),
    workerId: text("worker_id")
      .notNull()
      .references(() => users.id),
    typeId: text("type_id")
      .notNull()
      .references(() => credentialTypes.id),
    licenceNumber: text("licence_number").notNull(),
    photoRef: text("photo_ref").notNull(),
    // 存储层兜底：状态只在白名单里；verified 必须带到期时间
    // （pending / rejected 不带，命令层已保证）。
    status: text("status").$type<WorkerCredentialStatus>().notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true, mode: "date" }),
    // 驳回理由（#2799，UAT R4 G3）：只有 rejected 带（命令层已保证），
    // 旧数据不回填。不加 CHECK：命令层校验与身份核验驳回同一套。
    rejectReason: text("reject_reason"),
    reviewedBy: text("reviewed_by"),
    reviewedAt: timestamp("reviewed_at", { withTimezone: true, mode: "date" }),
    submittedAt: at("submitted_at"),
    seq: bigserial("seq", { mode: "number" }).notNull().unique(),
  },
  (table) => [
    check(
      "worker_credentials_status_check",
      sql`${table.status} in ('pending', 'verified', 'rejected')`,
    ),
    check(
      "worker_credentials_verified_needs_expiry",
      sql`${table.status} <> 'verified' OR ${table.expiresAt} IS NOT NULL`,
    ),
    index("worker_credentials_worker_id_idx").on(table.workerId),
    uniqueIndex("worker_credentials_one_pending_per_type")
      .on(table.workerId, table.typeId)
      .where(sql`status = 'pending'`),
  ],
);

/**
 * Worker 身份核验记录（#2513 拆 1/3，#2530）：记录只追加——重新提交是
 * 再写一条新记录，状态不回退（同 workerCredentials 的口径）。姓名与
 * 证件号只存密文（legal_name_enc / id_number_enc），审核通过时才写入，
 * 加解密在命令层（#2517，银行账号同一套密钥）；工作权利字段（#2751，
 * ADR 0023：类型、签发国、证明 ref、签证到期日与签证号密文）同一次
 * 提交与审核写入，签证号密文任何页面不解密回显；证件照 / 自拍 / 工作
 * 权利证明 ref 与密文都是隐私数据，不进日志。部分唯一索引挡「同一
 * Worker 重复 pending」的并发写入；expires_on / visa_expires_on 是
 * YYYY-MM-DD 的新西兰当地日，过期不改写本表（读取时判定，#2531）。
 */
export const workerIdentityVerifications = pgTable(
  "worker_identity_verifications",
  {
    id: text("id").primaryKey(),
    workerId: text("worker_id")
      .notNull()
      .references(() => users.id),
    documentType: text("document_type")
      .$type<IdentityDocumentType>()
      .notNull(),
    expiresOn: date("expires_on", { mode: "string" }).notNull(),
    idPhotoRef: text("id_photo_ref").notNull(),
    selfieRef: text("selfie_ref").notNull(),
    // 存储层兜底：状态只在白名单里；verified 必须带两项密文
    // （pending / rejected 不带，存储命令已保证）。
    status: text("status").$type<IdentityVerificationStatus>().notNull(),
    rejectReason: text("reject_reason"),
    reviewedBy: text("reviewed_by"),
    reviewedAt: timestamp("reviewed_at", { withTimezone: true, mode: "date" }),
    submittedAt: at("submitted_at"),
    idPhotoDeletedAt: timestamp("id_photo_deleted_at", {
      withTimezone: true,
      mode: "date",
    }),
    legalNameEnc: text("legal_name_enc"),
    idNumberEnc: text("id_number_enc"),
    // 工作权利核验字段（#2751，ADR 0023）：全部可空——存量记录与只提交
    // 身份核验的记录各列为空，读出为「未提交」。visa_expires_on 是
    // YYYY-MM-DD 的新西兰当地日（#2750 decided 第 4 条）；visa_number_enc
    // 与姓名 / 证件号同一套密文（字段域 identity:visa_number:，任何页面
    // 不解密回显）；证明文件 ref 的访问控制与证件照相同（kind "id"）；
    // 到期提醒时刻由后续票写。
    workRightsType: text("work_rights_type").$type<WorkRightsType>(),
    passportCountry: text("passport_country").$type<PassportCountry>(),
    workRightsProofRef: text("work_rights_proof_ref"),
    workRightsProofDeletedAt: timestamp("work_rights_proof_deleted_at", {
      withTimezone: true,
      mode: "date",
    }),
    visaExpiresOn: date("visa_expires_on", { mode: "string" }),
    visaNumberEnc: text("visa_number_enc"),
    workRightsExpiryNotifiedAt: timestamp("work_rights_expiry_notified_at", {
      withTimezone: true,
      mode: "date",
    }),
    seq: bigserial("seq", { mode: "number" }).notNull().unique(),
  },
  (table) => [
    check(
      "worker_identity_verifications_document_type_check",
      sql`${table.documentType} in ('nz_driver_licence', 'passport')`,
    ),
    check(
      "worker_identity_verifications_status_check",
      sql`${table.status} in ('pending', 'verified', 'rejected')`,
    ),
    check(
      "worker_identity_verifications_verified_needs_ciphertext",
      sql`${table.status} <> 'verified' OR (${table.legalNameEnc} IS NOT NULL AND ${table.idNumberEnc} IS NOT NULL)`,
    ),
    // 工作权利类型与签发国的白名单；签发国只有护照件可以非空（#2750
    // decided 第 1 条：不改 document_type 的取值，单列放签发国）。
    check(
      "worker_identity_verifications_work_rights_type_check",
      sql`${table.workRightsType} IS NULL OR ${table.workRightsType} in ('citizen', 'resident_visa', 'open_work_visa')`,
    ),
    check(
      "worker_identity_verifications_passport_country_check",
      sql`${table.passportCountry} IS NULL OR (${table.documentType} = 'passport' AND ${table.passportCountry} in ('nz', 'au', 'other'))`,
    ),
    // 签证字段的一致性（#2751）：公民 / 居民签证不收到期日和签证号（两列
    // 必须为空）；open_work_visa 的通过记录必须两项都带（待审核还没录入，
    // 不约束）。存量行三列全空、落在第三个分支，不会违反。
    check(
      "worker_identity_verifications_work_rights_visa_fields_check",
      sql`(${table.workRightsType} in ('citizen', 'resident_visa') AND ${table.visaExpiresOn} IS NULL AND ${table.visaNumberEnc} IS NULL)
          OR (${table.workRightsType} = 'open_work_visa' AND (${table.status} <> 'verified' OR (${table.visaExpiresOn} IS NOT NULL AND ${table.visaNumberEnc} IS NOT NULL)))
          OR ${table.workRightsType} IS NULL`,
    ),
    index("worker_identity_verifications_worker_id_seq_idx").on(
      table.workerId,
      table.seq,
    ),
    index("worker_identity_verifications_id_photo_ref_idx").on(table.idPhotoRef),
    index("worker_identity_verifications_selfie_ref_idx").on(table.selfieRef),
    // 工作权利证明文件 ref（#2751）：findByPhotoRef 按它命中，与两个兄弟
    // ref 列同一待遇。
    index("worker_identity_verifications_work_rights_proof_ref_idx").on(
      table.workRightsProofRef,
    ),
    // #2524 的保留规则按「未删证件照」找候选，部分索引只收未删的行。
    index("worker_identity_verifications_id_photo_not_deleted_idx")
      .on(table.idPhotoDeletedAt)
      .where(sql`id_photo_deleted_at IS NULL`),
    uniqueIndex("worker_identity_verifications_one_pending_per_worker")
      .on(table.workerId)
      .where(sql`status = 'pending'`),
  ],
);

/**
 * 「调查中，暂停删除」标记（#2532，ADR 0021）：每个 Worker 至多一行
 * （worker_id 主键），有行就暂停该 Worker 证件照的自动删除（保留规则由
 * #2524 执行，标记页面由 #2527 做）。reason 由 Operator 填写、可能含
 * 个人信息，不进日志和错误信息；set_by 按票面不加外键。
 */
export const workerIdentityRetentionHolds = pgTable("worker_identity_retention_holds", {
  workerId: text("worker_id")
    .primaryKey()
    .references(() => users.id),
  reason: text("reason").notNull(),
  setBy: text("set_by").notNull(),
  setAt: at("set_at"),
});

/**
 * 开放阶段配置（#735，GLOSSARY「Favorite」「Priority Window」）：单行表
 * （id 固定 1，写法同 system_state），默认值由迁移写入（同 tier_rules），
 * 不进 truncateAll。分钟数的取值范围由命令层校验，这里只兜底 ≥ 0。
 */
export const openPhaseConfig = pgTable(
  "open_phase_config",
  {
    id: integer("id").primaryKey(),
    favoriteMinutes: integer("favorite_minutes").notNull(),
    priorityMinutes: integer("priority_minutes").notNull(),
  },
  (table) => [
    check("open_phase_config_singleton", sql`${table.id} = 1`),
    check(
      "open_phase_config_favorite_minutes_check",
      sql`${table.favoriteMinutes} >= 0`,
    ),
    check(
      "open_phase_config_priority_minutes_check",
      sql`${table.priorityMinutes} >= 0`,
    ),
  ],
);

/**
 * 自动抢单的平台参数（#1894，ADR 0014）：单行表（id 固定 1，写法同
 * open_phase_config），默认值由迁移写入（drizzle/0071），不进
 * truncateAll。范围由命令层校验（#1896），这里只兜底非负；Reliability
 * 门槛是 0–100 的分数。
 */
export const autoGrabConfig = pgTable(
  "auto_grab_config",
  {
    id: integer("id").primaryKey(),
    manualGrabMinutes: integer("manual_grab_minutes").notNull(),
    dailyCap: integer("daily_cap").notNull(),
    minIntervalMinutes: integer("min_interval_minutes").notNull(),
    minReliability: integer("min_reliability").notNull(),
  },
  (table) => [
    check("auto_grab_config_singleton", sql`${table.id} = 1`),
    check(
      "auto_grab_config_manual_grab_minutes_check",
      sql`${table.manualGrabMinutes} >= 0`,
    ),
    check("auto_grab_config_daily_cap_check", sql`${table.dailyCap} >= 0`),
    check(
      "auto_grab_config_min_interval_minutes_check",
      sql`${table.minIntervalMinutes} >= 0`,
    ),
    check(
      "auto_grab_config_min_reliability_check",
      sql`${table.minReliability} >= 0 AND ${table.minReliability} <= 100`,
    ),
  ],
);

/**
 * 全局费率排期（#2883，GLOSSARY「Service Fee」「Payment Fee」，ADR 0033）：
 * 全平台一套费率（Service Fee 与支付手续费）的排期表，从 effective_from
 * 起改用新费率，读取时解析生效（不加调度任务）。只追加：撤销一条未
 * 生效的排期不删行，在同一生效时刻追加一条当前值；每条记下操作人与
 * 时间，先当审计依据，Audit Log（ADR 0027）上线后再补写。初始行由
 * 迁移写入（drizzle/0101，与 DEFAULT_FEE_RATES 一致），created_by 可空
 * （NULL 即初始行，表示「系统」），按票面不加外键。范围由命令层校验
 * （core/fee-rates.ts），这里只兜底 ≥ 0。seq 是 identity 序号（#3124，
 * FEE-012）：同刻同毫秒并列时的最后次序键，Postgres 自动生成，追加
 * 时不写这一列，已有行加列时自动回填。
 */
export const feeRateSchedules = pgTable(
  "fee_rate_schedules",
  {
    id: text("id").primaryKey(),
    effectiveFrom: at("effective_from"),
    serviceFeeBps: integer("service_fee_bps").notNull(),
    serviceFeeFixed: integer("service_fee_fixed").notNull(),
    paymentFeeBps: integer("payment_fee_bps").notNull(),
    paymentFeeFixed: integer("payment_fee_fixed").notNull(),
    createdBy: text("created_by"),
    createdAt: at("created_at"),
    seq: bigint("seq", { mode: "number" }).generatedAlwaysAsIdentity(),
  },
  (table) => [
    check("fee_rate_schedules_service_fee_bps_check", sql`${table.serviceFeeBps} >= 0`),
    check("fee_rate_schedules_service_fee_fixed_check", sql`${table.serviceFeeFixed} >= 0`),
    check("fee_rate_schedules_payment_fee_bps_check", sql`${table.paymentFeeBps} >= 0`),
    check("fee_rate_schedules_payment_fee_fixed_check", sql`${table.paymentFeeFixed} >= 0`),
    // 索引不加 seq（#3124）：换索引要 DROP 旧索引，迁移安全底线不放行；
    // 表很小，seq 只在同刻同毫秒并列时作最后次序键，不需要进索引。
    index("fee_rate_schedules_effective_from_created_at_idx").on(
      table.effectiveFrom,
      table.createdAt,
    ),
  ],
);

/**
 * Category 费率修改记录（#3053，ADR 0033）：Category 的平台服务费与支付
 * 手续费（含模式 global / custom / off）的只追加修改记录。旧值新值都存
 * （费率不是个人数据）；operator_id 不加外键（同 fee_rate_schedules
 * .created_by），Category 与变更行由 saveCategoryWithFeeChanges 在同一
 * 事务写入。这是「Category 费率配置历史」，不是 GLOSSARY 的 Audit Log
 * （ADR 0027 尚未实现，上线后另行补写）。只追加：改写和删除由迁移里
 * 手写的触发器拒绝（不进 snapshot），CHECK 只允许两个费率字段。
 */
export const categoryFeeChanges = pgTable(
  "category_fee_changes",
  {
    seq: bigserial("seq", { mode: "number" }).primaryKey(),
    categoryId: text("category_id")
      .notNull()
      .references(() => categories.id),
    field: text("field").$type<"service_fee" | "payment_fee">().notNull(),
    oldValue: jsonb("old_value").$type<CategoryFeeValue>().notNull(),
    newValue: jsonb("new_value").$type<CategoryFeeValue>().notNull(),
    operatorId: text("operator_id").notNull(),
    at: timestamp("at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    check(
      "category_fee_changes_field_check",
      sql`${table.field} in ('service_fee', 'payment_fee')`,
    ),
    index("category_fee_changes_category_id_seq_idx").on(
      table.categoryId,
      table.seq,
    ),
  ],
);

/**
 * Job 的开放阶段截止时间（#735）：发布时按配置算出、随发布写库，每张
 * Job 至多一条（job_id 主键）。放独立表而不是 jobs 加列——后续票只在
 * 发布路径读写，不带动 ports/job.ts、JOB_FIELD_ACCESS、jobFromRow 等
 * 五处伴生改动。
 */
export const jobOpenPhases = pgTable("job_open_phases", {
  jobId: text("job_id")
    .primaryKey()
    .references(() => jobs.id),
  favoriteUntil: at("favorite_until"),
  priorityUntil: at("priority_until"),
  // 边界推完的时刻（#3151）：可空，额度截断未推完的边界留 NULL，
  // 下一轮据此续推；存量行迁移回填为边界时刻（视为已推）。
  favoritePushedAt: timestamp("favorite_pushed_at", {
    withTimezone: true,
    mode: "date",
  }),
  priorityPushedAt: timestamp("priority_pushed_at", {
    withTimezone: true,
    mode: "date",
  }),
  /** Job 转 open 的时刻（#2063），可空：旧行和没写它的调用方存 NULL。 */
  startsAt: timestamp("starts_at", { withTimezone: true, mode: "date" }),
}, (table) => [
  // 抢单列表 listActiveOpenJobPhases（#3485，#3299）按
  // status = 'open' AND (favorite_until > now OR priority_until > now)
  // 读生效阶段：OR 条件走 BitmapOr，两列各建一个单列 btree 索引——
  // 组合索引帮不了 OR，部分索引的谓词含不得随时间变的 now，也不适用。
  // 表随历史单增长，不建则每次抢单列表请求全表扫描。
  index("job_open_phases_favorite_until_idx").on(table.favoriteUntil),
  index("job_open_phases_priority_until_idx").on(table.priorityUntil),
]);

/**
 * Requester 对 Worker 的标记（#735，GLOSSARY「Favorite」「Block」）：
 * 同一 (owner_id, worker_id) 至多一条（后写覆盖 kind）。owner_id 与
 * jobs.requester_id 同口径（ADR 0007：可能是 userId 也可能是 orgId），
 * 不加外键；worker_id 引用 users.id。
 */
export const requesterWorkerMarks = pgTable(
  "requester_worker_marks",
  {
    ownerId: text("owner_id").notNull(),
    workerId: text("worker_id")
      .notNull()
      .references(() => users.id),
    kind: text("kind").$type<RequesterMarkKind>().notNull(),
    createdAt: at("created_at"),
    // 标记人（#3707）：以企业名义标记时的操作者 userId。可空无默认值
    // 不回填（已有行保持 NULL）；不加外键，与 owner_id 同口径。
    markedBy: text("marked_by"),
  },
  (table) => [
    // 存储层兜底（写法同 tier_rules 的 tier_check）：kind 只在白名单里。
    check(
      "requester_worker_marks_kind_check",
      sql`${table.kind} in ('favorite', 'block')`,
    ),
    uniqueIndex("requester_worker_marks_owner_worker_unique").on(
      table.ownerId,
      table.workerId,
    ),
    // 按 Worker 一次取全部标记（#3355 的 listRequesterMarksForWorker）
    // 只按 worker_id 过滤；没有这个索引时表变大后退化成顺序扫描
    // （#3299）。owner_id 开头的查询走上面的唯一索引，不用另建。
    index("requester_worker_marks_worker_id_idx").on(table.workerId),
  ],
);

/**
 * 内容译文缓存（#805）：同一段原文（source_hash 由归一化后的原文语言
 * 加正文求 sha256，见 app/core/translation.ts 的 sourceHashOf）对同一
 * 目标语言只翻译一次，(source_hash, target_lang) 至多一条。译文是
 * 翻译服务的产出，可以随时重算，不需要外键回原文所在的表。
 */
export const contentTranslations = pgTable(
  "content_translations",
  {
    sourceHash: text("source_hash").notNull(),
    targetLang: text("target_lang").notNull(),
    translated: text("translated").notNull(),
    createdAt: at("created_at"),
  },
  (table) => [primaryKey({ columns: [table.sourceHash, table.targetLang] })],
);
