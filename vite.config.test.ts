// vite dev server 的启动挂点（#1352、#1454、#1360、#1357、#1361）：npm run dev 起服务前先做外部
// 服务配置的统一判定（规则在 app/config/external-services.ts），不通过 dev
// 就起不来。这里直接调插件的 configureServer，.env 写在临时目录里，不真的
// 起 dev server；另外锁住三件只写在 vite.config.ts 里的事：插件确实登记进
// 了 plugins，Vitest 的 test.env 确实把 PAYMENT_GATEWAY 设成 fake，
// test.exclude 确实排掉了 .sandcastle/（#1550）。
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ADDRESS_LOOKUP_ENV_VARS } from "./app/address/address-lookup.server";
import {
  S3_REQUIRED_ENV_VARS,
  TRANSLATE_REQUIRED_ENV_VAR,
} from "./app/config/external-services";
import { SMS_ENV_VARS, SMS_REQUIRED_ENV_VARS } from "./app/sms/sms-sender.server";
import { testBankAccountKey } from "./app/test/bank-account-keys";
import { DEV_BANK_ACCOUNT_ENCRYPTION_KEYS } from "./app/worker/bank-account-crypto.server";
import viteConfig, { externalServicesStartupCheck } from "./vite.config";

const REJECT_PREFIX = "外部服务配置校验不通过，拒绝启动：\n";
const LIVE_SECRET_RULE =
  "- 非生产环境不允许 STRIPE_SECRET_KEY 以 sk_live_ 开头：" +
  "开发环境只能用 Stripe 测试 key（sk_test_ 前缀），正式 key 只能用在生产环境。";
const RESTRICTED_LIVE_SECRET_RULE =
  "- 非生产环境不允许 STRIPE_SECRET_KEY 以 rk_live_ 开头：" +
  "开发环境只能用 Stripe 测试 key（sk_test_ 前缀），正式 key 只能用在生产环境。";
const LIVE_PUBLISHABLE_RULE =
  "- 非生产环境不允许 STRIPE_PUBLISHABLE_KEY 以 pk_live_ 开头：" +
  "开发环境只能用 Stripe 测试 key（pk_test_ 前缀），正式 key 只能用在生产环境。";

/** Stripe 必填规则的报错行（#1452）：文案固定，只随变量名变。 */
function stripeMissingRule(variable: string): string {
  return (
    `- Stripe 配置缺：${variable}。开发和生产都必须配 STRIPE_SECRET_KEY、STRIPE_PUBLISHABLE_KEY、` +
    "STRIPE_WEBHOOK_SECRET（只有自动化测试用 PAYMENT_GATEWAY 选支付替身时不查）"
  );
}

/** 短信必填规则的报错行（#1454）：文案固定，只随变量名变。 */
function smsMissingRule(variable: string): string {
  return `- AWS 短信配置缺：${variable}。开发和生产都必须配 3 个必填项（AWS_SMS_ORIGINATION_IDENTITY 可选）`;
}

/** 地址补全凭据必填规则的报错行（#1360）：文案固定，只随变量名变。 */
function addressMissingRule(variable: string): string {
  return `- 地址补全配置缺：${variable}。开发和生产都必须配 ADDRESSFINDER_KEY、ADDRESSFINDER_SECRET`;
}

/** 照片存储必填规则的报错行（#1357）：文案固定，只随变量名变。 */
function s3MissingRule(variable: string): string {
  return `- S3 照片存储配置缺：${variable}。开发和生产都必须配 4 个必填项（S3_REGION 可选）`;
}

