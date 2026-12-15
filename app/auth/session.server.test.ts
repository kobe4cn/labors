// 登录会话的 cookie 契约（#74）：httpOnly、sameSite=lax、生产加 secure、
// 30 天有效期；密钥取 SESSION_SECRET，生产未设时必须抛错（不静默回退）。
// repository.server 用内存 fake 替身（getCurrentUser 要查用户）；
// 用例各自 vi.resetModules + 动态 import，避免惰性单例跨用例串味。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createCookieSessionStorage } from "react-router";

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

// createdAt 由仓库记录创建时刻，sessionVersion 从 0 起由仓库递增，
// 断言以 createUser 的返回值为准。
const WORKER: Omit<User, "createdAt" | "sessionVersion"> = {
  id: "worker-1",
  phone: "+64210000002",
  role: "worker",
};

beforeEach(() => {
  state.repo = new InMemoryRepository();
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe("登录会话 cookie", () => {
  it("commitLogin 写出 labors_session：HttpOnly、SameSite=Lax、30 天 maxAge，开发环境不带 Secure", async () => {
    const { commitLogin } = await loadSessionServer();
    await state.repo!.createUser({ ...WORKER });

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
    // 空串按没配算；不 stub 成 undefined：那样会读宿主机 .env 补回真值（#1551）。
    vi.stubEnv("SESSION_SECRET", "");
    const { commitLogin } = await loadSessionServer();

    await expect(
      commitLogin(new Request("http://x/login"), "worker-1"),
    ).rejects.toThrow("SESSION_SECRET");
  });

  it("生产构建设了 SESSION_SECRET 时 cookie 带 Secure", async () => {
    vi.stubEnv("PROD", true);
    vi.stubEnv("SESSION_SECRET", "test-secret");
    const { commitLogin } = await loadSessionServer();
    await state.repo!.createUser({ ...WORKER });

    const setCookie = await commitLogin(new Request("http://x/login"), "worker-1");

    expect(setCookie).toContain("Secure");
  });

  it("NODE_ENV=production（不看构建模式）且未设 SESSION_SECRET 时抛错", async () => {
    vi.stubEnv("NODE_ENV", "production");
    // 空串按没配算；不 stub 成 undefined：那样会读宿主机 .env 补回真值（#1551）。
    vi.stubEnv("SESSION_SECRET", "");
    const { commitLogin } = await loadSessionServer();

    await expect(
      commitLogin(new Request("http://x/login"), "worker-1"),
    ).rejects.toThrow("SESSION_SECRET");
  });

  it("生产环境 SESSION_SECRET 等于开发回退值时抛错", async () => {
    vi.stubEnv("PROD", true);
    vi.stubEnv("SESSION_SECRET", "labors-dev-session-secret");
    const { commitLogin } = await loadSessionServer();

    await expect(
      commitLogin(new Request("http://x/login"), "worker-1"),
    ).rejects.toThrow("SESSION_SECRET");
  });

  it("commitLogin 用户不存在时抛错，不签发 cookie", async () => {
    const { commitLogin } = await loadSessionServer();

    await expect(
      commitLogin(new Request("http://x/login"), "missing"),
    ).rejects.toThrow(/not found/);
  });
});

describe("requireUser / requireRole / requireOperator / safeRedirectTo（#75）", () => {
  it("requireUser 未登录时 302 到 /login?redirectTo=<原路径含查询串>", async () => {
    const { requireUser } = await loadSessionServer();

    let caught: unknown;
    try {
      await requireUser(new Request("http://x/a?b=1"));
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(Response);
    const response = caught as Response;
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe(
      "/login?redirectTo=%2Fa%3Fb%3D1",
    );
  });

  // #270：未登录访问 .data（single fetch）时 redirectTo 要还原成页面地址：
  // 剥掉末尾 .data 后缀（根路径是 /_.data，规则照搬 React Router 内部的
  // getNormalizedPath）和 _routes、无值 index 等单次请求参数；index=x 是
  // 用户可见参数，保留。路径中间的 .data（/a.data/b）不剥。
  it.each([
    { requestPath: "/operator/categories.data", redirectTo: "/operator/categories" },
    {
      requestPath: "/requester/jobs.data?_routes=a,b&page=2",
      redirectTo: "/requester/jobs?page=2",
    },
    { requestPath: "/_.data", redirectTo: "/" },
    { requestPath: "/foo/_.data", redirectTo: "/foo/" },
    { requestPath: "/a?index", redirectTo: "/a" },
    { requestPath: "/a?index=x", redirectTo: "/a?index=x" },
    { requestPath: "/a?b=1", redirectTo: "/a?b=1" },
    { requestPath: "/a.data/b", redirectTo: "/a.data/b" },
  ])(
    "requireUser 未登录请求 $requestPath → redirectTo 指向页面地址 $redirectTo",
    async ({ requestPath, redirectTo }) => {
      const { requireUser } = await loadSessionServer();

      let caught: unknown;
      try {
        await requireUser(new Request(`http://x${requestPath}`));
      } catch (error) {
        caught = error;
      }

      expect(caught).toBeInstanceOf(Response);
      const response = caught as Response;
      expect(response.status).toBe(302);
      expect(response.headers.get("Location")).toBe(
        `/login?redirectTo=${encodeURIComponent(redirectTo)}`,
      );
    },
  );

  it("requireUser 已登录时返回当前用户", async () => {
    const { commitLogin, requireUser } = await loadSessionServer();
    const saved = await state.repo!.createUser({ ...WORKER });
    const setCookie = await commitLogin(new Request("http://x/login"), "worker-1");

    await expect(
      requireUser(new Request("http://x/a", { headers: { Cookie: setCookie } })),
    ).resolves.toEqual(saved);
  });

  it("requireRole 角色不符时抛出 403，角色相符时返回用户", async () => {
    const { commitLogin, requireRole } = await loadSessionServer();
    const saved = await state.repo!.createUser({ ...WORKER });
    const setCookie = await commitLogin(new Request("http://x/login"), "worker-1");
    const request = new Request("http://x/a", { headers: { Cookie: setCookie } });

    let caught: unknown;
    try {
      await requireRole(request, "requester");
    } catch (error) {
      caught = error;
    }
    expect((caught as { init?: ResponseInit }).init?.status).toBe(403);

    await expect(requireRole(request, "worker", "operator")).resolves.toEqual(
      saved,
    );
  });

  it("requireRole 未登录时同样跳登录页", async () => {
    const { requireRole } = await loadSessionServer();

    let caught: unknown;
    try {
      await requireRole(new Request("http://x/a"), "worker");
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(Response);
    expect((caught as Response).headers.get("Location")).toBe(
      "/login?redirectTo=%2Fa",
    );
  });

  it("requireOperator 未登录时同样跳登录页", async () => {
    const { requireOperator } = await loadSessionServer();

    let caught: unknown;
    try {
      await requireOperator(new Request("http://x/a"));
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(Response);
    expect((caught as Response).headers.get("Location")).toBe(
      "/login?redirectTo=%2Fa",
    );
  });

  it("requireOperator 未登录的 .data 请求：redirectTo 剥掉后缀再跳登录页（#270）", async () => {
    const { requireOperator } = await loadSessionServer();

    let caught: unknown;
    try {
      await requireOperator(
        new Request("http://x/operator/categories.data"),
      );
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(Response);
    expect((caught as Response).headers.get("Location")).toBe(
      "/login?redirectTo=%2Foperator%2Fcategories",
    );
  });

  it("requireOperator 非 Operator 抛 403，任何 Operator 无参放行（含未设权限与 general）", async () => {
    const { commitLogin, requireOperator } = await loadSessionServer();
    await state.repo!.createUser({ ...WORKER });
    const savedGeneral = await state.repo!.createUser({
      id: "operator-general",
      phone: "+64210000004",
      role: "operator",
      operatorPermission: "general",
    });
    // 不传 operatorPermission：没设权限的 Operator（按普通运营对待，#174）。
    const savedUnset = await state.repo!.createUser({
      id: "operator-unset",
      phone: "+64210000005",
      role: "operator",
    });

    let caught: unknown;
    try {
      await requireOperator(
        new Request("http://x/a", {
          headers: {
            Cookie: await commitLogin(new Request("http://x/login"), "worker-1"),
          },
        }),
      );
    } catch (error) {
      caught = error;
    }
    expect((caught as { init?: ResponseInit }).init?.status).toBe(403);

    await expect(
      requireOperator(
        new Request("http://x/a", {
          headers: {
            Cookie: await commitLogin(
              new Request("http://x/login"),
              "operator-general",
            ),
          },
        }),
      ),
    ).resolves.toEqual(savedGeneral);
    await expect(
      requireOperator(
        new Request("http://x/a", {
          headers: {
            Cookie: await commitLogin(
              new Request("http://x/login"),
              "operator-unset",
            ),
          },
        }),
      ),
    ).resolves.toEqual(savedUnset);
  });

  it("requireOperator 带 \"finance\"：未设权限与 general 的 Operator 抛 403，finance 放行", async () => {
    const { commitLogin, requireOperator } = await loadSessionServer();
    // 三个 Operator 只差 operatorPermission：安全检查逐档断言，
    // 拿掉权限判断这条就红（ADR 0006）。
    const savedGeneral = await state.repo!.createUser({
      id: "operator-general",
      phone: "+64210000004",
      role: "operator",
      operatorPermission: "general",
    });
    const savedUnset = await state.repo!.createUser({
      id: "operator-unset",
      phone: "+64210000005",
      role: "operator",
    });
    const savedFinance = await state.repo!.createUser({
      id: "operator-finance",
      phone: "+64210000006",
      role: "operator",
      operatorPermission: "finance",
    });
    const generalCookie = await commitLogin(
      new Request("http://x/login"),
      "operator-general",
    );
    const unsetCookie = await commitLogin(
      new Request("http://x/login"),
      "operator-unset",
    );
    const financeCookie = await commitLogin(
      new Request("http://x/login"),
      "operator-finance",
    );

    for (const cookie of [generalCookie, unsetCookie]) {
      let caught: unknown;
      try {
        await requireOperator(
          new Request("http://x/a", { headers: { Cookie: cookie } }),
          "finance",
        );
      } catch (error) {
        caught = error;
      }
      expect((caught as { init?: ResponseInit }).init?.status).toBe(403);
    }

    await expect(
      requireOperator(
        new Request("http://x/a", { headers: { Cookie: financeCookie } }),
        "finance",
      ),
    ).resolves.toEqual(savedFinance);
  });

  it("requireOperator 的权限参数类型只接受 \"finance\"：传 \"general\" 编译失败（#373）", async () => {
    const { requireOperator } = await loadSessionServer();
    // 纯类型用例：调用包在不会执行的函数里（未登录会产生未处理的
    // rejection），靠 @ts-expect-error 保证 "general" 这一假档位不再被
    // 接受——它等于不传，区分不出权限；拿掉类型收窄这条就红。
    const typeOnly = (request: Request) => {
      // @ts-expect-error "general" 等于不传，收窄后不再接受
      requireOperator(request, "general");
    };
    expect(typeof typeOnly).toBe("function");
  });

  it("safeRedirectTo 只放行站内路径，其余回落 /", async () => {
    const { safeRedirectTo } = await loadSessionServer();

    expect(safeRedirectTo("/x")).toBe("/x");
    expect(safeRedirectTo("/a?b=1")).toBe("/a?b=1");
    // 协议相对、反斜杠开路、绝对 URL、含反斜杠、空值、非字符串一律 /。
    expect(safeRedirectTo("//evil.com")).toBe("/");
    expect(safeRedirectTo("/\\evil.com")).toBe("/");
    expect(safeRedirectTo("\\evil.com")).toBe("/");
    expect(safeRedirectTo("/x\\y")).toBe("/");
    expect(safeRedirectTo("https://evil.com")).toBe("/");
    // 路径里的 @ 一律拒（#119）：WHATWG 里它虽不参与 host/userinfo 解析，
    // 但按票面「一律回落 /」fail-closed，也堵住 /@ 用户名一类写法的歧义。
    expect(safeRedirectTo("/@evil")).toBe("/");
    expect(safeRedirectTo("/x/@evil")).toBe("/");
    expect(safeRedirectTo("")).toBe("/");
    expect(safeRedirectTo(null)).toBe("/");
    expect(safeRedirectTo(undefined)).toBe("/");
    expect(safeRedirectTo(42)).toBe("/");
  });

  it("safeRedirectTo 拒绝夹控制字符与非 ASCII 的值，一律回落 /", async () => {
    const { safeRedirectTo } = await loadSessionServer();

    // WHATWG URL 解析会先剥掉 TAB/LF/CR："/\t/evil.com" 实际等于
    // "//evil.com"（协议相对外站），不能当站内路径放行。
    expect(safeRedirectTo("/\t/evil.com")).toBe("/");
    expect(safeRedirectTo("/\n/evil.com")).toBe("/");
    expect(safeRedirectTo("/\r/evil.com")).toBe("/");
    expect(safeRedirectTo("/\t/@evil.com")).toBe("/");
    // 其余控制字符与全角斜杠：原样写进 Location 头会让 Headers 抛
    // Invalid character（500），也要回落。
    expect(safeRedirectTo("/\u0000/x")).toBe("/");
    expect(safeRedirectTo("/\u000B/x")).toBe("/");
    expect(safeRedirectTo("/\u007F/x")).toBe("/");
    expect(safeRedirectTo("/／evil.com")).toBe("/");

    // 站内路径带查询串和 hash 时原样保留。
    expect(safeRedirectTo("/dev/ui?x=1#h")).toBe("/dev/ui?x=1#h");
  });

  it("safeRedirectTo 点段规范化后成了 //host 的值一律回落 /", async () => {
    const { safeRedirectTo } = await loadSessionServer();

    // URL 解析会先规范化点段："/..//evil.com" 解析后 pathname 是
    // "//evil.com"，写进 Location 就是协议相对外站，必须拒掉。
    expect(safeRedirectTo("/..//evil.com")).toBe("/");
    expect(safeRedirectTo("/.//evil.com")).toBe("/");
    expect(safeRedirectTo("/%2e%2e//evil.com")).toBe("/");
    expect(safeRedirectTo("/x/..//evil.com")).toBe("/");
  });
});

describe("会话过期（服务端检查 exp）", () => {
  it("签发后 29 天内仍能解析出用户，30 天后同一个 cookie 解析为 undefined", async () => {
    vi.setSystemTime(new Date("2026-12-09T08:00:00.000Z"));
    const { commitLogin, getCurrentUser } = await loadSessionServer();
    const saved = await state.repo!.createUser({ ...WORKER });
    const setCookie = await commitLogin(new Request("http://x/login"), "worker-1");

    // 第 29 天：还有效。
    vi.setSystemTime(new Date("2027-01-07T08:00:00.000Z"));
    await expect(
      getCurrentUser(new Request("http://x/", { headers: { Cookie: setCookie } })),
    ).resolves.toEqual(saved);

    // 30 天 + 2 秒：同一个 cookie 值被服务端拒绝。
    vi.setSystemTime(new Date("2027-01-08T08:00:02.000Z"));
    await expect(
      getCurrentUser(new Request("http://x/", { headers: { Cookie: setCookie } })),
    ).resolves.toBeUndefined();
  });

  it("没有 exp 的旧格式 cookie 解析为 undefined", async () => {
    const { getCurrentUser } = await loadSessionServer();
    await state.repo!.createUser({ ...WORKER });

    // 用与 session.server 相同的 cookie 配置（开发回退密钥）手工造一个
    // 只写 userId 的旧格式会话，签名能通过校验。
    const storage = createCookieSessionStorage({
      cookie: {
        name: "labors_session",
        httpOnly: true,
        sameSite: "lax",
        path: "/",
        maxAge: 30 * 24 * 60 * 60,
        secrets: ["labors-dev-session-secret"],
      },
    });
    const session = await storage.getSession();
    session.set("userId", "worker-1");
    const setCookie = await storage.commitSession(session);

    await expect(
      getCurrentUser(new Request("http://x/", { headers: { Cookie: setCookie } })),
    ).resolves.toBeUndefined();
  });

  it("有 exp 但没有 sv（版本号之前的旧格式）的 cookie 同样解析为 undefined", async () => {
    const { getCurrentUser } = await loadSessionServer();
    await state.repo!.createUser({ ...WORKER });

    // 造一个写了 userId 和 exp、但没写 sv 的旧格式会话。
    const storage = createCookieSessionStorage({
      cookie: {
        name: "labors_session",
        httpOnly: true,
        sameSite: "lax",
        path: "/",
        maxAge: 30 * 24 * 60 * 60,
        secrets: ["labors-dev-session-secret"],
      },
    });
    const session = await storage.getSession();
    session.set("userId", "worker-1");
    session.set("exp", Math.floor(Date.now() / 1000) + 60);
    const setCookie = await storage.commitSession(session);

    await expect(
      getCurrentUser(new Request("http://x/", { headers: { Cookie: setCookie } })),
    ).resolves.toBeUndefined();
  });
});

describe("会话版本号（退出后服务端作废会话，#113）", () => {
  it("destroySession 后带退出前 cookie 的 getCurrentUser 解析为 undefined（cookie 未到期也作废）", async () => {
    const { commitLogin, destroySession, getCurrentUser } = await loadSessionServer();
    await state.repo!.createUser({ ...WORKER });
    const setCookie = await commitLogin(new Request("http://x/login"), "worker-1");

    await destroySession(
      new Request("http://x/logout", { headers: { Cookie: setCookie } }),
    );

    // cookie 本身没到 exp、签名也有效，但版本号已被退出加 1，当未登录。
    await expect(
      getCurrentUser(new Request("http://x/", { headers: { Cookie: setCookie } })),
    ).resolves.toBeUndefined();
  });

  it("退出后重新登录拿到新 cookie，又能解析出用户", async () => {
    const { commitLogin, destroySession, getCurrentUser } = await loadSessionServer();
    const saved = await state.repo!.createUser({ ...WORKER });
    const oldCookie = await commitLogin(new Request("http://x/login"), "worker-1");

    await destroySession(
      new Request("http://x/logout", { headers: { Cookie: oldCookie } }),
    );
    const newCookie = await commitLogin(new Request("http://x/login"), "worker-1");

    // 重登录的 cookie 带加 1 后的版本号，与用户表一致，重新有效。
    await expect(
      getCurrentUser(new Request("http://x/", { headers: { Cookie: newCookie } })),
    ).resolves.toEqual({ ...saved, sessionVersion: 1 });
  });

  it("destroySession 只作废该用户的会话，另一个用户不受影响", async () => {
    const { commitLogin, destroySession, getCurrentUser } = await loadSessionServer();
    await state.repo!.createUser({ ...WORKER });
    const other = await state.repo!.createUser({
      id: "worker-2",
      phone: "+64210000003",
      role: "worker",
    });
    const workerCookie = await commitLogin(new Request("http://x/login"), "worker-1");
    const otherCookie = await commitLogin(new Request("http://x/login"), "worker-2");

    await destroySession(
      new Request("http://x/logout", { headers: { Cookie: workerCookie } }),
    );

    await expect(
      getCurrentUser(new Request("http://x/", { headers: { Cookie: workerCookie } })),
    ).resolves.toBeUndefined();
    await expect(
      getCurrentUser(new Request("http://x/", { headers: { Cookie: otherCookie } })),
    ).resolves.toEqual(other);
  });

  it("用已作废的旧 cookie 再 destroySession 不递增版本号：重登录的新 cookie 不被踢掉", async () => {
    const { commitLogin, destroySession, getCurrentUser } = await loadSessionServer();
    const saved = await state.repo!.createUser({ ...WORKER });
    const oldCookie = await commitLogin(new Request("http://x/login"), "worker-1");

    await destroySession(
      new Request("http://x/logout", { headers: { Cookie: oldCookie } }),
    );
    expect((await state.repo!.getUser("worker-1"))!.sessionVersion).toBe(1);

    const newCookie = await commitLogin(new Request("http://x/login"), "worker-1");

    // 拿退出前的旧 cookie（sv=0）再退出：版本号停在 1，不能把新会话踢掉，
    // 否则被盗的旧 cookie 可以在用户每次重登录后反复让他下线（PR #137 review）。
    const cleared = await destroySession(
      new Request("http://x/logout", { headers: { Cookie: oldCookie } }),
    );
    expect((await state.repo!.getUser("worker-1"))!.sessionVersion).toBe(1);
    // 不论是否递增，调用方自己的 cookie 照常清掉。
    expect(cleared).toMatch(/Max-Age=0|Expires=Thu, 01 Jan 1970/);
    await expect(
      getCurrentUser(new Request("http://x/", { headers: { Cookie: newCookie } })),
    ).resolves.toEqual({ ...saved, sessionVersion: 1 });
  });

  it("exp 已过期的 cookie 调 destroySession 不递增版本号，仍返回清掉的 Set-Cookie", async () => {
    vi.setSystemTime(new Date("2026-12-09T08:00:00.000Z"));
    const { commitLogin, destroySession } = await loadSessionServer();
    await state.repo!.createUser({ ...WORKER });
    const setCookie = await commitLogin(new Request("http://x/login"), "worker-1");

    // 30 天 + 2 秒：getCurrentUser 已当未登录，destroySession 同样不能递增。
    vi.setSystemTime(new Date("2027-01-08T08:00:02.000Z"));
    const cleared = await destroySession(
      new Request("http://x/logout", { headers: { Cookie: setCookie } }),
    );
    expect((await state.repo!.getUser("worker-1"))!.sessionVersion).toBe(0);
    expect(cleared).toMatch(/Max-Age=0|Expires=Thu, 01 Jan 1970/);
  });

  it("没有 sv 的旧格式 cookie 调 destroySession 不递增版本号", async () => {
    const { destroySession } = await loadSessionServer();
    await state.repo!.createUser({ ...WORKER });

    // 用与 session.server 相同的 cookie 配置（开发回退密钥）手工造旧格式
    // 会话：只写 userId、以及写 userId + exp 但没有 sv，签名都能通过。
    const storage = createCookieSessionStorage({
      cookie: {
        name: "labors_session",
        httpOnly: true,
        sameSite: "lax",
        path: "/",
        maxAge: 30 * 24 * 60 * 60,
        secrets: ["labors-dev-session-secret"],
      },
    });
    const sessions = [await storage.getSession(), await storage.getSession()];
    sessions[0].set("userId", "worker-1");
    sessions[1].set("userId", "worker-1");
    sessions[1].set("exp", Math.floor(Date.now() / 1000) + 60);
    for (const session of sessions) {
      const setCookie = await storage.commitSession(session);
      const cleared = await destroySession(
        new Request("http://x/logout", { headers: { Cookie: setCookie } }),
      );
      expect(cleared).toMatch(/Max-Age=0|Expires=Thu, 01 Jan 1970/);
    }
    expect((await state.repo!.getUser("worker-1"))!.sessionVersion).toBe(0);
  });
});
