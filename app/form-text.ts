// 表单文本字段的共用判定（#320 从 app/requester/publish-form.ts 抽出）：
// 发布页的标题 / 描述与 Worker 的完工说明共用同一份 required →
// invalidCharacters → tooLong 规则，同一种错误码全仓只有一种判定
//（PROJECT.md「安全与部署约定」的「同一种校验全仓只有一份」）。纯函数、
// 无 .server 依赖：路由 action 与测试直接调，返回 trim 后的入库值。
export type TextErrorCode = "required" | "invalidCharacters" | "tooLong";

/** C0 控制字符（U+0000–U+001F）与 DEL：单行文本（标题等）一律拒绝。 */
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
/** 自由文本（描述、完工说明）：TAB/LF/CR（缩进与换行）保留，其余拒绝。 */
const CONTROL_CHARS_KEEP_TAB_NEWLINE =
  /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
/**
 * 不可见或非法字符（#288）：C1 控制字符、双向覆盖 / isolate、零宽字符、
 * U+FEFF 与 U+FFFD（非法 UTF-8 字节经表单解码后的落点）。零宽字符逐个
 * 列出，不写成区间——U+200C / U+200D（ZWNJ / ZWJ）夹在文本中间放行
 *（#227 的决定：emoji ZWJ 序列合法）。判定在 trim 后的值上：开头的
 * U+FEFF 被 JS trim 当空白去掉，不在这里拦。单独的代理字符另用
 * isWellFormed 挡（走 HTTP 表单时已变成 U+FFFD，直调时靠它兜住）。
 */
const INVISIBLE_OR_INVALID =
  /[\u0080-\u009f\u202a-\u202e\u2066-\u2069\u200b\u2060\ufeff\ufffd]/;

/**
 * 判空专用（#289）的不可见字符剥离集：C1、双向覆盖 / isolate / 标记
 *（含 LRM / RLM / ALM）、零宽（U+200B–U+200D）与 U+FEFF。与
 * INVISIBLE_OR_INVALID 差两处：多含 U+200C / U+200D / LRM / RLM / ALM
 *——它们夹在文本中间放行（#227 决定），但只剩它们时同样显示成空字段，
 * 按 required 处理；不含 U+FFFD（非法 UTF-8 的替换字符，继续报
 * invalidCharacters）。带 g 标志整体剥掉，只用 .replace()、不做 .test()
 *（g 标志的 lastIndex 会串状态），所以与 INVISIBLE_OR_INVALID 分开成
 * 两个正则。
 */
const INVISIBLE_FOR_EMPTY =
  /[\u0080-\u009f\u202a-\u202e\u2066-\u2069\u200e\u200f\u061c\u200b-\u200d\u2060\ufeff]/g;

function parseText(
  raw: string,
  maxLength: number,
  controlChars: RegExp,
): { text: string } | { error: TextErrorCode } {
  // #289：先剥掉不可见字符再 trim 判空——只剩零宽 / C1 / bidi 一类不可见
  // 字符时按 required 处理，不出现「列表里显示成空标题」的记录。先剥再
  // trim 才能判出「U+200B + 空格 + U+200B」这类组合（trim() 不去 U+0085，
  // C1 只能靠剥离）。剥离只用于判空：返回的 text 保持原样（trim 后）。
  if (raw.replace(INVISIBLE_FOR_EMPTY, "").trim() === "") {
    return { error: "required" };
  }
  const text = raw.trim();
  // 控制字符在产生副作用前拒绝（#168 打回 2）：NUL 等进 Postgres 会
  // invalid byte sequence 500。长度按 JS 字符串长度（UTF-16 码元）计，
  // 与入库值一致；每个字段只报一个错误。
  if (
    controlChars.test(text) ||
    INVISIBLE_OR_INVALID.test(text) ||
    !text.isWellFormed()
  ) {
    return { error: "invalidCharacters" };
  }
  if (text.length > maxLength) {
    return { error: "tooLong" };
  }
  return { text };
}

/** 单行文本（标题一类）：所有控制字符（含 TAB/LF/CR）都拒绝。 */
export function parseStrictText(
  raw: string,
  maxLength: number,
): { text: string } | { error: TextErrorCode } {
  return parseText(raw, maxLength, CONTROL_CHARS);
}

/** 自由文本（描述、完工说明）：TAB/LF/CR 保留，其余同 parseStrictText。 */
export function parseFreeText(
  raw: string,
  maxLength: number,
): { text: string } | { error: TextErrorCode } {
  return parseText(raw, maxLength, CONTROL_CHARS_KEEP_TAB_NEWLINE);
}
