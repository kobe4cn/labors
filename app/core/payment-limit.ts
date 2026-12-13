// Member 使用 Organization 共享付款方式的单张上限（#865，ADR 0010
// 「Member 使用共享付款方式的权限」）的纯校验：输入是将来组织管理页
// 的表单值（字符串），按不可信处理。不改数据库语义——授权与清空只
// 走 setOrganizationMemberPaymentLimit 一个入口（见 ports/organization.ts）。

import { MAX_JOB_PRICE_CENTS } from "./money";
import type { Cents } from "./money";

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