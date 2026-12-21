// 「没有找到」提示的判定（#2451，ADR 0011）：suggest 响应 → 要不要在街道
// 框下挂「没有找到匹配的地址」提示。上游 unavailable 时维持现状、不提示
//（#2443 的 decided 评论）——那是服务问题，不是「地址写法不对」，提示会
// 误导用户去改写法。响应按不可信输入处理：坏条目整条丢弃后一条不剩也
// 算 0 条，非对象一律不提示。单独成模块是为了不再改 address-autofill.ts。
import { parseSuggestions } from "./address-autofill";

export function isNoMatchResult(result: unknown): boolean {
  if (typeof result !== "object" || result === null) return false;
  if (!("status" in result) || result.status !== "ok") return false;
  return parseSuggestions(result).length === 0;
}
