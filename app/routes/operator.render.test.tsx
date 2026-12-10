// Operator 外壳渲染测试（#179）：财务专属入口「Payouts & reconciliation」
// 只对 finance Operator 显示；权限标签按 isFinance 显示 Finance / General。
// 写法照 app/routes/requester.jobs.render.test.tsx（createRoutesStub +
// hydrationData），布局挂进 stub、子路由留空壳。
import { renderToStaticMarkup } from "react-dom/server";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";

import OperatorLayout from "./operator";
import type { Lang } from "../i18n";

type LayoutData = { lang: Lang; userId: string; isFinance: boolean };

function renderLayout(data: LayoutData): string {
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
      ],
    },
  ]);
  return renderToStaticMarkup(
    <Stub
      initialEntries={["/operator/categories"]}
      hydrationData={{
        loaderData: { "routes/operator": data },
      }}
    />,
  );
}

describe("/operator 外壳渲染（en）", () => {
  it("general：导航不含「Payouts & reconciliation」，权限显示 General", () => {
    const html = renderLayout({
      lang: "en",
      userId: "operator-2",
      isFinance: false,
    });

    expect(html).not.toContain("Payouts &amp; reconciliation");
    expect(html).toContain("General");
    // 外壳显示预置账号的显示名（operator.user.operator-2）。
    expect(html).toContain("Operator 2");
    // 配置入口指向 Category 列表页。
    expect(html).toContain('href="/operator/categories"');
    expect(html).toContain("Settings");
  });

  it("finance：导航含「Payouts & reconciliation」（无 to，禁用项），权限显示 Finance", () => {
    const html = renderLayout({
      lang: "en",
      userId: "operator-1",
      isFinance: true,
    });

    // 文字里的 & 在静态 markup 里转义成 &amp;。
    expect(html).toContain("Payouts &amp; reconciliation");
    // Payouts 页还没有：渲染成 aria-disabled 的 span，不是链接。
    expect(html).toMatch(
      /<span[^>]*aria-disabled="true"[^>]*>.*?Payouts/s,
    );
    expect(html).toContain("Finance");
    expect(html).toContain("Operator 1");
  });
});

describe("/operator 外壳渲染（zh-CN）", () => {
  it("general：中文导航与权限标签，无财务入口", () => {
    const html = renderLayout({
      lang: "zh-CN",
      userId: "operator-2",
      isFinance: false,
    });

    expect(html).not.toContain("打款与对账");
    expect(html).toContain("普通");
    expect(html).toContain("运营 2");
    expect(html).toContain("配置");
  });

  it("finance：中文财务入口与标签", () => {
    const html = renderLayout({
      lang: "zh-CN",
      userId: "operator-1",
      isFinance: true,
    });

    expect(html).toContain("打款与对账");
    expect(html).toContain("财务");
  });
});
