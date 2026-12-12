// Operator 外壳渲染测试（#179、#375 导航入口）：财务专属入口
// 「Payouts & reconciliation」只对 finance Operator 显示并链接到
// /operator/payouts；权限标签按 isFinance 显示 Finance / General。
// 写法照 app/routes/requester.jobs.render.test.tsx（createRoutesStub +
// hydrationData），布局挂进 stub、子路由留空壳。
import { renderToStaticMarkup } from "react-dom/server";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";

import OperatorLayout from "./operator";
import type { Lang } from "../i18n";

type LayoutData = { lang: Lang; userId: string; isFinance: boolean };

function renderLayout(data: LayoutData, initialEntry: string): string {
  const Stub = createRoutesStub([
    {
      id: "routes/operator",
      path: "/operator",
      Component: OperatorLayout,
      children: [
        {
          id: "routes/operator.categories",
          path: "categories",
          Component: () => null,
        },
        {
          id: "routes/operator.jobs",
          path: "jobs",
          Component: () => null,
        },
        {
          id: "routes/operator.payouts",
          path: "payouts",
          Component: () => null,
        },
        {
          id: "routes/operator.credentials",
          path: "credentials",
          Component: () => null,
        },
        {
          id: "routes/operator.credential-types",
          path: "credential-types",
          Component: () => null,
        },
      ],
    },
  ]);
  return renderToStaticMarkup(
    <Stub
      initialEntries={[initialEntry]}
      hydrationData={{
        loaderData: { "routes/operator": data },
      }}
    />,
  );
}

/** 当前导航项：<a> 标签里同时出现 href 与 aria-current="page"。 */
const currentLink = (href: string) =>
  new RegExp(`<a[^>]*href="${href}"[^>]*aria-current="page"[^>]*>`);

/** 品牌旁的小标签（#573）：外壳里唯一 rounded-sm 的元素，取其文字。 */
const badgeText = (html: string) =>
  html.match(/<span class="rounded-sm[^"]*">([^<]*)<\/span>/)?.[1];

describe("/operator 外壳渲染（en）", () => {
  it("general：导航不含「Payouts & reconciliation」，权限显示 General", () => {
    const html = renderLayout(
      {
        lang: "en",
        userId: "operator-2",
        isFinance: false,
      },
      "/operator/categories",
    );

    expect(html).not.toContain("Payouts &amp; reconciliation");
    expect(html).toContain("General");
    // 外壳显示预置账号的显示名（operator.user.operator-2）。
    expect(html).toContain("Operator 2");
    // 配置入口指向 Category 列表页。
    expect(html).toContain('href="/operator/categories"');
    expect(html).toContain("Settings");
    // 资质审核入口两档 Operator 都显示（#760）。
    expect(html).toContain("Credential review");
    expect(html).toContain('href="/operator/credentials"');
    // Jobs 入口两档 Operator 都显示，链接到 Job 列表页（#840）。
    expect(html).toContain("Jobs");
    expect(html).toContain('href="/operator/jobs"');
    // 品牌旁的小标签走字典（#573）。
    expect(badgeText(html)).toBe("Ops");
  });

  it("finance：导航含「Payouts & reconciliation」链接到 /operator/payouts（#375），权限显示 Finance", () => {
    const html = renderLayout(
      {
        lang: "en",
        userId: "operator-1",
        isFinance: true,
      },
      "/operator/categories",
    );

    // 文字里的 & 在静态 markup 里转义成 &amp;。
    expect(html).toContain("Payouts &amp; reconciliation");
    expect(html).toContain('href="/operator/payouts"');
    // 资质审核入口两档 Operator 都显示（#760）。
    expect(html).toContain("Credential review");
    expect(html).toContain('href="/operator/credentials"');
    // Jobs 入口两档 Operator 都显示（#840）。
    expect(html).toContain("Jobs");
    expect(html).toContain('href="/operator/jobs"');
    expect(html).toContain("Finance");
    expect(html).toContain("Operator 1");
  });
});

