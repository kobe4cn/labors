// normalizeGeoFix × 共用恶意输入用例集（#165）：每个类别一个 it.each，
// 断言「校验失败」。定位是隐私数据（#40 人的决定 2-A）：报错文案只写
// 字段名和问题，绝不带坐标值；调用方同样不得把定位打进日志。
import { describe, expect, it } from "vitest";

import { normalizeGeoFix, snapLatLng } from "./geo-fix";
import {
  allMaliciousStrings,
  nonStrings,
} from "../test/malicious-inputs";

/** 服务端时钟：与 validFix 的默认 capturedAt 一致，容差用例以此为基准（#240）。 */
const NOW = new Date("2026-12-08T08:00:00.000Z");

/** 四个字段都合法的定位，只覆盖要测的那个字段。 */
function validFix(overrides: Record<string, unknown>) {
  return {
    lat: -36.848461,
    lng: 174.763331,
    accuracyM: 12.6,
    capturedAt: new Date("2026-12-08T08:00:00.000Z"),
    ...overrides,
  };
}

describe("normalizeGeoFix × 恶意输入用例集", () => {
  // 坐标必须是有限数字：字符串数字、数组、NaN、Infinity 都拒。
  it.each(allMaliciousStrings)("$label 作为 lat：拒绝", ({ value }) => {
    expect(() => normalizeGeoFix(validFix({ lat: value }), NOW)).toThrow(
      /location\.lat/,
    );
  });

  it.each(allMaliciousStrings)("$label 作为 lng：拒绝", ({ value }) => {
    expect(() => normalizeGeoFix(validFix({ lng: value }), NOW)).toThrow(
      /location\.lng/,
    );
  });

  it.each(nonStrings)("整体 $label：拒绝，不抛 TypeError", ({ value }) => {
    expect(() => normalizeGeoFix(value, NOW)).toThrow(/location/);
  });
});

describe.each(["lat", "lng", "accuracyM"] as const)(
  "normalizeGeoFix：%s 非数字（NaN、Infinity、字符串数字、数组、缺字段）",
  (field) => {
    // 用例集里的字符串覆盖不了字段级的非数字形态，这里自己列。
    it.each([
      { label: "NaN", value: Number.NaN },
      { label: "Infinity", value: Number.POSITIVE_INFINITY },
      { label: "-Infinity", value: Number.NEGATIVE_INFINITY },
      { label: '字符串数字 "12.3"', value: "12.3" },
      { label: "数组 [12.3]", value: [12.3] },
      { label: "缺字段（undefined）", value: undefined },
    ])("$label：拒绝", ({ value }) => {
      expect(() =>
        normalizeGeoFix(validFix({ [field]: value }), NOW),
      ).toThrow(new RegExp(`location\\.${field}`));
    });
  },
);

