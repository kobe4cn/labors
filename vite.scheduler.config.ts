import { defineConfig } from "vite";

// 调度进程（#662，父票 #560）的独立打包配置：把 app/scheduler-cli.ts 连同
// 它 import 的服务端代码打成一份 node 直接运行的 ESM 产物（package.json
// "type": "module"）。不挂 react-router / tailwind 插件——那是 Web 构建
// （react-router build）的事；`vite build -c` 只读本文件，不合并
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
    ssr: "app/scheduler-cli.ts",
    outDir: "build/scheduler",
    emptyOutDir: true,
    // public/ 的静态资源是给 Web 服务的，调度产物不需要（vite 默认会拷）。
    copyPublicDir: false,
  },
});
