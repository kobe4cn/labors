// Worker 区的布局路由（#235）：loader 挡住未登录与非 Worker，组件渲染
// WorkerShell 并把页面放进 <Outlet/>。导航照 MASTER.md 第 6 节（结构同
// app/routes/dev.ui.tsx 的 workerNav）：四项（jobs、assignments、earnings、
// me）都有页面、都是链接（收入项随 #910 恢复）。当前项与顶栏标题由
// pathname 前缀判断
//（workerShellState，#797）：/worker/assignments 与 /worker/assignments/:id
// 在路由表里是本布局下的平级兄弟（不是父子），高亮只能按前缀；页头标题按
// 栏目切换——assignments 显示「我的工单」，/worker/me 显示设置页标题，
// /worker/credentials（#761 的入口在「我的」页）显示本页标题（#762），
// /worker/earnings 显示「收入」（与底栏共用导航键，#910），/worker/
// notifications 显示通知页标题、底栏一项都不高亮（#1051），其余（含 jobs
// 列表与详情）显示可抢工单列表的标题；页面自己的标题仍走
// 各自的 PageHeader。#836 起顶栏右侧挂通知铃铛（未读数角标），loader 每次
// 导航都查一次未读数（一条 count 查询，不拉列表、不在进程里缓存——多实例）。
import { Outlet, useLoaderData, useLocation } from "react-router";
import type { ShouldRevalidateFunctionArgs } from "react-router";
import type { Route } from "./+types/worker";

import { requireRole } from "../auth/session.server";
import { getServerNotifier } from "../core/marketplace.server";
import { isNetworkErrorResult } from "../form-network-error";
import { t, type MessageKey } from "../i18n";
import { getLang } from "../i18n/lang.server";
import { NotificationBell } from "../ui/notification-bell";
import { workerNavItems } from "../ui/role-navs";
import { WorkerShell } from "../ui/shell-worker";

export async function loader({ request }: Route.LoaderArgs) {
  const user = await requireRole(request, "worker");
  const lang = await getLang(request);
  const unreadCount = await getServerNotifier().unreadCount(user.id);
  return { lang, unreadCount };
}

// 网络中断不重读（#3133，R6 CHK-014）：叶子路由（签到页等）的 action
// 中断时 clientAction 返回 { networkError: true }，叶子自己的
// shouldRevalidate 只能挡住叶子，本布局 loader（未读数）默认仍会重读，
// 中断还在时这条 .data GET 也失败、整页跳 500（已选照片全丢）。中断结果
// 一律跳过；其余照默认（导航时未读数照常刷新）。
export function shouldRevalidate({
  actionResult,
  defaultShouldRevalidate,
}: ShouldRevalidateFunctionArgs) {
  if (isNetworkErrorResult(actionResult)) {
    return false;
  }
  return defaultShouldRevalidate;
}

/** 底栏当前项与页头标题键：布局组件和测试共用同一份判定（#797）。
 *  activeKey 为 null 表示底栏一项都不高亮（页面不在底栏四项里，#1051）。 */
export type WorkerShellState = {
  activeKey: "jobs" | "assignments" | "earnings" | "me" | null;
  titleKey: MessageKey;
};

/**
 * pathname → 当前项与标题键：/worker/me 先判，避免被兜底的「抢单」盖掉；
 * /worker/credentials 从「我的」页进入（#761），归「我的」项但顶栏显示
 * 本页标题（#762）；/worker/assignments 前缀（列表与详情）归「我的工单」，
 * 标题与底栏共用 common.nav.worker.assignments；/worker/earnings 归
 * 「收入」，标题与底栏共用 common.nav.worker.earnings（#910，放在兜底
 * 之前，否则会落到「抢单」）；/worker/notifications 归通知页：底栏没有
 * 通知这项，activeKey 为 null（放在兜底之前，否则会落到「抢单」，#1051），
 * 顶栏标题用通知页自己的 common.ui.notifications；其余（含详情页之外的
 * worker 区页面）都归「抢单」。
 */
export function workerShellState(pathname: string): WorkerShellState {
  if (pathname.startsWith("/worker/me")) {
    return { activeKey: "me", titleKey: "worker.me.title" };
  }
  if (pathname.startsWith("/worker/credentials")) {
    return { activeKey: "me", titleKey: "worker.credentials.title" };
  }
  // 身份核验页（#2541）：入口在「我的」页（#2520 接上），同 credentials 归「我的」。
  if (pathname.startsWith("/worker/identity")) {
    return { activeKey: "me", titleKey: "identity.title" };
  }
  // 返修单页（#1593）：入口是「我的工单」列表里的返修分组（#1594），
  // 归「我的工单」，否则会落到兜底的「抢单」。
  if (
    pathname.startsWith("/worker/assignments") ||
    pathname.startsWith("/worker/warranty-repairs")
  ) {
    return {
      activeKey: "assignments",
      titleKey: "common.nav.worker.assignments",
    };
  }
  if (pathname.startsWith("/worker/earnings")) {
    return {
      activeKey: "earnings",
      titleKey: "common.nav.worker.earnings",
    };
  }
  if (pathname.startsWith("/worker/notifications")) {
    return { activeKey: null, titleKey: "common.ui.notifications" };
  }
  return { activeKey: "jobs", titleKey: "worker.shell.title" };
}

export default function WorkerLayout() {
  const { lang, unreadCount } = useLoaderData<typeof loader>();
  // 只喂 { lang } 的渲染测试缺这个键：按 0 兜底（角标不显示）。
  const unread = unreadCount ?? 0;
  const pathname = useLocation().pathname;
  const { activeKey, titleKey } = workerShellState(pathname);

  const nav = workerNavItems(lang);
  // 铃铛的 aria-label：有未读时带数（占位符替换照 notifications.unread 的
  // 写法），没有时复用 common.ui.notifications，不在字典里另写一份。
  const bellLabel =
    unread > 0
      ? t(lang, "notifications.bell.labelWithCount")
          .split("{count}")
          .join(String(unread))
      : t(lang, "common.ui.notifications");

  return (
    <WorkerShell
      title={t(lang, titleKey)}
      nav={nav}
      activeKey={activeKey}
      navLabel={t(lang, "worker.shell.navLabel")}
      headerActions={
        <NotificationBell
          to="/worker/notifications"
          unreadCount={unread}
          label={bellLabel}
        />
      }
    >
      <Outlet />
    </WorkerShell>
  );
}
