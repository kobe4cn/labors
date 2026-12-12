// 完工说明（Completion Evidence 的 note，GLOSSARY「Completion
// Evidence」）的 Core 层校验（#753）：submitCompletionEvidence 在写库、
// 上传照片之前调用，堵住表单层（app/worker/evidence-form.ts）之外的
// 入口（seed、脚本、其他路由直调 Core）。口径与 Variation 说明
//（variation.ts 的 NOTE_FORBIDDEN_CHARS）相同：非字符串拒、trim 后
// 为空拒、TAB/LF/CR 之外的 C0 控制字符和 DEL 拒——完工说明是多行
// 文本，表单层也放行换行（#753 的决定 A，见该票 sandcastle:decided
// 评论）；与打回理由（acceptance.ts 的 validateRejection，拒 TAB/
// LF/CR、上限 500）不同口径，不要照抄。Core 不设长度上限（长度由
// 表单层管），存储不 trim、不改写。Core 不得比表单严：表单放行的
// 输入在这里抛普通 Error 会在路由冒 500。

/**
 * 说明是自由文本（同 Variation 说明、完工表单的多行输入框）：
 * TAB/LF/CR（缩进与换行）保留，其余 C0 控制字符和 DEL 拒绝。NUL
 * 必须挡掉：PostgreSQL 的 text 和 jsonb 都不接受 NUL。与
 * variation.ts 的 NOTE_FORBIDDEN_CHARS 是同一口径的两份字面量
 *（那份未导出，本票不改 variation.ts）。
 */
const NOTE_FORBIDDEN_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

/**
 * 校验完工说明（外部输入，#753）：必须是 text 为非空（trim 后）文本、
 * 除 TAB/LF/CR 外无控制字符的对象（LocalizedText 的形状）。失败抛
 * 普通 Error（不扩充 EvidenceRejectedCode：这不是照片错误，路由的
 * evidenceRejected 会把该类错误码映射到照片字段）。lang 不校验。
 * 纯校验：不改写、不 trim，存储值由调用方原样保存。调用方在抛错前
 * 不得产生任何副作用（不上传照片、不推进状态）。
 */
export function validateCompletionNote(note: unknown): void {
  if (typeof note !== "object" || note === null) {
    throw new Error("completion note must be an object");
  }
  const text = (note as { text?: unknown }).text;
  if (typeof text !== "string") {
    throw new Error("completion note text must be a string");
  }
  if (text.trim() === "") {
    throw new Error("completion note must not be empty or blank");
  }
  if (NOTE_FORBIDDEN_CHARS.test(text)) {
    throw new Error("completion note must not contain control characters");
  }
}
