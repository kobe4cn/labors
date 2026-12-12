// Requester 外壳渲染测试（#797 验收标准 1、#799 验收标准 1）：没有页面的
// 导航入口先隐藏——PC 顶栏不再出现收藏的工人 / 账单，手机底栏不再出现
// 收藏 / 我的；有页面的入口（我的工单、发布）都是链接、没有禁用项；
// 当前项（aria-current="page"）随页面切换：发布页高亮发布项（#799），
// 其余 Requester 页面高亮「我的工单」。写法照 app/routes/worker.render.test.tsx
//（createRoutesStub + hydrationData），布局挂进 stub、子路由留空壳。
import { renderToStaticMarkup } from "react-dom/server";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";

import RequesterLayout from "./requester";
import type { Lang } from "../i18n";

function renderLayout(lang: Lang, initialEntry: string): string {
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
      ],
    },
  ]);
  return renderToStaticMarkup(
    <Stub
      initialEntries={[initialEntry]}
      hydrationData={{
        loaderData: { "routes/requester": { lang } },
      }}
    />,
  );
}

/** 当前导航项：<a> 标签里同时出现 href 与 aria-current="page"。
 *  带 g 标志以便用 match 数出现次数（发布页 PC 与手机底栏各高亮一次）。 */
const currentLink = (href: string) =>
  new RegExp(`<a[^>]*href="${href}"[^>]*aria-current="page"[^>]*>`, "g");

describe("/requester 外壳渲染：导航只留有页面的入口（#797）", () => {
  it("en：顶栏与底栏没有 Saved workers / Saved / Billing / Me，我的工单仍是链接", () => {
    const html = renderLayout("en", "/requester/jobs");

    // PC 顶栏与手机底栏的两套入口（文案见 app/i18n/en/common.ts 的
    // common.nav.requester.* / common.nav.requesterMobile.*）都没有页面，隐藏。
    expect(html).not.toContain("Saved workers");
    expect(html).not.toContain("Saved");
    expect(html).not.toContain("Billing");
    // 手机底栏的 Me 需要用整段 <span> 判别：账户菜单等属性里不含它，
    // 且「我的工单」文案不与之冲突（en 无冲突，zh 见下）。
    expect(html).not.toContain("<span>Me</span>");
    // 已实现的入口仍在：PC 与手机两套导航都链接到 /requester/jobs，
    // 发布项（#799 起有发布页）也都链接到 /requester/jobs/new，没有禁用项。
    expect(html).toContain('href="/requester/jobs"');
    expect(html).not.toMatch(/<span[^>]*aria-disabled="true"/);
  });

  it("zh-CN：顶栏与底栏没有收藏的工人 / 收藏 / 账单 / 我的（手机），我的工单仍是链接", () => {
    const html = renderLayout("zh-CN", "/requester/jobs");

    expect(html).not.toContain("收藏的工人");
    expect(html).not.toContain("收藏");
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
});
