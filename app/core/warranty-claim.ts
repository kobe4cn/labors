// Warranty Claim 的领域核心（#355，口径见 #21 / #330 的决定评论）：
// 质保期内 Requester 对自己 Job 的 accepted Assignment 提出返修请求
//（GLOSSARY：Warranty Claim），由原 Worker 优先免费返修——不涉资金、
// 不扣 Retention（ADR 0004）。本票只做核心流程、存储端口与超时规则；
// 命令接入（commandsFor）与生产组装在 #356。Operator 处理 refused /
// timedOut：Guarantee 退款 + Recovery 记账在 #331（GUARANTEE →
// REQUESTER:<id> 与 RECOVERY:<workerId> → GUARANTEE 两条账）；Guarantee
// 赔付由退款派发原路退回发单方原支付方式（平台余额出资，#3037 起），
// Recovery 不变，其余处理在 #332。照 ChatStore 先例（#27）：独立端口
// 加独立模块，不改 marketplace.ts 和 ports.ts。命名用 repair 不用
// rework（GLOSSARY：「返修」专指 Warranty Claim，Rework 是打回或裁决
// 后的重做）。
import { localDayKey } from "../i18n/datetime";
import { parseNzdToCents } from "../i18n/money";
import { nzLocalToUtc } from "../i18n/nz-time";
// 与 dispute.ts 相互导入（那边用本模块的 MAX_CLAIM_DESCRIPTION_LENGTH）：
// ESM 循环里两边都只在函数体内引用对方的绑定，不在模块顶层（extends、
// 顶层 instanceof）用，运行时没问题（#1337 拆 4c-1 的四眼错误复用它）。
import { DisputeSelfConfirmationError } from "./dispute";
// submitRepair 的说明校验与质保期 Dispute 同一规则（#2802）；dispute.ts
// 也反过来用本模块的 MAX_CLAIM_DESCRIPTION_LENGTH，见上面的循环说明。
import { validateDisputeStatement } from "./dispute";
import type { LedgerEntry, NewLedgerEntry } from "./ledger";
import { isPlausibleId } from "./ids";
import { assertCents, type Cents } from "./money";
import { isNzPublicHoliday } from "./nz-public-holidays";
import { putPhoto, type PhotoUpload } from "./marketplace/context";
import { recipientsFor } from "./marketplace/shared";
import { isPhotoUpload } from "./photo-limits";
import { workerPayableOnAcceptance } from "./payable";
import type {
  Clock,
  LocalizedText,
  Notifier,
  NotificationEvent,
  PhotoStore,
  Repository,
} from "./ports";
import { addDays, isWithinWarranty } from "./warranty";

/** Claim 提出后满多少个工作日未提交返修即超时（#330 决定 A：NZ 周一到周五；#336 再扣除全国性公共假日）。 */
export const WARRANTY_CLAIM_WORKING_DAYS = 5;

/** 说明长度上限（UTF-16 码元数）；与打回理由一致（acceptance.ts）。 */
export const MAX_CLAIM_DESCRIPTION_LENGTH = 500;

/**
 * 返修照片的张数上限（#2802）：与质保期 Dispute 说明照片一致
 *（MAX_DISPUTE_PHOTOS）。下限 1 张是本票的决定——没有照片 Requester
 * 无从确认返修（UAT G4 的影响描述，同完工凭证的思路）。
 */
export const MAX_REPAIR_PHOTOS = 5;

/**
 * 校验 submitRepair 的照片输入（#2802，外部输入）：必须是非空数组，
 * 1–MAX_REPAIR_PHOTOS 张，元素逐张过 isPhotoUpload。失败抛普通 Error
 *（写法同 dispute.ts 的 parseDisputePhotos）；调用方在抛错前不得产生
 * 任何副作用（不上传照片、不推进状态）。返回原数组，上传由调用方做。
 */
function validateRepairPhotos(photos: unknown): PhotoUpload[] {
  if (!Array.isArray(photos)) {
    throw new Error("repair photos must be an array");
  }
  if (photos.length < 1 || photos.length > MAX_REPAIR_PHOTOS) {
    throw new Error(
      `repair photos must contain 1 to ${MAX_REPAIR_PHOTOS} photos`,
    );
  }
  if (!photos.every(isPhotoUpload)) {
    throw new Error("repair photos must contain only photo payloads");
  }
  return photos;
}

export type WarrantyClaimStatus =
  | "open"
  | "accepted"
  | "repairSubmitted"
  | "closed"
  | "refused"
  | "timedOut"
  | "guaranteed"
  | "recoveryEscalated"
  | "reassigned";

/**
 * Claim 的全部九种状态（#2950）：运营后台「全部」视图一次列出所有状态
 * 的 Claim，只读浏览入口（默认队列的含义不变）。satisfies 只挡多写、
 * 不挡漏写，下面的类型断言逼着列全：WarrantyClaimStatus 加了新状态而
 * 这里没跟，编译就失败。
 */
export const ALL_WARRANTY_CLAIM_STATUSES = [
  "open",
  "accepted",
  "repairSubmitted",
  "closed",
  "refused",
  "timedOut",
  "guaranteed",
  "recoveryEscalated",
  "reassigned",
] as const satisfies readonly WarrantyClaimStatus[];

type UnlistedClaimStatus = Exclude<
  WarrantyClaimStatus,
  (typeof ALL_WARRANTY_CLAIM_STATUSES)[number]
>;
const allClaimStatusesListed: [UnlistedClaimStatus] extends [never]
  ? true
  : never = true;
void allClaimStatusesListed;

/** 未结束（Worker 仍可能完成返修）的状态：同一 Assignment 至多一张。 */
export const OPEN_WARRANTY_CLAIM_STATUSES: readonly WarrantyClaimStatus[] = [
  "open",
  "accepted",
  "repairSubmitted",
];

/**
 * 挡住再发起的状态（#1685，已拍板见 #1483 / #1622）：同一 Assignment 有
 * Claim 处于其中任一状态时，不能再 raise 新 Claim、也不能对别的 Claim
 * assignRepair（reassigned 本身在集合里，两张并存的「另派期间再发起」
 * 一并挡掉）。比 OPEN_WARRANTY_CLAIM_STATUSES 多 reassigned：另派取消
 * （releaseRepair，Claim 回 refused）或确认完成（closed）之后就放行。
 * 旧清单不动——原 Worker 待处理徽章、findOpenByAssignment、confirm 的
 * reassigned 分支都依赖 reassigned 不在旧清单里。
 */
export const RAISE_BLOCKING_CLAIM_STATUSES: readonly WarrantyClaimStatus[] = [
  "open",
  "accepted",
  "repairSubmitted",
  "reassigned",
];

/**
 * 运营后台 Claim 队列里的状态（#1544）：等运营处理的 refused /
 * timedOut、已另派返修的 reassigned，以及 Recovery 追偿升级、不能放着
 * 不管还要继续处理的 recoveryEscalated（WAR-035，#3328：默认视图不含
 * escalated 时容易被漏处理）。页面为这四种状态备了文案。
 */
export const OPERATOR_QUEUE_CLAIM_STATUSES = [
  "refused",
  "timedOut",
  "reassigned",
  "recoveryEscalated",
] as const satisfies readonly WarrantyClaimStatus[];
export type OperatorQueueClaimStatus =
  (typeof OPERATOR_QUEUE_CLAIM_STATUSES)[number];

export interface WarrantyClaim {
  id: string;
  assignmentId: string;
  jobId: string;
  requesterId: string;
  /** 原 Worker（提出时从 Assignment 复制，返修只找本人）。 */
  workerId: string;
  /** 用户内容：保存原文和原文语言（LocalizedText）。 */
  description: LocalizedText;
  status: WarrantyClaimStatus;
  raisedAt: Date;
  /** Worker 接受（accepted）或拒绝（refused）的时刻。 */
  respondedAt?: Date;
  repairSubmittedAt?: Date;
  /**
   * Worker 提交返修时附的说明（#2802）：原文和原文语言，选填——带
   * input 提交但没写说明时没有；读回端不要假设它存在。
   */
  repairNote?: LocalizedText;
  /**
   * Worker 返修照片 refs（#2802）：与完工凭证共用同一个照片存储，
   * 按上传顺序存；/photos/:ref 用 findClaimByRepairPhotoRef 授权。
   * 旧数据（input 必填之前提交的）就是空数组。
   */
  repairPhotoRefs: string[];
  /**
   * Claim 结束的时刻：Requester 确认关闭（closed）或超时（timedOut）。
   * refused 的结束时刻就是 respondedAt，不重复记。
   */
  closedAt?: Date;
  /**
   * 超时规则把 Claim 标成 timedOut 的时刻（#3319）：只由超时规则写入、
   * 之后不再被覆盖——closedAt 在超时后的确认 / 赔付里会被改写成确认
   * 时刻，事后读表推不出原来的超时时刻（#335），事件记录两行都要显示
   * 就得在写入那一刻落。旧数据（列加入前超时的）没有该键。
   */
  timedOutAt?: Date;
  /**
   * Recovery 已结清的时刻（#1023）：该 Worker 的 RECOVERY 余额 ≥ 0 时由
   * 滞留规则写上，之后不再进入扫描范围；未结清为空。
   */
  recoverySettledAt?: Date;
  /**
   * 直接走 guarantee 赔付时执行操作的 Operator id（R5-19）：分录 memo
   * 不再带运营 id 后，操作人单独落在这里。经财务确认的质保期 Dispute
   * 路径不写它（操作人在 Dispute 的 confirmedBy）；列加入前赔付的存量
   * 为空。
   */
  guaranteedBy?: string;
}

/** 待持久化的 Claim，id 由存储分配；repairPhotoRefs 缺省按 [] 存（旧数据不回填）。 */
export type NewWarrantyClaim = Omit<WarrantyClaim, "id" | "repairPhotoRefs"> & {
  repairPhotoRefs?: string[];
};

/**
 * 返修单状态（#458）：指派（assigned）→ 提交（submitted）→ 完成
 * （completed）；assigned 的另两个出口（#758，#460 决定 Q1 = A）：满
 * 5 个工作日未提交超时（timedOut）或被财务 Operator 取消（cancelled），
 * 两种都释放返修费额度、Claim 退回指派前状态。
 */
export type WarrantyRepairStatus =
  | "assigned"
  | "submitted"
  | "completed"
  | "timedOut"
  | "cancelled";

/**
 * 返修单（#458，#332 决定 4A）：财务 Operator 对 refused / timedOut 的
 * Claim 另派一名 Worker 返修的记录。jobId 存 claim.jobId（额度按 Job
 * 汇总）；fee 指派时只占用 Guarantee 累计额度、不记账，Requester 确认
 * 后才入账（4b：指派 → 新 Worker 提交 → Requester 确认，#459）。
 */
export interface WarrantyRepair {
  id: string;
  claimId: string;
  jobId: string;
  /** 被指派的另一名 Worker（不是 Claim 存的原 Worker）。 */
  workerId: string;
  fee: Cents;
  status: WarrantyRepairStatus;
  assignedBy: string;
  assignedAt: Date;
  submittedAt?: Date;
  completedAt?: Date;
  /** 超时 / 取消（#758）的时刻；进行中与 completed 的返修单没有。 */
  endedAt?: Date;
  /**
   * 取消返修单的财务 Operator id（#884）；超时结束的返修单没有这一键
   *（不是 null / undefined 的键），进行中同样没有。
   */
  cancelledBy?: string;
  /**
   * 另派返修产生的 Recovery 满 90 天未扣回的升级时刻（#759，#460
   * 决定 Q2 = A）：升级标记记在返修单上、交 Operator 核销或催收
   *（#162），Claim 仍是 closed、不新增状态流转；未升级为空。
   */
  recoveryEscalatedAt?: Date;
  /**
   * Recovery 已结清的时刻（#1023）：该 Worker 的 RECOVERY 余额 ≥ 0 时由
   * 滞留规则写上，之后不再进入扫描范围；未结清为空。
   */
  recoverySettledAt?: Date;
}

/** 待持久化的返修单，id 由存储分配。 */
export type NewWarrantyRepair = Omit<WarrantyRepair, "id">;

/**
 * 条件更新要写入的字段：状态加本次流转的时间戳，其余列不可变。
 * 状态流单向不回环（open → accepted → repairSubmitted → closed；
 * open → refused；open / accepted → timedOut；refused / timedOut →
 * guaranteed（#331，Operator 赔付，不改时间戳）；refused / timedOut →
 * reassigned（#458，财务 Operator 另派 Worker 返修，不改时间戳）；
 * reassigned → refused / timedOut（#758，另派的返修单超时或被财务取消，
 * Claim 退回指派前状态，按 closedAt 推导退回哪个、不改任何时间戳）；
 * guaranteed → recoveryEscalated（#333，Recovery 满 90 天未扣回交
 * Operator 处理，不改时间戳，核销 / 催收在 #162）），前置条件只比状态值
 * 就足以防并发覆盖，不需要像 Assignment 那样再比辅助计数（#102）。
 */
export interface WarrantyClaimUpdate {
  status: WarrantyClaimStatus;
  respondedAt?: Date;
  repairSubmittedAt?: Date;
  closedAt?: Date;
  /** 超时规则写（#3319）；确认 / 赔付等其余流转不带（写了也不清已有值）。 */
  timedOutAt?: Date;
  /**
   * Worker 提交返修凭证（#2802）写入的两列：只在 submitRepair 里
   * 提供，其余流转不带（写了也不会清掉已有值）。
   */
  repairNote?: LocalizedText;
  repairPhotoRefs?: string[];
  /**
   * Guarantee 赔付写入的执行 Operator id（R5-19）：只在 guarantee 里
   * 提供——财务确认 Dispute 结案的同形流转不写，操作人留在 Dispute 的
   * confirmedBy（不回填 Claim）。
   */
  guaranteedBy?: string;
}

/**
 * 产生 Recovery 那一刻随原子写入落库的事件内容（#1046）：cause 与
 * source 由命令层在写入前从 Claim 推出——赔付 / 确认之后状态已变
 *（guaranteed / closed），closedAt 会被覆盖，事后读表分不清原来是拒绝
 * 还是超时（#335 decided）；workerId 由 store 取 Claim 自己的，调用方
 * 不传。
 */
export interface NewWarrantyRecoveryEvent {
  cause: "refused" | "timedOut";
  source: "guarantee" | "reassignedRepair";
  at: Date;
}

/** Recovery 事件读回的形状（GLOSSARY「Recovery」）：Reliability 扣分（#19）按 workerId 查。 */
export interface WarrantyRecoveryEvent extends NewWarrantyRecoveryEvent {
  claimId: string;
  workerId: string;
}

/** 质保期 Dispute 的裁决（#432 决定 3A）：退款或驳回，两种都由 Operator 提交、财务确认后才结案（#1337）。 */
export type WarrantyDisputeVerdictKind = "refund" | "reject";

/**
 * 一条质保期 Dispute（#1334，GLOSSARY「Dispute」）：Requester 对质保期内
 * refused / timedOut 的 Warranty Claim 发起的争议，按 Claim 记录（同一个
 * Assignment 可以有多张 Claim，所以键一律是 claimId 不是 assignmentId）。
 * 每个 Claim 至多一条（#432 决定 2A）；发起不改 Claim、Assignment 的状态，
 * 也不动账本。
 */
export interface WarrantyDispute {
  id: string;
  claimId: string;
  assignmentId: string;
  jobId: string;
  /** 发起人：个人单是 Requester 的用户 id，组织单是 orgId（ADR 0007）。 */
  raisedBy: string;
  raisedAt: Date;
  /** Requester 的说明（原文 + 原文语言）。 */
  statement: LocalizedText;
  /** 说明所附照片的 refs（0–5 张，refs 由 photos.put 分配）。 */
  photoRefs: string[];
  /** 已提交的裁决（#1337）；未提交时 undefined。 */
  verdictKind?: WarrantyDisputeVerdictKind;
  /** 裁决退款的金额（分）；只有 verdictKind === "refund" 时有值。 */
  amountCents?: Cents;
  submittedBy?: string;
  submittedAt?: Date;
  /** 财务确认（#1337，确认即结案）；未确认时 undefined。 */
  confirmedBy?: string;
  /** 结案时刻 = 财务确认时刻；未结案时 undefined。 */
  resolvedAt?: Date;
}

/** 待持久化的质保期 Dispute，id 由存储分配。 */
export type NewWarrantyDispute = Omit<WarrantyDispute, "id">;

/**
 * 被驳回的质保期 Dispute 裁决留痕（#3242，GLOSSARY「Dispute」）：财务
 * 驳回（#3122 1/3）清掉裁决四列的那一刻，被驳回的那次提交（种类、金额、
 * 提交人、提交时刻）连同驳回人、驳回时刻原样留一份——只存不显示（#433
 * 同款决定），port 上没有读，是那次提交唯一的留痕去处。一个 Dispute 可
 * 以反复「驳回 → 重新提交 → 再驳回」，没有主键。
 */
export interface WarrantyDisputeVerdictRejection {
  disputeId: string;
  claimId: string;
  /** 被驳回的那次提交：裁决种类与金额原样照抄。 */
  verdictKind: WarrantyDisputeVerdictKind;
  /** 只有 verdictKind === "refund" 时有值。 */
  amountCents?: Cents;
  submittedBy: string;
  submittedAt: Date;
  /** 驳回的另一位财务权限 Operator 与驳回时刻。 */
  rejectedBy: string;
  rejectedAt: Date;
}

/**
 * confirmDispute 的退款确认参数（4c-2a）：与 transitionWithEntries 的
 * 流转 + 记账同形（expected / update / entries / cap / recoveryEvent），
 * 随 Dispute 的结案在同一次原子写入里完成。
 */
export interface ConfirmDisputeRefund {
  claimId: string;
  expected: readonly WarrantyClaimStatus[];
  update: WarrantyClaimUpdate;
  entries: NewLedgerEntry[];
  cap: GuaranteeCap;
  recoveryEvent: NewWarrantyRecoveryEvent;
}

/**
 * refund 参数与这张 Dispute 的绑定检查（4d-2）：refund.claimId 是这张
 * Dispute 的 Claim、entries 非空、GUARANTEE → REQUESTER:* 分录的赔付
 * 合计等于裁决金额（amountCents 为空 = 裁决没记金额，同样不绑），
 * 三者缺一不可。存储层确认退款前先核对这一条，防止绕过门面用退款
 * 裁决 X 去流转 Claim Y、或传空 entries 做到无账结案。不复用
 * guaranteePaidForJob：它把 GUARANTEE → PAYABLE:*（平台出资返修）也
 * 算进已赔合计——算占用额度时口径对，逐分对上裁决金额时不对。
 */
export function refundBindsDispute(
  dispute: Pick<WarrantyDispute, "claimId" | "amountCents">,
  refund: ConfirmDisputeRefund,
): boolean {
  if (refund.claimId !== dispute.claimId) return false;
  if (refund.entries.length === 0) return false;
  if (dispute.amountCents === undefined) return false;
  let payout: Cents = 0;
  for (const entry of refund.entries) {
    if (entry.from === "GUARANTEE" && entry.to.startsWith("REQUESTER:")) {
      payout += entry.amount;
    }
  }
  return payout === dispute.amountCents;
}

/** listOpenDisputesPage 每页条数上限（页大小来自路由常量，必须有上限）。 */
export const MAX_WARRANTY_DISPUTES_PAGE_LIMIT = 200;

