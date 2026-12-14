// Worker 银行账号的应用层加密（#1329 拆 1/5，#1376；ADR 0015「考虑过的其他
// 方案」）：AES-256-GCM，密文自带密钥版本号，并以 userId 作 AAD——密文被换
// 到别人的行上、或被改动过，解密都会失败。本票只提供模块、暂不接入仓库：
// 写入加密（#1377）、回填与轮换脚本（#1378）都调这里。
//
// 密钥来自环境变量 BANK_ACCOUNT_ENCRYPTION_KEYS，逗号分隔的
// <版本>:<32 字节 base64>：第一项是当前加密用的密钥，其余项只用于解密
//（轮换时把新密钥放第一项、旧密钥留在后面，重新加密跑完再删）。
// 调用时才读、每次重新解析、不缓存：Web 服务多实例，进程里不保存跨请求的
// 状态；路由模块在 `npm run build` 时会被静态执行，不能在模块顶层读 env
//（同 app/auth/secret.server.ts）。生产 Web 和调度进程启动时先经统一判定
// 检查这份配置（app/config/external-services.ts，#1380，调下面的
// bankAccountKeysProblem）：未配置、格式不对、等于开发回退密钥都拒绝启动。
// 运行时的读取仍自己校验一遍——判定只在启动时做，脚本单独调用本模块
// （回填、轮换）时拦住坏配置的还是这里。
//
// 银行账号是隐私数据：错误信息只写原因，绝不带明文、密文片段或密钥——
// 加解密失败一律换成下面的固定文案，不把 Node 的原始错误（可能带 buffer
// 信息）原样抛出，也不设 cause；本模块不打日志。文件带 .server 后缀，
// 不进客户端包。
import { existsSync } from "node:fs";
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
} from "node:crypto";

import { isPlausibleUserId } from "../core/ids";
import { isProduction } from "../env.server";
import { parseNzBankAccount } from "./bank-account";

const ENV_VAR = "BANK_ACCOUNT_ENCRYPTION_KEYS";
const KEY_BYTES = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;

const KEY_SPEC =
  "应为逗号分隔的 <版本>:<32 字节 base64>，第一项是当前加密用的密钥，其余项只用于解密";

const BAD_USER_ID = "银行账号加解密失败：userId 不是合法的用户 id";
const REJECTED_PLAINTEXT = "银行账号加密失败：明文不是规范化的新西兰银行账号";
const MALFORMED_CIPHERTEXT = "银行账号解密失败：密文格式不对";
const UNKNOWN_KEY_VERSION = "银行账号解密失败：密文用的密钥版本没有配置";
const AUTH_FAILED =
  "银行账号解密失败：密钥不对、密文被篡改，或不属于这个 Worker";

/**
 * 开发 / 测试没有 BANK_ACCOUNT_ENCRYPTION_KEYS 时的回退密钥：版本 1，
 * 密钥是公开种子串的 SHA-256。只影响本地库里的密文；生产配了它会直接
 * 抛错（readBankAccountKeys）。不要改：改了本地库里已加密的账号就解不开。
 */
export const DEV_BANK_ACCOUNT_ENCRYPTION_KEYS = `1:${createHash("sha256")
  .update("labors-dev-bank-account-encryption-key")
  .digest("base64")}`;

// ---- 密钥配置 ----------------------------------------------------------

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
 * 串只认一种拼写）时返回 undefined。
 */
