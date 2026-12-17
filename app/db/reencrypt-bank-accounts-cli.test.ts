// reencrypt-bank-accounts-cli.ts 有顶层 await（import 即执行），不能在测试
// 进程里 import；照 restore-check-cli.test.ts / operator-create-cli.test.ts
// 的做法用 tsx 子进程真实运行，断言退出码和 stdout / stderr 的完整文案
//（固定文案在这里逐字锁住：改文案的 PR 必须有意改测试）。
//
// 本 CLI 不读 argv，没有参数缺失的失败路径；两个失败路径是：
// - 生产模式没配 BANK_ACCOUNT_ENCRYPTION_KEYS：密钥配置在碰库之前就抛
//  （app/db/reencrypt-bank-accounts.ts 先读密钥再连库），走兜底文案——
//   生产不是静默退回开发回退密钥的那条路，这里逐字锁住。
// - 密钥配置合法但连不上库：兜底文案。
// 成功轮换要写库，由 db/reencrypt-bank-accounts.test.ts 在 PG 测试库上
// 覆盖 reencryptBankAccounts 本身（本命令就是给生产用的，不判 isProduction
// 拒绝运行）。
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const CLI = join(ROOT, "app", "db", "reencrypt-bank-accounts-cli.ts");
const TSX = join(ROOT, "node_modules", ".bin", "tsx");

const UNEXPECTED_FAILURE =
  "银行账号密钥轮换失败：处理中断，未完成。请检查数据库连接与 BANK_ACCOUNT_ENCRYPTION_KEYS 配置后重跑";

// 非 32 字节不可；这里造一个不是仓库开发回退密钥的合法密钥（32 字节）。
const TEST_KEY = Buffer.from("a".repeat(32), "utf8").toString("base64");

// 连接串带可认出的假密码和假主机，端口 1 没有服务、连接立刻被拒；
// 密钥显式给值：定义成空串或合法值后，子进程不会去读宿主机的 .env
//（bank-account-crypto.server.ts 只在变量 undefined 时读 .env）。
const CHILD_BASE_ENV: Record<string, string> = {
  PATH: process.env.PATH ?? "",
  HOME: process.env.HOME ?? "",
  DATABASE_URL:
    "postgres://re_user:re-pw-1805-secret@orig-db.internal:1/labors",
};

/** 跑一次 CLI，返回退出码、stdout 和 stderr（子进程起不来或被杀掉都会让用例失败）。 */
function runCli(
  env: Record<string, string> = {},
): { status: number; stdout: string; stderr: string } {
  const result = spawnSync(TSX, [CLI], {
    cwd: ROOT,
    encoding: "utf8",
    timeout: 30_000,
    env: { ...CHILD_BASE_ENV, ...env },
  });
  if (result.error) throw result.error;
  return {
    status: result.status ?? -1,
    stdout: result.stdout,
    stderr: result.stderr,
  };
}

describe("reencrypt-bank-accounts-cli：生产模式缺密钥", () => {
  it("NODE_ENV=production 且 BANK_ACCOUNT_ENCRYPTION_KEYS 为空串：退出码 1，stderr 只有固定兜底文案，stdout 为空，没连库", () => {
    const run = runCli({
      NODE_ENV: "production",
      BANK_ACCOUNT_ENCRYPTION_KEYS: "",
    });

    expect(run).toEqual({
      status: 1,
      stdout: "",
      stderr: `${UNEXPECTED_FAILURE}\n`,
    });
  });
});

describe("reencrypt-bank-accounts-cli：密钥合法但连不上数据库", () => {
  it("退出码 1，stderr 只有一条固定兜底文案，stdout 为空，不回显连接串的密码与主机", () => {
    const run = runCli({
      BANK_ACCOUNT_ENCRYPTION_KEYS: `2:${TEST_KEY}`,
    });

    expect(run).toEqual({
      status: 1,
      stdout: "",
      stderr: `${UNEXPECTED_FAILURE}\n`,
    });
    expect((run.stdout + run.stderr).includes("re-pw-1805-secret")).toBe(false);
    expect((run.stdout + run.stderr).includes("orig-db.internal")).toBe(false);
  });
});
