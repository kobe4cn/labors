// 银行账号加密密钥的配置规则（#1329 拆 1/5，#1376；ADR 0015）：环境变量
// BANK_ACCOUNT_ENCRYPTION_KEYS 的格式、解析，和「这份配置能不能用」的判定。
// 加解密在 bank-account-crypto.server.ts（#1380 把这一段从它拆出来）。
//
// 格式：逗号分隔的 <版本>:<32 字节 base64>，第一项是当前加密用的密钥，其余项
// 只用于解密（轮换时把新密钥放第一项、旧密钥留在后面，重新加密跑完再删）。
//
// 纯函数：不读 env，是否生产由调用方判好传入（约定同
// app/config/external-services.ts）。两处调用方共用这一份判定和文案——启动时
// 的统一判定（external-services.ts 调 bankAccountKeysProblem，#1380）和运行时
// 的 readBankAccountKeys（脚本单独调加解密模块时，拦住坏配置的还是它）。
//
// 本文件只 import node 内置模块，这是有意的：external-services.ts 被
// vite.config.ts 引用，Vite 8 对配置文件里不带扩展名的相对导入会打兼容性
// 警告（#1352 为此开了 allowImportingTsExtensions，让 vite.config.ts 引用
// 项目里的模块时带 .ts 扩展名）。所以 external-services.ts 引用本文件要带
// .ts 扩展名，本文件不要再 import 仓库里不带扩展名的模块（env、ids……）。
//
// 密钥是凭据：错误信息只写原因（第几项、哪里不对），绝不带密钥的值——
// 报错会进启动日志。
import { createHash } from "node:crypto";

/** 一把密钥的字节数（AES-256）。 */
const KEY_BYTES = 32;

const KEY_SPEC =
  "应为逗号分隔的 <版本>:<32 字节 base64>，第一项是当前加密用的密钥，其余项只用于解密";

/**
 * 开发 / 测试没有 BANK_ACCOUNT_ENCRYPTION_KEYS 时的回退密钥：版本 1，
 * 密钥是公开种子串的 SHA-256。只影响本地库里的密文；生产配了它会直接
 * 抛错（见 resolveBankAccountKeys）。不要改：改了本地库里已加密的账号就解不开。
 */
export const DEV_BANK_ACCOUNT_ENCRYPTION_KEYS = `1:${createHash("sha256")
  .update("labors-dev-bank-account-encryption-key")
  .digest("base64")}`;

interface ParsedKey {
  version: number;
  key: Buffer;
}

function keysFormatError(reason: string): Error {
  return new Error(
    `BANK_ACCOUNT_ENCRYPTION_KEYS 格式不对：${reason}。${KEY_SPEC}`,
  );
}

/** 版本号：不带前导零的十进制正整数（同一个版本只有一种写法）。 */
const VERSION_PATTERN = /^[1-9][0-9]*$/;
/**
 * 先整体挡掉非可打印 ASCII（空白含「只有空白」、控制字符、非 ASCII 近形
 * 字符），不做 trim；之后的检查逐项给出更具体的原因。
 */
const KEY_LIST_CHARS = /^[\x21-\x7e]*$/;
/**
 * base64 文本只许这些字符：Buffer.from(text, "base64") 会静默跳过非法
 * 字符（`!`、空白都跳），不先挡的话拼错的密钥也能解码出 32 字节。
 */
const BASE64_CHARS = /^[A-Za-z0-9+/]+={0,2}$/;

/**
 * 严格 base64 解码：含非法字符、补位不对、末尾多余比特不规范（同一个字节
 * 串只认一种拼写）时返回 undefined。密钥和密文的各段（iv、tag、密文体）都
 * 用它解码——加解密模块也从这里取，base64 只认这一种拼法。
 */
export function decodeBase64(text: string): Buffer | undefined {
  if (!BASE64_CHARS.test(text)) return undefined;
  const decoded = Buffer.from(text, "base64");
  if (decoded.toString("base64") !== text) return undefined;
  return decoded;
}

/**
 * 解析密钥列表（纯函数，#1380 的启动校验可以直接复用）。任何一项不合格
 * 都抛错；文案写第几项、哪里不对，不带密钥值。
 */
