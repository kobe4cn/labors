// JobsViewToggle 的渲染测试（#2621 拆 2/4）：分段切换是两个链接，href 由
// jobsHref 拼（默认值不写进 URL、另一项的当前值保留），当前项带
// aria-current="page"、另一项没有；触控区 ≥44px（min-h-11）；nav 的可访
// 问名与两项文案 en / zh-CN 齐全。
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router";
import { describe, expect, it } from "vitest";

import { linkHrefsByName, linkTagsByName } from "../test/markup";
import { JobsViewToggle } from "./jobs-view-toggle";

describe("JobsViewToggle", () => {
  it("默认列表：List 带 aria-current，Map 没有；href 不带默认值", () => {
    const html = renderToStaticMarkup(
      <MemoryRouter>
      <JobsViewToggle lang="en" sort="start" view="list" />
      </MemoryRouter>,
    );

    expect(linkHrefsByName(html, "List")).toEqual(["/worker/jobs"]);
    expect(linkHrefsByName(html, "Map")).toEqual(["/worker/jobs?view=map"]);
    const list = linkTagsByName(html, "List");
    expect(list).toHaveLength(1);
    expect(list[0]).toContain('aria-current="page"');
    const map = linkTagsByName(html, "Map");
    expect(map).toHaveLength(1);
    expect(map[0]).not.toContain("aria-current");
  });

  it("地图视图：Map 带 aria-current，切回 List 的链接保留 sort", () => {
    const html = renderToStaticMarkup(
      <MemoryRouter>
      <JobsViewToggle lang="en" sort="distance" view="map" />
      </MemoryRouter>,
    );

    // 标记里 & 转义为 &amp;。
    expect(linkHrefsByName(html, "List")).toEqual([
      "/worker/jobs?sort=distance",
    ]);
    expect(linkHrefsByName(html, "Map")).toEqual([
      "/worker/jobs?sort=distance&amp;view=map",
    ]);
    expect(linkTagsByName(html, "Map")).toHaveLength(1);
    expect(linkTagsByName(html, "Map")[0]).toContain('aria-current="page"');
    expect(linkTagsByName(html, "List")).toHaveLength(1);
    expect(linkTagsByName(html, "List")[0]).not.toContain("aria-current");
  });

  // #3116（Availability 7/10）：开着「只看我有空的」切视图，两个链接都
  // 保留 available=1（不带 page——切视图天然回第 1 页）。
  it("available=true：两个链接都保留 available=1（#3116）", () => {
    const html = renderToStaticMarkup(
      <MemoryRouter>
      <JobsViewToggle lang="en" sort="start" view="list" available />
      </MemoryRouter>,
    );

    expect(linkHrefsByName(html, "List")).toEqual([
      "/worker/jobs?available=1",
    ]);
    expect(linkHrefsByName(html, "Map")).toEqual([
      "/worker/jobs?view=map&amp;available=1",
    ]);
  });

  it("nav 可访问名与文案 en / zh-CN 齐全，触控区 ≥44px（min-h-11）", () => {
    const en = renderToStaticMarkup(
      <MemoryRouter>
      <JobsViewToggle lang="en" sort="start" view="list" />
      </MemoryRouter>,
    );
    expect(en).toContain('<nav aria-label="View"');
    expect(en).toContain("min-h-11");

    const zh = renderToStaticMarkup(
      <MemoryRouter>
      <JobsViewToggle lang="zh-CN" sort="start" view="list" />
      </MemoryRouter>,
    );
    expect(zh).toContain('<nav aria-label="视图"');
    expect(linkHrefsByName(zh, "列表")).toEqual(["/worker/jobs"]);
    expect(linkHrefsByName(zh, "地图")).toEqual(["/worker/jobs?view=map"]);
  });
});
