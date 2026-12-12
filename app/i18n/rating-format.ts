// 评分展示的公共工具：聚合（ratingSummaryFor）给的是原始浮点数，
// 四舍五入只在做展示时发生，不进存储或 Tier 计算（#592）。
import type { Lang } from "./index";
import { localeOf } from "./datetime";

/** 平均分保留一位小数（4 → "4.0"）：三语结果一致。 */
export function formatRating(average: number, lang: Lang): string {
  return new Intl.NumberFormat(localeOf(lang), {
    minimumFractionDigits: 1,
    maximumFractionDigits: 1,
  }).format(average);
}
