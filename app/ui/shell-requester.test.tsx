// RequesterShell 渲染测试：PC 顶栏导航与手机底部标签栏的响应式切换（MASTER.md 第 6 节），
// 以及顶栏的退出登录按钮（#1526：传 signOutLabel 才有）。
import { renderToStaticMarkup } from "react-dom/server";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";

import { buttonTagsByName, formTags } from "../test/markup";
import { Briefcase, ClipboardList, Plus, Star, User } from "./icons";
import type { NavItem } from "./nav";
import { RequesterShell } from "./shell-requester";

const NAV: NavItem[] = [
  { key: "myJobs", label: "My jobs", icon: ClipboardList },
  { key: "postJob", label: "Post a job", icon: Plus },
  { key: "favorites", label: "Saved workers", icon: Star },
  { key: "billing", label: "Billing", icon: Briefcase },
];

const MOBILE_NAV: NavItem[] = [
  { key: "myJobs", label: "Jobs", icon: ClipboardList },
  { key: "post", label: "Post", icon: Plus },
  { key: "favorites", label: "Saved", icon: Star },
  { key: "me", label: "Me", icon: User },
];

const SHELL_PROPS = {
  nav: NAV,
  mobileNav: MOBILE_NAV,
  activeKey: "myJobs",
  postJobLabel: "Post a job",
  userMenuLabel: "Account menu",
  navLabel: "Requester main navigation",
  mobileNavLabel: "Requester mobile navigation",
} as const;

function renderShell(
  layout?: "responsive" | "mobile",
  extraProps: Pick<
    React.ComponentProps<typeof RequesterShell>,
    "signOutLabel"
  > = {},
) {
  return renderToStaticMarkup(
    <RequesterShell {...SHELL_PROPS} layout={layout} {...extraProps}>
      <p>Sample content</p>
    </RequesterShell>,
  );
}

/** 顶栏的退出登录按钮（#1526）：文字是 label 的按钮恰好一个、type=submit、
 *  高 44px；它所在的 form 是整段标记里唯一的 form，原生 POST /logout，
 *  位置在用户菜单按钮之后、仍在顶栏里。 */
function expectSignOutButton(html: string, label: string) {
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

  // 位置：顶栏右侧的最后。参照物是用户菜单按钮的 aria-label，先确认它在。
  const menuAt = html.indexOf('aria-label="Account menu"');
  expect(menuAt).toBeGreaterThan(-1);
  const formAt = html.indexOf('action="/logout"');
  expect(formAt).toBeGreaterThan(html.indexOf("</button>", menuAt));
  expect(html.indexOf("</header>")).toBeGreaterThan(formAt);
}

