// 外部服务配置统一启动判定的纯函数测试（#1352，#1302 拆 1/11）：每条规则
// 正反各一例，报错断言完整文案——文案只写变量名和规则，不写变量的值
// （密钥不进日志），所以下面一律拿「完整报错数组」做等值比较：值一旦被
// 回显、或规则被删掉，等值比较都会变红。
import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import {
  PRODUCTION_BANK_ACCOUNT_KEYS,
  testBankAccountKey,
} from "../test/bank-account-keys";
import {
  allMaliciousStrings,
  controlChars,
  emptyAndLong,
  nonAsciiLookalikes,
  protocolAndAt,
  slashBackslash,
} from "../test/malicious-inputs";
import { DEV_SESSION_SECRET } from "../auth/dev-session-secret";
import { DEV_BANK_ACCOUNT_ENCRYPTION_KEYS } from "../worker/bank-account-crypto.server";
import {
  assertExternalServices,
  evaluateExternalServices,
  type ExternalServicesVerdict,
} from "./external-services";

const PAYMENT_FAKE_SWITCH_MESSAGE =
  "生产环境不允许设置 PAYMENT_GATEWAY：它是只给自动化测试（Vitest）用的支付替身开关，" +
  "设了任何非空值都拒绝启动。";
const LIVE_SECRET_MESSAGE =
  "非生产环境不允许 STRIPE_SECRET_KEY 以 sk_live_ 开头：" +
  "开发环境只能用 Stripe 测试 key（sk_test_ 前缀），正式 key 只能用在生产环境。";
const LIVE_PUBLISHABLE_MESSAGE =
  "非生产环境不允许 STRIPE_PUBLISHABLE_KEY 以 pk_live_ 开头：" +
  "开发环境只能用 Stripe 测试 key（pk_test_ 前缀），正式 key 只能用在生产环境。";
// #1451：地址变量的文案（与 app/config/api-base-url.ts 的校验函数逐字对应，
// 判定在那里；这里写死，不从实现 import）。
const STRIPE_API_BASE_MESSAGE =
  "STRIPE_API_BASE 必须是 https:// 地址或本机 http 地址" +
  "（http://127.0.0.1 或 http://localhost），不带路径、查询、片段和用户名";
/** 地址变量的标记值：出现在判定结果里就算泄漏。 */
const API_BASE_MARKER = "api-base-marker-1451.example";
// #1454：短信必填项的文案（与 external-services.ts 逐字对应，判定在那里；
// 这里写死，不从实现 import）。「缺：<变量名>。」这一段 smoke:prod 按它匹配。
const SMS_REQUIRED_VARIABLES = [
  "AWS_SMS_REGION",
  "AWS_SMS_ACCESS_KEY_ID",
  "AWS_SMS_SECRET_ACCESS_KEY",
] as const;
// #1452：Stripe 三个必填项的文案（与 external-services.ts 逐字对应）。
const STRIPE_REQUIRED_VARIABLES = [
  "STRIPE_SECRET_KEY",
  "STRIPE_PUBLISHABLE_KEY",
  "STRIPE_WEBHOOK_SECRET",
] as const;
function stripeMissingMessage(variable: string): string {
  return (
    `Stripe 配置缺：${variable}。开发和生产都必须配 STRIPE_SECRET_KEY、STRIPE_PUBLISHABLE_KEY、` +
    "STRIPE_WEBHOOK_SECRET（只有自动化测试用 PAYMENT_GATEWAY 选支付替身时不查）"
  );
}
const RESTRICTED_LIVE_SECRET_MESSAGE =
  "非生产环境不允许 STRIPE_SECRET_KEY 以 rk_live_ 开头：" +
  "开发环境只能用 Stripe 测试 key（sk_test_ 前缀），正式 key 只能用在生产环境。";
function smsMissingMessage(variable: string): string {
  return `AWS 短信配置缺：${variable}。开发和生产都必须配 3 个必填项（AWS_SMS_ORIGINATION_IDENTITY 可选）`;
}
// #1360：地址补全凭据的文案（与 external-services.ts 逐字对应，判定在那里；
// 这里写死，不从实现 import）。「缺：<变量名>。」这一段 smoke:prod 按它匹配。
const ADDRESS_REQUIRED_VARIABLES = [
  "ADDRESSFINDER_KEY",
  "ADDRESSFINDER_SECRET",
] as const;
function addressMissingMessage(variable: string): string {
  return `地址补全配置缺：${variable}。开发和生产都必须配 ADDRESSFINDER_KEY、ADDRESSFINDER_SECRET`;
}
// #1360：地址补全上游地址的文案（与 app/config/api-base-url.ts 的校验函数
// 逐字对应，判定在那里；这里写死，不从实现 import）。
const ADDRESSFINDER_API_BASE_MESSAGE =
  "ADDRESSFINDER_API_BASE 必须是 https:// 地址或本机 http 地址" +
  "（http://127.0.0.1 或 http://localhost），不带路径、查询、片段和用户名";
/** 地址补全上游地址变量的标记值：出现在判定结果里就算泄漏。 */
const ADDRESS_API_BASE_MARKER = "address-api-base-marker-1360.example";
// #1361：翻译 Key 的文案（与 external-services.ts 逐字对应，判定在那里；
// 这里写死，不从实现 import）。「缺：<变量名>。」这一段 smoke:prod 按它匹配。
function translateMissingMessage(variable: string): string {
  return `翻译配置缺：${variable}。开发和生产都必须配 GOOGLE_TRANSLATE_API_KEY（GOOGLE_TRANSLATE_API_BASE 可选）`;
}
// #1361（#1359 留给本票的）：翻译上游地址的文案（与
// app/config/api-base-url.ts 的校验函数逐字对应，判定在那里；这里写死，
// 不从实现 import）。
const GOOGLE_TRANSLATE_API_BASE_MESSAGE =
  "GOOGLE_TRANSLATE_API_BASE 必须是 https:// 地址或本机 http 地址" +
  "（http://127.0.0.1 或 http://localhost），不带路径、查询、片段和用户名";
/** 翻译上游地址变量的标记值：出现在判定结果里就算泄漏。 */
const GOOGLE_TRANSLATE_API_BASE_MARKER =
  "google-translate-api-base-marker-1361.example";
// #1357：照片存储必填项的文案（与 external-services.ts 逐字对应，判定在那里；
// 这里写死，不从实现 import）。「缺：<变量名>。」这一段 smoke:prod 按它匹配。
const S3_REQUIRED_VARIABLES = [
  "S3_ENDPOINT",
  "S3_BUCKET",
  "S3_ACCESS_KEY_ID",
  "S3_SECRET_ACCESS_KEY",
] as const;
function s3MissingMessage(variable: string): string {
  return `S3 照片存储配置缺：${variable}。开发和生产都必须配 4 个必填项（S3_REGION 可选）`;
}
// #1380：银行账号加密密钥的三条文案（与 crypto 模块逐字对应，判定在那里）。
const KEYS_SPEC =
  "应为逗号分隔的 <版本>:<32 字节 base64>，第一项是当前加密用的密钥，其余项只用于解密";
const KEYS_MISSING_MESSAGE =
  "未设置 BANK_ACCOUNT_ENCRYPTION_KEYS：生产环境必须配置银行账号加密密钥";
const KEYS_DEV_MESSAGE =
  "BANK_ACCOUNT_ENCRYPTION_KEYS 不能使用开发回退密钥：生产环境必须配置独立的银行账号加密密钥";
function keysFormatMessage(reason: string): string {
  return `BANK_ACCOUNT_ENCRYPTION_KEYS 格式不对：${reason}。${KEYS_SPEC}`;
}

const OK = { ok: true } as const;

// 已配变量的标记值：断言报错信息不回显任何变量的值。
const SWITCH_VALUE = "switch-marker-value";
const LIVE_SECRET_VALUE = "sk_live_secret-marker-value";
const LIVE_PUBLISHABLE_VALUE = "pk_live_publishable-marker-value";
// #1454：短信的 3 个必填项开发和生产都要配，所以两种环境的 env 默认都给
// 假值，各用例再按需覆盖（传 undefined 或 "" 即「没配」）。
const SMS_FAKE_ENV: Record<string, string> = {
  AWS_SMS_REGION: "ap-southeast-2",
  AWS_SMS_ACCESS_KEY_ID: "AKIA-sms-marker-key",
  AWS_SMS_SECRET_ACCESS_KEY: "sms-secret-marker-value",
};
// 只有空白按没配处理（短信必填项、地址补全凭据、照片存储必填项共用）：共用
// 用例集里 trim 后为空的那些（空串、空格加 TAB、单独的 LF / CR / VT / FF
// 控制字符），加上用例集里没有的全角空格。
const BLANK_VALUES: readonly { label: string; value: string }[] = [
  ...allMaliciousStrings.filter((c) => c.value.trim() === ""),
  { label: "只有全角空格", value: "\u3000" },
];
// #1357：照片存储的 4 个必填项开发和生产都要配（本地磁盘的退路已删），
// 两种环境的 env 同样默认给假值，值里都带 marker——断言报错不回显。
const S3_FAKE_ENV: Record<string, string> = {
  S3_ENDPOINT: "https://s3-marker-endpoint.example",
  S3_BUCKET: "s3-marker-bucket",
  S3_ACCESS_KEY_ID: "s3-marker-access-key-id",
  S3_SECRET_ACCESS_KEY: "s3-marker-secret-access-key",
};

