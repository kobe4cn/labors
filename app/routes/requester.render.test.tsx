// Requester 外壳渲染测试（#797 验收标准 1）：没有页面的导航入口先隐藏——
// PC 顶栏不再出现收藏的工人 / 账单，手机底栏不再出现收藏 / 我的；
// 已实现的入口（我的工单）仍是链接，发布项仍是禁用 span（#682 下一片接
// 发布页后再变成链接）。写法照 app/routes/worker.render.test.tsx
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
    // 已实现的入口仍在：PC 与手机两套导航都链接到 /requester/jobs。
    expect(html).toContain('href="/requester/jobs"');
    // 发布项（PC postJob、手机 post）此时还没有 to，渲染为禁用 span
    //（#682 下一片接发布页），共两个。
    expect(html.match(/<span[^>]*aria-disabled="true"/g)).toHaveLength(2);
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
    expect(html.match(/<span[^>]*aria-disabled="true"/g)).toHaveLength(2);
  });
});
