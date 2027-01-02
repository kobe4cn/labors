// Job 发布、查询、Grab 前改价与取消的命令（#466 从 marketplace.ts 拆出）。

import { callOutSettlementEntries, postGrabCancelSplit } from "../call-out-settlement";
import { serviceFeeFor, snapshotOf } from "../category";
import {
  PAYMENT_FEE_ACCOUNT,
  paymentFeeFor,
  paymentTotal,
} from "../payment-fee";
import { validCredentialTypeIdsFor } from "../credential";
import { effectiveFeeRates } from "../fee-rates";
import { normalizeDeliveryFields, type DeliveryFields } from "../delivery-job";
import {
  EQUIPMENT_IDS,
  isEquipmentId,
  type EquipmentId,
} from "../equipment";
import { normalizeJobAddress } from "../job-address";
import { validateJobPhotos } from "../job-photos";
import { netForJob, refundEntriesForJob } from "../job-refund";
import type { LedgerEntry, NewLedgerEntry } from "../ledger";
import { assertCents, MAX_JOB_PRICE_CENTS } from "../money";
import type { Cents } from "../money";
import { canReopen, earliestReopenEnd } from "../no-show-reopen";
import {
  maxReopenEnd,
  validateReopenEnd,
  type ReopenEndVerdict,
} from "../no-show-reopen-extension";
import { opsAlert } from "../ops-alert";
import { canPayTopUp, exceedsPaymentLimit } from "../payment-limit";
import {
  isGatewayRateLimitedError,
  PaymentIntentConflictError,
  RefundAlreadyCompletedError,
} from "../ports";
import type {
  Assignment,
  CategorySnapshot,
  Clock,
  CredentialType,
  Job,
  JobPayment,
  JobStatus,
  LocalizedText,
  NotificationEvent,
  OpenJobCandidate,
  OrganizationMember,
  PaymentIntentInfo,
  Repository,
  SavedPaymentMethod,
  TimeWindow,
  TopUp,
  WorkerProfile,
} from "../ports";
import type { JobOpenPhase } from "../ports/open-phase";
import {
  hasPendingVariation,
  isVariationExpired,
  respondToLatestVariation,
} from "../variation";
import { putPhoto, type MarketplaceContext, type PhotoUpload } from "./context";
import { TopUpAlreadyPaidError } from "./top-up-already-paid";
import { TopUpAlreadyPendingError } from "./top-up-already-pending";
import { JobPriceChangedError } from "./job-price-changed";
import { JobStatusChangedError } from "./job-status-changed";
import { cancelAndVoidTopUp } from "./top-up-void";
import {
  notifyVariationApproved,
  variationApprovalEntries,
} from "./acceptance";
import {
  adminsOf,
  currentAssignmentForJob,
  noShowGraceFor,
  paymentRecipientsFor,
  preconditionOf,
  recipientsFor,
} from "./shared";
import { PublishJobRejectedError } from "../publish-job-rejected";
import {
  publishTimeWindowRejection,
  type PublishTimeWindowRejection,
} from "../publish-time-window";
import {
  MAX_DESCRIPTION_LENGTH,
  MAX_TITLE_LENGTH,
  parseFreeText,
  parseStrictText,
} from "../text-fields";

// #1061：错误类型挪到 ../publish-job-rejected（拆掉与 delivery-job 的
// 循环引用），原路径的导出保持可用——桶文件 marketplace.ts 与发布表单、
// 路由的既有 import 不用改。
export {
  isPublishJobRejectedError,
  PublishJobRejectedError,
  type PublishJobRejectedCode,
  type PublishJobRejectedField,
} from "../publish-job-rejected";

/**
 * publishJob 因「Organization 实际要付的总额（Job 价格 + Service Fee +
 * 支付手续费，#2959）超过 Member 的单张付款上限」拒绝发布（#866，
 * ADR 0010）：HTTP 层映射
 * 400，不落库、不创建 PaymentIntent。与 PublishJobRejectedError 分开：
 * 那个按字段回填表单，这个没有对应字段（上限来自授权，不是表单输入）。
 */
export class PaymentLimitExceededError extends Error {
  constructor() {
    super(
      "job price plus service fee plus payment fee exceeds the payment limit",
    );
    this.name = "PaymentLimitExceededError";
  }
}

// TopUpAlreadyPendingError / isTopUpAlreadyPendingError 原地定义在
// #2186 前在这里；现在放独立模块（acceptance.ts 的 approveVariation 也
// 要抛它，反向 import jobs.ts 会成环），这里原样再导出，对外入口不变。
export {
  TopUpAlreadyPendingError,
  isTopUpAlreadyPendingError,
} from "./top-up-already-pending";
// JobPriceChangedError / isJobPriceChangedError 同上放独立模块（#3201，
// 改价并发落败），这里原样再导出，对外入口不变。
export {
  JobPriceChangedError,
  isJobPriceChangedError,
} from "./job-price-changed";
// JobStatusChangedError / isJobStatusChangedError 同上放独立模块（#3827，
// 取消时状态已被并发改过），这里原样再导出，对外入口不变。
export {
  JobStatusChangedError,
  isJobStatusChangedError,
} from "./job-status-changed";
// TopUpAlreadyPaidError / isTopUpAlreadyPaidError 同上放独立模块
// （top-up-void.ts 的 "paid" 结果在 abandonTopUp 里转成它），这里原样
// 再导出，对外入口不变。
export {
  TopUpAlreadyPaidError,
  isTopUpAlreadyPaidError,
} from "./top-up-already-paid";

/**
 * changeJobPrice 的结果（#2041，ADR 0018）：降价立即生效返回 changed；
 * 加价只记待补付，返回 topUpPending——Job 价格不变，客户端凭
 * clientSecret 在付款页完成补付，到账由 confirmTopUp 改价记账。
 */
export type ChangeJobPriceResult =
  | { kind: "changed"; job: Job }
  | { kind: "topUpPending"; topUp: TopUp; clientSecret: string };

/**
 * hideJob 因「Job 不是本人名下的、不存在或状态不是 paymentFailed」拒绝
 * （#1413，#695 决定 Q2=A：支付失败的单只读、可隐藏，重试走重新发布）：
 * 写 hiddenAt 之前抛，Job 不动。重复隐藏已隐藏的单不算这条——那是幂等
 * 成功，返回 false 时按状态确认后再决定。
 */
export class JobNotHideableError extends Error {
  readonly jobId: string;
  constructor(jobId: string) {
    super(`job ${jobId} is not hideable`);
    this.name = "JobNotHideableError";
    this.jobId = jobId;
  }
}

/**
 * reopenAfterNoShow 带的延长目标不合法（#2705）：延长只能是合法
 * Date、不早于当前结束时间、不晚于原结束时间 + 12 小时
 *（maxReopenEnd，#2533）。校验在任何写入之前做，抛错时 Job、
 * Assignment、账本都不动。reason 取 validateReopenEnd 的判定值。
 */
export class ReopenEndInvalidError extends Error {
  readonly jobId: string;
  readonly reason: Exclude<ReopenEndVerdict, "ok">;
  constructor(jobId: string, reason: Exclude<ReopenEndVerdict, "ok">) {
    super(
      `job ${jobId} cannot be reopened with that Time Window end: ${reason}`,
    );
    this.name = "ReopenEndInvalidError";
    this.jobId = jobId;
    this.reason = reason;
  }
}

/** 判断是否延长目标拒绝：instanceof 失效时按 name 兜底（理由同 isPaymentLimitExceededError）。 */
export function isReopenEndInvalidError(
  error: unknown,
): error is ReopenEndInvalidError {
  if (error instanceof ReopenEndInvalidError) {
    return true;
  }
  return error instanceof Error && error.name === "ReopenEndInvalidError";
}

/**
 * 支付失败的原因码白名单（#1125，ADR 0010）：failJobPayment 只接受这
 * 五个机器码，网关的原始 error.message 与发卡行的原始 declineCode 不
 * 入库、不进日志。#524 通知管理员要用其中的 requires_action。
 * payment_canceled 来自待付款超时对账：网关意图被取消、单判
 * paymentFailed 时写（#3342）。
 */
export const PAYMENT_FAILURE_REASONS = [
  "requires_action",
  "card_declined",
  "gateway_error",
  "rate_limited",
  "payment_canceled",
] as const;

export type PaymentFailureReason = (typeof PAYMENT_FAILURE_REASONS)[number];

/**
 * 网关 webhook 事件带回的扣款金额与币种（#1126，#523 决定 1 (c)）：
 * 在付款记录没有 intent 时把事件关联到本单；intent 一致的 succeeded
 * 也用它核对金额与币种（SYS-041），都不用来记账（记账只取付款记录的
 * price / fee）。三项都可缺省——事件里没有、或类型不对时省略；金额、
 * 币种缺了就按不符处理，customer 见下。整个 charged 缺省（不传）表示
 * 进程内的可信调用（Fake 网关、付款对账），不做金额币种核对。
 */
export interface ChargedAmount {
  /** 事件里的金额，最小货币单位（新西兰分），与付款记录的 price + fee + paymentFee（三项合计）同单位。 */
  amount?: number;
  /** 事件里的币种码；本平台只收新西兰元，只认小写 nzd。 */
  currency?: string;
  /** 事件里 PaymentIntent 的 Stripe Customer id（#1400）；与付款记录上的严格相等才算一致。 */
  customer?: string;
}

/**
 * 兜底关联时的 Stripe Customer 核对（#1400，#1340 验收后续）：事件里的
 * Customer 与付款记录发布那一刻存的（ADR 0010）严格相等才算本单的
 * 扣款，原样比较、不归一化；两边都缺失也算一致（在线付款的记录与
 * intent 都不带 Customer）。只在付款记录没有 intent 的兜底路径上用：
 * 那时没有 intent 可对，多核一项就不至于只凭 metadata.jobId 认下别的
 * 单的扣款（纵深防御：metadata.jobId 只在服务端写入、事件已验签，实际
 * 风险低）。调用方不要把两边的值写进日志和告警。
 */
function fallbackCustomerMatches(
  payment: JobPayment,
  charged: ChargedAmount | undefined,
): boolean {
  return charged?.customer === payment.customer?.customerId;
}

/**
 * 判断是否单张付款上限拒绝：instanceof 失效时按 name 兜底，理由与
 * isPublishJobRejectedError 相同（路由测试 vi.resetModules() 会让两边
 * 各持一份 marketplace.ts 实例），name 全仓唯一。
 */
export function isPaymentLimitExceededError(
  error: unknown,
): error is PaymentLimitExceededError {
  if (error instanceof PaymentLimitExceededError) {
    return true;
  }
  return error instanceof Error && error.name === "PaymentLimitExceededError";
}

export interface PublishJobInput {
  requesterId: string;
  /**
   * 以 Organization 名义发布时的发布 Member 的用户 id（ADR 0007）：
   * 命令层实时校验成员关系后填入，requesterId 此时是 Organization id。
   * 个人发布不带这个键。
   */
  publishedBy?: string;
  /**
   * 标题：未校验的外部输入（HTTP 表单直通），由 parseStrictText 在查
   * Category、落库前校验（#1131），非法即拒绝、不产生副作用；落库用
   * trim 后的值。
   */
  title: string;
  /**
   * 用户内容：保存原文和原文语言。text 是未校验的外部输入，由
   * parseFreeText 在落库前校验（#1131，保留 TAB / LF / CR），落库用
   * trim 后的 text、lang 原样。
   */
  description: LocalizedText;
  /** Job 价格（Worker 到手），不含 Service Fee。 */
  price: Cents;
  timeWindow: TimeWindow;
  /**
   * 地址（#163）：可选，四个字段要么都给、要么都不给。字段是
   * 未校验的外部输入（HTTP 表单直通），由 normalizeJobAddress
   * 在落库前校验，非法即拒绝、不产生副作用。
   */
  address?: {
    street: unknown;
    suburb: unknown;
    city: unknown;
    postcode: unknown;
  };
  /**
   * Category id（#265 起必填，#316）：必须是已存在且启用的 Category，
   * 发布时把参数快照存进 Job、Service Fee 按快照费率算。字段是
   * 未校验的外部输入（HTTP 表单直通），在落库前校验；缺了抛
   * categoryRequired（表单层先挡成 required，这里兜底）。
   */
  categoryId: string;
  /**
   * 所需 Equipment（#381）：可选，EQUIPMENT_IDS 四项的子集，去重后按
   * 固定顺序保存。字段是未校验的外部输入（HTTP 表单直通），由
   * normalizeRequiredEquipment 在落库前校验，非法即拒绝、不产生副作用。
   */
  requiredEquipment?: unknown;
  /**
   * 所需 Credential 类型（#499 拆 1/2）：可选，启用中的 Credential 类型
   * id 的数组，去重后按类型的 sortOrder 保存（发布表单字段在 #500）。
   * 字段是未校验的外部输入（HTTP 表单直通），由
   * normalizeRequiredCredentials 在落库前校验，非法即拒绝、不产生副作用。
   */
  requiredCredentials?: unknown;
  /**
   * 送货字段（#474）：categoryId 为 delivery 时必填（取货地址用现有
   * address 四字段，#12 的决定 2），由 normalizeDeliveryFields 在落库前
   * 校验，缺字段或格式不对即拒绝、不产生副作用。别的 Category 传了
   * 不读取、不保存（#12 的决定 7）。字段是未校验的外部输入（HTTP
   * 表单直通）。
   */
  delivery?: unknown;
  /**
   * 发布时附带的照片（#2300，#1492 拍板：最多 JOB_PHOTO_LIMIT 张、只收
   * JPEG / PNG / WebP、允许相册）：未校验的外部输入（HTTP 表单直通），
   * 由 validateJobPhotos 在任何写入之前按字节魔数整批校验，不合法整单
   * 拒绝；字符串形式拒（只收字节数据）。Job 落库、重复令牌检查都通过
   * 之后按提交顺序 put 进 PhotoStore、refs 记到 Job 上；写失败只记一行
   * 日志不抛（#2300 拍板 A，口径同开放阶段的降级）。发布页的文件控件
   * 与错误回显由下一张子票接上。
   */
  photos?: readonly PhotoUpload[];
  /**
   * 以 Organization 名义发布的 Member 的单张付款上限（#866，ADR
   * 0010）：只由命令层按实时查到的成员授权填，调用方传不进来（命令
   * 门面 Omit 后显式覆盖）。undefined = 不限（个人发布与管理员）。
   * 超限在落库前拒绝。
   */
  paymentLimitCents?: Cents;
  /**
   * 离线扣款用的已保存付款方式（#1125，ADR 0010）：只由命令层实时读
   * Organization 的绑定填（Organizations.getSavedPaymentMethod），调用方
   * 传不进来（命令门面 Omit 后显式覆盖）。带 customer 时按离线扣款创建
   * PaymentIntent（off_session + confirm），Job 照常停在待付款等 webhook；
   * 个人发布不带这个键。
   */
  customer?: SavedPaymentMethod;
  /**
   * 取货/送达地址的门牌级坐标（#1833，ADR 0017）：只由服务端按
   * AddressFinder 地址 id 回查、与提交地址一致才填入（路由 action 的
   * verifiedCoordinates），不接受浏览器提交的坐标。undefined = 手改 /
   * 手输地址或回查失败，照常发布、不存坐标。隐私数据（ADR 0017）：
   * 不进日志和错误信息。
   */
  addressLat?: number;
  addressLng?: number;
  /** 送达地址的坐标（#1833）：约定同上，只在 delivery 类时写。 */
  dropoffLat?: number;
  dropoffLng?: number;
  /**
   * 发布提交令牌（#1433，#1128 的方案 A，防重复提交）：发布页每次加载
   * 生成一个 UUID，随确认步骤原样带回。带同一令牌的第二次提交在存储侧
   * （部分唯一索引）回滚并抛 JobSubmissionDuplicateError，这里按归属查
   * 回先落库的那张 Job：同一 Requester 的同一身份（个人发布两边
   * publishedBy 都是 undefined）直接返回它、不再调网关；别人的令牌原样
   * 抛出，由命令层映射 409。undefined 时存储侧不写令牌、行为不变
   * （#1432），个人发布不去重。
   */
  submissionToken?: string;
}

