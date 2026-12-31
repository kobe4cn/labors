// dev 专用：让指定手机号 Worker 当前这条带未来到期日的 Ban 立刻到期
// （#2073，取数逻辑见 dev-expire-ban.ts 的头注释）：
//   npx tsx scripts/dev-expire-ban-cli.ts "<手机号>"
// 成功时 stdout 一行结果；失败时 stderr 输出固定文案、退出码 1。
// 照 dev-login-code-cli.ts 的写法：环境检查放在连库之前——生产环境直接
// 报错退出，不建连接池、不碰数据库。本文件有顶层 await，测试 import 它
// 会直接执行；输出与退出码的逻辑在 dev-expire-ban.ts 的 runDevExpireBan。
// e2e 从 Playwright 进程 spawn 本脚本：测试进程没设 NODE_ENV=production
// （只有 e2e/run.ts 起的服务进程设了），env: process.env 就能跑。
import { formatErrorForLog } from "../app/db/db-error-log";
import { closeServerRepository, getServerPool } from "../app/db/repository.server";
import { isProduction } from "../app/env.server";
import { expireLatestBan, runDevExpireBan } from "./dev-expire-ban";

if (isProduction()) {
  // 只改开发库里一个 Worker 的 Ban：生产环境没有用例，拒绝运行。
  console.error(
    "生产环境禁止让 Ban 到期：本脚本直接追加已到期的 Ban 事件改写 Worker 状态，只给开发环境的 e2e 用",
  );
  process.exitCode = 1;
} else {
  try {
    const output = await runDevExpireBan(process.argv.slice(2), (phone) =>
      expireLatestBan(getServerPool(), phone),
    );
    process.stdout.write(output.stdout);
    process.stderr.write(output.stderr);
    process.exitCode = output.exitCode;
  } catch (error) {
    // 走 formatErrorForLog 脱敏（#257），不能直接打 error.message：查询
    // 失败的 DrizzleQueryError 的 message 自带查询参数（手机号）。
    // 只打第一行（#3621）：formatErrorForLog 从这票起给查询失败附调用
    // 栈帧，栈帧只进服务端日志，开发 CLI 的 stderr 保持一行固定文案。
    console.error(`让 Ban 到期失败：${formatErrorForLog(error).split("\n")[0]}`);
    process.exitCode = 1;
  } finally {
    await closeServerRepository();
  }
}