// key 的值带标记：断言报错不回显变量的值（密钥不进日志）。
const LIVE_SECRET_VALUE = "sk_live_vite-config-test-marker";
const LIVE_PUBLISHABLE_VALUE = "pk_live_vite-config-test-marker";
const SMS_FAKE_MARKER = "vite-config-test-marker";
const SMS_FAKE_KEY_ID = `${SMS_FAKE_MARKER}-key-id`;
const SMS_FAKE_SECRET = `${SMS_FAKE_MARKER}-secret`;
const ADDRESS_FAKE_MARKER = "vite-config-test-address-marker";
const ADDRESS_FAKE_KEY = `${ADDRESS_FAKE_MARKER}-key`;
const ADDRESS_FAKE_SECRET = `${ADDRESS_FAKE_MARKER}-secret`;
// 照片存储 4 个必填项的假值（endpoint、bucket、密钥都带标记：报错一个都
// 不能回显——Worker 的证件照片存在那里）。只做配置判定，不会去连它。
const S3_FAKE_MARKER = "vite-config-test-s3-marker";
const S3_FAKE_VALUES: Record<(typeof S3_REQUIRED_ENV_VARS)[number], string> = {
  S3_ENDPOINT: `https://${S3_FAKE_MARKER}.example`,
  S3_BUCKET: `${S3_FAKE_MARKER}-photos`,
  S3_ACCESS_KEY_ID: `${S3_FAKE_MARKER}-key-id`,
  S3_SECRET_ACCESS_KEY: `${S3_FAKE_MARKER}-secret`,
};
const S3_ENV_VARS = [...S3_REQUIRED_ENV_VARS, "S3_REGION"] as const;
// 翻译 Key 的假值（#1361）：同样带标记，报错不能回显它。
const TRANSLATE_FAKE_MARKER = "vite-config-test-translate-marker";
const TRANSLATE_FAKE_KEY = `${TRANSLATE_FAKE_MARKER}-key`;

let envDir: string;