/**
 * Grab 前改价 / 取消的不变式（PR #456 B1）：open Job 在账本里的托管
 * 净额（SECURED:<jobId>）必须等于 job.price。两处都是先读 Job、再在
 * 事务外读账本、最后以 {status, price} 条件写入；价格能改回原值（A→B→A），
 * 读账本时若价格正处在 B，条件写仍会成立，按 B 的账去退 / 补就会多退
 * 少收。读到的两份快照对不上就按并发修改拒绝（与条件写失败同一种
 * 错误：普通 Error，调用方不区分）。账本为空的 Job（发布时记账失败）
 * 同样不满足、被拒，避免把 SECURED 记成负数或凭空记 Service Fee。
 */
function assertSecuredMatchesPrice(
  job: Job,
  ledger: readonly LedgerEntry[],
): { securedNet: number; feeNet: number } {
  const net = netForJob(job.id, ledger);
  if (net.securedNet !== job.price) {
    throw new Error(
      `job ${job.id} was modified concurrently (secured amount does not match price)`,
    );
  }
  return net;
}

/**
 * Category id 的格式白名单：预置 Category 的 id 都是小写 kebab-case。
 * 不合格的 id（控制字符、斜杠、协议、近形字符、空串、超长串）在 Core
 * 挡掉、不进库——PostgreSQL 的 text 不收 NUL，交给数据库会冒成 5xx。
 * 导出给运营后台新增页（#364）用同一条规则校验，保证新建的 id 一定能
 * 用来发布。
 */
export const CATEGORY_ID = /^[a-z0-9-]{1,64}$/;

/**
 * 按 id 取启用的 Category 并生成发布时的参数快照（#265）：id 不是字符串、
 * 格式不合格、Category 不存在或已停用，一律按同一个错误拒绝——不区分
 * 「查无此类别」与「格式不对」，错误 message 不带用户输入原文。
 * Service Fee 与支付手续费都按 now 时刻的生效值写进快照（#2940 / #3044，
 * ADR 0033）：支付手续费按 Category 的覆盖模式取（off 显式 0/0、custom
 * 用 Category 自己的、跟随全局用全局生效值）。
 */
async function loadCategorySnapshot(
  repo: Repository,
  categoryId: unknown,
  now: Date,
): Promise<CategorySnapshot> {
  if (typeof categoryId !== "string" || !CATEGORY_ID.test(categoryId)) {
    throw new PublishJobRejectedError("categoryId", "categoryUnavailable");
  }
  const category = await repo.getCategory(categoryId);
  if (category === undefined || category.active === false) {
    throw new PublishJobRejectedError("categoryId", "categoryUnavailable");
  }
  return snapshotOf(
    category,
    effectiveFeeRates(await repo.listFeeRateSchedules(), now),
  );
}

/**
 * requiredEquipment 数组的长度上限（#381 的 sandcastle:decided）：
 * 在遍历和去重之前判断——先挡掉巨型数组，同时给少量重复留余地
 * （重复的值会在去重后合并）。
 */
const MAX_REQUIRED_EQUIPMENT = 8;

/**
 * 校验并规范化未受信任的 requiredEquipment（#381）：不传、undefined
 * 或 [] 返回 undefined（Job 上不带这个键）；合法子集去重后按
 * EQUIPMENT_IDS 的固定顺序返回——同一组 Equipment 不管输入怎么排都
 * 存成同一个值。非数组（含 null）、含未知值、含非字符串元素、长度
 * 超过上限，一律按同一个错误拒绝（#381 的 sandcastle:decided，不细
 * 分），文案固定、不带输入原文（#265 同款约定）。
 */
function normalizeRequiredEquipment(
  input: unknown,
): EquipmentId[] | undefined {
  if (input === undefined) {
    return undefined;
  }
  if (!Array.isArray(input) || input.length > MAX_REQUIRED_EQUIPMENT) {
    throw new PublishJobRejectedError(
      "requiredEquipment",
      "equipmentInvalid",
    );
  }
  const unique = new Set<EquipmentId>();
  for (const item of input) {
    if (!isEquipmentId(item)) {
      throw new PublishJobRejectedError(
        "requiredEquipment",
        "equipmentInvalid",
      );
    }
    unique.add(item);
  }
  if (unique.size === 0) {
    return undefined;
  }
  return EQUIPMENT_IDS.filter((id) => unique.has(id));
}

/**
 * requiredCredentials 数组的长度上限（同 #381 的 sandcastle:decided）：
 * 在去重之前判断，先挡掉巨型数组、给少量重复留余地。只约束 Requester
 * 的输入：发布时再并进 Category 的接单所需 Credential（#717），Job 上
 * 最多可能是 9 项。
 */
const MAX_REQUIRED_CREDENTIALS = 8;

/**
 * 校验并规范化未受信任的 requiredCredentials（#499 拆 1/2）：不传、
 * undefined 或 [] 返回 undefined（Job 上不带这个键）；合法输入去重后按
 * 类型 sortOrder 升序返回（types 按 listCredentialTypes 的顺序由调用方
 * 现查传入，过滤它一次完成去重与排序）。非数组（含 null）、含非字符串
 * / 格式不合格 / 未知 / 已停用的 id、长度超过上限，一律按同一个错误拒绝
 * ，文案固定、不带输入原文（#265 同款约定）。id 先过 CATEGORY_ID
 * 白名单再比对类型表（控制字符、超长串、非 ASCII 不进库），类型表不在
 * 模块级缓存（Web 进程不能保存跨请求的状态）。
 */
function normalizeRequiredCredentials(
  input: unknown,
  types: CredentialType[],
): string[] | undefined {
  if (input === undefined) {
    return undefined;
  }
  if (!Array.isArray(input) || input.length > MAX_REQUIRED_CREDENTIALS) {
    throw new PublishJobRejectedError(
      "requiredCredentials",
      "credentialInvalid",
    );
  }
  const requested = new Set<string>();
  for (const item of input) {
    if (typeof item !== "string" || !CATEGORY_ID.test(item)) {
      throw new PublishJobRejectedError(
        "requiredCredentials",
        "credentialInvalid",
      );
    }
    requested.add(item);
  }
  // 只取启用中的类型；requested 已去重，两边数量对不上就是输入里有
  // 未知或已停用的 id。
  const ordered = types
    .filter((type) => type.active && requested.has(type.id))
    .map((type) => type.id);
  if (ordered.length !== requested.size) {
    throw new PublishJobRejectedError(
      "requiredCredentials",
      "credentialInvalid",
    );
  }
  if (ordered.length === 0) {
    return undefined;
  }
  return ordered;
}

/**
 * Category 预置的接单所需 Credential（#183 / #717）并进 Requester
 * 所选：并集去重后按类型 sortOrder 升序（types 含停用类型、已按
 * listCredentialTypes 的顺序排好，过滤它一次完成排序；类型表里找不到
 * 的 id 不丢弃，排在最后）。Category 的值不比对 active——引用的类型
 * 即使已停用也照样并入、发布不因此被拒：停用只挡 Requester 手选
 * （normalizeRequiredCredentials），不回写 Category 的存量设置。
 */
function mergeCategoryCredential(
  requested: string[] | undefined,
  categoryCredential: string,
  types: CredentialType[],
): string[] {
  const merged = new Set(requested ?? []);
  merged.add(categoryCredential);
  const known = types.map((type) => type.id);
  return [
    ...known.filter((id) => merged.has(id)),
    ...[...merged].filter((id) => !known.includes(id)),
  ];
}

