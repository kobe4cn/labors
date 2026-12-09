// requireDev 的生产保护契约（#76 从 dev-session.server 搬来）：生产构建
// 或生产模式下 /dev/* 一律 404。判断用 isProduction()（app/env.server），
// 构建不是 production 模式时运行时 NODE_ENV 也生效。
import { afterEach, describe, expect, it, vi } from "vitest";

import { requireDev } from "./dev-guard.server";

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("requireDev", () => {
  it("生产构建下抛出 status 404", () => {
    vi.stubEnv("PROD", true);

    let caught: unknown;
    try {
      requireDev();
    } catch (error) {
      caught = error;
    }

    expect(caught).not.toBeUndefined();
    expect((caught as { init?: ResponseInit }).init?.status).toBe(404);
  });

  it("生产模式（NODE_ENV=production）下也抛出 status 404", () => {
    vi.stubEnv("NODE_ENV", "production");

    let caught: unknown;
    try {
      requireDev();
    } catch (error) {
      caught = error;
    }

    expect(caught).not.toBeUndefined();
    expect((caught as { init?: ResponseInit }).init?.status).toBe(404);
  });

  it("开发构建下不抛出", () => {
    expect(() => requireDev()).not.toThrow();
  });
});
