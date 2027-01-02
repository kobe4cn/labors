// 按角色收口的命令门面（#75，#7 决定「授权」）：loader / action 先用
// requireUser / requireRole 拿到会话用户，再从这里取命令。约定：
// - 操作者 id 一律取自会话里的 user.id，调用方传不进来（publishJob 的
//   输入里即使夹带 requesterId / publishedBy 也会被覆盖），不信任表单。
// - 角色映射：requester → publishJob（可选以 Organization 名义）/ accept /
//   changeJobPrice（可选以 Organization 名义，#390）/ abandonTopUp（#2293，
//   放弃自己单上 pending 的补付，可选以 Organization 名义）/ cancelJob
//   （可选以 Organization 名义，#389）/ reject（可选以 Organization 名义）/
//   rateWorker（#590，给自己已可评 Assignment 的 Worker 打 1–5 分，可选
//   以 Organization 名义）/
//   approveVariation / rejectVariation（#401，批准 / 拒绝自己单上待批准
//   的 Variation，可选以 Organization 名义）/
//   escalateDispute（#549，返工提交证据后把单子交 Operator 终裁，可选
//   以 Organization 名义）/
//   raiseWarrantyClaim（可选以 Organization 名义）/
//   raiseWarrantyDispute（#1334，对自己质保期内 refused / timedOut 的
//   Claim 发起质保期 Dispute，可选以 Organization 名义）/
//   confirmWarrantyRepair（可选以 Organization 名义）/
//   markWorker / unmarkWorker / listWorkerMarks（#874，把 Worker 加入
//   Favorite / Block 或取消标记、查 owner 名下的标记；#740 起可选以
//   Organization 名义——#3662 收紧：Org Admin 可改、撤全部企业标记，
//   普通 Member 只能改、撤自己做的，企业名义记标记人（#3708）；目标
//   不是 Worker 账号 404、kind 非法 400、越权改撤 403）；
//   registerOrganization / addOrganizationMember /
//   removeOrganizationMember / listOrganizationJobs（Organization 名下的
//   Job，按页取）/ listOrganizationWorkerMarks（读企业名下的 Favorite /
//   Block，#3918）；worker → grab / checkIn / submitCompletionEvidence /
//   raiseDispute（#657 起可附说明与 0–5 张照片，带 input 时需接
//   disputes，不带 input 的旧调用照旧不写记录）/ proposeVariation
//   （#399，checkedIn 的自己单上提出 Variation）/
//   withdrawAfterRejectedVariation（#403 拆 1/2，最后一条 Variation
//   被拒后免责退出）/ abandonAssignment（#631 拆 2/4，Worker
//   Abandonment 的命令层接入）/ rateRequester（#587，给自己已可评
//   Assignment 的 Requester 打 1–5 分）/ myRating（#589，读自己这张单
//   已打的分，只返回数字不带 Rating 对象）/ acceptWarrantyClaim /
//   refuseWarrantyClaim /
//   submitWarrantyRepair / submitAssignedWarrantyRepair（#459，另派
//   返修单上的新 Worker 提交）/ getJobContact（#508，本单的街道、
//   suburb、city、postcode 和电话）/ getJobAddress（#800，同规则但
//   只要地址四字段，不查电话）/ getJobRequesterRating（#592，可见
//   Job 的 Requester 评分汇总 { average, count }）/
//   listOpenJobsWithRequesterRating（#490，可抢列表逐张带 Requester
//   评分聚合，按 requesterId 去重查询；#744 起 waiting 行带 opensAt）/
//   getJobOpenPhase（#744，waiting 的可见 Job 回开放时刻 priorityUntil，
//   其余 undefined）；operator → advanceToNow / submitDisputeVerdict
//   （#424，资金类裁决的提交，两种 Operator 权限都能调，#22 决定 2A）/
//   orderDisputeRework（#548，Rework 裁决，两种 Operator 权限都能调，
//   立即退回返工、不动钱）/ resolveNoShowAppeal（#2691，No-show 误判
//   裁定，两种 Operator 权限都能调，不动钱不写账，ADR 0006）/
//   submitWarrantyDisputeVerdict（#1337，质保
//   期 Dispute 的 refund / reject 裁决，只留痕不写账，两种 Operator
//   权限都能调，ADR 0006）/
//   banWorker / unbanWorker / listWorkersWithBan /
//   searchWorkersWithBan / workerBanHistory
//   （#1938，Ban 处理，ADR 0006：普通运营与财务都能下 Ban、附理由
//   提前解除、查列表（含 #3805 的按搜索词筛）与历史；core 校验理由与
//   到期时间，抛的
//   WorkerBanError 原样透传，#1939 的页面按 code 映射提示）；
//   财务 Operator（operatorPermission = "finance"）→ runPayout /
//   listPayouts / previewPayout / getPayoutBatch / listPayoutLines（#1309，
//   只读查询）/ recordPayoutLineResult / recordPayoutBatchResult（#1440，
//   登记转账结果即写账本，操作者记录为会话用户；core 抛的
//   PayoutResultInputError / PayoutLineNotFoundError /
//   PayoutLineAlreadySettledError 原样抛出）/ listPayoutLineResults
//   （#1440，只读查询）/ getLedger / grantAdditionalBonus（#1018，发放即写
//   账本）/ assignWarrantyRepair（#458，另派
//   Worker 返修，同走 warrantyClaims 参数）/ cancelWarrantyRepair（#758，
//   取消还没提交的另派返修单，同走 warrantyClaims 参数）/
//   confirmWarrantyDisputeVerdict（#1337 拆 4c-1，确认质保期 Dispute 的
//   裁决即结案，同走 warrantyClaims 参数）/
//   rejectWarrantyDisputeVerdict（#3122 拆 1/3，驳回质保期 Dispute 已
//   提交的裁决、清裁决四列回待提交，同走 warrantyClaims 参数）/
//   confirmDisputeVerdict（#424，同走 disputes 参数）/
//   listRecoveries / writeOffRecovery / collectRecovery /
//   markRecoveryCollecting（#1025，Recovery 处理，ADR 0012）/
//   listRegistrableRefundEntries / registerExternalRefund（#2134，
//   网关外退款登记，ADR 0018）/ voidGatewayRefund（#2345，作废
//   failed / canceled 的网关退款）/
//   recordGuaranteeOfflineTransfer（#3057，Guarantee 线下转账登记）——这些资金命令只有
//   财务权限能调，普通运营（含未设权限）和其他角色一律 403，
//   advanceToNow 两种 Operator 权限都能调（ADR 0006，
//   operator_permission 列见 #216）；getJob / listOpenJobs /
//   getAssignment 所有登录用户都可调，其中 getJob / listOpenJobs 返回的
//   地址按查看者裁剪（#164：Grab 前只给 Suburb 和城市；送达 suburb /
//   city 在「Worker 浏览开放中的 Job」时可见，ADR 0019，见
//   app/core/job-view.ts），getAssignment 按查看者裁剪定位、照片与备注
//   （#167、#236，见 app/core/assignment-view.ts）；Organization 名下
//   工单对 Member（含管理员）返回完整数据（#1135，成员关系实时查）。
//   Worker 查 Job 额外按
//   可见性过滤（#387，ADR 0009）：listOpenJobs 只返回可见 Job，getJob /
//   grab 对不可见的 Job 分别返回 undefined / 404（与 Job 不存在一致，
//   不泄露原因），本单 Worker 例外（Grab 后即使改了 Service Area 仍能
//   看到自己那张单）；Operator / Requester 不受影响——查不到 suburb 的
//   Job 在 Operator 端照常可见。待付款 / 支付失败的 Job 对 Worker 同样
//   按不存在处理（#581）：不出现在可抢列表，getJob / grab 返回
//   undefined / 404（这两种状态的 Job 不会有 Assignment，本单 Worker
//   例外不适用）。Worker 缺 Job 所需有效 Credential 时，该 Job 同样
//   不出现在可抢列表（#718，口径与 #624 的 Grab 门槛一致）：但 getJob
//   仍能取到（详情页直开可见），grab 照旧被拒（credentialMissing）。
//   被 Requester 标为 Block 的 Worker 看不到 TA 的 Job（#874，ADR 0009：
//   按不存在处理，不向 Worker 透露被 Block）：不出现在可抢列表、getJob /
//   grab 与不存在同样 undefined / 404，本单 Worker 例外（自己已接下的
//   那一单仍可见，#738 的决定）；Requester / Operator 不受影响。
//   Favorite 专属期内其他 Worker 同口径（#742，判定在 marketplace 的
//   openPhaseAccessFor，列表走批量版 openPhaseAccessForJobs（#2474），
//   mark 查询与 Block 共用）：非 Favorite 看不到、
//   grab 404；Priority Window 内的 waiting 仍可见（列表 / 详情不藏），
//   但 Grab 被拒 openPhase（#1049）；本单 Worker 例外同样适用。
//   getJobContact 只有 Worker 能调（#508）：
//   本单 Worker 在 Acceptance 前、Dispute 未结案时拿到地址与联系电话
//   （电话按 #10 人的决定取 publishedBy / requester 用户），其余情况
//   undefined（不泄露原因），其他角色 403。联系方式是敏感数据，
//   disputes 是必需依赖（#576）：没传时本单 Worker 也一律 undefined。
//   getJobAddress（#800）可见规则与之完全相同，但只返回地址四字段、
//   不查电话（详情页 #577 任何时候都不下发电话）。
//   getJobRequesterRating 同样只有 Worker 能调（#592）：可见性判定与
//   getJob 一致（不可见与不存在同样 undefined，先判可见再查评分），
//   返回 { average, count } 两个字段，不带评分人。
// - 以 Organization 名义发布 / 验收 / 打回（#250，ADR 0007）：调用方传
//   onBehalfOf: orgId，命令层校验 id 形状并实时查成员关系（每次查库，
//   不缓存——被移除的 Member 立即被拒），实际 requesterId 是 orgId、
//   publishedBy 是会话用户。commandsFor 的第三个参数 organizations 不传
//   时（#9 的决定，现有路由都是两参调用）这些操作一律 403，组织管理
//   命令同样 403。
// - Warranty Claim 的命令（#356 五个 + #458 assignWarrantyRepair + #459
//   submitAssignedWarrantyRepair + #758 cancelWarrantyRepair + #1334 raiseWarrantyDispute + #1337
//   submitWarrantyDisputeVerdict（普通运营与财务都能调）+ #1337 拆 4c-1
//   confirmWarrantyDisputeVerdict（只有财务能调）+ #3122 拆 1/3
//   rejectWarrantyDisputeVerdict（只有财务能调；驳回与确认同一条四眼
//   规则——提交人本人不能驳回自己的提交））走
//   第四个参数 warrantyClaims（服务端从
//   getServerWarrantyClaims() 拿）：
//   不传时一律 403；#331 的直接退款入口 guaranteeWarrantyClaim 已由 #1984
//   删除，Operator 只能经质保期 Dispute 的提交与另一位财务的确认退款；core 抛的错（WarrantyClaimAccessError、描述校验错）
//   照 raiseDispute 的先例原样抛出，不在这层转 403——Assignment / Claim
//   级的当事人判断在 core。
// - Dispute 的六个命令（#424 资金类两个，#548 Rework 一个，#549 Requester
//   交终裁一个，#2395 驳回一个，#2691 No-show 误判裁定一个）走第五个
//   参数 disputes（服务端从
//   getServerDisputes() 拿）：submitDisputeVerdict、orderDisputeRework 与
//   resolveNoShowAppeal 两种 Operator 权限都能调（#22 决定 2A；No-show
//   裁定不动钱，ADR 0006），confirmDisputeVerdict 与
//   rejectDisputeVerdict 只有财务权限能调（denyIfNotFinance；驳回与确认
//   同一条四眼规则——提交人本人不能驳回自己的提交），escalateDispute
//   只有 Requester 能调（返工提交证据后交 Operator 终裁）；不传时一律
//   403。core 抛的错
//   （DisputeVerdictError、DisputeStateError，以及四眼原则的
//   DisputeSelfConfirmationError——提交人本人确认或驳回自己的资金类
//   裁决，#1512 / #1608 / #2395）同样原样抛出。
//   getJob 也读 disputes 做地址裁剪（#426）：Dispute 结案
//   （resolvedAt 已设）后本单 Worker 只剩 Suburb 和城市；不传时
//   不查记录，行为与接之前一致。getJobContact 则必须传 disputes
//   （#576）：不传时一律 undefined，不跳过结案检查。getJobAddress（#800）
//   与 getJobContact 同一条必需依赖，也不接 disputes 就不下发。
// - Assignment 聊天的两个命令（#105）走第六个参数 chat（服务端从
//   getServerChat() 拿）：listChatMessages 所有角色可调（能不能看由核心
//   canViewAssignment 判定：本单 Requester / Worker 与 Operator，其余
//   403），sendChatMessage 只有 Requester / Worker 能调（denyIfNot，
//   Operator 一律 403）；不传 chat 时两者一律 403。core 抛的错在这层
//   映射：ChatAccessError → 403、ChatReadOnlyError（已 accepted）→ 409、
//   validateChatBody 失败 → 400（普通 Error，不先校验会变成 500）。
// - 调了不属于自己角色的命令抛 data(null, {status:403})，与 requireRole
//   一致。403 只在这一层抛，app/core 保持纯 TS（ADR 0005）；core 的
//   Organization 错误也在这层映射成 4xx（见 organizationErrorResponse）。
import { data } from "react-router";

import {
  type AdditionalBonus,
  AdditionalBonusWorkerNotFoundError,
  isAdditionalBonusDuplicateError,
  isAdditionalBonusInputError,
} from "../core/additional-bonus";
import { assignmentViewFor } from "../core/assignment-view";
import {
  ChatAccessError,
  ChatReadOnlyError,
  validateChatBody,
  type Chat,
  type ChatMessage,
} from "../core/chat";
import {
  DisputeVerdictError,
  type DisputeRecord,
  type Disputes,
  type MoneyVerdictKind,
  validateDisputeRaiseInput,
} from "../core/dispute";
import {
  isPlausibleSetupIntentId,
  isValidOrgId,
  isPlausibleUserId,
} from "../core/ids";
import type { LedgerEntry } from "../core/ledger";
import type { EquipmentId } from "../core/equipment";
import type { Cents } from "../core/money";
import type { PayoutPreviewLine } from "../core/payout-batch";
import type {
  PayoutBatchResultDetailed,
  PayoutLineResultWithWorker,
} from "../core/payout-result";
import { jobViewFor, jobViewForOpenJobBrowsing } from "../core/job-view";
import {
  GrabRejectedError,
  isPaymentLimitExceededError,
  RequesterMarkWorkerNotFoundError,
  type GrabRejectedCode,
  type Marketplace,
  type PublishJobInput,
  type RecoverySummary,
  type ReliabilityDetail,
  type WorkerBanWriteResult,
} from "../core/marketplace";
import type { ActiveBan, WorkerBanEvent } from "../core/worker-ban-state";
// 发布时间窗的只读校验返回类型（#3754，JOB-023）：确认步骤透传用的。
import type { PublishTimeWindowRejection } from "../core/publish-time-window";
// #746：多个不能 Grab 的原因只显示一个——展示优先级的取舍在纯函数里，
// 命令层（grabBlockerFor / grab）负责把原因收集全后交给它取一个。
import { primaryGrabBlocker } from "../core/grab-eligibility";
// submitWarrantyRepair 的照片输入类型（#2802）：core 校验形状与张数，
// 这层只透传。
import type { PhotoUpload } from "../core/marketplace/context";
import type { IdentityVerificationStore } from "../core/identity-verification";
import { workRightsStatusFrom } from "../worker/work-rights-status";
// 可抢列表排序（#3088）：命令层的分页方法与路由 loader 共用同一份纯
// 函数，两边顺序一致（STR-017：先排序再切页）。
import { sortOpenJobs, type JobSort } from "../worker/open-job-sort";
import { visaCoversJob } from "../core/work-rights";
import { localDayKey } from "../i18n/datetime";
import type {
  Organizations,
  OrganizationWorkerMarkRow,
} from "../core/organization";
import {
  LastOrganizationAdminError,
  OrganizationAdminRequiredError,
  OrganizationMemberNotFoundError,
  OrganizationValidationError,
  PaymentMethodChangedError,
  PaymentMethodSetupRejectedError,
  PhoneNotRegisteredError,
  RequesterRoleRequiredError,
} from "../core/organization";
import type {
  Assignment,
  Job,
  JobStatus,
  // OpenJobCandidate 是 browseOpenJobs 交给同步 pick 的窄列候选（#3360，
  // #3365）：分页版在 pick 里对它做全部过滤与排序。
  OpenJobCandidate,
  LocalizedText,
  Organization,
  OrganizationMember,
  OrganizationMemberRole,
  PaymentMethodSummary,
  Payout,
  PayoutBatchLine,
  PayoutBatchLineForExport,
  PayoutLineResult,
  // RegistrableRefundEntry 是待登记退款分录的类型（#2134）：命令门面只
  // 复用它的类型，错误类型 RefundRegistrationError 原样抛给调用方。
  RegistrableRefundEntry,
  User,
  UserRole,
} from "../core/ports";
import { OrganizationMemberExistsError } from "../core/ports";
import type {
  RequesterMark,
  RequesterMarkKind,
} from "../core/ports/open-phase";
// OpenPhaseAccess 是类型（hidden / waiting / open，#742）：全量版判定在
// marketplace.openPhaseAccessFor，这里只复用返回值的类型。判定本体
// openPhaseAccess 是纯函数、不带大表（#3365）：分页版在只读快照事务的
// 同步 pick 里逐张调。
import type { OpenPhaseAccess } from "../core/open-phase-access";
import { openPhaseAccess } from "../core/open-phase-access";
// TierMemo 是请求内的 Tier 缓存格类型（#1050）：格子由命令函数局部
// 新建，判定仍走 marketplace（tierForWorkerOnce）。
import type { TierMemo } from "../core/tier";
// RecoveryAction 是已落库的处理记录（ADR 0012，#1024）：命令门面只
// 复用它的类型，错误类型 RecoveryActionError 原样抛给调用方，不在这层转 403。
import type { RecoveryAction } from "../core/recovery-actions";
import type {
  WarrantyClaim,
  WarrantyClaims,
  WarrantyDispute,
  WarrantyRepair,
} from "../core/warranty-claim";
import type { RequesterJobRow } from "../requester/job-rows";

/**
 * 发布命令不含 requesterId / publishedBy / paymentLimitCents / customer：
 * 操作者取自会话、发布者与付款上限由成员关系决定、离线扣款的付款方式
 * 实时读 Organization 的绑定（#1125），调用方不能指定。
 * onBehalfOf 是要以其名义发布的 Organization id，缺省 = 个人名义。
 */
export type PublishJobCommand = Omit<
  PublishJobInput,
  "requesterId" | "publishedBy" | "paymentLimitCents" | "customer"
> & { onBehalfOf?: string };
type ChangeJobPriceResult = Awaited<ReturnType<Marketplace["changeJobPrice"]>>;
type ApproveVariationResult = Awaited<
  ReturnType<Marketplace["approveVariation"]>
>;
type CheckInInput = Parameters<Marketplace["checkIn"]>[2];
type EvidenceInput = Parameters<Marketplace["submitCompletionEvidence"]>[2];
type RejectInput = Parameters<Marketplace["reject"]>[2];
type OrganizationRegisterInput = Parameters<Organizations["register"]>[1];

/** 以 Organization 名义验收 / 打回时的可选参数（#250）。 */
export interface OnBehalfOfOpts {
  onBehalfOf?: string;
}

/**
 * Worker 本单联系方式（#508）：Job 的地址字段加联系电话。单独定义、
 * 不扩展 Job——电话不是 Job 的存储字段（按 #10 人的决定从
 * publishedBy / requester 用户取），也不进 JOB_FIELD_ACCESS 的分级表。
 */
export interface JobContact {
  street?: string;
  suburb?: string;
  city?: string;
  postcode?: string;
  phone?: string;
}

/** Worker 本单地址四字段（#800）：JobContact 去掉电话——详情页只要地址，
 * 用它就查不到 requester 电话（#577：任何时候都不下发）。 */
export type JobAddress = Omit<JobContact, "phone">;

/**
 * 成员页一行的视图（#2179）：只带决定要显示的字段——组织角色与身份
 *（显示名 + 完整手机号，人已拍板 2026-12-19：成员页只有管理员能打开，
 * 管理员加人时本来就要核对完整号码），以及单人付款上限（#2181）。
 */
export interface OrganizationMemberView {
  userId: string;
  role: OrganizationMemberRole;
  /** 没有设置显示名时 undefined，页面显示「未设置名称」（ADR 0013）。 */
  displayName: string | undefined;
  phone: string;
  /**
   * 单人付款上限（分，#2181，ADR 0010）：null 表示未授权（仓库里没有
   * paymentLimitCents 键）。管理员不受上限约束，core 拒绝给管理员设
   * 上限，管理员行因此总是 null。
   */
  paymentLimitCents: number | null;
}

