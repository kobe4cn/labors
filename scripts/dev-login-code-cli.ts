// 浏览器验收取码的 CLI 入口（#1453）：
//   npx tsx scripts/dev-login-code-cli.ts "<手机号>"
// 成功时 stdout 只输出 6 位验证码；失败时 stderr 输出固定文案、退出码 1。
// 照 app/db/seed-cli.ts 的写法：环境检查放在连库之前——生产环境直接报错
// 退出，不建连接池、不碰数据库。本文件有顶层 await，测试 import 它会直接
// 执行；输出与退出码的逻辑在 dev-login-code.ts 的 runDevLoginCode，这里只接
// 真实的 Repository（取码逻辑见该文件的头注释）。
import { formatErrorForLog } from "../app/db/db-error-log";
import { closeServerRepository, getServerRepository } from "../app/db/repository.server";
import { isProduction } from "../app/env.server";
import { issueLoginCode, runDevLoginCode } from "./dev-login-code";

if (isProduction()) {
  // PROD 的 stub 在 tsx 下不起作用，生产只会从 NODE_ENV=production 走到这里。
  console.error(
    "生产环境禁止取验证码：本脚本不发短信、直接输出验证码明文，只给开发环境的浏览器验收用",
  );
  process.exitCode = 1;
} else {
  try {
    const output = await runDevLoginCode(process.argv.slice(2), (phone) =>
      issueLoginCode(getServerRepository(), phone),
    );
    process.stdout.write(output.stdout);
    process.stderr.write(output.stderr);
    process.exitCode = output.exitCode;
  } catch (error) {
    // 走 formatErrorForLog 脱敏（#257），不能直接打 error.message：查询失败的
    // DrizzleQueryError 的 message 自带查询参数（手机号、验证码哈希）。
    // 只打第一行（#3621）：formatErrorForLog 从这票起给查询失败附调用栈帧，
    // 栈帧只进服务端日志，开发 CLI 的 stderr 保持一行固定文案。
    console.error(`发码失败：${formatErrorForLog(error).split("\n")[0]}`);
    process.exitCode = 1;
  } finally {
    await closeServerRepository();
  }
}
