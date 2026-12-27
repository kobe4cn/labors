// operator-create-cli.ts 有顶层 await（import 即执行），不能在测试进程里
// import；照 scripts/dev-login-code-cli.test.ts 的做法用 tsx 子进程真实
// 运行，断言退出码和 stdout / stderr 的完整文案（固定文案在这里逐字锁住：
// 改文案的 PR 必须有意改测试）。
//
// 子进程不连可用库：DATABASE_URL 指向端口 1（没有服务，连接立刻被拒），
// 走「连不上库」的兜底文案。参数校验在碰仓库之前，所以缺参用例同样不
// 连库。成功建号要写库，由 e2e/operator-create.spec.ts 用生产构建产物
// 覆盖（本命令就是给生产用的，不判 isProduction 拒绝运行）。
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const CLI = join(ROOT, "app", "operator-create-cli.ts");
const TSX = join(ROOT, "node_modules", ".bin", "tsx");

const USAGE =
  "用法：operator-create <手机号> <显示名> <finance|general>（恰好三个参数）";
const UNEXPECTED_FAILURE =
  "创建 Operator 失败：数据库操作出错（请检查 DATABASE_URL 与数据库连接后重试）";

/** 0 开头本地号的虚构号码；normalizePhone 之后是 E164_PHONE。 */
const LOCAL_PHONE = "0210000088";
const E164_PHONE = "+64210000088";

// PATH / HOME 之外的环境变量一概不继承：连接串显式给值，不读宿主机的
// .env、不连沙箱里的库。
const CHILD_BASE_ENV: Record<string, string> = {
  PATH: process.env.PATH ?? "",
  HOME: process.env.HOME ?? "",
  DATABASE_URL: "postgres://u:p@127.0.0.1:1/x",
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
describe("operator-create-cli：参数缺失", { timeout: 35_000 }, () => {
  it("不带参数：退出码 1，stderr 只有用法文案，stdout 为空，没连库", () => {
    const run = runCli([]);

    expect(run).toEqual({ status: 1, stdout: "", stderr: `${USAGE}\n` });
  });
});

describe("operator-create-cli：连不上数据库", { timeout: 35_000 }, () => {
  it("退出码 1，stderr 只有一条固定兜底文案，不回显传入号码的两种写法", () => {
    // 传合法参数：校验全过、走到查库，端口 1 连接被拒，未知异常落到入口
    // 的兜底文案——子进程要是把 error.message 打出来，这里就会变红。
    const run = runCli([LOCAL_PHONE, "E2E 财务", "finance"]);

    expect(run).toEqual({
      status: 1,
      stdout: "",
      stderr: `${UNEXPECTED_FAILURE}\n`,
    });
    expect(run.stderr).not.toContain(LOCAL_PHONE);
    expect(run.stderr).not.toContain(E164_PHONE);
  });
});