// #1452：Stripe 三个必填项开发和生产都要配，两种环境的 env 默认给测试假值。
const STRIPE_FAKE_ENV: Record<string, string> = {
  STRIPE_SECRET_KEY: "sk_test_stripe-marker-secret",
  STRIPE_PUBLISHABLE_KEY: "pk_test_stripe-marker-publishable",
  STRIPE_WEBHOOK_SECRET: "whsec_stripe-marker-webhook",
};
// #1360：地址补全的 2 个凭据开发和生产都要配，两种环境的 env 默认给假值。
const ADDRESS_FAKE_ENV: Record<string, string> = {
  ADDRESSFINDER_KEY: "addressfinder-marker-key",
  ADDRESSFINDER_SECRET: "addressfinder-marker-secret",
};
// #1361：翻译的 Key 开发和生产都要配，两种环境的 env 默认给假值。
const TRANSLATE_FAKE_ENV: Record<string, string> = {
  GOOGLE_TRANSLATE_API_KEY: "google-translate-marker-key",
};

/** 3 个短信必填项都「没配」（键在、值是 undefined）：叠在 base env 上把它们抹掉。 */
function withoutSms(): Record<string, string | undefined> {
  return Object.fromEntries(
    SMS_REQUIRED_VARIABLES.map((name) => [name, undefined]),
  );
}

/** 2 个地址补全凭据都「没配」（键在、值是 undefined）：叠在 base env 上把它们抹掉。 */
function withoutAddress(): Record<string, string | undefined> {
  return Object.fromEntries(
    ADDRESS_REQUIRED_VARIABLES.map((name) => [name, undefined]),
  );
}

/**
 * allMaliciousStrings 的五个类别（#1360）：地址变量按类别各跑一条，哪一类
 * 的校验失效了一眼看得出（非字符串那一类不适用：env 的值类型只有
 * string | undefined）。
 */
const MALICIOUS_STRING_CATEGORIES = [
  ["控制字符", controlChars],
  ["斜杠与反斜杠", slashBackslash],
  ["协议与 @", protocolAndAt],
  ["非 ASCII 近形字符", nonAsciiLookalikes],
  ["空串与超长串", emptyAndLong],
] as const;

/**
 * 地址变量的规则（Rule）整组用例：STRIPE_API_BASE（#1451）和
 * ADDRESSFINDER_API_BASE（#1360）共用同一份——两条规则是同一个工厂出的，
 * 校验都来自 parseApiBaseUrl，对同一批输入的结论必须一样。
 */
function describeApiBaseUrlRule(input: {
  variable: string;
  message: string;
  /** 不合规的值里嵌的标记：出现在判定结果里就算泄漏。 */
  marker: string;
  /** 合法值用的正式主机名。 */
  host: string;
}): void {
  const { variable, message, marker, host } = input;
  const REJECTED = { ok: false, errors: [message] };
  const BOTH_REJECTED = [REJECTED, REJECTED];
  const BOTH_OK = [OK, OK];

  /** 同一个值在 [非生产, 生产] 各判一次。 */
  function evaluateInBoth(value: string | undefined) {
    return [
      evaluate(false, developmentEnv({ [variable]: value })),
      evaluate(true, productionEnv({ [variable]: value })),
    ];
  }

  it.each([
    ["非本机的 http 地址", `http://${marker}`],
    [
      "本机地址但主机多了一段（不是回环地址）",
      `http://127.0.0.1.${marker}`,
    ],
    ["带路径", `https://${marker}/v1`],
    ["带查询", `https://${marker}?x=1`],
    ["带片段", `https://${marker}#frag`],
    ["带 userinfo", `https://user@${marker}`],
    ["空的 userinfo", `https://@${marker}`],
    ["其他协议", "ftp://api.example.com"],
    ["协议相对", `//${marker}`],
    ["只有一个斜杠", `https:/${marker}`],
    ["大写协议", `HTTPS://${marker}`],
    // 下面三类是 URL 解析器自己会「修好」的形态：不先整串拒绝，
    // 解析出来就是一个合法地址。
    ["夹着控制字符（TAB）", "https://api\t.example.com"],
    ["夹着控制字符（NUL）", "https://api.example.com\u0000"],
    ["非 ASCII 近形字符（全角斜杠）", "https://api.example.com／"],
    ["非 ASCII 近形字符（除号斜杠）", "https://api.example.com∕"],
    ["反斜杠", "https:\\\\api.example.com"],
    ["超长串", "a".repeat(10_000)],
  ])(
    "不合规的值（%s）：非生产、生产都拒绝，报错只点名变量、不回显值",
    (_label, value) => {
      const verdicts = evaluateInBoth(value);

      expect(verdicts).toEqual(BOTH_REJECTED);
      expect(JSON.stringify(verdicts)).not.toContain(marker);
    },
  );

  // 没配、空串放行；只有空白也放行，是因为 configured() 先把它当成没配
  // （运行时读地址变量同样先去首尾空白）。parseApiBaseUrl 自身对
  // 只有空白的串是抛错的，那条路径在 app/config/api-base-url.test.ts 里
  // 单独断言。
  it.each([
    ["没配", undefined],
    ["空串", ""],
    ["只有空格", "   "],
    ["只有 TAB / 换行", "\t\n"],
    ["只有全角空格", "\u3000"],
  ])("%s：按没配算，非生产、生产都放行", (_label, value) => {
    expect(evaluateInBoth(value)).toEqual(BOTH_OK);
  });

  it.each([
    ["https", `https://${host}`],
    ["https 带端口", `https://${host}:8443`],
    ["本机 127.0.0.1", "http://127.0.0.1:4010"],
    ["本机 localhost", "http://localhost:4010"],
    ["首尾带空格 / 换行（先去掉再用）", ` https://${host} \n`],
    ["首尾带 TAB（先去掉再用）", `\thttps://${host}\t`],
  ])("合法值（%s）：非生产、生产都放行", (_label, value) => {
    expect(evaluateInBoth(value)).toEqual(BOTH_OK);
  });

  // 共用恶意输入用例集，每个类别一条：除空串和只有空白（按没配算）外
  // 一律拒绝，报错数组与固定文案完全相等——值一旦被回显就变红。
  it.each(
    MALICIOUS_STRING_CATEGORIES.flatMap(([category, cases]) =>
      cases.map((c) => [category, c.label, c.value] as const),
    ),
  )(
    `${variable}=%s（%s）：非生产、生产都拒绝，报错只有固定文案`,
    (category, _label, value) => {
      const expected = value.trim() === "" ? BOTH_OK : BOTH_REJECTED;

      expect(evaluateInBoth(value), `类别：${category}`).toEqual(expected);
    },
  );

  it("同一条报错在 assertExternalServices 抛出的错误里逐字不变、不带值", () => {
    let caught: unknown;
    try {
      assertExternalServices({
        production: true,
        env: productionEnv({ [variable]: `http://${marker}` }),
      });
    } catch (error) {
      caught = error;
    }

    if (!(caught instanceof Error)) {
      throw new Error("期望 assertExternalServices 抛出 Error");
    }

    expect(caught.message).toBe(
      `外部服务配置校验不通过，拒绝启动：\n- ${message}`,
    );
    expect(caught.message).not.toContain(marker);
  });
}

/** 照片存储的 4 个必填项都「没配」（键在、值是 undefined）。 */
function withoutS3(): Record<string, string | undefined> {
  return Object.fromEntries(
    S3_REQUIRED_VARIABLES.map((name) => [name, undefined]),
  );
}

function evaluate(
  production: boolean,
  env: Record<string, string | undefined>,
) {
  return evaluateExternalServices({ production, env });
}

/**
 * 非生产环境的 env：短信的 3 个必填项（#1454）、Stripe 的 3 个必填项
 *（#1452）、地址补全的 2 个凭据（#1360）、照片存储的 4 个必填项（#1357）
 * 和翻译的 Key（#1361）默认给假值；其余变量由各用例覆盖（传 undefined
 * 即「没配」）。
 */
function developmentEnv(
  env: Record<string, string | undefined> = {},
): Record<string, string | undefined> {
  return {
    ...SMS_FAKE_ENV,
    ...STRIPE_FAKE_ENV,
    ...ADDRESS_FAKE_ENV,
    ...S3_FAKE_ENV,
    ...TRANSLATE_FAKE_ENV,
    ...env,
  };
}

/**
 * 生产环境的 env：短信的 3 个必填项（#1454）、地址补全的 2 个凭据
 *（#1360）、照片存储的 4 个必填项（#1357）、翻译的 Key（#1361）和银行
 * 账号加密密钥（#1380，生产必填）默认给合法的假值；其余变量由各用例
 * 覆盖（传 undefined 即「没配」）。
 */
function productionEnv(
  env: Record<string, string | undefined> = {},
): Record<string, string | undefined> {
  return {
    ...developmentEnv(),
    BANK_ACCOUNT_ENCRYPTION_KEYS: PRODUCTION_BANK_ACCOUNT_KEYS,
    ...env,
  };
}

/** 同一组 env 在 [非生产, 生产] 各判一次：两种环境同一条规则的用例共用。 */
function evaluateInBoth(env: Record<string, string | undefined>) {
  return [
    evaluate(false, developmentEnv(env)),
    evaluate(true, productionEnv(env)),
  ];
}
describe("Q1：生产环境拒绝支付替身开关 PAYMENT_GATEWAY", () => {
  it.each(["fake", "anything", "开关值前后带空白 fake "])(
    "生产 + PAYMENT_GATEWAY=%j：拒绝，报错只点名变量、不回显开关的值",
    (value) => {
      expect(evaluate(true, productionEnv({ PAYMENT_GATEWAY: value }))).toEqual(
        {
          ok: false,
          errors: [PAYMENT_FAKE_SWITCH_MESSAGE],
        },
      );
    },
  );

  it.each([
    ["没配", undefined],
    ["空串", ""],
    ["只有空格", "   "],
    ["只有 TAB / 换行", "\t\n"],
  ])("生产 + PAYMENT_GATEWAY %s：按没配算，放行", (_label, value) => {
    expect(evaluate(true, productionEnv({ PAYMENT_GATEWAY: value }))).toEqual(
      OK,
    );
  });

  it("开关的值不回显：报错里连 fake 这个词都没有", () => {
    const verdict = evaluate(
      true,
      productionEnv({ PAYMENT_GATEWAY: SWITCH_VALUE }),
    );

    expect(verdict).toEqual({
      ok: false,
      errors: [PAYMENT_FAKE_SWITCH_MESSAGE],
    });
    expect(JSON.stringify(verdict)).not.toContain(SWITCH_VALUE);
  });

  it("非生产 + PAYMENT_GATEWAY=fake：放行（开关只给 Vitest，D1）", () => {
    expect(
      evaluate(false, developmentEnv({ PAYMENT_GATEWAY: "fake" })),
    ).toEqual(OK);
  });
});

