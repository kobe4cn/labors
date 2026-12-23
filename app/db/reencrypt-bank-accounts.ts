// 银行账号的应用层加密（ADR 0015）：密钥轮换后手动用当前密钥重新加密
//（#1645、#1721）。只给手动 CLI（npm run db:reencrypt-bank-accounts）
// 调用，Web 进程和调度进程都不跑它（#1329 的 decided：轮换只做手动脚本）。
//
// 三张表逐行处理，每批 500 行：worker_bank_accounts 按 user_id 游标、
// payout_lines 与 worker_identity_verifications 按行 id 游标推进。
// - worker_bank_accounts（#1645 建，#1669 去掉回填）：只处理密文列——
//   明文列 account_number 已在迁移 0063 删除（#1379 拆 1/2），库里没有
//   回填的来源；密文版本不是当前版本的行先解密密文、再用当前密钥重新
//   加密，同时按解密明文重算掩码（掩码必须用 maskNzBankAccount 算——
//   PG 读取原样信任非空的掩码列，写错会直接显示在「我的设置」页上）。
// - payout_lines（#1721 建，#1762 去掉回填）：同样只处理密文列——明文列
//   account_number 已在迁移 0067 删除；密文版本不是当前版本的行轮换，
//   掩码不变（掩码与版本无关，建批时已按当时的明文算好）。
// - worker_identity_verifications（#2591 建表，#2609 接上）：法定姓名
//   legal_name_enc 与证件号 id_number_enc 两列，加密与银行账号同一套
//   密钥、AAD 带字段域（#2608）。两列分别判断、任一列要轮换时在同一个
//   UPDATE 里写回，一列失败整行不动计入 failed；NULL 列不解、不写、
//   不算失败；这张表没有掩码列。
// 每行的读和写在同一个事务里完成，先 FOR UPDATE 锁行、加锁后重新判断
//（Web 端可能并发重写这一行）。失败（密文格式不对、密钥版本没配置、
// 加解密失败）计入 failed 不中断整批。
//
// 银行账号与身份核验的法定姓名、证件号都是隐私数据（PROJECT.md 红线）：
// 输出只有计数，失败的行只打行的主键（userId / 行 id）和固定文案——
// 加解密模块的错误文案不带明文、密文；pg 的报错信息会带查询参数（即
// 账号、姓名、证件号的密文），所以数据库报错不在本模块打，直接抛给
// CLI 顶层中断整轮。
import type { Pool, PoolClient } from "pg";

import { maskNzBankAccount } from "../worker/bank-account";
import {
  ciphertextKeyVersion,
  decryptBankAccountNumber,
  decryptSensitiveText,
  encryptBankAccountNumber,
  encryptSensitiveText,
  readBankAccountKeys,
} from "../worker/bank-account-crypto.server";

