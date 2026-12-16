// 共用的恶意输入用例集（#119，类别照 #98）：处理不可信输入的校验函数
// 都用这一份用例测试，不要再在各模块的测试里抄一套（PROJECT.md「测试」
// 与「安全与部署约定（属于编码规范）」的「同一种校验全仓只有一份」）。
// 文件名不带 .test：vitest 的 include 和门槛的 testFile 正则都按
// *.test.* / *.spec.* 识别测试文件，这个文件只是被测试文件 import。
import { randomUUID } from "node:crypto";

/** 一条恶意输入用例：label 写清楚输入长什么样，供 it.each 输出可读的用例名。 */
export interface MaliciousCase<T> {
  label: string;
  value: T;
}

/**
 * C0 控制字符和 DEL：单独出现、夹在 `/` 和 `/evil.com` 之间（路径场景），
 * 以及夹在合法手机号中间（#114：手机号只去 U+0020 普通空格，其他空白
 * 一律拒绝——这五种 `\s` 字符的手机号形态防的是 `\s+` 式剥空白的回归；
 * NUL、DEL 不是 `\s`，单独和路径形态已够）。
 */
export const controlChars: readonly MaliciousCase<string>[] = [
  { label: "TAB（单独）", value: "\t" },
  { label: "LF（单独）", value: "\n" },
  { label: "CR（单独）", value: "\r" },
  { label: "NUL（单独）", value: "\u0000" },
  { label: "VT（单独）", value: "\u000B" },
  { label: "FF（单独）", value: "\u000C" },
  { label: "DEL（单独）", value: "\u007F" },
  { label: "TAB 夹在路径里 /<TAB>/evil.com", value: "/\t/evil.com" },
  { label: "LF 夹在路径里 /<LF>/evil.com", value: "/\n/evil.com" },
  { label: "CR 夹在路径里 /<CR>/evil.com", value: "/\r/evil.com" },
  { label: "NUL 夹在路径里 /<NUL>/evil.com", value: "/\u0000/evil.com" },
  { label: "VT 夹在路径里 /<VT>/evil.com", value: "/\u000B/evil.com" },
  { label: "FF 夹在路径里 /<FF>/evil.com", value: "/\u000C/evil.com" },
  { label: "DEL 夹在路径里 /<DEL>/evil.com", value: "/\u007F/evil.com" },
  { label: "TAB 夹在手机号里 021<TAB>0000001", value: "021\t0000001" },
  { label: "LF 夹在手机号里 021<LF>0000001", value: "021\n0000001" },
  { label: "CR 夹在手机号里 021<CR>0000001", value: "021\r0000001" },
  { label: "VT 夹在手机号里 021<VT>0000001", value: "021\u000B0000001" },
  { label: "FF 夹在手机号里 021<FF>0000001", value: "021\u000C0000001" },
];

/** 反斜杠和斜杠组合：反斜杠会被 WHATWG URL 当斜杠，`//` 开头是协议相对外站。 */
export const slashBackslash: readonly MaliciousCase<string>[] = [
  { label: "斜杠+反斜杠 /\\", value: "/\\" },
  { label: "双反斜杠 \\\\", value: "\\\\" },
  { label: "双斜杠 //", value: "//" },
];

/** 协议和 @ 形式：@ 只在 URL 从 // 开始时才参与 host/userinfo 解析。 */
export const protocolAndAt: readonly MaliciousCase<string>[] = [
  { label: "https://", value: "https://" },
  { label: "javascript:", value: "javascript:" },
  { label: "路径里的 @ /@evil", value: "/@evil" },
  { label: "协议相对 + @ //@evil", value: "//@evil" },
  { label: "userinfo @ //user@evil.com", value: "//user@evil.com" },
  { label: "绝对 URL + userinfo https://user@evil.com", value: "https://user@evil.com" },
];

/** 非 ASCII 近形字符：肉眼像斜杠 / 反斜杠，但不是 ASCII 的那个字符。 */
export const nonAsciiLookalikes: readonly MaliciousCase<string>[] = [
  { label: "全角斜杠 ／（单独）", value: "／" },
  { label: "路径里的全角斜杠 /／evil.com", value: "/／evil.com" },
  { label: "除号斜杠 ∕（单独）", value: "∕" },
  { label: "路径里的除号斜杠 /∕evil.com", value: "/∕evil.com" },
  { label: "全角反斜杠 ＼（单独）", value: "＼" },
  { label: "路径里的全角反斜杠 /＼evil.com", value: "/＼evil.com" },
];