describe("D2：非生产环境拒绝 Stripe 正式 key", () => {
  it("非生产 + STRIPE_SECRET_KEY 以 sk_live_ 开头：拒绝，点名变量、不回显 key", () => {
    const verdict = evaluate(
      false,
      developmentEnv({ STRIPE_SECRET_KEY: LIVE_SECRET_VALUE }),
    );

    expect(verdict).toEqual({ ok: false, errors: [LIVE_SECRET_MESSAGE] });
    expect(JSON.stringify(verdict)).not.toContain("secret-marker-value");
  });

  it("非生产 + STRIPE_PUBLISHABLE_KEY 以 pk_live_ 开头：拒绝，点名变量、不回显 key", () => {
    const verdict = evaluate(
      false,
      developmentEnv({ STRIPE_PUBLISHABLE_KEY: LIVE_PUBLISHABLE_VALUE }),
    );

    expect(verdict).toEqual({ ok: false, errors: [LIVE_PUBLISHABLE_MESSAGE] });
    expect(JSON.stringify(verdict)).not.toContain("publishable-marker-value");
  });

  it("非生产 + 两个都是正式 key：两条报错都列出，顺序固定（先 secret 后 publishable）", () => {
    expect(
      evaluate(
        false,
        developmentEnv({
          STRIPE_SECRET_KEY: LIVE_SECRET_VALUE,
          STRIPE_PUBLISHABLE_KEY: LIVE_PUBLISHABLE_VALUE,
        }),
      ),
    ).toEqual({
      ok: false,
      errors: [LIVE_SECRET_MESSAGE, LIVE_PUBLISHABLE_MESSAGE],
    });
  });

  it.each([
    ["只有前缀 sk_live_", "sk_live_"],
    ["前缀前带空白", " sk_live_x"],
  ])("非生产 + STRIPE_SECRET_KEY 是「%s」：同样拒绝", (_label, value) => {
    expect(
      evaluate(false, developmentEnv({ STRIPE_SECRET_KEY: value })),
    ).toEqual({
      ok: false,
      errors: [LIVE_SECRET_MESSAGE],
    });
  });

  it("非生产 + STRIPE_SECRET_KEY 以 rk_live_（受限正式 key）开头：拒绝，点名变量、不回显 key（#1452）", () => {
    const verdict = evaluate(
      false,
      developmentEnv({ STRIPE_SECRET_KEY: "rk_live_secret-marker-value" }),
    );

    expect(verdict).toEqual({
      ok: false,
      errors: [RESTRICTED_LIVE_SECRET_MESSAGE],
    });
    expect(JSON.stringify(verdict)).not.toContain("secret-marker-value");
  });

  it("生产 + rk_live_：放行（受限正式 key 就该用在生产）", () => {
    expect(
      evaluate(
        true,
        productionEnv({ STRIPE_SECRET_KEY: "rk_live_secret-marker-value" }),
      ),
    ).toEqual(OK);
  });

  it.each([
    ["测试 key", "sk_test_marker"],
    ["受限测试 key", "rk_test_marker"],
  ])("非生产 + STRIPE_SECRET_KEY %s：放行", (_label, value) => {
    expect(
      evaluate(false, developmentEnv({ STRIPE_SECRET_KEY: value })),
    ).toEqual(OK);
  });

  it("非生产 + STRIPE_PUBLISHABLE_KEY 测试 key：放行", () => {
    expect(
      evaluate(
        false,
        developmentEnv({ STRIPE_PUBLISHABLE_KEY: "pk_test_marker" }),
      ),
    ).toEqual(OK);
  });

  it("生产 + sk_live_ / pk_live_：放行（正式 key 就该用在生产，D2 只管非生产）", () => {
    expect(
      evaluate(
        true,
        productionEnv({
          STRIPE_SECRET_KEY: LIVE_SECRET_VALUE,
          STRIPE_PUBLISHABLE_KEY: LIVE_PUBLISHABLE_VALUE,
        }),
      ),
    ).toEqual(OK);
  });
});

// #1452（#1302 的 D3、E4）：dev 和生产走同一个 Stripe 适配器，三个 STRIPE
// 变量缺任何一个都拒绝启动。PAYMENT_GATEWAY=fake 时不查（只有 Vitest 会这样；
// 生产设这个开关由 Q1 拒绝）。
describe("Stripe：开发和生产都要求 3 个必填项（#1452）", () => {
  function evaluateInBoth(env: Record<string, string | undefined>) {
    return [
      evaluate(false, developmentEnv(env)),
      evaluate(true, productionEnv(env)),
    ];
  }

  it.each(STRIPE_REQUIRED_VARIABLES)(
    "开发和生产各缺 %s：都拒绝，只报缺它，逐字比较",
    (missing) => {
      const rejected = { ok: false, errors: [stripeMissingMessage(missing)] };
      const verdict = evaluateInBoth({ [missing]: undefined });

      expect(verdict).toEqual([rejected, rejected]);
      expect(JSON.stringify(verdict)).not.toContain("stripe-marker");
    },
  );

  it.each([
    ["空串", ""],
    ["只有空白", " \t\n"],
  ])(
    "开发和生产 + 三个都是%s：按没配处理，三条都报、顺序固定",
    (_label, value) => {
      const rejected = {
        ok: false,
        errors: STRIPE_REQUIRED_VARIABLES.map(stripeMissingMessage),
      };
      const blank = Object.fromEntries(
        STRIPE_REQUIRED_VARIABLES.map((name) => [name, value]),
      );

      expect(evaluateInBoth(blank)).toEqual([rejected, rejected]);
    },
  );

  it("非生产 + PAYMENT_GATEWAY=fake、三个都没配：放行（Vitest 选支付替身时不查）", () => {
    const none = Object.fromEntries(
      STRIPE_REQUIRED_VARIABLES.map((name) => [name, undefined]),
    );

    expect(
      evaluate(false, developmentEnv({ ...none, PAYMENT_GATEWAY: "fake" })),
    ).toEqual(OK);
  });

  it("生产 + PAYMENT_GATEWAY=fake、三个都没配：只报开关本身（Q1），不报缺 key", () => {
    const none = Object.fromEntries(
      STRIPE_REQUIRED_VARIABLES.map((name) => [name, undefined]),
    );

    expect(
      evaluate(true, productionEnv({ ...none, PAYMENT_GATEWAY: "fake" })),
    ).toEqual({
      ok: false,
      errors: [PAYMENT_FAKE_SWITCH_MESSAGE],
    });
  });

  it.each([
    ["只有空白", "  "],
    ["不是 fake 的值", "stripe"],
  ])(
    "非生产 + PAYMENT_GATEWAY %s、三个都没配：没选替身，三条都报（与运行时选网关同一判定）",
    (_label, value) => {
      const none = Object.fromEntries(
        STRIPE_REQUIRED_VARIABLES.map((name) => [name, undefined]),
      );

      expect(
        evaluate(false, developmentEnv({ ...none, PAYMENT_GATEWAY: value })),
      ).toEqual({
        ok: false,
        errors: STRIPE_REQUIRED_VARIABLES.map(stripeMissingMessage),
      });
    },
  );
});

// #1454（#1302 的 D3）：短信的 3 个必填项开发和生产是同一条规则，缺任何
// 一个都拒绝启动，没有只给开发的退路。AWS_SMS_ORIGINATION_IDENTITY 可选
//（AWS 对新西兰只支持短代码，沙箱阶段没有专用的 origination identity），不在
// 必填之列。两种环境的判定结果一起做等值比较——规则只加给一种环境时，
// [非生产, 生产] 里对应的位置变绿、比较变红。
describe("AWS 短信：开发和生产都要求 3 个必填项，origination 可选（#1454）", () => {
  it.each(SMS_REQUIRED_VARIABLES)(
    "开发和生产各缺 %s：都拒绝，只报缺它，逐字比较",
    (missing) => {
      const rejected = { ok: false, errors: [smsMissingMessage(missing)] };
      const verdict = evaluateInBoth({ [missing]: undefined });

      expect(verdict).toEqual([rejected, rejected]);
      // 已配的另外两个变量只点名、不回显值。
      expect(JSON.stringify(verdict)).not.toContain("sms-marker-key");
      expect(JSON.stringify(verdict)).not.toContain("sms-secret-marker-value");
    },
  );

  it("全不配：两种环境都报 3 条，顺序固定（region、access key id、secret access key）", () => {
    const rejected = {
      ok: false,
      errors: SMS_REQUIRED_VARIABLES.map(smsMissingMessage),
    };

    expect(evaluateInBoth(withoutSms())).toEqual([rejected, rejected]);
  });

  it.each(
    SMS_REQUIRED_VARIABLES.flatMap((name) =>
      BLANK_VALUES.map((c) => [name, c.label, c.value] as const),
    ),
  )("开发和生产 + %s 是「%s」：按没配处理，只报缺它", (name, _label, value) => {
    const rejected = { ok: false, errors: [smsMissingMessage(name)] };

    expect(evaluateInBoth({ [name]: value })).toEqual([rejected, rejected]);
  });

  it.each([
    ["没配", undefined],
    ["空串", ""],
    ["只有空白", " \t "],
    ["配了", "pool-076d"],
  ])(
    "3 个必填项都在、AWS_SMS_ORIGINATION_IDENTITY %s：两种环境都放行",
    (_label, origination) => {
      expect(
        evaluateInBoth({ AWS_SMS_ORIGINATION_IDENTITY: origination }),
      ).toEqual([OK, OK]);
    },
  );
});

