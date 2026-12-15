// Google Maps 跳转链接（在地图中打开 1/2，#1522）的单测：按地址生成的
// 链接逐条断言完整 URL（票面 AC2：单元号、逗号、中文、毛利长音），期望值
// 是手写的编码字面量，不在测试里再调 encodeURIComponent 自证；按坐标
// 生成的固定「纬度,经度」的顺序与 6 位小数（含负纬度）。链接函数处理
// 的是 Requester 填的地址（不可信输入），再接共用恶意输入用例集
// （app/test/malicious-inputs.ts）：带控制字符、空白、非字符串、落单的
// 代理项一律不生成链接（null）且不抛错；其余类别只会被编码进 query——
// 输出的目的地永远是 Google Maps。
import { describe, expect, it } from "vitest";

import { mapPointUrl, mapSearchUrl } from "./map-link";
import {
  controlChars,
  emptyAndLong,
  nonAsciiLookalikes,
  nonStrings,
  protocolAndAt,
  slashBackslash,
} from "../test/malicious-inputs";

const BASE = "https://www.google.com/maps/search/?api=1&query=";

/** 链接的形状：固定的 Google Maps 搜索地址，query 里只剩未保留的 ASCII
 *  字符和百分号编码——原样的冒号、斜杠、反斜杠、@、非 ASCII 都进不来，
 *  目的地改不到别的站。 */
