// Job 金额展示的公共工具：内部金额一律用「分」（整数），
// 与用户输入、界面展示的十进制字符串之间的转换集中在这里。
import type { Lang } from "./index";
import { localeOf } from "./datetime";

// 所有语言统一显示「NZ$」前缀（en-NZ 本地符号是「$」，容易被看成美元）。
// 与语言无关的货币符号由常量提供、不进字典（#507 方案 C），展示与输入共用。
export const NZD_PREFIX = "NZ$";

export function formatNzd(cents: number, lang: Lang): string {
  const amount = new Intl.NumberFormat(localeOf(lang), {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(Math.abs(cents) / 100);
  return `${cents < 0 ? "-" : ""}${NZD_PREFIX}${amount}`;
}

// 只接受最多两位小数的非负数（如 "120"、"120.5"、"120.50"）。
const NZD_AMOUNT = /^\d+(\.\d{1,2})?$/;

export function parseNzdToCents(input: string): number | null {
  if (!NZD_AMOUNT.test(input)) return null;
  const [whole, frac = ""] = input.split(".");
  const fracCents = frac === "" ? 0 : Number(frac.padEnd(2, "0"));
  const cents = Number(whole) * 100 + fracCents;
  // 超出安全整数范围的换算结果在双精度浮点里已经丢过精度（#168 打回 1：
  // 90071992547409.93 元会算成 9007199254740992 分），返回 null 让调用方
  // 按解析失败处理，不放行不精确的金额。
  return Number.isSafeInteger(cents) ? cents : null;
}

/** cents → 表单输入串（两位小数，8000 → "80.00"）：编辑页回显用。 */
export function centsToInput(cents: number): string {
  return (cents / 100).toFixed(2);
}

/**
 * bps → 百分比输入串（500 → "5"、525 → "5.25"）：parseNzdToCents 能把
 * 它原样解析回 bps（"5.25" → 525），回显与提交用同一套换算。
 */
export function bpsToInput(bps: number): string {
  return String(bps / 100);
}
