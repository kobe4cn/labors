// regionCodeFor 与 REGION_CODE_BY_NAME 的测试（#2854）：suburb + city
// 推 AddressFinder 的 region_code，入口路由（#2856）拿它做偏好大区。
// 表按上游文档核对（2026-12）：1 Auckland、2 Bay of Plenty、3 Canterbury、
// 4 Gisborne、5 Hawke's Bay、6 Manawatū-Whanganui、7 Marlborough、
// 8 Nelson、9 Northland、A Otago、B Southland、C Taranaki、D Tasman、
// E Waikato、F Wellington、G West Coast、H Chatham Islands。
import { describe, expect, it } from "vitest";

import { REGION_BY_TERRITORIAL_AUTHORITY } from "../core/nz-suburbs";
import {
  allMaliciousStrings,
  nonStrings,
} from "../test/malicious-inputs";
import { REGION_CODE_BY_NAME, regionCodeFor } from "./region-code";

describe("regionCodeFor（#2854）", () => {
  it("Hamilton Central + Hamilton → E（Waikato）", () => {
    expect(regionCodeFor("Hamilton Central", "Hamilton")).toBe("E");
  });

  it("Auckland 的 suburb → 1", () => {
    expect(regionCodeFor("Ōtāhuhu", "Auckland")).toBe("1");
  });

  it("一条 suburb 跨多个大区：返回 undefined（Te Uri 分属 Hawke's Bay 与 Manawatū-Whanganui）", () => {
    expect(regionCodeFor("Te Uri", "Dannevirke")).toBeUndefined();
  });

  it("查不到的 suburb：返回 undefined", () => {
    expect(regionCodeFor("Atlantis", "Auckland")).toBeUndefined();
  });

  it("suburb 或 city 是空串：返回 undefined", () => {
    expect(regionCodeFor("", "Auckland")).toBeUndefined();
    expect(regionCodeFor("Ōtāhuhu", "")).toBeUndefined();
    expect(regionCodeFor("   ", "Auckland")).toBeUndefined();
  });

  it.each(allMaliciousStrings)(
    "suburb 是恶意输入（$label）：一律返回 undefined",
    ({ value }) => {
      expect(regionCodeFor(value, "Auckland")).toBeUndefined();
    },
  );

  it.each(allMaliciousStrings)(
    "city 是恶意输入（$label）：一律返回 undefined",
    ({ value }) => {
      expect(regionCodeFor("Ōtāhuhu", value)).toBeUndefined();
    },
  );

  it.each(nonStrings)(
    "suburb 不是字符串（$label）：返回 undefined，不抛错",
    ({ value }) => {
      expect(regionCodeFor(value, "Auckland")).toBeUndefined();
    },
  );

  it.each(nonStrings)(
    "city 不是字符串（$label）：返回 undefined，不抛错",
    ({ value }) => {
      expect(regionCodeFor("Ōtāhuhu", value)).toBeUndefined();
    },
  );
});

describe("REGION_CODE_BY_NAME（#2854）", () => {
  it("17 个大区名 → code 一一对应（1–9 加 A–H）", () => {
    expect(REGION_CODE_BY_NAME).toEqual({
      Auckland: "1",
      "Bay of Plenty": "2",
      Canterbury: "3",
      Gisborne: "4",
      "Hawke's Bay": "5",
      "Manawatū-Whanganui": "6",
      Marlborough: "7",
      Nelson: "8",
      Northland: "9",
      Otago: "A",
      Southland: "B",
      Taranaki: "C",
      Tasman: "D",
      Waikato: "E",
      Wellington: "F",
      "West Coast": "G",
      "Chatham Islands": "H",
    });
  });

  it("REGION_BY_TERRITORIAL_AUTHORITY 的每个大区名都查得到 code（防拼写漂移）", () => {
    const regions = Object.values(REGION_BY_TERRITORIAL_AUTHORITY);
    expect(regions.length).toBeGreaterThan(0);
    for (const region of regions) {
      expect(REGION_CODE_BY_NAME[region]).toBeDefined();
    }
  });
});
