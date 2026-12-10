import { describe, expect, it, vi } from "vitest";
import { DrizzleQueryError } from "drizzle-orm";

import { handleError } from "./entry.server";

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
