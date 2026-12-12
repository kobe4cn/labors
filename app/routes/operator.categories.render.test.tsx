// Category 列表页渲染测试（#180）：每行带「编辑」链接，href 指向
// /operator/categories/<id>。写法照 app/routes/requester.jobs.render.test.tsx
//（createRoutesStub + hydrationData）；repository.server 顶层不建连接池，
// 组件渲染不碰库，无需 mock。
import { renderToStaticMarkup } from "react-dom/server";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";

import OperatorCategoriesPage from "./operator.categories";
import type { Lang } from "../i18n";

// 与 operator.categories.tsx loader 下发的行结构一致（展示串已拼好）。
const ROWS = [
  {
    id: "plumbing",
    sortOrder: 13,
    name: "Plumbing",
    callOutFee: "NZ$80.00",
    minPhotos: 2,
    warrantyDays: 90,
    serviceFee: "5% + NZ$0.30",
    evidenceType: "Before / after photos",
    priceGuide: "—",
    status: "Active",
  },
  {
    id: "delivery",
    sortOrder: 1,
    name: "Delivery",
    callOutFee: "NZ$40.00",
    minPhotos: 2,
    warrantyDays: 0,
    serviceFee: "5% + NZ$0.30",
    evidenceType: "Pickup + delivery photos",
    priceGuide: "—",
    status: "Active",
  },
];

function renderCategories(rows: typeof ROWS, lang: Lang = "en"): string {
  const Stub = createRoutesStub([
    {
      id: "routes/operator.categories",
      path: "/operator/categories",
      Component: OperatorCategoriesPage,
    },
  ]);
  return renderToStaticMarkup(
    <Stub
      initialEntries={["/operator/categories"]}
      hydrationData={{
        loaderData: { "routes/operator.categories": { lang, rows } },
      }}
    />,
  );
}

describe("Category 列表页：编辑链接（#180）", () => {
  it("每行有「编辑」链接，href 指向 /operator/categories/<id>", () => {
    const html = renderCategories(ROWS);

    expect(html).toContain('href="/operator/categories/plumbing"');
    expect(html).toContain('href="/operator/categories/delivery"');
    expect(html).toContain(">Edit</a>");
  });

  it("每行的「编辑」链接带 44px 触控高度（#338）", () => {
    const html = renderCategories(ROWS);

    // 只数表格行的编辑链接：页头的「新增」链接也匹配
    // /operator/categories/<xxx>，用 (?!new") 排除（id 不可能等于
    // "new"，是保留字）。
    const links = [
      ...html.matchAll(
        /<a [^>]*href="\/operator\/categories\/(?!new")[^"]*"[^>]*>/g,
      ),
    ].map((match) => match[0]);
    expect(links).toHaveLength(ROWS.length);
    for (const link of links) {
      expect(link).toContain("inline-flex");
      expect(link).toContain("min-h-11");
      expect(link).toContain("items-center");
    }
  });

  it("页头有「新增 Category」链接，指向 /operator/categories/new 且带 44px 触控高度（#365）", () => {
    const html = renderCategories(ROWS);

    const link = html.match(
      /<a [^>]*href="\/operator\/categories\/new"[^>]*>/,
    )?.[0];
    expect(link).toBeDefined();
    expect(link).toContain("inline-flex");
    expect(link).toContain("min-h-11");
    expect(link).toContain("items-center");
    expect(html).toContain(">New category</a>");
  });

  it("页头有「Tier rules」链接，指向 /operator/tiers 且带 44px 触控高度（#485）", () => {
    const html = renderCategories(ROWS);

    const link = html.match(/<a [^>]*href="\/operator\/tiers"[^>]*>/)?.[0];
    expect(link).toBeDefined();
    expect(link).toContain("inline-flex");
    expect(link).toContain("min-h-11");
    expect(link).toContain("items-center");
    expect(html).toContain(">Tier rules</a>");
  });

  it("zh-CN：链接文案随界面语言", () => {
    const html = renderCategories(ROWS, "zh-CN");

    expect(html).toContain(">编辑</a>");
    expect(html).toContain(">Tier 规则</a>");
  });
});