/**
 * 全角数字等数字近形字符（#184）：肉眼像号码，但不是 ASCII 数字——
 * 只认 ASCII 数字的校验（NZBN、GST 号）必须挡下。不并入
 * allMaliciousStrings：地址等自由文本字段合法放行非 ASCII 字符。
 */
export const fullWidthDigits: readonly MaliciousCase<string>[] = [
  { label: "全角数字 13 位 １２３４５６７８９０１２３", value: "１２３４５６７８９０１２３" },
  { label: "开头夹全角数字 0１２３４５６７８９０１２", value: "0１２３４５６７８９０１２" },
  { label: "全角数字 9 位 １２３４５６７８９", value: "１２３４５６７８９" },
  // 全角小数点：金额一类「数字 + 小数点」的输入里冒充 ASCII 的「.」（#170）。
  { label: "全角数字带全角小数点 １５０．５０", value: "１５０．５０" },
];

/**
 * 不可见与双向控制字符、单独代理字符（#249）：C0 / DEL 之外肉眼审查
 * 会漏的字符——C1 与双向控制在渲染时不可见或改变方向（能冒充、混淆
 * 展示出来的名称），零宽字符不可见但参与匹配，单独代理会被
 * PostgreSQL 静默存成 U+FFFD。名称一类展示型字段必须拒。不并入
 * allMaliciousStrings：跟 fullWidthDigits 一样，这是特定字段的校验
 * 才用的类别——跳转地址、语言、照片 ref 对它们回落安全值即可，别的
 * 自由文本字段是否拒留给各自的票。U+FEFF 那条放在名称开头：trim
 * 会把首尾的 U+FEFF 当空白去掉，所以校验必须查 trim 之前的原串。
 */
export const invisibleAndBidi: readonly MaliciousCase<string>[] = [
  { label: "C1 控制字符 U+0080（单独）", value: "\u0080" },
  { label: "C1 控制字符 U+0085 NEL（单独）", value: "\u0085" },
  { label: "C1 控制字符 U+009F（单独）", value: "\u009F" },
  { label: "双向控制符 U+202A（单独）", value: "\u202A" },
  { label: "双向控制符 U+202E RLO（单独）", value: "\u202E" },
  { label: "双向 isolate U+2066（单独）", value: "\u2066" },
  { label: "双向 isolate U+2069（单独）", value: "\u2069" },
  { label: "双向标记 U+200E LRM（单独）", value: "\u200E" },
  { label: "双向标记 U+200F RLM（单独）", value: "\u200F" },
  { label: "双向标记 U+061C ALM（单独）", value: "\u061C" },
  { label: "零宽空格 U+200B（单独）", value: "\u200B" },
  { label: "零宽连接符 U+200D（单独）", value: "\u200D" },
  { label: "词连接符 U+2060（单独）", value: "\u2060" },
  { label: "开头 BOM \\uFEFFAcme", value: "\uFEFFAcme" },
  { label: "单独高代理字符 a\\uD800b", value: "a\uD800b" },
  { label: "单独低代理字符 \\uDC00", value: "\uDC00" },
];

/**
 * 不可见格式字符与位置非法的零宽连接符（#310，#308 评审事项；补充字符
 * #1676）：软连字符 U+00AD、U+2061–U+2064（不可见数学算符）、U+3164 /
 * U+115F（谚文填充）、U+2028 / U+2029（行 / 段分隔符）、U+034F（组合
 * 字形连接符）、U+180E（蒙古文元音分隔符）、U+17B4–U+17B5（高棉文不
 * 发音元音）、U+FFA0（半角谚文填充）在单行文本与名称里没有正当用途，
 * 一律拒绝（决定 1a：不加进判空剥离集，只剩它们时报
 * invalidCharacters 而不是 required）；U+200C / U+200D 夹在两个可见字
 * 符中间放行（emoji ZWJ 序列、波斯文 / 天城文的 ZWNJ，#227），但位于
 * 开头 / 结尾、紧挨空白或别的不可见字符时同样拒绝（决定 2a）。U+2028 /
 * U+2029 是 JS trim 认识的空白，首尾的会被 trim 掉，所以只在夹在中间
 * 的形态上断言。不并入 allMaliciousStrings：约 15 个模块和路由测试按
 * label 过滤 invisibleAndBidi（「（单独）」结尾、「BOM」字样），加进
 * 去会变红；要用的测试自己 import，同 fullWidthDigits。
 */
