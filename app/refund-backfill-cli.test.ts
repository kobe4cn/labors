// refund-backfill-cli.ts 有顶层 await（import 即执行），不能在测试进程里
// import；照 restore-check-cli.test.ts 的做法用 tsx 子进程真实运行，断言
// 退出码和 stdout / stderr 的完整文案（固定文案在这里逐字锁住：改文案的
// PR 必须有意改测试）。
//
// 子进程不连可用库：参数校验在碰连接池之前，缺参 / 坏参数用例不连库；
// 合法参数的用例把连接串端口设成 1（没有服务，连接立刻被拒，不依赖
// 外部 DNS），走「连不上库」的兜底文案。补录成功要连真库，由
// db/postgres-repository.test.ts 的 backfillRefund 用例在 PG 测试库上覆盖
// （本命令就是给生产用的，不判 isProduction 拒绝运行）。
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const CLI = join(ROOT, "app", "refund-backfill-cli.ts");
const TSX = join(ROOT, "node_modules", ".bin", "tsx");

const USAGE =
  "用法：db:refund-backfill --ledger-entry <分录 id> --refund <re_…> --amount <正整数，分> --refunded-at <ISO 时间> [--confirm]";
const BAD_DATABASE_URL =
  "未设置 DATABASE_URL 或连接串不合法：连接串从任务定义的 secrets 注入环境变量，请检查后重试";
const UNEXPECTED_FAILURE =
  "补录失败：数据库操作出错（请确认 DATABASE_URL 的账号密码正确、库可达后重试）";

const GOOD_ARGS = [
  "--ledger-entry",
  "0c1e5b2a-1111-4222-8333-444455556666",
  "--refund",
  "re_test123",
  "--amount",
  "6000",
  "--refunded-at",
  "2026-12-17T03:04:05Z",
];

// PATH / HOME 之外的环境变量一概不继承：连接串显式给值（带可认出的假
// 密码），不读宿主机的 .env、不连沙箱里的库。
const CHILD_BASE_ENV: Record<string, string> = {
  PATH: process.env.PATH ?? "",
  HOME: process.env.HOME ?? "",
  DATABASE_URL: "postgres://rb_user:rb-cli-pw-1826-secret@prod-db.internal:1/labors",
};

/** 跑一次 CLI，返回退出码、stdout 和 stderr（子进程起不来或被杀掉都会让用例失败）。 */
function runCli(
  args: readonly string[],
  env: Record<string, string> = {},
): { status: number; stdout: string; stderr: string } {
  const result = spawnSync(TSX, [CLI, ...args], {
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

// 负载下 tsx 冷启动会超过 vitest 默认 5 秒：用例超时对齐子进程超时 + 5 秒（#3141）。
describe("refund-backfill-cli：参数缺失", { timeout: 35_000 }, () => {
  it("不带参数：退出码 1，stderr 只有用法文案，stdout 为空，没连库", () => {
    const run = runCli([]);

    expect(run).toEqual({ status: 1, stdout: "", stderr: `${USAGE}\n` });
  });

  it("缺 --amount：退出码 1，stderr 只有用法文案，不连库", () => {
    const run = runCli(GOOD_ARGS.filter((arg) => arg !== "6000" && arg !== "--amount"));

    expect(run).toEqual({ status: 1, stdout: "", stderr: `${USAGE}\n` });
  });

  it("--refund 不合式（带空格的粘贴）：退出码 1，stderr 只有用法文案，不回显输入", () => {
    const run = runCli([
      "--ledger-entry",
      "0c1e5b2a-1111-4222-8333-444455556666",
      "--refund",
      "re_123\t/evil.com",
      "--amount",
      "6000",
      "--refunded-at",
      "2026-12-17T03:04:05Z",
    ]);

    expect(run).toEqual({ status: 1, stdout: "", stderr: `${USAGE}\n` });
    expect(run.stderr.includes("evil.com")).toBe(false);
  });
});

describe("refund-backfill-cli：DATABASE_URL", { timeout: 35_000 }, () => {
  it("未设置：退出码 1，stderr 恰好一条固定文案，stdout 为空", () => {
    const run = runCli(GOOD_ARGS, { DATABASE_URL: "" });

    expect(run).toEqual({ status: 1, stdout: "", stderr: `${BAD_DATABASE_URL}\n` });
  });
});

describe("refund-backfill-cli：连不上数据库", { timeout: 35_000 }, () => {
  it(
    "合法参数 + 端口 1：退出码 1，stdout 空，stderr 只有一条固定兜底文案，不回显主机、密码与 pg 错误",
    () => {
      const run = runCli(GOOD_ARGS);

      expect(run).toEqual({ status: 1, stdout: "", stderr: `${UNEXPECTED_FAILURE}\n` });
      expect((run.stdout + run.stderr).includes("rb-cli-pw-1826-secret")).toBe(false);
      expect((run.stdout + run.stderr).includes("prod-db.internal")).toBe(false);
    },
    // 连接串带 5 秒连接超时，端口 1 通常立刻被拒；放宽以防环境抖动。
    35_000,
  );
});
