// Worker 银行账号的应用层加密（#1329 拆 1/5，#1376；ADR 0015「考虑过的其他
// 方案」）：AES-256-GCM，密文自带密钥版本号，并以 userId 作 AAD——密文被换
// 到别人的行上、或被改动过，解密都会失败。本票只提供模块、暂不接入仓库：
// 写入加密（#1377）与轮换脚本（#1378）都调这里。
//
// 同一套密钥与密文格式也对外提供通用的敏感文本加解密（#2591：法定姓名、
// 证件号，ADR 0021「法定姓名与证件号码加密保存」）：encryptSensitiveText /
// decryptSensitiveText，明文不做字段级校验，其余行为与银行账号相同。
//
// 密钥来自环境变量 BANK_ACCOUNT_ENCRYPTION_KEYS，逗号分隔的
// <版本>:<32 字节 base64>：第一项是当前加密用的密钥，其余项只用于解密
//（轮换时把新密钥放第一项、旧密钥留在后面，重新加密跑完再删）。
// 调用时才读、每次重新解析、不缓存：Web 服务多实例，进程里不保存跨请求的
// 状态；路由模块在 `npm run build` 时会被静态执行，不能在模块顶层读 env
//（同 app/auth/secret.server.ts）。密钥的格式、解析规则和「这份配置能不能
// 用」的判定在同目录的 bank-account-encryption-keys.ts（#1380 拆出；本文件
// 再导出它对外的东西，调用方照旧从本文件取）。生产 Web 和调度进程启动时
// 先经统一判定检查这份配置（app/config/external-services.ts，#1380，调
// bankAccountKeysProblem）：未配置、格式不对、等于开发回退密钥都拒绝启动。
// 运行时的读取仍自己校验一遍——判定只在启动时做，脚本单独调用本模块
// （轮换）时拦住坏配置的还是这里。
//
// 银行账号是隐私数据：错误信息只写原因，绝不带明文、密文片段或密钥——
// 加解密失败一律换成下面的固定文案，不把 Node 的原始错误（可能带 buffer
// 信息）原样抛出，也不设 cause；本模块不打日志。文件带 .server 后缀，
// 不进客户端包。
import { existsSync } from "node:fs";
import {
  createCipheriv,
  createDecipheriv,
  randomBytes,
} from "node:crypto";

import { isPlausibleUserId } from "../core/ids";
import { isProduction } from "../env.server";
import { parseNzBankAccount } from "./bank-account";
import { BANK_ACCOUNT_CIPHERTEXT_PATTERN } from "./bank-account-ciphertext";
import {
  decodeBase64,
  resolveBankAccountKeys,
  type BankAccountKeys,
} from "./bank-account-encryption-keys";

export {
  DEV_BANK_ACCOUNT_ENCRYPTION_KEYS,
  bankAccountKeysProblem,
} from "./bank-account-encryption-keys";
export type { BankAccountKeys } from "./bank-account-encryption-keys";

const ENV_VAR = "BANK_ACCOUNT_ENCRYPTION_KEYS";
const IV_BYTES = 12;
const TAG_BYTES = 16;

const BAD_USER_ID = "银行账号加解密失败：userId 不是合法的用户 id";
const REJECTED_PLAINTEXT = "银行账号加密失败：明文不是规范化的新西兰银行账号";
const MALFORMED_CIPHERTEXT = "银行账号解密失败：密文格式不对";
const UNKNOWN_KEY_VERSION = "银行账号解密失败：密文用的密钥版本没有配置";
const AUTH_FAILED =
  "银行账号解密失败：密钥不对、密文被篡改，或不属于这个 Worker";

// ---- 密钥配置（读 env；规则见 bank-account-encryption-keys.ts）----------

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

// 密文格式判定（BANK_ACCOUNT_CIPHERTEXT_PATTERN）在同目录的
// bank-account-ciphertext.ts：core 的 missingCiphertextOf 复用同一份，
// 那个模块不能 import 带 .server 的本文件。

interface ParsedCiphertext {
  version: number;
  iv: Buffer;
  tag: Buffer;
  data: Buffer;
}

/** 严格解析密文；格式不对（含非字符串）返回 undefined。 */
function parseCiphertext(ciphertext: unknown): ParsedCiphertext | undefined {
  if (typeof ciphertext !== "string") return undefined;
  const match = BANK_ACCOUNT_CIPHERTEXT_PATTERN.exec(ciphertext);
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
function aadFor(userId: unknown, badUserIdMessage: string): Buffer {
  if (!isPlausibleUserId(userId)) throw new Error(badUserIdMessage);
  return Buffer.from(userId, "utf8");
}

/**
 * AES-256-GCM 加密主体（银行账号与敏感文本共用）：随机 96 位 iv——同一把
 * 密钥下的加密次数远不到 2^32 条，碰撞概率可忽略；不能用计数器（多实例、
 * 没有共享状态）。返回 `v<版本>:<iv>:<tag>:<密文>`。
 */
function encryptWithAesGcm(
  current: { version: number; key: Buffer },
  aad: Buffer,
  plaintext: string,
): string {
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
 * AES-256-GCM 解密主体（共用）：key 按 parsed.version 挑好，aad 用于认证。
 * GCM 的 final() 在 tag 对不上时抛错：密钥不对、密文被改、userId 不匹配
 * 都是这一种。Node 的原始错误可能带 buffer 信息，换成调用方给的固定文案
 * 再抛（不带明文、密文片段或密钥，也没有 cause），不会返回乱码。
 */
function decryptWithAesGcm(
  key: Buffer,
  aad: Buffer,
  parsed: ParsedCiphertext,
  authFailedMessage: string,
): string {
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, parsed.iv, {
      authTagLength: TAG_BYTES,
    });
    decipher.setAAD(aad);
    decipher.setAuthTag(parsed.tag);
    return Buffer.concat([
      decipher.update(parsed.data),
      decipher.final(),
    ]).toString("utf8");
  } catch {
    throw new Error(authFailedMessage);
  }
}

