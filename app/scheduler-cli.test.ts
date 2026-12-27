// 调度进程的启动挂点（#1352、#1380、#1360）：npm run scheduler 启动时先做外部服务
// 配置的统一判定，不通过就以退出码 1 失败、stderr 点名变量，还没连库、没起定时器。
// scheduler-cli.ts 有顶层副作用（import 时 main 就跑，成功后常驻），不能在
// 测试进程里 import；照 app/env.server.test.ts 的做法用 tsx 子进程真实运行
// （tsx 直跑没有 import.meta.env，isProduction() 走 NODE_ENV 回退），断言
// 退出码和 stderr 的完整文案。
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import {
  ADDRESS_LOOKUP_ENV_VARS,
  S3_REQUIRED_ENV_VARS,
  SMS_REQUIRED_ENV_VARS,
} from "./config/external-services";
import { PRODUCTION_BANK_ACCOUNT_KEYS } from "./test/bank-account-keys";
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

/** 短信必填规则的报错行（#1454）：文案固定，只随变量名变。 */
function smsMissingRule(variable: string): string {
  return `- AWS 短信配置缺：${variable}。开发和生产都必须配 3 个必填项（AWS_SMS_ORIGINATION_IDENTITY 可选）`;
}

/** 照片存储必填规则的报错行（#1357）：文案固定，只随变量名变。 */
function s3MissingRule(variable: string): string {
  return `- S3 照片存储配置缺：${variable}。开发和生产都必须配 4 个必填项（S3_REGION 可选）`;
}

// 短信的假值带标记（scheduler-test-fake）：断言 stderr 不回显已配变量的值。
const CHILD_SMS_FAKE_VALUE = "scheduler-test-fake";
// 地址补全凭据的假值同理。
const CHILD_ADDRESS_FAKE_VALUE = "scheduler-test-address-fake";
// 照片存储的假值同理（scheduler-test-s3-fake）。
const CHILD_S3_FAKE_MARKER = "scheduler-test-s3-fake";
// 翻译 Key 的假值同理（scheduler-test-translate-fake）。
const CHILD_TRANSLATE_FAKE_MARKER = "scheduler-test-translate-fake";

// 子进程里不读宿主机的 .env、也不连库：相关变量全部显式给值（空串也算
// 给了值——留 undefined 的话各模块会去读 .env，见 repository.server.ts 的
// getServerPool）。PATH / HOME 之外的环境变量一概不继承。短信的 3 个必填项
// 开发和生产都要求（#1454，没有日志退路），所以默认给假值；可选的
// AWS_SMS_ORIGINATION_IDENTITY 按没配给，要测缺配置的用例自己置空。Stripe 的
// 3 个必填项同理（#1452，开发和生产都要求），给测试前缀的假值。地址补全
// 的 2 个凭据同理（#1360，开发和生产都要求）。翻译的 Key 同理（#1361）。
const CHILD_BASE_ENV: Record<string, string> = {
  PATH: process.env.PATH ?? "",
  HOME: process.env.HOME ?? "",
  DATABASE_URL: "",
  AWS_SMS_REGION: "ap-southeast-2",
  AWS_SMS_ACCESS_KEY_ID: `${CHILD_SMS_FAKE_VALUE}-key-id`,
  AWS_SMS_SECRET_ACCESS_KEY: `${CHILD_SMS_FAKE_VALUE}-secret`,
  AWS_SMS_ORIGINATION_IDENTITY: "",
  STRIPE_SECRET_KEY: "sk_test_scheduler-test-fake",
  STRIPE_PUBLISHABLE_KEY: "pk_test_scheduler-test-fake",
  STRIPE_WEBHOOK_SECRET: "whsec_scheduler-test-fake",
  ADDRESSFINDER_KEY: `${CHILD_ADDRESS_FAKE_VALUE}-key`,
  ADDRESSFINDER_SECRET: `${CHILD_ADDRESS_FAKE_VALUE}-secret`,
  // 照片存储的 4 个必填项同理（#1357，开发和生产都要求，没有存本地磁盘的
  // 退路），假值带标记。
  S3_ENDPOINT: `https://${CHILD_S3_FAKE_MARKER}.example`,
  S3_BUCKET: `${CHILD_S3_FAKE_MARKER}-photos`,
  S3_ACCESS_KEY_ID: `${CHILD_S3_FAKE_MARKER}-key-id`,
  S3_SECRET_ACCESS_KEY: `${CHILD_S3_FAKE_MARKER}-secret`,
  // 翻译的 Key 同理（#1361，开发和生产都要求，没有「没配就显示原文」的
  // 退路），假值带标记。
  GOOGLE_TRANSLATE_API_KEY: `${CHILD_TRANSLATE_FAKE_MARKER}-key`,
};

