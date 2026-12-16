// Worker 收款银行账户的校验与掩码（#1305，ADR 0015）：纯函数，无
// .server 依赖，「我的」页表单的 action 与测试直接调。新西兰银行账号
// 形如 BB-bbbb-AAAAAAA-SSS（银行代码 2 位、支行 4 位、账号 7 位、后缀
// 3 位；旧写法后缀 2 位）。只校验位数，不做 modulus-11 校验位算法
//（#24 的 decided 决定 2）；银行 / 支行范围校验在 nz-bank-branches.ts，
// 只在「我的」页保存入口调用，不进 parse / mask / encrypt（#1511）。
//
// 完整账号是隐私数据（PROJECT.md 红线）：失败结果只带 ok: false，不带
// 原始输入，调用方不要把 parseNzBankAccount 之前的原串写进日志或错误
// 信息；页面上只显示 maskNzBankAccount 的结果。唯一的例外是 bankEchoValue
//（#1613）：「我的」页校验失败后把 Worker 自己这次刚提交、没通过校验的
// 原串回填进输入框，不经 loader、不进日志和错误文案。
import { NAME_INVISIBLE } from "../core/display-name";
import { INVISIBLE_FORMATTING, INVISIBLE_TAG_CHARS } from "../core/invisible-chars";

/** parseNzBankAccount / parseBankAccountName 的结果：失败时不回带输入。 */
export type ParsedBankField = { ok: true; value: string } | { ok: false };

/** 分段写法 BB[- ]bbbb[- ]AAAAAAA[- ]SS(S)：三个分隔符各自是连字符或空格。 */
const SEGMENTED_NZ_BANK_ACCOUNT = /^[0-9]{2}[- ][0-9]{4}[- ][0-9]{7}[- ][0-9]{2,3}$/;
/** 连续写法：15 位（后缀 2 位）或 16 位（后缀 3 位）ASCII 数字。 */
const CONTINUOUS_NZ_BANK_ACCOUNT = /^[0-9]{15,16}$/;

/**
 * 新西兰银行账号规范化：接受 `BB-bbbb-AAAAAAA-SS` / `BB bbbb AAAAAAA SSS`
 *（分隔符各自是连字符或空格）和 15 / 16 位连续 ASCII 数字，统一成
 * `BB-bbbb-AAAAAAA-SSS`，2 位后缀左补 0。
 *
 * 首尾的普通空格（U+0020）去掉，其余必须严格符合上面的写法：TAB、
 * 换行、不换行空格一类空白不 trim（trim 会把首尾的控制字符悄悄去掉，
 * 含控制字符的输入必须算校验失败，同 parseBankAccountName）；只认
 * ASCII 数字，全角数字不放行。规范值由数字重新拼出，输入里的其他
 * 字符进不了结果。
 */
export function parseNzBankAccount(input: unknown): ParsedBankField {
  if (typeof input !== "string") {
    return { ok: false };
  }
  const trimmed = input.replace(/^ +| +$/g, "");
  if (
    !SEGMENTED_NZ_BANK_ACCOUNT.test(trimmed) &&
    !CONTINUOUS_NZ_BANK_ACCOUNT.test(trimmed)
  ) {
    return { ok: false };
  }
  const digits = trimmed.replace(/[- ]/g, "");
  // 2 + 4 + 7 = 13 位之后是后缀（2 或 3 位）。
  const suffix = digits.slice(13).padStart(3, "0");
  return {
    ok: true,
    value: `${digits.slice(0, 2)}-${digits.slice(2, 6)}-${digits.slice(6, 13)}-${suffix}`,
  };
}

/** 账号打点后的长度（与规范账号等长，页面上宽度不跳）。 */
const MASKED_NZ_BANK_ACCOUNT = "••-••••-•••••••-••";

/**
 * 账号掩码：保留银行代码、账号末 2 位、后缀末 2 位，其余打点，例如
 * `12-3456-7654367-000` → `12-••••-•••••67-00`。
 *
 * 输入不是合法账号时整串打点、不回显输入：掩码用在页面上，万一库里的
 * 值不是规范账号（绕过校验写入、以后改了格式），也不能漏到页面上。
 */