/** listOpenDisputesPage 的返回：本页行与全部未结案数。 */
export interface OpenWarrantyDisputePage {
  disputes: WarrantyDispute[];
  /** 全部未结案 Dispute 数（不是本页行数）：分页控件用它算总页数。 */
  total: number;
}

/**
 * 校验 listOpenDisputesPage 的分页参数（写法照 dispute.ts 的
 * assertPendingAcceptanceDisputePageQuery）：limit 必须是 0 到
 * MAX_WARRANTY_DISPUTES_PAGE_LIMIT 的整数（0 只取 total 不取行），offset
 * 必须是不小于 0 的整数，否则抛 RangeError。两个实现开头都调用它，非法
 * 参数在碰存储之前就被挡下。
 */
export function assertOpenWarrantyDisputePageQuery(opts: {
  limit: number;
  offset: number;
}): void {
  if (
    !Number.isInteger(opts.limit) ||
    opts.limit < 0 ||
    opts.limit > MAX_WARRANTY_DISPUTES_PAGE_LIMIT
  ) {
    throw new RangeError(
      `listOpenDisputesPage 的 limit 必须是 0 到 ${MAX_WARRANTY_DISPUTES_PAGE_LIMIT} 的整数`,
    );
  }
  if (!Number.isInteger(opts.offset) || opts.offset < 0) {
    throw new RangeError(
      "listOpenDisputesPage 的 offset 必须是不小于 0 的整数",
    );
  }
}

/** Warranty Claim 存储端口：内存 fake 给测试，PostgreSQL 适配器在 app/db/。 */
export interface WarrantyClaimStore {
  /**
   * 新建 Claim。同一 Assignment 已有挡住发起的 Claim（open / accepted /
   * repairSubmitted / reassigned，#1685）时抛
   * WarrantyClaimAlreadyOpenError——PostgreSQL 侧由 partial unique index
   * 保证，是并发下的最终防线。
   */
  insert(claim: NewWarrantyClaim): Promise<WarrantyClaim>;
  get(id: string): Promise<WarrantyClaim | undefined>;
  /**
   * 条件更新：只有该 id 的 Claim 当前 status 在 expected 里才写入
   * update 并返回新值；已被并发推进或 id 不存在时返回 undefined。
   */
  transition(
    id: string,
    expected: readonly WarrantyClaimStatus[],
    update: WarrantyClaimUpdate,
  ): Promise<WarrantyClaim | undefined>;
  /**
   * 条件更新 + 追加账本条目是一个原子操作（#331）：只有该 id 的 Claim
   * 当前 status 在 expected 里才写入 update 并逐条插入 entries、返回
   * 新值；前置不满足或 id 不存在时返回 undefined，什么都不写。Guarantee
   * 退款的状态流转与两条账必须在同一次写入里完成（安全与部署约定），
   * PostgreSQL 侧由同一个数据库事务保证。
   *
   * cap（#421）是同一 Job 的 Guarantee 累计赔付上限：传入时在同一次
   * 原子写入里检查「该 Job 已赔合计（guaranteePaidForJob）+ 本次
   * entries 里的赔付 ≤ limit」，超过抛 GuaranteeAmountError，状态和
   * 账本都不动。读账本与判断必须在这同一次写入里（ADR 0005），不能在
   * core 里先读再传——并发下两个调用都会读到旧的合计。#458 起已赔合计
   * 还要加上同 Job 进行中返修单占用的返修费（activeRepairFeesForJob）。
   */
  transitionWithEntries(
    id: string,
    expected: readonly WarrantyClaimStatus[],
    update: WarrantyClaimUpdate,
    entries: readonly NewLedgerEntry[],
    cap?: GuaranteeCap,
    recoveryEvent?: NewWarrantyRecoveryEvent,
  ): Promise<WarrantyClaim | undefined>;
  /**
   * 条件流转 Claim + 落一张返修单是一个原子操作（#458）：只有该 id 的
   * Claim 当前 status 在 expected 里才写入 update 并插入 repair、返回
   * 新值；前置不满足或 id 不存在时返回 undefined，什么都不写。指派
   * 不记账（#332 决定 4A），但 cap 要在同一次原子写入里检查：「该 Job
   * 已赔 / 已出资合计（guaranteePaidForJob）+ 进行中返修单占用
   * （activeRepairFeesForJob）+ 本次返修费 ≤ limit」，超过抛
   * GuaranteeAmountError，状态和返修单都不动——与 guarantee 的累计
   * 上限互相占用，读写都在这一次写入里（ADR 0005）。
   */
  assignRepair(
    claimId: string,
    expected: readonly WarrantyClaimStatus[],
    update: WarrantyClaimUpdate,
    repair: NewWarrantyRepair,
    cap: GuaranteeCap,
  ): Promise<WarrantyClaim | undefined>;
  /**
   * 该 Claim 最新的一张返修单（#758 起按指派顺序取最后一张：超时 / 取消
   * 释放额度后可以再派，submitAssignedRepair 与 confirm 必须读到新单，
   * 不能读到已超时的旧单）；没有时 undefined。
   */
  getRepairByClaim(claimId: string): Promise<WarrantyRepair | undefined>;
  /**
   * 这些 Claim 的全部返修单（#3668），含已取消 / 被替换的旧单，按
   * assignedAt 升序（同刻按写入顺序）；不属于这些 Claim 的不返回。
   * claimIds 为空数组时不查库直接返回 []；混入非法 id 时忽略该 id，
   * 不抛错。timeline 用：一张 Claim 可以先另派、取消、再另派。
   */
  listRepairsByClaims(claimIds: readonly string[]): Promise<WarrantyRepair[]>;
  /**
   * 条件流转返修单（#459）：只有该 id 的返修单当前 status 是 assigned
   * 才写入 `submitted` 与 submittedAt、返回新值；已被并发推进或 id 不
   * 存在时返回 undefined，什么都不写。
   */
  submitRepair(repairId: string, at: Date): Promise<WarrantyRepair | undefined>;
  /**
   * 条件关闭 Claim + 完成返修单 + 追加账本条目是一个原子操作（#459）：
   * 只有该 id 的 Claim 当前 status 是 reassigned、且其返修单当前是
   * submitted 才写入——Claim 应用 claimUpdate（reassigned → closed）、
   * 返修单变 completed 并写 completedAt（取 claimUpdate.closedAt，同一
   * 确认时刻）——并逐条插入 entries、返回 Claim 新值；任一前置不满足
   * 或 id 不存在时返回 undefined，什么都不写。返修费两条账（平台出资
   * PAYABLE + 原 Worker Recovery）与状态流转必须在同一次写入里完成
   * （安全与部署约定；#332 决定 3A）。不做 cap 检查：额度在指派时已
   * 占住（activeRepairFeesForJob），这里再查会把返修费算两次而误拒。
   */
  completeRepair(
    claimId: string,
    claimUpdate: WarrantyClaimUpdate & { closedAt: Date },
    entries: readonly NewLedgerEntry[],
    recoveryEvent?: NewWarrantyRecoveryEvent,
  ): Promise<WarrantyClaim | undefined>;
  /**
   * 释放进行中的返修单（#758，#460 决定 Q1 = A）：一次原子写入——返修单
   * `assigned → to`（写 endedAt），Claim `reassigned → 退回指派前的状态`
   *（closedAt 有值说明指派前是 timedOut、退回 timedOut；为空退回
   * refused），其余字段（含 closedAt）一律不动。任一前置不满足（返修单
   * 不在 assigned、Claim 不在 reassigned、id 不存在）返回 undefined，
   * 什么都不写。不记账：返修费只在占用里消失（不进
   * ACTIVE_WARRANTY_REPAIR_STATUSES），不产生退款或追偿。
   *
   * 第 4 个参数是取消人 id（#884），只在 `to === "cancelled"` 时写入
   * `cancelledBy`；超时路径（timedOut）不传，传了也忽略——超时是规则
   * 推进、没有人操作。
   */
  releaseRepair(
    repairId: string,
    to: "timedOut" | "cancelled",
    at: Date,
    cancelledBy?: string,
  ): Promise<WarrantyRepair | undefined>;
  /** 按状态列出返修单，按指派顺序返回（超时规则用）。 */
  listRepairsByStatuses(
    statuses: readonly WarrantyRepairStatus[],
  ): Promise<WarrantyRepair[]>;
  /**
   * 列出可升级的返修单（#759）：completed 且 recoveryEscalatedAt 为空，
   * 按 #1023 起已结清（recoverySettledAt 有值）的也不列，按指派顺序
   * 返回。originalWorkerId 取 **Claim 的 workerId**（返修单自己的
   * workerId 是被指派的新 Worker，欠款记在原 Worker 头上）；Claim 已
   * 不存在（理论上不该出现）的返修单不返回。
   */
  listEscalatableRepairs(): Promise<
    Array<{ repair: WarrantyRepair; originalWorkerId: string }>
  >;
  /**
   * 条件升级（#759）：只有该 id 的返修单当前是 completed 且
   * recoveryEscalatedAt 为空才写上升级时刻、返回新值；已升级、未完成
   * 或 id 不存在时返回 undefined，什么都不写。
   */
  markRepairRecoveryEscalated(
    repairId: string,
    at: Date,
  ): Promise<WarrantyRepair | undefined>;
  /**
   * 列出滞留规则要扫描的 Claim（#1023）：status 是 guaranteed 且
   * recoverySettledAt 为空，按插入顺序返回。已结清的不再返回，避免每
   * 次 advance 全量扫描只增不减。
   */
  listEscalatableClaims(): Promise<WarrantyClaim[]>;
  /**
   * 条件结清（#1023）：只有该 id 的 Claim 当前是 guaranteed 且
   * recoverySettledAt 为空才写上结清时刻、返回新值；已结清、已离开
   * guaranteed（含已升级）或 id 不存在时返回 undefined，什么都不写。
   */
  markClaimRecoverySettled(
    claimId: string,
    at: Date,
  ): Promise<WarrantyClaim | undefined>;
  /**
   * 条件结清（#1023）：只有该 id 的返修单 recoverySettledAt 为空才写上
   * 结清时刻、返回新值；已结清或 id 不存在时返回 undefined，什么都不
   * 写。completed 是终态（不会离开），不需要再比状态。
   */
  markRepairRecoverySettled(
    repairId: string,
    at: Date,
  ): Promise<WarrantyRepair | undefined>;
  /**
   * 该 Worker（Claim 的原 Worker）的 Recovery 事件，按写入顺序返回
   *（#1046）：Reliability 扣分按 Worker 汇总，事件只在产生那一刻落
   * （guarantee / completeRepair 的同一次原子写入），这里只读。
   */
  recoveryEventsForWorker(workerId: string): Promise<WarrantyRecoveryEvent[]>;
  /**
   * 按 Worker id 列表一次取回各自的全部 Recovery 事件（#3862，#3789
   * 拆 3：奖金候选页的 getReliabilities 整批一次读，不再逐人查）。形状
   * 不合法的 id（isPlausibleId 不过）先滤掉、重复的 id 去重，滤完为空
   * 不碰存储直接返回空 Map。没有事件的人不出现在 Map 里（不是映射成
   * 空数组）；出现的人的事件按写入顺序，与逐个 recoveryEventsForWorker
   * 完全一致。
   */
  recoveryEventsForWorkers(
    workerIds: readonly string[],
  ): Promise<Map<string, WarrantyRecoveryEvent[]>>;
  /** 该 Assignment 下未结的 Claim；没有时 undefined。 */
  findOpenByAssignment(assignmentId: string): Promise<WarrantyClaim | undefined>;
  /**
   * 该 Assignment 的全部 Claim，含已结束的（#1568，Worker 的 Assignment
   * 详情页用），按写入顺序一次查回。id 形状不对或没有 Claim 时返回空数组。
   */
  listByAssignment(assignmentId: string): Promise<WarrantyClaim[]>;
  /**
   * 该 Worker（Claim 的原 Worker）的全部 Claim，含已结束的（#1568，
   * Worker 列表的质保徽章用），按写入顺序一次查回。id 形状不对或没有
   * Claim 时返回空数组。
   */
  listByWorker(workerId: string): Promise<WarrantyClaim[]>;
  /**
   * 指派给该 Worker 的返修单（返修单的 workerId，即被另派的新 Worker，
   * 不是 Claim 的原 Worker），每条带上它的 Claim（#1594，Worker 列表的
   * 返修分组用）。返回这个 Worker 全部状态的返修单，由调用方筛；按 seq
   * 倒序（最新派的在前）。一次查回，Claim 已不存在的返修单不返回。
   * id 形状不对或没有返修单时返回空数组。
   */
  listRepairsByWorker(
    workerId: string,
  ): Promise<Array<{ repair: WarrantyRepair; claim: WarrantyClaim }>>;
  /** 按状态列出 Claim，按插入顺序返回。 */
  listByStatuses(
    statuses: readonly WarrantyClaimStatus[],
  ): Promise<WarrantyClaim[]>;
  /**
   * 新建质保期 Dispute（#1334）。同一 Claim 已有 Dispute 时抛
   * WarrantyDisputeAlreadyExistsError——PostgreSQL 侧由 claim_id 的唯一
   * 约束兜底（#432 决定 2A），是并发下的最终防线。
   */
  insertDispute(dispute: NewWarrantyDispute): Promise<WarrantyDispute>;
  /** 该 Claim 的质保期 Dispute；没有时 undefined。 */
  getDisputeByClaim(claimId: string): Promise<WarrantyDispute | undefined>;
  /**
   * 该 Assignment 下有质保期 Dispute 的 Claim 及其 Dispute，一次查回、按
   * Dispute 的插入顺序返回；同一 Assignment 的多张 Claim 各自的 Dispute
   * 都在这里（供 Operator 详情页展示，#1335）。assignRepair 的门禁按
   * Claim 走 getDisputeByClaim（#432 决定 4：只拦被指派那张）。id 形状
   * 不对或没有 Dispute 时返回空数组。
   */
  listDisputesByAssignment(
    assignmentId: string,
  ): Promise<Array<{ dispute: WarrantyDispute; claim: WarrantyClaim }>>;
  /**
   * 按 photoRefs 里的一个 ref 查质保期 Dispute（照 DisputeStore 的
   * findByPhotoRef：/photos/:ref 的授权分支）：完整相等才算命中（不是
   * 子串匹配），命中返回副本，没有（含 ref 是别的 ref 的前缀）返回
   * undefined。
   */
  findDisputeByPhotoRef(ref: string): Promise<WarrantyDispute | undefined>;
  /**
   * 按返修照片 refs 里的一个 ref 查 Claim（#2802，/photos/:ref 的授权
   * 分支）：完整相等才算命中（不是子串匹配），命中返回副本，没有
   *（含 ref 是别的 ref 的前缀）返回 undefined。
   */
  findClaimByRepairPhotoRef(ref: string): Promise<WarrantyClaim | undefined>;
  /** 未结案的质保期 Dispute（resolvedAt 为空），按插入顺序返回。 */
  listOpenDisputes(): Promise<WarrantyDispute[]>;
  /**
   * 按未结案口径分页取质保期 Dispute（#3627）：口径与 listOpenDisputes
   * 一致（resolvedAt 为空），按 seq（写入顺序）升序，只在数据库里切页
   * ——查库次数固定（PG 至多两条：count + 本页），不随 Claim / Dispute
   * 总数增长。limit = 0 只返回 total 不取行；非法参数先过
   * assertOpenWarrantyDisputePageQuery，不碰存储。运营 Dispute 列表把
   * 它和 Acceptance 段拼成分页列表（Acceptance 在前、质保在后）。
   */
  listOpenDisputesPage(params: {
    limit: number;
    offset: number;
  }): Promise<OpenWarrantyDisputePage>;
  /**
   * 条件写入质保期 Dispute 的裁决（#1337）：只在未提交且未结案
   *（submitted_at / resolved_at 都为空）时写入 verdictKind /
   * amountCents / submittedBy / submittedAt 并返回更新后的 Dispute；
   * Dispute 不存在、已提交或已结案都不写、返回 undefined（调用方转成
   * 业务错误）。金额合法性（格式、>0、单次上限）由调用方在写库前校验；
   * 带 cap 且裁决是 refund 时，同一原子写入里再判 Guarantee 累计上限
   *（WAR-015）：已赔 / 已出资（guaranteePaidForJob）+ 进行中返修占用
   *（activeRepairFeesForJob）+ 本次 amountCents ≤ cap.limit 才写，超了
   * 抛 GuaranteeAmountError、原记录不动——与 confirmDispute /
   * transitionWithEntries 同一口径（#421 / #458，ADR 0005）。
   */
  submitDisputeVerdict(
    disputeId: string,
    verdict: {
      kind: WarrantyDisputeVerdictKind;
      amountCents?: Cents;
      submittedBy: string;
      submittedAt: Date;
    },
    cap?: GuaranteeCap,
  ): Promise<WarrantyDispute | undefined>;
  /**
   * 条件写入质保期 Dispute 的财务确认（#1337 拆 4c-1 / 4c-2a / 4c-2b，
   * 确认即结案）：只在已提交且未结案、提交时刻与 expectedSubmittedAt
   * 相等（防 ABA：core 读到之后被驳回并重新提交的旧请求确认不了，
   * 写法同 rejectDisputeVerdict）、且提交人 ≠ 确认人（四眼原则，
   * #1512 / #1608；submitted_by 为空时 <> 为 NULL、按拒处理，
   * fail-closed）、且裁决类型与 refund 参数一致（不带 refund 只结
   * reject 裁决，带 refund 只结 refund 裁决，类型不符同样不写、返回
   * undefined，4c-2b）时写 confirmedBy / resolvedAt 并返回更新后的
   * Dispute；Dispute 不存在、还没提交、已结案、提交时刻对不上或同一
   * 人确认都不写、返回
   * undefined（调用方转成业务错误）。驳回结案不改 Claim、不写账本，只让 assignRepair 不再
   * 被这张 Dispute 拦下（#432 决定 4）。refund（4c-2a）在同一原子写入
   * 里（ADR 0005：读账本、判断、写全在这里）多做三件事：核对
   * refund.claimId 的 Claim 仍处于 refund.expected（不符抛
   * WarrantyClaimStateError）、判同一 Job 的 Guarantee 累计上限
   *（已赔 / 已出资 + 进行中返修占用 + 本次 entries ≤ refund.cap.limit，
   * 超了抛 GuaranteeAmountError）、全部通过才流转 Claim（refund.update）、
   * 写 refund.entries 与 refund.recoveryEvent。两个错误都让 Dispute 的
   * 结案一起回滚（内存实现先检查后写，PG 抛错回滚事务）。refund 参数
   * 与这张 Dispute 不绑定（refundBindsDispute：claimId 不是这张
   * Dispute 的 Claim、entries 为空或赔付合计 ≠ 裁决金额，4d-2）同样
   * 不写、返回 undefined。
   */
  confirmDispute(
    disputeId: string,
    confirm: { confirmedBy: string; expectedSubmittedAt: Date; resolvedAt: Date },
    refund?: ConfirmDisputeRefund,
  ): Promise<WarrantyDispute | undefined>;
  /**
   * 条件写入质保期 Dispute 的财务驳回（#3122 1/3，GLOSSARY「Dispute」：
   * 被驳回则回到未裁决、可以重新提交）：只在已提交且未结案、提交时刻与
   * expectedSubmittedAt 相等（防 ABA：读到之后被驳回并重新提交的旧请求
   * 驳回不了）、且提交人 ≠ 驳回人（四眼原则，同 confirmDispute 一条
   * 规则；submitted_by 为空时 <> 为 NULL、按拒处理，fail-closed）时清
   * verdictKind / amountCents / submittedBy / submittedAt 并返回更新后
   * 的 Dispute；Dispute 不存在、还没提交、已结案、提交时刻对不上或同一
   * 人驳回都不写、返回 undefined（调用方转成业务错误）。驳回只清裁决
   * 四列：不动 Claim / Assignment、不写账本（confirmedBy / resolvedAt
   * 未结案时本来就为空，保持为空）。清列与留痕在同一个写入里（#3242）：
   * 被清掉的裁决（种类、金额、提交人、提交时刻）先照抄进
   * WarrantyDisputeVerdictRejection（rejectedAt 由门面按 clock 传入），
   * 任一步失败都不写。
   */
  rejectDisputeVerdict(
    disputeId: string,
    reject: { rejectedBy: string; expectedSubmittedAt: Date; rejectedAt: Date },
  ): Promise<WarrantyDispute | undefined>;
}

