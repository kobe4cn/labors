// 运营后台 Warranty Claim 队列的数据拼装（#1544，质保 4a/6；「全部」视图
// 在 #2950）：从 WarrantyClaims 门面与 Repository 拼出
// /operator/warranty-claims 的行和详情页要的数据，供只读页面使用。不做成
// .server.ts：路由测试要注入内存替身。标题只在单次请求里查一次 Map（多
// 实例部署，不进模块级缓存）；查库次数固定，不随 Claim 数量增长（#1101）。
// 人名、时间、文案键的翻译在路由 loader 里按语言拼。
import {
  ALL_WARRANTY_CLAIM_STATUSES,
  OPERATOR_QUEUE_CLAIM_STATUSES,
} from "../core/warranty-claim";
import type {
  OperatorQueueClaimStatus,
  WarrantyClaim,
  WarrantyClaims,
  WarrantyRepair,
  WarrantyRepairStatus,
} from "../core/warranty-claim";
import type { Repository } from "../core/ports";
import { SUPPORTED_LANGS, type Lang, type MessageKey } from "../i18n";

/**
 * Claim 状态 → 文案键，九种全覆盖（#2950 的 sandcastle:decided：全部视图
 * 会出现 open / accepted / guaranteed / recoveryEscalated，不能留空状态
 * 格；措辞对齐 Requester 侧同名状态、改成 Operator 视角的中性说法）。
 * 详情页、证据页同一张表出文案。
 */
const CLAIM_STATUS_LABEL_KEYS = {
  open: "operator.warranty.claimStatus.open",
  accepted: "operator.warranty.claimStatus.accepted",
  repairSubmitted: "operator.warranty.claimStatus.repairSubmitted",
  closed: "operator.warranty.claimStatus.closed",
  refused: "operator.warranty.claimStatus.refused",
  timedOut: "operator.warranty.claimStatus.timedOut",
  guaranteed: "operator.warranty.claimStatus.guaranteed",
  recoveryEscalated: "operator.warranty.claimStatus.recoveryEscalated",
  reassigned: "operator.warranty.claimStatus.reassigned",
} as const satisfies Record<WarrantyClaim["status"], MessageKey>;

/** 返修单状态 → 文案键（五种状态全覆盖）。 */
const REPAIR_STATUS_LABEL_KEYS = {
  assigned: "operator.warranty.repair.status.assigned",
  submitted: "operator.warranty.repair.status.submitted",
  completed: "operator.warranty.repair.status.completed",
  timedOut: "operator.warranty.repair.status.timedOut",
  cancelled: "operator.warranty.repair.status.cancelled",
} as const satisfies Record<WarrantyRepairStatus, MessageKey>;

// 九种状态都有键（表上的 satisfies Record 保证列全），所以宽类型入参也
// 全值返回，调用方不用兜底。旧签名里的 MessageKey | undefined（#1544，
// 队列外状态无文案）随表扩全而消失；详情页 / 证据页的 null 分支成为
// 死路径，本票不动证据页（statusFallback 留着，见其 i18n 注释）。
export function claimStatusLabelKey(
  status: WarrantyClaim["status"],
): MessageKey {
  return CLAIM_STATUS_LABEL_KEYS[status];
}

export function repairStatusLabelKey(
  status: WarrantyRepairStatus,
): MessageKey {
  return REPAIR_STATUS_LABEL_KEYS[status];
}

/**
 * 用户内容的原文语言（Claim 说明的 description.lang）只认支持的界面
 * 语言 en / zh-CN。与 resolveLang 不同：未知值不回落 en——否则未知语言
 * 的说明会被标成英文；调用方拿到 undefined 时不标语言，也不回显原串
 *（它是用户提交的任意串）。
 */
export function supportedLang(value: unknown): Lang | undefined {
  return SUPPORTED_LANGS.find((lang) => lang === value);
}

/**
 * /operator/warranty-claims?view= 的两个取值（#2950，方案 B）：queue 是
 * 默认的待处理队列（refused / timedOut / reassigned，#1544 的含义不变），
 * all 是只读的全部视图（九种状态都有，队列外的状态也能点进详情）。
 */
export type WarrantyClaimView = "queue" | "all";

