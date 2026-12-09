import { afterEach, describe, expect, it, vi } from "vitest";

import { closeServerRepository, getServerRepository } from "./repository.server";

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