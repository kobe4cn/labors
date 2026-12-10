// Worker 区的布局路由（#235）：loader 挡住未登录与非 Worker，组件渲染
// WorkerShell 并把页面放进 <Outlet/>。导航照 MASTER.md 第 6 节（结构同
// app/routes/dev.ui.tsx 的 workerNav）：已实现的页面给 to（工单、我的
// 工单，#301），未实现的（收入、我的）渲染为禁用项。当前项由 pathname
// 前缀判断：/worker/assignments 与 /worker/assignments/:id 在路由表里
// 是本布局下的平级兄弟（不是父子），高亮只能按前缀。顶栏标题固定为
// 可抢工单列表的标题（Shell 的 title 是顶栏当前屏名，不为按页切换标题
// 引入新机制，页面自己的标题走各自的 PageHeader）。
import { Outlet, useLoaderData, useLocation } from "react-router";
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
  // 「我的工单」两页（列表 / 详情）共用 assignments 项；其余（含详情页
  // 之外的 worker 区页面）都归「抢单」。
  const pathname = useLocation().pathname;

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
      to: "/worker/assignments",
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
      activeKey={pathname.startsWith("/worker/assignments") ? "assignments" : "jobs"}
      navLabel={t(lang, "worker.shell.navLabel")}
    >
      <Outlet />
    </WorkerShell>
  );
}