/**
 * 可抢列表的一行（#490）：Job 浏览视图 + Requester 评分汇总 + 可选键。
 * 全量版（listOpenJobsWithRequesterRating）与分页版（#3088）共用同一行
 * 形状；可选键的语义见下面各字段的注释。
 */
type OpenJobWithRequesterRating = {
  job: Job;
  requesterRating: { average: number | null; count: number };
  /** waiting 时的开放时刻（= priorityUntil）；其他行不写这个键。 */
  opensAt?: Date;
  /**
   * 大约距离（#1828，ADR 0009 / ADR 0017，原始 km，路由 loader 在服务端取整后才下发）：
   * Job（送货单即取货点）suburb 中心点到 Worker 常驻 suburb 中心点。
   * 任一 suburb 查不到中心点就不写这个键（这种 Job 本来不可见，
   * 只是兜底）；取整与文案在 app/i18n/distance-format.ts。
   */
  toJobKm?: number;
  /**
   * 送货单的取货到送达估算（#1828）：两个 suburb 中心点。非送货单、
   * 或任一 suburb 查不到中心点，不写这个键。
   */
  pickupToDropoffKm?: number;
};

/** visibleOpenJobsForWorker 的一行（模块内共用）：评分与键的组装之前。 */
type VisibleOpenJobRow = {
  job: Job;
  access: OpenPhaseAccess;
  /** 大约距离（#1828，原始 km），键的语义见 OpenJobWithRequesterRating。 */
  toJobKm?: number;
  pickupToDropoffKm?: number;
};

