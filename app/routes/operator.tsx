// Operator 区的布局路由：loader 挡住未登录与非 Operator，组件渲染
// OperatorShell 并把页面放进 <Outlet/>。财务专属入口（Payouts &
// reconciliation，#375 接上链接）只对 finance Operator 显示；权限标签只做
// 展示，判断一律看 user.operatorPermission === "finance"（未设权限按
// General 展示，ADR 0006）。当前项由 pathname 前缀判断（写法同
// app/routes/worker.tsx）。
import { Outlet, useLoaderData, useLocation } from "react-router";
import type { Route } from "./+types/operator";

import { requireOperator } from "../auth/session.server";
import { t, userNameKey } from "../i18n";
import { getLang } from "../i18n/lang.server";
import { Banknote, Settings } from "../ui/icons";
import type { NavItem } from "../ui/nav";
import { OperatorShell } from "../ui/shell-operator";

export async function loader({ request }: Route.LoaderArgs) {
  const user = await requireOperator(request);
  const lang = await getLang(request);
  return {
    lang,
    userId: user.id,
    isFinance: user.operatorPermission === "finance",
  };
}

export default function OperatorLayout() {
  const { lang, userId, isFinance } = useLoaderData<typeof loader>();
  const pathname = useLocation().pathname;

  // 顺序照 app/routes/dev.ui.tsx 的 operatorNav：payouts 在 config 之前。
  const nav: NavItem[] = [];
  if (isFinance) {
    nav.push({
      key: "payouts",
      label: t(lang, "common.nav.operator.payouts"),
      icon: Banknote,
      to: "/operator/payouts",
    });
  }
  nav.push({
    key: "config",
    label: t(lang, "common.nav.operator.config"),
    icon: Settings,
    to: "/operator/categories",
  });

  return (
    <OperatorShell
      nav={nav}
      activeKey={pathname.startsWith("/operator/payouts") ? "payouts" : "config"}
      operatorName={t(lang, userNameKey(userId))}
      permissionLabel={t(
        lang,
        isFinance
          ? "common.operator.permission.finance"
          : "common.operator.permission.general",
      )}
      collapseLabel={t(lang, "common.ui.collapseSidebar")}
      expandLabel={t(lang, "common.ui.expandSidebar")}
      navLabel={t(lang, "operator.shell.navLabel")}
      badgeLabel={t(lang, "operator.shell.badge")}
    >
      <Outlet />
    </OperatorShell>
  );
}