/**
 * 内存 WarrantyClaimStore 需要的记账能力：读整份账本，以及一次原子写入多条
 * 账本条目（全部成功才提交，任一条失败都不留痕）。只在内存实现用，不进
 * Repository port；core 不依赖 fakes，由 InMemoryRepository 结构上满足。
 */
export interface AtomicLedger {
  appendLedgerEntries(entries: readonly NewLedgerEntry[]): Promise<LedgerEntry[]>;
  listLedgerEntries(): Promise<LedgerEntry[]>;
}

/**
 * 内存 WarrantyClaimStore：存取都返回副本，保存顺序即列表顺序。
 * transitionWithEntries（#331 / #421）需要记账能力：构造时传仓库才可用，
 * 不传时调用直接抛错（现有只测状态流转的调用点不用改）。要支持 cap 检查
 * 还得能读整份账本，所以要的是 AtomicLedger（InMemoryRepository 满足它，
 * 调用点传的都是它）。
 */
export class InMemoryWarrantyClaimStore implements WarrantyClaimStore {
  private readonly claims: WarrantyClaim[] = [];
  private readonly repairs: WarrantyRepair[] = [];
  private readonly recoveryEvents: WarrantyRecoveryEvent[] = [];
  private readonly disputes: WarrantyDispute[] = [];
  private readonly verdictRejections: WarrantyDisputeVerdictRejection[] = [];
  private readonly ledger?: AtomicLedger;

  constructor(ledger?: AtomicLedger) {
    this.ledger = ledger;
  }

  /**
   * 同步按状态集合查该 Assignment 的 Claim：insert / assignRepair 的前置
   * 检查不经过 await，检查与写入之间没有交错点。
   */
  private claimOfStatuses(
    assignmentId: string,
    statuses: readonly WarrantyClaimStatus[],
  ): WarrantyClaim | undefined {
    return this.claims.find(
      (claim) =>
        claim.assignmentId === assignmentId &&
        statuses.includes(claim.status),
    );
  }

  async insert(claim: NewWarrantyClaim): Promise<WarrantyClaim> {
    if (
      this.claimOfStatuses(claim.assignmentId, RAISE_BLOCKING_CLAIM_STATUSES) !==
      undefined
    ) {
      throw new WarrantyClaimAlreadyOpenError(claim.assignmentId);
    }
    const saved: WarrantyClaim = {
      ...claim,
      id: crypto.randomUUID(),
      description: { ...claim.description },
      // 返修凭证（#2802）：insert 不带时按空数组存（PG 列默认 '[]' 同构）
      repairPhotoRefs: [...(claim.repairPhotoRefs ?? [])],
      ...(claim.repairNote === undefined
        ? {}
        : { repairNote: { ...claim.repairNote } }),
      raisedAt: new Date(claim.raisedAt),
    };
    this.claims.push(saved);
    return copyClaim(saved);
  }

  async get(id: string): Promise<WarrantyClaim | undefined> {
    const found = this.claims.find((claim) => claim.id === id);
    return found === undefined ? undefined : copyClaim(found);
  }

  /** 就地写入本次流转的列（transition 与 transitionWithEntries 共用）。 */
  private applyUpdate(found: WarrantyClaim, update: WarrantyClaimUpdate): void {
    found.status = update.status;
    if (update.respondedAt !== undefined) {
      found.respondedAt = new Date(update.respondedAt);
    }
    if (update.repairSubmittedAt !== undefined) {
      found.repairSubmittedAt = new Date(update.repairSubmittedAt);
    }
    if (update.closedAt !== undefined) {
      found.closedAt = new Date(update.closedAt);
    }
    if (update.timedOutAt !== undefined) {
      found.timedOutAt = new Date(update.timedOutAt);
    }
    if (update.repairPhotoRefs !== undefined) {
      found.repairPhotoRefs = [...update.repairPhotoRefs];
    }
    if (update.repairNote !== undefined) {
      found.repairNote = { ...update.repairNote };
    }
    if (update.guaranteedBy !== undefined) {
      found.guaranteedBy = update.guaranteedBy;
    }
  }

  async transition(
    id: string,
    expected: readonly WarrantyClaimStatus[],
    update: WarrantyClaimUpdate,
  ): Promise<WarrantyClaim | undefined> {
    const found = this.claims.find((claim) => claim.id === id);
    if (found === undefined || !expected.includes(found.status)) {
      return undefined;
    }
    this.applyUpdate(found, update);
    return copyClaim(found);
  }

  async transitionWithEntries(
    id: string,
    expected: readonly WarrantyClaimStatus[],
    update: WarrantyClaimUpdate,
    entries: readonly NewLedgerEntry[],
    cap?: GuaranteeCap,
    recoveryEvent?: NewWarrantyRecoveryEvent,
  ): Promise<WarrantyClaim | undefined> {
    if (this.ledger === undefined) {
      throw new Error(
        "transitionWithEntries requires a ledger repository in the constructor",
      );
    }
    // 读和判断必须在同一次原子写入里（ADR 0005）：先取整份账本算该 Job
    // 已赔合计；之后查状态、查上限、改状态直到 appendLedgerEntries 之间
    // 不再有 await，检查与写入之间没有交错点（内存 fake 只保证单次调用
    // 内的原子性，跨调用并发由 PG 的行锁保证）。
    // 整表读账本：内存 AtomicLedger 在一次原子写入里算该 Job 已赔合计；PG 走 guaranteeOccupiedForJob 按单读。
    const paidSoFar =
      cap === undefined
        ? 0
        : guaranteePaidForJob(
            await this.ledger.listLedgerEntries(),
            cap.jobId,
          );
    const found = this.claims.find((claim) => claim.id === id);
    if (found === undefined || !expected.includes(found.status)) {
      return undefined;
    }
    if (
      cap !== undefined &&
      paidSoFar +
        activeRepairFeesForJob(this.repairs, cap.jobId) +
        guaranteePaidForJob(entries, cap.jobId) >
        cap.limit
    ) {
      throw new GuaranteeAmountError(
        `job ${cap.jobId} already paid ${paidSoFar} cents; this payout would exceed the per-job cap ${cap.limit}`,
      );
    }
    // 对应 PG 适配器的同一事务：写账失败时把四个可写列完整改回原值再抛
    //（applyUpdate 只覆盖 update 提供的键，还原不能复用它）。多条账
    // 由 appendLedgerEntries 暂存后一次提交，不会留下部分写入（#421）。
    const previous = {
      status: found.status,
      respondedAt: found.respondedAt,
      repairSubmittedAt: found.repairSubmittedAt,
      closedAt: found.closedAt,
      timedOutAt: found.timedOutAt,
    };
    this.applyUpdate(found, update);
    try {
      await this.ledger.appendLedgerEntries(entries);
    } catch (error) {
      found.status = previous.status;
      found.respondedAt = previous.respondedAt;
      found.repairSubmittedAt = previous.repairSubmittedAt;
      found.closedAt = previous.closedAt;
      found.timedOutAt = previous.timedOutAt;
      throw error;
    }
    // 事件只在账本写成功之后落（同一事务）：上面的失败路径不经过这里
    if (recoveryEvent !== undefined) {
      this.recoveryEvents.push({
        claimId: id,
        workerId: found.workerId,
        cause: recoveryEvent.cause,
        source: recoveryEvent.source,
        at: new Date(recoveryEvent.at),
      });
    }
    return copyClaim(found);
  }

  async assignRepair(
    claimId: string,
    expected: readonly WarrantyClaimStatus[],
    update: WarrantyClaimUpdate,
    repair: NewWarrantyRepair,
    cap: GuaranteeCap,
  ): Promise<WarrantyClaim | undefined> {
    if (this.ledger === undefined) {
      throw new Error(
        "assignRepair requires a ledger repository in the constructor",
      );
    }
    // 同 transitionWithEntries：先读账本算该 Job 已赔 / 已出资合计，
    // 之后查状态、查上限、改状态直到写入返修单之间不再有 await，
    // 检查与写入之间没有交错点（ADR 0005；跨调用并发由 PG 行锁保证）。
    // 整表读账本：内存 AtomicLedger 在一次原子写入里算该 Job 已赔合计；PG 走 guaranteeOccupiedForJob 按单读。
    const paidSoFar = guaranteePaidForJob(
      await this.ledger.listLedgerEntries(),
      cap.jobId,
    );
    const found = this.claims.find((claim) => claim.id === claimId);
    if (found === undefined || !expected.includes(found.status)) {
      return undefined;
    }
    // 指派把本张推进 reassigned（挡住发起，#1685）：同一 Assignment 已有
    // 别的挡住发起的 Claim 时拒绝，返回 undefined——与 PG 撞 partial
    // unique index 同型（core 转成 WarrantyClaimStateError）。放在上限
    // 检查之前：PG 上索引冲突发生在 UPDATE 时、先于额度检查，两边一致。
    if (
      this.claims.some(
        (claim) =>
          claim.id !== claimId &&
          claim.assignmentId === found.assignmentId &&
          RAISE_BLOCKING_CLAIM_STATUSES.includes(claim.status),
      )
    ) {
      return undefined;
    }
    // 本张 Claim 有未结案（resolvedAt 为空）的质保期 Dispute 时不能另派
    // 返修（#432 决定 4）：Dispute 还没定性，另派等于替 Operator 定了
    // 「驳回」。结案的（驳回结案）不拦，另派恢复可用（#1337 决定 2）。
    // 与 PG 的 NOT EXISTS 子查询同型；放在上限检查之前，理由同上。
    const dispute = this.disputeOfClaim(claimId);
    if (dispute !== undefined && dispute.resolvedAt === undefined) {
      return undefined;
    }
    if (
      paidSoFar + activeRepairFeesForJob(this.repairs, cap.jobId) + repair.fee >
      cap.limit
    ) {
      throw new GuaranteeAmountError(
        `job ${cap.jobId} already paid ${paidSoFar} cents; this repair would exceed the per-job cap ${cap.limit}`,
        // 剩余额度随错误带出（#3444），口径同 submitDisputeVerdict /
        // confirmDispute：不含本次返修费。
        guaranteeRemaining(
          cap.limit,
          paidSoFar + activeRepairFeesForJob(this.repairs, cap.jobId),
        ),
      );
    }
    // 纯内存写入不会失败，applyUpdate 后没有再 await，不需要回滚路径。
    this.applyUpdate(found, update);
    this.repairs.push({
      ...repair,
      id: crypto.randomUUID(),
      assignedAt: new Date(repair.assignedAt),
    });
    return copyClaim(found);
  }

  async getRepairByClaim(claimId: string): Promise<WarrantyRepair | undefined> {
    // 最新的一张 = 数组末尾匹配的那张（push 顺序即指派顺序，#758 再派后
    // 旧单已超时 / 取消，读写都必须落到新单上）。
    const found = this.repairs
      .filter((repair) => repair.claimId === claimId)
      .at(-1);
    return found === undefined ? undefined : copyRepair(found);
  }

  async listRepairsByClaims(
    claimIds: readonly string[],
  ): Promise<WarrantyRepair[]> {
    const ids = new Set(claimIds);
    if (ids.size === 0) return [];
    // push 顺序即指派顺序；稳定排序保证同刻按写入顺序（#3668）。
    return this.repairs
      .filter((repair) => ids.has(repair.claimId))
      .sort((a, b) => a.assignedAt.getTime() - b.assignedAt.getTime())
      .map(copyRepair);
  }

  async submitRepair(
    repairId: string,
    at: Date,
  ): Promise<WarrantyRepair | undefined> {
    const found = this.repairs.find((repair) => repair.id === repairId);
    if (found === undefined || found.status !== "assigned") {
      return undefined;
    }
    found.status = "submitted";
    found.submittedAt = new Date(at);
    return copyRepair(found);
  }

  async completeRepair(
    claimId: string,
    claimUpdate: WarrantyClaimUpdate & { closedAt: Date },
    entries: readonly NewLedgerEntry[],
    recoveryEvent?: NewWarrantyRecoveryEvent,
  ): Promise<WarrantyClaim | undefined> {
    if (this.ledger === undefined) {
      throw new Error(
        "completeRepair requires a ledger repository in the constructor",
      );
    }
    // 检查与写入之间不能有 await（写法同 transitionWithEntries）：找到
    // reassigned 的 Claim 与其 submitted 返修单后，改状态直到
    // appendLedgerEntries 之间没有交错点；写账失败时把两边的可写列
    // 一起改回（对应 PG 适配器的同一事务回滚）。
    const found = this.claims.find((claim) => claim.id === claimId);
    if (found === undefined || found.status !== "reassigned") {
      return undefined;
    }
    // submitted 的返修单至多一张（partial unique index 的内存对应），
    // #758 再派后跳过已超时 / 取消的旧单直接找它。
    const repair = this.repairs.find(
      (candidate) =>
        candidate.claimId === claimId && candidate.status === "submitted",
    );
    if (repair === undefined) {
      return undefined;
    }
    const previousClaim = {
      status: found.status,
      respondedAt: found.respondedAt,
      repairSubmittedAt: found.repairSubmittedAt,
      closedAt: found.closedAt,
      timedOutAt: found.timedOutAt,
    };
    const previousRepair = {
      status: repair.status,
      completedAt: repair.completedAt,
    };
    this.applyUpdate(found, claimUpdate);
    repair.status = "completed";
    repair.completedAt = new Date(claimUpdate.closedAt);
    try {
      await this.ledger.appendLedgerEntries(entries);
    } catch (error) {
      found.status = previousClaim.status;
      found.respondedAt = previousClaim.respondedAt;
      found.repairSubmittedAt = previousClaim.repairSubmittedAt;
      found.closedAt = previousClaim.closedAt;
      found.timedOutAt = previousClaim.timedOutAt;
      repair.status = previousRepair.status;
      repair.completedAt = previousRepair.completedAt;
      throw error;
    }
    // 事件只在账本写成功之后落（同一事务）：上面的失败路径不经过这里
    if (recoveryEvent !== undefined) {
      this.recoveryEvents.push({
        claimId,
        workerId: found.workerId,
        cause: recoveryEvent.cause,
        source: recoveryEvent.source,
        at: new Date(recoveryEvent.at),
      });
    }
    return copyClaim(found);
  }

  async releaseRepair(
    repairId: string,
    to: "timedOut" | "cancelled",
    at: Date,
    cancelledBy?: string,
  ): Promise<WarrantyRepair | undefined> {
    // 检查与写入之间不能有 await（同 completeRepair）：返回修单、改 Claim
    // 是一次原子写入，纯内存不会失败，也不需要回滚路径。
    const repair = this.repairs.find((candidate) => candidate.id === repairId);
    if (repair === undefined || repair.status !== "assigned") {
      return undefined;
    }
    const claim = this.claims.find((candidate) => candidate.id === repair.claimId);
    if (claim === undefined || claim.status !== "reassigned") {
      return undefined;
    }
    repair.status = to;
    repair.endedAt = new Date(at);
    // 只有人操作的取消才写取消人（#884）：timedOut 不写这个键，传了也忽略
    if (to === "cancelled" && cancelledBy !== undefined) {
      repair.cancelledBy = cancelledBy;
    }
    // 退回状态由 closedAt 推导（decided）：refused 不写 closedAt，退回后
    // 仍不写；timedOut 保留原来的超时时刻，不覆盖。
    claim.status = claim.closedAt === undefined ? "refused" : "timedOut";
    return copyRepair(repair);
  }

  async listRepairsByStatuses(
    statuses: readonly WarrantyRepairStatus[],
  ): Promise<WarrantyRepair[]> {
    return this.repairs
      .filter((repair) => statuses.includes(repair.status))
      .map(copyRepair);
  }

  async listEscalatableRepairs(): Promise<
    Array<{ repair: WarrantyRepair; originalWorkerId: string }>
  > {
    const result: Array<{ repair: WarrantyRepair; originalWorkerId: string }> =
      [];
    for (const repair of this.repairs) {
      if (
        repair.status !== "completed" ||
        repair.recoveryEscalatedAt !== undefined ||
        repair.recoverySettledAt !== undefined
      ) {
        continue;
      }
      // 原 Worker 只在 Claim 上（返修单的 workerId 是新 Worker），对齐
      // PG 适配器的 inner join：Claim 已不存在的返修单不返回。
      const claim = this.claims.find(
        (candidate) => candidate.id === repair.claimId,
      );
      if (claim === undefined) {
        continue;
      }
      result.push({
        repair: copyRepair(repair),
        originalWorkerId: claim.workerId,
      });
    }
    return result;
  }

  async markRepairRecoveryEscalated(
    repairId: string,
    at: Date,
  ): Promise<WarrantyRepair | undefined> {
    const found = this.repairs.find((repair) => repair.id === repairId);
    if (
      found === undefined ||
      found.status !== "completed" ||
      found.recoveryEscalatedAt !== undefined
    ) {
      return undefined;
    }
    found.recoveryEscalatedAt = new Date(at);
    return copyRepair(found);
  }

  async listEscalatableClaims(): Promise<WarrantyClaim[]> {
    return this.claims
      .filter(
        (claim) =>
          claim.status === "guaranteed" && claim.recoverySettledAt === undefined,
      )
      .map(copyClaim);
  }

  async markClaimRecoverySettled(
    claimId: string,
    at: Date,
  ): Promise<WarrantyClaim | undefined> {
    const found = this.claims.find((claim) => claim.id === claimId);
    if (
      found === undefined ||
      found.status !== "guaranteed" ||
      found.recoverySettledAt !== undefined
    ) {
      return undefined;
    }
    found.recoverySettledAt = new Date(at);
    return copyClaim(found);
  }

  async markRepairRecoverySettled(
    repairId: string,
    at: Date,
  ): Promise<WarrantyRepair | undefined> {
    const found = this.repairs.find((repair) => repair.id === repairId);
    // 不比状态：completed 是终态，滞留规则的候选里也只有 completed
    if (found === undefined || found.recoverySettledAt !== undefined) {
      return undefined;
    }
    found.recoverySettledAt = new Date(at);
    return copyRepair(found);
  }

  async recoveryEventsForWorker(
    workerId: string,
  ): Promise<WarrantyRecoveryEvent[]> {
    if (!isPlausibleId(workerId)) {
      return [];
    }
    // 保存顺序即写入顺序（对齐 PG 的 ORDER BY seq），返回副本
    return this.recoveryEvents
      .filter((event) => event.workerId === workerId)
      .map(copyRecoveryEvent);
  }