// #2470：SMS_ALLOWLIST（短信白名单）只给开发和验收用，生产配了任何非空
// 值都拒绝启动（同 Q1 的 PAYMENT_GATEWAY，方向相反的规则：设了就违规）。
// 非生产配置是它的本意，放行；空串、只有空白按「没配」算（configured()），
// 生产也放行。
describe("生产环境拒绝设置短信白名单 SMS_ALLOWLIST（#2470）", () => {
  const SMS_ALLOWLIST_MESSAGE =
    "生产环境不允许设置 SMS_ALLOWLIST：短信白名单是开发和验收用的开关" +
    "（名单外号码不发短信），设了任何非空值都拒绝启动。";

  it.each([
    ["一个号码", "+64210000001"],
    ["多个号码", "+64210000001,0210000002"],
    ["非法值", "not-a-phone"],
    ["前后带空白", " +64210000001 "],
  ])("生产 + SMS_ALLOWLIST（%s）：拒绝，报错只点名变量、不回显值", (_label, value) => {
    const verdict = evaluate(true, productionEnv({ SMS_ALLOWLIST: value }));

    expect(verdict).toEqual({ ok: false, errors: [SMS_ALLOWLIST_MESSAGE] });
    expect(JSON.stringify(verdict)).not.toContain(value);
  });

  it("非生产 + SMS_ALLOWLIST 配了：放行（白名单本来就在开发和验收用）", () => {
    expect(
      evaluate(false, developmentEnv({ SMS_ALLOWLIST: "+64210000001" })),
    ).toEqual(OK);
  });

  it.each([
    ["没配", undefined],
    ["空串", ""],
    ["只有空白", " \t "],
  ])("生产 + SMS_ALLOWLIST %s：放行（按没配算）", (_label, value) => {
    expect(evaluate(true, productionEnv({ SMS_ALLOWLIST: value }))).toEqual(OK);
  });
});

// #1360（#1302 的 D3，ADR 0016）：地址补全的 2 个凭据开发和生产是同一条
// 规则，缺任何一个都拒绝启动——没有「全不配就关闭补全」的退路，发布页
// 的补全恒开启。不设 skipWhen：PAYMENT_GATEWAY=fake 只和支付有关。
describe("地址补全：开发和生产都要求 ADDRESSFINDER_KEY、ADDRESSFINDER_SECRET（#1360）", () => {
  /** 同一组 env 在 [非生产, 生产] 各判一次。 */
  function evaluateInBoth(env: Record<string, string | undefined>) {
    return [
      evaluate(false, developmentEnv(env)),
      evaluate(true, productionEnv(env)),
    ];
  }

  it.each(ADDRESS_REQUIRED_VARIABLES)(
    "开发和生产各缺 %s：都拒绝，只报缺它，逐字比较",
    (missing) => {
      const rejected = { ok: false, errors: [addressMissingMessage(missing)] };
      const verdict = evaluateInBoth({ [missing]: undefined });

      expect(verdict).toEqual([rejected, rejected]);
      // 已配的另一个变量只点名、不回显值。
      expect(JSON.stringify(verdict)).not.toContain("addressfinder-marker-key");
      expect(JSON.stringify(verdict)).not.toContain(
        "addressfinder-marker-secret",
      );
    },
  );

  it("全不配：两种环境都报 2 条，顺序固定（key、secret）", () => {
    const rejected = {
      ok: false,
      errors: ADDRESS_REQUIRED_VARIABLES.map(addressMissingMessage),
    };

    expect(evaluateInBoth(withoutAddress())).toEqual([rejected, rejected]);
  });

  it.each(
    ADDRESS_REQUIRED_VARIABLES.flatMap((name) =>
      BLANK_VALUES.map((c) => [name, c.label, c.value] as const),
    ),
  )("开发和生产 + %s 是「%s」：按没配处理，只报缺它", (name, _label, value) => {
    const rejected = { ok: false, errors: [addressMissingMessage(name)] };

    expect(evaluateInBoth({ [name]: value })).toEqual([rejected, rejected]);
  });

  it("非生产 + PAYMENT_GATEWAY=fake、两个凭据都没配：照样报 2 条（支付替身和地址补全无关，不跳过）", () => {
    const rejected = {
      ok: false,
      errors: ADDRESS_REQUIRED_VARIABLES.map(addressMissingMessage),
    };

    expect(
      evaluate(false, developmentEnv({ ...withoutAddress(), PAYMENT_GATEWAY: "fake" })),
    ).toEqual(rejected);
  });

  // ADDRESSFINDER_API_BASE 可选，不参与必填判定：它的规则单独一组（见下）。
  it.each([
    ["没配", undefined],
    ["空串", ""],
    ["配了", "https://api.addressfinder.io"],
  ])(
    "2 个凭据都在、ADDRESSFINDER_API_BASE %s：两种环境都放行",
    (_label, apiBase) => {
      expect(evaluateInBoth({ ADDRESSFINDER_API_BASE: apiBase })).toEqual([OK, OK]);
    },
  );
});

// #1357（#1302 的 D3、E1）：照片存储只走 S3 兼容存储，4 个必填项开发和
// 生产是同一条规则，缺任何一个都拒绝启动——本地磁盘的退路删掉了（Web
// 服务多实例，照片不能落在某一台的本机盘）。S3_REGION 可选，不在必填之列。
// 两种环境的判定结果一起做等值比较——规则只加给一种环境时，[非生产, 生产]
// 里对应的位置变绿、比较变红。
describe("S3 照片存储：开发和生产都要求 4 个必填项，S3_REGION 可选（#1357）", () => {
  it.each(S3_REQUIRED_VARIABLES)(
    "开发和生产各缺 %s：都拒绝，只报缺它，逐字比较",
    (missing) => {
      const rejected = { ok: false, errors: [s3MissingMessage(missing)] };
      const verdict = evaluateInBoth({ [missing]: undefined });

      expect(verdict).toEqual([rejected, rejected]);
      // 已配的另外 3 个变量只点名、不回显值（endpoint、bucket、密钥都不算）。
      expect(JSON.stringify(verdict)).not.toContain("s3-marker");
    },
  );

  it("全不配：两种环境都报 4 条，顺序固定（endpoint、bucket、access key id、secret access key）", () => {
    const rejected = {
      ok: false,
      errors: S3_REQUIRED_VARIABLES.map(s3MissingMessage),
    };

    expect(evaluateInBoth(withoutS3())).toEqual([rejected, rejected]);
  });

  it.each(
    S3_REQUIRED_VARIABLES.flatMap((name) =>
      BLANK_VALUES.map((c) => [name, c.label, c.value] as const),
    ),
  )("开发和生产 + %s 是「%s」：按没配处理，只报缺它", (name, _label, value) => {
    const rejected = { ok: false, errors: [s3MissingMessage(name)] };

    expect(evaluateInBoth({ [name]: value })).toEqual([rejected, rejected]);
  });

  it.each([
    ["没配", undefined],
    ["空串", ""],
    ["只有空白", " \t "],
    ["配了", "ap-southeast-2"],
  ])(
    "4 个必填项都在、S3_REGION %s：两种环境都放行",
    (_label, region) => {
      expect(evaluateInBoth({ S3_REGION: region })).toEqual([OK, OK]);
    },
  );
});

// #1361（#1302 的 D3，ADR 0016）：翻译的 Key 开发和生产是同一条规则，缺了
// 就拒绝启动——没有「没配 Key 就显示原文」的退路。不设 skipWhen：
// PAYMENT_GATEWAY=fake 只和支付有关。
describe("翻译：开发和生产都要求 GOOGLE_TRANSLATE_API_KEY（#1361）", () => {
  const VARIABLE = "GOOGLE_TRANSLATE_API_KEY";

  it("开发和生产都缺 GOOGLE_TRANSLATE_API_KEY：都拒绝，只报缺它，逐字比较", () => {
    const rejected = { ok: false, errors: [translateMissingMessage(VARIABLE)] };
    const verdict = evaluateInBoth({ [VARIABLE]: undefined });

    expect(verdict).toEqual([rejected, rejected]);
    // 报错点名变量、不回显值（Key 是凭据）。
    expect(JSON.stringify(verdict)).not.toContain("google-translate-marker");
  });

  it.each(BLANK_VALUES.map((c) => [c.label, c.value] as const))(
    "开发和生产 + GOOGLE_TRANSLATE_API_KEY 是「%s」：按没配处理，只报缺它",
    (_label, value) => {
      const rejected = { ok: false, errors: [translateMissingMessage(VARIABLE)] };

      expect(evaluateInBoth({ [VARIABLE]: value })).toEqual([rejected, rejected]);
    },
  );

  it("非生产 + PAYMENT_GATEWAY=fake、Key 没配：照样报（支付替身和翻译无关，不跳过）", () => {
    const rejected = { ok: false, errors: [translateMissingMessage(VARIABLE)] };

    expect(
      evaluate(
        false,
        developmentEnv({ [VARIABLE]: undefined, PAYMENT_GATEWAY: "fake" }),
      ),
    ).toEqual(rejected);
  });

  // GOOGLE_TRANSLATE_API_BASE 可选，不参与必填判定：它的规则单独一组（见下）。
  it.each([
    ["没配", undefined],
    ["空串", ""],
    ["配了", "https://translate.example"],
  ])(
    "Key 在、GOOGLE_TRANSLATE_API_BASE %s：两种环境都放行",
    (_label, apiBase) => {
      expect(evaluateInBoth({ GOOGLE_TRANSLATE_API_BASE: apiBase })).toEqual([OK, OK]);
    },
  );

  // Key 的格式只有上游知道（无效 Key 是上游 403、运行时记错误日志），这里
  // 只查「配没配」：前后带空白、任意字符串都算配了，判定放行。
  it.each([
    ["前后带空白", "  fake-key\t"],
    ["不像 Key 的串", "not-a-key"],
  ])("Key %s：算配了，两种环境都放行", (_label, value) => {
    expect(evaluateInBoth({ [VARIABLE]: value })).toEqual([OK, OK]);
  });
});

