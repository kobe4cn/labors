// Member 使用 Organization 共享付款方式的单张上限（#865，ADR 0010
// 「Member 使用共享付款方式的权限」）的纯校验：输入是将来组织管理页
// 的表单值（字符串），按不可信处理。不改数据库语义——授权与清空只
// 走 setOrganizationMemberPaymentLimit 一个入口（见 ports/organization.ts）。

import { serviceFeeFor } from "./category";
import { paymentFeeFor } from "./payment-fee";
import { MAX_JOB_PRICE_CENTS } from "./money";
import type { Cents } from "./money";
import type { OrganizationMember, ServiceFeeRate } from "./ports";

/**
 * 单张上限的最大值（含）：2 × MAX_JOB_PRICE_CENTS（Job 价格顶格时，
 * 加上不超过价格 100% 的 Service Fee，单张合法总额不会超过它；同时
 * 挡住超长值）。选 2 × 而不是更大上界是 #865 上已拍板的局部取舍。
 */
export const MAX_PAYMENT_LIMIT_CENTS: Cents = 2 * MAX_JOB_PRICE_CENTS;

/**
 * 上限只认 ASCII 数字串，第一位 1–9：正则不带 u 标志时 [0-9] 只认
 * ASCII 数字，全角数字等近形字符一律不合法（同 organization.ts 的
 * NZBN / GST 号）。
 */
const LIMIT_DIGITS = /^[1-9][0-9]*$/;

/**
 * 数字串长度上限：12 位。MAX_PAYMENT_LIMIT_CENTS 是 9 位（200_000_000），
 * 上限之内的合法值远用不到 12 位；长度关卡先挡掉超长值（如 10k 字符），
 * 也保证 Number(raw) 落在安全整数范围内、无损解析。
 */
const MAX_LIMIT_DIGITS = 12;

/**
 * 解析表单值形态的单张上限：只接受字符串 "1".."MAX_PAYMENT_LIMIT_
 * CENTS"（首尾空白、前导零、小数、指数、全角数字、非字符串一律
 * undefined）。不 import organization.ts（避免循环依赖）：把
 * undefined 转成错误（400，不写库）由门面负责。
 */
export function parsePaymentLimitCents(raw: unknown): Cents | undefined {
  if (typeof raw !== "string" || raw.length > MAX_LIMIT_DIGITS) {
    return undefined;
  }
  if (!LIMIT_DIGITS.test(raw)) {
    return undefined;
  }
  const cents = Number(raw);
  return cents <= MAX_PAYMENT_LIMIT_CENTS ? cents : undefined;
}

/**
 * 按新价算的「Job 价格 + Service Fee + 支付手续费」总额是否超过单张
 * 上限（#867 加价、#2351 Top-up 补付共用一个口径，与发布一致；#2964
 * 起补上支付手续费，ADR 0033 §6）：支付手续费按两项合计为基数算，
 * 费率为 undefined（旧 Job 的快照没有这个键）按 0；恰好等于上限不算
 * 超；limitCents 为 undefined 表示不限额。
 */
export function exceedsPaymentLimit(
  newPrice: Cents,
  serviceFeeRate: ServiceFeeRate,
  limitCents: Cents | undefined,
  paymentFeeRate?: ServiceFeeRate,
): boolean {
  if (limitCents === undefined) {
    return false;
  }
  const fee = serviceFeeFor(newPrice, serviceFeeRate);
  const paymentFee = paymentFeeFor(newPrice + fee, paymentFeeRate);
  return newPrice + fee + paymentFee > limitCents;
}

/** canPayTopUp 只看 Top-up 的这几个键（TopUp 结构上满足）。 */
export type TopUpPaymentScope =
  | { kind: "variation" }
  | { kind: "price_change"; newPrice: Cents };

/**
 * 谁能付（以及放弃）这笔 Top-up（#2351，#2172 人的决定「谁有权发起这笔
 * 补付，谁就能付」，ADR 0010）：
 * - member 为 undefined：个人名下的单，归属已由调用方校验 → 放行；
 * - 成员身份不属于这张单的 Organization → 拦下（防调用方传错）；
 * - Variation：任何 Member 都可以批准，也就都能付；
 * - Price Change：admin 不限额；没有上限键的普通 Member 不能；有上限
 *   的按新价重算的总额判（stale 的补付同样按 newPrice）。
 * Job 没有 Category 快照时费率无从取，按不能付处理，不抛。
 * member 必须是调用方每次现查的成员行，不能来自表单。
 */
export function canPayTopUp(
  member: OrganizationMember | undefined,
  topUp: TopUpPaymentScope,
  job: {
    requesterId: string;
    category?: {
      serviceFeeRate: ServiceFeeRate;
      paymentFeeRate?: ServiceFeeRate;
    };
  },
): boolean {
  if (member === undefined) {
    return true;
  }
  if (member.orgId !== job.requesterId) {
    return false;
  }
  if (topUp.kind === "variation" || member.role === "admin") {
    return true;
  }
  // 键不存在即未授权；键在但值是 undefined 同样按未授权，绝不能落到
  // exceedsPaymentLimit 的「undefined = 不限额」。
  const limitCents = member.paymentLimitCents;
  if (limitCents === undefined || job.category === undefined) {
    return false;
  }
  return !exceedsPaymentLimit(
    topUp.newPrice,
    job.category.serviceFeeRate,
    limitCents,
    job.category.paymentFeeRate,
  );
}
