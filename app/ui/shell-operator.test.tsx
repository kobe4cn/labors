// OperatorShell 渲染测试：240px 侧栏可折叠到 64px 只显示图标（MASTER.md 第 6 节）。
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import {
  Banknote,
  Briefcase,
  ClipboardList,
  LayoutDashboard,
  Scale,
  Settings,
  ShieldCheck,
  Users,
} from "./icons";
import type { NavItem } from "./nav";
import { OperatorShell } from "./shell-operator";

const NAV: NavItem[] = [
  { key: "overview", label: "Overview", icon: LayoutDashboard },
  { key: "jobs", label: "Jobs", icon: Briefcase },
  { key: "assignments", label: "Assignment", icon: ClipboardList },
  { key: "disputes", label: "Dispute", icon: Scale },
  { key: "credentials", label: "Credential review", icon: ShieldCheck },
  { key: "payouts", label: "Payouts & reconciliation", icon: Banknote },
  { key: "config", label: "Settings", icon: Settings },
  { key: "users", label: "Users", icon: Users },
];

const SHELL_PROPS = {
  nav: NAV,
  activeKey: "payouts",
  operatorName: "Ana O.",
  permissionLabel: "Finance",
  collapseLabel: "Collapse sidebar",
  expandLabel: "Expand sidebar",
  navLabel: "Operator main navigation",
} as const;

function renderShell(collapsed?: boolean) {
  return renderToStaticMarkup(
    <OperatorShell {...SHELL_PROPS} collapsed={collapsed}>
      <p>Sample content</p>
    </OperatorShell>,
  );
}

describe("OperatorShell", () => {
  it("侧栏是 w-60，八项导航文字都在，当前项高亮（bg-info-soft + text-primary + aria-current）", () => {
    const html = renderShell();

    expect(html).toContain("w-60");
    for (const label of [
      "Overview",
      "Jobs",
      "Assignment",
      "Dispute",
      "Credential review",
      // 文本里的 & 在 HTML 输出中转义成 &amp;。
      "Payouts &amp; reconciliation",
      "Settings",
      "Users",
    ]) {
      expect(html).toContain(label);
    }
    expect(html.match(/aria-current="page"/g)).toHaveLength(1);
    expect(html).toContain("bg-info-soft");
    expect(html).toContain("text-primary");
  });

  it("顶栏显示 Operator 名字与权限标签，折叠按钮的 aria-label 是收起", () => {
    const html = renderShell();

    expect(html).toContain("Ana O.");
    expect(html).toContain("Finance");
    expect(html).toContain('aria-label="Collapse sidebar"');
  });

  it("传 badgeLabel 时品牌旁显示这段标签文字", () => {
    const html = renderToStaticMarkup(
      <OperatorShell {...SHELL_PROPS} badgeLabel="运营">
        <p>Sample content</p>
      </OperatorShell>,
    );

    expect(html).toContain("运营");
  });

  it("不传 badgeLabel 时不渲染品牌旁的标签，也不出现写死的 Ops", () => {
    const html = renderShell();

    expect(html).not.toContain("Ops");
  });

  it("导航项满足 ≥44px（min-h-11）", () => {
    expect(renderShell().match(/min-h-11/g)?.length).toBeGreaterThanOrEqual(8);
  });

  it("collapsed 时侧栏是 w-16、只剩图标，文字转为 aria-label 与 title，折叠按钮变为展开", () => {
    const html = renderShell(true);

    expect(html).toContain("w-16");
    expect(html).not.toContain("w-60");
    expect(html).toContain('aria-label="Payouts &amp; reconciliation"');
    expect(html).toContain('title="Payouts &amp; reconciliation"');
    expect(html).toContain('aria-label="Expand sidebar"');
  });

  it("导航带可区分的 aria-label", () => {
    expect(renderShell()).toContain(
      'aria-label="Operator main navigation"',
    );
  });
});
