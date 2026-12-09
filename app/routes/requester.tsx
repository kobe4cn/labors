// Requester 区的布局路由（142）：loader 挡住未登录与非 Requester，
// 组件渲染 RequesterShell 并把页面放进 <Outlet/>。导航项照 MASTER.md 第 6 节
//（结构同 app/routes/dev.ui.tsx 的 requesterNav / requesterMobileNav）：
// 已实现的页面给 to，未实现的（发布工单、收藏、账单）渲染为禁用项。
import { Outlet, useLoaderData } from "react-router";
import type { Route } from "./+types/requester";

import { requireRole } from "../auth/session.server";
import { t } from "../i18n";
import { getLang } from "../i18n/lang.server";
import { ClipboardList, Plus, Receipt, Star, User } from "../ui/icons";
import type { NavItem } from "../ui/nav";
import { RequesterShell } from "../ui/shell-requester";

export async function loader({ request }: Route.LoaderArgs) {
  await requireRole(request, "requester");
  const lang = await getLang(request);
  return { lang };
}

export default function RequesterLayout() {
  const { lang } = useLoaderData<typeof loader>();

  // PC 顶栏与手机底栏是同一组入口的两套摆法；「我的工单」两边 key 相同，
  // 发布项 PC 用 postJob、手机用 post（发布页在后续票，届时两边分别高亮）。
  const nav: NavItem[] = [
    {
      key: "myJobs",
      label: t(lang, "common.nav.requester.myJobs"),
      icon: ClipboardList,
      to: "/requester/jobs",
    },
    { key: "postJob", label: t(lang, "common.nav.requester.postJob"), icon: Plus },
    {
      key: "favorites",
      label: t(lang, "common.nav.requester.favorites"),
      icon: Star,
    },
    {
      key: "billing",
      label: t(lang, "common.nav.requester.billing"),
      icon: Receipt,
    },
  ];
  const mobileNav: NavItem[] = [
    {
      key: "myJobs",
      label: t(lang, "common.nav.requesterMobile.jobs"),
      icon: ClipboardList,
      to: "/requester/jobs",
    },
    { key: "post", label: t(lang, "common.nav.requesterMobile.post"), icon: Plus },
    {
      key: "favorites",
      label: t(lang, "common.nav.requesterMobile.favorites"),
      icon: Star,
    },
    { key: "me", label: t(lang, "common.nav.requesterMobile.me"), icon: User },
  ];

  return (
    <RequesterShell
      nav={nav}
      mobileNav={mobileNav}
      activeKey="myJobs"
      postJobLabel={t(lang, "common.nav.requester.postJob")}
      postJobTo="/requester/jobs/new"
      userMenuLabel={t(lang, "common.ui.userMenu")}
      navLabel={t(lang, "requester.shell.navLabel")}
      mobileNavLabel={t(lang, "requester.shell.mobileNavLabel")}
    >
      <Outlet />
    </RequesterShell>
  );
}
