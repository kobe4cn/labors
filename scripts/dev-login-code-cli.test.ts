// dev-login-code-cli.ts 有顶层 await（import 即执行），不能在测试进程里 import；
// 照 app/scheduler-cli.test.ts 的做法用 tsx 子进程真实运行（tsx 直跑没有
// import.meta.env，isProduction() 走 NODE_ENV 回退），断言退出码和 stdout /
// stderr 的完整文案。
//
// 子进程不连库（连库用例只能放在 app/db/postgres-repository.test.ts）：这里的
// 用例走生产拒绝、用法、手机号不合法、连不上库四条路径，DATABASE_URL 指向
// 端口 1（没有服务，连接立刻被拒）——子进程要是越过了「生产拒绝」、或者拿
// 不合法的手机号去查了库，stderr 会变成连接错误，不再是断言的固定文案。
// 发码成功和 too_soon 这两条要查库的路径，输出与退出码由 runDevLoginCode 的
// 单元测试覆盖（scripts/dev-login-code.test.ts）。
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const CLI = join(ROOT, "scripts", "dev-login-code-cli.ts");
const TSX = join(ROOT, "node_modules", ".bin", "tsx");

/** worker-1 的虚构号码（本地格式）。 */
const WORKER_PHONE = "021 000 0002";
/** 带标记的不合法手机号：断言 stderr 不回显输入。 */
const INVALID_INPUT = "dev-login-code-marker-5f2a-not-a-phone";

const PRODUCTION_REFUSAL =
  "生产环境禁止取验证码：本脚本不发短信、直接输出验证码明文，只给开发环境的浏览器验收用";
const USAGE =
  '用法：npx tsx scripts/dev-login-code-cli.ts "<手机号>"（只传一个参数；手机号带空格时要加引号）';
const INVALID_PHONE =
  "手机号不合法：只接受 0 开头的本地号码或 + 开头的 E.164 号码（带空格时要加引号）";

// PATH / HOME 之外的环境变量一概不继承：库地址显式给值，不读宿主机的 .env、
// 不连沙箱里的库。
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
describe("dev-login-code-cli：生产环境拒绝运行", { timeout: 35_000 }, () => {
  it("NODE_ENV=production：退出码 1，stderr 只有固定的拒绝文案，没连库", () => {
    // 传的是合法手机号：没有「生产拒绝」这一步，子进程会去连端口 1 上的库，
    // stderr 就会变成下面的「发码失败：连接错误」。
    const run = runCli([WORKER_PHONE], { NODE_ENV: "production" });

    expect(run).toEqual({
      status: 1,
      stdout: "",
      stderr: `${PRODUCTION_REFUSAL}\n`,
    });
  });
});

describe("dev-login-code-cli：参数和手机号不合法", { timeout: 35_000 }, () => {
  it.each([
    { name: "不带参数", args: [] },
    { name: "手机号没加引号、被 shell 拆成三段", args: ["021", "000", "0002"] },
  ])("$name：退出码 1，stderr 只输出用法，stdout 为空", ({ args }) => {
    const run = runCli(args);

    expect(run).toEqual({ status: 1, stdout: "", stderr: `${USAGE}\n` });
  });

  it("手机号不合法：退出码 1，stderr 是固定文案、不回显输入，stdout 为空，没查库", () => {
    const run = runCli([INVALID_INPUT]);

    expect(run).toEqual({
      status: 1,
      stdout: "",
      stderr: `${INVALID_PHONE}\n`,
    });
    expect(run.stderr).not.toContain("dev-login-code-marker-5f2a");
  });
});

describe("dev-login-code-cli：数据库不可用", { timeout: 35_000 }, () => {
  it("DATABASE_URL 为空串：退出码 1，stderr 第一行是「发码失败」加原因（后面是堆栈），不含手机号", () => {
    const run = runCli([WORKER_PHONE], { DATABASE_URL: "" });

    expect(run.status).toBe(1);
    expect(run.stdout).toBe("");
    expect(run.stderr.split("\n")[0]).toBe(
      "发码失败：Error: 未设置 DATABASE_URL：请配置 PostgreSQL 连接串（本地写在 .env），并先跑 npm run db:migrate 建表",
    );
    expect(run.stderr).not.toContain("0000002");
    expect(run.stderr).not.toContain(WORKER_PHONE);
    expect(run.stderr).not.toContain("000 0002");
  });

  it("连不上数据库：退出码 1，stderr 只有一行，带脱敏后的原因，不带查询参数（手机号、验证码哈希）", () => {
    // 查询失败的 DrizzleQueryError 的 message 自带 `params: <手机号>,<验证码哈希>,…`
    // （#257）：直接打 error.message 就会把两样都打到终端，这里必须变红。
    const run = runCli([WORKER_PHONE]);

    expect(run.status).toBe(1);
    expect(run.stdout).toBe("");
    expect(run.stderr).toMatch(
      /^发码失败：\[db\] 查询失败：insert into "otp_challenges" [^\n]*（ECONNREFUSED: connect ECONNREFUSED 127\.0\.0\.1:1）\n$/,
    );
    expect(run.stderr).not.toContain("+64210000002");
    expect(run.stderr).not.toContain("params:");
    expect(run.stderr).not.toContain("postgres://");
  });
});
