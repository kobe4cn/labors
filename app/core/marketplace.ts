import {
  ACCEPTANCE_WINDOW_MS,
  isAcceptanceDue,
  isReminderDue,
  isReworkExpired,
  nextAfterRejection,
  validateRejection,
} from "./acceptance";
import type { LedgerEntry, NewLedgerEntry } from "./ledger";
import { balances } from "./ledger";
import { serviceFeeFor, snapshotOf } from "./category";
import { normalizeGeoFix } from "./geo-fix";
import { EvidenceRejectedError } from "./evidence-rejected";
import { netForJob, refundEntriesForJob } from "./job-refund";
import {
  EQUIPMENT_IDS,
  isEquipmentId,
  type EquipmentId,
} from "./equipment";
import { normalizeJobAddress } from "./job-address";
import { safePhotoContentType } from "./photo-content-type";
import { planPayout } from "./payout-summary";
import { assertCents, MAX_JOB_PRICE_CENTS } from "./money";
import type { Cents } from "./money";
import { workerPayableOnAcceptance } from "./payable";
import type {
  Assignment,
  AssignmentPrecondition,
  AssignmentStatus,
  CategorySnapshot,
  Clock,
  Job,
  LocalizedText,
  Notifier,
  PaymentGateway,
  Payout,
  PayoutLine,
  PhotoStore,
  Repository,
  SmsSender,
  TimeWindow,
  Translator,
  WorkerProfile,
} from "./ports";
import { hasPendingVariation, validateVariationInput } from "./variation";

/**
 * Marketplace Core：纯 TypeScript，不 import react / react-router。
 * 调用方（命令、查询）只通过 createMarketplace 返回的接口驱动，
 * 外部能力全部来自注入的 ports（ADR 0005）。
 */

/** publishJob 拒绝发布的错误码（#225 时间窗口、#265 Category、#381 Equipment），HTTP 层映射到字段旁展示。 */
export type PublishJobRejectedCode =
  | "startInPast"
  | "startTooFar"
  | "endNotAfterStart"
  | "categoryRequired"
  | "categoryUnavailable"
  | "equipmentInvalid";

/**
 * 各错误码保持原来的英文 message（#225 不改文案，只加结构化信息；
 * #265 的 categoryUnavailable 与 #381 的 equipmentInvalid 不带用户输入原文）。
 */
const PUBLISH_REJECT_MESSAGES: Record<PublishJobRejectedCode, string> = {
  startInPast: "time window start must not be in the past",
  startTooFar: "time window start must not be later than 60 days after publish",
  endNotAfterStart: "time window start must be before end",
  categoryRequired: "categoryId is required",
  categoryUnavailable: "category must be an existing active category",
  equipmentInvalid:
    "requiredEquipment must be an array of known equipment ids",
};

/**
 * runPayout 时没有任何应付（PAYABLE 正余额）：不写 Payout 批次、不记账、
 * 不调网关（#375）。判断在 exclusive("payout") 锁内，并发 / 重复提交的
 * 后到者拿到的就是它；调用方用 isNothingToPayError 判断（打款页映射成 409）。
 */
export class NothingToPayError extends Error {
  constructor() {
    super("nothing to pay out");
    this.name = "NothingToPayError";
  }
}

/**
 * 判断是否 NothingToPayError：优先 instanceof；路由测试的
 * vi.resetModules() 会让 mock 里的 marketplace 与路由模块各持一份
 * marketplace.ts 实例（class 不是同一个），instanceof 失效时按 name 兜底
 *（name 全仓唯一，写法同 isEvidenceRejectedError）。
 */
export function isNothingToPayError(error: unknown): error is NothingToPayError {
  if (error instanceof NothingToPayError) {
    return true;
  }
  return error instanceof Error && error.name === "NothingToPayError";
}

/**
 * publishJob 因输入不合规拒绝发布（#225 时间窗口、#265 Category）：抛给
 * 调用方带字段与错误码，HTTP 层据此返回 400 并回填表单。调用方用
 * instanceof 判断，不要匹配错误文案。规则与检查顺序不变（都在
 * payments.charge 之前，不扣款、不建单）。
 */
export class PublishJobRejectedError extends Error {
  readonly field: "start" | "end" | "categoryId" | "requiredEquipment";
  readonly code: PublishJobRejectedCode;

  constructor(
    field: "start" | "end" | "categoryId" | "requiredEquipment",
    code: PublishJobRejectedCode,
  ) {
    super(PUBLISH_REJECT_MESSAGES[code]);
    this.name = "PublishJobRejectedError";
    this.field = field;
    this.code = code;
  }
}

/**
 * 判断是否 publishJob 的拒绝错误：优先 instanceof；路由测试的
 * vi.resetModules() 会让 mock 里的 Core 与路由模块各持一份
 * marketplace.ts 实例（class 不是同一个），instanceof 失效时按
 * name 兜底——构造函数保证带 field / code，且 name 全仓唯一。
 */
export function isPublishJobRejectedError(
  error: unknown,
): error is PublishJobRejectedError {
  if (error instanceof PublishJobRejectedError) {
    return true;
  }
  return error instanceof Error && error.name === "PublishJobRejectedError";
}

