/**
 * 银行账号密文的形状检查（#2531 从 bank-account-crypto.server.ts 拆出）：
 * 密文格式是 `v<版本>:<iv>:<tag>:<data>`。core（identity-verification 的
 * missingCiphertextOf）要复用这份格式判定，但不能 import 带 .server 的
 * 加解密模块（它读 node:fs 与 env.server），所以正则与形状检查单独放进
 * 这个纯模块：不读环境变量、不碰文件，加解密仍只在 bank-account-crypto.server.ts。
 * 密文是隐私数据：判定只看格式，不打日志，也不把密文片段放进错误信息。
 */

/** `v<版本>:<iv>:<tag>:<密文>`：iv 12 字节正好 16 个 base64 字符，tag 16 字节是 22 个字符加 `==`。 */
export const BANK_ACCOUNT_CIPHERTEXT_PATTERN =
  /^v([1-9][0-9]*):([A-Za-z0-9+/]{16}):([A-Za-z0-9+/]{22}==):([A-Za-z0-9+/]+={0,2})$/;

/**
 * 密文形状是否符合 `v<版本>:<iv>:<tag>:<data>`：只看格式，不校验能否
 * 解密（解密仍走 bank-account-crypto）。非字符串一律 false。
 */
export function isBankAccountCiphertextShape(value: unknown): boolean {
  // 先判类型再跑正则：RegExp.test 会把 [uuid] 这样的数组强转成字符串
  // 放行，对 Symbol 直接抛 TypeError（写法同 photo-ref.ts）。
  return typeof value === "string" && BANK_ACCOUNT_CIPHERTEXT_PATTERN.test(value);
}
