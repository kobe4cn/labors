// 登录会话的 cookie 契约（#74）：httpOnly、sameSite=lax、生产加 secure、
// 30 天有效期；密钥取 SESSION_SECRET，生产未设时必须抛错（不静默回退）。
// repository.server 用内存 fake 替身（getCurrentUser 要查用户）；
// 用例各自 vi.resetModules + 动态 import，避免惰性单例跨用例串味。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { InMemoryRepository } from "../core/fakes";
import type { User } from "../core/ports";

const state = vi.hoisted(() => ({
  repo: undefined as InMemoryRepository | undefined,
}));

vi.mock("../db/repository.server", async () => {
  const { InMemoryRepository } = await import("../core/fakes");
  return {
    getServerRepository: () => (state.repo ??= new InMemoryRepository()),
    closeServerRepository: async () => {},
  };
});

async function loadSessionServer() {
  vi.resetModules();
  return await import("./session.server");
}

// createdAt 由仓库记录创建时刻，断言以 createUser 的返回值为准。
const WORKER: Omit<User, "createdAt"> = {
  id: "worker-1",
  phone: "+64210000002",
  role: "worker",
};

beforeEach(() => {
  state.repo = new InMemoryRepository();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("登录会话 cookie", () => {
  it("commitLogin 写出 labors_session：HttpOnly、SameSite=Lax、30 天 maxAge，开发环境不带 Secure", async () => {
    const { commitLogin } = await loadSessionServer();

    const setCookie = await commitLogin(new Request("http://x/login"), "worker-1");

    expect(setCookie).toContain("labors_session=");
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("SameSite=Lax");
    expect(setCookie).toContain("Max-Age=2592000");
    expect(setCookie).not.toContain("Secure");
  });

  it("getCurrentUser 凭 cookie 找回用户，无 cookie 时返回 undefined", async () => {
    const { commitLogin, getCurrentUser } = await loadSessionServer();
    const saved = await state.repo!.createUser({ ...WORKER });

    const setCookie = await commitLogin(new Request("http://x/login"), "worker-1");
    const request = new Request("http://x/", { headers: { Cookie: setCookie } });
    await expect(getCurrentUser(request)).resolves.toEqual(saved);

    await expect(getCurrentUser(new Request("http://x/"))).resolves.toBeUndefined();
  });

  it("destroySession 返回清掉 labors_session 的 Set-Cookie", async () => {
    const { commitLogin, destroySession, getCurrentUser } = await loadSessionServer();
    await state.repo!.createUser({ ...WORKER });

    const setCookie = await commitLogin(new Request("http://x/login"), "worker-1");
    const cleared = await destroySession(
      new Request("http://x/logout", { headers: { Cookie: setCookie } }),
    );

    expect(cleared).toContain("labors_session=");
    expect(cleared).toMatch(/Max-Age=0|Expires=Thu, 01 Jan 1970/);
    const request = new Request("http://x/", { headers: { Cookie: cleared } });
    await expect(getCurrentUser(request)).resolves.toBeUndefined();
  });

  it("生产构建且未设 SESSION_SECRET 时抛错", async () => {
    vi.stubEnv("PROD", true);
    vi.stubEnv("SESSION_SECRET", undefined);
    const { commitLogin } = await loadSessionServer();

    await expect(
      commitLogin(new Request("http://x/login"), "worker-1"),
    ).rejects.toThrow("SESSION_SECRET");
  });

  it("生产构建设了 SESSION_SECRET 时 cookie 带 Secure", async () => {
    vi.stubEnv("PROD", true);
    vi.stubEnv("SESSION_SECRET", "test-secret");
    const { commitLogin } = await loadSessionServer();

    const setCookie = await commitLogin(new Request("http://x/login"), "worker-1");

    expect(setCookie).toContain("Secure");
  });
});