export interface ReencryptBankAccountsResult {
  /** worker_bank_accounts 的轮换结果。 */
  bankAccounts: {
    rotated: number;
    /** 处理失败的行的 userId，按处理顺序排列。 */
    failed: string[];
  };
  /** payout_lines 的轮换结果（#1721）。 */
  payoutLines: {
    rotated: number;
    /** 处理失败的行的 id（payout_lines.id），按处理顺序排列。 */
    failed: string[];
  };
  /** worker_identity_verifications 两列密文的轮换结果（#2609，#2591 建表）。 */
  identityVerifications: {
    rotated: number;
    /** 处理失败的行的 id（worker_identity_verifications.id），按处理顺序排列。 */
    failed: string[];
  };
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
    bankAccounts: { rotated: 0, failed: [] },
    payoutLines: { rotated: 0, failed: [] },
    identityVerifications: { rotated: 0, failed: [] },
  };
  const client = await pool.connect();
  try {
    // 失败行永远满足候选条件，不能按「WHERE 待处理 LIMIT n」反复取同一批
    //（死循环）：游标推进到本批最后一个主键，失败行处理一次就过去。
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
    // payout_lines（#1721，#1762 起与 worker_bank_accounts 同一候选条件）。
    // 游标按行 id（text 的 uuid）字符串推进。
    let payoutCursor = "";
    while (true) {
      const candidates = await client.query<{ id: string }>(
        `SELECT id FROM payout_lines
         WHERE account_number_ciphertext NOT LIKE 'v' || $1 || ':%'
           AND id > $2
         ORDER BY id
         LIMIT $3`,
        [String(currentVersion), payoutCursor, batchSize],
      );
      if (candidates.rows.length === 0) break;
      for (const candidate of candidates.rows) {
        await processPayoutLineRow(
          client,
          candidate.id,
          currentVersion,
          result,
          error,
        );
      }
      payoutCursor = candidates.rows[candidates.rows.length - 1].id;
    }
    // worker_identity_verifications（#2609，#2591 建表）：法定姓名与证件号
    // 两列密文。游标按行 id（text 的 uuid）字符串推进；候选条件只挑
    // 「非空且不是当前版本」的列所在的行——SQL 里 NULL NOT LIKE 结果是
    // NULL，NULL 列不会自己成为候选，也不让只有 NULL 列的行进候选。
    let identityCursor = "";
    while (true) {
      const candidates = await client.query<{ id: string }>(
        `SELECT id FROM worker_identity_verifications
         WHERE ((legal_name_enc IS NOT NULL AND legal_name_enc NOT LIKE 'v' || $1 || ':%')
             OR (id_number_enc IS NOT NULL AND id_number_enc NOT LIKE 'v' || $1 || ':%'))
           AND id > $2
         ORDER BY id
         LIMIT $3`,
        [String(currentVersion), identityCursor, batchSize],
      );
      if (candidates.rows.length === 0) break;
      for (const candidate of candidates.rows) {
        await processIdentityRow(
          client,
          candidate.id,
          currentVersion,
          result,
          error,
        );
      }
      identityCursor = candidates.rows[candidates.rows.length - 1].id;
    }
  } finally {
    client.release();
  }
  log(
    `worker_bank_accounts：已轮换 ${result.bankAccounts.rotated} 行，失败 ${result.bankAccounts.failed.length} 行`,
  );
  log(
    `payout_lines：已轮换 ${result.payoutLines.rotated} 行，失败 ${result.payoutLines.failed.length} 行`,
  );
  log(
    `worker_identity_verifications：已轮换 ${result.identityVerifications.rotated} 行，失败 ${result.identityVerifications.failed.length} 行`,
  );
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
      result.bankAccounts.failed.push(userId);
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
    result.bankAccounts.rotated += 1;
    await client.query("COMMIT");
    committed = true;
  } finally {
    if (!committed) await client.query("ROLLBACK");
  }
}

/**
 * payout_lines 一行的完整处理（#1721，照 processRow）：事务里 FOR UPDATE
 * 锁行、重新判断、加解密、写库。加解密失败计入 failed 继续下一行；数据库
 * 报错不接（错误信息会带完整账号），抛给上层中断整轮。AAD 用该行的
 * worker_id（与 savePayoutWithLines 建批一致）。轮换只写密文列：掩码不变
 * （掩码与版本无关，建批时已算好；与 bank_accounts 的轮换不同，那里按
 * 解出的明文重算）。
 */
