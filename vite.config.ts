import { reactRouter } from "@react-router/dev/vite";
import tailwindcss from "@tailwindcss/vite";
import { loadEnv, type Plugin, type ResolvedConfig } from "vite";
import { configDefaults, defineConfig } from "vitest/config";

import { assertExternalServices } from "./app/config/external-services.ts";

// vite dev server 的启动挂点（#1352）：npm run dev 在创建 dev server 之前
// 先做外部服务配置的统一判定（规则在 app/config/external-services.ts），不
// 通过就让 dev 起不来、终端打印点名变量的错误。生产 Web 在
// app/entry.server.tsx 加载时判定、调度进程在 app/scheduler-cli.ts 里判定；
// dev 下 entry.server 要到第一次请求才加载，所以 dev 的判定挂在这里。
//
// - 以非生产身份判定：dev 不止挡「非生产不允许」的配置（Stripe 正式 key），
//   还跑同一套必填项与 *_API_BASE 格式规则（缺 Stripe / AWS 短信 / S3 /
//   AddressFinder / GOOGLE_TRANSLATE_API_KEY、API_BASE 不合规都起不来）。
//   PAYMENT_GATEWAY 这种只挡生产的开关在 dev 可以设：设成 fake 选支付
//   替身，此时跳过 Stripe 必填项的检查。
// - 用 loadEnv 读 .env*：vite dev 下 .env 里不带 VITE_ 前缀的变量不进
//   process.env（各模块靠 dotenv 各自读），loadEnv 会把 process.env 也合并
//   进来（shell 里导出的变量同样受检）。前缀传空串 = 不按前缀筛。
// - 不缓存判定结果、不开定时器（Web 服务多实例约束）。
//
// 参数只要 mode 和 envDir：Vitest 也走 vite dev server、同样会调到这里，
// 测试的环境变量由下面 test.env 统一给，所以 process.env.VITEST 存在时跳过。
export const externalServicesStartupCheck = {
  name: "labors:external-services-startup-check",
  configureServer: (server: {
    config: Pick<ResolvedConfig, "mode" | "envDir">;
  }): void => {
    if (process.env.VITEST) return;
    const { mode, envDir } = server.config;
    assertExternalServices({
      production: false,
      env: loadEnv(mode, envDir, ""),
    });
  },
} satisfies Plugin;

export default defineConfig({
  plugins: [externalServicesStartupCheck, tailwindcss(), reactRouter()],
  resolve: {
    tsconfigPaths: true,
  },
  test: {
    // 只给自动化测试的支付替身开关（#1352，#1302 的 D1）：Vitest 的 worker
    // 里 PAYMENT_GATEWAY 固定为 fake，覆盖外部导出的值；e2e、smoke:prod 和
    // CI 是生产构建，不经过这里。生产 Web 和调度进程设了它就拒绝启动
    // （app/config/external-services.ts 的 Q1）。读它的代码在
    // app/core/marketplace.server.ts 的 usesFakePaymentGateway。
    // BANK_ACCOUNT_ENCRYPTION_KEYS 同理固定一把测试专用密钥（#1646，等于
    // testBankAccountKey(1, 0x33)，和 DEV 密钥、0x11/0x22 的换密钥用例都不
    // 相同）：值固定了，readBankAccountKeys 在测试里就不会因为变量是
    // undefined 而去 process.loadEnvFile 读宿主机的 .env，本机测试不被
    // 宿主机环境污染。写字面量而不是 import app/test/*：配置文件不依赖
    // 测试辅助模块，等值由 vite.config.test.ts 的断言保证。
    env: {
      PAYMENT_GATEWAY: "fake",
      BANK_ACCOUNT_ENCRYPTION_KEYS:
        "1:MzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzM=",
    },
    // Sandcastle 沙箱里的 agent（设了 SANDCASTLE_PROFILE）改用 dot：default
    // 会逐个文件列出通过的用例，整套输出都会进 agent 的上下文；dot 只打失败详情。
    reporters: process.env.SANDCASTLE_PROFILE ? ["dot"] : ["default"],
    // 整组跳过的测试文件（test-db.ts 的 describePg）不回放被拦截的 console
    // 输出，关掉拦截才能把「跳过 PostgreSQL 测试」的提示送到终端。
    disableConsoleIntercept: true,
    // Stryker 中断时残留在 .stryker-tmp/ 的沙箱副本不能被 npm test 收进去。
    // 只写 .stryker-tmp/**（不写 **/.stryker-tmp/**）：后者会把沙箱内
    // （.stryker-tmp/sandbox-*）自己的测试也排掉，Stryker dry run 找不到测试。
    // .sandcastle/** 同理只写根目录这一级（#1550）：sandcastle 的 worktree
    // （.sandcastle/worktrees/*）各有一份完整测试，收进来会在 worktree 被删时
    // 报找不到模块、收进它们的 e2e/*.spec.ts，多份 postgres-repository.test.ts
    // 还会对同一个测试库并行 TRUNCATE 而互相锁死。
    exclude: [
      ...configDefaults.exclude,
      ".stryker-tmp/**",
      ".sandcastle/**",
      "e2e/**",
    ],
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
