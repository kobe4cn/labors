// Requester 状态徽章的文案键映射（#159）：Requester 在「我的工单」列表与
// 详情页看到的状态不能照搬 Worker 视角的说法（open 是「可抢 / Open」、
// grabbed 是「已抢单 / Grabbed」、withdrawn 是「已退出」）。这里把
// 这三个状态映射到 requester.status.* 的新文案，其余状态沿用
// common.status.*——那部分说法（已签到、已提交完工凭证……）不是 Worker
// 视角，Worker / Operator / 时间线也在用同一批 key，不要改字典本身。
// 送货类的 Check-in 就是取货（GLOSSARY「Check-in」）：checkedIn 换成
// common.status.pickedUp（#958 拆 3），与 Worker 详情页（#1060）一致。
import type { MessageKey } from "../i18n";
import type { CommonBadgeStatus } from "../ui/status-badge";

// 只列 Requester 视角要换文案的状态；其余回落到 common.status.<status>。
// 回落的模板字符串由 MessageKey 类型兜住：新增回落集合里的状态而字典里
// 没有对应的 common.status.* 时是编译错误（资金状态徽章不回落，见
// CommonBadgeStatus）。
const REQUESTER_VIEW_KEYS: Partial<Record<CommonBadgeStatus, MessageKey>> = {
  open: "requester.status.open",
  grabbed: "requester.status.grabbed",
  withdrawn: "requester.status.withdrawn",
};

/** Requester 侧状态徽章用的文案键；只有 Requester 的页面用它，
 *  Worker / Operator 路由继续直接取 common.status.*。isDelivery 是
 *  送货类 Job（按 Category 快照判断）：送货类的 checkedIn 用取货文案。
 *  opts.orgCharge（#2809）是「以 Organization 名义发布、平台还在向
 *  Organization 绑定的付款方式离线扣款」（ADR 0010）：pendingPayment
 *  换成「付款处理中」——个人发布的待付款单要本人去付款页付款，仍是
 *  「待付款」，不受影响。 */
export function requesterStatusKey(
  status: CommonBadgeStatus,
  isDelivery: boolean,
  opts?: { orgCharge?: boolean },
): MessageKey {
  if (isDelivery && status === "checkedIn") {
    return "common.status.pickedUp";
  }
  if (status === "pendingPayment" && opts?.orgCharge) {
    return "requester.status.processingPayment";
  }
  return REQUESTER_VIEW_KEYS[status] ?? `common.status.${status}`;
}
