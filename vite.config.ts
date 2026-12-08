import { reactRouter } from "@react-router/dev/vite";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [tailwindcss(), reactRouter()],
  resolve: {
    tsconfigPaths: true,
  },
  test: {
    // 整组跳过的测试文件（test-db.ts 的 describePg）不回放被拦截的 console
    // 输出，关掉拦截才能把「跳过 PostgreSQL 测试」的提示送到终端。
    disableConsoleIntercept: true,
  },
});
