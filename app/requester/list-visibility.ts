// 「我的工单」列表的隐藏过滤（#1413，#695 决定 Q2=A）：Requester 隐藏
// 过的支付失败单不再出现在个人与 Organization 列表里。只在列表层过滤，
// 详情页不过滤（app/requester/job-access.ts：通知链接还要能打开）。
// 判断必须先看 status：recoverFailedJobPayment 生效时会清空 hiddenAt
//（#3342），判断仍先看 status，防御清空规则落地前的旧数据。
import type { Job } from "../core/ports";

/**
 * 「status 为 paymentFailed 且已隐藏」的单不进 Requester 侧列表。
 * recover 生效时会清空 hiddenAt（#3342）；判断仍先看 status，
 * 防御清空规则落地前的旧数据。
 */
export function hiddenFromRequesterList(
  job: Pick<Job, "status" | "hiddenAt">,
): boolean {
  return job.status === "paymentFailed" && job.hiddenAt !== undefined;
}
