// npm run db:restore-check 的 CLI 入口（#1803，父票 #1759）：恢复后核对
// 清单的一次性只读命令，值班人员在现有 oneoff 任务定义上用
// aws ecs run-task --overrides 指定 --host 跑（连接串从 secrets 注入的
// DATABASE_URL 取，只换主机名）；用法与排查见 docs/runbook.md（由后续
// 子票补进）。命令主体（参数校验、输出、固定兜底文案）在
// app/db/restore-check-main.ts（测试只测那份），本文件只做接线。
//
// 一律相对路径 import：本文件由 vite.scheduler.config.ts 以 SSR 入口打包。
import { createServerPool } from "./db/repository.server";
import { mainRestoreCheck } from "./db/restore-check-main";

// 设 exitCode 后自然退出，不调 process.exit——避免截断在写的输出。
process.exitCode = await mainRestoreCheck(process.argv.slice(2), {
  env: process.env,
  createPool: createServerPool,
  out: (s) => process.stdout.write(s),
  err: (s) => process.stderr.write(s),
});
