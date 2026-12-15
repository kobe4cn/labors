/**
 * Google Maps 跳转链接（在地图中打开 1/2，#1522）。首发不嵌地图，只做
 * 跳转（#1517 的人工决定）：地址只在用户点击时发给 Google，服务端不
 * 调 Google。两个函数都是纯函数；输入不可用（带控制字符、空白、类型
 * 不对、坐标越界）时返回 null——调用方据此不渲染链接，页面照常显示
 * 地址，不会因为拼链接把整页变成 500。
 *
 * 地址和定位是隐私数据：调用方不要把地址、坐标或拼好的链接写进日志。
 */

import { CONTROL_CHARS } from "./delivery-job";

/** Google Maps 的通用搜索地址（Maps URLs）：query 按地址或「纬度,经度」搜。 */
const MAPS_SEARCH_URL = "https://www.google.com/maps/search/?api=1&query=";

/**
 * 按地址搜：query 是 URL 编码的完整地址（空格编码成 %20，斜杠、逗号、
 * 非 ASCII 都编码），链接的目的地只会是 Google Maps。带控制字符的地址
 * 不是能搜的地址——发布时 normalizeJobAddress 就拒收，这里兜住校验上线
 * 前的旧数据，同样不生成链接。
 */
export function mapSearchUrl(address: unknown): string | null {
  if (
    typeof address !== "string" ||
    address.trim() === "" ||
    CONTROL_CHARS.test(address)
  ) {
    return null;
  }
  try {
    return MAPS_SEARCH_URL + encodeURIComponent(address);
  } catch {
    // encodeURIComponent 只对落单的代理项（U+D800–U+DFFF 没配对）抛
    // URIError：同样不生成链接。
    return null;
  }
}

/** 有限数字且在 ±limit 以内才是一合法的纬度 / 经度。 */
function isCoordinate(value: unknown, limit: number): value is number {
  return (
    typeof value === "number" &&
    Number.isFinite(value) &&
    Math.abs(value) <= limit
  );
}

/**
 * 按坐标搜：query 是「纬度,经度」，固定 6 位小数（约 0.1 m，同一个定位
 * 每次拼出同一个链接）。纬度 ±90、经度 ±180 之外、NaN、Infinity、非
 * number 都不生成链接。
 */
export function mapPointUrl(lat: unknown, lng: unknown): string | null {
  if (!isCoordinate(lat, 90) || !isCoordinate(lng, 180)) {
    return null;
  }
  return `${MAPS_SEARCH_URL}${lat.toFixed(6)},${lng.toFixed(6)}`;
}
