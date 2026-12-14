// npm run scheduler 的 CLI 入口（#662，父票 #560）：生产环境常驻的独立
// 调度进程，与 Web 服务共用同一个生产镜像，只是启动命令不同（Web 服务
// 不起任何定时器）。只做副作用：解析间隔变量、启动前连库检查（#788）、
// LISTEN 新 Job 通知（#1167，收到 NOTIFY 立即 trigger，定时扫描兜底）、
// 启动调度器保持常驻、注册优雅退出（#789）；纯函数在 scheduler.server.ts
// （测试只测那份）。
//
// 需要的环境变量：DATABASE_URL 与照片存储（S3_* 或 PHOTO_DIR）；不需要
// SESSION_SECRET、APP_ORIGIN。运行中收到 SIGTERM / SIGINT 时优雅退出
// （#789）：createShutdown 先停 LISTEN 连接（独立 Client，不在
// closeServerRepository 关的池里）、停表、等在飞的一轮（最多 25 秒）、
// 关连接池后 exit(0)，超时则记一行日志后 exit(1)；连库检查或首次 LISTEN
// 失败的退出路径在这里就关池退出。连库检查阶段（定时器还没启动）不注册
// 处理器，信号走 Node 默认处理直接终止。
//
// 一律相对路径 import：本文件由 vite.scheduler.config.ts 以 SSR 入口打包
// （tsconfigPaths 已开，但入口保持相对路径更直观）。
import type { AdvanceScheduler } from "./advance-scheduler.server";
import { getServerMarketplace } from "./core/marketplace.server";
import { JOB_OPENED_CHANNEL } from "./db/job-events";
import { createPgListener } from "./db/pg-listener";
import { closeServerRepository, getServerPool } from "./db/repository.server";
import {
  awaitListenerReady,
  bootScheduler,
  checkDatabase,
  createShutdown,
  parseAdvanceIntervalMs,
  SHUTDOWN_TIMEOUT_MS,
  startScheduler,
} from "./scheduler.server";

async function main(): Promise<void> {
  const intervalMs = parseAdvanceIntervalMs(process.env.ADVANCE_INTERVAL_MS);
  // 启动前先组装一次 marketplace（读 DATABASE_URL、照片存储等配置）：配置
  // 缺失时立即以退出码 1 失败，让容器重启或告警，而不是常驻后每轮只记错误
  // （#781 审查）。
  const marketplace = getServerMarketplace();
  // 连库检查（#788）：DATABASE_URL 配错（密码错、地址连不上）时同样立即
  // 失败——关连接池、退出码 1、不启动定时器，否则进程常驻，每轮只记一次
  // 认证失败。
  // 分支逻辑在 bootScheduler（有测试），这里只接真实依赖。
  let scheduler: AdvanceScheduler | undefined;
  const exitCode = await bootScheduler({
    check: () => checkDatabase(getServerPool()),
    close: closeServerRepository,
    start: () => {
      scheduler = startScheduler({
        advance: () => marketplace.advanceToNow(),
        intervalMs,
      });
    },
  });
  if (exitCode !== undefined) {
    process.exitCode = exitCode;
    return;
  }
  // exitCode === undefined 意味着 start 已执行、scheduler 已赋值；再判一次
  // undefined 只为收窄类型，不指望它挡真实路径。
  if (scheduler === undefined) return;
  const runningScheduler = scheduler;
  // LISTEN 新 Job 通知（#1167，#1107 拆 3/3）：收到 NOTIFY 立即 trigger
  // 一轮推进，新 Job 推送规则（newJobPushRule）在这轮里执行，发布后秒级
  // 推送；60 秒定时扫描保留作兜底。到这之前 getServerPool 已读过 .env 并
  // 校验过 DATABASE_URL 非空（bootScheduler 的 checkDatabase），再判一次
  // 只为收窄类型。
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) throw new Error("DATABASE_URL 未设置");
  const listener = createPgListener({
    connectionString,
    channel: JOB_OPENED_CHANNEL,
    onNotify: () => runningScheduler.trigger(),
  });
  // 首次 LISTEN 失败在这里冒出来：配置错了立即以退出码 1 失败，不让
  // 进程常驻后只剩定时扫描。失败分支在 awaitListenerReady（有测试）：
  // 先停 listener 的重连和调度器的定时器、关池，进程才能自然退出。
  const listenExitCode = await awaitListenerReady({
    ready: listener.ready,
    stopListener: () => listener.stop(),
    stopScheduler: () => runningScheduler.stop(),
    close: closeServerRepository,
  });
  if (listenExitCode !== undefined) {
    process.exitCode = listenExitCode;
    return;
  }
  console.error(
    `[scheduler] 已 LISTEN ${JOB_OPENED_CHANNEL}，新 Job 通知即时触发推进（定时扫描兜底）`,
  );
  const shutdown = createShutdown({
    // 先停 LISTEN 连接再停调度器：listener 用的是独立 Client，不是
    // closeServerRepository 关的池，必须在这里 end。
    scheduler: {
      stop: async () => {
        await listener.stop();
        await runningScheduler.stop();
      },
    },
    close: closeServerRepository,
    timeoutMs: SHUTDOWN_TIMEOUT_MS,
    exit: (code) => process.exit(code),
  });
  // 用 on 注册、靠 createShutdown 的幂等标志挡第二个信号；once 会让第二个
  // 信号落回 Node 默认处理，直接杀进程（退出码 143/130）。
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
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
