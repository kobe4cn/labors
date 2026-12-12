// Requester 状态徽章的文案键映射（#159）：Requester 在「我的工单」列表与
// 详情页看到的状态不能照搬 Worker 视角的说法（open 是「可抢 / Open」、
// grabbed 是「已抢单 / Grabbed」、withdrawn 是「已免责退出」）。这里把
// 这三个状态映射到 requester.status.* 的新文案，其余状态沿用
// common.status.*——那部分说法（已签到、已提交完工凭证……）不是 Worker
// 视角，Worker / Operator / 时间线也在用同一批 key，不要改字典本身。
import type { MessageKey } from "../i18n";
import type { BadgeStatus } from "../ui/status-badge";

// 显式 Record，不拼模板字符串 key：新增状态时缺映射在这里就是编译错误，
// 而不是运行时静默落到不存在的 key（t 会回退成 undefined 文案键）。
const REQUESTER_VIEW_KEYS: Partial<Record<BadgeStatus, MessageKey>> = {
  open: "requester.status.open",
  grabbed: "requester.status.grabbed",
  withdrawn: "requester.status.withdrawn",
};

/** Requester 侧状态徽章用的文案键；只有 Requester 的页面用它，
 *  Worker / Operator 路由继续直接取 common.status.*。 */
export function requesterStatusKey(status: BadgeStatus): MessageKey {
  return REQUESTER_VIEW_KEYS[status] ?? `common.status.${status}`;
}
