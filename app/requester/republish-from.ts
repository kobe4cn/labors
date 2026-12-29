// 重新发布的预填参数（#637）：详情页「重新发布」链接指向
// /requester/jobs/new?from=<jobId>，发布页 loader 据此预填原 Job 的
// 内容。from 来自 URL 查询参数，是不可信输入：解析只认「恰好一个、
// 形状合法的 id」，其余一律 undefined（静默不预填，页面照常 200，
// 不泄露 Job 是否存在）；归属由 loader 在读出 Job 之后另行判断——
// 本人单（requesterId === user.id），以及 requesterId 是本人可发单
// 企业的单（#3334，预填额外带 onBehalfOf 预选该企业；不在名单里的
// 企业单照旧静默不预填）。

import { isPlausibleId, isValidOrgId } from "../core/ids";
import type { Job, Repository, User } from "../core/ports";
import type { DeliveryField, PublishField } from "./publish-form";

/**
 * 预填内容（#637）：loader 只放发布表单的字段名到字符串、不整个下发
 * Job（JOB_IN_BRACES）。日期 / 时段不在里面——重新发布要重新选。
 */
export type RequesterJobPrefill = Partial<
  Record<PublishField | DeliveryField, string>
>;

export function parseRepublishFrom(
  values: readonly unknown[],
): string | undefined {
  if (values.length === 1 && isPlausibleId(values[0])) {
    return values[0];
  }
  return undefined;
}

/**
 * 读 ?from= 指向的源单，按归属放行（#637 预填、#3334 企业单）：本人单
 * 原样返回；Organization 名下的单（requesterId 是 orgId）只在 orgId 在
 * publishableOrgIds 里才返回整单。不走 commandsFor(...).getJob：门面
 * jobViewFor 对企业单按「非本人」裁掉街道 / 邮编（只认
 * requesterId === user.id），预填会缺地址；而 publishableOrgIds 是
 * loader 同一请求里刚实时查出的可发单名单（listPublishableOrganizations
 * 按 ADR 0007 实时查成员关系），就是授权依据——给到的完整地址与详情页
 * loadRequesterJobAccess 的 Member 视角同一数据面（那边普通 Member 都
 * 放行，这里收窄到有发单权限的成员）。其余——别人的单、不存在的 id、
 * 不在名单里的企业单——一律 undefined：静默不预填，页面照常 200，不
 * 泄露 Job 是否存在。from 的形状已由 parseRepublishFrom 把关。
 */
export async function loadRepublishSource(
  repo: Pick<Repository, "getJob">,
  user: Pick<User, "id">,
  from: string,
  publishableOrgIds: readonly string[],
): Promise<Job | undefined> {
  const job = await repo.getJob(from);
  if (job === undefined) {
    return undefined;
  }
  if (job.requesterId === user.id) {
    return job;
  }
  if (!isValidOrgId(job.requesterId)) {
    return undefined;
  }
  return publishableOrgIds.includes(job.requesterId) ? job : undefined;
}
