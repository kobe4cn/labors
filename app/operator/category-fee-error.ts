// Category 页费率字段的报错文案（#3809，FEE-016）。编辑页与新建页的 action
// 走同一套错误码（category-form 的 parseAmount 只回 invalid / outOfRange），
// 两页共用这一份映射。
import { t } from "../i18n";
import type { Lang } from "../i18n";
import type {
  CategoryErrorCode,
  CategoryField,
  CategoryPaymentFeeField,
} from "./category-form";

/**
 * 费率字段（服务费 / 支付手续费的比例与固定额）超出上限时的报错：写明上限，
 * 复用费率页已有的两条文案（operator.feeRates.error.*OutOfRange，不新增
 * 字典键）。那两条写死的 30% / NZ$10 与 MAX_FEE_RATE_BPS /
 * MAX_FEE_RATE_FIXED_CENTS 一致，由 Category 编辑页的渲染测试守着。
 *
 * 只管 outOfRange：格式错误（invalid）与上限无关，不在这里处理。不是费率
 * 字段、或错误码不是 outOfRange 时返回 undefined，由调用方按原有规则取文案。
 */
export function feeRateOutOfRangeText(
  lang: Lang,
  field: CategoryField | CategoryPaymentFeeField,
  code: CategoryErrorCode | undefined,
): string | undefined {
  if (code !== "outOfRange") {
    return undefined;
  }
  switch (field) {
    case "feePercent":
    case "paymentFeePercent":
      return t(lang, "operator.feeRates.error.percentOutOfRange");
    case "feeFixed":
    case "paymentFeeFixed":
      return t(lang, "operator.feeRates.error.fixedOutOfRange");
    default:
      return undefined;
  }
}
