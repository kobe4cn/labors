/**
 * suburb + city → AddressFinder 的 region_code（#2854，ADR 0011）。
 * 上游 autocomplete 的 region_code 是过滤不是排序，偏好大区要并发两次
 * 请求再合并（适配器在 app/address/addressfinder.server.ts）；这里负责
 * 推出该传什么。入口在 #2856（requester/address-lookup 路由）接上。
 *
 * 地址是隐私数据（PROJECT.md 红线，ADR 0017）：推算在服务端做，
 * region_code 只进上游请求的查询参数，不下发浏览器、不进日志。
 */

import { resolveRegion } from "../core/nz-suburbs";

/**
 * 大区名 → region_code，对照 AddressFinder NZ 文档（2026-12 核对）：
 * 1 Auckland、2 Bay of Plenty、3 Canterbury、4 Gisborne、5 Hawke's Bay、
 * 6 Manawatū-Whanganui、7 Marlborough、8 Nelson、9 Northland、A Otago、
 * B Southland、C Taranaki、D Tasman、E Waikato、F Wellington、
 * G West Coast、H Chatham Islands。大区名的写法照
 * REGION_BY_TERRITORIAL_AUTHORITY 的值（Manawatū-Whanganui 带长音、
 * Hawke's Bay 是直撇号）；Chatham Islands 在 suburb 表里推不出来，code
 * 照上游文档收录。
 */
export const REGION_CODE_BY_NAME: Readonly<Record<string, string>> = {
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
};

/**
 * 从 suburb + city 推 AddressFinder 的 region_code：推不出大区（查不到、
 * 空串、非字符串、一条 suburb 跨多个大区）返回 undefined，调用方按没有
 * 偏好处理。输入不可信（用户资料、请求参数），照 resolveRegion 先过
 * 归一化这一关。
 */
export function regionCodeFor(
  suburb: unknown,
  city: unknown,
): string | undefined {
  const region = resolveRegion(suburb, city);
  return region === undefined ? undefined : REGION_CODE_BY_NAME[region];
}
