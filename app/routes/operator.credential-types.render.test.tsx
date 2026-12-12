// Credential 类型页渲染测试（#493）：400 后表单回填 action 下发的原值、
// 错误文案落在对应字段下；没有 action 数据时表单为空。写法照
// app/routes/operator.categories.render.test.tsx（createRoutesStub +
// hydrationData）；组件渲染不碰库，无需 mock。
import { renderToStaticMarkup } from "react-dom/server";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";

import OperatorCredentialTypesPage, {
  formResultOf,
} from "./operator.credential-types";
import type { Lang } from "../i18n";

// 与 loader 下发的行结构一致（展示串已拼好）。
const ROWS = [
  {
    id: "electrician",
    nameEn: "Licensed Electrician",
    nameZhCn: "持牌电工",
    status: "Active",
    active: true,
  },
  {
    id: "first-aid-1",
    nameEn: "First Aid",
    nameZhCn: "急救证书",
    status: "Inactive",
    active: false,
  },
];

function renderPage(
  lang: Lang = "en",
  actionData?: unknown,
  rows: typeof ROWS = ROWS,
): string {
  const Stub = createRoutesStub([
    {
      id: "routes/operator.credential-types",
      path: "/operator/credential-types",
      Component: OperatorCredentialTypesPage,
    },
  ]);
  return renderToStaticMarkup(
    <Stub
      initialEntries={["/operator/credential-types"]}
      hydrationData={{
        loaderData: { "routes/operator.credential-types": { lang, rows } },
        actionData:
          actionData === undefined
            ? undefined
            : { "routes/operator.credential-types": actionData },
      }}
    />,
  );
}

describe("/operator/credential-types 渲染：新增表单（#493）", () => {
  it("400 后回填原值，id 重复的错误文案显示在 Key (id) 下", () => {
    const html = renderPage("en", {
      errors: { id: "duplicate" },
      values: { id: "first-aid-1", nameEn: "First Aid", nameZh: "急救证书" },
    });

    expect(html).toContain('value="first-aid-1"');
    expect(html).toContain('value="First Aid"');
    expect(html).toContain('value="急救证书"');
    expect(html).toContain("This id already exists.");
  });

  it("名称校验失败的错误文案显示在名称输入框下", () => {
    const html = renderPage("en", {
      errors: { "name.zh-CN": "nameRequired" },
      values: { id: "first-aid-1", nameEn: "First Aid", nameZh: "" },
    });

    expect(html).toContain("Fill in the name in both languages.");
    expect(html).toContain('value="first-aid-1"');
    expect(html).toContain('value=""');
  });

  it("没有 action 数据时表单为空、不显示错误文案", () => {
    const html = renderPage("en");

    expect(html).toContain('value=""');
    expect(html).not.toContain("This id already exists.");
    expect(html).not.toContain("Fill in the name in both languages.");
  });

  it("中文界面显示中文列头与状态（状态串由 loader 按语言拼好）", () => {
    // loader 会把 status 本地化后再下发，这里直接给中文状态串。
    const zhRows = ROWS.map((row) => ({
      ...row,
      status: row.active ? "启用中" : "已停用",
    }));
    const html = renderPage("zh-CN", undefined, zhRows);

    expect(html).toContain("资质类型");
    expect(html).toContain("名称（简体中文）");
    expect(html).toContain("启用中");
    expect(html).toContain("已停用");
  });
});

describe("/operator/credential-types 渲染：actionData 防御（#226）", () => {
  // action 曾 return 裸 403 Response，空 body 被解析成 "" 交给组件（#817
  // 已改成 throw，这里是组件层的回归防线）。组件把 actionData 收成只认
  // 对象的 formResult："" / null 一律按没有 action 数据渲染（表单默认值
  // 为空、不显示错误文案，输出与没有 actionData 时逐字节一致）。
  // 去掉对象判断，静态渲染的输出也一样（"".values 是 undefined），这组
  // 用例不会变红；"" 让 formKey 变化、表单重挂只在两次渲染之间出现，要
  // 客户端渲染环境才测得到（仓库没有 jsdom 一类依赖）。所以收窄抽成了
  // 纯函数 formResultOf，由下一个 describe 直接锁住判断本身。
  it.each([
    { label: "空字符串", actionData: "" },
    { label: "null", actionData: null },
  ])(
    "actionData 为非对象（$label）：渲染不抛错，页面内容和没有 actionData 时一致",
    ({ actionData }) => {
      const html = renderPage("en", actionData);

      expect(html).toBe(renderPage("en"));
      expect(html).toContain('value=""');
      expect(html).not.toContain("This id already exists.");
      expect(html).not.toContain("Fill in the name in both languages.");
      expect(html).not.toContain("Enter a valid name.");
    },
  );
});

describe("formResultOf：actionData 只认对象（#817）", () => {
  it.each([
    { label: "空字符串", actionData: "" as unknown },
    { label: "null", actionData: null as unknown },
    { label: "undefined", actionData: undefined as unknown },
  ])("$label 按没有 action 数据处理：返回 undefined", ({ actionData }) => {
    expect(formResultOf(actionData)).toBeUndefined();
  });

  it("400 回填对象原样返回（同一个引用，key 比较才不会误判）", () => {
    const result = {
      values: { id: "x", nameEn: "X", nameZh: "叉" },
      errors: { id: "duplicate" },
    };

    expect(formResultOf(result)).toBe(result);
  });
});
