// npm run operator:create 的 CLI 入口（#1710，父票 #1421）：建 Operator 的
// 一次性命令，生产上手动执行（权限只能由种子或内部脚本设置，ADR 0006）。
// 由 vite.scheduler.config.ts 打成 build/scheduler/operator-create-cli.js，
// node 直跑、不依赖 devDependencies；用法、报错与排查见 docs/runbook.md
// 「创建第一个运营账号（#1710）」。命令主体（参数校验、输出、未知异常的
// 固定兜底文案）在 app/operator/operator-create-main.ts（测试只测那份），
// 本文件只做接线。
//
// 一律相对路径 import：本文件由 vite.scheduler.config.ts 以 SSR 入口打包。
import {
  closeServerRepository,
  getServerRepository,
} from "./db/repository.server";
import { mainOperatorCreate } from "./operator/operator-create-main";

// 设 exitCode 后自然退出，不调 process.exit——避免截断在写的输出。
process.exitCode = await mainOperatorCreate(process.argv.slice(2), {
  getRepo: getServerRepository,
  close: closeServerRepository,
  out: (s) => process.stdout.write(s),
  err: (s) => process.stderr.write(s),
});
