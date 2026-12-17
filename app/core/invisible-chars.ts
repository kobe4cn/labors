// 不可见字符的共享字符类源串（#310，#308 评审事项）：表单文本字段
//（app/core/text-fields.ts，#1131 起表单层与 Core 的 publishJob 共用；
// app/form-text.ts 只是它的再导出）与 Organization 名称
//（app/core/organization.ts）各自从这些源串拼出自己的正则——同一种
// 校验全仓只有一份，两边的拦截范围对齐、例外各自保留（#310 第 2 项
// C）。源串放进字符类 [...] 里用，不含方括号与 g / u 标志；唯一的
// 例外是 tag 字符（INVISIBLE_TAG_CHARS）：它是第 14 辅助平面字符的
// 代理对片段，要用 | 拼在字符类外面（见其注释）。写法用 \\uXXXX
// 转义，文件里不出现字面量的不可见字符。依赖方向只能 form → core
//（app/core 不 import app/form-text 一类的表单模块）。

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
 * 不可见格式字符（#310 第 1 项 A；#1676 补 U+034F / U+180E /
 * U+17B4–U+17B5 / U+FFA0）：U+00AD 软连字符、U+2061–U+2064（不可见
 * 数学算符）、U+3164 / U+115F（谚文 / 初声填充）、U+2028 / U+2029
 * （行 / 段分隔符）、U+034F（组合字形连接符）、U+180E（蒙古文元音
 * 分隔符）、U+17B4–U+17B5（高棉文不发音元音）、U+FFA0（半角谚文
 * 填充）。在标题、描述、名称这类文本里没有正当用途，一律拒绝。
 * U+2028 / U+2029 是 JS trim 认识的空白：首尾的会被 trim 掉，只有
 * 夹在中间的才留在判定值里（#310 决定 3a：在 trim 之后检查）。emoji
 * 要用的变体选择符 U+FE0E / U+FE0F 不在集内，也不写成 U+FE00–U+FE0F
 * 区间——那会把 emoji 要用的 U+FE0F 一起拒掉。
 */
export const INVISIBLE_FORMATTING =
  "\\u00ad\\u2061-\\u2064\\u3164\\u115f\\u2028\\u2029\\u034f\\u180e\\u17b4-\\u17b5\\uffa0";

/**
 * tag 字符（#1676）：U+E0001 与 U+E0020–U+E007F（Unicode tag
 * characters，已废弃的语言标记与可用来夹带不可见内容的字符）。位于
 * 第 14 辅助平面，UTF-16 里是代理对 U+DB40 + U+DC01 / U+DC20–U+DC7F
 * ——源串因此是「代理对片段」，匹配的是两段码元的序列，不能塞进
 * 字符类 [...]：把前导代理 \udb40 单独放进字符类会命中一切
 * U+E0100–U+E01EF（表意文字变体选择符）的前半，把它们也拒掉，超出
 * #1676 的范围。也不写成 \u{E0001}：现有正则不带 u 标志（见
 * app/core/text-fields.ts 的 ZWJ 位置判定），不带 u 时 \u{E0001}
 * 放进字符类会命中字母 u 等字符、误伤正常文字，放在类外则只匹配
 * 字面串、拦不住 tag 字符。使用处用 | 拼在字符类外面。emoji 要用的变体选择符 U+FE0E / U+FE0F 不在范围内。
 *
 * 地区旗 emoji 因此会被拒（#1513 的决定，不是 bug）：如英格兰旗
 * U+1F3F4 加 tag 序列 U+E0067 U+E0062 U+E0065 U+E006E U+E0067 加结尾
 * U+E007F，tag 字符全落在 U+E0020–U+E007F 里，会被所有接这份清单的
 * 文字校验（表单文字、名称、流水号、户名等）拒绝——tag 字符一律拒，
 * 不为旗帜 emoji 开例外。区域指示符旗帜（如 🇳🇿，U+1F1F3 U+1F1FF）不
 * 含 tag 字符，不受影响。
 */
export const INVISIBLE_TAG_CHARS =
  "\\udb40[\\udc01\\udc20-\\udc7f]";
