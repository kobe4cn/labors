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
} from "../core/warranty-claim";
import type { Repository } from "../core/ports";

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