// #1380：银行账号加密密钥在生产必填。解析规则复用 crypto 模块（#1376），
// 这里断言的是「统一判定确实做了这一项」和完整文案——把 external-services.ts
// 里那一段删掉，除放行用例外全变红。
describe("生产环境校验银行账号加密密钥 BANK_ACCOUNT_ENCRYPTION_KEYS（#1380）", () => {
  const ROTATED_KEY = testBankAccountKey(2, 0x22);
  /** 密钥列表一项里 base64 的那段（去掉「版本:」）。 */
  const keyBody = (keys: string): string => keys.slice(keys.indexOf(":") + 1);
  /** 出现在报错里就算泄漏的密钥正文：生产用的、轮换后的、开发回退的。 */
  const KEY_BODIES = [
    PRODUCTION_BANK_ACCOUNT_KEYS,
    ROTATED_KEY,
    DEV_BANK_ACCOUNT_ENCRYPTION_KEYS,
  ].map(keyBody);

  /** 判定结果（整份序列化）里不能出现任何一把密钥的正文。 */
  function expectNoKeyLeak(verdict: ExternalServicesVerdict): void {
    const dumped = JSON.stringify(verdict);
    for (const body of KEY_BODIES) {
      expect(dumped, "判定结果里出现了密钥正文").not.toContain(body);
    }
  }

  it.each([
    ["未配置（undefined）", undefined],
    ["空串", ""],
  ])(
    "生产 + BANK_ACCOUNT_ENCRYPTION_KEYS %s：拒绝，点名变量、写出原因",
    (_label, value) => {
      const verdict = evaluate(
        true,
        productionEnv({ BANK_ACCOUNT_ENCRYPTION_KEYS: value }),
      );

      expect(verdict).toEqual({ ok: false, errors: [KEYS_MISSING_MESSAGE] });
      expectNoKeyLeak(verdict);
    },
  );

  it.each([
    [
      "首尾带空格",
      ` ${PRODUCTION_BANK_ACCOUNT_KEYS} `,
      "含空白、控制字符或 base64 之外的字符",
    ],
    ["只有空格", "   ", "含空白、控制字符或 base64 之外的字符"],
    [
      "末尾带换行",
      `${PRODUCTION_BANK_ACCOUNT_KEYS}\n`,
      "含空白、控制字符或 base64 之外的字符",
    ],
    [
      "末尾多一个逗号",
      `${PRODUCTION_BANK_ACCOUNT_KEYS},`,
      "多了逗号（前后多余或连续出现，切出了空项）",
    ],
    [
      "两项之间是分号",
      `${PRODUCTION_BANK_ACCOUNT_KEYS};${ROTATED_KEY}`,
      "第 1 项不是 <版本>:<密钥>",
    ],
    ["只有版本号", "1", "第 1 项不是 <版本>:<密钥>"],
    [
      "版本带前导零",
      `01:${keyBody(PRODUCTION_BANK_ACCOUNT_KEYS)}`,
      "第 1 项的版本不是正整数",
    ],
    [
      "版本是 0",
      `0:${keyBody(PRODUCTION_BANK_ACCOUNT_KEYS)}`,
      "第 1 项的版本不是正整数",
    ],
    ["密钥里有 base64 之外的字符", "1:***", "第 1 项的密钥不是合法的 base64"],
    ["密钥长度不是 4 的倍数", "1:AAAAA", "第 1 项的密钥不是合法的 base64"],
    [
      "密钥解码后只有 16 字节",
      `1:${Buffer.alloc(16, 0x11).toString("base64")}`,
      "第 1 项的密钥解码后不是 32 字节",
    ],
    [
      "版本重复",
      `${PRODUCTION_BANK_ACCOUNT_KEYS},${PRODUCTION_BANK_ACCOUNT_KEYS}`,
      "版本 1 重复",
    ],
    [
      "第一项合格、第二项不合格",
      `${PRODUCTION_BANK_ACCOUNT_KEYS},2`,
      "第 2 项不是 <版本>:<密钥>",
    ],
  ])(
    "生产 + BANK_ACCOUNT_ENCRYPTION_KEYS %s：拒绝，报错写第几项、哪里不对",
    (_label, value, reason) => {
      const verdict = evaluate(
        true,
        productionEnv({ BANK_ACCOUNT_ENCRYPTION_KEYS: value }),
      );

      expect(verdict).toEqual({
        ok: false,
        errors: [keysFormatMessage(reason)],
      });
      expectNoKeyLeak(verdict);
    },
  );

  // 开发回退密钥的版本号是 1：和版本 1 的测试密钥排在同一份列表里会先报
  // 「版本 1 重复」，所以前面放的是版本 2、3 的密钥。
  it.each([
    ["第一项", DEV_BANK_ACCOUNT_ENCRYPTION_KEYS],
    [
      "第二项（只用于解密）",
      `${ROTATED_KEY},${DEV_BANK_ACCOUNT_ENCRYPTION_KEYS}`,
    ],
    [
      "第三项",
      `${ROTATED_KEY},${testBankAccountKey(3, 0x33)},${DEV_BANK_ACCOUNT_ENCRYPTION_KEYS}`,
    ],
  ])(
    "生产 + BANK_ACCOUNT_ENCRYPTION_KEYS 的%s是开发回退密钥（仓库里公开）：拒绝",
    (_label, value) => {
      const verdict = evaluate(
        true,
        productionEnv({ BANK_ACCOUNT_ENCRYPTION_KEYS: value }),
      );

      expect(verdict).toEqual({ ok: false, errors: [KEYS_DEV_MESSAGE] });
      expectNoKeyLeak(verdict);
    },
  );

  it.each([
    ["一把密钥", PRODUCTION_BANK_ACCOUNT_KEYS],
    [
      "轮换中：新密钥在前、旧密钥在后",
      `${ROTATED_KEY},${PRODUCTION_BANK_ACCOUNT_KEYS}`,
    ],
  ])(
    "生产 + BANK_ACCOUNT_ENCRYPTION_KEYS 是合法的%s：放行",
    (_label, value) => {
      expect(
        evaluate(true, productionEnv({ BANK_ACCOUNT_ENCRYPTION_KEYS: value })),
      ).toEqual(OK);
    },
  );

  it.each([
    ["未配置", undefined],
    ["空串", ""],
    ["开发回退密钥", DEV_BANK_ACCOUNT_ENCRYPTION_KEYS],
  ])(
    "非生产 + BANK_ACCOUNT_ENCRYPTION_KEYS %s：放行（运行时回退到开发回退密钥，#1376）",
    (_label, value) => {
      expect(
        evaluate(
          false,
          developmentEnv({ BANK_ACCOUNT_ENCRYPTION_KEYS: value }),
        ),
      ).toEqual(OK);
    },
  );
});

