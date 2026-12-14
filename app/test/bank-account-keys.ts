// 银行账号加密密钥（BANK_ACCOUNT_ENCRYPTION_KEYS）的测试用值（#1376、#1380）：
// 各测试文件不各抄一份。密钥是 32 个相同字节的 base64，一眼能认出是哪一把；
// 和仓库里的开发回退密钥不同——生产配了开发回退密钥会拒绝启动。
// 文件名不带 .test：只是被测试文件 import（同 app/test/malicious-inputs.ts）。

/** 测试用密钥：version 是版本号，密钥是 fill 重复 32 次的 base64。 */
export function testBankAccountKey(version: number, fill: number): string {
  return `${version}:${Buffer.alloc(32, fill).toString("base64")}`;
}

/** 一把合法的密钥（版本 1）：生产的启动判定放行。 */
export const PRODUCTION_BANK_ACCOUNT_KEYS = testBankAccountKey(1, 0x11);
