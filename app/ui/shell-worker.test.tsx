// WorkerShell 渲染测试：node 环境用 renderToStaticMarkup 断言 HTML（#52 决定，不引入 jsdom）。
// 外壳不用 react-router 的 Link，直接裸渲染（不包 MemoryRouter）本身就是「不需要 router 上下文」的回归。
// 注意：本文件在 no-raw-colors 守卫的扫描范围内，不能出现裸 hex / Tailwind 原色类字面量。
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { Bell, Briefcase, ClipboardList, Globe, User, Wallet } from "./icons";
import type { NavItem } from "./nav";
import { WorkerShell } from "./shell-worker";

const NAV: NavItem[] = [
  { key: "jobs", label: "Jobs", icon: Briefcase },
  { key: "assignments", label: "Assignments", icon: ClipboardList },
  { key: "earnings", label: "Earnings", icon: Wallet },
  { key: "me", label: "Me", icon: User },
];

// 顶栏图标按钮由页面通过 headerActions 传入（外壳不 import 字典，aria-label 也由页面给）。
const HEADER_ACTIONS = (
  <>
    <button
      type="button"
      aria-label="Language"
      className="flex h-11 w-11 cursor-pointer items-center justify-center rounded-control text-muted-foreground hover:bg-muted"
    >
      <Globe size={20} />
    </button>
    <button
      type="button"
      aria-label="Notifications"
      className="flex h-11 w-11 cursor-pointer items-center justify-center rounded-control text-muted-foreground hover:bg-muted"
    >
      <Bell size={20} />
    </button>
  </>
);

function renderShell() {
  return renderToStaticMarkup(
    <WorkerShell
      title="Jobs"
      nav={NAV}
      activeKey="jobs"
      navLabel="Worker main navigation"
      headerActions={HEADER_ACTIONS}
    >
      <p>Sample content</p>
    </WorkerShell>,
  );
}

describe("WorkerShell", () => {
  it("底部标签栏四项文字都在，当前项有 aria-current 与 text-primary", () => {
    const html = renderShell();

    expect(html).toContain("Jobs");
    expect(html).toContain("Assignments");
    expect(html).toContain("Earnings");
    expect(html).toContain("Me");
    expect(html.match(/aria-current="page"/g)).toHaveLength(1);
    // 只有当前项是 text-primary，其余是 muted-foreground。
    expect(html).toContain('aria-current="page"');
    expect(html.match(/text-primary/g)).toHaveLength(1);
  });

  it("无 to 的导航项渲染成禁用 span，不渲染 <a>", () => {
    const html = renderShell();

    expect(html).not.toContain("<a ");
    expect(html.match(/aria-disabled="true"/g)).toHaveLength(4);
  });

  it("标签项满足 ≥44px（min-h-11 min-w-11）并带安全区 padding", () => {
    const html = renderShell();

    expect(html.match(/min-h-11/g)).toHaveLength(4);
    expect(html.match(/min-w-11/g)).toHaveLength(4);
    expect(html).toContain("pb-[env(safe-area-inset-bottom)]");
  });

  it("顶栏是 h-14，标题与 headerActions（语言 / 通知）都在", () => {
    const html = renderShell();

    expect(html).toContain("h-14");
    expect(html).toContain('aria-label="Language"');
    expect(html).toContain('aria-label="Notifications"');
    expect(html).toContain("Sample content");
  });

  it("导航带可区分的 aria-label", () => {
    expect(renderShell()).toContain(
      'aria-label="Worker main navigation"',
    );
  });
});
