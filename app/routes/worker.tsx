// Worker 区的布局路由（#235）：loader 挡住未登录与非 Worker，组件渲染
// WorkerShell 并把页面放进 <Outlet/>。导航照 MASTER.md 第 6 节（结构同
// app/routes/dev.ui.tsx 的 workerNav）：已实现的页面给 to，未实现的
//（我的工单、收入、我的）渲染为禁用项。顶栏标题固定为可抢工单列表的
// 标题（Shell 的 title 是顶栏当前屏名，不为按页切换标题引入新机制，
// 页面自己的标题走各自的 PageHeader）。
import { Outlet, useLoaderData } from "react-router";
import type { Route } from "./+types/worker";

import { requireRole } from "../auth/session.server";
import { t } from "../i18n";
import { getLang } from "../i18n/lang.server";
import { Briefcase, ClipboardList, User, Wallet } from "../ui/icons";
import type { NavItem } from "../ui/nav";
import { WorkerShell } from "../ui/shell-worker";

export async function loader({ request }: Route.LoaderArgs) {
  await requireRole(request, "worker");
  const lang = await getLang(request);
  return { lang };
}

export default function WorkerLayout() {
  const { lang } = useLoaderData<typeof loader>();

  const nav: NavItem[] = [
    {
      key: "jobs",
      label: t(lang, "common.nav.worker.jobs"),
      icon: Briefcase,
      to: "/worker/jobs",
    },
    {
      key: "assignments",
      label: t(lang, "common.nav.worker.assignments"),
      icon: ClipboardList,
    },
    {
      key: "earnings",
      label: t(lang, "common.nav.worker.earnings"),
      icon: Wallet,
    },
    { key: "me", label: t(lang, "common.nav.worker.me"), icon: User },
  ];

  return (
    <WorkerShell
      title={t(lang, "worker.shell.title")}
      nav={nav}
      activeKey="jobs"
      navLabel={t(lang, "worker.shell.navLabel")}
    >
      <Outlet />
    </WorkerShell>
  );
}
