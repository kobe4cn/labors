// Requester 外壳渲染测试（#797 验收标准 1、#799 验收标准 1、#837 顶栏通知
// 铃铛、#1051 通知页不高亮、#2318 名单入口恢复）：名单入口（Favorites &
// blocks）已恢复，PC 顶栏与手机底栏各一个链接；其余没有页面的入口（账单、
// 手机「我的」）仍不出现；有页面的入口（我的工单、发布、Organization）都是
// 链接、没有禁用项；当前项（aria-current="page"）随页面切换：
// 发布页高亮发布项（#799），名单页高亮名单入口（#2318），其余 Requester
// 页面高亮「我的工单」；通知页
// 两套导航一项都不高亮（#1051）。#837 起顶栏有通知铃铛：
// 有未读时角标带数、aria-label 带数，没有未读时两者都不带。写法照
// app/routes/worker.render.test.tsx（createRoutesStub + hydrationData），
// 布局挂进 stub、子路由留空壳。
import { renderToStaticMarkup } from "react-dom/server";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";

import type { Lang } from "../i18n";
import { buttonTagsByName, formTags } from "../test/markup";
import RequesterLayout from "./requester";

/** 布局的 loaderData：unreadCount 只在铃铛用例里喂（#837），其余靠 ?? 0 兜底。 */
function renderLayout(
  lang: Lang,
  initialEntry: string,
  layoutData: { lang: Lang; unreadCount?: number } = { lang },
): string {
  const Stub = createRoutesStub([
    {
      id: "routes/requester",
      path: "/requester",
      Component: RequesterLayout,
      children: [
        { id: "routes/requester.jobs", path: "jobs", Component: () => null },
        {
          id: "routes/requester.jobs.new",
          path: "jobs/new",
          Component: () => null,
        },
        {
          id: "routes/requester.jobs.$jobId",
          path: "jobs/:jobId",
          Component: () => null,
        },
        // #2177：「我的 Organization」与付款方式页也在布局下。
        {
          id: "routes/requester.organizations",
          path: "organizations",
          Component: () => null,
        },
        {
          id: "routes/requester.organizations.$orgId.payment-method",
          path: "organizations/:orgId/payment-method",
          Component: () => null,
        },
        // #2318：名单页也在布局下，stub 里要能匹配到 /requester/workers。
        {
          id: "routes/requester.workers",
          path: "workers",
          Component: () => null,
        },
        // 高亮匹配只认名单页本身或其子页面：给一个以 workers- 开头的
        // 相邻路径当反例（stub 不加它的话整个 URL 匹配不到路由）。
        {
          id: "routes/requester.workers-x",
          path: "workers-x",
          Component: () => null,
        },
        // #1051：通知页也在布局下，stub 里要能匹配到 /requester/notifications。
        {
          id: "routes/requester.notifications",
          path: "notifications",
          Component: () => null,
        },
      ],
    },
  ]);
  return renderToStaticMarkup(
    <Stub
      initialEntries={[initialEntry]}
      hydrationData={{
        loaderData: { "routes/requester": layoutData },
      }}
    />,
  );
}

/** 当前导航项：<a> 标签里同时出现 href 与 aria-current="page"。
 *  带 g 标志以便用 match 数出现次数（发布页 PC 与手机底栏各高亮一次）。 */
const currentLink = (href: string) =>
  new RegExp(`<a[^>]*href="${href}"[^>]*aria-current="page"[^>]*>`, "g");

