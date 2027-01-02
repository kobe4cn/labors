import { defineConfig } from "vite";

// 调度进程（#662，父票 #560）的独立打包配置：把 app/scheduler-cli.ts（常驻
// 调度进程）、app/scheduler-health-cli.ts（健康检查命令，#790）、
// app/operator-create-cli.ts（建 Operator 的一次性命令，#1710）、
// app/restore-check-cli.ts（恢复后核对的一次性只读命令，#1803）、
// app/db/reencrypt-bank-accounts-cli.ts（银行账号密钥轮换的一次性命令，
// #1805）、app/db/migrate-cli.ts（数据库迁移的一次性命令，#1750）、
// app/refund-backfill-cli.ts（资金对账退款补录的一次性命令，#1826）和
// app/web-server-cli.ts（生产 Web 服务的入口，#3987）连同
// 它们 import 的服务端代码打成 node 直接运行的 ESM 产物
//（package.json "type": "module"），输出文件名即入口键名 [name].js：
// build/scheduler/scheduler-cli.js（npm run scheduler）、
// scheduler-health-cli.js（npm run scheduler:health）、
// operator-create-cli.js（npm run operator:create）、
// restore-check-cli.js（npm run db:restore-check）、
// reencrypt-bank-accounts-cli.js（npm run db:reencrypt-bank-accounts）、
// migrate-cli.js（没有 npm script：生产镜像里没有 drizzle-kit，oneoff
// 任务直接 node build/scheduler/migrate-cli.js 迁移）、
// refund-backfill-cli.js（npm run db:refund-backfill）和
// web-server-cli.js（npm run start：它运行时再加载 react-router build 的
// 服务端产物 build/server/index.js，不在这里打包）。
// 不挂 react-router / tailwind 插件——那是
// Web 构建（react-router build）的事；`vite build -c` 只读本文件，不合并
// vite.config.ts。pg、drizzle-orm、@aws-sdk/* 等依赖默认按 external 处理，
// 生产镜像里都在 dependencies。
//
// tsconfigPaths 必须开（同 vite.config.ts）：入口用相对路径，但间接 import
// 的 app 模块里有 `~/` 别名，不开会在打包时解析失败。
export default defineConfig({
  resolve: {
    tsconfigPaths: true,
  },
  build: {
    ssr: true,
    rollupOptions: {
      input: {
        "scheduler-cli": "app/scheduler-cli.ts",
        "scheduler-health-cli": "app/scheduler-health-cli.ts",
        "operator-create-cli": "app/operator-create-cli.ts",
        "restore-check-cli": "app/restore-check-cli.ts",
        "reencrypt-bank-accounts-cli": "app/db/reencrypt-bank-accounts-cli.ts",
        "migrate-cli": "app/db/migrate-cli.ts",
        "refund-backfill-cli": "app/refund-backfill-cli.ts",
        "web-server-cli": "app/web-server-cli.ts",
      },
    },
    outDir: "build/scheduler",
    emptyOutDir: true,
    // public/ 的静态资源是给 Web 服务的，调度产物不需要（vite 默认会拷）。
    copyPublicDir: false,
  },
});