  async recoveryEventsForWorkers(
    workerIds: readonly string[],
  ): Promise<Map<string, WarrantyRecoveryEvent[]>> {
    const wanted = new Set(workerIds.filter(isPlausibleId));
    if (wanted.size === 0) {
      return new Map();
    }
    // 保存顺序即写入顺序：过滤后分组，每人的事件自然按写入顺序
    return groupRecoveryEventsByWorker(
      this.recoveryEvents
        .filter((event) => wanted.has(event.workerId))
        .map(copyRecoveryEvent),
    );
  }

  async findOpenByAssignment(
    assignmentId: string,
  ): Promise<WarrantyClaim | undefined> {
    const found = this.claimOfStatuses(assignmentId, OPEN_WARRANTY_CLAIM_STATUSES);
    return found === undefined ? undefined : copyClaim(found);
  }

  async listByAssignment(assignmentId: string): Promise<WarrantyClaim[]> {
    if (!isPlausibleId(assignmentId)) {
      return [];
    }
    // 保存顺序即写入顺序（对齐 PG 的 ORDER BY seq），返回副本
    return this.claims
      .filter((claim) => claim.assignmentId === assignmentId)
      .map(copyClaim);
  }

  async listByWorker(workerId: string): Promise<WarrantyClaim[]> {
    if (!isPlausibleId(workerId)) {
      return [];
    }
    return this.claims
      .filter((claim) => claim.workerId === workerId)
      .map(copyClaim);
  }

  async listRepairsByWorker(
    workerId: string,
  ): Promise<Array<{ repair: WarrantyRepair; claim: WarrantyClaim }>> {
    if (!isPlausibleId(workerId)) {
      return [];
    }
    const result: Array<{ repair: WarrantyRepair; claim: WarrantyClaim }> = [];
    for (const repair of this.repairs) {
      if (repair.workerId !== workerId) {
        continue;
      }
      // 对齐 PG 适配器的 inner join：Claim 已不存在的返修单不返回。
      const claim = this.claims.find(
        (candidate) => candidate.id === repair.claimId,
      );
      if (claim === undefined) {
        continue;
      }
      result.push({
        repair: copyRepair(repair),
        claim: copyClaim(claim),
      });
    }
    // 保存顺序即指派顺序：反过来就是最新派的在前（对齐 PG 的 ORDER BY
    // seq DESC）。
    return result.reverse();
  }

  async listByStatuses(
    statuses: readonly WarrantyClaimStatus[],
  ): Promise<WarrantyClaim[]> {
    return this.claims
      .filter((claim) => statuses.includes(claim.status))
      .map(copyClaim);
  }

  /** 同步按 Claim 查 Dispute：insertDispute 的前置检查不经过 await。 */
  private disputeOfClaim(claimId: string): WarrantyDispute | undefined {
    return this.disputes.find((dispute) => dispute.claimId === claimId);
  }

  async insertDispute(dispute: NewWarrantyDispute): Promise<WarrantyDispute> {
    // 引用完整性挡在写入前（#1979，#1334 验收留下的后续）：claim_id /
    // assignment_id 形状不符合 isPlausibleId、或 Claim 不存在时拒绝，
    // 与 PG 的外键（warranty_disputes 的 claim_id / assignment_id，原始
    // 错误原样抛出）公开行为一致，写法同 fakes 的 saveRating（#975）。
    // 检查次序照 PG（事务里先锁 Assignment，再复查状态，最后插行）：
    // 形状不对 / 不存在的 claimId 撞不到 claim_id 唯一约束，先查；然后
    // 复查 Claim 仍是 refused / timedOut（验收标准 1，发起与另派返修、
    // 状态流转互斥，并发下可能同时通过 facade 的前置检查，存储层再挡
    // 一道）；唯一约束在插行时检查、外键是行后触发器，所以 Claim 已有
    // Dispute 时先报重复，再轮到 assignmentId——并发下两次发起撞车，
    // 调用方看到的都是 WarrantyDisputeAlreadyExistsError。
    if (!isPlausibleId(dispute.claimId)) {
      throw new Error(
        `insertDispute: claimId ${JSON.stringify(dispute.claimId)} is not a plausible id`,
      );
    }
    const claim = this.claims.find((entry) => entry.id === dispute.claimId);
    if (claim === undefined) {
      throw new Error(`insertDispute: claim ${dispute.claimId} not found`);
    }
    if (
      claim.status !== "refused" &&
      claim.status !== "timedOut"
    ) {
      throw new WarrantyClaimStateError(
        dispute.claimId,
        `in status ${claim.status}`,
      );
    }
    if (this.disputeOfClaim(dispute.claimId) !== undefined) {
      throw new WarrantyDisputeAlreadyExistsError(dispute.claimId);
    }
    if (!isPlausibleId(dispute.assignmentId)) {
      throw new Error(
        `insertDispute: assignmentId ${JSON.stringify(dispute.assignmentId)} is not a plausible id`,
      );
    }
    const saved: WarrantyDispute = {
      ...dispute,
      id: crypto.randomUUID(),
      statement: { ...dispute.statement },
      photoRefs: [...dispute.photoRefs],
      raisedAt: new Date(dispute.raisedAt),
    };
    this.disputes.push(saved);
    return copyDispute(saved);
  }

  async getDisputeByClaim(
    claimId: string,
  ): Promise<WarrantyDispute | undefined> {
    if (!isPlausibleId(claimId)) {
      return undefined;
    }
    const found = this.disputeOfClaim(claimId);
    return found === undefined ? undefined : copyDispute(found);
  }

  async listDisputesByAssignment(
    assignmentId: string,
  ): Promise<Array<{ dispute: WarrantyDispute; claim: WarrantyClaim }>> {
    if (!isPlausibleId(assignmentId)) {
      return [];
    }
    // 保存顺序即 Dispute 的写入顺序（对齐 PG 的 ORDER BY seq）；对齐 PG
    // 适配器的 inner join：Claim 已不存在的 Dispute 不返回。
    const result: Array<{ dispute: WarrantyDispute; claim: WarrantyClaim }> =
      [];
    for (const dispute of this.disputes) {
      const claim = this.claims.find(
        (candidate) => candidate.id === dispute.claimId,
      );
      if (claim === undefined || claim.assignmentId !== assignmentId) {
        continue;
      }
      result.push({ dispute: copyDispute(dispute), claim: copyClaim(claim) });
    }
    return result;
  }

  async findDisputeByPhotoRef(
    ref: string,
  ): Promise<WarrantyDispute | undefined> {
    if (!isPlausibleId(ref)) {
      return undefined;
    }
    const found = this.disputes.find((dispute) =>
      dispute.photoRefs.includes(ref),
    );
    return found === undefined ? undefined : copyDispute(found);
  }

  async findClaimByRepairPhotoRef(
    ref: string,
  ): Promise<WarrantyClaim | undefined> {
    if (!isPlausibleId(ref)) {
      return undefined;
    }
    const found = this.claims.find((claim) =>
      claim.repairPhotoRefs.includes(ref),
    );
    return found === undefined ? undefined : copyClaim(found);
  }

  async listOpenDisputes(): Promise<WarrantyDispute[]> {
    return this.disputes
      .filter((dispute) => dispute.resolvedAt === undefined)
      .map(copyDispute);
  }

  async listOpenDisputesPage(params: {
    limit: number;
    offset: number;
  }): Promise<OpenWarrantyDisputePage> {
    // 非法参数在碰存储之前挡下（两个实现同一口径，见端口注释）
    assertOpenWarrantyDisputePageQuery({
      limit: params.limit,
      offset: params.offset,
    });
    // 与 listOpenDisputes 同一口径：resolvedAt 为空，按插入顺序（即
    // PG 的 seq）升序，过滤后顺序不变，不必再排。
    const open = this.disputes.filter(
      (dispute) => dispute.resolvedAt === undefined,
    );
    return {
      disputes: open
        .slice(params.offset, params.offset + params.limit)
        .map(copyDispute),
      total: open.length,
    };
  }

  async submitDisputeVerdict(
    disputeId: string,
    verdict: {
      kind: WarrantyDisputeVerdictKind;
      amountCents?: Cents;
      submittedBy: string;
      submittedAt: Date;
    },
    cap?: GuaranteeCap,
  ): Promise<WarrantyDispute | undefined> {
    const ledger = this.ledger;
    if (cap !== undefined && ledger === undefined) {
      throw new Error(
        "submitDisputeVerdict with cap requires a ledger repository in the constructor",
      );
    }
    // 读和判断必须在同一次原子写入里（ADR 0005，写法同 confirmDispute）：
    // 带 cap 的提交先取整份账本算该 Job 已赔 / 已出资合计，之后查
    // Dispute、判上限直到改可写列之间不再有 await，检查与写入之间没有
    // 交错点。驳回裁决不碰账本，不读。
    // 整表读账本：内存 AtomicLedger 在一次原子写入里算该 Job 已赔合计；PG 走 guaranteeOccupiedForJob 按单读。
    const paidSoFar =
      cap === undefined || ledger === undefined
        ? 0
        : guaranteePaidForJob(
            await ledger.listLedgerEntries(),
            cap.jobId,
          );
    // 检查与写入之间没有 await（写法同 disputeOfClaim 前置检查，验收
    // 标准 2）：找到「未提交且未结案」的 Dispute 后直接改可写列——事件
    // 循环不插队，内存实现里判断与写入原子；条件写入对齐 PG 的
    // UPDATE ... WHERE submitted_at IS NULL AND resolved_at IS NULL。
    // 形状不对的 id 按「没有 Dispute」返回 undefined（写法同 transition）。
    if (!isPlausibleId(disputeId)) return undefined;
    const dispute = this.disputes.find((entry) => entry.id === disputeId);
    if (
      dispute === undefined ||
      dispute.submittedAt !== undefined ||
      dispute.resolvedAt !== undefined
    ) {
      return undefined;
    }
    // 累计上限（WAR-015）：refund 裁决带 cap 时与财务确认（confirmDispute）
    // 同一口径——已赔 / 已出资 + 进行中返修占用 + 本次 ≤ 上限，超了抛
    // GuaranteeAmountError、Dispute 原记录不变；reject 裁决不带金额、
    // 不占额度，不判。
    if (
      cap !== undefined &&
      verdict.kind === "refund" &&
      paidSoFar +
        activeRepairFeesForJob(this.repairs, cap.jobId) +
        (verdict.amountCents ?? 0) >
        cap.limit
    ) {
      throw new GuaranteeAmountError(
        `job ${cap.jobId} already paid ${paidSoFar} cents; this payout would exceed the per-job cap ${cap.limit}`,
        guaranteeRemaining(
          cap.limit,
          paidSoFar + activeRepairFeesForJob(this.repairs, cap.jobId),
        ),
      );
    }
    dispute.verdictKind = verdict.kind;
    dispute.amountCents = verdict.amountCents;
    dispute.submittedBy = verdict.submittedBy;
    dispute.submittedAt = new Date(verdict.submittedAt);
    return copyDispute(dispute);
  }

  async confirmDispute(
    disputeId: string,
    confirm: { confirmedBy: string; expectedSubmittedAt: Date; resolvedAt: Date },
    refund?: ConfirmDisputeRefund,
  ): Promise<WarrantyDispute | undefined> {
    const ledger = this.ledger;
    if (refund !== undefined && ledger === undefined) {
      throw new Error(
        "confirmDispute with refund requires a ledger repository in the constructor",
      );
    }
    // 读和判断必须在同一次原子写入里（ADR 0005，写法同
    // transitionWithEntries）：退款确认先取整份账本算该 Job 已赔合计，
    // 之后查 Dispute、查 Claim 状态、查上限直到 appendLedgerEntries
    // 之间不再有 await，检查与写入之间没有交错点。驳回结案不碰账本，
    // 不读。
    // 整表读账本：内存 AtomicLedger 在一次原子写入里算该 Job 已赔合计；PG 走 guaranteeOccupiedForJob 按单读。
    const paidSoFar =
      refund === undefined || ledger === undefined
        ? 0
        : guaranteePaidForJob(
            await ledger.listLedgerEntries(),
            refund.cap.jobId,
          );
    // 检查与写入之间没有 await（写法同 submitDisputeVerdict）：找到
    // 「已提交、未结案、提交时刻与 expectedSubmittedAt 相等、提交人 ≠
    // 确认人、裁决类型与 refund 参数一致」的 Dispute 才往下走，事件
    // 循环不插队，内存实现里判断与写入原子；条件写入对齐 PG 的
    // UPDATE ... WHERE submitted_at = expected AND resolved_at IS NULL
    // AND submitted_by <> confirmed_by AND verdict_kind = ...（提交时刻
    // 按值相等比较，写进来的可能是同一时刻的不同 Date 实例；
    // submitted_by 为空时 <> 是 NULL，同样拒——fail-closed）。形状不对
    // 的 id 按「没有 Dispute」返回 undefined（写法同 transition）。
    if (!isPlausibleId(disputeId)) return undefined;
    const dispute = this.disputes.find((entry) => entry.id === disputeId);
    if (
      dispute === undefined ||
      dispute.submittedAt === undefined ||
      dispute.resolvedAt !== undefined ||
      dispute.submittedAt.getTime() !== confirm.expectedSubmittedAt.getTime() ||
      dispute.submittedBy === undefined ||
      dispute.submittedBy === confirm.confirmedBy ||
      dispute.verdictKind !== (refund === undefined ? "reject" : "refund")
    ) {
      return undefined;
    }
    // refund 参数与 Dispute 绑定（4d-2）：claimId 不是这张 Dispute 的
    // Claim、entries 为空或赔付合计对不上裁决金额，都不结案、不写
    // （返回 undefined，写法同上面的状态不符）。仍在无 await 的同步
    // 块里，检查与下面的写入之间没有交错点。
    if (refund !== undefined && !refundBindsDispute(dispute, refund)) {
      return undefined;
    }
    if (refund === undefined || ledger === undefined) {
      // 驳回结案（4c-1）：只写确认留痕，Claim 与账本都不动。
      dispute.confirmedBy = confirm.confirmedBy;
      dispute.resolvedAt = new Date(confirm.resolvedAt);
      return copyDispute(dispute);
    }
    // 退款结案（4c-2a）：原子核对 Claim 仍在 expected 里（含没有被并发
    // 先赔付成 guaranteed）——不符直接抛，Dispute 不结案，与 PG 抛错
    // 回滚整个事务一致（transitionWithEntries 的同位检查是返回
    // undefined，这里不同：Dispute 的结案已经判定要写，不能只悄悄不动）。
    const claim = this.claims.find((entry) => entry.id === refund.claimId);
    if (claim === undefined || !refund.expected.includes(claim.status)) {
      throw new WarrantyClaimStateError(
        refund.claimId,
        `confirming a refund needs the claim in ${refund.expected.join(" / ")}, got ${claim?.status ?? "no claim"}`,
      );
    }
    // 累计上限（#421 / #458）：该 Job 已赔 / 已出资 + 进行中返修占用 +
    // 本次 ≤ 上限，超了抛 GuaranteeAmountError，Dispute 不结案、账本
    // 不变（写法同 transitionWithEntries 的 cap 检查）。
    if (
      paidSoFar +
        activeRepairFeesForJob(this.repairs, refund.cap.jobId) +
        guaranteePaidForJob(refund.entries, refund.cap.jobId) >
        refund.cap.limit
    ) {
      throw new GuaranteeAmountError(
        `job ${refund.cap.jobId} already paid ${paidSoFar} cents; this payout would exceed the per-job cap ${refund.cap.limit}`,
        guaranteeRemaining(
          refund.cap.limit,
          paidSoFar + activeRepairFeesForJob(this.repairs, refund.cap.jobId),
        ),
      );
    }
    // 写账失败时 Dispute 的确认留痕与 Claim 的流转列都要还原再抛（对应
    // PG 的同一事务回滚；applyUpdate 只覆盖 update 提供的键，还原不能
    // 复用它）。
    const previousDispute = {
      confirmedBy: dispute.confirmedBy,
      resolvedAt: dispute.resolvedAt,
    };
    const previousClaim = {
      status: claim.status,
      respondedAt: claim.respondedAt,
      repairSubmittedAt: claim.repairSubmittedAt,
      closedAt: claim.closedAt,
      timedOutAt: claim.timedOutAt,
    };
    dispute.confirmedBy = confirm.confirmedBy;
    dispute.resolvedAt = new Date(confirm.resolvedAt);
    this.applyUpdate(claim, refund.update);
    try {
      await ledger.appendLedgerEntries(refund.entries);
    } catch (error) {
      dispute.confirmedBy = previousDispute.confirmedBy;
      dispute.resolvedAt = previousDispute.resolvedAt;
      claim.status = previousClaim.status;
      claim.respondedAt = previousClaim.respondedAt;
      claim.repairSubmittedAt = previousClaim.repairSubmittedAt;
      claim.closedAt = previousClaim.closedAt;
      claim.timedOutAt = previousClaim.timedOutAt;
      throw error;
    }
    // Recovery 事件只在账本写成功之后落（同一事务）：上面的失败路径
    // 不经过这里；workerId 是该 Claim 自己的原 Worker。
    this.recoveryEvents.push({
      claimId: refund.claimId,
      workerId: claim.workerId,
      cause: refund.recoveryEvent.cause,
      source: refund.recoveryEvent.source,
      at: new Date(refund.recoveryEvent.at),
    });
    return copyDispute(dispute);
  }

  async rejectDisputeVerdict(
    disputeId: string,
    reject: { rejectedBy: string; expectedSubmittedAt: Date; rejectedAt: Date },
  ): Promise<WarrantyDispute | undefined> {
    // 检查与写入之间没有 await（写法同 submitDisputeVerdict /
    // confirmDispute）：事件循环不插队，内存实现里判断与写入原子；条件
    // 写入对齐 PG 的 UPDATE ... WHERE submitted_at = expected AND
    // resolved_at IS NULL AND submitted_by <> rejected_by。提交时刻按值
    // 相等比较（写进来的可能是同一时刻的不同 Date 实例）。形状不对的
    // id 按「没有 Dispute」返回 undefined（写法同 transition）。
    if (!isPlausibleId(disputeId)) return undefined;
    const dispute = this.disputes.find((entry) => entry.id === disputeId);
    if (
      dispute === undefined ||
      dispute.verdictKind === undefined ||
      dispute.submittedAt === undefined ||
      dispute.resolvedAt !== undefined ||
      dispute.submittedAt.getTime() !== reject.expectedSubmittedAt.getTime() ||
      dispute.submittedBy === undefined ||
      dispute.submittedBy === reject.rejectedBy
    ) {
      return undefined;
    }
    // 留痕与清列在同一个写入里（#3242，安全与部署约定：PG 端在同一个
    // 事务里先插留痕再清列）——被清掉的裁决只有这里这一份留痕，清列
    // 之前照抄。verdictKind 已在上面的条件里收窄为非空。
    this.verdictRejections.push({
      disputeId: dispute.id,
      claimId: dispute.claimId,
      verdictKind: dispute.verdictKind,
      ...(dispute.amountCents === undefined
        ? {}
        : { amountCents: dispute.amountCents }),
      submittedBy: dispute.submittedBy,
      submittedAt: new Date(dispute.submittedAt),
      rejectedBy: reject.rejectedBy,
      rejectedAt: new Date(reject.rejectedAt),
    });
    // 驳回（#3122 1/3）：只清裁决四列，Dispute 回到待提交；Claim /
    // Assignment / 账本都不动。
    dispute.verdictKind = undefined;
    dispute.amountCents = undefined;
    dispute.submittedBy = undefined;
    dispute.submittedAt = undefined;
    return copyDispute(dispute);
  }

