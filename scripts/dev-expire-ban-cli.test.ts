// dev-expire-ban-cli.ts 有顶层 await（import 即执行），不能在测试进程里
// import；照 scripts/dev-login-code-cli.test.ts 的做法用 tsx 子进程真实运行
// （tsx 直跑没有 import.meta.env，isProduction() 走 NODE_ENV 回退），断言
// 退出码和 stdout / stderr 的完整文案。
//
// 子进程连不上库（只有「连不上库」用例断言的就是这个错误）：这里的用例走
// 生产拒绝、用法、手机号不合法、连不上库四条路径，DATABASE_URL 指向端口 1
// （没有服务，连接立刻被拒）——子进程要是越过了「生产拒绝」、或者拿不合法
// 的手机号去查了库，stderr 会变成连接错误，不再是断言的固定文案。「让 Ban
// 到期成功」和 no_worker / no_active_expiring_ban 这几条要查库的路径，输出
// 与退出码由 runDevExpireBan 的单元测试覆盖（scripts/dev-expire-ban.test.ts）。
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const CLI = join(ROOT, "scripts", "dev-expire-ban-cli.ts");
const TSX = join(ROOT, "node_modules", ".bin", "tsx");

/** 夹具 Worker 的号码（E.164；库里并没有这个号，连库用例走不到这里）。 */
const WORKER_PHONE = "+64219990001";
/** 带标记的不合法手机号：断言 stderr 不回显输入。 */
const INVALID_INPUT = "dev-expire-ban-marker-9c4e-not-a-phone";

const PRODUCTION_REFUSAL =
  "生产环境禁止让 Ban 到期：本脚本直接追加已到期的 Ban 事件改写 Worker 状态，只给开发环境的 e2e 用";
const USAGE =
  '用法：npx tsx scripts/dev-expire-ban-cli.ts "<手机号>"（只传一个参数；手机号带空格时要加引号）';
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
describe("dev-expire-ban-cli：生产环境拒绝运行", { timeout: 35_000 }, () => {
  it("NODE_ENV=production：退出码 1，stderr 只有固定的拒绝文案，没连库", () => {
    // 传的是合法手机号：没有「生产拒绝」这一步，子进程会去连端口 1 上的库，
    // stderr 就会变成下面的「让 Ban 到期失败：连接错误」。
    const run = runCli([WORKER_PHONE], { NODE_ENV: "production" });

    expect(run).toEqual({
      status: 1,
      stdout: "",
      stderr: `${PRODUCTION_REFUSAL}\n`,
    });
  });
});

describe("dev-expire-ban-cli：参数和手机号不合法", { timeout: 35_000 }, () => {
  it.each([
    { name: "不带参数", args: [] },
    { name: "手机号没加引号、被 shell 拆成三段", args: ["021", "999", "0001"] },
    { name: "带多余参数", args: [WORKER_PHONE, "多余参数"] },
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
    expect(run.stderr).not.toContain("dev-expire-ban-marker-9c4e");
  });
});

describe("dev-expire-ban-cli：数据库不可用", { timeout: 35_000 }, () => {
  it("连不上数据库：退出码 1，stderr 只有一行，带脱敏后的原因，不回显手机号", () => {
    // pool.connect() 的连接错误不是 DrizzleQueryError，走 formatErrorForLog
    // 的兜底分支（Error 名 + message，原本就带 stack）；开发 CLI 只打第一行
    // （#3621，照 dev-login-code-cli 的做法），stderr 保持一行固定文案。
    const run = runCli([WORKER_PHONE]);

    expect(run.status).toBe(1);
    expect(run.stdout).toBe("");
    expect(run.stderr).toMatch(
      /^让 Ban 到期失败：Error: connect ECONNREFUSED 127\.0\.0\.1:1\n$/,
    );
    expect(run.stderr).not.toContain("+64219990001");
    expect(run.stderr).not.toContain("postgres://");
  });
});