export interface Commands {
  /** Requester 发布一口价 Job 并付款；onBehalfOf 时以 Organization 名义。 */
  publishJob(input: PublishJobCommand): Promise<Job>;
  /**
   * Requester 验收 Assignment：evidenceSubmitted → accepted。动手验收的
   * 成员（会话里的 user.id，onBehalfOf 时不是 orgId）记进 Assignment 的
   * acceptedBy（#3797 拆 2）。
   */
  accept(assignmentId: string, opts?: OnBehalfOfOpts): Promise<Assignment>;
  /**
   * Requester 在 Grab 前修改自己 Job 的价格（#390）：加价先记待补付、
   * 返回 topUpPending（#2041，ADR 0018，到账才改价），降价立即退差额、
   * 返回 changed，Service Fee 按新价重算；已有不能沿用的 pending
   * Top-up 时 core 抛的 TopUpAlreadyPendingError 原样上抛；onBehalfOf 时以 Organization 名义
   * （Job 存的 requesterId 是 orgId，ADR 0007），加价按**操作者本人**
   * 的单张上限检查：新总额（新价 + 按新价重算的 Service Fee）超上限
   * 400，不记 Top-up、不记账、价格不变；恰好等于上限放行，降价不检查
   * （#867）。未授权的普通 Member（上限为 NULL）以 Organization 名义
   * 加价是权限问题，403（#1038 决定 B，ADR 0010）；管理员不受限。
   * expectedPrice（#3201）是调用方确认改价时看到的旧价格（分），原样
   * 透传给 Core：Core 重读到的价格与它不同时抛 JobPriceChangedError
   * 原样上抛（并发落败按并发修改拒绝，路由映射 409）。不传时行为
   * 不变。
   */
  changeJobPrice(
    jobId: string,
    newPrice: Cents,
    opts?: OnBehalfOfOpts & { expectedPrice?: Cents },
  ): Promise<ChangeJobPriceResult>;
  /**
   * Requester 放弃自己 Job 上 pending 的补付（#2293，ADR 0018）：取消
   * PaymentIntent、Top-up 转 void，价格与账本不变；放弃之后再到账的钱由
   * confirmTopUp 退回，放弃后可以再加价。取消时 PI 已扣款成功（Requester
   * 正在付款的竞态）core 抛的 TopUpAlreadyPaidError 原样上抛；没有
   * pending 的补付或不是这张 Job 的 Requester 时 core 拒绝，同样原样
   * 上抛。onBehalfOf 时以 Organization 名义（同上），并按付款权限放行
   * （#2351）：没被授予上限、或上限不够付这笔补付新总额的 Member 403，
   * 不调网关、Top-up 仍 pending；admin 不限额。
   */
  abandonTopUp(jobId: string, opts?: OnBehalfOfOpts): Promise<void>;
  /**
   * Requester 在 Grab 前取消自己的 Job（#389）：整单退款记账；
   * onBehalfOf 时以 Organization 名义（同上）。expectedPrice（#3316，
   * 同 changeJobPrice 的透传）是页面确认取消时的旧价，原样透传给 Core
   * 第 3 参，并发落败时 Core 抛 JobPriceChangedError（原样上抛，路由
   * 映射 409）。expectedStatus（#3827，CAN-024）是页面确认取消时看到的
   * Job 状态，原样透传给 Core 第 4 参，状态已被并发改过时 Core 抛
   * JobStatusChangedError（同样原样上抛；页面入口与 409 由 #3828 接）；
   * onBehalfOf 时一并透传。
   */
  cancelJob(
    jobId: string,
    opts?: OnBehalfOfOpts & {
      expectedPrice?: Cents;
      expectedStatus?: JobStatus;
    },
  ): Promise<Job>;
  /**
   * 发布时间窗的只读校验（#3754，JOB-023）：透传 Core 的
   * publishTimeWindowRejection（同一份纯函数、marketplace 时钟），给
   * 发单确认步骤在进确认视图前退回表单用；不合规返回 { field, code }
   * （与 publishJob 拒绝时同款），其余 undefined。查询不写任何东西。
   * 角色限 requester（同 cancelJob）。
   */
  checkPublishTimeWindow(
    start: Date,
    end: Date,
  ): PublishTimeWindowRejection | undefined;
  /**
   * Requester 把已判 No-show、还停在 grabbed 的 Job 重新放出（#2660，
   * ADR 0022）：Job 回 open 并写 reopenedAt，No-show 行与账本都原样
   * 保留；门槛（Time Window 剩余 ≥ 宽限 + 60 分钟路程）由 core 判，
   * 不满足时拒绝。重新放出不动钱，Organization 名义同 cancelJob——
   * 任何 Member 都可以，不要求付款权限；onBehalfOf 时以 Organization
   * 名义。角色限 requester（同 cancelJob）。
   */
  reopenAfterNoShow(
    jobId: string,
    opts?: OnBehalfOfOpts,
    newEnd?: Date,
  ): Promise<Job>;
  /**
   * reopenAfterNoShow 的门槛查询（#2660）：此刻能重新放出返回 true，
   * 其余（别人的单、状态不对、当前 Assignment 不是已判 No-show 的行、
   * 剩余时间不够）都返回 false。onBehalfOf 同 reopenAfterNoShow。
   */
  canReopenAfterNoShow(jobId: string, opts?: OnBehalfOfOpts): Promise<boolean>;
  /**
   * reopenOptionsAfterNoShow 的门槛查询（#2706）：No-show 卡片的延长
   * 重新放出按 currentEnd / maxEnd / earliestEnd 画提示与输入框；权限
   * 或状态不对时返回 undefined，与 Core 同口径。onBehalfOf 同
   * reopenAfterNoShow。
   */
  reopenOptionsAfterNoShow(
    jobId: string,
    opts?: OnBehalfOfOpts,
  ): Promise<
    { currentEnd: Date; maxEnd: Date; earliestEnd: Date } | undefined
  >;
  /**
   * Requester 隐藏自己支付失败的单（#1413）：只从列表里消失，详情页
   * 与付款记录保留；onBehalfOf 时以 Organization 名义（同上，须为
   * Member）。角色限 requester（同 cancelJob）。
   */
  hideJob(jobId: string, opts?: OnBehalfOfOpts): Promise<void>;
  /**
   * Requester 打回 Assignment 的完工（#102）：evidenceSubmitted → rejected，
   * 第二次打回 → disputed。理由必填、照片至少一张。动手打回的成员
   *（会话里的 user.id，onBehalfOf 时不是 orgId）记进打回记录的
   * rejectedBy（#3797）。
   */
  reject(
    assignmentId: string,
    input: RejectInput,
    opts?: OnBehalfOfOpts,
  ): Promise<Assignment>;
  /**
   * Requester 批准自己单上待批准的 Variation（#401，#2186 起 ADR 0018
   * 「先记待补付，到账再生效」）：只记 pending 的 Variation Top-up 并建
   * PaymentIntent，返回 topUpPending——Variation 与账本都不变、不扣款
   * （onBehalfOf 时以 Organization 名义，Assignment 存的 requesterId 是
   * orgId，ADR 0007）。客户端凭 clientSecret 在付款页完成补付，到账由
   * confirmTopUp 批准 Variation 记账；Fake 网关下由 withInstantPayment
   * 包装成立即到账，返回 approved。#1038 B1：任何 Member 都可以
   * Organization 名义批准，不设单张付款上限；Variation 自身的累计上限
   * 照旧（#530）。状态不对 / 没有待批准项由 Core 抛普通 Error（同
   * accept）。
   */
  approveVariation(
    assignmentId: string,
    opts?: OnBehalfOfOpts,
  ): Promise<ApproveVariationResult>;
  /**
   * Requester 拒绝自己单上待批准的 Variation（#401）：不扣款、不记账
   * （onBehalfOf 语义同上）。
   */
  rejectVariation(
    assignmentId: string,
    opts?: OnBehalfOfOpts,
  ): Promise<Assignment>;
  /**
   * Worker 按一口价 Grab。expectedPrice 是 Worker 看到的价格（#961）：
   * 与 Job 当前价格不一致时 Core 抛 GrabRejectedError(priceChanged)，
   * 不传则不比价；400 校验在 #855。接了 identity 时身份核验未通过的
   * Worker 被拒 identityUnverified（#2519），已持有的 Assignment 不受影响。
   */
  grab(jobId: string, opts?: { expectedPrice?: Cents }): Promise<Assignment>;
  /**
   * Worker 打开 Job 详情时事先评估不能 Grab 的唯一原因（#746）：可见性
   * 门禁与 grab 同口径（不可见的 Job → 404，与不存在一致，ADR 0009）；
   * Job 已不是 open 返回 undefined——没有「事先可知的原因」可显示。
   * 多个原因按展示优先级取一个（primaryGrabBlocker，#746）：Ban 最高
   *（#1971），只有 primary 是 credentialMissing 时带 missing（缺的
   * 类型 id，顺序与 Job 的 requiredCredentials 一致），其余码一律不带。
   * openPhase（Priority Window 内 Tier 不够，
   * #1049）由命令层并入同一张优先级表：其余原因优先级都更高，waiting
   * 的 Worker 缺 Credential 时显示的是 Credential 而不是「X 分钟后开放」。
   * 只读评估，不产生任何写入、不发通知；每次请求现算，不缓存（多实例
   * 约束）。primary 是 visaExpiresBeforeJob（#2757，ADR 0023）时带
   * visaExpiresOn（签证到期日，页面显示原因文案用），其余码不带。
   */
  grabBlockerFor(
    jobId: string,
  ): Promise<
    { code: GrabRejectedCode; missing?: string[]; visaExpiresOn?: string } | undefined
  >;
  /**
   * 只有 Worker 可调（其他角色一律 undefined）。#2808（UAT4 X4）：Job
   * 要求 Equipment 而 Worker 没有时，这张单不出现在可抢列表是设计行为
   *（GLOSSARY「Equipment」），但从短信 / 通知 / 分享的直链打开详情会
   * 404，Worker 不知道原因——这是 ADR 0009「不可见与不存在同口径」的
   * 唯一例外：仅当**只**因为缺 Equipment 才不可见时，返回缺的 Equipment
   * id（顺序与 Job 的 requiredEquipment 一致），详情页据此显示说明卡；
   * 例外只说明原因，不露出 Job 的任何内容。有任何其他不可见原因——
   * 不存在、待付款 / 支付失败、非 open、被该 Requester Block、不在
   * Service Area、Category 不符、Favorite 专属期（hidden）——一律返回
   * undefined，详情页照旧 404，不泄露原因。只读评估，不产生任何写入、
   * 不发通知；每次请求现算，不缓存（多实例约束）。
   */
  missingEquipmentForJob(jobId: string): Promise<EquipmentId[] | undefined>;
  /**
   * 本单 Worker 读自己这单的 No-show 截止时刻（#2816 X10 迟到提示）：
   * 与 Check-in 截止后拒签同一口径（宽限读 Category 当前值）。不是本单
   * Worker 或单不存在时返回 undefined；非 worker 角色拒绝。
   */
  noShowDeadline(assignmentId: string): Promise<Date | undefined>;
  /** Worker 到场 Check-in（附 Before Photo）。 */
  checkIn(assignmentId: string, input: CheckInInput): Promise<Assignment>;
  /** Worker 提交 Completion Evidence。 */
  submitCompletionEvidence(
    assignmentId: string,
    input: EvidenceInput,
  ): Promise<Assignment>;
  /**
   * Worker 在首次打回后发起 Dispute（#103）：rejected → disputed。
   * 带 input（#657）时附说明与照片（0–5 张）：先校验（不合法直接抛、
   * Assignment 不动），推进后把 raisedBy、statement、photoRefs 写进
   * Dispute 记录。不带 input 的旧调用行为不变、不写记录。
   */
  raiseDispute(assignmentId: string, input?: unknown): Promise<Assignment>;
  /**
   * Worker 对自己被判 No-show 的 Assignment 发起申诉（#2619，GLOSSARY
   * 「No-show」）：生成 kind = noShow 的 Dispute。说明的校验、本人与
   * No-show 前置都在 Core（openNoShowAppeal）拒；Disputes 未接进门面时
   * 一律 403（同 raiseDispute 带 input）。
   */
  raiseNoShowAppeal(
    assignmentId: string,
    statement: unknown,
  ): Promise<DisputeRecord>;
  /**
   * Worker 在自己 checkedIn 的 Assignment 上提出 Variation（#399，
   * GLOSSARY：Variation）：追加金额 + 说明。别的 Worker / 状态不对由
   * Core 抛普通 Error（Assignment 级权限，不是 403）。
   */
  proposeVariation(
    assignmentId: string,
    input: Parameters<Marketplace["proposeVariation"]>[2],
  ): Promise<Assignment>;
  /**
   * Worker 在最后一条 Variation 被拒（含超时视为拒绝）后免责退出
   * （#403 拆 1/2，#963 起 Job 同事务转 cancelled）：Assignment →
   * withdrawn（终态）、Job → cancelled（终态，不重新开放）。别的
   * Worker / 状态不对由 Core 抛普通 Error（Assignment 级权限，不是
   * 403）。
   */
  withdrawAfterRejectedVariation(assignmentId: string): Promise<Assignment>;
  /**
   * Worker Abandonment 的命令层（#631 拆 2/4）：本单 Worker 在
   * grabbed / checkedIn 状态下放弃履约（开始前 Job 回 open、开始后
   * expired 并退 SECURED 净额，规则全在 Core abandon）。不存在或别的
   * Worker 的单 → 404（写法同 rateRequester）；本人单但状态不可放弃
   * 或已放弃过 → 409；其余异常（数据库错误等）原样抛出。
   */
  abandonAssignment(assignmentId: string): Promise<Assignment>;
  /**
   * Worker 给自己 Assignment 的 Requester 评分（#587，1–5 整数、一次
   * 不可改；可评状态是 accepted 或 Dispute 已结案）。不是本单 Worker
   * 或单不存在 → 404（与看不到这张 Assignment 一致，判断在分数校验
   * 之前）；其余被拒抛 RatingRejectedError（app/core/rating.ts，按
   * 错误码区分），由路由层映射 404 / 409 / 400。
   */
  rateRequester(assignmentId: string, score: number): Promise<void>;
  /**
   * Requester 给自己 Job 上 Assignment 的 Worker 评分（#590，1–5 整数、
   * 一次不可改；可评状态是 accepted 或 Dispute 已结案）。onBehalfOf 时
   * 以 Organization 名义（成员关系实时查库，非 Member 403；Organization
   * 名下的 Job 存的 requesterId 是 orgId，ADR 0007）。不是本 Job 的
   * Requester 或单不存在 → 404（与看不到这张 Job 一致，判断在分数校验
   * 之前）；其余被拒抛 RatingRejectedError（app/core/rating.ts，按错误
   * 码区分），由路由层映射 404 / 409 / 400。
   */
  rateWorker(
    assignmentId: string,
    score: number,
    opts?: OnBehalfOfOpts,
  ): Promise<void>;
  /**
   * Worker 查自己给某张 Assignment 的 Requester 已打的分（#589，「已
   * 评分 N」用）：未评返回 null。只返回数字，不带 Rating 对象（raterId /
   * rateeId 不下发页面，#588 验收要求）。不是本单 Worker 或单不存在 →
   * 404（归属判断在 getRating 之前——core 的 getRating 不鉴权）。
   */
  myRating(assignmentId: string): Promise<number | null>;
  /**
   * Requester 在质保期内对自己 Job 的 accepted Assignment 提出 Warranty
   * Claim（#356）；onBehalfOf 时以 Organization 名义（Claim 存的
   * requesterId 是 orgId，ADR 0007）。
   */
  raiseWarrantyClaim(
    assignmentId: string,
    description: LocalizedText,
    opts?: OnBehalfOfOpts,
  ): Promise<WarrantyClaim>;
  /**
   * Requester 对自己质保期内、状态 refused / timedOut 的 Warranty Claim
   * 发起质保期 Dispute（#1334）；onBehalfOf 时以 Organization 名义
   * （Dispute 存的 raisedBy 是 orgId，ADR 0007）。input 是不可信输入：
   * 先 validateDisputeRaiseInput（说明 + 0–5 张照片，不合法直接抛、
   * 不上传照片、不写记录），再交给 core 判归属 / 状态 / 质保期 /
   * 未重复。core 抛的错（WarrantyClaimAccessError、状态 / 质保期 /
   * 已有 Dispute 的错）原样抛出，不在这层转 403——Claim 级的当事人
   * 判断在 core。
   */
  raiseWarrantyDispute(
    claimId: string,
    input: unknown,
    opts?: OnBehalfOfOpts,
  ): Promise<WarrantyDispute>;
  /** Requester 确认返修完成：repairSubmitted → closed（#356）；Claim 已另派
   *  （reassigned）且新 Worker 已提交返修单的也走这里，返修单 completed、
   *  返修费由 Core 记账（#459，#1595）。 */
  confirmWarrantyRepair(
    claimId: string,
    opts?: OnBehalfOfOpts,
  ): Promise<WarrantyClaim>;
  /** Worker 接受 Warranty Claim：open → accepted（#356）。 */
  acceptWarrantyClaim(claimId: string): Promise<WarrantyClaim>;
  /** Worker 拒绝 Warranty Claim：open → refused（#356）。 */
  refuseWarrantyClaim(claimId: string): Promise<WarrantyClaim>;
  /**
   * Worker 提交返修：accepted → repairSubmitted（#356）。input 必填
   * （#2926）：原样交给 core `submitRepair`——照片 1–5 张必填、说明
   * 选填，校验（张数、形状、说明规则）与「先上传再流转」都在 core；
   * 不合法时 core 抛错，这层不转 403。
   */
  submitWarrantyRepair(
    claimId: string,
    input: { note?: LocalizedText; photos: PhotoUpload[] },
  ): Promise<WarrantyClaim>;
  /**
   * 被指派的新 Worker 提交另派返修（#459，4b）：返修单 assigned →
   * submitted，Claim 保持 reassigned、等 Requester 确认。只有返修单上的
   * 新 Worker 能调（原 Worker、别的 Worker 在 core 按 AccessError 拒）。
   */
  submitAssignedWarrantyRepair(claimId: string): Promise<WarrantyRepair>;
  /**
   * 财务 Operator（ADR 0006，#458，#332 决定 4A）对 refused / timedOut 的
   * Claim 指派另一名 Worker 返修：Claim 变 reassigned、落一张 assigned
   * 返修单；指派只占用 Guarantee 累计额度、不记账（返修费在 Requester
   * 确认后才入账，4b）。返修费是「元」的十进制字符串，上限与
   * core `guarantee` 同一算法（workerPayableOnAcceptance）。普通
   * 运营（含未设权限）和其他角色 403。
   */
  assignWarrantyRepair(
    claimId: string,
    workerId: string,
    fee: unknown,
  ): Promise<WarrantyClaim>;
  /**
   * 财务 Operator（ADR 0006，#758，#460 决定 Q1 = A）取消还没提交的另派
   * 返修单：返修单变 cancelled、Claim 退回指派前的 refused / timedOut，
   * 不记账。只有 assigned 能取消（submitted 已干完活等确认）；普通运营
   * （含未设权限）和其他角色 403。
   */
  cancelWarrantyRepair(claimId: string): Promise<WarrantyRepair>;
  /**
   * Operator 提交质保期 Dispute 的裁决（#1337，#432 决定 3）：kind 为
   * refund（amount 是「元」的十进制字符串，可以部分退，上限与
   * core `guarantee` 同一算法（workerPayableOnAcceptance））或 reject（不许带金额）；只记裁决
   *（verdictKind / amountCents / submittedBy / submittedAt），不改
   * Claim 状态、不写账本——结案要等财务确认（#1337 后续票）。
   * general 和 finance 都能调（ADR 0006）；没有 Dispute、已提交过或
   * 已结案的 Dispute 抛 core 的 WarrantyDisputeVerdictStateError 原样
   * 透传。
   */
  submitWarrantyDisputeVerdict(
    claimId: string,
    input: { kind: "refund" | "reject"; amount?: unknown },
  ): Promise<WarrantyDispute>;
  /**
   * 财务 Operator 确认质保期 Dispute 的裁决（#1337 拆 4c；入口是证据页，
   * #2138）：确认即结案。驳回只写 confirmedBy / resolvedAt；退款在同一
   * 原子写入里把 Claim 改成 guaranteed、写两条 Guarantee 账（GUARANTEE →
   * REQUESTER、RECOVERY:<worker> → GUARANTEE）。只有财务能调（ADR
   * 0006）；四眼原则与防 ABA 的 expectedSubmittedAt（#3185 2/2，页面
   * 读到的那次提交）在 core 门面与存储层自己判断，同一人（含提交人不明
   * 的记录）确认抛 core 的 DisputeSelfConfirmationError 原样透传，没提交
   * / 已结案 / 提交时刻对不上抛 WarrantyDisputeConfirmStateError 原样
   * 透传。
   */
  confirmWarrantyDisputeVerdict(
    claimId: string,
    expectedSubmittedAt: Date,
  ): Promise<WarrantyDispute>;
  /**
   * 财务 Operator 驳回质保期 Dispute 已提交、未结案的裁决（#3122 拆
   * 1/3，#1337 同一条线；入口是证据页）：驳回即清裁决四列，Dispute 回
   * 到待提交，可重新提交、再由另一位财务确认结案。只有财务能调（ADR
   * 0006，驳回与确认同属四眼决定）；四眼原则（驳回人不能是提交人本人）
   * 与防 ABA 的 expectedSubmittedAt 在 core 门面与存储层自己判断，同一
   * 人驳回抛 core 的 DisputeSelfConfirmationError 原样透传，没提交 / 已
   * 结案 / 提交时刻对不上（以及提交人不明、存储层按拒处理的记录）抛
   * WarrantyDisputeRejectStateError 原样透传。
   */
  rejectWarrantyDisputeVerdict(
    claimId: string,
    expectedSubmittedAt: Date,
  ): Promise<WarrantyDispute>;
  /**
   * Operator 提交 Dispute 裁决（#424，#22 决定 2A）：general 和 finance
   * 都能调；kind 为 payWorker / refundRequester / split 时走资金类裁决
   * （split 的 workerBps 由 core 校验，提交只留痕、不写账本），kind 为
   * rework 时转调 orderDisputeRework 的同一段逻辑（#548：立即退回返工）。
   * input 里的 badFaith: { reason }（#1323，可选）原样透传给 core：勾选
   * 「恶意发起」时随资金类裁决给本单 Requester 打 Bad-faith Flag，理由
   * 由 core 校验（parseBadFaithReason），不合法抛 DisputeVerdictError、
   * 不写任何东西；rework 分支不接标记。
   */
  submitDisputeVerdict(
    assignmentId: string,
    input: unknown,
  ): Promise<DisputeRecord>;
  /**
   * Operator 撤销 Requester 的 Bad-faith Flag（#1324 拆 3/3，GLOSSARY
   * 「Bad-faith Flag」）：general 和 finance 都能调（不动钱，ADR 0006）。
   * requesterId 由调用方从 Assignment 取（组织单是 orgId，ADR 0007），
   * 不从表单读；理由由 core 校验（parseBadFaithReason），不合法抛
   * DisputeVerdictError、不写事件；当前不在标记状态（从未标记 / 已撤销
   * 过 / 并发撤销落败）抛 BadFaithFlagStateError，事件不变——打和撤都
   * 是追加的审计记录，撤销不删不改旧事件。
   */
  revokeBadFaithFlag(requesterId: string, reason: string): Promise<void>;
  /**
   * Operator 下 Rework 裁决（#548，#22 决定 2A）：general 和 finance 都
   * 能调（不动钱，不设财务门槛）；立即生效——Assignment 从 disputed
   * 退回 rejected，账本不变；同一个 Dispute 只能 Rework 一次。
   */
  orderDisputeRework(assignmentId: string): Promise<DisputeRecord>;
  /**
   * Operator 裁定 No-show 误判申诉（#2691，GLOSSARY「No-show」）：
   * general 和 finance 都能调（不动钱、不产生账本分录——Requester 已
   * 拿到的退款不追回，ADR 0022 / 0006）。verdict 原样透传给 core，
   * 白名单校验在那里做：非白名单取值抛 DisputeVerdictError，记录不存在、
   * kind 不是 noShow 或已裁定过抛 DisputeStateError，两种拒绝都不写库。
   */
  resolveNoShowAppeal(
    assignmentId: string,
    verdict: unknown,
  ): Promise<DisputeRecord>;
  /**
   * Requester 在返工提交证据（evidenceSubmitted）后把单子交 Operator
   * 终裁（#549）：Assignment 送回 disputed，沿用同一条 Dispute 记录
   *（不新建），之后 Operator 只能提交资金类裁决、不能再 Rework。
   * Worker 和 Operator 调用 403；core 抛的 DisputeStateError 原样抛出。
   */
  escalateDispute(
    assignmentId: string,
    opts?: OnBehalfOfOpts,
  ): Promise<Assignment>;
  /**
   * 财务 Operator 确认已提交的资金类裁决（#424，#22 决定 2A）：确认时
   * 才写账本（确认留痕与分录在存储同一事务里落库）。普通运营（含未设
   * 权限）和其他角色 403。四眼原则（#1512，#1608）：确认人不能是提交
   * 这份裁决的人本人，同一个 finance 先提交再确认时 core 抛
   * DisputeSelfConfirmationError、原样抛出，账本与记录都不变。
   *
   * expectedSubmittedAt（#2395，可选）：调用方读到的提交时刻。页面按
   * 读到的提交展示后用户据此确认的，把它带回来透传给 core——读到之后
   * 裁决被驳回并重新提交时，确认抛 DisputeStateError、不写账本（防
   * 页面过期，见安全与部署约定）；不传时 core 按自己读到的提交记账。
   */
  confirmDisputeVerdict(
    assignmentId: string,
    expectedSubmittedAt?: Date,
  ): Promise<DisputeRecord>;
  /**
   * 财务 Operator 驳回待确认的资金类裁决（#2395，#433 决定 A 的四眼
   * 原则）：驳回后 Dispute 回到未裁决、可以重新提交，被驳回的那次提交
   * 连同驳回动作留痕（只存不显示），账本、败诉事件、Bad-faith 标记都
   * 不变。普通运营（含未设权限）和其他角色 403；驳回人不能是提交人
   * 本人（与确认同一条四眼规则），core 抛 DisputeSelfConfirmationError、
   * 原样抛出。没有 Dispute、未提交裁决、已确认的裁决驳回时 core 抛
   * DisputeStateError、什么都不写。
   *
   * expectedSubmittedAt（#2407，可选）：调用方读到的提交时刻，透传给
   * core——读到之后裁决被驳回并重新提交时，驳回抛 DisputeStateError、
   * 留痕不写（防页面过期）；不传时 core 按自己读到的提交驳回。
   *
   * reason（#3813，可选）：驳回原因，原样透传给 core 校验（去掉首尾空白
   * 后 1～500 字，拒控制字符、非字符串、空串），这层不校验；非法时 core
   * 抛 DisputeVerdictError、留痕不写。不传时留痕不带原因。
   */
  rejectDisputeVerdict(
    assignmentId: string,
    expectedSubmittedAt?: Date,
    reason?: unknown,
  ): Promise<DisputeRecord>;
  /** Requester 注册 Organization，创建者自动成为管理员（ADR 0007）。 */
  registerOrganization(input: OrganizationRegisterInput): Promise<Organization>;
  /** 管理员按手机号把已注册的 requester 直接加为 Member。 */
  addOrganizationMember(
    orgId: string,
    phone: unknown,
  ): Promise<OrganizationMember>;
  /**
   * Organization 管理员读成员名单（#2179）：每行带成员的组织角色与
   * 身份（OrganizationMemberView）。非 requester、非管理员（含普通
   * Member、非成员）、不存在的 org、id 形状非法一律 403，不区分
   * 不存在与无权；查库次数固定，不随成员数增长。
   */
  listOrganizationMembers(orgId: string): Promise<OrganizationMemberView[]>;
  /**
   * Organization 管理员读本 Organization 名下的全部 Favorite / Block
   *（#3918，#3711 拆 1）：每行带类型、标记时间、标记人（只出显示名）
   * 与认出这位 Worker 的企业单的 id 和标题（OrganizationWorkerMarkRow，
   * 不带 workerId）。门禁同 listOrganizationMembers：非 requester、非
   * 管理员（含普通 Member、非成员、别的 Organization 的管理员）、不
   * 存在的 org、id 形状非法一律 403，不区分不存在与无权；查库次数
   * 固定，不随标记数增长。
   */
  listOrganizationWorkerMarks(
    orgId: string,
  ): Promise<OrganizationWorkerMarkRow[]>;
  /**
   * 管理员移除 Member（不能移除最后一个管理员，#2180）。userId 是表单值
   *（不可信，写法同 addOrganizationMember 的 phone）：isPlausibleUserId
   * 在命令层挡下非字符串与形状非法的值（403），不会到达仓库。
   */
  removeOrganizationMember(orgId: string, userId: unknown): Promise<void>;
  /**
   * 管理员授权 Member 使用 Organization 的共享付款方式并设单张上限
   *（#865，ADR 0010）：limitCents 是表单值（不可信字符串），非法
   * 400；目标是管理员 400（管理员不受上限约束）；目标不是 Member
   * 404；非管理员 403，一律不写。userId 是表单值（不可信，写法同
   * removeOrganizationMember）：形状非法 403，不会到达仓库。
   */
  setOrganizationMemberPaymentLimit(
    orgId: string,
    userId: unknown,
    limitCents: unknown,
  ): Promise<void>;
  /**
   * 管理员撤销 Member 的付款方式授权（清空上限，键消失）。目标是管理员
   * 400、不是 Member 404、非管理员 403；userId 同上按不可信处理。
   */
  revokeOrganizationMemberPaymentLimit(
    orgId: string,
    userId: unknown,
  ): Promise<void>;
  /**
   * Organization 管理员发起绑定付款方式（#1242，ADR 0010）：返回
   * SetupIntent 的 clientSecret 供客户端确认。角色不符、orgId 形状
   * 不合法、Member / 非成员 / 不存在的 org、门面没接 Organizations
   * 一律 403，不碰网关。
   */
  startOrganizationPaymentMethodSetup(
    orgId: string,
  ): Promise<{ clientSecret: string }>;
  /**
   * Organization 管理员读已绑定付款方式的掩码信息（#1242，ADR 0010）：
   * 只透传网关给的 type / brand / last4；还没绑定时返回 null。
   * 拒绝条件同 startOrganizationPaymentMethodSetup。
   */
  getOrganizationPaymentMethodSummary(
    orgId: string,
  ): Promise<PaymentMethodSummary | null>;
  /**
   * Organization 管理员确认绑定结果（#1243，ADR 0010，含替换）：
   * SetupIntent 不属于本 org 或没成功是 400（PaymentMethodSetup
   * RejectedError），其余拒绝条件同
   * startOrganizationPaymentMethodSetup（403，不碰网关）。另一个管理员
   * 并发换过付款方式、本次没写进去时也是 400（#1318）。
   */
  confirmOrganizationPaymentMethodSetup(
    orgId: string,
    setupIntentId: string,
  ): Promise<void>;
  /** Organization 管理员解绑付款方式（#1243，ADR 0010）。拒绝条件同上。 */
  removeOrganizationPaymentMethod(orgId: string): Promise<void>;
  /**
   * Requester 列出本人所属的 Organization 及本人角色（#2177）：只看
   * 会话用户自己的成员关系，没有参数可越权；非 requester、门面没接
   * Organizations 一律 403。
   */
  listMyOrganizations(): Promise<
    { orgId: string; name: string; role: "admin" | "member" }[]
  >;
  /**
   * Member（含管理员）列出 Organization 名下 Job 的当前页——所有 Member
   * 发布的，不含个人名义发布的（#186，ADR 0007：列表对全体 Member 可
   * 见，成员关系每次实时查）。分页参数可选（#3616 拆 2）：不传取第 1
   * 页、每页 50 条；返回 `{ rows, total }`，total 供页面算页数。
   */
  listOrganizationJobs(
    orgId: string,
    page?: { limit: number; offset: number },
  ): Promise<{ rows: RequesterJobRow[]; total: number }>;
  /**
   * Requester 把 Worker 标为 Favorite 或 Block（#874；#740 起可选以
   * Organization 名义；#3662 收紧改、撤权限——Org Admin 可改、撤全部
   * 企业标记，普通 Member 只能改、撤自己做的，marked_by 为 NULL 的
   * 旧行按别人做的处理，成员关系每次实时查库）：owner 是会话用户
   * （个人名义）或 onBehalfOf 的 orgId，同一 (owner, worker) 后写覆盖
   * （含 kind 改变）；企业名义记下操作者（#3708）。kind 非法 400；
   * 目标不是 Worker 账号（不存在、形状不对、角色不符）404；越权改、
   * 撤别人的企业标记 403；一律不写库。
   */
  markWorker(
    workerId: string,
    kind: unknown,
    opts?: OnBehalfOfOpts,
  ): Promise<void>;
  /**
   * Requester 取消对 Worker 的标记（#874；#740 起可选以 Organization
   * 名义，改、撤权限同 markWorker）：没有标记时是 no-op；owner 与
   * 目标校验同 markWorker（404 不写库，越权 403）。
   */
  unmarkWorker(workerId: string, opts?: OnBehalfOfOpts): Promise<void>;
  /**
   * owner 名下的全部标记（#874 个人名义；#740 起可选以 Organization
   * 名义，权限同 markWorker）：按 workerId 升序（端口契约），原样返回
   * 端口的 RequesterMark（含 ownerId、createdAt）。
   */
  listWorkerMarks(opts?: OnBehalfOfOpts): Promise<RequesterMark[]>;
  /**
   * 财务 Operator（ADR 0006）触发 Payout，操作者记录为会话用户。expected
   * 带打款预览（previewPayout）返回的指纹时（#3531），core 在锁内核对，
   * 预览后账本变了抛 PayoutPreviewChangedError、不写任何东西（打款页
   * 映射成 409）；不传时照旧执行。
   */
  runPayout(expected?: { fingerprint: string }): Promise<Payout>;
  /**
   * 财务 Operator（ADR 0006）发放 Additional Bonus（#1018）：操作者
   * 记录为会话用户，不接 operatorId 参数。workerId / amount / reason
   * 的业务校验在 core：目标不是 Worker 账号 404、金额或原因不合法 400。
   * 幂等键必填（#1282）：形状不合法 400，同一键重复发放 409。
   */
  grantAdditionalBonus(
    workerId: string,
    amount: string,
    reason: string,
    idempotencyKey: string,
  ): Promise<AdditionalBonus>;
  /** Operator 推进到期规则。 */
  advanceToNow(): Promise<void>;
  /** 财务 Operator（ADR 0006）查已发生的 Payout。 */
  listPayouts(): Promise<Payout[]>;
  /**
   * 财务 Operator 的三个只读查询（#1309，ADR 0015）：打款预览（这次
   * runPayout 会入批的行，每人带「笔数」#3329 + 有应付但没有银行账户的
   * Worker）、一个批次和它的批次行（批次不存在时 undefined）、全部批次
   * 行。预览只是调用那一刻的快照，runPayout 在锁内重算，以锁内的为准。
   */
  previewPayout(): Promise<{
    lines: PayoutPreviewLine[];
    missingBankAccount: string[];
    fingerprint: string;
  }>;
  /**
   * 一个批次和它的批次行（行按行号排序）；批次不存在时 undefined。这是
   * 完整账号的唯一读取入口（#1720，ADR 0015）：只给财务批次明细页和
   * 付款文件 CSV 用，返回的行带完整账号（PayoutBatchLineForExport）。
   */
  getPayoutBatch(
    id: string,
  ): Promise<
    { payout: Payout; lines: PayoutBatchLineForExport[] } | undefined
  >;
  listPayoutLines(): Promise<PayoutBatchLine[]>;
  /**
   * 登记转账结果（#1440，ADR 0015）：只有财务 Operator 能调
   *（denyIfNotFinance），操作者取会话用户、不从参数拿。逐行版本登记
   * payoutId 这个批次里 input.lineId 这一行；全批版本登记本批里仍是
   * 「待转账」的行，返回登记数与跳过数，加审计条目要用的明细（逐行是该
   * 行 Worker，全批是本次实际登记的行 recordedLines，#3281；只给
   * runAudited 的条目回调，客户端拿到的由路由裁剪）。「已转账」流水号选填，「失败」
   * 原因必填。表单入参按不可信输入由 core 校验，core 抛的错原样抛给
   * 调用方（路由层按类型映射 4xx，不在这层转）：行不属于这个批次 /
   * 批次不存在 PayoutLineNotFoundError、已登记过
   * PayoutLineAlreadySettledError、内容不合法 PayoutResultInputError，
   * 都不写库。
   */
  recordPayoutLineResult(
    payoutId: string,
    input: Parameters<Marketplace["recordPayoutLineResult"]>[2],
  ): Promise<PayoutLineResultWithWorker>;
  recordPayoutBatchResult(
    payoutId: string,
    input: Parameters<Marketplace["recordPayoutBatchResult"]>[2],
  ): Promise<PayoutBatchResultDetailed>;
  /** payoutId 这个批次各行的登记记录（#1440，只读）：批次不存在或 id 形状不合格时是空数组。 */
  listPayoutLineResults(payoutId: string): Promise<PayoutLineResult[]>;
  /** 财务 Operator（ADR 0006）查账本。 */
  getLedger(): Promise<LedgerEntry[]>;
  /**
   * Recovery 处理（#1025，ADR 0012）：只有财务 Operator 能调
   * （denyIfNotFinance），操作者取会话用户、不从参数拿。欠款余额为 0、
   * 金额不合格或超余额、原因不合法时 core 抛 RecoveryActionError，
   * 原样抛给调用方（路由层按 code 映射 4xx）；表单入参按不可信输入
   * 由 core 校验，所以这里收 unknown。催收中只是标记，不接金额。
   */
  listRecoveries(): Promise<RecoverySummary[]>;
  writeOffRecovery(
    workerId: unknown,
    amount: unknown,
    reason: unknown,
  ): Promise<RecoveryAction>;
  collectRecovery(
    workerId: unknown,
    amount: unknown,
    reason: unknown,
  ): Promise<RecoveryAction>;
  markRecoveryCollecting(
    workerId: unknown,
    reason: unknown,
  ): Promise<RecoveryAction>;
  /**
   * 网关外退款登记（#2134，#2093 拆 2/2，ADR 0006 / 0018）：只有财务
   * Operator 能调（denyIfNotFinance），操作者取会话用户、不从参数拿。
   * 退款号 / 原因等按不可信输入由 core 校验，所以这里收 unknown；core
   * 抛的 RefundRegistrationError 原样抛给调用方（#2094 的页面按 code
   * 映射 4xx），拒绝时不写库。
   */
  listRegistrableRefundEntries(
    jobId: unknown,
  ): Promise<RegistrableRefundEntry[]>;
  registerExternalRefund(
    jobId: unknown,
    ledgerEntryId: unknown,
    refundId: unknown,
    reason: unknown,
    /**
     * Operator 已在页面上确认接受差额（#2334，#2274）：调用方自己判定
     * 的布尔（页面只认表单字段恰为 "yes"），这里原样透传，不做二次
     * 解释——core 只认布尔 true，其他值一律按未确认拒绝。
     */
    acceptShortfall: boolean,
  ): Promise<void>;
  /**
   * 网关退款作废（#2345，#2276 拆 4/5，ADR 0006）：只有财务 Operator
   * 能调（denyIfNotFinance），操作者取会话用户、不从参数拿。core 校验
   * 退款号属于该分录、最新事件 failed / canceled、满 24 小时，抛的
   * GatewayRefundVoidError 原样抛给调用方，拒绝时不写库。
   */
  voidGatewayRefund(
    jobId: unknown,
    ledgerEntryId: unknown,
    refundId: unknown,
    reason: unknown,
  ): Promise<void>;
  /**
   * Guarantee 线下转账登记（#3057，GLOSSARY「线下转账登记」，ADR 0006）：
   * 只有财务 Operator 能调（denyIfNotFinance），操作者取会话用户、不从
   * 参数拿。core 校验分录是本 Job 的 Guarantee 赔付、该分录有失败的
   * 网关退款且没有还没出结果的（pending 等），登记金额由 core 按失败
   * 记录合计算、不由调用方传；抛的 GuaranteeOfflineTransferError 原样
   * 抛给调用方，拒绝时不写库。
   */
  recordGuaranteeOfflineTransfer(
    jobId: unknown,
    ledgerEntryId: unknown,
    transferDate: unknown,
    bankReference: unknown,
    note: unknown,
  ): Promise<void>;
  /**
   * Ban 处理（#1938，GLOSSARY「Ban」，ADR 0006）：普通运营与财务都能调。
   * 理由为空 / 只有空白 / 超长（>500）/ 含控制字符 / 非字符串、到期
   * 时间 ≤ 当前时刻、目标不是 Worker 账号时，core 抛带 code 的
   * WorkerBanError（原样透传，#1939 的页面按 code 映射提示）；重复
   * 下 Ban（already_banned）/ 未 Ban 时解除（not_banned）同样可区分。
   * 操作者取会话用户，不从输入读。
   */
  banWorker(
    workerId: unknown,
    input: { reason: unknown; expiresAt: unknown },
  ): Promise<WorkerBanWriteResult>;
  unbanWorker(
    workerId: unknown,
    input: { reason: unknown },
  ): Promise<WorkerBanWriteResult>;
  /** 全部 Worker 及当前 Ban 状态（#1939 运营列表），按读取时刻判定。 */
  listWorkersWithBan(): Promise<
    Array<{ id: string; name: string | null; ban: ActiveBan | null }>
  >;
  /**
   * 运营列表里按搜索词筛出的 Worker 及当前 Ban 状态（#3805，#3736
   * 拆 2/3）：权限同 listWorkersWithBan（ADR 0006，两档 Operator 都能
   * 调）。query 须先过 app/operator/worker-search.ts 的
   * parseWorkerSearch——回落成 null（不筛选）时路由改调
   * listWorkersWithBan；不合法的搜索词在这里抛 RangeError。
   */
  searchWorkersWithBan(query: string): Promise<
    Array<{ id: string; name: string | null; ban: ActiveBan | null }>
  >;
  /** 某 Worker 的 Ban 历史审计，按发生顺序（seq）升序。 */
  workerBanHistory(workerId: unknown): Promise<WorkerBanEvent[]>;
  /**
   * 某 Worker 的 Reliability 明细（#2820，运营 Worker 详情页，ADR 0006）：
   * 普通运营与财务都能调。assessment 与 Worker 侧 getReliability 同一
   * 口径（同一份事件、读取层现算），撤销的 No-show 单独在
   * overturnedNoShows 带出；目标不是 Worker 账号时 core 抛
   * invalid_worker 的 WorkerBanError，页面统一转 404。
   */
  workerReliability(workerId: unknown): Promise<ReliabilityDetail>;
  /**
   * Worker 读自己当前生效的 Ban（#1504，#1493 Q5、Q6）：理由与到期时刻
   * 只给本人看——Operator 写理由时就知道 Worker 会看到。不收 workerId
   * 参数，只能查会话用户自己；没 Ban / 已解除 / 已到期返回 null。
   * 只有 Worker 能调，其他角色 403。只回理由与到期时刻：操作人 id、
   * 下 Ban 时刻是平台内部信息，不给 Worker（#1493 Q5）。
   */
  myActiveBan(): Promise<Pick<ActiveBan, "reason" | "expiresAt"> | null>;
  /**
   * 以下查询所有登录用户都可调；getJob / listOpenJobs 按查看者裁剪地址
   * （#164），getAssignment 按查看者裁剪定位、照片与备注（#167、#236，
   * 见 app/core/assignment-view.ts；Organization 单的 Member 完整，
   * #1135）。Worker 的 getJob / listOpenJobs 还
   * 按可见性过滤（#387，ADR 0009）：不可见的 Job 与不存在同样返回
   * undefined；本单 Worker 例外。待付款 / 支付失败的 Job 对 Worker
   * 同样按不存在处理（#581）。Worker 的可抢列表还隐藏缺所需有效
   * Credential 的 Job（#718）：getJob 不受此过滤（详情页直开仍可见），
   * grab 照旧 credentialMissing（#624）。Operator / Requester 不受影响。
   * 送达地址的 suburb / city 只在「Worker 浏览开放中的 Job」时可见
   * （ADR 0019）：listOpenJobs 的 Worker 分支与带 openJobBrowsing 选项
   * 的 getJob 走 jobViewForOpenJobBrowsing（街道门牌、邮编、Pickup
   * Reference、坐标仍 restricted）；不带选项的 getJob 行为不变。
   */
  getJob(
    id: string,
    opts?: { openJobBrowsing?: boolean },
  ): Promise<Job | undefined>;
  /**
   * Worker 取本单的联系方式（#508）：地址四字段加联系电话。必须传
   * disputes（#576：联系方式是敏感数据，缺依赖就拒绝，不传时一律
   * undefined）；传了时三条同时满足才返回——是本单 Worker、未
   * Acceptance、Dispute 未结案（#426：结案后与 getJob 同样只剩 Suburb
   * 和城市，街道和电话不再下发）；其他情况（Job 不存在、没有
   * Assignment、不是本单 Worker、已 Acceptance、Dispute 已结案）一律
   * undefined，不抛 404。
   */
  getJobContact(jobId: string): Promise<JobContact | undefined>;
  /**
   * Worker 取本单的地址四字段（#800，#688 拆 1/3）：可见规则与
   * getJobContact 完全相同（同样必须传 disputes，#576；三条可见条件
   * 缺一不可），但只返回地址、不查也不返回 requester 电话——Assignment
   * 详情页加载时不再经 getJobContactPhone 查电话（#577 用户决定：
   * 详情页任何时候都不下发电话）。不满足条件时同样 undefined 不抛 404，
   * requester / operator 调用 403。
   */
  getJobAddress(jobId: string): Promise<JobAddress | undefined>;
  /**
   * Worker 查可见 Job 的 Requester 评分汇总（#592，下一张票的页面用）：
   * 返回 `{ average, count }`（键只有这两个，不带 raterId 或单条评分），
   * 无评分时 `{ average: null, count: 0 }`；Organization 名下的 Job
   * （requesterId 是 orgId，ADR 0007）返回该 Organization 的聚合。
   * Job 不可见或不存在同样返回 undefined（可见性判定与 getJob 一致，
   * 先判可见再查评分，不泄露 Job 存不存在）；命令只收 jobId，不能拿
   * 来查任意人的评分。
   */
  getJobRequesterRating(
    jobId: string,
  ): Promise<{ average: number | null; count: number } | undefined>;
  listOpenJobs(): Promise<Job[]>;
  /**
   * Worker 取可抢列表，每张单带 Requester 的评分汇总（#490，列表卡片
   * 用）：可见性过滤与 listOpenJobs 的 Worker 分支一致（共用同一个
   * 内部函数，列表只查一次）；requesterRating 键只有 average / count
   * （同 getJobRequesterRating），无评分 { average: null, count: 0 }。
   * 同一 Requester 名下多张单只查一次评分（请求内去重，按 requesterId
   * 聚合——Organization 名下 Job 的 requesterId 是 orgId，ADR 0007）。
   * #744 起只在「Priority Window 内 Tier 不够」（waiting）的行带
   * opensAt（= priorityUntil，页面显示「X 分钟后开放」）；可见性判定
   * 顺路算出的结果复用，不新增查询——open（含 Favorite / Tier 够 /
   * 公开阶段）的行没有这个键。#1828 起每行带大约距离（toJobKm /
   * pickupToDropoffKm，可选键，语义见字段注释），同样不新增查询。
   */
  listOpenJobsWithRequesterRating(): Promise<OpenJobWithRequesterRating[]>;
  /**
   * Worker 可抢列表的分页版（#3088，STR-017 1/2）：可见单先过滤、再排序
   * （sortOpenJobs，与路由同一份纯函数）、再切页，评分只查本页涉及的
   * requesterId（去重后各一次）——整表规模不进响应。page / pageSize 不
   * 合法（非整数、< 1、越界）压回边界：page 压到 [1, totalPages]（空表
   * 时 totalPages 记 1，行照旧为空），pageSize 压到至少 1；返回的 page /
   * pageSize 是压界后的实际值，total 是可见单总数（不是页数）。#3089 起
   * 路由接这个方法；全量版留给旧调用方，行为不变。#3115 起 opts 可带
   * filter（「只看我有空的」，#3116 由路由用 jobFitsWorkerSchedule 构造，
   * 命令层不读 availability）：在可见性过滤之后、排序与切页之前执行，
   * total 与各页都是过滤后的条数；不传时行为与 #3088 一致。
   *
   * #3365 起数据通路改走 browseOpenJobs（#3360）的只读快照事务：事务外
   * 并行预取（资料、有效 Credential、全部标记），事务内同步 pick 完成
   * 可见性 / Credential / Block / 开放阶段判定、距离、filter、排序与
   * 切页，同一快照里取回本页完整行。#3568 起开放阶段只在快照里查一次
   * （端口的 activePhases 就是那次查询，事务外不再预查）；pick 一律按
   * 「Tier 不放行」判定，本页有 waiting 行时事务结束后才算一次 Tier
   *（与评分并行），senior / certified 时这些行改回 open——Tier 结果
   * 只影响 waiting 行的键与值，hidden、total、排序、切页不受影响。
   * 可见单集合、顺序与行形状和全量路径完全一致（对照断言见
   * worker.jobs.test.ts）；每请求查库次数是常数，不随开放单数或
   * Requester 数增长。
   */
  listOpenJobsPageWithRequesterRating(opts: {
    sort: JobSort;
    page: number;
    pageSize: number;
    /**
     * 「只看我有空的」谓词（#3115）：可选；只对可见单调用。#3365 起在
     * 只读快照事务内对窄列候选（OpenJobCandidate）调用，只要求
     * timeWindow（路由的判定只读它）。
     */
    filter?: (job: Pick<Job, "timeWindow">) => boolean;
  }): Promise<{
    rows: OpenJobWithRequesterRating[];
    total: number;
    page: number;
    pageSize: number;
  }>;
  /**
   * Worker 查一张可见 Job 的开放时刻（#744，详情页的「X 分钟后开放」）：
   * 只在「Priority Window 内 Tier 不够」（waiting）时返回
   * `{ opensAt }`（= priorityUntil）；不可见与不存在同样 undefined
   * （可见性判定与 getJob 共用 visibleJobAndAssignment，不泄露
   * Job 存不存在），可抢（open）与本单 Worker（不走阶段判定，#387
   * 例外）也 undefined。只回时刻，不带 Favorite 名单、阶段配置等。
   */
  getJobOpenPhase(jobId: string): Promise<{ opensAt: Date } | undefined>;
  getAssignment(id: string): Promise<Assignment | undefined>;
  /**
   * Assignment 的聊天消息（#105）：所有角色可调，能不能看由核心
   * canViewAssignmentNow 判定（本单 Requester / Worker、Operator，以及
   * Organization 单的 Member，#1135），其余用户（含 Assignment 不存在）
   * 403；accepted 后仍可看。
   */
  listChatMessages(assignmentId: string): Promise<ChatMessage[]>;
  /**
   * 发送一条聊天消息（#105）：只有该 Assignment 的双方（Requester /
   * Worker 角色）能调，Operator 一律 403；非当事人 403；Assignment 已
   * accepted（只读）409；正文非法（空、只有空白、超长、非字符串）400。
   */
  sendChatMessage(assignmentId: string, body: unknown): Promise<ChatMessage>;
}

