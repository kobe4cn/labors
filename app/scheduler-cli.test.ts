// 调度进程的启动挂点（#1352）：npm run scheduler 启动时先做外部服务配置的
// 统一判定，不通过就以退出码 1 失败、stderr 点名变量，还没连库、没起定时器。
// scheduler-cli.ts 有顶层副作用（import 时 main 就跑，成功后常驻），不能在
// 测试进程里 import；照 app/env.server.test.ts 的做法用 tsx 子进程真实运行
// （tsx 直跑没有 import.meta.env，isProduction() 走 NODE_ENV 回退），断言
// 退出码和 stderr 的完整文案。
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { SMS_ENV_VARS } from "./sms/sms-sender.server";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const CLI = join(ROOT, "app", "scheduler-cli.ts");
const TSX = join(ROOT, "node_modules", ".bin", "tsx");

const REJECT_PREFIX = "外部服务配置校验不通过，拒绝启动：\n";
const SWITCH_RULE =
  "- 生产环境不允许设置 PAYMENT_GATEWAY：它是只给自动化测试（Vitest）用的支付替身开关，" +
  "设了任何非空值都拒绝启动。";
const LIVE_SECRET_RULE =
  "- 非生产环境不允许 STRIPE_SECRET_KEY 以 sk_live_ 开头：" +
  "开发环境只能用 Stripe 测试 key（sk_test_ 前缀），正式 key 只能用在生产环境。";

// 子进程里不读宿主机的 .env、也不连库：相关变量全部显式给值（空串也算
// 给了值——留 undefined 的话各模块会去读 .env，见 repository.server.ts 的
// getServerPool）。PATH / HOME 之外的环境变量一概不继承。
const CHILD_BASE_ENV: Record<string, string> = {
  PATH: process.env.PATH ?? "",
  HOME: process.env.HOME ?? "",
  DATABASE_URL: "",
  ...Object.fromEntries(SMS_ENV_VARS.map((name) => [name, ""])),
};

/** 跑一次调度进程，返回退出码和 stderr（子进程起不来或被杀掉都会让用例失败）。 */
function runScheduler(env: Record<string, string>): { status: number; stderr: string } {
  const result = spawnSync(TSX, [CLI], {
    cwd: ROOT,
    encoding: "utf8",
    timeout: 30_000,
    env: { ...CHILD_BASE_ENV, ...env },
  });
  if (result.error) throw result.error;
  return { status: result.status ?? -1, stderr: result.stderr };
}

describe("调度进程启动即做外部服务配置判定（#1352）", () => {
  // 开关、key 的值都带标记：断言 stderr 不回显变量的值。
  const SWITCH_VALUE = "scheduler-test-fake-switch-marker";
  const LIVE_SECRET_VALUE = "sk_live_scheduler-test-marker";

  it("生产 + PAYMENT_GATEWAY=fake：退出码 1，stderr 点名变量、不含开关的值", () => {
    const { status, stderr } = runScheduler({
      NODE_ENV: "production",
      PAYMENT_GATEWAY: SWITCH_VALUE,
    });

    expect({ status, stderr }).toEqual({
      status: 1,
      stderr: `${REJECT_PREFIX}${SWITCH_RULE}\n`,
    });
  });

  it("非生产 + STRIPE_SECRET_KEY 以 sk_live_ 开头：退出码 1，stderr 点名变量、不含 key", () => {
    const { status, stderr } = runScheduler({
      NODE_ENV: "development",
      STRIPE_SECRET_KEY: LIVE_SECRET_VALUE,
    });

    expect({ status, stderr }).toEqual({
      status: 1,
      stderr: `${REJECT_PREFIX}${LIVE_SECRET_RULE}\n`,
    });
  });

  it("生产 + PAYMENT_GATEWAY 为空串：判定通过，不被拦下（接着停在后面的短信配置校验）", () => {
    const { status, stderr } = runScheduler({
      NODE_ENV: "production",
      PAYMENT_GATEWAY: "",
    });

    expect(status).toBe(1);
    // 子进程里短信 4 个变量全空，生产下必然停在短信配置校验（#901）——
    // 证明执行越过了启动判定，stderr 里没有统一判定的文案。
    expect(stderr).toContain("生产环境缺 AWS 短信配置");
    expect(stderr).not.toContain(REJECT_PREFIX);
  });
});
