// 确认页的费用引用与比对（#3425，ADR 0033 第 5 条发单快照）：Requester
// 停在确认页期间费率排期可能生效，publish 时服务端按当前生效费率重算两
// 项费用，与确认页展示的金额（quotedServiceFee / quotedPaymentFee，分）
// 比对，不一致拦下发布、回确认页提示并展示新金额。金额口径与 Core 写
// 发布快照完全一致（loadCategorySnapshot 的 snapshotOf + publishJob 的
// serviceFeeFor / paymentFeeFor，core/marketplace/jobs.ts），将来 Core 改
// 算法这里跟着改。quoted 值只用于比对，实际收费仍由 Core 按快照算；
// 隐藏字段缺失或非法一律跳过比对照旧发布——这是确认环节的再次确认门，
// 不是校验门（旧确认页、被剥掉字段的请求行为不变）。纯 TS，无 .server
// 依赖：路由的服务端 action 与客户端组件共用。
import {
  effectivePaymentFeeRateOf,
  effectiveServiceFeeRateOf,
  serviceFeeFor,
} from "../core/category";
import { paymentFeeFor } from "../core/payment-fee";
import type { Cents } from "../core/money";
import type { Category, FeeRates } from "../core/ports";

/** 确认页展示的两项费用（分）：Service Fee 与支付手续费。 */
export interface FeeQuote {
  serviceFeeCents: Cents;
  paymentFeeCents: Cents;
}

/**
 * 按 Category 与当时生效的全局费率算确认页的两项费用：费率取值与
 * snapshotOf 同口径（Service Fee 按 feeFollowsGlobal 取全局或自己的，
 * 支付手续费按 paymentFeeMode 取 off / custom / 跟随全局）；支付手续费
 * 的基数是 Job 价格 + Service Fee，与 publishJob 的扣款一致。
 */
export function quoteFees(
  category: Category,
  rates: FeeRates,
  priceCents: Cents,
): FeeQuote {
  const serviceFeeCents = serviceFeeFor(
    priceCents,
    effectiveServiceFeeRateOf(category, rates),
  );
  const paymentFeeCents = paymentFeeFor(
    priceCents + serviceFeeCents,
    effectivePaymentFeeRateOf(category, rates),
  );
  return { serviceFeeCents, paymentFeeCents };
}

/** 非负整数分的字符串（最多 9 位数字）：只认 ASCII 数字，其余不收。 */
const QUOTED_FEE_PATTERN = /^\d{1,9}$/;

function quotedFeeCents(value: FormDataEntryValue | null): Cents | undefined {
  if (typeof value !== "string" || !QUOTED_FEE_PATTERN.test(value)) {
    return undefined;
  }
  return Number.parseInt(value, 10);
}

/**
 * 确认页随 publish 带回的两项费用（分）：两个字段都合法才有值，缺一个、
 * 全缺或任一非法（恶意输入、负数、小数、超长串、File）返回 undefined，
 * 调用方跳过比对照旧发布。
 */
export function readQuotedFees(form: FormData): FeeQuote | undefined {
  const serviceFeeCents = quotedFeeCents(form.get("quotedServiceFee"));
  const paymentFeeCents = quotedFeeCents(form.get("quotedPaymentFee"));
  if (serviceFeeCents === undefined || paymentFeeCents === undefined) {
    return undefined;
  }
  return { serviceFeeCents, paymentFeeCents };
}