export function maskNzBankAccount(normalized: string): string {
  const parsed = parseNzBankAccount(normalized);
  if (!parsed.ok) {
    return MASKED_NZ_BANK_ACCOUNT;
  }
  // 规范值下标：银行 0–1、支行 3–6（略）、账号 8–14、后缀 16–18。
  const bank = parsed.value.slice(0, 2);
  const accountTail = parsed.value.slice(13, 15);
  const suffixTail = parsed.value.slice(17, 19);
  return `${bank}-••••-•••••${accountTail}-${suffixTail}`;
}

/** 收款户名的长度上限（按 trim 后的 UTF-16 码元数算，与入库值一致）。 */
export const MAX_BANK_ACCOUNT_NAME_LENGTH = 50;

/**
 * 与 parseDisplayName、Organization 名称同一份不可见格式字符判定
 *（#1677 起含 tag 字符：INVISIBLE_TAG_CHARS 是代理对片段，只能用 |
 * 拼在字符类外面，#1676）。
 */
const INVISIBLE_FORMATTING_RE = new RegExp(
  `[${INVISIBLE_FORMATTING}]|${INVISIBLE_TAG_CHARS}`,
);

/**
 * 收款户名校验：去掉首尾空白后 1–50 字符。含控制字符时校验失败——
 * 字符规则与账号姓名（parseDisplayName）、Organization 名称同一套
 *（NAME_INVISIBLE：C0 / DEL / C1 控制字符、双向控制符、零宽字符；另有
 * 不可见格式字符与单独的代理字符），在 trim 之前的原串上查：户名给
 * 财务照着转账，首尾被 trim 掉的 TAB、换行、BOM 也必须挡，双向控制符
 * 能把户名显示成另一个样子。非 ASCII 文字（毛利语长音、中文、emoji）、
 * 斜杠、@ 作为纯文本放行。与账号姓名的差别：户名必填，trim 后为空串
 * 是校验失败，不是清空。
 */
export function parseBankAccountName(input: unknown): ParsedBankField {
  if (typeof input !== "string") {
    return { ok: false };
  }
  if (NAME_INVISIBLE.test(input) || INVISIBLE_FORMATTING_RE.test(input)) {
    return { ok: false };
  }
  // 单独的高 / 低代理字符（PG 会静默存成 U+FFFD）；成对的（emoji）合法。
  if (!input.isWellFormed()) {
    return { ok: false };
  }
  const trimmed = input.trim();
  if (trimmed === "" || trimmed.length > MAX_BANK_ACCOUNT_NAME_LENGTH) {
    return { ok: false };
  }
  return { ok: true, value: trimmed };
}

/** 校验失败后回填进输入框的字符串长度上限（按 UTF-16 码元数算）。 */
export const MAX_BANK_INPUT_ECHO_LENGTH = 50;

/**
 * 校验失败后回填进输入框的值（#1613）：户名和账号共用。返回值会随
 * actionData 序列化进 HTML，所以只回 Worker 自己这次刚提交的原串——非
 * 字符串（缺键、File）给空串，超过 MAX_BANK_INPUT_ECHO_LENGTH 个码元
 * 截断（上限与户名输入框的 maxLength 同值：正常提交到不了，只挡构造出来
 * 的超长串）。不 trim、不规范化：回填的就是 Worker 刚敲的字符，原样回到
 * 输入框里，下次提交时再过一遍 parse*（含控制字符的输入照样校验失败）。
 *
 * 这不是「下发完整账号」：值只来自本次请求的表单、只回到提交者本人的
 * 这一次响应里，已保存的账号仍然只经 maskNzBankAccount 显示（ADR 0015）。
 */
export function bankEchoValue(input: unknown): string {
  if (typeof input !== "string") {
    return "";
  }
  if (input.length <= MAX_BANK_INPUT_ECHO_LENGTH) {
    return input;
  }
  const cut = input.slice(0, MAX_BANK_INPUT_ECHO_LENGTH);
  // 边界上是高代理字符时它的低代理字符被切掉了：不留单独的高代理字符
  //（parseBankAccountName 会判它校验失败，回填也该是一个完整的字符）。
  const last = cut.charCodeAt(cut.length - 1);
  return last >= 0xd800 && last <= 0xdbff ? cut.slice(0, -1) : cut;
}