// #1711（#1422 拆 1/2）：Web 核心配置 DATABASE_URL、SESSION_SECRET、
// APP_ORIGIN。只查生产 Web（input.web 为 true，只有 entry.server 传）；
// 调度进程和 vite dev 不传 web，三项缺了也放行（调度进程缺 DATABASE_URL 由
// 它自己的组装报）。文案与 external-services.ts 逐字对应，这里写死、不从
// 实现 import。
describe("Web 核心配置：生产 Web 要求 DATABASE_URL、SESSION_SECRET、APP_ORIGIN（#1711）", () => {
  const DATABASE_URL_MISSING_MESSAGE =
    "未设置 DATABASE_URL：生产 Web 必须配置 PostgreSQL 连接串";
  const SESSION_SECRET_MISSING_MESSAGE =
    "未设置 SESSION_SECRET：生产 Web 必须配置登录会话的签名密钥";
  const SESSION_SECRET_DEV_MESSAGE =
    "SESSION_SECRET 不能使用开发回退密钥：生产 Web 必须配置独立的签名密钥";
  const APP_ORIGIN_MISSING_MESSAGE =
    "未设置 APP_ORIGIN：生产 Web 必须配置站点的公网来源，形如 https://host";
  const APP_ORIGIN_NOT_ORIGIN_MESSAGE =
    "APP_ORIGIN 必须是不带路径、查询或 userinfo 的 origin（形如 https://host）";

  // 三项都配好的假值，值里带 marker：断言报错不回显任何值。
  const WEB_CORE_FAKE_ENV: Record<string, string> = {
    DATABASE_URL:
      "postgres://web-core-marker:web-core-marker@localhost:5432/web-core-marker",
    SESSION_SECRET: "web-core-marker-session-secret",
    APP_ORIGIN: "https://web-core-marker.example",
  };

  /** 生产 Web 的 env：其余必填项和银行密钥都配好，再叠上 Web 核心三项与用例覆盖。 */
  function evaluateProductionWeb(env: Record<string, string | undefined> = {}) {
    return evaluateExternalServices({
      production: true,
      web: true,
      env: productionEnv({ ...WEB_CORE_FAKE_ENV, ...env }),
    });
  }

  it("生产 Web + 三项都没配：三条报错都列出（DATABASE_URL、SESSION_SECRET、APP_ORIGIN），逐字比较", () => {
    expect(
      evaluateProductionWeb({
        DATABASE_URL: undefined,
        SESSION_SECRET: undefined,
        APP_ORIGIN: undefined,
      }),
    ).toEqual({
      ok: false,
      errors: [
        DATABASE_URL_MISSING_MESSAGE,
        SESSION_SECRET_MISSING_MESSAGE,
        APP_ORIGIN_MISSING_MESSAGE,
      ],
    });
  });

  it.each(BLANK_VALUES.map((c) => [c.label, c.value] as const))(
    "生产 Web + DATABASE_URL 是「%s」：按没配处理，报错点名它、不含值",
    (_label, value) => {
      expect(evaluateProductionWeb({ DATABASE_URL: value })).toEqual({
        ok: false,
        errors: [DATABASE_URL_MISSING_MESSAGE],
      });
    },
  );

  it.each(BLANK_VALUES.map((c) => [c.label, c.value] as const))(
    "生产 Web + SESSION_SECRET 是「%s」：按没配处理，报错点名它、不含值",
    (_label, value) => {
      expect(evaluateProductionWeb({ SESSION_SECRET: value })).toEqual({
        ok: false,
        errors: [SESSION_SECRET_MISSING_MESSAGE],
      });
    },
  );

  it("生产 Web + SESSION_SECRET 等于开发回退密钥：拒绝，点名变量、不回显值", () => {
    expect(
      evaluateProductionWeb({ SESSION_SECRET: DEV_SESSION_SECRET }),
    ).toEqual({ ok: false, errors: [SESSION_SECRET_DEV_MESSAGE] });
  });

  it("生产 Web + SESSION_SECRET 是开发回退密钥去掉首尾空白：同样拒绝（trim 后比对，只会更严）", () => {
    expect(
      evaluateProductionWeb({ SESSION_SECRET: ` ${DEV_SESSION_SECRET}\t` }),
    ).toEqual({ ok: false, errors: [SESSION_SECRET_DEV_MESSAGE] });
  });

  // 密钥的强度只有运行时知道，这里只查「配没配、是不是开发回退密钥」：
  // 前后带空白、任意别的串都算配了，判定放行。
  it("生产 Web + SESSION_SECRET 是别的值（含前后空白）：放行", () => {
    expect(
      evaluateProductionWeb({ SESSION_SECRET: "  not-dev-fallback \t" }),
    ).toEqual(OK);
  });

  it.each([
    ["没配", undefined],
    ["空串", ""],
  ])("生产 Web + APP_ORIGIN %s：拒绝，报错点名它", (_label, value) => {
    expect(evaluateProductionWeb({ APP_ORIGIN: value })).toEqual({
      ok: false,
      errors: [APP_ORIGIN_MISSING_MESSAGE],
    });
  });

  it.each([
    ["带路径", "https://app.example/jobs"],
    ["带查询", "https://app.example?x=1"],
    ["带片段", "https://app.example#f"],
    ["带 userinfo", "https://user:pass@app.example"],
    ["不是合法 URL", "app.example"],
    ["只有空白", "  "],
    ["前后带空白", " https://app.example "],
    ["非 ASCII 近形字符（全角句点）", "https://app．example"],
  ])(
    "生产 Web + APP_ORIGIN %s：拒绝（不是纯 origin），报错不含原值",
    (_label, value) => {
      const verdict = evaluateProductionWeb({ APP_ORIGIN: value });

      expect(verdict).toEqual({
        ok: false,
        errors: [APP_ORIGIN_NOT_ORIGIN_MESSAGE],
      });
      // 报错不回显原值（APP_ORIGIN 的原值不该进启动日志）。
      expect(JSON.stringify(verdict)).not.toContain(value);
    },
  );

  it("生产 Web + 三项都配好：放行（其余必填项、银行密钥也齐时）", () => {
    expect(evaluateProductionWeb()).toEqual(OK);
  });

  it.each([
    ["没配", undefined],
    ["空串", ""],
  ])("非生产 + web + 三项%s：放行（规则只管生产 Web）", (_label, value) => {
    expect(
      evaluateExternalServices({
        production: false,
        web: true,
        env: developmentEnv({
          DATABASE_URL: value,
          SESSION_SECRET: value,
          APP_ORIGIN: value,
        }),
      }),
    ).toEqual(OK);
  });

  it("非生产 + web + SESSION_SECRET 等于开发回退密钥：放行（同一条规则只管生产）", () => {
    expect(
      evaluateExternalServices({
        production: false,
        web: true,
        env: developmentEnv({ SESSION_SECRET: DEV_SESSION_SECRET }),
      }),
    ).toEqual(OK);
  });

  it("生产 + 不传 web（调度进程、vite dev 的形状）：三项都没配也放行", () => {
    expect(
      evaluate(
        true,
        productionEnv({
          DATABASE_URL: undefined,
          SESSION_SECRET: undefined,
          APP_ORIGIN: undefined,
        }),
      ),
    ).toEqual(OK);
  });

  it("生产 + 不传 web（调度进程、vite dev 的形状）：SESSION_SECRET 等于开发回退密钥也放行", () => {
    expect(
      evaluate(true, productionEnv({ SESSION_SECRET: DEV_SESSION_SECRET })),
    ).toEqual(OK);
  });
});

// #1451：地址变量 STRIPE_API_BASE。开发和生产都查（规则表里两种环境各一条，
// 共用同一份判定和文案）：配了但不合规，两种环境都拒绝启动。两种环境的
// 判定结果一起做等值比较——删掉任何一条规则，[非生产, 生产] 里对应的位置
// 就变绿、比较变红。
describe("STRIPE_API_BASE：开发和生产都要求合法的地址（#1451）", () => {
  describeApiBaseUrlRule({
    variable: "STRIPE_API_BASE",
    message: STRIPE_API_BASE_MESSAGE,
    marker: API_BASE_MARKER,
    host: "api.stripe.com",
  });
});

// #1360（#1358 留给本票的）：地址补全的上游地址和 STRIPE_API_BASE 同一条
// 规则——两个地址变量都带密钥发请求，启动判定不放行的值运行时也过不了
// parseApiBaseUrl。
describe("ADDRESSFINDER_API_BASE：开发和生产都要求合法的地址（#1360）", () => {
  describeApiBaseUrlRule({
    variable: "ADDRESSFINDER_API_BASE",
    message: ADDRESSFINDER_API_BASE_MESSAGE,
    marker: ADDRESS_API_BASE_MARKER,
    host: "api.addressfinder.io",
  });
});

// #1361（#1359 留给本票的）：翻译的上游地址和 STRIPE_API_BASE 同一条规则
// ——带 Key 的请求不能发到没校验过的地址，启动判定不放行的值运行时也过
// 不了 parseApiBaseUrl。
describe("GOOGLE_TRANSLATE_API_BASE：开发和生产都要求合法的地址（#1361）", () => {
  describeApiBaseUrlRule({
    variable: "GOOGLE_TRANSLATE_API_BASE",
    message: GOOGLE_TRANSLATE_API_BASE_MESSAGE,
    marker: GOOGLE_TRANSLATE_API_BASE_MARKER,
    host: "translation.googleapis.com",
  });
});

