// Price Guide 提示的判定（#395）：发布页价格输入下方的区间展示与偏低
// 百分比抽成纯函数，表单（随输入实时算）与确认步骤共用同一份。只提示
// 不阻止：服务端发布不因价格低于 Price Guide 拒绝（票面验收标准 3），
// 偏低的二选一在确认步骤做。本模块无 `.server` 依赖，客户端可直接导入。
import type { Cents } from "../core/money";

export type PriceGuideRange = { min: Cents; max: Cents };

/**
 * - guide 未配置（预置 15 个 Category 全为 NULL）：undefined，不显示区间
 *   也不提示；
 * - guide 已配置：始终返回 range；价格低于下限时附带 belowByPercent
 *   （(min - price) / min，四舍五入到整数——低 1 分会算出 0，仍属偏低）。
 *   min 为 0 时价格（恒为正）不可能低于它，不会除零。
 */
// belowByPercent?: undefined 是类型层的标记：没有它，两个成员互为子类型，
// 经三元表达式 / 映射类型合并时 TS 会做 subtype 归约把带百分比的成员吸收
// 掉，"belowByPercent" in hint 收窄就失效（变 unknown）。运行时形状不变。
export type PriceGuideHint =
  | { range: PriceGuideRange; belowByPercent?: undefined }
  | { range: PriceGuideRange; belowByPercent: number };

export function priceGuideHint(
  price: Cents,
  guide: PriceGuideRange | undefined,
): PriceGuideHint | undefined {
  if (guide === undefined) {
    return undefined;
  }
  if (price < guide.min) {
    return {
      range: guide,
      belowByPercent: Math.round(((guide.min - price) / guide.min) * 100),
    };
  }
  return { range: guide };
}
