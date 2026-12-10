// Service Fee 费率的展示拼接（#179）：费率按基点存（500 = 5%）外加固定额
//（分），列表页展示成「5% + NZ$0.30」。放在 money.ts 旁但独立成文件：
// money.ts 只管单笔金额的格式化，费率拼接是 Category 参数的展示规则。
import type { ServiceFeeRate } from "../core/ports";
import type { Lang } from "./index";
import { formatNzd } from "./money";

export function formatServiceFeeRate(rate: ServiceFeeRate, lang: Lang): string {
  return `${rate.bps / 100}% + ${formatNzd(rate.fixed, lang)}`;
}
