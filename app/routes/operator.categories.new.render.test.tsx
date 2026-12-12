// Category 新增页渲染测试：actionData 防御（#226 同类问题，#816）。
// 写法照 app/routes/operator.tiers.render.test.tsx（createRoutesStub +
// hydrationData）；组件渲染不碰库。
import { renderToStaticMarkup } from "react-dom/server";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";

import OperatorCategoryNewPage from "./operator.categories.new";
import { EMPTY_NEW_CATEGORY_VALUES } from "../operator/new-category-form";
import type { Lang } from "../i18n";

function renderNewPage(actionData?: unknown): string {
  const Stub = createRoutesStub([
    {
      id: "routes/operator.categories.new",
      path: "/operator/categories/new",
      Component: OperatorCategoryNewPage,
    },
  ]);
  return renderToStaticMarkup(
    <Stub
      initialEntries={["/operator/categories/new"]}
      hydrationData={{
        loaderData: {
          "routes/operator.categories.new": { lang: "en" as Lang },
        },
        actionData:
          actionData === undefined
            ? undefined
            : { "routes/operator.categories.new": actionData },
      }}
    />,
  );
}

describe("/operator/categories/new 渲染：actionData 防御（#226）", () => {
  // action 曾 return 裸 403 Response，空 body 被解析成 "" 交给组件。
  // 当前 `?.` 写法对 "" 不崩，这里是回归保护：组件改成 actionData?.values[...]
  // 一类写法时，非对象 actionData 会在这里变红。
  it.each([
    { label: "空字符串", actionData: "" },
    { label: "null", actionData: null },
  ])("actionData 为非对象（$label）：渲染不抛错，回填默认值", ({ actionData }) => {
    const html = renderNewPage(actionData);

    // 非对象 actionData 当作没有：回填 EMPTY_NEW_CATEGORY_VALUES（空表单）。
    expect(html).toMatch(/name="callOutFee"[^>]*value=""|value=""[^>]*name="callOutFee"/);
    expect(html).toMatch(/name="id"[^>]*value=""|value=""[^>]*name="id"/);
  });

  it("400 时回填用户输入并显示字段错误", () => {
    const html = renderNewPage({
      errors: { callOutFee: "outOfRange" },
      values: { ...EMPTY_NEW_CATEGORY_VALUES, callOutFee: "99999999" },
    });

    expect(html).toMatch(/name="callOutFee"[^>]*value="99999999"|value="99999999"[^>]*name="callOutFee"/);
    expect(html).toContain("This value is outside the allowed range.");
  });
});
