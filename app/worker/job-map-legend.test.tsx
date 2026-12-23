// 大类图例与弹出卡片大类图标的组件测试（#2725，父票 #2633）：颜色、
// 图标、data-category-group 与标注（category-group.ts）同一套；图例
// en / zh 各 5 项、顺序与归类表一致。job-map-legend.tsx 不引 leaflet，
// node 里 renderToStaticMarkup 就能渲染；写法照 jobs-view-toggle.test
// .tsx + app/test/markup.ts：按元素断言（先定位 <li> / 根元素，再比对
// 属性与文本），不在整段 HTML 里搜字。
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { unescapeEntities } from "../test/markup";
import { t } from "../i18n";
import { CATEGORY_GROUPS, UNKNOWN_COLOR, groupStyle } from "./category-group";
import { CategoryGroupIcon, CategoryGroupLegend } from "./job-map-legend";

/** 全部 <li> 整段标记（li 不嵌套，非贪婪到第一个 </li> 即本元素结尾）。 */
function listitemTags(html: string): string[] {
  return [...html.matchAll(/<li\b[^>]*>[\s\S]*?<\/li>/g)].map((m) => m[0]);
}

/** 元素标记里的文本（去子标记 + 还原转义；大类名 en 里带 &）。 */
function textOf(tag: string): string {
  return unescapeEntities(tag.replace(/<[^>]+>/g, "")).trim();
}

describe("CategoryGroupLegend", () => {
  it("en：role=list 可访问名 Job types，5 个 listitem，顺序、色点、图标、名称与归类表逐项一致", () => {
    const html = renderToStaticMarkup(<CategoryGroupLegend lang="en" />);
    const listTag = /<ul\b[^>]*>/.exec(html)?.[0] ?? "";
    expect(listTag).toContain('role="list"');
    expect(listTag).toContain('aria-label="Job types"');
    const items = listitemTags(html);
    expect(items).toHaveLength(CATEGORY_GROUPS.length);
    expect(
      items.map((item) => /data-category-group="([^"]*)"/.exec(item)?.[1]),
    ).toEqual(CATEGORY_GROUPS.map((group) => group.key));
    items.forEach((item, i) => {
      const group = CATEGORY_GROUPS[i]!;
      expect(textOf(item), group.key).toBe(t("en", group.nameKey));
      expect(item, `${group.key} 色点`).toContain(
        `style="background:${group.color}"`,
      );
      expect(item, `${group.key} 图标`).toContain(group.icon);
      expect(item, `${group.key} listitem 语义`).toContain('role="listitem"');
    });
  });

  it("zh-CN：可访问名 类型图例，5 项名称与归类表逐项一致", () => {
    const html = renderToStaticMarkup(<CategoryGroupLegend lang="zh-CN" />);
    const listTag = /<ul\b[^>]*>/.exec(html)?.[0] ?? "";
    expect(listTag).toContain('aria-label="类型图例"');
    const items = listitemTags(html);
    expect(items).toHaveLength(CATEGORY_GROUPS.length);
    items.forEach((item, i) => {
      const group = CATEGORY_GROUPS[i]!;
      expect(textOf(item), group.key).toBe(t("zh-CN", group.nameKey));
    });
  });
});

describe("CategoryGroupIcon", () => {
  it("已知 Category：data-category-group 与标注同一套，色圆用大类色 + 白色图标", () => {
    const html = renderToStaticMarkup(<CategoryGroupIcon categoryId="delivery" />);
    expect(html).toContain('data-category-group="movingDelivery"');
    expect(html).toContain("aria-hidden");
    expect(html).toContain('style="background:#2563eb"');
    expect(html).toContain(groupStyle("movingDelivery").icon);
  });

  it("null / 未归类 / 空串 Category：unknown + 中性灰默认图标", () => {
    for (const categoryId of [null, "no-such-category", ""]) {
      const html = renderToStaticMarkup(
        <CategoryGroupIcon categoryId={categoryId} />,
      );
      expect(html, String(categoryId)).toContain(
        'data-category-group="unknown"',
      );
      expect(html, String(categoryId)).toContain(
        `style="background:${UNKNOWN_COLOR}"`,
      );
      expect(html, String(categoryId)).toContain(groupStyle("unknown").icon);
    }
  });
});