/**
 * 加密银行账号：返回 `v<版本>:<iv>:<tag>:<密文>`，用当前密钥（第一项），
 * 每次随机 iv，以 userId 作 AAD。明文只收规范化后的新西兰银行账号
 *（parseNzBankAccount 的规范值，同 bank-account.ts 一份校验）：不管哪个
 * 调用方（action、轮换脚本）都没法把没校验过的输入加密落库，明文长度
 * 也因此有界。
 */
export function encryptBankAccountNumber(
  userId: string,
  plaintext: string,
): string {
  const aad = aadFor(userId, BAD_USER_ID);
  if (typeof plaintext !== "string") throw new Error(REJECTED_PLAINTEXT);
  const parsed = parseNzBankAccount(plaintext);
  if (!parsed.ok || parsed.value !== plaintext) {
    throw new Error(REJECTED_PLAINTEXT);
  }
  return encryptWithAesGcm(readBankAccountKeys().current, aad, plaintext);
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
  const aad = aadFor(userId, BAD_USER_ID);
  const parsed = parseCiphertext(ciphertext);
  if (!parsed) throw new Error(MALFORMED_CIPHERTEXT);
  const key = readBankAccountKeys().all.get(parsed.version);
  if (!key) throw new Error(UNKNOWN_KEY_VERSION);
  return decryptWithAesGcm(key, aad, parsed, AUTH_FAILED);
}

// ---- 敏感文本（#2591：法定姓名、证件号）----------------------------------

// 与银行账号同一套密钥和密文格式（AAD 同为 userId），reencrypt-bank-accounts
// 之后能按同一方式识别与轮换；但明文不限于银行账号。报错文案单独一族：
// 语义上不是银行账号，同样固定、不带明文、没有 cause，本模块不打日志。
const SENSITIVE_BAD_USER_ID = "敏感文本加解密失败：userId 不是合法的用户 id";
/** 敏感文本的明文长度上限：姓名和证件号远用不满，超长的一律拒绝。 */
const SENSITIVE_TEXT_MAX_CHARS = 200;
const SENSITIVE_REJECTED_PLAINTEXT = `敏感文本加密失败：明文必须是 1 到 ${SENSITIVE_TEXT_MAX_CHARS} 字符的文本，纯空白也不行`;
const SENSITIVE_MALFORMED_CIPHERTEXT = "敏感文本解密失败：密文格式不对";
const SENSITIVE_UNKNOWN_KEY_VERSION =
  "敏感文本解密失败：密文用的密钥版本没有配置";
const SENSITIVE_AUTH_FAILED =
  "敏感文本解密失败：密钥不对、密文被篡改，或不属于这个用户";

/**
 * 加密任意敏感文本（#2591：法定姓名、证件号）：密钥、密文格式和 AAD 都与
 * 银行账号相同，但明文不做字段级校验——姓名、证件号长什么样由调用方把关，
 * 这里只挡非字符串、trim 后为空和超过上限的输入（长度有界，密文不含明文）。
 */
export function encryptSensitiveText(
  userId: string,
  plaintext: string,
): string {
  const aad = aadFor(userId, SENSITIVE_BAD_USER_ID);
  if (
    typeof plaintext !== "string" ||
    plaintext.trim() === "" ||
    plaintext.length > SENSITIVE_TEXT_MAX_CHARS
  ) {
    throw new Error(SENSITIVE_REJECTED_PLAINTEXT);
  }
  return encryptWithAesGcm(readBankAccountKeys().current, aad, plaintext);
}

/**
 * 解密 encryptSensitiveText 的密文：按密文前缀的版本号挑密钥，以 userId 作
 * AAD。失败模式与解密银行账号相同，一律抛敏感文本这一族的固定文案。
 */
export function decryptSensitiveText(
  userId: string,
  ciphertext: string,
): string {
  const aad = aadFor(userId, SENSITIVE_BAD_USER_ID);
  const parsed = parseCiphertext(ciphertext);
  if (!parsed) throw new Error(SENSITIVE_MALFORMED_CIPHERTEXT);
  const key = readBankAccountKeys().all.get(parsed.version);
  if (!key) throw new Error(SENSITIVE_UNKNOWN_KEY_VERSION);
  return decryptWithAesGcm(key, aad, parsed, SENSITIVE_AUTH_FAILED);
}

/**
 * 密文用的密钥版本号；密文格式不对（含非字符串）返回 undefined。轮换
 * 脚本（#1378）用它挑出还没用当前密钥重新加密的行（`payout_lines` 的
 * 回填已随迁移 `0067` 删明文列移除，#1762）。
 */
export function ciphertextKeyVersion(ciphertext: string): number | undefined {
  return parseCiphertext(ciphertext)?.version;
}
