import { afterEach, describe, expect, it, vi } from "vitest";

import {
  closeServerRepository,
  createServerPool,
  getServerRepository,
} from "./repository.server";

afterEach(async () => {
  vi.unstubAllEnvs();
  await closeServerRepository();
});

describe("getServerRepository", () => {
  // 只在未设置（undefined）时才读 .env，所以空字符串不会被本地 .env 反向覆盖。
  it("DATABASE_URL 为空字符串时抛错，信息写明要设置 DATABASE_URL 并先跑 db:migrate", () => {
    vi.stubEnv("DATABASE_URL", "");

    let caught: unknown;
    try {
      getServerRepository();
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(Error);
    const message = (caught as Error).message;
    expect(message).toContain("DATABASE_URL");
    expect(message).toContain("db:migrate");
  });
});

describe("createServerPool", () => {
  it("连不上数据库时查询在超时内 reject（不挂起），之后仍能关池", async () => {
    // 端口 1 上没有服务，连接被立刻拒绝；如果取连接的超时失效或没设，
    // 本用例会因 Vitest 默认的 5 秒测试超时变红。
    const pool = createServerPool("postgres://u:p@127.0.0.1:1/x");
    await expect(pool.query("SELECT 1")).rejects.toThrow();
    await pool.end();
  });

  // #257：err.code 缺省时不再显示「unknown」加「空闲连接被服务端断开」
  // 这种误导性组合（pg 的 error 事件不保证有 code，也不全是空闲连接断开）。
  it("池 error 事件：错误没有 code 时用中性文案，不出现 unknown，不断言空闲连接断开", async () => {
    // vite.config.ts 设了 disableConsoleIntercept: true，spy 要换成空实现
    // 并在结束时恢复，否则错误输出混进 Vitest 自己的报告。
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const pool = createServerPool("postgres://u:p@127.0.0.1:1/x");
    try {
      pool.emit("error", new Error("boom"));

      expect(errorSpy).toHaveBeenCalledTimes(1);
      const logged = errorSpy.mock.calls
        .map((call) => call.map(String).join(" "))
        .join("\n");
      expect(logged).toContain("boom");
      expect(logged).not.toContain("unknown");
      expect(logged).not.toContain("空闲连接被服务端断开");
    } finally {
      errorSpy.mockRestore();
      await pool.end();
    }
  });

  it("池 error 事件：错误带 code 时日志含该 code", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const pool = createServerPool("postgres://u:p@127.0.0.1:1/x");
    try {
      pool.emit(
        "error",
        Object.assign(
          new Error("terminating connection due to administrator command"),
          { code: "57P01" },
        ),
      );

      const logged = errorSpy.mock.calls
        .map((call) => call.map(String).join(" "))
        .join("\n");
      expect(logged).toContain("57P01");
      expect(logged).toContain("terminating connection");
    } finally {
      errorSpy.mockRestore();
      await pool.end();
    }
  });
});