/**
 * 解析 ?view= 的原始值（URLSearchParams.get 的返回是 string | null，任何
 * 不可信来源都可能）：只认 "all"，其余（缺省、大小写不同、带空白、脏值、
 * 非字符串）一律回落默认队列，页面照常展示，不回 400（写法照
 * app/operator/job-rows.ts 的 parseStatusFilter）。
 */
export function parseClaimView(raw: unknown): WarrantyClaimView {
  return raw === "all" ? "all" : "queue";
}

/** 列表页的一行：claimId（链接详情页）、Job 标题、双方 id、Claim 状态、提出时间。 */
export interface WarrantyClaimRow {
  claimId: string;
  /** 查标题用；路由 loader 下发给页面的行不带它（页面用不到）。 */
  jobId: string;
  /** Job 标题，取不到时回落 jobId（Job 已删等脏数据不能让整页 500）。 */
  title: string;
  requesterId: string;
  workerId: string;
  status: WarrantyClaim["status"];
  raisedAt: Date;
}

function isQueueStatus(
  status: WarrantyClaim["status"],
): status is OperatorQueueClaimStatus {
  return (OPERATOR_QUEUE_CLAIM_STATUSES as readonly WarrantyClaim["status"][]).includes(
    status,
  );
}

/**
 * Claim 拼成行，按提出时间倒序（最新的在最上）。store 的 listByStatuses
 * 不保证顺序，也不保证只回要的状态（契约只约定入参是状态列表），所以
 * 这里自己筛一遍、排一次。view=queue 只留队列内的三种状态；view=all
 * 不过滤（listAllForOperator 已经按全部状态查回）。
 */
export function selectWarrantyClaimRows(
  claims: readonly WarrantyClaim[],
  titles: ReadonlyMap<string, string>,
  view: WarrantyClaimView,
): WarrantyClaimRow[] {
  // filter 的守卫只收窄 claim.status、不收窄 claim 本身，所以逐个收进新数组。
  const selected: WarrantyClaim[] = [];
  for (const claim of claims) {
    if (view === "all" || isQueueStatus(claim.status)) {
      selected.push(claim);
    }
  }
  return selected
    .sort((a, b) => b.raisedAt.getTime() - a.raisedAt.getTime())
    .map((claim) => ({
      claimId: claim.id,
      jobId: claim.jobId,
      title: titles.get(claim.jobId) ?? claim.jobId,
      requesterId: claim.requesterId,
      workerId: claim.workerId,
      status: claim.status,
      raisedAt: claim.raisedAt,
    }));
}

/**
 * 列表的查数入口：按 view 查一次门面，有行时再按行查一次标题——固定
 * 2 次查库（queue 走 listOperatorQueue，all 走 listAllForOperator）。
 */
export async function listWarrantyClaimRows(
  repo: Pick<Repository, "getJobTitles">,
  claims: Pick<WarrantyClaims, "listOperatorQueue" | "listAllForOperator">,
  view: WarrantyClaimView,
): Promise<WarrantyClaimRow[]> {
  const found =
    view === "all"
      ? await claims.listAllForOperator()
      : await claims.listOperatorQueue();
  if (found.length === 0) {
    return [];
  }
  const titles = await repo.getJobTitles(found.map((claim) => claim.jobId));
  return selectWarrantyClaimRows(found, titles, view);
}

/** 详情页要的数据：Claim、它的返修单（没有时不带 repair）和 Job 标题。 */
export interface WarrantyClaimDetail {
  claim: WarrantyClaim;
  /** Job 标题，取不到时回落 jobId。 */
  title: string;
  repair?: WarrantyRepair;
}

/**
 * 详情页的查数入口：getForOperator 一次（store 里读 Claim 与返修单），
 * 查得到再查一次标题。Claim 不存在返回 undefined，由路由抛 404。
 */
export async function loadWarrantyClaimDetail(
  repo: Pick<Repository, "getJobTitles">,
  claims: Pick<WarrantyClaims, "getForOperator">,
  claimId: string,
): Promise<WarrantyClaimDetail | undefined> {
  const found = await claims.getForOperator(claimId);
  if (found === undefined) {
    return undefined;
  }
  const titles = await repo.getJobTitles([found.claim.jobId]);
  return {
    ...found,
    title: titles.get(found.claim.jobId) ?? found.claim.jobId,
  };
}