describe("RequesterShell responsive", () => {
  it("顶栏是 md: 以上的 h-16，桌面导航与手机标签栏都输出，用 md: 断点切换显隐", () => {
    const html = renderShell();

    expect(html).toContain("md:h-16");
    expect(html).toContain('aria-label="Requester main navigation"');
    expect(html).toContain('aria-label="Requester mobile navigation"');
    // 桌面导航 md 以下隐藏、手机标签栏 md 及以上隐藏。
    expect(html).toContain("md:flex");
    expect(html).toContain("md:hidden");
  });

  it("桌面与手机导航的文字都来自传入的 nav / mobileNav", () => {
    const html = renderShell();

    expect(html).toContain("My jobs");
    expect(html).toContain("Saved workers");
    expect(html).toContain("Billing");
    expect(html).toContain("Post");
    expect(html).toContain("Saved");
  });

  it("桌面与手机导航各有一个当前项（aria-current）", () => {
    const html = renderShell();

    expect(html.match(/aria-current="page"/g)).toHaveLength(2);
    // 手机标签项满足 ≥44px：只有四个标签项用 min-h-11。
    expect(html.match(/min-h-11/g)).toHaveLength(4);
  });

  it("常驻「发布工单」是 primary 按钮，用户菜单按钮有 aria-label", () => {
    const html = renderShell();

    expect(html).toContain("bg-primary");
    expect(html).toContain('aria-label="Account menu"');
    expect(html).toContain("Post a job");
    // 手机宽度（md 以下）顶栏不显示发布按钮：max-md:hidden 是 variant 类，
    // 能压过 Button 基础 display 类；直接传 hidden 会被 inline-flex 盖住不生效。
    expect(html).toContain("max-md:hidden");
  });

  it("内容区最大宽度 1200px 居中", () => {
    expect(renderShell()).toContain("max-w-[1200px]");
  });

  it("外壳占满剩余视口：外层 h-full flex-col、main 单独滚动、TabBar 在 main 之后贴底（150）", () => {
    const html = renderShell();
    // 外层高度来自根布局的内容包裹层（视口减语言条），不能自己写死 dvh。
    const outer = html.match(/^<div class="([^"]*)"/)?.[1] ?? "";
    expect(outer.split(/\s+/)).toEqual(
      expect.arrayContaining(["flex", "h-full", "flex-col"]),
    );
    const main = html.match(/<main class="([^"]*)"/)?.[1] ?? "";
    // relative（#2507）：main 既是滚动容器也是 legend.sr-only 等绝对定位
    // 元素的定位祖先，缺定位时 sr-only 会把 html 的 scrollHeight 撑过
    // 视口、整页拖出底部空白（同 shell-worker 的滚动容器）。
    expect(main.split(/\s+/)).toEqual(
      expect.arrayContaining([
        "min-h-0",
        "flex-1",
        "overflow-y-auto",
        "relative",
      ]),
    );
    // 底部标签栏排在内容区之后，才会贴在视口最底部。
    expect(html.indexOf('aria-label="Requester mobile navigation"')).toBeGreaterThan(
      html.indexOf("</main>"),
    );
  });

  it("headerActions 渲染在发布按钮与用户菜单之间（#837 通知铃铛的位置）", () => {
    const html = renderToStaticMarkup(
      <RequesterShell {...SHELL_PROPS} headerActions={<p>BELL</p>}>
        <p>Sample content</p>
      </RequesterShell>,
    );

    expect(html).toContain("BELL");
    const bell = html.indexOf("BELL");
    expect(bell).toBeGreaterThan(html.indexOf("Post a job"));
    expect(bell).toBeLessThan(html.indexOf('aria-label="Account menu"'));
  });

  it("postJobTo 有值时顶栏「发布工单」渲染为链接（仍是 primary、手机隐藏）", () => {
    // 链接变体走 react-router 的 Link，需要 router 上下文（createRoutesStub 提供）。
    const Stub = createRoutesStub([
      {
        path: "/",
        Component: () => (
          <RequesterShell {...SHELL_PROPS} postJobTo="/requester/jobs/new">
            <p>Sample content</p>
          </RequesterShell>
        ),
      },
    ]);
    const html = renderToStaticMarkup(<Stub initialEntries={["/"]} />);

    expect(html).toContain('href="/requester/jobs/new"');
    // 链接变体沿用按钮样式：primary、md 以下隐藏由底栏「发布」承担。
    expect(html).toContain("bg-primary");
    expect(html).toContain("max-md:hidden");
  });
});

describe("RequesterShell layout=mobile", () => {
  it("强制手机布局：只输出底部标签栏，没有桌面导航", () => {
    const html = renderShell("mobile");

    expect(html).not.toContain(
      'aria-label="Requester main navigation"',
    );
    expect(html).toContain('aria-label="Requester mobile navigation"');
    expect(html.match(/<nav /g)).toHaveLength(1);
    expect(html.match(/aria-current="page"/g)).toHaveLength(1);
    // 强制手机布局不带 md: 响应式类（预览框宽度触发不了断点）。
    expect(html).not.toContain("md:flex");
    expect(html).not.toContain("md:hidden");
  });

  it("强制手机布局：顶栏不输出「发布工单」按钮（发布行动由底栏「发布」承担）", () => {
    expect(renderShell("mobile")).not.toContain("Post a job");
  });

  it("强制手机布局：传 signOutLabel 时顶栏仍输出退出按钮（手机上没有别的退出入口）", () => {
    expectSignOutButton(renderShell("mobile", { signOutLabel: "Sign out" }), "Sign out");
  });
});

describe("RequesterShell 退出登录按钮（#1480 拆 3/4，#1526）", () => {
  // 外壳不 import 字典：en / zh-CN 的文案由路由布局传入，外壳只负责渲染。
  it.each([
    ["en", "Sign out"],
    ["zh-CN", "退出登录"],
  ])(
    "传 signOutLabel（%s）时用户菜单之后有唯一的退出按钮，原生表单 POST /logout",
    (_lang, label) => {
      expectSignOutButton(renderShell(undefined, { signOutLabel: label }), label);
    },
  );

  it("不传 signOutLabel 时不渲染退出表单，也没有写死的 Sign out / 退出登录", () => {
    const html = renderShell();
    // 先确认外壳渲染出来了（用户菜单按钮在），否定断言才不会空过。
    expect(html).toContain('aria-label="Account menu"');

    expect(formTags(html)).toEqual([]);
    expect(html).not.toContain('action="/logout"');
    expect(buttonTagsByName(html, "Sign out")).toEqual([]);
    expect(buttonTagsByName(html, "退出登录")).toEqual([]);
  });
});
