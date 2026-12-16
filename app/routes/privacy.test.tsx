// 公开法务页测试（#1717）：/privacy 与 /terms 未登录可访问（没有 loader，
// 不会重定向），正文按根路由语言来自 app/legal 的文案文件，draft 时顶部
// 有「待律师定稿」标记。渲染写法同 home.test.tsx：createRoutesStub +
// renderToStaticMarkup，语言经根路由的 hydrationData 注入。
import { renderToStaticMarkup } from "react-dom/server";
import { createRoutesStub, Outlet } from "react-router";
import { describe, expect, it } from "vitest";
import type { Route as PrivacyRoute } from "./+types/privacy";
import type { Route as TermsRoute } from "./+types/terms";

import { legalDoc, type LegalDoc } from "../legal";
import { t, type Lang } from "../i18n";
import { LegalPage } from "../ui/legal-page";
import Privacy, { meta as privacyMeta } from "./privacy";
import Terms, { meta as termsMeta } from "./terms";

async function renderPage(lang: Lang, path: "privacy" | "terms") {
  const Stub = createRoutesStub([
    {
      id: "root",
      path: "/",
      Component: Outlet,
      children: [
        { path: "privacy", Component: Privacy },
        { path: "terms", Component: Terms },
      ],
    },
  ]);
  return renderToStaticMarkup(
    <Stub
      initialEntries={[`/${path}`]}
      hydrationData={{ loaderData: { root: { lang, homePath: "/" } } }}
    />,
  );
}

// meta 的参数类型按路由品牌化，两个路由各自用自己的生成类型喂 matches
// （写法同 home.test.tsx 的 metaWithRootLang）。
const PAGES = [
  {
    path: "privacy" as const,
    meta: (args: { matches: unknown }) => privacyMeta(args as unknown as PrivacyRoute.MetaArgs),
  },
  {
    path: "terms" as const,
    meta: (args: { matches: unknown }) => termsMeta(args as unknown as TermsRoute.MetaArgs),
  },
];

describe("法务页 meta", () => {
  it.each(PAGES)("$path：标题与描述来自根路由语言的字典", ({ path, meta }) => {
    const rootMatch = [{ id: "root", loaderData: { lang: "zh-CN" as Lang } }];
    const metas = meta({ matches: rootMatch });

    expect(metas).toContainEqual({ title: t("zh-CN", `legal.${path}.metaTitle`) });
    expect(metas).toContainEqual({
      name: "description",
      content: t("zh-CN", `legal.${path}.metaDescription`),
    });
  });
});

describe("法务页渲染（en / zh-CN）", () => {
  it.each([...PAGES.flatMap((page) => [
    { page, lang: "en" as Lang },
    { page, lang: "zh-CN" as Lang },
  ])])("$page.path $lang：标题、小节与 draft 标记来自文案文件", async ({ page, lang }) => {
    const html = await renderPage(lang, page.path);
    const doc = legalDoc(page.path, lang);

    // <h1> 标题与更新日期来自文案文件的当前语言版本。
    expect(html).toMatch(new RegExp(`<h1[^>]*>${doc.title}</h1>`));
    expect(html).toContain(t(lang, "legal.updated"));

    // 小节 <h2> 数量与文案文件一致（每个小节一个 h2）。
    const h2Count = html.match(/<h2\b/g)?.length ?? 0;
    expect(h2Count).toBe(doc.sections.length);

    // draft 标记存在且唯一（按元素断言，#1101）：role="alert" 横幅一处，
    // 标题在横幅的 <p class="font-semibold"> 标题元素里；正文段落里可能
    // 碰巧出现同样的字样，所以不按整页文字计数。
    expect(html.match(/role="alert"/g)?.length).toBe(1);
    expect(html).toMatch(
      new RegExp(`<p class="font-semibold">${t(lang, "legal.draftBanner.title")}</p>`),
    );
    expect(html).toContain(t(lang, "legal.draftBanner.body"));
  });

  it("英文小节正文含隐私四项（手机号、定位、照片、银行账号）", async () => {
    const html = await renderPage("en", "privacy");
    for (const heading of ["Mobile number", "Location", "Photos", "Bank account"]) {
      expect(html).toContain(heading);
    }
  });

  it("中文小节正文含隐私四项（手机号、定位、照片、银行账号）", async () => {
    const html = await renderPage("zh-CN", "privacy");
    for (const heading of ["手机号", "定位", "照片", "银行账号"]) {
      expect(html).toContain(heading);
    }
  });
});

describe("法务页页脚（#1734）", () => {
  it.each([...PAGES.flatMap((page) => [
    { page, lang: "en" as Lang },
    { page, lang: "zh-CN" as Lang },
  ])])("$page.path $lang：页脚在 <main> 之外且恰有一个，链接指向 /privacy、/terms", async ({ page, lang }) => {
    const html = await renderPage(lang, page.path);

    // 先确认页脚存在且唯一，位置断言（在 </main> 之后）才有意义（#1101）。
    expect(html.match(/<footer\b/g)?.length).toBe(1);
    expect(html.indexOf("</main>")).toBeLessThan(html.indexOf("<footer"));
    expect(html).toMatch(
      new RegExp(`<a[^>]*href="/privacy"[^>]*>${t(lang, "legal.link.privacy")}</a>`),
    );
    expect(html).toMatch(
      new RegExp(`<a[^>]*href="/terms"[^>]*>${t(lang, "legal.link.terms")}</a>`),
    );
  });
});

describe("LegalPage 组件：status 为 final 时没有 draft 标记", () => {
  // 去掉检查就变红的哨兵：把渲染条件删掉（恒显示标记）或改反（final 显示），
  // 这条会变红——律师定稿后页面不能再挂着「待律师定稿」。
  const finalDoc: LegalDoc = {
    status: "final",
    title: "Final doc",
    updated: "2026-12-16",
    sections: [{ heading: "Only section", paragraphs: ["One paragraph."] }],
  };

  it("final 文档不渲染 role=alert 横幅，小节照常渲染", () => {
    const html = renderToStaticMarkup(
      <LegalPage doc={finalDoc} updatedLine="Last updated: 2026-12-16" draftTitle="x" draftBody="y" />,
    );
    expect(html).not.toContain('role="alert"');
    expect(html).toContain("Final doc");
    expect(html.match(/<h2\b/g)?.length).toBe(1);
  });
});
