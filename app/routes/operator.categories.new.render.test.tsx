// Category 新增页渲染测试：actionData 防御（#226 同类问题，#816）。
// 写法照 app/routes/operator.tiers.render.test.tsx（createRoutesStub +
// hydrationData）；组件渲染不碰库。
import { renderToStaticMarkup } from "react-dom/server";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";

import OperatorCategoryNewPage, {
  categoryParamErrorText,
} from "./operator.categories.new";
import { MAX_FEE_RATE_BPS, MAX_FEE_RATE_FIXED_CENTS } from "../core/fee-rates";
import { EMPTY_NEW_CATEGORY_VALUES } from "../operator/new-category-form";
import { t } from "../i18n";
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

// 费率字段超出上限（#3809，FEE-016）：新建页与编辑页的 action 走同一套错误
// 码，比例 / 固定额超上限时报错同样写明上限、复用费率页的文案；格式错误
// （invalid）与上限无关，仍是通用文案。新建页的费率输入框只在财务点「自定义」
// 单选后出现（组件状态），SSR 渲染到不了那两个输入框，所以直接测页面按字段
// 取文案用的 categoryParamErrorText。上限数字取自常量：上限改了、复用的文案
// 没跟着改，这里变红。
describe("/operator/categories/new 参数字段报错文案 categoryParamErrorText（#3809）", () => {
  const FEE_CASES = [
    {
      field: "feePercent",
      limit: `${MAX_FEE_RATE_BPS / 100}%`,
      key: "percentOutOfRange",
    },
    {
      field: "feeFixed",
      limit: `NZ$${MAX_FEE_RATE_FIXED_CENTS / 100}`,
      key: "fixedOutOfRange",
    },
  ] as const;

  it.each(
    (["en", "zh-CN"] as const).flatMap((lang) =>
      FEE_CASES.map((entry) => ({ lang, ...entry })),
    ),
  )(
    "$lang：$field 超出上限（outOfRange）——报错写明上限 $limit",
    ({ lang, field, limit, key }) => {
      const text = categoryParamErrorText(lang, field, "outOfRange");

      expect(text).toBe(t(lang, `operator.feeRates.error.${key}`));
      expect(text).toContain(limit);
    },
  );

  // 其余不变：费率字段格式错误、别的字段超上限，都还是通用文案；没有错误码
  // 时不给文案（字段不标 aria-invalid）。
  it("格式错误（invalid）与其他字段超出上限仍是通用文案，没有错误码时为 undefined", () => {
    for (const lang of ["en", "zh-CN"] as const) {
      for (const { field } of FEE_CASES) {
        expect(categoryParamErrorText(lang, field, "invalid"), field).toBe(
          t(lang, "operator.categoryEdit.error.invalid"),
        );
        expect(categoryParamErrorText(lang, field, undefined), field).toBeUndefined();
      }
      expect(categoryParamErrorText(lang, "callOutFee", "outOfRange")).toBe(
        t(lang, "operator.categoryEdit.error.outOfRange"),
      );
      expect(categoryParamErrorText(lang, "minPhotos", "invalid")).toBe(
        t(lang, "operator.categoryEdit.error.invalid"),
      );
    }
  });
});
