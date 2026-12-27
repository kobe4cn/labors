// 通用分页条测试（#3085）：纯函数 parsePage / pageCount / clampPage 逐值
// 断言返回值；渲染测试用 MemoryRouter 包住后 renderToStaticMarkup（Link
// 需要 Router 上下文，写法同 ./public-footer.test.tsx，项目没有
// @testing-library/react）。否定断言前先断言另一侧链接存在且唯一（#1101）。
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";

import { t, type Lang } from "../i18n";
import { fillTemplate } from "../i18n/template";
import { clampPage, pageCount, parsePage, Pager } from "./pager";

describe("parsePage：URL 页码参数解析", () => {
  it.each([
    { raw: null, expected: 1, note: "null 回到第 1 页" },
    { raw: "abc", expected: 1, note: "非数字回到第 1 页" },
    { raw: "", expected: 1, note: "空串回到第 1 页" },
    { raw: "0", expected: 1, note: "0 回到第 1 页" },
    { raw: "-1", expected: 1, note: "负数回到第 1 页" },
    { raw: "0.5", expected: 1, note: "向下取整后不足 1 页的抬回第 1 页" },
    { raw: "1.5", expected: 1, note: "小数向下取整" },
    { raw: "2.9", expected: 2, note: "小数向下取整（2.9 不是 3）" },
    { raw: "3", expected: 3, note: "合法页码原样保留" },
    { raw: "10000", expected: 10000, note: "上限值保留" },
    { raw: "99999999999", expected: 10000, note: "超大值压到上限 10000" },
    { raw: "5\n", expected: 5, note: "尾随换行（LF）是 Number 认的空白，裁掉后仍解析" },
    { raw: "5\u0000", expected: 1, note: "NUL 控制字符不是数字，回落第 1 页" },
    { raw: "9".repeat(400), expected: 1, note: "超长串超出 double 范围成 Infinity，当垃圾回落第 1 页" },
  ])("parsePage($raw) → $expected：$note", ({ raw, expected }) => {
    expect(parsePage(raw)).toBe(expected);
  });
});

describe("pageCount：总条数 → 页数", () => {
  it("pageCount(0, 50) 为 1：没有数据也至少一页", () => {
    expect(pageCount(0, 50)).toBe(1);
  });

  it("pageCount(120, 50) 为 3：余数向上取整", () => {
    expect(pageCount(120, 50)).toBe(3);
  });

  it("pageCount(100, 50) 为 2：整除不加页", () => {
    expect(pageCount(100, 50)).toBe(2);
  });
});

describe("clampPage：越界页码压回合法区间", () => {
  it("clampPage(9, 120, 50) 压回最后一页 3", () => {
    expect(clampPage(9, 120, 50)).toBe(3);
  });

  it("clampPage(0, 120, 50) 抬回第 1 页", () => {
    expect(clampPage(0, 120, 50)).toBe(1);
  });

  it("clampPage(2, 120, 50) 界内不动", () => {
    expect(clampPage(2, 120, 50)).toBe(2);
  });
});

const LANGS = [{ lang: "en" as Lang }, { lang: "zh-CN" as Lang }];

function renderPager(
  lang: Lang,
  page: number,
  hrefFor: (page: number) => string,
  total = 120,
  pageSize = 50,
): string {
  return renderToStaticMarkup(
    <MemoryRouter>
      <Pager lang={lang} page={page} total={total} pageSize={pageSize} hrefFor={hrefFor} />
    </MemoryRouter>,
  );
}

/** 数出恰为 `>text</a>` 的链接个数（prev/next 文案按 <a> 元素断言）。 */
function linkCount(html: string, text: string): number {
  return html.match(new RegExp(`<a[^>]*>${text}</a>`, "g"))?.length ?? 0;
}

describe("Pager 渲染（en / zh-CN）", () => {
  it.each(LANGS)(
    "$lang：中间页恰有一个 prev 和一个 next 链接，hrefFor 收到 page-1 与 page+1",
    ({ lang }) => {
      const hrefFor = vi.fn((target: number) => `/list?page=${target}`);
      const html = renderPager(lang, 2, hrefFor);

      // 先确认 nav 存在且唯一，后面的链接断言才不会空过（#1101）。
      expect(html.match(/<nav\b/g)?.length).toBe(1);
      expect(html).toContain(`aria-label="${t(lang, "common.pager.label")}"`);
      expect(linkCount(html, t(lang, "common.pager.prev"))).toBe(1);
      expect(linkCount(html, t(lang, "common.pager.next"))).toBe(1);
      expect(hrefFor).toHaveBeenCalledTimes(2);
      expect(hrefFor).toHaveBeenNthCalledWith(1, 1);
      expect(hrefFor).toHaveBeenNthCalledWith(2, 3);
      // summary 按 fillTemplate 算出完整文案后按 <p> 元素断言。
      const summary = fillTemplate(t(lang, "common.pager.summary"), {
        page: "2",
        pages: "3",
        total: "120",
      });
      expect(html).toContain(`>${summary}</p>`);
    },
  );

  it.each(LANGS)("$lang：第一页没有上一页链接，仍有下一页链接", ({ lang }) => {
    const html = renderPager(lang, 1, (target) => `/list?page=${target}`);

    // 否定断言前先确认 next 链接存在且唯一（#1101）。
    expect(linkCount(html, t(lang, "common.pager.next"))).toBe(1);
    expect(linkCount(html, t(lang, "common.pager.prev"))).toBe(0);
  });

  it.each(LANGS)("$lang：最后一页没有下一页链接，仍有上一页链接", ({ lang }) => {
    const html = renderPager(lang, 3, (target) => `/list?page=${target}`);

    expect(linkCount(html, t(lang, "common.pager.prev"))).toBe(1);
    expect(linkCount(html, t(lang, "common.pager.next"))).toBe(0);
  });

  it.each(LANGS)("$lang：只有一页时什么都不渲染，也不调 hrefFor", ({ lang }) => {
    const hrefFor = vi.fn((target: number) => `/list?page=${target}`);

    expect(renderPager(lang, 1, hrefFor, 50, 50)).toBe("");
    expect(hrefFor).not.toHaveBeenCalled();
  });
});
