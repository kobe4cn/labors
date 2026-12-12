// Requester 区的布局路由（142）：loader 挡住未登录与非 Requester，
// 组件渲染 RequesterShell 并把页面放进 <Outlet/>。导航项照 MASTER.md 第 6 节
//（结构同 app/routes/dev.ui.tsx 的 requesterNav / requesterMobileNav）：
// 已实现的页面给 to，未实现的（发布工单、收藏、账单）渲染为禁用项。
import { Outlet, useLoaderData } from "react-router";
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

  // PC 顶栏与手机底栏是同一组入口的两套摆法（共用 helper 见
  // app/ui/role-navs.ts）。
  const { nav, mobileNav } = requesterNavItems(lang);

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