/** 跑一次调度进程，返回退出码和 stderr（子进程起不来或被杀掉都会让用例失败）。 */
function runScheduler(env: Record<string, string>): {
  status: number;
  stderr: string;
} {
  const result = spawnSync(TSX, [CLI], {
    cwd: ROOT,
    encoding: "utf8",
    timeout: 30_000,
    env: { ...CHILD_BASE_ENV, ...env },
  });
  if (result.error) throw result.error;
  return { status: result.status ?? -1, stderr: result.stderr };
}

// 负载下 tsx 冷启动会超过 vitest 默认 5 秒：用例超时对齐子进程超时 + 5 秒（#3141）。
describe("调度进程启动即做外部服务配置判定（#1352）", { timeout: 35_000 }, () => {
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

  it("生产 + PAYMENT_GATEWAY 为空串：判定通过，不被拦下（接着停在后面的连库配置）", () => {
    const { status, stderr } = runScheduler({
      NODE_ENV: "production",
      PAYMENT_GATEWAY: "",
      BANK_ACCOUNT_ENCRYPTION_KEYS: PRODUCTION_BANK_ACCOUNT_KEYS,
    });

    expect(status).toBe(1);
    // 子进程里 DATABASE_URL 是空串，启动判定通过后停在后面的组装（连库
    // 配置）——证明执行越过了启动判定，stderr 里没有统一判定的文案。
    expect(stderr).not.toContain(REJECT_PREFIX);
    expect(stderr).not.toContain("PAYMENT_GATEWAY");
    expect(stderr).not.toContain("AWS_SMS");
  });
});

// #1711：调度进程不需要 SESSION_SECRET、APP_ORIGIN（不传 web，统一判定不查
// 它们），但 DATABASE_URL 必须配——启动判定放行后，组装（getServerPool）时
// 缺了以退出码 1 失败、stderr 点名变量（连接串含密码，报错不回显值）。夹具
// CHILD_BASE_ENV 里 DATABASE_URL 就是空串，这里显式再给一遍。
describe("调度进程缺 DATABASE_URL（#1711）", { timeout: 35_000 }, () => {
  it("生产 + DATABASE_URL 为空串：退出码 1，stderr 点名 DATABASE_URL", () => {
    const { status, stderr } = runScheduler({
      NODE_ENV: "production",
      PAYMENT_GATEWAY: "",
      BANK_ACCOUNT_ENCRYPTION_KEYS: PRODUCTION_BANK_ACCOUNT_KEYS,
    });

    expect({ status, stderr }).toEqual({
      status: 1,
      stderr:
        "未设置 DATABASE_URL：请配置 PostgreSQL 连接串（本地写在 .env），并先跑 npm run db:migrate 建表\n",
    });
  });
});

