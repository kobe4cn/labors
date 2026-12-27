// 抢单页视图切换的纯函数（#2574）：parseJobView 白名单解析 ?view=——
// 只有精确的 "map" 认 map，恶意输入各类别一律回落 list（删掉白名单、
// 改成 toLowerCase / trim / includes 都会变红）；jobsHref 只带非默认
// 参数（#1829：默认值不写进 URL）。
import { describe, expect, it } from "vitest";

import {
  controlChars,
  emptyAndLong,
  fullWidthDigits,
  invisibleAndBidi,
  invisibleFormatting,
  nonAsciiLookalikes,
  nonStrings,
  protocolAndAt,
  slashBackslash,
} from "../test/malicious-inputs";
import { jobsHref, parseJobView } from "./job-view";

describe("parseJobView", () => {
  it("只有精确的 \"map\" 返回 map", () => {
    expect(parseJobView("map")).toBe("map");
  });

  it.each([
    { label: "没有参数（null）", value: null },
    { label: "undefined", value: undefined },
    { label: "合法默认值 list", value: "list" },
    { label: "大小写不同 MAP", value: "MAP" },
    { label: "大小写不同 Map", value: "Map" },
    { label: "带前导空格", value: " map" },
    { label: "带尾随空格", value: "map " },
    { label: "带尾随 TAB", value: "map\t" },
    { label: "带尾随 LF", value: "map\n" },
    { label: "带 NUL", value: "map\u0000" },
    { label: "全角 ｍａｐ", value: "ｍａｐ" },
    { label: "前缀匹配 mapx", value: "mapx" },
    { label: "反斜杠 map\\", value: "map\\" },
    { label: "//map", value: "//map" },
    { label: "javascript:map", value: "javascript:map" },
    { label: "数组 [\"map\"]", value: ["map"] },
  ])("$label：回落 list", ({ value }) => {
    expect(parseJobView(value)).toBe("list");
  });

  it.each(controlChars)("控制字符（$label）：回落 list", ({ value }) => {
    expect(parseJobView(value)).toBe("list");
  });
  it.each(slashBackslash)("斜杠与反斜杠（$label）：回落 list", ({ value }) => {
    expect(parseJobView(value)).toBe("list");
  });
  it.each(protocolAndAt)("协议与 @（$label）：回落 list", ({ value }) => {
    expect(parseJobView(value)).toBe("list");
  });
  it.each(nonAsciiLookalikes)("非 ASCII 近形字符（$label）：回落 list", ({ value }) => {
    expect(parseJobView(value)).toBe("list");
  });
  it.each(fullWidthDigits)("全角数字（$label）：回落 list", ({ value }) => {
    expect(parseJobView(value)).toBe("list");
  });
  it.each(invisibleAndBidi)("不可见与双向控制（$label）：回落 list", ({ value }) => {
    expect(parseJobView(value)).toBe("list");
  });
  it.each(invisibleFormatting)("不可见格式字符（$label）：回落 list", ({ value }) => {
    expect(parseJobView(value)).toBe("list");
  });
  it.each(emptyAndLong)("空串与超长串（$label）：回落 list", ({ value }) => {
    expect(parseJobView(value)).toBe("list");
  });
  it.each(nonStrings)("非字符串（$label）：回落 list", ({ value }) => {
    expect(parseJobView(value)).toBe("list");
  });
});

describe("jobsHref", () => {
  it("默认（按开始时间、列表）：两个参数都省略", () => {
    expect(jobsHref({ sort: "start", view: "list" })).toBe("/worker/jobs");
  });
  it("按距离、列表：只带 sort", () => {
    expect(jobsHref({ sort: "distance", view: "list" })).toBe(
      "/worker/jobs?sort=distance",
    );
  });
  it("按开始时间、地图：只带 view", () => {
    expect(jobsHref({ sort: "start", view: "map" })).toBe(
      "/worker/jobs?view=map",
    );
  });
  it("按距离、地图：两个都带", () => {
    expect(jobsHref({ sort: "distance", view: "map" })).toBe(
      "/worker/jobs?sort=distance&view=map",
    );
  });

  // #3089（STR-017 2/2）：page 只有 > 1 才写进 URL，排在 view 之后；
  // 切换条（jobs-view-toggle）与排序表单都不传 page，天然回到第 1 页。
  it("page 缺省或 =1：不写进 URL（#3089）", () => {
    expect(jobsHref({ sort: "start", view: "list" })).toBe("/worker/jobs");
    expect(jobsHref({ sort: "start", view: "list", page: 1 })).toBe(
      "/worker/jobs",
    );
    expect(jobsHref({ sort: "distance", view: "list", page: 1 })).toBe(
      "/worker/jobs?sort=distance",
    );
  });
  it("page=2：写在 view 之后（参数顺序 sort、view、page）", () => {
    expect(jobsHref({ sort: "start", view: "list", page: 2 })).toBe(
      "/worker/jobs?page=2",
    );
    expect(jobsHref({ sort: "distance", view: "map", page: 2 })).toBe(
      "/worker/jobs?sort=distance&view=map&page=2",
    );
  });

  // #3116（Availability 7/10）：available 只有 true 才写 ?available=1，
  // 排在 view 之后、page 之前；开关关闭（false / 缺省）不写。
  it("available=true：写 ?available=1，排在 view 之后、page 之前（#3116）", () => {
    expect(jobsHref({ sort: "start", view: "list", available: true })).toBe(
      "/worker/jobs?available=1",
    );
    expect(
      jobsHref({ sort: "distance", view: "map", available: true }),
    ).toBe("/worker/jobs?sort=distance&view=map&available=1");
  });
  it("available=false 或缺省：不写进 URL（#3116）", () => {
    expect(
      jobsHref({ sort: "start", view: "list", available: false }),
    ).toBe("/worker/jobs");
    expect(jobsHref({ sort: "distance", view: "map" })).toBe(
      "/worker/jobs?sort=distance&view=map",
    );
  });
  it("available 与 page 共存：available 在前（参数顺序 sort、view、available、page）（#3116）", () => {
    expect(
      jobsHref({ sort: "start", view: "list", available: true, page: 2 }),
    ).toBe("/worker/jobs?available=1&page=2");
    expect(
      jobsHref({ sort: "distance", view: "map", available: true, page: 3 }),
    ).toBe("/worker/jobs?sort=distance&view=map&available=1&page=3");
  });
});
