// Worker 银行账号的密钥轮换（#1645 建，#1669 去掉回填；ADR 0015）：
// 密钥轮换后用当前密钥重新加密。只给手动 CLI
// （npm run db:reencrypt-bank-accounts）调用，Web 进程和调度进程都不跑它
//（#1329 的 decided：轮换只做手动脚本）。
//
// 逐行处理，每批 500 行、按 user_id 游标推进。只处理密文列：明文列
// account_number 已在迁移 0063 删除（#1379 拆 1/2），库里没有回填的来源；
// 密文版本不是当前版本的行先解密密文、再用当前密钥重新加密，同时重算
// 掩码（掩码必须用 maskNzBankAccount 算——PG 读取原样信任非空的掩码列，
// 写错会直接显示在「我的设置」页上）。
// 每行的读和写在同一个事务里完成，先 FOR UPDATE 锁行、加锁后重新判断
//（Web 端可能并发重写这一行）。失败（密文格式不对、密钥版本没配置、
// 解密失败）计入 failed 不中断整批。
//
// 银行账号是隐私数据（PROJECT.md 红线）：输出只有计数，失败的行只打
// userId 和固定文案——加解密模块的错误文案不带账号；pg 的报错信息会带
// 查询参数（即完整账号），所以数据库报错不在本模块打，直接抛给 CLI 顶层
// 中断整轮。
import type { Pool, PoolClient } from "pg";

import { maskNzBankAccount } from "../worker/bank-account";
import {
  ciphertextKeyVersion,
  decryptBankAccountNumber,
  encryptBankAccountNumber,
  readBankAccountKeys,
} from "../worker/bank-account-crypto.server";

export interface ReencryptBankAccountsResult {
  rotated: number;
  /** 处理失败的行的 userId，按处理顺序排列。 */
  failed: string[];
}

/** 每批处理的行数（#1378 票面）。测试传小值验证游标推进。 */
export const REENCRYPT_BATCH_SIZE = 500;

/** 锁行后重新判断的结论：skip 什么都不写；rotate 带锁行时读到的密文。 */
type RowPlan =
  | { action: "skip" }
  | { action: "rotate"; ciphertext: string };

/**
 * 一行怎么处理（纯判断，不碰库）：密文版本不是当前版本轮换——密文格式
 * 不对（含空串）、密钥版本没配置也走轮换，由 decrypt / encrypt 抛的固定
 * 文案计入 failed；已是当前版本的行跳过。
 */
export function planBankAccountRow(
  ciphertext: string,
  currentVersion: number,
): RowPlan {
  const version = ciphertextKeyVersion(ciphertext);
  if (version === undefined || version !== currentVersion) {
    return { action: "rotate", ciphertext };
  }
  return { action: "skip" };
}

export async function reencryptBankAccounts(
  pool: Pool,
  log: (line: string) => void = console.log,
  error: (line: string) => void = console.error,
  batchSize: number = REENCRYPT_BATCH_SIZE,
): Promise<ReencryptBankAccountsResult> {
  if (!Number.isInteger(batchSize) || batchSize < 1) {
    throw new Error("batchSize 必须是不小于 1 的整数");
  }
  // 先读一次密钥：配置不对（未配置、格式不对、生产配了开发回退密钥）在
  // 这里就抛、一行都不碰，CLI 顶层接住。加解密每次调用还会重读 env。
  const keys = readBankAccountKeys();
  const currentVersion = keys.current.version;

  const result: ReencryptBankAccountsResult = {
    rotated: 0,
    failed: [],
  };
  const client = await pool.connect();
  try {
    // 失败行永远满足候选条件，不能按「WHERE 待处理 LIMIT n」反复取同一批
    //（死循环）：游标推进到本批最后一个 user_id，失败行处理一次就过去。
    let cursor = "";
    while (true) {
      const candidates = await client.query<{ user_id: string }>(
        `SELECT user_id FROM worker_bank_accounts
         WHERE account_number_ciphertext NOT LIKE 'v' || $1 || ':%'
           AND user_id > $2
         ORDER BY user_id
         LIMIT $3`,
        [String(currentVersion), cursor, batchSize],
      );
      if (candidates.rows.length === 0) break;
      for (const candidate of candidates.rows) {
        await processRow(client, candidate.user_id, currentVersion, result, error);
      }
      cursor = candidates.rows[candidates.rows.length - 1].user_id;
    }
  } finally {
    client.release();
  }
  log(`已轮换 ${result.rotated} 行，失败 ${result.failed.length} 行`);
  return result;
}

/**
 * 一行的完整处理：事务里 FOR UPDATE 锁行、重新判断、加解密、写库。加解密
 * 失败计入 failed 继续下一行；数据库报错不接（错误信息会带完整账号），
 * 抛给上层中断整轮。
 */
async function processRow(
  client: PoolClient,
  userId: string,
  currentVersion: number,
  result: ReencryptBankAccountsResult,
  error: (line: string) => void,
): Promise<void> {
  await client.query("BEGIN");
  let committed = false;
  try {
    const locked = await client.query<{
      account_number_ciphertext: string;
    }>(
      "SELECT account_number_ciphertext FROM worker_bank_accounts WHERE user_id = $1 FOR UPDATE",
      [userId],
    );
    const row = locked.rows[0];
    if (!row) {
      // 候选行在锁行前被删掉（Web 端并发）：没有可处理的行。
      await client.query("COMMIT");
      committed = true;
      return;
    }
    const plan = planBankAccountRow(
      row.account_number_ciphertext,
      currentVersion,
    );
    if (plan.action === "skip") {
      await client.query("COMMIT");
      committed = true;
      return;
    }
    // 加解密在写库之前：抛的都是加密模块的固定文案（不带账号、密文、
    // 密钥），按行计入 failed、不中断整批。以密文为准：先解密、再用当前
    // 密钥重新加密，掩码按解出来的明文算。
    let ciphertext: string;
    let masked: string;
    try {
      const plaintext = decryptBankAccountNumber(userId, plan.ciphertext);
      ciphertext = encryptBankAccountNumber(userId, plaintext);
      masked = maskNzBankAccount(plaintext);
    } catch (cryptoError) {
      result.failed.push(userId);
      // 这里接住的只有加解密模块抛的错误，它们的 message 都是模块里的固定
      // 文案（不带账号、密文、密钥，见 bank-account-crypto.server.ts 头注释）；
      // pg 的报错不在这个 try 里，不会走到这一行。
      error(
        `${userId}：${cryptoError instanceof Error ? cryptoError.message : String(cryptoError)}`,
      );
      await client.query("COMMIT");
      committed = true;
      return;
    }
    // 只写密文列和掩码列：updated_at 不动。数据库报错直接抛：pg 的 message
    // 会带查询参数（完整账号），不能进本模块的输出。
    await client.query(
      "UPDATE worker_bank_accounts SET account_number_ciphertext = $2, account_number_masked = $3 WHERE user_id = $1",
      [userId, ciphertext, masked],
    );
    result.rotated += 1;
    await client.query("COMMIT");
    committed = true;
  } finally {
    if (!committed) await client.query("ROLLBACK");
  }
}
