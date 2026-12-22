// WorkerShell 渲染测试：node 环境用 renderToStaticMarkup 断言 HTML（#52 决定，不引入 jsdom）。
// 外壳不用 react-router 的 Link，直接裸渲染（不包 MemoryRouter）本身就是「不需要 router 上下文」的回归。
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { BRAND_INITIAL } from "./brand";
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
  it("顶栏左侧有品牌标识（W 方块 + Worko），h1 仍是当前屏幕标题", () => {
    const html = renderShell();
    const header = html.slice(
      html.indexOf("<header"),
      html.indexOf("</header>"),
    );

    expect(header).toContain(`>${BRAND_INITIAL}</span>Worko</span>`);
    expect(header).toContain("bg-primary");
    // 品牌在标题之前；页面唯一的 h1 只装标题，不含品牌名。
    expect(header.indexOf("Worko")).toBeLessThan(header.indexOf("<h1"));
    expect(html.match(/<h1[^>]*>([^<]*)<\/h1>/)?.[1]).toBe("Jobs");
    expect(html.match(/<h1/g)).toHaveLength(1);
  });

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

  it("手机布局高度链：外层 h-full flex-col，中间 min-h-0 flex-1 overflow-y-auto，TabBar 在其后（#153）", () => {
    const html = renderShell();

    // 外层容器是渲染结果的第一个标签（外壳根 div）。逐个类名断言，
    // 去掉任一个（h-full / flex-col / min-h-0 / flex-1 / overflow-y-auto）
    // 都会让下面的断言变红；不整串比较，类名顺序调整不应误报。
    const outer = html.slice(0, html.indexOf(">"));
    expect(outer).toContain("h-full");
    expect(outer).toContain("flex-col");

    // 中间滚动区：包着 children 的那层 div，位于 TabBar 之前（#2507 起
    // class 带 relative，锚点不写死类名顺序）。
    const middleStart = html.search(/<div class="[^"]*\bmin-h-0\b/);
    expect(middleStart).toBeGreaterThan(0);
    const middleClass = html.slice(middleStart, html.indexOf(">", middleStart));
    expect(middleClass).toContain("flex-1");
    expect(middleClass).toContain("overflow-y-auto");
    // 滚动容器自己带定位（#2507）：页面里 legend.sr-only 等绝对定位元素
    // 的定位祖先必须落回滚动容器，否则位置按内容高度算，会把 html 的
    // scrollHeight 撑过视口、整页拖出底部空白。按拆分后的类名整词断言，
    // relative 碰巧出现在别的类名里不会误绿。
    const middleClassName = middleClass.match(/class="([^"]*)"/)?.[1] ?? "";
    expect(middleClassName.split(/\s+/)).toContain("relative");
    expect(html.indexOf("Sample content")).toBeGreaterThan(middleStart);

    // TabBar 在中间区域之后：中间区先占满剩余高度，导航才能贴底。
    expect(html.indexOf("<nav")).toBeGreaterThan(middleStart);
  });

  it("导航带可区分的 aria-label", () => {
    expect(renderShell()).toContain('aria-label="Worker main navigation"');
  });
});
