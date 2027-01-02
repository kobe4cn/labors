import { and, asc, desc, eq, gt, gte, inArray, isNotNull, isNull, like, lt, lte, ne, notExists, notInArray, notLike, or, sql, type SQL } from "drizzle-orm";
import { alias, unionAll, type AnyPgColumn } from "drizzle-orm/pg-core";
import { drizzle } from "drizzle-orm/node-postgres";
import type { Pool } from "pg";

import type { Lang } from "../i18n";
import { isEquipmentId, type EquipmentId } from "../core/equipment";
import { IN_PROGRESS_STATUSES } from "../core/grab-limits";
import { TIERS, validateTierRules } from "../core/tier";
import { GrabRejectedError } from "../core/marketplace/assignments";
import { JobPriceChangedError } from "../core/marketplace/job-price-changed";
import { isPlausibleId, isPlausibleUserId, isValidOrgId } from "../core/ids";
import { isValidPhotoRef } from "../photos/photo-ref";
import {
  activeBanFromEvents,
  type ActiveBan,
  type WorkerBanEvent,
} from "../core/worker-ban-state";
import { isRatingSide } from "../core/rating";
import {
  AdditionalBonusDuplicateError,
  additionalBonusLedgerEntry,
  type AdditionalBonus,
  type NewAdditionalBonus,
} from "../core/additional-bonus";
import type { LedgerEntry, NewLedgerEntry } from "../core/ledger";
import type { Cents } from "../core/money";
import {
  EFFECTIVE_TOP_UP_STATUSES,
  refundedByIntent,
} from "../core/refund-ledger";
import { GUARANTEE_PAYOUT_MEMO_PREFIX } from "../core/guarantee-refund";
import { PayoutLineAlreadySettledError } from "../core/payout-result";
import { PAYMENT_FEE_ACCOUNT } from "../core/payment-fee";
import type {
  NewRecoveryAction,
  RecoveryAction,
} from "../core/recovery-actions";
import type {
  Assignment,
  AssignmentPrecondition,
  AssignmentStatus,
  AutoGrabRule,
  Category,
  CategoryFeeChange,
  CategoryFeeChangeInput,
  CompletionEvidence,
  CreateCategoryResult,
  CreateCredentialTypeResult,
  CredentialType,
  DistanceBand,
  ExternalRefundRegistration,
  ExternalRefundRegistrationResult,
  FeeRateSchedule,
  GatewayRefundEventInput,
  GatewayRefundEventWriteResult,
  GatewayRefundEventRecord,
  GatewayRefundPartRecord,
  GatewayRefundRecord,
  GatewayRefundReplayHold,
  RefundDispatchAttempt,
  GatewayRefundShortfallRecord,
  GatewayRefundStatus,
  GatewayRefundVoidCounts,
  GatewayRefundVoidInput,
  GuaranteeOfflineTransfer,
  Job,
  JobFundingSource,
  JobPayment,
  JobStatus,
  NewJob,
  OpenJobCandidate,
  NewPayoutBatchLine,
  NewPayoutLineResult,
  NewRating,
  NewTopUp,
  OperatorJobsFilter,
  Organization,
  OrganizationMember,
  OrganizationMemberRemoval,
  OtpChallenge,
  OperatorPermission,
  Payout,
  PayoutBatchLine,
  PayoutBatchLineForExport,
  PayoutLineResult,
  Rating,
  RatingSide,
  RegistrableRefundEntry,
  Rejection,
  Repository,
  SystemState,
  TierRule,
  TimeWindow,
  TopUp,
  TopUpStatus,
  User,
  UserRole,
  Variation,
  VoidableGatewayRefund,
  WorkerAvailability,
  LatestJobForWorker,
  WorkerBankAccount,
  WorkerBankAccountForPayout,
  WorkerBankAccountInput,
  WorkerCredential,
  WorkerCredentialReview,
  WorkerPayoutLine,
  WorkerProfile,
  WorkerTierInput,
  WorkerTierStats,
} from "../core/ports";
import {
  assertOperatorJobsPageQuery,
  assertRequesterJobsPageQuery,
  assertOperatorPermissionAllowed,
  assertWorkerSearchQuery,
  CategoryNotFoundError,
  DuplicatePendingCredentialError,
  isOperatorPermission,
  JOB_PHOTO_LIMIT,
  JobPhotosAlreadySavedError,
  JobSubmissionDuplicateError,
  OrganizationMemberExistsError,
  OrganizationNzbnTakenError,
  PaymentIntentConflictError,
  PhoneAlreadyRegisteredError,
  RatingAlreadyExistsError,
  refundEntrySource,
  TopUpPaymentIntentConflictError,
  validateRefundDispatchAttemptInput,
  validateRefundDispatchListNow,
  workerSearchPhoneDigits,
} from "../core/ports";
import { escapeLikePattern } from "./like-pattern";
import {
  DEFAULT_AUTO_GRAB_CONFIG,
  DEFAULT_OPEN_PHASE_CONFIG,
} from "../core/ports/open-phase";
import type { SavedPaymentMethod } from "../core/ports/payments";
import type {
  AutoGrabConfig,
  JobOpenPhase,
  OpenPhaseConfig,
  RequesterMark,
  RequesterMarkKind,
} from "../core/ports/open-phase";
import {
  decryptBankAccountNumber,
  encryptBankAccountNumber,
} from "../worker/bank-account-crypto.server";
import { maskNzBankAccount } from "../worker/bank-account";
import { JOB_OPENED_CHANNEL, notifyJobListChanged } from "./job-events";
import {
  claimAmbientExclusive,
  currentAmbientTx,
  type Db,
} from "./ambient-transaction";
import * as schema from "./schema";

/**
 * Repository 的 PostgreSQL 适配器（ADR 0005）：Core 只依赖
 * app/core/ports.ts 的接口，Drizzle 只出现在 app/db/。行为对齐
 * InMemoryRepository，同一套契约用例（app/core/repository-contract.ts）
 * 两个实现都跑。
 *
 * Grab 与 Assignment 推进的原子性靠带条件的 UPDATE（不是先读后写）：
 * 并发的第二个事务会被行锁挡住，等第一个提交后重新检查条件、更新 0 行，
 * 于是只有一次成功。账本没有 update / delete（表级触发器强制只插入）。
 */

/**
 * exclusive 用的双 int 形式 advisory lock 的命名空间。与 migrate.ts 的
 * 单 bigint 锁本来就处在不同键空间，这里再取不同值加以区分
 * （"EXCL" 四个字母的 ASCII 字节拼成，须在 int4 范围内）。
 */
// 导出给测试：阻塞用例要另开连接占住同一把锁（#3267）。
export const EXCLUSIVE_LOCK_NAMESPACE = 0x4558_434c;

/**
 * claimJobPush 每日上限计数用的双 int 形式 advisory lock 的命名空间
 * （"PUSH" 四个字母的 ASCII 字节拼成）。与 exclusive 的键空间不同，
 * 也与 claimJob 的单参数 hashtext(workerId)（#479）处在不同键空间，
 * 互不排队。
 */
const JOB_PUSH_LOCK_NAMESPACE = 0x5055_5348;

/**
 * Worker Ban 写入用的双 int 形式 advisory lock 的命名空间（#1937，
 * "BANW" 四个字母的 ASCII 字节拼成，须在 int4 范围内）。按 Worker 一把
 * 锁：下 Ban 与解除都在锁内「读最后一条事件、判断后插入」，同一 Worker
 * 事件的 seq 顺序与提交顺序一致，并发的两次下 Ban 不会都读到「未 Ban」
 * （写法照 postgres-dispute-store.ts 的 BADF）。与 EXCL / PUSH 以及
 * claimJob 的单参数 hashtext(workerId) 处在不同键空间，互不排队。
 */
// 导出给 scripts/dev-expire-ban.ts：dev CLI 让 Ban 到期也在锁内「读最后
// 一条事件、判断后追加」，不锁的话与命令层并发会读到中间状态。
export const WORKER_BAN_LOCK_NAMESPACE = 0x4241_4e57;

/**
 * claimJob 事务内的锁等待上限（#3751）：高并发抢同一单时，落败方排在他
 * 人的 FOR UPDATE 行锁上无限等，池连接被占光、后来者取连接也超时。设
 * 3s 后锁等待以 55P03 失败，action 转成 503 重试提示；不去设更短——
 * 自动抢单（auto-grab-rule）的 catch 只识别 GrabRejectedError，锁超时
 * 错误会照旧向上抛给调度进程，太短会误伤慢竞争下的正常 Grab。局部
 * 取舍，不新增环境变量。
 */
export const GRAB_LOCK_TIMEOUT_MS = 3000;

type JobRow = typeof schema.jobs.$inferSelect;
type JobPaymentRow = typeof schema.jobPayments.$inferSelect;
type TopUpRow = typeof schema.topUps.$inferSelect;
type CategoryRow = typeof schema.categories.$inferSelect;
type CredentialTypeRow = typeof schema.credentialTypes.$inferSelect;
type AssignmentRow = typeof schema.assignments.$inferSelect;
type LedgerRow = typeof schema.ledgerEntries.$inferSelect;
type PayoutRow = typeof schema.payouts.$inferSelect;
type PayoutLineRow = typeof schema.payoutLines.$inferSelect;
type PayoutLineResultRow = typeof schema.payoutLineResults.$inferSelect;
type UserRow = typeof schema.users.$inferSelect;
type OrganizationRow = typeof schema.organizations.$inferSelect;
type OrganizationMemberRow = typeof schema.organizationMembers.$inferSelect;
type OtpChallengeRow = typeof schema.otpChallenges.$inferSelect;
type WorkerProfileRow = typeof schema.workerProfiles.$inferSelect;
type WorkerBankAccountRow = typeof schema.workerBankAccounts.$inferSelect;
type AutoGrabRuleRow = typeof schema.autoGrabRules.$inferSelect;
/** 普通读取的行类型（#1463）：只取掩码展示需要的列，不含密文和明文。 */
type WorkerBankAccountMaskedRow = Pick<
  typeof schema.workerBankAccounts.$inferSelect,
  "userId" | "accountName" | "accountNumberMasked" | "updatedAt"
>;
type WorkerCredentialRow = typeof schema.workerCredentials.$inferSelect;
type RatingRow = typeof schema.ratings.$inferSelect;
type TierRuleRow = typeof schema.tierRules.$inferSelect;
type OpenPhaseConfigRow = typeof schema.openPhaseConfig.$inferSelect;
type AutoGrabConfigRow = typeof schema.autoGrabConfig.$inferSelect;
type FeeRateScheduleRow = typeof schema.feeRateSchedules.$inferSelect;
type CategoryFeeChangeRow = typeof schema.categoryFeeChanges.$inferSelect;
type JobOpenPhaseRow = typeof schema.jobOpenPhases.$inferSelect;
type RequesterMarkRow = typeof schema.requesterWorkerMarks.$inferSelect;
type AdditionalBonusRow = typeof schema.additionalBonuses.$inferSelect;
type RecoveryActionRow = typeof schema.recoveryActions.$inferSelect;
type GatewayRefundPartRow = typeof schema.gatewayRefundParts.$inferSelect;

/**
 * 批量按 id 查之前的整理（getJobTitles / getJobPayments 共用，#1409）：
 * 形状非法的 id 先滤掉（同 getJob，#325——含 NUL 的串 PG 直接抛错）再去
 * 重。返回空数组时调用方直接返回空 Map、不发 SQL（inArray 空数组生成
 * 不了合法的 IN 列表）。
 */
function plausibleIds(ids: readonly string[]): string[] {
  return [...new Set(ids.filter(isPlausibleId))];
}

/** refund_dispatch_attempts 的读取列：单独 get 与批量 list 读回同一个形状（#3776）。 */
const refundDispatchAttemptColumns = {
  ledgerEntryId: schema.refundDispatchAttempts.ledgerEntryId,
  attempts: schema.refundDispatchAttempts.attempts,
  nextAttemptAt: schema.refundDispatchAttempts.nextAttemptAt,
  lastErrorKind: schema.refundDispatchAttempts.lastErrorKind,
  balanceRetryN: schema.refundDispatchAttempts.balanceRetryN,
};

/**
 * 文本列按 id 列表过滤，整份列表是同一个 text[] 绑定参数（#3860，#3789
 * 拆 1）：`列 = ANY($1::text[])`。inArray 是一个 id 一个参数，参数个数随
 * id 数涨（奖金候选页当月约 6000 个），PG 单条语句最多 65,535 个，超了
 * 直接报 08P01。列表必须包在 sql.param 里：直接插进 sql 模板的 JS 数组会
 * 被 drizzle 展开成 `(?, ?, …)`，又回到一个 id 一个参数。只给 text 列用；
 * 空列表不发查询，由调用方先早返回（同 plausibleIds）。
 */
export function inTextArray(column: AnyPgColumn, ids: readonly string[]): SQL {
  return sql`${column} = ANY(${sql.param(ids)}::text[])`;
}

/**
 * 退款分录的形状条件（#3432）：to 进 REQUESTER，from 是 SECURED:% / FEE /
 * PAYMENT_FEE_ACCOUNT，或新格式 Guarantee 赔付（#3037）。取「该 Job 最后
 * 一条退款分录」只能用形状加 job_id——不能套完整的
 * pendingRefundEntryConditions，否则已退满的分录被排除，取不到键。
 * 返回值可为 undefined（drizzle 的 and / or 惯例），.where 与 and 都收。
 */
function refundEntryShapeConditions(): SQL | undefined {
  const entries = schema.ledgerEntries;
  return and(
    sql`${entries.toAccount} like 'REQUESTER:%'`,
    or(
      sql`${entries.fromAccount} like 'SECURED:%'`,
      eq(entries.fromAccount, "FEE"),
      eq(entries.fromAccount, PAYMENT_FEE_ACCOUNT),
      // 新格式 Guarantee 赔付（#3037）：平台余额出资，照普通退款分录
      // 派发。前缀正向匹配 + 排除 by operator（#3035 存量截止），不用
      // 只写 notLike——否则默认 memo 的 GUARANTEE 行会被误挑
      and(
        eq(entries.fromAccount, "GUARANTEE"),
        like(entries.memo, `${GUARANTEE_PAYOUT_MEMO_PREFIX}%`),
        notLike(entries.memo, "% by operator %"),
      ),
    ),
  );
}

/**
 * 待派发退款分录的 where 条件（#1014）：listPendingRefundEntries 与
 * claimJobRefundedNotice 的「还有待派发分录」判断必须共用这一份（#3298），
 * 否则口径分叉后作废重派（#2342 / #2343）的 Job 两边判断会对不上。
 * 返回值可为 undefined（drizzle 的 and / or 惯例），.where 与 and 都收。
 */
function pendingRefundEntryConditions(): SQL | undefined {
  const entries = schema.ledgerEntries;
  return and(
    isNotNull(entries.jobId),
    refundEntryShapeConditions(),
    // 作废的行不算已处理（#2342）：分录回到待派发
    sql`not exists (select 1 from ${schema.gatewayRefunds} where ${schema.gatewayRefunds.ledgerEntryId} = ${entries.id} and ${schema.gatewayRefunds.voidedAt} is null)`,
    sql`not exists (select 1 from ${schema.gatewayRefundShortfalls} where ${schema.gatewayRefundShortfalls.ledgerEntryId} = ${entries.id})`,
    // 作废的 part 不算已退（#2343）：作废后合计不满额，分录回到待派发
    sql`coalesce((select sum(${schema.gatewayRefundParts.amount}) from ${schema.gatewayRefundParts} where ${schema.gatewayRefundParts.ledgerEntryId} = ${entries.id} and ${schema.gatewayRefundParts.voidedAt} is null), 0) < ${entries.amount}`,
    sql`exists (select 1 from ${schema.jobPayments} where ${schema.jobPayments.jobId} = ${entries.jobId} and ${schema.jobPayments.paymentIntentId} is not null)`,
  );
}

/**
 * claimJobRefundedNotice 的 reference 条件（#3985）：库里这个 Job 未作废
 * 的 reference（gateway_refunds 与 gateway_refund_parts 两张表，union 去重）
 * 必须与传入集合完全一致。两个方向各一个集合差——哪一边多出退款号，
 * 对应的 not exists 就不成立、占位语句不插行。集合差交给 PG 自己的集合
 * 运算：不在 JS 里排序后和 array_agg 比，PG 的排序规则可能和 JS 不一致。
 * references 原样绑定，重复、顺序都不影响（集合差自带去重）；空数组合法
 * （unnest 出零行，按空集比）。
 */
function registeredReferenceConditions(
  jobId: string,
  references: readonly string[],
): SQL {
  const refunds = schema.gatewayRefunds;
  const parts = schema.gatewayRefundParts;
  const expected = sql`(select unnest(${sql.param(references)}::text[]))`;
  return sql`
    and not exists (
      (select ${refunds.reference} from ${refunds}
        where ${refunds.jobId} = ${jobId} and ${refunds.voidedAt} is null
       union
       select ${parts.reference} from ${parts}
        where ${parts.jobId} = ${jobId} and ${parts.voidedAt} is null)
      except ${expected}
    )
    and not exists (
      ${expected}
      except
      (select ${refunds.reference} from ${refunds}
        where ${refunds.jobId} = ${jobId} and ${refunds.voidedAt} is null
       union
       select ${parts.reference} from ${parts}
        where ${parts.jobId} = ${jobId} and ${parts.voidedAt} is null)
    )`;
}

function jobFromRow(row: JobRow): Job {
  const job: Job = {
    id: row.id,
    requesterId: row.requesterId,
    title: row.title,
    description: row.description,
    price: row.price,
    timeWindow: { start: row.timeWindowStart, end: row.timeWindowEnd },
    status: row.status,
    publishedAt: row.publishedAt,
  };
  // 可空列是 NULL 就不放键，与 fake 的返回形状一致（契约用 toEqual 比较）。
  if (row.addressStreet !== null) job.addressStreet = row.addressStreet;
  if (row.addressSuburb !== null) job.addressSuburb = row.addressSuburb;
  if (row.addressCity !== null) job.addressCity = row.addressCity;
  if (row.addressPostcode !== null) job.addressPostcode = row.addressPostcode;
  // 送货类字段（#473）：照地址列的写法，列不为 null 时才写这个键。
  if (row.dropoffStreet !== null) job.dropoffStreet = row.dropoffStreet;
  if (row.dropoffSuburb !== null) job.dropoffSuburb = row.dropoffSuburb;
  if (row.dropoffCity !== null) job.dropoffCity = row.dropoffCity;
  if (row.dropoffPostcode !== null) job.dropoffPostcode = row.dropoffPostcode;
  if (row.pickupReference !== null) job.pickupReference = row.pickupReference;
  // 取货/送达坐标（#1830）：照地址列的写法，NULL 不放键（旧 Job 形态）。
  // double precision 读回是 number，fake 同形状（契约用 toEqual 比较）。
  if (row.addressLat !== null) job.addressLat = row.addressLat;
  if (row.addressLng !== null) job.addressLng = row.addressLng;
  if (row.dropoffLat !== null) job.dropoffLat = row.dropoffLat;
  if (row.dropoffLng !== null) job.dropoffLng = row.dropoffLng;
  if (row.cargoSize !== null) job.cargoSize = row.cargoSize;
  // integer 列读回是 number，fake 同形状（契约用 toEqual 比较）。
  if (row.cargoWeightKg !== null) job.cargoWeightKg = row.cargoWeightKg;
  // Category 参数快照（#173）没有 Date 字段，jsonb 读回不用做类型转换。
  if (row.categorySnapshot !== null) job.category = row.categorySnapshot;
  // 以 Organization 名义发布的发布 Member（#184）；个人发布不放键。
  if (row.publishedBy !== null) job.publishedBy = row.publishedBy;
  // jsonb 读回是新的数组，filter 再过一遍白名单并返回新数组（#380）。
  if (row.requiredEquipment !== null) {
    job.requiredEquipment = row.requiredEquipment.filter(isEquipmentId);
  }
  // 只过滤非字符串（#498）：Credential 类型存库、Operator 可新增，
  // 不像 requiredEquipment 那样按预置白名单过滤；filter 同时返回新数组。
  if (row.requiredCredentials !== null) {
    job.requiredCredentials = row.requiredCredentials.filter(
      (x): x is string => typeof x === "string",
    );
  }
  // 过期前 24 小时加价提醒已发送的时间（#392）；没发过不放键。
  if (row.expiryReminderSentAt !== null) {
    job.expiryReminderSentAt = row.expiryReminderSentAt;
  }
  // 过期提醒已尝试的轮数（#1533）：notNull 列，0 不放键，保持「旧 Job
  // 没有该键」的形状（契约用 toEqual 比较）。
  if (row.expiryReminderAttempts > 0) {
    job.expiryReminderAttempts = row.expiryReminderAttempts;
  }
  // 过期提醒上次尝试的时间（#3756）；没试过不放键。
  if (row.expiryReminderLastAttemptAt !== null) {
    job.expiryReminderLastAttemptAt = row.expiryReminderLastAttemptAt;
  }
  // 新 Job 短信推送已执行的时间（#825）；没推过不放键。
  if (row.newJobPushedAt !== null) {
    job.newJobPushedAt = row.newJobPushedAt;
  }
  // 支付失败的单被隐藏的时间（#1409）；没隐藏不放键。
  if (row.hiddenAt !== null) {
    job.hiddenAt = row.hiddenAt;
  }
  // 重新放出的时刻（#2554）；未重新放出 / 旧 Job 不放键。
  if (row.reopenedAt !== null) {
    job.reopenedAt = row.reopenedAt;
  }
  // 第一次延长前的 Time Window 结束时间（#2554）；未重新放出 / 旧 Job 不放键。
  if (row.originalTimeWindowEnd !== null) {
    job.originalTimeWindowEnd = row.originalTimeWindowEnd;
  }
  return job;
}

/** browseOpenJobs 的窄列查询行（#3360，#3299）：映射成 OpenJobCandidate。 */
type OpenJobCandidateRow = {
  id: string;
  requesterId: string;
  start: Date;
  end: Date;
  addressSuburb: string | null;
  addressCity: string | null;
  dropoffSuburb: string | null;
  dropoffCity: string | null;
  categoryId: string | null;
  requiredEquipment: EquipmentId[] | null;
  requiredCredentials: string[] | null;
};

/**
 * browseOpenJobs 的窄列行映射（#3360）：口径与 jobFromRow 一致——可选
 * 字段缺失（NULL）时不放键，键值是 undefined 不是 null；requiredEquipment
 * 照 jobFromRow 过白名单、requiredCredentials 只滤非字符串，filter 同时
 * 返回新数组。category 只留工种 id（快照的其余参数不在候选列里）。
 */
function candidateFromRow(row: OpenJobCandidateRow): OpenJobCandidate {
  const candidate: OpenJobCandidate = {
    id: row.id,
    requesterId: row.requesterId,
    timeWindow: { start: row.start, end: row.end },
  };
  if (row.addressSuburb !== null) candidate.addressSuburb = row.addressSuburb;
  if (row.addressCity !== null) candidate.addressCity = row.addressCity;
  if (row.dropoffSuburb !== null) candidate.dropoffSuburb = row.dropoffSuburb;
  if (row.dropoffCity !== null) candidate.dropoffCity = row.dropoffCity;
  if (row.categoryId !== null) {
    candidate.category = { categoryId: row.categoryId };
  }
  if (row.requiredEquipment !== null) {
    candidate.requiredEquipment = row.requiredEquipment.filter(isEquipmentId);
  }
  if (row.requiredCredentials !== null) {
    candidate.requiredCredentials = row.requiredCredentials.filter(
      (x): x is string => typeof x === "string",
    );
  }
  return candidate;
}

/** job_payments 行到 JobPayment 的映射：可空列是 NULL 就不放键（同 jobFromRow）。 */
function jobPaymentFromRow(row: JobPaymentRow): JobPayment {
  const payment: JobPayment = {
    jobId: row.jobId,
    price: row.price,
    fee: row.fee,
    paymentFee: row.paymentFee,
    status: row.status,
    createdAt: row.createdAt,
  };
  if (row.paymentIntentId !== null) {
    payment.paymentIntentId = row.paymentIntentId;
  }
  // 发布时的付款方式（#1121）：两个 id 都有值才算一条完整的
  // SavedPaymentMethod，缺一边不放键（同 gstNumber 的约定）。
  if (row.customerId !== null && row.paymentMethodId !== null) {
    payment.customer = {
      customerId: row.customerId,
      paymentMethodId: row.paymentMethodId,
    };
  }
  if (row.failureReason !== null) {
    payment.failureReason = row.failureReason;
  }
  return payment;
}

/**
 * Top-up「已生效」的 SQL 条件（#3779，口径同 core 的 isEffectiveTopUp）：
 * applied_at 不为空，且状态在 EFFECTIVE_TOP_UP_STATUSES 里。资金来源
 * （getJobFundingSources）与退款分录的原路径 / 拆分路径判断
 * （listRegistrableRefundEntries）共用，两处口径不会走散。不读
 * updated_at：退满标成 refunded 时它被改成当前时间。状态走参数绑定
 * （inArray），不拼进 SQL 文本。每次调用返回新的 SQL 片段。
 */
function effectiveTopUpSql(): SQL {
  return sql`${isNotNull(schema.topUps.appliedAt)} and ${inArray(
    schema.topUps.status,
    EFFECTIVE_TOP_UP_STATUSES,
  )}`;
}

/**
 * top_ups 行到 TopUp 的映射（#1985）：可空列是 NULL 就不放键（同
 * jobPaymentFromRow）。两类来源的定位键按 kind 拼进可辨识联合；
 * kind 与可空列对不上（CHECK top_ups_kind_shape_check 兜不住的脏行）
 * 抛错而不是按错误的形状读回。
 */
function topUpFromRow(row: TopUpRow): TopUp {
  const common = {
    id: row.id,
    jobId: row.jobId,
    amount: row.amount,
    fee: row.fee,
    paymentFee: row.paymentFee,
    status: row.status,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    ...(row.paymentIntentId === null
      ? {}
      : { paymentIntentId: row.paymentIntentId }),
    ...(row.refundReference === null
      ? {}
      : { refundReference: row.refundReference }),
    // 生效时间：没生效过的行是 NULL、不放键（#3779）
    ...(row.appliedAt === null ? {} : { appliedAt: row.appliedAt }),
  };
  if (row.kind === "variation") {
    if (row.assignmentId === null || row.variationIndex === null) {
      throw new Error(
        `top_ups ${row.id}: kind=variation 缺 assignment_id / variation_index`,
      );
    }
    return {
      ...common,
      kind: "variation",
      assignmentId: row.assignmentId,
      variationIndex: row.variationIndex,
    };
  }
  if (row.kind !== "price_change" || row.newPrice === null) {
    throw new Error(`top_ups ${row.id}: kind=${row.kind} 缺 new_price`);
  }
  return { ...common, kind: "price_change", newPrice: row.newPrice };
}

/**
 * categories 行到 Category 的映射：费率从 fee_bps / fee_fixed 两列拼回
 * 结构；Price Guide 两列同 NULL 时不放键（同 jobFromRow 的约定）；
 * names / requiredCredential 为 NULL 时不放键（预置类目继续用 i18n
 * 字典取名，ADR 0008；预置不设接单门槛，#716）。
 */
function categoryFromRow(row: CategoryRow): Category {
  const category: Category = {
    id: row.id,
    sortOrder: row.sortOrder,
    callOutFee: row.callOutFee,
    minPhotos: row.minPhotos,
    warrantyDays: row.warrantyDays,
    serviceFeeRate: { bps: row.feeBps, fixed: row.feeFixed },
    evidenceType: row.evidenceType,
    active: row.active,
    // NOT NULL DEFAULT 30（迁移 0092 回填）：读回总是带值；旧存量对象
    // 没有该键的场景由 noShowGraceMinutesOf 兜底（core/no-show.ts）。
    noShowGraceMinutes: row.noShowGraceMinutes,
  };
  if (row.priceGuideMin !== null && row.priceGuideMax !== null) {
    category.priceGuide = { min: row.priceGuideMin, max: row.priceGuideMax };
  }
  if (row.names !== null) {
    category.names = row.names;
  }
  if (row.requiredCredential !== null) {
    category.requiredCredential = row.requiredCredential;
  }
  // #2884：列 false 不放键——「没有这个键 = 单独设置」（与 priceGuide /
  // names 同约定），存 true 才写键。
  if (row.feeFollowsGlobal) {
    category.feeFollowsGlobal = true;
  }
  // #3042：列 global（默认）不放键——「没有键 = 跟随全局」，与
  // feeFollowsGlobal 相反；custom 放费率键（两列非负，custom 下总带键），
  // off 只放模式键。
  if (row.paymentFeeMode === "custom") {
    category.paymentFeeMode = "custom";
    category.paymentFeeRate = { bps: row.paymentFeeBps, fixed: row.paymentFeeFixed };
  } else if (row.paymentFeeMode === "off") {
    category.paymentFeeMode = "off";
  }
  return category;
}

/**
 * Category 到 categories 行的映射（categoryFromRow 的反向）：
 * Price Guide / names / requiredCredential 不写键时列存 NULL；null 也
 * 写进 values——saveCategory 覆盖保存可以把名称清空（回到 i18n 字典
 * 取名）、把接单门槛清掉。
 */
function categoryValues(category: Category) {
  return {
    id: category.id,
    sortOrder: category.sortOrder,
    callOutFee: category.callOutFee,
    minPhotos: category.minPhotos,
    priceGuideMin: category.priceGuide?.min ?? null,
    priceGuideMax: category.priceGuide?.max ?? null,
    warrantyDays: category.warrantyDays,
    feeBps: category.serviceFeeRate.bps,
    feeFixed: category.serviceFeeRate.fixed,
    evidenceType: category.evidenceType,
    active: category.active,
    names: category.names ?? null,
    requiredCredential: category.requiredCredential ?? null,
    // 不带字段时不写键（区别于上面的可空列写 NULL）：插入走列默认值
    // 30，saveCategory 覆盖保存保留已有值、不悄悄改回默认（#2544）。
    ...(category.noShowGraceMinutes === undefined
      ? {}
      : { noShowGraceMinutes: category.noShowGraceMinutes }),
    // #2884 与 noShowGrace 相反：false / 不带键都显式写列 false——
    // saveCategory 的 upsert 用 set: values，覆盖保存不带键要回到
    // 「单独设置」，不能保留上一次的 true。
    feeFollowsGlobal: category.feeFollowsGlobal ?? false,
    // #3042 与 feeFollowsGlobal 相反：不带键显式写列默认 global——覆盖
    // 保存不带键要回到「跟随全局」，不能保留上一次的 custom / off。
    // 费率两列只在 custom 下写传入值，其它模式一律归 0；custom 不带
    // 费率对象时按 0 落（与 fake 的归一化一致）。
    paymentFeeMode: category.paymentFeeMode ?? ("global" as const),
    paymentFeeBps:
      category.paymentFeeMode === "custom"
        ? (category.paymentFeeRate?.bps ?? 0)
        : 0,
    paymentFeeFixed:
      category.paymentFeeMode === "custom"
        ? (category.paymentFeeRate?.fixed ?? 0)
        : 0,
  };
}

/**
 * credential_types 行到 CredentialType 的映射（#492）：names 拷贝成新
 * 对象返回（jsonb 读回本来就是新值，再拷一层与 fake 的副本语义对齐，
 * categoryFromRow 直接用 row.names 是因为那里可能为 NULL、键可选）。
 */
function credentialTypeFromRow(row: CredentialTypeRow): CredentialType {
  return {
    id: row.id,
    names: { ...row.names },
    active: row.active,
    sortOrder: row.sortOrder,
  };
}

/** CredentialType 到 credential_types 行的映射（credentialTypeFromRow 的反向）。 */
function credentialTypeValues(type: CredentialType) {
  return {
    id: type.id,
    names: { ...type.names },
    active: type.active,
    sortOrder: type.sortOrder,
  };
}

/** assignments 行到 Assignment 的映射：DisputeStore 的分页查询也用（#3626），只读不改行。 */
export function assignmentFromRow(row: AssignmentRow): Assignment {
  const assignment: Assignment = {
    id: row.id,
    jobId: row.jobId,
    workerId: row.workerId,
    requesterId: row.requesterId,
    status: row.status,
    grabbedAt: row.grabbedAt,
    variations: variationsFromJson(row.variations),
    rejections: rejectionsFromJson(row.rejections),
  };
  // 可空列是 NULL 就不放键，与 fake 的返回形状一致（契约用 toEqual 比较）。
  if (row.checkedInAt !== null) assignment.checkedInAt = row.checkedInAt;
  if (row.beforePhotoRef !== null) assignment.beforePhotoRef = row.beforePhotoRef;
  if (row.beforePhotoRefs !== null) assignment.beforePhotoRefs = row.beforePhotoRefs;
  if (row.beforePhotoCapturedAt !== null) {
    assignment.beforePhotoCapturedAt = row.beforePhotoCapturedAt;
  }
  if (row.evidence !== null) assignment.evidence = evidenceFromJson(row.evidence);
  // 定位四列全非 NULL 才算「已提供」（#165）：判断用 !== null，不能用
  // 真值判断——accuracyM 合法值有 0（米）。
  if (
    row.checkInLat !== null &&
    row.checkInLng !== null &&
    row.checkInAccuracyM !== null &&
    row.checkInLocatedAt !== null
  ) {
    assignment.checkInLocation = {
      lat: row.checkInLat,
      lng: row.checkInLng,
      accuracyM: row.checkInAccuracyM,
      capturedAt: row.checkInLocatedAt,
    };
  }
  if (
    assignment.evidence !== undefined &&
    row.evidenceLat !== null &&
    row.evidenceLng !== null &&
    row.evidenceAccuracyM !== null &&
    row.evidenceLocatedAt !== null
  ) {
    assignment.evidence.location = {
      lat: row.evidenceLat,
      lng: row.evidenceLng,
      accuracyM: row.evidenceAccuracyM,
      capturedAt: row.evidenceLocatedAt,
    };
  }
  // 定位清理保留的距离档（#3325 第 7 项，1/4）：NULL 不放键，
  // 与替身的「无此键」形状一致。
  if (row.checkInDistanceBand !== null) {
    assignment.checkInDistanceBand = row.checkInDistanceBand;
  }
  if (row.evidenceDistanceBand !== null) {
    assignment.evidenceDistanceBand = row.evidenceDistanceBand;
  }
  if (row.disputedAt !== null) assignment.disputedAt = row.disputedAt;
  if (row.reminderSentAt !== null) assignment.reminderSentAt = row.reminderSentAt;
  // 验收提醒轮数（#1533）：旧数据/清零后为 0，不放键（与省略等价）
  if (row.acceptanceReminderAttempts > 0) {
    assignment.acceptanceReminderAttempts = row.acceptanceReminderAttempts;
  }
  if (row.acceptedAt !== null) assignment.acceptedAt = row.acceptedAt;
  // 验收方式与重新放出时刻（#3318）：旧数据 NULL 不放键
  if (row.acceptanceMethod !== null) {
    assignment.acceptanceMethod = row.acceptanceMethod;
  }
  // 验收的操作成员（#3796）：自动验收与旧数据 NULL 不放键。rejections
  // 里的 rejectedBy 走 rejectionsFromJson 的展开，jsonb 没有就不带。
  if (row.acceptedBy !== null) assignment.acceptedBy = row.acceptedBy;
  if (row.reopenedAt !== null) assignment.reopenedAt = row.reopenedAt;
  // Abandonment（#629）的时刻：旧数据 NULL 不放键
  if (row.abandonedAt !== null) assignment.abandonedAt = row.abandonedAt;
  if (row.noShowAt !== null) assignment.noShowAt = row.noShowAt;
  // 自动成交时刻（#1997）：手动 Grab 为 NULL，不放键
  if (row.autoGrabbedAt !== null) assignment.autoGrabbedAt = row.autoGrabbedAt;
  return assignment;
}

/** ratings 行到 Rating 的映射（#480）；列全部非空，没有可省的键。 */
function ratingFromRow(row: RatingRow): Rating {
  return {
    id: row.id,
    assignmentId: row.assignmentId,
    raterSide: row.raterSide,
    raterId: row.raterId,
    rateeId: row.rateeId,
    score: row.score,
    createdAt: row.createdAt,
  };
}

/** tier_rules 行到 TierRule 的映射（#481）；numeric 列已是 number（mode）。 */
function tierRuleFromRow(row: TierRuleRow): TierRule {
  return {
    tier: row.tier,
    minCompletedJobs: row.minCompletedJobs,
    minAverageRating: row.minAverageRating,
    requiresCredential: row.requiresCredential,
    maxConcurrentAssignments: row.maxConcurrentAssignments,
  };
}

/** jsonb 里没有 Date：evidence.submittedAt 读回来是字符串，要转回 Date。 */
function evidenceFromJson(value: CompletionEvidence): CompletionEvidence {
  return {
    ...value,
    submittedAt: new Date(value.submittedAt),
    // photoCapturedAt（#412）同样被序列化成 ISO 字符串数组，按下标
    // 还原成 Date；旧数据没有这个键时也不放键
    ...(value.photoCapturedAt === undefined
      ? {}
      : { photoCapturedAt: value.photoCapturedAt.map((at) => new Date(at)) }),
  };
}

/**
 * 写入 jsonb 前剥掉 evidence.location：定位按 #40 决定 2-A 存独立可
 * 空列（由 #166 落库），塞进 jsonb 的话 capturedAt 还会被序列化成
 * 字符串。
 */
function evidenceToJson(value: CompletionEvidence) {
  const { location: _location, ...rest } = value;
  return rest;
}

/** 同上：rejections 里每条的 rejectedAt 读回来是字符串，要转回 Date。 */
function rejectionsFromJson(value: Rejection[]): Rejection[] {
  return value.map((rejection) => ({
    ...rejection,
    rejectedAt: new Date(rejection.rejectedAt),
    // 打回时快照的那一版提交时刻（#3327）：jsonb 里同样序列化成字符串；
    // 旧数据没有这个键时也不放键
    ...(rejection.evidenceSubmittedAt === undefined
      ? {}
      : { evidenceSubmittedAt: new Date(rejection.evidenceSubmittedAt) }),
  }));
}

/**
 * 同上（#18）：variations jsonb 里 proposedAt / respondedAt / withdrawnAt
 * 读回来是字符串，都要转回 Date；后两个只在已响应 / 已退出时才出现。
 */
function variationsFromJson(value: Variation[]): Variation[] {
  return value.map((variation) => ({
    ...variation,
    proposedAt: new Date(variation.proposedAt),
    ...(variation.respondedAt === undefined
      ? {}
      : { respondedAt: new Date(variation.respondedAt) }),
    ...(variation.withdrawnAt === undefined
      ? {}
      : { withdrawnAt: new Date(variation.withdrawnAt) }),
  }));
}

function ledgerEntryFromRow(row: LedgerRow): LedgerEntry {
  const entry: LedgerEntry = {
    id: row.id,
    at: row.at,
    from: row.fromAccount,
    to: row.toAccount,
    amount: row.amount,
    memo: row.memo,
  };
  if (row.jobId !== null) entry.jobId = row.jobId;
  return entry;
}

function additionalBonusFromRow(row: AdditionalBonusRow): AdditionalBonus {
  return {
    id: row.id,
    workerId: row.workerId,
    amount: row.amount,
    reason: row.reason,
    operatorId: row.operatorId,
    at: row.createdAt,
    // 列可空：旧行和不带键写入的读出 null，属性总在（#1281）。
    idempotencyKey: row.idempotencyKey,
  };
}

function recoveryActionFromRow(row: RecoveryActionRow): RecoveryAction {
  return {
    id: row.id,
    workerId: row.workerId,
    kind: row.kind,
    amount: row.amount,
    reason: row.reason,
    operatorId: row.operatorId,
    at: row.at,
  };
}

function gatewayRefundPartFromRow(
  row: GatewayRefundPartRow,
): GatewayRefundPartRecord {
  return {
    ledgerEntryId: row.ledgerEntryId,
    jobId: row.jobId,
    paymentIntentId: row.paymentIntentId,
    amount: row.amount,
    reference: row.reference,
    createdAt: row.createdAt,
  };
}

/**
 * ledger_entries 的列映射：appendLedgerEntry、transitionAssignmentWithEntry
 * 与本目录下各 Store 适配器的「条件更新 + 记账」事务共用（#423 起导出，
 * 不再在各适配器里各抄一份）。
 */
export function ledgerValues(entry: NewLedgerEntry) {
  return {
    id: crypto.randomUUID(),
    at: entry.at,
    fromAccount: entry.from,
    toAccount: entry.to,
    amount: entry.amount,
    jobId: entry.jobId ?? null,
    memo: entry.memo,
  };
}

/**
 * jobs 表的完整列映射（不含 id）：saveJob / saveJobAwaitingPayment 的
 * insert 共用。不含 hidden_at：这一列只由 hideFailedJob 条件写入，整体
 * 写入碰不到它、保留已存的值（#1409）；submission_token 同理，只由
 * saveJobAwaitingPayment 写（#1432）。
 * 坐标列（#1830）只在发布时写入：更新走 jobUpdateColumns（不含坐标，
 * #1831），所以 insert 与 update 的列映射从这里拆出，两份不会漂移。
 */
function jobColumns(job: NewJob | Job) {
  return {
    requesterId: job.requesterId,
    title: job.title,
    description: job.description,
    price: job.price,
    timeWindowStart: job.timeWindow.start,
    timeWindowEnd: job.timeWindow.end,
    status: job.status,
    publishedAt: job.publishedAt,
    addressStreet: job.addressStreet ?? null,
    addressSuburb: job.addressSuburb ?? null,
    addressCity: job.addressCity ?? null,
    addressPostcode: job.addressPostcode ?? null,
    dropoffStreet: job.dropoffStreet ?? null,
    dropoffSuburb: job.dropoffSuburb ?? null,
    dropoffCity: job.dropoffCity ?? null,
    dropoffPostcode: job.dropoffPostcode ?? null,
    pickupReference: job.pickupReference ?? null,
    // 坐标（#1830）：没给就写 NULL（?? null 的理由见下面 requiredEquipment）。
    addressLat: job.addressLat ?? null,
    addressLng: job.addressLng ?? null,
    dropoffLat: job.dropoffLat ?? null,
    dropoffLng: job.dropoffLng ?? null,
    cargoSize: job.cargoSize ?? null,
    cargoWeightKg: job.cargoWeightKg ?? null,
    categoryId: job.category?.categoryId ?? null,
    categorySnapshot: job.category ?? null,
    publishedBy: job.publishedBy ?? null,
    // ?? null 而不是 undefined：.set 遇到 undefined 会跳过该列，
    // updateJob 去掉字段后旧值会留着（#380）。
    requiredEquipment: job.requiredEquipment ?? null,
    requiredCredentials: job.requiredCredentials ?? null,
    expiryReminderSentAt: job.expiryReminderSentAt ?? null,
    // ?? 0 而不是 undefined：notNull 列，不带键的旧 Job 写 0（#1533）。
    expiryReminderAttempts: job.expiryReminderAttempts ?? 0,
    expiryReminderLastAttemptAt: job.expiryReminderLastAttemptAt ?? null,
    newJobPushedAt: job.newJobPushedAt ?? null,
    // 重新放出两列（#2554）：没给就写 NULL，理由同上面 requiredEquipment。
    reopenedAt: job.reopenedAt ?? null,
    originalTimeWindowEnd: job.originalTimeWindowEnd ?? null,
  };
}

/**
 * updateJob 与 transitionOpenJobWithEntries 的 set 列（#1831）：整体覆盖
 * 但不碰坐标——坐标只在发布时写入一次，90 天定位清理清空后，拿着旧
 * Job 对象写回不能把已清掉的坐标又写回来。从 jobColumns 挑掉坐标列得到，
 * 之后往 jobColumns 加新列会自动进这里，两份不会漂移。
 */
function jobUpdateColumns(job: NewJob | Job) {
  const { addressLat, addressLng, dropoffLat, dropoffLng, ...columns } =
    jobColumns(job);
  return columns;
}

function payoutFromRow(row: PayoutRow): Payout {
  return {
    id: row.id,
    seq: row.seq,
    at: row.at,
    operatorId: row.operatorId,
    lines: row.lines,
  };
}

// 掩码行（#1722）：完整账号不出现在返回值里。掩码列在迁移 0067 起为
// NOT NULL，直接读列。
function payoutLineFromRow(row: PayoutLineRow): PayoutBatchLine {
  return {
    id: row.id,
    payoutId: row.payoutId,
    lineNo: row.lineNo,
    workerId: row.workerId,
    amount: row.amount,
    recovered: row.recovered,
    status: row.status,
    accountName: row.accountName,
    accountNumberMasked: row.accountNumberMasked,
    payableEntryIds: row.payableEntryIds,
  };
}

// 完整账号只给 getPayoutBatch（ADR 0015）：从密文列解出，以该行
// worker_id 作 AAD。解密失败的错误原样抛出（同
// workerBankAccountForPayoutFromRow）——加密模块的固定文案不带账号，
// 包装时也别把 userId 或账号拼进去。
function payoutExportLineFromRow(row: PayoutLineRow): PayoutBatchLineForExport {
  return {
    ...payoutLineFromRow(row),
    accountNumber: decryptBankAccountNumber(
      row.workerId,
      row.accountNumberCiphertext,
    ),
  };
}

// Worker 读法（#1704）：完整账号不进返回值，掩码直接读掩码列。
function workerPayoutLineFromRow(
  row: PayoutLineRow,
  payoutAt: Date,
  payoutSeq: number,
): WorkerPayoutLine {
  return {
    id: row.id,
    payoutId: row.payoutId,
    lineNo: row.lineNo,
    workerId: row.workerId,
    amount: row.amount,
    recovered: row.recovered,
    status: row.status,
    accountNumberMasked: row.accountNumberMasked,
    payableEntryIds: row.payableEntryIds,
    payoutAt,
    payoutSeq,
  };
}

function payoutLineResultFromRow(row: PayoutLineResultRow): PayoutLineResult {
  const result: PayoutLineResult = {
    id: row.id,
    payoutLineId: row.payoutLineId,
    outcome: row.outcome,
    operatorId: row.operatorId,
    at: row.at,
  };
  // 列可空：null 时省略属性，与 fake 的不带键记录一致（写法同
  // ledgerEntryFromRow）。
  if (row.bankReference !== null) result.bankReference = row.bankReference;
  if (row.reason !== null) result.reason = row.reason;
  return result;
}

function userFromRow(row: UserRow): User {
  const user: User = {
    id: row.id,
    phone: row.phone,
    role: row.role,
    sessionVersion: row.sessionVersion,
    createdAt: row.createdAt,
  };
  // 可空列是 NULL 就不放键，与 fake 的返回形状一致（契约用 toEqual 比较）。
  // 旧值 zh-TW（#584 去掉繁体）：0032 之后、删 zh-TW 之前 POST /lang 仍可
  // 写入，库里会有新的存量行。读出时统一按 zh-CN，短信、聊天这些不经
  // getLang 的入口才不会拿到字典里已没有的语言（#679 审查）。
  if (row.lang !== null) {
    user.lang = (row.lang as string) === "zh-TW" ? "zh-CN" : row.lang;
  }
  // 可空列是 NULL 就不放键，与 fake 的返回形状一致（契约用 toEqual 比较）。
  if (row.displayName !== null) {
    user.displayName = row.displayName;
  }
  // fail-closed（#216）：$type 只是类型断言，库里可能存着白名单外的
  // 脏值（约束缺失期间写入的存量行）；只认白名单内的值，其余不放键、
  // 不抛错——抛错会让这个用户的每个页面都 500，不放键按普通运营对待。
  if (isOperatorPermission(row.operatorPermission)) {
    user.operatorPermission = row.operatorPermission;
  }
  return user;
}

function otpChallengeFromRow(row: OtpChallengeRow): OtpChallenge {
  return {
    phone: row.phone,
    codeHash: row.codeHash,
    expiresAt: row.expiresAt,
    attempts: row.attempts,
    lastSentAt: row.lastSentAt,
  };
}

/** worker_profiles 行到 WorkerProfile：jsonb 数组复制成新数组返回。 */
function workerProfileFromRow(row: WorkerProfileRow): WorkerProfile {
  const profile: WorkerProfile = {
    userId: row.userId,
    homeSuburb: row.homeSuburb,
    homeCity: row.homeCity,
    radiusKm: row.radiusKm,
    categoryIds: [...row.categoryIds],
    equipment: [...row.equipment],
  };
  // 可空列是 NULL 就不放键，与 fake 的返回形状一致（契约用 toEqual 比较）。
  if (row.quietStart !== null) profile.quietStart = row.quietStart;
  if (row.quietEnd !== null) profile.quietEnd = row.quietEnd;
  if (row.dailySmsLimit !== null) profile.dailySmsLimit = row.dailySmsLimit;
  // 会说的语言（#2813）是 NOT NULL 列：空数组与缺键等价，空数组不放键。
  if (row.spokenLanguages.length > 0) {
    profile.spokenLanguages = [...row.spokenLanguages];
  }
  return profile;
}

/** WorkerProfile 到 worker_profiles 行（workerProfileFromRow 的反向）。 */
function workerProfileValues(profile: WorkerProfile) {
  return {
    userId: profile.userId,
    homeSuburb: profile.homeSuburb,
    homeCity: profile.homeCity,
    radiusKm: profile.radiusKm,
    categoryIds: profile.categoryIds,
    equipment: profile.equipment,
    // ?? []：saveWorkerProfile 是整行覆盖，缺键和空数组都写空数组。
    spokenLanguages: profile.spokenLanguages ?? [],
    // 一律 ?? null：saveWorkerProfile 是整行覆盖，缺键要能清掉旧值。
    quietStart: profile.quietStart ?? null,
    quietEnd: profile.quietEnd ?? null,
    dailySmsLimit: profile.dailySmsLimit ?? null,
    updatedAt: new Date(),
  };
}

/**
 * 普通读取（get / list / save 的 returning）只取这几列（#1463）：掩码列，
 * 不带密文列（明文列已在 0063 删除）；get / list 仍各是一次查询。
 */
const workerBankAccountMaskedColumns = {
  userId: schema.workerBankAccounts.userId,
  accountName: schema.workerBankAccounts.accountName,
  accountNumberMasked: schema.workerBankAccounts.accountNumberMasked,
  updatedAt: schema.workerBankAccounts.updatedAt,
};

/**
 * worker_bank_accounts 行到 WorkerBankAccount（#1305）：Date 复制返回。
 * 只带掩码（#1463）；密文列不进普通读取，完整账号只经 ForPayout 的行
 * 映射解出。
 */
function workerBankAccountFromRow(
  row: WorkerBankAccountMaskedRow,
): WorkerBankAccount {
  return {
    userId: row.userId,
    accountName: row.accountName,
    accountNumberMasked: row.accountNumberMasked,
    updatedAt: new Date(row.updatedAt),
  };
}

/**
 * worker_bank_accounts 行到 WorkerBankAccountForPayout（#1461）：解出完整
 * 账号（以 userId 作 AAD）。解密失败的错误原样抛出——加密模块的固定文案
 * 不带账号，包装时也别把 userId 或账号拼进去。
 */
function workerBankAccountForPayoutFromRow(
  row: WorkerBankAccountRow,
): WorkerBankAccountForPayout {
  return {
    userId: row.userId,
    accountName: row.accountName,
    accountNumber: decryptBankAccountNumber(
      row.userId,
      row.accountNumberCiphertext,
    ),
    updatedAt: new Date(row.updatedAt),
  };
}

/**
 * auto_grab_rules 行到 AutoGrabRule（#1905）：两个 jsonb 数组复制成新
 * 数组返回；maxDistanceKm 为 NULL 时不放键（同 workerProfileFromRow 的
 * 可空列约定，契约用 toEqual 比对）。
 */
function autoGrabRuleFromRow(row: AutoGrabRuleRow): AutoGrabRule {
  const rule: AutoGrabRule = {
    workerId: row.userId,
    categoryIds: [...row.categoryIds],
    areaMode: row.areaMode,
    minPriceCents: row.minPriceCents,
    days: [...row.days],
    startTime: row.startTime,
    endTime: row.endTime,
    dailyCap: row.dailyCap,
    minIntervalMinutes: row.minIntervalMinutes,
    enabled: row.enabled,
    // 列 NOT NULL DEFAULT 'custom'：读回总是带值（存量行是 custom）。
    slotMode: row.slotMode,
  };
  if (row.maxDistanceKm !== null) rule.maxDistanceKm = row.maxDistanceKm;
  return rule;
}

type WorkerAvailabilityRow = typeof schema.workerAvailability.$inferSelect;

/**
 * worker_availability 行到 WorkerAvailability（#3110）：两个 jsonb 数组
 * 深复制成新数组返回（weekly 每项也是新对象），契约用 toEqual 比对。
 */
function workerAvailabilityFromRow(
  row: WorkerAvailabilityRow,
): WorkerAvailability {
  return {
    workerId: row.userId,
    weekly: row.weekly.map((slot) => ({ ...slot })),
    unavailableDates: [...row.unavailableDates],
  };
}

/** worker_credentials 行到 WorkerCredential：可空字段 undefined 化。 */
function workerCredentialFromRow(row: WorkerCredentialRow): WorkerCredential {
  const credential: WorkerCredential = {
    id: row.id,
    workerId: row.workerId,
    typeId: row.typeId,
    licenceNumber: row.licenceNumber,
    photoRef: row.photoRef,
    status: row.status,
    submittedAt: row.submittedAt,
  };
  if (row.expiresAt !== null) credential.expiresAt = row.expiresAt;
  if (row.rejectReason !== null) credential.rejectReason = row.rejectReason;
  if (row.reviewedBy !== null) credential.reviewedBy = row.reviewedBy;
  if (row.reviewedAt !== null) credential.reviewedAt = row.reviewedAt;
  return credential;
}

/**
 * Tier 输入的四条查询结果在内存里按 userId 合并（#1611；#3864 起整表读
 * 与按 Worker 窄读共用）：分组查不到的人（没有 accepted Assignment、没有
 * 评分、没有 Credential）按零统计、空数组，口径同 workerTierStats /
 * listWorkerCredentials。返回顺序跟 profileUserIds，同一人的 Credential
 * 跟 credentialRows 的顺序（调用方 ORDER BY seq）。
 */
function mergeWorkerTierInputs(
  profileUserIds: readonly string[],
  completedRows: ReadonlyArray<{ workerId: string; completed: string }>,
  ratingRows: ReadonlyArray<{
    rateeId: string;
    average: string | null;
    count: string;
  }>,
  credentialRows: readonly WorkerCredentialRow[],
): WorkerTierInput[] {
  const completedByUser = new Map(
    completedRows.map((row) => [row.workerId, row.completed]),
  );
  const ratingByUser = new Map(ratingRows.map((row) => [row.rateeId, row]));
  const credentialsByUser = new Map<string, WorkerCredential[]>();
  for (const row of credentialRows) {
    const list = credentialsByUser.get(row.workerId);
    if (list === undefined) {
      credentialsByUser.set(row.workerId, [workerCredentialFromRow(row)]);
    } else {
      list.push(workerCredentialFromRow(row));
    }
  }
  return profileUserIds.map((userId) => {
    const rating = ratingByUser.get(userId);
    return {
      userId,
      stats: {
        // count / avg 返回 bigint / numeric 字符串，转 number（同 workerTierStats）。
        completedJobs: Number(completedByUser.get(userId) ?? 0),
        averageRating:
          rating === undefined || rating.average === null
            ? null
            : Number(rating.average),
        ratingCount: Number(rating === undefined ? 0 : rating.count),
      },
      credentials: credentialsByUser.get(userId) ?? [],
    };
  });
}

function organizationFromRow(row: OrganizationRow): Organization {
  const organization: Organization = {
    id: row.id,
    name: row.name,
    nzbn: row.nzbn,
    createdAt: row.createdAt,
  };
  // gstNumber 可空：NULL 不放键，与 fake 的返回形状一致（契约用 toEqual 比较）。
  if (row.gstNumber !== null) organization.gstNumber = row.gstNumber;
  // Stripe 的两列（#1120，ADR 0010）：两列都非 NULL 才放 paymentMethod 键
  // （付款方式必须挂在 Customer 上，单有 Customer 时读不出付款方式）。
  if (row.stripeCustomerId !== null && row.stripePaymentMethodId !== null) {
    organization.paymentMethod = {
      customerId: row.stripeCustomerId,
      paymentMethodId: row.stripePaymentMethodId,
    };
  }
  return organization;
}

function organizationMemberFromRow(
  row: OrganizationMemberRow,
): OrganizationMember {
  const member: OrganizationMember = {
    orgId: row.orgId,
    userId: row.userId,
    role: row.role,
  };
  // paymentLimitCents 可空：NULL 不放键（ADR 0010：NULL=未授权），与
  // fake 的返回形状一致（契约用 toEqual 比较，照 gstNumber 的写法）。
  if (row.paymentLimitCents !== null) {
    member.paymentLimitCents = row.paymentLimitCents;
  }
  return member;
}

/** open_phase_config 行到 OpenPhaseConfig 的映射（#735）。 */
function openPhaseConfigFromRow(row: OpenPhaseConfigRow): OpenPhaseConfig {
  return {
    favoriteMinutes: row.favoriteMinutes,
    priorityMinutes: row.priorityMinutes,
  };
}

/** auto_grab_config 行到 AutoGrabConfig 的映射（#1894）。 */
function autoGrabConfigFromRow(row: AutoGrabConfigRow): AutoGrabConfig {
  return {
    manualGrabMinutes: row.manualGrabMinutes,
    dailyCap: row.dailyCap,
    minIntervalMinutes: row.minIntervalMinutes,
    minReliability: row.minReliability,
  };
}

/** fee_rate_schedules 行到 FeeRateSchedule 的映射（#2883）。 */
function feeRateScheduleFromRow(row: FeeRateScheduleRow): FeeRateSchedule {
  const schedule: FeeRateSchedule = {
    id: row.id,
    effectiveFrom: row.effectiveFrom,
    rates: {
      serviceFee: { bps: row.serviceFeeBps, fixed: row.serviceFeeFixed },
      paymentFee: { bps: row.paymentFeeBps, fixed: row.paymentFeeFixed },
    },
    createdAt: row.createdAt,
  };
  // created_by 可空：NULL 是迁移写入的初始行（表示「系统」），不放键
  // （契约用 toEqual 比较，与 fake 的返回形状一致）。
  if (row.createdBy !== null) {
    schedule.createdBy = row.createdBy;
  }
  return schedule;
}

/** category_fee_changes 行到 CategoryFeeChange 的映射（#3053）。 */
function categoryFeeChangeFromRow(
  row: CategoryFeeChangeRow,
): CategoryFeeChange {
  // jsonb 直接返回读出的对象：键顺序可能变，比较方用 toEqual。
  return {
    seq: row.seq,
    categoryId: row.categoryId,
    field: row.field,
    oldValue: row.oldValue,
    newValue: row.newValue,
    operatorId: row.operatorId,
    at: row.at,
  };
}

/** job_open_phases 行到 JobOpenPhase 的映射（#735）。 */
function jobOpenPhaseFromRow(row: JobOpenPhaseRow): JobOpenPhase {
  const phase: JobOpenPhase = {
    favoriteUntil: row.favoriteUntil,
    priorityUntil: row.priorityUntil,
  };
  // starts_at 为 NULL（旧行、没写它的调用方）时不放这个键：现有 toEqual
  // 断言不因多出 startsAt: undefined 而失败（键值为 undefined 的键仍算存在）。
  if (row.startsAt !== null) phase.startsAt = row.startsAt;
  // pushed_at 同理（#3151）：NULL（额度截断没推完）时不放键。
  if (row.favoritePushedAt !== null) phase.favoritePushedAt = row.favoritePushedAt;
  if (row.priorityPushedAt !== null) phase.priorityPushedAt = row.priorityPushedAt;
  return phase;
}

/**
 * 开放阶段边界值的相等条件（#3690）：两边都按毫秒截断后再比。边界可能
 * 直接来自 SQL now()（微秒精度，管不住插库来源与存量行），JS Date 只有
 * 毫秒、驱动读回时已把微秒截断，直接等值比较永远对不上。传参用 ISO
 * 字符串加 ::timestamptz，避免 node-pg 按本地时区序列化 Date。
 */
function boundaryEquals(column: AnyPgColumn, value: Date): SQL {
  return sql`date_trunc('milliseconds', ${column}) = ${value.toISOString()}::timestamptz`;
}

/** requester_worker_marks 行到 RequesterMark 的映射（#735）。 */
function requesterMarkFromRow(row: RequesterMarkRow): RequesterMark {
  return {
    ownerId: row.ownerId,
    workerId: row.workerId,
    kind: row.kind,
    createdAt: row.createdAt,
    markedBy: row.markedBy,
  };
}

/**
 * 判断是否为指定约束上、指定错误码的 pg 约束冲突
 * （23505 唯一约束 / 23503 外键）。Drizzle 会把 pg 错误包进
 * DrizzleQueryError，原始错误挂在 cause 上，两层都要看。
 */
function isPgViolationOn(
  error: unknown,
  code: string,
  constraint: string,
): boolean {
  let candidate: unknown = error;
  for (let depth = 0; depth < 2 && typeof candidate === "object" && candidate !== null; depth++) {
    const { code: pgCode, constraint: violated, cause } = candidate as {
      code?: unknown;
      constraint?: unknown;
      cause?: unknown;
    };
    if (pgCode === code && violated === constraint) {
      return true;
    }
    candidate = cause;
  }
  return false;
}

export function isUniqueViolationOn(error: unknown, constraint: string): boolean {
  return isPgViolationOn(error, "23505", constraint);
}

/**
 * Grab 高并发的「数据库繁忙」错误（#3751）：锁等待超时（lock_timeout，
 * 55P03）、语句超时（statement_timeout，57014）、序列化失败（40001，
 * 条件 UPDATE 撞上并发写）与死锁（40P01）都算忙，action 据此返回 503
 * 重试提示而不是 500。pg-pool 取连接超时（池耗尽）不给 code，只给
 * 消息「timeout exceeded when trying to connect」——pg 对这一种失败
 * 没有错误码可认，这里是全仓唯一允许按消息匹配的地方。
 * 与 isPgViolationOn 同口径：Drizzle 会把 pg 错误包进 DrizzleQueryError，
 * 原始错误挂在 cause 上，两层都要看。
 */
export function isDbBusyError(error: unknown): boolean {
  let candidate: unknown = error;
  for (
    let depth = 0;
    depth < 2 && typeof candidate === "object" && candidate !== null;
    depth++
  ) {
    const { code: pgCode, message, cause } = candidate as {
      code?: unknown;
      message?: unknown;
      cause?: unknown;
    };
    if (
      pgCode === "55P03" ||
      pgCode === "57014" ||
      pgCode === "40001" ||
      pgCode === "40P01"
    ) {
      return true;
    }
    if (
      pgCode === undefined &&
      typeof message === "string" &&
      message.includes("timeout exceeded when trying to connect")
    ) {
      return true;
    }
    candidate = cause;
  }
  return false;
}

function isForeignKeyViolationOn(error: unknown, constraint: string): boolean {
  return isPgViolationOn(error, "23503", constraint);
}

/**
 * 不带查询参数的数据库写入错误（#1307）：只留 SQLSTATE（code）与约束名
 * （constraint），由 redactedDbError 构造。
 */
class RedactedDbError extends Error {
  readonly code: string | undefined;
  readonly constraint: string | undefined;

  constructor(
    operation: string,
    code: string | undefined,
    constraint: string | undefined,
  ) {
    super(
      `${operation} 写入失败（SQLSTATE ${code ?? "未知"}` +
        `${constraint === undefined ? "" : ` constraint=${constraint}`}）`,
    );
    this.name = "RedactedDbError";
    this.code = code;
    this.constraint = constraint;
  }
}

/**
 * 把写库错误换成 RedactedDbError（#1307）：DrizzleQueryError 的 message
 * 与 stack 带查询参数（个人信息），只取 SQLSTATE 与约束名（同
 * formatErrorForLog 的 formatCause：只输出库结构标识符）。code /
 * constraint 在 DrizzleQueryError 本身或 cause 上，两层都看（同
 * isPgViolationOn）；原错误不挂 cause，免得被整只打进日志。
 */
export function redactedDbError(operation: string, error: unknown): RedactedDbError {
  let candidate: unknown = error;
  for (
    let depth = 0;
    depth < 2 && typeof candidate === "object" && candidate !== null;
    depth++
  ) {
    const { code, constraint, cause } = candidate as {
      code?: unknown;
      constraint?: unknown;
      cause?: unknown;
    };
    if (typeof code === "string") {
      return new RedactedDbError(
        operation,
        code,
        typeof constraint === "string" ? constraint : undefined,
      );
    }
    candidate = cause;
  }
  return new RedactedDbError(operation, undefined, undefined);
}

/**
 * transitionAssignmentAndJobWithEntries 的内部哨兵（#629）：Job 已被
 * 条件更新而 Assignment 条件不符（含已放弃，#631 拆 4/4）时，靠抛它
 * 让事务回滚（事务回调里直接 return undefined 不会回滚已改的 Job），
 * 在 db.transaction 外接住并转回 undefined。不导出：调用方只会看到
 * undefined 或真正的意外错误。
 */
class AssignmentConditionFailedError extends Error {
  constructor() {
    super("transitionAssignmentAndJobWithEntries: assignment precondition failed");
  }
}

export class PostgresRepository implements Repository {
  /** 没有环境事务时的执行器；有环境事务时经下面的 getter 转入 tx。 */
  private readonly baseDb: Db;
  private readonly pool: Pool;
  /** 进程内每 key 一条 promise 链（同 fake 写法），先串行再去抢数据库锁。 */
  private readonly exclusiveTurns = new Map<
    "payout" | "advance",
    Promise<unknown>
  >();

  constructor(pool: Pool) {
    this.pool = pool;
    this.baseDb = drizzle(pool, { schema });
  }

  /**
   * 业务写统一走这个 getter：runAudited（#3173）把事务执行器放进
   * AsyncLocalStorage，环境事务里所有 this.db 的写（含 this.db.transaction
   * 的原子段）都落在外层 tx 上（savepoint），与审计行同事务提交 / 回滚
   * （ADR 0027「存储」）。不在环境事务里时就是 baseDb，行为不变。
   *
   * 两个已知局限（本票不修，写在这里由各领域票自查）：
   * - 环境事务里不经 savepoint 的语句一旦失败，tx 进入 aborted
   *   （25P02），之后的写全部报错、整体回滚——「捕获唯一 / 外键冲突转
   *   领域错误再继续写同事务」的路径在环境事务里不能用；
   * - 环境事务全程占一条连接，fn 里绕过 getter 直接用 pool 的代码
   *   （本文件只剩 withExclusiveLock 与 notify 的兜底路径）走另一条
   *   连接，可能被外层持有的行锁挡住或借空连接池。
   */
  private get db(): Db {
    return currentAmbientTx() ?? this.baseDb;
  }

  async saveJob(job: NewJob): Promise<Job> {
    // categoryId 不存在时外键 jobs_category_id_categories_id_fk 拦下，
    // 转成与内存版同一个领域错误（#266），其余错误原样重抛。
    try {
      const rows = await this.db
        .insert(schema.jobs)
        .values({ id: crypto.randomUUID(), ...jobColumns(job) })
        .returning();
      return jobFromRow(rows[0]);
    } catch (error) {
      if (
        job.category !== undefined &&
        isForeignKeyViolationOn(error, "jobs_category_id_categories_id_fk")
      ) {
        throw new CategoryNotFoundError(job.category.categoryId);
      }
      throw error;
    }
  }

  async getJob(id: string): Promise<Job | undefined> {
    // 路由 id 直接进来（#325）：非法形状（含 NUL 会让 PG 抛 invalid byte
    // sequence 的 500）按「不存在」处理，不碰数据库。
    if (!isPlausibleId(id)) return undefined;
    const rows = await this.db
      .select()
      .from(schema.jobs)
      .where(eq(schema.jobs.id, id));
    return rows.length === 0 ? undefined : jobFromRow(rows[0]);
  }

  async findJobBySubmissionToken(token: string): Promise<Job | undefined> {
    // #1433 接线后表单带来的令牌直接进仓库：非法形状（含 NUL 的串会让
    // PG 抛 invalid byte sequence 的 500，#325 的同一口径）按「不存在」
    // 处理，不碰数据库。唯一索引保证至多一行，令牌不存在也返回 undefined。
    if (!isPlausibleId(token)) return undefined;
    const rows = await this.db
      .select()
      .from(schema.jobs)
      .where(eq(schema.jobs.submissionToken, token));
    return rows.length === 0 ? undefined : jobFromRow(rows[0]);
  }

  async getJobTitles(ids: readonly string[]): Promise<Map<string, string>> {
    // 非法 id 的整理见 plausibleIds；单条 SELECT，一次调用最多一条 SQL。
    const plausible = plausibleIds(ids);
    if (plausible.length === 0) {
      return new Map();
    }
    // 只取 id 与 title 两列（#1052）：地址等 restricted 字段不读进内存，
    // 也不按 requesterId 过滤（Organization 的 Job requesterId 是 orgId，
    // ADR 0007）。
    const rows = await this.db
      .select({ id: schema.jobs.id, title: schema.jobs.title })
      .from(schema.jobs)
      .where(inArray(schema.jobs.id, plausible));
    return new Map(rows.map((row) => [row.id, row.title]));
  }

  async getJobSuburbs(ids: readonly string[]): Promise<Map<string, string>> {
    // 非法 id 的整理见 plausibleIds；单条 SELECT，一次调用最多一条 SQL。
    const plausible = plausibleIds(ids);
    if (plausible.length === 0) {
      return new Map();
    }
    // 只取 id 与 suburb 两列（#3314）：城区是 Worker 浏览开放 Job 时可见
    // 的字段（ADR 0019），street / postcode 等 restricted 字段不读进内存，
    // 也不按 requesterId 过滤（Organization 的 Job requesterId 是 orgId，
    // ADR 0007）。suburb 为空（NULL / 空串，未填地址）的不进结果，
    // 调用方回落不带城区的文案。
    const rows = await this.db
      .select({ id: schema.jobs.id, suburb: schema.jobs.addressSuburb })
      .from(schema.jobs)
      .where(inArray(schema.jobs.id, plausible));
    const suburbs = new Map<string, string>();
    for (const row of rows) {
      if (row.suburb !== null && row.suburb !== "") {
        suburbs.set(row.id, row.suburb);
      }
    }
    return suburbs;
  }

  async listJobs(): Promise<Job[]> {
    // seq 是插入序号（bigserial），对齐 fake 的「保存顺序即列表顺序」。
    const rows = await this.db.select().from(schema.jobs).orderBy(schema.jobs.seq);
    return rows.map(jobFromRow);
  }

  async listRequesterJobsPage(opts: {
    requesterIds: readonly string[];
    limit: number;
    offset: number;
  }): Promise<{ jobs: Job[]; total: number }> {
    assertRequesterJobsPageQuery(opts);
    // 去重后再进 SQL（#3623）：结果按行去重不受影响，少传几个参数。
    const requesterIds = [...new Set(opts.requesterIds)];
    // 排除口径同 hiddenFromRequesterList（app/requester/list-visibility.ts）：
    // status = paymentFailed 且已隐藏的单不进列表，total 同样不计。写成
    // not (A and B)：与该判断一一对应，不用在 ne / isNull 之间换算。
    const where = and(
      inArray(schema.jobs.requesterId, requesterIds),
      sql`not (${schema.jobs.status} = 'paymentFailed' and ${schema.jobs.hiddenAt} is not null)`,
    );
    // 排序与切页都在数据库里做（#3623），共两条查询，次数不随数据量
    // 增长（#1101）：count、本页。
    const counted = await this.db
      .select({ total: sql<string>`count(*)` })
      .from(schema.jobs)
      .where(where);
    const rows = await this.db
      .select()
      .from(schema.jobs)
      .where(where)
      // 发布时间倒序、id 升序（同秒稳定），对齐 fake 的排序；
      // published_at 的 NULLS FIRST 与 jobs_requester_published_at_id_idx
      // 一致。
      .orderBy(desc(schema.jobs.publishedAt), asc(schema.jobs.id))
      .limit(opts.limit)
      .offset(opts.offset);
    return { jobs: rows.map(jobFromRow), total: Number(counted[0]?.total ?? 0) };
  }

  async listOpenJobs(): Promise<Job[]> {
    // where 先滤掉非 open 再按 seq 排（#2472）：结果与 listJobs 按 open
    // 过滤后一致，但全表数据量大时不再把非 open 的行读进内存。
    const rows = await this.db
      .select()
      .from(schema.jobs)
      .where(eq(schema.jobs.status, "open"))
      .orderBy(schema.jobs.seq);
    return rows.map(jobFromRow);
  }

  async listOpenJobsStartingBy(until: Date): Promise<Job[]> {
    // 到期规则取超集（#3617）：start ≤ until 用 lte，过期时刻（reopened
    // 的单取 end）在规则端用 JS 判定，不写进 SQL。走
    // jobs_open_time_window_start_idx 部分索引。
    const rows = await this.db
      .select()
      .from(schema.jobs)
      .where(
        and(
          eq(schema.jobs.status, "open"),
          lte(schema.jobs.timeWindowStart, until),
        ),
      )
      .orderBy(schema.jobs.seq);
    return rows.map(jobFromRow);
  }

  async listJobsByStatus(status: JobStatus): Promise<Job[]> {
    // 支付对账按状态取单（#3617）：pendingPayment 有
    // jobs_pending_payment_seq_idx 部分索引，其余状态退回全表条件扫。
    const rows = await this.db
      .select()
      .from(schema.jobs)
      .where(eq(schema.jobs.status, status))
      .orderBy(schema.jobs.seq);
    return rows.map(jobFromRow);
  }

  async listOpenJobsNotPushed(): Promise<Job[]> {
    // 新单推送只取待推送的单（#3617）：走 jobs_open_unpushed_seq_idx
    // 部分索引。isNull 对应「没推送过」（列 NULL，#825）。
    const rows = await this.db
      .select()
      .from(schema.jobs)
      .where(
        and(
          eq(schema.jobs.status, "open"),
          isNull(schema.jobs.newJobPushedAt),
        ),
      )
      .orderBy(schema.jobs.seq);
    return rows.map(jobFromRow);
  }

  async getJobsByIds(ids: readonly string[]): Promise<Job[]> {
    // 空数组不发查询（#3617）：空列表本可以用 = ANY(空数组) 查，但发一次
    // 查询毫无意义。按 seq 排，重复的 id 只出一行（= ANY 同一个值只匹配
    // 一次）。
    if (ids.length === 0) {
      return [];
    }
    const rows = await this.db
      .select()
      .from(schema.jobs)
      .where(inTextArray(schema.jobs.id, ids))
      .orderBy(schema.jobs.seq);
    return rows.map(jobFromRow);
  }

  async browseOpenJobs<R>(
    categoryIds: readonly string[],
    now: Date,
    pick: (input: {
      candidates: OpenJobCandidate[];
      activePhases: ReadonlyMap<string, JobOpenPhase>;
    }) => { pageIds: readonly string[]; result: R },
  ): Promise<{ result: R; pageJobs: Job[] }> {
    // categoryIds 为空时一张候选都不会有：不查库，同步走 pick（#3360）。
    if (categoryIds.length === 0) {
      const { result } = pick({ candidates: [], activePhases: new Map() });
      return { result, pageJobs: [] };
    }
    // 只读快照事务（#3299 / #3360）：候选、仍生效阶段、本页完整行三次
    // 读全在同一个 REPEATABLE READ 快照里——候选与本页完整行一定对得上，
    // 不丢单，也不需要补取。事务占着一条连接直到 pick 结束，pick 必须
    // 是同步纯计算（见 ports/job.ts）。
    //
    // 刻意走 baseDb（#3365，#3551 review）：this.db 在环境事务里会换成
    // 外层 tx，这里的 transaction 退化成 savepoint——REPEATABLE READ 和
    // READ ONLY 都不会生效，快照语义就没了。抢单列表是读路径，正常不
    // 在 runAudited 里调，但端口自己保证独立：无论从哪条路进来，这里
    // 永远开一个新的顶层只读事务（行为有 postgres-repository.test.ts
    // 的「环境事务里的未提交行不可见」用例锁住）。
    return this.baseDb.transaction(
      async (tx) => {
        // 窄列候选（#3360）：只取可见性 / Credential / Block / 排序 /
        // 距离 / 有空过滤要读的列。工种走 category_snapshot->>'categoryId'，
        // 与 jobFromRow 里 category 的来源一致；where 先滤掉非 open 再按
        // seq 排（口径同 listOpenJobs）。
        const rows = await tx
          .select({
            id: schema.jobs.id,
            requesterId: schema.jobs.requesterId,
            start: schema.jobs.timeWindowStart,
            end: schema.jobs.timeWindowEnd,
            addressSuburb: schema.jobs.addressSuburb,
            addressCity: schema.jobs.addressCity,
            dropoffSuburb: schema.jobs.dropoffSuburb,
            dropoffCity: schema.jobs.dropoffCity,
            categoryId:
              sql<string | null>`${schema.jobs.categorySnapshot}->>'categoryId'`,
            requiredEquipment: schema.jobs.requiredEquipment,
            requiredCredentials: schema.jobs.requiredCredentials,
          })
          .from(schema.jobs)
          .where(
            and(
              eq(schema.jobs.status, "open"),
              inArray(
                sql`${schema.jobs.categorySnapshot}->>'categoryId'`,
                [...categoryIds],
              ),
            ),
          )
          .orderBy(schema.jobs.seq);
        // 仍生效的开放阶段：与 listActiveOpenJobPhases 共用同一条查询
        //（#3485），只是走事务连接、落在同一快照里。
        const activePhases = await this.activeOpenJobPhasesOn(tx as Db, now);
        const { pageIds, result } = pick({
          candidates: rows.map(candidateFromRow),
          activePhases,
        });
        // 同一快照里取完整行：pick 之后别的连接改了状态也读的是快照
        // 版本；快照里没有的 id（不会发生）照旧跳过。
        const full =
          pageIds.length === 0
            ? []
            : await tx
                .select()
                .from(schema.jobs)
                .where(inArray(schema.jobs.id, [...pageIds]));
        const byId = new Map(full.map((row) => [row.id, jobFromRow(row)]));
        return { result, pageJobs: pageIds.flatMap((id) => byId.get(id) ?? []) };
      },
      { isolationLevel: "repeatable read", accessMode: "read only" },
    );
  }

  async getLatestPublishedJobForRequester(
    requesterId: string,
  ): Promise<Job | undefined> {
    // requesterId 路由直接进来（#325 同一口径）：非法形状按「不存在」
    // 处理，不碰数据库。
    if (!isPlausibleId(requesterId)) return undefined;
    // 只按 requesterId 匹配（Organization 名义发布的 Job requesterId 是
    // orgId，ADR 0007，本就不进结果）；排除支付前后的两个状态，「已发布」
    // 的口径见 ports/job.ts。published_at 降序、同值按 id 升序稳定排序，
    // limit 1 一次查出，不把全表读进内存（#2830）。
    const rows = await this.db
      .select()
      .from(schema.jobs)
      .where(
        and(
          eq(schema.jobs.requesterId, requesterId),
          notInArray(schema.jobs.status, ["pendingPayment", "paymentFailed"]),
        ),
      )
      .orderBy(desc(schema.jobs.publishedAt), schema.jobs.id)
      .limit(1);
    return rows.length === 0 ? undefined : jobFromRow(rows[0]);
  }

  async listCategories(): Promise<Category[]> {
    // sortOrder 为主，同序按 id 升序兜底（对齐 fake 的第二排序键，#266）。
    const rows = await this.db
      .select()
      .from(schema.categories)
      .orderBy(schema.categories.sortOrder, schema.categories.id);
    return rows.map(categoryFromRow);
  }

  async getCategory(id: string): Promise<Category | undefined> {
    // 同 getJob（#325）：kebab 形式的 category id 过不了形状检查就是不存在。
    if (!isPlausibleId(id)) return undefined;
    const rows = await this.db
      .select()
      .from(schema.categories)
      .where(eq(schema.categories.id, id));
    return rows.length === 0 ? undefined : categoryFromRow(rows[0]);
  }

  async saveCategory(category: Category): Promise<Category> {
    // 按 id upsert（同 saveOtpChallenge 的写法）：新增或整体覆盖。
    const values = categoryValues(category);
    const rows = await this.db
      .insert(schema.categories)
      .values(values)
      .onConflictDoUpdate({ target: schema.categories.id, set: values })
      .returning();
    return categoryFromRow(rows[0]);
  }

  async saveCategoryWithFeeChanges(
    category: Category,
    changes: CategoryFeeChangeInput[],
  ): Promise<Category> {
    // changes 为空等同 saveCategory：不进事务、不写行。
    if (changes.length === 0) {
      return this.saveCategory(category);
    }
    // 保存 Category 与插入变更行同一事务（#3053）：一半成功一半失败会
    // 留下「改了费率却没记变更」或相反的行；只追加触发器在事务里同样
    // 生效，任何一行被拒整个回滚。
    return this.db.transaction(async (tx) => {
      const values = categoryValues(category);
      const rows = await tx
        .insert(schema.categories)
        .values(values)
        .onConflictDoUpdate({ target: schema.categories.id, set: values })
        .returning();
      await tx.insert(schema.categoryFeeChanges).values(
        changes.map((change) => ({
          categoryId: change.categoryId,
          field: change.field,
          oldValue: change.oldValue,
          newValue: change.newValue,
          operatorId: change.operatorId,
        })),
      );
      return categoryFromRow(rows[0]);
    });
  }

  async listCategoryFeeChanges(
    categoryId: string,
  ): Promise<CategoryFeeChange[]> {
    const rows = await this.db
      .select()
      .from(schema.categoryFeeChanges)
      .where(eq(schema.categoryFeeChanges.categoryId, categoryId))
      .orderBy(asc(schema.categoryFeeChanges.seq));
    return rows.map(categoryFeeChangeFromRow);
  }

  async createCategory(category: Category): Promise<CreateCategoryResult> {
    // 只插入（#363）：onConflictDoNothing 撞 id 时只返回空数组、不抛错，
    // 也不用先 select 再 insert（有竞态）。违反 CHECK 约束仍抛原始错误，
    // 与 saveCategory 一致。
    const rows = await this.db
      .insert(schema.categories)
      .values(categoryValues(category))
      .onConflictDoNothing({ target: schema.categories.id })
      .returning();
    if (rows.length === 0) {
      return { ok: false, reason: "duplicate-id" };
    }
    return { ok: true, category: categoryFromRow(rows[0]) };
  }

  async listCredentialTypes(): Promise<CredentialType[]> {
    // 排序与 listCategories 同一条规则（sortOrder 为主，同序按 id 兜底）。
    const rows = await this.db
      .select()
      .from(schema.credentialTypes)
      .orderBy(schema.credentialTypes.sortOrder, schema.credentialTypes.id);
    return rows.map(credentialTypeFromRow);
  }

  async getCredentialType(id: string): Promise<CredentialType | undefined> {
    // 同 getCategory（#325）：kebab 形式的 id 过不了形状检查就是不存在，
    // 含 NUL 的路由 id 不碰数据库（PG 的 text 不收 NUL）。
    if (!isPlausibleId(id)) return undefined;
    const rows = await this.db
      .select()
      .from(schema.credentialTypes)
      .where(eq(schema.credentialTypes.id, id));
    return rows.length === 0 ? undefined : credentialTypeFromRow(rows[0]);
  }

  async saveCredentialType(type: CredentialType): Promise<CredentialType> {
    // 按 id upsert（同 saveCategory 的写法）：新增或整体覆盖（如停用）。
    const values = credentialTypeValues(type);
    const rows = await this.db
      .insert(schema.credentialTypes)
      .values(values)
      .onConflictDoUpdate({ target: schema.credentialTypes.id, set: values })
      .returning();
    return credentialTypeFromRow(rows[0]);
  }

  async createCredentialType(
    type: CredentialType,
  ): Promise<CreateCredentialTypeResult> {
    // 只插入（同 createCategory 的写法与语义）：撞 id 返回 duplicate-id。
    const rows = await this.db
      .insert(schema.credentialTypes)
      .values(credentialTypeValues(type))
      .onConflictDoNothing({ target: schema.credentialTypes.id })
      .returning();
    if (rows.length === 0) {
      return { ok: false, reason: "duplicate-id" };
    }
    return { ok: true, type: credentialTypeFromRow(rows[0]) };
  }

  async updateJob(job: Job): Promise<Job> {
    // 不含坐标列（jobUpdateColumns，#1831）：坐标只在发布时写入一次。
    const rows = await this.db
      .update(schema.jobs)
      .set(jobUpdateColumns(job))
      .where(eq(schema.jobs.id, job.id))
      .returning();
    if (rows.length === 0) {
      throw new Error(`job ${job.id} not found`);
    }
    return jobFromRow(rows[0]);
  }

  async claimJob(
    jobId: string,
    workerId: string,
    at: Date,
    limits?: { maxConcurrent: number },
    expectedPrice?: Cents,
    opts?: { auto?: boolean },
  ): Promise<Assignment | undefined> {
    // Grab 让 Job 离开 open，抢单列表变化（#2191）：事务提交且真的抢到
    // （返回有值）后才发 NOTIFY；抢空（条件 UPDATE 更新 0 行）与
    // GrabRejectedError 回滚都不发。
    const claimed = await this.db.transaction(async (tx) => {
      // 锁等待上限（#3751）：set_config(..., true) 等同 SET LOCAL，事务
      // 结束自动还原，不污染池里复用的连接；写法照 getSystemState 的
      // statement_timeout。落在第一条语句——从事务一开始，等别人的
      // FOR UPDATE 行锁（含下面的 advisory lock）最多 GRAB_LOCK_TIMEOUT_MS，
      // 超时以 55P03 失败给 isDbBusyError 分类，不再无限等待。
      await tx.execute(
        sql`select set_config('lock_timeout', ${String(GRAB_LOCK_TIMEOUT_MS)}, true)`,
      );
      // 同一 Worker 的 Grab 串行化（#479）：事务级 advisory lock，事务
      // 结束（含回滚）自动释放。指引原是锁 users 行，但 assignments
      // 的 worker_id 没有 FK 到 users（契约测试用不存在的 worker 直调
      // claimJob），行锁在不存在的 worker 上锁不住；hashtext 偶尔碰撞
      // 只是让两个不同的 Worker 白白串行一次，不影响正确性。
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${workerId}))`);
      // 先读目标 Job：不存在或已不是 open 直接返回 undefined（语义同
      // 下面的条件 UPDATE 抢空），同时拿重叠检查要用的 Time Window。
      // #854 起加 price 并锁 Job 行（FOR UPDATE）：改价事务持锁未提交
      // 时 claimJob 在这里阻塞，提交后读到新价格报 priceChanged——
      // 改价插不进「读到价格」和「占单」之间。锁排在 advisory lock
      // 之后，改价走 transitionOpenJobWithEntries（不拿 advisory lock），
      // 不会形成锁环。
      const target = await tx
        .select({
          requesterId: schema.jobs.requesterId,
          price: schema.jobs.price,
          timeWindowStart: schema.jobs.timeWindowStart,
          timeWindowEnd: schema.jobs.timeWindowEnd,
        })
        .from(schema.jobs)
        .where(and(eq(schema.jobs.id, jobId), eq(schema.jobs.status, "open")))
        .for("update");
      if (target.length === 0) {
        return undefined;
      }
      // #1962（Ban 2b-1）：open 之后、比价之前查 Ban。整个原子段的检查
      // 顺序固定为 Worker 锁 → open → BANW 锁 + Ban → priceChanged →
      // 重叠 → 并发上限（契约用例锁定），并发按谁先提交来裁定：Grab 先
      // 提交则 Ban 随后生效、这单已有 Assignment 照常做完；Ban 先提交
      // 则这里抛 GrabRejectedError("banned")——不会出现「Ban 已生效、
      // Grab 仍成功」。取 BANW 锁（与 banWorker 同一把）后再读事件：
      // 比本事务先提交的 Ban 在 Read Committed 下由取锁返回后的单独
      // SELECT 读到（不能并进取锁语句或 CTE）；比本事务晚提交的 Ban
      // 会等在这把锁上，提交排在 Grab 之后、照常生效。BANW 是双 int
      // 键、与开头单参数 hashtext(workerId) 处在不同键空间，banWorker
      // 只取 BANW 不取后者，先单参数后双参数不会形成锁环。
      await tx.execute(
        sql`select pg_advisory_xact_lock(${WORKER_BAN_LOCK_NAMESPACE}, hashtext(${workerId}))`,
      );
      if (activeBanFromEvents(await this.lastWorkerBanEvent(tx, workerId), at) !== null) {
        throw new GrabRejectedError("banned");
      }
      // #854：Worker 看到的价格（expectedPrice）与当前 price 不等时
      // 拒绝（code priceChanged），在事务内抛错回滚、不建 Assignment，
      // Job 保持 open。顺序在 open 检查之后（已被抢走的 Job 照旧返回
      // undefined）、重叠检查之前，与内存 fake 一致（契约用例锁定）。
      if (expectedPrice !== undefined && target[0].price !== expectedPrice) {
        throw new GrabRejectedError("priceChanged");
      }
      // #479：该 Worker 有进行中 Assignment 的 Time Window 与这张重叠
      //（半开区间 [start, end)，首尾相接不算）就拒绝，抛错让整个事务
      // 回滚，Job 保持 open。advisory lock 之后才查：并发抢两张重叠单
      // 时第二个事务等锁，拿到时能看到第一个刚提交的 Assignment。
      // 零长度窗口 [s,s) 是空集，与任何窗口都不重叠（对齐 windowsOverlap，
      // #979）：已持有的 Job 零长度不计数；目标 Job 自身零长度时干脆
      // 不查，但下面的名额计数照常执行（零长度单仍占并发名额）。
      const overlapping: { id: string }[] =
        target[0].timeWindowStart >= target[0].timeWindowEnd
          ? []
          : await tx
              .select({ id: schema.assignments.id })
              .from(schema.assignments)
              .innerJoin(
                schema.jobs,
                eq(schema.jobs.id, schema.assignments.jobId),
              )
              .where(
                and(
                  eq(schema.assignments.workerId, workerId),
                  inArray(schema.assignments.status, [
                    ...IN_PROGRESS_STATUSES,
                  ]),
                  lt(schema.jobs.timeWindowStart, schema.jobs.timeWindowEnd),
                  lt(schema.jobs.timeWindowStart, target[0].timeWindowEnd),
                  gt(schema.jobs.timeWindowEnd, target[0].timeWindowStart),
                ),
              )
              .limit(1);
      if (overlapping.length > 0) {
        throw new GrabRejectedError("timeWindowOverlap");
      }
      // #482：按 Tier 的并发上限。计数也放在 advisory lock 之后（重叠
      // 检查之后，顺序与内存 fake 一致）：并发抢单时第二个事务等锁，
      // 拿到时能看到第一个刚提交的 Assignment，名额只剩一个时只有一次
      // 成功。超限抛错让整个事务回滚，Job 保持 open。
      if (limits !== undefined) {
        const counted = await tx
          .select({ total: sql<string>`count(*)` })
          .from(schema.assignments)
          .where(
            and(
              eq(schema.assignments.workerId, workerId),
              inArray(schema.assignments.status, [...IN_PROGRESS_STATUSES]),
            ),
          );
        if (Number(counted[0].total) >= limits.maxConcurrent) {
          throw new GrabRejectedError("concurrencyLimit");
        }
      }
      // 条件 UPDATE 抢占：只有仍为 open 才置为 grabbed，
      // 并发的第二次会更新 0 行而失败（ADR 0005）。#854 起传了
      // expectedPrice 时再加一条 price 条件兜底（写法同下面的
      // transitionOpenJobWithEntries，防改价与抢占的并发覆盖）。
      const grabbed = await tx
        .update(schema.jobs)
        .set({ status: "grabbed" })
        .where(
          and(
            eq(schema.jobs.id, jobId),
            eq(schema.jobs.status, "open"),
            ...(expectedPrice !== undefined
              ? [eq(schema.jobs.price, expectedPrice)]
              : []),
          ),
        )
        .returning({ requesterId: schema.jobs.requesterId });
      if (grabbed.length === 0) {
        return undefined;
      }
      const rows = await tx
        .insert(schema.assignments)
        .values({
          id: crypto.randomUUID(),
          jobId,
          workerId,
          requesterId: grabbed[0].requesterId,
          status: "grabbed",
          grabbedAt: at,
          variations: [],
          rejections: [],
          // 自动成交（#1997，ADR 0014）才写 auto_grabbed_at，手动为 NULL
          autoGrabbedAt: opts?.auto === true ? at : null,
        })
        .returning();
      return assignmentFromRow(rows[0]);
    });
    if (claimed !== undefined) {
      await this.signalJobListChanged(jobId);
    }
    return claimed;
  }

  async transitionOpenJobWithEntries(
    next: Job,
    expected: { status: "open"; price: Cents },
    entries: NewLedgerEntry[],
  ): Promise<Job | undefined> {
    // 一个事务（同一连接）里完成条件更新与账本追加：账本写入失败时
    // 状态更新一起回滚，与 InMemoryRepository 的语义一致（#389）。
    // 条件比 status 多一项 price：防改价与取消的并发覆盖（见 ports.ts）。
    const moved = await this.db.transaction(async (tx) => {
      // 不含坐标列（jobUpdateColumns，#1831）：坐标只在发布时写入一次。
      const rows = await tx
        .update(schema.jobs)
        .set(jobUpdateColumns(next))
        .where(
          and(
            eq(schema.jobs.id, next.id),
            eq(schema.jobs.status, expected.status),
            eq(schema.jobs.price, expected.price),
          ),
        )
        .returning();
      if (rows.length === 0) {
        return undefined;
      }
      if (entries.length > 0) {
        await tx.insert(schema.ledgerEntries).values(entries.map(ledgerValues));
      }
      return jobFromRow(rows[0]);
    });
    // 只有 status 或价格真的变了才发（#2191）：调度进程自己也走这个
    // 方法写推送标记、提醒计数（newJobPushedAt、expiryReminder*，status
    // 与价格都不变），无条件发会被自己的写入再触发一轮扫描。
    if (
      moved !== undefined &&
      (moved.status !== expected.status || moved.price !== expected.price)
    ) {
      await this.signalJobListChanged(next.id);
    }
    return moved;
  }

  // 付款记录（#517，#23 的决定 Q1=A：先落库、后扣款）。

  async saveJobAwaitingPayment(
    job: NewJob,
    payment: {
      price: Cents;
      fee: Cents;
      paymentFee?: Cents;
      customer?: SavedPaymentMethod;
      submissionToken?: string;
    },
  ): Promise<Job> {
    // Job（status 固定 pendingPayment，不看传入的 NewJob.status）与
    // 付款记录同一事务：任一步失败两者都不落库。categoryId 不存在时
    // jobs 的插入撞外键、事务回滚，错误转成与 saveJob 同一个领域
    // 错误（#266）——在事务外面 catch。
    try {
      return await this.db.transaction(async (tx) => {
        const rows = await tx
          .insert(schema.jobs)
          .values({
            id: crypto.randomUUID(),
            ...jobColumns(job),
            status: "pendingPayment",
            // 提交令牌（#1432）只在这一个 insert 里写：jobColumns 不含
            // 它，updateJob 的整体覆盖不碰、保留已存的值。
            submissionToken: payment.submissionToken ?? null,
          })
          .returning();
        await tx.insert(schema.jobPayments).values({
          jobId: rows[0].id,
          price: payment.price,
          fee: payment.fee,
          paymentFee: payment.paymentFee ?? 0,
          status: "pending",
          // 发布时用的付款方式（#1121）：带 customer 才写两个 id。
          ...(payment.customer === undefined
            ? {}
            : {
                customerId: payment.customer.customerId,
                paymentMethodId: payment.customer.paymentMethodId,
              }),
          createdAt: new Date(),
        });
        return jobFromRow(rows[0]);
      });
    } catch (error) {
      // 同一提交令牌第二次落库撞部分唯一索引（#1432）：事务已整体
      // 回滚、Job 与付款记录都不留，转成领域错误。不带令牌的保存不
      // 可能撞这个索引（NULL 不参与唯一），保持行为不变。
      if (
        payment.submissionToken != null &&
        isUniqueViolationOn(error, "jobs_submission_token_unique")
      ) {
        throw new JobSubmissionDuplicateError(payment.submissionToken);
      }
      if (
        job.category !== undefined &&
        isForeignKeyViolationOn(error, "jobs_category_id_categories_id_fk")
      ) {
        throw new CategoryNotFoundError(job.category.categoryId);
      }
      throw error;
    }
  }

  // Job 照片（#2264）：发布时写一次。先查本单是否已有行（有就抛），再一
  // 条批量 insert 写完——同一 statement 里任一行撞约束整条回滚，不留半
  // 批。并发的两次写入都可能通过前面的查询，后到的撞主键 (job_id,
  // position)，转成同一个领域错误。其他失败（ref 被占用、Job 不存在）
  // 不是调用方能处理的业务情况，只脱敏后抛出。查库次数固定 2 次。
  async saveJobPhotoRefs(
    jobId: string,
    refs: readonly string[],
  ): Promise<void> {
    if (refs.length === 0) return;
    if (refs.length > JOB_PHOTO_LIMIT) {
      throw new Error(`saveJobPhotoRefs: more than ${JOB_PHOTO_LIMIT} photos`);
    }
    const existing = await this.db
      .select({ jobId: schema.jobPhotos.jobId })
      .from(schema.jobPhotos)
      .where(eq(schema.jobPhotos.jobId, jobId))
      .limit(1);
    if (existing.length > 0) throw new JobPhotosAlreadySavedError(jobId);
    try {
      await this.db
        .insert(schema.jobPhotos)
        .values(refs.map((ref, position) => ({ jobId, ref, position })));
    } catch (error) {
      if (isUniqueViolationOn(error, "job_photos_job_id_position_pk")) {
        throw new JobPhotosAlreadySavedError(jobId);
      }
      throw redactedDbError("saveJobPhotoRefs", error);
    }
  }

  async listJobPhotoRefs(jobId: string): Promise<string[]> {
    const rows = await this.db
      .select({ ref: schema.jobPhotos.ref })
      .from(schema.jobPhotos)
      .where(eq(schema.jobPhotos.jobId, jobId))
      .orderBy(asc(schema.jobPhotos.position));
    return rows.map((row) => row.ref);
  }

  // 同 findWorkerCredentialByPhotoRef：按 ref 精确查，不做形状过滤；
  // ref 有唯一约束，limit 1 只是明示至多一行。
  async findJobIdByPhotoRef(ref: string): Promise<string | undefined> {
    const rows = await this.db
      .select({ jobId: schema.jobPhotos.jobId })
      .from(schema.jobPhotos)
      .where(eq(schema.jobPhotos.ref, ref))
      .limit(1);
    return rows[0]?.jobId;
  }

  async setJobPaymentIntent(
    jobId: string,
    paymentIntentId: string,
  ): Promise<void> {
    // 条件更新（#519 真实收款 5a）：只在 intent 还是空或与传入值相同
    // 时写入（同值幂等）。并发下靠行锁 + 条件重估：先到的写入提交后，
    // 后到的 UPDATE 够不着这行（0 行），跨单撞唯一约束则报 23505。
    let updated: { jobId: string }[];
    try {
      updated = await this.db
        .update(schema.jobPayments)
        .set({ paymentIntentId })
        .where(
          and(
            eq(schema.jobPayments.jobId, jobId),
            or(
              isNull(schema.jobPayments.paymentIntentId),
              eq(schema.jobPayments.paymentIntentId, paymentIntentId),
            ),
          ),
        )
        .returning({ jobId: schema.jobPayments.jobId });
    } catch (error) {
      if (
        isUniqueViolationOn(error, "job_payments_payment_intent_id_unique")
      ) {
        // intent 已被另一张 Job 占用
        throw new PaymentIntentConflictError(jobId, paymentIntentId);
      }
      throw error;
    }
    // 0 行：要么这张 Job 没有付款记录（保持静默不写），要么本单已持有
    // 不同的 intent（条件没够着）——后者是冲突。
    if (updated.length === 0) {
      if ((await this.getJobPayment(jobId)) !== undefined) {
        throw new PaymentIntentConflictError(jobId, paymentIntentId);
      }
    }
  }

  async getJobPayment(jobId: string): Promise<JobPayment | undefined> {
    // 同 getJob（#325）：非法形状按「不存在」处理，不碰数据库。
    if (!isPlausibleId(jobId)) return undefined;
    const rows = await this.db
      .select()
      .from(schema.jobPayments)
      .where(eq(schema.jobPayments.jobId, jobId));
    return rows.length === 0 ? undefined : jobPaymentFromRow(rows[0]);
  }

  async getJobPayments(
    jobIds: readonly string[],
  ): Promise<Map<string, JobPayment>> {
    // 同 getJobTitles（#1052）：单条 SELECT，一次调用最多一条 SQL——
    // Requester 列表按它保证一页只查一次。不存在的 id 查不到就是没有，
    // 重复的 id 由 Map 去重。
    const plausible = plausibleIds(jobIds);
    if (plausible.length === 0) {
      return new Map();
    }
    const rows = await this.db
      .select()
      .from(schema.jobPayments)
      .where(inArray(schema.jobPayments.jobId, plausible));
    return new Map(rows.map((row) => [row.jobId, jobPaymentFromRow(row)]));
  }

  async listPendingPaymentsWithoutIntent(): Promise<JobPayment[]> {
    // 只查卡住的离线扣款记录（#1127）：不带时间过滤，超过 24 小时的记录
    // 由重放规则自己分流告警；结果集只含未落 intent 的 pending 行，不随
    // 全表增长。customer_id 与 payment_method_id 都要非空，避免半空数据。
    const rows = await this.db
      .select()
      .from(schema.jobPayments)
      .where(
        and(
          eq(schema.jobPayments.status, "pending"),
          isNull(schema.jobPayments.paymentIntentId),
          isNotNull(schema.jobPayments.customerId),
          isNotNull(schema.jobPayments.paymentMethodId),
        ),
      );
    return rows.map(jobPaymentFromRow);
  }

  async settleJobPayment(
    jobId: string,
    outcome: "succeeded" | "failed",
    entries: NewLedgerEntry[],
    failureReason?: string,
  ): Promise<boolean> {
    // 一个事务（同一连接）里完成 Job 的条件更新、付款记录与账本追加
    //（写法同 transitionOpenJobWithEntries）：记账写入失败时整个事务
    // 回滚，Job 仍是 pendingPayment，可从原状态重做。条件只认
    // pendingPayment 且只改 status（不用 jobColumns 整行覆盖），重复
    // 结算（webhook 重投）更新 0 行、返回 false，没有副作用——
    // failureReason 也一样不会被已结算过的重投覆盖（#1121）。
    const settled = await this.db.transaction(async (tx) => {
      const rows = await tx
        .update(schema.jobs)
        .set({ status: outcome === "succeeded" ? "open" : "paymentFailed" })
        .where(
          and(
            eq(schema.jobs.id, jobId),
            eq(schema.jobs.status, "pendingPayment"),
          ),
        )
        .returning({ id: schema.jobs.id });
      if (rows.length === 0) {
        return false;
      }
      // 失败原因码（#1121）：只在 failed 且本次结算生效时写，不放
      // 网关原始错误消息；succeeded 没有失败原因，传了也不写。
      await tx
        .update(schema.jobPayments)
        .set({
          status: outcome,
          ...(outcome === "failed" && failureReason !== undefined
            ? { failureReason }
            : {}),
        })
        .where(eq(schema.jobPayments.jobId, jobId));
      // failed 不记账（#517：Job 不发布，资金没动）
      if (outcome === "succeeded" && entries.length > 0) {
        await tx.insert(schema.ledgerEntries).values(entries.map(ledgerValues));
      }
      return true;
    });
    // NOTIFY 在事务提交之后才发（#1107）：failed 落成 paymentFailed
    // 不是 open 不发；事务回滚（抛错）时也收不到。
    if (settled && outcome === "succeeded") {
      await this.signalJobListChanged(jobId);
    }
    return settled;
  }

  async recoverFailedJobPayment(
    jobId: string,
    paymentIntentId: string,
    entries: NewLedgerEntry[],
  ): Promise<boolean> {
    // 同 getJob（#325）：非法形状按「不存在」处理，不碰数据库。
    if (!isPlausibleId(jobId)) return false;
    // 一个事务（同一连接）里完成 Job 的条件更新、付款记录与账本追加
    //（写法同 settleJobPayment）：记账写入失败时整个事务回滚，Job
    // 仍是 paymentFailed，可从原状态重做。条件里带 intent 一致
    //（#519 决定 A）：jobs 的行锁同时挡住并发 recover；与
    // settleJobPayment(succeeded) 并发（webhook 乱序）时，READ
    // COMMITTED 下后拿到锁的一方条件重估后更新 0 行、返回 false，
    // 由调用方（confirmJobPayment）补调本方法恢复。
    const recovered = await this.db.transaction(async (tx) => {
      const rows = await tx
        .update(schema.jobs)
        // 同一事务里清空 hidden_at（#3342，PAY-008）：这一列除了
        // hideFailedJob 只有这里能写，恢复生效即清空。
        .set({ status: "open", hiddenAt: null })
        .where(
          and(
            eq(schema.jobs.id, jobId),
            eq(schema.jobs.status, "paymentFailed"),
            sql`exists (select 1 from ${schema.jobPayments} where ${schema.jobPayments.jobId} = ${jobId} and ${schema.jobPayments.paymentIntentId} = ${paymentIntentId})`,
          ),
        )
        .returning({ id: schema.jobs.id });
      if (rows.length === 0) {
        return false;
      }
      await tx
        .update(schema.jobPayments)
        // 同一事务里清空失败原因（#3342，PAY-017）：恢复成 succeeded
        // 不留历史原因。
        .set({ status: "succeeded", failureReason: null })
        .where(
          and(
            eq(schema.jobPayments.jobId, jobId),
            eq(schema.jobPayments.status, "failed"),
          ),
        );
      if (entries.length > 0) {
        await tx.insert(schema.ledgerEntries).values(entries.map(ledgerValues));
      }
      return true;
    });
    // NOTIFY 在事务提交之后才发（#1107）；恢复失败（0 行或回滚）不发。
    if (recovered) {
      await this.signalJobListChanged(jobId);
    }
    return recovered;
  }

  // Top-up 补付（#1985，ADR 0018 先记待补付、到账再生效）。

  /**
   * 这个槽位（price_change 按 Job、variation 按 Assignment + 下标）上
   * pending 的那一行。db 缺省用当前执行器；savePendingTopUp 的事务路径
   * 传入 tx，把读回限定在同一事务里。
   */
  private async pendingTopUpRow(
    input: NewTopUp,
    db: Db = this.db,
  ): Promise<TopUpRow | undefined> {
    const conditions =
      input.kind === "price_change"
        ? [
            eq(schema.topUps.status, "pending"),
            eq(schema.topUps.kind, "price_change"),
            eq(schema.topUps.jobId, input.jobId),
          ]
        : [
            eq(schema.topUps.status, "pending"),
            eq(schema.topUps.kind, "variation"),
            eq(schema.topUps.assignmentId, input.assignmentId),
            eq(schema.topUps.variationIndex, input.variationIndex),
          ];
    const rows = await db
      .select()
      .from(schema.topUps)
      .where(and(...conditions))
      .limit(1);
    return rows[0];
  }

  async savePendingTopUp(topUp: NewTopUp): Promise<TopUp> {
    const now = new Date();
    const values = {
      id: crypto.randomUUID(),
      jobId: topUp.jobId,
      kind: topUp.kind,
      amount: topUp.amount,
      fee: topUp.fee,
      paymentFee: topUp.paymentFee ?? 0,
      status: "pending" as const,
      createdAt: now,
      updatedAt: now,
      // 两类来源的形状由 NewTopUp 的可辨识联合区分，按 kind 写各自的
      // 定位键（对齐 InMemory 与 top_ups_kind_shape_check）。
      ...(topUp.kind === "price_change"
        ? { newPrice: topUp.newPrice }
        : {
            assignmentId: topUp.assignmentId,
            variationIndex: topUp.variationIndex,
          }),
    };
    // 并发改价比价（#3316）：带 expectedJobPrice 时一个事务里先 FOR
    // UPDATE 锁 Job 行再比价，不符抛 JobPriceChangedError 回滚；锁住后
    // 到插入之间价格不会再被并发改掉（改价走
    // transitionOpenJobWithEntries，要等这里的锁）。只比价格不比状态：
    // 加价与 Grab 并发时价格没变、差额不会错，照旧留下 pending（#482，
    // #2041）。插入撞「一次只有一笔」的部分唯一索引（ADR 0018）用
    // onConflictDoNothing 原地吞掉、同事务读回先落库那笔——不能沿用
    // 下面「catch 唯一冲突后再查」的写法：事务里撞约束后整个事务已中止
    //（25P02），再查会报错。不带 expectedJobPrice（variation、旧调用方）
    // 走原路径不变。
    if (
      topUp.kind === "price_change" &&
      topUp.expectedJobPrice !== undefined
    ) {
      // 收窄进局部常量：事务回调里联合类型的属性收窄会失效。
      const expectedJobPrice = topUp.expectedJobPrice;
      return this.db.transaction(async (tx) => {
        const jobs = await tx
          .select({ price: schema.jobs.price })
          .from(schema.jobs)
          .where(eq(schema.jobs.id, topUp.jobId))
          .for("update");
        const job = jobs[0];
        if (job === undefined || job.price !== expectedJobPrice) {
          // Job 取不到时没有可报告的当前价，按 0 记（同 InMemory）。
          throw new JobPriceChangedError(
            topUp.jobId,
            expectedJobPrice,
            job?.price ?? 0,
          );
        }
        const inserted = await tx
          .insert(schema.topUps)
          .values(values)
          .onConflictDoNothing()
          .returning();
        if (inserted.length > 0) {
          return topUpFromRow(inserted[0]);
        }
        // 槽位已有 pending：读回先落库那笔（沿用）。tx 按 Db 用（两种
        // 执行器的既有约定，见 ambient-transaction.ts）。
        const existing = await this.pendingTopUpRow(topUp, tx as Db);
        if (existing === undefined) {
          throw new Error(
            `savePendingTopUp: pending top-up for job ${topUp.jobId} vanished after conflict`,
          );
        }
        return topUpFromRow(existing);
      });
    }
    let inserted: TopUpRow[];
    try {
      inserted = await this.db
        .insert(schema.topUps)
        .values(values)
        .returning();
    } catch (error) {
      // 撞「一次只有一笔」的部分唯一索引（ADR 0018）：该槽位已有
      // pending，转成沿用——读回先落库那一笔（写法同
      // saveJobAwaitingPayment 撞 jobs_submission_token_unique）。
      if (
        isUniqueViolationOn(error, "top_ups_price_change_pending_unique") ||
        isUniqueViolationOn(error, "top_ups_variation_pending_unique")
      ) {
        const existing = await this.pendingTopUpRow(topUp);
        if (existing !== undefined) {
          return topUpFromRow(existing);
        }
      }
      throw error;
    }
    return topUpFromRow(inserted[0]);
  }

  async setTopUpPaymentIntent(
    topUpId: string,
    paymentIntentId: string,
  ): Promise<void> {
    // 形状非法（含 NUL 等）不碰数据库、不让 PG 抛 invalid byte sequence
    //（#2030 验收）：intent 来自网关，形状不对是 bug，抛错；Top-up id 按
    // 「不存在」处理、不写不抛（端口约定）。
    if (!isPlausibleId(paymentIntentId)) {
      throw new Error(
        `setTopUpPaymentIntent: invalid payment intent id for top-up ${topUpId}`,
      );
    }
    if (!isPlausibleId(topUpId)) return;
    // 条件更新（写法同 setJobPaymentIntent，#519 真实收款 5a）：只在
    // intent 还是空或与传入值相同时写入（同值幂等）。并发下靠行锁 +
    // 条件重估：先到的写入提交后，后到的 UPDATE 够不着这行（0 行），
    // 跨单撞唯一约束则报 23505。
    let updated: { id: string }[];
    try {
      updated = await this.db
        .update(schema.topUps)
        // intent 是补写的凭据、不是业务状态：同值重放（webhook 重投）
        // 连 updated_at 也不动，整行保持逐字段相等。
        .set({ paymentIntentId })
        .where(
          and(
            eq(schema.topUps.id, topUpId),
            or(
              isNull(schema.topUps.paymentIntentId),
              eq(schema.topUps.paymentIntentId, paymentIntentId),
            ),
          ),
        )
        .returning({ id: schema.topUps.id });
    } catch (error) {
      if (isUniqueViolationOn(error, "top_ups_payment_intent_id_unique")) {
        // intent 已被另一笔 Top-up 占用
        throw new TopUpPaymentIntentConflictError(topUpId, paymentIntentId);
      }
      throw error;
    }
    // 0 行：要么没有这笔 Top-up（保持静默不写），要么这笔已持有不同
    // 的 intent（条件没够着）——后者是冲突。
    if (updated.length === 0) {
      if ((await this.getTopUp(topUpId)) !== undefined) {
        throw new TopUpPaymentIntentConflictError(topUpId, paymentIntentId);
      }
    }
  }

  async getTopUp(id: string): Promise<TopUp | undefined> {
    // 同 getJob（#325）：非法形状按「不存在」处理，不碰数据库。
    if (!isPlausibleId(id)) return undefined;
    const rows = await this.db
      .select()
      .from(schema.topUps)
      .where(eq(schema.topUps.id, id));
    return rows.length === 0 ? undefined : topUpFromRow(rows[0]);
  }

  async getTopUpByPaymentIntent(
    paymentIntentId: string,
  ): Promise<TopUp | undefined> {
    // 同 getTopUp（#325）：webhook 带来的 intent id 是不可信输入。
    if (!isPlausibleId(paymentIntentId)) return undefined;
    const rows = await this.db
      .select()
      .from(schema.topUps)
      .where(eq(schema.topUps.paymentIntentId, paymentIntentId));
    return rows.length === 0 ? undefined : topUpFromRow(rows[0]);
  }

  async findJobIdByPaymentIntent(
    paymentIntentId: string,
  ): Promise<string | undefined> {
    // 同 getTopUp（#325）：webhook 带来的 intent id 是不可信输入。
    if (!isPlausibleId(paymentIntentId)) return undefined;
    // 同 findJobIdByPhotoRef：列有唯一约束，limit 1 只是明示至多一行；
    // 首次付款没命中才查 Top-up，最多两条走唯一索引的 SQL（#1101）
    const payments = await this.db
      .select({ jobId: schema.jobPayments.jobId })
      .from(schema.jobPayments)
      .where(eq(schema.jobPayments.paymentIntentId, paymentIntentId))
      .limit(1);
    if (payments.length > 0) {
      return payments[0].jobId;
    }
    const topUps = await this.db
      .select({ jobId: schema.topUps.jobId })
      .from(schema.topUps)
      .where(eq(schema.topUps.paymentIntentId, paymentIntentId))
      .limit(1);
    return topUps.length === 0 ? undefined : topUps[0].jobId;
  }

  async getTopUpsByJobIds(
    jobIds: readonly string[],
  ): Promise<Map<string, TopUp[]>> {
    // 同 getJobPayments（#1101）：单条 SELECT，一次调用最多一条 SQL；
    // 不存在的 id 查不到就是没有，重复的 id 由去重后的 IN 列表兜住。
    const plausible = plausibleIds(jobIds);
    if (plausible.length === 0) {
      return new Map();
    }
    const rows = await this.db
      .select()
      .from(schema.topUps)
      .where(inArray(schema.topUps.jobId, plausible))
      .orderBy(schema.topUps.seq);
    const grouped = new Map<string, TopUp[]>();
    for (const row of rows) {
      const topUp = topUpFromRow(row);
      const list = grouped.get(row.jobId);
      if (list === undefined) {
        grouped.set(row.jobId, [topUp]);
      } else {
        list.push(topUp);
      }
    }
    return grouped;
  }

  async listPendingTopUpsForInactiveJobs(): Promise<TopUp[]> {
    // 调度规则的候选集（#2328、#2296、#2348）：一条 SELECT，只含
    // status = pending 的行（部分唯一索引已保证每个槽位最多一笔），
    // 按来源卡「来源已失效」——price_change 要 Job 不再 open（被
    // Grab、取消、过期）；variation leftJoin assignments（按这笔
    // Top-up 自己的 assignment_id，不是 Job 当前在用的那条
    // Assignment）卡「Assignment 已不是 checkedIn，或按
    // variation_index 取的那条 Variation 已不是 pending」：手动拒绝、
    // 提交凭证、放弃后被重新 Grab 留下的待补付都进候选，Job 状态不再
    // 参与。price_change 的行 assignment_id 为 NULL，join 不上、也不
    // 走 variation 分支，不受影响。结果集不随全表 Job 数增长。行映射
    // 同 getTopUpsByJobIds，按 seq 排序。
    const rows = await this.db
      .select({ topUp: schema.topUps })
      .from(schema.topUps)
      .innerJoin(schema.jobs, eq(schema.topUps.jobId, schema.jobs.id))
      .leftJoin(
        schema.assignments,
        eq(schema.topUps.assignmentId, schema.assignments.id),
      )
      .where(
        and(
          eq(schema.topUps.status, "pending"),
          or(
            and(
              eq(schema.topUps.kind, "price_change"),
              ne(schema.jobs.status, "open"),
            ),
            and(
              eq(schema.topUps.kind, "variation"),
              or(
                ne(schema.assignments.status, "checkedIn"),
                // 按 variation_index 取那一条（不是 -> -1 取最后
                // 一条）：被拒后可能又提了新的 Variation。
                sql`(${schema.assignments.variations} -> ${schema.topUps.variationIndex}) ->> 'status' is distinct from 'pending'`,
              ),
            ),
          ),
        ),
      )
      .orderBy(schema.topUps.seq);
    return rows.map((row) => topUpFromRow(row.topUp));
  }

  async getJobFundingSources(
    jobIds: readonly string[],
  ): Promise<Map<string, JobFundingSource[]>> {
    // 同 getTopUpsByJobIds（#325 / #1101）：非法 id 先滤掉再去重，整理后
    // 为空直接返回空 Map、不发 SQL。固定 5 条查询，不按 Job 循环。
    const plausible = plausibleIds(jobIds);
    if (plausible.length === 0) {
      return new Map();
    }
    // 首次付款只认 succeeded 且落了 PI 的（PI 是空的不算资金来源）；
    // Top-up 只认已生效且落了 PI 的（生效口径见 effectiveTopUpSql，
    // #3779：pending / void 没生效过，不算）。
    const [paymentRows, topUpRows, refundRows, partRows, eventRows] = await Promise.all([
      this.db
        .select()
        .from(schema.jobPayments)
        .where(
          and(
            inArray(schema.jobPayments.jobId, plausible),
            eq(schema.jobPayments.status, "succeeded"),
            isNotNull(schema.jobPayments.paymentIntentId),
          ),
        ),
      this.db
        .select()
        .from(schema.topUps)
        .where(
          and(
            inArray(schema.topUps.jobId, plausible),
            effectiveTopUpSql(),
            isNotNull(schema.topUps.paymentIntentId),
          ),
        )
        // 排序即契约（见端口注释）：最新的 Top-up 在前；applied_at 只
        // 到毫秒、同毫秒时按 seq 新→旧兜底（seq 是插入顺序）。
        .orderBy(desc(schema.topUps.appliedAt), desc(schema.topUps.seq)),
      this.db
        .select()
        .from(schema.gatewayRefunds)
        .where(
          and(
            inArray(schema.gatewayRefunds.jobId, plausible),
            // 已作废的退款不算已退（#2342）：钱会随重新派发再退一次
            isNull(schema.gatewayRefunds.voidedAt),
          ),
        ),
      this.db
        .select()
        .from(schema.gatewayRefundParts)
        .where(
          and(
            inArray(schema.gatewayRefundParts.jobId, plausible),
            // 已作废的 part 不算已退（#2343）：钱会随重新派发再退一次
            isNull(schema.gatewayRefundParts.voidedAt),
          ),
        ),
      // 这些 Job 的资金来源 PI 上的退款事件（#2129）。退款号是否落过库
      // 在同一条 SQL 里用 EXISTS 全表判断（reference 不按 Job 筛），与
      // 派发规则、内存 fake 同口径；PI 范围用子查询圈定，不先查来源再查
      // 事件，查库次数不变。
      this.db
        .select({
          refundId: schema.gatewayRefundEvents.refundId,
          paymentIntentId: schema.gatewayRefundEvents.paymentIntentId,
          amount: schema.gatewayRefundEvents.amount,
          origin: schema.gatewayRefundEvents.origin,
          status: schema.gatewayRefundEvents.status,
          // 落库的判断不含已作废的退款（#2342）：作废行的退款号不在
          // 集合里，它的 failed 事件不再扣回金额（口径见 refund-ledger.ts）
          recorded: sql<boolean>`(exists (select 1 from ${schema.gatewayRefunds} where ${schema.gatewayRefunds.reference} = ${schema.gatewayRefundEvents.refundId} and ${schema.gatewayRefunds.voidedAt} is null) or exists (select 1 from ${schema.gatewayRefundParts} where ${schema.gatewayRefundParts.reference} = ${schema.gatewayRefundEvents.refundId} and ${schema.gatewayRefundParts.voidedAt} is null))`,
        })
        .from(schema.gatewayRefundEvents)
        .where(
          or(
            inArray(
              schema.gatewayRefundEvents.paymentIntentId,
              this.db
                .select({ paymentIntentId: schema.jobPayments.paymentIntentId })
                .from(schema.jobPayments)
                .where(inArray(schema.jobPayments.jobId, plausible)),
            ),
            inArray(
              schema.gatewayRefundEvents.paymentIntentId,
              this.db
                .select({ paymentIntentId: schema.topUps.paymentIntentId })
                .from(schema.topUps)
                .where(inArray(schema.topUps.jobId, plausible)),
            ),
          ),
        ),
    ]);
    // 已退金额按 PI 汇总，口径见 refund-ledger.ts（#2129）：两张表都只记
    // 「这笔 PI 退了多少」，一个 PI 可以两边都有（一条分录封顶后退一部
    // 分、拆分退剩下的，#1036、#2042），再按退款事件调整。
    const recordedRefundIds = new Set(
      eventRows.filter((row) => row.recorded).map((row) => row.refundId),
    );
    const refundedByPi = refundedByIntent(
      [...refundRows, ...partRows],
      eventRows,
      (refundId) => recordedRefundIds.has(refundId),
    );
    const grouped = new Map<string, JobFundingSource[]>();
    const push = (jobId: string, source: JobFundingSource) => {
      const list = grouped.get(jobId);
      if (list === undefined) {
        grouped.set(jobId, [source]);
      } else {
        list.push(source);
      }
    };
    // Top-up 先放（查询已按新→旧排好），首次付款统一放每个 Job 的最后。
    for (const row of topUpRows) {
      const paymentIntentId = row.paymentIntentId;
      const appliedAt = row.appliedAt;
      // 查询条件已保证两个都非空，这里只为收窄类型
      if (paymentIntentId === null || appliedAt === null) continue;
      push(row.jobId, {
        kind: "top_up",
        topUpId: row.id,
        paymentIntentId,
        amount: row.amount + row.fee + row.paymentFee,
        // 生效时间读 applied_at，不读 updated_at：退满标成 refunded 后
        // updated_at 被改成当前时间，按它排序 / 比较会让来源「变新」
        effectiveAt: appliedAt,
        refunded: refundedByPi.get(paymentIntentId) ?? 0,
      });
    }
    for (const row of paymentRows) {
      const paymentIntentId = row.paymentIntentId;
      if (paymentIntentId === null) continue;
      push(row.jobId, {
        kind: "initial_payment",
        paymentIntentId,
        amount: row.price + row.fee + row.paymentFee,
        effectiveAt: row.createdAt,
        refunded: refundedByPi.get(paymentIntentId) ?? 0,
      });
    }
    return grouped;
  }

  async voidTopUp(id: string): Promise<boolean> {
    return this.transitionTopUp(id, "void", {});
  }

  // 只作废 pending 的 Top-up（#2326）：「取消 PI 再作废」走这里，不
  // 走允许 applied → void 的 voidTopUp——调用方手里的 pending 快照
  // 可能已过时（同价改价沿用、到账转 applied），不能动已生效的补付。
  async voidPendingTopUp(id: string): Promise<boolean> {
    return this.transitionTopUp(id, "void", {}, ["pending"]);
  }

  async markTopUpRefunded(
    id: string,
    refundReference: string,
  ): Promise<boolean> {
    return this.transitionTopUp(id, "refunded", { refundReference });
  }

  // 生效过的 refunded 撤回 applied（#3952）：一条条件 UPDATE，写法同
  // transitionTopUp——只有 status 是 refunded 且 applied_at 非空的行才改
  //（从没生效过的 refunded 不动：钱没进过账，撤回会让它被当成已生效的
  // 补付再退一次）。不走 transitionTopUp：它的目标只有 void / refunded，
  // 退款凭据是往列里写值，置空要单独写。applied_at 不碰，updated_at 刷
  // 新；并发的两次撤回里后拿到行锁的那次更新 0 行、返回 false。
  async revertTopUpRefund(id: string): Promise<boolean> {
    // 同 getTopUp（#325）：非法形状按「不存在」处理。
    if (!isPlausibleId(id)) return false;
    const rows = await this.db
      .update(schema.topUps)
      .set({ status: "applied", refundReference: null, updatedAt: new Date() })
      .where(
        and(
          eq(schema.topUps.id, id),
          eq(schema.topUps.status, "refunded"),
          isNotNull(schema.topUps.appliedAt),
        ),
      )
      .returning({ id: schema.topUps.id });
    return rows.length > 0;
  }

  // void / refunded 共用的转移（#1985）：一条条件 UPDATE，returning 有
  // 行才算本次生效（写法同 hideFailedJob）；并发的两次转移里，后拿到
  // 行锁的那次条件重估后更新 0 行、返回 false，不会把终态改回去。允
  // 许的源状态默认按目标区分：转 void 只认 pending / applied；转
  // refunded 认 pending / applied / void（#2038，ADR 0018「到账不能生
  // 效就退回」，给 #1987 的退款子票用）；显式传 sourceStatuses 时收窄
  // 到给定集合（voidPendingTopUp 只认 pending，#2326）。
  private async transitionTopUp(
    id: string,
    status: "void" | "refunded",
    extra: { refundReference?: string },
    sourceStatuses?: readonly TopUpStatus[],
  ): Promise<boolean> {
    // 同 getTopUp（#325）：非法形状按「不存在」处理。
    if (!isPlausibleId(id)) return false;
    const allowedSources =
      sourceStatuses ??
      (status === "void"
        ? ["pending", "applied"]
        : ["pending", "applied", "void"]);
    const rows = await this.db
      .update(schema.topUps)
      .set({ status, updatedAt: new Date(), ...extra })
      .where(
        and(
          eq(schema.topUps.id, id),
          inArray(schema.topUps.status, allowedSources),
        ),
      )
      .returning({ id: schema.topUps.id });
    return rows.length > 0;
  }

  async applyTopUpPriceChange(
    topUpId: string,
    expected: { status: "open"; price: Cents },
    entries: NewLedgerEntry[],
    appliedAt: Date,
  ): Promise<Job | undefined> {
    // 同 getTopUp（#325）：非法形状按「不存在」处理。
    if (!isPlausibleId(topUpId)) return undefined;
    // 一个事务（同一连接）里完成改价、账本追加与 Top-up 转 applied
    //（写法同 settleJobPayment）：记账写入失败时整个事务回滚，Job 价格
    // 与 Top-up 状态都可从原状态重做。先锁这笔 Top-up（FOR UPDATE）：
    // 并发的第二次生效会等行锁，拿到锁后读到已转 applied 的行、条件
    // 不再成立，返回 undefined。改价的条件写照
    // transitionOpenJobWithEntries：status 与 price 都进条件，防与
    // Grab / 取消 / 并发改价的覆盖。
    const changed = await this.db.transaction(async (tx) => {
      const topUpRows = await tx
        .select()
        .from(schema.topUps)
        .where(
          and(
            eq(schema.topUps.id, topUpId),
            eq(schema.topUps.status, "pending"),
          ),
        )
        .for("update");
      const topUp = topUpRows[0];
      if (topUp === undefined || topUp.kind !== "price_change") {
        return undefined;
      }
      if (topUp.newPrice === null) {
        // CHECK 兜不住的脏行：按「不是能生效的 Top-up」处理
        return undefined;
      }
      // 表里不存旧价：差额是按「旧价 → newPrice」收的，期望价加上实收
      // 差额必须正好等于 newPrice（#2030 验收）。补付期间 Requester 降过
      // 价、调用方拿降后的当前价来生效时，这里不符就不改价，否则 Job 会
      // 跳到 newPrice、实收却只有原差额（少收）。
      if (expected.price + topUp.amount !== topUp.newPrice) {
        return undefined;
      }
      const jobRows = await tx
        .update(schema.jobs)
        .set({ price: topUp.newPrice })
        .where(
          and(
            eq(schema.jobs.id, topUp.jobId),
            eq(schema.jobs.status, expected.status),
            eq(schema.jobs.price, expected.price),
          ),
        )
        .returning();
      if (jobRows.length === 0) {
        // 条件没够着（已被 Grab / 取消 / 改价 / id 不存在）：返回
        // undefined，事务回滚，Top-up 仍是 pending，退款由调用方处理
        return undefined;
      }
      if (entries.length > 0) {
        await tx.insert(schema.ledgerEntries).values(entries.map(ledgerValues));
      }
      // 生效时间两列写同一个值（#3779）：applied_at 之后不再变，
      // updated_at 会在退满标 refunded 时被改掉
      await tx
        .update(schema.topUps)
        .set({ status: "applied", updatedAt: appliedAt, appliedAt })
        .where(
          and(
            eq(schema.topUps.id, topUpId),
            eq(schema.topUps.status, "pending"),
          ),
        );
      return jobFromRow(jobRows[0]);
    });
    // 涨价成功就是改价成功（价格真的变了，#2191）：提交后发 NOTIFY；
    // 条件没够着、记账失败回滚（changed 为 undefined 或抛错）不发。
    if (changed !== undefined && changed.price !== expected.price) {
      await this.signalJobListChanged(changed.id);
    }
    return changed;
  }

  async hideFailedJob(jobId: string, at: Date): Promise<boolean> {
    // 同 getJob（#325）：非法形状按「不存在」处理，不碰数据库。
    if (!isPlausibleId(jobId)) return false;
    // 一条条件 UPDATE，returning 有行才算本次生效（写法同
    // settleJobPayment 的条件更新；只改一列、不涉及账本，所以不用事务）。
    // 并发的两次隐藏里，后拿到行锁的那次条件重估后更新 0 行、返回
    // false，不会把已存的时间改写成别的值。
    const rows = await this.db
      .update(schema.jobs)
      .set({ hiddenAt: at })
      .where(
        and(
          eq(schema.jobs.id, jobId),
          eq(schema.jobs.status, "paymentFailed"),
          isNull(schema.jobs.hiddenAt),
        ),
      )
      .returning({ id: schema.jobs.id });
    return rows.length > 0;
  }

  async clearJobCoordinates(jobIds: readonly string[]): Promise<number> {
    // 空 ids 不发 SQL：inArray 空数组生成不了合法的 IN 列表
    if (jobIds.length === 0) {
      return 0;
    }
    // 一条 UPDATE 把四个坐标列全置 NULL（#1831，ADR 0017 保存期限）：
    // 条件带上「四列任一非 NULL」，只统计原来确实有坐标的行，所以重复
    // 调用影响 0 行、返回 0。其余字段一概不动。id 来自 listJobs（#1830
    // 起 text 列），不用 uuid 转换。
    const rows = await this.db
      .update(schema.jobs)
      .set({
        addressLat: null,
        addressLng: null,
        dropoffLat: null,
        dropoffLng: null,
      })
      .where(
        and(
          inArray(schema.jobs.id, [...jobIds]),
          or(
            isNotNull(schema.jobs.addressLat),
            isNotNull(schema.jobs.addressLng),
            isNotNull(schema.jobs.dropoffLat),
            isNotNull(schema.jobs.dropoffLng),
          ),
        ),
      )
      .returning({ id: schema.jobs.id });
    return rows.length;
  }

  async getAssignment(id: string): Promise<Assignment | undefined> {
    // 同 getJob（#325）。
    if (!isPlausibleId(id)) return undefined;
    const rows = await this.db
      .select()
      .from(schema.assignments)
      .where(eq(schema.assignments.id, id));
    return rows.length === 0 ? undefined : assignmentFromRow(rows[0]);
  }

  async transitionAssignment(
    next: Assignment,
    expected: AssignmentPrecondition,
  ): Promise<Assignment | undefined> {
    const rows = await this.updateAssignmentWhere(this.db, next, expected);
    return rows.length === 0 ? undefined : assignmentFromRow(rows[0]);
  }

  async transitionAssignmentWithEntries(
    next: Assignment,
    expected: AssignmentPrecondition,
    entries: NewLedgerEntry[],
  ): Promise<Assignment | undefined> {
    // 一个事务（同一连接）里完成条件更新与多笔账本追加：任一笔写入
    // 失败时状态更新一起回滚，与 InMemoryRepository 的语义一致（#99、
    // #18 的多笔原子记账）。
    return this.db.transaction(async (tx) => {
      const rows = await this.updateAssignmentWhere(tx, next, expected);
      if (rows.length === 0) {
        return undefined;
      }
      if (entries.length > 0) {
        await tx
          .insert(schema.ledgerEntries)
          .values(entries.map(ledgerValues));
      }
      return assignmentFromRow(rows[0]);
    });
  }

  async applyVariationTopUp(
    topUpId: string,
    next: Assignment,
    expected: AssignmentPrecondition,
    entries: NewLedgerEntry[],
    appliedAt: Date,
  ): Promise<Assignment | undefined> {
    // 同 getTopUp（#325）：非法形状按「不存在」处理。
    if (!isPlausibleId(topUpId)) return undefined;
    // 一个事务（同一连接）里完成批准 Variation（条件更新）、账本追加与
    // Top-up 转 applied（#1989，ADR 0018「到账再生效」）：任一笔写入
    // 失败时整个事务回滚，与 InMemoryRepository 的语义一致。先锁这笔
    // Top-up（FOR UPDATE，写法同 applyTopUpPriceChange）：并发的第二次
    // 生效会等行锁，拿到锁后读到已转 applied 的行、条件不再成立，返回
    // undefined，不重复记账。
    return this.db.transaction(async (tx) => {
      const topUpRows = await tx
        .select()
        .from(schema.topUps)
        .where(
          and(
            eq(schema.topUps.id, topUpId),
            eq(schema.topUps.status, "pending"),
          ),
        )
        .for("update");
      const topUp = topUpRows[0];
      if (
        topUp === undefined ||
        topUp.kind !== "variation" ||
        // 挂在别的 Assignment 上的 Variation Top-up 不许改这一条；
        // assignment_id 为 NULL（脏行兜不住 CHECK 的口径同
        // applyTopUpPriceChange 的 newPrice）也在这里挡下
        topUp.assignmentId !== next.id ||
        // 只许批准这笔 Top-up 对应的那条 Variation（#2205 代理验收补充）：
        // 快照里最后一条必须是 pending、且下标等于 Top-up 的
        // variationIndex。旧 Variation 被拒 / 撤回后它的 Top-up 没被作废、
        // webhook 晚到时，不能拿旧钱批准新提的那条
        !expected.variationPending ||
        topUp.variationIndex !== expected.variations - 1
      ) {
        return undefined;
      }
      const rows = await this.updateAssignmentWhere(tx, next, expected);
      if (rows.length === 0) {
        // 条件没够着（已被并发推进 / id 不存在）：到这里还没写过任何
        // 东西，返回 undefined 即可（同 transitionAssignmentWithEntries）
        return undefined;
      }
      if (entries.length > 0) {
        await tx.insert(schema.ledgerEntries).values(entries.map(ledgerValues));
      }
      // 生效时间两列写同一个值（#3779，同 applyTopUpPriceChange）
      await tx
        .update(schema.topUps)
        .set({ status: "applied", updatedAt: appliedAt, appliedAt })
        .where(
          and(
            eq(schema.topUps.id, topUpId),
            eq(schema.topUps.status, "pending"),
          ),
        );
      return assignmentFromRow(rows[0]);
    });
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
    // 一个事务（同一连接）里完成 Job 的条件更新、Assignment 的条件
    // 更新与账本追加（#629）：任一前置不符或任一笔写入失败时整体
    // 回滚，与 InMemoryRepository 的语义一致。Job 的条件更新先做，
    // 0 行（不是 grabbed / 不存在）直接返回 undefined、什么都不写；
    // Assignment 条件不符时 Job 已被改，事务回调里直接 return
    // undefined 不会回滚它——必须抛哨兵错误让事务回滚，在外面转回
    // undefined。jobPatch（#2658）：jobTo 为 "open" 的重新放出转移
    // 把 reopenedAt 随状态一起写，timeWindowEnd / originalTimeWindowEnd
    // 随同一次写入落库（#2705）；没传的键不动对应列。
    let moved: Assignment | undefined;
    try {
      moved = await this.db.transaction(async (tx) => {
        const jobs = await tx
          .update(schema.jobs)
          .set({
            status: jobTo,
            ...(jobPatch?.reopenedAt === undefined
              ? {}
              : { reopenedAt: jobPatch.reopenedAt }),
            ...(jobPatch?.timeWindowEnd === undefined
              ? {}
              : { timeWindowEnd: jobPatch.timeWindowEnd }),
            ...(jobPatch?.originalTimeWindowEnd === undefined
              ? {}
              : { originalTimeWindowEnd: jobPatch.originalTimeWindowEnd }),
          })
          .where(
            and(
              eq(schema.jobs.id, next.jobId),
              eq(schema.jobs.status, "grabbed"),
            ),
          )
          .returning({ id: schema.jobs.id });
        if (jobs.length === 0) {
          return undefined;
        }
        const rows = await this.updateAssignmentWhere(tx, next, expected, {
          requireNotAbandoned: true,
        });
        if (rows.length === 0) {
          throw new AssignmentConditionFailedError();
        }
        if (entries.length > 0) {
          await tx
            .insert(schema.ledgerEntries)
            .values(entries.map(ledgerValues));
        }
        return assignmentFromRow(rows[0]);
      });
    } catch (error) {
      if (error instanceof AssignmentConditionFailedError) {
        return undefined;
      }
      throw error;
    }
    // NOTIFY 在事务提交之后才发（#1107）：只发 Job 真的离开 grabbed
    // 的转移，#1153 之后 jobTo 还可能是 expired / cancelled，这两种
    // 不发；条件不符回滚（moved 为 undefined）更不发。
    if (moved !== undefined && jobTo === "open") {
      await this.signalJobListChanged(next.jobId);
    }
    return moved;
  }

  /**
   * transitionAssignment 与带账本的原子版共用的条件更新。
   * 条件比 status 多一项 rejections 条数：Rework 让状态能转一圈回到
   * 原值，只比 status 认不出这种并发覆盖（#102 review：ABA）。
   * Variation 两个条件（#18）用 jsonb 表达：variations 条数 =
   * jsonb_array_length；最后一条 pending ⇔ 取数组末元素（无元素时
   * jsonb NULL，->> 'status' 也 NULL）不等于 'pending'。条数挡同一
   * 快照上的两次提出互相覆盖，pending 标志挡「读快照后才出现待批准
   * 项」的并发窗口（否则待批准期间禁止完工的判断会被旧快照绕过）。
   * opts.requireNotAbandoned 只由 transitionAssignmentAndJobWithEntries
   * 传（#631 拆 4/4）：库里这条已放弃（abandoned_at 非 NULL）时不许再
   * 触发 Job 转移——旧快照的常规前置全吻合也挡不住已被别人重新 Grab
   * 的 Job；条件看库里的旧行而不是 next，Abandonment 本身不受影响。
   * 同一 Job 上 seq 更大且未放弃的行存在时同样拒绝（#2657，口径同
   * listUnresolvedNoShows 的 NOT EXISTS）：No-show 的旧行仍是
   * withdrawn、Job 又回到 grabbed，旧快照的常规前置会全部吻合，
   * 没有「有更新的 Assignment」这条就会把被再 Grab 的整单取消。
   */
  private async updateAssignmentWhere(
    db: Pick<Db, "update" | "select">,
    next: Assignment,
    expected: AssignmentPrecondition,
    opts?: { requireNotAbandoned?: boolean },
  ) {
    // #2657：notExists 只生成拼进外层 UPDATE 的相关子查询，不单独执行，
    // 与 Job / Assignment 的更新天然同语句同快照；子查询里引用外层的
    // job_id 与 seq，更新哪一行就核对哪一行所在的 Job。
    const newer = opts?.requireNotAbandoned
      ? alias(schema.assignments, "newer_live_assignment")
      : undefined;
    return db
      .update(schema.assignments)
      .set({
        jobId: next.jobId,
        workerId: next.workerId,
        requesterId: next.requesterId,
        status: next.status,
        grabbedAt: next.grabbedAt,
        checkedInAt: next.checkedInAt ?? null,
        beforePhotoRef: next.beforePhotoRef ?? null,
        // #20：新数组列可空，整体覆盖语义——不带时置回 NULL。
        beforePhotoRefs: next.beforePhotoRefs ?? null,
        // 拍摄时间与 before_photo_refs 按下标对应（#412），整体覆盖语义同上。
        beforePhotoCapturedAt: next.beforePhotoCapturedAt ?? null,
        // 定位按 #40 决定 2-A 存独立可空列（#166 落库），不进 evidence
        // jsonb。Rework 重交不带定位时写 NULL，抹掉上一份的定位。
        checkInLat: next.checkInLocation?.lat ?? null,
        checkInLng: next.checkInLocation?.lng ?? null,
        checkInAccuracyM: next.checkInLocation?.accuracyM ?? null,
        checkInLocatedAt: next.checkInLocation?.capturedAt ?? null,
        evidenceLat: next.evidence?.location?.lat ?? null,
        evidenceLng: next.evidence?.location?.lng ?? null,
        evidenceAccuracyM: next.evidence?.location?.accuracyM ?? null,
        evidenceLocatedAt: next.evidence?.location?.capturedAt ?? null,
        // 距离档（#3325 第 7 项，1/4）：整体覆盖语义同上——调用方的
        // next 都从存储读出、带着这两列，清理后原样写回；没有命令
        // 单独清它。
        checkInDistanceBand: next.checkInDistanceBand ?? null,
        evidenceDistanceBand: next.evidenceDistanceBand ?? null,
        evidence:
          next.evidence === undefined ? null : evidenceToJson(next.evidence),
        variations: next.variations,
        rejections: next.rejections,
        disputedAt: next.disputedAt ?? null,
        reminderSentAt: next.reminderSentAt ?? null,
        // 验收提醒轮数（#1533）：不带时写 0（整体覆盖语义，同上）
        acceptanceReminderAttempts: next.acceptanceReminderAttempts ?? 0,
        acceptedAt: next.acceptedAt ?? null,
        // 验收方式与重新放出时刻（#3318）：不带时写 NULL（整体覆盖
        // 语义，同上；acceptance 写方式，重新放出写时刻）
        acceptanceMethod: next.acceptanceMethod ?? null,
        // 验收的操作成员（#3796）：不带时写 NULL（整体覆盖语义同上）
        acceptedBy: next.acceptedBy ?? null,
        reopenedAt: next.reopenedAt ?? null,
        // Abandonment（#629）：不带时写 NULL（整体覆盖语义，同上）
        abandonedAt: next.abandonedAt ?? null,
        // No-show（#2546）：不带时写 NULL（整体覆盖语义，同上）
        noShowAt: next.noShowAt ?? null,
        // 自动成交时刻（#1997）：整体覆盖语义同上。调用方的 next 都从
        // 存储读出、带着这一列，状态推进（含放弃转 withdrawn）原样写
        // 回；成交后没有任何命令会清它。
        autoGrabbedAt: next.autoGrabbedAt ?? null,
      })
      .where(
        and(
          eq(schema.assignments.id, next.id),
          // job_id 也必须一致（#629）：transitionAssignmentAndJobWithEntries
          // 按 next.jobId 定位 Job，Assignment 却挂在别的 Job 上时不许写
          eq(schema.assignments.jobId, next.jobId),
          eq(schema.assignments.status, expected.status),
          eq(
            sql`jsonb_array_length(${schema.assignments.rejections})`,
            expected.rejections,
          ),
          eq(
            sql`jsonb_array_length(${schema.assignments.variations})`,
            expected.variations,
          ),
          expected.variationPending
            ? sql`${schema.assignments.variations} -> -1 ->> 'status' = 'pending'`
            : sql`(${schema.assignments.variations} -> -1 ->> 'status') IS DISTINCT FROM 'pending'`,
          // #659 review：ABA——Dispute → Rework 回到 rejected 只多了 disputedAt
          expected.disputed
            ? isNotNull(schema.assignments.disputedAt)
            : isNull(schema.assignments.disputedAt),
          // and() 忽略 undefined：不要求时不多加条件
          opts?.requireNotAbandoned
            ? isNull(schema.assignments.abandonedAt)
            : undefined,
          // #2657：同一 Job 上有 seq 更大且未放弃的 Assignment 时不许写
          newer === undefined
            ? undefined
            : notExists(
                db
                  .select({ one: sql`1` })
                  .from(newer)
                  .where(
                    and(
                      eq(newer.jobId, schema.assignments.jobId),
                      gt(newer.seq, schema.assignments.seq),
                      isNull(newer.abandonedAt),
                    ),
                  ),
              ),
        ),
      )
      .returning();
  }

  async listAssignments(): Promise<Assignment[]> {
    const rows = await this.db
      .select()
      .from(schema.assignments)
      .orderBy(schema.assignments.seq);
    return rows.map(assignmentFromRow);
  }

  async findAssignmentByPhotoRef(
    ref: string,
  ): Promise<Assignment | undefined> {
    // ref 形状不合法不查库（#3543）：与调用方（photos 路由）同一份
    // isValidPhotoRef 守卫，端口再挡一道。
    if (!isValidPhotoRef(ref)) return undefined;
    // 一条查询匹配五处引用（#3543，推翻 #236 的代拍板「不加端口、
    // 全表扫描就够」）：Check-in 照片两列、evidence.photoRefs（jsonb
    // 整体包含，键名与 evidenceToJson 的一致）、打回记录的 photoRefs /
    // evidencePhotoRefs（rejections jsonb 数组的元素级包含，旧数据缺
    // evidencePhotoRefs 键时包含判定为假，同调用方原 ?. 语义）。多条
    // 命中 ORDER BY seq LIMIT 1，与调用方原来的 .find（写入顺序）一致。
    const rows = await this.db
      .select()
      .from(schema.assignments)
      .where(
        or(
          eq(schema.assignments.beforePhotoRef, ref),
          sql`${ref}::text = ANY(${schema.assignments.beforePhotoRefs})`,
          sql`${schema.assignments.evidence} @> jsonb_build_object('photoRefs', jsonb_build_array(${ref}::text))`,
          sql`${schema.assignments.rejections} @> jsonb_build_array(jsonb_build_object('photoRefs', jsonb_build_array(${ref}::text)))`,
          sql`${schema.assignments.rejections} @> jsonb_build_array(jsonb_build_object('evidencePhotoRefs', jsonb_build_array(${ref}::text)))`,
        ),
      )
      .orderBy(schema.assignments.seq)
      .limit(1);
    return rows[0] === undefined ? undefined : assignmentFromRow(rows[0]);
  }

  async listAssignmentsForWorker(workerId: string) {
    // 形状非法的 userId 不查库（同 listInProgressAssignmentWindows）。
    if (!isPlausibleUserId(workerId)) return [];
    // 一条查询（#3299：getReliability 不再整表读取），排序与 fake 一致
    // （seq 升序 = 写入顺序）；任何状态（含 withdrawn / No-show 行）都在。
    const rows = await this.db
      .select()
      .from(schema.assignments)
      .where(eq(schema.assignments.workerId, workerId))
      .orderBy(schema.assignments.seq);
    return rows.map(assignmentFromRow);
  }

  async listAssignmentsForJobs(jobIds: readonly string[]) {
    // 形状非法的 id 先滤掉再去重（同 plausibleIds），空集合不查库。
    const plausible = plausibleIds(jobIds);
    if (plausible.length === 0) return [];
    // 一条查询（#3299：Grab 前置检查与 getAssignmentForJob 不再整表
    // 读取），排序与 fake 一致（seq 升序 = 写入顺序）；任何状态都在，
    // 走 assignments_job_id_seq_idx。
    const rows = await this.db
      .select()
      .from(schema.assignments)
      .where(inArray(schema.assignments.jobId, plausible))
      .orderBy(schema.assignments.seq);
    return rows.map(assignmentFromRow);
  }

  async listAssignmentsForWorkers(workerIds: readonly string[]) {
    // 形状非法的 id 先滤掉再去重（同 listAssignmentsForWorker 的
    // isPlausibleUserId 守卫与 plausibleIds 的去重口径），空集合不查库。
    const plausible = [...new Set(workerIds.filter(isPlausibleUserId))];
    if (plausible.length === 0) return [];
    // 一条查询（#3544：getReliabilities 不再整表读取），排序与 fake
    // 一致（seq 升序 = 写入顺序）；任何状态（含 withdrawn / No-show
    // 行）都在，走 assignments_worker_id_status_idx 的 worker_id 前缀。
    const rows = await this.db
      .select()
      .from(schema.assignments)
      .where(inArray(schema.assignments.workerId, plausible))
      .orderBy(schema.assignments.seq);
    return rows.map(assignmentFromRow);
  }

  async listAssignmentsByStatusOrIds(
    statuses: readonly AssignmentStatus[],
    ids: readonly string[],
  ) {
    // 形状非法的 id 先滤掉再去重（同 plausibleIds），两边都空不查库。
    const plausible = plausibleIds(ids);
    if (statuses.length === 0 && plausible.length === 0) return [];
    // 一条查询（#3540）：id 命中的行不受状态限制，OR 两侧同时命中的
    // 行只出现一次；排序与 fake 一致（seq 升序 = 写入顺序）。状态条件
    // 走 assignments_status_seq_idx（0126），id 条件走主键。
    const rows = await this.db
      .select()
      .from(schema.assignments)
      .where(
        or(
          statuses.length > 0
            ? inArray(schema.assignments.status, [...statuses])
            : undefined,
          plausible.length > 0
            ? inArray(schema.assignments.id, plausible)
            : undefined,
        ),
      )
      .orderBy(schema.assignments.seq);
    return rows.map(assignmentFromRow);
  }

  async listAssignmentsAcceptedBeforeOrIds(
    acceptedBefore: Date | undefined,
    ids: readonly string[],
  ) {
    // 形状非法的 id 先滤掉再去重（同 plausibleIds），两个条件都空不查库。
    const plausible = plausibleIds(ids);
    if (acceptedBefore === undefined && plausible.length === 0) return [];
    // 一条查询（#3540）：id 命中的行不受 acceptedBefore 限制，OR 两侧
    // 同时命中的行只出现一次；排序与 fake 一致（seq 升序 = 写入顺序）。
    // IS NOT NULL 显式写出：部分索引 assignments_accepted_at_idx（0126）
    // 的谓词要被查询条件蕴含，规划器才敢用它。
    const rows = await this.db
      .select()
      .from(schema.assignments)
      .where(
        or(
          acceptedBefore !== undefined
            ? and(
                isNotNull(schema.assignments.acceptedAt),
                lte(schema.assignments.acceptedAt, acceptedBefore),
              )
            : undefined,
          plausible.length > 0
            ? inArray(schema.assignments.id, plausible)
            : undefined,
        ),
      )
      .orderBy(schema.assignments.seq);
    return rows.map(assignmentFromRow);
  }

  async listAssignmentsForBonusMonth(opts: {
    from: Date;
    to: Date;
    ids: readonly string[];
    jobIds: readonly string[];
  }) {
    // 形状非法的 id 先滤掉再去重（同 plausibleIds，#325：含 NUL 的串 PG
    // 直接抛错），为空时对应条件写 undefined 不进 or。
    const ids = plausibleIds(opts.ids);
    const jobIds = plausibleIds(opts.jobIds);
    // 一条查询（#3545）：时间、id、jobId 三类条件 OR，同时命中的行只出
    // 现一次；排序与 fake 一致（seq 升序 = 写入顺序）。IS NOT NULL 显式
    // 写出：部分索引（0126 的 assignments_accepted_at_idx、0127 的
    // assignments_no_show_at_idx / assignments_abandoned_at_idx）的谓词
    // 要被查询条件蕴含，规划器才敢按 BitmapOr 逐条件走索引。
    const inMonth = (column: AnyPgColumn) =>
      and(
        isNotNull(column),
        gte(column, opts.from),
        lt(column, opts.to),
      );
    const rows = await this.db
      .select()
      .from(schema.assignments)
      .where(
        or(
          inMonth(schema.assignments.acceptedAt),
          inMonth(schema.assignments.noShowAt),
          inMonth(schema.assignments.abandonedAt),
          ids.length > 0
            ? inTextArray(schema.assignments.id, ids)
            : undefined,
          jobIds.length > 0
            ? inTextArray(schema.assignments.jobId, jobIds)
            : undefined,
        ),
      )
      .orderBy(schema.assignments.seq);
    return rows.map(assignmentFromRow);
  }

  async listOperatorJobsPage(opts: {
    filter: OperatorJobsFilter;
    limit: number;
    offset: number;
  }): Promise<{ jobs: Job[]; assignments: Assignment[]; total: number }> {
    assertOperatorJobsPageQuery(opts);
    // 排序与切页都在数据库里做（STR-015 压测：不再全量读进内存），一共
    // 三条查询，次数不随数据量增长（#1101）：count、本页 Job、本页 Job
    // 的 Assignment。inProgress 的「当前 Assignment」与 fake 的
    // currentAssignmentForJob 同口径（同 Job 最后一条 abandoned_at 为空
    // 的行），用相关子查询取；没有行时子查询返回 NULL，IN 结果为 NULL、
    // 不选——Job 是 grabbed 但当前行已 withdrawn / accepted 的不算。
    const inProgressStatuses = sql.join(
      IN_PROGRESS_STATUSES.map((status) => sql`${status}`),
      sql`, `,
    );
    let where: SQL | undefined;
    if (opts.filter === "open") {
      where = eq(schema.jobs.status, "open");
    } else if (opts.filter === "inProgress") {
      where = and(
        eq(schema.jobs.status, "grabbed"),
        sql`(select a.status from ${schema.assignments} a where a.job_id = ${schema.jobs.id} and a.abandoned_at is null order by a.seq desc limit 1) in (${inProgressStatuses})`,
      );
    }
    const counted = await this.db
      .select({ total: sql<string>`count(*)` })
      .from(schema.jobs)
      .where(where);
    const rows = await this.db
      .select()
      .from(schema.jobs)
      .where(where)
      // 发布时间倒序、id 升序（同秒稳定），对齐 fake 的排序。
      .orderBy(desc(schema.jobs.publishedAt), asc(schema.jobs.id))
      .limit(opts.limit)
      .offset(opts.offset);
    const jobs = rows.map(jobFromRow);
    const total = Number(counted[0]?.total ?? 0);
    // 本页没有 Job 时不查 assignments（inArray 空数组生成不了合法的
    // IN 列表），直接返回空。
    if (jobs.length === 0) {
      return { jobs, assignments: [], total };
    }
    const assignmentRows = await this.db
      .select()
      .from(schema.assignments)
      // 全部行（含 abandoned），#3087 的路由要重算 hasWorker。
      .where(
        inArray(
          schema.assignments.jobId,
          jobs.map((job) => job.id),
        ),
      )
      .orderBy(schema.assignments.seq);
    return {
      jobs,
      assignments: assignmentRows.map(assignmentFromRow),
      total,
    };
  }

  async listAutoGrabsSince(
    since: Date,
  ): Promise<Array<{ workerId: string; autoGrabbedAt: Date }>> {
    // 一条查询（#1101：查库次数不随数据量增长）：只取需要的两列，
    // NULL（手动 Grab）与 since 之前的都在 WHERE 里挡掉，边界当刻算
    // 在内（>=）。排序与 fake 一致（autoGrabbedAt 升序）。
    const rows = await this.db
      .select({
        workerId: schema.assignments.workerId,
        autoGrabbedAt: schema.assignments.autoGrabbedAt,
      })
      .from(schema.assignments)
      .where(
        and(
          isNotNull(schema.assignments.autoGrabbedAt),
          gte(schema.assignments.autoGrabbedAt, since),
        ),
      )
      .orderBy(schema.assignments.autoGrabbedAt, schema.assignments.seq);
    return rows.flatMap((row) =>
      row.autoGrabbedAt === null
        ? []
        : [{ workerId: row.workerId, autoGrabbedAt: row.autoGrabbedAt }],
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
    // 形状非法的 userId 不查库（同 getWorkerAvailability）。
    if (!isPlausibleUserId(workerId)) return [];
    // 一条查询（#1101：查库次数不随数据量增长）：join jobs 一次取标题
    // 与时间窗，不逐条 getJob；排序与 fake 一致（seq 升序 = 写入顺序）。
    const rows = await this.db
      .select({
        assignmentId: schema.assignments.id,
        jobId: schema.assignments.jobId,
        title: schema.jobs.title,
        timeWindowStart: schema.jobs.timeWindowStart,
        timeWindowEnd: schema.jobs.timeWindowEnd,
      })
      .from(schema.assignments)
      .innerJoin(schema.jobs, eq(schema.jobs.id, schema.assignments.jobId))
      .where(
        and(
          eq(schema.assignments.workerId, workerId),
          inArray(schema.assignments.status, [...IN_PROGRESS_STATUSES]),
        ),
      )
      .orderBy(schema.assignments.seq);
    return rows.map((row) => ({
      assignmentId: row.assignmentId,
      jobId: row.jobId,
      title: row.title,
      timeWindow: { start: row.timeWindowStart, end: row.timeWindowEnd },
    }));
  }

  async listAbandonedWorkers(
    jobIds: readonly string[],
  ): Promise<Array<{ jobId: string; workerId: string }>> {
    // 空 ids 不发 SQL：inArray 空数组生成不了合法的 IN 列表
    if (jobIds.length === 0) {
      return [];
    }
    // 一条查询（#1101：每轮调度规则只调一次，查库次数是常数）：只取
    // 两列，只认 abandoned_at 非 NULL、不认状态（免责退出与 Grab 后
    // 取消也是 withdrawn 但不算放弃）。不加索引——每轮一次、id 个数
    // 受 open Job 数约束，全表过滤足够。排序按 jobId、seq，确定性
    // 不依赖仓库返回顺序的调用方（建 Map）对顺序无要求。
    const rows = await this.db
      .select({
        jobId: schema.assignments.jobId,
        workerId: schema.assignments.workerId,
      })
      .from(schema.assignments)
      .where(
        and(
          inArray(schema.assignments.jobId, [...jobIds]),
          isNotNull(schema.assignments.abandonedAt),
        ),
      )
      .orderBy(schema.assignments.jobId, schema.assignments.seq);
    return rows;
  }

  async listOverdueGrabbedAssignments(
    now: Date,
  ): Promise<Array<{ assignment: Assignment; job: Job }>> {
    // 一条查询（#1101，口径见端口注释）：只做粗筛，宽限由规则再算。
    const rows = await this.db
      .select({ assignment: schema.assignments, job: schema.jobs })
      .from(schema.assignments)
      .innerJoin(schema.jobs, eq(schema.assignments.jobId, schema.jobs.id))
      .where(
        and(
          eq(schema.assignments.status, "grabbed"),
          isNull(schema.assignments.noShowAt),
          isNull(schema.assignments.abandonedAt),
          eq(schema.jobs.status, "grabbed"),
          lte(schema.jobs.timeWindowStart, now),
        ),
      )
      .orderBy(schema.assignments.seq);
    return rows.map((row) => ({
      assignment: assignmentFromRow(row.assignment),
      job: jobFromRow(row.job),
    }));
  }

  async listUnresolvedNoShows(): Promise<
    Array<{ assignment: Assignment; job: Job }>
  > {
    // 一条查询（#1101）：NOT EXISTS 排除同一 Job 上 seq 更大的行——Job
    // 重新放出、被别人 Grab 后旧的 No-show 行不再被选中（端口注释）。
    const newer = alias(schema.assignments, "newer_assignment");
    const rows = await this.db
      .select({ assignment: schema.assignments, job: schema.jobs })
      .from(schema.assignments)
      .innerJoin(schema.jobs, eq(schema.assignments.jobId, schema.jobs.id))
      .where(
        and(
          isNotNull(schema.assignments.noShowAt),
          isNull(schema.assignments.abandonedAt),
          eq(schema.jobs.status, "grabbed"),
          notExists(
            this.db
              .select({ one: sql`1` })
              .from(newer)
              .where(
                and(
                  eq(newer.jobId, schema.assignments.jobId),
                  gt(newer.seq, schema.assignments.seq),
                ),
              ),
          ),
        ),
      )
      .orderBy(schema.assignments.seq);
    return rows.map((row) => ({
      assignment: assignmentFromRow(row.assignment),
      job: jobFromRow(row.job),
    }));
  }

  async listLatestJobsForWorkers(
    ownerId: string,
    workerIds: readonly string[],
    orgIds: readonly string[] = [],
  ): Promise<Map<string, LatestJobForWorker>> {
    const result = new Map<string, LatestJobForWorker>();
    // ownerId 形状不合法按「没有 Job」处理，不发 SQL（同 getJob，#325：
    // 非法形状的 id 会让 PG 直接抛原始错误）。
    if (!isPlausibleId(ownerId)) {
      return result;
    }
    // workerIds 先滤掉形状不合法的再去重（#325）；滤完为空直接返回，
    // 不发 SQL（inArray 空数组生成不了合法的 IN 列表）。
    const ids = plausibleIds(workerIds);
    if (ids.length === 0) {
      return result;
    }
    // orgIds 也先滤掉形状不合法的（#325，#2263）；滤完为空时不拼
    // Organization 分支（inArray 空数组生成不了合法的 IN 列表），只按
    // 个人 Job 查。
    const orgs = orgIds.filter(isValidOrgId);
    // 一条查询（#1101：名单页一次取齐，查库次数不随 Worker 或 Job 数量
    // 增长）：DISTINCT ON (worker_id) 每位 Worker 留一条，排序 grabbed_at
    // 倒序、seq 倒序打平（seq 与写入顺序同序，即后 Grab 的赢）。
    const rows = await this.db
      .selectDistinctOn([schema.assignments.workerId], {
        workerId: schema.assignments.workerId,
        jobId: schema.assignments.jobId,
        title: schema.jobs.title,
        grabbedAt: schema.assignments.grabbedAt,
        requesterId: schema.assignments.requesterId,
      })
      .from(schema.assignments)
      .innerJoin(schema.jobs, eq(schema.assignments.jobId, schema.jobs.id))
      .where(this.ownedAssignmentsWhere(ownerId, ids, orgs))
      .orderBy(
        schema.assignments.workerId,
        desc(schema.assignments.grabbedAt),
        desc(schema.assignments.seq),
      );
    for (const row of rows) {
      result.set(row.workerId, {
        jobId: row.jobId,
        title: row.title,
        grabbedAt: row.grabbedAt,
        requesterId: row.requesterId,
      });
    }
    return result;
  }

  /**
   * listLatestJobsForWorkers / listLatestJobsForWorkersByOwner 共用的筛选
   * （口径同端口注释，两个方法不漂移）：abandoned_at IS NULL 且属于这些
   * Worker、归属这位 owner 的 Assignment——个人 Job（requester_id 是这位
   * owner），或本人发布的 Organization Job（#2263：requester_id 在调用方
   * 传入的 orgIds 里且 published_by 是这位 owner）。放弃的那条必须排除
   * （否则按 jobId 撤销标记会撤到别的 Worker）。orgIds 滤完为空时不拼
   * Organization 分支，只按个人 Job 查；三个参数都已由调用方过形状校验
   * 且非空。
   */
  private ownedAssignmentsWhere(
    ownerId: string,
    workerIds: string[],
    orgIds: string[],
  ): SQL | undefined {
    return and(
      isNull(schema.assignments.abandonedAt),
      inArray(schema.assignments.workerId, workerIds),
      orgIds.length > 0
        ? or(
            eq(schema.assignments.requesterId, ownerId),
            and(
              inArray(schema.assignments.requesterId, orgIds),
              eq(schema.jobs.publishedBy, ownerId),
            ),
          )
        : eq(schema.assignments.requesterId, ownerId),
    );
  }

  async listLatestJobsForWorkersByOwner(
    ownerId: string,
    workerIds: readonly string[],
    orgIds: readonly string[] = [],
  ): Promise<Map<string, Map<string, LatestJobForWorker>>> {
    const result = new Map<string, Map<string, LatestJobForWorker>>();
    // id 的形状校验同 listLatestJobsForWorkers（#325）：ownerId 不合法、
    // workerIds 滤完为空都按「没有 Job」处理，不发 SQL。
    if (!isPlausibleId(ownerId)) {
      return result;
    }
    const ids = plausibleIds(workerIds);
    if (ids.length === 0) {
      return result;
    }
    const orgs = orgIds.filter(isValidOrgId);
    // 一条查询（#1101：查库次数不随 Worker 或 Job 数量增长）：DISTINCT ON
    // (worker_id, requester_id) 每位 Worker 在每个所属方下各留一条，同一位
    // Worker 的个人单不挤掉企业那一方（#3896）。DISTINCT ON 的表达式必须
    // 是 ORDER BY 最左的几项，所以先按 worker_id、requester_id 排，再按
    // grabbed_at 倒序、seq 倒序打平（同旧方法：后 Grab 的赢）。
    const rows = await this.db
      .selectDistinctOn(
        [schema.assignments.workerId, schema.assignments.requesterId],
        {
          workerId: schema.assignments.workerId,
          jobId: schema.assignments.jobId,
          title: schema.jobs.title,
          grabbedAt: schema.assignments.grabbedAt,
          requesterId: schema.assignments.requesterId,
        },
      )
      .from(schema.assignments)
      .innerJoin(schema.jobs, eq(schema.assignments.jobId, schema.jobs.id))
      .where(this.ownedAssignmentsWhere(ownerId, ids, orgs))
      .orderBy(
        schema.assignments.workerId,
        schema.assignments.requesterId,
        desc(schema.assignments.grabbedAt),
        desc(schema.assignments.seq),
      );
    for (const row of rows) {
      let byOwner = result.get(row.workerId);
      if (byOwner === undefined) {
        byOwner = new Map();
        result.set(row.workerId, byOwner);
      }
      byOwner.set(row.requesterId, {
        jobId: row.jobId,
        title: row.title,
        grabbedAt: row.grabbedAt,
        requesterId: row.requesterId,
      });
    }
    return result;
  }

  async clearAssignmentLocations(
    ids: readonly string[],
    bands?: ReadonlyMap<string, { checkIn?: DistanceBand; evidence?: DistanceBand }>,
  ): Promise<number> {
    // 空 ids 不发 SQL：inArray 空数组生成不了合法的 IN 列表
    if (ids.length === 0) {
      return 0;
    }
    // 距离档（#3325 第 7 项，1/4）：bands 有条目时按 id 生成
    // CASE WHEN ... ELSE 原值 END，和置 NULL 的 8 列在同一条 UPDATE
    // 里写入。WHERE 只命中「8 列任一非 NULL」的行，所以已清过的行
    // 不会被覆盖；某相一个条目都没有时不往 set 里加该列，避免生成
    // 无 WHEN 的 CASE。CASE 里的 id 与 ids 一样先去重。
    const checkInWhens: SQL[] = [];
    const evidenceWhens: SQL[] = [];
    for (const id of new Set(ids)) {
      const band = bands?.get(id);
      if (band === undefined) {
        continue;
      }
      if (band.checkIn !== undefined) {
        checkInWhens.push(
          sql`when ${schema.assignments.id} = ${id} then ${band.checkIn}`,
        );
      }
      if (band.evidence !== undefined) {
        evidenceWhens.push(
          sql`when ${schema.assignments.id} = ${id} then ${band.evidence}`,
        );
      }
    }
    // 一条 UPDATE 把两组定位的 8 列全置 NULL（#462 定位保存期限）：
    // 条件带上「8 列任一非 NULL」，只统计原来确实有定位的行，
    // 所以重复调用影响 0 行、返回 0。其余字段一概不动。
    const rows = await this.db
      .update(schema.assignments)
      .set({
        checkInLat: null,
        checkInLng: null,
        checkInAccuracyM: null,
        checkInLocatedAt: null,
        evidenceLat: null,
        evidenceLng: null,
        evidenceAccuracyM: null,
        evidenceLocatedAt: null,
        ...(checkInWhens.length > 0
          ? {
              checkInDistanceBand: sql`case ${sql.join(checkInWhens, sql` `)} else ${schema.assignments.checkInDistanceBand} end`,
            }
          : {}),
        ...(evidenceWhens.length > 0
          ? {
              evidenceDistanceBand: sql`case ${sql.join(evidenceWhens, sql` `)} else ${schema.assignments.evidenceDistanceBand} end`,
            }
          : {}),
      })
      .where(
        and(
          inArray(schema.assignments.id, [...ids]),
          or(
            isNotNull(schema.assignments.checkInLat),
            isNotNull(schema.assignments.checkInLng),
            isNotNull(schema.assignments.checkInAccuracyM),
            isNotNull(schema.assignments.checkInLocatedAt),
            isNotNull(schema.assignments.evidenceLat),
            isNotNull(schema.assignments.evidenceLng),
            isNotNull(schema.assignments.evidenceAccuracyM),
            isNotNull(schema.assignments.evidenceLocatedAt),
          ),
        ),
      )
      .returning({ id: schema.assignments.id });
    return rows.length;
  }

  async saveRating(rating: NewRating): Promise<Rating> {
    try {
      const rows = await this.db
        .insert(schema.ratings)
        .values({
          id: crypto.randomUUID(),
          assignmentId: rating.assignmentId,
          raterSide: rating.raterSide,
          raterId: rating.raterId,
          rateeId: rating.rateeId,
          score: rating.score,
          createdAt: rating.createdAt,
        })
        .returning();
      return ratingFromRow(rows[0]);
    } catch (error) {
      // core 的 rateAssignment 先查后存，并发下同时插入靠
      // (assignment_id, rater_side) 唯一约束兜底，转成业务错误不冒
      // 500（同 organization_members_org_user_unique 的写法）。
      if (isUniqueViolationOn(error, "ratings_assignment_rater_side_unique")) {
        throw new RatingAlreadyExistsError();
      }
      throw error;
    }
  }

  async ratingSummaryFor(rateeId: string): Promise<{
    average: number | null;
    count: number;
  }> {
    // 调用方传来的 id 直接进来（同 getAssignment）：形状不对（含 NUL
    // 会让 PG 抛错的串）按「无评分」处理，不碰数据库。
    if (!isPlausibleId(rateeId)) {
      return { average: null, count: 0 };
    }
    // avg 返回 numeric 字符串、count 返回 bigint 字符串，都要转成
    // number 才能和内存 fake 一致（契约用例比对）。
    const rows = await this.db
      .select({
        average: sql<string | null>`avg(${schema.ratings.score})`,
        count: sql<string>`count(*)`,
      })
      .from(schema.ratings)
      .where(eq(schema.ratings.rateeId, rateeId));
    return {
      average: rows[0].average === null ? null : Number(rows[0].average),
      count: Number(rows[0].count),
    };
  }

  async ratingSummariesFor(
    rateeIds: readonly string[],
  ): Promise<Map<string, { average: number | null; count: number }>> {
    // 每个传入 id 都有一项：先全按无评分填满（重复 id 合并成一项；形状
    // 非法的 id 不进 SQL，同 ratingSummaryFor），有评分的用下面的结果覆盖。
    const out = new Map<string, { average: number | null; count: number }>();
    for (const rateeId of rateeIds) {
      out.set(rateeId, { average: null, count: 0 });
    }
    const plausible = plausibleIds(rateeIds);
    if (plausible.length === 0) {
      return out;
    }
    // 一条 GROUP BY 查询（#3299：抢单列表本页的 Requester 评分不再逐个
    // 查）。avg 返回 numeric 字符串、count 返回 bigint 字符串，都要转成
    // number 才能和内存 fake 一致（契约用例比对，写法同 ratingSummaryFor）。
    const rows = await this.db
      .select({
        rateeId: schema.ratings.rateeId,
        average: sql<string | null>`avg(${schema.ratings.score})`,
        count: sql<string>`count(*)`,
      })
      .from(schema.ratings)
      .where(inArray(schema.ratings.rateeId, plausible))
      .groupBy(schema.ratings.rateeId);
    for (const row of rows) {
      out.set(row.rateeId, {
        average: row.average === null ? null : Number(row.average),
        count: Number(row.count),
      });
    }
    return out;
  }

  async getRating(
    assignmentId: string,
    raterSide: RatingSide,
  ): Promise<Rating | undefined> {
    // 形状守卫（同 ratingSummaryFor，#588）：id / side 任一不过直接按
    // 「无评分」返回，不碰数据库（含 NUL 的串会让 PG 抛错）。
    if (!isPlausibleId(assignmentId) || !isRatingSide(raterSide)) {
      return undefined;
    }
    const rows = await this.db
      .select()
      .from(schema.ratings)
      .where(
        and(
          eq(schema.ratings.assignmentId, assignmentId),
          eq(schema.ratings.raterSide, raterSide),
        ),
      )
      .limit(1);
    // ratingFromRow 丢掉行里的其余列（如 seq），键与契约的 toEqual 对齐
    return rows[0] === undefined ? undefined : ratingFromRow(rows[0]);
  }

  async listTierRules(): Promise<TierRule[]> {
    const rows = await this.db.select().from(schema.tierRules);
    // 排序不靠 SQL：按 core 的 TIERS 顺序排（tier 是 text 主键，按码点
    // 排会得到 certified/newcomer/…，不是档位顺序），与内存 fake 一致。
    const byTier = new Map(rows.map((row) => [row.tier, tierRuleFromRow(row)]));
    return TIERS.flatMap((tier) => {
      const rule = byTier.get(tier);
      return rule === undefined ? [] : [rule];
    });
  }

  async saveTierRules(rules: TierRule[]): Promise<void> {
    // 先校验再落库：非法输入抛错时不碰现有规则（与 fake 一致）。
    // 校验保证恰好四档各一条，按主键 upsert 就是整体替换，不会留旧行。
    const validated = validateTierRules(rules);
    await this.db.transaction(async (tx) => {
      for (const rule of validated) {
        await tx
          .insert(schema.tierRules)
          .values(rule)
          .onConflictDoUpdate({ target: schema.tierRules.tier, set: rule });
      }
    });
  }

  async workerTierStats(workerId: string): Promise<WorkerTierStats> {
    // 调用方传来的 id 直接进来（同 ratingSummaryFor）：形状不对（含 NUL
    // 会让 PG 抛错的串）按零统计处理，不碰数据库。
    if (!isPlausibleId(workerId)) {
      return { completedJobs: 0, averageRating: null, ratingCount: 0 };
    }
    // count 返回 bigint 字符串，转成 number 才能和内存 fake 一致。
    const rows = await this.db
      .select({ completed: sql<string>`count(*)` })
      .from(schema.assignments)
      .where(
        and(
          eq(schema.assignments.workerId, workerId),
          eq(schema.assignments.status, "accepted"),
        ),
      );
    // #977：Tier 统计只算 Requester 给 Worker 的分（raterSide =
    // "requester"），不复用 ratingSummaryFor（那边不分 side）。avg 返回
    // numeric 字符串、count 返回 bigint 字符串，都转 number（写法同
    // ratingSummaryFor）。
    const ratings = await this.db
      .select({
        average: sql<string | null>`avg(${schema.ratings.score})`,
        count: sql<string>`count(*)`,
      })
      .from(schema.ratings)
      .where(
        and(
          eq(schema.ratings.rateeId, workerId),
          eq(schema.ratings.raterSide, "requester"),
        ),
      );
    return {
      completedJobs: Number(rows[0].completed),
      averageRating:
        ratings[0].average === null ? null : Number(ratings[0].average),
      ratingCount: Number(ratings[0].count),
    };
  }

  async listWorkerTierInputs(): Promise<WorkerTierInput[]> {
    // 固定四条查询（#1611），不随 Worker 数增长：有资料的人、完成单数、
    // 评分、Credential 各一条，在内存里按 userId 合并。分组查不到的人
    // （没有 accepted Assignment、没有评分、没有 Credential）按零统计、
    // 空数组，口径同 workerTierStats / listWorkerCredentials。
    return this.readWorkerTierInputs(undefined);
  }

  async listWorkerTierInputsFor(
    workerIds: readonly string[],
  ): Promise<WorkerTierInput[]> {
    // 空数组不发查询（同 getJobsByIds）：候选人为空时没有要读的人。
    if (workerIds.length === 0) {
      return [];
    }
    // 同样的四条查询，各按入参过滤（#3864）：只读这些人的资料、accepted
    // Assignment、评分、Credential，全平台有多少别人都不多读一行。
    return this.readWorkerTierInputs(workerIds);
  }

  /**
   * listWorkerTierInputs 与 listWorkerTierInputsFor 共用的读法（#3864）：
   * 四条查询与内存合并只写这一处，整表读与按 Worker 窄读的输出才逐字段
   * 一致。scope 为 undefined 时不滤（整表）；给了就四条都按它过滤。空
   * 数组由调用方早返回（inTextArray 不接空列表）。
   */
  private async readWorkerTierInputs(
    scope: readonly string[] | undefined,
  ): Promise<WorkerTierInput[]> {
    const only = (column: AnyPgColumn): SQL | undefined =>
      scope === undefined ? undefined : inTextArray(column, scope);
    const profileRows = await this.db
      .select({ userId: schema.workerProfiles.userId })
      .from(schema.workerProfiles)
      .where(only(schema.workerProfiles.userId))
      .orderBy(schema.workerProfiles.userId);
    const completedRows = await this.db
      .select({
        workerId: schema.assignments.workerId,
        completed: sql<string>`count(*)`,
      })
      .from(schema.assignments)
      .where(
        and(
          eq(schema.assignments.status, "accepted"),
          only(schema.assignments.workerId),
        ),
      )
      .groupBy(schema.assignments.workerId);
    // #977：只算 Requester 给 Worker 的分（raterSide = "requester"）。
    const ratingRows = await this.db
      .select({
        rateeId: schema.ratings.rateeId,
        average: sql<string | null>`avg(${schema.ratings.score})`,
        count: sql<string>`count(*)`,
      })
      .from(schema.ratings)
      .where(
        and(
          eq(schema.ratings.raterSide, "requester"),
          only(schema.ratings.rateeId),
        ),
      )
      .groupBy(schema.ratings.rateeId);
    // ORDER BY seq：同一 Worker 的记录按插入顺序（同 listWorkerCredentials）。
    const credentialRows = await this.db
      .select()
      .from(schema.workerCredentials)
      .where(only(schema.workerCredentials.workerId))
      .orderBy(schema.workerCredentials.seq);
    return mergeWorkerTierInputs(
      profileRows.map(({ userId }) => userId),
      completedRows,
      ratingRows,
      credentialRows,
    );
  }

  async appendLedgerEntry(entry: NewLedgerEntry): Promise<LedgerEntry> {
    const rows = await this.db
      .insert(schema.ledgerEntries)
      .values(ledgerValues(entry))
      .returning();
    return ledgerEntryFromRow(rows[0]);
  }

  async recordAdditionalBonus(
    input: NewAdditionalBonus,
  ): Promise<{ bonus: AdditionalBonus; entry: LedgerEntry }> {
    // Bonus 记录与账本条目在同一个数据库事务里落库（安全与部署约定：
    // 不能审计表落了记录而账本没记，或反过来；#1017）。账本条目由记录
    // id 派生（additionalBonusLedgerEntry），所以先插记录、拿 id 再记账。
    // 幂等键冲突（#1222）靠唯一索引兜底（多实例下先查后存挡不住并发），
    // 在事务外接住转成业务错误，第二笔整体回滚——必须 return await，
    // 直接 return transaction(...) 的话 catch 抓不到。
    try {
      return await this.db.transaction(async (tx) => {
        const bonusRows = await tx
          .insert(schema.additionalBonuses)
          .values({
            id: crypto.randomUUID(),
            workerId: input.workerId,
            amount: input.amount,
            reason: input.reason,
            operatorId: input.operatorId,
            createdAt: input.at,
            idempotencyKey: input.idempotencyKey ?? null,
          })
          .returning();
        const bonus = additionalBonusFromRow(bonusRows[0]);
        const entryRows = await tx
          .insert(schema.ledgerEntries)
          .values(ledgerValues(additionalBonusLedgerEntry(bonus)))
          .returning();
        return { bonus, entry: ledgerEntryFromRow(entryRows[0]) };
      });
    } catch (error) {
      // 唯一索引只在键非空时才可能撞（PG 唯一索引允许多个 NULL）。
      if (
        input.idempotencyKey != null &&
        isUniqueViolationOn(error, "additional_bonuses_idempotency_key_unique")
      ) {
        throw new AdditionalBonusDuplicateError(input.idempotencyKey);
      }
      throw error;
    }
  }

  async listLedgerEntries(): Promise<LedgerEntry[]> {
    const rows = await this.db
      .select()
      .from(schema.ledgerEntries)
      .orderBy(schema.ledgerEntries.seq);
    return rows.map(ledgerEntryFromRow);
  }

  async listLedgerEntriesForJob(jobId: string): Promise<LedgerEntry[]> {
    // 形状非法的 jobId 不查库（同 listAssignmentsForWorker 的守卫）。
    if (!isPlausibleId(jobId)) return [];
    // 一条查询（#3572：运营流水页不再整表读取），排序与 fake 一致
    // （seq 升序 = 写入顺序）；不带 jobId 的分录不匹配，走
    // ledger_entries_job_id_seq_idx。
    const rows = await this.db
      .select()
      .from(schema.ledgerEntries)
      .where(eq(schema.ledgerEntries.jobId, jobId))
      .orderBy(schema.ledgerEntries.seq);
    return rows.map(ledgerEntryFromRow);
  }

  async listLedgerEntriesForJobs(
    jobIds: readonly string[],
  ): Promise<LedgerEntry[]> {
    // 形状非法的 id 先滤掉再去重（同 plausibleIds），空集合不查库。
    const plausible = plausibleIds(jobIds);
    if (plausible.length === 0) return [];
    // 一条查询（#3572），排序与 fake 一致（seq 升序 = 写入顺序），
    // 走 ledger_entries_job_id_seq_idx。
    const rows = await this.db
      .select()
      .from(schema.ledgerEntries)
      .where(inTextArray(schema.ledgerEntries.jobId, plausible))
      .orderBy(schema.ledgerEntries.seq);
    return rows.map(ledgerEntryFromRow);
  }

  async listLedgerEntriesForAccounts(
    accounts: readonly string[],
  ): Promise<LedgerEntry[]> {
    // 账户名含 FEE、BONUS 等固定名（见 app/core/ledger.ts），不做 id
    // 形状过滤，只去重，空集合不查库。
    const wanted = [...new Set(accounts)];
    if (wanted.length === 0) return [];
    // 一条查询用 OR（#3574：拆两次查再合并会重复、乱序），排序与 fake
    // 一致（seq 升序 = 写入顺序），from、to 两列分别走
    // ledger_entries_from_account_seq_idx / ledger_entries_to_account_seq_idx。
    const rows = await this.db
      .select()
      .from(schema.ledgerEntries)
      .where(
        or(
          inArray(schema.ledgerEntries.fromAccount, wanted),
          inArray(schema.ledgerEntries.toAccount, wanted),
        ),
      )
      .orderBy(schema.ledgerEntries.seq);
    return rows.map(ledgerEntryFromRow);
  }

  async listGuaranteeRefundEntriesBetween(
    from: Date,
    to: Date,
  ): Promise<LedgerEntry[]> {
    // 口径见端口注释（#3863）。from_account 等值走现有的
    // ledger_entries_from_account_seq_idx，窗口与其余条件在读到的行上
    // 过滤：本票不加迁移、没有按时间的索引，GUARANTEE 的 from 侧历史
    // 条目仍要过一遍，但 to = GUARANTEE 的 Recovery 记回不再读，传回
    // 调用方的只剩窗口内的行。窗口用 gte / lt，不是 lte。
    const rows = await this.db
      .select()
      .from(schema.ledgerEntries)
      .where(
        and(
          eq(schema.ledgerEntries.fromAccount, "GUARANTEE"),
          like(schema.ledgerEntries.toAccount, "REQUESTER:%"),
          isNotNull(schema.ledgerEntries.jobId),
          gte(schema.ledgerEntries.at, from),
          lt(schema.ledgerEntries.at, to),
        ),
      )
      .orderBy(schema.ledgerEntries.seq);
    return rows.map(ledgerEntryFromRow);
  }

  async listGatewayRefundEntryIds(): Promise<Set<string>> {
    // 三路再合并：差额记录与退款记录都可能单独存在（#1036）；拆分路径
    // 只写 parts，合计到分录金额的也算已处理（#2088）——parts 那路按
    // 分录聚合后和 ledger_entries 的金额比，分录查无的比不出来、不进
    // 集合。三条都是全表聚合，查询次数不随分录数增长（#1101）
    const refunded = await this.db
      .select({ ledgerEntryId: schema.gatewayRefunds.ledgerEntryId })
      .from(schema.gatewayRefunds)
      // 已作废的行不算已处理（#2342）：分录要回到待派发重新发
      .where(isNull(schema.gatewayRefunds.voidedAt));
    const shortfalls = await this.db
      .select({
        ledgerEntryId: schema.gatewayRefundShortfalls.ledgerEntryId,
      })
      .from(schema.gatewayRefundShortfalls);
    const partsFull = await this.db
      .select({ ledgerEntryId: schema.gatewayRefundParts.ledgerEntryId })
      .from(schema.gatewayRefundParts)
      // 已作废的 part 不算已处理（#2343）：分录要回到待派发重新发
      .where(isNull(schema.gatewayRefundParts.voidedAt))
      .innerJoin(
        schema.ledgerEntries,
        eq(schema.ledgerEntries.id, schema.gatewayRefundParts.ledgerEntryId),
      )
      .groupBy(
        schema.gatewayRefundParts.ledgerEntryId,
        // id 是主键、amount 函数依赖于它，但 PG 只对分组列本身的表推断
        // 函数依赖，跨表的要一起列进 GROUP BY
        schema.ledgerEntries.amount,
      )
      .having(
        sql`sum(${schema.gatewayRefundParts.amount}) >= ${schema.ledgerEntries.amount}`,
      );
    return new Set(
      [...refunded, ...shortfalls, ...partsFull].map(
        (row) => row.ledgerEntryId,
      ),
    );
  }

  async listPendingRefundEntries(
    limit: number,
    now?: Date,
  ): Promise<(LedgerEntry & { jobId: string })[]> {
    // 与 fake 同口径：时间非法（#3634）先拒，不发 SQL
    validateRefundDispatchListNow(now);
    // 与 fake 同口径：不是正整数就什么都不派发，不发 SQL
    if (!Number.isInteger(limit) || limit <= 0) {
      return [];
    }
    // 一条 SQL（#1014）：按条件查待派发的退款分录，不再全表读账本和
    // gateway_refunds。条件集中在 pendingRefundEntryConditions（#3298
    // 起 claimJobRefundedNotice 共用同一份），seq 有唯一索引，按它排序
    // 取前 limit 条
    const entries = schema.ledgerEntries;
    // 退避中的 Job（#3634）：有任一分录 next_attempt_at > now 的 Job 整体
    // 排除（退避行按 Job 存冗余的 job_id，同一 PaymentIntent 的其他分录
    // 一起暂停），在查询阶段做——退避中的分录不占 limit 名额，也不会
    // 占满名额误报 stalled。不在这里动 pendingRefundEntryConditions：
    // claimJobRefundedNotice 复用它，加进去会把退避中的分录当成已处理、
    // 提前发 jobRefunded 通知
    const where =
      now === undefined
        ? pendingRefundEntryConditions()
        : and(
            pendingRefundEntryConditions(),
            sql`not exists (select 1 from ${schema.refundDispatchAttempts} where ${schema.refundDispatchAttempts.jobId} = ${entries.jobId} and ${schema.refundDispatchAttempts.nextAttemptAt} > ${now})`,
          );
    const rows = await this.db
      .select()
      .from(entries)
      .where(where)
      .orderBy(entries.seq)
      .limit(limit);
    return rows.flatMap((row) =>
      // where 里已过滤 job_id is not null，这里只是把类型上的可空收窄掉
      row.jobId === null
        ? []
        : [{ ...ledgerEntryFromRow(row), jobId: row.jobId }],
    );
  }

  async recordRefundDispatchAttempt(input: {
    ledgerEntryId: string;
    jobId: string;
    nextAttemptAt: Date;
    errorKind: string;
    at: Date;
    balanceRetryNUsed?: number;
  }): Promise<{ attempts: number }> {
    // 校验与 fake 共用同一份（写在碰库之前）：被拒时不写任何状态
    validateRefundDispatchAttemptInput(input);
    // 一条语句完成「累加并覆盖」：没有行插入 attempts = 1，已有行在
    // 原次数上 +1（不是照 excluded 的 1 覆盖，那会重置次数），并覆盖
    // 下次时间、错误类别与更新时刻，返回累加后的次数给调用方算下一次
    // 退避间隔、判断是否超限转失败
    const rows = await this.db
      .insert(schema.refundDispatchAttempts)
      .values({
        ledgerEntryId: input.ledgerEntryId,
        jobId: input.jobId,
        attempts: 1,
        nextAttemptAt: input.nextAttemptAt,
        lastErrorKind: input.errorKind,
        // 余额不足的换键计数（#3776）：没有行时是「用的那把 + 1」，不是
        // 余额不足从 0 起
        balanceRetryN:
          input.balanceRetryNUsed === undefined
            ? 0
            : input.balanceRetryNUsed + 1,
        updatedAt: input.at,
      })
      .onConflictDoUpdate({
        target: schema.refundDispatchAttempts.ledgerEntryId,
        set: {
          // SET 里的表名限定引用的是已有行（不是 excluded 的新值）
          attempts: sql`${schema.refundDispatchAttempts.attempts} + 1`,
          jobId: input.jobId,
          nextAttemptAt: input.nextAttemptAt,
          lastErrorKind: input.errorKind,
          // 按用的那把键取大，不在已有的计数上 +1（见端口注释：并发的
          // 过期进程拿到旧键的余额不足，不能把计数推过没试过的键）；不
          // 是余额不足就不进 SET，原样保留
          ...(input.balanceRetryNUsed === undefined
            ? {}
            : {
                balanceRetryN: sql`GREATEST(${schema.refundDispatchAttempts.balanceRetryN}, ${input.balanceRetryNUsed + 1})`,
              }),
          updatedAt: input.at,
        },
      })
      .returning({ attempts: schema.refundDispatchAttempts.attempts });
    const row = rows[0];
    if (row === undefined) {
      // on conflict do update 命中或插入总有一行返回；走到这里说明
      // 返回形状变了，显式失败而不是谎报次数
      throw new Error("recordRefundDispatchAttempt: no row returned");
    }
    return { attempts: row.attempts };
  }

  async getRefundDispatchAttempt(
    ledgerEntryId: string,
  ): Promise<RefundDispatchAttempt | null> {
    const rows = await this.db
      .select(refundDispatchAttemptColumns)
      .from(schema.refundDispatchAttempts)
      .where(
        eq(schema.refundDispatchAttempts.ledgerEntryId, ledgerEntryId),
      )
      .limit(1);
    const row = rows[0];
    if (row === undefined || row.nextAttemptAt === null) {
      return null;
    }
    // last_error_kind 是 text 列、record 时必写非空串；类型上的可空收窄掉
    return {
      attempts: row.attempts,
      nextAttemptAt: row.nextAttemptAt,
      lastErrorKind: row.lastErrorKind ?? "",
      balanceRetryN: row.balanceRetryN,
    };
  }

  async listRefundDispatchAttempts(
    ledgerEntryIds: readonly string[],
  ): Promise<Map<string, RefundDispatchAttempt>> {
    // 非法 id 的整理见 plausibleIds（同 listGatewayRefundReplayHolds）
    const plausible = plausibleIds(ledgerEntryIds);
    const result = new Map<string, RefundDispatchAttempt>();
    if (plausible.length === 0) {
      return result;
    }
    // 一条 SQL（#1101）：主键就是 ledger_entry_id，一条分录至多一行
    const rows = await this.db
      .select(refundDispatchAttemptColumns)
      .from(schema.refundDispatchAttempts)
      .where(
        inArray(schema.refundDispatchAttempts.ledgerEntryId, plausible),
      );
    for (const row of rows) {
      // 与 get 同口径：没有下次时间的行按没记过处理，不返回；错误类别是
      // text 列、record 时必写非空串，类型上的可空收窄掉
      if (row.nextAttemptAt === null) {
        continue;
      }
      result.set(row.ledgerEntryId, {
        attempts: row.attempts,
        nextAttemptAt: row.nextAttemptAt,
        lastErrorKind: row.lastErrorKind ?? "",
        balanceRetryN: row.balanceRetryN,
      });
    }
    return result;
  }

  async clearRefundDispatchAttempt(ledgerEntryId: string): Promise<void> {
    // 行不存在时删 0 行，与 fake 的 delete 同口径，不抛错
    await this.db
      .delete(schema.refundDispatchAttempts)
      .where(
        eq(schema.refundDispatchAttempts.ledgerEntryId, ledgerEntryId),
      );
  }

  async claimJobRefundedNotice(
    jobId: string,
    expectedReferences?: readonly string[],
  ): Promise<string | null> {
    // 一条语句完成（#3432）：取该 Job 当前 seq 最大的退款分录（只有形状
    // 条件加 job_id）当键，带「还有待派发分录就不插」的 not exists，主键
    // (job_id, last_entry_id) 原子去重，同键并发只有一方插入成功。判断
    // 与占位在同一条语句里，READ COMMITTED 下也不会被中间提交进来的新
    // 分录插开。子查询不取别名：内外层都叫 ledger_entries，条件里的列
    // 名限定到最近的同名表，内层条件自然落在待派发的那一行上；内外层
    // 用 jobId 参数关联，不需要引用外层列
    //
    // reference 条件（#3985，registeredReferenceConditions）：传了集合时
    // 加进同一条语句，和待派发判断用同一个快照——调用方读集合与这次占位
    // 之间提交进来的登记，这里一定看得到、占不到位，不会按旧集合提前发。
    // 占不到位就是这一轮漏发：已接受的代价，宁可漏发不可提前发。数组用
    // 一个 text[] 绑定参数（同 inTextArray）。undefined 在 sql 模板里是
    // 空片段：不传时语句与以前完全一样（派发轮末不传）
    const referenceConditions =
      expectedReferences === undefined
        ? undefined
        : registeredReferenceConditions(jobId, expectedReferences);
    const inserted = await this.db.execute(sql`
      insert into ${schema.jobRefundedNotices} (job_id, last_entry_id, created_at)
      select ${schema.ledgerEntries.jobId}, ${schema.ledgerEntries.id}, now()
        from ${schema.ledgerEntries}
        where ${schema.ledgerEntries.jobId} = ${jobId}
          and ${refundEntryShapeConditions()}
          and not exists (
            select 1 from ${schema.ledgerEntries}
              where ${schema.ledgerEntries.jobId} = ${jobId}
                and ${pendingRefundEntryConditions()}
          )
          ${referenceConditions}
        order by ${schema.ledgerEntries.seq} desc
        limit 1
      on conflict do nothing
      returning last_entry_id
    `);
    const row = inserted.rows[0];
    if (row === undefined) {
      return null;
    }
    // last_entry_id 是 text 列，返回行里一定是字符串
    return typeof row.last_entry_id === "string" ? row.last_entry_id : null;
  }

  async markJobRefundedNoticeFailed(
    jobId: string,
    lastEntryId: string,
  ): Promise<void> {
    // 只标「已占位且尚未标失败」的：重复标记保留第一次的 failed_at，
    // list 的顺序才稳定（同一失败占位不会因为重试被排到队尾）；键不
    // 存在时 0 行更新，什么都不写
    await this.db
      .update(schema.jobRefundedNotices)
      .set({ failedAt: sql`now()` })
      .where(
        and(
          eq(schema.jobRefundedNotices.jobId, jobId),
          eq(schema.jobRefundedNotices.lastEntryId, lastEntryId),
          isNull(schema.jobRefundedNotices.failedAt),
        ),
      );
  }

  async listFailedJobRefundedNotices(
    limit: number,
  ): Promise<{ jobId: string; lastEntryId: string }[]> {
    // 先标失败的先重发；failed_at 精度到微秒，同一时刻并列时靠
    // job_id、last_entry_id 定序，结果稳定
    const rows = await this.db
      .select({
        jobId: schema.jobRefundedNotices.jobId,
        lastEntryId: schema.jobRefundedNotices.lastEntryId,
      })
      .from(schema.jobRefundedNotices)
      .where(isNotNull(schema.jobRefundedNotices.failedAt))
      .orderBy(
        asc(schema.jobRefundedNotices.failedAt),
        asc(schema.jobRefundedNotices.jobId),
        asc(schema.jobRefundedNotices.lastEntryId),
      )
      .limit(limit);
    return rows;
  }

  async reclaimJobRefundedNotice(
    jobId: string,
    lastEntryId: string,
  ): Promise<boolean> {
    // 单条条件 UPDATE：只清 failed_at 非空的行，RETURNING 判是否清到。
    // 行锁保证并发进程恰好一个清到（true），其余拿到 0 行（false），
    // 不会重复发；键不存在或没标失败同样是 0 行。failed_at 清回 NULL
    // 后键仍在表里，claimJobRefundedNotice 不会把它当新占位再占一次
    const reclaimed = await this.db
      .update(schema.jobRefundedNotices)
      .set({ failedAt: null })
      .where(
        and(
          eq(schema.jobRefundedNotices.jobId, jobId),
          eq(schema.jobRefundedNotices.lastEntryId, lastEntryId),
          isNotNull(schema.jobRefundedNotices.failedAt),
        ),
      )
      .returning({ jobId: schema.jobRefundedNotices.jobId });
    return reclaimed.length === 1;
  }

  async listGatewayRefunds(): Promise<GatewayRefundRecord[]> {
    const rows = await this.db
      .select()
      .from(schema.gatewayRefunds)
      // 已作废的行不算已发出的退款（#2342）
      .where(isNull(schema.gatewayRefunds.voidedAt))
      // 顺序不是契约的一部分（端口注释写明），这里只保证结果稳定：
      // created_at 精度到毫秒，同一毫秒的记录按分录 id 排（表上没有
      // 主键，#2342）
      .orderBy(
        asc(schema.gatewayRefunds.createdAt),
        asc(schema.gatewayRefunds.ledgerEntryId),
      );
    return rows.map((row) => ({
      ledgerEntryId: row.ledgerEntryId,
      jobId: row.jobId,
      paymentIntentId: row.paymentIntentId,
      amount: row.amount,
      reference: row.reference,
      createdAt: row.createdAt,
    }));
  }

  async recordGatewayRefund(record: GatewayRefundRecord): Promise<void> {
    // 同一 ledgerEntryId 已有未作废记录时重复落记录幂等（ON CONFLICT
    // DO NOTHING 只对未作废行的部分唯一索引生效，#2342），对齐内存
    // fake 的 Map 写入语义；作废后再落写出的是一条新记录
    await this.db
      .insert(schema.gatewayRefunds)
      .values({
        ledgerEntryId: record.ledgerEntryId,
        jobId: record.jobId,
        paymentIntentId: record.paymentIntentId,
        amount: record.amount,
        reference: record.reference,
        createdAt: record.createdAt ?? new Date(),
      })
      .onConflictDoNothing({
        target: schema.gatewayRefunds.ledgerEntryId,
        where: sql`voided_at is null`,
      });
  }

  async voidGatewayRefund(input: GatewayRefundVoidInput): Promise<boolean> {
    // 作废与作废记录在同一个事务里（#2342）：条件 UPDATE 只命中该分录
    // 未作废、reference 等于传入退款号的那条（部分唯一索引保证未作废
    // 行至多一条），影响行数为 1 才追加作废记录；gateway_refunds 没有
    // 匹配行时再找该分录未作废的 parts（#2343，Top-up 拆分路径），作废
    // 记录的金额取 part 金额。两处都命中 0 行（退款号不匹配、已作废、
    // 本来就没发过）时几张表都不写、返回 false。并发作废同一行：后到
    // 的 UPDATE 等锁、醒来后按已提交的新值重判条件，voided_at 已非空、
    // 命中 0 行，作废记录也只会有一条。
    try {
      return await this.db.transaction(async (tx) => {
        // 已线下转账登记的分录不可作废（#3055，存储层兜底）：该笔已视为
        // 结清，refunds 与 parts 两条路径一起挡在事务开头。事务里的这个
        // SELECT 不加行锁，登记与作废的互斥靠调用方的 exclusive("advance")
        // （PG 实现是 advisory 锁），这里的检查只兜底，不同
        // voidGatewayRefund 自身的并发口径（那是行锁 + 条件重估）
        const offline = await tx
          .select({ one: sql`1` })
          .from(schema.guaranteeOfflineTransfers)
          .where(
            eq(
              schema.guaranteeOfflineTransfers.ledgerEntryId,
              input.ledgerEntryId,
            ),
          )
          .limit(1);
        if (offline.length > 0) {
          return false;
        }
        const voided = await tx
          .update(schema.gatewayRefunds)
          .set({ voidedAt: input.at })
          .where(
            and(
              eq(schema.gatewayRefunds.ledgerEntryId, input.ledgerEntryId),
              eq(schema.gatewayRefunds.reference, input.refundId),
              isNull(schema.gatewayRefunds.voidedAt),
            ),
          )
          .returning({
            amount: schema.gatewayRefunds.amount,
            createdAt: schema.gatewayRefunds.createdAt,
          });
        if (voided.length === 1) {
          const record = voided[0]!;
          await tx.insert(schema.gatewayRefundVoids).values({
            id: crypto.randomUUID(),
            ledgerEntryId: input.ledgerEntryId,
            refundId: input.refundId,
            amount: record.amount,
            refundedAt: record.createdAt,
            operatorId: input.operatorId,
            reason: input.reason,
            at: input.at,
          });
          return true;
        }
        // 拆分路径（Top-up）的退款号只落在 gateway_refund_parts：同一
        // 事务里对 parts 做同样的条件 UPDATE，命中 1 行才写作废记录
        const voidedParts = await tx
          .update(schema.gatewayRefundParts)
          .set({ voidedAt: input.at })
          .where(
            and(
              eq(schema.gatewayRefundParts.ledgerEntryId, input.ledgerEntryId),
              eq(schema.gatewayRefundParts.reference, input.refundId),
              isNull(schema.gatewayRefundParts.voidedAt),
            ),
          )
          .returning({
            amount: schema.gatewayRefundParts.amount,
            createdAt: schema.gatewayRefundParts.createdAt,
          });
        if (voidedParts.length === 0) {
          return false;
        }
        // 同一分录多条未作废 part 共用一个退款号是数据异常（#2359 代理
        // 验收补充）：抛错让事务回滚，不能改了 voided_at 却不写作废记录
        if (voidedParts.length > 1) {
          throw new Error(
            "voidGatewayRefund: multiple active gateway_refund_parts share this refund id",
          );
        }
        const part = voidedParts[0]!;
        await tx.insert(schema.gatewayRefundVoids).values({
          id: crypto.randomUUID(),
          ledgerEntryId: input.ledgerEntryId,
          refundId: input.refundId,
          amount: part.amount,
          refundedAt: part.createdAt,
          operatorId: input.operatorId,
          reason: input.reason,
          at: input.at,
        });
        return true;
      });
    } catch (error) {
      // 作废记录带着 Operator 填的 reason，其他写库错误的 message /
      // stack 会带上它——剥掉，#1307 的红线。
      throw redactedDbError("voidGatewayRefund", error);
    }
  }

  async recordGatewayRefundShortfall(
    record: GatewayRefundShortfallRecord,
  ): Promise<void> {
    // 同一 ledgerEntryId 重复写幂等（onConflictDoNothing 保留第一次），
    // 对齐内存 fake 的 Map 写入语义
    await this.db
      .insert(schema.gatewayRefundShortfalls)
      .values({
        ledgerEntryId: record.ledgerEntryId,
        jobId: record.jobId,
        paymentIntentId: record.paymentIntentId,
        entryAmount: record.entryAmount,
        refundedAmount: record.refundedAmount,
        shortfall: record.shortfall,
        createdAt: new Date(),
      })
      .onConflictDoNothing();
  }

  async listGatewayRefundOutcomes(jobIds: readonly string[]): Promise<{
    refunds: GatewayRefundRecord[];
    shortfalls: GatewayRefundShortfallRecord[];
  }> {
    // 非法 id 的整理见 plausibleIds：脏 id（含 NUL 的串会让 PG 抛
    // invalid byte sequence 的 500）按查无处理；整理后为空就不发 SQL，
    // inArray 空数组也生成不了合法的 IN 列表
    const plausible = plausibleIds(jobIds);
    if (plausible.length === 0) {
      return { refunds: [], shortfalls: [] };
    }
    // 两张表各一条查询（#1101 查库次数约定：不随全表数据量增长），
    // 排序理由同 listGatewayRefunds——顺序不是契约的一部分。退款行按
    // 退款号 LEFT JOIN gateway_refund_events（refund_id 是主键、一个
    // 退款号只有一行，join 不会把一笔退款变成多行，#2946）带上网关
    // 最新状态，没有事件行时 status 为 null、不放键。
    const events = schema.gatewayRefundEvents;
    const refundRows = await this.db
      .select({ refund: schema.gatewayRefunds, eventStatus: events.status })
      .from(schema.gatewayRefunds)
      .leftJoin(events, eq(events.refundId, schema.gatewayRefunds.reference))
      .where(
        and(
          inArray(schema.gatewayRefunds.jobId, plausible),
          // 已作废的行不算已发出的退款（#2342）
          isNull(schema.gatewayRefunds.voidedAt),
        ),
      )
      .orderBy(
        asc(schema.gatewayRefunds.createdAt),
        asc(schema.gatewayRefunds.ledgerEntryId),
      );
    const shortfallRows = await this.db
      .select()
      .from(schema.gatewayRefundShortfalls)
      .where(inArray(schema.gatewayRefundShortfalls.jobId, plausible))
      .orderBy(
        asc(schema.gatewayRefundShortfalls.createdAt),
        asc(schema.gatewayRefundShortfalls.ledgerEntryId),
      );
    return {
      refunds: refundRows.map((row) => ({
        ledgerEntryId: row.refund.ledgerEntryId,
        jobId: row.refund.jobId,
        paymentIntentId: row.refund.paymentIntentId,
        amount: row.refund.amount,
        reference: row.refund.reference,
        createdAt: row.refund.createdAt,
        // 没有事件行时不放键，与 fake 的返回形状一致（契约用 toEqual 比较）
        ...(row.eventStatus === null ? {} : { gatewayStatus: row.eventStatus }),
      })),
      shortfalls: shortfallRows.map((row) => ({
        ledgerEntryId: row.ledgerEntryId,
        jobId: row.jobId,
        paymentIntentId: row.paymentIntentId,
        entryAmount: row.entryAmount,
        refundedAmount: row.refundedAmount,
        shortfall: row.shortfall,
      })),
    };
  }

  async recordGatewayRefundPart(
    record: GatewayRefundPartRecord,
  ): Promise<GatewayRefundPartRecord> {
    // 同一 (ledgerEntryId, paymentIntentId) 重复落记录幂等：保留第一次
    // 的记录，返回已落的那条（对齐内存 fake 的 Map 写入语义）。冲突
    // 目标只算未作废行（ON CONFLICT 的 where 必须复现部分唯一索引的
    // 谓词，#2343），作废后同一组键写出的是一条新记录。竞态下
    // onConflictDoNothing 只返回空数组，再按两列查出未作废的那条
    const rows = await this.db
      .insert(schema.gatewayRefundParts)
      .values({
        ledgerEntryId: record.ledgerEntryId,
        jobId: record.jobId,
        paymentIntentId: record.paymentIntentId,
        amount: record.amount,
        reference: record.reference,
        createdAt: record.createdAt,
      })
      .onConflictDoNothing({
        target: [
          schema.gatewayRefundParts.ledgerEntryId,
          schema.gatewayRefundParts.paymentIntentId,
        ],
        where: sql`voided_at is null`,
      })
      .returning();
    if (rows.length > 0) {
      return gatewayRefundPartFromRow(rows[0]);
    }
    const existing = await this.db
      .select()
      .from(schema.gatewayRefundParts)
      .where(
        and(
          eq(
            schema.gatewayRefundParts.ledgerEntryId,
            record.ledgerEntryId,
          ),
          eq(
            schema.gatewayRefundParts.paymentIntentId,
            record.paymentIntentId,
          ),
          // 兜底只找未作废的行（#2343）：查到的是作废行时新插入一定
          // 成功过，走不到这里
          isNull(schema.gatewayRefundParts.voidedAt),
        ),
      );
    if (existing.length === 0) {
      throw new Error(
        `gateway_refund_parts: neither inserted nor found for ${record.ledgerEntryId}/${record.paymentIntentId}`,
      );
    }
    return gatewayRefundPartFromRow(existing[0]);
  }

  async listGatewayRefundParts(
    jobIds: readonly string[],
  ): Promise<GatewayRefundPartRecord[]> {
    // 非法 id 的整理见 plausibleIds（同 listGatewayRefundOutcomes）：
    // 整理后为空就不发 SQL
    const plausible = plausibleIds(jobIds);
    if (plausible.length === 0) {
      return [];
    }
    // 一条查询（#1101 查库次数约定）；顺序不是契约的一部分。已作废的
    // part 不返回（#2343），同 gateway_refunds 的 listGatewayRefunds。
    // part 按退款号 LEFT JOIN gateway_refund_events 带上网关最新状态
    //（#2946，同 listGatewayRefundOutcomes：refund_id 是主键，join 不
    // 变多行），没有事件行时不放 gatewayStatus。
    const events = schema.gatewayRefundEvents;
    const rows = await this.db
      .select({ part: schema.gatewayRefundParts, eventStatus: events.status })
      .from(schema.gatewayRefundParts)
      .leftJoin(events, eq(events.refundId, schema.gatewayRefundParts.reference))
      .where(
        and(
          inArray(schema.gatewayRefundParts.jobId, plausible),
          isNull(schema.gatewayRefundParts.voidedAt),
        ),
      )
      .orderBy(
        asc(schema.gatewayRefundParts.createdAt),
        asc(schema.gatewayRefundParts.ledgerEntryId),
        asc(schema.gatewayRefundParts.paymentIntentId),
      );
    return rows.map((row) => ({
      ...gatewayRefundPartFromRow(row.part),
      ...(row.eventStatus === null ? {} : { gatewayStatus: row.eventStatus }),
    }));
  }

  async findGatewayRefundJobId(
    reference: string,
  ): Promise<string | undefined> {
    // 非法形状的退款号按查无处理、不发 SQL（含 NUL 的串会让 PG 抛 500，
    // 同 listVoidableGatewayRefunds 的 jobId 口径）
    if (!isPlausibleId(reference)) {
      return undefined;
    }
    // 原路径在前、拆分路径在后，两张表各一次查询（#1101：次数不随表
    // 数据量增长）；只认未作废的行（#2342）——作废的退款号视为查无，
    // 分录已回到待派发。reference 不是两条表的主键，limit 1 兜底
    const [refundRow] = await this.db
      .select({ jobId: schema.gatewayRefunds.jobId })
      .from(schema.gatewayRefunds)
      .where(
        and(
          eq(schema.gatewayRefunds.reference, reference),
          isNull(schema.gatewayRefunds.voidedAt),
        ),
      )
      .limit(1);
    if (refundRow !== undefined) {
      return refundRow.jobId;
    }
    const [partRow] = await this.db
      .select({ jobId: schema.gatewayRefundParts.jobId })
      .from(schema.gatewayRefundParts)
      .where(
        and(
          eq(schema.gatewayRefundParts.reference, reference),
          isNull(schema.gatewayRefundParts.voidedAt),
        ),
      )
      .limit(1);
    return partRow?.jobId;
  }

  async listVoidableGatewayRefunds(
    jobId: string,
  ): Promise<VoidableGatewayRefund[]> {
    // 非法形状的 id 按查无处理、不发 SQL（含 NUL 的串会让 PG 抛 500）
    if (!isPlausibleId(jobId)) {
      return [];
    }
    // 一条 SQL（#1101）：refunds 与 parts 两路 UNION ALL，均按 job_id
    // 过滤、均跳过已作废的行（#2343），各自按退款号 LEFT JOIN
    // gateway_refund_events（refund_id 是主键、一个退款号只有一行，存
    // 的就是最新状态，不用 LATERAL）取状态，没有事件时为 null。两路都
    // 用 NOT EXISTS 排除已线下转账登记的分录（#3055）：该笔已视为结清，
    // 不再进可作废候选。顺序不是契约的一部分。
    const events = schema.gatewayRefundEvents;
    const offline = schema.guaranteeOfflineTransfers;
    const refunds = this.db
      .select({
        ledgerEntryId: schema.gatewayRefunds.ledgerEntryId,
        refundId: schema.gatewayRefunds.reference,
        amount: schema.gatewayRefunds.amount,
        createdAt: schema.gatewayRefunds.createdAt,
        status: events.status,
      })
      .from(schema.gatewayRefunds)
      .leftJoin(events, eq(events.refundId, schema.gatewayRefunds.reference))
      .where(
        and(
          eq(schema.gatewayRefunds.jobId, jobId),
          isNull(schema.gatewayRefunds.voidedAt),
          notExists(
            this.db
              .select({ one: sql`1` })
              .from(offline)
              .where(
                eq(offline.ledgerEntryId, schema.gatewayRefunds.ledgerEntryId),
              ),
          ),
        ),
      );
    const parts = this.db
      .select({
        ledgerEntryId: schema.gatewayRefundParts.ledgerEntryId,
        refundId: schema.gatewayRefundParts.reference,
        amount: schema.gatewayRefundParts.amount,
        createdAt: schema.gatewayRefundParts.createdAt,
        status: events.status,
      })
      .from(schema.gatewayRefundParts)
      .leftJoin(events, eq(events.refundId, schema.gatewayRefundParts.reference))
      .where(
        and(
          eq(schema.gatewayRefundParts.jobId, jobId),
          isNull(schema.gatewayRefundParts.voidedAt),
          notExists(
            this.db
              .select({ one: sql`1` })
              .from(offline)
              .where(
                eq(offline.ledgerEntryId, schema.gatewayRefundParts.ledgerEntryId),
              ),
          ),
        ),
      );
    const rows = await unionAll(refunds, parts);
    return rows.map((row) => ({
      ledgerEntryId: row.ledgerEntryId,
      refundId: row.refundId,
      amount: row.amount,
      createdAt: row.createdAt,
      status: row.status,
    }));
  }

  async recordGuaranteeOfflineTransfer(
    input: GuaranteeOfflineTransfer,
  ): Promise<"recorded" | "alreadyRecorded"> {
    // 同一分录只能登记一次（#3055）：UNIQUE 冲突（含并发——多实例下先查
    // 后存挡不住，靠唯一约束兜底）幂等映射为 alreadyRecorded，不报错、
    // 不写第二行，第一笔原样保留。amount > 0 由 CHECK 兜底；其余写库
    // 错误剥掉参数再抛（bank_reference / note 是自由文本，不进日志，
    // #1307 的红线）。
    try {
      await this.db.insert(schema.guaranteeOfflineTransfers).values({
        id: crypto.randomUUID(),
        ledgerEntryId: input.ledgerEntryId,
        jobId: input.jobId,
        amount: input.amount,
        transferDate: input.transferDate,
        bankReference: input.bankReference,
        note: input.note,
        operatorId: input.operatorId,
        at: input.at,
      });
      return "recorded";
    } catch (error) {
      if (
        isUniqueViolationOn(
          error,
          "guarantee_offline_transfers_ledger_entry_id_unique",
        )
      ) {
        return "alreadyRecorded";
      }
      throw redactedDbError("recordGuaranteeOfflineTransfer", error);
    }
  }

  async listGuaranteeOfflineTransfers(
    jobIds: readonly string[],
  ): Promise<GuaranteeOfflineTransfer[]> {
    // 非法 id 的整理见 plausibleIds（同 listGatewayRefundVoidedReferences）：
    // 脏 id（含 NUL 的串会让 PG 抛 500）按查无处理；整理后为空就不发
    // SQL，inArray 空数组也生成不了合法的 IN 列表。一条 SQL（#1101）。
    const plausible = plausibleIds(jobIds);
    if (plausible.length === 0) {
      return [];
    }
    const rows = await this.db
      .select()
      .from(schema.guaranteeOfflineTransfers)
      .where(inArray(schema.guaranteeOfflineTransfers.jobId, plausible));
    return rows.map((row) => ({
      ledgerEntryId: row.ledgerEntryId,
      jobId: row.jobId,
      amount: row.amount,
      transferDate: row.transferDate,
      bankReference: row.bankReference,
      note: row.note,
      operatorId: row.operatorId,
      at: row.at,
    }));
  }

  async listGatewayRefundVoidedReferences(
    ledgerEntryIds: readonly string[],
  ): Promise<Map<string, Set<string>>> {
    // 非法 id 的整理见 plausibleIds（同 listGatewayRefundOutcomes）：脏 id
    // （含 NUL 的串会让 PG 抛 500）按查无处理；整理后为空就不发 SQL，
    // inArray 空数组也生成不了合法的 IN 列表
    const plausible = plausibleIds(ledgerEntryIds);
    const result = new Map<string, Set<string>>();
    if (plausible.length === 0) {
      return result;
    }
    // 一条 SQL（#1101）：gateway_refund_voids 同时存原路径与拆分路径的
    // 作废记录（#2276 拍板：只追加不删行），同一分录多行时归组进一个集合
    const rows = await this.db
      .select({
        ledgerEntryId: schema.gatewayRefundVoids.ledgerEntryId,
        refundId: schema.gatewayRefundVoids.refundId,
      })
      .from(schema.gatewayRefundVoids)
      .where(inArray(schema.gatewayRefundVoids.ledgerEntryId, plausible));
    for (const row of rows) {
      const refundIds = result.get(row.ledgerEntryId);
      if (refundIds) {
        refundIds.add(row.refundId);
      } else {
        result.set(row.ledgerEntryId, new Set([row.refundId]));
      }
    }
    return result;
  }

  async listGatewayRefundReplayHolds(
    ledgerEntryIds: readonly string[],
  ): Promise<Map<string, GatewayRefundReplayHold>> {
    // 非法 id 的整理见 plausibleIds（同 listGatewayRefundVoidedReferences）
    const plausible = plausibleIds(ledgerEntryIds);
    const result = new Map<string, GatewayRefundReplayHold>();
    if (plausible.length === 0) {
      return result;
    }
    // 一条 SQL（#1101）：主键就是 ledger_entry_id，一条分录至多一行
    const rows = await this.db
      .select({
        ledgerEntryId: schema.gatewayRefundReplayHolds.ledgerEntryId,
        refundId: schema.gatewayRefundReplayHolds.refundId,
        alertedAt: schema.gatewayRefundReplayHolds.alertedAt,
        nextAttemptAt: schema.gatewayRefundReplayHolds.nextAttemptAt,
        attempts: schema.gatewayRefundReplayHolds.attempts,
      })
      .from(schema.gatewayRefundReplayHolds)
      .where(inArray(schema.gatewayRefundReplayHolds.ledgerEntryId, plausible));
    for (const row of rows) {
      result.set(row.ledgerEntryId, row);
    }
    return result;
  }

  async saveGatewayRefundReplayHold(
    hold: GatewayRefundReplayHold,
  ): Promise<void> {
    // 按主键 upsert：已有行整行覆盖。分录不存在时外键拒绝（不先查一次
    // 再写，省一条查询）
    await this.db
      .insert(schema.gatewayRefundReplayHolds)
      .values({
        ledgerEntryId: hold.ledgerEntryId,
        refundId: hold.refundId,
        alertedAt: hold.alertedAt,
        nextAttemptAt: hold.nextAttemptAt,
        attempts: hold.attempts,
      })
      .onConflictDoUpdate({
        target: schema.gatewayRefundReplayHolds.ledgerEntryId,
        set: {
          refundId: hold.refundId,
          alertedAt: hold.alertedAt,
          nextAttemptAt: hold.nextAttemptAt,
          attempts: hold.attempts,
        },
      });
  }

  async countGatewayRefundVoids(
    ledgerEntryIds: readonly string[],
  ): Promise<Map<string, GatewayRefundVoidCounts>> {
    // 非法 id 的整理见 plausibleIds（同 listGatewayRefundVoidedReferences）
    const plausible = plausibleIds(ledgerEntryIds);
    const result = new Map<string, GatewayRefundVoidCounts>();
    if (plausible.length === 0) {
      return result;
    }
    // 一条 SQL（#1101）：按（分录, 退款号）归组数 gateway_refund_voids
    // 行（同一退款号作废两次算 2），再在内存里把每组归到路径 / 来源：
    // 标量子查询按（分录, 退款号）在 gateway_refund_parts 里取该 part 的
    // payment_intent_id（作废行留在表上、同样能取到，走
    // gateway_refund_parts_reference_idx），取不到的归原路径 refunds。
    // 子查询 limit 1 保证每行作废只归一处——普通 join 再 count 会在同
    // 一退款号有多条 part 时把次数翻倍（#2359 的数据异常口径，#3697）
    const rows = await this.db
      .select({
        ledgerEntryId: schema.gatewayRefundVoids.ledgerEntryId,
        paymentIntentId: sql<
          string | null
        >`(select p.payment_intent_id from ${schema.gatewayRefundParts} p where p.ledger_entry_id = ${schema.gatewayRefundVoids.ledgerEntryId} and p.reference = ${schema.gatewayRefundVoids.refundId} limit 1)`,
        voids: sql<number>`count(*)`,
      })
      .from(schema.gatewayRefundVoids)
      .where(inArray(schema.gatewayRefundVoids.ledgerEntryId, plausible))
      .groupBy(
        schema.gatewayRefundVoids.ledgerEntryId,
        schema.gatewayRefundVoids.refundId,
      );
    for (const row of rows) {
      const counts = result.get(row.ledgerEntryId) ?? {
        refunds: 0,
        parts: new Map<string, number>(),
      };
      if (row.paymentIntentId !== null) {
        counts.parts.set(
          row.paymentIntentId,
          (counts.parts.get(row.paymentIntentId) ?? 0) + Number(row.voids),
        );
      } else {
        counts.refunds += Number(row.voids);
      }
      result.set(row.ledgerEntryId, counts);
    }
    return result;
  }

  async recordGatewayRefundEvent(
    input: GatewayRefundEventInput,
  ): Promise<GatewayRefundEventWriteResult> {
    // 先 INSERT … ON CONFLICT DO NOTHING 再锁行读旧值（#1996）：同一退款号
    // 的两个首次事件并发到达时，后到方的 INSERT 会等先到方提交，然后什么
    // 也不插（返回空），再 FOR UPDATE 锁住先到方已提交的行、读出它的
    // status——两边不会都拿到 previousStatus undefined，后到方的覆盖也
    // 走下面同一条带守卫的 UPDATE。UPDATE 只改 status / updated_at
    // （origin / amount / payment_intent_id 首次写入后不改），守卫三条
    // （状态只前进，REF-040）：已是 failed / canceled（终态）的不再改回
    // 别的状态；已存 succeeded 后晚到的 pending / requires_action 不覆盖
    // （Stripe 的 event.created 只精确到秒，同一秒到达的事件不能按
    // 「相等时后到者覆盖」盖掉已存的 succeeded）；事件时间早于已存的
    // updated_at 的（Stripe webhook 不保证顺序，迟到的旧事件）不覆盖新
    // 状态。三种情况行都原样不动，previousStatus 照常给出存储里的值。
    return this.db.transaction(async (tx) => {
      const inserted = await tx
        .insert(schema.gatewayRefundEvents)
        .values({
          refundId: input.refundId,
          paymentIntentId: input.paymentIntentId,
          amount: input.amount,
          origin: input.origin,
          status: input.status,
          recordedAt: input.at,
          updatedAt: input.at,
        })
        .onConflictDoNothing({ target: schema.gatewayRefundEvents.refundId })
        .returning({ refundId: schema.gatewayRefundEvents.refundId });
      if (inserted.length > 0) {
        return { previousStatus: undefined, status: input.status };
      }
      const previous = await tx
        .select({ status: schema.gatewayRefundEvents.status })
        .from(schema.gatewayRefundEvents)
        .where(eq(schema.gatewayRefundEvents.refundId, input.refundId))
        .for("update");
      // 入参是 pending 类状态时追加「已存 succeeded 不覆盖」：新状态在
      // JS 里就能确定，条件按入参拼进 UPDATE 的 WHERE，与行锁一起保证
      // 多实例下并发 webhook 的原子判定，不在锁外拿读出的值判断
      const latePending =
        input.status === "pending" || input.status === "requires_action";
      const updated = await tx
        .update(schema.gatewayRefundEvents)
        .set({ status: input.status, updatedAt: input.at })
        .where(
          and(
            eq(schema.gatewayRefundEvents.refundId, input.refundId),
            sql`${schema.gatewayRefundEvents.status} not in ('failed', 'canceled')`,
            lte(schema.gatewayRefundEvents.updatedAt, input.at),
            ...(latePending
              ? [sql`${schema.gatewayRefundEvents.status} <> 'succeeded'`]
              : []),
          ),
        )
        .returning({ status: schema.gatewayRefundEvents.status });
      // 行已在锁内（FOR UPDATE），UPDATE 没改到就是被守卫挡住，存储里仍是旧值
      const previousStatus = previous[0]?.status;
      const status = updated[0]?.status ?? previousStatus;
      if (status === undefined) {
        // INSERT 撞冲突却读不到行：只有行被并发删除才会出现，这张表没有删除路径
        throw new Error("gateway_refund_events row vanished during upsert");
      }
      return { previousStatus, status };
    });
  }

  async listGatewayRefundEvents(): Promise<GatewayRefundEventRecord[]> {
    // 顺序不是契约的一部分（端口注释写明），按 updatedAt 再按退款号排，
    // 与内存 fake 同口径，结果稳定
    const rows = await this.db
      .select()
      .from(schema.gatewayRefundEvents)
      .orderBy(
        asc(schema.gatewayRefundEvents.updatedAt),
        asc(schema.gatewayRefundEvents.refundId),
      );
    return rows.map((row) => ({
      refundId: row.refundId,
      paymentIntentId: row.paymentIntentId,
      amount: row.amount,
      origin: row.origin,
      status: row.status,
      recordedAt: row.recordedAt,
      updatedAt: row.updatedAt,
    }));
  }

  async listExternalGatewayRefundEvents(
    paymentIntentIds: readonly string[],
  ): Promise<GatewayRefundEventRecord[]> {
    // 非法 id 的整理见 plausibleIds（同 listGatewayRefundOutcomes）：
    // 整理后为空就不发 SQL，inArray 空数组也生成不了合法的 IN 列表
    const plausible = plausibleIds(paymentIntentIds);
    if (plausible.length === 0) {
      return [];
    }
    // 一条查询（#1101 查库次数约定：次数不随全表数据量增长），不加索
    // 引、不加迁移（#3127：本 Job 差额分录的 PI 至多几笔）。顺序不是
    // 契约的一部分，按 updatedAt 再按退款号排，与内存 fake 同口径
    const rows = await this.db
      .select()
      .from(schema.gatewayRefundEvents)
      .where(
        and(
          eq(schema.gatewayRefundEvents.origin, "external"),
          inArray(schema.gatewayRefundEvents.paymentIntentId, plausible),
        ),
      )
      .orderBy(
        asc(schema.gatewayRefundEvents.updatedAt),
        asc(schema.gatewayRefundEvents.refundId),
      );
    return rows.map((row) => ({
      refundId: row.refundId,
      paymentIntentId: row.paymentIntentId,
      amount: row.amount,
      origin: row.origin,
      status: row.status,
      recordedAt: row.recordedAt,
      updatedAt: row.updatedAt,
    }));
  }

  async registerExternalRefund(
    input: ExternalRefundRegistration,
  ): Promise<ExternalRefundRegistrationResult> {
    // 先在事务里逐项查冲突再插入（普通 INSERT，不用 ON CONFLICT DO
    // NOTHING——那是派发规则的幂等语义，这里冲突要报出来）。并发时两边
    // 都可能先查过：后到的那边撞 refund_id 唯一约束或 gateway_refunds
    // 的部分唯一索引，事务整体回滚，同样映射成两种结果，不冒成 500。
    try {
      return await this.db.transaction(async (tx) => {
        const takenByRegistration = await tx
          .select({ id: schema.gatewayRefundRegistrations.id })
          .from(schema.gatewayRefundRegistrations)
          .where(eq(schema.gatewayRefundRegistrations.refundId, input.refundId))
          .limit(1);
        const takenByDispatch = await tx
          .select({ id: schema.gatewayRefunds.ledgerEntryId })
          .from(schema.gatewayRefunds)
          .where(eq(schema.gatewayRefunds.reference, input.refundId))
          .limit(1);
        // 拆分路径（Top-up）的退款号只落在 gateway_refund_parts
        const takenBySplit = await tx
          .select({ id: schema.gatewayRefundParts.ledgerEntryId })
          .from(schema.gatewayRefundParts)
          .where(eq(schema.gatewayRefundParts.reference, input.refundId))
          .limit(1);
        if (
          takenByRegistration.length > 0 ||
          takenByDispatch.length > 0 ||
          takenBySplit.length > 0
        ) {
          return { ok: false, reason: "duplicateRefundId" } as const;
        }
        const recorded = await tx.execute(sql`
          select 1 from ${schema.gatewayRefunds}
            where ${schema.gatewayRefunds.ledgerEntryId} = ${input.ledgerEntryId}
              and ${schema.gatewayRefunds.voidedAt} is null
          union all
          select 1 from ${schema.gatewayRefundShortfalls}
            where ${schema.gatewayRefundShortfalls.ledgerEntryId} = ${input.ledgerEntryId}
          union all
          select 1 from ${schema.gatewayRefundParts}
            where ${schema.gatewayRefundParts.ledgerEntryId} = ${input.ledgerEntryId}
              and ${schema.gatewayRefundParts.voidedAt} is null
          limit 1
        `);
        if (recorded.rows.length > 0) {
          return { ok: false, reason: "alreadyRecorded" } as const;
        }
        await tx.insert(schema.gatewayRefundRegistrations).values({
          id: crypto.randomUUID(),
          ledgerEntryId: input.ledgerEntryId,
          jobId: input.jobId,
          paymentIntentId: input.paymentIntentId,
          amount: input.amount,
          refundId: input.refundId,
          reason: input.reason,
          operatorId: input.operatorId,
          at: input.at,
        });
        await tx.insert(schema.gatewayRefunds).values({
          ledgerEntryId: input.ledgerEntryId,
          jobId: input.jobId,
          paymentIntentId: input.paymentIntentId,
          amount: input.amount,
          reference: input.refundId,
          createdAt: input.at,
        });
        if (input.shortfall !== undefined) {
          await tx.insert(schema.gatewayRefundShortfalls).values({
            ledgerEntryId: input.ledgerEntryId,
            jobId: input.jobId,
            paymentIntentId: input.paymentIntentId,
            entryAmount: input.shortfall.entryAmount,
            refundedAmount: input.shortfall.refundedAmount,
            shortfall: input.shortfall.shortfall,
            createdAt: input.at,
          });
        }
        return { ok: true } as const;
      });
    } catch (error) {
      if (
        isUniqueViolationOn(
          error,
          "gateway_refund_registrations_refund_id_unique",
        )
      ) {
        return { ok: false, reason: "duplicateRefundId" };
      }
      if (
        // 同一分录的未作废行已有记录（部分唯一索引，#2342 起不再有主键）
        isUniqueViolationOn(error, "gateway_refunds_active_entry_unique") ||
        isUniqueViolationOn(error, "gateway_refund_shortfalls_pkey")
      ) {
        return { ok: false, reason: "alreadyRecorded" };
      }
      // 其他写库错误（如分录不存在撞外键）的 message / stack 带着全部查询
      // 参数，其中有 Operator 填的 reason——剥掉，#1307 的红线。
      throw redactedDbError("registerExternalRefund", error);
    }
  }

  async registerExternalRefundPart(
    input: ExternalRefundRegistration,
  ): Promise<ExternalRefundRegistrationResult> {
    // 预检与冲突映射照 registerExternalRefund，落库的表换成
    // gateway_refund_parts（#2096）：同一分录不同 PaymentIntent 的已有
    // part 不算冲突（拆分路径本来就是逐笔来源登记），同一 (分录, PI)
    // 撞主键、或分录已有 gateway_refunds / 差额（原路径已整条退过）
    // 才是 alreadyRecorded。
    try {
      return await this.db.transaction(async (tx) => {
        const takenByRegistration = await tx
          .select({ id: schema.gatewayRefundRegistrations.id })
          .from(schema.gatewayRefundRegistrations)
          .where(eq(schema.gatewayRefundRegistrations.refundId, input.refundId))
          .limit(1);
        const takenByDispatch = await tx
          .select({ id: schema.gatewayRefunds.ledgerEntryId })
          .from(schema.gatewayRefunds)
          .where(eq(schema.gatewayRefunds.reference, input.refundId))
          .limit(1);
        const takenBySplit = await tx
          .select({ id: schema.gatewayRefundParts.ledgerEntryId })
          .from(schema.gatewayRefundParts)
          .where(eq(schema.gatewayRefundParts.reference, input.refundId))
          .limit(1);
        if (
          takenByRegistration.length > 0 ||
          takenByDispatch.length > 0 ||
          takenBySplit.length > 0
        ) {
          return { ok: false, reason: "duplicateRefundId" } as const;
        }
        const recorded = await tx.execute(sql`
          select 1 from ${schema.gatewayRefunds}
            where ${schema.gatewayRefunds.ledgerEntryId} = ${input.ledgerEntryId}
              and ${schema.gatewayRefunds.voidedAt} is null
          union all
          select 1 from ${schema.gatewayRefundShortfalls}
            where ${schema.gatewayRefundShortfalls.ledgerEntryId} = ${input.ledgerEntryId}
          union all
          select 1 from ${schema.gatewayRefundParts}
            where ${schema.gatewayRefundParts.ledgerEntryId} = ${input.ledgerEntryId}
              and ${schema.gatewayRefundParts.paymentIntentId} = ${input.paymentIntentId}
              and ${schema.gatewayRefundParts.voidedAt} is null
          limit 1
        `);
        if (recorded.rows.length > 0) {
          return { ok: false, reason: "alreadyRecorded" } as const;
        }
        // 已有 parts 合计加上这笔不能超过分录金额（同 registerExternalRefund
        // 的 any-record 检查同一道理）：校验在锁外、写库在锁内，中间被
        // 派发规则抢先拆满时，登记不能把同一笔分录再退一遍。分录查无
        // （金额比不了）不在这里挡，交给插入撞外键。
        const entryRow = await tx
          .select({ amount: schema.ledgerEntries.amount })
          .from(schema.ledgerEntries)
          .where(eq(schema.ledgerEntries.id, input.ledgerEntryId))
          .limit(1);
        if (entryRow.length > 0) {
          const partsSoFar = await tx
            .select({
              total: sql<number>`coalesce(sum(${schema.gatewayRefundParts.amount}), 0)::int`,
            })
            .from(schema.gatewayRefundParts)
            .where(
              and(
                eq(
                  schema.gatewayRefundParts.ledgerEntryId,
                  input.ledgerEntryId,
                ),
                // 作废的 part 不占已退金额（#2343）：作废后还能拆到这笔 PI
                isNull(schema.gatewayRefundParts.voidedAt),
              ),
            );
          if (
            (partsSoFar[0]?.total ?? 0) + input.amount >
            entryRow[0]!.amount
          ) {
            return { ok: false, reason: "alreadyRecorded" } as const;
          }
        }
        await tx.insert(schema.gatewayRefundRegistrations).values({
          id: crypto.randomUUID(),
          ledgerEntryId: input.ledgerEntryId,
          jobId: input.jobId,
          paymentIntentId: input.paymentIntentId,
          amount: input.amount,
          refundId: input.refundId,
          reason: input.reason,
          operatorId: input.operatorId,
          at: input.at,
        });
        await tx.insert(schema.gatewayRefundParts).values({
          ledgerEntryId: input.ledgerEntryId,
          jobId: input.jobId,
          paymentIntentId: input.paymentIntentId,
          amount: input.amount,
          reference: input.refundId,
          createdAt: input.at,
        });
        return { ok: true } as const;
      });
    } catch (error) {
      if (
        isUniqueViolationOn(
          error,
          "gateway_refund_registrations_refund_id_unique",
        )
      ) {
        return { ok: false, reason: "duplicateRefundId" };
      }
      // 复合主键已换成部分唯一索引（0086 迁移，#2343），冲突映射跟上
      if (
        isUniqueViolationOn(
          error,
          "gateway_refund_parts_active_unique",
        )
      ) {
        return { ok: false, reason: "alreadyRecorded" };
      }
      // 其他写库错误（如分录不存在撞外键）的 message / stack 带着全部查询
      // 参数，其中有 Operator 填的 reason——剥掉，#1307 的红线。
      throw redactedDbError("registerExternalRefundPart", error);
    }
  }

  async listRegistrableRefundEntries(
    jobId: string,
  ): Promise<RegistrableRefundEntry[]> {
    // 非法形状的 id 按查无处理、不发 SQL（含 NUL 的串会让 PG 抛 500）
    if (!isPlausibleId(jobId)) {
      return [];
    }
    // 一条 SQL（#1101）：按 job_id 过滤账本，三张记录表用 NOT EXISTS
    // 按主键 / 外键列排除，查库次数不随全表数据量增长。拆分路径的判断
    // 照资金来源的口径（effectiveTopUpSql，#3779）：该 Job 有已生效
    // （applied_at 不为空、状态是 applied 或 refunded）、落了 PI、
    // applied_at 不晚于分录 at 的 Top-up——不能拿「有没有 parts」判断，
    // 拆分路径第一笔还没落记录时没有 parts。生效后标成 refunded 的
    // Top-up 仍算（updated_at 已被改掉，不能再用它比时间）。
    // 原路径维持旧口径：三张表任一有记录就排除（parts 只会出自拆分
    // 路径，真出现就是脏数据，整条排除等人工）；拆分路径只排除
    // gateway_refunds / 差额，parts 合计到分录金额（含超出的脏数据）
    // 的排除，没满额的带着已登记 / 剩余金额留在候选里。
    const entries = schema.ledgerEntries;
    // 外层列必须写死表名：drizzle 在 select 字段里渲染列引用时不带表名，
    // 子查询里的 "job_id" = "job_id" 会解析成 top_ups 自己的列（恒真），
    // 库里任何一张 Job 有已生效 Top-up 就把所有分录判成拆分路径（#2305
    // 代理验收）。内层列不带表名时按最内层作用域解析，落在子查询的表上。
    const outerJobId = sql.raw('"ledger_entries"."job_id"');
    const outerAt = sql.raw('"ledger_entries"."at"');
    const outerId = sql.raw('"ledger_entries"."id"');
    const splitPath = sql`exists (
      select 1 from ${schema.topUps}
      where ${schema.topUps.jobId} = ${outerJobId}
        and ${effectiveTopUpSql()}
        and ${schema.topUps.paymentIntentId} is not null
        and ${schema.topUps.appliedAt} <= ${outerAt}
    )`;
    const partsTotal = sql<number>`coalesce((
      select sum(${schema.gatewayRefundParts.amount}) from ${schema.gatewayRefundParts}
      where ${schema.gatewayRefundParts.ledgerEntryId} = ${outerId}
        and ${schema.gatewayRefundParts.voidedAt} is null
    ), 0)::int`;
    const rows = await this.db
      .select({
        id: entries.id,
        amount: entries.amount,
        at: entries.at,
        memo: entries.memo,
        fromAccount: entries.fromAccount,
        split: splitPath,
        registered: partsTotal,
      })
      .from(entries)
      .where(
        and(
          eq(entries.jobId, jobId),
          sql`${entries.toAccount} like 'REQUESTER:%'`,
          or(
            sql`${entries.fromAccount} like 'SECURED:%'`,
            eq(entries.fromAccount, "FEE"),
            eq(entries.fromAccount, PAYMENT_FEE_ACCOUNT),
          ),
          // 作废的行不算已处理（#2342）：分录回到可登记的候选里
          sql`not exists (select 1 from ${schema.gatewayRefunds} where ${schema.gatewayRefunds.ledgerEntryId} = ${entries.id} and ${schema.gatewayRefunds.voidedAt} is null)`,
          sql`not exists (select 1 from ${schema.gatewayRefundShortfalls} where ${schema.gatewayRefundShortfalls.ledgerEntryId} = ${entries.id})`,
          // 作废的 part 不算已登记（#2343）：作废后分录回到可登记的候选
          sql`((${splitPath} and ${partsTotal} < ${entries.amount}) or (not ${splitPath} and not exists (select 1 from ${schema.gatewayRefundParts} where ${schema.gatewayRefundParts.ledgerEntryId} = ${entries.id} and ${schema.gatewayRefundParts.voidedAt} is null)))`,
        ),
      )
      .orderBy(entries.seq);
    // source 按 from 账户判定（where 已把 fromAccount 限到 SECURED:% /
    // FEE / PAYMENT_FEE），映射与内存实现共用 refundEntrySource。
    return rows.map((row) => ({
      id: row.id,
      amount: row.amount,
      at: row.at,
      memo: row.memo,
      source: refundEntrySource(row.fromAccount),
      path: row.split ? ("split" as const) : ("original" as const),
      registeredAmount: row.split ? row.registered : 0,
      remainingAmount: row.amount - (row.split ? row.registered : 0),
    }));
  }

  async recordRecoveryAction(
    action: NewRecoveryAction,
    entry?: NewLedgerEntry,
  ): Promise<RecoveryAction> {
    // 处理记录与账本条目在同一个数据库事务里落库（ADR 0012；安全与部署
    // 约定：不能记录落了而账没记，或反过来）。任一步失败整体回滚——
    // 调用方在 Payout 的 advisory lock 里调用，这里不需要再拿锁。催收中
    // 不传 entry、只落记录。
    return this.db.transaction(async (tx) => {
      if (entry !== undefined) {
        await tx.insert(schema.ledgerEntries).values(ledgerValues(entry));
      }
      const rows = await tx
        .insert(schema.recoveryActions)
        .values({
          id: crypto.randomUUID(),
          workerId: action.workerId,
          kind: action.kind,
          amount: action.amount,
          reason: action.reason,
          operatorId: action.operatorId,
          at: action.at,
        })
        .returning();
      return recoveryActionFromRow(rows[0]);
    });
  }

  async listRecoveryActions(): Promise<RecoveryAction[]> {
    // 排序不靠 SQL 语义：按 seq 排（与内存 fake 的插入顺序一致，写法同
    // listLedgerEntries）。
    const rows = await this.db
      .select()
      .from(schema.recoveryActions)
      .orderBy(schema.recoveryActions.seq);
    return rows.map(recoveryActionFromRow);
  }

  async savePayout(payout: Omit<Payout, "id" | "seq">): Promise<Payout> {
    const rows = await this.db
      .insert(schema.payouts)
      .values({
        id: crypto.randomUUID(),
        at: payout.at,
        operatorId: payout.operatorId,
        lines: payout.lines,
      })
      .returning();
    return payoutFromRow(rows[0]);
  }

  async savePayoutWithLines(
    payout: Omit<Payout, "id" | "seq" | "lines">,
    lines: NewPayoutBatchLine[],
    entries: NewLedgerEntry[],
  ): Promise<{ payout: Payout; lines: PayoutBatchLine[] }> {
    // 密文与掩码在事务开始之前算好（#1719，照 saveWorkerBankAccount）：
    // 加密抛错（账号不是规范账号，REJECTED_PLAINTEXT）不能发生在事务里，
    // 否则错误会被下面的 redactedDbError 包成数据库错误，文案就错了；
    // 这时也还没碰库，什么都不留。先加密再算掩码：加密模块把非字符串的
    // 账号挡掉，掩码函数只收得到规范值。
    const encryptedLines = lines.map((line) => ({
      ...line,
      accountNumberCiphertext: encryptBankAccountNumber(
        line.workerId,
        line.accountNumber,
      ),
      accountNumberMasked: maskNzBankAccount(line.accountNumber),
    }));
    // 批次、批次行与账本条目在同一个事务里（#1307）：任何一行或一条
    // 写失败（如 FK 对不上的 worker）整批回滚，不留只有批次的半批，
    // 也不留没有批次的 PAYOUT_PENDING 条目（#1308）。
    try {
      return await this.db.transaction(async (tx) => {
        const rows = await tx
          .insert(schema.payouts)
          .values({
            id: crypto.randomUUID(),
            at: payout.at,
            operatorId: payout.operatorId,
            // 明细在批次行里（payout_lines），jsonb lines 写空数组。
            lines: [],
          })
          .returning();
        const saved = payoutFromRow(rows[0]);
        // drizzle 的 values([]) 会直接抛错，空数组时跳过对应的 insert。
        if (entries.length > 0) {
          await tx
            .insert(schema.ledgerEntries)
            .values(entries.map(ledgerValues));
        }
        // 空批（这一轮没有可付的 Worker）与 InMemory 一致：建出没有行的
        // 批次。
        if (encryptedLines.length === 0) return { payout: saved, lines: [] };
        const lineRows = await tx
          .insert(schema.payoutLines)
          .values(
            encryptedLines.map((line, index) => ({
              id: crypto.randomUUID(),
              payoutId: saved.id,
              lineNo: index + 1,
              workerId: line.workerId,
              amount: line.amount,
              recovered: line.recovered,
              status: "pending" as const,
              accountName: line.accountName,
              // 建批只写密文和掩码（迁移 0067 起没有明文列）。
              accountNumberCiphertext: line.accountNumberCiphertext,
              accountNumberMasked: line.accountNumberMasked,
              payableEntryIds: line.payableEntryIds,
            })),
          )
          .returning();
        // 返回掩码行（#1722）：savePayoutWithLines 的返回值不带完整账号。
        return { payout: saved, lines: lineRows.map(payoutLineFromRow) };
      });
    } catch (error) {
      // DrizzleQueryError 的 message / stack 带全部行的 params（完整账号、
      // 户名，PROJECT.md 隐私红线）：换成只带 SQLSTATE 与约束名的错误，
      // 原错误不挂 cause（同 formatErrorForLog 对 cause 只取库结构标识符）。
      throw redactedDbError("savePayoutWithLines", error);
    }
  }

  async recordPayoutLineResult(
    result: NewPayoutLineResult,
    entries: NewLedgerEntry[],
  ): Promise<PayoutLineResult> {
    // 批次行改状态、账本条目、登记记录在同一个事务里（ADR 0015；安全
    // 与部署约定：不能行改了状态账没记）。改行状态用「status =
    // pending」的条件更新并先做：行不存在或已被登记时 0 行，抛冲突让
    // 事务回滚，什么都不写——两池并发登记同一行时后到的事务在这一句
    // 上等先到的提交，再按新状态重新判断，只成功一次，不靠调用方的
    // advisory lock 兜底。调用方在 exclusive("payout") 里调用。
    try {
      return await this.db.transaction(async (tx) => {
        const updated = await tx
          .update(schema.payoutLines)
          .set({ status: result.outcome })
          .where(
            and(
              eq(schema.payoutLines.id, result.payoutLineId),
              eq(schema.payoutLines.status, "pending"),
            ),
          )
          .returning({ id: schema.payoutLines.id });
        if (updated.length === 0) {
          throw new PayoutLineAlreadySettledError();
        }
        if (entries.length > 0) {
          await tx
            .insert(schema.ledgerEntries)
            .values(entries.map(ledgerValues));
        }
        const rows = await tx
          .insert(schema.payoutLineResults)
          .values({
            id: crypto.randomUUID(),
            payoutLineId: result.payoutLineId,
            outcome: result.outcome,
            bankReference: result.bankReference ?? null,
            reason: result.reason ?? null,
            operatorId: result.operatorId,
            at: result.at,
          })
          .returning();
        return payoutLineResultFromRow(rows[0]);
      });
    } catch (error) {
      // 冲突是业务错误，原样抛给调用方；其余写库错误换成不带查询
      // 参数的 RedactedDbError（原因等自由文本不进错误信息）。
      if (error instanceof PayoutLineAlreadySettledError) {
        throw error;
      }
      throw redactedDbError("recordPayoutLineResult", error);
    }
  }

  async listPayoutLineResults(): Promise<PayoutLineResult[]> {
    // 按写入顺序返回：排序不靠 SQL 语义，按 seq 排（同 listRecoveryActions）。
    const rows = await this.db
      .select()
      .from(schema.payoutLineResults)
      .orderBy(schema.payoutLineResults.seq);
    return rows.map(payoutLineResultFromRow);
  }

  async listPayoutLines(): Promise<PayoutBatchLine[]> {
    // 一次查出全部批次行（常数查库次数），按批次 seq、行号排序。
    const rows = await this.db
      .select({ line: schema.payoutLines })
      .from(schema.payoutLines)
      .innerJoin(schema.payouts, eq(schema.payoutLines.payoutId, schema.payouts.id))
      .orderBy(schema.payouts.seq, schema.payoutLines.lineNo);
    return rows.map((row) => payoutLineFromRow(row.line));
  }

  async listPayoutLinesForWorker(
    workerId: string,
  ): Promise<WorkerPayoutLine[]> {
    // Worker 读法（#1704）：一条 join 查询按 worker_id 过滤（常数查库
    // 次数），按批次 seq、行号排序；完整账号与户名不出现在返回值里。
    const rows = await this.db
      .select({
        line: schema.payoutLines,
        payoutAt: schema.payouts.at,
        payoutSeq: schema.payouts.seq,
      })
      .from(schema.payoutLines)
      .innerJoin(
        schema.payouts,
        eq(schema.payoutLines.payoutId, schema.payouts.id),
      )
      .where(eq(schema.payoutLines.workerId, workerId))
      .orderBy(schema.payouts.seq, schema.payoutLines.lineNo);
    return rows.map((row) =>
      workerPayoutLineFromRow(row.line, row.payoutAt, row.payoutSeq),
    );
  }

  async getPayoutBatch(
    id: string,
  ): Promise<
    { payout: Payout; lines: PayoutBatchLineForExport[] } | undefined
  > {
    // 两条固定查询（常数查库次数）：先批次，行按行号排序。
    const payoutRows = await this.db
      .select()
      .from(schema.payouts)
      .where(eq(schema.payouts.id, id));
    const payoutRow = payoutRows[0];
    if (payoutRow === undefined) {
      return undefined;
    }
    const lineRows = await this.db
      .select()
      .from(schema.payoutLines)
      .where(eq(schema.payoutLines.payoutId, id))
      .orderBy(schema.payoutLines.lineNo);
    return {
      payout: payoutFromRow(payoutRow),
      lines: lineRows.map(payoutExportLineFromRow),
    };
  }

  async getPayoutBatchMasked(
    id: string,
  ): Promise<{ payout: Payout; lines: PayoutBatchLine[] } | undefined> {
    // 两条固定查询（同 getPayoutBatch）：先批次，行按行号排序。掩码
    // 读法（#1760）：行用 payoutLineFromRow，完整账号不进返回值
    // （ADR 0015）。
    const payoutRows = await this.db
      .select()
      .from(schema.payouts)
      .where(eq(schema.payouts.id, id));
    const payoutRow = payoutRows[0];
    if (payoutRow === undefined) {
      return undefined;
    }
    const lineRows = await this.db
      .select()
      .from(schema.payoutLines)
      .where(eq(schema.payoutLines.payoutId, id))
      .orderBy(schema.payoutLines.lineNo);
    return {
      payout: payoutFromRow(payoutRow),
      lines: lineRows.map(payoutLineFromRow),
    };
  }

  async listPayouts(): Promise<Payout[]> {
    const rows = await this.db
      .select()
      .from(schema.payouts)
      .orderBy(schema.payouts.seq);
    return rows.map(payoutFromRow);
  }

  async getSystemState(
    options?: { statementTimeoutMs?: number },
  ): Promise<SystemState | undefined> {
    // 不带超时：原查询一字不动（调度器 advance、既有调用方都走这里，
    // 端口接口 SystemStateRepository 的签名也不变）。
    if (options?.statementTimeoutMs === undefined) {
      const rows = await this.db
        .select()
        .from(schema.systemState)
        .where(eq(schema.systemState.id, 1));
      return rows.length === 0
        ? undefined
        : { lastAdvancedAt: rows[0].lastAdvancedAt };
    }
    // 带 per-查询语句超时（#791 的 /healthz）：set_config(..., true) 等同
    // SET LOCAL，能用绑定参数（SET LOCAL 本身不接受参数），事务结束自动
    // 还原，不污染池里复用的连接；system_state 被锁住时读取在超时后以
    // SQLSTATE 57014 失败而不是无限等待。
    const timeoutMs = String(options.statementTimeoutMs);
    return this.db.transaction(async (tx) => {
      await tx.execute(
        sql`select set_config('statement_timeout', ${timeoutMs}, true)`,
      );
      const rows = await tx
        .select()
        .from(schema.systemState)
        .where(eq(schema.systemState.id, 1));
      return rows.length === 0
        ? undefined
        : { lastAdvancedAt: rows[0].lastAdvancedAt };
    });
  }

  async saveSystemState(state: SystemState): Promise<void> {
    // 单行表（id=1，CHECK 约束）：upsert 覆盖 lastAdvancedAt。
    await this.db
      .insert(schema.systemState)
      .values({ id: 1, lastAdvancedAt: state.lastAdvancedAt })
      .onConflictDoUpdate({
        target: schema.systemState.id,
        set: { lastAdvancedAt: state.lastAdvancedAt },
      });
  }

  async createUser(input: {
    id?: string;
    phone: string;
    role: UserRole;
    lang?: Lang;
    operatorPermission?: OperatorPermission;
    displayName?: string;
  }): Promise<User> {
    // 写库前先校验：非 operator 带权限直接抛业务错误，不留半行（ADR 0006）。
    assertOperatorPermissionAllowed(input.role, input.operatorPermission);
    try {
      const rows = await this.db
        .insert(schema.users)
        .values({
          id: input.id ?? crypto.randomUUID(),
          phone: input.phone,
          role: input.role,
          lang: input.lang ?? null,
          operatorPermission: input.operatorPermission ?? null,
          // 建 Operator 的内部命令（#1709）靠这一条 INSERT 把 display_name
          // 和 role / operatorPermission 一起写完；不传保持 NULL。
          displayName: input.displayName ?? null,
          createdAt: new Date(),
        })
        .returning();
      return userFromRow(rows[0]);
    } catch (error) {
      // 并发下先查后插会漏：唯一约束兜底，转成业务错误不冒成 500。
      // 错误信息里不带手机号（日志只露后 3 位的约定）。
      if (isUniqueViolationOn(error, "users_phone_unique")) {
        throw new PhoneAlreadyRegisteredError();
      }
      throw error;
    }
  }

  async getUser(id: string): Promise<User | undefined> {
    // 同 getJob（#325）：顺手把读路径也挡在形状检查后面。
    if (!isPlausibleUserId(id)) return undefined;
    const rows = await this.db
      .select()
      .from(schema.users)
      .where(eq(schema.users.id, id));
    return rows.length === 0 ? undefined : userFromRow(rows[0]);
  }

  async getUserByPhone(phone: string): Promise<User | undefined> {
    const rows = await this.db
      .select()
      .from(schema.users)
      .where(eq(schema.users.phone, phone));
    return rows.length === 0 ? undefined : userFromRow(rows[0]);
  }

  async getUsersByIds(ids: readonly string[]): Promise<Map<string, User>> {
    // isPlausibleId 是 job / assignment 的通用口径，用户 id 含种子账号
    //（worker-1）以外的形状完全相同，但这条查库路径不能借用它的名字：
    // 就地用 isPlausibleUserId 过滤。单条 SELECT，一次调用最多一条 SQL。
    const plausible = [...new Set(ids.filter(isPlausibleUserId))];
    if (plausible.length === 0) {
      return new Map();
    }
    const rows = await this.db
      .select()
      .from(schema.users)
      .where(inArray(schema.users.id, plausible));
    return new Map(rows.map((row) => [row.id, userFromRow(row)]));
  }

  async createOrganization(
    org: Omit<Organization, "id">,
  ): Promise<Organization> {
    // name / nzbn / gstNumber 已由 core 层校验（app/core/organization.ts）。
    // 不先查再插：organizations_nzbn_unique 是唯一判定点（#3300），并发的
    // 两个注册天然只有一个落进去；约束冲突转成业务错误不冒成 500。
    try {
      const rows = await this.db
        .insert(schema.organizations)
        .values({
          id: crypto.randomUUID(),
          name: org.name,
          nzbn: org.nzbn,
          gstNumber: org.gstNumber ?? null,
          createdAt: org.createdAt,
        })
        .returning();
      return organizationFromRow(rows[0]);
    } catch (error) {
      // 同 createUser 的 users_phone_unique 写法：只改写会撞上的这一种。
      if (isUniqueViolationOn(error, "organizations_nzbn_unique")) {
        throw new OrganizationNzbnTakenError();
      }
      throw error;
    }
  }

  async createOrganizationWithAdmin(
    org: Omit<Organization, "id">,
    adminUserId: string,
  ): Promise<Organization> {
    // 单事务（#247，ADR 0005）：组织和 admin 成员要么都写入、要么都
    // 不写；成员插入失败（如 PG 拒绝 text 里的 NUL）时回滚组织行，
    // 不留下没有管理员的孤儿组织。写法照 removeOrganizationMember。
    // NZBN 撞 organizations_nzbn_unique（#3300）同样转业务错误，事务
    // 回滚后组织与成员行都不留。
    try {
      return await this.db.transaction(async (tx) => {
        const rows = await tx
          .insert(schema.organizations)
          .values({
            id: crypto.randomUUID(),
            name: org.name,
            nzbn: org.nzbn,
            gstNumber: org.gstNumber ?? null,
            createdAt: org.createdAt,
          })
          .returning();
        const saved = organizationFromRow(rows[0]);
        await tx.insert(schema.organizationMembers).values({
          orgId: saved.id,
          userId: adminUserId,
          role: "admin",
        });
        return saved;
      });
    } catch (error) {
      // 错误信息里不带 NZBN 原值（OrganizationNzbnTakenError 不含它）。
      if (isUniqueViolationOn(error, "organizations_nzbn_unique")) {
        throw new OrganizationNzbnTakenError();
      }
      throw error;
    }
  }

  async getOrganization(id: string): Promise<Organization | undefined> {
    // 同 getJob（#325）：org id 形状固定是小写 UUID，用更严的 isValidOrgId。
    if (!isValidOrgId(id)) return undefined;
    const rows = await this.db
      .select()
      .from(schema.organizations)
      .where(eq(schema.organizations.id, id));
    return rows.length === 0 ? undefined : organizationFromRow(rows[0]);
  }

  async getOrganizationNames(
    ids: readonly string[],
  ): Promise<Map<string, string>> {
    // 抢单列表本页组织名一条 IN 查询（#3299）：形状守卫同 getOrganization
    // （isValidOrgId），重复 id 合并；空数组（含整理后全为脏 id）不发查询。
    const valid = [...new Set(ids)].filter(isValidOrgId);
    if (valid.length === 0) return new Map();
    const rows = await this.db
      .select({ id: schema.organizations.id, name: schema.organizations.name })
      .from(schema.organizations)
      .where(inArray(schema.organizations.id, valid));
    return new Map(rows.map((row) => [row.id, row.name]));
  }

  async addOrganizationMember(
    member: OrganizationMember,
  ): Promise<OrganizationMember> {
    try {
      await this.db.insert(schema.organizationMembers).values({
        orgId: member.orgId,
        userId: member.userId,
        role: member.role,
      });
      return { orgId: member.orgId, userId: member.userId, role: member.role };
    } catch (error) {
      // 并发下先查后插会漏：(org_id, user_id) 唯一约束兜底，转成业务
      // 错误不冒成 500（同 createUser 的 users_phone_unique 写法）。
      if (isUniqueViolationOn(error, "organization_members_org_user_unique")) {
        throw new OrganizationMemberExistsError();
      }
      throw error;
    }
  }

  async removeOrganizationMember(
    orgId: string,
    userId: string,
  ): Promise<OrganizationMemberRemoval> {
    return this.db.transaction(async (tx) => {
      // 先锁 organizations 行，把同一 org 的并发成员变更串行化：单条
      // 条件 DELETE 的子查询在 READ COMMITTED 下挡不住并发移除两个
      // 管理员（两个事务的快照都还看得到两个 admin，双双删成 0 个）。
      // 行锁等到先提交的事务释放后，下面的重读看到的就是删完后的
      // 最新状态（ADR 0005：不能先读后写）。
      await tx
        .select({ id: schema.organizations.id })
        .from(schema.organizations)
        .where(eq(schema.organizations.id, orgId))
        .for("update");
      // org 不存在时锁不到行、也不可能有成员，走 notMember。
      const members = await tx
        .select()
        .from(schema.organizationMembers)
        .where(eq(schema.organizationMembers.orgId, orgId));
      const target = members.find((member) => member.userId === userId);
      if (target === undefined) {
        return "notMember";
      }
      if (
        target.role === "admin" &&
        members.filter((member) => member.role === "admin").length <= 1
      ) {
        return "lastAdmin";
      }
      await tx
        .delete(schema.organizationMembers)
        .where(
          and(
            eq(schema.organizationMembers.orgId, orgId),
            eq(schema.organizationMembers.userId, userId),
          ),
        );
      return "removed";
    });
  }

  async getOrganizationMember(
    orgId: string,
    userId: string,
  ): Promise<OrganizationMember | undefined> {
    const rows = await this.db
      .select()
      .from(schema.organizationMembers)
      .where(
        and(
          eq(schema.organizationMembers.orgId, orgId),
          eq(schema.organizationMembers.userId, userId),
        ),
      );
    return rows.length === 0 ? undefined : organizationMemberFromRow(rows[0]);
  }

  async listOrganizationMembers(
    orgId: string,
  ): Promise<OrganizationMember[]> {
    // seq 是插入序号，对齐 fake 的「按加入顺序返回」。
    const rows = await this.db
      .select()
      .from(schema.organizationMembers)
      .where(eq(schema.organizationMembers.orgId, orgId))
      .orderBy(schema.organizationMembers.seq);
    return rows.map(organizationMemberFromRow);
  }

  async listOrganizationsForUser(userId: string): Promise<Organization[]> {
    // userId 形状先挡（同 getUser：含 NUL / 斜杠的串会让 PG 抛原始错误），
    // 不对就按「不属于任何 Organization」返回空数组；不用更严的
    // isValidOrgId——用户 id 不一定是 UUID（种子账号是 requester-1 一类）。
    if (!isPlausibleUserId(userId)) return [];
    // 一条 SQL 连名称一起带回（#1162），调用方不用再逐个 getOrganization；
    // 按成员行的 seq 排序，对齐 fake 的「按加入顺序返回」。成员关系每次
    // 实时查（ADR 0007），调用方不得缓存结果。
    const rows = await this.db
      .select({ organization: schema.organizations })
      .from(schema.organizationMembers)
      .innerJoin(
        schema.organizations,
        eq(schema.organizations.id, schema.organizationMembers.orgId),
      )
      .where(eq(schema.organizationMembers.userId, userId))
      .orderBy(schema.organizationMembers.seq);
    return rows.map((row) => organizationFromRow(row.organization));
  }

  async listOrganizationMembershipsForUser(
    userId: string,
  ): Promise<{ organization: Organization; member: OrganizationMember }[]> {
    // userId 形状先挡（同 listOrganizationsForUser：含 NUL / 斜杠的串会
    // 让 PG 抛原始错误），不对就按「不属于任何 Organization」返回空数组；
    // 不用更严的 isValidOrgId——用户 id 不一定是 UUID（种子账号是
    // requester-1 一类）。
    if (!isPlausibleUserId(userId)) return [];
    // 一条 SQL 把组织行和成员行一起带回（#1431），按成员行的 seq 排序，
    // 对齐 fake 的「按加入顺序返回」。成员关系每次实时查（ADR 0007），
    // 调用方不得缓存结果。
    const rows = await this.db
      .select({
        organization: schema.organizations,
        member: schema.organizationMembers,
      })
      .from(schema.organizationMembers)
      .innerJoin(
        schema.organizations,
        eq(schema.organizations.id, schema.organizationMembers.orgId),
      )
      .where(eq(schema.organizationMembers.userId, userId))
      .orderBy(schema.organizationMembers.seq);
    return rows.map((row) => ({
      organization: organizationFromRow(row.organization),
      member: organizationMemberFromRow(row.member),
    }));
  }

  async setOrganizationMemberPaymentLimit(
    orgId: string,
    userId: string,
    limit: Cents | null,
  ): Promise<boolean> {
    // 单条条件 UPDATE（ADR 0005：不先读后写）：不是成员时一行都不匹配，
    // 返回 false、不写任何行；limit 非正数由 CHECK 拒绝（23514），
    // UPDATE 整条失败，原值不变。
    const rows = await this.db
      .update(schema.organizationMembers)
      .set({ paymentLimitCents: limit })
      .where(
        and(
          eq(schema.organizationMembers.orgId, orgId),
          eq(schema.organizationMembers.userId, userId),
        ),
      )
      .returning({ orgId: schema.organizationMembers.orgId });
    return rows.length > 0;
  }

  async setOrganizationStripeCustomer(
    orgId: string,
    customerId: string,
  ): Promise<boolean> {
    // 单条条件 UPDATE（ADR 0005，#1120）：org 存在且 customer id 为空或
    // 与新值相同才写——Customer 一经绑定不换，并发下后到的 UPDATE 在行
    // 锁上等待、拿到锁后重判条件已不满足（同 bumpSessionVersion 的语义）。
    const rows = await this.db
      .update(schema.organizations)
      .set({ stripeCustomerId: customerId })
      .where(
        and(
          eq(schema.organizations.id, orgId),
          or(
            isNull(schema.organizations.stripeCustomerId),
            eq(schema.organizations.stripeCustomerId, customerId),
          ),
        ),
      )
      .returning({ id: schema.organizations.id });
    return rows.length > 0;
  }

  async setOrganizationPaymentMethod(
    orgId: string,
    paymentMethodId: string | null,
    expectedPrevious: string | null,
  ): Promise<boolean> {
    // 单条条件 UPDATE（ADR 0005）：org 必须已有 Customer id（付款方式挂
    // 在 Customer 上，#1120），否则一行都不匹配、返回 false。null 是
    // 解绑：只清 payment_method，Customer 原样保留。
    //
    // 还要求当前值等于调用方读到的旧值（#1318）：并发下后到的 UPDATE 在
    // 行锁上等待，拿到锁后重判条件已不满足，盖不掉并发方写入的值。期望
    // 「未绑定」必须写 isNull——eq(col, null) 是 = NULL，一行都匹配不到。
    const rows = await this.db
      .update(schema.organizations)
      .set({ stripePaymentMethodId: paymentMethodId })
      .where(
        and(
          eq(schema.organizations.id, orgId),
          isNotNull(schema.organizations.stripeCustomerId),
          expectedPrevious === null
            ? isNull(schema.organizations.stripePaymentMethodId)
            : eq(schema.organizations.stripePaymentMethodId, expectedPrevious),
        ),
      )
      .returning({ id: schema.organizations.id });
    return rows.length > 0;
  }

  async getOrganizationStripeCustomerId(
    orgId: string,
  ): Promise<string | undefined> {
    // 只读 Customer 一列（#1241）：getOrganization 的 paymentMethod 要
    // 两列都有值才带，读不到只有 Customer 的 org；「开始绑定」不重复建
    // Customer、「确认绑定」核对 SetupIntent 的 customer 都要走这条读。
    // 按主键一次查询，null（没写过）或没有这行时返回 undefined。
    // 同 getOrganization（#325）：形状不对的 id（含 NUL 时 PG 会报错）
    // 直接返回 undefined，不抛错。
    if (!isValidOrgId(orgId)) return undefined;
    const rows = await this.db
      .select({ customerId: schema.organizations.stripeCustomerId })
      .from(schema.organizations)
      .where(eq(schema.organizations.id, orgId))
      .limit(1);
    return rows[0]?.customerId ?? undefined;
  }

  async updateUserLang(id: string, lang: Lang): Promise<void> {
    const rows = await this.db
      .update(schema.users)
      .set({ lang })
      .where(eq(schema.users.id, id))
      .returning({ id: schema.users.id });
    if (rows.length === 0) {
      throw new Error(`updateUserLang: user ${id} not found`);
    }
  }

  async updateUserDisplayName(
    id: string,
    displayName: string | null,
  ): Promise<void> {
    // 错误信息只带 id，不带姓名（ADR 0013）。
    const rows = await this.db
      .update(schema.users)
      .set({ displayName })
      .where(eq(schema.users.id, id))
      .returning({ id: schema.users.id });
    if (rows.length === 0) {
      throw new Error(`updateUserDisplayName: user ${id} not found`);
    }
  }

  async bumpSessionVersion(id: string, expectedVersion: number): Promise<void> {
    // 单条条件更新（ADR 0005）：只有当前版本仍是期望值才加 1。旧 cookie
    // 的 sv 不匹配（已退出过 / 号被顶）或用户不存在时影响 0 行，按契约
    // 静默无操作——已作废的 cookie 不能再递增版本把新会话踢下线
    // （PR #137 review 打回）。并发同期望的两次恰一次生效：后到的
    // UPDATE 在行锁上等待，拿到锁后重判条件已不满足。
    await this.db
      .update(schema.users)
      .set({ sessionVersion: sql`${schema.users.sessionVersion} + 1` })
      .where(
        and(
          eq(schema.users.id, id),
          eq(schema.users.sessionVersion, expectedVersion),
        ),
      );
  }

  /**
   * 下 Ban / 解除共用的写入前置（ADR 0005）：先拿该 Worker 的事务级
   * advisory lock，再「读最后一条事件、用纯函数判断当前状态」，通过才
   * 插入——并发的第二次写会在锁上排队，拿到锁后按新状态重判，恰好一次
   * 成功（写法照 postgres-dispute-store.ts 的 revokeBadFaithFlag）。
   * 「是否被 Ban」按入参 at 判断（仓库不取当前时刻，watch-out #1937），
   * 判定与 activeBanFromEvents 一致。用户不存在时抛错（信息只带 id），
   * 在锁内、插入前发生，无副作用；外键兜底并发删除的窗口（现在没有
   * 删用户的路径，纯防御）。
   */
  private async appendWorkerBanEvent(
    operation: "banWorker" | "unbanWorker",
    values: {
      workerId: string;
      action: WorkerBanEvent["action"];
      operatorId: string;
      reason: string;
      expiresAt: Date | null;
      at: Date;
    },
  ): Promise<boolean> {
    return this.db.transaction(async (tx) => {
      await tx.execute(
        sql`select pg_advisory_xact_lock(${WORKER_BAN_LOCK_NAMESPACE}, hashtext(${values.workerId}))`,
      );
      const worker = await tx
        .select({ id: schema.users.id })
        .from(schema.users)
        .where(eq(schema.users.id, values.workerId));
      if (worker.length === 0) {
        throw new Error(`${operation}: worker ${values.workerId} not found`);
      }
      const last = await this.lastWorkerBanEvent(tx, values.workerId);
      // 状态只由最后一条事件决定：把它交给与 fake 共用的纯函数判断
      //（ban：当前已被 Ban 则拒；unban：当前没被 Ban 则拒；没有事件
      // 时函数返回 null）。
      const active = activeBanFromEvents(last, values.at);
      if (values.action === "ban" ? active !== null : active === null) {
        return false;
      }
      try {
        await tx.insert(schema.workerBanEvents).values({
          workerId: values.workerId,
          action: values.action,
          operatorId: values.operatorId,
          reason: values.reason,
          expiresAt: values.expiresAt,
          at: values.at,
        });
      } catch (error) {
        if (
          isForeignKeyViolationOn(
            error,
            "worker_ban_events_worker_id_users_id_fk",
          )
        ) {
          // 只带 workerId，不挂原错误作 cause：DrizzleQueryError 的
          // message / stack 带查询参数（理由等，#1307 的红线）。
          throw new Error(`${operation}: worker ${values.workerId} not found`);
        }
        // 其余写库错误同样剥离查询参数（同 savePayoutWithLines，#1307）。
        throw redactedDbError(operation, error);
      }
      return true;
    });
  }

  /**
   * 该 Worker 最后一条 Ban 事件（没有事件返回空数组）：状态只由最后
   * 一条决定，(worker_id, seq) 索引倒序一遍命中。下 Ban / 解除
   * （appendWorkerBanEvent）、activeBanFor、claimJob 的原子段（#1962）
   * 三处共用同一查询；claimJob 在 BANW 锁返回之后、用单独一条 SELECT
   * 调它，Read Committed 下才能读到刚提交的 Ban。
   */
  private async lastWorkerBanEvent(
    db: Pick<Db, "select">,
    workerId: string,
  ): Promise<WorkerBanEvent[]> {
    return db
      .select({
        seq: schema.workerBanEvents.seq,
        workerId: schema.workerBanEvents.workerId,
        action: schema.workerBanEvents.action,
        operatorId: schema.workerBanEvents.operatorId,
        reason: schema.workerBanEvents.reason,
        expiresAt: schema.workerBanEvents.expiresAt,
        at: schema.workerBanEvents.at,
      })
      .from(schema.workerBanEvents)
      .where(eq(schema.workerBanEvents.workerId, workerId))
      .orderBy(desc(schema.workerBanEvents.seq))
      .limit(1);
  }

  async banWorker(input: {
    workerId: string;
    operatorId: string;
    reason: string;
    expiresAt: Date | null;
    at: Date;
  }): Promise<boolean> {
    // 含 NUL 等非法形状的 id 会让 PG 抛错：按「不能 Ban」返回，不碰库
    //（与 fake 一致，照 revokeBadFaithFlag 的先例）。
    if (!isPlausibleUserId(input.workerId)) return false;
    return this.appendWorkerBanEvent("banWorker", {
      workerId: input.workerId,
      action: "ban",
      operatorId: input.operatorId,
      reason: input.reason,
      expiresAt: input.expiresAt,
      at: input.at,
    });
  }

  async unbanWorker(input: {
    workerId: string;
    operatorId: string;
    reason: string;
    at: Date;
  }): Promise<boolean> {
    if (!isPlausibleUserId(input.workerId)) return false;
    return this.appendWorkerBanEvent("unbanWorker", {
      workerId: input.workerId,
      action: "unban",
      operatorId: input.operatorId,
      reason: input.reason,
      expiresAt: null,
      at: input.at,
    });
  }

  async activeBanFor(workerId: string, now: Date): Promise<ActiveBan | null> {
    if (!isPlausibleUserId(workerId)) return null;
    // 只取最后一条事件：状态只由它决定（(worker_id, seq) 索引倒序一遍
    // 命中），判定走与 fake 共用的纯函数。
    return activeBanFromEvents(
      await this.lastWorkerBanEvent(this.db, workerId),
      now,
    );
  }

  async listWorkersWithBan(
    now: Date,
  ): Promise<Array<{ id: string; name: string | null; ban: ActiveBan | null }>> {
    return this.workersWithBan(now, undefined);
  }

  /**
   * listWorkersWithBan / searchWorkersWithBan 共用：全部 Worker（没存
   * 资料的也算）里满足额外条件 condition 的，按 id 升序带出当前 Ban
   * 状态；condition 为 undefined 时不过滤。
   */
  private async workersWithBan(
    now: Date,
    condition: SQL | undefined,
  ): Promise<Array<{ id: string; name: string | null; ban: ActiveBan | null }>> {
    // 一条 SQL（#1101）：每个 Worker 的最后一条事件用 max(seq) 子查询
    // join 出来（seq 是主键、单调递增，等价于 distinct on (worker_id) …
    // order by seq desc），没有事件的事件列为 NULL；没存资料的 Worker 也
    // 在 users 里，不用 listWorkerProfiles（会漏）。是否生效中在返回后
    // 用纯函数按 now 判断。
    const lastBanEvent = this.db
      .select({
        workerId: schema.workerBanEvents.workerId,
        lastSeq: sql<number>`max(${schema.workerBanEvents.seq})`.as("last_seq"),
      })
      .from(schema.workerBanEvents)
      .groupBy(schema.workerBanEvents.workerId)
      .as("last_ban_event");
    const rows = await this.db
      .select({
        id: schema.users.id,
        displayName: schema.users.displayName,
        seq: schema.workerBanEvents.seq,
        action: schema.workerBanEvents.action,
        operatorId: schema.workerBanEvents.operatorId,
        reason: schema.workerBanEvents.reason,
        expiresAt: schema.workerBanEvents.expiresAt,
        at: schema.workerBanEvents.at,
      })
      .from(schema.users)
      .leftJoin(lastBanEvent, eq(schema.users.id, lastBanEvent.workerId))
      .leftJoin(
        schema.workerBanEvents,
        eq(schema.workerBanEvents.seq, lastBanEvent.lastSeq),
      )
      .where(and(eq(schema.users.role, "worker"), condition))
      .orderBy(schema.users.id);
    return rows.map((row) => ({
      id: row.id,
      name: row.displayName,
      ban:
        row.seq === null
          ? null
          : activeBanFromEvents(
              [
                {
                  seq: row.seq,
                  workerId: row.id,
                  action: row.action!,
                  operatorId: row.operatorId!,
                  reason: row.reason!,
                  expiresAt: row.expiresAt,
                  at: row.at!,
                },
              ],
              now,
            ),
    }));
  }

  async searchWorkersWithBan(
    now: Date,
    query: string,
  ): Promise<Array<{ id: string; name: string | null; ban: ActiveBan | null }>> {
    // 非法搜索词在查库之前拒绝（含 NUL 的串到不了 PG）。
    assertWorkerSearchQuery(query);
    const digits = workerSearchPhoneDigits(query);
    // 显示名：大小写不敏感子串，`%`、`_`、`\` 先转义、按字面匹配。转义符
    // 用绑定参数传（写成 SQL 字面量受 standard_conforming_strings 影响）。
    const displayNameMatches = sql`${schema.users.displayName} ilike ${`%${escapeLikePattern(query)}%`} escape ${"\\"}`;
    // 手机号后几位：只有纯 ASCII 数字，不含通配符，不用转义。
    const phoneSuffixMatches =
      digits === null ? undefined : like(schema.users.phone, `%${digits}`);
    // 筛选在 SQL 里做（不读全表进内存过滤），两条规则任一命中。
    return this.workersWithBan(now, or(displayNameMatches, phoneSuffixMatches));
  }

  async listWorkerBanEvents(workerId: string): Promise<WorkerBanEvent[]> {
    if (!isPlausibleUserId(workerId)) return [];
    // 一次查询：(worker_id, seq) 索引同时管过滤与排序（同
    // badFaithFlagEventsFor）。
    const rows = await this.db
      .select()
      .from(schema.workerBanEvents)
      .where(eq(schema.workerBanEvents.workerId, workerId))
      .orderBy(asc(schema.workerBanEvents.seq));
    return rows.map((row) => ({
      seq: row.seq,
      workerId: row.workerId,
      action: row.action,
      operatorId: row.operatorId,
      reason: row.reason,
      expiresAt: row.expiresAt,
      at: row.at,
    }));
  }

  async getWorkerProfile(userId: string): Promise<WorkerProfile | undefined> {
    // 同 getUser（#325）：路由 / 表单传来的 userId 先过形状检查。
    if (!isPlausibleUserId(userId)) return undefined;
    const rows = await this.db
      .select()
      .from(schema.workerProfiles)
      .where(eq(schema.workerProfiles.userId, userId));
    return rows.length === 0 ? undefined : workerProfileFromRow(rows[0]);
  }

  async saveWorkerProfile(profile: WorkerProfile): Promise<WorkerProfile> {
    // 每个 Worker 至多一条：按 user_id upsert 覆盖（同 saveSystemState）。
    // updatedAt 是仓库写库时刻的审计列，不进领域对象。
    const rows = await this.db
      .insert(schema.workerProfiles)
      .values(workerProfileValues(profile))
      .onConflictDoUpdate({
        target: schema.workerProfiles.userId,
        set: workerProfileValues(profile),
      })
      .returning();
    return workerProfileFromRow(rows[0]);
  }

  async listWorkerProfiles(): Promise<WorkerProfile[]> {
    // 全量拉给 pushNewJob 逐个跑可见性判定（#648）：Worker 量级，
    // 不在 SQL 里做 Service Area 距离过滤。
    const rows = await this.db
      .select()
      .from(schema.workerProfiles)
      .orderBy(schema.workerProfiles.userId);
    return rows.map(workerProfileFromRow);
  }

  async getWorkerBankAccount(
    userId: string,
  ): Promise<WorkerBankAccount | undefined> {
    // 同 getWorkerProfile / getUser（#325）：路由 / 表单传来的 userId 先过形状检查。
    if (!isPlausibleUserId(userId)) return undefined;
    const rows = await this.db
      .select(workerBankAccountMaskedColumns)
      .from(schema.workerBankAccounts)
      .where(eq(schema.workerBankAccounts.userId, userId));
    return rows.length === 0 ? undefined : workerBankAccountFromRow(rows[0]);
  }

  async saveWorkerBankAccount(
    account: WorkerBankAccountInput,
    at: Date,
  ): Promise<WorkerBankAccount> {
    // 形状非法的 userId 不查库（同 getWorkerProfile），也不把非法原串拼进错误信息。
    if (!isPlausibleUserId(account.userId)) {
      throw new Error("saveWorkerBankAccount: user not found");
    }
    const updatedAt = new Date(at);
    // 加密和掩码放在用户检查之后、写库之前（#1461）：形状非法的 userId 仍
    // 报上面那句文案；账号不是规范化账号时抛的是加密模块的固定文案（不带
    // 账号），这时还没碰库。形状合法但不存在的用户由下面的外键分支报错。
    // 先加密再算掩码：加密模块把非字符串的账号挡掉，掩码函数只收得到规范值。
    const accountNumberCiphertext = encryptBankAccountNumber(
      account.userId,
      account.accountNumber,
    );
    const accountNumberMasked = maskNzBankAccount(account.accountNumber);
    try {
      // 每个 Worker 至多一条：按 user_id upsert 覆盖（同 saveWorkerProfile）。
      // 只写密文列和掩码列（明文列已在 0063 删除），两处一起写，不留半截。
      const rows = await this.db
        .insert(schema.workerBankAccounts)
        .values({
          userId: account.userId,
          accountName: account.accountName,
          accountNumberCiphertext,
          accountNumberMasked,
          updatedAt,
        })
        .onConflictDoUpdate({
          target: schema.workerBankAccounts.userId,
          set: {
            accountName: account.accountName,
            accountNumberCiphertext,
            accountNumberMasked,
            updatedAt,
          },
        })
        // 返回值只带掩码（#1463）：无参 returning 会把密文（和明文）也取回。
        .returning(workerBankAccountMaskedColumns);
      return workerBankAccountFromRow(rows[0]);
    } catch (error) {
      if (
        isForeignKeyViolationOn(
          error,
          "worker_bank_accounts_user_id_users_id_fk",
        )
      ) {
        // 只带 userId，不挂原错误作 cause：DrizzleQueryError 的 message /
        // stack 带查询参数（完整账号与户名，隐私红线）。
        throw new Error(`saveWorkerBankAccount: user ${account.userId} not found`);
      }
      // 其余写库错误同样剥离查询参数（同 savePayoutWithLines，#1307）。
      throw redactedDbError("saveWorkerBankAccount", error);
    }
  }

  async listWorkerBankAccounts(): Promise<WorkerBankAccount[]> {
    // 一次查出全部（顺序契约上不做保证，按 userId 排便于复现）。
    const rows = await this.db
      .select(workerBankAccountMaskedColumns)
      .from(schema.workerBankAccounts)
      .orderBy(schema.workerBankAccounts.userId);
    return rows.map(workerBankAccountFromRow);
  }

  async listWorkerBankAccountsForPayout(): Promise<WorkerBankAccountForPayout[]> {
    // 一条 select 读完、逐行解密（顺序契约上不做保证，同 listWorkerBankAccounts）。
    const rows = await this.db
      .select()
      .from(schema.workerBankAccounts)
      .orderBy(schema.workerBankAccounts.userId);
    return rows.map(workerBankAccountForPayoutFromRow);
  }

  async getAutoGrabRule(workerId: string): Promise<AutoGrabRule | undefined> {
    // 同 getWorkerProfile / getWorkerBankAccount（#325）：路由 / 表单传来
    // 的 userId 先过形状检查，非法形状按不存在处理、不查库。
    if (!isPlausibleUserId(workerId)) return undefined;
    const rows = await this.db
      .select()
      .from(schema.autoGrabRules)
      .where(eq(schema.autoGrabRules.userId, workerId));
    return rows.length === 0 ? undefined : autoGrabRuleFromRow(rows[0]);
  }

  async saveAutoGrabRule(rule: AutoGrabRule): Promise<void> {
    // 形状非法的 userId 不查库（同 getAutoGrabRule），也不把非法原串拼进
    // 错误信息。
    if (!isPlausibleUserId(rule.workerId)) {
      throw new Error("saveAutoGrabRule: user not found");
    }
    const updatedAt = new Date();
    try {
      // 每个 Worker 至多一条：按 user_id upsert 覆盖（同 saveWorkerBankAccount）。
      // maxDistanceKm 一律 ?? null：整行覆盖，serviceArea 时要能清掉旧值。
      await this.db
        .insert(schema.autoGrabRules)
        .values({
          userId: rule.workerId,
          categoryIds: rule.categoryIds,
          areaMode: rule.areaMode,
          maxDistanceKm: rule.maxDistanceKm ?? null,
          minPriceCents: rule.minPriceCents,
          days: rule.days,
          startTime: rule.startTime,
          endTime: rule.endTime,
          dailyCap: rule.dailyCap,
          minIntervalMinutes: rule.minIntervalMinutes,
          enabled: rule.enabled,
          // 不传写 custom：新建规则的默认时段模式（#3110）。
          slotMode: rule.slotMode ?? "custom",
          updatedAt,
        })
        .onConflictDoUpdate({
          target: schema.autoGrabRules.userId,
          set: {
            categoryIds: rule.categoryIds,
            areaMode: rule.areaMode,
            maxDistanceKm: rule.maxDistanceKm ?? null,
            minPriceCents: rule.minPriceCents,
            days: rule.days,
            startTime: rule.startTime,
            endTime: rule.endTime,
            dailyCap: rule.dailyCap,
            minIntervalMinutes: rule.minIntervalMinutes,
            enabled: rule.enabled,
            // slotMode 只在传入时更新：表单 action 整对象覆盖保存不带
            // 这个字段，无条件写会把已切的 availability 冲回 custom
            // （#3110 decided）。
            ...(rule.slotMode !== undefined
              ? { slotMode: rule.slotMode }
              : {}),
            updatedAt,
          },
        });
    } catch (error) {
      if (
        isForeignKeyViolationOn(error, "auto_grab_rules_user_id_users_id_fk")
      ) {
        // 只带 userId，不挂原错误作 cause：DrizzleQueryError 的 message /
        // stack 带查询参数（同 saveWorkerBankAccount 的红线）。
        throw new Error(`saveAutoGrabRule: user ${rule.workerId} not found`);
      }
      // 其余写库错误同样剥离查询参数（同 saveWorkerBankAccount）。
      throw redactedDbError("saveAutoGrabRule", error);
    }
  }

  async listEnabledAutoGrabRules(): Promise<AutoGrabRule[]> {
    // 一条 select 读完（#1953 调度每轮一次，不随 Worker 数增长），停用
    // 的不返回；顺序按 userId 排便于复现（契约上不做保证，同 listWorkerBankAccounts）。
    const rows = await this.db
      .select()
      .from(schema.autoGrabRules)
      .where(eq(schema.autoGrabRules.enabled, true))
      .orderBy(schema.autoGrabRules.userId);
    return rows.map(autoGrabRuleFromRow);
  }

  async getWorkerAvailability(
    workerId: string,
  ): Promise<WorkerAvailability | undefined> {
    // 同 getAutoGrabRule：路由 / 表单传来的 userId 先过形状检查，非法
    // 形状按不存在处理、不查库。
    if (!isPlausibleUserId(workerId)) return undefined;
    const rows = await this.db
      .select()
      .from(schema.workerAvailability)
      .where(eq(schema.workerAvailability.userId, workerId));
    return rows.length === 0 ? undefined : workerAvailabilityFromRow(rows[0]);
  }

  async saveWorkerAvailability(availability: WorkerAvailability): Promise<void> {
    // 形状非法的 userId 不查库（同 getWorkerAvailability），也不把非法
    // 原串拼进错误信息。
    if (!isPlausibleUserId(availability.workerId)) {
      throw new Error("saveWorkerAvailability: user not found");
    }
    const updatedAt = new Date();
    try {
      // 每个 Worker 至多一条：按 user_id upsert 覆盖（同 saveAutoGrabRule）。
      await this.db
        .insert(schema.workerAvailability)
        .values({
          userId: availability.workerId,
          weekly: availability.weekly,
          unavailableDates: availability.unavailableDates,
          updatedAt,
        })
        .onConflictDoUpdate({
          target: schema.workerAvailability.userId,
          set: {
            weekly: availability.weekly,
            unavailableDates: availability.unavailableDates,
            updatedAt,
          },
        });
    } catch (error) {
      if (
        isForeignKeyViolationOn(
          error,
          "worker_availability_user_id_users_id_fk",
        )
      ) {
        // 只带 userId，不挂原错误作 cause（同 saveAutoGrabRule 的红线）。
        throw new Error(
          `saveWorkerAvailability: user ${availability.workerId} not found`,
        );
      }
      // 其余写库错误同样剥离查询参数（同 saveAutoGrabRule）。
      throw redactedDbError("saveWorkerAvailability", error);
    }
  }

  async listWorkerAvailabilities(): Promise<WorkerAvailability[]> {
    // 一条 select 读完（#3110：批量判定一次查完，不逐 Worker 查）；顺序
    // 按 userId 排便于复现（契约上不做保证，同 listEnabledAutoGrabRules）。
    const rows = await this.db
      .select()
      .from(schema.workerAvailability)
      .orderBy(schema.workerAvailability.userId);
    return rows.map(workerAvailabilityFromRow);
  }

  async markAutoGrabPauseNotified(workerId: string, at: Date): Promise<boolean> {
    // 形状非法的 workerId 按不存在处理（同 getAutoGrabRule），不查库。
    if (!isPlausibleUserId(workerId)) return false;
    try {
      // 条件 UPDATE（ADR 0005）：只放行「规则存在且标记为空」，并发调用
      // 只有一个更新到行。时间一律用调用方传入的 at。
      const rows = await this.db
        .update(schema.autoGrabRules)
        .set({ pauseNotifiedAt: at })
        .where(
          and(
            eq(schema.autoGrabRules.userId, workerId),
            isNull(schema.autoGrabRules.pauseNotifiedAt),
          ),
        )
        .returning({ userId: schema.autoGrabRules.userId });
      return rows.length > 0;
    } catch (error) {
      // 剥离查询参数（同 saveAutoGrabRule 的红线）。
      throw redactedDbError("markAutoGrabPauseNotified", error);
    }
  }

  async clearAutoGrabPauseNotified(workerId: string): Promise<void> {
    // 形状非法的 workerId 按不存在处理，不查库（与 mark 同口径）。
    if (!isPlausibleUserId(workerId)) return;
    try {
      await this.db
        .update(schema.autoGrabRules)
        .set({ pauseNotifiedAt: null })
        .where(eq(schema.autoGrabRules.userId, workerId));
    } catch (error) {
      throw redactedDbError("clearAutoGrabPauseNotified", error);
    }
  }

  async claimJobPush(input: {
    jobId: string;
    workerId: string;
    dayKey: string;
    sentAt: Date;
    dailyLimit?: number;
  }): Promise<boolean> {
    return this.db.transaction(async (tx) => {
      if (input.dailyLimit !== undefined) {
        // 同一 Worker 的每日上限「计数 + 写入」串行化（写法同 claimJob
        // 的 #479）：事务级锁，事务结束自动释放。计数在锁之后，并发
        // 下第二个事务等锁，拿到时能看到第一个刚提交的记录。
        await tx.execute(
          sql`select pg_advisory_xact_lock(${JOB_PUSH_LOCK_NAMESPACE}, hashtext(${input.workerId}))`,
        );
        const counted = await tx
          .select({ total: sql<string>`count(*)` })
          .from(schema.jobPushDeliveries)
          .where(
            and(
              eq(schema.jobPushDeliveries.workerId, input.workerId),
              eq(schema.jobPushDeliveries.dayKey, input.dayKey),
            ),
          );
        if (Number(counted[0]?.total ?? 0) >= input.dailyLimit) {
          return false;
        }
      }
      // (job_id, worker_id) 主键冲突说明这 Worker 对这 Job 已推过：
      // 多实例并发下也只有一个 insert 返回行。
      const rows = await tx
        .insert(schema.jobPushDeliveries)
        .values({
          jobId: input.jobId,
          workerId: input.workerId,
          dayKey: input.dayKey,
          sentAt: input.sentAt,
        })
        .onConflictDoNothing()
        .returning({ jobId: schema.jobPushDeliveries.jobId });
      return rows.length > 0;
    });
  }

  async getOpenPhaseConfig(): Promise<OpenPhaseConfig> {
    // 每次读库（多实例约束：不在进程里缓存配置）。
    const rows = await this.db.select().from(schema.openPhaseConfig);
    // 单行表由迁移写入默认值且不进 truncateAll；行缺失时回落代码常量，
    // 不让读取方拿不到配置。空表说明预置行丢了（迁移没跑或被人删），
    // 每次读到都告警（不加「只打一次」标志：多实例不留跨请求状态）。
    if (rows.length === 0) {
      console.error(
        "[db] open_phase_config 缺少预置行，正在用代码默认值（DEFAULT_OPEN_PHASE_CONFIG）",
      );
      return { ...DEFAULT_OPEN_PHASE_CONFIG };
    }
    return openPhaseConfigFromRow(rows[0]);
  }

  async saveOpenPhaseConfig(config: OpenPhaseConfig): Promise<void> {
    // 单行表（id=1，CHECK 约束）：upsert 覆盖两个分钟数（写法同 saveSystemState）。
    await this.db
      .insert(schema.openPhaseConfig)
      .values({ id: 1, ...config })
      .onConflictDoUpdate({
        target: schema.openPhaseConfig.id,
        set: {
          favoriteMinutes: config.favoriteMinutes,
          priorityMinutes: config.priorityMinutes,
        },
      });
  }

  async getAutoGrabConfig(): Promise<AutoGrabConfig> {
    // 每次读库（多实例约束：不在进程里缓存配置）。
    const rows = await this.db.select().from(schema.autoGrabConfig);
    // 单行表由迁移写入默认值且不进 truncateAll；行缺失时回落代码常量，
    // 不让读取方拿不到配置。空表说明预置行丢了（迁移没跑或被人删），
    // 每次读到都告警（不加「只打一次」标志：多实例不留跨请求状态）。
    if (rows.length === 0) {
      console.error(
        "[db] auto_grab_config 缺少预置行，正在用代码默认值（DEFAULT_AUTO_GRAB_CONFIG）",
      );
      return { ...DEFAULT_AUTO_GRAB_CONFIG };
    }
    return autoGrabConfigFromRow(rows[0]);
  }

  async saveAutoGrabConfig(config: AutoGrabConfig): Promise<void> {
    // 单行表（id=1，CHECK 约束）：upsert 覆盖四项参数（写法同 saveOpenPhaseConfig）。
    await this.db
      .insert(schema.autoGrabConfig)
      .values({ id: 1, ...config })
      .onConflictDoUpdate({
        target: schema.autoGrabConfig.id,
        set: {
          manualGrabMinutes: config.manualGrabMinutes,
          dailyCap: config.dailyCap,
          minIntervalMinutes: config.minIntervalMinutes,
          minReliability: config.minReliability,
        },
      });
  }

  async listFeeRateSchedules(): Promise<FeeRateSchedule[]> {
    // 每次读库（多实例约束：不在进程里缓存配置）；生效解析在
    // effectiveFeeRates（core/fee-rates.ts）。seq 作最后次序键（#3124，
    // FEE-012）：并发追加的 createdAt 落在同一毫秒时按插入顺序返回。
    const rows = await this.db
      .select()
      .from(schema.feeRateSchedules)
      .orderBy(
        asc(schema.feeRateSchedules.effectiveFrom),
        asc(schema.feeRateSchedules.createdAt),
        asc(schema.feeRateSchedules.seq),
      );
    return rows.map(feeRateScheduleFromRow);
  }

  async appendFeeRateSchedule(
    input: Omit<FeeRateSchedule, "id">,
  ): Promise<FeeRateSchedule> {
    // 只追加（ADR 0033）：没有 update / delete，撤销未生效排期是追加
    // 一条当前值。范围校验在 core/fee-rates.ts，列约束兜底 ≥ 0。
    const rows = await this.db
      .insert(schema.feeRateSchedules)
      .values({
        id: crypto.randomUUID(),
        effectiveFrom: input.effectiveFrom,
        serviceFeeBps: input.rates.serviceFee.bps,
        serviceFeeFixed: input.rates.serviceFee.fixed,
        paymentFeeBps: input.rates.paymentFee.bps,
        paymentFeeFixed: input.rates.paymentFee.fixed,
        createdBy: input.createdBy ?? null,
        createdAt: input.createdAt,
      })
      .returning();
    return feeRateScheduleFromRow(rows[0]);
  }

  async saveJobOpenPhase(jobId: string, phase: JobOpenPhase): Promise<void> {
    // 按 jobId 覆盖（每张 Job 至多一条，写法同 saveWorkerProfile 的 upsert）。
    // startsAt 在 insert 和 onConflict 的 set 里都显式写 ?? null：
    // 不带的 phase 覆盖保存时要把旧值清成 NULL（覆盖写语义不变）。
    // pushed_at 同样 ?? null（#3151）：加价重开覆盖出新边界时清掉旧
    // 标记，新边界照常推送。
    await this.db
      .insert(schema.jobOpenPhases)
      .values({
        jobId,
        favoriteUntil: phase.favoriteUntil,
        priorityUntil: phase.priorityUntil,
        startsAt: phase.startsAt ?? null,
        favoritePushedAt: phase.favoritePushedAt ?? null,
        priorityPushedAt: phase.priorityPushedAt ?? null,
      })
      .onConflictDoUpdate({
        target: schema.jobOpenPhases.jobId,
        set: {
          favoriteUntil: phase.favoriteUntil,
          priorityUntil: phase.priorityUntil,
          startsAt: phase.startsAt ?? null,
          favoritePushedAt: phase.favoritePushedAt ?? null,
          priorityPushedAt: phase.priorityPushedAt ?? null,
        },
      });
  }

  async getJobOpenPhase(jobId: string): Promise<JobOpenPhase | undefined> {
    // 形状不合法的 jobId 不用查库（写法同 getJob #325）。
    if (!isPlausibleId(jobId)) return undefined;
    const rows = await this.db
      .select()
      .from(schema.jobOpenPhases)
      .where(eq(schema.jobOpenPhases.jobId, jobId));
    return rows.length === 0 ? undefined : jobOpenPhaseFromRow(rows[0]);
  }

  async listJobOpenPhases(
    jobIds: readonly string[],
  ): Promise<Map<string, JobOpenPhase>> {
    // 形状非法的 id 先滤掉再去重（同 getJobTitles / getJobPayments，
    // #1409——含 NUL 的串 PG 直接抛错）；滤完为空直接返回空 Map、
    // 不发 SQL（inArray 空数组生成不了合法的 IN 列表）。
    const ids = plausibleIds(jobIds);
    if (ids.length === 0) return new Map();
    // 一条 IN 查询拿全部（#2077，#1101：查库次数不随 open Job 数增长）。
    // 结果建 Map，调用方对顺序无要求，不加排序。
    const rows = await this.db
      .select()
      .from(schema.jobOpenPhases)
      .where(inArray(schema.jobOpenPhases.jobId, ids));
    return new Map(rows.map((row) => [row.jobId, jobOpenPhaseFromRow(row)]));
  }

  async listActiveOpenJobPhases(
    now: Date,
  ): Promise<Map<string, JobOpenPhase>> {
    // 仍生效的开放阶段（#3299）：一条 join 查询，行数只随「正在阶段中」
    // 的单数增长。两个 until 条件都要带上（含端点口径同
    // openPhaseAccess）：含压缩与跳过的阶段两者可能相等，只看
    // priorityUntil 会跟端口文档的口径对不上；已公开（两个 until 都
    // ≤ now）与非 open 的 Job 不返回。
    return this.activeOpenJobPhasesOn(this.db, now);
  }

  /** listActiveOpenJobPhases 的查询本体，browseOpenJobs 传事务执行器复用（#3360）。 */
  private async activeOpenJobPhasesOn(
    db: Db,
    now: Date,
  ): Promise<Map<string, JobOpenPhase>> {
    const rows = await db
      .select({ p: schema.jobOpenPhases })
      .from(schema.jobOpenPhases)
      .innerJoin(schema.jobs, eq(schema.jobs.id, schema.jobOpenPhases.jobId))
      .where(
        and(
          eq(schema.jobs.status, "open"),
          or(
            gt(schema.jobOpenPhases.favoriteUntil, now),
            gt(schema.jobOpenPhases.priorityUntil, now),
          ),
        ),
      );
    return new Map(
      rows.map((row) => [row.p.jobId, jobOpenPhaseFromRow(row.p)]),
    );
  }

  async markJobOpenPhasePushed(
    jobId: string,
    boundaries: { favoriteUntil?: Date; priorityUntil?: Date },
    pushedAt: Date,
  ): Promise<void> {
    // 只有库里的边界值等于传入值时才写对应列（#3151）：加价重开把边界
    // 覆盖成新值期间并发标记，不会把新边界误标成已推；没有匹配行的列
    // 不动。每列一条 UPDATE（一批至多两列，写入次数受推送额度限制）。
    // 边界可能直接来自 SQL now()（微秒精度，管不住插库来源与存量行），
    // 而 JS Date 只有毫秒：Repository 读回时驱动把微秒截断，等值比较
    // 永远对不上、标记写不进去，规则每轮重推、调度被自己的 NOTIFY 唤醒
    // 成紧循环（#3690）。所以比较时两边都按毫秒截断，不在写入时截。
    if (boundaries.favoriteUntil !== undefined) {
      await this.db
        .update(schema.jobOpenPhases)
        .set({ favoritePushedAt: pushedAt })
        .where(
          and(
            eq(schema.jobOpenPhases.jobId, jobId),
            boundaryEquals(schema.jobOpenPhases.favoriteUntil, boundaries.favoriteUntil),
          ),
        );
    }
    if (boundaries.priorityUntil !== undefined) {
      await this.db
        .update(schema.jobOpenPhases)
        .set({ priorityPushedAt: pushedAt })
        .where(
          and(
            eq(schema.jobOpenPhases.jobId, jobId),
            boundaryEquals(schema.jobOpenPhases.priorityUntil, boundaries.priorityUntil),
          ),
        );
    }
  }

  async setRequesterMark(
    ownerId: string,
    workerId: string,
    kind: RequesterMarkKind,
    markedBy?: string | null,
  ): Promise<void> {
    // 同一 (ownerId, workerId) 只留一条：后写覆盖（createdAt 一并更新为
    // 本轮标记的设置时刻）。onConflictDoUpdate 里也要写 markedBy：
    // 不传（null）的覆盖写会清掉旧标记人，#3707。
    const createdAt = new Date();
    await this.db
      .insert(schema.requesterWorkerMarks)
      .values({ ownerId, workerId, kind, createdAt, markedBy: markedBy ?? null })
      .onConflictDoUpdate({
        target: [schema.requesterWorkerMarks.ownerId, schema.requesterWorkerMarks.workerId],
        set: { kind, createdAt, markedBy: markedBy ?? null },
      });
  }

  async getRequesterMark(
    ownerId: string,
    workerId: string,
  ): Promise<RequesterMarkKind | undefined> {
    // 形状不合法的 id 不用查库（写法同 getWorkerProfile #325）。
    if (!isPlausibleId(ownerId) || !isPlausibleUserId(workerId)) {
      return undefined;
    }
    const rows = await this.db
      .select({ kind: schema.requesterWorkerMarks.kind })
      .from(schema.requesterWorkerMarks)
      .where(
        and(
          eq(schema.requesterWorkerMarks.ownerId, ownerId),
          eq(schema.requesterWorkerMarks.workerId, workerId),
        ),
      );
    return rows.length === 0 ? undefined : rows[0].kind;
  }

  async getRequesterMarkDetail(
    ownerId: string,
    workerId: string,
  ): Promise<RequesterMark | undefined> {
    // 形状不合法的 id 不用查库（守卫同 getRequesterMark）。
    if (!isPlausibleId(ownerId) || !isPlausibleUserId(workerId)) {
      return undefined;
    }
    const rows = await this.db
      .select()
      .from(schema.requesterWorkerMarks)
      .where(
        and(
          eq(schema.requesterWorkerMarks.ownerId, ownerId),
          eq(schema.requesterWorkerMarks.workerId, workerId),
        ),
      );
    return rows.length === 0 ? undefined : requesterMarkFromRow(rows[0]);
  }

  async listRequesterMarksForWorker(
    workerId: string,
  ): Promise<Map<string, RequesterMarkKind>> {
    // 形状不合法的 id 不用查库（写法同 getRequesterMark #325）。
    if (!isPlausibleUserId(workerId)) return new Map();
    const rows = await this.db
      .select({
        ownerId: schema.requesterWorkerMarks.ownerId,
        kind: schema.requesterWorkerMarks.kind,
      })
      .from(schema.requesterWorkerMarks)
      .where(eq(schema.requesterWorkerMarks.workerId, workerId));
    return new Map(rows.map((r) => [r.ownerId, r.kind]));
  }

  async listRequesterMarks(ownerId: string): Promise<RequesterMark[]> {
    if (!isPlausibleId(ownerId)) return [];
    const rows = await this.db
      .select()
      .from(schema.requesterWorkerMarks)
      .where(eq(schema.requesterWorkerMarks.ownerId, ownerId))
      .orderBy(schema.requesterWorkerMarks.workerId);
    return rows.map(requesterMarkFromRow);
  }

  async removeRequesterMark(ownerId: string, workerId: string): Promise<void> {
    // 没有这条标记时删除 0 行，同 fake 的 no-op 语义。
    if (!isPlausibleId(ownerId) || !isPlausibleUserId(workerId)) {
      return;
    }
    await this.db
      .delete(schema.requesterWorkerMarks)
      .where(
        and(
          eq(schema.requesterWorkerMarks.ownerId, ownerId),
          eq(schema.requesterWorkerMarks.workerId, workerId),
        ),
      );
  }

  async createWorkerCredential(
    credential: WorkerCredential,
  ): Promise<WorkerCredential> {
    try {
      const rows = await this.db
        .insert(schema.workerCredentials)
        .values({
          id: credential.id,
          workerId: credential.workerId,
          typeId: credential.typeId,
          licenceNumber: credential.licenceNumber,
          photoRef: credential.photoRef,
          status: credential.status,
          expiresAt: credential.expiresAt ?? null,
          reviewedBy: credential.reviewedBy ?? null,
          reviewedAt: credential.reviewedAt ?? null,
          submittedAt: credential.submittedAt,
        })
        .returning();
      return workerCredentialFromRow(rows[0]);
    } catch (error) {
      // 并发下同一 Worker 同一类型的第二条 pending：部分唯一索引只放
      // 一条过（写法同 createWarrantyClaim 的冲突转换）。
      if (
        isUniqueViolationOn(error, "worker_credentials_one_pending_per_type")
      ) {
        throw new DuplicatePendingCredentialError();
      }
      throw error;
    }
  }

  async listWorkerCredentials(workerId: string): Promise<WorkerCredential[]> {
    // 形状不合法的 userId 不用查库（写法同 getWorkerProfile）。
    if (!isPlausibleUserId(workerId)) return [];
    const rows = await this.db
      .select()
      .from(schema.workerCredentials)
      .where(eq(schema.workerCredentials.workerId, workerId))
      .orderBy(schema.workerCredentials.seq);
    return rows.map(workerCredentialFromRow);
  }

  // 证件照片只给 Operator（#496）：按 photoRef 精确查，ref 不做
  // isPlausibleUserId 一类的形状过滤（证件 ref 形如 photo/wc-1），
  // 也不按 status 过滤（审核过的记录照片照旧只有 Operator 能读）。
  // photoRef 无唯一约束（重新申请会传新照片），limit 1 取一条即可。
  async findWorkerCredentialByPhotoRef(
    ref: string,
  ): Promise<WorkerCredential | undefined> {
    const rows = await this.db
      .select()
      .from(schema.workerCredentials)
      .where(eq(schema.workerCredentials.photoRef, ref))
      .limit(1);
    return rows.length === 0 ? undefined : workerCredentialFromRow(rows[0]);
  }

  async listPendingCredentials(): Promise<WorkerCredential[]> {
    const rows = await this.db
      .select()
      .from(schema.workerCredentials)
      .where(eq(schema.workerCredentials.status, "pending"))
      .orderBy(schema.workerCredentials.submittedAt, schema.workerCredentials.seq);
    return rows.map(workerCredentialFromRow);
  }

  async reviewCredential(
    id: string,
    review: WorkerCredentialReview,
  ): Promise<
    | { ok: true; credential: WorkerCredential }
    | { ok: false; reason: "not-found" | "not-pending" }
  > {
    // 先挡掉不像 id 的输入（含 NUL 等），别让它打到库上变成 5xx。
    if (!isPlausibleId(id)) return { ok: false, reason: "not-found" };
    // 条件更新（写法同 submitRepair）：并发的第二次审核等行锁释放后
    // 重查条件、更新 0 行，只有一次成功。驳回写理由（#2799），通过写
    // null（pending 记录本没有理由，与 fake 的行为一致）。
    const rows = await this.db
      .update(schema.workerCredentials)
      .set({
        status: review.status,
        expiresAt: review.status === "verified" ? review.expiresAt : null,
        rejectReason: review.status === "rejected" ? review.reason : null,
        reviewedBy: review.reviewedBy,
        reviewedAt: review.reviewedAt,
      })
      .where(
        and(
          eq(schema.workerCredentials.id, id),
          eq(schema.workerCredentials.status, "pending"),
        ),
      )
      .returning();
    if (rows.length > 0) {
      return { ok: true, credential: workerCredentialFromRow(rows[0]) };
    }
    // 0 行再按 id 查一次，区分 not-found 与 not-pending。
    const existing = await this.db
      .select({ status: schema.workerCredentials.status })
      .from(schema.workerCredentials)
      .where(eq(schema.workerCredentials.id, id));
    return existing.length === 0
      ? { ok: false, reason: "not-found" }
      : { ok: false, reason: "not-pending" };
  }

  async saveOtpChallenge(
    challenge: OtpChallenge,
    minResendIntervalMs?: number,
  ): Promise<boolean> {
    // 每个手机号只有最新一条挑战：upsert 覆盖。带重发间隔时冲突行要
    // 满足 last_sent_at <= 本次发送时刻 - 间隔才更新（同一条语句里判断，
    // 并发插入会在唯一索引上排队，后到的看到先到的那行，更新 0 行）。
    const rows = await this.db
      .insert(schema.otpChallenges)
      .values(challenge)
      .onConflictDoUpdate({
        target: schema.otpChallenges.phone,
        set: {
          codeHash: challenge.codeHash,
          expiresAt: challenge.expiresAt,
          attempts: challenge.attempts,
          lastSentAt: challenge.lastSentAt,
        },
        setWhere:
          minResendIntervalMs === undefined
            ? undefined
            : lte(
                schema.otpChallenges.lastSentAt,
                new Date(challenge.lastSentAt.getTime() - minResendIntervalMs),
              ),
      })
      .returning({ phone: schema.otpChallenges.phone });
    return rows.length > 0;
  }

  async getOtpChallenge(phone: string): Promise<OtpChallenge | undefined> {
    const rows = await this.db
      .select()
      .from(schema.otpChallenges)
      .where(eq(schema.otpChallenges.phone, phone));
    return rows.length === 0 ? undefined : otpChallengeFromRow(rows[0]);
  }

  async deleteOtpChallenge(phone: string, codeHash?: string): Promise<void> {
    await this.db
      .delete(schema.otpChallenges)
      .where(
        codeHash === undefined
          ? eq(schema.otpChallenges.phone, phone)
          : and(
              eq(schema.otpChallenges.phone, phone),
              eq(schema.otpChallenges.codeHash, codeHash),
            ),
      );
  }

  async consumeOtpChallenge(
    phone: string,
    codeHash: string,
  ): Promise<boolean> {
    // 单条带条件的 DELETE … RETURNING（ADR 0005）：并发消费同一验证码
    // 时只有一个请求删到行，另一个 0 行，以「这次删到了没有」为准。
    const rows = await this.db
      .delete(schema.otpChallenges)
      .where(
        and(
          eq(schema.otpChallenges.phone, phone),
          eq(schema.otpChallenges.codeHash, codeHash),
        ),
      )
      .returning({ phone: schema.otpChallenges.phone });
    return rows.length > 0;
  }

  async recordOtpAttempt(
    phone: string,
    codeHash: string,
    maxAttempts: number,
  ): Promise<number | undefined> {
    // 带条件的原子 UPDATE（不是读后写）：并发计次不丢、不会超过上限，
    // 挑战已删、已被重发覆盖或次数已满时更新 0 行，不会把挑战插回去。
    const rows = await this.db
      .update(schema.otpChallenges)
      .set({ attempts: sql`${schema.otpChallenges.attempts} + 1` })
      .where(
        and(
          eq(schema.otpChallenges.phone, phone),
          eq(schema.otpChallenges.codeHash, codeHash),
          lt(schema.otpChallenges.attempts, maxAttempts),
        ),
      )
      .returning({ attempts: schema.otpChallenges.attempts });
    return rows.length === 0 ? undefined : rows[0].attempts;
  }

  /**
   * 抢单列表变化的 NOTIFY（#1107、#2191）：有环境事务时改在事务里发
   * （PG 提交后才投递、回滚不投递，PROJECT.md 的 NOTIFY 约定；原来的
   * 「提交后用独立连接发」在环境事务里等于提交前发），包一层 savepoint
   * ——pg_notify 出错会中止整个事务，失败只记日志、不让通知失败中止
   * 业务事务（同 notifyJobListChanged 的吞错约定）。没有环境事务时
   * 照旧由调用方提交后用独立连接发。
   */
  private async signalJobListChanged(jobId: string): Promise<void> {
    const ambient = currentAmbientTx();
    if (ambient === undefined) {
      await notifyJobListChanged(this.pool, jobId);
      return;
    }
    try {
      await ambient.transaction(async (sp) => {
        await sp.execute(
          sql`select pg_notify(${JOB_OPENED_CHANNEL}, ${jobId})`,
        );
      });
    } catch (error) {
      const name = error instanceof Error ? error.name : "unknown";
      console.error(`notify job_opened failed (jobId=${jobId}): ${name}`);
    }
  }

  exclusive<T>(
    key: "payout" | "advance",
    fn: () => Promise<T>,
  ): Promise<T> {
    // 必须先过这层进程内串行再拿锁，两条分支都要：锁要占一条连接
    // （环境事务分支占的是事务自己的连接），fn 里的业务写入还要再向
    // 同一个池借连接，若同池的多个调用都挂着等锁，池会被借空而死锁——
    // Web 池默认 max 10，被借满时 runPayout（老分支）持锁写账要等
    // 5 秒建连超时才失败。
    // 例外：环境事务已持有同 key 的锁时（同 key 重入）不进排队直接跑
    // fn——否则排在它前面、正等这把锁的另一个事务要等本事务提交，而本
    // 事务又在排队里等那个事务，进程内互相卡死（PG 检测不到）。换 key
    // 由 claimAmbientExclusive 抛错，也在排队前。
    const ambient = currentAmbientTx();
    if (ambient !== undefined) {
      try {
        if (claimAmbientExclusive(key) === "reentrant") return fn();
      } catch (error) {
        return Promise.reject(error);
      }
    }
    const run = (this.exclusiveTurns.get(key) ?? Promise.resolve()).then(() =>
      this.inExclusiveTurn(key, fn, ambient),
    );
    // 无论成败都放行下一次排队；调用方拿到的是原始结果 / 原始异常
    this.exclusiveTurns.set(
      key,
      run.then(
        () => undefined,
        () => undefined,
      ),
    );
    return run;
  }

  /** exclusiveTurns 排到后的执行：按是否在环境事务里分两条分支（#3267）。 */
  private async inExclusiveTurn<T>(
    key: "payout" | "advance",
    fn: () => Promise<T>,
    ambient: Db | undefined,
  ): Promise<T> {
    if (ambient === undefined) {
      return this.withExclusiveLock(key, fn);
    }
    // 环境事务分支（本事务首次拿锁，exclusive 已登记）：锁与 fn 的业务
    // 写、审计行同在一个事务连接上，一起提交或回滚，锁随事务结束释放。
    // 一个事务只拿一把锁，两把事务级锁交叉等待会互相卡死。
    // 锁键与 withExclusiveLock 逐字一致：两种分支、多个进程互斥同一把锁。
    await ambient.execute(
      sql`select pg_advisory_xact_lock(${EXCLUSIVE_LOCK_NAMESPACE}, hashtext(${"labors:" + key}))`,
    );
    return fn();
  }

  /**
   * 环境事务外的分支（runPayout、advanceToNow 等）：另借一条连接拿
   * advisory xact lock 后执行 fn。同一 key 的锁全库同时只有一把，多个
   * 进程（各自独立的连接池）也因此串行。锁事务本身不写数据：fn 里的
   * 业务写入照常走 this.db（连接池、各自自动提交），不放进这个事务——
   * runPayout 有意留在环境事务外调用：中途失败时已转账的账目必须留下，
   * 不能被一起回滚，审计由资金票在命令返回后用 record() 单独写。
   * 在环境事务里调用不走这条分支（见 inExclusiveTurn）。
   */
  private async withExclusiveLock<T>(
    key: "payout" | "advance",
    fn: () => Promise<T>,
  ): Promise<T> {
    const client = await this.pool.connect();
    // 借出的连接没有池的 idle error 监听（pg-pool 借出时会把挂在自己
    // 身上的摘掉）：借出期间被服务端断开（数据库重启、网络闪断）而
    // 这里不挂监听，就是未处理的 'error' 事件，整个 Web 进程直接退出
    // （#373）。挂上监听只记一行日志：正在 await 的查询
    // 照常 reject、走下面的回滚路径；文案中性、不打印错误对象或
    // 连接串（连接串含密码，同 #210）。
    const onClientError = (err: Error & { code?: string }) => {
      const suffix =
        typeof err.code === "string" && err.code !== ""
          ? `（code: ${err.code}）`
          : "";
      console.error(`[db] exclusive 锁连接出错：${err.message}${suffix}`);
    };
    client.on("error", onClientError);
    // BEGIN / ROLLBACK 能正常收尾才算连接可用；否则带错误释放，
    // 让池报废这条连接，不把坏连接还给下一个借用人。
    let connectionUsable = false;
    try {
      await client.query("BEGIN");
      try {
        await client.query("SELECT pg_advisory_xact_lock($1, hashtext($2))", [
          EXCLUSIVE_LOCK_NAMESPACE,
          `labors:${key}`,
        ]);
        const result = await fn();
        await client.query("COMMIT");
        connectionUsable = true;
        return result;
      } catch (error) {
        // 失败回滚后重新抛出；xact lock 随事务结束释放。
        try {
          await client.query("ROLLBACK");
          connectionUsable = true;
        } catch {
          // 回滚也失败：连接已不可用，保持 connectionUsable = false
        }
        throw error;
      }
    } finally {
      // 归还前摘掉监听：回池后再出错归池级的 error 处理（#210），不重复记。
      client.off("error", onClientError);
      client.release(
        connectionUsable ? undefined : new Error("exclusive 的锁连接已失效"),
      );
    }
  }
}