  /**
   * 读全部驳回留痕（只给测试的契约用例用：#3242 留痕只存不显示，#433
   * 同款决定，port 上没有读，业务代码读不到；写法同 dispute.ts 的
   * allVerdictRejections，不进 WarrantyClaimStore 接口）。
   */
  allDisputeVerdictRejections(): WarrantyDisputeVerdictRejection[] {
    return this.verdictRejections.map((rejection) => ({
      ...rejection,
      submittedAt: new Date(rejection.submittedAt),
      rejectedAt: new Date(rejection.rejectedAt),
    }));
  }
}

/**
 * 把 Recovery 事件按 Worker 分组（recoveryEventsForWorkers，#3862）：入参
 * 须已按写入顺序排好（InMemory 的存储顺序、PG 的 seq），分组不改变组内
 * 顺序。没有事件的人不出现在 Map 里——契约写死，调用方按「缺键 = 没有
 * 事件」取用。两个适配器共用，PG 适配器也 import 它。
 */
export function groupRecoveryEventsByWorker(
  events: readonly WarrantyRecoveryEvent[],
): Map<string, WarrantyRecoveryEvent[]> {
  const byWorker = new Map<string, WarrantyRecoveryEvent[]>();
  for (const event of events) {
    const own = byWorker.get(event.workerId);
    if (own === undefined) {
      byWorker.set(event.workerId, [event]);
    } else {
      own.push(event);
    }
  }
  return byWorker;
}

function copyClaim(claim: WarrantyClaim): WarrantyClaim {
  return {
    ...claim,
    description: { ...claim.description },
    // 返修凭证（#2802）：数组与 LocalizedText 都复制，返回值不共享引用
    repairPhotoRefs: [...claim.repairPhotoRefs],
    ...(claim.repairNote === undefined
      ? {}
      : { repairNote: { ...claim.repairNote } }),
    raisedAt: new Date(claim.raisedAt),
    ...(claim.respondedAt === undefined
      ? {}
      : { respondedAt: new Date(claim.respondedAt) }),
    ...(claim.repairSubmittedAt === undefined
      ? {}
      : { repairSubmittedAt: new Date(claim.repairSubmittedAt) }),
    ...(claim.closedAt === undefined ? {} : { closedAt: new Date(claim.closedAt) }),
    ...(claim.timedOutAt === undefined
      ? {}
      : { timedOutAt: new Date(claim.timedOutAt) }),
    ...(claim.recoverySettledAt === undefined
      ? {}
      : { recoverySettledAt: new Date(claim.recoverySettledAt) }),
  };
}

function copyRepair(repair: WarrantyRepair): WarrantyRepair {
  return {
    ...repair,
    assignedAt: new Date(repair.assignedAt),
    ...(repair.submittedAt === undefined
      ? {}
      : { submittedAt: new Date(repair.submittedAt) }),
    ...(repair.completedAt === undefined
      ? {}
      : { completedAt: new Date(repair.completedAt) }),
    ...(repair.endedAt === undefined ? {} : { endedAt: new Date(repair.endedAt) }),
    ...(repair.recoveryEscalatedAt === undefined
      ? {}
      : { recoveryEscalatedAt: new Date(repair.recoveryEscalatedAt) }),
    ...(repair.recoverySettledAt === undefined
      ? {}
      : { recoverySettledAt: new Date(repair.recoverySettledAt) }),
  };
}

function copyRecoveryEvent(event: WarrantyRecoveryEvent): WarrantyRecoveryEvent {
  return { ...event, at: new Date(event.at) };
}

function copyDispute(dispute: WarrantyDispute): WarrantyDispute {
  return {
    ...dispute,
    statement: { ...dispute.statement },
    photoRefs: [...dispute.photoRefs],
    raisedAt: new Date(dispute.raisedAt),
    ...(dispute.submittedAt === undefined
      ? {}
      : { submittedAt: new Date(dispute.submittedAt) }),
    ...(dispute.resolvedAt === undefined
      ? {}
      : { resolvedAt: new Date(dispute.resolvedAt) }),
  };
}

/** 同一 Claim 已有质保期 Dispute：每个 Claim 至多一条（#432 决定 2A）。 */
export class WarrantyDisputeAlreadyExistsError extends Error {
  constructor(claimId: string) {
    super(`warranty claim ${claimId} already has a dispute record`);
    this.name = "WarrantyDisputeAlreadyExistsError";
  }
}

/**
 * 质保期 Dispute 当前状态不允许提交裁决（#1337）：没有 Dispute、已提交
 * 过裁决（submittedAt 已设）或已结案（resolvedAt 已设，GLOSSARY
 * 「Dispute」：结案 = 财务确认）。三种情况用同一个错误（写法同
 * WarrantyClaimStateError）。
 */
export class WarrantyDisputeVerdictStateError extends Error {
  constructor(claimId: string, reason: string) {
    super(
      `warranty dispute ${claimId} does not allow submitting a verdict: ${reason}`,
    );
    this.name = "WarrantyDisputeVerdictStateError";
  }
}

/**
 * 质保期 Dispute 当前状态不允许财务确认（#1337 拆 4c-1，#3185 2/2）：
 * 没有 Dispute、还没提交裁决（submittedAt 未设）、已结案（resolvedAt
 * 已设，GLOSSARY「Dispute」：结案 = 财务确认）或读到的提交已被驳回并
 * 重新提交（expectedSubmittedAt 对不上，防 ABA）；退款裁决没带金额
 *（正常提交路径不会发生）确认时也用它拒（fail-closed）。消息固定写
 * "confirming a verdict"，不要复用 WarrantyDisputeVerdictStateError
 *（写法同它）。
 */
export class WarrantyDisputeConfirmStateError extends Error {
  constructor(claimId: string, reason: string) {
    super(
      `warranty dispute ${claimId} does not allow confirming a verdict: ${reason}`,
    );
    this.name = "WarrantyDisputeConfirmStateError";
  }
}

/**
 * 质保期 Dispute 当前状态不允许财务驳回（#3122 1/3）：没有 Dispute、
 * 还没提交裁决（submittedAt 未设）、已结案（resolvedAt 已设，GLOSSARY
 * 「Dispute」：结案 = 财务确认）或读到的提交已被驳回并重新提交
 *（expectedSubmittedAt 对不上，防 ABA）。消息固定写 "rejecting a
 * verdict"，不要复用 WarrantyDisputeConfirmStateError（写法同它）。
 */
export class WarrantyDisputeRejectStateError extends Error {
  constructor(claimId: string, reason: string) {
    super(
      `warranty dispute ${claimId} does not allow rejecting a verdict: ${reason}`,
    );
    this.name = "WarrantyDisputeRejectStateError";
  }
}

/**
 * Assignment / Claim 不存在或该用户无权操作。两种情况故意用同一个
 * 错误：不向调用方暴露 id 是否存在（写法同 ChatAccessError）。
 */
export class WarrantyClaimAccessError extends Error {
  constructor(subject: "assignment" | "claim", id: string) {
    super(`warranty claim: ${subject} ${id} not available for this user`);
    this.name = "WarrantyClaimAccessError";
  }
}

/** raise 的前置不满足：Assignment 未 accepted（状态机还没走到质保阶段）。 */
export class AssignmentNotAcceptedError extends Error {
  constructor(assignmentId: string, status: string) {
    super(
      `assignment ${assignmentId} in status ${status} cannot raise a warranty claim`,
    );
    this.name = "AssignmentNotAcceptedError";
  }
}

/**
 * 不在质保期内：质保期已满、0 天 Category、没有 Category 快照的旧 Job、
 * status 是 accepted 但缺 acceptedAt（防御非法状态）都算。
 */
export class WarrantyPeriodEndedError extends Error {
  constructor(assignmentId: string) {
    super(`assignment ${assignmentId} is not within warranty`);
    this.name = "WarrantyPeriodEndedError";
  }
}

/** 同一 Assignment 已有挡住发起的 Claim（RAISE_BLOCKING_CLAIM_STATUSES，#1685）。 */
export class WarrantyClaimAlreadyOpenError extends Error {
  constructor(assignmentId: string) {
    super(`assignment ${assignmentId} already has an open warranty claim`);
    this.name = "WarrantyClaimAlreadyOpenError";
  }
}

/**
 * 该 Job 的 Guarantee 额度已用尽（#3647）：页面已隐藏发起入口（#3320），
 * Core 与页面共用 isGuaranteeExhausted 拒绝伪造 POST，不新建 Claim。
 */
export class GuaranteeExhaustedError extends Error {
  constructor(jobId: string) {
    super(`job ${jobId} has used up its guarantee allowance`);
    this.name = "GuaranteeExhaustedError";
  }
}

/** Claim 当前状态不允许这次操作（含 refused / timedOut 后不能再操作）。 */
export class WarrantyClaimStateError extends Error {
  constructor(claimId: string, reason: string) {
    super(`warranty claim ${claimId} does not allow this operation: ${reason}`);
    this.name = "WarrantyClaimStateError";
  }
}

/**
 * Guarantee 退款金额不合法（#331）：不是「元」的十进制字符串、解析失败
 *（负数、三位小数、1e3、全角数字……parseNzdToCents 只认两位小数的
 * ASCII 数字）、≤ 0 或超过上限。
 */
export class GuaranteeAmountError extends Error {
  /** 超额时该 Job 的剩余 Guarantee 额度（可能为 0，不会为负）；不超时不填。 */
  readonly remainingCents?: Cents;

  constructor(reason: string, remainingCents?: Cents) {
    super(`invalid guarantee amount: ${reason}`);
    this.name = "GuaranteeAmountError";
    this.remainingCents = remainingCents;
  }
}

/**
 * 超累计上限时随 GuaranteeAmountError 带出的剩余 Guarantee 额度
 *（#3444）：上限 − 已占用，占用超过上限时回 0（不为负）。内存与 PG
 * 两个实现共用这一个纯函数，页面显示的数和服务端校验用的是同一份。
 */
export function guaranteeRemaining(limit: Cents, occupied: Cents): Cents {
  return Math.max(0, limit - occupied);
}

/**
 * Guarantee 额度是否已用尽（#3647）：上限 − 已赔 ≤ 0。页面隐藏发起入口
 * 与 Core 拒绝 raise 用同一个函数，两处口径不会漂移。只看已赔金额
 *（guaranteePaidForJob），不含进行中返修费——进行中时 Claim 是
 * reassigned，已被 alreadyOpen 先挡。
 */
export function isGuaranteeExhausted(limit: Cents, paid: Cents): boolean {
  return guaranteeRemaining(limit, paid) <= 0;
}

/**
 * 返修单被指派者不合法（#458）：是原 Worker（正是拒绝 / 超时返修的那
 * 一位）、账号不存在（含形状不对的 id）或角色不是 Worker。三种情况用
 * 同一个错误（写法同 WarrantyClaimAccessError）。
 */
export class WarrantyRepairWorkerError extends Error {
  constructor(workerId: unknown, reason: string) {
    super(`cannot assign warranty repair to worker ${String(workerId)}: ${reason}`);
    this.name = "WarrantyRepairWorkerError";
  }
}

/**
 * 返修单另派的对象当前被 Ban（#3329）：与其它被指派者不合法的情况区分开，
 * 路由好给 workerId 字段挂「被禁用」的专用提示。Ban 理由仍不进错误信息
 * （不给 Operator 显示理由）；仍是 WarrantyRepairWorkerError 的子类，按
 * 类型不区分原因的既有判断照旧成立。
 */
export class WarrantyRepairWorkerBannedError extends WarrantyRepairWorkerError {
  constructor(workerId: unknown) {
    super(workerId, "is banned");
    this.name = "WarrantyRepairWorkerBannedError";
  }
}

/**
 * 同一 Job 的 Guarantee 累计赔付上限（#421）：jobId 加单 Job 上限
 * （ADR 0004 Consequences「设定赔付上限」，#332 平台出资复用）。#458
 * 起返修费与 Guarantee 退款共用这一个上限（占用 = 已赔 / 已出资 + 进行
 * 中返修单的返修费）。
 */
export interface GuaranteeCap {
  jobId: string;
  limit: Cents;
}

/** 返修单「进行中」的状态：返修费还占着额度（确认完成才转为出资）。 */
export const ACTIVE_WARRANTY_REPAIR_STATUSES: readonly WarrantyRepairStatus[] =
  ["assigned", "submitted"];

/**
 * 该 Job 已经发生的 Guarantee 赔付 / 出资合计（#421 / #458）：统计
 * GUARANTEE → REQUESTER:*（退款赔付）与 GUARANTEE → PAYABLE:*（平台
 * 出资返修，4b 完成返修时写入）的条目。参数同时接受已落账的
 * LedgerEntry 和待写入的 NewLedgerEntry（同一份过滤条件只在这里定义，
 * PG 侧 postgres-warranty-claim-store.ts 的 SQL 必须同步）。
 */
export function guaranteePaidForJob(
  entries: readonly Pick<LedgerEntry, "from" | "to" | "amount" | "jobId">[],
  jobId: string,
): Cents {
  let total: Cents = 0;
  for (const entry of entries) {
    if (
      entry.from === "GUARANTEE" &&
      (entry.to.startsWith("REQUESTER:") || entry.to.startsWith("PAYABLE:")) &&
      entry.jobId === jobId
    ) {
      total += entry.amount;
    }
  }
  return total;
}

/**
 * 该 Job 进行中（assigned / submitted）返修单占用的返修费合计（#458）：
 * 与 guaranteePaidForJob 相加就是该 Job 已占用的 Guarantee 额度。
 * 过滤条件只在这里定义，PG 侧的 SQL 必须同步。
 */
export function activeRepairFeesForJob(
  repairs: readonly Pick<WarrantyRepair, "jobId" | "fee" | "status">[],
  jobId: string,
): Cents {
  let total: Cents = 0;
  for (const repair of repairs) {
    if (
      repair.jobId === jobId &&
      ACTIVE_WARRANTY_REPAIR_STATUSES.includes(repair.status)
    ) {
      total += repair.fee;
    }
  }
  return total;
}

/** 金额输入长度上限（UTF-16 码元数）：超长串直接按非法拒绝，不进正则。 */
const MAX_GUARANTEE_INPUT_LENGTH = 32;

/**
 * 解析 Operator 填写的 Guarantee 退款金额（外部输入，#331）：输入是
 * 「元」的十进制字符串（如 "120.50"，与发布表单一致），返回整数分。
 * 0 < 结果 ≤ cap 才放行；其余一律抛 GuaranteeAmountError，调用方在
 * 抛错前不得产生任何副作用（不写库、不记账）。
 */
export function parseGuaranteeAmount(input: unknown, cap: Cents): Cents {
  if (typeof input !== "string") {
    throw new GuaranteeAmountError("must be a decimal string in NZD");
  }
  if (
    input.length > MAX_GUARANTEE_INPUT_LENGTH ||
    /[\u0000-\u001f\u007f]/.test(input)
  ) {
    throw new GuaranteeAmountError("must be a plain decimal string");
  }
  // trim 后解析：parseNzdToCents 只认 ^\d+(\.\d{1,2})?$，负数、科学计数、
  // 三位小数和全角数字都会被拒（返回 null）。
  const cents = parseNzdToCents(input.trim());
  if (cents === null) {
    throw new GuaranteeAmountError("not a valid NZD amount");
  }
  if (cents <= 0) {
    throw new GuaranteeAmountError("must be greater than zero");
  }
  if (cents > cap) {
    throw new GuaranteeAmountError(`must not exceed ${cap} cents`);
  }
  return cents;
}

/**
 * 校验 Claim 说明（外部输入，#355）：必须是 text 非空、不超过 500 字符、
 * 无控制字符与孤立代理项的 LocalizedText。失败抛 Error，调用方在抛错前
 * 不得产生任何副作用（不写库）。写法对齐 validateRejection
 *（acceptance.ts）与 validateChatBody（chat.ts）。
 */
export function validateClaimDescription(input: unknown): LocalizedText {
  if (typeof input !== "object" || input === null) {
    throw new Error("claim description must be an object");
  }
  const { text, lang } = input as { text?: unknown; lang?: unknown };
  if (typeof text !== "string") {
    throw new Error("claim description text must be a string");
  }
  if (text.length === 0 || text.trim().length === 0) {
    throw new Error("claim description must not be empty or blank");
  }
  if (text.length > MAX_CLAIM_DESCRIPTION_LENGTH) {
    throw new Error(
      `claim description must not exceed ${MAX_CLAIM_DESCRIPTION_LENGTH} characters`,
    );
  }
  // 单行文本：C0 控制字符（含 TAB、LF、CR、NUL）与 DEL 全部挡下，不做
  // CRLF 规范化，保证照原文保存（同 validateRejection）。NUL 必须挡掉：
  // PostgreSQL 的 text 和 jsonb 都不接受 NUL。
  if (/[\u0000-\u001f\u007f]/.test(text)) {
    throw new Error("claim description must not contain control characters");
  }
  // 孤立代理项不是合法字符：JSON 序列化会产出非法 UTF-8，pg 会拒
  //（写法同 validateChatBody）。
  for (const ch of text) {
    const code = ch.codePointAt(0);
    if (code !== undefined && code >= 0xd800 && code <= 0xdfff) {
      throw new Error("claim description must not contain lone surrogates");
    }
  }
  if (
    typeof lang !== "string" ||
    lang.length === 0 ||
    /[\u0000-\u001f\u007f]/.test(lang)
  ) {
    throw new Error(
      "claim description lang must be a non-empty string without control characters",
    );
  }
  return { text, lang };
}

export interface WarrantyClaimsDeps {
  clock: Clock;
  /**
   * 质保判断要读 Assignment（状态、双方、acceptedAt）和 Job（Category
   * 快照）；#458 指派要校验被指派者（getUser）；#1961 另派不派给被
   * Ban 的 Worker（activeBanFor，到期时间 ≤ now 算未 Ban）。
   * 通知收件人按 ADR 0007 展开（#2823 拆 2/3）：组织单的 requesterId
   * 是 orgId，要经 recipientsFor 查 Organization 与 Member。
   */
  repo: Pick<
    Repository,
    | "getAssignment"
    | "getJob"
    | "getUser"
    | "activeBanFor"
    // 发起前查该 Job 已赔合计（isGuaranteeExhausted，#3647）：按单读，
    // 查询次数不随全表分录数增长（#1101）
    | "listLedgerEntriesForJob"
    // 通知收件人展开（#2823 拆 2/3，recipientsFor）
    | "getOrganization"
    | "getOrganizationMember"
    | "listOrganizationMembers"
  >;
  store: WarrantyClaimStore;
  /** 质保期 Dispute 说明所附照片的上传（#1334）：与 marketplace 共用同一个照片存储。 */
  photos: PhotoStore;
  /**
   * 站内通知（#2823 拆 2/3）：可选——既有测试都没传，未注入时整段
   * 跳过。生产组装传 getServerNotifier()（只写站内，不发短信）。
   */
  notifier?: Notifier;
}

