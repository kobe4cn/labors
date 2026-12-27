// 文本字段的共用判定（#320 从 app/requester/publish-form.ts 抽出，#1131
// 从 app/form-text.ts 下沉到 core）：发布页的标题 / 描述、Worker 的完工
// 说明与 Core 的 publishJob 共用同一份 required → invalidCharacters →
// tooLong 规则，同一种错误码全仓只有一种判定（PROJECT.md「安全与部署
// 约定」的「同一种校验全仓只有一份」）。纯函数、无 .server 依赖：表单
// 解析、Core 命令与测试直接调，返回 trim 后的入库值。依赖方向只允许
// form → core：app/form-text.ts 只再导出这里的内容，调用方不用改。
import {
  BIDI_CONTROL,
  BIDI_MARKS,
  INVISIBLE_FORMATTING,
  INVISIBLE_TAG_CHARS,
  ZERO_WIDTH,
  ZERO_WIDTH_JOINERS,
} from "./invisible-chars";

export type TextErrorCode = "required" | "invalidCharacters" | "tooLong";

// 长度按 JS 字符串长度（UTF-16 码元）计：emoji 等增补平面字符算 2。
// 前端加 maxLength 只是体验提示，边界在服务端这里。表单解析与 Core 的
// publishJob 用同一对上限（#1131）。
export const MAX_TITLE_LENGTH = 120;
export const MAX_DESCRIPTION_LENGTH = 2000;

/**
 * C0 控制字符（U+0000–U+001F）与 DEL：单行文本（标题等）一律拒绝。
 * 导出给「可以为空、但含控制字符就拒」的字段先查原串再用（#3194 的
 * note）：parseText 的判空先剥不可见再 trim，纯控制空白（" \t "）
 * 到不了下面的控制字符检查，这类字段要在 trim 之前用这份正则先拒。
 */
export const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
/** 自由文本（描述、完工说明）：TAB/LF/CR（缩进与换行）保留，其余拒绝。 */
const CONTROL_CHARS_KEEP_TAB_NEWLINE =
  /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
/**
 * 不可见或非法字符（#288；字符类 #310 起从 app/core/invisible-chars.ts
 * 的共享常量拼出，与 Organization 名称对齐）：C1 控制字符、双向覆盖 /
 * isolate、零宽字符（不含 U+200C / U+200D，见下）、不可见格式字符
 *（软连字符、不可见算符、谚文填充、U+2028 / U+2029，#310 第 1 项 A）
 * 与 U+FFFD（非法 UTF-8 字节经表单解码后的落点），#1676 起再加 tag
 * 字符（INVISIBLE_TAG_CHARS 是代理对片段，用 | 拼在字符类外面）。
 * 判定在 trim 后的值
 * 上：开头的 U+FEFF 被 JS trim 当空白去掉，不在这里拦；U+2028 /
 * U+2029 同理（#310 决定 3a：只在 trim 之后查）。LRM / RLM / ALM 与
 * 夹在文本中间的 U+200C / U+200D 放行（#227 / #310 第 2 项 C 的例外，
 * 位置另判）。单独的代理字符另用 isWellFormed 挡（走 HTTP 表单时已变
 * 成 U+FFFD，直调时靠它兜住）。
 */
const INVISIBLE_OR_INVALID = new RegExp(
  `[\\u0080-\\u009f${BIDI_CONTROL}${ZERO_WIDTH}${INVISIBLE_FORMATTING}\\ufffd]|${INVISIBLE_TAG_CHARS}`,
);

/**
 * 判空专用（#289）的不可见字符剥离集：C1、双向覆盖 / isolate / 标记
 *（含 LRM / RLM / ALM）、零宽（U+200B–U+200D）与 U+FEFF。与
 * INVISIBLE_OR_INVALID 差两处：多含 U+200C / U+200D / LRM / RLM / ALM
 *——它们夹在文本中间放行（#227 决定），但只剩它们时同样显示成空字段，
 * 按 required 处理；不含 U+FFFD（非法 UTF-8 的替换字符，继续报
 * invalidCharacters）与 #310 新增的不可见格式字符（决定 1a：只剩软连
 * 字符一类时报 invalidCharacters，不按 required）。带 g 标志整体剥掉，
 * 只用 .replace()、不做 .test()（g 标志的 lastIndex 会串状态），所以
 * 与 INVISIBLE_OR_INVALID 分开成两个正则。
 */
const INVISIBLE_FOR_EMPTY = new RegExp(
  `[\\u0080-\\u009f${BIDI_CONTROL}${BIDI_MARKS}${ZERO_WIDTH}${ZERO_WIDTH_JOINERS}]`,
  "g",
);

/**
 * 零宽连接符的位置判定（#310 决定 2a）：U+200C / U+200D 只有前后都
 * 紧挨可见字符（夹在文本中间）才放行——emoji ZWJ 序列里 U+200D 前后
 * 的码元是代理对的一半，不在下面这个「空白或不可见」字符类里，不受
 * 影响（所以字符类逐个列出、不用 \p{…}、不带 u 标志）。位于开头 /
 * 结尾，或紧挨空白、任何不可见字符（含 LRM 一类例外字符）时一律报
 * invalidCharacters。两条都在 trim 后的 text 上跑、不带 g。
 */
const JOINER_AT_EDGE = new RegExp(
  `^[${ZERO_WIDTH_JOINERS}]|[${ZERO_WIDTH_JOINERS}]$`,
);
const BLANK_OR_INVISIBLE =
  `[\\s\\u0080-\\u009f${BIDI_CONTROL}${BIDI_MARKS}${ZERO_WIDTH}${ZERO_WIDTH_JOINERS}${INVISIBLE_FORMATTING}\\ufffd]`;
const JOINER_NEXT_TO_BLANK_OR_INVISIBLE = new RegExp(
  `${BLANK_OR_INVISIBLE}[${ZERO_WIDTH_JOINERS}]|[${ZERO_WIDTH_JOINERS}]${BLANK_OR_INVISIBLE}`,
);

function parseText(
  raw: string,
  maxLength: number,
  controlChars: RegExp,
): { text: string } | { error: TextErrorCode } {
  // 类型外的值（非字符串，#1131）：表单层拿到的永远是字符串，Core 的
  // publishJob 会被绕过表单的调用方直接调——不挡的话下面的 .replace 抛
  // TypeError 冒成 500。按 required 拒绝；Symbol 同样走这一关，不会被
  // 隐式转字符串。
  if (typeof raw !== "string") {
    return { error: "required" };
  }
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
    JOINER_AT_EDGE.test(text) ||
    JOINER_NEXT_TO_BLANK_OR_INVISIBLE.test(text) ||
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
