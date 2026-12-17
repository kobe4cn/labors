// npm run db:refund-backfill 的 CLI 入口（#1826，父票 #1806）：资金对账
// 第 1 类（退款）补录的一次性命令，值班人员在 ECS 一次性任务上按
// docs/runbook.md「恢复后的外部资金对账（事故切换）」第 1 类跑；连接串
// 从 secrets 注入的 DATABASE_URL 取（#1806 的决定：不加只读角色、不加
// 改写参数）。默认预演，带 --confirm 才写入；ECS 任务定义与 runbook
// 用法一节由 #1806 的下一张子票补。命令主体（参数校验、输出、固定兜底
// 文案）在 app/db/refund-backfill-main.ts（测试只测那份），本文件只做
// 接线。
//
// 一律相对路径 import：本文件由 vite.scheduler.config.ts 以 SSR 入口打包。
import { mainRefundBackfill } from "./db/refund-backfill-main";
import { createServerPool } from "./db/repository.server";

// 设 exitCode 后自然退出，不调 process.exit——避免截断在写的输出。
process.exitCode = await mainRefundBackfill(process.argv.slice(2), {
  env: process.env,
  createPool: createServerPool,
  out: (s) => process.stdout.write(s),
  err: (s) => process.stderr.write(s),
});
