/**
 * 金额一律用整数 NZD cents 表示，避免浮点误差。
 * 金额字段禁止存小数元或字符串；换算只在展示层做。
 */

export type Cents = number;

/**
 * 单张 Job 价格的上限（含）：NZ$1,000,000。单笔业务里不可能合法的巨额
 * 输入在这一层统一挡下（#168 打回：超限 400 字段错误，不写库、不扣款）。
 * 常量只在 core 这一处定义：表单解析（app/requester/publish-form.ts）与
 * Core 的 publishJob 共用；上限调整时只改这里。
 */
export const MAX_JOB_PRICE_CENTS: Cents = 100_000_000;

/**
 * 校验一个数值是合法的金额：非负安全整数 cents。
 * 非整数、负数抛错，防止脏金额进入账本；不安全整数（超出 ±(2^53-1)）
 * 也抛错——这类数值在双精度浮点里已经不精确（9007199254740992 + 1
 * 还是 9007199254740992），照常入库会静默写错金额。
 */
export function assertCents(n: number): Cents {
  if (!Number.isSafeInteger(n)) {
    throw new Error(`amount must be safe integer cents, got ${n}`);
  }
  if (n < 0) {
    throw new Error(`amount must be >= 0 cents, got ${n}`);
  }
  return n;
}
