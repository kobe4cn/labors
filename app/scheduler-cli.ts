// npm run scheduler 的 CLI 入口（#662，父票 #560）：生产环境常驻的独立
// 调度进程，与 Web 服务共用同一个生产镜像，只是启动命令不同（Web 服务
// 不起任何定时器）。只做副作用：解析间隔变量、启动调度器保持常驻；
// 纯函数在 scheduler.server.ts（测试只测那份）。
//
// 需要的环境变量：DATABASE_URL 与照片存储（S3_* 或 PHOTO_DIR）；不需要
// SESSION_SECRET、APP_ORIGIN。优雅退出（关连接池、接信号）是 #561 的事。
//
// 一律相对路径 import：本文件由 vite.scheduler.config.ts 以 SSR 入口打包
// （tsconfigPaths 已开，但入口保持相对路径更直观）。
import { getServerMarketplace } from "./core/marketplace.server";
import { parseAdvanceIntervalMs, startScheduler } from "./scheduler.server";

try {
  const intervalMs = parseAdvanceIntervalMs(process.env.ADVANCE_INTERVAL_MS);
  // 启动前先组装一次 marketplace（读 DATABASE_URL、照片存储等配置）：配置
  // 缺失时立即以退出码 1 失败，让容器重启或告警，而不是常驻后每轮只记错误
  // （#781 审查）。连库检查不在这里做，留给 #561。
  const marketplace = getServerMarketplace();
  startScheduler({
    advance: () => marketplace.advanceToNow(),
    intervalMs,
  });
} catch (error) {
  // 只打 message：parseAdvanceIntervalMs 的错误信息只含变量名、不含原值；
  // 配置缺失的错误信息只写变量名，不含连接串。
  // 设 exitCode 后自然退出，不调 process.exit——避免截断在写的 stdout。
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
