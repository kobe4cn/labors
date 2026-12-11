// 首页测试（#572）：模板 Welcome 换成简单首页，meta 与正文文案都按根路由
// 的语言走字典。按 #584 的决定只覆盖 en / zh-CN（zh-TW 将整体删除，不新增
// 专门用例）；zh-TW 字典仍补键，缺键会在编译期由严格类型报错。
import { renderToStaticMarkup } from "react-dom/server";
import { createRoutesStub, Outlet } from "react-router";
import { describe, expect, it } from "vitest";
import type { Route } from "./+types/home";

import Home, { meta } from "./home";
import { t, type Lang } from "../i18n";

// home 没有自己的 loader，meta 从 matches 里找根路由的语言；测试只喂它
// 会读的字段，其余（location、params 等）不影响行为，按仓库测试惯例
// （app/routes/dev.ui.test.ts 的 as Route.MetaArgs）断言一次。
function metaWithRootLang(lang: Lang | undefined) {
  const rootMatch =
    lang === undefined
      ? []
      : [{ id: "root", loaderData: { lang, homePath: "/" } }];
  return meta({ matches: rootMatch } as unknown as Route.MetaArgs);
}

describe("home meta", () => {
  it("标题与描述来自根路由语言的字典", () => {
    const metas = metaWithRootLang("zh-CN");

    expect(metas).toContainEqual({ title: t("zh-CN", "common.home.metaTitle") });
    expect(metas).toContainEqual({
      name: "description",
      content: t("zh-CN", "common.home.description"),
    });
  });

  it("根路由没有数据（出错页）时回退英文", () => {
    const metas = metaWithRootLang(undefined);

    expect(metas).toContainEqual({ title: t("en", "common.home.metaTitle") });
    expect(metas).toContainEqual({
      name: "description",
      content: t("en", "common.home.description"),
    });
  });
});

describe("home 渲染", () => {
  // 首页组件用 useRouteLoaderData("root") 拿语言：stub 里包一层 id 为
  // "root" 的父路由（写法同 app/routes/not-found.test.tsx，父组件渲染
  // Outlet 让首页出现），语言经 hydrationData 注入，与真实 SSR 的数据一致。
  async function renderHome(lang: Lang) {
    const Stub = createRoutesStub([
      {
        id: "root",
        path: "/",
        Component: Outlet,
        children: [{ index: true, Component: Home }],
      },
    ]);
    return renderToStaticMarkup(
      <Stub
        initialEntries={["/"]}
        hydrationData={{ loaderData: { root: { lang, homePath: "/" } } }}
      />,
    );
  }

  it("英文：标题、介绍与登录链接来自字典，没有模板遗留", async () => {
    const html = await renderHome("en");

    expect(html).toMatch(
      new RegExp(`<h1[^>]*>${t("en", "common.home.title")}</h1>`),
    );
    expect(html).toContain(t("en", "common.home.description"));
    // href 与文案一起断言：链接必须指向 /login 且文字来自字典。
    expect(html).toMatch(
      new RegExp(`<a[^>]*href="/login"[^>]*>${t("en", "common.home.login")}</a>`),
    );
    expect(html).not.toContain("React Router");
    expect(html).not.toContain("What&apos;s next?");
  });

  it("中文：标题、介绍与登录链接来自中文字典", async () => {
    const html = await renderHome("zh-CN");

    expect(html).toMatch(
      new RegExp(`<h1[^>]*>${t("zh-CN", "common.home.title")}</h1>`),
    );
    expect(html).toContain(t("zh-CN", "common.home.description"));
    expect(html).toMatch(
      new RegExp(
        `<a[^>]*href="/login"[^>]*>${t("zh-CN", "common.home.login")}</a>`,
      ),
    );
    expect(html).not.toContain("React Router");
  });
});
