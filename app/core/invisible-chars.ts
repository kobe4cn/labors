// 不可见字符的共享字符类源串（#310，#308 评审事项）：表单文本字段
//（app/core/text-fields.ts，#1131 起表单层与 Core 的 publishJob 共用；
// app/form-text.ts 只是它的再导出）与 Organization 名称
//（app/core/organization.ts）各自从这些源串拼出自己的正则——同一种
// 校验全仓只有一份，两边的拦截范围对齐、例外各自保留（#310 第 2 项
// C）。源串放进字符类 [...] 里用，不含方括号与 g / u 标志；写法用
// \\uXXXX 转义，文件里不出现字面量的不可见字符。依赖方向只能
// form → core（app/core 不 import app/form-text 一类的表单模块）。

/**
 * 双向控制符：U+202A–U+202E（覆盖 / 嵌入 / 弹出）与 U+2066–U+2069
 * （isolate）。渲染时改变文字方向，能骗过肉眼审查，两边一律拒绝。
 */
export const BIDI_CONTROL = "\\u202a-\\u202e\\u2066-\\u2069";

/**
 * 双向标记 LRM / RLM / ALM（U+200E / U+200F / U+061C）：阿拉伯文、
 * 希伯来文与拉丁文混排需要。Organization 名称一律拒绝；发布表单夹在
 * 文本中间放行（#310 第 2 项 C 的例外）。
 */
export const BIDI_MARKS = "\\u200e\\u200f\\u061c";

/**
 * 零宽字符：U+200B 零宽空格、U+2060 词连接符、U+FEFF BOM。不可见但
 * 参与匹配，能拼出肉眼分不出的同名。U+FEFF 位于串首时会被 JS trim 当
 * 空白去掉，查 trim 之前的原串才拦得住。
 */
export const ZERO_WIDTH = "\\u200b\\u2060\\ufeff";

/**
 * 零宽连接符 ZWNJ / ZWJ（U+200C / U+200D）：emoji ZWJ 序列、波斯文 /
 * 天城文的拼写需要（#227 放行）。Organization 名称一律拒绝；发布表单
 * 只在夹在两个可见字符中间时放行（app/core/text-fields.ts 另判位置，
 * #310 决定 2a）。
 */
export const ZERO_WIDTH_JOINERS = "\\u200c\\u200d";

/**
 * 不可见格式字符（#310 第 1 项 A）：U+00AD 软连字符、U+2061–U+2064
 * （不可见数学算符）、U+3164 / U+115F（谚文 / 初声填充）、U+2028 /
 * U+2029（行 / 段分隔符）。在标题、描述、名称这类文本里没有正当用
 * 途，两边一律拒绝。U+2028 / U+2029 是 JS trim 认识的空白：首尾的会
 * 被 trim 掉，只有夹在中间的才留在判定值里（#310 决定 3a：在 trim
 * 之后检查）。
 */
export const INVISIBLE_FORMATTING =
  "\\u00ad\\u2061-\\u2064\\u3164\\u115f\\u2028\\u2029";
