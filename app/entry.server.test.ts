import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DrizzleQueryError } from "drizzle-orm";
import type { EntryContext } from "react-router";

import { ADDRESS_LOOKUP_ENV_VARS } from "./address/address-lookup.server";
import { DEV_SESSION_SECRET } from "./auth/dev-session-secret";
import { PRODUCTION_BANK_ACCOUNT_KEYS } from "./test/bank-account-keys";
import { handleError, langForFrameworkError } from "./entry.server";
import { serializeLangCookie } from "./i18n/lang.server";
import {
  S3_REQUIRED_ENV_VARS,
  TRANSLATE_REQUIRED_ENV_VAR,
} from "./config/external-services";
import { SMS_ENV_VARS, SMS_REQUIRED_ENV_VARS } from "./sms/sms-sender.server";
import { DEV_BANK_ACCOUNT_ENCRYPTION_KEYS } from "./worker/bank-account-crypto.server";

// #3304 用例用：langForFrameworkError 经 getLang 读会话拿语言。mock 掉
// getCurrentUser（默认未登录），语言全部由请求里的 lang cookie 驱动，不碰库；
// 「getLang 抛错」的用例用 mockRejectedValueOnce 注入数据库故障。
const { getCurrentUserMock } = vi.hoisted(() => ({
  getCurrentUserMock: vi.fn<() => Promise<unknown>>(),
}));

vi.mock("./auth/session.server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./auth/session.server")>()),
  getCurrentUser: getCurrentUserMock,
}));

// #257：框架捕获的服务端错误默认整只 console.error，DrizzleQueryError
// 的 message/stack 自带查询参数（手机号）。handleError 要先脱敏再打。
// 直接调导出的 handleError 验证，不依赖框架行为（默认实现在 test 模式
// 下不打日志，走不出这条路径）。
describe("handleError", () => {
  it("数据库查询错误：日志含 SQL 模板，不含查询参数里的手机号", () => {
    // vite.config.ts 设了 disableConsoleIntercept: true，spy 要换成空实现
    // 并在结束时恢复，否则错误输出混进 Vitest 自己的报告。
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      handleError(
        new DrizzleQueryError(
          "select ... from \"users\" where phone = $1",
          ["+64210000002"],
          Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:1"), {
            code: "ECONNREFUSED",
          }),
        ),
        { request: new Request("http://x/login") },
      );

      expect(errorSpy).toHaveBeenCalledTimes(1);
      const logged = errorSpy.mock.calls
        .map((call) => call.map(String).join(" "))
        .join("\n");
      expect(logged).not.toContain("+64210000002");
      expect(logged).not.toContain("params:");
      expect(logged).toContain("$1");
      expect(logged).toContain("ECONNREFUSED");
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("数据库错误 cause 回显参数原值（22P02）：日志不含原值，含 SQLSTATE", () => {
    // #327：PG 的部分错误 message 会回显参数原值（如 22P02 invalid
    // input syntax for type uuid: "<原值>"），handleError 也不能打出来。
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      handleError(
        new DrizzleQueryError(
          "select ... from \"jobs\" where id = $1",
          ["secret-value"],
          Object.assign(new Error('invalid input syntax for type uuid: "secret-value"'), {
            code: "22P02",
          }),
        ),
        { request: new Request("http://x/jobs") },
      );

      expect(errorSpy).toHaveBeenCalledTimes(1);
      const logged = errorSpy.mock.calls
        .map((call) => call.map(String).join(" "))
        .join("\n");
      expect(logged).not.toContain("secret-value");
      expect(logged).toContain("$1");
      expect(logged).toContain("22P02");
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("request.signal 已 abort 时不打日志", () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const controller = new AbortController();
      controller.abort();

      handleError(new Error("client went away"), {
        request: new Request("http://x/login", { signal: controller.signal }),
      });

      expect(errorSpy).not.toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
    }
  });
});

