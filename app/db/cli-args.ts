// 一次性运维命令（db:restore-check、db:refund-backfill 等 *-main.ts）共用
// 的参数解析 helper：兄弟模块里一样的校验骨架只留一份，改约束时不会只
// 改到其中一个入口。

/**
 * 十进制正整数，无前导零、无符号、只认 ASCII 数字（全角数字、空白、
 * 小数、科学计数法都不收）。两条约束：
 *
 * - 最多 18 位：这些参数要和 PostgreSQL 的 bigint 列（ledger_entries.seq、
 *   金额分）比较，18 位十进制一定落在 bigint 范围（约 9.22e18）内，不会
 *   把越界值递给 pg 再由它报错。
 * - 解析成 JS number 后必须是安全整数（≤ 2^53 − 1）：更大的值会静默
 *   丢精度，按错的 seq 统计、按错的金额补录比直接报用法更危险。
 */
const POSITIVE_INTEGER_PATTERN = /^[1-9][0-9]{0,17}$/;

/** 合法时返回该正整数，否则返回 undefined（由调用方打用法文案）。 */
export function parsePositiveInteger(value: string): number | undefined {
  if (!POSITIVE_INTEGER_PATTERN.test(value)) return undefined;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : undefined;
}
