// 展示型名称字段的共用校验常量（#492 从 app/operator/new-category-form.ts
// 搬进 core，「同一种校验全仓只有一份」）。三个名称字段——账号显示名
// parseDisplayName（本文件，#1029）、Category 名称（app/operator/
// new-category-form.ts）、Credential 类型名称（app/core/credential-type.ts）
// ——都查 NAME_INVISIBLE 加 INVISIBLE_FORMATTING_RE（不可见格式字符与
// tag 字符；后两个是 #1767 接上的）。别的使用处：Organization 名称与
// 收款户名各持一份同样的格式字符正则（app/core/organization.ts、
// app/worker/bank-account.ts，暂不合并），货物尺寸 cargoSize 也借这两
// 份（#1767，app/core/delivery-job.ts、app/requester/publish-form.ts）。
// 规则本身见 NAME_INVISIBLE 与 INVISIBLE_FORMATTING_RE 的注释。

import { INVISIBLE_FORMATTING, INVISIBLE_TAG_CHARS } from "./invisible-chars";

/** 名称长度上限（按 trim 后的长度算）。 */
export const MAX_NAME_LENGTH = 80;

/**
 * 名称里要挡的字符：C0 控制字符与 DEL（PG 的 jsonb 不收 NUL，入库前
 * 必须挡）、C1 控制字符、双向控制符与零宽字符（渲染时不可见或改变
 * 方向，能冒充展示出来的名称——app/test/malicious-inputs.ts 的
 * invisibleAndBidi 注释：名称一类展示型字段必须拒）。
 */
export const NAME_INVISIBLE =
  /[\u0000-\u001f\u007f-\u009f\u061c\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/;

/**
 * 不可见格式字符（软连字符、不可见算符、谚文 / 初声填充、行 / 段
 * 分隔符，#1677 补 tag 字符）：与 Organization 名称、发布表单同一份
 * 共享常量拼出（app/core/invisible-chars.ts）；tag 字符的
 * INVISIBLE_TAG_CHARS 是代理对片段，只能用 | 拼在字符类外面
 *（#1676），命中时与不可见格式字符同报 invalidCharacters，不加新文案。
 */
export const INVISIBLE_FORMATTING_RE = new RegExp(
  `[${INVISIBLE_FORMATTING}]|${INVISIBLE_TAG_CHARS}`,
);

/**
 * parseDisplayName 的结果：合法时 value 是 trim 后的姓名，null 表示
 * 清空（只有空串）；非法时 error 只带错误码，不带原始输入（ADR 0013：
 * 日志 / 错误信息不输出姓名）。blank 是不含控制字符的纯空白（#3696）。
 */
export type ParsedDisplayName =
  | { value: string | null }
  | { error: "invalidCharacters" | "tooLong" | "invalid" | "blank" };

/**
 * 账号姓名（ADR 0013，#1029）的校验：字符规则照 Organization 名称
 * （app/core/organization.ts 的 organizationNameRejection），常量共用
 * NAME_INVISIBLE 与 invisible-chars.ts，与 Credential 类型名称
 * （credential-type.ts 的 validateName）一样在 trim 之前的原串上查
 * ——trim 会把首尾的 TAB、BOM 当空白去掉，先 trim 再查就漏了。
 * 和 Organization 名称唯一的差别：姓名选填，空串是合法的清空，返回
 * { value: null }；不含控制字符的纯空白（半角空格、全角空格 U+3000、
 * NBSP 这类 trim 去得掉、又不在 NAME_INVISIBLE 里的字符）按非法处理
 * 报 blank，不当成清空（#3696，AUTH-043）；含 TAB 一类控制字符的纯
 * 空白仍报 invalidCharacters（控制字符检查在前，顺序不变）。其余同
 * 规则：非 ASCII（毛利语长音、中文、emoji）、斜杠、@、全角近形字符
 * 都作为纯文本放行——姓名只做 React 转义后的文本展示，不当链接、
 * 路径或跳转地址用。
 */
export function parseDisplayName(v: unknown): ParsedDisplayName {
  if (typeof v !== "string") {
    return { error: "invalid" };
  }
  if (NAME_INVISIBLE.test(v) || INVISIBLE_FORMATTING_RE.test(v)) {
    return { error: "invalidCharacters" };
  }
  // 单独的高 / 低代理字符（PG 会静默存成 U+FFFD）；成对的（emoji）合法。
  if (!v.isWellFormed()) {
    return { error: "invalidCharacters" };
  }
  const trimmed = v.trim();
  if (trimmed === "") {
    // 走到这里不含控制字符（TAB、BOM 等已在前面各步报 invalidCharacters）：
    // 只有真正的空串是清空；纯空白按非法处理并提示，不再当成清空
    // （#3696，AUTH-043）。
    if (v === "") {
      return { value: null };
    }
    return { error: "blank" };
  }
  if (trimmed.length > MAX_NAME_LENGTH) {
    return { error: "tooLong" };
  }
  return { value: trimmed };
}