/** Job 相关命令（#466）。 */
export interface JobCommands {
  /** Requester 发布一口价 Job 并付款，账本记下 Secured Amount 与 Service Fee。 */
  publishJob(input: PublishJobInput): Promise<Job>;
  getJob(id: string): Promise<Job | undefined>;
  /**
   * Job 的联系电话（#508，#10 人的决定）：Organization 名义发布的 Job
   * 取 publishedBy 用户的电话，个人发布取 requester 本人。Job、用户不
   * 存在或电话为空串都返回 undefined，不抛错（调用方拿不到就是拿不到，
   * 不区分原因）。
   */
  getJobContactPhone(jobId: string): Promise<string | undefined>;
  /**
   * 被评方的评分聚合（#592，展示输入；Tier 计算用的是 Worker 侧的
   * workerTierStats）：直接透传 repo.ratingSummaryFor，可见性与角色
   * 收口在命令层（getJobRequesterRating）做，Core 不做四舍五入。
   */
  ratingSummaryFor(rateeId: string): Promise<{
    average: number | null;
    count: number;
  }>;
  /**
   * 批量版（#3299）：直接透传 repo.ratingSummariesFor，一条 GROUP BY
   * 查询；每个传入 id 都有一项，无评分为 { average: null, count: 0 }。
   * 可见性与角色收口同 ratingSummaryFor，在命令层做，Core 不做四舍五入。
   */
  ratingSummariesFor(
    rateeIds: readonly string[],
  ): Promise<Map<string, { average: number | null; count: number }>>;
  /**
   * Worker 资料（#378）：可见性过滤的输入（#387 在命令层用，
   * isJobVisibleToWorker）。没存过时返回 undefined（= 对所有 Job 不可见）。
   */
  getWorkerProfile(workerId: string): Promise<WorkerProfile | undefined>;
  /**
   * Worker 当前有效（verified 且未过期）的 Credential 类型集合（#718）：
   * 可抢列表按 Credential 过滤的输入，口径与 grab 的门槛（#624）同一
   * 套（validCredentialTypeIdsFor + missingCredentials）。每次现查、
   * 不缓存（多实例部署，Web 进程不存跨请求状态）。
   */
  validCredentialTypeIdsFor(workerId: string): Promise<Set<string>>;
  /** Worker 看到的公开 Grab 列表：所有仍为 open 的 Job，不按时间过滤。 */
  listOpenJobs(): Promise<Job[]>;
  /**
   * 抢单列表专用（#3299）：透传 repo.browseOpenJobs——只读快照事务里
   * 取窄列候选与本页完整行，同步 pick 的约束见 ports/job.ts。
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
   * 该 Job 的 Requester 取消（#389 Grab 前、#19 Grab 后）：Job 变为
   * cancelled。Grab 前（#389）已托管的 Job 价格与 Service Fee 按账本
   * 净额整单退给 Requester（ADR 0004 边界 1 的补充：Grab 前未成交
   * 不属于 Worker 履约情况）。Grab 后（#19）：Assignment 转
   * withdrawn、不写 abandonedAt（区别于 #629 的放弃回 open）；
   * Check-in 前 Job 价格全额退、Check-in 后先按 callOutFeeFor 付
   * Call-out Fee 给 Worker（#18 / #402 的规则，封顶托管净额），余额
   * 退 Requester；Service Fee 一律不退（ADR 0004：以 Grab 为界）。
   * 例外（#2602，ADR 0022）：Worker 已被判 No-show（当前 Assignment
   * 是 withdrawn + noShowAt）时走 cancelNoShowJob——SECURED 与 FEE
   * 都全额退给 Requester。金额都按账本净额算（批准过 Variation 后会
   * 大于 job.price）。
   * 退款在支付网关接入（#24）前只记账、不调网关（#11 人的决定）。
   * 已取消 / 不存在 / 别人的 Job、已提交凭证（evidenceSubmitted）及
   * 之后的 Assignment 状态抛错；与 Grab、完工提交等并发时只有一方
   * 成功。
   *
   * expectedPrice（#3316，同 changeJobPrice 的口径）是调用方确认取消时
   * 看到的旧价格：重读到的 job.price 与它不同说明确认之后价格已被并发
   * 请求改过（#3296：路由比较 cancelPrice 通过后、这里读价前被降价，
   * 取消按新价退款会让确认框按旧价显示的金额与实际不符），按并发修改
   * 抛 JobPriceChangedError——不读账本、不退款、状态不变。放在归属检查
   * 之后、grabbed / open 分派之前：Grab 后、No-show 后取消同样受它
   * 约束。不传时行为不变。
   *
   * expectedStatus（#3827，CAN-024）是调用方确认取消时看到的 Job 状态：
   * 重读到的 job.status 与它不同说明确认之后状态已被并发请求改过（如
   * No-show 判定后重新放出：页面按 grabbed 确认，这里读到 open），按
   * 重读到的状态分派会走错取消分支。按并发修改抛 JobStatusChangedError
   * ——不读账本、不退款、不发通知，状态不变。放在归属检查之后、
   * expectedPrice 比较之前（状态都变了，再比价格没有意义）：状态已不可
   * 取消的 Job（已取消 / 已过期等）带期望状态时也是它先抛（recordedStatus
   * 记实际状态，#3828 的路由按它提示）。值不另外校验（从表单取值的
   * 校验归路由，#3828）：传了就只做相等比较，与重读到的状态不同的值
   * 都按并发修改拒绝，不会当成没传。不传时行为不变。
   */
  cancelJob(
    requesterId: string,
    jobId: string,
    expectedPrice?: Cents,
    expectedStatus?: JobStatus,
  ): Promise<Job>;
  /**
   * 发布时间窗的只读校验（#3754，JOB-023）：给发单确认步骤在进确认
   * 视图前用。与 publishJob 内部同一份纯函数、同一个时钟（ctx.clock）
   * 判断——不合规返回 { field, code }（与 publishJob 抛的
   * PublishJobRejectedError 同款），其余 undefined。查询不写任何东西。
   */
  publishTimeWindowRejection(
    start: Date,
    end: Date,
  ): PublishTimeWindowRejection | undefined;
  /**
   * 该 Job 的 Requester 把已判 No-show 的单重新放出（#2658，ADR 0022）：
   * Job 回 open 并写 reopenedAt = now，价格不变、Service Fee 不退、账本
   * 不追加分录（ADR 0004 边界 1：重新放出没有可退的钱）；No-show 行
   * 原样保留（withdrawn + noShowAt），Job 回到抢单列表、别的 Worker
   * 可以再 Grab（#2598 放宽的唯一索引兜住）。门槛（#2533 已拍板补充，
   * canReopen）：Time Window 剩余时间 ≥ 宽限 + 60 分钟路程、相等算
   * 可以——不够就拒绝且什么都不写，避免放出后立刻到期全额退款
   *（#2556）。newEnd（可选，#2705）：把 Time Window 的结束时间往后延。
   * 只能是合法 Date、不早于当前结束时间、不晚于原结束时间 + 12 小时
   *（maxReopenEnd：第一次延长前是 timeWindow.end，延长过之后按
   * originalTimeWindowEnd 算，上限不随已延长的结束时间推移），不合法
   * 抛 ReopenEndInvalidError；门槛按延长后的结束时间判断。第一次延长
   * 把原结束时间写进 originalTimeWindowEnd，与 reopenedAt、状态转移在
   * 同一次写入落库；再延长不改它，上限仍按它算。别人的 Job、不存在、
   * 不是 grabbed、当前 Assignment 不是 withdrawn + noShowAt 都抛错且
   * 不改动；与取消（含 #2553 的自动取消）并发时只有一方成功——条件
   * 更新按 preconditionOf("withdrawn") 走
   * transitionAssignmentAndJobWithEntries，同一 Job 上有 seq 更大且未
   * 放弃的 Assignment 时被仓储条件挡下（#2657），输的一方报
   * concurrent state change。
   */
  reopenAfterNoShow(
    requesterId: string,
    jobId: string,
    newEnd?: Date,
  ): Promise<Job>;
  /**
   * reopenAfterNoShow 的门槛查询（#2658）：能重新放出返回 true。
   * Job 不存在、不是本人名下、不是 grabbed、当前 Assignment 不是
   * withdrawn + noShowAt、或剩余时间不够时返回 false——查询不抛错、
   * 不写任何东西，页面按钮的可用性按它判断。
   */
  canReopenAfterNoShow(requesterId: string, jobId: string): Promise<boolean>;
  /**
   * reopenAfterNoShow 的延长选项（#2705，给页面的只读查询）：返回
   * 当前结束时间 currentEnd、本次延长上限 maxEnd（原结束时间 +
   * REOPEN_MAX_EXTENSION_HOURS 小时）与满足重新放出门槛的最早结束
   * 时间 earliestEnd（now + 宽限 + 60 分钟，#2556）。取数与权限判定
   * 和 canReopenAfterNoShow 一致——Job 不存在、不是本人名下、不是
   * grabbed、当前 Assignment 不是 withdrawn + noShowAt 时返回
   * undefined。查询不抛错、不写任何东西，查库次数固定。
   */
  reopenOptionsAfterNoShow(
    requesterId: string,
    jobId: string,
  ): Promise<
    { currentEnd: Date; maxEnd: Date; earliestEnd: Date } | undefined
  >;
  /**
   * 该 Job 的 Requester 隐藏支付失败的单（#1413，#695 决定 Q2=A）：
   * 经 repo.hideFailedJob 写 hiddenAt（时间取 marketplace 时钟），不
   * 动账本、不调网关、不发通知——隐藏只是列表过滤的标记，付款记录
   * 原样保留，晚到的成功 webhook 仍可经 recoverFailedJobPayment 转回
   * open。重试付款不支持：要继续就重新发布新单。重复隐藏已隐藏的单
   * 是幂等成功；状态不是 paymentFailed、不是本人名下或不存在的 Job
   * 抛 JobNotHideableError（写 hiddenAt 之前抛，Job 不变）。
   */
  hideJob(requesterId: string, jobId: string): Promise<void>;
  /**
   * 该 Job 的 Requester 在 Grab 前改价（#390）：降价立即生效、退还差额
   * （#24 前只记账），返回 changed；加价先记待补付（#2041，ADR 0018）——
   * 记一笔 pending 的 Price Change Top-up（amount 是价差、fee 是 Service
   * Fee 差额，分开存），建 Top-up 的 PaymentIntent 并立刻把 id 落库，返回
   * topUpPending；Job 价格、账本、开放阶段都不变，到账由 confirmTopUp
   * 改价记账。已有 pending 时：同价且差额仍对得上就沿用那一笔（有 PI id
   * 就 getPaymentIntent 取回、不重建）；否则抛 TopUpAlreadyPendingError。
   * PI id 落库复用，不靠网关只缓存 24 小时的幂等键防重复扣款。
   * Service Fee 按快照费率对新价重算、以账本已收净额多退少补
   * （ADR 0004 第 27 行补充：Grab 前改价按新价重算）。已 Grab /
   * 已取消 / 不存在 / 别人的 Job 抛错；与 Grab 并发时只有一方成功。
   * 没有 Category 快照的旧 Job 拒绝（费率无从取，人的决定）。
   *
   * paymentLimitCents（#867，ADR 0010）只约束加价：新价重算的
   * 「价格 + Service Fee」总额超过上限时抛 PaymentLimitExceededError
   * （记 Top-up 之前：不建 PI、不记账、价格不动），恰好等于上限放行；
   * 降价不受限。缺省（个人 Requester / 管理员 / 未授权 Member）
   * 不检查。
   *
   * expectedPrice（#3201，#784「动钱操作的确认金额以页面加载时为准」）
   * 是调用方确认改价时看到的旧价格：重读到的 job.price 与它不同说明
   * 期间价格已被并发请求改过，按并发修改抛 JobPriceChangedError——
   * 不能用重读到的价格重新判断加价还是降价（降价请求会按新价变成
   * 加价、留下待补付的 Top-up）。不传时行为不变。
   */
  changeJobPrice(
    requesterId: string,
    jobId: string,
    newPrice: Cents,
    paymentLimitCents?: Cents,
    expectedPrice?: Cents,
  ): Promise<ChangeJobPriceResult>;
  /**
   * 该 Job 的 Requester 放弃一笔 pending 的 Price Change Top-up（#2293，
   * ADR 0018「Requester 也可以自己放弃」）：取消它的 PaymentIntent 并把
   * Top-up 转 void——Job 价格、账本、开放阶段都不变；放弃之后再到账的
   * 钱由 confirmTopUp 全额退回。放弃解开了「一次只有一笔」的 pending
   * 槽位：之后再加价（同价或按新价）能新建一笔 Top-up 和新 PI（差额按
   * 当前的价格与账本净额重算）。
   *
   * 取消时网关说 PI 已经扣款成功（Requester 正在付款的竞态）就不作废，
   * 抛 TopUpAlreadyPaidError——那笔钱会被 confirmTopUp 生效或全额退回。
   * 没有 pending 的 Price Change Top-up（包括已 void / applied /
   * refunded 的）、不是这张 Job 的 Requester、Job 不存在时抛普通 Error
   * 且不调网关（归属检查在读 Top-up 与调网关之前）。
   *
   * member（#2351）：以 Organization 名义放弃时，操作者此刻的成员行
   * （调用方每次现查，不来自表单）；个人名下的单不传。按 canPayTopUp
   * 判（与加价同一个上限口径），不能付的抛 PaymentLimitExceededError，
   * 不调网关、Top-up 仍 pending。
   */
  abandonTopUp(
    requesterId: string,
    jobId: string,
    member?: OrganizationMember,
  ): Promise<void>;
  /**
   * 支付成功结算（#692，#517 / #523 的决定 Q1=A：先落库、webhook 推进）：
   * 只对 pendingPayment 的 Job 生效——按付款记录（getJobPayment）的
   * price / fee / paymentFee 记 Secured Amount、Service Fee 与 Payment
   * Fee 三笔分录（paymentFee 为 0 不写，#2959），同一事务里
   * 把 Job 转 open。金额只取付款记录，不用网关或 webhook 回传的值。
   * Job 已结算过（open、paymentFailed）或不存在时什么都不做（幂等，
   * webhook 重放不重复记账）。pendingPayment 却没有付款记录属于数据
   * 异常：记一条日志（只写 jobId）后抛错拒绝结算，Job 不变。
   *
   * 不传 paymentIntentId 时行为如上（#859 之前的样子）。传了
   * （#519 决定 A）：必须与付款记录的 paymentIntentId 一致才推进；
   * 不一致（含没有付款记录、记录还没有 intent）时只记一行日志
   * （只写 jobId）、不抛错、什么都不动。一致时先走上面的 settle
   * （pendingPayment → open）；settle 没够着（webhook 乱序，failed
   * 先到、Job 已是 paymentFailed）时把它转回 open、付款记录转
   * succeeded 并补记同样的三笔账（recoverFailedJobPayment），成功后
   * 给 Requester 补发一条 jobPaymentSucceeded 通知（#858）；企业单
   * 该组织的全部管理员也各补发一条（paymentRecipientsFor，#3428）。
   *
   * charged（#1126，#523 决定 1 (c)）：webhook 事件带回的金额与币种，
   * 只在「传了 intent、付款记录存在、记录还没有 intent」时用——上面
   * 的核对只在这一种情况上放宽（离线扣款时 intent id 存库失败，Job
   * 留在 pendingPayment，#1125）。Job 在 pendingPayment、金额等于付款
   * 记录的三项合计（price + fee + paymentFee，#2958）、币种是 nzd、
   * 事件里的 Stripe Customer 与付款
   * 记录上的一致（#1400：严格相等，两边都不带也算一致）时先补写
   * intent id，再按上面的流程推进；任一不符（含没带金额或币种）时不
   * 推进，只记一行 payment-fallback-mismatch（写 jobId、intentId、
   * callback）。补写时记录已被别的 intent
   * 占用，按「已有别的 intent」处理（payment-intent-mismatch）。
   *
   * 失败后到账（#1126，#523 决定 1 (c) 与决定 5）：离线扣款时网关抛错
   * （如超时），Job 记成 paymentFailed、原因 gateway_error，付款记录
   * 没有 intent；钱实际扣成了、succeeded 事件后到。这时不恢复 Job，
   * 自动全额退款：金额等于付款记录的三项合计（price + fee + paymentFee，
   * #2958）、币种是 nzd、记录的
   * intent 为空（这时事件的 Stripe Customer 还要与付款记录上的一致，
   * #1400）或与事件一致时，先补写 intent id，再调网关 refund（幂等
   * 键 pf-refund:<jobId>），记一行 payment-failed-refunded，不记账、不
   * 通知。退款抛错时记 payment-failed-refund-error 后原样抛出（路由回
   * 5xx，Stripe 重投）；网关答「已全额退款」视为已退。其他原因的
   * paymentFailed、金额或币种不符，照旧只记 payment-fallback-mismatch。
   */
  confirmJobPayment(
    jobId: string,
    paymentIntentId?: string,
    charged?: ChargedAmount,
  ): Promise<void>;
  /**
   * Top-up 的到账生效（#1987、#1989，ADR 0018「到账才生效」），按 kind
   * 分两条路径：
   *
   * Price Change（#1987）：Top-up 是 pending、paymentIntentId 与记录上
   * 存的一致（严格相等）、Job 仍 open 且 job.price + topUp.amount ===
   * topUp.newPrice 时，同一事务里把 Job 改成 newPrice、按记录上的
   * amount / fee 追加 Secured Amount 与 Service Fee 两笔分录（为 0 的
   * 不写、不按费率重算——费率是记待补付那一刻定下的），Top-up 转
   * applied，然后重开 Priority Window（以到账时刻起算，ADR 0018）。
   *
   * Variation（#1989）：Top-up 是 pending、intent 一致、Assignment 仍
   * checkedIn、最新一条 Variation 仍待回应、Top-up 对应最新一条
   *（variationIndex === variations.length - 1）且没过 2 小时窗口
   *（isVariationExpired，推进还没跑也算过期）时，同一事务里批准这条
   * Variation、按记录上的 amount / fee 追加分录（Variation Service Fee
   * 为 0 不写，FEE-009），Top-up 转 applied，然后发
   * 与 approveVariation 相同的批准通知（生效成功才发，重投不再发）。
   * 不改 Job 价格：Variation 的差额在 Acceptance 计入 Worker 应付
   *（ADR 0004）。
   *
   * Top-up 不存在、intent 为空或与事件不一致时打 topup-intent-mismatch
   * 告警后返回、什么都不写（#2068）——applied / refunded 的重投要幂等，
   * 也绝不对不认识的 intent 退款。事件带的金额币种（charged）与记录
   * 不符时同样只打 topup-intent-mismatch、不退款不改状态不记账
   *（SYS-041）：核对放在任何退款判断之前，对金额不明的钱自动退款
   * 风险更大，交人工对账。charged 缺省表示进程内的可信调用，不核对。
   *
   * 到账时已不能生效就自动全额退回（#2066，ADR 0018「到账时已不能
   * 生效就自动退回」）：Price Change 的 Top-up 已 void、Job 已不是
   * open（被 Grab / 取消 / 过期 / 付款失败）、价格对不上（补付期间又
   * 降过价，#2030）；Variation 的 Top-up 已 void、Assignment 已不是
   * checkedIn、Variation 已被拒或已不是待回应、Top-up 不是最新一条
   * Variation 的、已过 2 小时；或生效的条件更新被并发抢走（返回
   * undefined 且这笔没被别的投递生效）时，把这笔 PaymentIntent 全额
   * 退回（金额取记录上的三项合计 amount + fee + paymentFee，幂等键
   * topup-refund:<topUpId>，
   * 无分录），网关退款成功（或答「已全额退款」）后把 Top-up 转
   * refunded；Job 价格、Assignment 的 Variation 状态与账本不动，不发
   * 批准通知。已 applied 的重投幂等返回、已 refunded 的不再退第二次。
   * 退款抛其他错误时原样上抛（webhook 回 5xx、网关重投），Top-up
   * 保持原状态、下次重投再试。记账写入失败时整个事务回滚
   *（applyTopUpPriceChange / applyVariationTopUp 的语义），可从原状态
   * 重做。webhook 按 metadata.topUpId 分派到这里，不再落进首次付款的
   * confirmJobPayment，也就不会误报 payment-intent-mismatch。
   */
  confirmTopUp(
    topUpId: string,
    paymentIntentId: string,
    charged?: ChargedAmount,
  ): Promise<void>;
  /**
   * 支付失败结算（#692）：把 pendingPayment 的 Job 转 paymentFailed、
   * 不记账（#517：Job 不发布，资金没动）。只有这次真的转移了状态才
   * 通知 Requester 一方（个人发本人，Organization 的 Job 发经办
   * Member，见 recipientsFor）：重复调用不重复通知。通知写入失败只记
   * 日志、不抛错（#536 同款口径）。幂等：对已结算或不存在的 Job 是
   * no-op。
   *
   * 传了 paymentIntentId（#859，#519 决定 A）：先与付款记录核对，
   * 不一致（含没有记录或记录还没有 intent）时只记一行日志（只写
   * jobId）后返回、不推进；一致或不传时行为如上。
   *
   * 传了 reason（#1125）：写入付款记录的 failureReason，只接受
   * PAYMENT_FAILURE_REASONS 白名单里的机器码——网关的原始错误消息与
   * 发卡行的原始 declineCode 不入库。不传时不写（undefined，个人付款
   * 的行为不变）。个人付款的 rate_limited（#3415）是 #523 决定 4 的
   * 例外：限流时请求没被受理、必然没扣款，写原因发单页才能显示
   * 「支付服务繁忙」。
   *
   * reason 是 requires_action 时（#524，ADR 0010：发卡行要求验证，Job
   * 不发布）：Organization 的全部管理员各收一条
   * paymentVerificationRequired（#1339 / #1450：回付款方法页重新验证，
   * orgId 是 Organization 的 id），不再收 jobPaymentFailed；不是管理员
   * 的经办 Member 仍收 jobPaymentFailed（他进不了付款方式页），经办人
   * 本人是管理员时只收 paymentVerificationRequired 一条。个人 Requester
   * 没有管理员，仍只发本人一条 jobPaymentFailed。其他 reason（被拒、
   * 网关出错）与不传 reason 时 kind 不变，收件人按 paymentRecipientsFor
   *（#3428）：经办 Member 照收，企业单该组织的全部管理员也各收一条。
   *
   * charged（#1126）：webhook 事件带回的金额、币种与 Stripe Customer
   * （#1400），用法与口径同 confirmJobPayment——付款记录还没有 intent
   * 时，Job 在 pendingPayment、金额等于付款记录的三项合计（price + fee +
   * paymentFee，#2958）、币种是 nzd、事件的 Stripe Customer 与付款记录上的一致才补写 intent 并推进，
   * 任一不符只记一行 payment-fallback-mismatch（写 jobId、intentId、callback）、不推进。
   * 没有传 intent 时不用。webhook 按事件类型经
   * failureReasonForSettledIntent（payment-reconcile.ts）传原因码
   *（#3558）——与超时对账写同一个码，后结算的一方不覆盖。
   */
  failJobPayment(
    jobId: string,
    paymentIntentId?: string,
    reason?: PaymentFailureReason,
    charged?: ChargedAmount,
  ): Promise<void>;
}

/**
 * 取消一张已判 No-show 的 grabbed Job（#2602，ADR 0022）：SECURED 与
 * FEE 按账本净额全额退给 Requester——ADR 0004 边界 1 的例外，Worker
 * 没有履约（没 Check-in），Grab 后「Service Fee 一律不退」在这里不
 * 适用。refundEntriesForJob 按净额生成反向分录（净额为 0 的不生成，
 * 批准过 Variation 的多退少补都从账本算）；Assignment 原样保留
 * withdrawn（next 不改字段），Job 转 cancelled 与分录在同一个事务里
 * 落库（transitionAssignmentAndJobWithEntries，ADR 0022 决定 3）。
 * 条件更新按 preconditionOf("withdrawn", snapshot)：Job 离开 grabbed
 * 只会发生一次，重复提交或与再 Grab、并发取消相撞时返回 undefined，
 * 这里转成 concurrent state change 错误（与 cancelJob 同文案）。
 * 旧快照在「重新放出 + 被别人再 Grab」之后 Job 又是 grabbed、A1 仍是
 * withdrawn，常规前置全部吻合——这种情况由仓储条件挡下（同一 Job 上
 * 有 seq 更大且未放弃的 Assignment 就拒绝写，#2657），调用方拿到的是
 * 同一个 concurrent state change，不会取消被再 Grab 的整单。
 * #2553 的自动取消规则复用这个函数。
 */