describe("/operator 外壳渲染：导航高亮（#375）", () => {
  it("/operator/payouts：payouts 项是当前项，config 项不高亮", () => {
    const html = renderLayout(
      { lang: "en", userId: "operator-1", isFinance: true },
      "/operator/payouts",
    );

    expect(html).toMatch(currentLink("/operator/payouts"));
    expect(html).not.toMatch(currentLink("/operator/categories"));
  });

  it("/operator/categories：config 项是当前项，payouts 项不高亮", () => {
    const html = renderLayout(
      { lang: "en", userId: "operator-1", isFinance: true },
      "/operator/categories",
    );

    expect(html).toMatch(currentLink("/operator/categories"));
    expect(html).not.toMatch(currentLink("/operator/payouts"));
    expect(html).not.toMatch(currentLink("/operator/credentials"));
  });

  it("/operator/jobs：jobs 项是当前项，其余项不高亮（#840，general）", () => {
    const html = renderLayout(
      { lang: "en", userId: "operator-2", isFinance: false },
      "/operator/jobs",
    );

    expect(html).toMatch(currentLink("/operator/jobs"));
    expect(html).not.toMatch(currentLink("/operator/categories"));
    expect(html).not.toMatch(currentLink("/operator/credentials"));
  });

  it("/operator/jobs：jobs 项是当前项，其余项不高亮（#840，finance）", () => {
    const html = renderLayout(
      { lang: "en", userId: "operator-1", isFinance: true },
      "/operator/jobs",
    );

    expect(html).toMatch(currentLink("/operator/jobs"));
    expect(html).not.toMatch(currentLink("/operator/categories"));
    expect(html).not.toMatch(currentLink("/operator/credentials"));
    expect(html).not.toMatch(currentLink("/operator/payouts"));
  });

  it("导航顺序：Jobs 排第一，general 为 jobs → credentials → categories，finance 在 credentials 后多 payouts（#946 验收补测）", () => {
    const order = (html: string, hrefs: string[]) =>
      hrefs
        .filter((h) => html.includes(`href="${h}"`))
        .sort(
          (a, b) => html.indexOf(`href="${a}"`) - html.indexOf(`href="${b}"`),
        );
    const all = [
      "/operator/jobs",
      "/operator/credentials",
      "/operator/payouts",
      "/operator/categories",
    ];

    const general = renderLayout(
      { lang: "en", userId: "operator-2", isFinance: false },
      "/operator/jobs",
    );
    expect(order(general, all)).toEqual([
      "/operator/jobs",
      "/operator/credentials",
      "/operator/categories",
    ]);

    const finance = renderLayout(
      { lang: "en", userId: "operator-1", isFinance: true },
      "/operator/jobs",
    );
    expect(order(finance, all)).toEqual(all);
  });

  it("/operator/credentials：credentials 项是当前项，config 项不高亮（#760）", () => {
    const html = renderLayout(
      { lang: "en", userId: "operator-2", isFinance: false },
      "/operator/credentials",
    );

    expect(html).toMatch(currentLink("/operator/credentials"));
    expect(html).not.toMatch(currentLink("/operator/categories"));
  });

  it("/operator/credential-types：credentials 项是当前项，config 项不高亮（#760）", () => {
    const html = renderLayout(
      { lang: "en", userId: "operator-1", isFinance: true },
      "/operator/credential-types",
    );

    expect(html).toMatch(currentLink("/operator/credentials"));
    expect(html).not.toMatch(currentLink("/operator/categories"));
    expect(html).not.toMatch(currentLink("/operator/payouts"));
  });
});

describe("/operator 外壳渲染（zh-CN）", () => {
  it("general：中文导航与权限标签，无财务入口", () => {
    const html = renderLayout(
      {
        lang: "zh-CN",
        userId: "operator-2",
        isFinance: false,
      },
      "/operator/categories",
    );

    expect(html).not.toContain("打款与对账");
    expect(html).toContain("普通");
    expect(html).toContain("运营 2");
    expect(html).toContain("配置");
    // Jobs 入口两档 Operator 都显示（#840）。
    expect(html).toContain("工单");
    expect(html).toContain('href="/operator/jobs"');
    // 品牌旁的小标签走字典（#573）：中文文案，不再出现写死的 Ops。
    expect(badgeText(html)).toBe("运营");
    expect(html).not.toContain("Ops");
  });

  it("finance：中文财务入口与标签，链接到打款页", () => {
    const html = renderLayout(
      {
        lang: "zh-CN",
        userId: "operator-1",
        isFinance: true,
      },
      "/operator/categories",
    );

    expect(html).toContain("打款与对账");
    expect(html).toContain('href="/operator/payouts"');
    // Jobs 入口两档 Operator 都显示（#840）。
    expect(html).toContain("工单");
    expect(html).toContain('href="/operator/jobs"');
    expect(html).toContain("财务");
  });
});
