// 「使用当前位置」的会话内保持（#2498，ADR 0020）：浏览器拿到的定位写进
// sessionStorage，同一次会话里切换排序、往返详情页（列表组件重新挂载）
// 时从这里恢复，不用再走一次定位授权。定位仍然不上传服务器——本模块
// 只碰浏览器端存储，坐标不进 URL、表单、fetcher、日志、数据库。
//
// sessionStorage 不是可信输入：别的脚本 / 扩展可能写过脏值，读回时按
// 「有限的、在范围内的数字」校验，不合格当作没有并顺手清掉。storage
// 本身不可用（隐私模式 / SecurityError / 配额满）时全部静默：读回
// null、写和清直接放弃——损失的只是「少授权一次」这个便利，页面照旧
// 回到常驻区域版本，绝不抛错打断页面。只在浏览器里调用（node 测试
// 环境没有 window，由调用方注入 Storage）。
import type { LatLng } from "../core/distance";

// 键固定：同一会话里列表、详情、返回后的列表共享同一条。
const KEY = "labors.worker.currentLocation";

/** 默认取 window.sessionStorage；顶层访问 window 在 SSR / node 会抛
 * ReferenceError，包进 try 按没有处理。 */
function defaultStorage(): Storage | undefined {
  try {
    return window.sessionStorage;
  } catch {
    return undefined;
  }
}

/** 读回的值是「有限且在范围内」的坐标才放行；对象之外（数组、字符串、
 * null）一律不行。 */
function isValidFix(value: unknown): value is LatLng {
  if (typeof value !== "object" || value === null) return false;
  const { lat, lng } = value as Record<string, unknown>;
  return (
    typeof lat === "number" &&
    Number.isFinite(lat) &&
    lat >= -90 &&
    lat <= 90 &&
    typeof lng === "number" &&
    Number.isFinite(lng) &&
    lng >= -180 &&
    lng <= 180
  );
}

/** 把不可信的坐标（浏览器 Geolocation 回调、读回的存储值）收成干净的
 * LatLng：只放行有限且在范围内的数字，只带出 lat / lng 两个字段；不合格
 * 返回 null，由调用方按「没有定位」处理（#2577）。 */
export function toValidLatLng(value: unknown): LatLng | null {
  return isValidFix(value) ? { lat: value.lat, lng: value.lng } : null;
}

/** 读会话内保存的定位；没有或坏值都返回 null（坏值同时清掉）。 */
export function readCurrentLocation(storage?: Storage): LatLng | null {
  let raw: string | null;
  try {
    raw = (storage ?? defaultStorage())?.getItem(KEY) ?? null;
  } catch {
    return null;
  }
  if (raw === null) {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    clearCurrentLocation(storage);
    return null;
  }
  if (!isValidFix(parsed)) {
    clearCurrentLocation(storage);
    return null;
  }
  return parsed;
}

/** 保存定位；写不进（隐私模式 / 配额满）静默放弃——本次会话只是要
 * 多授权一次，不影响正确性。 */
export function writeCurrentLocation(p: LatLng, storage?: Storage): void {
  try {
    (storage ?? defaultStorage())?.setItem(KEY, JSON.stringify(p));
  } catch {
    // 没有可用 storage 或写失败：放弃保持，不抛。
  }
}

/** 清掉会话内保存的定位；清不掉同样静默（下次读到的坏值也会被清）。 */
export function clearCurrentLocation(storage?: Storage): void {
  try {
    (storage ?? defaultStorage())?.removeItem(KEY);
  } catch {
    // 没有可用 storage：放弃。
  }
}