function parseKeyList(raw: string): ParsedKey[] {
  if (!KEY_LIST_CHARS.test(raw)) {
    throw keysFormatError("含空白、控制字符或 base64 之外的字符");
  }
  // 前后多余的逗号、连续的逗号都会切出空项。
  const items = raw.split(",");
  if (items.includes("")) {
    throw keysFormatError("多了逗号（前后多余或连续出现，切出了空项）");
  }
  const keys = items.map((item, index) => {
    const parts = item.split(":");
    const [versionText, keyText] = parts;
    if (parts.length !== 2 || versionText === undefined || keyText === undefined) {
      throw keysFormatError(`第 ${index + 1} 项不是 <版本>:<密钥>`);
    }
    const version = Number(versionText);
    if (!VERSION_PATTERN.test(versionText) || !Number.isSafeInteger(version)) {
      throw keysFormatError(`第 ${index + 1} 项的版本不是正整数`);
    }
    const key = decodeBase64(keyText);
    if (!key) {
      throw keysFormatError(`第 ${index + 1} 项的密钥不是合法的 base64`);
    }
    if (key.length !== KEY_BYTES) {
      throw keysFormatError(`第 ${index + 1} 项的密钥解码后不是 32 字节`);
    }
    return { version, key };
  });
  const seen = new Set<number>();
  for (const { version } of keys) {
    if (seen.has(version)) throw keysFormatError(`版本 ${version} 重复`);
    seen.add(version);
  }
  return keys;
}

function toKeys(keys: readonly ParsedKey[]): BankAccountKeys {
  const current = keys[0];
  if (!current) throw new Error("密钥列表为空");
  return {
    current: { version: current.version, key: current.key },
    all: new Map(keys.map(({ version, key }) => [version, key])),
  };
}

export interface BankAccountKeys {
  /** 第一项：当前加密用的密钥。 */
  current: { version: number; key: Buffer };
  /** 全部版本（含当前密钥），解密时按密文前缀的版本号取。 */
  all: Map<number, Buffer>;
}

/**
 * 按原始值解析密钥列表（纯函数：不读 env，是否生产由调用方判好传入）。
 * 未配置（undefined 或空串）时非生产回退到 DEV 常量；生产未配置、格式
 * 不对（开发和生产都抛）或用了开发回退密钥时抛错。启动判定
 * （bankAccountKeysProblem）和运行时读取（bank-account-crypto.server.ts 的
 * readBankAccountKeys）都走这里，报错文案只有这一份：启动时放行的配置，
 * 运行时读取一定不会抛错。
 */
export function resolveBankAccountKeys(
  raw: string | undefined,
  production: boolean,
): BankAccountKeys {
  if (raw === undefined || raw === "") {
    if (production) {
      throw new Error(
        "未设置 BANK_ACCOUNT_ENCRYPTION_KEYS：生产环境必须配置银行账号加密密钥",
      );
    }
    return toKeys(parseKeyList(DEV_BANK_ACCOUNT_ENCRYPTION_KEYS));
  }
  const keys = parseKeyList(raw);
  if (production) {
    // 仓库里公开的开发密钥谁都能拿到，排在只用于解密的位置也一样不能用。
    const devKey = parseKeyList(DEV_BANK_ACCOUNT_ENCRYPTION_KEYS)[0];
    if (devKey && keys.some(({ key }) => key.equals(devKey.key))) {
      throw new Error(
        "BANK_ACCOUNT_ENCRYPTION_KEYS 不能使用开发回退密钥：生产环境必须配置独立的银行账号加密密钥",
      );
    }
  }
  return toKeys(keys);
}

/**
 * 启动判定用（app/config/external-services.ts，#1380）：BANK_ACCOUNT_ENCRYPTION_KEYS
 * 配成 raw 能不能用。能用返回 undefined；不能返回报错文案——只含变量名和
 * 原因，不含任何一项密钥的值（报错会进启动日志）。
 */
export function bankAccountKeysProblem(
  raw: string | undefined,
  production: boolean,
): string | undefined {
  try {
    resolveBankAccountKeys(raw, production);
    return undefined;
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    return error.message;
  }
}
