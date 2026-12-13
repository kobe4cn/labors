// 抢单表单回传的期望价格（#751 之三，#855）：Worker 详情页把展示价格
// （整数分）放进 hidden input 提交，action 在调 grab 前解析。Core 的
// claimJob 用严格的 !== 比价（#854），这里必须产出 number 型 Cents——
// 传字符串会永远 priceChanged；值本身先校验，不把表单里的任意串送进
// assertCents（它对非法值抛错，是给程序内部金额兜底的）。
import { assertCents, MAX_JOB_PRICE_CENTS, type Cents } from "./money";

/**
 * 只接受 ASCII 十进制整数（无前导零、无 + / 空白 / 小数点 / 科学计数 /
 * 十六进制前缀），前导零单独判非法是 #855 的局部取舍：合法的 hidden
 * input 由 String(priceCents) 生成，不会带前导零。
 */
const EXPECTED_PRICE_PATTERN = /^(0|[1-9][0-9]*)$/;

/** 长度上限先挡超长串（也挡掉所有 16 位以上、超出 2^53 精度的数字）。 */
const MAX_EXPECTED_PRICE_LENGTH = 15;

/**
 * 解析抢单表单的 expectedPrice（外部输入）：合法返回整数分 Cents，
 * 缺失或非法返回 null（路由据此回 400，不回显输入）。不用
 * parseNzdToCents——表单里是整数分不是元，小数形态一律非法。
 */
export function parseExpectedPriceCents(input: unknown): Cents | null {
  if (typeof input !== "string") {
    return null;
  }
  if (
    input.length > MAX_EXPECTED_PRICE_LENGTH ||
    !EXPECTED_PRICE_PATTERN.test(input)
  ) {
    return null;
  }
  // 到这里只剩 ≤15 位的纯数字串，Number 转换无精度损失；安全整数与
  // 单张上限仍逐个判（防御性顺序照实现指引，不依赖长度推断）。
  const cents = Number(input);
  if (!Number.isSafeInteger(cents) || cents > MAX_JOB_PRICE_CENTS) {
    return null;
  }
  return assertCents(cents);
}
