// Requester 发起 Warranty Claim 的说明字段解析（#1542）：Core 的
// validateClaimDescription 抛普通 Error（路由不先挡会冒成 500），而且拒绝
// TAB/LF/CR——说明按单行文本用 parseStrictText，输入框也是单行。失败
// 结果只带固定错误码，不回显提交值（说明是用户内容，可能含隐私；调用方
// 同样不得把表单内容写进日志）。
import { MAX_CLAIM_DESCRIPTION_LENGTH } from "../core/warranty-claim";
import { parseStrictText, type TextErrorCode } from "../form-text";

export type ClaimDescriptionError = Extract<
  TextErrorCode,
  "required" | "invalidCharacters" | "tooLong"
>;

/**
 * 表单的 description 条目 → 说明原文。类型外的值（File 条目、缺失的
 * null，#1131）按 required 拒绝，不交给 Core 的字符串方法去抛 TypeError。
 */
export function parseClaimDescription(
  raw: unknown,
): { text: string } | { error: ClaimDescriptionError } {
  if (typeof raw !== "string") {
    return { error: "required" };
  }
  return parseStrictText(raw, MAX_CLAIM_DESCRIPTION_LENGTH);
}
