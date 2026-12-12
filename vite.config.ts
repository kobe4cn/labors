import { reactRouter } from "@react-router/dev/vite";
import tailwindcss from "@tailwindcss/vite";
import { configDefaults, defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [tailwindcss(), reactRouter()],
  resolve: {
    tsconfigPaths: true,
  },
  test: {
    // 整组跳过的测试文件（test-db.ts 的 describePg）不回放被拦截的 console
    // 输出，关掉拦截才能把「跳过 PostgreSQL 测试」的提示送到终端。
    disableConsoleIntercept: true,
    // Stryker 中断时残留在 .stryker-tmp/ 的沙箱副本不能被 npm test 收进去。
    // 只写 .stryker-tmp/**（不写 **/.stryker-tmp/**）：后者会把沙箱内
    // （.stryker-tmp/sandbox-*）自己的测试也排掉，Stryker dry run 找不到测试。
    exclude: [...configDefaults.exclude, ".stryker-tmp/**", "e2e/**"],
    deps: {
      optimizer: {
        ssr: {
          // @aws-sdk v3 的 dist-es 入口用无扩展名的相对导入，被 vitest
          // externalize 后 Node ESM 直跑解析不了；交给 esbuild 预打包成
          // 单个 ESM 文件就没这个问题。只影响测试。
          enabled: true,
          include: ["@aws-sdk/client-s3", "@aws-sdk/client-pinpoint-sms-voice-v2"],
        },
      },
    },
  },
});
