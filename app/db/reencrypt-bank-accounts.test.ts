import { Pool } from "pg";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import { testBankAccountKey } from "../test/bank-account-keys";
import { maskNzBankAccount } from "../worker/bank-account";
import {
  decryptBankAccountNumber,
  encryptBankAccountNumber,
} from "../worker/bank-account-crypto.server";
import { runMigrations } from "./migrate";
import { PostgresRepository } from "./postgres-repository";
import {
  planBankAccountRow,
  reencryptBankAccounts,
} from "./reencrypt-bank-accounts";
import { describePg, pgTestUrl, truncateAll } from "./test-db";

// 密钥值一眼能认出是哪一把（0x11 重复 32 次的 base64）。
const KEYS_V1 = testBankAccountKey(1, 0x11);
const KEYS_V2_FIRST = `${testBankAccountKey(2, 0x22)},${KEYS_V1}`;
const KEYS_V2_FIRST_WITH_OTHER_V1 = `${testBankAccountKey(2, 0x22)},${testBankAccountKey(1, 0x33)}`;

const ACCOUNT_A = "12-3456-7654367-000";
const ACCOUNT_B = "03-0502-0123456-031";
const ACCOUNT_C = "06-0901-0234567-004";

// 银行账号加密失败：明文不是规范化的新西兰银行账号（加解密模块的固定文案）。
const REJECTED_PLAINTEXT =
  "银行账号加密失败：明文不是规范化的新西兰银行账号";
const MALFORMED_CIPHERTEXT = "银行账号解密失败：密文格式不对";
const UNKNOWN_KEY_VERSION = "银行账号解密失败：密文用的密钥版本没有配置";
const AUTH_FAILED =
  "银行账号解密失败：密钥不对、密文被篡改，或不属于这个 Worker";

describe("planBankAccountRow（逐行判断的纯函数）", () => {
  // 各段按严格 base64 现算（Buffer.alloc 的编码必然规范）：iv 12 字节、
  // tag 16 字节，手写字母凑段长会被 decodeBase64 的末尾比特检查挡掉。
  const WELL_FORMED_V1 = `v1:${Buffer.alloc(12, 1).toString("base64")}:${Buffer.alloc(16, 1).toString("base64")}:YQ==`;

  it("密文为空（NULL 或空串）回填", () => {
    expect(planBankAccountRow(null, 1)).toEqual({ action: "backfill" });
    expect(planBankAccountRow("", 1)).toEqual({ action: "backfill" });
  });

  it("密文版本不是当前版本、格式不对、密钥版本没配置都轮换（由 decrypt 抛固定文案计入 failed）", () => {
    expect(planBankAccountRow(WELL_FORMED_V1.replace("v1:", "v2:"), 1)).toEqual(
      {
        action: "rotate",
        ciphertext: WELL_FORMED_V1.replace("v1:", "v2:"),
      },
    );
    // 格式不对（v0 不是合法版本号）→ 轮换路径上抛「密文格式不对」。
    expect(planBankAccountRow("v0:garbage", 1)).toEqual({
      action: "rotate",
      ciphertext: "v0:garbage",
    });
    // 版本没配置 → 轮换路径上抛「密文用的密钥版本没有配置」。
    expect(planBankAccountRow(WELL_FORMED_V1.replace("v1:", "v99:"), 1)).toEqual(
      {
        action: "rotate",
        ciphertext: WELL_FORMED_V1.replace("v1:", "v99:"),
      },
    );
  });

  it("已是当前版本的行跳过", () => {
    expect(planBankAccountRow(WELL_FORMED_V1, 1)).toEqual({ action: "skip" });
  });
});

