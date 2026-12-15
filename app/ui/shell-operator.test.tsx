// OperatorShell 渲染测试：240px 侧栏可折叠到 64px 只显示图标（MASTER.md 第 6 节），
// 以及顶栏的退出登录按钮（#1526：传 signOutLabel 才有）。
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { buttonTagsByName, formTags } from "../test/markup";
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

function renderShell(
  collapsed?: boolean,
  extraProps: Partial<
    Pick<React.ComponentProps<typeof OperatorShell>, "signOutLabel">
  > = {},
) {
  return renderToStaticMarkup(
    <OperatorShell {...SHELL_PROPS} collapsed={collapsed} {...extraProps}>
      <p>Sample content</p>
    </OperatorShell>,
  );
}
/** beforeAt（某元素内容开始处的下标）之前最近的一个 <tag ...> 开标签的
 *  class 列表；beforeAt 之前没有这个标签时让 toBeGreaterThan 失败。 */
function classesOfNearestOpenTag(
  html: string,
  tag: string,
  beforeAt: number,
): string[] {
  const open = html.lastIndexOf(`<${tag} `, beforeAt);
  expect(open).toBeGreaterThan(-1);
  return html.slice(open, beforeAt).match(/\bclass="([^"]*)"/)?.[1].split(/\s+/) ?? [];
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
    const aside = html.match(/<aside[^>]*>/)![0];

    expect(aside).toContain("w-16");
    // 桌面宽度 64px：不带 max-lg: 前缀的 w-60 不出现（浮层的 max-lg:w-60 不算）。
    expect(aside).not.toMatch(/(^|\s)w-60(?=\s|")/);
    expect(html).toContain('aria-label="Payouts &amp; reconciliation"');
    expect(html).toContain('title="Payouts &amp; reconciliation"');
    expect(html).toContain('aria-label="Expand sidebar"');
  });

  it("导航带可区分的 aria-label", () => {
    expect(renderShell()).toContain(
      'aria-label="Operator main navigation"',
    );
  });

  it("窄屏侧栏默认收起：aside 带 max-lg:hidden，窄屏 ☰ aria-expanded=false，遮罩不渲染（#813）", () => {
    const html = renderShell();
    const aside = html.match(/<aside[^>]*>/)![0];

    // SSR 初值：窄屏（< 1024px）下不占位（max-lg:hidden），浮层定位类
    // 常驻；lg 下这些类不生效，桌面布局不变。
    expect(aside).toContain("max-lg:hidden");
    expect(aside).toContain("max-lg:fixed");
    // 窄屏 ☰（" lg:hidden"，max-lg:hidden 不含空格开头）：切 mobileOpen，
    // 初值收起；宽屏 ☰（max-lg:hidden）保持原有折叠切换。
    const buttons = html.match(/<button[^>]*>/g) ?? [];
    const mobileToggle = buttons.find((tag) => tag.includes(" lg:hidden"));
    expect(mobileToggle).toBeDefined();
    expect(mobileToggle!).toContain('aria-expanded="false"');
    const desktopToggle = buttons.find((tag) =>
      tag.includes("max-lg:hidden"),
    );
    expect(desktopToggle).toBeDefined();
    expect(desktopToggle!).toContain('aria-expanded="true"');
    // 遮罩只在 mobileOpen 时渲染（bg-foreground/45 同 drawer 的 backdrop）。
    expect(html).not.toContain("bg-foreground/45");
  });

  it("collapsed 时窄屏浮层仍是完整 w-60：aside 同 时带 w-16 与 max-lg:w-60（#813）", () => {
    const aside = renderShell(true).match(/<aside[^>]*>/)![0];

    expect(aside).toContain("w-16");
    expect(aside).toContain("max-lg:w-60");
  });

  it("初始渲染列容器（header + main）不带 inert：浮层未打开时主区域可聚焦（#1150）", () => {
    const html = renderShell();
    // 先确认列容器存在，否定断言才不会空过；inert 误写成常量 true 时
    // SSR 输出会出现 inert=""，这条就会红。
    const column = html.match(/<div class="flex min-w-0 flex-1 flex-col"[^>]*>/);
    expect(column).not.toBeNull();
    expect(column![0]).not.toContain("inert");
  });
});

describe("OperatorShell 退出登录按钮（#1480 拆 3/4，#1526）", () => {
  // 外壳不 import 字典：en / zh-CN 的文案由路由布局传入，外壳只负责渲染。
  it.each([
    ["en", "Sign out"],
    ["zh-CN", "退出登录"],
  ])(
    "传 signOutLabel（%s）时权限标签之后有唯一的退出按钮，原生表单 POST /logout",
    (_lang, label) => {
      const html = renderShell(undefined, { signOutLabel: label });

      const buttons = buttonTagsByName(html, label);
      expect(buttons).toHaveLength(1);
      expect(buttons[0]).toContain('type="submit"');
      // md 尺寸的 Button：高 44px（可点元素 ≥44px 的底线）。
      expect(buttons[0]).toMatch(/class="[^"]*\bh-11\b[^"]*"/);

      // /logout 是没有组件的 resource route：按钮必须在原生 <form> 里整页提交。
      const forms = formTags(html);
      expect(forms).toHaveLength(1);
      expect(forms[0]).toContain('method="post"');
      expect(forms[0]).toContain('action="/logout"');

      // 位置：顶栏右侧的最后——权限标签之后、仍在顶栏里。
      const permissionAt = html.indexOf(">Finance</span>");
      expect(permissionAt).toBeGreaterThan(-1);
      const formAt = html.indexOf('action="/logout"');
      expect(formAt).toBeGreaterThan(permissionAt);
      expect(html.indexOf("</header>")).toBeGreaterThan(formAt);
    },
  );

  it("不传 signOutLabel 时不渲染退出表单，也没有写死的 Sign out / 退出登录", () => {
    const html = renderShell();
    // 先确认外壳渲染出来了（权限标签在），否定断言才不会空过。
    expect(html).toContain(">Finance</span>");

    expect(formTags(html)).toEqual([]);
    expect(html).not.toContain('action="/logout"');
    expect(buttonTagsByName(html, "Sign out")).toEqual([]);
    expect(buttonTagsByName(html, "退出登录")).toEqual([]);
  });

  it("带退出按钮时名字可截断、按钮不收缩：长名字不会把退出按钮挤出屏幕", () => {
    const html = renderShell(undefined, { signOutLabel: "Sign out" });

    const nameAt = html.indexOf(">Ana O.</span>");
    expect(nameAt).toBeGreaterThan(-1);
    // 名字 span：类名里同时有 truncate 与 min-w-0，宽度不够时省略号截断。
    expect(
      classesOfNearestOpenTag(html, "span", nameAt),
    ).toEqual(expect.arrayContaining(["truncate", "min-w-0"]));
    // 名字所在的右侧一组自己也要能收缩（min-w-0）：否则这一组作为顶栏的
    // flex 项，最小宽度是内容宽度，名字上的 truncate 不生效。
    const nameOpen = html.lastIndexOf("<span ", nameAt);
    expect(
      classesOfNearestOpenTag(html, "div", nameOpen),
    ).toEqual(expect.arrayContaining(["min-w-0"]));
    // 退出表单：flex-none，不随名字一起被压缩。
    const forms = formTags(html);
    expect(forms).toHaveLength(1);
    expect(forms[0]).toContain('action="/logout"');
    expect(forms[0].match(/\bclass="([^"]*)"/)?.[1].split(/\s+/)).toEqual(
      expect.arrayContaining(["flex-none"]),
    );
  });
});