async function processPayoutLineRow(
  client: PoolClient,
  lineId: string,
  currentVersion: number,
  result: ReencryptBankAccountsResult,
  error: (line: string) => void,
): Promise<void> {
  await client.query("BEGIN");
  let committed = false;
  try {
    const locked = await client.query<{
      worker_id: string;
      account_number_ciphertext: string;
    }>(
      `SELECT worker_id, account_number_ciphertext
       FROM payout_lines WHERE id = $1 FOR UPDATE`,
      [lineId],
    );
    const row = locked.rows[0];
    if (!row) {
      // 候选行在锁行前被删掉（批次清理等并发）：没有可处理的行。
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
    // 密钥），按行计入 failed、不中断整批。以密文为准：先解密、再用
    // 当前密钥重新加密。
    let ciphertext: string;
    try {
      const plaintext = decryptBankAccountNumber(row.worker_id, plan.ciphertext);
      ciphertext = encryptBankAccountNumber(row.worker_id, plaintext);
    } catch (cryptoError) {
      result.payoutLines.failed.push(lineId);
      // 这里接住的只有加解密模块抛的错误，它们的 message 都是模块里的固定
      // 文案（不带账号、密文、密钥，见 bank-account-crypto.server.ts 头注释）；
      // pg 的报错不在这个 try 里，不会走到这一行。
      error(
        `${lineId}：${cryptoError instanceof Error ? cryptoError.message : String(cryptoError)}`,
      );
      await client.query("COMMIT");
      committed = true;
      return;
    }
    // 只写密文列：掩码不变。数据库报错直接抛：pg 的 message 会带查询
    // 参数（完整账号），不能进本模块的输出。
    await client.query(
      "UPDATE payout_lines SET account_number_ciphertext = $2 WHERE id = $1",
      [lineId, ciphertext],
    );
    result.payoutLines.rotated += 1;
    await client.query("COMMIT");
    committed = true;
  } finally {
    if (!committed) await client.query("ROLLBACK");
  }
}

/**
 * worker_identity_verifications 一行的完整处理（#2609，#2591 建表，照
 * processPayoutLineRow）：事务里 FOR UPDATE 锁行、逐列重新判断、加解密、
 * 写库。加解密失败计入 failed 继续下一行；数据库报错不接（错误信息会带
 * 查询参数），抛给上层中断整轮。AAD 按字段域（#2608）：两列各用自己的
 * 域前缀，一列的密文复制到另一列解不出。任一列失败整行不写（加解密都在
 * UPDATE 之前，失败的行两列都保持原样）。
 */
async function processIdentityRow(
  client: PoolClient,
  rowId: string,
  currentVersion: number,
  result: ReencryptBankAccountsResult,
  error: (line: string) => void,
): Promise<void> {
  await client.query("BEGIN");
  let committed = false;
  try {
    const locked = await client.query<{
      worker_id: string;
      legal_name_enc: string | null;
      id_number_enc: string | null;
    }>(
      `SELECT worker_id, legal_name_enc, id_number_enc
       FROM worker_identity_verifications WHERE id = $1 FOR UPDATE`,
      [rowId],
    );
    const row = locked.rows[0];
    if (!row) {
      // 候选行在锁行前被删掉（并发）：没有可处理的行。
      await client.query("COMMIT");
      committed = true;
      return;
    }
    // 逐列判断：NULL 列不解、不写、不算失败（候选条件也挑不中只有
    // NULL 列的行）；一列已是当前版本时另一列照常轮换。
    const legalPlan: RowPlan =
      row.legal_name_enc === null
        ? { action: "skip" }
        : planBankAccountRow(row.legal_name_enc, currentVersion);
    const idNumberPlan: RowPlan =
      row.id_number_enc === null
        ? { action: "skip" }
        : planBankAccountRow(row.id_number_enc, currentVersion);
    if (legalPlan.action === "skip" && idNumberPlan.action === "skip") {
      // 候选行在锁行前已被并发写回当前版本：没有要轮换的列。
      await client.query("COMMIT");
      committed = true;
      return;
    }
    // 加解密在写库之前：抛的都是加密模块的固定文案（不带明文、密文、
    // 密钥），按行计入 failed、不中断整批。以密文为准：先解密、再用
    // 当前密钥重新加密；不轮换的列原值原样写回（NULL 保持 NULL）。
    let legalNameEnc = row.legal_name_enc;
    let idNumberEnc = row.id_number_enc;
    try {
      if (legalPlan.action === "rotate") {
        legalNameEnc = encryptSensitiveText(
          "legalName",
          row.worker_id,
          decryptSensitiveText("legalName", row.worker_id, legalPlan.ciphertext),
        );
      }
      if (idNumberPlan.action === "rotate") {
        idNumberEnc = encryptSensitiveText(
          "idNumber",
          row.worker_id,
          decryptSensitiveText(
            "idNumber",
            row.worker_id,
            idNumberPlan.ciphertext,
          ),
        );
      }
    } catch (cryptoError) {
      result.identityVerifications.failed.push(rowId);
      // 这里接住的只有加解密模块抛的错误，它们的 message 都是模块里的
      // 固定文案（不带明文、密文、密钥，见 bank-account-crypto.server.ts
      // 头注释）；pg 的报错不在这个 try 里，不会走到这一行。
      error(
        `${rowId}：${cryptoError instanceof Error ? cryptoError.message : String(cryptoError)}`,
      );
      await client.query("COMMIT");
      committed = true;
      return;
    }
    // 两列在同一个 UPDATE 里写回：verified 行两列都非空（CHECK 约束），
    // 原值原样写回不会破坏它。数据库报错直接抛：pg 的 message 会带查询
    // 参数（密文），不能进本模块的输出。
    await client.query(
      `UPDATE worker_identity_verifications
       SET legal_name_enc = $2, id_number_enc = $3 WHERE id = $1`,
      [rowId, legalNameEnc, idNumberEnc],
    );
    result.identityVerifications.rotated += 1;
    await client.query("COMMIT");
    committed = true;
  } finally {
    if (!committed) await client.query("ROLLBACK");
  }
}
