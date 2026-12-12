// #160：外壳内切换页面时内容区滚回顶部。node 环境不引入 jsdom（#52 决定），
// 纯函数用假 DOM 对象测；三个外壳只断言内容区带 data-scroll-reset 标记，
// pathname 变化后的真实归零行为由 e2e/main-flow.spec.ts 覆盖。
import { readFileSync } from "node:fs";

import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import {
  Banknote,
  Briefcase,
  ClipboardList,
  LayoutDashboard,
  Plus,
  Scale,
  Settings,
  ShieldCheck,
  Star,
  User,
  Users,
  Wallet,
} from "./icons";
import type { NavItem } from "./nav";
import { OperatorShell } from "./shell-operator";
import { RequesterShell } from "./shell-requester";
import { WorkerShell } from "./shell-worker";
import { resetScrollContainers, SCROLL_RESET_ATTR } from "./scroll-reset";

// 渲染 props 照抄三个外壳各自的测试文件（shell-worker / -requester / -operator.test.tsx）。
const WORKER_NAV: NavItem[] = [
  { key: "jobs", label: "Jobs", icon: Briefcase },
  { key: "assignments", label: "Assignments", icon: ClipboardList },
  { key: "earnings", label: "Earnings", icon: Wallet },
  { key: "me", label: "Me", icon: User },
];

const REQUESTER_NAV: NavItem[] = [
  { key: "myJobs", label: "My jobs", icon: ClipboardList },
  { key: "postJob", label: "Post a job", icon: Plus },
  { key: "favorites", label: "Saved workers", icon: Star },
  { key: "billing", label: "Billing", icon: Briefcase },
];

const REQUESTER_MOBILE_NAV: NavItem[] = [
  { key: "myJobs", label: "Jobs", icon: ClipboardList },
  { key: "post", label: "Post", icon: Plus },
  { key: "favorites", label: "Saved", icon: Star },
  { key: "me", label: "Me", icon: User },
];

const REQUESTER_PROPS = {
  nav: REQUESTER_NAV,
  mobileNav: REQUESTER_MOBILE_NAV,
  activeKey: "myJobs",
  postJobLabel: "Post a job",
  userMenuLabel: "Account menu",
  navLabel: "Requester main navigation",
  mobileNavLabel: "Requester mobile navigation",
} as const;

const OPERATOR_NAV: NavItem[] = [
  { key: "overview", label: "Overview", icon: LayoutDashboard },
  { key: "jobs", label: "Jobs", icon: Briefcase },
  { key: "assignments", label: "Assignment", icon: ClipboardList },
  { key: "disputes", label: "Dispute", icon: Scale },
  { key: "credentials", label: "Credential review", icon: ShieldCheck },
  { key: "payouts", label: "Payouts & reconciliation", icon: Banknote },
  { key: "config", label: "Settings", icon: Settings },
  { key: "users", label: "Users", icon: Users },
];

const OPERATOR_PROPS = {
  nav: OPERATOR_NAV,
  activeKey: "payouts",
  operatorName: "Ana O.",
  permissionLabel: "Finance",
  collapseLabel: "Collapse sidebar",
  expandLabel: "Expand sidebar",
  navLabel: "Operator main navigation",
} as const;

describe("resetScrollContainers", () => {
  it("把所有带标记的容器 scrollTop 归零，选择器正好是 [data-scroll-reset]", () => {
    const first = { scrollTop: 300 };
    const second = { scrollTop: 120 };
    const selectors: string[] = [];
    const root: Pick<ParentNode, "querySelectorAll"> = {
      querySelectorAll<E extends Element>(selector: string): NodeListOf<E> {
        selectors.push(selector);
        return [first, second] as unknown as NodeListOf<E>;
      },
    };

    resetScrollContainers(root);

    // 选择器字面量写死：改常量时不能顺着常量把测试一起改对。
    expect(selectors).toEqual(["[data-scroll-reset]"]);
    expect(first.scrollTop).toBe(0);
    expect(second.scrollTop).toBe(0);
    expect(SCROLL_RESET_ATTR).toBe("data-scroll-reset");
  });
});

describe("外壳内容区带 data-scroll-reset 标记（#160）", () => {
  it("WorkerShell：overflow-y-auto 的内容 div 带标记", () => {
    const html = renderToStaticMarkup(
      <WorkerShell
        title="Jobs"
        nav={WORKER_NAV}
        activeKey="jobs"
        navLabel="Worker main navigation"
      >
        <p>Sample content</p>
      </WorkerShell>,
    );

    // 外壳里只有内容区这一层 div 是 overflow-y-auto。
    const divs = html.match(/<div[^>]*overflow-y-auto[^>]*>/g) ?? [];
    expect(divs).toHaveLength(1);
    expect(divs[0]).toContain("data-scroll-reset");
  });

  it("RequesterShell：内容区 <main> 带标记", () => {
    const html = renderToStaticMarkup(
      <RequesterShell {...REQUESTER_PROPS}>
        <p>Sample content</p>
      </RequesterShell>,
    );

    const mains = html.match(/<main[^>]*>/g) ?? [];
    expect(mains).toHaveLength(1);
    expect(mains[0]).toContain("data-scroll-reset");
  });

  it("OperatorShell：内容区 <main> 带标记", () => {
    const html = renderToStaticMarkup(
      <OperatorShell {...OPERATOR_PROPS}>
        <p>Sample content</p>
      </OperatorShell>,
    );

    const mains = html.match(/<main[^>]*>/g) ?? [];
    expect(mains).toHaveLength(1);
    expect(mains[0]).toContain("data-scroll-reset");
  });
});

// node 环境跑不了 effect，这里在源码层锁住两件 e2e 之外没人守的事（#988 验收补测）：
// root 布局确实挂了 ScrollContainerReset；effect 依赖只有 pathname（#160 拍板：
// 只改 search 不归零，依赖加 search 或改成 [] 都会变红）。
describe("ScrollContainerReset 接线（#160）", () => {
  const rootTsx = readFileSync(new URL("../root.tsx", import.meta.url), "utf8");
  const resetTsx = readFileSync(
    new URL("./scroll-reset.tsx", import.meta.url),
    "utf8",
  );

  it("root 布局渲染 <ScrollContainerReset />", () => {
    expect(rootTsx).toMatch(/<ScrollContainerReset\s*\/>/);
  });

  it("effect 只依赖 pathname 并调用归零函数", () => {
    const effect = resetTsx.match(
      /useLayoutEffect\(\(\) => \{([\s\S]*?)\}, \[([^\]]*)\]\);/,
    );
    expect(effect).not.toBeNull();
    expect(effect![1]).toContain("resetScrollContainers(document)");
    expect(effect![2].trim()).toBe("pathname");
  });
});
