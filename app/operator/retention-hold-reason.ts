// 「调查中，暂停删除」标记的原因（#2650，15c/15）：Operator 在 Worker
// 详情页填的单行文本，与 parseRejectionReason（identity-review）同一
// 口径——复用 text-fields 的 parseStrictText，trim 后必填、不含控制字
// 符与不可见字符。上限独立成常量：数值与打回理由的
// MAX_REJECTION_REASON_LENGTH 一致（500），但语义是两件事，不共用。
// 原因可能含个人信息（ADR 0021：日志不打敏感信息），不进日志，只在
// 页面回显 Operator 填的原文。
import { parseStrictText, type TextErrorCode } from "../core/text-fields";

/** 标记原因的长度上限（UTF-16 码元），与打回理由同一数值（500）。 */
export const MAX_RETENTION_HOLD_REASON_LENGTH = 500;

/** 判定结果：text 是 trim 后的入库值（原因照 trim 后保存）。 */
export type ParsedRetentionHoldReason =
  | { text: string }
  | { error: TextErrorCode };

/**
 * 标记原因：trim 后必须非空、不超过 MAX_RETENTION_HOLD_REASON_LENGTH，
 * 且不含控制字符与不可见字符（parseStrictText 的判定）。非字符串一律
 * 按 required 拒绝，不隐式转字符串。
 */
export function parseRetentionHoldReason(
  raw: unknown,
): ParsedRetentionHoldReason {
  if (typeof raw !== "string") {
    return { error: "required" };
  }
  return parseStrictText(raw, MAX_RETENTION_HOLD_REASON_LENGTH);
}