// #3304：框架对「路由存在但没有 action」的写请求自己生成 405（data 是内部
// Error 转成的字符串，没有 lang）。langForFrameworkError 补写 lang 后把错误
// 抛回给框架重渲染——hydration 数据在 handleRequest 之前就已按 errors 当时
// 的内容编码定稿，只改 data 救不了客户端（SSR 渲染出中文页，hydration 按补
// 写前的数据整页翻回英文）；抛回后框架重建 hydration 数据，两端一致。
describe("langForFrameworkError：框架 405 / 403 补 lang 后抛回重渲染（#3304、#3665）", () => {
  beforeEach(() => {
    getCurrentUserMock.mockReset();
    getCurrentUserMock.mockResolvedValue(undefined);
  });

  // lang cookie 的值要经 JSON+base64 编码（react-router 的 createCookie），
  // 用 serializeLangCookie 按 /lang action 的写入方式构造，不能写裸值。
  const zhRequest = async () =>
    new Request("http://x/worker/earnings", {
      method: "POST",
      headers: { Cookie: await serializeLangCookie("zh-CN") },
    });

  /** 跑一遍并接住抛回的错误（没抛则让用例失败）。 */
  async function catchThrown(run: () => Promise<void>): Promise<unknown> {
    try {
      await run();
    } catch (error) {
      return error;
    }
    throw new Error("期望 langForFrameworkError 抛出补写完 lang 的错误");
  }

  /**
   * 框架生成的错误响应的等形。ErrorResponseImpl 不在公开 API 里，按
   * isRouteErrorResponse 的鸭子判定造（status 数字 + statusText 字符串 +
   * internal + data 字段）；框架 405 的 data 是内部 Error 转成的字符串。
   */
  function frameworkError(status: number, data: unknown) {
    let statusText = "Bad Request";
    if (status === 405) {
      statusText = "Method Not Allowed";
    } else if (status === 403) {
      // data() 抛出没带 statusText 时框架填的默认值（与状态码无关）。
      statusText = "Internal Server Error";
    }
    return { status, statusText, data, internal: true };
  }

  /** 只装 errors 的 EntryContext（langForFrameworkError 只读这一处）。 */
  function contextWith(errors: Record<string, unknown>): EntryContext {
    return { staticHandlerContext: { errors } } as unknown as EntryContext;
  }

  it("data 是内部 Error 的框架 405：补上 cookie 的 lang，把同一个错误抛回", async () => {
    const error = frameworkError(405, new Error("You made a POST request"));

    const caught = await catchThrown(async () =>
      langForFrameworkError(await zhRequest(), contextWith({ root: error })),
    );

    expect(caught).toBe(error);
    expect((error.data as { lang?: string }).lang).toBe("zh-CN");
    // 标记不可枚举：hydration 数据按可枚举属性序列化，标记不能进 payload。
    expect(Object.keys(error)).not.toContain("localizedFrameworkError");
  });

  it("handleError 对抛回的 405 不打日志（框架立刻二次渲染，非留痕错误）", async () => {
    const error = frameworkError(405, new Error("You made a POST request"));
    await catchThrown(async () =>
      langForFrameworkError(await zhRequest(), contextWith({ root: error })),
    );

    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      handleError(error, { request: await zhRequest() });
      handleError(new Error("real failure"), { request: await zhRequest() });

      expect(errorSpy).toHaveBeenCalledTimes(1);
      expect(errorSpy.mock.calls[0].map(String).join(" ")).toContain(
        "real failure",
      );
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("自带 lang 的 405（not-found 的 action 抛的）：不抛、不改写 data", async () => {
    const error = frameworkError(405, { lang: "zh-CN" });

    await expect(
      langForFrameworkError(await zhRequest(), contextWith({ root: error })),
    ).resolves.toBeUndefined();

    expect(error.data).toEqual({ lang: "zh-CN" });
  });

  // #3665：action 抛出的 403（requireRole / requireOperator 的
  // data(null, { status: 403 })）出错时 root loader 不跑，错误页语言只能
  // 靠这里补写。statusText 同步改成 Forbidden：框架给没带 statusText 的
  // data() 填的默认值是 "Internal Server Error"，与状态码无关。
  it("data 是 null 的框架 403：补上 cookie 的 lang、statusText 改为 Forbidden，把同一个错误抛回", async () => {
    const error = frameworkError(403, null);

    const caught = await catchThrown(async () =>
      langForFrameworkError(await zhRequest(), contextWith({ root: error })),
    );

    expect(caught).toBe(error);
    expect((error.data as { lang?: string }).lang).toBe("zh-CN");
    expect(error.statusText).toBe("Forbidden");
  });

  it("自带 lang 的 403：不抛、不改写 data、不动 statusText", async () => {
    const error = frameworkError(403, { lang: "zh-CN" });

    await expect(
      langForFrameworkError(await zhRequest(), contextWith({ root: error })),
    ).resolves.toBeUndefined();

    expect(error.data).toEqual({ lang: "zh-CN" });
    expect(error.statusText).toBe("Internal Server Error");
  });

  it("非 403 / 405（500）：不抛、不改写 data", async () => {
    const error = frameworkError(500, "boom");

    await expect(
      langForFrameworkError(await zhRequest(), contextWith({ root: error })),
    ).resolves.toBeUndefined();

    expect(error.data).toBe("boom");
  });

  it("非 405（跨站 POST 的 400）：不抛、不改写 data", async () => {
    const error = frameworkError(400, "Cross-Site Post Forbidden");

    await expect(
      langForFrameworkError(await zhRequest(), contextWith({ root: error })),
    ).resolves.toBeUndefined();

    expect(error.data).toBe("Cross-Site Post Forbidden");
  });

  it("没有 cookie、未登录：回落 en", async () => {
    const error = frameworkError(405, new Error("You made a POST request"));
    const request = new Request("http://x/worker/earnings", { method: "POST" });

    const caught = await catchThrown(() =>
      langForFrameworkError(request, contextWith({ root: error })),
    );

    expect(caught).toBe(error);
    expect(error.data).toEqual({ lang: "en" });
  });

  it("getLang 抛错（数据库不可用等）：回落 en，错误页不变成 5xx", async () => {
    getCurrentUserMock.mockRejectedValueOnce(new Error("db down"));
    const error = frameworkError(405, new Error("You made a POST request"));

    const caught = await catchThrown(async () =>
      langForFrameworkError(await zhRequest(), contextWith({ root: error })),
    );

    expect(caught).toBe(error);
    expect(error.data).toEqual({ lang: "en" });
  });
});

// 生产环境加载 entry.server（服务启动）时的启动校验，用 resetModules + 动态
// import 重放「进程启动加载 entry.server」这一步：外部服务配置的统一判定
//（#1352、#1380；短信的 3 个必填项 #901 也并在里面，#1454；地址补全的
// 2 个凭据 #1360；翻译的 Key #1361）。

// 已配变量的标记值：断言错误信息不回显任何变量的值（凭据不进日志）。
const CONFIGURED_MARKER = "entry-test-configured";

// 4 个变量都 stub 成非 undefined：留 undefined 时会被 startupEnv 从宿主机
// .env 补上（"" 空串按「没配」处理），写法同
// app/sms/sms-sender.server.test.ts 的 stubEmptySmsEnv。
function stubSmsEnv(missing: Record<string, string>): void {
  for (const name of SMS_ENV_VARS) {
    vi.stubEnv(name, missing[name] ?? CONFIGURED_MARKER);
  }
}

/**
 * 生产必填的银行账号加密密钥（#1380）：用例不关心它时给一把合法的。显式
 * 给值、不留 undefined——缺的键会被 startupEnv 从宿主机 .env 补上。
 */
function stubBankAccountKeys(): void {
  vi.stubEnv("BANK_ACCOUNT_ENCRYPTION_KEYS", PRODUCTION_BANK_ACCOUNT_KEYS);
}

/**
 * Stripe 的 3 个必填项（#1452）：PAYMENT_GATEWAY 置空时启动判定会查它们。
 * 显式给值、不留 undefined——缺的键会被 startupEnv 从宿主机 .env 补上。
 */
function stubStripeEnv(missing: Record<string, string> = {}): void {
  const values: Record<string, string> = {
    STRIPE_SECRET_KEY: "sk_test_entry-test",
    STRIPE_PUBLISHABLE_KEY: "pk_test_entry-test",
    STRIPE_WEBHOOK_SECRET: "whsec_entry-test",
  };
  for (const [name, value] of Object.entries(values)) {
    vi.stubEnv(name, missing[name] ?? value);
  }
}

/**
 * 地址补全的 2 个凭据（#1360）：开发和生产都查，PAYMENT_GATEWAY=fake 时
 * 照查（支付替身和地址补全无关）。显式给值、不留 undefined——缺的键会被
 * startupEnv 从宿主机 .env 补上。
 */
function stubAddressEnv(missing: Record<string, string> = {}): void {
  const values: Record<string, string> = {
    ADDRESSFINDER_KEY: "entry-test-address-key",
    ADDRESSFINDER_SECRET: "entry-test-address-secret",
  };
  for (const [name, value] of Object.entries(values)) {
    vi.stubEnv(name, missing[name] ?? value);
  }
}

/**
 * 翻译的 Key（#1361）：开发和生产都查，PAYMENT_GATEWAY=fake 时照查，没有
 * 「没配 Key 就显示原文」的退路。显式给值、不留 undefined——缺的键会被
 * startupEnv 从宿主机 .env 补上。
 */
function stubTranslateEnv(missing: Record<string, string> = {}): void {
  vi.stubEnv(
    TRANSLATE_REQUIRED_ENV_VAR,
    missing[TRANSLATE_REQUIRED_ENV_VAR] ?? "entry-test-translate-key",
  );
}

/**
 * 照片存储的 4 个必填项（#1357）：开发和生产都要求，没有存本地磁盘的
 * 退路。显式给值、不留 undefined——缺的键会被 startupEnv 从宿主机 .env 补上。
 */
function stubPhotoEnv(missing: Record<string, string> = {}): void {
  const values: Record<string, string> = {
    S3_ENDPOINT: "https://s3.entry-test.example",
    S3_BUCKET: "entry-test-photos",
    S3_ACCESS_KEY_ID: "entry-test-key-id",
    S3_SECRET_ACCESS_KEY: "entry-test-secret",
  };
  for (const [name, value] of Object.entries(values)) {
    vi.stubEnv(name, missing[name] ?? value);
  }
}

/**
 * Web 核心配置的三项（#1711）：只有生产 Web 查（entry.server 传 web: true），
 * 缺任何一项、SESSION_SECRET 用开发回退密钥、APP_ORIGIN 不是纯 origin 都在
 * 启动判定里拒绝。显式给值、不留 undefined——缺的键会被 startupEnv 从宿主
 * 机 .env 补上。
 */
function stubWebCoreEnv(missing: Record<string, string> = {}): void {
  const values: Record<string, string> = {
    DATABASE_URL:
      "postgres://entry-test-db:entry-test-db@localhost:5432/entry-test-db",
    SESSION_SECRET: "entry-test-session-secret",
    APP_ORIGIN: "https://entry-test.example",
  };
  for (const [name, value] of Object.entries(values)) {
    vi.stubEnv(name, missing[name] ?? value);
  }
}

/** 动态 import entry.server，返回抛出的错误（没抛则返回 undefined）。 */
async function importEntryServer(): Promise<unknown> {
  try {
    await import("./entry.server");
    return undefined;
  } catch (error) {
    return error;
  }
}

/** import 抛出的一定是 Error（否则用例直接失败），返回它的 message。 */
function messageOf(caught: unknown): string {
  if (!(caught instanceof Error)) {
    throw new Error("期望 import entry.server 抛出 Error");
  }
  return caught.message;
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

// #1352：生产环境加载 entry.server 时先做外部服务配置的统一判定——设了
// 支付替身开关 PAYMENT_GATEWAY（vite.config.ts 的 test.env 给 Vitest 设了
// fake）就抛错，进程起不来；没配（空串按没配算）才继续走后面的启动校验。
describe("生产环境启动即做外部服务配置判定（#1352）", () => {
  // 开关的值用标记值：断言错误信息不回显它。
  const SWITCH_VALUE = "entry-test-fake-switch-marker";

  it("生产 + PAYMENT_GATEWAY=fake：import 即 reject，错误点名变量、不含开关的值", async () => {
    vi.resetModules();
    vi.stubEnv("NODE_ENV", "production");
    // Web 核心配置三项（#1711）配齐：这些用例测的是别的规则，别让它们混进报错。
    stubWebCoreEnv();
    stubSmsEnv({});
    stubStripeEnv();
    stubAddressEnv();
    stubTranslateEnv();
    stubPhotoEnv();
    stubBankAccountKeys();
    vi.stubEnv("PAYMENT_GATEWAY", SWITCH_VALUE);

    const message = messageOf(await importEntryServer());

    expect(message).toBe(
      "外部服务配置校验不通过，拒绝启动：\n" +
        "- 生产环境不允许设置 PAYMENT_GATEWAY：它是只给自动化测试（Vitest）用的支付替身开关，" +
        "设了任何非空值都拒绝启动。",
    );
    expect(message).not.toContain(SWITCH_VALUE);
  });

  it("生产 + PAYMENT_GATEWAY 为空串：判定通过，短信配置齐全时 import 成功", async () => {
    vi.resetModules();
    vi.stubEnv("NODE_ENV", "production");
    // Web 核心配置三项（#1711）配齐：这些用例测的是别的规则，别让它们混进报错。
    stubWebCoreEnv();
    stubSmsEnv({});
    stubStripeEnv();
    stubAddressEnv();
    stubTranslateEnv();
    stubPhotoEnv();
    stubBankAccountKeys();
    vi.stubEnv("PAYMENT_GATEWAY", "");

    expect(await importEntryServer()).toBeUndefined();
  });
});

// #1452：Stripe 的 3 个必填项生产也查（PAYMENT_GATEWAY 置空时）。
describe("生产环境启动即校验 Stripe 必填项（#1452）", () => {
  it("生产缺 STRIPE_WEBHOOK_SECRET：import 即 reject，错误只点名它", async () => {
    vi.resetModules();
    vi.stubEnv("NODE_ENV", "production");
    // Web 核心配置三项（#1711）配齐：这些用例测的是别的规则，别让它们混进报错。
    stubWebCoreEnv();
    stubSmsEnv({});
    stubStripeEnv({ STRIPE_WEBHOOK_SECRET: "" });
    stubAddressEnv();
    stubTranslateEnv();
    stubPhotoEnv();
    stubBankAccountKeys();
    vi.stubEnv("PAYMENT_GATEWAY", "");

    const message = messageOf(await importEntryServer());

    expect(message).toBe(
      "外部服务配置校验不通过，拒绝启动：\n" +
        "- Stripe 配置缺：STRIPE_WEBHOOK_SECRET。开发和生产都必须配 STRIPE_SECRET_KEY、" +
        "STRIPE_PUBLISHABLE_KEY、STRIPE_WEBHOOK_SECRET（只有自动化测试用 PAYMENT_GATEWAY 选支付替身时不查）",
    );
    expect(message).not.toContain("entry-test");
  });
});

// #1380：银行账号加密密钥接进统一判定——生产加载 entry.server 时就校验，
// 不是等第一次加解密才报错。三种不能启动的配置和各自完整的报错文案。
describe("生产环境启动即校验银行账号加密密钥（#1380）", () => {
  const BAD_BANK_KEYS = [
    {
      label: "没配（空串）",
      value: "",
      problem:
        "未设置 BANK_ACCOUNT_ENCRYPTION_KEYS：生产环境必须配置银行账号加密密钥",
    },
    {
      label: "格式不对",
      value: "not-a-key",
      problem:
        "BANK_ACCOUNT_ENCRYPTION_KEYS 格式不对：第 1 项不是 <版本>:<密钥>。" +
        "应为逗号分隔的 <版本>:<32 字节 base64>，第一项是当前加密用的密钥，其余项只用于解密",
    },
    {
      label: "等于开发回退密钥",
      value: DEV_BANK_ACCOUNT_ENCRYPTION_KEYS,
      problem:
        "BANK_ACCOUNT_ENCRYPTION_KEYS 不能使用开发回退密钥：生产环境必须配置独立的银行账号加密密钥",
    },
  ];

  it.each(BAD_BANK_KEYS)(
    "生产 + BANK_ACCOUNT_ENCRYPTION_KEYS $label：import 即 reject，错误点名变量、写出原因",
    async ({ value, problem }) => {
      vi.resetModules();
      vi.stubEnv("NODE_ENV", "production");
      // Web 核心配置三项（#1711）配齐：这些用例测的是别的规则，别让它们混进报错。
      stubWebCoreEnv();
      stubSmsEnv({});
      stubStripeEnv();
      stubAddressEnv();
      stubTranslateEnv();
      stubPhotoEnv();
      vi.stubEnv("PAYMENT_GATEWAY", "");
      // 显式给坏值（空串也显式给）：已有的键不会被 startupEnv 从 .env 补成合法值。
      vi.stubEnv("BANK_ACCOUNT_ENCRYPTION_KEYS", value);

      const message = messageOf(await importEntryServer());

      expect(message).toBe(`外部服务配置校验不通过，拒绝启动：\n- ${problem}`);
      // 密钥的值不回显（空串那条没有可比的正文）。
      if (value !== "") {
        expect(message).not.toContain(value.slice(value.indexOf(":") + 1));
      }
    },
  );
});

// #901、#1454：生产环境加载 entry.server（服务启动）时就校验短信配置——
// 3 个必填的 AWS_SMS_* 缺任何一项，模块顶层直接抛错：react-router-serve 加载
// build 时进程以退出码 1 退出，不是等第一次 POST /login 组装时才 500。校验
// 并在外部服务配置的统一判定里，报错格式也是它的（整条逐字比较）。
describe("生产环境启动即校验短信配置（#901，并入统一判定 #1454）", () => {
  const REJECT_PREFIX = "外部服务配置校验不通过，拒绝启动：\n";
  /** 短信必填项的报错行（与 app/config/external-services.ts 逐字对应，这里写死）。 */
  function smsMissingRule(variable: string): string {
    return `- AWS 短信配置缺：${variable}。开发和生产都必须配 3 个必填项（AWS_SMS_ORIGINATION_IDENTITY 可选）`;
  }

  it.each(SMS_REQUIRED_ENV_VARS)(
    "缺 %s：import 即 reject，错误只点名它、不含已配变量的值",
    async (missing) => {
      vi.resetModules();
      vi.stubEnv("NODE_ENV", "production");
      // Web 核心配置三项（#1711）配齐：这些用例测的是别的规则，别让它们混进报错。
      stubWebCoreEnv();
      stubSmsEnv({ [missing]: "" });
      stubStripeEnv();
      stubAddressEnv();
      stubTranslateEnv();
      stubPhotoEnv();
      // test.env 给 Vitest 设了 PAYMENT_GATEWAY=fake（#1352）：这里测的是短信
      // 校验，先把支付替身开关置空（按没配算），不然会先被统一判定拦下。
      vi.stubEnv("PAYMENT_GATEWAY", "");
      // 同理给上生产必填的银行密钥（#1380）。
      stubBankAccountKeys();

      const message = messageOf(await importEntryServer());

      // 整条逐字比较：「缺：」后面只有这一个变量（文案末尾会提到可选的
      // AWS_SMS_ORIGINATION_IDENTITY，单查变量名查不出 missing 判断错）。
      expect(message).toBe(`${REJECT_PREFIX}${smsMissingRule(missing)}`);
      expect(message).not.toContain(CONFIGURED_MARKER);
    },
  );

  it("全不配：import 即 reject，错误按固定顺序列出 3 个必填变量", async () => {
    vi.resetModules();
    vi.stubEnv("NODE_ENV", "production");
    // Web 核心配置三项（#1711）配齐：这些用例测的是别的规则，别让它们混进报错。
    stubWebCoreEnv();
    stubSmsEnv(Object.fromEntries(SMS_REQUIRED_ENV_VARS.map((name) => [name, ""])));
    stubStripeEnv();
    stubAddressEnv();
    stubTranslateEnv();
    stubPhotoEnv();
    vi.stubEnv("PAYMENT_GATEWAY", "");
    stubBankAccountKeys();

    const message = messageOf(await importEntryServer());

    expect(message).toBe(
      REJECT_PREFIX + SMS_REQUIRED_ENV_VARS.map(smsMissingRule).join("\n"),
    );
  });

  it("3 个必填项都在、不配 origination：短信这一项不拦启动，import 成功", async () => {
    vi.resetModules();
    vi.stubEnv("NODE_ENV", "production");
    // Web 核心配置三项（#1711）配齐：这些用例测的是别的规则，别让它们混进报错。
    stubWebCoreEnv();
    stubSmsEnv({ AWS_SMS_ORIGINATION_IDENTITY: "" });
    stubStripeEnv();
    stubAddressEnv();
    stubTranslateEnv();
    stubPhotoEnv();
    vi.stubEnv("PAYMENT_GATEWAY", "");
    stubBankAccountKeys();

    expect(await importEntryServer()).toBeUndefined();
  });
});

// #1360（#1302 的 D3，ADR 0016）：地址补全的 2 个凭据开发和生产同一条
// 规则——生产加载 entry.server 时缺任何一个就抛错，没有「全不配就关闭
// 补全」的退路；PAYMENT_GATEWAY 选了支付替身时照样查。
describe("生产环境启动即校验地址补全凭据（#1360）", () => {
  const REJECT_PREFIX = "外部服务配置校验不通过，拒绝启动：\n";
  /** 地址补全凭据必填项的报错行（与 app/config/external-services.ts 逐字对应，这里写死）。 */
  function addressMissingRule(variable: string): string {
    return `- 地址补全配置缺：${variable}。开发和生产都必须配 ADDRESSFINDER_KEY、ADDRESSFINDER_SECRET`;
  }

  it.each(ADDRESS_LOOKUP_ENV_VARS)(
    "缺 %s：import 即 reject，错误只点名它、不含已配变量的值",
    async (missing) => {
      vi.resetModules();
      vi.stubEnv("NODE_ENV", "production");
      // Web 核心配置三项（#1711）配齐：这些用例测的是别的规则，别让它们混进报错。
      stubWebCoreEnv();
      stubSmsEnv({});
      stubStripeEnv();
      stubAddressEnv({ [missing]: "" });
      stubTranslateEnv();
      stubPhotoEnv();
      stubBankAccountKeys();
      vi.stubEnv("PAYMENT_GATEWAY", "");

      const message = messageOf(await importEntryServer());

      // 整条逐字比较：文案末尾两个变量名都会出现，只查变量名查不出 missing 判断错。
      expect(message).toBe(`${REJECT_PREFIX}${addressMissingRule(missing)}`);
      expect(message).not.toContain("entry-test-address");
    },
  );

  it("全不配：import 即 reject，错误按固定顺序列出 2 个凭据", async () => {
    vi.resetModules();
    vi.stubEnv("NODE_ENV", "production");
    // Web 核心配置三项（#1711）配齐：这些用例测的是别的规则，别让它们混进报错。
    stubWebCoreEnv();
    stubSmsEnv({});
    stubStripeEnv();
    stubPhotoEnv();
    stubAddressEnv(Object.fromEntries(ADDRESS_LOOKUP_ENV_VARS.map((name) => [name, ""])));
    stubTranslateEnv();
    stubBankAccountKeys();
    vi.stubEnv("PAYMENT_GATEWAY", "");

    const message = messageOf(await importEntryServer());

    expect(message).toBe(
      REJECT_PREFIX + ADDRESS_LOOKUP_ENV_VARS.map(addressMissingRule).join("\n"),
    );
  });

  it("选了支付替身（PAYMENT_GATEWAY 由 test.env 设成 fake）也照样查：import 即 reject", async () => {
    vi.resetModules();
    vi.stubEnv("NODE_ENV", "production");
    // Web 核心配置三项（#1711）配齐：这些用例测的是别的规则，别让它们混进报错。
    stubWebCoreEnv();
    stubSmsEnv({});
    stubStripeEnv();
    stubAddressEnv({ ADDRESSFINDER_SECRET: "" });
    stubTranslateEnv();
    stubPhotoEnv();
    stubBankAccountKeys();
    // 不置空 PAYMENT_GATEWAY：Vitest 的 test.env 给的是 fake。

    const message = messageOf(await importEntryServer());

    // 报错先列支付替身开关（生产不许设），再列缺的地址凭据。
    expect(message).toBe(
      "外部服务配置校验不通过，拒绝启动：\n" +
        "- 生产环境不允许设置 PAYMENT_GATEWAY：它是只给自动化测试（Vitest）用的支付替身开关，" +
        "设了任何非空值都拒绝启动。\n" +
        addressMissingRule("ADDRESSFINDER_SECRET"),
    );
  });
});

// 4 个必填的 S3_* 同理（#1357，#1302 的 D3）：照片存储没有存本地磁盘的退路，
// 开发和生产缺任何一个都在同一个启动判定里被拦下，报错整条逐字比较。
describe("生产环境启动即校验照片存储配置（#1357）", () => {
  const REJECT_PREFIX = "外部服务配置校验不通过，拒绝启动：\n";
  /** 照片必填项的报错行（与 app/config/external-services.ts 逐字对应，这里写死）。 */
  function s3MissingRule(variable: string): string {
    return `- S3 照片存储配置缺：${variable}。开发和生产都必须配 4 个必填项（S3_REGION 可选）`;
  }
  // 已配变量的值：断言报错一个都不回显（endpoint、bucket、密钥）。
  const CONFIGURED_PHOTO_VALUES = [
    "https://s3.entry-test.example",
    "entry-test-photos",
    "entry-test-key-id",
    "entry-test-secret",
  ];

  /** 本 describe 的用例只测照片存储：短信、Stripe、地址补全都配齐，支付替身开关置空，银行密钥给合法的。 */
  function stubOtherStartupConfig(): void {
    vi.stubEnv("NODE_ENV", "production");
    // Web 核心配置三项（#1711）配齐：这些用例测的是别的规则，别让它们混进报错。
    stubWebCoreEnv();
    stubSmsEnv({});
    stubStripeEnv();
    stubAddressEnv();
    stubTranslateEnv();
    // test.env 给 Vitest 设了 PAYMENT_GATEWAY=fake（#1352）：置空（按没配算），
    // 不然会先被统一判定拦下。银行密钥是生产必填（#1380）。
    vi.stubEnv("PAYMENT_GATEWAY", "");
    stubBankAccountKeys();
  }

  it.each(S3_REQUIRED_ENV_VARS)(
    "缺 %s：import 即 reject，错误只点名它、不含已配变量的值",
    async (missing) => {
      vi.resetModules();
      stubOtherStartupConfig();
      stubPhotoEnv({ [missing]: "" });

      const message = messageOf(await importEntryServer());

      // 整条逐字比较：「缺：」后面只有这一个变量（文案末尾会提到可选的
      // S3_REGION，单查变量名查不出 missing 判断错）。
      expect(message).toBe(`${REJECT_PREFIX}${s3MissingRule(missing)}`);
      for (const configuredValue of CONFIGURED_PHOTO_VALUES) {
        expect(message).not.toContain(configuredValue);
      }
    },
  );

  it("全不配：import 即 reject，错误按固定顺序列出 4 个必填变量", async () => {
    vi.resetModules();
    stubOtherStartupConfig();
    stubPhotoEnv(Object.fromEntries(S3_REQUIRED_ENV_VARS.map((name) => [name, ""])));

    const message = messageOf(await importEntryServer());

    expect(message).toBe(
      REJECT_PREFIX + S3_REQUIRED_ENV_VARS.map(s3MissingRule).join("\n"),
    );
  });

  it("4 个必填项里只有 S3_SECRET_ACCESS_KEY 是空白（按没配算）：import 即 reject，只点名它", async () => {
    vi.resetModules();
    stubOtherStartupConfig();
    stubPhotoEnv({ S3_SECRET_ACCESS_KEY: " \t " });

    const message = messageOf(await importEntryServer());

    expect(message).toBe(`${REJECT_PREFIX}${s3MissingRule("S3_SECRET_ACCESS_KEY")}`);
  });

  it("4 个必填项都在、不配 S3_REGION（可选）：照片存储这一项不拦启动，import 成功", async () => {
    vi.resetModules();
    stubOtherStartupConfig();
    stubPhotoEnv();
    vi.stubEnv("S3_REGION", "");

    expect(await importEntryServer()).toBeUndefined();
  });
});

// 翻译的 Key 同理（#1361，#1302 的 D3，ADR 0016）：没有「没配 Key 就显示
// 原文」的退路，开发和生产缺了都在同一个启动判定里被拦下；选了支付替身
// 时照样查。报错整条逐字比较。
describe("生产环境启动即校验翻译 Key（#1361）", () => {
  const REJECT_PREFIX = "外部服务配置校验不通过，拒绝启动：\n";
  /** 翻译 Key 必填项的报错行（与 app/config/external-services.ts 逐字对应，这里写死）。 */
  function translateMissingRule(): string {
    return (
      "- 翻译配置缺：GOOGLE_TRANSLATE_API_KEY。开发和生产都必须配 GOOGLE_TRANSLATE_API_KEY" +
      "（GOOGLE_TRANSLATE_API_BASE 可选）"
    );
  }

  /** 本 describe 的用例只测翻译 Key：短信、Stripe、地址补全、照片存储都配齐，银行密钥给合法的。 */
  function stubOtherStartupConfig(): void {
    vi.stubEnv("NODE_ENV", "production");
    // Web 核心配置三项（#1711）配齐：这些用例测的是别的规则，别让它们混进报错。
    stubWebCoreEnv();
    stubSmsEnv({});
    stubStripeEnv();
    stubAddressEnv();
    stubPhotoEnv();
    stubBankAccountKeys();
  }

  it.each([
    { label: "没配（空串）", value: "" },
    { label: "只有空白", value: " \t " },
  ])(
    "Key $label：import 即 reject，错误只点名变量、不含任何已配变量的值",
    async ({ value }) => {
      vi.resetModules();
      stubOtherStartupConfig();
      // test.env 给 Vitest 设了 PAYMENT_GATEWAY=fake（#1352）：置空（按没配算），
      // 不然会先被统一判定拦下。
      vi.stubEnv("PAYMENT_GATEWAY", "");
      stubTranslateEnv({ [TRANSLATE_REQUIRED_ENV_VAR]: value });

      const message = messageOf(await importEntryServer());

      // 整条逐字比较：「缺：」后面只有这一个变量。
      expect(message).toBe(`${REJECT_PREFIX}${translateMissingRule()}`);
      // 已配变量的值（都带 entry-test 前缀）一个都不回显。
      expect(message).not.toContain("entry-test");
    },
  );

  it("选了支付替身（PAYMENT_GATEWAY 由 test.env 设成 fake）也照样查：import 即 reject", async () => {
    vi.resetModules();
    stubOtherStartupConfig();
    stubTranslateEnv({ [TRANSLATE_REQUIRED_ENV_VAR]: "" });
    // 不置空 PAYMENT_GATEWAY：Vitest 的 test.env 给的是 fake。

    const message = messageOf(await importEntryServer());

    // 报错先列支付替身开关（生产不许设），再列缺的翻译 Key。
    expect(message).toBe(
      "外部服务配置校验不通过，拒绝启动：\n" +
        "- 生产环境不允许设置 PAYMENT_GATEWAY：它是只给自动化测试（Vitest）用的支付替身开关，" +
        "设了任何非空值都拒绝启动。\n" +
        translateMissingRule(),
    );
  });

  it("配上 Key、不配 GOOGLE_TRANSLATE_API_BASE（可选，走官方地址）：翻译这一项不拦启动，import 成功", async () => {
    vi.resetModules();
    stubOtherStartupConfig();
    vi.stubEnv("PAYMENT_GATEWAY", "");
    stubTranslateEnv();
    vi.stubEnv("GOOGLE_TRANSLATE_API_BASE", "");

    expect(await importEntryServer()).toBeUndefined();
  });
});

// #1711（#1422 拆 1/2）：Web 核心配置 DATABASE_URL、SESSION_SECRET、
// APP_ORIGIN——生产 Web 之前缺了照样能启动，要到第一个请求才 500；现在在
// entry.server 加载时就被统一判定拦下（web: true 才查，调度进程和 vite dev
// 不查这三项）。报错整条逐字比较、不回显值。
describe("生产环境启动即校验 Web 核心配置（#1711）", () => {
  const REJECT_PREFIX = "外部服务配置校验不通过，拒绝启动：\n";
  /** Web 核心配置的报错行（与 app/config/external-services.ts 逐字对应，这里写死）。 */
  const DATABASE_URL_MISSING_RULE =
    "- 未设置 DATABASE_URL：生产 Web 必须配置 PostgreSQL 连接串";
  const SESSION_SECRET_MISSING_RULE =
    "- 未设置 SESSION_SECRET：生产 Web 必须配置登录会话的签名密钥";
  const SESSION_SECRET_DEV_RULE =
    "- SESSION_SECRET 不能使用开发回退密钥：生产 Web 必须配置独立的签名密钥";
  const APP_ORIGIN_MISSING_RULE =
    "- 未设置 APP_ORIGIN：生产 Web 必须配置站点的公网来源，形如 https://host";
  const APP_ORIGIN_NOT_ORIGIN_RULE =
    "- APP_ORIGIN 必须是不带路径、查询或 userinfo 的 origin（形如 https://host）";

  // 已配变量的值：断言报错一个都不回显（连接串含密码、SESSION_SECRET 是密钥）。
  const CONFIGURED_WEB_CORE_VALUES = [
    "postgres://entry-test-db:entry-test-db@localhost:5432/entry-test-db",
    "entry-test-session-secret",
    "https://entry-test.example",
  ];

  /** 本 describe 的用例只测 Web 核心三项：短信、Stripe、地址补全、照片存储、翻译都配齐，支付替身开关置空，银行密钥给合法的。 */
  function stubOtherStartupConfig(): void {
    vi.stubEnv("NODE_ENV", "production");
    stubWebCoreEnv();
    stubSmsEnv({});
    stubStripeEnv();
    stubAddressEnv();
    stubTranslateEnv();
    stubPhotoEnv();
    // test.env 给 Vitest 设了 PAYMENT_GATEWAY=fake（#1352）：置空（按没配算），
    // 不然会先被统一判定拦下。银行密钥是生产必填（#1380）。
    vi.stubEnv("PAYMENT_GATEWAY", "");
    stubBankAccountKeys();
  }

  function expectNoConfiguredValues(message: string): void {
    for (const configuredValue of CONFIGURED_WEB_CORE_VALUES) {
      expect(message).not.toContain(configuredValue);
    }
  }

  it.each([
    ["没配（空串）", ""],
    ["只有空白", " \t "],
  ])(
    "缺 DATABASE_URL（%s）：import 即 reject，错误只点名它",
    async (_label, value) => {
      vi.resetModules();
      stubOtherStartupConfig();
      stubWebCoreEnv({ DATABASE_URL: value });

      const message = messageOf(await importEntryServer());

      expect(message).toBe(`${REJECT_PREFIX}${DATABASE_URL_MISSING_RULE}`);
      expectNoConfiguredValues(message);
    },
  );

  it.each([
    ["没配（空串）", ""],
    ["只有空白", " \t "],
  ])(
    "缺 SESSION_SECRET（%s）：import 即 reject，错误只点名它",
    async (_label, value) => {
      vi.resetModules();
      stubOtherStartupConfig();
      stubWebCoreEnv({ SESSION_SECRET: value });

      const message = messageOf(await importEntryServer());

      expect(message).toBe(`${REJECT_PREFIX}${SESSION_SECRET_MISSING_RULE}`);
      expectNoConfiguredValues(message);
    },
  );

  it("SESSION_SECRET 等于开发回退密钥：import 即 reject，错误点名变量、不回显值", async () => {
    vi.resetModules();
    stubOtherStartupConfig();
    stubWebCoreEnv({ SESSION_SECRET: DEV_SESSION_SECRET });

    const message = messageOf(await importEntryServer());

    expect(message).toBe(`${REJECT_PREFIX}${SESSION_SECRET_DEV_RULE}`);
    // 值不回显：报错里不能出现密钥本身。
    expect(message).not.toContain(DEV_SESSION_SECRET);
  });

  it("缺 APP_ORIGIN（空串）：import 即 reject，错误只点名它", async () => {
    vi.resetModules();
    stubOtherStartupConfig();
    stubWebCoreEnv({ APP_ORIGIN: "" });

    const message = messageOf(await importEntryServer());

    expect(message).toBe(`${REJECT_PREFIX}${APP_ORIGIN_MISSING_RULE}`);
    expectNoConfiguredValues(message);
  });

  it.each([
    ["带路径", "https://entry-test.example/jobs"],
    ["带查询", "https://entry-test.example?x=1"],
    ["带 userinfo", "https://user:pass@entry-test.example"],
    ["不是合法 URL", "entry-test.example"],
    ["只有空白", " \t "],
    ["前后带空白", " https://entry-test.example "],
  ])(
    "APP_ORIGIN %s：import 即 reject（不是纯 origin），错误不含原值",
    async (_label, value) => {
      vi.resetModules();
      stubOtherStartupConfig();
      stubWebCoreEnv({ APP_ORIGIN: value });

      const message = messageOf(await importEntryServer());

      expect(message).toBe(`${REJECT_PREFIX}${APP_ORIGIN_NOT_ORIGIN_RULE}`);
      expect(message).not.toContain(value);
      expectNoConfiguredValues(message);
    },
  );

  it("三项都配好：Web 核心配置不拦启动，import 成功", async () => {
    vi.resetModules();
    stubOtherStartupConfig();

    expect(await importEntryServer()).toBeUndefined();
  });
});
