// Category 编辑页渲染测试：actionData 防御（#226 同类问题，#816）。
// 写法照 app/routes/operator.tiers.render.test.tsx（createRoutesStub +
// hydrationData）；loaderData 手造一份（loader 在 $categoryId.tsx），渲染不碰库。
import { renderToStaticMarkup } from "react-dom/server";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";

import OperatorCategoryEditPage from "./operator.categories.$categoryId";
import type { Lang } from "../i18n";

const LOADER_DATA = {
  lang: "en" as Lang,
  id: "plumbing",
  name: "Plumbing",
  active: true,
  requiredCredential: "",
  credentialTypes: [
    { id: "electrical", name: "Electrical", active: true },
  ],
  values: {
    callOutFee: "80.00",
    minPhotos: "2",
    priceGuideMin: "100.00",
    priceGuideMax: "500.00",
    warrantyDays: "7",
    feePercent: "5",
    feeFixed: "0.00",
    evidenceType: "pickup-delivery",
  },
};

function renderEditPage(actionData?: unknown): string {
  const Stub = createRoutesStub([
    {
      id: "routes/operator.categories.$categoryId",
      path: "/operator/categories/:categoryId",
      Component: OperatorCategoryEditPage,
    },
  ]);
  return renderToStaticMarkup(
    <Stub
      initialEntries={["/operator/categories/plumbing"]}
      hydrationData={{
        loaderData: {
          "routes/operator.categories.$categoryId": LOADER_DATA,
        },
        actionData:
          actionData === undefined
            ? undefined
            : { "routes/operator.categories.$categoryId": actionData },
      }}
    />,
  );
}

describe("/operator/categories/:categoryId 渲染：actionData 防御（#226）", () => {
  // action 曾 return 裸 403 Response，空 body 被解析成 "" 交给组件。
  // 当前 `?.` 写法对 "" 不崩，这里是回归保护：组件改成 actionData?.values[...]
  // 一类写法时，非对象 actionData 会在这里变红。
  it.each([
    { label: "空字符串", actionData: "" },
    { label: "null", actionData: null },
  ])("actionData 为非对象（$label）：渲染不抛错，回填当前参数", ({ actionData }) => {
    const html = renderEditPage(actionData);

    // 非对象 actionData 当作没有：回填 loader 的当前 Category 值。
    expect(html).toMatch(/name="callOutFee"[^>]*value="80\.00"|value="80\.00"[^>]*name="callOutFee"/);
    expect(html).toMatch(/name="warrantyDays"[^>]*value="7"|value="7"[^>]*name="warrantyDays"/);
  });

  it("400 时回填用户输入并显示字段错误", () => {
    const html = renderEditPage({
      errors: { callOutFee: "outOfRange" },
      values: { ...LOADER_DATA.values, callOutFee: "99999999" },
    });

    expect(html).toMatch(/name="callOutFee"[^>]*value="99999999"|value="99999999"[^>]*name="callOutFee"/);
    expect(html).toContain("This value is outside the allowed range.");
  });
});