// #1454（#1302 的 D3）：短信的 3 个必填项开发和生产都要求，调度进程没有
// 日志退路——dev 下缺配置同样起不来。报错来自统一判定（短信的规则在
// app/config/external-services.ts），不是组装时的兜底。
describe.each([
  ["生产", "production"],
  ["非生产", "development"],
])("调度进程启动即校验 AWS 短信必填项（%s）", { timeout: 35_000 }, (_label, nodeEnv) => {
  // 生产还必须配银行账号加密密钥（#1380，规则排在短信前面）：给了合法的
  // 密钥，stderr 里才只剩短信的报错。
  const VALID_BANK_KEYS = {
    BANK_ACCOUNT_ENCRYPTION_KEYS: PRODUCTION_BANK_ACCOUNT_KEYS,
  };

  it("3 个必填项全不配：退出码 1，stderr 按顺序列出 3 条", () => {
    // 坏值显式给（空串也算）：留 undefined 会被 startupEnv 从宿主机 .env 补上。
    const { status, stderr } = runScheduler({
      NODE_ENV: nodeEnv,
      PAYMENT_GATEWAY: "",
      ...VALID_BANK_KEYS,
      AWS_SMS_REGION: "",
      AWS_SMS_ACCESS_KEY_ID: "",
      AWS_SMS_SECRET_ACCESS_KEY: "",
    });

    expect({ status, stderr }).toEqual({
      status: 1,
      stderr: `${REJECT_PREFIX}${SMS_REQUIRED_ENV_VARS.map(smsMissingRule).join("\n")}\n`,
    });
  });

  it("只缺 AWS_SMS_SECRET_ACCESS_KEY：退出码 1，stderr 只点名它、不含已配变量的值", () => {
    // 其余两个必填项用 CHILD_BASE_ENV 的假值，只把密钥显式置空。
    const { status, stderr } = runScheduler({
      NODE_ENV: nodeEnv,
      PAYMENT_GATEWAY: "",
      ...VALID_BANK_KEYS,
      AWS_SMS_SECRET_ACCESS_KEY: "",
    });

    expect({ status, stderr }).toEqual({
      status: 1,
      stderr: `${REJECT_PREFIX}${smsMissingRule("AWS_SMS_SECRET_ACCESS_KEY")}\n`,
    });
    expect(stderr).not.toContain(CHILD_SMS_FAKE_VALUE);
    expect(stderr).not.toContain("ap-southeast-2");
  });
});

// #1357（#1302 的 D3）：照片存储的 4 个必填项同一条规则。调度进程和 Web
// 共用同一个判定，而它经 getServerMarketplace() 用到照片存储，所以开发和
// 生产缺任何一个都起不来——在启动判定里就报，不是等组装 Marketplace 时。
describe.each([
  ["生产", "production"],
  ["非生产", "development"],
])("调度进程启动即校验照片存储必填项（%s）", { timeout: 35_000 }, (_label, nodeEnv) => {
  // 生产还必须配银行账号加密密钥（#1380，规则排在照片存储前面）：给了合法的
  // 密钥，stderr 里才只剩照片存储的报错。
  const VALID_BANK_KEYS = {
    BANK_ACCOUNT_ENCRYPTION_KEYS: PRODUCTION_BANK_ACCOUNT_KEYS,
  };

  it("4 个必填项全不配：退出码 1，stderr 按顺序列出 4 条", () => {
    const { status, stderr } = runScheduler({
      NODE_ENV: nodeEnv,
      PAYMENT_GATEWAY: "",
      ...VALID_BANK_KEYS,
      S3_ENDPOINT: "",
      S3_BUCKET: "",
      S3_ACCESS_KEY_ID: "",
      S3_SECRET_ACCESS_KEY: "",
    });

    expect({ status, stderr }).toEqual({
      status: 1,
      stderr: `${REJECT_PREFIX}${S3_REQUIRED_ENV_VARS.map(s3MissingRule).join("\n")}\n`,
    });
  });

  it("只缺 S3_BUCKET：退出码 1，stderr 只点名它、不含已配变量的值", () => {
    // 其余三个必填项用 CHILD_BASE_ENV 的假值，只把 bucket 显式置空。
    const { status, stderr } = runScheduler({
      NODE_ENV: nodeEnv,
      PAYMENT_GATEWAY: "",
      ...VALID_BANK_KEYS,
      S3_BUCKET: "",
    });

    expect({ status, stderr }).toEqual({
      status: 1,
      stderr: `${REJECT_PREFIX}${s3MissingRule("S3_BUCKET")}\n`,
    });
    expect(stderr).not.toContain(CHILD_S3_FAKE_MARKER);
  });
});

