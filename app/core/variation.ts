/**
 * Variation（GLOSSARY：Variation，#18）的纯函数：待批准判断与提出时
 * 的输入校验。说明是用户内容，口径照 Job 地址的自由文本字段
 * （app/core/job-address.ts）：trim 后非空、无控制字符、长度上限内；
 * 斜杠、@、非 ASCII 原样放行。后续票在这里加 variationServiceFee、
 * callOutFeeFor、isVariationExpired。
 */
import type { Cents } from "./money";
import { MAX_JOB_PRICE_CENTS } from "./money";
import type { Assignment } from "./ports";

/** Variation 说明（trim 后）的最大长度（含）。 */
export const MAX_VARIATION_NOTE_LENGTH = 1000;

/** C0 控制字符（U+0000–U+001F）和 DEL（U+007F），同 job-address。 */
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

/**
 * 该 Assignment 是否有待批准的 Variation：variations 里只有最后一条
 * 可能是 pending（有待批准项时不能再提）。空数组没有待批准项。
 */
export function hasPendingVariation(assignment: Assignment): boolean {
  return assignment.variations[assignment.variations.length - 1]?.status
    === "pending";
}

/** validateVariationInput 的结果：失败只有 ok: false，不区分原因。 */
export type VariationInputValidation =
  | { ok: true; amount: Cents; note: string }
  | { ok: false };

/**
 * 校验 Worker 提出 Variation 的未受信任输入：金额必须是正整数分、
 * 不超过 MAX_JOB_PRICE_CENTS（复用 Job 价格的上限：单笔追加比整张
 * Job 还贵不是合法业务输入）；说明去掉首尾空白后非空、无控制字符、
 * 长度不超过 MAX_VARIATION_NOTE_LENGTH，返回 trim 后的文本。
 * 纯函数不抛错：不合规返回 { ok: false }，调用方在写库前拒绝。
 */
export function validateVariationInput(
  amount: unknown,
  note: unknown,
): VariationInputValidation {
  if (
    typeof amount !== "number" ||
    !Number.isSafeInteger(amount) ||
    amount <= 0 ||
    amount > MAX_JOB_PRICE_CENTS
  ) {
    return { ok: false };
  }
  if (typeof note !== "string") {
    return { ok: false };
  }
  const trimmed = note.trim();
  if (
    trimmed === "" ||
    trimmed.length > MAX_VARIATION_NOTE_LENGTH ||
    CONTROL_CHARS.test(trimmed)
  ) {
    return { ok: false };
  }
  return { ok: true, amount, note: trimmed };
}
