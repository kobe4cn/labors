import { defineConfig, devices } from "@playwright/test";

// e2e 的 Playwright 配套（#194）。服务不在这里起：临时库、生产构建、
// react-router-serve 都由 e2e/run.ts 编排，本配置只描述「对着一个已就绪
// 的服务跑 e2e/ 下的场景」。baseURL 由 run.ts 通过 E2E_BASE_URL 注入
// （http://localhost:<port>：session cookie 带 Secure，Chromium 只对
// localhost 放宽，不能用 127.0.0.1）。workers 固定 1：场景共享同一个
// 临时库，主链路按步骤串行（describe.serial），并发跑会互相踩数据。
export default defineConfig({
  testDir: "e2e",
  outputDir: "test-results",
  fullyParallel: false,
  workers: 1,
  // CI 里带 test.only 提交会让整套检查假绿，直接失败（本地不受影响）。
  forbidOnly: !!process.env.CI,
  // list 给终端看进度；html 生成 playwright-report/ 供失败后从 Actions
  // artifact 下载排查（CI 没有可开的浏览器，open: never）。
  // Sandcastle 沙箱里的 agent（设了 SANDCASTLE_PROFILE）改用 dot：list 每个
  // 用例一行，整套输出都会进 agent 的上下文；dot 只打失败详情。
  reporter: [
    [process.env.SANDCASTLE_PROFILE ? "dot" : "list"],
    ["html", { open: "never" }],
  ],
  use: {
    baseURL: process.env.E2E_BASE_URL,
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
  projects: [
    {
      name: "Desktop Chrome",
      use: { ...devices["Desktop Chrome"] },
    },
  ],
});