// #1380：调度进程和 Web 共用同一个判定——它本身不读写银行账号，生产没配
// BANK_ACCOUNT_ENCRYPTION_KEYS（或配错）同样起不来。
describe("调度进程启动即校验银行账号加密密钥（#1380）", { timeout: 35_000 }, () => {
  // 开发回退密钥的值带标记性的正文：断言 stderr 不回显它。
  const DEV_KEY_BODY = DEV_BANK_ACCOUNT_ENCRYPTION_KEYS.slice(
    DEV_BANK_ACCOUNT_ENCRYPTION_KEYS.indexOf(":") + 1,
  );
  const BAD_KEYS = [
    { label: "没配（空串）", value: "", rule: KEYS_MISSING_RULE },
    { label: "格式不对", value: "not-a-key", rule: KEYS_FORMAT_RULE },
    {
      label: "等于开发回退密钥",
      value: DEV_BANK_ACCOUNT_ENCRYPTION_KEYS,
      rule: KEYS_DEV_RULE,
    },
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

      expect({ status, stderr }).toEqual({
        status: 1,
        stderr: `${REJECT_PREFIX}${rule}\n`,
      });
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

describe("调度进程启动即校验 Stripe 必填项（#1452）", { timeout: 35_000 }, () => {
  it("生产缺 STRIPE_WEBHOOK_SECRET：退出码 1，stderr 只点名它、不含已配 key 的值", () => {
    const { status, stderr } = runScheduler({
      NODE_ENV: "production",
      PAYMENT_GATEWAY: "",
      BANK_ACCOUNT_ENCRYPTION_KEYS: PRODUCTION_BANK_ACCOUNT_KEYS,
      STRIPE_WEBHOOK_SECRET: "",
    });

    expect({ status, stderr }).toEqual({
      status: 1,
      stderr:
        `${REJECT_PREFIX}- Stripe 配置缺：STRIPE_WEBHOOK_SECRET。开发和生产都必须配 ` +
        "STRIPE_SECRET_KEY、STRIPE_PUBLISHABLE_KEY、STRIPE_WEBHOOK_SECRET" +
        "（只有自动化测试用 PAYMENT_GATEWAY 选支付替身时不查）\n",
    });
    expect(stderr).not.toContain("scheduler-test-fake");
  });
});

// #1360（#1302 的 D3，ADR 0016）：调度进程不查地址，但走的是同一个判定，
// 开发和生产缺 ADDRESSFINDER_KEY / ADDRESSFINDER_SECRET 同样起不来——没有
// 「全不配就关闭补全」的退路。
describe("调度进程启动即校验地址补全凭据（#1360）", { timeout: 35_000 }, () => {
  it.each(ADDRESS_LOOKUP_ENV_VARS)(
    "生产缺 %s：退出码 1，stderr 只点名它、不含已配凭据的值",
    (missing) => {
      // 另一个凭据用 CHILD_BASE_ENV 的假值，只把 missing 显式置空。
      const { status, stderr } = runScheduler({
        NODE_ENV: "production",
        PAYMENT_GATEWAY: "",
        BANK_ACCOUNT_ENCRYPTION_KEYS: PRODUCTION_BANK_ACCOUNT_KEYS,
        [missing]: "",
      });

      expect({ status, stderr }).toEqual({
        status: 1,
        stderr:
          `${REJECT_PREFIX}- 地址补全配置缺：${missing}。开发和生产都必须配 ` +
          "ADDRESSFINDER_KEY、ADDRESSFINDER_SECRET\n",
      });
      expect(stderr).not.toContain(CHILD_ADDRESS_FAKE_VALUE);
    },
  );

  it("非生产两个凭据全不配：退出码 1，stderr 按顺序列出 2 条", () => {
    const { status, stderr } = runScheduler({
      NODE_ENV: "development",
      PAYMENT_GATEWAY: "",
      ADDRESSFINDER_KEY: "",
      ADDRESSFINDER_SECRET: "",
    });

    expect({ status, stderr }).toEqual({
      status: 1,
      stderr:
        `${REJECT_PREFIX}- 地址补全配置缺：ADDRESSFINDER_KEY。开发和生产都必须配 ` +
        "ADDRESSFINDER_KEY、ADDRESSFINDER_SECRET\n" +
        "- 地址补全配置缺：ADDRESSFINDER_SECRET。开发和生产都必须配 " +
        "ADDRESSFINDER_KEY、ADDRESSFINDER_SECRET\n",
    });
  });
});

// #1361（#1302 的 D3，ADR 0016）：调度进程不翻译内容，但走的是同一个判定，
// 开发和生产缺 GOOGLE_TRANSLATE_API_KEY 同样起不来——没有「没配 Key 就显示
// 原文」的退路。报错来自统一判定，不是运行时组装时的兜底。
describe("调度进程启动即校验翻译 Key（#1361）", { timeout: 35_000 }, () => {
  const TRANSLATE_MISSING_RULE =
    "- 翻译配置缺：GOOGLE_TRANSLATE_API_KEY。开发和生产都必须配 GOOGLE_TRANSLATE_API_KEY" +
    "（GOOGLE_TRANSLATE_API_BASE 可选）";

  it.each([
    ["生产", "production"],
    ["非生产", "development"],
  ])(
    "%s + 没配 GOOGLE_TRANSLATE_API_KEY：退出码 1，stderr 点名变量、不含任何已配变量的值",
    (_label, nodeEnv) => {
      const { status, stderr } = runScheduler({
        NODE_ENV: nodeEnv,
        PAYMENT_GATEWAY: "",
        // 生产还必须配银行账号加密密钥（#1380，规则排在翻译前面）。
        BANK_ACCOUNT_ENCRYPTION_KEYS: PRODUCTION_BANK_ACCOUNT_KEYS,
        GOOGLE_TRANSLATE_API_KEY: "",
      });

      expect({ status, stderr }).toEqual({
        status: 1,
        stderr: `${REJECT_PREFIX}${TRANSLATE_MISSING_RULE}\n`,
      });
      // CHILD_BASE_ENV 里已配变量的假值都带 scheduler-test 前缀。
      expect(stderr).not.toContain("scheduler-test");
    },
  );

  it("非生产 + Key 只有空白（按没配算）：退出码 1，stderr 同样只点名变量", () => {
    const { status, stderr } = runScheduler({
      NODE_ENV: "development",
      PAYMENT_GATEWAY: "",
      GOOGLE_TRANSLATE_API_KEY: " \t ",
    });

    expect({ status, stderr }).toEqual({
      status: 1,
      stderr: `${REJECT_PREFIX}${TRANSLATE_MISSING_RULE}\n`,
    });
  });

  it("生产 + 选了支付替身（PAYMENT_GATEWAY=fake）：翻译 Key 照样查，stderr 先列开关再列它", () => {
    const { status, stderr } = runScheduler({
      NODE_ENV: "production",
      PAYMENT_GATEWAY: "fake",
      BANK_ACCOUNT_ENCRYPTION_KEYS: PRODUCTION_BANK_ACCOUNT_KEYS,
      GOOGLE_TRANSLATE_API_KEY: "",
    });

    expect({ status, stderr }).toEqual({
      status: 1,
      stderr: `${REJECT_PREFIX}${SWITCH_RULE}\n${TRANSLATE_MISSING_RULE}\n`,
    });
  });
});
