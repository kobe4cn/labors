// Credential 类型页渲染测试（#493）：400 后表单回填 action 下发的原值、
// 错误文案落在对应字段下；没有 action 数据时表单为空。写法照
// app/routes/operator.categories.render.test.tsx（createRoutesStub +
// hydrationData）；组件渲染不碰库，无需 mock。
import { renderToStaticMarkup } from "react-dom/server";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";

import OperatorCredentialTypesPage from "./operator.credential-types";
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

    expect(html).toContain("Credential 类型");
    expect(html).toContain("名称（简体中文）");
    expect(html).toContain("启用中");
    expect(html).toContain("已停用");
  });
});
