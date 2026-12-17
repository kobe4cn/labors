// 数据库迁移的 CLI 入口（#1750，父票 #1424）：部署流水线的一次性迁移
// 任务在生产镜像里用 node build/scheduler/migrate-cli.js 跑（生产镜像不
// 带 devDependencies，没有 drizzle-kit，入口复用 Web 已有的 runMigrations，
// 等价于 drizzle-kit migrate；父票 #1424、ADR 0005）。迁移目录按相对路径
// drizzle 读，oneoff 任务沿用 WORKDIR /app；开发环境平时不直接跑它，用
// npm run db:migrate。命令主体（环境变量校验、输出、固定兜底文案）在
// app/db/migrate-main.ts（测试只测那份），本文件只做接线。
//
// 一律相对路径 import：本文件由 vite.scheduler.config.ts 以 SSR 入口打包。
import { runMigrations } from "./migrate";
import { runMigrateMain } from "./migrate-main";
import { createServerPool } from "./repository.server";

// 设 exitCode 后自然退出，不调 process.exit——避免截断在写的输出。
process.exitCode = await runMigrateMain({
  env: process.env,
  createPool: (url) => createServerPool(url),
  migrate: (pool) => runMigrations(pool),
  out: (s) => process.stdout.write(s),
  err: (s) => process.stderr.write(s),
});
