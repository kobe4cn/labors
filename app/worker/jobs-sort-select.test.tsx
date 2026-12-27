// JobsSortSelect 的渲染测试（#2621 拆 2/4）：GET 表单 + select（可访问名
// 「排序」/ "Sort"），非默认视图经 hidden input 保留——RR 的 GET 提交用表
// 单数据整体替换 URL 参数（router.js navigate：searchParams 全部来自
// formData），不带 hidden 就会丢 view；默认视图不渲染 hidden（与 jobsHref
// 一致，不产生等价 URL）。noscript 里恰有一个提交按钮兜底（禁 JS 时
// onChange 不触发）；select 字号 text-base 防 iOS 聚焦放大、min-h-11 保
// 44px 触控区（写法同 root 的 LanguageSwitcher）。
import { renderToStaticMarkup } from "react-dom/server";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";

import type { Lang } from "../i18n";
import { formTags, inputTagsByName, noscriptInners } from "../test/markup";
import type { JobView } from "./job-view";
import { JobsSortSelect } from "./jobs-sort-select";
import type { JobSort } from "./open-job-sort";

// Form 的默认 action 与 onChange 提交都依赖 data router（useSubmit）：
// 照页面测试用 createRoutesStub 挂在本页地址上渲染。
function renderSortSelect(props: {
  lang: Lang;
  sort: JobSort;
  view: JobView;
  available?: boolean;
}): string {
  const Stub = createRoutesStub([
    { path: "/worker/jobs", Component: () => <JobsSortSelect {...props} /> },
  ]);
  return renderToStaticMarkup(<Stub initialEntries={["/worker/jobs"]} />);
}

/** 包住 select 的 label 元素里、select 之前的可见文字（去标签）。 */
function visibleLabelTexts(html: string): string[] {
  return [...html.matchAll(/<label\b[^>]*>([\s\S]*?)<select\b/g)].map(
    ([, before]) => before.replace(/<[^>]+>/g, "").trim(),
  );
}

describe("JobsSortSelect", () => {
  it("默认：select 选中 start、可访问名 Sort，表单 GET 到本页，无 hidden view", () => {
    const html = renderSortSelect({ lang: "en", sort: "start", view: "list" });

    const selects = [...html.matchAll(/<select\b[^>]*>[\s\S]*?<\/select>/g)].map(
      ([tag]) => tag,
    );
    expect(selects).toHaveLength(1);
    expect(selects[0]).toContain('name="sort"');
    expect(selects[0]).toContain('aria-label="Sort"');
    // 可见标签：label 元素里的文字「Sort」紧挨着包住 select。
    expect(visibleLabelTexts(html)).toEqual(["Sort"]);
    expect(selects[0]).toContain('<option value="start" selected');
    expect(selects[0]).not.toContain('<option value="distance" selected');
    expect(selects[0]).toContain(">Start time</option>");
    expect(selects[0]).toContain(">Distance</option>");
    // 表单 GET 提交到本页地址（RR 按当前路由解析默认 action）；默认视图
    // 没有 hidden view（与 jobsHref 一致）。
    const forms = formTags(html);
    expect(forms).toHaveLength(1);
    expect(forms[0]).toContain('method="get"');
    expect(forms[0]).toContain('action="/worker/jobs"');
    expect(inputTagsByName(html, "view")).toEqual([]);
  });

  it("按距离：select 选中 distance（切换后 select 跟 URL 走）", () => {
    const html = renderSortSelect({ lang: "en", sort: "distance", view: "list" });

    const selects = [...html.matchAll(/<select\b[^>]*>[\s\S]*?<\/select>/g)].map(
      ([tag]) => tag,
    );
    expect(selects[0]).toContain('<option value="distance" selected');
    expect(selects[0]).not.toContain('<option value="start" selected');
  });

  it("地图视图：hidden input 保留 view=map；列表视图没有", () => {
    const map = renderSortSelect({ lang: "en", sort: "start", view: "map" });
    const viewInputs = inputTagsByName(map, "view");
    expect(viewInputs).toHaveLength(1);
    expect(viewInputs[0]).toContain('type="hidden"');
    expect(viewInputs[0]).toContain('value="map"');

    const list = renderSortSelect({ lang: "en", sort: "distance", view: "list" });
    expect(inputTagsByName(list, "view")).toEqual([]);
  });

  // #3116（Availability 7/10）：开关开着时经 hidden available 保留——GET
  // 提交整体替换 URL 参数，不带 hidden 就丢开关状态；顺序在 hidden view
  // 之后（DOM 字段序 = jobsHref 的参数顺序）。关闭时不渲染 hidden，与
  // jobsHref 一致（不产生等价 URL）。
  it("available=true：hidden input 保留 available=1，在 view 之后；关闭时没有（#3116）", () => {
    const on = renderSortSelect({
      lang: "en",
      sort: "start",
      view: "map",
      available: true,
    });
    const viewInputs = inputTagsByName(on, "view");
    const availableInputs = inputTagsByName(on, "available");
    expect(viewInputs).toHaveLength(1);
    expect(availableInputs).toHaveLength(1);
    expect(availableInputs[0]).toContain('type="hidden"');
    expect(availableInputs[0]).toContain('value="1"');
    // DOM 字段序：hidden view 在 hidden available 之前（拼 URL 时
    // available 紧跟 view，与 jobsHref 的 sort、view、available 一致）。
    expect(on.indexOf(viewInputs[0])).toBeLessThan(
      on.indexOf(availableInputs[0]),
    );

    // 关闭：表单照常存在，只是没有 available 的 hidden（先断言表单存在，
    // 再断言 hidden 不存在——不空过）。
    const off = renderSortSelect({
      lang: "en",
      sort: "start",
      view: "list",
      available: false,
    });
    expect(formTags(off)).toHaveLength(1);
    expect(inputTagsByName(off, "available")).toEqual([]);
  });

  it("noscript 里恰有 1 个提交按钮，文案复用 common.switcher.submit", () => {
    const en = renderSortSelect({ lang: "en", sort: "start", view: "list" });
    const enInners = noscriptInners(en);
    expect(enInners).toHaveLength(1);
    expect(enInners[0].split("<button").length - 1).toBe(1);
    expect(enInners[0]).toContain('type="submit"');
    expect(enInners[0]).toContain(">Switch<");

    const zh = renderSortSelect({ lang: "zh-CN", sort: "start", view: "list" });
    const zhInners = noscriptInners(zh);
    expect(zhInners).toHaveLength(1);
    expect(zhInners[0]).toContain(">切换<");
  });

  it("zh-CN：可访问名「排序」，选项「开始时间」「距离」", () => {
    const html = renderSortSelect({ lang: "zh-CN", sort: "start", view: "list" });

    expect(html).toContain('aria-label="排序"');
    expect(visibleLabelTexts(html)).toEqual(["排序"]);
    expect(html).toContain(">开始时间</option>");
    expect(html).toContain(">距离</option>");
    // 防 iOS 聚焦放大与 44px 触控区（写法同 LanguageSwitcher，#2423）。
    expect(html).toContain("min-h-11");
    expect(html).toContain("text-base");
  });
});
