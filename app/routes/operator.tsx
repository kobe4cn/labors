// Operator 区的布局路由：loader 挡住未登录与非 Operator，组件渲染
// OperatorShell 并把页面放进 <Outlet/>。财务专属入口（Payouts & reconciliation，
// 后续票）只对 finance Operator 显示；权限标签只做展示，判断一律看
// user.operatorPermission === "finance"（未设权限按 General 展示，ADR 0006）。
import { Outlet, useLoaderData } from "react-router";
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

  // 导航先给全 Operator 可用的配置入口；财务 Operator 再加 Payouts
  //（页面在后续票，渲染成禁用项）。顺序照 app/routes/dev.ui.tsx 的
  // operatorNav：payouts 在 config 之前。
  const nav: NavItem[] = [];
  if (isFinance) {
    nav.push({
      key: "payouts",
      label: t(lang, "common.nav.operator.payouts"),
      icon: Banknote,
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
      activeKey="config"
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
    >
      <Outlet />
    </OperatorShell>
  );
}
