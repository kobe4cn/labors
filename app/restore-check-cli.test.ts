// restore-check-cli.ts 有顶层 await（import 即执行），不能在测试进程里
// import；照 operator-create-cli.test.ts 的做法用 tsx 子进程真实运行，
// 断言退出码和 stdout / stderr 的完整文案（固定文案在这里逐字锁住：改
// 文案的 PR 必须有意改测试）。
//
// 子进程不连可用库：--host 换成 localhost、端口取连接串里的 1（没有服务，
// 连接立刻被拒，不依赖外部 DNS），走「连不上库」的兜底文案；参数校验在碰连接池之前，所以缺参用例同样
// 不连库。核对成功要连真库，由 db/postgres-repository.test.ts 的
// runRestoreCheck 用例在 PG 测试库上覆盖 runRestoreCheck 的输出正确性
//（本命令就是给生产用的，不判 isProduction 拒绝运行）。
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const CLI = join(ROOT, "app", "restore-check-cli.ts");
const TSX = join(ROOT, "node_modules", ".bin", "tsx");

const USAGE =
  "用法：db:restore-check --host <数据库主机名> [--max-seq <正整数>] [--key-version <正整数>]";
const UNEXPECTED_FAILURE =
  "核对失败：数据库操作出错（请确认 --host 指向的库可达、DATABASE_URL 的账号密码正确后重试）";

// PATH / HOME 之外的环境变量一概不继承：连接串显式给值（带可认出的假
// 密码），不读宿主机的 .env、不连沙箱里的库。
const CHILD_BASE_ENV: Record<string, string> = {
  PATH: process.env.PATH ?? "",
  HOME: process.env.HOME ?? "",
  DATABASE_URL:
    "postgres://rc_user:rc-pw-1803-secret@orig-db.internal:1/labors",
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
describe("restore-check-cli：参数缺失", { timeout: 35_000 }, () => {
  it("不带参数：退出码 1，stderr 只有用法文案，stdout 为空，没连库", () => {
    const run = runCli([]);

    expect(run).toEqual({ status: 1, stdout: "", stderr: `${USAGE}\n` });
  });

  it("--host 不合式（带 scheme）：退出码 1，stderr 只有用法文案，不回显输入", () => {
    const run = runCli(["--host", "https://drill-db.example.com"]);

    expect(run).toEqual({ status: 1, stdout: "", stderr: `${USAGE}\n` });
    expect(run.stderr.includes("drill-db.example.com")).toBe(false);
  });
});

describe("restore-check-cli：连不上数据库", { timeout: 35_000 }, () => {
  it(
    "合法参数 + 端口 1：退出码 1，stdout 空，stderr 只有一条固定兜底文案，不回显主机、密码与 pg 错误",
    () => {
      const run = runCli(["--host", "localhost"]);

      expect(run).toEqual({ status: 1, stdout: "", stderr: `${UNEXPECTED_FAILURE}\n` });
      expect((run.stdout + run.stderr).includes("rc-pw-1803-secret")).toBe(false);
      expect((run.stdout + run.stderr).includes("orig-db.internal")).toBe(false);
    },
    // 连接串带 5 秒连接超时，端口 1 通常立刻被拒；放宽以防环境抖动。
    35_000,
  );
});
