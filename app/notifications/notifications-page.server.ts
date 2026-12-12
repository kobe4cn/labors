// 两个通知页（/requester/notifications、/worker/notifications）共用的
// loader / action 逻辑（#654，站内通知 4b；#655 翻页）。
// 列表只按登录用户的 id 查（listFor / unreadCount 都收 userId），不
// 接受用户传入的 userId；下发给页面的每条只有 { id, text, read,
// createdAt }——文案在服务端按事件算好，event 原文（含 jobId /
// assignmentId 之外的参数）不下发，电话、地址、聊天正文本来就不在
// 事件里（#27 的红线）。
import { data, redirect } from "react-router";

import { isPlausibleId } from "../core/ids";
import { getServerNotifier } from "../core/marketplace.server";
import type { NotificationEvent, User } from "../core/ports";
import { t, type Lang } from "../i18n";
import { formatDateTime } from "../i18n/datetime";
import {
  notificationHref,
  notificationTextKey,
  type NotificationRole,
} from "./notification-link";

/** 第一页条数（票面：最新 20 条，翻页由后续子票做）。 */
export const NOTIFICATION_PAGE_SIZE = 20;

/** loader 下发给页面的行：文案与时间都在服务端算好。 */
export interface NotificationRow {
  id: string;
  text: string;
  read: boolean;
  /** 服务端按用户语言格式化的创建时间（formatDateTime）。 */
  createdAt: string;
}

export interface NotificationsPageData {
  lang: Lang;
  rows: NotificationRow[];
  unread: number;
  /**
   * 还有更早的通知时下一页的地址（?before=<本页最后一条的 id>），
   * 没有更早的通知（或本页为空）时为 null。游标只放在 URL 里，
   * 不进进程内状态（多实例部署）。
   */
  olderHref: string | null;
}

/**
 * 文案里插的编号（票面：文案只含 Job 或 Assignment 编号）：跳到哪一侧
 * 就用哪一侧的编号——jobGrabbed / newJobAvailable / evidenceSubmitted
 * 是 Requester 视角（jobId），jobAccepted / chatMessage 是 Assignment
 * 视角（assignmentId）。穷尽 switch，新 kind 漏写时 typecheck 报错。
 */
function idForText(event: NotificationEvent): string {
  switch (event.kind) {
    case "jobGrabbed":
    case "newJobAvailable":
    case "evidenceSubmitted":
    case "jobPaymentFailed":
    case "jobPaymentSucceeded":
      return event.jobId;
    case "jobAccepted":
    case "chatMessage":
      return event.assignmentId;
  }
}

/** 通知页自己的地址（notificationHref 返回 null 时跳回这里）。 */
export function notificationsPagePath(role: NotificationRole): string {
  return role === "requester"
    ? "/requester/notifications"
    : "/worker/notifications";
}

/**
 * 通知页的 loader 共用体：取一页（NOTIFICATION_PAGE_SIZE 条，?before=
 * 游标之前的）和未读数（全部通知的未读数，不随翻页变化）。读路径
 * 永远只按 user.id 查（Notifier 的归属检查在 listFor / unreadCount
 * 里）；?before= 是唯一的外部输入，非法（形状不过 / 重复参数）时回落
 * 第一页而不是报错——GET 列表页不该因为一个链接参数 500。
 */
export async function loadNotificationsPage(
  user: User,
  lang: Lang,
  url: URL,
): Promise<NotificationsPageData> {
  // 恰好 1 个值、形状合法（isPlausibleId：控制字符、斜杠、非 ASCII
  // 近形字符、空串、超长串都过不了）才当游标，否则当没有游标。写法
  // 同下面 action 里 getAll("id")：同名参数出现两次按非法处理。
  const all = url.searchParams.getAll("before");
  const before =
    all.length === 1 && isPlausibleId(all[0]) ? all[0] : undefined;
  const notifier = getServerNotifier();
  // 多取 1 条只用来判断「还有更早的通知」，页面只显示前 20 条。
  const [notifications, unread] = await Promise.all([
    notifier.listFor(user.id, {
      limit: NOTIFICATION_PAGE_SIZE + 1,
      before,
    }),
    notifier.unreadCount(user.id),
  ]);
  const hasOlder = notifications.length > NOTIFICATION_PAGE_SIZE;
  const rows = notifications.slice(0, NOTIFICATION_PAGE_SIZE);
  // 「有没有更早」按本次取到的原始条数是否超过 20 判断：PG 版会跳过
  // 坏行（记日志）导致一页可能不满 limit，坏行多时会漏显示「更早」
  // 链接（可接受，#539），不会多显示。
  const lastRow = rows[rows.length - 1];
  return {
    lang,
    unread,
    rows: rows.map((notification) => ({
      id: notification.id,
      // 字典文案不支持下划线插值：占位符在服务端替换（split/join，
      // 值里的 $ 等字符不会被当作替换模式，写法同 worker.credentials）。
      text: t(lang, notificationTextKey(notification.event))
        .split("{id}")
        .join(idForText(notification.event)),
      read: notification.readAt !== null,
      createdAt: formatDateTime(notification.createdAt, lang),
    })),
    olderHref:
      hasOlder && lastRow !== undefined
        ? `?before=${encodeURIComponent(lastRow.id)}`
        : null,
  };
}

/**
 * 通知页的 action 共用体：点一条通知 = 先标记已读，再跳到跳转表的
 * 地址。归属检查只靠 findFor / markRead（都收 userId，别人的通知与
 * 不存在的 id 走同一个 404，不泄露「这条通知存在」），不用 listFor
 * 的结果判断。id 先过 isPlausibleId 形状检查再碰库——含 \0 的串传进
 * PostgreSQL 会抛编码错误变成 500；同名 id 出现两次（数组）与 File
 * 都在「长度不是 1 / 形状不过」这一步挡下。跳转地址只由服务端按
 * 事件算出，不接受用户传入的地址。
 */
export async function markReadAndRedirect(
  user: User,
  role: NotificationRole,
  formData: FormData,
  /** Requester 的 chatMessage 只带 assignmentId，用它查 jobId；Worker 侧不查。 */
  resolveJobId: (assignmentId: string) => Promise<string | undefined>,
): Promise<Response> {
  const all = formData.getAll("id");
  if (all.length !== 1 || !isPlausibleId(all[0])) {
    throw data(null, { status: 404 });
  }
  const id = all[0];
  const notifier = getServerNotifier();
  const notification = await notifier.findFor(user.id, id);
  if (notification === undefined) {
    throw data(null, { status: 404 });
  }
  if (!(await notifier.markRead(user.id, id))) {
    throw data(null, { status: 404 });
  }
  // Requester 的聊天通知：查出 Assignment 的 jobId 再拼链接，查不到
  // （已删除等）时 notificationHref 返回 null，落回本通知页。
  let jobIdOfAssignment: string | undefined;
  if (
    role === "requester" &&
    notification.event.kind === "chatMessage"
  ) {
    jobIdOfAssignment = await resolveJobId(notification.event.assignmentId);
  }
  return redirect(
    notificationHref(role, notification.event, jobIdOfAssignment) ??
      notificationsPagePath(role),
  );
}
