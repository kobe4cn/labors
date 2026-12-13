// /worker/notifications（#654，站内通知 4b）：Worker 的通知列表页。
// 列表、未读数与「点一条 = 标记已读再跳转」的共用逻辑在
// app/notifications/notifications-page.server.ts（与 Requester 页共享，
// 翻页子票只改那一处）；本文件只做角色门禁、语言。Worker 的跳转都在
// Worker 侧（jobAccepted / chatMessage 都带 assignmentId），不需要查
// jobId，resolveJobId 恒 undefined。action 先挡跨站 POST（throw 给
// root ErrorBoundary，#226）再读表单。
import { useLoaderData } from "react-router";
import type { Route } from "./+types/worker.notifications";

import { requireRole } from "../auth/session.server";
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
  const user = await requireRole(request, "worker");
  const lang = await getLang(request, { user });
  return loadNotificationsPage(user, lang, new URL(request.url));
}

export async function action({ request }: Route.ActionArgs) {
  const forbidden = rejectCrossSitePost(request);
  if (forbidden) {
    throw forbidden;
  }
  const user = await requireRole(request, "worker");
  const formData = await readFormData(request);
  // Worker 侧的跳转地址都由 assignmentId 直接拼出，没有查 jobId 的分支。
  return markReadAndRedirect(user, "worker", formData, async () => undefined);
}

export function meta({ loaderData }: Route.MetaArgs) {
  // 403 时框架不走本模块的 meta，loaderData 回退默认语言 en。
  return [
    { title: t(loaderData?.lang ?? "en", "common.ui.notifications") },
  ];
}

export default function WorkerNotificationsPage() {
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