describe("/requester 外壳渲染：名单入口恢复，其余没有页面的入口仍不进导航（#797）", () => {
  it("en：顶栏与底栏各有一个 Favorites & blocks 链接，Billing / Me 仍不出现，我的工单仍是链接", () => {
    const html = renderLayout("en", "/requester/jobs");

    // 名单入口已恢复（#2318）：PC 顶栏与手机底栏各一个指向
    // /requester/workers 的链接（文案见 app/i18n/en/common.ts 的
    // common.nav.requester.favorites / common.nav.requesterMobile.favorites，
    // 静态渲染后 & 转义成 &amp;）。标签按整段 <span> 断言，不整页搜词。
    expect(html.match(/<a[^>]*href="\/requester\/workers"/g)).toHaveLength(2);
    expect(html.match(/<span>Favorites &amp; blocks<\/span>/g)).toHaveLength(2);
    // 没有页面的入口仍不出现：账单（PC 与手机共用 key billing）、手机「我的」。
    // 手机底栏的 Me 需要用整段 <span> 判别：账户菜单等属性里不含它，
    // 且「我的工单」文案不与之冲突（en 无冲突，zh 见下）。
    expect(html).not.toContain("Billing");
    expect(html).not.toContain("<span>Me</span>");
    // 已实现的入口仍在：PC 与手机两套导航都链接到 /requester/jobs，
    // 发布项（#799 起有发布页）也都链接到 /requester/jobs/new，没有禁用项。
    expect(html).toContain('href="/requester/jobs"');
    expect(html).not.toMatch(/<span[^>]*aria-disabled="true"/);
  });

  it("zh-CN：顶栏与底栏各有一个「收藏与拉黑」链接，账单 / 我的（手机）仍不出现，我的工单仍是链接", () => {
    const html = renderLayout("zh-CN", "/requester/jobs");

    expect(html.match(/<a[^>]*href="\/requester\/workers"/g)).toHaveLength(2);
    expect(html.match(/<span>收藏与拉黑<\/span>/g)).toHaveLength(2);
    expect(html).not.toContain("账单");
    // 「我的工单」包含「我的」三个字里的前两个，不能整页 not.toContain；
    // 用标签文字的整段 <span> 判别手机底栏的「我的」项。
    expect(html).not.toContain("<span>我的</span>");
    expect(html).toContain('href="/requester/jobs"');
    expect(html).not.toMatch(/<span[^>]*aria-disabled="true"/);
  });
});

describe("/requester 外壳渲染：导航高亮按当前页面切换（#799）", () => {
  it("/requester/jobs/new：发布项是当前项（PC 顶栏与手机底栏各一次），「我的工单」不高亮", () => {
    const html = renderLayout("en", "/requester/jobs/new");

    // 当前项只有 PC postJob 与手机 postJob 两个（顶栏右侧 PostJobButton
    // 也指向发布页，但它不是导航项、不带 aria-current）。
    expect(html.match(/aria-current="page"/g)).toHaveLength(2);
    expect(html.match(currentLink("/requester/jobs/new"))).toHaveLength(2);
    expect(html).not.toMatch(currentLink("/requester/jobs"));
  });

  it("/requester/jobs：当前项是「我的工单」（PC 与手机各一次），发布项不带 aria-current", () => {
    const html = renderLayout("en", "/requester/jobs");

    expect(html.match(/aria-current="page"/g)).toHaveLength(2);
    expect(html.match(currentLink("/requester/jobs"))).toHaveLength(2);
    expect(html).not.toMatch(currentLink("/requester/jobs/new"));
  });

  it("/requester/jobs/j1（详情页）：同样高亮「我的工单」，发布项不带 aria-current", () => {
    const html = renderLayout("en", "/requester/jobs/j1");

    expect(html.match(/aria-current="page"/g)).toHaveLength(2);
    expect(html.match(currentLink("/requester/jobs"))).toHaveLength(2);
    expect(html).not.toMatch(currentLink("/requester/jobs/new"));
  });

  it("/requester/notifications：PC 顶栏与手机底栏一项都不带 aria-current（#1051）", () => {
    const html = renderLayout("en", "/requester/notifications");

    // 通知页不在两套导航的任何一项里，一项都不高亮。
    expect(html).not.toContain('aria-current="page"');
    expect(html).not.toMatch(currentLink("/requester/jobs"));
    expect(html).not.toMatch(currentLink("/requester/jobs/new"));
  });
});

describe("/requester 外壳渲染：名单页高亮名单入口（#2318）", () => {
  it("/requester/workers：名单入口是当前项（PC 顶栏与手机底栏各一次），「我的工单」不高亮", () => {
    const html = renderLayout("en", "/requester/workers");

    expect(html.match(/aria-current="page"/g)).toHaveLength(2);
    expect(html.match(currentLink("/requester/workers"))).toHaveLength(2);
    expect(html).not.toMatch(currentLink("/requester/jobs"));
    expect(html).not.toMatch(currentLink("/requester/jobs/new"));
  });

  // 匹配按「等于 /requester/workers 或以其斜杠后缀开头」，不能只比前缀：
  // /requester/workers-x 不是名单页，仍高亮「我的工单」。
  it("/requester/workers-x：不高亮名单入口，仍高亮「我的工单」", () => {
    const html = renderLayout("en", "/requester/workers-x");

    expect(html.match(/aria-current="page"/g)).toHaveLength(2);
    expect(html.match(currentLink("/requester/jobs"))).toHaveLength(2);
    expect(html).not.toMatch(currentLink("/requester/workers"));
  });
});

