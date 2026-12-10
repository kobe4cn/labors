// EmptyState 渲染测试：标题标签默认 <p>（其他页面不变，#221），错误页传
// titleAs="h1"（可访问性：错误页标题是页面的 h1），两种标签类名一致、视觉不变。
// 注意：本文件在 no-raw-colors 守卫的扫描范围内，不能出现裸 hex / Tailwind 原色类字面量。
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { EmptyState } from "./empty-state";

describe("EmptyState", () => {
  it("默认标题渲染成 <p>，类名 font-semibold 不变", () => {
    const html = renderToStaticMarkup(
      <EmptyState title="no jobs yet" description="nothing here" />,
    );

    expect(html).toMatch(/<p[^>]*>no jobs yet<\/p>/);
    expect(html).not.toContain("<h1");
  });

  it('titleAs="h1"：标题渲染成 <h1>，类名与 <p> 相同（视觉不变）', () => {
    const asP = renderToStaticMarkup(
      <EmptyState title="page not found" description="no such page" />,
    );
    const asH1 = renderToStaticMarkup(
      <EmptyState title="page not found" description="no such page" titleAs="h1" />,
    );

    expect(asH1).toMatch(/<h1[^>]*>page not found<\/h1>/);
    // 两种标签除标签名外序列化结果一致（类名不变）。
    expect(asH1.replace("<h1", "<p").replace("</h1>", "</p>")).toBe(asP);
  });
});