export interface WarrantyClaims {
  /**
   * Requester 在质保期内对自己 Job 的 accepted Assignment 提出 Claim。
   * 校验与权限判断都在写库之前完成；「质保期内」只在 raise 时检查，
   * 之后的步骤都不再看到期日（#355 验收 2）。该 Job 的 Guarantee 额度
   * 已用尽时同样拒绝（isGuaranteeExhausted，与页面隐藏入口共用，#3647）。
   */
  raise(
    requesterId: string,
    assignmentId: string,
    description: LocalizedText,
  ): Promise<WarrantyClaim>;
  /**
   * Requester 对自己质保期内、状态 refused / timedOut 的 Warranty Claim
   * 发起质保期 Dispute（#1334，GLOSSARY「Dispute」）：附说明与 0–5 张
   * 照片，按 Claim 记录（每个 Claim 至多一条，#432 决定 2A）。不改
   * Claim、Assignment 的状态，也不动账本。说明 / 照片的输入校验在命令
   * 层（validateDisputeRaiseInput）先完成，这里收到的已是合法形状；
   * Claim 归属、状态、质保期与「还没有 Dispute」的判断都在写库之前。
   * 不是该 Claim 的 Requester（含别的 Requester / Worker / Operator 传
   * 进来的场景，组织单比 orgId）抛 WarrantyClaimAccessError，不暴露
   * Claim 是否存在。
   */
  raiseDispute(
    requesterId: string,
    claimId: string,
    input: { statement: LocalizedText; photos: PhotoUpload[] },
  ): Promise<WarrantyDispute>;
  /**
   * Operator（普通运营或财务都能调，ADR 0006）对未结案的质保期 Dispute
   * 提交裁决（#1337，#432 决定 3）：refund（带退款金额，可以部分退，
   * 上限与 Guarantee 退款同一算法：workerPayableOnAcceptance(job.price,
   * assignment.variations)，金额解析复用 parseGuaranteeAmount）或
   * reject（不许带金额）。只记裁决（verdictKind / amountCents /
   * submittedBy / submittedAt），不改 Claim 状态、不写账本——结案要等
   * 财务确认（#1337 后续票）。上限两步都判（WAR-015）：单次上限在提交
   * 时判（parseGuaranteeAmount），累计上限（该 Job 已赔 / 已出资 +
   * 进行中返修占用 + 本次 ≤ jobCapFor）随 cap 交给 store 的原子写入
   * 预判，超出抛 GuaranteeAmountError；确认时的累计检查保留（提交与
   * 确认之间仍可能有返修费被指派，ADR 0005）。kind 白名单在命令层挡
   *（这里只收两种合法值）；Claim 不存在或 claimId 形状不对抛
   * WarrantyClaimAccessError（不暴露是否存在）；没有 Dispute、已提交
   * 过或已结案抛 WarrantyDisputeVerdictStateError。金额校验在写库前
   * 完成：被挡下时不落任何裁决。
   */
  submitDisputeVerdict(
    operatorId: string,
    claimId: string,
    input: { kind: WarrantyDisputeVerdictKind; amount?: unknown },
  ): Promise<WarrantyDispute>;
  /**
   * 财务 Operator 确认质保期 Dispute 的裁决（#1337 拆 4c-1 / 4c-2a，
   * 四眼原则 #1512 / #1608：确认人不能是提交人本人）。确认即结案：
   * 驳回裁决只写 confirmedBy / resolvedAt，不改 Claim 状态、不写账本，
   * 结案后 assignRepair 不再被这张 Dispute 拦下（#432 决定 4）；refund
   * 裁决在同一原子写入里把 Claim 流转为 guaranteed、写 Guarantee 两条
   * 账（金额 = 提交裁决时的 amountCents）与 Recovery 事件——Claim 已
   * 不是 refused / timedOut（如已被直接赔付）抛 WarrantyClaimStateError，
   * 同一 Job 的 Guarantee 累计上限装不下抛 GuaranteeAmountError，两种
   * 情况 Dispute 都不结案、账本不变。expectedSubmittedAt（防 ABA，
   * 写法同 rejectDisputeVerdict）：按调用方（页面）读到的那次提交确认，
   * 读到之后被驳回并重新提交的旧请求确认不了。Claim 不存在或 claimId
   * 形状不对抛 WarrantyClaimAccessError（不暴露是否存在）；没有
   * Dispute、还没提交、已结案或提交时刻对不上抛
   * WarrantyDisputeConfirmStateError；同一人（含提交人不明
   * 的记录）抛 DisputeSelfConfirmationError。
   */
  confirmDisputeVerdict(
    operatorId: string,
    claimId: string,
    expectedSubmittedAt: Date,
  ): Promise<WarrantyDispute>;
  /**
   * 财务 Operator 驳回质保期 Dispute 已提交、未结案的裁决（#3122 1/3，
   * GLOSSARY「Dispute」：被驳回则回到未裁决、可以重新提交）：清
   * verdictKind / amountCents / submittedBy / submittedAt 四列，Dispute
   * 回到待提交，原提交人或其他运营可重新提交、再由另一位财务确认结案
   *（#1337）；不改 Claim 状态、不写账本。expectedSubmittedAt（防 ABA，
   * 写法同 Job Dispute 的 confirmVerdict / rejectVerdict）：按调用方
   * 读到的提交驳回，读到之后被驳回并重新提交的旧请求驳回不了。四眼
   * 原则（#1512 / #1608，与确认同一条规则）：驳回人不能是提交人本人，
   * 同一人抛 DisputeSelfConfirmationError。Claim 不存在或 claimId 形状
   * 不对抛 WarrantyClaimAccessError（不暴露是否存在）；没有 Dispute、
   * 还没提交、已结案或提交时刻对不上抛 WarrantyDisputeRejectStateError。
   */
  rejectDisputeVerdict(
    operatorId: string,
    claimId: string,
    expectedSubmittedAt: Date,
  ): Promise<WarrantyDispute>;
  /** 原 Worker 接受 Claim：open → accepted。 */
  accept(workerId: string, claimId: string): Promise<WarrantyClaim>;
  /** 原 Worker 拒绝 Claim：open → refused（之后由 Operator 处理，#331）。 */
  refuse(workerId: string, claimId: string): Promise<WarrantyClaim>;
  /**
   * 原 Worker 提交返修：accepted → repairSubmitted。input 必填（#2926，
   * UAT R4 G4）：照片 1–5 张必填（形状逐张 isPhotoUpload）、说明选填
   * （给了按 validateDisputeStatement 同一规则校验）；不合法时抛错，
   * Claim 仍是 accepted、不上传任何照片（校验全部通过后才上传）。照片
   * 走与完工凭证同一个照片存储，先上传再流转。
   */
  submitRepair(
    workerId: string,
    claimId: string,
    input: { note?: LocalizedText; photos: PhotoUpload[] },
  ): Promise<WarrantyClaim>;
  /**
   * 被指派的新 Worker 提交另派返修（#459，4b）：返修单 assigned →
   * submitted，Claim 保持 reassigned、等 Requester 确认。只有返修单上的
   * 新 Worker 能调（原 Worker、别的 Worker 都按 AccessError 拒，不暴露
   * Claim / 返修单是否存在）。
   */
  submitAssignedRepair(
    workerId: string,
    claimId: string,
  ): Promise<WarrantyRepair>;
  /**
   * Requester 确认返修完成：repairSubmitted → closed；reassigned（另派
   * 返修，#459）且返修单已 submitted 时确认关闭 Claim、返修单变
   * completed 并在同一事务里记返修费两条账（见 confirmAssignedRepair）。
   */
  confirm(requesterId: string, claimId: string): Promise<WarrantyClaim>;
  /**
   * Operator（财务，ADR 0006）对 refused / timedOut 的 Claim 用 Guarantee
   * 退款（#331）：平台资金赔付 Requester、原 Worker 产生等额 Recovery，
   * 只记账不发起真实退款（决定 2A，#24 接支付网关后再做）。金额由
   * Operator 填写（「元」的十进制字符串），上限
   * workerPayableOnAcceptance(job.price, assignment.variations)。
   */
  guarantee(
    operatorId: string,
    claimId: string,
    amount: unknown,
  ): Promise<WarrantyClaim>;
  /**
   * 财务 Operator（ADR 0006）对 refused / timedOut 的 Claim 指派另一名
   * Worker 返修（#458，#332 决定 4A）：Claim 变为 reassigned、落一张
   * 返修单（status assigned）；指派只占用 Guarantee 累计额度、不记账
   *（返修费在 Requester 确认后入账，4b）。返修费由 Operator 填写
   *（「元」的十进制字符串，复用 parseGuaranteeAmount），上限与 Guarantee
   * 退款同一算法：workerPayableOnAcceptance(job.price,
   * assignment.variations)。被指派者当前被 Ban（#1961，到期时间
   * ≤ now 算未 Ban）时抛 WarrantyRepairWorkerBannedError（#3329，仍是
   * WarrantyRepairWorkerError 的子类），理由不进错误信息。
   */
  assignRepair(
    operatorId: string,
    claimId: string,
    workerId: string,
    fee: unknown,
  ): Promise<WarrantyClaim>;
  /**
   * 财务 Operator（ADR 0006）取消还没提交的另派返修单（#758，#460 决定
   * Q1 = A）：返修单 assigned → cancelled（写 endedAt）、Claim 退回指派
   * 前的 refused / timedOut（按 closedAt 推导），不记账、不退款。只有
   * `assigned` 能取消——`submitted` 的返修单已干完活等 Requester 确认，
   * 取消会牵扯给新 Worker 付钱，不在范围。取消人 id 记到返修单的
   * `cancelledBy`（#884）。返回取消后的返修单。
   */
  cancelRepair(operatorId: string, claimId: string): Promise<WarrantyRepair>;
  /** refused / timedOut 的 Claim，留给 #331 / #332 的 Operator 处理。 */
  listPending(): Promise<WarrantyClaim[]>;
  /**
   * 运营后台的 Claim 队列（#1544）：OPERATOR_QUEUE_CLAIM_STATUSES 里的
   * 四种状态（refused / timedOut / reassigned / recoveryEscalated）。
   * 只读，不做权限判断——两档
   * Operator 都能看（ADR 0006），门禁在路由的 requireOperator。
   */
  listOperatorQueue(): Promise<WarrantyClaim[]>;
  /**
   * 「全部」视图（#2950，方案 B）：所有状态的 Claim 一次列出（只读的
   * 历史浏览入口），排序同 store 的插入顺序。不做权限判断——两档
   * Operator 都能看（ADR 0006），门禁在路由的 requireOperator。
   */
  listAllForOperator(): Promise<WarrantyClaim[]>;
  /**
   * 运营后台的 Claim 详情（#1544）：Claim 加它的最新一张返修单（没有时
   * 不带 repair）；Claim 不存在返回 undefined。
   */
  getForOperator(
    claimId: string,
  ): Promise<{ claim: WarrantyClaim; repair?: WarrantyRepair } | undefined>;
}

function errorNameOf(error: unknown): string {
  return error instanceof Error ? error.name : typeof error;
}

/**
 * Claim 站内通知的发送骨架（#2823 拆 2/3）：事件的 kind 与字段形状是
 * #2850 定义的四个 warranty* kind，与 Dispute 的两个 kind 不同，不能
 * 复用 publishDisputeToEach。骨架一致：先落库再通知（调用方保证），
 * 每次 publish 单独 try/catch，失败只记一条日志（kind 与 claimId，
 * 不带 userId 与错误文本），不往外抛——通知失败绝不能变成命令失败
 * （confirmAssignedRepair 在通知前已动账）。
 */
async function notifyClaimRecipients(
  notifier: Notifier | undefined,
  claimId: string,
  event: NotificationEvent,
  userIds: ReadonlyArray<string>,
): Promise<void> {
  if (notifier === undefined) {
    return;
  }
  for (const userId of userIds) {
    try {
      await notifier.publish(userId, event);
    } catch (error) {
      console.error(`notification ${event.kind} ${claimId}: ${errorNameOf(error)}`);
    }
  }
}

/**
 * Requester 一侧的收件人现查（#2823 拆 2/3，ADR 0007）：组织单的
 * claim.requesterId 是 orgId，必须经 recipientsFor 展开（个人发本人、
 * Organization 发发布 Member 或管理员），不能直接发给 orgId。查收件人
 * 失败与 publish 失败同样只记日志、不往外抛，一条都不发。
 */
async function notifyRequesterSide(
  notifier: Notifier | undefined,
  repo: WarrantyClaimsDeps["repo"],
  claim: Pick<WarrantyClaim, "id" | "requesterId" | "jobId">,
  event: NotificationEvent,
): Promise<void> {
  if (notifier === undefined) {
    return;
  }
  let recipients: readonly string[] = [];
  try {
    recipients = await recipientsFor({ repo }, claim.requesterId, claim.jobId);
  } catch (error) {
    console.error(`notification ${event.kind} ${claim.id}: ${errorNameOf(error)}`);
    return;
  }
  await notifyClaimRecipients(notifier, claim.id, event, recipients);
}