beforeEach(() => {
  envDir = mkdtempSync(join(tmpdir(), "labors-vite-env-"));
  // 宿主进程的环境不能影响判定（loadEnv 会合并 process.env）。Stripe 的 3
  // 个必填项开发也要求（#1452）：默认给测试假值，Stripe 的用例改由 .env 提供
  // 时先 stubNoStripeKeysInProcessEnv()。PAYMENT_GATEWAY 必须清掉：Vitest 的
  // test.env 设了 fake，留着的话缺 key 的检查会被跳过、用例空过。
  vi.stubEnv("PAYMENT_GATEWAY", undefined);
  vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_vite-config-test");
  vi.stubEnv("STRIPE_PUBLISHABLE_KEY", "pk_test_vite-config-test");
  vi.stubEnv("STRIPE_WEBHOOK_SECRET", "whsec_vite-config-test");
  // 短信的 3 个必填项开发和生产都要求（#1454）：默认给假值，可选的
  // origination 按没配给（留 undefined 的话宿主机环境里配过就会影响判定）；
  // 短信的用例自己再改。
  vi.stubEnv("AWS_SMS_REGION", "ap-southeast-2");
  vi.stubEnv("AWS_SMS_ACCESS_KEY_ID", SMS_FAKE_KEY_ID);
  vi.stubEnv("AWS_SMS_SECRET_ACCESS_KEY", SMS_FAKE_SECRET);
  vi.stubEnv("AWS_SMS_ORIGINATION_IDENTITY", "");
  // 地址补全的 2 个凭据开发和生产都要求（#1360）：默认给假值，地址补全的
  // 用例再改。
  vi.stubEnv("ADDRESSFINDER_KEY", ADDRESS_FAKE_KEY);
  vi.stubEnv("ADDRESSFINDER_SECRET", ADDRESS_FAKE_SECRET);
  // 照片存储的 4 个必填项开发和生产同样都要求（#1357，没有存本地磁盘的
  // 退路）：默认给假值，可选的 S3_REGION 按没配给；照片存储的用例自己再改。
  for (const name of S3_REQUIRED_ENV_VARS) {
    vi.stubEnv(name, S3_FAKE_VALUES[name]);
  }
  vi.stubEnv("S3_REGION", "");
  // 翻译的 Key 开发和生产都要求（#1361，没有「没配 Key 就显示原文」的
  // 退路）：默认给假值，翻译的用例再改。
  vi.stubEnv(TRANSLATE_REQUIRED_ENV_VAR, TRANSLATE_FAKE_KEY);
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

/**
 * 清掉 beforeEach 在 process.env 里给的短信假值（改由 .env 提供，或者哪里
 * 都不配）：process.env 优先于 .env，留着它的话 .env 里配没配都看不出来。
 */
function stubNoSmsInProcessEnv(): void {
  for (const name of SMS_ENV_VARS) {
    vi.stubEnv(name, undefined);
  }
}

/** 同 stubNoSmsInProcessEnv：清掉 process.env 里照片存储的假值，改由 .env 决定配没配。 */
function stubNoS3InProcessEnv(): void {
  for (const name of S3_ENV_VARS) {
    vi.stubEnv(name, undefined);
  }
}

/**
 * 清掉 beforeEach 在 process.env 里给的两个 Stripe key（改由 .env 提供，或者
 * 哪里都不配）：process.env 优先于 .env。STRIPE_WEBHOOK_SECRET 留着。
 */
function stubNoStripeKeysInProcessEnv(): void {
  vi.stubEnv("STRIPE_SECRET_KEY", undefined);
  vi.stubEnv("STRIPE_PUBLISHABLE_KEY", undefined);
}

/**
 * 清掉 beforeEach 在 process.env 里给的地址补全假凭据（改由 .env 提供，
 * 或者哪里都不配）：process.env 优先于 .env。
 */
function stubNoAddressInProcessEnv(): void {
  for (const name of ADDRESS_LOOKUP_ENV_VARS) {
    vi.stubEnv(name, undefined);
  }
}

/** 同 stubNoSmsInProcessEnv：清掉 process.env 里的翻译 Key 假值，改由 .env 决定配没配。 */
function stubNoTranslateInProcessEnv(): void {
  vi.stubEnv(TRANSLATE_REQUIRED_ENV_VAR, undefined);
}

describe("vite dev 启动即做外部服务配置判定（#1352）", () => {
  beforeEach(() => {
    stubNoStripeKeysInProcessEnv();
  });

  it(".env 里 STRIPE_SECRET_KEY 以 rk_live_（受限正式 key）开头：dev 起不来，报错点名变量（#1452）", () => {
    writeDotEnv(
      "STRIPE_SECRET_KEY=rk_live_vite-config-test-marker\nSTRIPE_PUBLISHABLE_KEY=pk_test_vite-config-test\n",
    );

    const message = rejectionMessage();

    expect(message).toBe(`${REJECT_PREFIX}${RESTRICTED_LIVE_SECRET_RULE}`);
    expect(message).not.toContain("rk_live_vite-config-test-marker");
  });

  it(".env 里 STRIPE_SECRET_KEY 以 sk_live_ 开头：dev 起不来，报错点名变量、不含 key", () => {
    writeDotEnv(
      `STRIPE_SECRET_KEY=${LIVE_SECRET_VALUE}\nSTRIPE_PUBLISHABLE_KEY=pk_test_vite-config-test\n`,
    );

    const message = rejectionMessage();

    expect(message).toBe(`${REJECT_PREFIX}${LIVE_SECRET_RULE}`);
    expect(message).not.toContain(LIVE_SECRET_VALUE);
  });

  it(".env 里 STRIPE_PUBLISHABLE_KEY 以 pk_live_ 开头：dev 起不来，报错点名变量、不含 key", () => {
    writeDotEnv(
      `STRIPE_SECRET_KEY=sk_test_vite-config-test\nSTRIPE_PUBLISHABLE_KEY=${LIVE_PUBLISHABLE_VALUE}\n`,
    );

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

  it("哪里都不配 Stripe：dev 起不来，按顺序列出缺的 3 个（#1452）", () => {
    vi.stubEnv("STRIPE_WEBHOOK_SECRET", undefined);
    writeDotEnv("DATABASE_URL=postgres://localhost/labors\n");

    expect(rejectionMessage()).toBe(
      `${REJECT_PREFIX}${["STRIPE_SECRET_KEY", "STRIPE_PUBLISHABLE_KEY", "STRIPE_WEBHOOK_SECRET"].map(stripeMissingRule).join("\n")}`,
    );
  });

  it("两个 key 都是空串或只有空白（按没配算）：dev 起不来，报缺这两个", () => {
    writeDotEnv("STRIPE_SECRET_KEY=\nSTRIPE_PUBLISHABLE_KEY=\"   \"\n");

    expect(rejectionMessage()).toBe(
      `${REJECT_PREFIX}${stripeMissingRule("STRIPE_SECRET_KEY")}\n${stripeMissingRule("STRIPE_PUBLISHABLE_KEY")}`,
    );
  });

  it(".env 里 PAYMENT_GATEWAY=fake：dev 放行（挂点以非生产身份判定，开关只挡生产；有开关时不查 Stripe 必填项）", () => {
    writeDotEnv("PAYMENT_GATEWAY=fake\n");

    expect(() => startDevServer()).not.toThrow();
  });

  it("正式 key 只在 shell 里导出（不在 .env 里）：同样拒绝", () => {
    writeDotEnv(
      "STRIPE_SECRET_KEY=sk_test_vite-config-test\nSTRIPE_PUBLISHABLE_KEY=pk_test_vite-config-test\n",
    );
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

// #1454（#1302 的 D3）：短信的 3 个必填项开发和生产同一条规则，dev 挂点
// 也按它判——本地 npm run dev 缺配置同样起不来，没有把验证码打印到日志的
// 退路。
describe("vite dev 启动即校验 AWS 短信必填项（#1454）", () => {
  // 3 个必填项在 .env 里的值（密钥带标记：断言报错不回显已配变量的值）。
  const SMS_DOT_ENV_VALUES = {
    AWS_SMS_REGION: "ap-southeast-2",
    AWS_SMS_ACCESS_KEY_ID: SMS_FAKE_KEY_ID,
    AWS_SMS_SECRET_ACCESS_KEY: SMS_FAKE_SECRET,
  } as const;

  /** .env 的内容：只写 names 列出的必填项，其余不配。 */
  function dotEnvFor(
    names: readonly (keyof typeof SMS_DOT_ENV_VALUES)[],
  ): string {
    return `${names.map((name) => `${name}=${SMS_DOT_ENV_VALUES[name]}`).join("\n")}\n`;
  }

  it.each(SMS_REQUIRED_ENV_VARS)(
    ".env 里缺 %s：dev 起不来，报错只点名它、不含已配变量的值",
    (missing) => {
      stubNoSmsInProcessEnv();
      // 另外两个必填项在 .env 里配好，只不配 missing。
      writeDotEnv(
        dotEnvFor(SMS_REQUIRED_ENV_VARS.filter((name) => name !== missing)),
      );

      const message = rejectionMessage();

      expect(message).toBe(`${REJECT_PREFIX}${smsMissingRule(missing)}`);
      expect(message).not.toContain(SMS_FAKE_MARKER);
      expect(message).not.toContain("ap-southeast-2");
    },
  );

  it("哪里都没配短信变量（没有 .env，shell 里也没导出）：dev 起不来，按顺序一次列出 3 条", () => {
    stubNoSmsInProcessEnv();

    expect(rejectionMessage()).toBe(
      `${REJECT_PREFIX}${SMS_REQUIRED_ENV_VARS.map(smsMissingRule).join("\n")}`,
    );
  });

  it(".env 里 AWS_SMS_REGION 只有空白（按没配算）：dev 起不来，报错点名它", () => {
    stubNoSmsInProcessEnv();
    writeDotEnv(
      `${dotEnvFor(["AWS_SMS_ACCESS_KEY_ID", "AWS_SMS_SECRET_ACCESS_KEY"])}AWS_SMS_REGION="  \t "\n`,
    );

    expect(rejectionMessage()).toBe(`${REJECT_PREFIX}${smsMissingRule("AWS_SMS_REGION")}`);
  });

  it(".env 里只配 3 个必填项、不配 AWS_SMS_ORIGINATION_IDENTITY（可选）：放行", () => {
    stubNoSmsInProcessEnv();
    writeDotEnv(dotEnvFor(SMS_REQUIRED_ENV_VARS));

    expect(() => startDevServer()).not.toThrow();
  });

  it("短信必填项只在 shell 里导出（.env 里不配）：同样放行", () => {
    // beforeEach 已在 process.env 给了 3 个假值（相当于 shell 里导出）。
    writeDotEnv("DATABASE_URL=postgres://localhost/labors\n");

    expect(() => startDevServer()).not.toThrow();
  });
});

// #1360（#1302 的 D3，ADR 0016）：地址补全的凭据开发和生产同一条规则，
// dev 挂点也按它判——本地 npm run dev 缺配置同样起不来，没有「全不配就
// 关闭补全」的退路。
describe("vite dev 启动即校验地址补全凭据（#1360）", () => {
  it.each(ADDRESS_LOOKUP_ENV_VARS)(
    ".env 里缺 %s：dev 起不来，报错只点名它、不含已配变量的值",
    (missing) => {
      stubNoAddressInProcessEnv();
      // 另一个凭据在 .env 里配好，只不配 missing。
      const configuredNames = ADDRESS_LOOKUP_ENV_VARS.filter((name) => name !== missing);
      writeDotEnv(`${configuredNames.map((name) => `${name}=${ADDRESS_FAKE_KEY}`).join("\n")}\n`);

      const message = rejectionMessage();

      expect(message).toBe(`${REJECT_PREFIX}${addressMissingRule(missing)}`);
      expect(message).not.toContain(ADDRESS_FAKE_MARKER);
    },
  );

  it("哪里都没配地址补全变量（没有 .env，shell 里也没导出）：dev 起不来，按顺序一次列出 2 条", () => {
    stubNoAddressInProcessEnv();

    expect(rejectionMessage()).toBe(
      `${REJECT_PREFIX}${ADDRESS_LOOKUP_ENV_VARS.map(addressMissingRule).join("\n")}`,
    );
  });

  it("两个凭据只在 shell 里导出（.env 里不配）：放行", () => {
    // beforeEach 已在 process.env 给了两个假值（相当于 shell 里导出）。
    writeDotEnv("DATABASE_URL=postgres://localhost/labors\n");

    expect(() => startDevServer()).not.toThrow();
  });
});

// #1361（#1302 的 D3、E3，ADR 0016）：翻译的 Key 开发和生产同一条规则，dev
// 挂点也按它判——本地 npm run dev 缺配置同样起不来，没有「没配 Key 就显示
// 原文」的退路（显示原文只剩「配了 Key、上游调用失败」一种情况）。上游
// 地址 GOOGLE_TRANSLATE_API_BASE 可选，配了不合规同样起不来（#1359 留给
// 本票的）。
describe("vite dev 启动即校验翻译配置（#1361）", () => {
  const TRANSLATE_MISSING_RULE =
    "- 翻译配置缺：GOOGLE_TRANSLATE_API_KEY。开发和生产都必须配 GOOGLE_TRANSLATE_API_KEY" +
    "（GOOGLE_TRANSLATE_API_BASE 可选）";

  it("哪里都没配 GOOGLE_TRANSLATE_API_KEY（没有 .env，shell 里也没导出）：dev 起不来，报错点名变量", () => {
    stubNoTranslateInProcessEnv();

    expect(rejectionMessage()).toBe(`${REJECT_PREFIX}${TRANSLATE_MISSING_RULE}`);
  });

  it(".env 里 GOOGLE_TRANSLATE_API_KEY 只有空白（按没配算）：dev 起不来，报错点名变量", () => {
    stubNoTranslateInProcessEnv();
    writeDotEnv(`${TRANSLATE_REQUIRED_ENV_VAR}="  \t "\n`);

    expect(rejectionMessage()).toBe(`${REJECT_PREFIX}${TRANSLATE_MISSING_RULE}`);
  });

  it(".env 里配了 Key（shell 里没导出）、不配 GOOGLE_TRANSLATE_API_BASE：放行", () => {
    stubNoTranslateInProcessEnv();
    writeDotEnv(`${TRANSLATE_REQUIRED_ENV_VAR}=${TRANSLATE_FAKE_KEY}\n`);

    expect(() => startDevServer()).not.toThrow();
  });

  it("Key 只在 shell 里导出（.env 里不配）：放行", () => {
    // beforeEach 已在 process.env 给了假 Key（相当于 shell 里导出）。
    writeDotEnv("DATABASE_URL=postgres://localhost/labors\n");

    expect(() => startDevServer()).not.toThrow();
  });

  it(".env 里 GOOGLE_TRANSLATE_API_BASE 不合规（明文 http 到外域、带路径）：dev 起不来，报错只写变量名和规则、不带值", () => {
    // 明文 http 到外域等于把 Key 明文发出去；带路径也不会生效（#1451）。
    writeDotEnv("GOOGLE_TRANSLATE_API_BASE=http://translate.example/v2\n");

    const message = rejectionMessage();

    expect(message).toBe(
      `${REJECT_PREFIX}- GOOGLE_TRANSLATE_API_BASE 必须是 https:// 地址或本机 http 地址` +
        "（http://127.0.0.1 或 http://localhost），不带路径、查询、片段和用户名",
    );
    expect(message).not.toContain("translate.example");
  });
});

// #1357（#1302 的 D3）：照片存储的 4 个必填项开发和生产同一条规则，dev 挂点
// 也按它判——本地 npm run dev 缺配置同样起不来，没有存本地磁盘的退路。
describe("vite dev 启动即校验照片存储必填项（#1357）", () => {
  /** .env 的内容：只写 names 列出的必填项，其余不配。 */
  function dotEnvFor(
    names: readonly (typeof S3_REQUIRED_ENV_VARS)[number][],
  ): string {
    return `${names.map((name) => `${name}=${S3_FAKE_VALUES[name]}`).join("\n")}\n`;
  }

  it.each(S3_REQUIRED_ENV_VARS)(
    ".env 里缺 %s：dev 起不来，报错只点名它、不含已配变量的值",
    (missing) => {
      stubNoS3InProcessEnv();
      // 另外三个必填项在 .env 里配好，只不配 missing。
      writeDotEnv(
        dotEnvFor(S3_REQUIRED_ENV_VARS.filter((name) => name !== missing)),
      );

      const message = rejectionMessage();

      // 整条逐字比较：「缺：」后面只有这一个变量（文案末尾会提到可选的
      // S3_REGION，单查变量名查不出 missing 判断错）。
      expect(message).toBe(`${REJECT_PREFIX}${s3MissingRule(missing)}`);
      expect(message).not.toContain(S3_FAKE_MARKER);
    },
  );

  it(".env 里 4 个必填项只配了一半：dev 起不来，按顺序只列出没配的两个", () => {
    stubNoS3InProcessEnv();
    writeDotEnv(dotEnvFor(["S3_ENDPOINT", "S3_BUCKET"]));

    const message = rejectionMessage();

    expect(message).toBe(
      `${REJECT_PREFIX}${s3MissingRule("S3_ACCESS_KEY_ID")}\n${s3MissingRule("S3_SECRET_ACCESS_KEY")}`,
    );
    expect(message).not.toContain(S3_FAKE_MARKER);
  });

  it("哪里都没配照片存储变量（没有 .env，shell 里也没导出）：dev 起不来，按顺序一次列出 4 条", () => {
    stubNoS3InProcessEnv();

    expect(rejectionMessage()).toBe(
      `${REJECT_PREFIX}${S3_REQUIRED_ENV_VARS.map(s3MissingRule).join("\n")}`,
    );
  });

  it(".env 里 S3_SECRET_ACCESS_KEY 只有空白（按没配算）：dev 起不来，报错点名它", () => {
    stubNoS3InProcessEnv();
    writeDotEnv(
      `${dotEnvFor(["S3_ENDPOINT", "S3_BUCKET", "S3_ACCESS_KEY_ID"])}S3_SECRET_ACCESS_KEY="  \t "\n`,
    );

    expect(rejectionMessage()).toBe(`${REJECT_PREFIX}${s3MissingRule("S3_SECRET_ACCESS_KEY")}`);
  });

  it(".env 里只配 4 个必填项、不配 S3_REGION（可选）：放行", () => {
    stubNoS3InProcessEnv();
    writeDotEnv(dotEnvFor(S3_REQUIRED_ENV_VARS));

    expect(() => startDevServer()).not.toThrow();
  });

  it("照片必填项只在 shell 里导出（.env 里不配）：同样放行", () => {
    // beforeEach 已在 process.env 给了 4 个假值（相当于 shell 里导出）。
    writeDotEnv("DATABASE_URL=postgres://localhost/labors\n");

    expect(() => startDevServer()).not.toThrow();
  });
});

describe("vite.config.ts 的登记（#1352）", () => {
  it("启动判定插件登记在 plugins 的第一项（排在 tailwind、react-router 前面）", () => {
    // 排在最前：其他插件的 configureServer 做事之前就先判定。
    expect(viteConfig.plugins?.[0]).toBe(externalServicesStartupCheck);
  });

  it("Vitest 的 test.env 把 PAYMENT_GATEWAY 设成 fake（只给自动化测试的支付替身开关）", () => {
    vi.unstubAllEnvs(); // 去掉 beforeEach 的 stub，看 test.env 原本给的值
    expect(process.env.PAYMENT_GATEWAY).toBe("fake");
  });

  it("Vitest 的 test.env 固定 BANK_ACCOUNT_ENCRYPTION_KEYS 为测试专用密钥（不读宿主机 .env，也不是 DEV 密钥）", () => {
    vi.unstubAllEnvs(); // 去掉 beforeEach 的 stub，看 test.env 原本给的值
    expect(process.env.BANK_ACCOUNT_ENCRYPTION_KEYS).toBe(
      testBankAccountKey(1, 0x33),
    );
    // 不是 DEV 回退密钥：生产配了开发回退密钥会拒绝启动，测试密钥得能区分。
    expect(process.env.BANK_ACCOUNT_ENCRYPTION_KEYS).not.toBe(
      DEV_BANK_ACCOUNT_ENCRYPTION_KEYS,
    );
  });

  it("Vitest 不收 .sandcastle/ 下的文件（#1550：其他 agent 的 worktree 会带来假失败和 PG 死锁）", () => {
    expect(viteConfig.test?.exclude).toContain(".sandcastle/**");
  });
});
