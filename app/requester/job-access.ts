// Requester Job 详情页（loader 与 action，#767 拆 2+3）共用的归属门
//（ADR 0007）：本人（job.requesterId === user.id）直接放行；Organization
// 名下的单（requesterId 是合法 orgId）实时查成员关系，admin / member 都
// 放行并带 onBehalfOf（action 以 Organization 名义发命令）；其余——别人
// 的个人单（user id 不是 orgId 形状）、非成员、被移出的 Member、不存在
// 的 id——一律 undefined，调用方据此抛与「不存在的 id」同一个 404，不
// 区分两者（响应不带该单内容）。成员关系每次现查、不缓存（多实例部署，
// 被移出立即失效）。
import { isValidOrgId } from "../core/ids";
import type { LedgerEntry } from "../core/ledger";
import type {
  Assignment,
  Job,
  JobPayment,
  OrganizationMember,
  Repository,
  User,
} from "../core/ports";
import { requesterJobRows, type RequesterJobRow } from "./job-rows";

/** 归属门放行的结果：row / assignments / ledger 供页面与 action 直接用
 *（避免门后再查一遍）；onBehalfOf 只在 Organization 名义放行时存在。 */
export interface RequesterJobAccess {
  job: Job;
  row: RequesterJobRow;
  /** Organization 名义放行时的 orgId；本人单为 undefined。 */
  onBehalfOf?: string;
  /** Organization 名义放行时，归属门刚现查到的成员行（角色与付款上限，
   *  #2351 供付款页、详情页判 canPayTopUp，不再多查一次）；本人单为
   *  undefined。 */
  member?: OrganizationMember;
  assignments: readonly Assignment[];
  /** 本 Job 的账本分录（按单读，#3573；别人的单不进来）。 */
  ledger: readonly LedgerEntry[];
}

/**
 * 查 jobId 对 user 的访问权：放行返回行数据；查不到返回 undefined
 *（调用方抛 404）。id 形状与归属校验都在读出 Job 之后：repo.getJob
 * 自己挡非法形状（按不存在返回 undefined，#325），这里不重复。
 * row 的两格金额：已记账的单取 Job 价格与账本净额；待付款、支付失败
 * 的单还没记账，取付款记录（#695 决定 Q1=A）。
 */
export async function loadRequesterJobAccess(
  repo: Repository,
  user: Pick<User, "id">,
  jobId: string,
): Promise<RequesterJobAccess | undefined> {
  const [job, assignments, ledger] = await Promise.all([
    repo.getJob(jobId),
    // 只按这张 Job 读 Assignment（#3299），不整表扫；形状非法的 jobId
    // 由 repo 按空集合处理。
    repo.listAssignmentsForJobs([jobId]),
    // 账本同样只按这张 Job 读（#3573），不整表扫；与 getJob 并行、在
    // 归属检查之前，原来是这个顺序，保持不变。
    repo.listLedgerEntriesForJob(jobId),
  ]);
  if (job === undefined) {
    return undefined;
  }
  let onBehalfOf: string | undefined = undefined;
  let member: OrganizationMember | undefined = undefined;
  if (job.requesterId !== user.id) {
    // 不是本人的单：只有 Organization 名下的（requesterId 是合法 orgId
    // 且当前用户此刻是它的 Member）才放行；别人的 user id 过不了
    // isValidOrgId，在这里就挡下。
    if (!isValidOrgId(job.requesterId)) {
      return undefined;
    }
    member = await repo.getOrganizationMember(job.requesterId, user.id);
    if (member === undefined) {
      return undefined;
    }
    onBehalfOf = job.requesterId;
  }
  // 待付款、支付失败的单还没记账（#695 决定 Q1=A，#1411）：行上的两格
  // 取付款记录的 price 和 fee，不显示账本净额 NZ$0.00。只对这两种状态
  // 多查一次 getJobPayment、只查这一张（open 等已记账的单不多查）；放
  // 在归属检查之后，没有权限的人不触发这次查询。查不到付款记录（这两
  // 种状态下没走待付款流程的旧单）不传，requesterJobRows 照旧取账本。
  let payments: ReadonlyMap<string, JobPayment> | undefined = undefined;
  if (job.status === "pendingPayment" || job.status === "paymentFailed") {
    const payment = await repo.getJobPayment(job.id);
    if (payment !== undefined) {
      payments = new Map([[job.id, payment]]);
    }
  }
  // 行按实际的 requesterId（本人 user.id 或 orgId）生成：Organization
  // 的单只有按 orgId 才查得到行。
  const row = requesterJobRows(
    onBehalfOf ?? user.id,
    [job],
    assignments,
    ledger,
    payments,
  )[0];
  if (row === undefined) {
    return undefined;
  }
  return { job, row, onBehalfOf, member, assignments, ledger };
}