export const invisibleFormatting: readonly MaliciousCase<string>[] = [
  { label: "软连字符 U+00AD（单独）", value: "\u00AD" },
  { label: "软连字符夹在中间 ab\\u00ADcd", value: "ab\u00ADcd" },
  { label: "不可见算符 U+2061 夹在中间 a\\u2061b", value: "a\u2061b" },
  { label: "不可见算符 U+2064 夹在中间 a\\u2064b", value: "a\u2064b" },
  { label: "谚文填充 U+3164 夹在中间 a\\u3164b", value: "a\u3164b" },
  { label: "初声填充 U+115F 夹在中间 a\\u115Fb", value: "a\u115Fb" },
  { label: "行分隔符 U+2028 夹在中间 a\\u2028b", value: "a\u2028b" },
  { label: "段分隔符 U+2029 夹在中间 a\\u2029b", value: "a\u2029b" },
  { label: "组合字形连接符 U+034F 夹在中间 a\\u034Fb", value: "a\u034Fb" },
  { label: "蒙古文元音分隔符 U+180E 夹在中间 a\\u180Eb", value: "a\u180Eb" },
  { label: "高棉文不发音元音 U+17B4 夹在中间 a\\u17B4b", value: "a\u17B4b" },
  { label: "高棉文不发音元音 U+17B5 夹在中间 a\\u17B5b", value: "a\u17B5b" },
  { label: "半角谚文填充 U+FFA0 夹在中间 a\\uFFA0b", value: "a\uFFA0b" },
  { label: "开头的 ZWJ \\u200Dabc", value: "\u200Dabc" },
  { label: "挨着空白的 ZWJ a \\u200D b", value: "a \u200Db" },
  { label: "结尾的 ZWJ abc\\u200D", value: "abc\u200D" },
  { label: "开头的 ZWNJ \\u200Cabc", value: "\u200Cabc" },
];

/**
 * tag 字符（#1676）：U+E0001 与 U+E0020–U+E007F 中的一个（U+E0041）。
 * 本票接入的是表单文字（parseStrictText / parseFreeText）、
 * Organization 名称与银行流水号三类校验；显示名与收款账户名到 #1677
 * 才接入，所以不并入 invisibleFormatting（那两处的测试按它断言
 * 拒绝）、也不并入 allMaliciousStrings。用例值用 \u{...} 转义
 * 写出 astral 码点。
 */
export const invisibleTagChars: readonly MaliciousCase<string>[] = [
  { label: "语言标记 U+E0001（单独）", value: "\u{E0001}" },
  { label: "标记字符 U+E0041 夹在中间 a\\u{E0041}b", value: "a\u{E0041}b" },
  { label: "标记区间下端 U+E0020 结尾", value: "abc\u{E0020}" },
  { label: "标记区间上端 U+E007F 结尾", value: "abc\u{E007F}" },
];

/** 空串、只有空白的串、超长串（10k 字符）。 */
export const emptyAndLong: readonly MaliciousCase<string>[] = [
  { label: "空串", value: "" },
  { label: "只有空白", value: " \t " },
  { label: "超长串（10k 字符）", value: "a".repeat(10_000) },
];

/** 非字符串：含「只有一个合法值的数组」——不做类型检查的校验会把它强转成字符串放行。 */
export const nonStrings: readonly MaliciousCase<unknown>[] = [
  { label: "null", value: null },
  { label: "undefined", value: undefined },
  { label: "数字 42", value: 42 },
  { label: "对象 {}", value: {} },
  { label: '数组 ["/"]', value: ["/"] },
  { label: "只有一个合法 UUID 的数组 [uuid]", value: [randomUUID()] },
  { label: "Symbol（隐式转字符串会抛 TypeError）", value: Symbol("evil") },
];

/**
 * 全部「所有校验都必须拒」的字符串类恶意输入（五个类别的合并；非字
 * 符串走 nonStrings）。fullWidthDigits 与 invisibleAndBidi 是特定字段
 * 的校验才用的类别，不并入——要用的测试自己 import，见各自注释。
 */
export const allMaliciousStrings: readonly MaliciousCase<string>[] = [
  ...controlChars,
  ...slashBackslash,
  ...protocolAndAt,
  ...nonAsciiLookalikes,
  ...emptyAndLong,
];
