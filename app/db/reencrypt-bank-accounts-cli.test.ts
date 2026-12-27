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
// 「没连库」用本地 TCP 服务端计数来证明：服务端收到连接就计数并立刻断开，
// 生产缺密钥那条断言连接数为 0；连不上库那条用同一个服务端断言连接数 ≥ 1，
// 证明监听本身有效（否则「0 次连接」可能只是连错了地方）。
// 成功轮换要写库，由 db/reencrypt-bank-accounts.test.ts 在 PG 测试库上
// 覆盖 reencryptBankAccounts 本身（本命令就是给生产用的，不判 isProduction
// 拒绝运行）。
import { spawn } from "node:child_process";
import { createServer, type AddressInfo, type Server } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const CLI = join(ROOT, "app", "db", "reencrypt-bank-accounts-cli.ts");
const TSX = join(ROOT, "node_modules", ".bin", "tsx");

const UNEXPECTED_FAILURE =
  "银行账号与身份核验密钥轮换失败：处理中断，未完成。请检查数据库连接与 BANK_ACCOUNT_ENCRYPTION_KEYS 配置后重跑";

// 非 32 字节不可；这里造一个不是仓库开发回退密钥的合法密钥（32 字节）。
const TEST_KEY = Buffer.from("a".repeat(32), "utf8").toString("base64");

const DB_PASSWORD = "re-pw-1805-secret";

// 假数据库：收到连接就计数、立刻断开，客户端拿到连接中断、走兜底文案。
let server: Server;
let connections = 0;
let dbUrl = "";

beforeAll(async () => {
  server = createServer((socket) => {
    connections += 1;
    socket.destroy();
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const { port } = server.address() as AddressInfo;
  // 连接串带可认出的假密码，断言输出里不回显。
  dbUrl = `postgres://re_user:${DB_PASSWORD}@127.0.0.1:${port}/labors`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  connections = 0;
});

/**
 * 跑一次 CLI，返回退出码、stdout 和 stderr（子进程起不来、超时或被杀掉都会让用例失败）。
 * 用异步 spawn：spawnSync 会阻塞事件循环，假数据库服务端在子进程运行期间收不到连接。
 * 密钥和 DATABASE_URL 显式给值：定义成空串或合法值后，子进程不会去读宿主机的 .env
 *（bank-account-crypto.server.ts 只在变量 undefined 时读 .env）。
 */
function runCli(
  env: Record<string, string> = {},
): Promise<{ status: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(TSX, [CLI], {
      cwd: ROOT,
      timeout: 30_000,
      env: {
        PATH: process.env.PATH ?? "",
        HOME: process.env.HOME ?? "",
        DATABASE_URL: dbUrl,
        ...env,
      },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("close", (code, signal) => {
      if (signal) {
        reject(new Error(`CLI 被信号 ${signal} 终止`));
        return;
      }
      resolve({ status: code ?? -1, stdout, stderr });
    });
  });
}

// 负载下 tsx 冷启动会超过 vitest 默认 5 秒：用例超时对齐子进程超时 + 5 秒（#3141）。
describe("reencrypt-bank-accounts-cli：生产模式缺密钥", { timeout: 35_000 }, () => {
  it("NODE_ENV=production 且 BANK_ACCOUNT_ENCRYPTION_KEYS 为空串：退出码 1，stderr 只有固定兜底文案，stdout 为空，没连库", async () => {
    const run = await runCli({
      NODE_ENV: "production",
      BANK_ACCOUNT_ENCRYPTION_KEYS: "",
    });

    expect(run).toEqual({
      status: 1,
      stdout: "",
      stderr: `${UNEXPECTED_FAILURE}\n`,
    });
    expect((run.stdout + run.stderr).includes(DB_PASSWORD)).toBe(false);
    expect(connections).toBe(0);
  }, 35_000);
});

describe("reencrypt-bank-accounts-cli：密钥合法但连不上数据库", { timeout: 35_000 }, () => {
  it("退出码 1，stderr 只有一条固定兜底文案，stdout 为空，不回显连接串的密码；确实连过假数据库", async () => {
    const run = await runCli({
      BANK_ACCOUNT_ENCRYPTION_KEYS: `2:${TEST_KEY}`,
    });

    expect(run).toEqual({
      status: 1,
      stdout: "",
      stderr: `${UNEXPECTED_FAILURE}\n`,
    });
    expect((run.stdout + run.stderr).includes(DB_PASSWORD)).toBe(false);
    expect(connections).toBeGreaterThanOrEqual(1);
  }, 35_000);
});