describe("normalizeGeoFix 的取值范围与规范化", () => {
  it.each([
    { label: "纬度 90（上界）", overrides: { lat: 90 } },
    { label: "纬度 -90（下界）", overrides: { lat: -90 } },
    { label: "经度 180（上界）", overrides: { lng: 180 } },
    { label: "经度 -180（下界）", overrides: { lng: -180 } },
    { label: "精度 0 米", overrides: { accuracyM: 0 } },
    { label: "精度 100000 米（上限，#240）", overrides: { accuracyM: 100000 } },
    {
      label: "采集时间 now+24h（容差上界，#240）",
      overrides: { capturedAt: new Date(NOW.getTime() + 24 * 60 * 60 * 1000) },
    },
    {
      label: "采集时间 2000 年（偏旧照收，#240）",
      overrides: { capturedAt: new Date("2000-01-01T00:00:00.000Z") },
    },
    {
      label: "采集时间 1970-01-01（下界，#241 评审）",
      overrides: { capturedAt: new Date(0) },
    },
  ])("$label：接受", ({ overrides }) => {
    expect(() => normalizeGeoFix(validFix(overrides), NOW)).not.toThrow();
  });

  it.each([
    { label: "纬度 90.00001（超上界）", pattern: /^location\.lat/, overrides: { lat: 90.00001 } },
    { label: "纬度 -90.00001（超下界）", pattern: /^location\.lat/, overrides: { lat: -90.00001 } },
    { label: "经度 180.00001（超上界）", pattern: /^location\.lng/, overrides: { lng: 180.00001 } },
    { label: "经度 -180.00001（超下界）", pattern: /^location\.lng/, overrides: { lng: -180.00001 } },
    { label: "精度 -0.1 米（负数）", pattern: /^location\.accuracyM/, overrides: { accuracyM: -0.1 } },
    { label: "精度 100000.4 米（超上限，四舍五入会回到上限内也拒，#241 评审）", pattern: /^location\.accuracyM/, overrides: { accuracyM: 100000.4 } },
    { label: "精度 100000.5 米（超上限，#240）", pattern: /^location\.accuracyM/, overrides: { accuracyM: 100000.5 } },
    {
      label: "精度 1e300 米（超上限，integer 落库会溢出，#240）",
      pattern: /^location\.accuracyM/,
      overrides: { accuracyM: 1e300 },
    },
    {
      label: "采集时间 now+24h+1ms（超容差，#240）",
      pattern: /^location\.capturedAt/,
      overrides: { capturedAt: new Date(NOW.getTime() + 24 * 60 * 60 * 1000 + 1) },
    },
    {
      label: "采集时间公元 275760 年（超容差，#240）",
      pattern: /^location\.capturedAt/,
      overrides: { capturedAt: new Date(8.64e15) },
    },
    {
      label: "采集时间公元前 271821 年（早于 1970，超出 timestamptz 下界，#241 评审）",
      pattern: /^location\.capturedAt/,
      overrides: { capturedAt: new Date(-8.64e15) },
    },
  ])("$label：拒绝", ({ overrides, pattern }) => {
    expect(() => normalizeGeoFix(validFix(overrides), NOW)).toThrow(pattern);
  });

  it("坐标四舍五入到 4 位小数、精度取整（#40 决定 2-A）", () => {
    const fix = normalizeGeoFix(validFix({}), NOW);
    expect(fix).toEqual({
      lat: -36.8485,
      lng: 174.7633,
      accuracyM: 13,
      capturedAt: new Date("2026-12-08T08:00:00.000Z"),
    });
  });

  it("坐标 -0 归成 0（不分正负零）", () => {
    const fix = normalizeGeoFix(validFix({ lat: -0, lng: -0 }), NOW);
    expect(Object.is(fix.lat, 0)).toBe(true);
    expect(Object.is(fix.lng, 0)).toBe(true);
  });

  it("采集时间必须是有效的 Date：有效原样保留，字符串 / 数字 / Invalid Date 拒绝", () => {
    const capturedAt = new Date("2026-12-08T07:59:30.000Z");
    expect(
      normalizeGeoFix(validFix({ capturedAt }), NOW).capturedAt,
    ).toEqual(capturedAt);

    const invalid = [
      { label: "ISO 字符串", value: "2026-12-08T08:00:00.000Z" },
      { label: "数字时间戳", value: 1765171200000 },
      { label: "Invalid Date", value: new Date("not-a-date") },
      { label: "缺字段（undefined）", value: undefined },
    ];
    for (const { value } of invalid) {
      expect(() =>
        normalizeGeoFix(validFix({ capturedAt: value }), NOW),
      ).toThrow(/location\.capturedAt/);
    }
  });

  it("报错文案只写字段名和问题，不含输入的坐标值", () => {
    const cases = [
      { lat: 123.456 },
      { lat: Number.NaN },
      { lng: -999.888 },
      { lng: "SECRET-lng" },
      { accuracyM: -7.5 },
      { accuracyM: 123456.7 },
      { capturedAt: new Date("x") },
      { capturedAt: new Date(8.64e15) },
    ];
    for (const overrides of cases) {
      let message = "";
      try {
        normalizeGeoFix(validFix(overrides), NOW);
      } catch (error) {
        message = error instanceof Error ? error.message : String(error);
      }
      expect(message).not.toBe("");
      expect(message).not.toContain("123.456");
      expect(message).not.toContain("999.888");
      expect(message).not.toContain("7.5");
      expect(message).not.toContain("123456");
      expect(message).not.toContain("275760");
      expect(message).not.toContain("SECRET");
      expect(message).not.toContain("-36.848");
      expect(message).not.toContain("174.763");
      expect(message).not.toContain("12.6");
    }
  });
});

// snapLatLng（#3347）：偏离判定与距离显示统一用落库精度坐标，工人端
// 提交前先按这里把原始定位规范到 4 位小数，服务端按已落库坐标重算时
// 幂等。
describe("snapLatLng", () => {
  it("两分量都四舍五入到 4 位小数（#40 决定 2-A）", () => {
    expect(snapLatLng({ lat: -36.94261235, lng: 174.87599999 })).toEqual({
      lat: -36.9426,
      lng: 174.876,
    });
    expect(snapLatLng({ lat: 0.00005, lng: -0.000049 })).toEqual({
      lat: 0.0001,
      lng: 0,
    });
  });

  it("-0 归成 0（不分正负零，同 normalizeGeoFix）", () => {
    const snapped = snapLatLng({ lat: -0, lng: -0 });
    expect(Object.is(snapped.lat, 0)).toBe(true);
    expect(Object.is(snapped.lng, 0)).toBe(true);
  });

  it("对已落库坐标（4 位小数）幂等：工人端与服务端重复判定不漂移", () => {
    const stored = { lat: -36.9471, lng: 174.876 };
    expect(snapLatLng(stored)).toEqual(stored);
    expect(snapLatLng(snapLatLng(stored))).toEqual(snapLatLng(stored));
  });
});