describe("/requester 外壳渲染：顶栏通知铃铛（#837）", () => {
  it("布局数据带 unreadCount: 2 时，顶栏有指向通知页的链接，aria-label 带未读数、角标显示 2", () => {
    const html = renderLayout("en", "/requester/jobs", {
      lang: "en",
      unreadCount: 2,
    });

    expect(html).toContain('href="/requester/notifications"');
    expect(html).toContain('aria-label="Notifications (2 unread)"');
    expect(html).toMatch(/<span[^>]*aria-hidden="true"[^>]*>2<\/span>/);
  });

  it("zh-CN：aria-label 是「通知（2 条未读）」（括号全角）", () => {
    const html = renderLayout("zh-CN", "/requester/jobs", {
      lang: "zh-CN",
      unreadCount: 2,
    });

    expect(html).toContain('aria-label="通知（2 条未读）"');
  });

  it("布局数据没有 unreadCount（只喂 lang）时角标不显示，aria-label 不带数", () => {
    const html = renderLayout("en", "/requester/jobs");

    expect(html).toContain('href="/requester/notifications"');
    // 用 toMatch 锚定收尾引号：label 若错误地带数（"Notifications (0
    // unread)"）这条也会红。
    expect(html).toMatch(/aria-label="Notifications"/);
    // Requester 顶栏的发布按钮就是 bg-primary，不能用整页 not.toContain 判
    // 角标：角标是唯一「aria-hidden 的 span 里直接放数字」的节点。
    expect(html).not.toMatch(/<span[^>]*aria-hidden="true"[^>]*>\d/);
  });
});

describe("/requester 外壳渲染：顶栏退出登录按钮（#1480 拆 3/4，#1526）", () => {
  // 外壳不 import 字典：布局从字典取 common.ui.signOut 传给外壳。
  it.each([
    ["en", "Sign out"],
    ["zh-CN", "退出登录"],
  ] as const)("%s：页头有唯一的「%s」按钮，所在表单原生 POST /logout", (lang, label) => {
    const html = renderLayout(lang, "/requester/jobs");

    const buttons = buttonTagsByName(html, label);
    expect(buttons).toHaveLength(1);
    expect(buttons[0]).toContain('type="submit"');
    // /logout 是没有组件的 resource route：按钮在原生 <form> 里整页提交，
    // 不是 React Router 的 <Form>（走 fetch，不会整页跳转）。
    const forms = formTags(html);
    expect(forms).toHaveLength(1);
    expect(forms[0]).toContain('method="post"');
    expect(forms[0]).toContain('action="/logout"');
    // 位置：在页头里。
    const formAt = html.indexOf('action="/logout"');
    expect(formAt).toBeGreaterThan(html.indexOf("<header"));
    expect(html.indexOf("</header>")).toBeGreaterThan(formAt);
  });
});

/** 指向 href 的 <a> 整段（开标签到 </a>），用来断言链接文字。 */
const linkElements = (html: string, href: string): string[] =>
  html.match(new RegExp(`<a[^>]*href="${href}"[^>]*>.*?</a>`, "g")) ?? [];

describe("/requester 外壳渲染：Organization 导航项（#2177）", () => {
  it.each([
    { lang: "en" as const, label: "Organization" },
    { lang: "zh-CN" as const, label: "Organization" },
  ])(
    "$lang：PC 顶栏与手机底栏各有一个指向 /requester/organizations 的「$label」链接",
    ({ lang, label }) => {
      const html = renderLayout(lang, "/requester/jobs");
      const links = linkElements(html, "/requester/organizations");

      expect(links).toHaveLength(2);
      for (const link of links) {
        expect(link).toContain(`>${label}<`);
      }
      // 不在 Organization 页时不高亮。
      expect(html).not.toMatch(currentLink("/requester/organizations"));
    },
  );

  it("/requester/organizations：Organization 项是当前项（PC 与手机各一次），「我的工单」不高亮", () => {
    const html = renderLayout("en", "/requester/organizations");

    expect(html.match(/aria-current="page"/g)).toHaveLength(2);
    expect(html.match(currentLink("/requester/organizations"))).toHaveLength(2);
    expect(html).not.toMatch(currentLink("/requester/jobs"));
  });

  it("付款方式页 /requester/organizations/:orgId/payment-method 同样高亮 Organization 项", () => {
    const html = renderLayout(
      "en",
      "/requester/organizations/00000000-0000-0000-0000-000000000001/payment-method",
    );

    expect(html.match(/aria-current="page"/g)).toHaveLength(2);
    expect(html.match(currentLink("/requester/organizations"))).toHaveLength(2);
    expect(html).not.toMatch(currentLink("/requester/jobs"));
  });
});
