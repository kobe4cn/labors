// npm run scheduler 的 CLI 入口（#662，父票 #560）：生产环境常驻的独立
// 调度进程，与 Web 服务共用同一个生产镜像，只是启动命令不同（Web 服务
// 不起任何定时器）。只做副作用：解析间隔变量、启动前连库检查（#788）、
// LISTEN 新 Job 通知（#1167，收到 NOTIFY 立即 trigger，定时扫描兜底）、
// 启动调度器保持常驻、注册优雅退出（#789）；纯函数与接线在
// scheduler.server.ts（测试只测那份）。
//
// 需要的环境变量：DATABASE_URL 与照片存储（4 个 S3_* 必填，#1357）；外部
// 服务必填项（启动判定必查，缺了起不来，#1454 起）：STRIPE_SECRET_KEY、
// STRIPE_PUBLISHABLE_KEY、STRIPE_WEBHOOK_SECRET，AWS_SMS_REGION、
// AWS_SMS_ACCESS_KEY_ID、AWS_SMS_SECRET_ACCESS_KEY
//（AWS_SMS_ORIGINATION_IDENTITY 可选）、GOOGLE_TRANSLATE_API_KEY、
// ADDRESSFINDER_KEY、ADDRESSFINDER_SECRET。不需要
// SESSION_SECRET、APP_ORIGIN。生产还必须配 BANK_ACCOUNT_ENCRYPTION_KEYS
//（#1380）：调度进程本身不读写银行账号，但和 Web 服务共用同一个启动判定，
// 没配、格式不对、等于开发回退密钥都起不来。启动第一步是外部服务配置的
// 统一判定（#1352，规则在 app/config/external-services.ts）：不通过就打印
// 点名变量的错误、退出码 1，此时还没连库、没起定时器。运行中收到
// SIGTERM / SIGINT 时优雅退出
// （#789）：createShutdown 先停 LISTEN 连接（独立 Client，不在
// closeServerRepository 关的池里）、停表、等在飞的一轮（最多 25 秒）、
// 关连接池后 exit(0)，超时则记一行日志后 exit(1)；连库检查或首次 LISTEN
// 失败的退出路径在这里就关池退出。连库检查阶段（定时器还没启动）不注册
// 处理器，信号走 Node 默认处理直接终止。
//
// 一律相对路径 import：本文件由 vite.scheduler.config.ts 以 SSR 入口打包
// （tsconfigPaths 已开，但入口保持相对路径更直观）。
import { assertExternalServices } from "./config/external-services";
import { startupEnv } from "./config/startup-env.server";
import { getServerMarketplace } from "./core/marketplace.server";
import { createPgListener } from "./db/pg-listener";
import { closeServerRepository, getServerPool } from "./db/repository.server";
import { isProduction } from "./env.server";
import {
  applyBootResult,
  bootSchedulerWithListener,
  checkDatabase,
  parseAdvanceIntervalMs,
} from "./scheduler.server";

async function main(): Promise<void> {
  // 外部服务配置的统一启动判定（#1352）放在最前面：不通过时由文件末尾的
  // catch 打印错误信息（只含变量名，不含值）、退出码 1，此时还没有任何
  // 副作用。判定不缓存，每次进程启动现算。
  assertExternalServices({ production: isProduction(), env: startupEnv() });
  const intervalMs = parseAdvanceIntervalMs(process.env.ADVANCE_INTERVAL_MS);
  // 启动前先组装一次 marketplace（读 DATABASE_URL、照片存储等配置）：配置
  // 缺失时立即以退出码 1 失败，让容器重启或告警，而不是常驻后每轮只记错误
  // （#781 审查）。
  const marketplace = getServerMarketplace();
  // 连库检查（#788）失败、首次 LISTEN（#1167）失败都关池、退出码 1；成功
  // 则调度器常驻，收到 NOTIFY 立即 trigger，定时扫描兜底。分支与接线在
  // bootSchedulerWithListener（有测试），这里只接真实依赖。
  const result = await bootSchedulerWithListener({
    intervalMs,
    advance: () => marketplace.advanceToNow(),
    check: () => checkDatabase(getServerPool()),
    close: closeServerRepository,
    createListener: ({ channel, onNotify }) => {
      // 到这之前 getServerPool 已读过 .env 并校验过 DATABASE_URL 非空
      // （checkDatabase），再判一次只为收窄类型。
      const connectionString = process.env.DATABASE_URL;
      if (!connectionString) throw new Error("DATABASE_URL 未设置");
      return createPgListener({ connectionString, channel, onNotify });
    },
    exit: (code) => process.exit(code),
  });
  // 失败分支设 process.exitCode 后自然退出；成功分支把 SIGTERM / SIGINT
  // 都注册到同一个 shutdown（用 on、靠 createShutdown 的幂等标志挡第二个
  // 信号——once 会让第二个信号落回 Node 默认处理，直接杀进程，退出码
  // 143/130）。分支与接线抽在 applyBootResult（scheduler.server.ts，有测试）。
  applyBootResult(result, process);
}

try {
  await main();
} catch (error) {
  // 只打 message：parseAdvanceIntervalMs 的错误信息只含变量名、不含原值；
  // 配置缺失的错误信息只写变量名，不含连接串。
  // 设 exitCode 后自然退出，不调 process.exit——避免截断在写的 stdout。
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
