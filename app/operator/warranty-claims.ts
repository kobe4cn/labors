// 运营后台 Warranty Claim 队列的数据拼装（#1544，质保 4a/6）：从
// WarrantyClaims 门面与 Repository 拼出 /operator/warranty-claims 的行和
// 详情页要的数据，供只读页面使用。不做成 .server.ts：路由测试要注入内存
// 替身。标题只在单次请求里查一次 Map（多实例部署，不进模块级缓存）；
// 查库次数固定，不随 Claim 数量增长（#1101）。人名、时间、文案键的翻译
// 在路由 loader 里按语言拼。
import { OPERATOR_QUEUE_CLAIM_STATUSES } from "../core/warranty-claim";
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
 * 队列状态 → 文案键。只为队列的三种状态备了文案：详情页按 id 取，
 * 可能拿到 open / closed 等队列外的 Claim，那时返回 undefined，页面
 * 不出状态行（不自己造词，那些状态的文案留给 #1546 / #1337 定）。
 */
const CLAIM_STATUS_LABEL_KEYS = {
  refused: "operator.warranty.claimStatus.refused",
  timedOut: "operator.warranty.claimStatus.timedOut",
  reassigned: "operator.warranty.claimStatus.reassigned",
} as const satisfies Record<OperatorQueueClaimStatus, MessageKey>;

/** 返修单状态 → 文案键（五种状态全覆盖）。 */
const REPAIR_STATUS_LABEL_KEYS = {
  assigned: "operator.warranty.repair.status.assigned",
  submitted: "operator.warranty.repair.status.submitted",
  completed: "operator.warranty.repair.status.completed",
  timedOut: "operator.warranty.repair.status.timedOut",
  cancelled: "operator.warranty.repair.status.cancelled",
} as const satisfies Record<WarrantyRepairStatus, MessageKey>;

// 重载：入参已是队列状态时键一定有（列表行不用再兜底）。
export function claimStatusLabelKey(
  status: OperatorQueueClaimStatus,
): MessageKey;
export function claimStatusLabelKey(
  status: WarrantyClaim["status"],
): MessageKey | undefined;
export function claimStatusLabelKey(
  status: WarrantyClaim["status"],
): MessageKey | undefined {
  return isQueueStatus(status) ? CLAIM_STATUS_LABEL_KEYS[status] : undefined;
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

/** 列表页的一行：claimId（链接详情页）、Job 标题、双方 id、队列状态、提出时间。 */
export interface WarrantyClaimRow {
  claimId: string;
  /** 查标题用；路由 loader 下发给页面的行不带它（页面用不到）。 */
  jobId: string;
  /** Job 标题，取不到时回落 jobId（Job 已删等脏数据不能让整页 500）。 */
  title: string;
  requesterId: string;
  workerId: string;
  status: OperatorQueueClaimStatus;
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
 * 队列里的 Claim 拼成行，按提出时间倒序（最新的在最上）。store 的
 * listByStatuses 不保证顺序，也不保证只回队列内的状态（契约只约定入参
 * 是状态列表），所以这里自己筛一遍、排一次。
 */
export function selectWarrantyClaimRows(
  claims: readonly WarrantyClaim[],
  titles: ReadonlyMap<string, string>,
): WarrantyClaimRow[] {
  // filter 的守卫只收窄 claim.status、不收窄 claim 本身，所以逐个收进新数组。
  const queued: Array<WarrantyClaim & { status: OperatorQueueClaimStatus }> = [];
  for (const claim of claims) {
    if (isQueueStatus(claim.status)) {
      queued.push({ ...claim, status: claim.status });
    }
  }
  return queued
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

/** 队列的查数入口：listOperatorQueue 一次，有行时再按行查一次标题——固定 2 次查库。 */
export async function listWarrantyClaimRows(
  repo: Pick<Repository, "getJobTitles">,
  claims: Pick<WarrantyClaims, "listOperatorQueue">,
): Promise<WarrantyClaimRow[]> {
  const queue = await claims.listOperatorQueue();
  if (queue.length === 0) {
    return [];
  }
  const titles = await repo.getJobTitles(queue.map((claim) => claim.jobId));
  return selectWarrantyClaimRows(queue, titles);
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