function decodeBase64(text: string): Buffer | undefined {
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
 * （bankAccountKeysProblem）和 readBankAccountKeys 都走这里，报错文案只有
 * 这一份：启动时放行的配置，运行时读取一定不会抛错。
 */
function resolveBankAccountKeys(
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

/**
 * 读 BANK_ACCOUNT_ENCRYPTION_KEYS 并解析（规则见 resolveBankAccountKeys）。
 * 每次调用重新读 env、重新解析，返回的 Map 和 Buffer 都是新对象。
 */
export function readBankAccountKeys(): BankAccountKeys {
  // Vite dev 不把非 VITE_ 前缀的变量放进 process.env，本地开发从 .env 读
  //（写法同 app/auth/secret.server.ts）。只在 undefined 时读：测试把值
  // stub 成 "" 时不能被本地 .env 覆盖。
  if (process.env[ENV_VAR] === undefined && existsSync(".env")) {
    process.loadEnvFile(".env");
  }
  return resolveBankAccountKeys(process.env[ENV_VAR], isProduction());
}

// ---- 加解密 ------------------------------------------------------------

/** `v<版本>:<iv>:<tag>:<密文>`：iv 12 字节正好 16 个 base64 字符，tag 16 字节是 22 个字符加 `==`。 */
const CIPHERTEXT_PATTERN =
  /^v([1-9][0-9]*):([A-Za-z0-9+/]{16}):([A-Za-z0-9+/]{22}==):([A-Za-z0-9+/]+={0,2})$/;

interface ParsedCiphertext {
  version: number;
  iv: Buffer;
  tag: Buffer;
  data: Buffer;
}

/** 严格解析密文；格式不对（含非字符串）返回 undefined。 */
function parseCiphertext(ciphertext: unknown): ParsedCiphertext | undefined {
  if (typeof ciphertext !== "string") return undefined;
  const match = CIPHERTEXT_PATTERN.exec(ciphertext);
  if (!match) return undefined;
  const [, versionText, ivText, tagText, dataText] = match;
  const version = Number(versionText);
  if (!Number.isSafeInteger(version)) return undefined;
  const iv = decodeBase64(ivText ?? "");
  const tag = decodeBase64(tagText ?? "");
  const data = decodeBase64(dataText ?? "");
  if (!iv || !tag || !data || data.length === 0) return undefined;
  return { version, iv, tag, data };
}

/** AAD：userId 的形状检查用路由参数同一份（isPlausibleUserId），不是 id 形状的串直接拒绝。 */
function aadFor(userId: unknown): Buffer {
  if (!isPlausibleUserId(userId)) throw new Error(BAD_USER_ID);
  return Buffer.from(userId, "utf8");
}

/**
 * 加密银行账号：返回 `v<版本>:<iv>:<tag>:<密文>`，用当前密钥（第一项），
 * 每次随机 iv，以 userId 作 AAD。明文只收规范化后的新西兰银行账号
 *（parseNzBankAccount 的规范值，同 bank-account.ts 一份校验）：不管哪个
 * 调用方（action、回填脚本）都没法把没校验过的输入加密落库，明文长度
 * 也因此有界。
 */
export function encryptBankAccountNumber(
  userId: string,
  plaintext: string,
): string {
  const aad = aadFor(userId);
  if (typeof plaintext !== "string") throw new Error(REJECTED_PLAINTEXT);
  const parsed = parseNzBankAccount(plaintext);
  if (!parsed.ok || parsed.value !== plaintext) {
    throw new Error(REJECTED_PLAINTEXT);
  }
  const { current } = readBankAccountKeys();
  // 随机 96 位 iv：同一把密钥下的加密次数远不到 2^32 条，碰撞概率可忽略；
  // 不能用计数器（多实例、没有共享状态）。
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", current.key, iv, {
    authTagLength: TAG_BYTES,
  });
  cipher.setAAD(aad);
  const data = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v${current.version}:${iv.toString("base64")}:${tag.toString("base64")}:${data.toString("base64")}`;
}

/**
 * 解密银行账号：按密文前缀的版本号挑密钥，以 userId 作 AAD。密钥不对、
 * 版本没配置、密文被篡改、userId 不匹配、密文格式不对，一律抛固定文案
 *（不带明文、密文片段或密钥，也没有 cause），不会返回乱码。
 */
export function decryptBankAccountNumber(
  userId: string,
  ciphertext: string,
): string {
  const aad = aadFor(userId);
  const parsed = parseCiphertext(ciphertext);
  if (!parsed) throw new Error(MALFORMED_CIPHERTEXT);
  const key = readBankAccountKeys().all.get(parsed.version);
  if (!key) throw new Error(UNKNOWN_KEY_VERSION);
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, parsed.iv, {
      authTagLength: TAG_BYTES,
    });
    decipher.setAAD(aad);
    decipher.setAuthTag(parsed.tag);
    const plaintext = Buffer.concat([
      decipher.update(parsed.data),
      decipher.final(),
    ]);
    return plaintext.toString("utf8");
  } catch {
    // GCM 的 final() 在 tag 对不上时抛错：密钥不对、密文被改、userId 不匹配
    // 都是这一种。Node 的原始错误可能带 buffer 信息，换成固定文案再抛。
    throw new Error(AUTH_FAILED);
  }
}

/**
 * 密文用的密钥版本号；密文格式不对（含非字符串）返回 undefined。回填与
 * 轮换脚本（#1378）用它挑出还没用当前密钥重新加密的行。
 */
export function ciphertextKeyVersion(ciphertext: string): number | undefined {
  return parseCiphertext(ciphertext)?.version;
}