export function createWarrantyClaims(deps: WarrantyClaimsDeps): WarrantyClaims {
  const { clock, repo, store, photos, notifier } = deps;

  /** 读出 Claim 并校验操作者身份；不存在或不是本人按同一个错误拒绝。 */
  async function requireClaim(
    claimId: string,
    userId: string,
    role: "requester" | "worker",
  ): Promise<WarrantyClaim> {
    const claim = await store.get(claimId);
    const owner = role === "requester" ? claim?.requesterId : claim?.workerId;
    if (claim === undefined || owner !== userId) {
      throw new WarrantyClaimAccessError("claim", claimId);
    }
    return claim;
  }

  /** 条件更新 + 并发兜底：前置状态不满足（含已被并发推进）按状态错误拒绝。 */
  async function move(
    claim: WarrantyClaim,
    expected: readonly WarrantyClaimStatus[],
    update: WarrantyClaimUpdate,
  ): Promise<WarrantyClaim> {
    const next = await store.transition(claim.id, expected, update);
    if (next === undefined) {
      throw new WarrantyClaimStateError(
        claim.id,
        `no longer in ${expected.join(" / ")} (concurrently advanced)`,
      );
    }
    return next;
  }

  /**
   * 单 Job 上限 = Job 价格 + 已批准 Variation（workerPayableOnAcceptance，
   * ADR 0004：Worker 到手价）——Guarantee 退款、另派返修费与质保期
   * Dispute 的退款裁决共用这一个算法。读不到 Job / Assignment（外键下
   * 不该发生）按上限 0 拒绝，fail-closed。这里只算单次上限：累计上限
   *（该 Job 已赔合计 + 本次 ≤ 上限）在 store 的原子写入里判断（#421），
   * 不能在 core 里先读账本（ADR 0005）。
   */
  async function jobCapFor(claim: WarrantyClaim): Promise<Cents> {
    const job = await repo.getJob(claim.jobId);
    const assignment = await repo.getAssignment(claim.assignmentId);
    return job === undefined || assignment === undefined
      ? 0
      : workerPayableOnAcceptance(job.price, assignment.variations);
  }

  /**
   * Requester 确认另派返修（#459，#332 决定 3A）：Claim reassigned →
   * closed、返修单 submitted → completed，同一事务里记两条账——平台
   * Guarantee 出资付新 Worker 返修费（GUARANTEE → PAYABLE:<新workerId>，
   * 与 #331 同一 Guarantee 科目），原 Worker 产生等额 Recovery
   *（RECOVERY:<原workerId> → GUARANTEE，ADR 0004 边界 3：不从原 Worker
   * 的 PAYABLE 预扣）。GUARANTEE 一出一进净 0。closedAt 写确认时刻
   *（decided：状态变 closed 时 closedAt 表示这次关闭，超时时刻不保留）。
   */
  async function confirmAssignedRepair(claim: WarrantyClaim): Promise<WarrantyClaim> {
    const repair = await store.getRepairByClaim(claim.id);
    if (repair === undefined || repair.status !== "submitted") {
      throw new WarrantyClaimStateError(
        claim.id,
        repair === undefined
          ? "has no repair assigned"
          : `repair in status ${repair.status}`,
      );
    }
    const at = clock.now();
    const entries: NewLedgerEntry[] = [
      {
        at,
        from: "GUARANTEE",
        to: `PAYABLE:${repair.workerId}`,
        amount: repair.fee,
        jobId: claim.jobId,
        memo: `Repair fee payout for warranty claim ${claim.id} to worker ${repair.workerId}`,
      },
      {
        at,
        from: `RECOVERY:${claim.workerId}`,
        to: "GUARANTEE",
        amount: repair.fee,
        jobId: claim.jobId,
        memo: `Recovery for reassigned repair on warranty claim ${claim.id}`,
      },
    ];
    const next = await store.completeRepair(
      claim.id,
      { status: "closed", closedAt: at },
      entries,
      // cause 由确认前的 Claim 推（写入会覆盖 closedAt，事后读不出）：
      // 推法同 releaseRepair——closedAt 有值说明指派前是 timedOut
      {
        cause: claim.closedAt === undefined ? "refused" : "timedOut",
        source: "reassignedRepair",
        at,
      },
    );
    if (next === undefined) {
      throw new WarrantyClaimStateError(
        claim.id,
        "no longer reassigned with a submitted repair (concurrently confirmed)",
      );
    }
    // 关闭（上面已动账）后通知做返修的新 Worker：assignedRepair 标记
    // 让跳转走返修单一侧（#2823 拆 2/3）。
    await notifyClaimRecipients(notifier, claim.id, {
      kind: "warrantyClaimClosed",
      jobId: claim.jobId,
      assignmentId: claim.assignmentId,
      claimId: claim.id,
      assignedRepair: true,
    }, [repair.workerId]);
    // Recovery 已随上面同一原子写入记入原 Worker 名下（#3516）：发一条
    // warrantyRecoveryRecorded（复用直接 guarantee 的 kind 与文案，事件
    // 只带 id、不写金额），排在 warrantyClaimClosed 之后。另派时
    // （assignRepair）还没有 Recovery，不发；Claim 只会关闭一次，天然只
    // 发一条，不用进程内去重。
    await notifyClaimRecipients(notifier, claim.id, {
      kind: "warrantyRecoveryRecorded",
      jobId: claim.jobId,
      assignmentId: claim.assignmentId,
      claimId: claim.id,
    }, [claim.workerId]);
    return next;
  }

  return {
    async raise(requesterId, assignmentId, description) {
      // 先做完所有校验（纯函数），再碰存储：被挡下时不留任何写入
      const normalized = validateClaimDescription(description);
      const assignment = await repo.getAssignment(assignmentId);
      if (assignment === undefined || assignment.requesterId !== requesterId) {
        throw new WarrantyClaimAccessError("assignment", assignmentId);
      }
      if (assignment.status !== "accepted") {
        throw new AssignmentNotAcceptedError(assignmentId, assignment.status);
      }
      // acceptedAt 是可选列：合法流转下 accepted 必有，防御非法状态也按
      // 不在质保期内拒绝（#355 Watch out）。组织单的 requesterId 是
      // organizationId（ADR 0007）：core 只比较传入值，onBehalfOf 的解析
      // 在 commands 层（#356）。
      const job = await repo.getJob(assignment.jobId);
      if (
        assignment.acceptedAt === undefined ||
        !isWithinWarranty(
          assignment.acceptedAt,
          job?.category?.warrantyDays,
          clock.now(),
        )
      ) {
        throw new WarrantyPeriodEndedError(assignmentId);
      }
      // 挡住发起的状态集合比「未结」多 reassigned（#1685）：另派期间
      // 不能再发起新 Claim。按 Assignment 全量拉回再过滤（PG 只发一条
      // SQL），findOpenByAssignment 的语义保持旧集合不动。
      const existing = await store
        .listByAssignment(assignmentId)
        .then((claims) =>
          claims.find((claim) =>
            RAISE_BLOCKING_CLAIM_STATUSES.includes(claim.status),
          ),
        );
      if (existing !== undefined) {
        throw new WarrantyClaimAlreadyOpenError(assignmentId);
      }
      // Guarantee 额度用尽拒绝发起（#3647，方案 A）：与页面隐藏入口
      // 共用 isGuaranteeExhausted，口径一致。上限与 jobCapFor 同一算法
      //（workerPayableOnAcceptance，ADR 0004）；已赔合计按单读账本。
      // 只拒绝发起、不动钱，此处先读账本与赔付时 store 原子写入里的
      // 累计检查（ADR 0005「core 不先读账本」针对的是赔付时的原子上
      // 限）不冲突：并发下同时发起的两张 Claim 至多让一次赔付越过
      // 上限，赔付时 store 的 cap 仍兜底。
      const cap =
        job === undefined
          ? 0
          : workerPayableOnAcceptance(job.price, assignment.variations);
      const paid = guaranteePaidForJob(
        await repo.listLedgerEntriesForJob(assignment.jobId),
        assignment.jobId,
      );
      if (isGuaranteeExhausted(cap, paid)) {
        throw new GuaranteeExhaustedError(assignment.jobId);
      }
      // 并发下两张 Claim 可能同时通过上面的检查，insert 撞 partial
      // unique index（内存实现里是同步检查）时转成同一个错误
      const claim = await store.insert({
        assignmentId,
        jobId: assignment.jobId,
        requesterId,
        workerId: assignment.workerId,
        description: normalized,
        status: "open",
        raisedAt: clock.now(),
      });
      // 落库成功后通知原 Worker（#2823 拆 2/3）；失败只记日志
      await notifyClaimRecipients(notifier, claim.id, {
        kind: "warrantyClaimRaised",
        jobId: claim.jobId,
        assignmentId: claim.assignmentId,
        claimId: claim.id,
      }, [claim.workerId]);
      return claim;
    },

    async raiseDispute(requesterId, claimId, input) {
      // 校验全部完成（归属、状态、质保期、未重复）后才碰存储：被挡下时
      // 不上传照片、不写记录（失败路径不留副作用）。
      // claimId 是不可信输入：形状不合法（含非字符串，如 Symbol——拼进
      // 错误消息的模板字符串会抛 TypeError）直接按 not found 拒，消息里
      // 不插值原始值。
      if (!isPlausibleId(claimId)) {
        throw new WarrantyClaimAccessError("claim", "<invalid>");
      }
      const claim = await store.get(claimId);
      // 归属判断只比 Claim 存的 requesterId（组织单存的是 orgId，ADR
      // 0007）：onBehalfOf 的成员关系解析在命令层（requesterIdFor），到
      // 这里传进来的已是解析后的实际 requesterId。与 requireClaim 的
      // requester 分支同一写法。
      if (claim === undefined || claim.requesterId !== requesterId) {
        throw new WarrantyClaimAccessError("claim", claimId);
      }
      // 只有 refused / timedOut 能发起（#432）：Worker 没有返修、
      // Operator 还没处理的状态。其余状态（含已经 guaranteed / closed）
      // 一律按状态错误拒绝。
      if (claim.status !== "refused" && claim.status !== "timedOut") {
        throw new WarrantyClaimStateError(
          claimId,
          `in status ${claim.status}`,
        );
      }
      // 「质保期内」按发起 Dispute 那一刻判断（#432 决定 2A）：与发起
      // Claim 用同一个判定，从 Assignment 的 acceptedAt 起算。acceptedAt
      // 是可选列：合法流转下 refused / timedOut 必有，防御非法状态也按
      // 不在质保期内拒绝。
      const assignment = await repo.getAssignment(claim.assignmentId);
      const job =
        assignment === undefined
          ? undefined
          : await repo.getJob(assignment.jobId);
      if (
        assignment?.acceptedAt === undefined ||
        !isWithinWarranty(
          assignment.acceptedAt,
          job?.category?.warrantyDays,
          clock.now(),
        )
      ) {
        throw new WarrantyPeriodEndedError(claim.assignmentId);
      }
      const existing = await store.getDisputeByClaim(claimId);
      if (existing !== undefined) {
        throw new WarrantyDisputeAlreadyExistsError(claimId);
      }
      // 先上传照片再写记录：写记录失败时最多多出几张没有记录引用的照片，
      // 不会出现记录里引用了不存在照片的半个状态（失败降级顺序照
      // Disputes 的 recordRaise，#427 decided）。
      const photoRefs: string[] = [];
      for (const photo of input.photos) {
        photoRefs.push(await putPhoto(photos, photo));
      }
      // 并发下两次发起可能同时通过上面的检查，insertDispute 撞 claim_id
      // 的唯一约束（内存实现里是同步检查）时转成同一个错误
      return store.insertDispute({
        claimId,
        assignmentId: claim.assignmentId,
        jobId: claim.jobId,
        raisedBy: requesterId,
        raisedAt: clock.now(),
        statement: input.statement,
        photoRefs,
      });
    },

    async submitDisputeVerdict(operatorId, claimId, input) {
      // claimId 是不可信输入：形状不合法（含非字符串，如 Symbol——拼进
      // 错误消息的模板字符串会抛 TypeError）直接按 not found 拒，消息里
      // 不插值原始值（写法同 raiseDispute）。
      if (!isPlausibleId(claimId)) {
        throw new WarrantyClaimAccessError("claim", "<invalid>");
      }
      // Operator 不是 Claim 当事人：只按 id 读，不存在时与当事人操作一样
      // 用 AccessError 拒（不向调用方暴露 id 是否存在）。
      const claim = await store.get(claimId);
      if (claim === undefined) {
        throw new WarrantyClaimAccessError("claim", claimId);
      }
      // 只有「已发起且未提交、未结案」的 Dispute 能收裁决（#1337）：
      // 状态检查在写库之前完成。这里只做前置提示，最终判定在 store 的
      // 条件写入里（并发下财务确认 / 另一次提交撞车时由存储层拦下）。
      const dispute = await store.getDisputeByClaim(claimId);
      if (dispute === undefined) {
        throw new WarrantyDisputeVerdictStateError(claimId, "has no dispute");
      }
      if (dispute.resolvedAt !== undefined) {
        throw new WarrantyDisputeVerdictStateError(claimId, "already resolved");
      }
      if (dispute.submittedAt !== undefined) {
        throw new WarrantyDisputeVerdictStateError(claimId, "already submitted");
      }
      // 校验全部完成后才写库（金额非法 / 超上限不留任何裁决）：refund
      // 的金额只在这里做格式与 > 0 的快速校验（parseGuaranteeAmount，
      // 上限放开到最大安全整数——#3320：单次超上限与累计超额都走 store
      // 带剩余额度的同一个错误，路由才能把具体剩余金额显示在报错里）；
      // reject 不许带金额——amount_cents 只在 refund 时有值，带了的输入
      // 直接拒。累计上限随 cap 交给 store 的原子写入判（WAR-015：提交
      // 时按当前占用预判，超出抛带 remainingCents 的 GuaranteeAmountError，
      // 路由回 400 金额错误，不再等财务确认才 409；确认时的累计检查
      // 保留——提交与确认之间仍可能有返修费被指派，ADR 0005）。
      let amountCents: Cents | undefined;
      let cap: GuaranteeCap | undefined;
      if (input.kind === "refund") {
        const limit = await jobCapFor(claim);
        amountCents = parseGuaranteeAmount(
          input.amount,
          assertCents(Number.MAX_SAFE_INTEGER),
        );
        cap = { jobId: claim.jobId, limit };
      } else if (input.amount !== undefined) {
        throw new GuaranteeAmountError(
          "reject verdict must not carry an amount",
        );
      }
      // 条件写入：并发下另一名 Operator 已提交或财务已确认时拿回
      // undefined，转成同一个状态错误，原记录不变。
      const updated = await store.submitDisputeVerdict(
        dispute.id,
        {
          kind: input.kind,
          amountCents,
          submittedBy: operatorId,
          submittedAt: clock.now(),
        },
        cap,
      );
      if (updated === undefined) {
        throw new WarrantyDisputeVerdictStateError(
          claimId,
          "no longer open for a verdict (concurrently submitted or resolved)",
        );
      }
      return updated;
    },

    async confirmDisputeVerdict(operatorId, claimId, expectedSubmittedAt) {
      // claimId 是不可信输入：形状不合法（含非字符串，如 Symbol——拼进
      // 错误消息的模板字符串会抛 TypeError）直接按 not found 拒（写法同
      // submitDisputeVerdict）；Operator 只按 id 读，不存在时一样用
      // AccessError 拒（不向调用方暴露 id 是否存在）。
      if (!isPlausibleId(claimId)) {
        throw new WarrantyClaimAccessError("claim", "<invalid>");
      }
      const claim = await store.get(claimId);
      if (claim === undefined) {
        throw new WarrantyClaimAccessError("claim", claimId);
      }
      // 只有「已提交、未结案」的 Dispute 能确认（#1337 拆 4c-1）：状态
      // 检查在写库之前完成，这里只做前置提示，权威判定在 store 的条件
      // 写入里（并发下另一名财务先确认时由存储层拦下）。
      const dispute = await store.getDisputeByClaim(claimId);
      if (dispute === undefined) {
        throw new WarrantyDisputeConfirmStateError(claimId, "has no dispute");
      }
      if (dispute.resolvedAt !== undefined) {
        throw new WarrantyDisputeConfirmStateError(claimId, "already resolved");
      }
      if (dispute.submittedAt === undefined) {
        throw new WarrantyDisputeConfirmStateError(
          claimId,
          "has no submitted verdict",
        );
      }
      // 按调用方（页面）读到的那次提交确认（#3185 2/2，防 ABA，写法同
      // rejectDisputeVerdict）：传入的提交时刻与刚读到的不等（读到之后
      // 已被驳回并重新提交）时直接拒绝——不进存储层，Dispute、Claim
      // 状态与账本都不动。放在四眼与 Claim 状态检查之前：过期的旧页面
      // 拿到的是提交时刻冲突，不是 403 或别的状态错误。
      if (dispute.submittedAt.getTime() !== expectedSubmittedAt.getTime()) {
        throw new WarrantyDisputeConfirmStateError(
          claimId,
          "verdict was resubmitted after it was read",
        );
      }
      // 退款结案（4c-2a）：同一原子写入里结 Dispute、把 Claim 流转为
      // guaranteed、写 Guarantee 两条账与 Recovery 事件（验收标准 1）。
      // 快速检查（权威判定在 store 的原子写入里）：Claim 必须仍在
      // refused / timedOut（guarantee 的前置状态，验收标准 2）——已被
      // 直接赔付成 guaranteed 的不再接受退款确认；金额缺失 fail-closed
      // 按状态错误拒（正常提交路径一定写金额）。
      const at = clock.now();
      let refund: ConfirmDisputeRefund | undefined;
      if (dispute.verdictKind === "refund") {
        if (claim.status !== "refused" && claim.status !== "timedOut") {
          throw new WarrantyClaimStateError(
            claimId,
            `in status ${claim.status}`,
          );
        }
        if (dispute.amountCents === undefined) {
          throw new WarrantyDisputeConfirmStateError(
            claimId,
            "refund verdict has no amount",
          );
        }
        // 单次上限在这里读 Job / Assignment 算（与 guarantee 同一算法
        // jobCapFor），累计上限在 store 的原子写入里判（#421，ADR 0005）。
        const jobCap = await jobCapFor(claim);
        // 两条账与 guarantee 的同一对：平台 Guarantee 赔给 Requester
        //（组织单 requesterId 存的就是 orgId），原 Worker 产生等额
        // Recovery，不从 PAYABLE 预扣（ADR 0004 边界 3）；金额用提交
        // 裁决时记下的 amountCents，确认时不再解析。
        refund = {
          claimId: claim.id,
          expected: ["refused", "timedOut"],
          update: { status: "guaranteed" },
          entries: [
            {
              at,
              from: "GUARANTEE",
              to: `REQUESTER:${claim.requesterId}`,
              amount: dispute.amountCents,
              jobId: claim.jobId,
              memo: `Guarantee payout for warranty claim ${claim.id}`,
            },
            {
              at,
              from: `RECOVERY:${claim.workerId}`,
              to: "GUARANTEE",
              amount: dispute.amountCents,
              jobId: claim.jobId,
              memo: `Recovery for warranty claim ${claim.id}`,
            },
          ],
          cap: { jobId: claim.jobId, limit: jobCap },
          recoveryEvent: { cause: claim.status, source: "guarantee", at },
        };
      }
      // 四眼原则（#1512，#1608）快速检查：确认人不能是提交人，提交人不
      // 明（submittedBy 为空）也拒（fail-closed）。这里按刚读到的记录
      // 省掉后面的条件写入；权威判断在存储层的原子操作里，记录是旧快照
      // 时由下面的重读分支兜住（写法同 dispute.ts 的 confirmVerdict）。
      // 驳回结案（4c-1）不带 refund，只写确认留痕。
      if (
        dispute.submittedBy === undefined ||
        dispute.submittedBy === operatorId
      ) {
        throw new DisputeSelfConfirmationError(claimId);
      }
      // expectedSubmittedAt 用调用方（页面）读到的那次提交时刻（#3185
      // 2/2，防 ABA）：上面的快速检查只按刚读到的记录放行，core 读完到
      // 写入之间 Dispute 被驳回并重新提交时，旧确认请求在存储层拿 0 行、
      // 走下面的重读分支转成状态错误，不会按旧裁决结案。
      const confirmed = await store.confirmDispute(
        dispute.id,
        {
          confirmedBy: operatorId,
          expectedSubmittedAt,
          resolvedAt: at,
        },
        refund,
      );
      if (confirmed === undefined) {
        // 存储层拒绝：已结案（终局）、还没提交、并发下同时确认、提交
        // 时刻对不上（读到之后被驳回并重新提交，expectedSubmittedAt
        // 没命中），或四眼原则。后面的只有读到的记录是旧快照时才会走
        // 到这里（上面的快速检查已经放行），重读一次区分——路由按
        // error.name 把它和「状态不允许」分开映射，不能笼统抛状态错误。
        const latest = await store.getDisputeByClaim(claimId);
        if (latest?.submittedBy === operatorId) {
          throw new DisputeSelfConfirmationError(claimId);
        }
        throw new WarrantyDisputeConfirmStateError(
          claimId,
          "verdict is not pending confirmation (concurrently submitted or resolved)",
        );
      }
      // 退款裁决确认（WAR-038，#3328）：同一个原子写入记了 Recovery，与
      // guarantee 一样在写入成功后通知原 Worker；驳回结案（refund 为
      // undefined，没有 Recovery）不发。失败只记日志，不影响确认结果。
      if (refund !== undefined) {
        await notifyClaimRecipients(notifier, claim.id, {
          kind: "warrantyRecoveryRecorded",
          jobId: claim.jobId,
          assignmentId: claim.assignmentId,
          claimId: claim.id,
        }, [claim.workerId]);
      }
      return confirmed;
    },

    async rejectDisputeVerdict(operatorId, claimId, expectedSubmittedAt) {
      // claimId 是不可信输入：形状不合法（含非字符串，如 Symbol——拼进
      // 错误消息的模板字符串会抛 TypeError）直接按 not found 拒（写法同
      // confirmDisputeVerdict）；Operator 只按 id 读，不存在时一样用
      // AccessError 拒（不向调用方暴露 id 是否存在）。
      if (!isPlausibleId(claimId)) {
        throw new WarrantyClaimAccessError("claim", "<invalid>");
      }
      const claim = await store.get(claimId);
      if (claim === undefined) {
        throw new WarrantyClaimAccessError("claim", claimId);
      }
      // 只有「已提交、未结案」的 Dispute 能驳回（#3122 1/3）：状态检查
      // 在写库之前完成，这里只做前置提示，权威判定在 store 的条件写入
      // 里（并发下另一名财务先确认时由存储层拦下）。
      const dispute = await store.getDisputeByClaim(claimId);
      if (dispute === undefined) {
        throw new WarrantyDisputeRejectStateError(claimId, "has no dispute");
      }
      if (dispute.resolvedAt !== undefined) {
        throw new WarrantyDisputeRejectStateError(claimId, "already resolved");
      }
      if (dispute.submittedAt === undefined) {
        throw new WarrantyDisputeRejectStateError(
          claimId,
          "has no submitted verdict",
        );
      }
      // 按读到的那次提交驳回（#3122 1/3，防 ABA，写法同 dispute.ts 的
      // rejectVerdict）：传入的提交时刻与刚读到的不等（读到之后已被
      // 驳回并重新提交，或读的就是旧快照）时直接拒绝——不进存储层，
      // 裁决四列不动。
      if (dispute.submittedAt.getTime() !== expectedSubmittedAt.getTime()) {
        throw new WarrantyDisputeRejectStateError(
          claimId,
          "verdict was resubmitted after it was read",
        );
      }
      // 四眼原则（#1512，#1608）快速检查：驳回人不能是提交人（与确认
      // 同一条规则）。这里按刚读到的记录省掉后面的条件写入；权威判断
      // 在存储层的原子操作里，记录是旧快照时由下面的重读分支兜住。
      if (dispute.submittedBy === operatorId) {
        throw new DisputeSelfConfirmationError(claimId);
      }
      const rejected = await store.rejectDisputeVerdict(dispute.id, {
        rejectedBy: operatorId,
        expectedSubmittedAt,
        // 驳回时刻由门面按 clock 传入（#3242）：留痕里的 rejectedAt 与
        // 其他写操作同一时钟口径。
        rejectedAt: clock.now(),
      });
      if (rejected === undefined) {
        // 存储层拒绝：已结案（终局）、还没提交、提交时刻对不上（并发下
        // 先被驳回并重新提交 / 先被确认），或四眼原则。最后一种只有读到
        // 的记录是旧快照时才会走到这里（上面的快速检查已经放行），重读
        // 一次区分——路由按 error.name 把它和「状态不允许」分开映射，
        // 不能笼统抛状态错误。
        const latest = await store.getDisputeByClaim(claimId);
        if (latest?.submittedBy === operatorId) {
          throw new DisputeSelfConfirmationError(claimId);
        }
        throw new WarrantyDisputeRejectStateError(
          claimId,
          "verdict is not pending confirmation (concurrently submitted or resolved)",
        );
      }
      return rejected;
    },

    async accept(workerId, claimId) {
      const claim = await requireClaim(claimId, workerId, "worker");
      if (claim.status !== "open") {
        throw new WarrantyClaimStateError(claimId, `in status ${claim.status}`);
      }
      const next = await move(claim, ["open"], {
        status: "accepted",
        respondedAt: clock.now(),
      });
      await notifyRequesterSide(notifier, repo, next, {
        kind: "warrantyClaimResponded",
        jobId: claim.jobId,
        claimId: next.id,
        accepted: true,
      });
      return next;
    },

    async refuse(workerId, claimId) {
      const claim = await requireClaim(claimId, workerId, "worker");
      if (claim.status !== "open") {
        throw new WarrantyClaimStateError(claimId, `in status ${claim.status}`);
      }
      const next = await move(claim, ["open"], {
        status: "refused",
        respondedAt: clock.now(),
      });
      await notifyRequesterSide(notifier, repo, next, {
        kind: "warrantyClaimResponded",
        jobId: claim.jobId,
        claimId: next.id,
        accepted: false,
      });
      return next;
    },

    async submitRepair(workerId, claimId, input) {
      const claim = await requireClaim(claimId, workerId, "worker");
      if (claim.status !== "accepted") {
        throw new WarrantyClaimStateError(claimId, `in status ${claim.status}`);
      }
      // 返修凭证（#2926）必填。input 不是对象时先显式挡下（抛
      // /repair photos/ 校验错误），否则 undefined / null 会以读属性的
      // TypeError 冒出来。校验放在 requireClaim 与状态检查之后、上传
      // 之前：不合法时抛错，Claim 仍是 accepted，一张照片都不会上传
      // （先校验再写库，不留孤儿照片）。
      if (typeof input !== "object" || input === null) {
        throw new Error("repair photos must be an array");
      }
      const photosToUpload = validateRepairPhotos(input.photos);
      const repairNote =
        input.note !== undefined ? validateDisputeStatement(input.note) : undefined;
      // 先上传照片再流转：流转失败时最多多出几张没有记录引用的照片，
      // 不会出现记录引用了不存在照片的半个状态（写法同 raiseDispute，
      // #427 decided 的失败降级顺序）。
      const repairPhotoRefs: string[] = [];
      for (const photo of photosToUpload) {
        repairPhotoRefs.push(await putPhoto(photos, photo));
      }
      const next = await move(claim, ["accepted"], {
        status: "repairSubmitted",
        repairSubmittedAt: clock.now(),
        repairPhotoRefs,
        ...(repairNote !== undefined ? { repairNote } : {}),
      });
      await notifyRequesterSide(notifier, repo, next, {
        kind: "warrantyRepairSubmitted",
        jobId: claim.jobId,
        claimId: next.id,
      });
      return next;
    },

    async submitAssignedRepair(workerId, claimId) {
      const claim = await store.get(claimId);
      const repair = await store.getRepairByClaim(claimId);
      // 不是被指派者（原 Worker、别的 Worker）或 Claim / 返修单不存在，
      // 一律同一个 AccessError：不向调用方暴露 id 是否存在。
      if (
        claim === undefined ||
        repair === undefined ||
        repair.workerId !== workerId
      ) {
        throw new WarrantyClaimAccessError("claim", claimId);
      }
      if (claim.status !== "reassigned" || repair.status !== "assigned") {
        throw new WarrantyClaimStateError(
          claimId,
          `claim in status ${claim.status}, repair in status ${repair.status}`,
        );
      }
      const submitted = await store.submitRepair(repair.id, clock.now());
      if (submitted === undefined) {
        throw new WarrantyClaimStateError(
          claimId,
          "repair no longer assigned (concurrently submitted)",
        );
      }
      // 返回值是返修单：Requester 一侧与 jobId 用上面读到的 claim 取
      await notifyRequesterSide(notifier, repo, claim, {
        kind: "warrantyRepairSubmitted",
        jobId: claim.jobId,
        claimId: claim.id,
      });
      return submitted;
    },

    async confirm(requesterId, claimId) {
      const claim = await requireClaim(claimId, requesterId, "requester");
      if (claim.status === "reassigned") {
        // 另派返修的确认（#459，4b）：返修单必须已 submitted，Claim 才能关
        return confirmAssignedRepair(claim);
      }
      if (claim.status !== "repairSubmitted") {
        throw new WarrantyClaimStateError(claimId, `in status ${claim.status}`);
      }
      const next = await move(claim, ["repairSubmitted"], {
        status: "closed",
        closedAt: clock.now(),
      });
      // 关闭后通知做返修的原 Worker（另派分支在 confirmAssignedRepair
      // 里发给返修单上的新 Worker，assignedRepair: true）
      await notifyClaimRecipients(notifier, next.id, {
        kind: "warrantyClaimClosed",
        jobId: claim.jobId,
        assignmentId: claim.assignmentId,
        claimId: next.id,
        assignedRepair: false,
      }, [claim.workerId]);
      return next;
    },

    async guarantee(operatorId, claimId, amount) {
      // Operator 不是 Claim 当事人：只按 id 读，不存在时与当事人操作一样
      // 用 AccessError 拒（不向调用方暴露 id 是否存在）。
      const claim = await store.get(claimId);
      if (claim === undefined) {
        throw new WarrantyClaimAccessError("claim", claimId);
      }
      if (claim.status !== "refused" && claim.status !== "timedOut") {
        throw new WarrantyClaimStateError(claimId, `in status ${claim.status}`);
      }
      // 校验全部完成后才写库（金额非法 / 超上限不留任何写入）。
      // parseGuaranteeAmount 只做单次快速拒绝，累计上限（该 Job 已赔
      // 合计 + 本次 ≤ 上限）在 store 的原子写入里判断（#421），不能在
      // core 里先读账本（ADR 0005）。
      const jobCap = await jobCapFor(claim);
      const cents = parseGuaranteeAmount(amount, jobCap);
      const at = clock.now();
      // 两条账（决定 3）：平台 Guarantee 资金赔给 Requester；原 Worker 产生
      // 等额 Recovery（RECOVERY:<workerId> 的负余额即未结，不从 PAYABLE:
      // 预扣，ADR 0004 边界 3）。GUARANTEE 一出一进净 0，平台实际垫付 =
      // GUARANTEE + RECOVERY:* 的余额。真实退款等 #24 接支付网关。
      const entries: NewLedgerEntry[] = [
        {
          at,
          from: "GUARANTEE",
          to: `REQUESTER:${claim.requesterId}`,
          amount: cents,
          jobId: claim.jobId,
          memo: `Guarantee payout for warranty claim ${claim.id}`,
        },
        {
          at,
          from: `RECOVERY:${claim.workerId}`,
          to: "GUARANTEE",
          amount: cents,
          jobId: claim.jobId,
          memo: `Recovery for warranty claim ${claim.id}`,
        },
      ];
      // 状态流转 + 记账一次原子完成；不更新 respondedAt / closedAt
      //（timedOut 已有的 closedAt 是超时时刻，覆盖会丢）。并发下第二次
      // 走到这里拿回 undefined，按状态错误拒绝。cap 让 store 在同一次
      // 原子写入里检查同一 Job 的累计赔付（#421）。执行 Operator 记在
      // guaranteedBy（R5-19），不进分录 memo。
      const next = await store.transitionWithEntries(
        claim.id,
        ["refused", "timedOut"],
        { status: "guaranteed", guaranteedBy: operatorId },
        entries,
        { jobId: claim.jobId, limit: jobCap },
        // cause = 赔付前的状态（上面已校验只会是 refused / timedOut）：
        // 赔付后 Claim 变 guaranteed 且不写时间列，事后读表推不出
        { cause: claim.status, source: "guarantee", at },
      );
      if (next === undefined) {
        throw new WarrantyClaimStateError(
          claim.id,
          "no longer in refused / timedOut (concurrently guaranteed)",
        );
      }
      // Recovery 已记入原 Worker 名下（WAR-038，#3328）：原子写入成功后
      // 才通知，失败只记日志（notifyClaimRecipients 内部兜住），不能让
      // 通知失败把赔付变成命令失败。claim.workerId 是原 Worker，不是
      // 另派返修的 Worker。
      await notifyClaimRecipients(notifier, claim.id, {
        kind: "warrantyRecoveryRecorded",
        jobId: claim.jobId,
        assignmentId: claim.assignmentId,
        claimId: claim.id,
      }, [claim.workerId]);
      return next;
    },

    async assignRepair(operatorId, claimId, workerId, fee) {
      // 与 guarantee 同一套读法：Operator 不是当事人，只按 id 读，不存在
      // 时同样用 AccessError 拒（不向调用方暴露 id 是否存在）。
      const claim = await store.get(claimId);
      if (claim === undefined) {
        throw new WarrantyClaimAccessError("claim", claimId);
      }
      if (claim.status !== "refused" && claim.status !== "timedOut") {
        throw new WarrantyClaimStateError(claimId, `in status ${claim.status}`);
      }
      // Claim 有未结案（resolvedAt 为空）的质保期 Dispute 时不能另派返修
      // （#432 决定 4）：Dispute 还没定性，另派等于替 Operator 定了
      // 「驳回」；结案的（驳回结案）不拦，另派恢复可用（#1337 决定 2）。
      // 这里只是前置提示，最终判定在 store 的原子写入里（与状态检查同
      // 处，ADR 0005），并发下发起 Dispute 与指派撞车时由存储层拦下。
      const dispute = await store.getDisputeByClaim(claimId);
      if (dispute !== undefined && dispute.resolvedAt === undefined) {
        throw new WarrantyClaimStateError(
          claimId,
          "has an unresolved warranty dispute",
        );
      }
      // 被指派者必须是另一名 Worker：原 Worker（Claim 存的 workerId）正是
      // 拒绝 / 超时的那位；账号不存在（getUser 对形状不对的 id 返回
      // undefined，不会冒成数据库错误）或角色不是 Worker 都不行。
      if (workerId === claim.workerId) {
        throw new WarrantyRepairWorkerError(
          workerId,
          "is the original worker of this claim",
        );
      }
      const assignee = await repo.getUser(workerId);
      if (assignee === undefined) {
        throw new WarrantyRepairWorkerError(workerId, "not found");
      }
      if (assignee.role !== "worker") {
        throw new WarrantyRepairWorkerError(
          workerId,
          `has role ${assignee.role}`,
        );
      }
      // 被 Ban 的 Worker 不能接另派返修（#1961，#1493 决定 7）：生效中
      // 的 Ban 就拒（到期时间 ≤ now 算未 Ban，到期或解除后照常可指派）。
      // Ban 理由不进错误信息（不给 Operator 显示理由）；用专用的子类
      // （#3329），路由按 workerId 字段挂「被禁用」的专用提示，与其它
      // 原因的通用提示分开。
      if ((await repo.activeBanFor(workerId, clock.now())) !== null) {
        throw new WarrantyRepairWorkerBannedError(workerId);
      }
      // 校验全部完成后才写库（同 guarantee）：金额只在这里做格式与 > 0 的
      // 快速校验（parseGuaranteeAmount 的上限放开到最大安全整数——#3448：
      // 剩余额度不会超过单 Job 上限，所以超过上限的金额一定也超过剩余
      // 额度，统一交给 store 在事务里判断（ADR 0005），core 另读一次
      // 占用来显示，数字会和判定时用的不一致）；累计上限（已赔 / 已出资
      // + 进行中占用 + 本次 ≤ 上限）在 store 的原子写入里判断，超额抛带
      // remainingCents 的 GuaranteeAmountError（#421 / ADR 0005）。
      const jobCap = await jobCapFor(claim);
      const cents = parseGuaranteeAmount(
        fee,
        assertCents(Number.MAX_SAFE_INTEGER),
      );
      const next = await store.assignRepair(
        claim.id,
        ["refused", "timedOut"],
        { status: "reassigned" },
        {
          claimId: claim.id,
          jobId: claim.jobId,
          workerId,
          fee: cents,
          status: "assigned",
          assignedBy: operatorId,
          assignedAt: clock.now(),
        },
        { jobId: claim.jobId, limit: jobCap },
      );
      if (next === undefined) {
        throw new WarrantyClaimStateError(
          claim.id,
          "no longer in refused / timedOut (concurrently reassigned), another claim on the same assignment blocks reassignment, or the claim got an unresolved warranty dispute",
        );
      }
      // 另派成功后告诉发单方（WAR-046，#3664）：平台已安排其他工人返修。
      // 参数只有 jobId、claimId，不带金额（ADR 0004）；原 Worker 不收这条
      //（它的通知是上面 confirm 时的 warrantyRecoveryRecorded），另派
      // Worker 也不收（到确认才有 warrantyClaimClosed）。门禁、被指派者
      // 校验与状态冲突的抛错都在写库之前，被拒时天然不发；通知失败只在
      // notifyRequesterSide 里记日志，不能回滚已写库的另派。
      await notifyRequesterSide(notifier, repo, next, {
        kind: "warrantyRepairReassigned",
        jobId: next.jobId,
        claimId: next.id,
      });
      return next;
    },

    async cancelRepair(operatorId, claimId) {
      // 与 assignRepair 同一套读法：Operator 不是当事人，只按 id 读，
      // 不存在时同样用 AccessError 拒（不向调用方暴露 id 是否存在）。
      // operatorId 只用于留痕（操作者身份由 commands 层的会话保证）。
      const claim = await store.get(claimId);
      if (claim === undefined) {
        throw new WarrantyClaimAccessError("claim", claimId);
      }
      if (claim.status !== "reassigned") {
        throw new WarrantyClaimStateError(claimId, `in status ${claim.status}`);
      }
      const repair = await store.getRepairByClaim(claimId);
      if (repair === undefined || repair.status !== "assigned") {
        throw new WarrantyClaimStateError(
          claimId,
          repair === undefined
            ? "has no repair assigned"
            : `repair in status ${repair.status}`,
        );
      }
      const released = await store.releaseRepair(
        repair.id,
        "cancelled",
        clock.now(),
        operatorId,
      );
      if (released === undefined) {
        throw new WarrantyClaimStateError(
          claimId,
          "repair no longer assigned (concurrently released)",
        );
      }
      return released;
    },

    listPending() {
      return store.listByStatuses(["refused", "timedOut"]);
    },

    listOperatorQueue() {
      return store.listByStatuses(OPERATOR_QUEUE_CLAIM_STATUSES);
    },

    listAllForOperator() {
      return store.listByStatuses(ALL_WARRANTY_CLAIM_STATUSES);
    },

    async getForOperator(claimId) {
      const claim = await store.get(claimId);
      if (claim === undefined) {
        return undefined;
      }
      const repair = await store.getRepairByClaim(claimId);
      return repair === undefined ? { claim } : { claim, repair };
    },
  };
}

