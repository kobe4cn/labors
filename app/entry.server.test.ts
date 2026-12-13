import { afterEach, describe, expect, it, vi } from "vitest";
import { DrizzleQueryError } from "drizzle-orm";

import { handleError } from "./entry.server";
import { SMS_ENV_VARS } from "./sms/sms-sender.server";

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

// #901：生产环境加载 entry.server（服务启动）时就校验短信配置：4 个
// AWS_SMS_* 缺任何一项，模块顶层直接抛错——react-router-serve 加载 build
// 时进程以退出码 1 退出，不是等第一次 POST /login 组装时才 500。用
// resetModules + 动态 import 重放「进程启动加载 entry.server」这一步。
describe("生产环境启动即校验短信配置（#901）", () => {
  // 已配变量的标记值：断言错误信息不回显任何变量的值（凭据不进日志）。
  const CONFIGURED_MARKER = "entry-test-configured";

  // 4 个变量都 stub 成非 undefined：留 undefined 时 getServerSmsSender 会
  // 去读宿主机 .env（"" 空串按「没配」处理），写法同
  // app/sms/sms-sender.server.test.ts 的 stubEmptySmsEnv。
  function stubSmsEnv(missing: Record<string, string>): void {
    for (const name of SMS_ENV_VARS) {
      vi.stubEnv(name, missing[name] ?? CONFIGURED_MARKER);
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

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it("缺一项：import 即 reject，错误含缺的变量名、不含已配变量的值", async () => {
    vi.resetModules();
    vi.stubEnv("NODE_ENV", "production");
    stubSmsEnv({ AWS_SMS_SECRET_ACCESS_KEY: "" });

    const caught = await importEntryServer();

    expect(caught).toBeInstanceOf(Error);
    const message = (caught as Error).message;
    // 「缺：」后面的列表只能是这一个变量（文案末尾会列出全部 4 个变量名，
    // 单查变量名查不出 missing 判断错）。
    expect(message).toContain("缺：AWS_SMS_SECRET_ACCESS_KEY。");
    expect(message).not.toContain(CONFIGURED_MARKER);
  });

  it("全不配：import 即 reject，错误列出 4 个变量名", async () => {
    vi.resetModules();
    vi.stubEnv("NODE_ENV", "production");
    const allEmpty = Object.fromEntries(SMS_ENV_VARS.map((name) => [name, ""]));
    stubSmsEnv(allEmpty);

    const caught = await importEntryServer();

    expect(caught).toBeInstanceOf(Error);
    const message = (caught as Error).message;
    expect(message).toContain(
      "缺：AWS_SMS_REGION, AWS_SMS_ACCESS_KEY_ID, "
        + "AWS_SMS_SECRET_ACCESS_KEY, AWS_SMS_ORIGINATION_IDENTITY。",
    );
  });
});