/**
 * core 的 Organization 错误映射成 HTTP 状态（#185 上选 A）：校验错
 * 400；角色 / 管理员错 403；查无此手机号 / 此 Member 404；重复成员 /
 * 最后一个管理员 / 解绑撞上并发替换付款方式（#1389，提示刷新后重试）
 * 409。其余错误原样抛出（含外键冲突 23503 一类数据库错误，不在这一层
 * 转成业务错误）。
 */
function organizationErrorResponse(error: unknown): unknown {
  if (error instanceof OrganizationValidationError) {
    return data(null, { status: 400 });
  }
  if (error instanceof PaymentMethodSetupRejectedError) {
    // SetupIntent 不属于本 org、没成功、没挂付款方式（#1243）：调用方
    // 提供的东西不合法，400。
    return data(null, { status: 400 });
  }
  if (
    error instanceof RequesterRoleRequiredError ||
    error instanceof OrganizationAdminRequiredError
  ) {
    return data(null, { status: 403 });
  }
  if (
    error instanceof PhoneNotRegisteredError ||
    error instanceof OrganizationMemberNotFoundError
  ) {
    return data(null, { status: 404 });
  }
  if (
    error instanceof OrganizationMemberExistsError ||
    error instanceof LastOrganizationAdminError ||
    // 解绑付款方式撞上并发替换（#1389）：状态已过期，调用方刷新后重试。
    error instanceof PaymentMethodChangedError
  ) {
    return data(null, { status: 409 });
  }
  throw error;
}

/**
 * core 的聊天错误映射成 HTTP 状态（#105）：无权访问（含 Assignment 不
 * 存在，两种情况同一个错误）403；已 accepted 只读 409。其余错误（含
 * validateChatBody 之外的校验错）原样抛出——正文校验错在命令里先于
 * chat.send 拦下（见 sendChatMessage），不会走到这里。
 */
function chatErrorResponse(error: unknown): unknown {
  if (error instanceof ChatAccessError) {
    return data(null, { status: 403 });
  }
  if (error instanceof ChatReadOnlyError) {
    return data(null, { status: 409 });
  }
  throw error;
}

/** 资金类裁决的白名单（#424）：submitMoneyVerdict 运行时不查 kind，
 * 乱写的值也会落库，命令层必须先做白名单校验。 */
const MONEY_VERDICT_KINDS = ["payWorker", "refundRequester", "split"] as const;

/**
 * listOrganizationJobs 不带分页参数时的默认页（#3616 拆 2）：第 1 页、
 * 每页 50 条——与页面路由的 ORG_JOBS_PAGE_SIZE 一致（既有调用方只传
 * orgId，不加参数也能得到一页合理大小的数据）。
 */
const ORGANIZATION_JOBS_DEFAULT_PAGE = { limit: 50, offset: 0 };

function isMoneyVerdictKind(value: unknown): value is MoneyVerdictKind {
  return MONEY_VERDICT_KINDS.some((kind) => kind === value);
}

/** 标记种类的白名单（#874）：仓库 CHECK 只收 favorite / block，乱写的
 * 值会冒成数据库错误，命令层先做白名单校验（写法同上）。 */
const REQUESTER_MARK_KINDS = ["favorite", "block"] as const;

function isRequesterMarkKind(value: unknown): value is RequesterMarkKind {
  return REQUESTER_MARK_KINDS.some((kind) => kind === value);
}

/**
 * core 的标记错误映射成 HTTP 状态（#874）：目标不是 Worker 账号（不
 * 存在、形状不对、角色不符）404。其余错误原样抛出（写法同
 * organizationErrorResponse）。
 */
function requesterMarkErrorResponse(error: unknown): unknown {
  if (error instanceof RequesterMarkWorkerNotFoundError) {
    return data(null, { status: 404 });
  }
  throw error;
}

/**
 * core 的 Additional Bonus 错误映射成 HTTP 状态（#1018）：目标不是
 * Worker 账号（不存在、形状不对、角色不符）404；金额或原因不合法
 * 400；幂等键不合法 400、同一键重复发放 409（#1282）。其余错误原样
 * 抛出（写法同 requesterMarkErrorResponse）。
 */
function additionalBonusErrorResponse(error: unknown): unknown {
  if (error instanceof AdditionalBonusWorkerNotFoundError) {
    return data(null, { status: 404 });
  }
  if (isAdditionalBonusInputError(error)) {
    return data(null, { status: 400 });
  }
  // Duplicate 必须用 is… 函数：路由测试的 vi.resetModules() 会造出两份
  // 模块实例，instanceof 判不出来（见该函数注释）。
  if (isAdditionalBonusDuplicateError(error)) {
    return data(null, { status: 409 });
  }
  throw error;
}

/** 待付款 / 支付失败的 Job 对 Worker 按不存在处理（#581，ADR 0009；
 * 状态由来见 ADR 0010）：不出现在可抢列表（listOpenJobs 只回 open），
 * getJob / grab 与 Job 不存在同样返回 undefined / 404，不泄露原因。
 * 只看 status，与 Service Area 可见性（app/core/worker-visibility.ts，
 * 只看 suburb）无关；Requester 和 Operator 不用它。 */
function hiddenFromWorker(job: Job): boolean {
  return job.status === "pendingPayment" || job.status === "paymentFailed";
}

/** 返回按 user.role 收口的 Marketplace 门面。organizations 未接时以
 * Organization 名义的操作一律 403（#9 的决定，两参调用行为不变）；
 * warrantyClaims 未接时（#356）Claim 的命令同样一律 403；disputes
 * 未接时（#424、#548、#549）四个 Dispute 命令同样一律 403，getJobContact
 * 也一律 undefined（#576）；chat 未接时（#105）两个聊天命令同样
 * 一律 403。identity 未接时（#2519）手动 Grab 不做身份核验门槛；接了
 * 就在 grab / grabBlockerFor 里拦下核验未通过的 Worker（ADR 0021）。 */
