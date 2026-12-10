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
});
