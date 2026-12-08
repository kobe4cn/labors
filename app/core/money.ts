/**
 * 金额一律用整数 NZD cents 表示，避免浮点误差。
 * 金额字段禁止存小数元或字符串；换算只在展示层做。
 */

export type Cents = number;

/**
 * 校验一个数值是合法的金额：非负整数 cents。
 * 非整数或负数抛错，防止脏金额进入账本。
 */
export function assertCents(n: number): Cents {
  if (!Number.isInteger(n)) {
    throw new Error(`amount must be integer cents, got ${n}`);
  }
  if (n < 0) {
    throw new Error(`amount must be >= 0 cents, got ${n}`);
  }
  return n;
}
