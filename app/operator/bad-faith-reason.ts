// 恶意发起理由字段的共用解析与文案键（#2175，#1324 拆 2/3）：证据页
// 裁决表单与后面的撤销理由表单（#1324 拆 3/3）共用这一套，保证两处
// 提示一致。理由是单行文本：parseStrictText 在路由层一步拒掉 TAB /
// LF / CR 与其他控制字符（错误码逐个给字段错误，不等 core 拒后再回
// 笼统提示）；core 的 parseBadFaithReason（同一上限）留作兜底。
// 纯函数、无 .server 依赖。
import { MAX_REJECTION_REASON_LENGTH } from "../core/acceptance";
import { parseStrictText, type TextErrorCode } from "../core/text-fields";
import type { MessageKey } from "../i18n";

/**
 * 表单理由字段 → core 输入：非字符串（formData.get 拿到 File、重复键
 * 或缺失时 singleString 的 null）按 required 处理，与打回理由同一约定
 *（reject-form）；字符串走 parseStrictText，trim 后入库。
 */
export function parseBadFaithReasonField(
  raw: unknown,
): { text: string } | { error: TextErrorCode } {
  if (typeof raw !== "string") {
    return { error: "required" };
  }
  return parseStrictText(raw, MAX_REJECTION_REASON_LENGTH);
}

/** 三个错误码共用的文案键（撤销子票接同一组，不再各写一份）。 */
const ERROR_KEYS: Record<TextErrorCode, MessageKey> = {
  required: "operator.disputeEvidence.badFaithReason.error.required",
  invalidCharacters:
    "operator.disputeEvidence.badFaithReason.error.invalidCharacters",
  tooLong: "operator.disputeEvidence.badFaithReason.error.tooLong",
};

export function badFaithReasonErrorKey(code: TextErrorCode): MessageKey {
  return ERROR_KEYS[code];
}