export interface PublishJobInput {
  requesterId: string;
  /**
   * 以 Organization 名义发布时的发布 Member 的用户 id（ADR 0007）：
   * 命令层实时校验成员关系后填入，requesterId 此时是 Organization id。
   * 个人发布不带这个键。
   */
  publishedBy?: string;
  title: string;
  /** 用户内容：保存原文和原文语言。 */
  description: LocalizedText;
  /** Job 价格（Worker 到手），不含 Service Fee。 */
  price: Cents;
  timeWindow: TimeWindow;
  /**
   * 地址（#163）：可选，四个字段要么都给、要么都不给。字段是
   * 未校验的外部输入（HTTP 表单直通），由 normalizeJobAddress
   * 在扣款前校验，非法即拒绝、不产生副作用。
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
   * 未校验的外部输入（HTTP 表单直通），在扣款前校验；缺了抛
   * categoryRequired（表单层先挡成 required，这里兜底）。
   */
  categoryId: string;
  /**
   * 所需 Equipment（#381）：可选，EQUIPMENT_IDS 四项的子集，去重后按
   * 固定顺序保存。字段是未校验的外部输入（HTTP 表单直通），由
   * normalizeRequiredEquipment 在扣款前校验，非法即拒绝、不产生副作用。
   */
  requiredEquipment?: unknown;
}

export interface MarketplaceDeps {
  clock: Clock;
  repo: Repository;
  payments: PaymentGateway;
  notifier: Notifier;
  translator: Translator;
  photos: PhotoStore;
  /**
   * 短信渠道：72 小时窗口剩 12 小时的验收提醒发给 Requester（#104）。
   */
  sms: SmsSender;
  /**
   * 注入的到期规则（Time Window 过期退款等），advanceToNow 按注册顺序
   * 执行；规则由后续票加入。72 小时自动 Acceptance（autoAcceptDue）、
   * 48 小时自动 Dispute（autoDisputeDue）与剩 12 小时验收提醒
   * （remindDue）是内置规则，不在这里注入（#99、#103、#104）。
   */
  dueRules?: Array<(now: Date) => Promise<void>>;
}

/** 发布时刻与 Time Window 开始时间允许的最大间隔（GLOSSARY：Time Window）。 */
const MAX_PUBLISH_LEAD_MS = 60 * 24 * 60 * 60 * 1000;

/**
 * Worker 上传的照片（#319）：字节 / 字符串是旧形式，contentType 缺省；
 * 对象形式带客户端 File.type 直通的 contentType——未校验的外部输入，
 * put 前过 safePhotoContentType 白名单，白名单外一律不存（读回回退
 * octet-stream）。打回照片（reject）不经 Worker 客户端上传，维持旧形式。
 */
export type PhotoUpload =
  | Uint8Array
  | string
  | { data: Uint8Array; contentType?: unknown };