export function commandsFor(
  user: User,
  marketplace: Marketplace,
  organizations?: Organizations,
  warrantyClaims?: WarrantyClaims,
  disputes?: Disputes,
  chat?: Chat,
  identity?: IdentityVerificationStore,
): Commands {
  // 身份核验 + 工作权利门槛（#2519、#2756、#2757、#3029，ADR 0021 /
  // 0023）：只拦新的手动 Grab，已持有的 Assignment 的后续命令不碰。
  // grab 与 grabBlockerFor 各调本函数一次、共用同一回 currentWorkRights
  // 查询：identity 未接入返回 notConnected（视为通过，几个码都不压）；
  // 有当前有效记录返回 verified 与 visaExpiresOn（再判签证是否覆盖
  // Job 的 Time Window）；查不到记录时先区分「工作权利（签证）已过期」
  // 与「从未提交 / 待审核 / 已驳回 / 证件已过期」（#3029 R5-08：过期
  // 不再误报 identityUnverified），前者按有无待审的新提交返回
  // expiredPendingReview 或 expired（#3073：过期但已重新提交、正在等
  // 审核，原因从「过期」换成「审核中」，Grab 照样拒绝）、后者 unverified。
  // 区分用 Worker 核验页同一份 workRightsStatusFrom，但 latest 传
  // undefined、只多查一次 latestVerifiedFor（跳过 pending / rejected
  // 分支，只按最新一条已通过记录判 expired 或 none，none 不误报过期），
  // 只在这个没记录的分支多查这两条单行（expired 分支的待审判断复用
  // workRightsStatusFrom(latest, …).status === "pending"，与
  // /worker/identity 页同口径），有记录的主路径不加查询。「今天」按
  // 新西兰日期，有效期当天仍算通过；Marketplace 不暴露 clock，只能用
  // 当前时刻。
  async function workRightsForGrab(): Promise<
    | { kind: "notConnected" }
    | { kind: "unverified" }
    | { kind: "expired" }
    | { kind: "expiredPendingReview" }
    | { kind: "verified"; visaExpiresOn: string | null }
  > {
    if (identity === undefined) {
      return { kind: "notConnected" };
    }
    const today = localDayKey(new Date());
    const workRights = await identity.currentWorkRights([user.id], today);
    const record = workRights.get(user.id);
    if (record !== undefined) {
      return { kind: "verified", visaExpiresOn: record.visaExpiresOn };
    }
    const latestVerified = await identity.latestVerifiedFor(user.id);
    const status = workRightsStatusFrom(undefined, latestVerified, today);
    // 证件也已过期时身份本身不算核验（与 identityStatusOf 同口径），按
    // 优先级报 identityUnverified，不报 workRightsExpired。
    if (
      status.status !== "expired" ||
      latestVerified === undefined ||
      latestVerified.expiresOn < today
    ) {
      return { kind: "unverified" };
    }
    // 签证过期：再按最新一条记录区分「没有新提交」与「已有带类型的
    // 待审提交」（#3073）——待审提交不带类型（存量）时不算，仍报过期。
    const latest = await identity.latestFor(user.id);
    return workRightsStatusFrom(latest, latestVerified, today).status ===
      "pending"
      ? { kind: "expiredPendingReview" }
      : { kind: "expired" };
  }

  function denyIfNot(...roles: UserRole[]): void {
    if (!roles.includes(user.role)) {
      throw data(null, { status: 403 });
    }
  }

  // 财务专属命令（ADR 0006）：先挡角色，再挡权限——operatorPermission
  // 不是 finance（含未设置，按普通运营对待）的 Operator 同样 403。
  function denyIfNotFinance(): void {
    denyIfNot("operator");
    if (user.operatorPermission !== "finance") {
      throw data(null, { status: 403 });
    }
  }

  /** Organizations 没接进门面时，Organization 专属命令一律 403。 */
  function denyIfNoOrganizations(): Organizations {
    if (organizations === undefined) {
      throw data(null, { status: 403 });
    }
    return organizations;
  }

  /** WarrantyClaims 没接进门面时，Claim 的命令一律 403（#356 起）。 */
  function denyIfNoWarrantyClaims(): WarrantyClaims {
    if (warrantyClaims === undefined) {
      throw data(null, { status: 403 });
    }
    return warrantyClaims;
  }

  /** Disputes 没接进门面时，四个 Dispute 命令一律 403（#424、#548、#549）。 */
  function denyIfNoDisputes(): Disputes {
    if (disputes === undefined) {
      throw data(null, { status: 403 });
    }
    return disputes;
  }

  /** Chat 没接进门面时，两个聊天命令一律 403（#105）。 */
  function denyIfNoChat(): Chat {
    if (chat === undefined) {
      throw data(null, { status: 403 });
    }
    return chat;
  }

  /**
   * 以 Organization 名义操作时的实际 requesterId（ADR 0007）：id 形状
   * 先校验（非法按不存在处理，含 NUL 的串绝不能进 PostgreSQL），成员
   * 关系每次实时查库——被移除的 Member 立即被拒。校验都在调 marketplace
   * （扣款）和仓库之前。
   */
  async function orgIdIfMember(onBehalfOf: string): Promise<string> {
    const orgs = denyIfNoOrganizations();
    if (
      !isValidOrgId(onBehalfOf) ||
      !(await orgs.isMember(onBehalfOf, user.id))
    ) {
      throw data(null, { status: 403 });
    }
    return onBehalfOf;
  }

  /** 命令的可选 onBehalfOf 参数 → 实际 requesterId：缺省是会话用户。 */
  async function requesterIdFor(
    opts: OnBehalfOfOpts | undefined,
  ): Promise<string> {
    return opts?.onBehalfOf === undefined
      ? user.id
      : await orgIdIfMember(opts.onBehalfOf);
  }

  /**
   * 操作者此刻在 onBehalfOf 里的成员行（角色与上限），每次现查、不缓存，
   * 动钱的权限只认它（输入里夹带的值到不了 core）。orgIdIfMember 刚查
   * 过成员关系，两次查询之间被移出 Organization → 403（#867 验收补：
   * 原先在这里返回 undefined，会不设限直接扣款）。
   */
  async function liveMemberOf(onBehalfOf: string): Promise<OrganizationMember> {
    const member = await denyIfNoOrganizations().getMember(
      onBehalfOf,
      user.id,
    );
    if (member === undefined) throw data(null, { status: 403 });
    return member;
  }

  /**
   * 企业标记的改、撤权限（#3708，#3662 收紧 #740 决定 A）：个人名义
   * 放行；以 Organization 名义时成员关系与角色实时查库（被移出即
   * 403），Org Admin 可改、撤任何一条，普通 Member 只能动自己做的——
   * 已有标记的 markedBy 不是本人（含 marked_by 为 NULL 的旧行）就
   * 403、不写库，没有标记时成员可以新建。检查放在进 core（目标
   * Worker 校验，404）之前，403 一律发生在写库之前。
   */
  async function denyIfNotOrgMarkOwner(
    opts: OnBehalfOfOpts | undefined,
    ownerId: string,
    workerId: string,
  ): Promise<void> {
    if (opts?.onBehalfOf === undefined) {
      return;
    }
    const member = await liveMemberOf(opts.onBehalfOf);
    if (member.role === "admin") {
      return;
    }
    const existing = await marketplace.requesterMarkDetailFor(
      ownerId,
      workerId,
    );
    if (existing !== undefined && existing.markedBy !== user.id) {
      throw data(null, { status: 403 });
    }
  }

  /**
   * 操作者以 Organization 名义动钱时的单张付款上限（#866，ADR 0010；
   * #867 起加价共用；批准 Variation 自 #1038 B1 起不再走这里——任何
   * Member 都不设单张上限）：成员行实时查库（orgIdIfMember
   * 刚查过成员关系，这里补角色与上限；两次查询之间被移除 →
   * 两种模式都 403）。管理员不限额（set 端就不许给管理员设上限）；已授权
   * 的 Member 返回本人上限——每次现查，输入里夹带的值到不了 core。
   * 发布走严格模式（strict）：未授权的普通 Member → 403，
   * 判断在调 marketplace 之前，不落库、不创建 PaymentIntent、不扣款。
   * 改价走宽松模式（#1038 决定 B）：未授权的普通 Member 返回上限 0 并
   * 带 unauthorized 标记——core 只在加价时比较上限（价格恒为正，0 拦
   * 得住任何加价、拦不住降价），任何加价都在扣款前抛
   * PaymentLimitExceededError，调用方按 unauthorized 把它映射成 403
   * （权限问题），已授权 Member 超限照旧 400（金额问题）。非成员
   * 两种模式都进不来（orgIdIfMember 403）。
   */
  async function paymentLimitFor(
    onBehalfOf: string,
    strict: boolean,
  ): Promise<{ limitCents: Cents | undefined; unauthorized: boolean }> {
    const member = await liveMemberOf(onBehalfOf);
    const unauthorized =
      member.role === "member" && !Object.hasOwn(member, "paymentLimitCents");
    if (strict && unauthorized) {
      throw data(null, { status: 403 });
    }
    return {
      // 宽松模式的 0 只是「挡加价」的哨兵：到不了网关（core 在扣款前
      // 抛），也不落库。
      limitCents: unauthorized ? 0 : member.paymentLimitCents,
      unauthorized,
    };
  }

  /**
   * 按查看者取出可见的 Job 及其 Assignment（getJob 的可见性判定，
   * getJobRequesterRating #592 起共用）。可见性来源是三张票：#387
   * （Worker 查 Job 按 Service Area / Category / 装备过滤，本单
   * Worker 例外——Grab 之后即使改了 Service Area 也能看到自己那张
   * 单）、#581（待付款 / 支付失败的 Job 对 Worker 按不存在处理）和
   * #874（被该 Requester 标为 Block 的 Worker 看不到 TA 的 Job，
   * 本单 Worker 例外同样适用）。
   * 不可见与不存在同样返回 undefined，不泄露原因（隐私：不能据此
   * 推断出 Job 地址与 Worker 常驻 suburb 的距离）。只做可见性，地址
   * 裁剪（jobViewFor）和 Dispute 结案裁剪留给各命令自己。
   * #744 起把开放阶段判定（#742）的结果一起带出：非 Worker 角色、
   * 本单 Worker（不走阶段判定）是 undefined，其余是
   * openPhaseAccessFor 的返回——waiting 时调用方才知道开放时刻，不
   * 用再查一次阶段记录。阶段查询仍在 Block / Service Area 过滤之后
   *（被挡的 Job 不查阶段，维持省库查的口径）。
   */
  async function visibleJobAndAssignment(
    jobId: string,
  ): Promise<
    | {
        job: Job;
        assignment: Assignment | undefined;
        access: OpenPhaseAccess | undefined;
      }
    | undefined
  > {
    const job = await marketplace.getJob(jobId);
    if (job === undefined) {
      return undefined;
    }
    // 待付款 / 支付失败的 Job 对 Worker 按不存在处理（#581）：放在查
    // Assignment 之前——这两种状态的 Job 不会有 Assignment，本单 Worker
    // 例外不适用。Requester 和 Operator 不过滤。
    if (user.role === "worker" && hiddenFromWorker(job)) {
      return undefined;
    }
    const assignment = await marketplace.getAssignmentForJob(jobId);
    // 本单 Worker 例外（#387）：Grab 之后即使改了 Service Area 也能看到
    // 自己那张单（worker.assignments.$assignmentId 依赖这一点）。Block
    // 只挡「别人的单」（#874，#738 的决定）：判断放在同一个 if 里，被
    // 该 Requester 标为 Block 的 Worker 自己已接下的那一单不受影响
    //（Favorite 专属期同理，#742：已接下的单不走阶段判定）。
    let access: OpenPhaseAccess | undefined;
    if (user.role === "worker" && assignment?.workerId !== user.id) {
      const [profile, { isJobVisibleToWorker }, mark] = await Promise.all([
        marketplace.getWorkerProfile(user.id),
        import("../core/worker-visibility"),
        marketplace.requesterMarkFor(job.requesterId, user.id),
      ]);
      // 先 Block 再阶段（#742）：block 同 #874 按不存在处理；剩下的交
      // 给开放阶段判定，hidden（Favorite 专属期内的非 Favorite）与
      // Block 同样 undefined，waiting（Priority Window）本票仍可见。
      if (mark === "block" || !isJobVisibleToWorker(profile, job)) {
        return undefined;
      }
      access = await marketplace.openPhaseAccessFor(job, user.id, mark);
      if (access.kind === "hidden") {
        return undefined;
      }
    }
    return { job, assignment, access };
  }

  /**
   * missingEquipmentForJob 的实现（#2808）：逐项判断，判断顺序照
   * visibleJobAndAssignment——先 Block，再判阶段；任一项不满足就返回
   * undefined（其他不可见原因照旧 404，不泄露）。Equipment 条件单独
   * 摘出来判：isJobVisibleToWorker 把 Job 的 requiredEquipment 清空后
   * 再判一次可见性（不改 worker-visibility.ts），为真说明除 Equipment
   * 外全部符合，此时才算缺了哪些。isJobVisibleToWorker 动态 import，
   * 理由同 visibleJobAndAssignment（nz-suburbs 大表不进 bundle）。查库
   * 次数是常数：Job、标记、资料、阶段各一次；不下发 Job 的任何字段，
   * Worker 的常驻 suburb 是位置隐私，不进日志与返回值。
   */
  async function missingEquipmentForJob(
    jobId: string,
  ): Promise<EquipmentId[] | undefined> {
    if (user.role !== "worker") {
      return undefined;
    }
    const job = await marketplace.getJob(jobId);
    if (job === undefined || hiddenFromWorker(job) || job.status !== "open") {
      return undefined;
    }
    const mark = await marketplace.requesterMarkFor(job.requesterId, user.id);
    if (mark === "block") {
      return undefined;
    }
    const [profile, { isJobVisibleToWorker }] = await Promise.all([
      marketplace.getWorkerProfile(user.id),
      import("../core/worker-visibility"),
    ]);
    if (
      profile === undefined ||
      !isJobVisibleToWorker(profile, { ...job, requiredEquipment: [] })
    ) {
      return undefined;
    }
    const access = await marketplace.openPhaseAccessFor(job, user.id, mark);
    if (access.kind === "hidden") {
      return undefined;
    }
    const missing = (job.requiredEquipment ?? []).filter(
      (id) => !profile.equipment.includes(id),
    );
    return missing.length > 0 ? missing : undefined;
  }

  /**
   * grab 与 grabBlockerFor（#746）共用的可见性门禁（#387 / #874 / #742，
   * 原是 grab 内联的一段，抽出来保证两条命令口径一致）：不可见的 Job
   * 抛 404，与不存在同口径（ADR 0009），必须在对 Job 做任何事之前拒绝，
   * Job 状态才不变。isJobVisibleToWorker 在函数里动态 import：静态
   * import 会把约 234KB 的 nz-suburbs 中心点表带进客户端 bundle（先例见
   * requester.jobs.new.tsx 的 loader）。Block 门禁（#874）与开放阶段
   *（#742）同口径：被该 Job 的 Requester 标为 Block、或处在 Favorite
   * 专属期内的非 Favorite，都按不存在处理（不泄露被 Block / 还没轮到）。
   * 先 Block 再阶段（#1050，#742 的口径）：被 Block 的 Worker 不查阶段
   * 记录，404 直接来自 Block 判定。返回 Job 快照与 openPhaseAccessFor
   * 的结果；waiting（Priority Window 内 Tier 不够）的 Worker 看得到
   * 这张单，由调用方决定抛 openPhase 还是并入优先级表。tierMemo 是
   * 调用方命令函数局部新建的请求内缓存格（#1050）：Grab 请求里开放
   * 阶段判定、grabBlockersFor 与 core grab 共用，Tier 整个请求最多算
   * 一次；grabBlockerFor（详情页）同样传，不传时现算、行为不变。
   */
  async function visibleJobForGrab(
    jobId: string,
    tierMemo?: TierMemo,
  ): Promise<{ job: Job; access: OpenPhaseAccess }> {
    const [job, profile, { isJobVisibleToWorker }] = await Promise.all([
      marketplace.getJob(jobId),
      marketplace.getWorkerProfile(user.id),
      import("../core/worker-visibility"),
    ]);
    if (
      job === undefined ||
      hiddenFromWorker(job) ||
      !isJobVisibleToWorker(profile, job)
    ) {
      throw data(null, { status: 404 });
    }
    const mark = await marketplace.requesterMarkFor(job.requesterId, user.id);
    // 先 Block 再阶段（#1050）：block 与 hidden 同样 404（不区分原因），
    // 但 Block 判定在阶段查询之前——被 Block 的 Worker 不读阶段记录。
    if (mark === "block") {
      throw data(null, { status: 404 });
    }
    const access = await marketplace.openPhaseAccessFor(
      job,
      user.id,
      mark,
      tierMemo,
    );
    if (access.kind === "hidden") {
      throw data(null, { status: 404 });
    }
    return { job, access };
  }

  /**
   * listOpenJobs / listOpenJobsWithRequesterRating 共用的 Worker 分支
   * （#490 起两份可见性过滤合成一份）：按 Service Area / Category / 装备
   * 过滤（#387，ADR 0009），再滤掉缺 Job 所需有效 Credential 的 Job
   * （#718，口径与 #624 的 Grab 门槛一致：validCredentialTypeIdsFor +
   * missingCredentials），再滤掉被该 Job 的 Requester 标 Block 的
   * （#874：getJob / grab 同样挡，见各自实现），之后用 jobViewFor 裁剪
   * 地址。Credential 过滤
   * 只在列表做，getJob / grab 预检不走这里（详情页直开仍可见，
   * grab 照旧 credentialMissing，#183 决定 4）。列表、Worker 资料、
   * 有效 Credential 集合都只查一次，两个命令不重复查。动态 import 的
   * 原因同 grab（worker-visibility 带 nz-suburbs 大表；
   * credential-requirement 顺路同写法；#1828 的 job-distance 同样带
   * 大表）。没有任何 Job 带 Credential
   * 要求时跳过有效集合的查询（绝大多数请求，省一次库查）。#744 起把
   * 开放阶段判定（#742）的结果一起带出，waiting 行的开放时刻由
   * listOpenJobsWithRequesterRating 透出，这里不额外查阶段记录。
   * #1828 起顺路算每个可见 Job 的大约距离（纯查表 + 算术，不加查库），
   * 在裁剪前算（裁剪视图不保证带全地址字段），两个命令共用一次。
   * #2428（ADR 0019）起行里的 Job 走 jobViewForOpenJobBrowsing：Worker
   * 浏览开放 Job 看得到送达 suburb / city，街道门牌、邮编、Pickup
   * Reference、坐标仍不下发。
   */
  async function visibleOpenJobsForWorker(): Promise<VisibleOpenJobRow[]> {
    // 请求内的 Tier 缓存格（#1050）：列表里不管有几张处于 Priority
    // Window 的非 Favorite Job，Tier 整个请求最多算一次；格子是函数
    // 局部变量，不跨请求（多实例约束，规则 / Credential 改动立即生效）。
    const tierMemo: TierMemo = {};
    const jobs = await marketplace.listOpenJobs();
    const credentialRequired = jobs.some(
      (job) => (job.requiredCredentials?.length ?? 0) > 0,
    );
    const [
      profile,
      { isJobVisibleToWorker },
      valid,
      { missingCredentials },
      { jobDistancesKm },
    ] = await Promise.all([
      marketplace.getWorkerProfile(user.id),
      import("../core/worker-visibility"),
      // 有效集合每个请求现查、不缓存：其他实例审核 / 到期要立即生效。
      credentialRequired
        ? marketplace.validCredentialTypeIdsFor(user.id)
        : Promise.resolve(new Set<string>()),
      import("../core/credential-requirement"),
      import("../core/job-distance"),
    ]);
    const visible = jobs
      .filter((job) => isJobVisibleToWorker(profile, job))
      .filter(
        (job) => missingCredentials(job.requiredCredentials, valid).length === 0,
      );
    // Block 过滤（#874，ADR 0009：被 Block 的 Requester 的 Job 按不存在
    // 处理）：与标记的 owner 同口径（ADR 0007——Organization 的标记写
    // 进来就自动对 Member 发布的 Job 生效）。#742 起同一次查询还要喂
    // 开放阶段判定（favorite / block / 无标记），所以缓存的是标记本身。
    // #3355 起一次查出该 Worker 被各 owner 标的全部标记
    //（listRequesterMarksForWorker，#3299：查库次数不随 Requester 数
    // 增长），放进局部 Map；不跨请求缓存（多实例约定，取消 Block 要
    // 立即生效）。
    const requesterIds = [...new Set(visible.map((job) => job.requesterId))];
    const allMarks = await marketplace.requesterMarksForWorker(user.id);
    const marks = new Map<string, RequesterMarkKind | undefined>();
    for (const id of requesterIds) marks.set(id, allMarks.get(id));
    // 先 Block 再阶段（#742）：block 直接滤掉（#874，ADR 0009），不进
    // 批量阶段查询——被 Block 的单不查阶段记录。
    const unblocked = visible.filter(
      (job) => marks.get(job.requesterId) !== "block",
    );
    // 开放阶段判定整批一次（#2474，判定本体与单张版共用同一实现）：
    // 不再逐张 getJobOpenPhase，查库次数不随可见单数增长。hidden
    //（Favorite 专属期内的非 Favorite）按不存在滤掉；waiting（Priority
    // Window）仍可见，Grab 在下面的 grab 命令里拒绝（#1049）。#744 起
    // 判定结果留给调用方（listOpenJobsWithRequesterRating 用 waiting 行
    // 的 opensAt），列表不为提示单独查阶段记录。一张没剩（全被 Block 或
    // 没有可见单）时不发阶段查询。
    let accesses: Map<string, OpenPhaseAccess>;
    if (unblocked.length === 0) {
      accesses = new Map();
    } else {
      accesses = await marketplace.openPhaseAccessForJobs(
        unblocked,
        user.id,
        marks,
        tierMemo,
      );
    }
    const allowed: Array<{ job: Job; access: OpenPhaseAccess }> = [];
    // 按 visible 原来的顺序（listOpenJobs 的顺序）丢掉 Block 与 hidden。
    for (const job of visible) {
      const access = accesses.get(job.id);
      if (access !== undefined && access.kind !== "hidden") {
        allowed.push({ job, access });
      }
    }
    return allowed.map((row) => ({
      // 浏览视图（ADR 0019）：Worker 看开放中的 Job 补回送达 suburb /
      // city，街道门牌、邮编、Pickup Reference、坐标仍裁掉。
      job: jobViewForOpenJobBrowsing(user, row.job, undefined),
      access: row.access,
      // 大约距离（#1828）：用裁剪前的原始 Job 算（裁剪视图不保证带全
      // 地址字段），jobDistancesKm 只往返回值里写数字。
      ...jobDistancesKm(profile, row.job),
    }));
  }

  /**
   * 给（排序 / 切页后的）可见单行带上 Requester 评分（#490）：全量版与
   * 分页版（#3088）共用，评分对本页传入行去重后的 requesterId 一次批量查询（ratingSummariesFor）——
   * 分页版传本页的行，评分汇总就不随全表增长（STR-017）。
   */
  async function withRequesterRatings(
    rows: VisibleOpenJobRow[],
  ): Promise<OpenJobWithRequesterRating[]> {
    // 本页 Requester 的评分一条批量查询（#3357，#3299）：传入行去重后
    // 的 requesterId 一次 ratingSummariesFor，不再逐个 ratingSummaryFor
    //（N+1，一页最多 30 条）。同一 Requester 名下的多张单共享一项；
    // 多实例部署下仍不做跨请求缓存，每请求现查。
    const summaries = await marketplace.ratingSummariesFor([
      ...new Set(rows.map((row) => row.job.requesterId)),
    ]);
    return rows.map((row) => {
      const { job, access } = row;
      // Map 按 jobs 的 requesterId 集合填满，必命中；回退值只是让类型
      // 收窄（不写非空断言），不会真的走到。
      const summary =
        summaries.get(job.requesterId) ?? { average: null, count: 0 };
      // 键只有 average / count，逐字段写：不把 raterId 或单条评分带出去。
      // opensAt 只在 waiting 行写（#744）：open（含 Favorite / Tier
      // 够 / 公开阶段）不写这个键——不区分「是 Favorite」和「Tier 够」，
      // 也不暴露 Requester 设过 Favorite（#15 的顾虑）。
      return {
        job,
        requesterRating: { average: summary.average, count: summary.count },
        ...(access.kind === "waiting" ? { opensAt: access.opensAt } : {}),
        // 大约距离（#1828）：visibleOpenJobsForWorker 在裁剪前算好，
        // 这里只透出数字；查不到中心点的键照原样不写（取整与文案在
        // 展示层）。job 行按 ADR 0019 带送达 suburb / city（浏览开放
        // Job 的 Worker），街道门牌、邮编、Pickup Reference 仍不下发。
        ...(row.toJobKm === undefined ? {} : { toJobKm: row.toJobKm }),
        ...(row.pickupToDropoffKm === undefined
          ? {}
          : { pickupToDropoffKm: row.pickupToDropoffKm }),
      };
    });
  }

  /**
   * Rework 裁决（#548）：两种 Operator 权限都能下（#22 决定 2A——Rework
   * 不动钱，不设财务门槛），命令对象上的 orderDisputeRework 与
   * submitDisputeVerdict 的 kind === "rework" 分支共用这一段。
   */
  async function orderDisputeRework(
    assignmentId: string,
  ): Promise<DisputeRecord> {
    denyIfNot("operator");
    return denyIfNoDisputes().orderRework(user.id, assignmentId);
  }

  /**
   * No-show 误判裁定（#2691）：两种 Operator 权限都能做（不动钱，ADR
   * 0006，写法同 orderDisputeRework）；verdict 与记录状态的校验都在
   * core（门面先过白名单，存储层在写入前看 kind 与已裁与否），这层
   * 不重复检查。
   */
  async function resolveNoShowAppeal(
    assignmentId: string,
    verdict: unknown,
  ): Promise<DisputeRecord> {
    denyIfNot("operator");
    return denyIfNoDisputes().resolveNoShowAppeal(
      user.id,
      assignmentId,
      verdict,
    );
  }

  /**
   * getJobContact / getJobAddress 共用的可见性判定（#508，#800 起两份）：
   * 通过时返回 Job，地址四字段由两个命令自己逐字段取。顺序不能变——
   * 角色检查（requester / operator 403）在最前；联系方式是敏感数据，
   * Dispute 结案检查是必需项：必须传 disputes（#576），不传就整个拒绝
   * （undefined），不能跳过检查照常下发。本单 Assignment 用
   * getAssignmentForJob 取（#892 起只返回没写 abandonedAt 的在用记录，
   * 被放弃的旧记录自然轮空）。时机与 getJob 的裁剪一致（jobViewFor）：
   * Acceptance 前、Dispute 未结案、未免责退出（#402 / #616）才通过。
   * Dispute 结案后 Assignment 停在 disputed、不写 acceptedAt，只看
   * acceptedAt 会漏（#426）；免责退出后停在 withdrawn 同理。不满足
   * 任何一条都返回 undefined，不泄露原因。
   */
  async function jobIfContactVisible(
    jobId: string,
  ): Promise<Job | undefined> {
    denyIfNot("worker");
    if (disputes === undefined) {
      return undefined;
    }
    const job = await marketplace.getJob(jobId);
    if (job === undefined) {
      return undefined;
    }
    const assignment = await marketplace.getAssignmentForJob(jobId);
    if (assignment === undefined || assignment.workerId !== user.id) {
      return undefined;
    }
    const dispute = await disputes.get(assignment.id);
    if (
      assignment.acceptedAt !== undefined ||
      dispute?.resolvedAt !== undefined ||
      assignment.status === "withdrawn"
    ) {
      return undefined;
    }
    return job;
  }

  return {
    async publishJob(input) {
      denyIfNot("requester");
      const requesterId = await requesterIdFor(input);
      // Member 使用 Organization 付款方式的授权（#866，ADR 0010）：
      // 严格模式——未授权或成员行没了 403，管理员不限额。
      const paymentLimitCents =
        input.onBehalfOf === undefined
          ? undefined
          : (await paymentLimitFor(input.onBehalfOf, true)).limitCents;
      // 离线扣款的付款方式（#1125，ADR 0010）：在权限判断之后、进 core
      // 之前实时读 Organization 的绑定——还没绑定 409（#523 拆票决定 4），
      // 不落库、不建 PaymentIntent。取到的值写在展开之后覆盖输入，输入
      // 夹带的 customer 到不了 core。409 带 reason=noPaymentMethod（#2006）：
      // 409 的另一个来源（别人的提交令牌，core 归属比对不过）响应体是
      // null，路由按 reason 区分，不用查库反推——令牌已落库又没绑付款
      // 方式时，查库反推会把可读提示吞掉。
      const customer =
        input.onBehalfOf === undefined
          ? undefined
          : await denyIfNoOrganizations().getSavedPaymentMethod(
              input.onBehalfOf,
            );
      if (input.onBehalfOf !== undefined && customer === undefined) {
        throw data({ reason: "noPaymentMethod" }, { status: 409 });
      }
      // requesterId / publishedBy / paymentLimitCents 以会话与成员关系
      // 为准：放在展开之后，输入里夹带的值（含个人发布时夹带的
      // publishedBy）一律被覆盖（publishedBy / paymentLimitCents 为
      // undefined 时 marketplace 不写 / 不设限）。
      try {
        return await marketplace.publishJob({
          ...input,
          requesterId,
          publishedBy: input.onBehalfOf === undefined ? undefined : user.id,
          paymentLimitCents,
          customer,
        });
      } catch (error) {
        // 别人的提交令牌（#1433）：core 里归属比对不过（查回的 Job 不是
        // 本次提交者的 requesterId + publishedBy）原样抛出，这里映射 409。
        // 响应体是 null：不带对方 Job 的任何信息（是否存在、id、令牌）。
        // 同一身份的重复提交不会到这里（core 已按归属直接返回已有 Job）。
        // 按 name 判断，不用 instanceof（vi.resetModules 的路由测试会让
        // 两边各持一份 marketplace.ts 实例，同 isPaymentLimitExceededError）。
        if (
          error instanceof Error &&
          error.name === "JobSubmissionDuplicateError"
        ) {
          throw data(null, { status: 409 });
        }
        // 超过单张上限（#866）：金额是发布者自己填的（不是权限问题），
        // core 按「价格 + Service Fee」总额拒绝时映射 400；其余错误
        // 原样抛出（含 PublishJobRejectedError，路由按字段回填表单）。
        if (isPaymentLimitExceededError(error)) {
          throw data(null, { status: 400 });
        }
        throw error;
      }
    },
    async accept(assignmentId, opts) {
      denyIfNot("requester");
      // requesterId 先单独求值：它的成员校验（orgIdIfMember，不是 Member
      // 时 403）要先过。操作成员另传会话里的 user.id（#3797 拆 2）：企业单
      // 的 requesterId 是 orgId（ADR 0007），不能拿它当操作成员；opts 里
      // 夹带的值一律不采信。
      const requesterId = await requesterIdFor(opts);
      return marketplace.accept(requesterId, assignmentId, user.id);
    },
    async changeJobPrice(jobId, newPrice, opts) {
      denyIfNot("requester");
      const requesterId = await requesterIdFor(opts);
      // 加价受操作者的单张上限约束（#867）：宽松模式取上限，个人名义
      // 不检查。未授权的普通 Member 按 0 处理（#1038 决定 B）：core 只
      // 在加价时比较上限，任何加价都在记 Top-up 前被拒，降价照常。
      const limit =
        opts?.onBehalfOf === undefined
          ? { limitCents: undefined, unauthorized: false }
          : await paymentLimitFor(opts.onBehalfOf, false);
      try {
        return await marketplace.changeJobPrice(
          requesterId,
          jobId,
          newPrice,
          limit.limitCents,
          // 页面确认时的旧价（#3201）：原样透传给 Core 第 5 参，并发
          // 落败时 Core 抛 JobPriceChangedError（下面原样上抛，路由
          // 映射 409）。
          opts?.expectedPrice,
        );
      } catch (error) {
        // 超过本人上限（#867）：金额是操作者自己填的（不是权限问题），
        // core 拒绝时映射 400；未授权的普通 Member 加价（#1038 决定 B，
        // 上限按 0 处理触发同一错误）是权限问题，映射 403。其余错误
        // 原样抛出。
        if (isPaymentLimitExceededError(error)) {
          throw data(null, { status: limit.unauthorized ? 403 : 400 });
        }
        throw error;
      }
    },
    async abandonTopUp(jobId, opts) {
      denyIfNot("requester");
      const requesterId = await requesterIdFor(opts);
      // 放弃补付按付款权限放行（#2351，#2172 人的决定「谁有权发起这笔
      // 补付，谁就能付」）：以 Organization 名义时现查成员行交给 core
      // 判（canPayTopUp，与加价同一个上限口径）；个人名义不传。
      const member =
        opts?.onBehalfOf === undefined
          ? undefined
          : await liveMemberOf(opts.onBehalfOf);
      try {
        return await marketplace.abandonTopUp(requesterId, jobId, member);
      } catch (error) {
        // 没被授予上限或上限不够付这笔补付：是权限问题，一律 403。
        if (isPaymentLimitExceededError(error)) {
          throw data(null, { status: 403 });
        }
        throw error;
      }
    },
    async cancelJob(jobId, opts) {
      denyIfNot("requester");
      // 页面确认时的旧价（#3316）与当时看到的 Job 状态（#3827）：原样
      // 透传给 Core 第 3、4 参，并发落败时 Core 抛 JobPriceChangedError /
      // JobStatusChangedError，都原样上抛（价格的由路由映射 409；状态
      // 的路由入口与 409 由 #3828 接）。
      return marketplace.cancelJob(
        await requesterIdFor(opts),
        jobId,
        opts?.expectedPrice,
        opts?.expectedStatus,
      );
    },
    checkPublishTimeWindow(start, end) {
      denyIfNot("requester");
      return marketplace.publishTimeWindowRejection(start, end);
    },
    async reopenAfterNoShow(jobId, opts, newEnd) {
      denyIfNot("requester");
      return marketplace.reopenAfterNoShow(
        await requesterIdFor(opts),
        jobId,
        newEnd,
      );
    },
    async canReopenAfterNoShow(jobId, opts) {
      denyIfNot("requester");
      return marketplace.canReopenAfterNoShow(
        await requesterIdFor(opts),
        jobId,
      );
    },
    async reopenOptionsAfterNoShow(jobId, opts) {
      denyIfNot("requester");
      return marketplace.reopenOptionsAfterNoShow(
        await requesterIdFor(opts),
        jobId,
      );
    },
    async hideJob(jobId, opts) {
      denyIfNot("requester");
      return marketplace.hideJob(await requesterIdFor(opts), jobId);
    },
    async reject(assignmentId, input, opts) {
      denyIfNot("requester");
      // requesterId 先单独求值：它的成员校验（orgIdIfMember，不是 Member
      // 时 403）要先过。操作成员另传会话里的 user.id（#3797）：企业单的
      // requesterId 是 orgId（ADR 0007），不能拿它当操作成员；input 里夹带
      // 的值一律不采信。
      const requesterId = await requesterIdFor(opts);
      return marketplace.reject(requesterId, assignmentId, input, user.id);
    },
    async approveVariation(assignmentId, opts) {
      denyIfNot("requester");
      // 不设单张付款上限（#1038 B1：任何 Member 以 Organization 名义
      // 批准都放行），只有 Variation 自身的累计上限（#530，core 校验）。
      return marketplace.approveVariation(
        await requesterIdFor(opts),
        assignmentId,
      );
    },
    async rejectVariation(assignmentId, opts) {
      denyIfNot("requester");
      return marketplace.rejectVariation(
        await requesterIdFor(opts),
        assignmentId,
      );
    },
    async escalateDispute(assignmentId, opts) {
      // #549：返工提交证据后只有 Requester 能交终裁（可 Organization 代发，
      // 名下 Job 的 requesterId 是 orgId，与 requesterIdFor 的结果对得上）。
      // 留痕记实际操作的会话用户（#1349，ADR 0007）：以 Organization 名义
      // 操作时是 Member 的 user id，不是 orgId。
      denyIfNot("requester");
      return denyIfNoDisputes().escalate(
        await requesterIdFor(opts),
        assignmentId,
        user.id,
      );
    },
    async grab(jobId, opts) {
      denyIfNot("worker");
      // 请求内的 Tier 缓存格（#1050）：开放阶段判定（visibleJobForGrab）、
      // grabBlockersFor 与 core grab 的并发上限共用，一次 Grab 整个请求
      // 只算一次 Tier；格子是函数局部变量，不跨请求（多实例约束）。
      const tierMemo: TierMemo = {};
      const { job, access } = await visibleJobForGrab(jobId, tierMemo);
      // #746（票上 decided 评论的方案 A）：404 门禁之后先跑和详情页
      // grabBlockerFor 同一套事先评估，多个原因按展示优先级取唯一一个
      // 抛 409（AC3：页面显示的原因 = POST 返回的码）；没有原因再调
      // marketplace.grab——它仍是权威判定，竞争下仍可能拒 priceChanged /
      // overlap / concurrencyLimit。claimJob 原子段内部的判定顺序不动
      //（有契约用例锁定，与展示优先级不同是有意的）。
      const blockers = await marketplace.grabBlockersFor(user.id, jobId, {
        tierMemo,
      });
      const workRights = await workRightsForGrab();
      if (workRights.kind === "unverified") {
        blockers.codes.push("identityUnverified");
      }
      if (workRights.kind === "expiredPendingReview") {
        // 签证过期但已有待审的新提交（#3073）：照旧拒绝（ADR 0023），
        // 原因从「过期」换成「审核中」，与详情页显示的同一码一致。
        blockers.codes.push("workRightsPendingReview");
      }
      if (workRights.kind === "expired") {
        // 工作权利（签证）过期单独成受限原因（#3029 R5-08）：已核验但
        // 签证过期的 Worker 不再误报 identityUnverified。
        blockers.codes.push("workRightsExpired");
      }
      if (
        workRights.kind === "verified" &&
        !visaCoversJob(workRights.visaExpiresOn, job.timeWindow.end)
      ) {
        blockers.codes.push("visaExpiresBeforeJob");
      }
      if (access.kind === "waiting") {
        // #1049：Priority Window 内 Tier 不够（waiting）的 Worker 看得到
        // 这张单，Grab 被拒 openPhase；原因码并入同一张优先级表取唯一
        // 一个——其余原因优先级都更高，同时成立时显示那个。
        blockers.codes.push("openPhase");
      }
      const primary = primaryGrabBlocker(blockers.codes);
      if (primary !== undefined) {
        // missing 只属于 credentialMissing（#1971）：Ban 排到首位后，
        // 其余码（banned / openPhase…）不带 missing。
        throw new GrabRejectedError(
          primary,
          primary === "credentialMissing" ? blockers.missing : undefined,
        );
      }
      return marketplace.grab(user.id, jobId, {
        expectedPrice: opts?.expectedPrice,
        tierMemo,
      });
    },

    async grabBlockerFor(jobId) {
      denyIfNot("worker");
      // 同 grab 的请求内缓存格（#1050）：详情页一次请求里开放阶段判定
      // 与 grabBlockersFor 共用一次 Tier 判定。
      const tierMemo: TierMemo = {};
      const { job, access } = await visibleJobForGrab(jobId, tierMemo);
      // Job 已不是 open：没有「不能 Grab 的原因」可言（详情页对非 open
      // 的 Job 不显示 Grab 按钮），undefined 即无原因。评估也省了。
      if (job.status !== "open") {
        return undefined;
      }
      const blockers = await marketplace.grabBlockersFor(user.id, jobId, {
        tierMemo,
      });
      const codes = [...blockers.codes];
      const workRights = await workRightsForGrab();
      if (workRights.kind === "unverified") {
        codes.push("identityUnverified");
      }
      if (workRights.kind === "expiredPendingReview") {
        // 签证过期但已有待审的新提交（#3073）：同 grab——照样拒绝，
        // 原因从「过期」换成「审核中」。
        codes.push("workRightsPendingReview");
      }
      if (workRights.kind === "expired") {
        // 工作权利（签证）过期单独成受限原因（#3029 R5-08）：同 grab。
        codes.push("workRightsExpired");
      }
      // 签证到期早于 Time Window 结束（#2757，ADR 0023）：压码之外把
      // 到期日留在局部，primary 命中它时随原因一起下发（页面显示文案
      // 用）。
      let rejectedVisaExpiresOn: string | null = null;
      if (
        workRights.kind === "verified" &&
        !visaCoversJob(workRights.visaExpiresOn, job.timeWindow.end)
      ) {
        codes.push("visaExpiresBeforeJob");
        rejectedVisaExpiresOn = workRights.visaExpiresOn;
      }
      if (access.kind === "waiting") {
        codes.push("openPhase");
      }
      const primary = primaryGrabBlocker(codes);
      // missing 只属于 credentialMissing（#1971）：primary 是它时才带
      //（Ban 在表里排第一，其余码不带 missing）。visaExpiresOn 只属于
      // visaExpiresBeforeJob（#2757），同理。
      return primary === undefined
        ? undefined
        : {
            code: primary,
            ...(primary === "credentialMissing" && blockers.missing !== undefined
              ? { missing: blockers.missing }
              : {}),
            ...(primary === "visaExpiresBeforeJob" && rejectedVisaExpiresOn !== null
              ? { visaExpiresOn: rejectedVisaExpiresOn }
              : {}),
          };
    },
    missingEquipmentForJob,
    async noShowDeadline(assignmentId) {
      denyIfNot("worker");
      return marketplace.noShowDeadlineFor(user.id, assignmentId);
    },
    async checkIn(assignmentId, input) {
      denyIfNot("worker");
      return marketplace.checkIn(user.id, assignmentId, input);
    },
    async submitCompletionEvidence(assignmentId, input) {
      denyIfNot("worker");
      return marketplace.submitCompletionEvidence(user.id, assignmentId, input);
    },
    async raiseDispute(assignmentId, input) {
      denyIfNot("worker");
      // 旧调用（不带 input）：行为不变，不写 Dispute 记录
      if (input === undefined) {
        return marketplace.raiseDispute(user.id, assignmentId);
      }
      // #657：全部校验（纯函数）在动状态之前完成——不合法的说明 / 照片
      // 不能把单子推进 disputed，也不上传照片、不写记录
      const facade = denyIfNoDisputes();
      const parsed = validateDisputeRaiseInput(input);
      const disputed = await marketplace.raiseDispute(user.id, assignmentId);
      // 推进与写记录之间没有跨表事务：照片上传或 recordRaise 失败时单子
      // 已是 disputed 但记录里没有说明——已接受的降级（#427 decided）
      await facade.recordRaise(user.id, assignmentId, parsed);
      return disputed;
    },
    async raiseNoShowAppeal(assignmentId, statement) {
      denyIfNot("worker");
      // 说明的校验在 Core（openNoShowAppeal）：被挡下时不写任何记录
      const facade = denyIfNoDisputes();
      return facade.openNoShowAppeal(user.id, assignmentId, statement);
    },
    async proposeVariation(assignmentId, input) {
      denyIfNot("worker");
      return marketplace.proposeVariation(user.id, assignmentId, input);
    },
    async withdrawAfterRejectedVariation(assignmentId) {
      denyIfNot("worker");
      // 别的 Worker / 前提不满足由 Core 抛普通 Error（Assignment 级
      // 权限，先例见文件头「core 抛的错原样抛出」），不在这层转 403。
      return marketplace.withdrawAfterRejectedVariation(user.id, assignmentId);
    },
    async abandonAssignment(assignmentId) {
      denyIfNot("worker");
      // 归属门写法同 rateRequester：别人的单与不存在的 id 同 404，
      // 不泄露这张 Assignment 是否存在（含别的 Worker 探测）。
      const assignment = await marketplace.getAssignment(assignmentId);
      if (assignment === undefined || assignment.workerId !== user.id) {
        throw data(null, { status: 404 });
      }
      // 本文件「core 抛的错原样抛出」在此是例外：core abandon 的报错
      // 文案带 Assignment 的状态名（#773 审查后续），不能原样交给
      // 客户端。归属已在上面核实，业务拒绝只剩「状态不可放弃 / 已
      // 放弃过」（含并发下先被取消、先验收：重读即知）这一种，吞成
      // 空 409（路由层按状态码分支）；重读后仍属本人且可放弃说明是
      // 别的异常（数据库错误等），照旧原样冒出。
      try {
        return await marketplace.abandon(user.id, assignmentId);
      } catch (error) {
        const current = await marketplace.getAssignment(assignmentId);
        if (
          current !== undefined &&
          current.workerId === user.id &&
          (current.abandonedAt !== undefined ||
            (current.status !== "grabbed" && current.status !== "checkedIn"))
        ) {
          throw data(null, { status: 409 });
        }
        throw error;
      }
    },
    async rateRequester(assignmentId, score) {
      denyIfNot("worker");
      // 别的 Worker 的单与不存在的 id 同响应（404，写法同 grab）：归属
      // 判断必须在 marketplace.rateAssignment 之前——core 先校验分数再
      // 查 Assignment，「别人的单 + 非法分数」要靠这里先挡成 404。
      const assignment = await marketplace.getAssignment(assignmentId);
      if (assignment === undefined || assignment.workerId !== user.id) {
        throw data(null, { status: 404 });
      }
      // raterId 固定取会话用户（不信任调用方）；RatingRejectedError
      // 原样冒给路由层按错误码映射（同 warrantyClaims 的先例不在这层转）。
      await marketplace.rateAssignment({
        raterId: user.id,
        side: "worker",
        assignmentId,
        score,
      });
    },
    async rateWorker(assignmentId, score, opts) {
      denyIfNot("requester");
      // raterId 是会话用户，或 onBehalfOf 解析出的 orgId（非 Member 由
      // orgIdIfMember 实时查库后抛 403）。Organization 名下的 Job，
      // Assignment 的 requesterId 是 orgId（Grab 时从 Job 复制），必须
      // 用解析结果比对——传个人 id 会被 core 判 notParty。
      const raterId = await requesterIdFor(opts);
      // 别的 Requester 的单与不存在的 id 同响应（404，写法同
      // rateRequester）：归属判断必须在 marketplace.rateAssignment 之前
      // ——core 先校验分数再查 Assignment，「别人的单 + 非法分数」要靠
      // 这里先挡成 404。
      const assignment = await marketplace.getAssignment(assignmentId);
      if (assignment === undefined || assignment.requesterId !== raterId) {
        throw data(null, { status: 404 });
      }
      // RatingRejectedError 原样冒给路由层按错误码映射（写法同
      // rateRequester）。
      await marketplace.rateAssignment({
        raterId,
        side: "requester",
        assignmentId,
        score,
      });
    },
    async myRating(assignmentId) {
      denyIfNot("worker");
      // 归属门写法同 rateRequester：别人的单与不存在的 id 同 404，且必须
      // 挡在 getRating 之前——core 的 getRating 不鉴权、返回整条 Rating
      //（含 raterId / rateeId）。
      const assignment = await marketplace.getAssignment(assignmentId);
      if (assignment === undefined || assignment.workerId !== user.id) {
        throw data(null, { status: 404 });
      }
      // 只把分数带出命令层：raterId / rateeId 留在服务端（#588 验收）。
      const rating = await marketplace.getRating(assignmentId, "worker");
      return rating?.score ?? null;
    },
    async raiseWarrantyClaim(assignmentId, description, opts) {
      denyIfNot("requester");
      return denyIfNoWarrantyClaims().raise(
        await requesterIdFor(opts),
        assignmentId,
        description,
      );
    },
    async raiseWarrantyDispute(claimId, input, opts) {
      denyIfNot("requester");
      // 照 raiseDispute（#657）的先例：全部校验（纯函数）在动任何东西
      // 之前完成——不合法的说明 / 照片不上传照片、不写记录
      const parsed = validateDisputeRaiseInput(input);
      return denyIfNoWarrantyClaims().raiseDispute(
        await requesterIdFor(opts),
        claimId,
        parsed,
      );
    },
    async confirmWarrantyRepair(claimId, opts) {
      denyIfNot("requester");
      return denyIfNoWarrantyClaims().confirm(
        await requesterIdFor(opts),
        claimId,
      );
    },
    async acceptWarrantyClaim(claimId) {
      denyIfNot("worker");
      return denyIfNoWarrantyClaims().accept(user.id, claimId);
    },
    async refuseWarrantyClaim(claimId) {
      denyIfNot("worker");
      return denyIfNoWarrantyClaims().refuse(user.id, claimId);
    },
    async submitWarrantyRepair(claimId, input) {
      denyIfNot("worker");
      // input 原样透传（#2926）：校验与上传都在 core
      return denyIfNoWarrantyClaims().submitRepair(user.id, claimId, input);
    },
    async submitAssignedWarrantyRepair(claimId) {
      // 只有返修单上的新 Worker 能调：被指派者判断在 core（AccessError，
      // 不暴露 Claim / 返修单是否存在），这层只挡角色。
      denyIfNot("worker");
      return denyIfNoWarrantyClaims().submitAssignedRepair(user.id, claimId);
    },
    async assignWarrantyRepair(claimId, workerId, fee) {
      // 财务专属（#458，#332 决定 4A）：指派占用 Guarantee 累计额度
      //（平台出资返修，ADR 0004 边界 3），按 ADR 0006 只归财务；先挡
      // 角色 / 权限，再进 core（被指派者校验、金额解析都在 core）。
      denyIfNotFinance();
      return denyIfNoWarrantyClaims().assignRepair(
        user.id,
        claimId,
        workerId,
        fee,
      );
    },
    async cancelWarrantyRepair(claimId) {
      // 财务专属（#758，#460 决定 Q1 = A）：取消释放返修费占用、Claim
      // 退回待处理，按 ADR 0006 只归财务；先挡角色 / 权限，再进 core
      //（状态判断、退回哪个状态都在 core）。
      denyIfNotFinance();
      return denyIfNoWarrantyClaims().cancelRepair(user.id, claimId);
    },
    async submitWarrantyDisputeVerdict(claimId, input) {
      // 两种 Operator 权限都能提交（#1337，ADR 0006：裁决只留痕，动钱
      // 要等财务确认）。denyIfNoWarrantyClaims 在输入校验之前（写法照
      // Job Dispute 的 #543 跟进项）：未接 warrantyClaims 时 403 优先于
      // 输入校验。kind 白名单与「input 不是对象」是纯检查、在任何写入
      // 之前：core 运行时不查 kind（存储层的 CHECK 约束只是兜底），白
      // 名单外的值必须在命令层挡下，否则会被当成 reject 落库（写法照
      // Job Dispute 的 submitDisputeVerdict）。
      denyIfNot("operator");
      const facade = denyIfNoWarrantyClaims();
      if (typeof input !== "object" || input === null) {
        throw new DisputeVerdictError("verdict input must be an object");
      }
      const { kind, amount } = input;
      if (kind !== "refund" && kind !== "reject") {
        throw new DisputeVerdictError("kind must be either refund or reject");
      }
      return facade.submitDisputeVerdict(user.id, claimId, { kind, amount });
    },
    async confirmWarrantyDisputeVerdict(claimId, expectedSubmittedAt) {
      // 只有财务能确认（确认即结案，归财务，ADR 0006）：先挡角色 / 权限，
      // 再看 warrantyClaims 有没有接，最后进 core。四眼原则（#1512，
      // #1608：确认人不能是提交人）与防 ABA 的 expectedSubmittedAt
      //（#3185 2/2，页面读到的那次提交）在 core 的门面和存储层自己判断，
      // 这层不读记录、不重复检查；DisputeSelfConfirmationError /
      // WarrantyDisputeConfirmStateError 原样抛出（#1338 的路由按
      // error.name 映射 403 / 状态提示）。
      denyIfNotFinance();
      return denyIfNoWarrantyClaims().confirmDisputeVerdict(
        user.id,
        claimId,
        expectedSubmittedAt,
      );
    },
    async rejectWarrantyDisputeVerdict(claimId, expectedSubmittedAt) {
      // 只有财务能驳回（#3122 拆 1/3，ADR 0006：驳回与确认同属四眼决定，
      // 归财务）：先挡角色 / 权限，再看 warrantyClaims 有没有接，最后进
      // core。四眼原则（驳回人不能是提交人本人）与防 ABA 的
      // expectedSubmittedAt 在 core 的门面和存储层自己判断，这层不读
      // 记录、不重复检查；DisputeSelfConfirmationError /
      // WarrantyDisputeRejectStateError 原样抛出（路由按 error.name
      // 映射 403 / 状态提示）。
      denyIfNotFinance();
      return denyIfNoWarrantyClaims().rejectDisputeVerdict(
        user.id,
        claimId,
        expectedSubmittedAt,
      );
    },
    async submitDisputeVerdict(assignmentId, input) {
      // 两种 Operator 权限都能提交（#22 决定 2A）。denyIfNoDisputes 在
      // kind 校验之前（#543 跟进项）：未接 disputes 时 403 优先于输入
      // 校验。kind 白名单校验是纯检查、在任何写入之前：非对象输入或
      // 白名单外的 kind 抛 DisputeVerdictError（core 的裁决校验错同型），
      // 不留任何写入（写法对齐 core 的 validateRejection）。
      denyIfNot("operator");
      const wired = denyIfNoDisputes();
      if (typeof input !== "object" || input === null) {
        throw new DisputeVerdictError("verdict input must be an object");
      }
      const { kind, workerBps, badFaith } = input as {
        kind?: unknown;
        workerBps?: unknown;
        // 形状在运行时可能不是对象（表单层透传）：core 用 ?. 取 reason
        // 并交给 parseBadFaithReason 拒掉，这里不做二次校验（同一规则
        // 只有 core 一份）。
        badFaith?: { reason: unknown };
      };
      // rework 不动钱：转调 orderDisputeRework 的同一段逻辑（#548）
      if (kind === "rework") {
        return orderDisputeRework(assignmentId);
      }
      if (!isMoneyVerdictKind(kind)) {
        throw new DisputeVerdictError(
          "kind must be one of payWorker, refundRequester, split, rework",
        );
      }
      // workerBps 只在 kind === "split" 时有意义，校验由 core 的
      // parseWorkerBps 做（门面自己调），命令层不重复校验。badFaith
      //（#1323）原样透传：core 在碰存储前校验理由，不合法抛
      // DisputeVerdictError、裁决与事件都不写。
      return wired.submitMoneyVerdict(user.id, assignmentId, {
        kind,
        workerBps,
        badFaith,
      });
    },
    async revokeBadFaithFlag(requesterId, reason) {
      // 两种 Operator 权限都能撤销（#1324 拆 3/3）：撤销不动钱，不设
      // 财务门槛（ADR 0006）。denyIfNoDisputes 在理由校验之前（#543
      // 跟进项）：未接 disputes 时 403 优先于输入校验。理由与状态的
      // 校验都在 core（门面先 parseBadFaithReason，存储层在锁内看最后
      // 一条事件），这层不重复检查。
      denyIfNot("operator");
      return denyIfNoDisputes().revokeBadFaithFlag(
        user.id,
        requesterId,
        reason,
      );
    },
    async orderDisputeRework(assignmentId) {
      return orderDisputeRework(assignmentId);
    },
    async resolveNoShowAppeal(assignmentId, verdict) {
      return resolveNoShowAppeal(assignmentId, verdict);
    },
    async confirmDisputeVerdict(assignmentId, expectedSubmittedAt) {
      // 只有财务能确认（#22 决定 2A）：确认即写账本，归财务（ADR 0006）；
      // 先挡角色 / 权限，再看 disputes 有没有接，最后进 core。四眼原则
      // （#1512，#1608：确认人不能是提交人）在 core 的门面和存储层自己
      // 判断，这层不读记录、不重复检查。expectedSubmittedAt 透传给 core
      //（#2395）：按调用方读到的提交记账，读之后被驳回并重新提交的旧
      // 页面确认不了。
      denyIfNotFinance();
      return denyIfNoDisputes().confirmVerdict(
        user.id,
        assignmentId,
        expectedSubmittedAt,
      );
    },
    async rejectDisputeVerdict(assignmentId, expectedSubmittedAt, reason) {
      // 只有财务能驳回（#2395，与确认同一条 ADR 0006：动裁决留痕的四眼
      // 决定归财务）；先挡角色 / 权限，再看 disputes 有没有接，最后进
      // core。四眼原则（驳回人不能是提交人本人）在 core 的门面和存储层
      // 自己判断，这层不读记录、不重复检查。expectedSubmittedAt 透传给
      // core（#2407）：按调用方读到的提交驳回，读之后被驳回并重新提交
      // 的旧页面驳回不了。reason 同样只透传（#3813）：校验与 trim 在
      // core，这层不重复一份。
      denyIfNotFinance();
      return denyIfNoDisputes().rejectVerdict(
        user.id,
        assignmentId,
        expectedSubmittedAt,
        reason,
      );
    },
    async runPayout(expected) {
      denyIfNotFinance();
      return marketplace.runPayout(user.id, expected);
    },
    async grantAdditionalBonus(workerId, amount, reason, idempotencyKey) {
      // 只有财务能发（ADR 0006）：发放即写账本，归财务。403 抛出不
      // return；operatorId 取会话用户，调用方夹带不进来。
      denyIfNotFinance();
      try {
        return await marketplace.grantAdditionalBonus(
          user.id,
          workerId,
          amount,
          reason,
          idempotencyKey,
        );
      } catch (error) {
        throw additionalBonusErrorResponse(error);
      }
    },
    async advanceToNow() {
      denyIfNot("operator");
      return marketplace.advanceToNow();
    },
    async listPayouts() {
      denyIfNotFinance();
      return marketplace.listPayouts();
    },
    async previewPayout() {
      denyIfNotFinance();
      return marketplace.previewPayout();
    },
    async getPayoutBatch(id) {
      denyIfNotFinance();
      return marketplace.getPayoutBatch(id);
    },
    async listPayoutLines() {
      denyIfNotFinance();
      return marketplace.listPayoutLines();
    },
    async recordPayoutLineResult(payoutId, input) {
      // 登记即写账本（ADR 0015）：财务专属，先挡角色 / 权限再进 core
      //（403 不 return，恶意输入到不了 core）；操作者取会话用户，core
      // 抛的错原样抛出、状态码映射留给路由（照 collectRecovery）。
      denyIfNotFinance();
      return marketplace.recordPayoutLineResult(user.id, payoutId, input);
    },
    async recordPayoutBatchResult(payoutId, input) {
      denyIfNotFinance();
      return marketplace.recordPayoutBatchResult(user.id, payoutId, input);
    },
    async listPayoutLineResults(payoutId) {
      denyIfNotFinance();
      return marketplace.listPayoutLineResults(payoutId);
    },
    async getLedger() {
      denyIfNotFinance();
      return marketplace.getLedger();
    },
    async listRecoveries() {
      denyIfNotFinance();
      return marketplace.listRecoveries();
    },
    async writeOffRecovery(workerId, amount, reason) {
      // 财务专属（#1025，ADR 0012）：核销 / 收回 / 催收中都动 Recovery
      // 欠款（核销 / 收回直接写账本），按 ADR 0006 只归财务；先挡角色 /
      // 权限再进 core（403 不 return，恶意输入到不了 core）。
      denyIfNotFinance();
      return marketplace.processRecovery({
        workerId,
        kind: "write_off",
        amount,
        reason,
        operatorId: user.id,
      });
    },
    async collectRecovery(workerId, amount, reason) {
      denyIfNotFinance();
      return marketplace.processRecovery({
        workerId,
        kind: "collection",
        amount,
        reason,
        operatorId: user.id,
      });
    },
    async markRecoveryCollecting(workerId, reason) {
      // 催收中不记账（ADR 0012）：签名上就不收 amount，也不往 core 传。
      denyIfNotFinance();
      return marketplace.processRecovery({
        workerId,
        kind: "collecting",
        amount: undefined,
        reason,
        operatorId: user.id,
      });
    },
    async listRegistrableRefundEntries(jobId) {
      // 财务专属（#2134，ADR 0018）：查可登记的退款分录是退款对账的
      // 一环，按 ADR 0006 只归财务；先挡角色 / 权限再进 core（403 不
      // return，恶意输入到不了 core）。
      denyIfNotFinance();
      return marketplace.listRegistrableRefundEntries(jobId);
    },
    async registerExternalRefund(jobId, ledgerEntryId, refundId, reason, acceptShortfall) {
      // 财务专属（#2134，ADR 0018）：登记即写 gateway_refunds 与审计表，
      // 按 ADR 0006 只归财务；先挡角色 / 权限再进 core，操作者取会话
      // 用户、不从参数拿。退款号 / 原因的校验在 core，抛的
      // RefundRegistrationError 原样透传，拒绝时不写库。差额确认
      // （#2334，#2274）是页面判定好的布尔，原样透传。
      denyIfNotFinance();
      return marketplace.registerExternalRefund({
        jobId,
        ledgerEntryId,
        refundId,
        reason,
        operatorId: user.id,
        acceptShortfall,
      });
    },
    async voidGatewayRefund(jobId, ledgerEntryId, refundId, reason) {
      // 财务专属（#2345，ADR 0006）：作废会让派发规则重新退款，是资金
      // 操作；先挡角色 / 权限再进 core（403 不 return，恶意输入到不了
      // core），操作者取会话用户。
      denyIfNotFinance();
      return marketplace.voidGatewayRefund({
        jobId,
        ledgerEntryId,
        refundId,
        reason,
        operatorId: user.id,
      });
    },
    async recordGuaranteeOfflineTransfer(
      jobId,
      ledgerEntryId,
      transferDate,
      bankReference,
      note,
    ) {
      // 财务专属（#3057，ADR 0006）：登记线下转账把失败的 Guarantee 退款
      // 视为已退，是资金操作；先挡角色 / 权限再进 core（403 不 return，
      // 恶意输入到不了 core），操作者取会话用户。登记金额由 core 按失败
      // 记录合计算，表单与调用方都不传。
      denyIfNotFinance();
      return marketplace.recordGuaranteeOfflineTransfer({
        jobId,
        ledgerEntryId,
        transferDate,
        bankReference,
        note,
        operatorId: user.id,
      });
    },
    async banWorker(workerId, input) {
      // Ban 处理（#1938，ADR 0006）：只挡角色、不挡权限档——普通运营
      // 与财务都能下 Ban；先挡角色再进 core（403 不 return，恶意输入
      // 到不了 core）。理由 / 到期 / 目标的校验在 core，抛的
      // WorkerBanError 原样透传。
      denyIfNot("operator");
      return marketplace.banWorker({
        workerId,
        operatorId: user.id,
        reason: input.reason,
        expiresAt: input.expiresAt,
      });
    },
    async unbanWorker(workerId, input) {
      denyIfNot("operator");
      return marketplace.unbanWorker({
        workerId,
        operatorId: user.id,
        reason: input.reason,
      });
    },
    async listWorkersWithBan() {
      denyIfNot("operator");
      return marketplace.listWorkersWithBan();
    },
    async searchWorkersWithBan(query) {
      denyIfNot("operator");
      return marketplace.searchWorkersWithBan(query);
    },
    async workerBanHistory(workerId) {
      denyIfNot("operator");
      return marketplace.workerBanHistory(workerId);
    },
    async workerReliability(workerId) {
      // 命令层先拒非 Operator（#2820 验收标准 2）：普通运营与财务都
      // 放行（ADR 0006，不区分档位），其他角色统一 403。
      denyIfNot("operator");
      return marketplace.reliabilityDetailFor(workerId);
    },
    async myActiveBan() {
      denyIfNot("worker");
      const ban = await marketplace.activeBanOf(user.id);
      return ban === null
        ? null
        : { reason: ban.reason, expiresAt: ban.expiresAt };
    },
    async getJob(id, opts) {
      const visible = await visibleJobAndAssignment(id);
      if (visible === undefined) {
        return undefined;
      }
      const { job, assignment } = visible;
      // Dispute 结案裁剪（#426）：接了 disputes 且这单有 Assignment 时读
      // Dispute 记录；没接 disputes 一行逻辑都不变（不查记录，行为同现状）。
      const dispute =
        disputes !== undefined && assignment !== undefined
          ? await disputes.get(assignment.id)
          : undefined;
      // openJobBrowsing（ADR 0019）：Worker 浏览开放中的 Job 时补回送达
      // suburb / city，默认行为不变（派单页等走默认档位）。
      return opts?.openJobBrowsing === true
        ? jobViewForOpenJobBrowsing(user, job, assignment, dispute)
        : jobViewFor(user, job, assignment, dispute);
    },
    async getJobContact(jobId) {
      const job = await jobIfContactVisible(jobId);
      if (job === undefined) {
        return undefined;
      }
      return {
        street: job.addressStreet,
        suburb: job.addressSuburb,
        city: job.addressCity,
        postcode: job.addressPostcode,
        phone: await marketplace.getJobContactPhone(jobId),
      };
    },
    async getJobAddress(jobId) {
      // 可见性判定与 getJobContact 共用（#800）：通过后只逐字段取地址，
      // 不调 marketplace.getJobContactPhone——页面加载不查 requester
      // 电话（#577 用户决定：详情页任何时候都不下发电话）。
      const job = await jobIfContactVisible(jobId);
      if (job === undefined) {
        return undefined;
      }
      return {
        street: job.addressStreet,
        suburb: job.addressSuburb,
        city: job.addressCity,
        postcode: job.addressPostcode,
      };
    },
    async getJobRequesterRating(jobId) {
      // 只有 Worker 能查（#592）：先挡角色，requester / operator 403。
      denyIfNot("worker");
      // 先判可见性再查评分（可见性判定与 getJob 共用
      // visibleJobAndAssignment）：不可见与不存在同样返回 undefined，
      // 不泄露 Job 存不存在；命令只收 jobId，不是查任意 ratee 的口子。
      const visible = await visibleJobAndAssignment(jobId);
      if (visible === undefined) {
        return undefined;
      }
      const summary = await marketplace.ratingSummaryFor(
        visible.job.requesterId,
      );
      // 键只有 average / count，逐字段写：不把 raterId 或单条评分带出去。
      return { average: summary.average, count: summary.count };
    },
    async listOpenJobs() {
      // open 单没有 Assignment（Grab 即转 grabbed），不用逐条查。
      // Worker 只看到可见的 Job（#387）；Operator / Requester 走原路径
      // （查不到 suburb 的 Job 在 Operator 端照常可见）。
      if (user.role !== "worker") {
        const jobs = await marketplace.listOpenJobs();
        return jobs.map((job) => jobViewFor(user, job, undefined));
      }
      // Worker 分支：只要 Job，开放阶段判定（#744 带出的 access）丢掉。
      const rows = await visibleOpenJobsForWorker();
      return rows.map((row) => row.job);
    },
    async listOpenJobsWithRequesterRating() {
      // 只有 Worker 能调（#490）：requester / operator 403。可见性过滤
      // 与 listOpenJobs 共用 visibleOpenJobsForWorker（列表不查两次）；
      // 评分与行组装共用 withRequesterRatings，行为与抽函数前一致。
      denyIfNot("worker");
      return withRequesterRatings(await visibleOpenJobsForWorker());
    },
    async listOpenJobsPageWithRequesterRating(opts) {
      // 只有 Worker 能调（#3088）：requester / operator 403，可见性过滤
      // 与全量版同一套判定（#3365 起在只读快照事务里同步做）。
      denyIfNot("worker");
      // filter（#3115，「只看我有空的」）在可见性过滤之后、排序与切页
      // 之前执行：total 是过滤后的条数，评分也只落到过滤后本页涉及的
      // requesterId。filter 由路由构造（#3116），命令层不读 availability。
      //
      // #3365 起改走 browseOpenJobs（#3360）的只读快照事务，查库次数
      // 不随开放单数或 Requester 数增长：事务外并行预取 3 项（工种、
      // 有效 Credential、全部标记），事务内的同步 pick 完成过滤 / 判定 /
      // 排序 / 切页并选本页 id，同一快照取回完整行，最后在事务外做浏览
      // 视图裁剪与本页评分。调用方（worker.jobs loader）是纯读路径，不
      // 在 runAudited 的环境事务里；端口也用 baseDb 自行开独立事务，两层
      // 都不会退化成 savepoint。#3568 起开放阶段只在快照里查一次（端口的
      // activePhases 就是那次查询），事务外不再做阶段准备；Tier 也在
      // 事务结束后按需算（见下面的 tierAllowsPriority）。
      //
      // 有效 Credential 固定查 1 次（#3299）：候选拿到前无法判断有没有
      // 单带 Credential 要求，跳过优化不再做；绝大多数单不要求
      // Credential，多出的这次查询换来的是候选与判定解耦。
      const tierMemo: TierMemo = {};
      // 浏览上下文（#3568）：同步取 now、不查库；Tier 由返回的惰性函数
      // 在事务结束后按需算（本页有 waiting 行才调）。
      const browse = marketplace.openPhaseBrowseContext(user.id, tierMemo);
      const [
        profile,
        valid,
        allMarks,
        { isJobVisibleToWorker },
        { missingCredentials },
        { jobDistancesKm },
      ] = await Promise.all([
        marketplace.getWorkerProfile(user.id),
        // 有效集合每个请求现查、不缓存：其他实例审核 / 到期要立即生效。
        marketplace.validCredentialTypeIdsFor(user.id),
        // 全部 Block/Favorite 标记一次查出（#3355）：局部 Map，不跨请求
        //（多实例约定，取消 Block 要立即生效）。
        marketplace.requesterMarksForWorker(user.id),
        // 动态 import 的原因同 visibleOpenJobsForWorker（worker-visibility
        // 与 job-distance 带 nz-suburbs 大表）。
        import("../core/worker-visibility"),
        import("../core/credential-requirement"),
        import("../core/job-distance"),
      ]);
      const { result, pageJobs } = await marketplace.browseOpenJobs(
        profile?.categoryIds ?? [],
        browse.now,
        ({ candidates, activePhases }) => {
          // 纯同步 pick：不得访问 marketplace / repo（事务占着连接，
          // #3360）。过滤顺序与 visibleOpenJobsForWorker 一致：先可见性
          // 与 Credential，再 Block，再开放阶段；候选按 seq 排，排序前的
          // 原始顺序与全量路径相同，sortOpenJobs 稳定，并列时保持它。
          const rows: Array<{
            job: OpenJobCandidate;
            access: OpenPhaseAccess;
            toJobKm?: number;
            pickupToDropoffKm?: number;
          }> = [];
          for (const job of candidates) {
            if (!isJobVisibleToWorker(profile, job)) continue;
            if (missingCredentials(job.requiredCredentials, valid).length > 0) {
              continue;
            }
            const mark = allMarks.get(job.requesterId);
            if (mark === "block") continue;
            const access = openPhaseAccess(
              activePhases.get(job.id),
              browse.now,
              {
                isFavorite: mark === "favorite",
                // pick 是同步纯计算，Tier 不能在事务里查：一律按「Tier
                // 不放行」判定，Priority Window 内非 Favorite 的行先判
                // waiting（hidden、排序、切页都不受 Tier 影响）；本页
                // 有 waiting 行时事务结束后按 Tier 改回 open（见下）。
                tierAllowsPriority: false,
              },
            );
            if (access.kind === "hidden") continue;
            rows.push({ job, access, ...jobDistancesKm(profile, job) });
          }
          const sorted = sortOpenJobs(
            rows.filter((row) => !opts.filter || opts.filter(row.job)),
            opts.sort,
          );
          // 页码压界（#3088 decided：#3085 的 clampPage 未合并、auth 层不
          // 依赖 ui 层，本地算）：非整数 / NaN / < 1 回落到 1，越界压到
          // 最后一页（空表时 totalPages 记 1，行照旧为空）。pageSize 同样
          // 压到至少 1。
          const total = sorted.length;
          const pageSize = Math.max(1, Math.trunc(opts.pageSize) || 1);
          const totalPages = Math.max(1, Math.ceil(total / pageSize));
          const page = Math.min(
            Math.max(1, Math.trunc(opts.page) || 1),
            totalPages,
          );
          const pageRows = sorted.slice((page - 1) * pageSize, page * pageSize);
          return {
            pageIds: pageRows.map((row) => row.job.id),
            result: { pageRows, total, page, pageSize },
          };
        },
      );
      // 同一快照里取回的本页完整行（#3360），裁剪与评分照旧在事务外：
      // 浏览视图（ADR 0019）补回送达 suburb / city，街道门牌、邮编、
      // Pickup Reference、坐标仍不下发；距离已在 pick 里对裁剪前的窄列
      // 算好（字段与完整行同值，job-distance.ts 的注释）。
      const full = new Map(pageJobs.map((job) => [job.id, job]));
      const pageRows: VisibleOpenJobRow[] = result.pageRows.map((row) => {
        const job = full.get(row.job.id);
        // 防御性断言：候选、阶段与本页完整行在同一个快照里，必命中；
        // port 对丢 id 的处理是跳过，这里兜住形状假设，不让 undefined
        // 往下漏成静默缺行。
        if (job === undefined) {
          throw new Error(
            `browseOpenJobs 的快照里丢了本页 Job ${row.job.id}（#3360 契约破坏）`,
          );
        }
        return {
          ...row,
          job: jobViewForOpenJobBrowsing(user, job, undefined),
        };
      });
      // Tier 在事务结束后按需算（#3568）：本页有 waiting 行才调一次
      // tierAllowsPriority（惰性，见 openPhaseBrowseContext），与评分并
      // 行、不给请求增加串行往返；没有 waiting 行时 Tier 一次都不算。
      // 判定依据就是快照里那次阶段查询，#3365 的已知边界（事务期间恰有
      // 单进入 Priority Window、保守显示 waiting）随之消除。
      const hasWaiting = result.pageRows.some(
        (row) => row.access.kind === "waiting",
      );
      const [tierOpensPriority, rated] = await Promise.all([
        // Stryker disable next-line BooleanLiteral: 回退分支恒真是等价变异体——没有 waiting 行时每行都没有 opensAt 键，strip 对它是恒等，Tier 也照旧不算（#3646）。
        hasWaiting ? browse.tierAllowsPriority() : Promise.resolve(false),
        withRequesterRatings(pageRows),
      ]);
      // Tier 放行时把本页 waiting 行改回 open：rated 与 pageRows 同序
      //（map 保序），waiting 行的 opensAt 键一并去掉——open 行不写这个
      // 键（#744，不区分「是 Favorite」和「Tier 够」）。
      const rows = tierOpensPriority
        ? rated.map((row, index) => {
            // Stryker disable next-line ConditionalExpression, OptionalChaining, BlockStatement: 条件恒假、删掉 return、?. 改 . 是等价变异体——strip 对没有 opensAt 键的行恒等，rated 与 pageRows 同长同序 index 不越界；条件恒真不等价（waiting 行留着 opensAt），由混页用例杀死，只因 disable 按 mutator 名整行排除才一并忽略（#3646）。
            if (result.pageRows[index]?.access.kind !== "waiting") {
              return row;
            }
            const { opensAt: _opensAt, ...rest } = row;
            return rest;
          })
        : rated;
      return {
        rows,
        total: result.total,
        page: result.page,
        pageSize: result.pageSize,
      };
    },
    async getJobOpenPhase(jobId) {
      // 只有 Worker 能查（#744）：requester / operator 403。
      denyIfNot("worker");
      // 可见性判定与 getJob 共用 visibleJobAndAssignment：不可见与不存
      // 在同样 undefined，不泄露 Job 存不存在。
      const visible = await visibleJobAndAssignment(jobId);
      if (visible === undefined) {
        return undefined;
      }
      // 本单 Worker 不走阶段判定（#387 例外，access 是 undefined），
      // 可抢（open）也没有「X 分钟后开放」——两种情况都不回时刻。
      const { access } = visible;
      return access !== undefined && access.kind === "waiting"
        ? { opensAt: access.opensAt }
        : undefined;
    },
    async getAssignment(id) {
      const assignment = await marketplace.getAssignment(id);
      if (assignment === undefined) {
        return undefined;
      }
      // Organization 名下的工单对 Member（含管理员）返回完整数据
      //（#1135）：成员关系每次实时查（ADR 0007），requesterId 是用户
      // id 的个人单过不了 isValidOrgId、不查库；没接 organizations 时
      // 命令层无从查成员关系，照旧裁剪。
      const viewerIsOrgMember =
        organizations !== undefined &&
        isValidOrgId(assignment.requesterId) &&
        (await organizations.isMember(assignment.requesterId, user.id));
      return assignmentViewFor(user, assignment, viewerIsOrgMember);
    },
    async registerOrganization(input) {
      denyIfNot("requester");
      const orgs = denyIfNoOrganizations();
      try {
        return await orgs.register(user, input);
      } catch (error) {
        throw organizationErrorResponse(error);
      }
    },
    async addOrganizationMember(orgId, phone) {
      denyIfNot("requester");
      // id 形状先校验再进仓库：非法按「组织不存在」处理（同为 403），
      // 不把 PG 会抛原始错误的输入（如含 NUL 的串）放进去。
      if (!isValidOrgId(orgId)) {
        throw data(null, { status: 403 });
      }
      const orgs = denyIfNoOrganizations();
      try {
        return await orgs.addMember(user, orgId, phone);
      } catch (error) {
        // #2288 代理验收：对方注册了但不是 Requester（Worker / Operator）
        // 与号码未注册、格式非法同为 404，不能凭状态码区分，避免任何
        // 自建 Organization 的 Requester 借加人探测某号码是不是 Worker /
        // Operator。权限不足（OrganizationAdminRequiredError）仍是 403。
        if (error instanceof RequesterRoleRequiredError) {
          throw data(null, { status: 404 });
        }
        throw organizationErrorResponse(error);
      }
    },
    // #2179（人已拍板 2026-12-19）：顺序同其他组织命令——先角色、再
    // id 形状、再门面（core 里 requireAdmin 实时查成员关系并核对角色，
    // 非管理员、非成员与不存在的 org 同为 OrganizationAdminRequiredError
    // → 403，不区分不存在与无权）。
    async listOrganizationMembers(orgId) {
      denyIfNot("requester");
      if (!isValidOrgId(orgId)) {
        throw data(null, { status: 403 });
      }
      const orgs = denyIfNoOrganizations();
      try {
        const rows = await orgs.listMembers(user, orgId);
        // 显式白名单映射：只下发角色、身份与付款上限（#2181）。
        return rows.map(({ member, user: memberUser }) => ({
          userId: member.userId,
          role: member.role,
          displayName: memberUser.displayName,
          phone: memberUser.phone,
          paymentLimitCents: member.paymentLimitCents ?? null,
        }));
      } catch (error) {
        throw organizationErrorResponse(error);
      }
    },
    // #3918（#3711 拆 1）：顺序同 listOrganizationMembers，角色与 id 形状
    // 在这里挡，管理员门禁在 core 的 requireAdmin（实时查成员关系，
    // ADR 0007）。行由 core 按白名单构造，不带 workerId。
    async listOrganizationWorkerMarks(orgId) {
      denyIfNot("requester");
      if (!isValidOrgId(orgId)) {
        throw data(null, { status: 403 });
      }
      const orgs = denyIfNoOrganizations();
      try {
        return await orgs.listWorkerMarks(user, orgId);
      } catch (error) {
        throw organizationErrorResponse(error);
      }
    },
    async removeOrganizationMember(orgId, userId) {
      denyIfNot("requester");
      if (!isValidOrgId(orgId) || !isPlausibleUserId(userId)) {
        throw data(null, { status: 403 });
      }
      const orgs = denyIfNoOrganizations();
      try {
        await orgs.removeMember(user, orgId, userId);
      } catch (error) {
        throw organizationErrorResponse(error);
      }
    },
    // #865（ADR 0010）：顺序同 removeOrganizationMember——先角色、再
    // id 形状、再门面（core 校验上限值与目标角色），非法 id 按不存在
    // 处理（403），含 NUL 的串绝不进 PostgreSQL。
    async setOrganizationMemberPaymentLimit(orgId, userId, limitCents) {
      denyIfNot("requester");
      if (!isValidOrgId(orgId) || !isPlausibleUserId(userId)) {
        throw data(null, { status: 403 });
      }
      const orgs = denyIfNoOrganizations();
      try {
        await orgs.setMemberPaymentLimit(user, orgId, userId, limitCents);
      } catch (error) {
        throw organizationErrorResponse(error);
      }
    },
    async revokeOrganizationMemberPaymentLimit(orgId, userId) {
      denyIfNot("requester");
      if (!isValidOrgId(orgId) || !isPlausibleUserId(userId)) {
        throw data(null, { status: 403 });
      }
      const orgs = denyIfNoOrganizations();
      try {
        await orgs.revokeMemberPaymentLimit(user, orgId, userId);
      } catch (error) {
        throw organizationErrorResponse(error);
      }
    },
    // #1242（ADR 0010）：顺序同 setOrganizationMemberPaymentLimit——
    // 先角色、再 orgId 形状、再门面；非法 id（含 NUL）在这层挡下，
    // 绝不进 PostgreSQL，更不碰网关。
    async startOrganizationPaymentMethodSetup(orgId) {
      denyIfNot("requester");
      if (!isValidOrgId(orgId)) {
        throw data(null, { status: 403 });
      }
      const orgs = denyIfNoOrganizations();
      try {
        return await orgs.startPaymentMethodSetup(user, orgId);
      } catch (error) {
        throw organizationErrorResponse(error);
      }
    },
    async getOrganizationPaymentMethodSummary(orgId) {
      denyIfNot("requester");
      if (!isValidOrgId(orgId)) {
        throw data(null, { status: 403 });
      }
      const orgs = denyIfNoOrganizations();
      try {
        return await orgs.getPaymentMethodSummary(user, orgId);
      } catch (error) {
        throw organizationErrorResponse(error);
      }
    },
    // #1243（ADR 0010）：顺序同上面两条——先角色、再两个 id 的形状
    // （非法的 setupIntentId 绝不进网关），再门面；SetupIntent 不属于
    // 本 org / 没成功由 organizationErrorResponse 转 400。
    async confirmOrganizationPaymentMethodSetup(orgId, setupIntentId) {
      denyIfNot("requester");
      if (!isValidOrgId(orgId) || !isPlausibleSetupIntentId(setupIntentId)) {
        throw data(null, { status: 403 });
      }
      const orgs = denyIfNoOrganizations();
      try {
        await orgs.confirmPaymentMethodSetup(user, orgId, setupIntentId);
      } catch (error) {
        throw organizationErrorResponse(error);
      }
    },
    async removeOrganizationPaymentMethod(orgId) {
      denyIfNot("requester");
      if (!isValidOrgId(orgId)) {
        throw data(null, { status: 403 });
      }
      const orgs = denyIfNoOrganizations();
      try {
        await orgs.removePaymentMethod(user, orgId);
      } catch (error) {
        throw organizationErrorResponse(error);
      }
    },
    async listMyOrganizations() {
      denyIfNot("requester");
      return denyIfNoOrganizations().listMyOrganizations(user.id);
    },
    async listOrganizationJobs(orgId, page) {
      // 顺序同其他组织命令：先角色、再成员关系（orgIdIfMember 实时查库，
      // 非法 orgId 含 NUL 也在这层挡下）、最后才碰仓库列表。分页参数
      // 原样透传给 core（#3616 拆 2），由 Repository 校验范围。
      denyIfNot("requester");
      const id = await orgIdIfMember(orgId);
      return denyIfNoOrganizations().listJobRowsPage(
        id,
        page ?? ORGANIZATION_JOBS_DEFAULT_PAGE,
      );
    },
    // #874 / #740 / #3708：顺序——先角色、再 kind 白名单、再成员关系
    // （requesterIdFor 实时查库，403 在进 core 之前，保证不写库）、
    // 企业标记的改撤权限（denyIfNotOrgMarkOwner，同样在写库之前），
    // core 里核对目标是 Worker 账号。owner 是会话用户（个人名义）或
    // onBehalfOf 解析出的 orgId（个人与组织的标记分开存，不合并）；
    // 企业名义的标记记下操作者（markedBy，#3708），个人名义不记。
    async markWorker(workerId, kind, opts) {
      denyIfNot("requester");
      if (!isRequesterMarkKind(kind)) {
        throw data(null, { status: 400 });
      }
      const ownerId = await requesterIdFor(opts);
      await denyIfNotOrgMarkOwner(opts, ownerId, workerId);
      try {
        await marketplace.markWorker(
          ownerId,
          workerId,
          kind,
          opts?.onBehalfOf === undefined ? undefined : user.id,
        );
      } catch (error) {
        throw requesterMarkErrorResponse(error);
      }
    },
    async unmarkWorker(workerId, opts) {
      denyIfNot("requester");
      const ownerId = await requesterIdFor(opts);
      await denyIfNotOrgMarkOwner(opts, ownerId, workerId);
      try {
        await marketplace.unmarkWorker(ownerId, workerId);
      } catch (error) {
        throw requesterMarkErrorResponse(error);
      }
    },
    async listWorkerMarks(opts) {
      denyIfNot("requester");
      const ownerId = await requesterIdFor(opts);
      return marketplace.listWorkerMarks(ownerId);
    },
    async listChatMessages(assignmentId) {
      // 所有角色都能调：能不能看在核心 canViewAssignmentNow（不在这层按
      // 角色挡，Operator 两档权限同样放行查看，ADR 0006）。
      const chatFacade = denyIfNoChat();
      try {
        return await chatFacade.list(user, assignmentId);
      } catch (error) {
        throw chatErrorResponse(error);
      }
    },
    async sendChatMessage(assignmentId, body) {
      // 只有双方能发（#105）：Operator 一律 403（能不能发与查看不同，
      // 不进核心判定）。正文先校验再进核心——validateChatBody 抛的是
      // 普通 Error，不先挡会变成 500；校验失败 400，不碰存储和通知。
      denyIfNot("requester", "worker");
      const chatFacade = denyIfNoChat();
      try {
        validateChatBody(body);
      } catch {
        throw data(null, { status: 400 });
      }
      try {
        return await chatFacade.send(user, assignmentId, body);
      } catch (error) {
        throw chatErrorResponse(error);
      }
    },
  };
}
