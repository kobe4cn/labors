// 公开页脚测试（#1734）：en / zh-CN 各渲染一次，页脚（<footer>，即隐含的
// contentinfo 角色）里恰有指向 /privacy 与 /terms 的两个链接，文字来自字典
// ——链接文字随语言变化。Link 需要 Router 上下文，用 MemoryRouter 包住后
// renderToStaticMarkup（项目没有 @testing-library/react，写法同 routes 下的
// 渲染测试）。
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router";
import { describe, expect, it } from "vitest";

import { t, type Lang } from "../i18n";
import { PublicFooter } from "./public-footer";

function renderFooter(lang: Lang): string {
  return renderToStaticMarkup(
    <MemoryRouter>
      <PublicFooter lang={lang} />
    </MemoryRouter>,
  );
}

describe("PublicFooter 渲染（en / zh-CN）", () => {
  it.each([
    { lang: "en" as Lang },
    { lang: "zh-CN" as Lang },
  ])("$lang：页脚恰有一个，内有指向 /privacy 与 /terms 的链接，文字随语言", ({ lang }) => {
    const html = renderFooter(lang);

    // 先确认页脚存在且唯一，后面的链接断言才不会空过（#1101）。
    expect(html.match(/<footer\b/g)?.length).toBe(1);
    const privacy = t(lang, "legal.link.privacy");
    const terms = t(lang, "legal.link.terms");
    expect(html).toMatch(new RegExp(`<a[^>]*href="/privacy"[^>]*>${privacy}</a>`));
    expect(html).toMatch(new RegExp(`<a[^>]*href="/terms"[^>]*>${terms}</a>`));
  });
});
