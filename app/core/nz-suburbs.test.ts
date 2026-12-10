import { describe, expect, it } from "vitest";

import {
  NZ_SUBURB_CENTROIDS,
  lookupSuburb,
} from "./nz-suburbs";
import {
  allMaliciousStrings,
  nonStrings,
} from "../test/malicious-inputs";

/**
 * lookupSuburb 的归一化匹配与恶意输入校验（#378 验收标准 2）：
 * 忽略首尾空白和大小写、Mt 等同 Mount、带长音和不带长音都能匹配；
 * 查不到、空串、非字符串一律 undefined。
 */

const OTAHUHU = NZ_SUBURB_CENTROIDS.find(
  (entry) => entry.suburb === "Ōtāhuhu" && entry.city === "Auckland",
)!;

describe("lookupSuburb 归一化匹配", () => {
  it("表里每一项都能按 suburb + city 查到，坐标与表一致（兼防归一化后重复）", () => {
    // 若两项归一化后落在同一个键上，后项会顶掉前项：被顶掉的那项
    // 查到的坐标与表里自己那行不一致，本用例变红。
    for (const entry of NZ_SUBURB_CENTROIDS) {
      expect(lookupSuburb(entry.suburb, entry.city), `${entry.suburb}, ${entry.city}`).toEqual(
        { lat: entry.lat, lng: entry.lng },
      );
    }
  });

  it("原样名称查得到，返回该 suburb 的中心点坐标", () => {
    expect(lookupSuburb("Ōtāhuhu", "Auckland")).toEqual({
      lat: OTAHUHU.lat,
      lng: OTAHUHU.lng,
    });
  });

  it("去掉长音也能查到：Otahuhu 命中 Ōtāhuhu", () => {
    expect(lookupSuburb("Otahuhu", "Auckland")).toEqual(
      lookupSuburb("Ōtāhuhu", "Auckland"),
    );
  });

  it("忽略首尾空白和大小写（suburb 与 city 都归一化）", () => {
    expect(lookupSuburb("  ōtāhuhu ", " auckland ")).toEqual(
      lookupSuburb("Ōtāhuhu", "Auckland"),
    );
    expect(lookupSuburb("MOUNT EDEN", "AUCKLAND")).toEqual(
      lookupSuburb("Mount Eden", "Auckland"),
    );
  });

  it("Mt 等同于 Mount：Mt Eden / Mt Wellington / Mt Maunganui 都能查到", () => {
    expect(lookupSuburb("Mt Eden", "Auckland")).toEqual(
      lookupSuburb("Mount Eden", "Auckland"),
    );
    expect(lookupSuburb("Mt Wellington", "Auckland")).toEqual(
      lookupSuburb("Mount Wellington", "Auckland"),
    );
    expect(lookupSuburb("Mt Maunganui", "Tauranga")).toEqual(
      lookupSuburb("Mount Maunganui", "Tauranga"),
    );
  });

  it("suburb 对但 city 不对：查不到，返回 undefined", () => {
    expect(lookupSuburb("Ōtāhuhu", "Wellington")).toBeUndefined();
    expect(lookupSuburb("Ōtāhuhu", "Auckland ")).toBeDefined();
  });

  it("表里没有的 suburb 返回 undefined", () => {
    expect(lookupSuburb("Atlantis", "Auckland")).toBeUndefined();
    expect(lookupSuburb("Ōtāhuhu East", "Auckland")).toBeUndefined();
  });

  it("返回的是副本：调用方改返回值不影响后续查表", () => {
    const first = lookupSuburb("Ōtāhuhu", "Auckland")!;
    first.lat = 0;
    first.lng = 0;
    expect(lookupSuburb("Ōtāhuhu", "Auckland")).toEqual({
      lat: OTAHUHU.lat,
      lng: OTAHUHU.lng,
    });
  });
});

describe("lookupSuburb × 恶意输入用例集（suburb 参数）", () => {
  it.each(allMaliciousStrings)("$label：一律返回 undefined", ({ value }) => {
    expect(lookupSuburb(value, "Auckland")).toBeUndefined();
  });

  it.each(nonStrings)("$label：一律返回 undefined，不抛错", ({ value }) => {
    expect(lookupSuburb(value, "Auckland")).toBeUndefined();
  });
});

describe("lookupSuburb × 恶意输入用例集（city 参数）", () => {
  it.each(allMaliciousStrings)("$label：一律返回 undefined", ({ value }) => {
    expect(lookupSuburb("Ōtāhuhu", value)).toBeUndefined();
  });

  it.each(nonStrings)("$label：一律返回 undefined，不抛错", ({ value }) => {
    expect(lookupSuburb("Ōtāhuhu", value)).toBeUndefined();
  });
});
