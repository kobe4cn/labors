// Category 新增页渲染测试：actionData 防御（#226 同类问题，#816）。
// 写法照 app/routes/operator.tiers.render.test.tsx（createRoutesStub +
// hydrationData）；组件渲染不碰库。
import { renderToStaticMarkup } from "react-dom/server";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";

import OperatorCategoryNewPage from "./operator.categories.new";
import { EMPTY_NEW_CATEGORY_VALUES } from "../operator/new-category-form";
import type { Lang } from "../i18n";

const LOADER_DATA = {
  lang: "en" as Lang,
  // 费率区块（#2937）：普通运营只读（isFinance false），全局当前费率
  // 下发（DEFAULT_FEE_RATES 500/0）。
  isFinance: false,
  globalServiceFee: { bps: 500, fixed: 0 },
};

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
          "routes/operator.categories.new": { ...LOADER_DATA },
        },
        actionData:
          actionData === undefined
            ? undefined
            : { "routes/operator.categories.new": actionData },
      }}
    />,
  );
}

function renderNewPageAsFinance(actionData?: unknown): string {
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
          "routes/operator.categories.new": {
            ...LOADER_DATA,
            isFinance: true,
          },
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

// Service Fee 区块（#2937，ADR 0033 第 7 条；#3480 起 #3426 三档）：财务
// 单选「跟随全局 / 自定义 / 不收」，新建默认跟随全局，选自定义才显示两个
// 输入框（off 没有输入框也没有全局提示）；普通运营只有只读文案（新建的
// 一律跟随全局），区块里没有输入框。断言按元素取。
describe("/operator/categories/new 渲染：Service Fee 区块（#2937 / #3480）", () => {
  function inputsByName(html: string, name: string): string[] {
    return html.match(new RegExp(`<input[^>]*name="${name}"[^>]*>`, "g")) ?? [];
  }

  /** 含指定文字的段落：先去掉 React SSR 相邻文本节点间的 <!-- --> 分隔注释。 */
  function paragraphContaining(html: string, text: string): string {
    const paragraphs = [
      ...html.replaceAll("<!-- -->", "").matchAll(/<p[^>]*>(.*?)<\/p>/g),
    ]
      .map((match) => match[0]!)
      .filter((p) => p.includes(text));
    expect(paragraphs).toHaveLength(1);
    return paragraphs[0]!;
  }

  // 普通运营：先断言只读区块存在且唯一（含当前全局费率），再断言三个
  // 费率输入都不存在。
  it("普通运营：只读「跟随全局」+ 当前全局费率，没有费率输入框与单选", () => {
    const html = renderNewPage();

    expect(paragraphContaining(html, "Follows global rate:")).toContain(
      "5% + NZ$0.00",
    );
    expect(inputsByName(html, "feeMode")).toHaveLength(0);
    expect(inputsByName(html, "feePercent")).toHaveLength(0);
    expect(inputsByName(html, "feeFixed")).toHaveLength(0);
  });

  // 财务：三个单选在，global 默认选中（新建一律默认跟随全局）、不渲染
  // 输入框、提示当前全局费率；custom / off 未选中（选 custom 才出现输入
  // 框，交互由 e2e 走）。
  it("财务：三个单选（global / custom / off），默认「跟随全局」，无费率输入框，提示当前全局费率", () => {
    const html = renderNewPageAsFinance();

    const radios = inputsByName(html, "feeMode");
    expect(radios).toHaveLength(3);
    const global = radios.find((radio) => radio.includes('value="global"'));
    const custom = radios.find((radio) => radio.includes('value="custom"'));
    const off = radios.find((radio) => radio.includes('value="off"'));
    expect(global).toBeDefined();
    expect(custom).toBeDefined();
    expect(off).toBeDefined();
    expect(global).toContain("checked");
    expect(custom).not.toContain("checked");
    expect(off).not.toContain("checked");

    expect(inputsByName(html, "feePercent")).toHaveLength(0);
    expect(inputsByName(html, "feeFixed")).toHaveLength(0);
    expect(paragraphContaining(html, "Current global rate:")).toContain(
      "5% + NZ$0.00",
    );
  });
});
