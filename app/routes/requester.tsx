// Requester 区的布局路由（142）：loader 挡住未登录与非 Requester，
// 组件渲染 RequesterShell 并把页面放进 <Outlet/>。导航项照 MASTER.md 第 6 节
//（结构同 app/routes/dev.ui.tsx 的 requesterNav / requesterMobileNav）：
// 已实现的页面（我的工单、发布、Organization，#2177；名单页，#2318）给 to，
// 没有页面的（账单）不进导航。
// #837 起顶栏右侧（发布按钮与用户菜单之间）挂通知铃铛（未读数角标），
// loader 每次导航都查一次未读数（一条 count 查询，不在进程里缓存——
// 多实例约束）。#1526 起顶栏用户菜单旁有「退出登录」：外壳不 import 字典，
// 文案由这里取 common.ui.signOut 传入。
import { Outlet, useLoaderData, useLocation } from "react-router";
import type { ShouldRevalidateFunctionArgs } from "react-router";
import type { Route } from "./+types/requester";

import { requireRole } from "../auth/session.server";
import { getServerNotifier } from "../core/marketplace.server";
import { isNetworkErrorResult } from "../form-network-error";
import { t } from "../i18n";
import { getLang } from "../i18n/lang.server";
import { NotificationBell } from "../ui/notification-bell";
import { requesterNavItems } from "../ui/role-navs";
import { RequesterShell } from "../ui/shell-requester";

export async function loader({ request }: Route.LoaderArgs) {
  const user = await requireRole(request, "requester");
  const lang = await getLang(request);
  const unreadCount = await getServerNotifier().unreadCount(user.id);
  return { lang, unreadCount };
}

// 网络中断不重读（#3133，R6 JOB-039）：发布页 action 中断时 clientAction
// 返回 { networkError: true }，叶子自己的 shouldRevalidate 只能挡住叶子，
// 本布局 loader（未读数）默认仍会重读，中断还在时这条 .data GET 也失败、
// 整页跳 500（已填内容全丢）。中断结果一律跳过；其余照默认。
export function shouldRevalidate({
  actionResult,
  defaultShouldRevalidate,
}: ShouldRevalidateFunctionArgs) {
  if (isNetworkErrorResult(actionResult)) {
    return false;
  }
  return defaultShouldRevalidate;
}

export default function RequesterLayout() {
  const { lang, unreadCount } = useLoaderData<typeof loader>();
  const { pathname } = useLocation();
  // 只喂 { lang } 的渲染测试缺这个键：按 0 兜底（角标不显示）。
  const unread = unreadCount ?? 0;

  // PC 顶栏与手机底栏是同一组入口的两套摆法（共用 helper 见
  // app/ui/role-navs.ts）。当前项按页面切换（#799）：发布页高亮发布项，
  // 名单页高亮名单入口（#2318），其余 Requester 页面高亮「我的工单」。
  // 发布页用精确匹配——不能比前缀，/requester/jobs/:jobId 也以
  // /requester/jobs 开头。通知页不在两套导航
  // 的任何一项里，一项都不高亮（activeKey 为 null，#1051）。/requester/
  // organizations 及其子页面高亮 Organization 项（#2177）；名单页同理，
  // 但只认 /requester/workers 本身或以其斜杠后缀开头——只比前缀会把
  // /requester/workers-x 也算进来。
  const { nav, mobileNav } = requesterNavItems(lang);
  const path = pathname.replace(/\/+$/, "");
  let activeKey: string | null;
  if (path === "/requester/jobs/new") {
    activeKey = "postJob";
  } else if (path.startsWith("/requester/notifications")) {
    activeKey = null;
  } else if (
    path === "/requester/organizations" ||
    path.startsWith("/requester/organizations/")
  ) {
    // #2177：列表页与其下的付款方式页都高亮 Organization 项。
    activeKey = "organizations";
  } else if (
    path === "/requester/workers" ||
    path.startsWith("/requester/workers/")
  ) {
    // #2318：名单页与其子页面高亮名单入口。
    activeKey = "favorites";
  } else {
    activeKey = "myJobs";
  }

  // 铃铛的 aria-label：有未读时带数（占位符替换照 worker.tsx 的写法），
  // 没有时复用 common.ui.notifications，不在字典里另写一份。
  const bellLabel =
    unread > 0
      ? t(lang, "notifications.bell.labelWithCount")
          .split("{count}")
          .join(String(unread))
      : t(lang, "common.ui.notifications");

  return (
    <RequesterShell
      nav={nav}
      mobileNav={mobileNav}
      activeKey={activeKey}
      postJobLabel={t(lang, "common.nav.requester.postJob")}
      postJobTo="/requester/jobs/new"
      userMenuLabel={t(lang, "common.ui.userMenu")}
      navLabel={t(lang, "requester.shell.navLabel")}
      mobileNavLabel={t(lang, "requester.shell.mobileNavLabel")}
      signOutLabel={t(lang, "common.ui.signOut")}
      headerActions={
        <NotificationBell
          to="/requester/notifications"
          unreadCount={unread}
          label={bellLabel}
        />
      }
    >
      <Outlet />
    </RequesterShell>
  );
}
