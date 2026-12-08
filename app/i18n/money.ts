// Job 金额展示的公共工具：内部金额一律用「分」（整数），
// 与用户输入、界面展示的十进制字符串之间的转换集中在这里。
import type { Lang } from "./index";

// 所有语言统一显示「NZ$」前缀（en-NZ 本地符号是「$」，容易被看成美元）。
export function formatNzd(cents: number, lang: Lang): string {
  const amount = new Intl.NumberFormat(lang === "en" ? "en-NZ" : "zh-CN", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(Math.abs(cents) / 100);
  return `${cents < 0 ? "-" : ""}NZ$${amount}`;
}

// 只接受最多两位小数的非负数（如 "120"、"120.5"、"120.50"）。
const NZD_AMOUNT = /^\d+(\.\d{1,2})?$/;

export function parseNzdToCents(input: string): number | null {
  if (!NZD_AMOUNT.test(input)) return null;
  const [whole, frac = ""] = input.split(".");
  const fracCents = frac === "" ? 0 : Number(frac.padEnd(2, "0"));
  return Number(whole) * 100 + fracCents;
}