export async function cancelNoShowJob(
  job: Job,
  assignment: Assignment,
  deps: { repo: Repository; clock: Clock },
): Promise<Job> {
  const entries = refundEntriesForJob(
    job,
    job.requesterId,
    await deps.repo.listLedgerEntriesForJob(job.id),
    deps.clock.now(),
  );
  const next = await deps.repo.transitionAssignmentAndJobWithEntries(
    assignment,
    preconditionOf("withdrawn", assignment),
    "cancelled",
    entries,
  );
  if (next === undefined) {
    throw new Error(
      `job ${job.id} cannot be cancelled by requester ${job.requesterId}: concurrent state change`,
    );
  }
  return { ...job, status: "cancelled" };
}

export function createJobCommands(ctx: MarketplaceContext): JobCommands {
  const { clock, repo, payments, notifier, photos } = ctx;

  /**
   * 网关抛错后的结算（#694、#1125）：转 paymentFailed 与通知 Requester
   * 都交给 failJobPayment（通知它自己发，这里不重复发）。它自己的报错
   * 兜住，不能盖掉调用方的原错误——原错误由调用方在 await 之后自己抛。
   * reason 只在离线扣款时给 gateway_error（#523 决定 4：个人付款的行为
   * 不变，不写原因），个人付款只在网关明确限流时给 rate_limited
   * （#3415，该决定唯一例外）；网关超时但意图实际已建好的情况由
   * webhook 兜底关联（#1126）接住。
   */
  async function failAfterGatewayError(
    jobId: string,
    reason: PaymentFailureReason | undefined,
  ): Promise<void> {
    try {
      await commands.failJobPayment(jobId, undefined, reason);
    } catch (settleError) {
      // 日志只写 jobId 与错误名，不写个人数据（口径同 failJobPayment）。
      const errorName =
        settleError instanceof Error
          ? settleError.name
          : typeof settleError;
      console.error(
        `failJobPayment after gateway error ${jobId}: ${errorName}`,
      );
    }
  }

  /**
   * changeJobPrice 的加价分支（#2041，ADR 0018「先记待补付，到账再生效」）：
   * 只记 pending 的 Price Change Top-up 并建 PaymentIntent，不改 Job、不写
   * 分录、不重开阶段——这些由 confirmTopUp 在到账时做；Grab 仍按旧价、
   * 靠 claimJob 的 expectedPrice 防改价竞争。PI id 建好立刻落库，下次
   * 沿用时用 getPaymentIntent 取回，不靠网关只缓存 24 小时的幂等键防
   * 重复扣款（#1987）。上次在建 PI 前中断、记录上没有 PI id 时再建一次
   * （按 topUpId 幂等）并补写。
   */
  async function requestPriceChangeTopUp(
    job: Job,
    newPrice: Cents,
    priceDelta: number,
    feeDelta: number,
  ): Promise<ChangeJobPriceResult> {
    // 账上已收的 Service Fee 偏多时 Fee 差额为负：Top-up 不存负数
    //（confirmTopUp 的 assertCents 也会拒），记 Top-up 之前就拒绝。
    if (feeDelta < 0) {
      throw new Error(
        `job ${job.id} ledger is inconsistent with its price; cannot reprice`,
      );
    }
    const amount = assertCents(priceDelta);
    const fee = assertCents(feeDelta);
    // 支付手续费（ADR 0033 §6）：基数是该笔补收的价格加对应 Service
    // Fee，费率取 Job 的快照（旧 Job 没有 paymentFeeRate 键按 0；
    // changeJobPrice 已拒绝没有快照的 Job，这里只是类型上的可空）。
    const paymentFee = paymentFeeFor(
      amount + fee,
      job.category?.paymentFeeRate,
    );
    const topUp = await repo.savePendingTopUp({
      jobId: job.id,
      kind: "price_change",
      newPrice,
      amount,
      fee,
      paymentFee,
      // 并发改价条件（#3316）：changeJobPrice 的 expectedPrice 比较通过
      // 后、写 Top-up 前价格仍可能被并发改掉，Repository 按写入时的
      // 价格再比一次，不符抛 JobPriceChangedError、不落 Top-up（不留
      // 旧差额的 pending 补付）。
      expectedJobPrice: job.price,
    });
    // savePendingTopUp 已有 pending 时原样返回那一笔：价格或差额对不上
    // 就不能沿用（差额过期的那笔到账也会被退回），拒绝而不是另开付款。
    // paymentFee 一并比：费率排期变了或旧记录（上线前存的，paymentFee
    // 为 0）都会对不上——按预期拒绝、走放弃后重新加价，不放宽。
    if (
      topUp.kind !== "price_change" ||
      topUp.newPrice !== newPrice ||
      topUp.amount !== amount ||
      topUp.fee !== fee ||
      topUp.paymentFee !== paymentFee
    ) {
      throw new TopUpAlreadyPendingError(job.id, topUp.id);
    }
    let intent: PaymentIntentInfo;
    if (topUp.paymentIntentId !== undefined) {
      intent = await payments.getPaymentIntent(topUp.paymentIntentId);
    } else {
      intent = await payments.createTopUpPaymentIntent({
        jobId: job.id,
        topUpId: topUp.id,
        amount: paymentTotal({ price: amount, fee, paymentFee }),
      });
      await repo.setTopUpPaymentIntent(topUp.id, intent.id);
    }
    if (intent.clientSecret === null) {
      throw new Error(
        `payment intent ${intent.id} for top-up ${topUp.id} has no client secret`,
      );
    }
    return {
      kind: "topUpPending",
      topUp: { ...topUp, paymentIntentId: intent.id },
      clientSecret: intent.clientSecret,
    };
  }

  /**
   * 加价生效后重开 Priority Window（#745，ADR 0018：到账改价也重开）：
   * confirmTopUp（Top-up 到账生效）调用。以生效时刻为起点重新起算、只开 Priority Window（算与存的
   * 口径同发布时，见 open-phase-candidates）。写在生效事务成功之后、
   * 不进事务：这里出错时钱已扣、价已改，抛错会让调用方误以为改价
   * 失败，所以只记日志不抛（口径同 publishJob），没有阶段记录的 Job
   * 按直接公开处理。动态 import 的原因同 publishJob：本模块打进前端
   * 包，候选判定连带 nz-suburbs 大表不能静态引入。
   */
  async function reopenPriorityWindowForReprice(
    job: Job,
    now: Date,
  ): Promise<void> {
    try {
      const { openPhaseForReprice } = await import(
        "./open-phase-candidates"
      );
      const phase = await openPhaseForReprice(repo, job, now);
      await repo.saveJobOpenPhase(job.id, phase);
    } catch (phaseError) {
      // 日志只写 jobId 与错误名，不写个人数据（口径同 publishJob）。
      const errorName =
        phaseError instanceof Error ? phaseError.name : typeof phaseError;
      console.error(`open phase for repriced job ${job.id}: ${errorName}`);
    }
  }

  /**
   * 付款确认晚于发布、Job 从 pendingPayment 转 open 时（#2070）：以
   * 确认时刻为起点重新起算开放阶段（Favorite 专属期、Priority Window，
   * 口径同发布时，不用加价的 openPhaseForReprice），并记下 startsAt，
   * 自动抢单的手动时段从它起算（ADR 0014）。否则付款晚到的 Job 转
   * open 后第一轮调度就会被自动抢走、专属期也已过完。写在结算事务
   * 之后、不进事务：这里出错时钱已记账、Job 已 open，抛错会让
   * webhook 回 5xx 被重投，所以只记日志不抛（口径同 publishJob）。
   * 动态 import 的原因同 publishJob。传入的 job 是结算前读出的
   * （status 仍是 pendingPayment），候选判定不看 status。
   */
  async function reopenPhasesOnPaymentConfirm(
    job: Job,
    at: Date,
  ): Promise<void> {
    try {
      const { openPhaseForNewJob } = await import("./open-phase-candidates");
      const phase = await openPhaseForNewJob(repo, job, at);
      await repo.saveJobOpenPhase(job.id, { ...phase, startsAt: at });
    } catch (phaseError) {
      // 日志只写 jobId 与错误名，不写个人数据（口径同 publishJob）。
      const errorName =
        phaseError instanceof Error ? phaseError.name : typeof phaseError;
      console.error(`open phase on payment confirm ${job.id}: ${errorName}`);
    }
  }

  /**
   * 传了 intent 时核对本单的付款记录（#519 决定 A）：记录上的 intent
   * 与事件的一致才推进；succeeded 且带 charged 时还核对金额币种与
   * 记录一致（SYS-041，failed 不核对——不推进记账，金额没有意义）。
   * 记录还没有 intent 时按事件带回的金额币种
   * 兜底关联（#1126，#523 决定 1 (c)）：离线扣款时 intent id 存库
   * 失败、Job 留在 pendingPayment，webhook 只能靠 metadata.jobId 找到
   * 本单，所以再核对 Job 状态、金额（付款记录的三项合计 price + fee +
   * paymentFee，#2958）、币
   * 种和 Stripe Customer（#1400），都对上才补写 intent——核对放宽的
   * 只有「记录没有 intent」这一种情况，金额不符时不能只凭
   * metadata.jobId 就确认收款。
   *
   * 返回核对通过的付款记录（就是传入的那条）；返回 undefined 表示已记
   * 过一行日志，调用方直接返回、什么都不动。兜底不符的那行写 jobId、
   * intentId 与 callback（运营凭此判断是否要退款），不写金额、币种和
   * 事件体其余部分（事件体是不可信输入）。
   */
  async function paymentIntentMatches(
    jobId: string,
    payment: JobPayment | undefined,
    paymentIntentId: string,
    charged: ChargedAmount | undefined,
    callback: "succeeded" | "failed",
  ): Promise<JobPayment | undefined> {
    const mismatch = () =>
      opsAlert("payment-intent-mismatch", {
        jobId,
        intentId: paymentIntentId,
        callback,
      });
    if (payment?.paymentIntentId === paymentIntentId) {
      // intent 一致的 succeeded 也核对金额币种（SYS-041）：金额少 1 分
      // 或币种不同的事件不能确认收款、不能记账，与 intent 不一致同一
      // 处理——告警后不推进，交人工对账。charged 缺省是进程内的可信
      // 调用（Fake 网关、对账），不核对；传了但字段缺了按不符处理。
      // failed 不核对：不推进记账，金额没有意义。
      if (
        callback === "succeeded" &&
        charged !== undefined &&
        (charged.amount !== paymentTotal(payment) ||
          charged.currency !== "nzd")
      ) {
        mismatch();
        return undefined;
      }
      return payment;
    }
    if (payment === undefined || payment.paymentIntentId !== undefined) {
      // 付款记录不存在、或已持有别的 intent：webhook 回传的 intent
      // 对不上本单，属于别的单的事件。发运营告警（#1034，B1），由
      // 人工对账退款。
      mismatch();
      return undefined;
    }
    // Job 状态在这里重读、不用调用方先前读到的：要贴近补写的那一刻。
    const job = await repo.getJob(jobId);
    if (
      job?.status !== "pendingPayment" ||
      charged?.amount !== paymentTotal(payment) ||
      charged?.currency !== "nzd" ||
      !fallbackCustomerMatches(payment, charged)
    ) {
      // 带上 intentId 与 callback（#1340 验收）：succeeded 表示钱已扣，
      // 运营要凭这两项找到那笔 PaymentIntent 人工退款；failed 不用退。
      // 两者都来自验过签的事件，不写金额、币种和事件体其余部分。
      opsAlert("payment-fallback-mismatch", {
        jobId,
        intentId: paymentIntentId,
        callback,
      });
      return undefined;
    }
    try {
      await repo.setJobPaymentIntent(jobId, paymentIntentId);
    } catch (error) {
      // 读出记录之后别的写入方抢先存了 intent：按「已有别的 intent」
      // 处理。别的错误（数据库等）照常抛出，由调用方的调用方重试。
      if (!(error instanceof PaymentIntentConflictError)) {
        throw error;
      }
      mismatch();
      return undefined;
    }
    // 返回的是补写 intent 之前读出的快照：paymentIntentId 仍可能为空
    // （#1340 验收后续第 4 条）。调用方只能取 price / fee，要 intent id
    // 用传入的 paymentIntentId。
    return payment;
  }

  /**
   * 失败后到账的自动全额退款（#1126 拆 2/2，#523 决定 1 (c)、决定 5）：
   * 调用方已确认 Job 是 gateway_error 的 paymentFailed、事件金额币种与
   * 付款记录一致。记录还没有 intent 时先补写——退款抛错时 intent 已经
   * 在记录上，重投靠 failureReason + 同一个 intent 仍能命中这一支。重复
   * 退款只靠网关的幂等键挡：这笔钱从没入账，没有分录可挂，不写
   * gateway_refunds。
   *
   * 成功（含网关答「已全额退款」）记一行 payment-failed-refunded；别的
   * 错误记一行 payment-failed-refund-error 后原样抛出，让 webhook 回
   * 5xx、Stripe 重投。日志只写 jobId、intent id、网关的 reference 和错误
   * 名，不写事件体、customer、卡信息。
   */
  async function refundFailedJobPayment(
    jobId: string,
    payment: JobPayment,
    paymentIntentId: string,
  ): Promise<void> {
    if (payment.paymentIntentId === undefined) {
      try {
        await repo.setJobPaymentIntent(jobId, paymentIntentId);
      } catch (error) {
        // 读出记录之后别的写入方抢先存了 intent：事件对不上本单记录上
        // 的 intent，按「已有别的 intent」处理、不退。别的错误（数据库
        // 等）照常抛出，由 Stripe 重投。
        if (!(error instanceof PaymentIntentConflictError)) {
          throw error;
        }
        opsAlert("payment-intent-mismatch", {
          jobId,
          intentId: paymentIntentId,
          callback: "succeeded",
        });
        return;
      }
    }
    const fields = { jobId, intentId: paymentIntentId };
    try {
      const { reference } = await payments.refund({
        paymentIntentId,
        amount: paymentTotal(payment),
        idempotencyKey: `pf-refund:${jobId}`,
        // 这笔钱从没入账、没有分录：显式传 null，网关侧不写 metadata，
        // 对账靠幂等键（#1474）
        ledgerEntryId: null,
      });
      opsAlert("payment-failed-refunded", { ...fields, reference });
    } catch (error) {
      // 幂等键过期后的重投（Stripe 的键只存 24 小时）：网关明确答「已
      // 全额退款」，钱已经退了。按成功处理、返回 200，再抛只会让它无限
      // 重投。只认端口的这一个类型——别的错误都可能是钱还没退。
      if (error instanceof RefundAlreadyCompletedError) {
        opsAlert("payment-failed-refunded", {
          ...fields,
          reference: "already-refunded",
        });
        return;
      }
      const errorName = error instanceof Error ? error.name : typeof error;
      opsAlert("payment-failed-refund-error", { ...fields, error: errorName });
      throw error;
    }
  }

  /**
   * Top-up 到账但已不能生效时的全额退回（#2066，ADR 0018「到账时已
   * 不能生效就自动退回」）：金额取 Top-up 记录上的 amount + fee +
   * paymentFee（就是
   * 建这笔 PaymentIntent 时的金额），幂等键按 Top-up 固定，无分录——
   * 这笔钱从没入账（void 到账的补付没记过账，不写冲正，#2038），网关
   * 侧不写 metadata，对账靠幂等键。只在网关退款成功（或网关明确答
   * 「已全额退款」）后才把 Top-up 转 refunded；网关抛别的错误打
   * topup-refund-error 告警后原样上抛（webhook 回 500、网关重投），
   * 状态保持原样、下次重投再试。告警只在网关退款本身抛错时打：
   * markTopUpRefunded 落库失败不打它——钱已经退了、只是状态没写成，
   * 重投时幂等键回放同一个 reference，不会重复退款。
   */
  async function refundTopUp(
    topUp: TopUp,
    paymentIntentId: string,
  ): Promise<void> {
    // 调用方只在事件的 intent 与记录上一致后才走到这里，这里拿到的
    // paymentIntentId 就是这笔 Top-up 的 PI。
    //
    // 退款前重读一次 Top-up（#2066 验收）：webhook 没有串行化，同一事件
    // 的并发重投可能在本次读到 pending 之后先生效。生效把改价与转
    // applied 放在同一个事务里提交，本次只要读到了涨过的 Job（于是判成
    // 「价格对不上」），这里重读必然是 applied——已生效的钱绝不能退
    // （markTopUpRefunded 允许 applied → refunded，挡不住这种情况）；
    // 已 refunded 的也不再退第二次。
    const latest = await repo.getTopUp(topUp.id);
    if (latest?.status === "applied" || latest?.status === "refunded") {
      return;
    }
    // try 只包网关退款（#2067）：markTopUpRefunded 落库失败时钱其实已
    // 经退了，打 topup-refund-error 会误报「退款失败」。落库失败照常
    // 上抛（webhook 回 500、网关重投），重投时幂等键回放同一个
    // reference，不会重复退款。
    let reference: string;
    try {
      ({ reference } = await payments.refund({
        paymentIntentId,
        amount: assertCents(topUp.amount + topUp.fee + topUp.paymentFee),
        idempotencyKey: `topup-refund:${topUp.id}`,
        ledgerEntryId: null,
      }));
    } catch (error) {
      // 幂等键过期后的重投（Stripe 的键只存 24 小时）：网关明确答「已
      // 全额退款」，钱已经退了，按已退处理、转 refunded，再抛只会让
      // webhook 无限重投。只认端口的这一个类型——别的错误都可能是钱
      // 还没退：打 topup-refund-error 后原样上抛，靠重投再试。
      if (error instanceof RefundAlreadyCompletedError) {
        await repo.markTopUpRefunded(topUp.id, "already-refunded");
        return;
      }
      // 告警只带 id 与错误名，不带错误 message（可能含客户、卡信息）。
      const errorName = error instanceof Error ? error.name : typeof error;
      opsAlert("topup-refund-error", {
        jobId: topUp.jobId,
        topUpId: topUp.id,
        error: errorName,
      });
      throw error;
    }
    await repo.markTopUpRefunded(topUp.id, reference);
  }

  /**
   * Top-up 到账时的金额币种核对（SYS-041，口径同 paymentIntentMatches
   * 的 intent 一致分支）：事件金额要与 Top-up 记录上的三项合计
   *（amount + fee + paymentFee，照 paymentTotal）一致、币种是小写
   * nzd。charged 缺省表示进程内的可信调用（Fake 网关、付款对账），
   * 不核对；传了但字段缺了按不符处理。
   */
  function topUpChargedMatches(
    topUp: Pick<TopUp, "amount" | "fee" | "paymentFee">,
    charged: ChargedAmount | undefined,
  ): boolean {
    if (charged === undefined) {
      return true;
    }
    return (
      charged.amount ===
        paymentTotal({
          price: topUp.amount,
          fee: topUp.fee,
          paymentFee: topUp.paymentFee,
        }) && charged.currency === "nzd"
    );
  }

  /**
   * Variation Top-up 的到账生效与退回（#1989，ADR 0018）：调用方已确认
   * Top-up 存在。顺序与退款口径同 Price Change 分支。查库次数：生效走
   * getAssignment + applyVariationTopUp 的一次事务；返回 undefined 时
   * 本处 getTopUp 重读一次，重读不是 applied 时 refundTopUp 里再重读
   * 一次；条件不满足直接退回时 refundTopUp 里同样多一次 getTopUp。
   * 不查 Job（Variation 不改 Job 价格）。
   */
  async function confirmVariationTopUp(
    topUp: TopUp & { kind: "variation" },
    paymentIntentId: string,
    charged?: ChargedAmount,
  ): Promise<void> {
    // 已 applied 的重投幂等（别的投递已生效，绝不能再退）；已
    // refunded 的不再退第二次。
    if (topUp.status === "applied" || topUp.status === "refunded") {
      return;
    }
    // intent 为空或与事件不一致时打同一个告警再返回（#2068）：绝不
    // 对不认识的 PI 退款（webhook 事件可能属于别的对象），必须在任何
    // 退款判断之前。
    if (topUp.paymentIntentId !== paymentIntentId) {
      opsAlert("topup-intent-mismatch", {
        topUpId: topUp.id,
        intentId: paymentIntentId,
      });
      return;
    }
    // 金额币种不符与 intent 不一致同一处理（SYS-041）：打同一个告警
    // 后直接返回，仍要在 void 退款等任何退款判断之前——不退款、不改
    // 状态、不记账，交人工对账。
    if (!topUpChargedMatches(topUp, charged)) {
      opsAlert("topup-intent-mismatch", {
        topUpId: topUp.id,
        intentId: paymentIntentId,
      });
      return;
    }
    // 已 void（Variation 已被拒 / 撤回、这笔补付被作废）的钱已付、
    // 事后才到账，不能留在平台：退回（ADR 0018）。
    if (topUp.status === "void") {
      await refundTopUp(topUp, paymentIntentId);
      return;
    }
    const assignment = await repo.getAssignment(topUp.assignmentId);
    // 时钟只读一次：分录的 at、respondedAt、appliedAt 与窗口判断都用
    // 它（退款派发按「Top-up 的 effectiveAt <= 分录 at」筛每条分录的
    // 来源，两边时钟必须同源，重试之间的路径才稳定）。
    const now = clock.now();
    // 到账时已不能生效（#2066）就全额退回：Assignment 查不到或已不是
    // checkedIn、最新一条 Variation 已被拒 / 已不是待回应、这笔 Top-up
    // 不对应最新一条（旧 Variation 被拒后新提的那条，不能拿旧钱批准
    // 新账）、已过 2 小时（推进还没跑也算；isVariationExpired 只在
    // checkedIn + pending 时判窗口，前两个条件要单独核对）任一成立
    // 都退回：Top-up 转 refunded，Variation 状态不变、账本不动、不发
    // 批准通知。
    if (
      assignment === undefined ||
      assignment.status !== "checkedIn" ||
      !hasPendingVariation(assignment) ||
      topUp.variationIndex !== assignment.variations.length - 1 ||
      isVariationExpired(assignment, now)
    ) {
      await refundTopUp(topUp, paymentIntentId);
      return;
    }
    // memo 口径同 approveVariation 的分录；金额直接用 Top-up 记录上的
    // amount / fee / paymentFee，不按费率重算（费率是记待补付那一刻
    // 定下的）；Service Fee 为 0 不写（照 approveVariation，FEE-009，
    // 口径同 Price Change）；支付手续费为 0 不写（#2965，ADR 0033 §6）。
    const entries = variationApprovalEntries({
      requesterId: assignment.requesterId,
      jobId: assignment.jobId,
      amount: topUp.amount,
      fee: topUp.fee,
      paymentFee: topUp.paymentFee,
      at: now,
    });
    // 条件更新（status + variations 条数 + pending 标志）把批准、记账
    // 与 Top-up 转 applied 绑在同一个事务里（ADR 0018）：与拒绝 /
    // 提交完工 / 并发响应竞争时只有一方成功，返回 undefined（没够着）
    // 时上面读到的状态已过期。上面的条件核对已保证最后一条 pending，
    // respondToLatestVariation 不会抛。
    const approved = await repo.applyVariationTopUp(
      topUp.id,
      respondToLatestVariation(assignment, "approved", now),
      preconditionOf("checkedIn", assignment),
      entries,
      now,
    );
    if (approved === undefined) {
      // 与拒绝 / 并发响应竞争时只有一方成功：重新读 Top-up，已 applied
      // 是别的投递赢下了竞争（幂等返回，绝不退）；还是 pending 说明
      // 上面读到的 Assignment 已过期、这笔再也不能生效，退回（#2066）。
      const latest = await repo.getTopUp(topUp.id);
      if (latest?.status === "applied") {
        return;
      }
      await refundTopUp(topUp, paymentIntentId);
      return;
    }
    // 生效成功才发批准通知（拿到 approved 之后，事件取批准后的
    // Assignment）。重投在前面已被 applied 挡下，只发一次。
    await notifyVariationApproved(notifier, approved);
  }

  // 先建成对象再返回：publishJob 在网关失败时要调同一对象里的
  // failJobPayment（比在 catch 里重抄一遍结算逻辑可靠）。
  const commands: JobCommands = {
    // 确认步骤前移的时间窗校验（#3754，JOB-023）：方法体里调的是同名
    // 导入的纯函数（属性名不产生绑定），now 取 ctx.clock——与 Post 时
    // publishJob 的复核同一只钟。只读，不写任何东西。
    publishTimeWindowRejection(start, end) {
      return publishTimeWindowRejection({ start, end }, clock.now());
    },
    async publishJob(input) {
      // 照片（#2300）：未校验的外部输入，放在校验区最前面——任何写入
      // （落库、put、建 PaymentIntent）之前整批校验，不合法时整单拒绝，
      // 不留任何痕迹。
      const jobPhotos = validateJobPhotos(input.photos);
      const price = assertCents(input.price);
      // 单张 Job 价格上限（#168 打回 1）：在落库前拒绝——超限的金额不是
      // 这笔业务能合法承载的，落了库才失败就把脏数据留给了支付流程。
      if (price > MAX_JOB_PRICE_CENTS) {
        throw new Error(
          `job price must not exceed ${MAX_JOB_PRICE_CENTS} cents (NZ$1,000,000)`,
        );
      }
      // 价格必须为正（#1436）：表单层 parsePrice 的 priceNotPositive 一直
      // 有，这里兜住绕过表单直接调命令的调用方（将来的 API、调度进程、
      // Operator 代发）——assertCents 只拒负数，不拦的话 0 元 Job 能走完
      // 发布。照 #1131 的文本拒绝沿用 PublishJobRejectedError，在查
      // Category 与创建 PaymentIntent 之前，被拒的输入不读库、无副作用。
      // 注意不并进上面这条：assertCents 允许 0 是有意保留的（payable、
      // 0 费率 Service Fee 等都依赖它，见 app/core/money.ts），只收窄到
      // publishJob 的价格。
      if (price === 0) {
        throw new PublishJobRejectedError("price", "priceNotPositive");
      }
      // title / description.text 的字符判定（#1131）：与表单层同一份规则
      //（parseStrictText / parseFreeText）。路由路径下表单层已经挡过一
      // 道，这里兜住绕过表单直接调命令的调用方（将来的 API、调度进程、
      // Operator 代发）——NUL 等进 PostgreSQL 会直接报错，控制字符、双向
      // 控制符、零宽字符则肉眼审查不出来。放在查 Category 之前，非法时
      // 不产生副作用；落库用判定后的值（trim 过），与表单层一致。
      const parsedTitle = parseStrictText(input.title, MAX_TITLE_LENGTH);
      if ("error" in parsedTitle) {
        throw new PublishJobRejectedError("title", parsedTitle.error);
      }
      const parsedDescription = parseFreeText(
        input.description.text,
        MAX_DESCRIPTION_LENGTH,
      );
      if ("error" in parsedDescription) {
        throw new PublishJobRejectedError(
          "description",
          parsedDescription.error,
        );
      }
      // Category（#265 起必填，#316）：保存该 Category 的参数快照，Service Fee
      // 按快照费率算，之后 Category 怎么改都不影响这张 Job。校验在落库前，
      // 非法时不产生副作用。
      if (input.categoryId === undefined) {
        throw new PublishJobRejectedError("categoryId", "categoryRequired");
      }
      const now = clock.now();
      const category = await loadCategorySnapshot(repo, input.categoryId, now);
      const fee = serviceFeeFor(price, category.serviceFeeRate);
      // 支付手续费（#2959，ADR 0033 §6）：基数是价格 + Service Fee，按
      // 快照费率算（快照缺 paymentFeeRate 按 0，ADR 0033 §5 的旧 Job 口径）。
      const paymentFee = paymentFeeFor(price + fee, category.paymentFeeRate);

      // 时间窗（#225）抽成纯函数（#3754，JOB-023）：确认步骤经
      // publishTimeWindowRejection 用同一个函数、同一个时钟先校验，
      // 这里 Post 时照旧复核（ADR 0033）。
      const timeRejection = publishTimeWindowRejection(
        input.timeWindow,
        now,
      );
      if (timeRejection !== undefined) {
        throw new PublishJobRejectedError(
          timeRejection.field,
          timeRejection.code,
        );
      }

      // 地址在落库前校验（#163）：非法时上面这些检查一样，不产生副作用。
      const address =
        input.address === undefined
          ? undefined
          : normalizeJobAddress(input.address);

      // requiredEquipment 同样在落库前校验（#381）：非法时不产生副作用。
      const requiredEquipment = normalizeRequiredEquipment(
        input.requiredEquipment,
      );

      // 所需 Credential（#499 拆 1/2）同样在落库前校验：非法时不产生副作用。
      // 类型表只在要用时查一次（#717）：Requester 传了 requiredCredentials
      //（校验）或 Category 预置了 Credential（并集排序）才需要，其余发布
      // 不多查。Requester 的输入照旧过上面的校验（停用 / 未知的 id 拒绝
      // 发布），Category 的预置值不查 active、直接并进去。
      const types =
        input.requiredCredentials !== undefined ||
        category.requiredCredential !== undefined
          ? await repo.listCredentialTypes()
          : [];
      const requested = normalizeRequiredCredentials(
        input.requiredCredentials,
        types,
      );
      const requiredCredentials =
        category.requiredCredential === undefined
          ? requested
          : mergeCategoryCredential(
              requested,
              category.requiredCredential,
              types,
            );

      // 送货字段（#474）：delivery 类必填（按 categoryId 判断，搬运
      // moving 不算），同样在落库前校验。取货地址沿用现有 address 四
      // 字段（#12 的决定 2），delivery 类缺地址也拒绝；别的 Category
      // 传了 delivery 不读取（normalizeDeliveryFields 返回 undefined）。
      let delivery: DeliveryFields | undefined;
      if (input.categoryId === "delivery") {
        if (input.address === undefined) {
          throw new PublishJobRejectedError("address", "deliveryFieldMissing");
        }
        delivery = normalizeDeliveryFields(input.categoryId, input.delivery);
      }

      // Member 的单张付款上限（#866，ADR 0010）：比的是这里算出的
      // 「Job 价格 + Service Fee + 支付手续费」三项合计（#2959，与
      // PaymentIntent 的金额同一口径），不是调用方传进来的任何金额；
      // 等于上限放行。放在所有字段校验之后、落库之前——超限不产生
      // 任何副作用。
      if (
        input.paymentLimitCents !== undefined &&
        paymentTotal({ price, fee, paymentFee }) > input.paymentLimitCents
      ) {
        throw new PaymentLimitExceededError();
      }

      // 先落库后创建 PaymentIntent（#23 的决定 Q1，#517）：Job 与
      // pending 付款记录（price / fee，不含 Service Fee 之外的任何
      // 金额）同一事务落库，状态 pendingPayment；这里不记账，转 open
      // 与记账只由 confirmJobPayment 在支付结果回来后做。
      let job: Job;
      try {
        job = await repo.saveJobAwaitingPayment(
          {
            requesterId: input.requesterId,
            // publishedBy 只在有值时写（ADR 0007）：个人发布的 Job 没有这个键。
            ...(input.publishedBy === undefined
              ? {}
              : { publishedBy: input.publishedBy }),
            title: parsedTitle.text,
            description: { ...input.description, text: parsedDescription.text },
            price,
            timeWindow: input.timeWindow,
            // saveJobAwaitingPayment 固定落 pendingPayment、不看这里的
            // status，写成目标状态只是让字段与落库结果一致。
            status: "pendingPayment",
            publishedAt: now,
            ...(category === undefined ? {} : { category }),
            ...(address === undefined
              ? {}
              : {
                  addressStreet: address.street,
                  addressSuburb: address.suburb,
                  addressCity: address.city,
                  addressPostcode: address.postcode,
                }),
            // 门牌级坐标（#1830，ADR 0017）：只由服务端回查填入，两项都
            // 有才写；手改 / 手输 / 回查失败的 Job 没有这些键。
            ...(input.addressLat === undefined || input.addressLng === undefined
              ? {}
              : { addressLat: input.addressLat, addressLng: input.addressLng }),
            // 送达坐标（#1833）：只在 delivery 类且两项都有时写。
            ...(delivery === undefined ||
              input.dropoffLat === undefined ||
              input.dropoffLng === undefined
              ? {}
              : { dropoffLat: input.dropoffLat, dropoffLng: input.dropoffLng }),
            // requiredEquipment 只在非空时写（#381）：不要求的 Job 没有这个键。
            ...(requiredEquipment === undefined
              ? {}
              : { requiredEquipment }),
            // requiredCredentials 同样只在非空时写（#499）：不要求的 Job
            // 没有这个键。
            ...(requiredCredentials === undefined
              ? {}
              : { requiredCredentials }),
            // 送货字段只在 delivery 类时写（#474）：别的 Job 没有这些键。
            ...(delivery === undefined
              ? {}
              : {
                  dropoffStreet: delivery.dropoffStreet,
                  dropoffSuburb: delivery.dropoffSuburb,
                  dropoffCity: delivery.dropoffCity,
                  dropoffPostcode: delivery.dropoffPostcode,
                  pickupReference: delivery.pickupReference,
                  cargoSize: delivery.cargoSize,
                  cargoWeightKg: delivery.cargoWeightKg,
                }),
          },
          {
            price,
            fee,
            // 支付手续费（#2959）：与上面 PaymentIntent、付款上限同一
            // 口径的三项合计，落库时定下，结算只取付款记录。
            paymentFee,
            // 离线扣款（#1125）：发布那一刻用的付款方式存进付款记录，调度
            // 进程重放（#1127）用存下的值，不读 Organization 当前的卡。
            ...(input.customer === undefined
              ? {}
              : { customer: input.customer }),
            // 提交令牌（#1433）：只在有值时写（#1432），个人发布不带令牌
            // 时行为不变。
            ...(input.submissionToken === undefined
              ? {}
              : { submissionToken: input.submissionToken }),
          },
        );
      } catch (error) {
        // 防重复提交（#1433）：存储侧唯一索引回滚了第二张 Job 与它的付款
        // 记录，这里查回先落库的那张按归属处理——同一 Requester 且同一
        // 发布身份（个人发布两边 publishedBy 都 undefined）直接返回已有
        // Job，不再走下面的开放阶段与网关；别人的令牌、查不到（令牌形状
        // 非法时 findJobBySubmissionToken 按「不存在」返回，#1432 的代拍
        // 板）原样抛出，由命令层映射 409。按 name 判断（instanceof 在
        // vi.resetModules 的路由测试里失效，同 isPaymentLimitExceededError）。
        if (
          input.submissionToken !== undefined &&
          error instanceof Error &&
          error.name === "JobSubmissionDuplicateError"
        ) {
          const existing = await repo.findJobBySubmissionToken(
            input.submissionToken,
          );
          if (
            existing !== undefined &&
            existing.requesterId === input.requesterId &&
            existing.publishedBy === input.publishedBy
          ) {
            return existing;
          }
        }
        throw error;
      }

      // 照片写入（#2300 拍板 A）：校验已在最前面通过，此刻 Job 已落库、
      // 重复令牌已在上面提前返回——放这里而不是落库前，重复提交不会
      // 每次 put 留下孤儿对象。有照片时按提交顺序逐张 put，再一次性把
      // refs 记到 Job 上；没照片不 put、也不调 saveJobPhotoRefs。写失败
      // 只记一行日志、不抛：此刻 Job 已落库为 pendingPayment，在这里抛
      // 错会绕过下面网关失败时的 failJobPayment，让 Job 永远卡在
      // pendingPayment（口径同开放阶段的降级）；存储故障时 Job 照常进入
      // 开放阶段和付款流程，Requester 只是没照片、收不到提示。put 半途
      // 失败留下的孤儿对象可以接受。
      if (jobPhotos.length > 0) {
        try {
          const refs: string[] = [];
          for (const photo of jobPhotos) {
            refs.push(
              await putPhoto(photos, {
                data: photo.data,
                contentType: photo.contentType,
              }),
            );
          }
          await repo.saveJobPhotoRefs(job.id, refs);
        } catch (photoError) {
          // 日志只写 jobId 与错误名，不写照片内容与 contentType。
          const errorName =
            photoError instanceof Error ? photoError.name : typeof photoError;
          console.error(`job photos for new job ${job.id}: ${errorName}`);
        }
      }

      // 开放阶段（#741）：发布时按当时配置与「有没有符合条件的候选」
      // （口径在 open-phase-candidates，#15 的决定 2）算出 Favorite
      // 专属期与 Priority Window 的截止时刻，随 Job 存进
      // job_open_phases；读取方与当前时刻比较，不起定时器（多实例
      // 约束）。时刻用上面的 now（= job.publishedAt），不再读时钟。动态
      // import：本模块经 core/marketplace 会打进前端包，候选判定连带
      // worker-visibility（nz-suburbs 约 234KB 数据表）不能静态引入
      // （约束同 new-job-push.ts 的头注释）。网关失败的 Job 也会留下
      // 这条记录（本票只算和存，不影响可见性）。算或写阶段出错时只记
      // 日志、不抛：此刻 Job 已落库为 pendingPayment，在这里抛错会绕过
      // 下面网关失败时的 failJobPayment，让 Job 永远卡在 pendingPayment，
      // Requester 也收不到通知。没有阶段记录的 Job 按直接公开处理
      // （#742 的约定，与旧 Job 相同），降级只是少了专属期。也不回滚
      // 已落库的 Job（job_open_phases 指向 jobs 的外键，只能在 Job
      // 落库后写）。
      try {
        const { openPhaseForNewJob } = await import(
          "./open-phase-candidates"
        );
        const phase = await openPhaseForNewJob(repo, job, now);
        await repo.saveJobOpenPhase(job.id, phase);
      } catch (phaseError) {
        // 日志只写 jobId 与错误名，不写个人数据（口径同 failJobPayment）。
        const errorName =
          phaseError instanceof Error ? phaseError.name : typeof phaseError;
        console.error(`open phase for new job ${job.id}: ${errorName}`);
      }

      if (input.customer === undefined) {
        // 个人付款（#694）：行为不变——网关抛错、或存 intent id 时存储
        // 出错（setJobPaymentIntent 也在 try 里），都转 paymentFailed 并
        // 把原错误抛给调用方。
        try {
          const intent = await payments.createPaymentIntent({
            jobId: job.id,
            amount: paymentTotal({ price, fee, paymentFee }),
          });
          await repo.setJobPaymentIntent(job.id, intent.id);
        } catch (err) {
          // 原因为空、没有 intent 的 paymentFailed（#1342）：try 同时包
          // 住 createPaymentIntent 与 setJobPaymentIntent，create 成功或
          // 超时后本地报错时，Stripe 端可能已有这条 intent。但在线 intent
          // 不带 confirm，只能在付款页用 clientSecret 确认，而全仓只有
          // 付款页下发 clientSecret：Job 已不是 pendingPayment、或记录没有
          // intent 时付款页 302 回详情页，intent 不会被确认、收不到
          // succeeded。真收到时走 payment-fallback-mismatch 告警、人工
          // 对账（#1342）。
          // #3415：网关明确限流（#3414）是 #523 决定 4 的例外——
          // 限流时请求没被受理、必然没扣款，写 rate_limited 让发单页
          // 显示「支付服务繁忙」；其他错误照旧不写原因。
          await failAfterGatewayError(
            job.id,
            isGatewayRateLimitedError(err) ? "rate_limited" : undefined,
          );
          throw err;
        }
        return job;
      }

      // 离线扣款（#1125，ADR 0010）：off_session + confirm 由网关适配器
      // 做。发卡行的两种拒绝以状态返回、不抛错（#1122），见下面的映射；
      // processing / succeeded 等留在 pendingPayment，由 webhook 推进
      // （网关同步成功也不在发布请求里结算）。
      let intent: PaymentIntentInfo;
      try {
        intent = await payments.createPaymentIntent({
          jobId: job.id,
          amount: paymentTotal({ price, fee, paymentFee }),
          customer: input.customer,
        });
      } catch (err) {
        // 网关抛错（#523 决定 5）：意图有没有建好不知道，照旧转
        // paymentFailed、原因记 gateway_error；残留的意图由 webhook 按
        // metadata.jobId 兜底关联（#1126）。原错误照旧抛出。
        await failAfterGatewayError(job.id, "gateway_error");
        throw err;
      }

      try {
        await repo.setJobPaymentIntent(job.id, intent.id);
      } catch (err) {
        // 意图已建好、只差 intent id（#523 决定 1 (c)）：不判失败、不调
        // failJobPayment，Job 留在 pendingPayment——调度进程用付款记录
        // 存下的 customer 重放补存（#1127），webhook 按 metadata.jobId
        // 兜底关联（#1126）。日志只写 jobId 与错误名，不写个人数据。
        const errorName = err instanceof Error ? err.name : typeof err;
        console.error(`setJobPaymentIntent ${job.id}: ${errorName}`);
        return job;
      }

      // 发卡行要求验证或拒绝：先存 intent id 再结算——带 intent 的
      // failJobPayment 会先与付款记录核对，顺序反了只发运营告警就返回。
      if (
        intent.status === "requires_action" ||
        intent.status === "requires_payment_method"
      ) {
        const reason: PaymentFailureReason =
          intent.status === "requires_action"
            ? "requires_action"
            : "card_declined";
        // 只记白名单码：intent.declineCode 是发卡行的原始码，不入库、
        // 不进日志（#1245 验收）。结算报错兜住，不盖过下面的返回。
        try {
          await commands.failJobPayment(job.id, intent.id, reason);
        } catch (settleError) {
          const errorName =
            settleError instanceof Error
              ? settleError.name
              : typeof settleError;
          console.error(
            `failJobPayment after ${reason} ${job.id}: ${errorName}`,
          );
        }
        // 返回重新读出的 Job（#523 本票决定 1 A）：状态已是 paymentFailed，
        // 调用方按状态展示，不用另定错误语义。
        return (await repo.getJob(job.id)) ?? job;
      }

      return job;
    },

    getJob(id) {
      return repo.getJob(id);
    },

    async getJobContactPhone(jobId) {
      const job = await repo.getJob(jobId);
      if (job === undefined) {
        return undefined;
      }
      // Organization 名下的 Job 的 requesterId 是 orgId（ADR 0007），
      // 必须先看 publishedBy（#10 人的决定）。
      const user = await repo.getUser(job.publishedBy ?? job.requesterId);
      if (user === undefined || user.phone === "") {
        return undefined;
      }
      return user.phone;
    },

    ratingSummaryFor(rateeId) {
      return repo.ratingSummaryFor(rateeId);
    },

    ratingSummariesFor(rateeIds) {
      return repo.ratingSummariesFor(rateeIds);
    },

    getWorkerProfile(workerId) {
      return repo.getWorkerProfile(workerId);
    },

    validCredentialTypeIdsFor(workerId) {
      // 每次现查、不缓存：多实例部署下其他实例审核 / 到期要立即生效。
      return validCredentialTypeIdsFor(repo, workerId, clock.now());
    },

    async listOpenJobs() {
      // 只查 open 单（#2473）：不再把整张 jobs 表读进内存再过滤。
      return repo.listOpenJobs();
    },

    browseOpenJobs(categoryIds, now, pick) {
      return repo.browseOpenJobs(categoryIds, now, pick);
    },

    async cancelJob(requesterId, jobId, expectedPrice, expectedStatus) {
      const job = await repo.getJob(jobId);
      if (job === undefined) {
        throw new Error(`job ${jobId} not found`);
      }
      if (job.requesterId !== requesterId) {
        throw new Error(
          `job ${jobId} in status ${job.status} cannot be cancelled by requester ${requesterId}`,
        );
      }
      // 状态已被并发改过（#3827，CAN-024）：调用方确认取消时看到的状态与
      // 重读到的不同就按并发修改拒绝——按重读到的状态分派会走错取消
      // 分支。放在归属检查之后、价格比较之前（状态都变了，再比价格没有
      // 意义）；不读账本、不退款、不发通知。不用进程内锁：只靠读后比较
      // 加下面的条件更新（多实例约束）。
      if (expectedStatus !== undefined && job.status !== expectedStatus) {
        throw new JobStatusChangedError(jobId, expectedStatus, job.status);
      }
      // 并发落败（#3316，同 changeJobPrice）：调用方确认取消时的旧价与
      // 重读到的价格不同时按并发修改拒绝——取消按新价退款会让确认框按
      // 旧价显示的金额与实际不符（#3296）。放在分派之前：Grab 后、
      // No-show 后取消同样受约束；不读账本、不退款、状态不变。
      if (expectedPrice !== undefined && job.price !== expectedPrice) {
        throw new JobPriceChangedError(jobId, expectedPrice, job.price);
      }
      if (job.status === "grabbed") {
        // Grab 后取消（#19）：Assignment 转 withdrawn、不写 abandonedAt
        //（区别于 #629 的放弃回 open），Job 转 cancelled。getAssignmentForJob
        // 是 AssignmentCommands 的方法、这里调不到，所以按同一口径（跳过
        // abandonedAt 有值的旧记录）按 Job 读当前 Assignment（#3299，
        // 一条查询、不随全表增长；#2602：一张 Job 可能同时有 No-show
        // 行和新 Grab 行，取最后一条，见 currentAssignmentForJob，
        // listAssignmentsForJobs 按 seq 升序返回，与整表读的顺序口径一致）。
        const active = currentAssignmentForJob(
          await repo.listAssignmentsForJobs([job.id]),
          job.id,
        );
        if (
          active === undefined ||
          (active.status !== "grabbed" &&
            active.status !== "checkedIn" &&
            // No-show 例外（#2602，ADR 0022）：withdrawn + noShowAt 的
            // 行整单取消、含 Service Fee 全额退款。
            !(active.status === "withdrawn" && active.noShowAt !== undefined))
        ) {
          throw new Error(
            `job ${jobId} cannot be cancelled by requester ${requesterId}: assignment in status ${
              active === undefined ? "missing" : active.status
            }`,
          );
        }
        if (active.status === "withdrawn") {
          return cancelNoShowJob(job, active, { repo, clock });
        }
        // 金额从账本净额算（netForJob），不按 job.price、也不做
        // assertSecuredMatchesPrice：批准过 Variation 后托管净额会大于
        // job.price，Call-out Fee 与余额都按净额拆（同 #402）。别用
        // refundEntriesForJob——它会退 FEE，Grab 后 Service Fee 一律
        // 不退（ADR 0004）。
        const { securedNet } = netForJob(
          job.id,
          await repo.listLedgerEntriesForJob(job.id),
        );
        const { callOutFee } = postGrabCancelSplit(job, active, securedNet);
        const entries = callOutSettlementEntries(
          job,
          active,
          securedNet,
          clock.now(),
          callOutFee,
        );
        // Assignment 条件更新（preconditionOf 带 variationPending）+
        // Job 离开 grabbed + 记账在同一个事务（#629 的方法）：与完工
        // 提交、Variation 批准 / 拒绝并发时只有一方成功。
        const next = await repo.transitionAssignmentAndJobWithEntries(
          { ...active, status: "withdrawn" },
          preconditionOf(active.status, active),
          "cancelled",
          entries,
        );
        if (next === undefined) {
          throw new Error(
            `job ${jobId} cannot be cancelled by requester ${requesterId}: concurrent state change`,
          );
        }
        // 发单方取消已被抢的单（#3026，R5-05）：给本单 Worker 发站内
        // 通知。走到这里取消已提交，通知失败只记日志、不回滚（#536 的
        // 口径：一个失败不挡命令结果；写法同 publishDisputeToEach）。
        // callOutPaid 只说有没有 Call-out Fee 入账（postGrabCancelSplit
        // 里 checkedIn 才计费），金额不进事件（#27 的红线，金额在
        // Assignment 详情页看，#3027）。No-show 后的取消走
        // cancelNoShowJob，不发本事件。
        try {
          await notifier.publish(active.workerId, {
            kind: "jobCancelledByRequester",
            jobId,
            assignmentId: active.id,
            callOutPaid: callOutFee > 0,
          });
        } catch (error) {
          const errorName = error instanceof Error ? error.name : typeof error;
          console.error(
            `notification jobCancelledByRequester ${jobId}: ${errorName}`,
          );
        }
        return { ...job, status: "cancelled" };
      }
      if (job.status !== "open") {
        throw new Error(
          `job ${jobId} in status ${job.status} cannot be cancelled by requester ${requesterId}`,
        );
      }
      // 退款金额从账本里该 Job 的净额算（app/core/job-refund.ts），
      // 不按价格重算：改价等多退少补后两者会不一致。
      const ledger = await repo.listLedgerEntriesForJob(job.id);
      // 账本在事务外读：下面的条件写只比 {status, price}，价格能改回原值
      // （A→B→A），挡不住「读账本时价格是 B」的 ABA。读到的托管净额必须
      // 等于读到的 job.price，否则按并发修改拒绝；账本为空（发布时记账
      // 失败）的 Job 同样拒绝，不在不一致的账上退款。
      assertSecuredMatchesPrice(job, ledger);
      const refund = refundEntriesForJob(
        job,
        job.requesterId,
        ledger,
        clock.now(),
      );
      // 条件更新（status + price）把取消与退款记账绑在同一个事务里：
      // 与 Grab、改价并发时只有一方成功，账本写入失败时状态一起回滚。
      const cancelled = await repo.transitionOpenJobWithEntries(
        { ...job, status: "cancelled" },
        { status: "open", price: job.price },
        refund,
      );
      if (cancelled === undefined) {
        throw new Error(`job ${jobId} is no longer open`);
      }
      return cancelled;
    },

    async reopenAfterNoShow(requesterId, jobId, newEnd) {
      const job = await repo.getJob(jobId);
      if (job === undefined) {
        throw new Error(`job ${jobId} not found`);
      }
      if (
        job.requesterId !== requesterId ||
        // 重新放出只对已判 No-show、还在 grabbed 等处理的 Job（#2658）。
        job.status !== "grabbed"
      ) {
        throw new Error(
          `job ${jobId} in status ${job.status} cannot be reopened by requester ${requesterId}`,
        );
      }
      // 当前 Assignment 同 cancelJob 的口径（#2602：一张 Job 可能同时有
      // No-show 行和新 Grab 行，取最后一条）。重新放出只认 withdrawn +
      // noShowAt 的 No-show 行；A1 原样传（状态、noShowAt 都不动）。
      const active = currentAssignmentForJob(
        await repo.listAssignmentsForJobs([job.id]),
        job.id,
      );
      if (
        active === undefined ||
        active.status !== "withdrawn" ||
        active.noShowAt === undefined
      ) {
        throw new Error(
          `job ${jobId} cannot be reopened by requester ${requesterId}: assignment in status ${
            active === undefined ? "missing" : active.status
          }`,
        );
      }
      // 延长目标在写之前校验（#2705）：不合法直接抛错，Job、
      // Assignment、账本都不动。
      let targetEnd = job.timeWindow.end;
      if (newEnd !== undefined) {
        const verdict = validateReopenEnd(job, newEnd);
        if (verdict !== "ok") {
          throw new ReopenEndInvalidError(jobId, verdict);
        }
        targetEnd = newEnd;
      }
      // 门槛在写之前核对（#2533 已拍板：剩余 ≥ 宽限 + 60 分钟路程），
      // 延长时按延长后的结束时间判断（#2705）：不够时抛错，都不动。
      const now = clock.now();
      const grace = await noShowGraceFor(repo, job);
      if (
        !canReopen(
          { ...job, timeWindow: { ...job.timeWindow, end: targetEnd } },
          grace,
          now,
        )
      ) {
        throw new Error(
          `job ${jobId} cannot be reopened by requester ${requesterId}: not enough time left before the Time Window ends`,
        );
      }
      // Assignment 条件更新 + Job 回 open + reopenedAt 在同一个事务
      // （transitionAssignmentAndJobWithEntries 的 jobPatch，#2658）：
      // entries 为空——重新放出不动账本。延长时（#2705）新结束时间与
      // 第一次延长前的结束时间随同一次写入落库；originalTimeWindowEnd
      // 只在原值为空时写——第二次延长不改它，上限仍按第一次的算。
      // 与取消、再 Grab 并发时只有一方成功（前置条件 + #2657 的仓储
      // 条件），undefined 转成 concurrent state change（同
      // cancelNoShowJob 的口径）。
      const next = await repo.transitionAssignmentAndJobWithEntries(
        // 每轮重新放出的时刻落在被放出的这条 No-show Assignment 上
        //（#3318）：一条 Assignment 至多被放出一次，事件记录一行一轮；
        // 前置条件仍按读到的 active 快照（状态 + noShowAt 有值）。
        { ...active, reopenedAt: now },
        preconditionOf("withdrawn", active),
        "open",
        [],
        newEnd === undefined
          ? { reopenedAt: now }
          : {
              reopenedAt: now,
              timeWindowEnd: newEnd,
              ...(job.originalTimeWindowEnd === undefined
                ? { originalTimeWindowEnd: job.timeWindow.end }
                : {}),
            },
      );
      if (next === undefined) {
        throw new Error(
          `job ${jobId} cannot be reopened by requester ${requesterId}: concurrent state change`,
        );
      }
      return {
        ...job,
        status: "open",
        reopenedAt: now,
        ...(newEnd === undefined
          ? {}
          : { timeWindow: { ...job.timeWindow, end: newEnd } }),
        ...(newEnd === undefined || job.originalTimeWindowEnd !== undefined
          ? {}
          : { originalTimeWindowEnd: job.timeWindow.end }),
      };
    },

    async canReopenAfterNoShow(requesterId, jobId) {
      const job = await repo.getJob(jobId);
      if (
        job === undefined ||
        job.requesterId !== requesterId ||
        job.status !== "grabbed"
      ) {
        return false;
      }
      const active = currentAssignmentForJob(
        await repo.listAssignmentsForJobs([job.id]),
        job.id,
      );
      if (
        active === undefined ||
        active.status !== "withdrawn" ||
        active.noShowAt === undefined
      ) {
        return false;
      }
      return canReopen(job, await noShowGraceFor(repo, job), clock.now());
    },

    async reopenOptionsAfterNoShow(requesterId, jobId) {
      // 取数与权限判定和 canReopenAfterNoShow 同一套（#2705）：不对的
      // 一律 undefined，不抛错、不写任何东西。
      const job = await repo.getJob(jobId);
      if (
        job === undefined ||
        job.requesterId !== requesterId ||
        job.status !== "grabbed"
      ) {
        return undefined;
      }
      const active = currentAssignmentForJob(
        await repo.listAssignmentsForJobs([job.id]),
        job.id,
      );
      if (
        active === undefined ||
        active.status !== "withdrawn" ||
        active.noShowAt === undefined
      ) {
        return undefined;
      }
      const grace = await noShowGraceFor(repo, job);
      return {
        currentEnd: job.timeWindow.end,
        maxEnd: maxReopenEnd(job),
        earliestEnd: earliestReopenEnd(grace, clock.now()),
      };
    },

    async hideJob(requesterId, jobId) {
      // 校验都在写 hiddenAt 之前：不存在的、别人的、状态不对的单一律
      // JobNotHideableError，Job 与付款记录都不动（hideFailedJob 只在
      // 「paymentFailed 且未隐藏」时写入，所以校验靠它兜底，这里把
      // 明确的拒绝先抛出来）。
      const job = await repo.getJob(jobId);
      if (job === undefined) {
        throw new JobNotHideableError(jobId);
      }
      if (job.requesterId !== requesterId) {
        throw new JobNotHideableError(jobId);
      }
      const hidden = await repo.hideFailedJob(jobId, clock.now());
      if (hidden) {
        return;
      }
      // 返回 false：已隐藏（幂等成功）或状态不再是 paymentFailed（并发
      // 转回 open / 已取消）。重读确认属于哪种，后者按不可隐藏拒绝。
      const current = await repo.getJob(jobId);
      if (
        current === undefined ||
        current.status !== "paymentFailed" ||
        current.hiddenAt === undefined
      ) {
        throw new JobNotHideableError(jobId);
      }
    },

    async changeJobPrice(
      requesterId,
      jobId,
      newPrice,
      paymentLimitCents,
      expectedPrice,
    ) {
      const job = await repo.getJob(jobId);
      if (job === undefined) {
        throw new Error(`job ${jobId} not found`);
      }
      if (job.requesterId !== requesterId || job.status !== "open") {
        throw new Error(
          `job ${jobId} in status ${job.status} cannot be changed by requester ${requesterId}`,
        );
      }
      // 并发落败（#3201）：调用方确认时的旧价与重读到的价格不同时按
      // 并发修改拒绝，不判断加价降价——降价请求会按新价变成加价、留下
      // 待补付的 Top-up。放在 assertCents / 上限 / 同价判断等所有价格
      // 判断之前：不建 Top-up、不建 PaymentIntent、不动账本，Job 价格
      // 不变。这只是缩小窗口（重读不在事务里、无锁），降价路径的条件
      // UPDATE 仍是最后防线。
      if (expectedPrice !== undefined && job.price !== expectedPrice) {
        throw new JobPriceChangedError(jobId, expectedPrice, job.price);
      }
      // 价格校验在扣款前（照 publishJob），另加拒绝 0：改价必须是正整数
      //（publishJob 从 #1436 起自己也拒 0，错误形式是
      // PublishJobRejectedError；这里维持普通 Error，#1436 不改改价行为）。
      // assertCents 挡负数、小数与非数值输入。
      const price = assertCents(newPrice);
      if (price > MAX_JOB_PRICE_CENTS) {
        throw new Error(
          `job price must not exceed ${MAX_JOB_PRICE_CENTS} cents (NZ$1,000,000)`,
        );
      }
      if (price === 0) {
        throw new Error("job price must be a positive integer (cents)");
      }
      if (price === job.price) {
        throw new Error(
          `job ${jobId} is already priced at ${job.price} cents`,
        );
      }
      // 没有快照的旧 Job（#265 之前发布）拒绝：费率无从取，按默认费率
      // 重算可能和发布时不一致、多收或少退 Service Fee（人的决定）。
      if (job.category === undefined) {
        throw new Error(`job ${jobId} has no category snapshot to reprice`);
      }
      // Service Fee 按快照费率对新价重算，差额对账本已收净额算（不是对
      // 旧价重算）：连续改价时每次只补差，不累积舍入误差。
      const newFee = serviceFeeFor(price, job.category.serviceFeeRate);
      // Member 的单张付款上限（#867，ADR 0010）：只约束加价——降价花的
      // 钱只会更少，即使管理员事后把上限调低，旧单也照样能降（人的
      // 决定见 #867）。比的是按新价重算的「价格 + Service Fee + 支付
      // 手续费」三项合计（#2964，与发布 #2959 的口径一致），恰好等于
      // 上限放行。记 Top-up 之前抛：不建 PaymentIntent、不记账、价格
      // 不动。
      // 判定与 Top-up 补付共用 exceedsPaymentLimit（#2351）。
      if (
        price > job.price &&
        exceedsPaymentLimit(
          price,
          job.category.serviceFeeRate,
          paymentLimitCents,
          job.category.paymentFeeRate,
        )
      ) {
        throw new PaymentLimitExceededError();
      }
      // 同 cancelJob：账本在事务外读，托管净额必须等于读到的 job.price
      // （挡 A→B→A 的 ABA 与账本为空的 Job），否则按并发修改拒绝。
      const { securedNet, feeNet } = assertSecuredMatchesPrice(
        job,
        await repo.listLedgerEntriesForJob(job.id),
      );
      const feeDelta = newFee - feeNet;
      // 价差同样对账本净额算（检查通过后等于 job.price），与 feeNet 同口径
      const priceDelta = price - securedNet;
      if (priceDelta > 0) {
        return requestPriceChangeTopUp(job, price, priceDelta, feeDelta);
      }
      // 降价不调网关：Service Fee 差额此时必须是退或不变，否则会记一笔
      // 没有扣款对应的 Service Fee 进账（如发布时 Fee 那笔没写进账本）。
      if (feeDelta > 0) {
        throw new Error(
          `job ${jobId} ledger is inconsistent with its price; cannot reprice`,
        );
      }
      // 降价不退支付手续费（ADR 0033 §6）：发布 / 上一次加价收的
      // PAYMENT_FEE 原样留在账上，下面只退 Secured Amount 与 Service
      // Fee 的差额。
      const now = clock.now();
      const entries: NewLedgerEntry[] = [
        {
          at: now,
          from: `SECURED:${job.id}`,
          to: `REQUESTER:${requesterId}`,
          amount: assertCents(-priceDelta),
          jobId: job.id,
          memo: "Refund Secured Amount",
        },
      ];
      // 差额为 0 的那笔不写（零费率 Job 改价只有 Secured Amount 一笔）
      if (feeDelta !== 0) {
        entries.push({
          at: now,
          from: "FEE",
          to: `REQUESTER:${requesterId}`,
          amount: assertCents(-feeDelta),
          jobId: job.id,
          memo: "Refund Service Fee",
        });
      }
      // 条件更新（status + price）把改价与差额记账绑在同一个事务里：
      // 与 Grab、取消并发时只有一方成功，账本写入失败时价格一起回滚。
      // 降价不重开 Priority Window，阶段记录保持原样。
      const changed = await repo.transitionOpenJobWithEntries(
        { ...job, price },
        { status: "open", price: job.price },
        entries,
      );
      if (changed === undefined) {
        throw new Error(`job ${jobId} is no longer open`);
      }
      return { kind: "changed", job: changed };
    },

    async abandonTopUp(requesterId, jobId, member) {
      // 归属检查在读 Top-up 与调网关之前（照 changeJobPrice）：不存在的
      // Job、别人的单都抛普通 Error，不调网关、不写任何数据。
      const job = await repo.getJob(jobId);
      if (job === undefined) {
        throw new Error(`job ${jobId} not found`);
      }
      if (job.requesterId !== requesterId) {
        throw new Error(
          `job ${jobId} cannot be abandoned by requester ${requesterId}`,
        );
      }
      // 放弃的对象只能是「现在还是 pending 的那笔 Price Change Top-up」：
      // applied 的已生效（钱已入账、价格已变），void / refunded 没有可
      // 放弃的东西。取不到就拒绝，网关一个调用都不发。
      const topUps = await repo.getTopUpsByJobIds([jobId]);
      const topUp = (topUps.get(jobId) ?? []).find(
        (candidate) =>
          candidate.kind === "price_change" && candidate.status === "pending",
      );
      if (topUp === undefined) {
        throw new Error(
          `job ${jobId} has no pending price change top-up to abandon`,
        );
      }
      // 放弃补付按付款权限放行（#2351）：判在调网关之前，拦下时 Top-up
      // 仍 pending、PI 不取消。
      if (!canPayTopUp(member, topUp, job)) {
        throw new PaymentLimitExceededError();
      }
      // 取消 PI 再作废是共用步骤（顺序照 Variation 过期作废，due rule
      // 子票复用）。取消回
      // succeeded 是 Requester 正在付款的竞态：绝不作废
      // （那笔钱会被 confirmTopUp 生效或全额退回），抛业务错；回
      // "stale" 是作废前这笔已不是 pending（同价改价沿用后到账转
      // applied、或已被别处作废 / 退款，#2326）：没有可放弃的 pending，
      // 口径同上面取不到 pending 的拒绝；网关抛错原样上抛，Top-up 留
      // pending 交给 confirmTopUp 兜底。
      const outcome = await cancelAndVoidTopUp({ repo, payments }, topUp);
      if (outcome === "paid") {
        throw new TopUpAlreadyPaidError(jobId, topUp.id);
      }
      if (outcome === "stale") {
        throw new Error(
          `job ${jobId} has no pending price change top-up to abandon`,
        );
      }
    },

    async confirmJobPayment(jobId, paymentIntentId, charged) {
      const job = await repo.getJob(jobId);
      // 不存在的 Job：什么都不做（settle / recover 的条件更新对不存
      // 在的 id 也是 0 行）。
      if (job === undefined) {
        return;
      }
      const stored = await repo.getJobPayment(jobId);
      let payment = stored;
      // 失败后到账（#1126 拆 2/2）：Job 已是 paymentFailed、原因是
      // gateway_error（只由离线扣款时网关抛错写入，那时从没拿到过
      // intent，不可能是 #859 的乱序），事件却是 succeeded、金额币种与
      // 付款记录一致——钱扣成了，自动全额退款，Job 不恢复成可抢。
      // 用 failureReason 而不是「记录没有 intent」识别：第一次投递补写
      // intent 之后重投，记录与事件已一致，落到下面的核对会直接放行、
      // 把 Job 转回 open 并记账。不满足的照旧落到下面的逻辑（其他原因
      // 的 paymentFailed、金额币种不符 → payment-fallback-mismatch；记录
      // 已有别的 intent → payment-intent-mismatch），都不退款。
      if (
        paymentIntentId !== undefined &&
        job.status === "paymentFailed" &&
        stored?.failureReason === "gateway_error" &&
        (stored.paymentIntentId === undefined ||
          stored.paymentIntentId === paymentIntentId) &&
        // Stripe Customer 只在记录没有 intent 时核对（#1400）：记录已有
        // 同一个 intent 是退款抛错后的重投，在这里拦下来会落到下面的
        // 乱序恢复，把已扣款的 Job 转回 open 并记账。
        (stored.paymentIntentId !== undefined ||
          fallbackCustomerMatches(stored, charged)) &&
        charged?.amount === paymentTotal(stored) &&
        charged.currency === "nzd"
      ) {
        await refundFailedJobPayment(jobId, stored, paymentIntentId);
        return;
      }
      if (paymentIntentId !== undefined) {
        // 传了 intent（#519 决定 A；记录没有 intent 时 #1126 兜底）：
        // 对不上时已记过一行日志，不推进。
        payment = await paymentIntentMatches(
          jobId,
          stored,
          paymentIntentId,
          charged,
          "succeeded",
        );
        if (payment === undefined) {
          return;
        }
      } else if (job.status !== "pendingPayment") {
        // 不传 intent 的现行为：已结算过（open、paymentFailed）的 Job
        // 什么都不做，webhook 重放不会重复记账。
        return;
      } else if (payment === undefined) {
        // 必须先拦「pendingPayment 却没有付款记录」的数据异常再结算：
        // settleJobPayment 本身不查付款记录（没记录也会转状态并返回
        // true），直接调会把没付过钱的 Job 放进 open。
        // 日志只写 jobId：不写请求方、金额等数据
        console.error(`job ${jobId} awaiting payment has no payment record`);
        throw new Error(`job ${jobId} awaiting payment has no payment record`);
      }
      // 金额只取付款记录（落库时定下的 price / fee / paymentFee），不用
      // 网关或 webhook 回传的金额；状态转移与记账在 settleJobPayment 的
      // 同一事务里，记账抛错时一起回滚。
      const at = clock.now();
      const entries: NewLedgerEntry[] = [
        {
          at,
          from: `REQUESTER:${job.requesterId}`,
          to: `SECURED:${jobId}`,
          amount: payment.price,
          jobId,
          memo: "Secured Amount",
        },
      ];
      // Service Fee 为 0 不写分录（FEE-009）：与 Payment Fee、Price
      // Change Top-up、退款的「为 0 不写」统一，0 金额分录不影响任何
      // 合计、余额与对账。
      if (payment.fee !== 0) {
        entries.push({
          at,
          from: `REQUESTER:${job.requesterId}`,
          to: "FEE",
          amount: payment.fee,
          jobId,
          memo: "Service Fee",
        });
      }
      // 支付手续费（#2959，ADR 0033 §6）：在 Service Fee 之后单独记一笔
      // 到 PAYMENT_FEE（与 Service Fee 分开记），为 0 不写（平台承担，
      // 口径同 Top-up「为 0 的那笔不写」）。
      if (payment.paymentFee !== 0) {
        entries.push({
          at,
          from: `REQUESTER:${job.requesterId}`,
          to: PAYMENT_FEE_ACCOUNT,
          amount: payment.paymentFee,
          jobId,
          memo: "Payment Fee",
        });
      }
      const settled = await repo.settleJobPayment(jobId, "succeeded", entries);
      // 付款晚于发布才转 open（webhook 或付款对账兜底，#2070）：按确认
      // 时刻重算开放阶段。发布同一时刻确认的（按时付款）阶段不变。
      if (settled && at > job.publishedAt) {
        await reopenPhasesOnPaymentConfirm(job, at);
      }
      if (paymentIntentId === undefined || settled) {
        return;
      }
      // settle 没够着 pendingPayment：传了 intent 时可能是 webhook
      // 乱序（failed 先到、Job 已是 paymentFailed）——按 #519 决定 A
      // 转回 open、付款记录转 succeeded 并补记账。靠条件转移的返回值
      // 而不是事前读到的状态决定补调（并发时后到的一方在这里补上），
      // 没够着（已 open 的重放、别的状态）时 recover 返回 false。
      const recovered = await repo.recoverFailedJobPayment(
        jobId,
        paymentIntentId,
        entries,
      );
      if (!recovered) {
        return;
      }
      // 恢复成功：给 Requester 补发「支付已成功」（#858 的通知类型，
      // 本方法是第一个发送点）；企业单也发该组织全部管理员
      //（paymentRecipientsFor，#3428）。通知在结算落地之后发，每个
      // 收件人单独兜住，日志只写 jobId 与错误名，不写个人数据。
      for (const userId of await paymentRecipientsFor(
        ctx,
        job.requesterId,
        jobId,
      )) {
        try {
          await notifier.publish(userId, {
            kind: "jobPaymentSucceeded",
            jobId,
          });
        } catch (error) {
          const errorName = error instanceof Error ? error.name : typeof error;
          console.error(
            `notification jobPaymentSucceeded ${jobId}: ${errorName}`,
          );
        }
      }
    },

    async confirmTopUp(topUpId, paymentIntentId, charged) {
      // 重投幂等的基准先查 Top-up（查库次数固定：getTopUp + 各分支自己的
      // 读与一次事务，见 confirmVariationTopUp 与下面 Price Change 分支）。
      // 查不到说明 Stripe 有一笔带 topUpId 的到账、库里却没有对应记录：
      // 钱没生效也没退，不再静默（#2068），打告警交人工对账；字段只有
      // id，不带个人数据。
      const topUp = await repo.getTopUp(topUpId);
      if (topUp === undefined) {
        opsAlert("topup-intent-mismatch", {
          topUpId,
          intentId: paymentIntentId,
        });
        return;
      }
      // Variation 的生效走它自己的分支（#1989）：条件不满足时钱要退回，
      // 不能照旧静默。
      if (topUp.kind === "variation") {
        await confirmVariationTopUp(topUp, paymentIntentId, charged);
        return;
      }
      // 不认识的 kind（类型上到不了）：没有可生效、也无从退起的对象，
      // webhook 重放没有副作用，照旧静默。
      if (topUp.kind !== "price_change") {
        return;
      }
      // 已 applied 的重投幂等（别的投递已生效，绝不能再退）；已
      // refunded 的不再退第二次。
      if (topUp.status === "applied" || topUp.status === "refunded") {
        return;
      }
      // intent 为空或与事件不一致时打同一个告警再返回（#2068）：绝不
      // 对不认识的 PI 退款（webhook 事件可能属于别的对象），必须在任何
      // 退款判断之前。
      if (topUp.paymentIntentId !== paymentIntentId) {
        opsAlert("topup-intent-mismatch", {
          topUpId,
          intentId: paymentIntentId,
        });
        return;
      }
      // 金额币种不符与 intent 不一致同一处理（SYS-041）：打同一个告警
      // 后直接返回，仍要在 void 退款等任何退款判断之前——不退款、不改
      // 状态、不记账，交人工对账。
      if (!topUpChargedMatches(topUp, charged)) {
        opsAlert("topup-intent-mismatch", {
          topUpId,
          intentId: paymentIntentId,
        });
        return;
      }
      // 已 void（Job 状态已变、这笔补付被作废）的钱已付、事后才到账，
      // 不能留在平台：退回（ADR 0018）。
      if (topUp.status === "void") {
        await refundTopUp(topUp, paymentIntentId);
        return;
      }
      const job = await repo.getJob(topUp.jobId);
      // Job 已不是 open（被 Grab / 取消 / 过期 / 付款失败），或当前价加
      // 这笔差额不等于记录上的 newPrice（补付期间又降过价：差额按
      // 「旧价 → newPrice」收，跳价生效会少收，#2030）时不能生效：
      // 全额退回、Top-up 转 refunded，Job 价格与账本不动（#2066）。
      if (
        job === undefined ||
        job.status !== "open" ||
        job.price + topUp.amount !== topUp.newPrice
      ) {
        await refundTopUp(topUp, paymentIntentId);
        return;
      }
      const now = clock.now();
      const entries: NewLedgerEntry[] = [];
      // memo 口径同发布与改价的分录；金额直接用 Top-up 记录上
      // 的 amount / fee，不按费率重算（费率是记待补付那一刻定下的）。
      // 为 0 的那笔不写（零费率 Job 的 Top-up 只有 Secured Amount 一笔）。
      if (topUp.amount !== 0) {
        entries.push({
          at: now,
          from: `REQUESTER:${job.requesterId}`,
          to: `SECURED:${job.id}`,
          amount: assertCents(topUp.amount),
          jobId: job.id,
          memo: "Secured Amount",
        });
      }
      if (topUp.fee !== 0) {
        entries.push({
          at: now,
          from: `REQUESTER:${job.requesterId}`,
          to: "FEE",
          amount: assertCents(topUp.fee),
          jobId: job.id,
          memo: "Service Fee",
        });
      }
      // 支付手续费（#2964，ADR 0033 §6）：在 Service Fee 之后单独记一
      // 笔到 PAYMENT_FEE（照首次付款的顺序），为 0 不写（平台承担，
      // 口径同上面两笔「为 0 的那笔不写」）。
      if (topUp.paymentFee !== 0) {
        entries.push({
          at: now,
          from: `REQUESTER:${job.requesterId}`,
          to: PAYMENT_FEE_ACCOUNT,
          amount: assertCents(topUp.paymentFee),
          jobId: job.id,
          memo: "Payment Fee",
        });
      }
      // 条件更新（status + price）把改价、记账与 Top-up 转 applied 绑在
      // 同一个事务里（ADR 0018）：与 Grab / 取消 / 并发改价并发时只有
      // 一方成功，返回 undefined（没够着）时上面读到的状态已过期，
      // 什么都不写、可从原状态重做。
      const changed = await repo.applyTopUpPriceChange(
        topUpId,
        { status: "open", price: job.price },
        entries,
        // 生效时间与上面两笔分录的 at 取自同一次读时钟（now）：退款派发
        // 按「Top-up 的 effectiveAt <= 分录 at」筛每条分录的来源，两边
        // 时钟必须同源，重试之间的路径才稳定
        now,
      );
      if (changed === undefined) {
        // 与 Grab / 取消 / 并发改价并发时只有一方成功：重新读 Top-up，
        // 已 applied 是别的投递赢下了竞争（幂等返回，绝不退）；还是
        // 原状态说明上面读到的 Job 已过期、这笔再也不能生效，退回
        // （#2066）。
        const latest = await repo.getTopUp(topUpId);
        if (latest?.status === "applied") {
          return;
        }
        await refundTopUp(topUp, paymentIntentId);
        return;
      }
      // 生效后重开 Priority Window（ADR 0018）：
      // 传改价前的快照（openPhaseForReprice 只用 timeWindow 与 id）。
      await reopenPriorityWindowForReprice(job, now);
    },

    async failJobPayment(jobId, paymentIntentId, reason, charged) {
      // 传了 intent（#859，#519 决定 A；记录没有 intent 时 #1126 兜
      // 底）：先与付款记录核对，对不上时发运营告警（#1034，B1）后返
      // 回，不推进。callback=failed：钱没扣，不需要退款对账。
      if (paymentIntentId !== undefined) {
        const payment = await repo.getJobPayment(jobId);
        const matched = await paymentIntentMatches(
          jobId,
          payment,
          paymentIntentId,
          charged,
          "failed",
        );
        if (matched === undefined) {
          return;
        }
      }
      // 是否通知只看 settleJobPayment 的返回值（本次是否真的转移了
      // 状态），不看事前读到的状态：并发与重复调用都不会重复通知。
      // reason 只进白名单里的机器码（#1125），settleJobPayment 只在
      // 本次结算生效时写入付款记录。
      const moved = await repo.settleJobPayment(jobId, "failed", [], reason);
      if (!moved) {
        return;
      }
      const job = await repo.getJob(jobId);
      if (job === undefined) {
        return;
      }
      // 通知在结算落地之后发：每个收件人单独兜住，一个失败不挡其他
      // 收件人、也不拖垮结算结果（#536，口径同 evidenceSubmitted）。
      // 日志只写 kind、jobId 与错误名，不写 userId、orgId 等个人数据。
      const publishNotification = async (
        userId: string,
        event: NotificationEvent,
      ) => {
        try {
          await notifier.publish(userId, event);
        } catch (error) {
          const errorName = error instanceof Error ? error.name : typeof error;
          console.error(`notification ${event.kind} ${jobId}: ${errorName}`);
        }
      };
      const recipients = await recipientsFor(ctx, job.requesterId, jobId);
      // 发卡行要求验证（#524，ADR 0010；#1339 / #1450）：验证要管理员回来
      // 做，Organization 的全部管理员各收一条 paymentVerificationRequired
      //（回付款方法页重新绑卡，#1449），不再收 jobPaymentFailed。不是
      // 管理员的经办 Member 进不了付款方式页，仍收 jobPaymentFailed。
      // 经办人按「recipients 减去 admins」算，不看「经办人是不是管理员」：
      // 发布人已被移除时 recipients 本身就是全部管理员。管理员集合每次
      // 实时查、不缓存（口径同 recipientsFor）。
      if (reason === "requires_action") {
        const admins = await adminsOf(ctx, job.requesterId);
        const adminSet = new Set(admins);
        for (const userId of admins) {
          await publishNotification(userId, {
            kind: "paymentVerificationRequired",
            jobId,
            orgId: job.requesterId,
          });
        }
        // 非管理员的经办 Member：进不了付款方式页，照旧收 jobPaymentFailed。
        for (const userId of recipients) {
          if (!adminSet.has(userId)) {
            await publishNotification(userId, {
              kind: "jobPaymentFailed",
              jobId,
            });
          }
        }
        return;
      }
      // 其他原因（被拒、取消、网关出错，含 webhook / 对账写的原因码）：
      // kind 不变，收件人按 paymentRecipientsFor——经办 Member 照收，
      // 企业单该组织的全部管理员也各收一条（#3428）；requires_action
      // 分支不在这里，管理员收的是 paymentVerificationRequired。
      for (const userId of await paymentRecipientsFor(
        ctx,
        job.requesterId,
        jobId,
      )) {
        await publishNotification(userId, {
          kind: "jobPaymentFailed",
          jobId,
        });
      }
    },
  };
  return commands;
}