describe("报错不回显变量值（共用恶意输入用例集，#119）", () => {
  // 报错数组必须与规则表里的固定文案完全相等：值被回显（控制字符、
  // 反斜杠、外站地址、近形字符……）都会让等值比较变红。
  it.each(allMaliciousStrings.map((c) => [c.label, c.value] as const))(
    "生产 + PAYMENT_GATEWAY=$label",
    (_label, value) => {
      const verdict = evaluate(true, productionEnv({ PAYMENT_GATEWAY: value }));

      // 空串和只有空白按没配算（放行）；其余一律拒绝。
      const expected =
        value.trim() === ""
          ? OK
          : { ok: false, errors: [PAYMENT_FAKE_SWITCH_MESSAGE] };
      expect(verdict).toEqual(expected);
    },
  );

  it.each(allMaliciousStrings.map((c) => [c.label, c.value] as const))(
    "非生产 + STRIPE_SECRET_KEY=sk_live_$label",
    (_label, value) => {
      const verdict = evaluate(
        false,
        developmentEnv({ STRIPE_SECRET_KEY: `sk_live_${value}` }),
      );

      expect(verdict).toEqual({ ok: false, errors: [LIVE_SECRET_MESSAGE] });
    },
  );

  // 空串按「未设置」报；其余（空白、控制字符、斜杠反斜杠、非 ASCII 近形
  // 字符、超长串）都过不了密钥列表的字符检查，一律是「格式不对」这一族。
  it.each(allMaliciousStrings.map((c) => [c.label, c.value] as const))(
    "生产 + BANK_ACCOUNT_ENCRYPTION_KEYS=$label",
    (_label, value) => {
      const verdict = evaluate(
        true,
        productionEnv({ BANK_ACCOUNT_ENCRYPTION_KEYS: value }),
      );

      const expected =
        value === ""
          ? KEYS_MISSING_MESSAGE
          : expect.stringMatching(
              /^BANK_ACCOUNT_ENCRYPTION_KEYS 格式不对：.+。应为逗号分隔的 <版本>:<32 字节 base64>，第一项是当前加密用的密钥，其余项只用于解密$/,
            );
      expect(verdict).toEqual({ ok: false, errors: [expected] });
      // 原值不回显：比对报错原文（不是序列化后的 JSON——控制字符在 JSON
      // 里是转义过的，比对不出来）。
      if (value !== "" && !verdict.ok) {
        expect(verdict.errors.join("\n")).not.toContain(value);
      }
    },
  );

  // #1454：短信必填项的报错是固定文案。空串和只有空白（含单独的 TAB / LF /
  // CR / VT / FF 控制字符）按没配报缺；其余值不查格式，配了就算、判定放行。
  // 两种结果都拿固定文案等值比较：值被回显就变红。
  it.each(allMaliciousStrings.map((c) => [c.label, c.value] as const))(
    "生产 + AWS_SMS_SECRET_ACCESS_KEY=$label",
    (_label, value) => {
      const verdict = evaluate(
        true,
        productionEnv({ AWS_SMS_SECRET_ACCESS_KEY: value }),
      );

      const expected =
        value.trim() === ""
          ? {
              ok: false,
              errors: [smsMissingMessage("AWS_SMS_SECRET_ACCESS_KEY")],
            }
          : OK;
      expect(verdict).toEqual(expected);
    },
  );

  // #1360：地址补全凭据同理——空串和只有空白按没配报缺，其余值配了就算。
  it.each(allMaliciousStrings.map((c) => [c.label, c.value] as const))(
    "生产 + ADDRESSFINDER_SECRET=$label",
    (_label, value) => {
      const verdict = evaluate(
        true,
        productionEnv({ ADDRESSFINDER_SECRET: value }),
      );

      const expected =
        value.trim() === ""
          ? {
              ok: false,
              errors: [addressMissingMessage("ADDRESSFINDER_SECRET")],
            }
          : OK;
      expect(verdict).toEqual(expected);
    },
  );

  // #1357：照片存储必填项的报错是固定文案。空串和只有空白按没配报缺；
  // 其余值不查格式，配了就算、判定放行。两种结果都拿固定文案等值比较：
  // 值被回显就变红。
  it.each(allMaliciousStrings.map((c) => [c.label, c.value] as const))(
    "生产 + S3_SECRET_ACCESS_KEY=$label",
    (_label, value) => {
      const verdict = evaluate(
        true,
        productionEnv({ S3_SECRET_ACCESS_KEY: value }),
      );

      const expected =
        value.trim() === ""
          ? {
              ok: false,
              errors: [s3MissingMessage("S3_SECRET_ACCESS_KEY")],
            }
          : OK;
      expect(verdict).toEqual(expected);
    },
  );

  // #1361：翻译的 Key 同理——空串和只有空白按没配报缺；其余值不查格式，
  // 配了就算、判定放行。两种结果都拿固定文案等值比较：Key 被回显就变红。
  it.each(allMaliciousStrings.map((c) => [c.label, c.value] as const))(
    "生产 + GOOGLE_TRANSLATE_API_KEY=$label",
    (_label, value) => {
      const verdict = evaluate(
        true,
        productionEnv({ GOOGLE_TRANSLATE_API_KEY: value }),
      );

      const expected =
        value.trim() === ""
          ? {
              ok: false,
              errors: [translateMissingMessage("GOOGLE_TRANSLATE_API_KEY")],
            }
          : OK;
      expect(verdict).toEqual(expected);
    },
  );
});

