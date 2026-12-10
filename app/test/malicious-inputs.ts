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

/** 全部字符串类恶意输入（五个字符串类别的合并；非字符串走 nonStrings）。 */
export const allMaliciousStrings: readonly MaliciousCase<string>[] = [
  ...controlChars,
  ...slashBackslash,
  ...protocolAndAt,
  ...nonAsciiLookalikes,
  ...emptyAndLong,
];