const HOUR_MS = 3600_000;

/**
 * NZ 本地日期（YYYY-MM-DD）是否工作日：周一到周五，且非 NZ 全国性
 * 公共假日（#330 决定周一到周五，#336 加上假日扣除；假日判定见
 * nz-public-holidays.ts）。
 */
function isWorkDay(dayKey: string): boolean {
  const [year, month, day] = dayKey.split("-").map(Number);
  const weekday = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
  return weekday >= 1 && weekday <= 5 && !isNzPublicHoliday(dayKey);
}

/** NZ 本地某天 00:00 对应的 UTC 时刻。NZ 的夏令时切换都在凌晨 2–3 点，00:00 必然存在。 */
function nzMidnight(dayKey: string): Date {
  const utc = nzLocalToUtc(dayKey, "00:00");
  if (utc === null) {
    // 时区数据异常才可能走到：宁可失败也不给出错误的截止时刻。
    throw new Error(`cannot resolve NZ midnight of ${dayKey}`);
  }
  return utc;
}

/**
 * 工作日截止时刻（#330 决定 A，#336 扣假日）：从 from 起，只累计落在
 * NZ 周一到周五且非全国性公共假日（nz-public-holidays.ts）的时长，
 * 累计满 days×24 小时的那一刻。周末或假日提出时从下一个工作日 00:00
 *（NZ）开始计。例：周五 15:00 提出 → 下周五 15:00（中间无假日时）；
 * 周六提出 → 下周五 24:00（即周六 00:00）。NZ 的夏令时切换都在周日
 * 凌晨，工作日内不换偏移，逐日累计的差值就是墙钟差。
 */
export function addWorkingDays(from: Date, days: number): Date {
  let remainingMs = days * 24 * HOUR_MS;
  let dayKey = localDayKey(from);
  let cursor = from;
  // 周末提出：跳到下周一 00:00（NZ）才开始计
  while (!isWorkDay(dayKey)) {
    dayKey = addDays(dayKey, 1);
    cursor = nzMidnight(dayKey);
  }
  // 逐日累计：每天可用时长是「当天已计起点到次日 00:00」的差值
  for (;;) {
    const dayStart = nzMidnight(dayKey);
    const startMs = Math.max(cursor.getTime(), dayStart.getTime());
    const dayEnd = nzMidnight(addDays(dayKey, 1));
    if (isWorkDay(dayKey)) {
      const availableMs = dayEnd.getTime() - startMs;
      if (remainingMs <= availableMs) {
        return new Date(startMs + remainingMs);
      }
      remainingMs -= availableMs;
    }
    dayKey = addDays(dayKey, 1);
    cursor = dayEnd;
  }
}

/**
 * 5 个工作日超时规则（#355 验收 3）：Claim 提出满 5 个工作日仍没有
 * 提交返修（status 还是 open 或 accepted）时标为 timedOut。注入
 * createMarketplace 的 dueRules，在 advanceToNow 的 exclusive("advance")
 * 锁里执行——规则内部不能再调 repo.exclusive，否则死锁。每条 Claim
 * 单独 try/catch：一条失败不拖垮其他 Claim（安全与部署约定）；日志只
 * 写 claim id 与错误类型，不打 description（可能含隐私）与 error.message。
 */
export function warrantyClaimTimeoutRule(deps: {
  store: WarrantyClaimStore;
}): (now: Date) => Promise<void> {
  return async (now: Date) => {
    const claims = await deps.store.listByStatuses(["open", "accepted"]);
    for (const claim of claims) {
      try {
        const dueAt = addWorkingDays(claim.raisedAt, WARRANTY_CLAIM_WORKING_DAYS);
        if (now.getTime() >= dueAt.getTime()) {
          // 前置状态条件（仍是 open / accepted 才改）防并发推进。
          // timedOutAt（#3319）与 closedAt 同笔写入：closedAt 会在之后的
          // 确认 / 赔付里被覆盖，超时时刻靠它保留。
          await deps.store.transition(claim.id, ["open", "accepted"], {
            status: "timedOut",
            closedAt: now,
            timedOutAt: now,
          });
        }
      } catch (error) {
        const errorName = error instanceof Error ? error.name : typeof error;
        console.error(
          `warranty claim timeout failed for claim ${claim.id}: ${errorName}`,
        );
      }
    }
  };
}

/**
 * 另派返修单的 5 个工作日超时规则（#758，#460 决定 Q1 = A）：返修单从
 * 指派起满 5 个工作日仍是 assigned（新 Worker 没提交返修）时标为
 * timedOut，Claim 在同一次写入里退回指派前的 refused / timedOut，返修费
 * 额度随之释放。submitted 的不超时（等的是 Requester 确认）。同样注入
 * createMarketplace 的 dueRules、在 advanceToNow 的 exclusive("advance")
 * 锁里执行——规则内部不能再调 repo.exclusive，否则死锁。每张返修单单独
 * try/catch（同上）；日志只写返修单 id 与错误类型。
 */
export function warrantyRepairTimeoutRule(deps: {
  store: WarrantyClaimStore;
}): (now: Date) => Promise<void> {
  return async (now: Date) => {
    const repairs = await deps.store.listRepairsByStatuses(["assigned"]);
    for (const repair of repairs) {
      try {
        const dueAt = addWorkingDays(
          repair.assignedAt,
          WARRANTY_CLAIM_WORKING_DAYS,
        );
        if (now.getTime() >= dueAt.getTime()) {
          // 前置条件（返修单仍 assigned、Claim 仍 reassigned）在
          // releaseRepair 的原子写入里重判，防并发推进。
          await deps.store.releaseRepair(repair.id, "timedOut", now);
        }
      } catch (error) {
        const errorName = error instanceof Error ? error.name : typeof error;
        console.error(
          `warranty repair timeout failed for repair ${repair.id}: ${errorName}`,
        );
      }
    }
  };
}