describePg("reencryptBankAccounts（银行账号加密回填 / 轮换）", () => {
  let pool: Pool;
  let phoneSeq = 0;

  beforeAll(async () => {
    pool = new Pool({ connectionString: pgTestUrl() });
    await runMigrations(pool);
  });

  beforeEach(async () => {
    await truncateAll(pool);
    // 每个用例自己 stub 密钥（换密钥的用例再覆盖），不依赖宿主机 .env。
    vi.stubEnv("BANK_ACCOUNT_ENCRYPTION_KEYS", KEYS_V1);
  });

  // 下面换了加密密钥的用例靠它恢复：密钥配置漏到别的用例里，别的用例会
  // 用错误的密钥加解密。
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  afterAll(async () => {
    await pool.end();
  });

  /** 建一个 Worker 用户，手机号用例内递增保证唯一。 */
  async function insertUser(userId: string): Promise<void> {
    phoneSeq += 1;
    await pool.query(
      "INSERT INTO users (id, phone, role, created_at) VALUES ($1, $2, 'worker', now())",
      [userId, `+64219997${String(1000 + phoneSeq)}`],
    );
  }

  /** 直接写一行 worker_bank_accounts：密文、掩码默认空（回填前的旧行）。 */
  async function insertBankRow(
    userId: string,
    accountNumber: string,
    ciphertext: string | null = null,
  ): Promise<void> {
    await insertUser(userId);
    await pool.query(
      `INSERT INTO worker_bank_accounts
        (user_id, account_name, account_number, account_number_ciphertext, account_number_masked, updated_at)
       VALUES ($1, 'A Ngata', $2, $3, NULL, '2026-12-14T08:00:00.000Z')`,
      [userId, accountNumber, ciphertext],
    );
  }

  async function readBankRow(userId: string): Promise<{
    account_number: string;
    account_number_ciphertext: string | null;
    account_number_masked: string | null;
  }> {
    const result = await pool.query<{
      account_number: string;
      account_number_ciphertext: string | null;
      account_number_masked: string | null;
    }>(
      "SELECT account_number, account_number_ciphertext, account_number_masked FROM worker_bank_accounts WHERE user_id = $1",
      [userId],
    );
    return result.rows[0];
  }

  async function readAllRows(): Promise<
    Array<{
      user_id: string;
      account_number: string;
      account_number_ciphertext: string | null;
      account_number_masked: string | null;
    }>
  > {
    const result = await pool.query<{
      user_id: string;
      account_number: string;
      account_number_ciphertext: string | null;
      account_number_masked: string | null;
    }>(
      "SELECT user_id, account_number, account_number_ciphertext, account_number_masked FROM worker_bank_accounts ORDER BY user_id",
    );
    return result.rows;
  }

  it("密文为空的旧行：用明文列加密回填并写入掩码，listWorkerBankAccountsForPayout 读回原账号", async () => {
    await insertBankRow("reencrypt-legacy-1", ACCOUNT_A);

    const result = await reencryptBankAccounts(pool);
    expect(result).toEqual({ backfilled: 1, rotated: 0, failed: [] });

    const row = await readBankRow("reencrypt-legacy-1");
    // 明文列不动（删列是 #1379 的事）。
    expect(row.account_number).toBe(ACCOUNT_A);
    // 密文前缀是当前版本，解回原账号。
    expect(row.account_number_ciphertext).toMatch(/^v1:/);
    expect(
      decryptBankAccountNumber(
        "reencrypt-legacy-1",
        row.account_number_ciphertext as string,
      ),
    ).toBe(ACCOUNT_A);
    // 掩码列是 maskNzBankAccount 的结果，不是明文。
    expect(row.account_number_masked).toBe(maskNzBankAccount(ACCOUNT_A));

    // 唯一的解密读取入口读回原账号（#1463）。
    const repo = new PostgresRepository(pool);
    expect(await repo.listWorkerBankAccountsForPayout()).toEqual([
      {
        userId: "reencrypt-legacy-1",
        accountName: "A Ngata",
        accountNumber: ACCOUNT_A,
        updatedAt: new Date("2026-12-14T08:00:00.000Z"),
      },
    ]);
  });

  it("回填后全表掩码列都是 maskNzBankAccount(account_number) 的结果（逐行比对），不是明文或别的格式", async () => {
    await insertBankRow("reencrypt-mask-1", ACCOUNT_A);
    await insertBankRow("reencrypt-mask-2", ACCOUNT_B);
    await insertBankRow("reencrypt-mask-3", ACCOUNT_C);

    const result = await reencryptBankAccounts(pool);
    expect(result).toEqual({ backfilled: 3, rotated: 0, failed: [] });

    const rows = await readAllRows();
    expect(rows).toHaveLength(3);
    for (const row of rows) {
      expect(row.account_number_masked).toBe(
        maskNzBankAccount(row.account_number),
      );
      // 掩码列打点格式：银行 2 位明文 + 全打点的支行 / 账号 + 后缀末 2 位。
      expect(row.account_number_masked).toMatch(
        /^[0-9]{2}-•{4}-•{5}[0-9]{2}-[0-9]{2}$/,
      );
      expect(row.account_number_masked).not.toBe(row.account_number);
    }
  });

  it("密文版本不是当前版本：先解密密文再用当前密钥重新加密，前缀变成新版本", async () => {
    const legacyCiphertext = encryptBankAccountNumber(
      "reencrypt-rotate-1",
      ACCOUNT_A,
    );
    expect(legacyCiphertext).toMatch(/^v1:/);
    await insertBankRow("reencrypt-rotate-1", ACCOUNT_A, legacyCiphertext);

    // 新密钥放第一项，旧密钥留在后面（轮换配置）。
    vi.stubEnv("BANK_ACCOUNT_ENCRYPTION_KEYS", KEYS_V2_FIRST);
    const result = await reencryptBankAccounts(pool);
    expect(result).toEqual({ backfilled: 0, rotated: 1, failed: [] });

    const row = await readBankRow("reencrypt-rotate-1");
    expect(row.account_number_ciphertext).toMatch(/^v2:/);
    // 随机 iv：确实是重新加密，不是原密文。
    expect(row.account_number_ciphertext).not.toBe(legacyCiphertext);
    expect(
      decryptBankAccountNumber(
        "reencrypt-rotate-1",
        row.account_number_ciphertext as string,
      ),
    ).toBe(ACCOUNT_A);
    expect(row.account_number_masked).toBe(maskNzBankAccount(ACCOUNT_A));
    expect(row.account_number).toBe(ACCOUNT_A);
  });

  it("轮换以密文为准：明文列被改过，重新加密的仍是原密文里的账号，明文列不动", async () => {
    const legacyCiphertext = encryptBankAccountNumber(
      "reencrypt-rotate-2",
      ACCOUNT_A,
    );
    await insertBankRow("reencrypt-rotate-2", ACCOUNT_A, legacyCiphertext);
    // 明文列被改成另一个合法账号（SQL 直写或旧数据漂移）。
    await pool.query(
      "UPDATE worker_bank_accounts SET account_number = $2 WHERE user_id = $1",
      ["reencrypt-rotate-2", ACCOUNT_B],
    );

    vi.stubEnv("BANK_ACCOUNT_ENCRYPTION_KEYS", KEYS_V2_FIRST);
    const result = await reencryptBankAccounts(pool);
    expect(result).toEqual({ backfilled: 0, rotated: 1, failed: [] });

    const row = await readBankRow("reencrypt-rotate-2");
    // 以密文为准：解出的是原密文里的账号，不是明文列里的。
    expect(
      decryptBankAccountNumber(
        "reencrypt-rotate-2",
        row.account_number_ciphertext as string,
      ),
    ).toBe(ACCOUNT_A);
    expect(row.account_number_masked).toBe(maskNzBankAccount(ACCOUNT_A));
    // 明文列照旧不动。
    expect(row.account_number).toBe(ACCOUNT_B);
  });

  it("重复执行幂等：第二次三个计数都是 0，行不再被改写", async () => {
    await insertBankRow("reencrypt-idem-1", ACCOUNT_A);

    const first = await reencryptBankAccounts(pool);
    expect(first).toEqual({ backfilled: 1, rotated: 0, failed: [] });
    const afterFirst = await readBankRow("reencrypt-idem-1");

    const second = await reencryptBankAccounts(pool);
    expect(second).toEqual({ backfilled: 0, rotated: 0, failed: [] });
    expect(await readBankRow("reencrypt-idem-1")).toEqual(afterFirst);
  });

  it("已是当前版本的行跳过：不重新加密，缺掩码列也不补", async () => {
    const ciphertext = encryptBankAccountNumber(
      "reencrypt-skip-1",
      ACCOUNT_A,
    );
    await insertBankRow("reencrypt-skip-1", ACCOUNT_A, ciphertext);

    const result = await reencryptBankAccounts(pool);
    expect(result).toEqual({ backfilled: 0, rotated: 0, failed: [] });

    const row = await readBankRow("reencrypt-skip-1");
    expect(row.account_number_ciphertext).toBe(ciphertext);
    expect(row.account_number_masked).toBeNull();
  });

  it("非规范明文的旧行计入 failed（不打账号）：其余行照常处理，console 输出只有计数和固定文案", async () => {
    await insertBankRow("reencrypt-bad-plain", "not-a-bank-account");
    // 2 位后缀的旧写法 parse 能通过，但不是规范化账号，同样进 failed。
    await insertBankRow("reencrypt-bad-suffix", "12-3456-7654367-00");
    await insertBankRow("reencrypt-good-1", ACCOUNT_A);

    // 走默认参数（console.log / console.error），按完整调用参数断言。
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
    let result: Awaited<ReturnType<typeof reencryptBankAccounts>>;
    let logCalls: Array<Array<string>>;
    let errorCalls: Array<Array<string>>;
    try {
      result = await reencryptBankAccounts(pool);
      // mockRestore 会清掉 mock.calls，先在这里取。
      logCalls = log.mock.calls;
      errorCalls = errorLog.mock.calls;
    } finally {
      log.mockRestore();
      errorLog.mockRestore();
    }
    expect(result).toEqual({
      backfilled: 1,
      rotated: 0,
      failed: ["reencrypt-bad-plain", "reencrypt-bad-suffix"],
    });

    // 失败行不动：明文原样、密文仍为空。
    expect(await readBankRow("reencrypt-bad-plain")).toEqual({
      account_number: "not-a-bank-account",
      account_number_ciphertext: null,
      account_number_masked: null,
    });
    expect((await readBankRow("reencrypt-good-1")).account_number_masked).toBe(
      maskNzBankAccount(ACCOUNT_A),
    );

    // 固定文案逐条比对：失败的行只打 userId 和文案，不打账号。
    expect(errorCalls).toEqual([
      [`reencrypt-bad-plain：${REJECTED_PLAINTEXT}`],
      [`reencrypt-bad-suffix：${REJECTED_PLAINTEXT}`],
    ]);
    expect(logCalls).toEqual([
      ["已回填 1 行，已轮换 0 行，失败 2 行"],
    ]);
  });

  it("密文格式不对、密钥版本没配置、解密失败都计入 failed：其余行照常处理，log / error 完整参数里没有账号、密文、密钥", async () => {
    // 密文格式不对（v0 不是合法版本号）。
    await insertBankRow("reencrypt-f-malformed", ACCOUNT_A, "v0:not-a-ciphertext");
    // 密钥版本没配置：真密文改前缀成 v99。
    const v99Ciphertext = encryptBankAccountNumber(
      "reencrypt-f-unknown",
      ACCOUNT_B,
    ).replace(/^v1:/, "v99:");
    await insertBankRow("reencrypt-f-unknown", ACCOUNT_B, v99Ciphertext);
    // 解密失败：v1 密文是用另一把密钥加密的（轮换后旧密钥丢了、配了错的）。
    const wrongKeyCiphertext = await (async () => {
      vi.stubEnv("BANK_ACCOUNT_ENCRYPTION_KEYS", KEYS_V1);
      return encryptBankAccountNumber("reencrypt-f-auth", ACCOUNT_C);
    })();
    await insertBankRow("reencrypt-f-auth", ACCOUNT_C, wrongKeyCiphertext);
    // 对照行：v1 密文、密钥与配置里的 v1（0x33）一致，轮换成功。
    const goodCiphertext = await (async () => {
      vi.stubEnv("BANK_ACCOUNT_ENCRYPTION_KEYS", testBankAccountKey(1, 0x33));
      return encryptBankAccountNumber("reencrypt-rot-ok-1", ACCOUNT_A);
    })();
    await insertBankRow("reencrypt-rot-ok-1", ACCOUNT_A, goodCiphertext);

    // 运行时的配置：v2 是当前加密密钥，v1 留 0x33 那把只用于解密。
    vi.stubEnv("BANK_ACCOUNT_ENCRYPTION_KEYS", KEYS_V2_FIRST_WITH_OTHER_V1);

    const log = vi.fn<(line: string) => void>();
    const errorLog = vi.fn<(line: string) => void>();
    const result = await reencryptBankAccounts(
      pool,
      log,
      errorLog,
      500,
    );
    // 处理顺序按 user_id：f-auth < f-malformed < f-unknown < rot-ok-1。
    expect(result).toEqual({
      backfilled: 0,
      rotated: 1,
      failed: [
        "reencrypt-f-auth",
        "reencrypt-f-malformed",
        "reencrypt-f-unknown",
      ],
    });

    // 固定文案与调用次数逐条比对。
    expect(errorLog.mock.calls).toEqual([
      [`reencrypt-f-auth：${AUTH_FAILED}`],
      [`reencrypt-f-malformed：${MALFORMED_CIPHERTEXT}`],
      [`reencrypt-f-unknown：${UNKNOWN_KEY_VERSION}`],
    ]);
    expect(log.mock.calls).toEqual([
      ["已回填 0 行，已轮换 1 行，失败 3 行"],
    ]);

    // 完整参数里没有账号、密文片段、密钥材料（console.log / console.error
    // 都要查：pg / 加解密的报错都可能从这里带出敏感值）。
    const keyMaterial = Buffer.alloc(32, 0x22).toString("base64");
    const secrets = [
      ACCOUNT_A,
      ACCOUNT_B,
      ACCOUNT_C,
      wrongKeyCiphertext,
      goodCiphertext,
      v99Ciphertext,
      keyMaterial,
    ];
    for (const call of [...log.mock.calls, ...errorLog.mock.calls]) {
      for (const arg of call) {
        for (const secret of secrets) {
          expect(arg).not.toContain(secret);
        }
      }
    }

    // 失败行不动，对照行重新加密成 v2。
    expect(await readBankRow("reencrypt-f-malformed")).toEqual({
      account_number: ACCOUNT_A,
      account_number_ciphertext: "v0:not-a-ciphertext",
      account_number_masked: null,
    });
    expect(await readBankRow("reencrypt-f-unknown")).toEqual({
      account_number: ACCOUNT_B,
      account_number_ciphertext: v99Ciphertext,
      account_number_masked: null,
    });
    expect(await readBankRow("reencrypt-f-auth")).toEqual({
      account_number: ACCOUNT_C,
      account_number_ciphertext: wrongKeyCiphertext,
      account_number_masked: null,
    });
    expect(
      decryptBankAccountNumber(
        "reencrypt-rot-ok-1",
        (await readBankRow("reencrypt-rot-ok-1")).account_number_ciphertext ??
          "",
      ),
    ).toBe(ACCOUNT_A);
  });

  it("批大小小于行数：游标推进正确，失败行不会造成死循环", async () => {
    await insertBankRow("cursor-a-good", ACCOUNT_A);
    await insertBankRow("cursor-b-bad-plain", "not-a-bank-account");
    const v1Ciphertext = encryptBankAccountNumber("cursor-c-rot", ACCOUNT_B);
    await insertBankRow("cursor-c-rot", ACCOUNT_B, v1Ciphertext);
    await insertBankRow("cursor-d-bad-ct", ACCOUNT_C, "v0:not-a-ciphertext");
    await insertBankRow("cursor-e-good", ACCOUNT_C);

    // 批大小 2：5 行分 3 批，失败行（b、d）也占批次，靠游标推进过去。
    vi.stubEnv("BANK_ACCOUNT_ENCRYPTION_KEYS", KEYS_V2_FIRST);
    const result = await reencryptBankAccounts(pool, console.log, console.error, 2);
    expect(result).toEqual({
      backfilled: 2,
      rotated: 1,
      failed: ["cursor-b-bad-plain", "cursor-d-bad-ct"],
    });

    const rows = await readAllRows();
    expect(rows).toHaveLength(5);
    const byUser = new Map(rows.map((row) => [row.user_id, row]));
    // 成功的三行都换成当前版本密文、写上掩码。
    for (const userId of ["cursor-a-good", "cursor-c-rot", "cursor-e-good"]) {
      const row = byUser.get(userId);
      expect(row?.account_number_ciphertext).toMatch(/^v2:/);
      expect(
        decryptBankAccountNumber(
          userId,
          row?.account_number_ciphertext as string,
        ),
      ).toBe(rowPlainOf(userId));
      expect(row?.account_number_masked).toBe(
        maskNzBankAccount(rowPlainOf(userId)),
      );
    }
    // 失败的两行原样。
    expect(byUser.get("cursor-b-bad-plain")).toEqual({
      user_id: "cursor-b-bad-plain",
      account_number: "not-a-bank-account",
      account_number_ciphertext: null,
      account_number_masked: null,
    });
    expect(byUser.get("cursor-d-bad-ct")).toEqual({
      user_id: "cursor-d-bad-ct",
      account_number: ACCOUNT_C,
      account_number_ciphertext: "v0:not-a-ciphertext",
      account_number_masked: null,
    });
  });
});

/** 游标用例里各 Worker 的原账号（按 user_id）。 */
function rowPlainOf(userId: string): string {
  switch (userId) {
    case "cursor-a-good":
      return ACCOUNT_A;
    case "cursor-c-rot":
      return ACCOUNT_B;
    case "cursor-e-good":
      return ACCOUNT_C;
    default:
      throw new Error(`unexpected user ${userId}`);
  }
}