describe("assertExternalServices", () => {
  it("判定通过时不抛错", () => {
    expect(() =>
      assertExternalServices({
        production: true,
        env: productionEnv({ PAYMENT_GATEWAY: "" }),
      }),
    ).not.toThrow();
  });

  it("判定不通过时抛 Error：以固定文案开头，逐行列出全部报错", () => {
    let caught: unknown;
    try {
      assertExternalServices({
        production: false,
        env: developmentEnv({
          STRIPE_SECRET_KEY: LIVE_SECRET_VALUE,
          STRIPE_PUBLISHABLE_KEY: LIVE_PUBLISHABLE_VALUE,
        }),
      });
    } catch (error) {
      caught = error;
    }

    if (!(caught instanceof Error)) {
      throw new Error("期望 assertExternalServices 抛出 Error");
    }

    expect(caught.message).toBe(
      "外部服务配置校验不通过，拒绝启动：\n" +
        `- ${LIVE_SECRET_MESSAGE}\n` +
        `- ${LIVE_PUBLISHABLE_MESSAGE}`,
    );
  });

  it("生产同时设了支付替身开关、又没配银行密钥：两条报错都列出，银行密钥的排在规则表后面", () => {
    let caught: unknown;
    try {
      assertExternalServices({
        production: true,
        env: productionEnv({
          PAYMENT_GATEWAY: SWITCH_VALUE,
          BANK_ACCOUNT_ENCRYPTION_KEYS: "",
        }),
      });
    } catch (error) {
      caught = error;
    }

    if (!(caught instanceof Error)) {
      throw new Error("期望 assertExternalServices 抛出 Error");
    }

    expect(caught.message).toBe(
      "外部服务配置校验不通过，拒绝启动：\n" +
        `- ${PAYMENT_FAKE_SWITCH_MESSAGE}\n` +
        `- ${KEYS_MISSING_MESSAGE}`,
    );
    expect(caught.message).not.toContain(SWITCH_VALUE);
  });

  // #1451：地址规则排在规则表里两个 Stripe key 的后面（后面还有 #1454 的
  // 短信规则，见下面两例）。和其他规则同时违规时整条报错逐字比较，两条都
  // 在、顺序固定——删掉任何一条规则、或换了个位置都变红。
  it("生产同时设了支付替身开关、不合规的地址、又没配银行密钥：三条报错都列出，地址的在规则表后面、银行密钥前面", () => {
    let caught: unknown;
    try {
      assertExternalServices({
        production: true,
        env: productionEnv({
          PAYMENT_GATEWAY: SWITCH_VALUE,
          STRIPE_API_BASE: `http://${API_BASE_MARKER}`,
          BANK_ACCOUNT_ENCRYPTION_KEYS: "",
        }),
      });
    } catch (error) {
      caught = error;
    }

    if (!(caught instanceof Error)) {
      throw new Error("期望 assertExternalServices 抛出 Error");
    }

    expect(caught.message).toBe(
      "外部服务配置校验不通过，拒绝启动：\n" +
        `- ${PAYMENT_FAKE_SWITCH_MESSAGE}\n` +
        `- ${STRIPE_API_BASE_MESSAGE}\n` +
        `- ${KEYS_MISSING_MESSAGE}`,
    );
    expect(caught.message).not.toContain(SWITCH_VALUE);
    expect(caught.message).not.toContain(API_BASE_MARKER);
  });

  it("非生产同时配了 Stripe 正式 key 和不合规的地址：三条报错都列出，地址的排在两个 key 后面", () => {
    let caught: unknown;
    try {
      assertExternalServices({
        production: false,
        env: developmentEnv({
          STRIPE_SECRET_KEY: LIVE_SECRET_VALUE,
          STRIPE_PUBLISHABLE_KEY: LIVE_PUBLISHABLE_VALUE,
          STRIPE_API_BASE: `http://${API_BASE_MARKER}`,
        }),
      });
    } catch (error) {
      caught = error;
    }

    if (!(caught instanceof Error)) {
      throw new Error("期望 assertExternalServices 抛出 Error");
    }

    expect(caught.message).toBe(
      "外部服务配置校验不通过，拒绝启动：\n" +
        `- ${LIVE_SECRET_MESSAGE}\n` +
        `- ${LIVE_PUBLISHABLE_MESSAGE}\n` +
        `- ${STRIPE_API_BASE_MESSAGE}`,
    );
    expect(caught.message).not.toContain("secret-marker-value");
    expect(caught.message).not.toContain("publishable-marker-value");
    expect(caught.message).not.toContain(API_BASE_MARKER);
  });

  // #1454：短信规则加在地址规则后面（规则表的最后），银行密钥那段之前。
  // 整条报错逐字比较，四条都在、顺序固定。这也是 smoke:prod [5/10] 的场景：
  // 只把 secret access key 显式置空。
  it("生产同时设了支付替身开关、不合规的地址、缺短信密钥、又没配银行密钥：四条报错都列出，短信的在地址后面、银行密钥前面", () => {
    let caught: unknown;
    try {
      assertExternalServices({
        production: true,
        env: productionEnv({
          PAYMENT_GATEWAY: SWITCH_VALUE,
          STRIPE_API_BASE: `http://${API_BASE_MARKER}`,
          AWS_SMS_SECRET_ACCESS_KEY: "",
          BANK_ACCOUNT_ENCRYPTION_KEYS: "",
        }),
      });
    } catch (error) {
      caught = error;
    }

    if (!(caught instanceof Error)) {
      throw new Error("期望 assertExternalServices 抛出 Error");
    }

    expect(caught.message).toBe(
      "外部服务配置校验不通过，拒绝启动：\n" +
        `- ${PAYMENT_FAKE_SWITCH_MESSAGE}\n` +
        `- ${STRIPE_API_BASE_MESSAGE}\n` +
        `- ${smsMissingMessage("AWS_SMS_SECRET_ACCESS_KEY")}\n` +
        `- ${KEYS_MISSING_MESSAGE}`,
    );
    expect(caught.message).not.toContain(SWITCH_VALUE);
    expect(caught.message).not.toContain(API_BASE_MARKER);
    expect(caught.message).not.toContain("sms-marker-key");
  });

  it("非生产同时配了 Stripe 正式 key、不合规的地址、又全不配短信：六条报错都列出，短信的 3 条排在 Stripe 必填项后面", () => {
    let caught: unknown;
    try {
      assertExternalServices({
        production: false,
        env: developmentEnv({
          STRIPE_SECRET_KEY: LIVE_SECRET_VALUE,
          STRIPE_PUBLISHABLE_KEY: LIVE_PUBLISHABLE_VALUE,
          STRIPE_API_BASE: `http://${API_BASE_MARKER}`,
          ...withoutSms(),
        }),
      });
    } catch (error) {
      caught = error;
    }

    if (!(caught instanceof Error)) {
      throw new Error("期望 assertExternalServices 抛出 Error");
    }

    expect(caught.message).toBe(
      "外部服务配置校验不通过，拒绝启动：\n" +
        `- ${LIVE_SECRET_MESSAGE}\n` +
        `- ${LIVE_PUBLISHABLE_MESSAGE}\n` +
        `- ${STRIPE_API_BASE_MESSAGE}\n` +
        SMS_REQUIRED_VARIABLES.map(
          (name) => `- ${smsMissingMessage(name)}`,
        ).join("\n"),
    );
    expect(caught.message).not.toContain("secret-marker-value");
    expect(caught.message).not.toContain("publishable-marker-value");
    expect(caught.message).not.toContain(API_BASE_MARKER);
  });

  // #1360：地址补全的规则排在短信后面、银行密钥前面。
  it("非生产同时配了不合规的 ADDRESSFINDER_API_BASE、又全不配地址凭据：三条报错都列出，地址的在 2 个凭据前面", () => {
    let caught: unknown;
    try {
      assertExternalServices({
        production: false,
        env: developmentEnv({
          ADDRESSFINDER_API_BASE: `http://${ADDRESS_API_BASE_MARKER}`,
          ...withoutAddress(),
        }),
      });
    } catch (error) {
      caught = error;
    }

    if (!(caught instanceof Error)) {
      throw new Error("期望 assertExternalServices 抛出 Error");
    }

    expect(caught.message).toBe(
      "外部服务配置校验不通过，拒绝启动：\n" +
        `- ${ADDRESSFINDER_API_BASE_MESSAGE}\n` +
        ADDRESS_REQUIRED_VARIABLES.map(
          (name) => `- ${addressMissingMessage(name)}`,
        ).join("\n"),
    );
    expect(caught.message).not.toContain(ADDRESS_API_BASE_MARKER);
    expect(caught.message).not.toContain("addressfinder-marker-key");
  });

  it("生产同时缺短信密钥、缺地址补全凭据、配了不合规的 ADDRESSFINDER_API_BASE、又没配银行密钥：四条报错都列出，地址补全的在短信后面、银行密钥前面", () => {
    let caught: unknown;
    try {
      assertExternalServices({
        production: true,
        env: {
          ...productionEnv({
            ...withoutSms(),
            ...withoutAddress(),
            ADDRESSFINDER_KEY: "addressfinder-marker-key",
            ADDRESSFINDER_API_BASE: `https://${ADDRESS_API_BASE_MARKER}/v1`,
          }),
          BANK_ACCOUNT_ENCRYPTION_KEYS: undefined,
        },
      });
    } catch (error) {
      caught = error;
    }

    if (!(caught instanceof Error)) {
      throw new Error("期望 assertExternalServices 抛出 Error");
    }

    expect(caught.message).toBe(
      "外部服务配置校验不通过，拒绝启动：\n" +
        SMS_REQUIRED_VARIABLES.map(
          (name) => `- ${smsMissingMessage(name)}`,
        ).join("\n") +
        "\n" +
        `- ${ADDRESSFINDER_API_BASE_MESSAGE}\n` +
        `- ${addressMissingMessage("ADDRESSFINDER_SECRET")}\n` +
        `- ${KEYS_MISSING_MESSAGE}`,
    );
    expect(caught.message).not.toContain("sms-secret-marker-value");
    expect(caught.message).not.toContain(ADDRESS_API_BASE_MARKER);
    expect(caught.message).not.toContain("addressfinder-marker-key");
  });

  // #1357：照片存储的规则排在短信后面（翻译的规则在它后面，见下一条）。
  // 整条报错逐字比较，十条都在、顺序固定——删掉任何一条规则、或换了个
  // 位置都变红。
  it("非生产同时配了 Stripe 正式 key、不合规的地址、又全不配短信和照片存储：十条报错都列出，照片存储的 4 条在短信后面", () => {
    let caught: unknown;
    try {
      assertExternalServices({
        production: false,
        env: developmentEnv({
          STRIPE_SECRET_KEY: LIVE_SECRET_VALUE,
          STRIPE_PUBLISHABLE_KEY: LIVE_PUBLISHABLE_VALUE,
          STRIPE_API_BASE: `http://${API_BASE_MARKER}`,
          ...withoutSms(),
          ...withoutS3(),
        }),
      });
    } catch (error) {
      caught = error;
    }

    if (!(caught instanceof Error)) {
      throw new Error("期望 assertExternalServices 抛出 Error");
    }

    expect(caught.message).toBe(
      "外部服务配置校验不通过，拒绝启动：\n" +
        `- ${LIVE_SECRET_MESSAGE}\n` +
        `- ${LIVE_PUBLISHABLE_MESSAGE}\n` +
        `- ${STRIPE_API_BASE_MESSAGE}\n` +
        SMS_REQUIRED_VARIABLES.map(
          (name) => `- ${smsMissingMessage(name)}`,
        ).join("\n") +
        "\n" +
        S3_REQUIRED_VARIABLES.map(
          (name) => `- ${s3MissingMessage(name)}`,
        ).join("\n"),
    );
    expect(caught.message).not.toContain("secret-marker-value");
    expect(caught.message).not.toContain("publishable-marker-value");
    expect(caught.message).not.toContain(API_BASE_MARKER);
    expect(caught.message).not.toContain("s3-marker");
  });

  // #1361：翻译的规则在规则表的最后（短信、地址补全、照片存储之后），
  // Key 在前、上游地址在后。整条报错逐字比较——两条都在短信后面；
  // 删掉任何一条规则、或换了个位置都变红。
  it("生产同时缺短信密钥、不配翻译 Key、又配了不合规的 GOOGLE_TRANSLATE_API_BASE：三条报错都列出，翻译的两条排在最后", () => {
    let caught: unknown;
    try {
      assertExternalServices({
        production: true,
        env: productionEnv({
          AWS_SMS_SECRET_ACCESS_KEY: undefined,
          GOOGLE_TRANSLATE_API_KEY: undefined,
          GOOGLE_TRANSLATE_API_BASE: `http://${GOOGLE_TRANSLATE_API_BASE_MARKER}`,
        }),
      });
    } catch (error) {
      caught = error;
    }

    if (!(caught instanceof Error)) {
      throw new Error("期望 assertExternalServices 抛出 Error");
    }

    expect(caught.message).toBe(
      "外部服务配置校验不通过，拒绝启动：\n" +
        `- ${smsMissingMessage("AWS_SMS_SECRET_ACCESS_KEY")}\n` +
        `- ${translateMissingMessage("GOOGLE_TRANSLATE_API_KEY")}\n` +
        `- ${GOOGLE_TRANSLATE_API_BASE_MESSAGE}`,
    );
    expect(caught.message).not.toContain("sms-secret-marker-value");
    expect(caught.message).not.toContain(GOOGLE_TRANSLATE_API_BASE_MARKER);
  });
});

// 本文件被 vite.config.ts 引用，而 Vite 8 对配置文件里不带扩展名的相对导入
// 会打兼容性警告（#1352 为此开了 allowImportingTsExtensions）。所以密钥规则
// （#1380）和地址校验（#1451）各自单独放在只依赖 node 内置模块（后者连
// import 都没有）的文件里，本文件引用它们时带 .ts 扩展名。改回从
// bank-account-crypto.server 引用（或这两个文件开始 import env、ids 等）时
// 单测照样全绿，警告只出现在 typecheck / dev 的输出里——在这里守住。
describe("vite.config.ts 的引用链：相对导入带扩展名（#1352、#1380、#1451）", () => {
  /** 源码里全部 import / re-export 的来源路径（行首的 import / export … from "…"，以及不带 from 的副作用 import）。 */
  function importSources(source: string): string[] {
    return [
      ...source.matchAll(
        /^(?:import|export)\b[^;]*?\bfrom\s+["']([^"']+)["']|^import\s+["']([^"']+)["']/gm,
      ),
    ].map((match) => match[1] ?? match[2] ?? "");
  }

  function read(path: string): string {
    return readFileSync(new URL(path, import.meta.url), "utf8");
  }

  it("importSources 找得出三种导入的来源（下面两条用例靠它；正则失效时这里先变红）", () => {
    expect(
      importSources(
        [
          'import a from "node:a";',
          'import {\n  b,\n} from "./b.ts";',
          'export { c } from "./c";',
          'import "./d";',
          'const from = "not-an-import";',
          "",
        ].join("\n"),
      ),
    ).toEqual(["node:a", "./b.ts", "./c", "./d"]);
  });

  it("external-services.ts 引用密钥规则文件、地址校验文件时带 .ts 扩展名，其余相对导入也都带", () => {
    const sources = importSources(read("./external-services.ts"));
    // 先断言找得到这两条 import，否则正则失效时空过。
    expect(sources).toContain("../worker/bank-account-encryption-keys.ts");
    expect(sources).toContain("./api-base-url.ts");
    for (const path of sources.filter((source) => source.startsWith("."))) {
      expect(path, "引用链上的相对导入要带 .ts 扩展名").toMatch(/\.ts$/);
    }
  });

  it.each([
    ["密钥规则文件", "../worker/bank-account-encryption-keys.ts"],
    ["地址校验文件", "./api-base-url.ts"],
  ])("%s只 import node 内置模块，不引用仓库里的其他模块", (_label, path) => {
    const sources = importSources(read(path));
    for (const source of sources) {
      expect(source).toMatch(/^node:/);
    }
  });
});