export interface Marketplace {
  /** Requester 发布一口价 Job 并付款，账本记下 Secured Amount 与 Service Fee。 */
  publishJob(input: PublishJobInput): Promise<Job>;
  getJob(id: string): Promise<Job | undefined>;
  /**
   * Worker 资料（#378）：可见性过滤的输入（#387 在命令层用，
   * isJobVisibleToWorker）。没存过时返回 undefined（= 对所有 Job 不可见）。
   */
  getWorkerProfile(workerId: string): Promise<WorkerProfile | undefined>;
  /** Worker 看到的公开 Grab 列表：所有仍为 open 的 Job，不按时间过滤。 */
  listOpenJobs(): Promise<Job[]>;
  /** Worker 按一口价 Grab（先到先得）；Job 已不是 open 时抛错。 */
  grab(workerId: string, jobId: string): Promise<Assignment>;
  /**
   * 该 Job 的 Requester 在 Grab 前取消（#389）：Job 变为 cancelled，
   * 已托管的 Job 价格与 Service Fee 按账本净额整单退给 Requester
   * （ADR 0004 边界 1 的补充：Grab 前未成交不属于 Worker 履约情况）。
   * 退款在支付网关接入（#24）前只记账、不调网关（#11 人的决定）。
   * 已 Grab / 已取消 / 不存在 / 别人的 Job 抛错；与 Grab 并发时只有
   * 一方成功。Grab 后的取消不在 Core（#19）。
   */
  cancelJob(requesterId: string, jobId: string): Promise<Job>;
  /**
   * 该 Job 的 Requester 在 Grab 前改价（#390）：加价先向网关补付
   * （价差 + Service Fee 差额），降价退还差额（#24 前只记账）；
   * Service Fee 按快照费率对新价重算、以账本已收净额多退少补
   * （ADR 0004 第 27 行补充：Grab 前改价按新价重算）。已 Grab /
   * 已取消 / 不存在 / 别人的 Job 抛错；与 Grab 并发时只有一方成功。
   * 没有 Category 快照的旧 Job 拒绝（费率无从取，人的决定）。
   */
  changeJobPrice(
    requesterId: string,
    jobId: string,
    newPrice: Cents,
  ): Promise<Job>;
  /** 该 Assignment 的 Worker 到场 Check-in（附 Before Photo）：grabbed → checkedIn。 */
  checkIn(
    workerId: string,
    assignmentId: string,
    input: {
      beforePhoto: PhotoUpload;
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
   * GLOSSARY：Variation）：追加金额（正整数分，不超过单张 Job 价格
   * 上限）与说明，追加为 variations 里最后一条 pending。金额与说明在
   * 写库前经 validateVariationInput 校验，不合规不写入。有待批准的
   * Variation 期间不能提交完工（见 submitCompletionEvidence）；审批
   * （批准 / 拒绝）在后续票。
   */
  proposeVariation(
    workerId: string,
    assignmentId: string,
    input: { amount: Cents; note: LocalizedText },
  ): Promise<Assignment>;
  /**
   * Worker 提交 Completion Evidence：checkedIn → evidenceSubmitted。照片
   * 张数不得少于该 Job 发布时 Category 快照的 minPhotos（默认 2，#405），
   * 不足抛 EvidenceRejectedError("tooFewPhotos")，不上传照片、不推进状态。
   * 有待批准的 Variation 时拒绝（#18）：追加金额还没定，完工金额无从
   * 算起。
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
  /** 该 Job 的 Requester 验收：evidenceSubmitted → accepted。 */
  accept(requesterId: string, assignmentId: string): Promise<Assignment>;
  /**
   * 该 Job 的 Requester 打回完工（#102）：evidenceSubmitted → rejected，
   * 第二次打回 → disputed。理由必填、照片至少一张；不碰账本。
   */
  reject(
    requesterId: string,
    assignmentId: string,
    input: { reason: LocalizedText; photos: (Uint8Array | string)[] },
  ): Promise<Assignment>;
  /**
   * 该 Assignment 的 Worker 在首次打回后发起 Dispute（#103）：
   * rejected → disputed（记 disputedAt）。不碰账本、不发通知。
   */
  raiseDispute(workerId: string, assignmentId: string): Promise<Assignment>;
  getAssignment(id: string): Promise<Assignment | undefined>;
  /**
   * 该 Job 的 Assignment（#164）：assignments.job_id 唯一，最多一条，
   * 没有则 undefined。给查询门面裁剪地址用，Repository 端口上没有
   * 按 jobId 取的方法，不为此加。
   */
  getAssignmentForJob(jobId: string): Promise<Assignment | undefined>;
  getLedger(): Promise<LedgerEntry[]>;
  /**
   * 推进到当前时间：读取 Clock，按注册顺序执行到期规则，
   * 全部成功后记录上次推进时间。时钟不动时重复调用幂等，回拨时抛错。
   */
  advanceToNow(): Promise<void>;
  /**
   * Operator 触发 Payout：触发时刻之前 Acceptance 的应付（PAYABLE 余额）
   * 按 Worker 汇总转出（扣除 Recovery），之后的计入下一次。没有应付时
   * 抛 NothingToPayError：不写批次、不记账、不调网关（#375）。
   */
  runPayout(operatorId: string): Promise<Payout>;
  /** 已发生的 Payout 记录（时间、Operator、每位 Worker 的金额）。 */
  listPayouts(): Promise<Payout[]>;
}

/**
 * 条件更新的前置条件（#18）：期望状态 + 读到的快照里 rejections /
 * variations 的条数与「最后一条 Variation 是否 pending」。variations
 * 的两个条件挡住「同一快照上两次提出互相覆盖」和「读快照后才出现
 * 待批准项」的并发窗口，见 ports.ts 的 AssignmentPrecondition。
 */
function preconditionOf(
  status: AssignmentStatus,
  snapshot: Assignment,
): AssignmentPrecondition {
  return {
    status,
    rejections: snapshot.rejections.length,
    variations: snapshot.variations.length,
    variationPending: hasPendingVariation(snapshot),
  };
}

/**
 * reject 的前置检查：Assignment 必须存在、仍为 evidenceSubmitted、
 * 且属于该 Requester。reject 读到快照后要上传照片，落地前会再读一次
 * 并重查，所以抽成一个函数供两处共用。
 */
function ensureRejectable(
  assignment: Assignment | undefined,
  assignmentId: string,
  requesterId: string,
): asserts assignment is Assignment {
  if (assignment === undefined) {
    throw new Error(`assignment ${assignmentId} not found`);
  }
  if (
    assignment.status !== "evidenceSubmitted" ||
    assignment.requesterId !== requesterId
  ) {
    throw new Error(
      `assignment ${assignmentId} in status ${assignment.status} cannot be rejected by requester ${requesterId}`,
    );
  }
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
 */
async function loadCategorySnapshot(
  repo: Repository,
  categoryId: unknown,
): Promise<CategorySnapshot> {
  if (typeof categoryId !== "string" || !CATEGORY_ID.test(categoryId)) {
    throw new PublishJobRejectedError("categoryId", "categoryUnavailable");
  }
  const category = await repo.getCategory(categoryId);
  if (category === undefined || category.active === false) {
    throw new PublishJobRejectedError("categoryId", "categoryUnavailable");
  }
  return snapshotOf(category);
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

/** put 单张照片（#319）：对象形式先过 contentType 白名单再交给存储。 */
async function putPhoto(
  photos: PhotoStore,
  photo: PhotoUpload,
): Promise<string> {
  if (typeof photo === "string" || photo instanceof Uint8Array) {
    return photos.put(photo);
  }
  return photos.put(photo.data, safePhotoContentType(photo.contentType));
}

export function createMarketplace(deps: MarketplaceDeps): Marketplace {
  const { clock, repo, payments, notifier, sms, photos } = deps;
  const dueRules = deps.dueRules ?? [];

  /**
   * 「之前 / 之后 Acceptance」以这次调用读到的余额快照为界，
   * 不比较账本条目的 at：时钟不动时 Acceptance 与 Payout 的时间戳相同。
   * 在 exclusive("payout") 锁里执行：读快照、判空、转账、记账、存批次
   * 是一整段，并发的下一次读到的已是这次记完账的余额。
   */
  async function executePayout(operatorId: string): Promise<Payout> {
    const at = clock.now();
    // 每位 Worker 的应付、Recovery 扣回、实付都由 planPayout 算（与打款页
    // 确认弹窗同一个函数，#375）。Recovery 只在这里扣，不在 Guarantee /
    // Acceptance 时动 PAYABLE:（ADR 0004 边界 3），也不延后支付 Job 价格。
    const plan = planPayout(await repo.listLedgerEntries());
    if (plan.lines.length === 0) {
      // 没有应付不落批次、不记账、不调网关（#375）：判断在锁内，并发 /
      // 重复提交的后到者读到已清零的余额走这里。
      throw new NothingToPayError();
    }

    const lines: PayoutLine[] = [];
    for (const { workerId, recovered, amount } of plan.lines) {
      // 先转账后记账：网关中途失败时，已经付过的 Worker 必须已经记账
      const { reference } = await payments.payout(workerId, amount);
      if (recovered > 0) {
        await repo.appendLedgerEntry({
          at: clock.now(),
          from: `PAYABLE:${workerId}`,
          to: `RECOVERY:${workerId}`,
          amount: recovered,
          memo: "Recovery",
        });
      }
      await repo.appendLedgerEntry({
        at: clock.now(),
        from: `PAYABLE:${workerId}`,
        to: `PAIDOUT:${workerId}`,
        amount,
        memo: "Payout",
      });
      lines.push({ workerId, amount, reference, recovered });
    }
    return repo.savePayout({ at, operatorId, lines });
  }

  /**
   * 手动与自动 Acceptance 共用的完成逻辑：状态转移、SECURED→PAYABLE
   * 记账、通知 Worker。转移失败（并发下别人先验收完）返回 undefined，
   * 由调用方决定抛错（手动）还是跳过（自动，见 advanceToNow）。
   * 「状态改为 accepted + 记 Acceptance 账」由 Repository 的
   * transitionAssignmentWithEntries 在同一事务里完成：账本写入失败时
   * 状态一起回滚，重试从原状态重做，不会留下「已验收但没记账」。
   */
  async function completeAcceptance(
    current: Assignment,
    now: Date,
    notification: string,
  ): Promise<Assignment | undefined> {
    // 先读 Job 算金额（纯读，无副作用）：Job 价格发布后没有修改路径
    // （updateJob 无调用方），事务外读是安全的。
    const job = await repo.getJob(current.jobId);
    if (job === undefined) {
      throw new Error(`job ${current.jobId} not found`);
    }
    // Secured Amount 全额转入 Worker 应付，不扣 Retention（ADR 0004）；
    // 不调 payments.payout：转账由 Operator 触发 runPayout 汇总完成。
    const next = await repo.transitionAssignmentWithEntries(
      { ...current, status: "accepted", acceptedAt: now },
      preconditionOf("evidenceSubmitted", current),
      [
        {
          at: now,
          from: `SECURED:${current.jobId}`,
          to: `PAYABLE:${current.workerId}`,
          amount: workerPayableOnAcceptance(job.price, current.variations),
          jobId: current.jobId,
          memo: "Acceptance",
        },
      ],
    );
    if (next === undefined) {
      return undefined;
    }
    notifier.notify(current.workerId, notification);
    return next;
  }

  /**
   * 72 小时自动 Acceptance（#99）：advanceToNow 内置规则，在注入的
   * dueRules 之前执行。completeAcceptance 返回 undefined 说明并发下
   * 已被别人验收（手动或另一次推进），跳过而不是抛错中断整个推进。
   */
  async function autoAcceptDue(now: Date): Promise<void> {
    for (const current of await repo.listAssignments()) {
      if (!isAcceptanceDue(current, now)) {
        continue;
      }
      await completeAcceptance(
        current,
        now,
        `job ${current.jobId} automatically accepted ${ACCEPTANCE_WINDOW_MS / 3600_000}h after completion evidence was submitted`,
      );
    }
  }

  /**
   * 48 小时自动 Dispute（#103）：advanceToNow 内置规则，在 autoAcceptDue
   * 之后、注入的 dueRules 之前执行，两条内置规则互不依赖。
   * transitionAssignment 返回 undefined 说明并发下已被别人推进（Worker
   * 发起 Dispute、Rework 重交等），跳过而不是抛错中断整个推进。
   * 与 autoAcceptDue 不同：不记账（资金留在 SECURED，ADR 0004）、不通知。
   */
  async function autoDisputeDue(now: Date): Promise<void> {
    for (const current of await repo.listAssignments()) {
      if (!isReworkExpired(current, now)) {
        continue;
      }
      await repo.transitionAssignment(
        { ...current, status: "disputed", disputedAt: now },
        preconditionOf("rejected", current),
      );
    }
  }

  /**
   * Requester 侧通知的收件人（#187，ADR 0007）：个人 Requester 只发本人；
   * Organization 名下 Job 发给发布 Member（publishedBy），发布人已不是
   * 当前 Member（每次发送实时查成员关系，不缓存）或没记录发布人时，
   * 改发全部管理员——提醒和通知不因发布人离开而丢，被移除的人也不再
   * 收到 Organization 的 Job 信息。是否 Organization 只看 getOrganization，
   * 不看 publishedBy 有没有值：没记发布人的 Organization Job 也发管理员。
   */
  async function recipientsFor(
    requesterId: string,
    jobId: string,
  ): Promise<string[]> {
    const org = await repo.getOrganization(requesterId);
    if (org === undefined) {
      return [requesterId];
    }
    const job = await repo.getJob(jobId);
    if (job?.publishedBy !== undefined) {
      const publisher = await repo.getOrganizationMember(
        org.id,
        job.publishedBy,
      );
      if (publisher !== undefined) {
        return [job.publishedBy];
      }
    }
    const members = await repo.listOrganizationMembers(org.id);
    return [
      ...new Set(
        members.filter((member) => member.role === "admin").map((m) => m.userId),
      ),
    ];
  }

  /**
   * 剩 12 小时验收提醒（#104）：advanceToNow 内置规则，在 autoDisputeDue
   * 之后、注入的 dueRules 之前执行。给 72 小时窗口只剩 12 小时仍未处理
   * 的 Assignment 的 Requester 发一条短信，每次提交各发一次；收件人按
   * recipientsFor 解析（Organization 名下 Job 发 Member，#187）。
   * 先发短信后记 reminderSentAt：transitionAssignment 返回 undefined
   * 说明并发下已被别人推进（打回、重交等），跳过不抛错。先发后记意味
   * 着短信已发出而条件更新失败（存储故障）时，下次推进会重发——提醒
   * 按「至少一次」送达，可接受。
   * 提醒是尽力送达：某一条 sendSms 抛错（渠道故障、拒收、限流）只跳过
   * 这一条——不记 reminderSentAt，下次推进仍在窗口内就重试；绝不能让
   * 整次 advanceToNow 抛错，否则会卡住其他提醒、注入的 dueRules
   * （Time Window 过期退款等动钱的规则）和推进时间的保存。
   */
  async function remindDue(now: Date): Promise<void> {
    for (const current of await repo.listAssignments()) {
      const submittedAt = current.evidence?.submittedAt;
      if (submittedAt === undefined || !isReminderDue(current, now)) {
        continue;
      }
      // 隐私红线：正文只写 job id 与截止时间，不带手机号等个人数据
      const dueAt = new Date(submittedAt.getTime() + ACCEPTANCE_WINDOW_MS);
      const recipients = await recipientsFor(
        current.requesterId,
        current.jobId,
      );
      let sentAny = false;
      for (const userId of recipients) {
        const requester = await repo.getUser(userId);
        // 收件人用户或手机号不存在：跳过这个收件人，不改发（#187 决定：
        // 与个人 Requester 行为一致）、不抛错（不中断其他规则）
        if (requester === undefined || requester.phone === "") {
          continue;
        }
        try {
          await sms.sendSms(
            requester.phone,
            `job ${current.jobId}: accept or reject the completion evidence by ${dueAt.toISOString()}, or it will be accepted automatically`,
          );
        } catch (error) {
          // 日志只写 job / assignment id 与错误类型，不写手机号（隐私红线）。
          // 不打印 error.message：短信服务商的错误文本常带收件号码。
          const errorName = error instanceof Error ? error.name : typeof error;
          console.error(
            `acceptance reminder send failed for job ${current.jobId} (assignment ${current.id}): ${errorName}`,
          );
          continue;
        }
        sentAny = true;
      }
      // 至少一条送达才记 reminderSentAt（#187 决定）：一条都没发出去
      // （收件人都查不到手机号或全部失败）时不记，下次推进仍在窗口内
      // 就重试。
      if (!sentAny) {
        continue;
      }
      await repo.transitionAssignment(
        { ...current, reminderSentAt: now },
        preconditionOf("evidenceSubmitted", current),
      );
    }
  }

  return {
    async publishJob(input) {
      const price = assertCents(input.price);
      // 单张 Job 价格上限（#168 打回 1）：在扣款前拒绝——超限的金额不是
      // 这笔业务能合法承载的，跑完支付网关才在入库时失败就晚了。
      if (price > MAX_JOB_PRICE_CENTS) {
        throw new Error(
          `job price must not exceed ${MAX_JOB_PRICE_CENTS} cents (NZ$1,000,000)`,
        );
      }
      // Category（#265 起必填，#316）：保存该 Category 的参数快照，Service Fee
      // 按快照费率算，之后 Category 怎么改都不影响这张 Job。校验在扣款前，
      // 非法时不产生副作用。
      if (input.categoryId === undefined) {
        throw new PublishJobRejectedError("categoryId", "categoryRequired");
      }
      const category = await loadCategorySnapshot(repo, input.categoryId);
      const fee = serviceFeeFor(price, category.serviceFeeRate);

      const now = clock.now();
      const { start, end } = input.timeWindow;
      if (start.getTime() < now.getTime()) {
        throw new PublishJobRejectedError("start", "startInPast");
      }
      if (start.getTime() > now.getTime() + MAX_PUBLISH_LEAD_MS) {
        throw new PublishJobRejectedError("start", "startTooFar");
      }
      if (!(start.getTime() < end.getTime())) {
        throw new PublishJobRejectedError("end", "endNotAfterStart");
      }

      // 地址在扣款前校验（#163）：非法时上面这些检查一样，不产生副作用。
      const address =
        input.address === undefined
          ? undefined
          : normalizeJobAddress(input.address);

      // requiredEquipment 同样在扣款前校验（#381）：非法时不产生副作用。
      const requiredEquipment = normalizeRequiredEquipment(
        input.requiredEquipment,
      );

      await payments.charge(input.requesterId, price + fee);

      const job = await repo.saveJob({
        requesterId: input.requesterId,
        // publishedBy 只在有值时写（ADR 0007）：个人发布的 Job 没有这个键。
        ...(input.publishedBy === undefined
          ? {}
          : { publishedBy: input.publishedBy }),
        title: input.title,
        description: input.description,
        price,
        timeWindow: input.timeWindow,
        status: "open",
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
        // requiredEquipment 只在非空时写（#381）：不要求的 Job 没有这个键。
        ...(requiredEquipment === undefined
          ? {}
          : { requiredEquipment }),
      });

      await repo.appendLedgerEntry({
        at: now,
        from: `REQUESTER:${input.requesterId}`,
        to: `SECURED:${job.id}`,
        amount: price,
        jobId: job.id,
        memo: "Secured Amount",
      });
      await repo.appendLedgerEntry({
        at: now,
        from: `REQUESTER:${input.requesterId}`,
        to: "FEE",
        amount: fee,
        jobId: job.id,
        memo: "Service Fee",
      });

      return job;
    },

    getJob(id) {
      return repo.getJob(id);
    },

    getWorkerProfile(workerId) {
      return repo.getWorkerProfile(workerId);
    },

    async listOpenJobs() {
      const jobs = await repo.listJobs();
      return jobs.filter((job) => job.status === "open");
    },

    async grab(workerId, jobId) {
      const assignment = await repo.claimJob(jobId, workerId, clock.now());
      if (assignment === undefined) {
        throw new Error(`job ${jobId} is no longer open`);
      }
      // Organization 名下 Job 通知 Member 而不是 orgId（#187）
      for (const userId of await recipientsFor(assignment.requesterId, jobId)) {
        notifier.notify(userId, `worker ${workerId} grabbed job ${jobId}`);
      }
      return assignment;
    },

    async cancelJob(requesterId, jobId) {
      const job = await repo.getJob(jobId);
      if (job === undefined) {
        throw new Error(`job ${jobId} not found`);
      }
      if (job.requesterId !== requesterId || job.status !== "open") {
        throw new Error(
          `job ${jobId} in status ${job.status} cannot be cancelled by requester ${requesterId}`,
        );
      }
      // 退款金额从账本里该 Job 的净额算（app/core/job-refund.ts），
      // 不按价格重算：改价等多退少补后两者会不一致。
      const ledger = await repo.listLedgerEntries();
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

    async changeJobPrice(requesterId, jobId, newPrice) {
      const job = await repo.getJob(jobId);
      if (job === undefined) {
        throw new Error(`job ${jobId} not found`);
      }
      if (job.requesterId !== requesterId || job.status !== "open") {
        throw new Error(
          `job ${jobId} in status ${job.status} cannot be changed by requester ${requesterId}`,
        );
      }
      // 价格校验在扣款前（照 publishJob），另加拒绝 0：改价必须是正整数，
      // publishJob 自身不拒 0。assertCents 挡负数、小数与非数值输入。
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
      // 同 cancelJob：账本在事务外读，托管净额必须等于读到的 job.price
      // （挡 A→B→A 的 ABA 与账本为空的 Job），否则按并发修改拒绝。
      const { securedNet, feeNet } = assertSecuredMatchesPrice(
        job,
        await repo.listLedgerEntries(),
      );
      const feeDelta = newFee - feeNet;
      // 价差同样对账本净额算（检查通过后等于 job.price），与 feeNet 同口径
      const priceDelta = price - securedNet;
      // 降价不调网关：Service Fee 差额此时必须是退或不变，否则会记一笔
      // 没有扣款对应的 Service Fee 进账（如发布时 Fee 那笔没写进账本）。
      if (priceDelta < 0 && feeDelta > 0) {
        throw new Error(
          `job ${jobId} ledger is inconsistent with its price; cannot reprice`,
        );
      }
      const now = clock.now();
      const entries: NewLedgerEntry[] = [];
      // 差额为 0 的那笔不写（零费率 Job 改价只有 Secured Amount 一笔）
      if (priceDelta !== 0) {
        entries.push(
          priceDelta > 0
            ? {
                at: now,
                from: `REQUESTER:${requesterId}`,
                to: `SECURED:${job.id}`,
                amount: assertCents(priceDelta),
                jobId: job.id,
                memo: "Secured Amount",
              }
            : {
                at: now,
                from: `SECURED:${job.id}`,
                to: `REQUESTER:${requesterId}`,
                amount: assertCents(-priceDelta),
                jobId: job.id,
                memo: "Refund Secured Amount",
              },
        );
      }
      if (feeDelta !== 0) {
        entries.push(
          feeDelta > 0
            ? {
                at: now,
                from: `REQUESTER:${requesterId}`,
                to: "FEE",
                amount: assertCents(feeDelta),
                jobId: job.id,
                memo: "Service Fee",
              }
            : {
                at: now,
                from: "FEE",
                to: `REQUESTER:${requesterId}`,
                amount: assertCents(-feeDelta),
                jobId: job.id,
                memo: "Refund Service Fee",
              },
        );
      }
      // 加价先向网关补付（价差 + Service Fee 差额），失败时不写任何
      // 分录、价格不动；降价不调网关（退款在 #24 前只记账）。已知缺口：
      // charge 成功但下面的条件更新返回 undefined（并发被 Grab / 取消
      // 抢先）时钱已扣、未回退——网关没有 refund，接入后由 #24 处理。
      if (priceDelta > 0) {
        // 扣款额过 assertCents 并必须为正：不把 0、负数或非整数交给网关
        const chargeAmount = assertCents(priceDelta + feeDelta);
        if (chargeAmount <= 0) {
          throw new Error(
            `job ${jobId} reprice charge must be positive, got ${chargeAmount}`,
          );
        }
        await payments.charge(requesterId, chargeAmount);
      }
      // 条件更新（status + price）把改价与差额记账绑在同一个事务里：
      // 与 Grab、取消并发时只有一方成功，账本写入失败时价格一起回滚。
      const changed = await repo.transitionOpenJobWithEntries(
        { ...job, price },
        { status: "open", price: job.price },
        entries,
      );
      if (changed === undefined) {
        throw new Error(`job ${jobId} is no longer open`);
      }
      return changed;
    },

    async checkIn(workerId, assignmentId, input) {
      const current = await repo.getAssignment(assignmentId);
      if (current === undefined) {
        throw new Error(`assignment ${assignmentId} not found`);
      }
      if (current.status !== "grabbed" || current.workerId !== workerId) {
        throw new Error(
          `assignment ${assignmentId} in status ${current.status} cannot be checked in by worker ${workerId}`,
        );
      }
      // 定位在上传照片、推进状态前校验（#165）：非法时不留任何写入
      const location =
        input.location === undefined
          ? undefined
          : normalizeGeoFix(input.location, clock.now());
      // 状态与操作人校验通过后才上传照片：校验失败时不留任何写入
      const beforePhotoRef = await putPhoto(photos, input.beforePhoto);
      const next = await repo.transitionAssignment(
        {
          ...current,
          status: "checkedIn",
          checkedInAt: clock.now(),
          beforePhotoRef,
          ...(location === undefined ? {} : { checkInLocation: location }),
        },
        preconditionOf("grabbed", current),
      );
      if (next === undefined) {
        throw new Error(`assignment ${assignmentId} is no longer grabbed`);
      }
      return next;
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
      const now = clock.now();
      // 不动状态、不记账：追加一条 pending 的 Variation。审批（后续票）
      // 才会把金额补进 SECURED。条件更新带 variations 条数与 pending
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
      return next;
    },

    async submitCompletionEvidence(workerId, assignmentId, input) {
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
      // 有待批准的 Variation 时不能提交完工（#18 原 AC1）：追加金额还没
      // 定，完工金额无从算起。拒绝时不产生任何写入（不上传照片、不推进
      // 状态、不记账）。
      if (hasPendingVariation(current)) {
        throw new Error(
          `assignment ${assignmentId} has a pending variation; completion evidence cannot be submitted until it is responded to`,
        );
      }
      // 完工照片按发布时的 Category 快照检查最少张数（#405，
      // GLOSSARY「Completion Evidence」）：不足整单拒绝，不上传照片、
      // 不推进状态；旧 Job 没有 category 快照时按默认 2 张。
      const job = await repo.getJob(current.jobId);
      if (input.photos.length < (job?.category?.minPhotos ?? 2)) {
        throw new EvidenceRejectedError("tooFewPhotos");
      }
      // 定位在上传照片、推进状态前校验（#165）：非法时不留任何写入
      const location =
        input.location === undefined
          ? undefined
          : normalizeGeoFix(input.location, clock.now());
      const photoRefs: string[] = [];
      for (const photo of input.photos) {
        photoRefs.push(await putPhoto(photos, photo));
      }
      const next = await repo.transitionAssignment(
        {
          ...current,
          status: "evidenceSubmitted",
          evidence: {
            photoRefs,
            note: input.note,
            submittedAt: clock.now(),
            ...(location === undefined ? {} : { location }),
          },
        },
        preconditionOf(current.status, current),
      );
      if (next === undefined) {
        throw new Error(
          `assignment ${assignmentId} is no longer ${current.status}`,
        );
      }
      // 提交（含 Rework 重交）落地后通知 Requester（#104 验收标准①）；
      // Organization 名下 Job 发给 Member 而不是 orgId（#187）
      for (const userId of await recipientsFor(
        current.requesterId,
        current.jobId,
      )) {
        notifier.notify(
          userId,
          `worker ${workerId} submitted completion evidence for job ${current.jobId}`,
        );
      }
      return next;
    },

    async accept(requesterId, assignmentId) {
      const current = await repo.getAssignment(assignmentId);
      if (current === undefined) {
        throw new Error(`assignment ${assignmentId} not found`);
      }
      if (
        current.status !== "evidenceSubmitted" ||
        current.requesterId !== requesterId
      ) {
        throw new Error(
          `assignment ${assignmentId} in status ${current.status} cannot be accepted by requester ${requesterId}`,
        );
      }
      const next = await completeAcceptance(
        current,
        clock.now(),
        `requester ${requesterId} accepted job ${current.jobId}`,
      );
      if (next === undefined) {
        throw new Error(
          `assignment ${assignmentId} is no longer evidenceSubmitted`,
        );
      }
      return next;
    },

    async reject(requesterId, assignmentId, input) {
      const current = await repo.getAssignment(assignmentId);
      ensureRejectable(current, assignmentId, requesterId);
      // 先校验完输入（纯函数）再上传照片：被挡下时不留任何写入
      validateRejection(input);
      const photoRefs: string[] = [];
      for (const photo of input.photos) {
        photoRefs.push(await photos.put(photo));
      }
      // 上传可能耗时：期间 Assignment 可能被打回又重交（Rework 让状态能
      // 转一圈回到 evidenceSubmitted），重读最新数据计算下一状态；
      // 条件更新还比 rejections 条数，兜住重读到落库之间的剩余窗口，
      // 旧快照推不动（#102 review：ABA）。
      const latest = await repo.getAssignment(assignmentId);
      ensureRejectable(latest, assignmentId, requesterId);
      const now = clock.now();
      const next = await repo.transitionAssignment(
        nextAfterRejection(
          latest,
          {
            reason: input.reason,
            photoRefs,
            rejectedAt: now,
            // 打回时快照当时的完工照片（#321）：重交会整个覆盖 evidence，
            // 拷贝一份 ref，不和 evidence 共用数组
            evidencePhotoRefs: [...(latest.evidence?.photoRefs ?? [])],
          },
          now,
        ),
        preconditionOf("evidenceSubmitted", latest),
      );
      if (next === undefined) {
        throw new Error(
          `assignment ${assignmentId} is no longer evidenceSubmitted`,
        );
      }
      // 打回不碰账本：钱只在 Acceptance 时从 SECURED 转 PAYABLE（ADR 0004）
      return next;
    },

    async raiseDispute(workerId, assignmentId) {
      const current = await repo.getAssignment(assignmentId);
      if (current === undefined) {
        throw new Error(`assignment ${assignmentId} not found`);
      }
      if (current.status !== "rejected" || current.workerId !== workerId) {
        throw new Error(
          `assignment ${assignmentId} in status ${current.status} cannot be disputed by worker ${workerId}`,
        );
      }
      const now = clock.now();
      const next = await repo.transitionAssignment(
        { ...current, status: "disputed", disputedAt: now },
        // rejections 条数一起比：读到的快照若已被重交等推进，旧快照推不动
        preconditionOf("rejected", current),
      );
      if (next === undefined) {
        throw new Error(`assignment ${assignmentId} is no longer rejected`);
      }
      // Dispute 期间资金留在 SECURED（ADR 0004），不写账本、不发通知（#103）
      return next;
    },

    getAssignment(id) {
      return repo.getAssignment(id);
    },

    async getAssignmentForJob(jobId) {
      return (await repo.listAssignments()).find((a) => a.jobId === jobId);
    },

    getLedger() {
      return repo.listLedgerEntries();
    },

    async advanceToNow() {
      // 时钟与 SystemState 都在锁内读：后拿到锁的进程必须看到先到者
      // 保存的推进时间，才能靠「时钟不动」分支不重复执行规则；
      // 在锁外读会拿到更早的快照而误判（甚至误抛 clock moved backwards）。
      return repo.exclusive("advance", async () => {
        const now = clock.now();
        const state = await repo.getSystemState();
        if (state !== undefined) {
          if (now.getTime() < state.lastAdvancedAt.getTime()) {
            throw new Error(
              `clock moved backwards: now ${now.toISOString()} is before last advance ${state.lastAdvancedAt.toISOString()}`,
            );
          }
          // 时钟不动：上次已按同一时间跑过规则，直接返回保持幂等
          if (now.getTime() === state.lastAdvancedAt.getTime()) {
            return;
          }
        }
        // 内置规则（72 小时自动 Acceptance、48 小时自动 Dispute、剩 12
        // 小时验收提醒）在注入的 dueRules 之前执行
        await autoAcceptDue(now);
        await autoDisputeDue(now);
        await remindDue(now);
        for (const rule of dueRules) {
          await rule(now);
        }
        // 规则全部成功后才记录：中途失败时下次从旧时间重跑
        await repo.saveSystemState({ lastAdvancedAt: now });
      });
    },

    runPayout(operatorId) {
      if (operatorId === "") {
        return Promise.reject(new Error("operator id must not be empty"));
      }
      // 互斥由 Repository 的 exclusive 提供（fake 是进程内 promise 链，
      // PostgreSQL 是 advisory lock）：并发 / 跨进程的下一次等这一次
      // 记账完成后才读余额快照，读到 0 就抛 NothingToPayError、不落批次。
      return repo.exclusive("payout", () => executePayout(operatorId));
    },

    listPayouts() {
      return repo.listPayouts();
    },
  };
}
