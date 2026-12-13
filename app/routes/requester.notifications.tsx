// /requester/notifications（#654，站内通知 4b）：Requester 的通知列表页。
// 列表、未读数与「点一条 = 标记已读再跳转」的共用逻辑在
// app/notifications/notifications-page.server.ts（与 Worker 页共享，
// 翻页子票只改那一处）；本文件只做角色门禁、语言与 Requester 特有的
// jobId 解析。chatMessage 只带 assignmentId：用 getAssignment 查出 jobId
// 再拼链接，查不到时跳回本页（#539 的 decided 决定）。action 先挡跨站
// POST（throw 给 root ErrorBoundary，#226）再读表单。
import { useLoaderData } from "react-router";
import type { Route } from "./+types/requester.notifications";

import { commandsFor } from "../auth/commands";
import { requireRole } from "../auth/session.server";
import { getServerMarketplace } from "../core/marketplace.server";
import { readFormData } from "../form.server";
import { rejectCrossSitePost } from "../http.server";
import { t } from "../i18n";
import { getLang } from "../i18n/lang.server";
import { NotificationList } from "../notifications/notification-list";
import {
  loadNotificationsPage,
  markReadAndRedirect,
} from "../notifications/notifications-page.server";

export async function loader({ request }: Route.LoaderArgs) {
  // 布局 loader 与页面 loader 并行跑，本页必须自己挡（app/routes.ts 注释）。
  const user = await requireRole(request, "requester");
  const lang = await getLang(request, { user });
  return loadNotificationsPage(user, lang, new URL(request.url));
}

export async function action({ request }: Route.ActionArgs) {
  const forbidden = rejectCrossSitePost(request);
  if (forbidden) {
    throw forbidden;
  }
  const user = await requireRole(request, "requester");
  const formData = await readFormData(request);
  return markReadAndRedirect(
    user,
    "requester",
    formData,
    (assignmentId) =>
      commandsFor(user, getServerMarketplace())
        .getAssignment(assignmentId)
        .then((assignment) => assignment?.jobId),
  );
}

export function meta({ loaderData }: Route.MetaArgs) {
  // 403 时框架不走本模块的 meta，loaderData 回退默认语言 en。
  return [
    { title: t(loaderData?.lang ?? "en", "common.ui.notifications") },
  ];
}

export default function RequesterNotificationsPage() {
  const { lang, rows, unread, olderHref, before } =
    useLoaderData<typeof loader>();
  return (
    <NotificationList
      lang={lang}
      rows={rows}
      unread={unread}
      olderHref={olderHref}
      before={before}
    />
  );
}
