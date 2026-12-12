// Requester 区的布局路由（142）：loader 挡住未登录与非 Requester，
// 组件渲染 RequesterShell 并把页面放进 <Outlet/>。导航项照 MASTER.md 第 6 节
//（结构同 app/routes/dev.ui.tsx 的 requesterNav / requesterMobileNav）：
// 已实现的页面（我的工单、发布）给 to，没有页面的（收藏、账单）不进导航。
import { Outlet, useLoaderData, useLocation } from "react-router";
import type { Route } from "./+types/requester";

import { requireRole } from "../auth/session.server";
import { t } from "../i18n";
import { getLang } from "../i18n/lang.server";
import { requesterNavItems } from "../ui/role-navs";
import { RequesterShell } from "../ui/shell-requester";

export async function loader({ request }: Route.LoaderArgs) {
  await requireRole(request, "requester");
  const lang = await getLang(request);
  return { lang };
}

export default function RequesterLayout() {
  const { lang } = useLoaderData<typeof loader>();
  const { pathname } = useLocation();

  // PC 顶栏与手机底栏是同一组入口的两套摆法（共用 helper 见
  // app/ui/role-navs.ts）。当前项按页面切换（#799）：发布页高亮发布项，
  // 其余 Requester 页面高亮「我的工单」。发布页用精确匹配——不能比前缀，
  // /requester/jobs/:jobId 也以 /requester/jobs 开头。
  const { nav, mobileNav } = requesterNavItems(lang);
  const activeKey =
    pathname.replace(/\/+$/, "") === "/requester/jobs/new"
      ? "postJob"
      : "myJobs";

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
    >
      <Outlet />
    </RequesterShell>
  );
}
