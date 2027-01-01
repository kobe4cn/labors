// 驳回待确认裁决的原因字段（#3814，#3673 拆 2/3）：证据页财务确认卡片
// 的驳回表单，服务端校验与前端计数口径共用这一份。原因必填（#3673 决定
// A）：去掉首尾空白后 1～MAX_REJECTION_REASON_LENGTH 字的单行文本。
//
// 规则与 core 的 parseVerdictRejectionReason（app/core/dispute.ts）逐条
// 对齐，而不是照抄 parseBadFaithReasonField：C0 控制字符与 DEL 在 trim
// 之前的原串上就拒。core 对 "原因\n" 这样的原串直接拒；路由层若先 trim
// 再查，会把 trim 后的文本送进 core 放行，同一个输入经页面和直调 core
// 得到两种结果。路由层比 core 严的只有一处：非字符串（键缺失、重复键、
// File）按 required 拒——core 把 undefined 当「不带原因」放行，必填只能
// 在这里挡，路由层校验通过后送进 core 的一定是 trim 后的合法文本。
// 错误码逐个给字段错误，不等 core 拒后再回笼统提示。
// 纯函数、无 .server 依赖。
import { MAX_REJECTION_REASON_LENGTH } from "../core/acceptance";
import {
  CONTROL_CHARS,
  parseStrictText,
  type TextErrorCode,
} from "../core/text-fields";
import type { MessageKey } from "../i18n";

/**
 * 表单原因字段 → core 输入。非字符串一律 required；字符串先在原串上拒
 * 控制字符，再走 parseStrictText（trim 后入库，拒不可见字符与超长）。
 */
export function parseVerdictRejectionReasonField(
  raw: unknown,
): { text: string } | { error: TextErrorCode } {
  if (typeof raw !== "string") {
    return { error: "required" };
  }
  if (CONTROL_CHARS.test(raw)) {
    return { error: "invalidCharacters" };
  }
  return parseStrictText(raw, MAX_REJECTION_REASON_LENGTH);
}

/** 三个错误码共用的文案键。 */
const ERROR_KEYS: Record<TextErrorCode, MessageKey> = {
  required: "operator.disputeEvidence.confirm.rejectReason.error.required",
  invalidCharacters:
    "operator.disputeEvidence.confirm.rejectReason.error.invalidCharacters",
  tooLong: "operator.disputeEvidence.confirm.rejectReason.error.tooLong",
};

export function verdictRejectionReasonErrorKey(code: TextErrorCode): MessageKey {
  return ERROR_KEYS[code];
}

/** 「驳回裁决」按钮不可点的原因：原因为空，或超过上限。 */
export type VerdictRejectionReasonBlock = "empty" | "tooLong";

/**
 * 前端计数与按钮禁用口径：count 是 trim 后的 JS 字符串长度（UTF-16 码
 * 元，同 parseStrictText 的 tooLong 规则），与服务端同一口径，避免「500
 * 字 + 尾随空格」前端挡、服务端放。只判空与超长；控制字符等其余规则
 * 由服务端判，错误回显在表单上。不用原生 maxLength：浏览器会把超长输入
 * 静默截断（#3643）。
 */
export function verdictRejectionReasonGate(reason: string): {
  count: number;
  blockedBy: VerdictRejectionReasonBlock | undefined;
} {
  const count = reason.trim().length;
  if (count === 0) {
    return { count, blockedBy: "empty" };
  }
  if (count > MAX_REJECTION_REASON_LENGTH) {
    return { count, blockedBy: "tooLong" };
  }
  return { count, blockedBy: undefined };
}
