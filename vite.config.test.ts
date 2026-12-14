// vite dev server 的启动挂点（#1352）：npm run dev 起服务前先做外部服务配置
// 的统一判定（规则在 app/config/external-services.ts），不通过 dev 就起不来。
// 这里直接调插件的 configureServer，.env 写在临时目录里，不真的起 dev server；
// 另外锁住两件只写在 vite.config.ts 里的事：插件确实登记进了 plugins，
// Vitest 的 test.env 确实把 PAYMENT_GATEWAY 设成 fake。
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import viteConfig, { externalServicesStartupCheck } from "./vite.config";

const REJECT_PREFIX = "外部服务配置校验不通过，拒绝启动：\n";
const LIVE_SECRET_RULE =
  "- 非生产环境不允许 STRIPE_SECRET_KEY 以 sk_live_ 开头：" +
  "开发环境只能用 Stripe 测试 key（sk_test_ 前缀），正式 key 只能用在生产环境。";
const LIVE_PUBLISHABLE_RULE =
  "- 非生产环境不允许 STRIPE_PUBLISHABLE_KEY 以 pk_live_ 开头：" +
  "开发环境只能用 Stripe 测试 key（pk_test_ 前缀），正式 key 只能用在生产环境。";

// key 的值带标记：断言报错不回显变量的值（密钥不进日志）。
const LIVE_SECRET_VALUE = "sk_live_vite-config-test-marker";
const LIVE_PUBLISHABLE_VALUE = "pk_live_vite-config-test-marker";

let envDir: string;

beforeEach(() => {
  envDir = mkdtempSync(join(tmpdir(), "labors-vite-env-"));
  // 宿主进程的环境不能影响判定（loadEnv 会合并 process.env）：Stripe 两个
  // 变量先清掉，各用例自己给值。
  vi.stubEnv("STRIPE_SECRET_KEY", undefined);
  vi.stubEnv("STRIPE_PUBLISHABLE_KEY", undefined);
  // Vitest 自己设了 process.env.VITEST：这些用例模拟 react-router dev，
  // 把它去掉；「Vitest 下不触发」那一例不动它。
  vi.stubEnv("VITEST", undefined);
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(envDir, { recursive: true, force: true });
});

function writeDotEnv(contents: string): void {
  writeFileSync(join(envDir, ".env"), contents);
}

/** 调一次启动挂点（dev server 创建到 configureServer 这一步）。 */
function startDevServer(): void {
  externalServicesStartupCheck.configureServer({
    config: { mode: "development", envDir },
  });
}

/** 调启动挂点，返回抛出的错误信息（没抛则用例失败）。 */
function rejectionMessage(): string {
  try {
    startDevServer();
  } catch (error) {
    if (!(error instanceof Error)) throw new Error("期望启动挂点抛出 Error");
    return error.message;
  }
  throw new Error("期望启动挂点拒绝启动，但没有抛错");
}

describe("vite dev 启动即做外部服务配置判定（#1352）", () => {
  it(".env 里 STRIPE_SECRET_KEY 以 sk_live_ 开头：dev 起不来，报错点名变量、不含 key", () => {
    writeDotEnv(`STRIPE_SECRET_KEY=${LIVE_SECRET_VALUE}\n`);

    const message = rejectionMessage();

    expect(message).toBe(`${REJECT_PREFIX}${LIVE_SECRET_RULE}`);
    expect(message).not.toContain(LIVE_SECRET_VALUE);
  });

  it(".env 里 STRIPE_PUBLISHABLE_KEY 以 pk_live_ 开头：dev 起不来，报错点名变量、不含 key", () => {
    writeDotEnv(`STRIPE_PUBLISHABLE_KEY=${LIVE_PUBLISHABLE_VALUE}\n`);

    const message = rejectionMessage();

    expect(message).toBe(`${REJECT_PREFIX}${LIVE_PUBLISHABLE_RULE}`);
    expect(message).not.toContain(LIVE_PUBLISHABLE_VALUE);
  });

  it("两个正式 key 都配了：一次列出两条", () => {
    writeDotEnv(
      `STRIPE_SECRET_KEY=${LIVE_SECRET_VALUE}\nSTRIPE_PUBLISHABLE_KEY=${LIVE_PUBLISHABLE_VALUE}\n`,
    );

    expect(rejectionMessage()).toBe(
      `${REJECT_PREFIX}${LIVE_SECRET_RULE}\n${LIVE_PUBLISHABLE_RULE}`,
    );
  });

  it(".env 里是测试 key（sk_test_ / pk_test_）：放行", () => {
    writeDotEnv("STRIPE_SECRET_KEY=sk_test_vite-config-test\nSTRIPE_PUBLISHABLE_KEY=pk_test_vite-config-test\n");

    expect(() => startDevServer()).not.toThrow();
  });

  it(".env 里不配 Stripe：放行", () => {
    writeDotEnv("DATABASE_URL=postgres://localhost/labors\n");

    expect(() => startDevServer()).not.toThrow();
  });

  it("两个变量都是空串或只有空白（按没配算）：放行", () => {
    writeDotEnv("STRIPE_SECRET_KEY=\nSTRIPE_PUBLISHABLE_KEY=\"   \"\n");

    expect(() => startDevServer()).not.toThrow();
  });

  it(".env 里 PAYMENT_GATEWAY=fake：dev 放行（挂点以非生产身份判定，开关只挡生产）", () => {
    writeDotEnv("PAYMENT_GATEWAY=fake\n");

    expect(() => startDevServer()).not.toThrow();
  });

  it("正式 key 只在 shell 里导出（不在 .env 里）：同样拒绝", () => {
    writeDotEnv("STRIPE_SECRET_KEY=sk_test_vite-config-test\n");
    vi.stubEnv("STRIPE_SECRET_KEY", LIVE_SECRET_VALUE);

    expect(rejectionMessage()).toBe(`${REJECT_PREFIX}${LIVE_SECRET_RULE}`);
  });

  it("Vitest 下（process.env.VITEST 已设）不触发启动判定：同一份会被拒绝的 .env 不抛错", () => {
    // 不 stub VITEST：Vitest 在 worker 里自己设了它（test.env 之外的另一条约定）。
    vi.unstubAllEnvs();
    expect(process.env.VITEST).toBe("true");
    writeDotEnv(`STRIPE_SECRET_KEY=${LIVE_SECRET_VALUE}\n`);

    expect(() => startDevServer()).not.toThrow();
  });
});

describe("vite.config.ts 的登记（#1352）", () => {
  it("启动判定插件登记在 plugins 的第一项（排在 tailwind、react-router 前面）", () => {
    // 排在最前：其他插件的 configureServer 做事之前就先判定。
    expect(viteConfig.plugins?.[0]).toBe(externalServicesStartupCheck);
  });

  it("Vitest 的 test.env 把 PAYMENT_GATEWAY 设成 fake（只给自动化测试的支付替身开关）", () => {
    expect(process.env.PAYMENT_GATEWAY).toBe("fake");
  });
});
