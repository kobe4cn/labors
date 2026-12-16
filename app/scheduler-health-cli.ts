// npm run scheduler:health 的 CLI 入口（#790，父票 #567/#560）：调度进程的
// 健康检查命令，部署平台可以把它当容器健康检查（退出码 0 健康、1 不健康）。
// 副作用：读库、打一行结果、设退出码、不健康 / 出错时打一行 [ops-alert]
// （#1741，由 monitoring.tf 按 key 告警）；判定纯函数在 scheduler-health.ts
// （测试只测那份）。opsAlert 只放这里、不放 scheduler-health.ts——后者也
// 被 /healthz 引用，放进去会让 Web 往自己的日志组打告警。新库从未推进时
// 退出码 1、告警照打，调度进程第一轮跑完前属正常（runbook 写明）。
//
// 需要的环境变量：DATABASE_URL（必需）、可选的 ADVANCE_STALE_AFTER_MS；
// 不需要 SESSION_SECRET、APP_ORIGIN、照片存储（只读 system_state）。
//
// 一律相对路径 import：本文件由 vite.scheduler.config.ts 以 SSR 入口打包。
import { opsAlert } from "./core/ops-alert";
import { closeServerRepository, getServerRepository } from "./db/repository.server";
import {
  checkAdvanceHealth,
  formatHealthLine,
  parseStaleAfterMs,
} from "./scheduler-health";

try {
  const staleAfterMs = parseStaleAfterMs(process.env.ADVANCE_STALE_AFTER_MS);
  // 只要 repository（getSystemState）：getServerMarketplace 还要照片存储
  // 配置，健康检查不需要、也不该因它失败。
  const state = await getServerRepository().getSystemState();
  const result = checkAdvanceHealth(state?.lastAdvancedAt, new Date(), staleAfterMs);
  console.log(formatHealthLine(result, staleAfterMs));
  if (!result.ok) {
    // lagSeconds 为 null（从未推进）打成 never，字段里只放这一个数。
    opsAlert("scheduler-unhealthy", {
      lagSeconds: String(result.lagSeconds ?? "never"),
    });
  }
  // 设 exitCode 后自然退出，不调 process.exit——避免截断在写的 stdout。
  process.exitCode = result.ok ? 0 : 1;
} catch (error) {
  // 告警字段只放错误类名（Error / AggregateError 之类）：message 可能带
  // 表名与查询片段，stack 更长，都不进这一行；细节靠下面那行 stderr。
  opsAlert("scheduler-health-error", {
    reason: error instanceof Error ? error.name : "unknown",
  });
  // 只打 message：变量解析的错误只含变量名，连库错误不含连接串。
  // drizzle 把底层错误包成「Failed query: …」，真正原因（连接被拒、
  // 认证失败、表不存在等）在 cause 里，一并打出便于排查；pg 的错误
  // 信息不含密码。
  const message = error instanceof Error ? error.message : String(error);
  const cause =
    error instanceof Error && error.cause instanceof Error ? `（原因：${error.cause.message}）` : "";
  console.error(`调度健康检查失败：${message}${cause}`);
  process.exitCode = 1;
} finally {
  // 关连接池，否则进程要多挂到池超时才退出。
  await closeServerRepository();
}
