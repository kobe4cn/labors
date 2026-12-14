// 调度进程的启动挂点（#1352、#1380）：npm run scheduler 启动时先做外部服务
// 配置的统一判定，不通过就以退出码 1 失败、stderr 点名变量，还没连库、没起定时器。
// scheduler-cli.ts 有顶层副作用（import 时 main 就跑，成功后常驻），不能在
// 测试进程里 import；照 app/env.server.test.ts 的做法用 tsx 子进程真实运行
// （tsx 直跑没有 import.meta.env，isProduction() 走 NODE_ENV 回退），断言
// 退出码和 stderr 的完整文案。
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { PRODUCTION_BANK_ACCOUNT_KEYS } from "./test/bank-account-keys";
import { SMS_ENV_VARS } from "./sms/sms-sender.server";
import { DEV_BANK_ACCOUNT_ENCRYPTION_KEYS } from "./worker/bank-account-crypto.server";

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
const KEYS_MISSING_RULE =
  "- 未设置 BANK_ACCOUNT_ENCRYPTION_KEYS：生产环境必须配置银行账号加密密钥";
const KEYS_FORMAT_RULE =
  "- BANK_ACCOUNT_ENCRYPTION_KEYS 格式不对：第 1 项不是 <版本>:<密钥>。" +
  "应为逗号分隔的 <版本>:<32 字节 base64>，第一项是当前加密用的密钥，其余项只用于解密";
const KEYS_DEV_RULE =
  "- BANK_ACCOUNT_ENCRYPTION_KEYS 不能使用开发回退密钥：生产环境必须配置独立的银行账号加密密钥";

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
      BANK_ACCOUNT_ENCRYPTION_KEYS: PRODUCTION_BANK_ACCOUNT_KEYS,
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
      BANK_ACCOUNT_ENCRYPTION_KEYS: PRODUCTION_BANK_ACCOUNT_KEYS,
    });

    expect(status).toBe(1);
    // 子进程里短信 4 个变量全空，生产下必然停在短信配置校验（#901）——
    // 证明执行越过了启动判定，stderr 里没有统一判定的文案。
    expect(stderr).toContain("生产环境缺 AWS 短信配置");
    expect(stderr).not.toContain(REJECT_PREFIX);
  });
});

// #1380：调度进程和 Web 共用同一个判定——它本身不读写银行账号，生产没配
// BANK_ACCOUNT_ENCRYPTION_KEYS（或配错）同样起不来。
describe("调度进程启动即校验银行账号加密密钥（#1380）", () => {
  // 开发回退密钥的值带标记性的正文：断言 stderr 不回显它。
  const DEV_KEY_BODY = DEV_BANK_ACCOUNT_ENCRYPTION_KEYS.slice(
    DEV_BANK_ACCOUNT_ENCRYPTION_KEYS.indexOf(":") + 1,
  );
  const BAD_KEYS = [
    { label: "没配（空串）", value: "", rule: KEYS_MISSING_RULE },
    { label: "格式不对", value: "not-a-key", rule: KEYS_FORMAT_RULE },
    { label: "等于开发回退密钥", value: DEV_BANK_ACCOUNT_ENCRYPTION_KEYS, rule: KEYS_DEV_RULE },
  ];

  it.each(BAD_KEYS)(
    "生产 + BANK_ACCOUNT_ENCRYPTION_KEYS $label：退出码 1，stderr 点名变量、不含密钥的值",
    ({ value, rule }) => {
      // 坏值显式给（空串也算）：留 undefined 会被 startupEnv 从宿主机 .env 补上。
      const { status, stderr } = runScheduler({
        NODE_ENV: "production",
        PAYMENT_GATEWAY: "",
        BANK_ACCOUNT_ENCRYPTION_KEYS: value,
      });

      expect({ status, stderr }).toEqual({ status: 1, stderr: `${REJECT_PREFIX}${rule}\n` });
      expect(stderr).not.toContain(DEV_KEY_BODY);
    },
  );

  it("非生产 + 没配：不被统一判定拦下（运行时回退到开发回退密钥）", () => {
    const { status, stderr } = runScheduler({
      NODE_ENV: "development",
      PAYMENT_GATEWAY: "",
      BANK_ACCOUNT_ENCRYPTION_KEYS: "",
    });

    expect(status).toBe(1);
    // 子进程里 DATABASE_URL 是空串，非生产下停在后面的组装（连库配置），
    // 证明执行越过了启动判定。
    expect(stderr).not.toContain(REJECT_PREFIX);
    expect(stderr).not.toContain("BANK_ACCOUNT_ENCRYPTION_KEYS");
  });
});
