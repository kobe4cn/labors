// 重新发布的预填参数（#637）：详情页「重新发布」链接指向
// /requester/jobs/new?from=<jobId>，发布页 loader 据此预填原 Job 的
// 内容。from 来自 URL 查询参数，是不可信输入：解析只认「恰好一个、
// 形状合法的 id」，其余一律 undefined（静默不预填，页面照常 200，
// 不泄露 Job 是否存在）；归属（job.requesterId === user.id）由 loader
// 在读出 Job 之后另行判断。

import { isPlausibleId } from "../core/ids";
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