const GOOGLE_MAPS_SEARCH_ONLY =
  /^https:\/\/www\.google\.com\/maps\/search\/\?api=1&query=[A-Za-z0-9\-_.!~*'()%]+$/;

describe("mapSearchUrl", () => {
  it.each([
    { label: "带单元号", address: "2/14 High St", query: "2%2F14%20High%20St" },
    {
      label: "逗号与空格拼接的完整地址",
      address: "12 Main Street, Mt Wellington, Auckland, 1060",
      query: "12%20Main%20Street%2C%20Mt%20Wellington%2C%20Auckland%2C%201060",
    },
    {
      label: "中文字符",
      address: "12 Queen Street, 奥克兰中心, 1010",
      query: "12%20Queen%20Street%2C%20%E5%A5%A5%E5%85%8B%E5%85%B0%E4%B8%AD%E5%BF%83%2C%201010",
    },
    {
      label: "毛利长音",
      address: "21 Ōtāhuhu Town Hall, Ōtāhuhu, Auckland 1062",
      query: "21%20%C5%8Ct%C4%81huhu%20Town%20Hall%2C%20%C5%8Ct%C4%81huhu%2C%20Auckland%201062",
    },
    {
      label: "e2e 的取货地址",
      address: "1 Smoke Test Lane, Mount Wellington, Auckland, 1060",
      query: "1%20Smoke%20Test%20Lane%2C%20Mount%20Wellington%2C%20Auckland%2C%201060",
    },
    {
      label: "e2e 的送达地址",
      address: "128 Ponsonby Road, Ponsonby, Auckland, 1011",
      query: "128%20Ponsonby%20Road%2C%20Ponsonby%2C%20Auckland%2C%201011",
    },
    {
      label: "撇号（URL 未保留字符，不编码）",
      address: "St John's Rd",
      query: "St%20John's%20Rd",
    },
  ])("$label：完整 URL", ({ address, query }) => {
    expect(mapSearchUrl(address)).toBe(`${BASE}${query}`);
  });

  it.each(controlChars)("$label：不生成链接，不抛错", ({ value }) => {
    expect(mapSearchUrl(value)).toBe(null);
    // 夹在合法地址中间同样拒绝（不只在整串就是控制字符时才挡）。
    expect(mapSearchUrl(`12 Main Street${value}Mt Wellington`)).toBe(null);
  });

  it.each([...slashBackslash, ...protocolAndAt, ...nonAsciiLookalikes])(
    "$label：只会被编码进 query，目的地仍是 Google Maps",
    ({ value }) => {
      expect(mapSearchUrl(value)).toMatch(GOOGLE_MAPS_SEARCH_ONLY);
    },
  );

  it.each([
    { label: "双斜杠 //", value: "//", query: "%2F%2F" },
    { label: "双反斜杠 \\\\", value: "\\\\", query: "%5C%5C" },
    { label: "https://", value: "https://", query: "https%3A%2F%2F" },
    { label: "javascript:", value: "javascript:", query: "javascript%3A" },
    { label: "路径里的 @ /@evil", value: "/@evil", query: "%2F%40evil" },
    { label: "协议相对 + @ //@evil", value: "//@evil", query: "%2F%2F%40evil" },
  ])("$label：完整 URL", ({ value, query }) => {
    expect(mapSearchUrl(value)).toBe(`${BASE}${query}`);
  });

  it("空串：不生成链接", () => {
    expect(mapSearchUrl("")).toBe(null);
  });

  it("只有空白：不生成链接", () => {
    expect(mapSearchUrl(" \t ")).toBe(null);
    expect(mapSearchUrl("   ")).toBe(null);
  });

  it("超长串（10k 字符）：照常编码，不抛错", () => {
    expect(mapSearchUrl("a".repeat(10_000))).toBe(
      `${BASE}${"a".repeat(10_000)}`,
    );
  });

  it.each(nonStrings)("$label：不生成链接，不抛 TypeError", ({ value }) => {
    expect(mapSearchUrl(value)).toBe(null);
  });

  it("落单的代理项（encodeURIComponent 会抛 URIError 的输入）：不生成链接，不抛错", () => {
    expect(mapSearchUrl("\ud800")).toBe(null);
    expect(mapSearchUrl("12 Main Street \udc00 Mt Wellington")).toBe(null);
  });

  it("配对的代理项（emoji）照常编码", () => {
    expect(mapSearchUrl("1 🏠 High St")).toBe(
      `${BASE}1%20%F0%9F%8F%A0%20High%20St`,
    );
  });
});

describe("mapPointUrl", () => {
  it.each([
    {
      label: "负纬度、正经度",
      lat: -36.9,
      lng: 174.8,
      query: "-36.900000,174.800000",
    },
    {
      label: "小数位不足 6 位补零",
      lat: -41.2865,
      lng: 174.7762,
      query: "-41.286500,174.776200",
    },
    {
      label: "超过 6 位四舍五入",
      lat: -36.1234567,
      lng: 174.7654321,
      query: "-36.123457,174.765432",
    },
    {
      label: "负经度",
      lat: 51.5,
      lng: -0.12,
      query: "51.500000,-0.120000",
    },
    { label: "原点", lat: 0, lng: 0, query: "0.000000,0.000000" },
    { label: "上界", lat: 90, lng: 180, query: "90.000000,180.000000" },
    {
      label: "下界",
      lat: -90,
      lng: -180,
      query: "-90.000000,-180.000000",
    },
  ])("$label：完整 URL", ({ lat, lng, query }) => {
    expect(mapPointUrl(lat, lng)).toBe(`${BASE}${query}`);
  });

  it.each([
    { label: "纬度超过 90", lat: 90.0001, lng: 0 },
    { label: "纬度低于 -90", lat: -91, lng: 0 },
    { label: "经度超过 180", lat: 0, lng: 180.5 },
    { label: "经度低于 -180", lat: 0, lng: -181 },
    { label: "纬度 NaN", lat: Number.NaN, lng: 0 },
    { label: "经度 NaN", lat: 0, lng: Number.NaN },
    { label: "纬度 Infinity", lat: Number.POSITIVE_INFINITY, lng: 0 },
    { label: "经度 -Infinity", lat: 0, lng: Number.NEGATIVE_INFINITY },
  ])("$label：不生成链接", ({ lat, lng }) => {
    expect(mapPointUrl(lat, lng)).toBe(null);
  });

  it.each([
    { label: "字符串数字（纬度）", lat: "-36.9", lng: 174.8 },
    { label: "字符串数字（经度）", lat: -36.9, lng: "174.8" },
    { label: "null（纬度）", lat: null, lng: 174.8 },
    { label: "undefined（经度）", lat: -36.9, lng: undefined },
    { label: "数组（纬度）", lat: [-36.9], lng: 174.8 },
    { label: "对象（经度）", lat: -36.9, lng: {} },
    { label: "布尔（纬度）", lat: true, lng: 174.8 },
    { label: "bigint（纬度）", lat: 1n, lng: 174.8 },
  ])("$label：不生成链接，不抛 TypeError", ({ lat, lng }) => {
    expect(mapPointUrl(lat, lng)).toBe(null);
  });
});
