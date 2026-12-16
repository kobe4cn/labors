import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { PRODUCTION_BANK_ACCOUNT_KEYS } from "../test/bank-account-keys";
import { DEV_BANK_ACCOUNT_ENCRYPTION_KEYS } from "../worker/bank-account-crypto.server";
import { assertExternalServices } from "./external-services";
import { startupEnv } from "./startup-env.server";

describe("startupEnv（#1397 验收：.env 里的开关不能绕过启动判定）", () => {
  const dirs: string[] = [];
  const dotenv = (content: string): string => {
    const dir = mkdtempSync(join(tmpdir(), "startup-env-"));
    dirs.push(dir);
    const path = join(dir, ".env");
    writeFileSync(path, content);
    return path;
  };
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true });
  });

  it("没有 .env：原样返回传入的环境变量", () => {
    const env = { A: "1" };
    expect(startupEnv(env, "/nonexistent/.env")).toBe(env);
  });

  it(".env 只补缺的键，已有的键（包括空串）以传入的为准，同 loadEnvFile", () => {
    const path = dotenv("A=from-file\nB=from-file\nC=from-file\n");
    expect(startupEnv({ A: "from-env", B: "" }, path)).toEqual({
      A: "from-env",
      B: "",
      C: "from-file",
    });
  });

  it("生产 + PAYMENT_GATEWAY 只写在 .env 里：启动判定照样拒绝", () => {
    const path = dotenv("PAYMENT_GATEWAY=fake\n");
    expect(() =>
      assertExternalServices({ production: true, env: startupEnv({}, path) }),
    ).toThrow(/PAYMENT_GATEWAY/);
  });

  it("显式置空的 PAYMENT_GATEWAY（e2e、smoke 的做法）不被 .env 里的值顶掉", () => {
    const path = dotenv("PAYMENT_GATEWAY=fake\n");
    expect(() =>
      assertExternalServices({
        production: true,
        env: startupEnv(
          {
            PAYMENT_GATEWAY: "",
            BANK_ACCOUNT_ENCRYPTION_KEYS: PRODUCTION_BANK_ACCOUNT_KEYS,
            // 短信的 3 个必填项（#1454）也必须配，不然判定会先报缺它们。
            AWS_SMS_REGION: "ap-southeast-2",
            AWS_SMS_ACCESS_KEY_ID: "test-key",
            AWS_SMS_SECRET_ACCESS_KEY: "test-secret",
            // Stripe 的 3 个必填项（#1452）：PAYMENT_GATEWAY 置空时照查。
            STRIPE_SECRET_KEY: "sk_test_startup-env",
            STRIPE_PUBLISHABLE_KEY: "pk_test_startup-env",
            STRIPE_WEBHOOK_SECRET: "whsec_startup-env",
            // 地址补全的 2 个凭据（#1360）同理。
            ADDRESSFINDER_KEY: "test-address-key",
            ADDRESSFINDER_SECRET: "test-address-secret",
            // 照片存储的 4 个必填项（#1357）同理。
            S3_ENDPOINT: "https://s3.startup-env.example",
            S3_BUCKET: "startup-env-photos",
            S3_ACCESS_KEY_ID: "startup-env-s3-key-id",
            S3_SECRET_ACCESS_KEY: "startup-env-s3-secret",
            // 翻译的 Key（#1361）同理。
            GOOGLE_TRANSLATE_API_KEY: "test-translate-key",
          },
          path,
        ),
      }),
    ).not.toThrow();
  });

  it("生产缺 ADDRESSFINDER_SECRET：显式置空的不被 .env 顶掉，只报缺它；没传的 ADDRESSFINDER_KEY 从 .env 补上（#1360）", () => {
    const path = dotenv("ADDRESSFINDER_KEY=from-file\nADDRESSFINDER_SECRET=from-file\n");
    expect(() =>
      assertExternalServices({
        production: true,
        env: startupEnv(
          {
            PAYMENT_GATEWAY: "",
            BANK_ACCOUNT_ENCRYPTION_KEYS: PRODUCTION_BANK_ACCOUNT_KEYS,
            AWS_SMS_REGION: "ap-southeast-2",
            AWS_SMS_ACCESS_KEY_ID: "test-key",
            AWS_SMS_SECRET_ACCESS_KEY: "test-secret",
            STRIPE_SECRET_KEY: "sk_test_startup-env",
            STRIPE_PUBLISHABLE_KEY: "pk_test_startup-env",
            STRIPE_WEBHOOK_SECRET: "whsec_startup-env",
            ADDRESSFINDER_SECRET: "",
            // 翻译的 Key（#1361）同理：不配的话报错会多出缺它的一行。
            GOOGLE_TRANSLATE_API_KEY: "test-translate-key",
          },
          path,
        ),
      }),
    ).toThrow(
      "外部服务配置校验不通过，拒绝启动：\n" +
        "- 地址补全配置缺：ADDRESSFINDER_SECRET。开发和生产都必须配 " +
        "ADDRESSFINDER_KEY、ADDRESSFINDER_SECRET"
    );
  });

  it("生产 + BANK_ACCOUNT_ENCRYPTION_KEYS 只写在 .env 里：启动判定照样检查它的值（#1380）", () => {
    // 开发回退密钥写进 .env 也绕不过：Web 的启动判定和运行时读取走的是同一份 .env。
    const path = dotenv(`BANK_ACCOUNT_ENCRYPTION_KEYS=${DEV_BANK_ACCOUNT_ENCRYPTION_KEYS}\n`);
    expect(() =>
      assertExternalServices({
        production: true,
        env: startupEnv({ PAYMENT_GATEWAY: "" }, path),
      }),
    ).toThrow(
      "BANK_ACCOUNT_ENCRYPTION_KEYS 不能使用开发回退密钥：生产环境必须配置独立的银行账号加密密钥",
    );
  });
});
