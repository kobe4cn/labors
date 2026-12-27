// Operator 区的布局路由：loader 挡住未登录与非 Operator，组件渲染
// OperatorShell 并把页面放进 <Outlet/>。财务专属入口（Payouts &
// reconciliation，#375 接上链接；Recovery 处理，#1027）只对 finance
// Operator 显示；权限标签只做展示，判断一律看
// user.operatorPermission === "finance"（未设权限按 General 展示，
// ADR 0006）。当前项由 pathname 前缀判断（写法同 app/routes/worker.tsx）。
// #1526 起页头右侧有「退出登录」：外壳不 import 字典，文案由这里取
// common.ui.signOut 传入。
import { Outlet, useLoaderData, useLocation } from "react-router";
import type { Route } from "./+types/operator";

import { requireOperator } from "../auth/session.server";
import { t } from "../i18n";
import { getLang } from "../i18n/lang.server";
import { userDisplayName } from "../operator/user-names";
import { operatorNavItems } from "../ui/role-navs";
import { OperatorShell } from "../ui/shell-operator";

export async function loader({ request }: Route.LoaderArgs) {
  const user = await requireOperator(request);
  const lang = await getLang(request);
  return {
    lang,
    // 外壳顶栏只显示本人名字（ADR 0013）：displayName → 种子预置名 → id
    //（#1536 的统一口径，同 #1396 打款页）。
    operatorName: userDisplayName(lang, user.id, user.displayName),
    isFinance: user.operatorPermission === "finance",
  };
}

export default function OperatorLayout() {
  const { lang, operatorName, isFinance } = useLoaderData<typeof loader>();
  const pathname = useLocation().pathname;

  // 顺序照 app/routes/dev.ui.tsx 的 operatorNav：jobs、credentials、disputes、
  // payouts 在 config 之前（共用 helper 见 app/ui/role-navs.ts）。/operator/credential
  // 前缀（不带 s）同时覆盖 /operator/credentials 和 /operator/credential-types；
  // /operator/identity 是身份核验审核队列（#2517），判断放在 credential
  // 分支之前；/operator/warranty-claims 前缀同时覆盖质保队列和 Claim 详情页（#1545）；
  // /operator/workers 前缀同时覆盖 Worker 列表和 Ban 历史详情页（#1940）；
  // /operator/audit-log 是审计记录列表（#3177），不加分支会高亮成 config。
  const nav = operatorNavItems(lang, isFinance);
  let activeKey = "config";
  if (pathname.startsWith("/operator/payouts")) {
    activeKey = "payouts";
  } else if (pathname.startsWith("/operator/recoveries")) {
    activeKey = "recoveries";
  } else if (pathname.startsWith("/operator/reconciliation")) {
    activeKey = "reconciliation";
  } else if (pathname.startsWith("/operator/fee-rates")) {
    activeKey = "feeRates";
  } else if (pathname.startsWith("/operator/identity")) {
    activeKey = "identity";
  } else if (pathname.startsWith("/operator/credential")) {
    activeKey = "credentials";
  } else if (pathname.startsWith("/operator/disputes")) {
    activeKey = "disputes";
  } else if (pathname.startsWith("/operator/warranty-claims")) {
    activeKey = "warranty";
  } else if (pathname.startsWith("/operator/workers")) {
    activeKey = "workers";
  } else if (pathname.startsWith("/operator/audit-log")) {
    activeKey = "auditLog";
  } else if (pathname.startsWith("/operator/jobs")) {
    activeKey = "jobs";
  }

  return (
    <OperatorShell
      nav={nav}
      activeKey={activeKey}
      operatorName={operatorName}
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
      signOutLabel={t(lang, "common.ui.signOut")}
    >
      <Outlet />
    </OperatorShell>
  );
}
