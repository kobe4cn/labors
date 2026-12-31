// /logout 的 loader / action 契约（#219）：GET 重定向到首页 `/`，不登出
// ——响应不带 Set-Cookie，带会话 cookie 时会话仍然有效（POST 之外的请求
// 不能作废会话）；POST：同站作废会话并 302 跳首页 `/`（#1525 起不再跳
// /login），跨站 Origin POST 400、不碰 cookie（资源路由的拒绝码，见
// app/http.server；外站 Referer 等拿不到同源证据的仍 403）。走公开接口
// 直接调导出的 loader / action；loader 不碰
// 库，POST 用例要签会话、要验证会话是否仍有效，repository.server 换
// 内存 fake（写法同 app/routes/lang.test.ts）。
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { Route } from "./+types/logout";
import { InMemoryRepository } from "../core/fakes";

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

async function loadRoute() {
  vi.resetModules();
  const logout = await import("./logout");
  const { commitLogin, getCurrentUser } = await import("../auth/session.server");
  return { logout, commitLogin, getCurrentUser };
}

/** 直接调 loader，拿它 throw 出来的 Response（写法同 login.test.ts）。 */
async function catchLoaderThrow(
  run: () => Promise<unknown>,
): Promise<Response> {
  let caught: unknown;
  try {
    await run();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(Response);
  return caught as Response;
}

function getLogout(cookie?: string): Route.LoaderArgs {
  return {
    request: new Request("http://x/logout", {
      headers: cookie ? { Cookie: cookie } : {},
    }),
    params: {},
    context: {},
  } as Route.LoaderArgs;
}

function postLogout(headers: Record<string, string> = {}): Route.ActionArgs {
  return {
    request: new Request("http://x/logout", {
      method: "POST",
      body: new URLSearchParams(),
      headers,
    }),
    params: {},
    context: {},
  } as Route.ActionArgs;
}

beforeEach(() => {
  state.repo = new InMemoryRepository();
});

describe("/logout loader：GET 重定向到首页", () => {
  it("GET：302 到 /，没有 Set-Cookie", async () => {
    const { logout } = await loadRoute();

    const response = await catchLoaderThrow(() => logout.loader(getLogout()));

    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe("/");
    expect(response.headers.get("Set-Cookie")).toBeNull();
  });

  it("带会话 cookie GET：会话仍然有效（GET 不登出）", async () => {
    const { logout, commitLogin, getCurrentUser } = await loadRoute();
    const saved = await state.repo!.createUser({
      id: "worker-1",
      phone: "+64210000002",
      role: "worker",
    });
    const cookie = await commitLogin(new Request("http://x/"), saved.id);

    const response = await catchLoaderThrow(() =>
      logout.loader(getLogout(cookie)),
    );

    expect(response.status).toBe(302);
    expect(response.headers.get("Set-Cookie")).toBeNull();
    // 会话没被 GET 作废：同一枚 cookie 仍能取到用户。
    expect(
      (await getCurrentUser(new Request("http://x/", { headers: { Cookie: cookie } })))?.id,
    ).toBe(saved.id);
  });
});

describe("/logout action：POST 登出", () => {
  it("同站 POST：302 到 /，Set-Cookie 清会话", async () => {
    const { logout, commitLogin, getCurrentUser } = await loadRoute();
    const saved = await state.repo!.createUser({
      id: "worker-1",
      phone: "+64210000002",
      role: "worker",
    });
    const cookie = await commitLogin(new Request("http://x/"), saved.id);

    const response = (await logout.action(
      postLogout({ Cookie: cookie, Origin: "http://x" }),
    )) as Response;

    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe("/");
    const setCookie = response.headers.get("Set-Cookie")!;
    expect(setCookie).toContain("labors_session=");
    // 旧 cookie 作废：版本号已递增，取不到用户。
    expect(
      await getCurrentUser(new Request("http://x/", { headers: { Cookie: cookie } })),
    ).toBeUndefined();
  });

  // 跨站 Origin 的拒绝码是 400：资源路由与 React Router 对 UI 路由 action
  // 的 CSRF 检查回 400 一致（app/http.server、#3632）。
  it.each(["https://evil.example", "null"])(
    "跨站 Origin %s：400，没有 Set-Cookie，会话没被点掉",
    async (origin) => {
      const { logout, commitLogin, getCurrentUser } = await loadRoute();
      const saved = await state.repo!.createUser({
        id: "worker-1",
        phone: "+64210000002",
        role: "worker",
      });
      const cookie = await commitLogin(new Request("http://x/"), saved.id);

      const rejected = (await logout.action(
        postLogout({ Cookie: cookie, Origin: origin }),
      )) as Response;

      expect(rejected.status).toBe(400);
      expect(rejected.headers.get("Set-Cookie")).toBeNull();
      expect(
        (await getCurrentUser(new Request("http://x/", { headers: { Cookie: cookie } })))?.id,
      ).toBe(saved.id);
    },
  );

  it("外站 Referer、无 Origin：仍 403，没有 Set-Cookie，会话没被点掉", async () => {
    const { logout, commitLogin, getCurrentUser } = await loadRoute();
    const saved = await state.repo!.createUser({
      id: "worker-1",
      phone: "+64210000002",
      role: "worker",
    });
    const cookie = await commitLogin(new Request("http://x/"), saved.id);

    // 外站 Referer 属「拿不到同源证据」，不随 crossOriginStatus 放宽成 400。
    const rejected = (await logout.action(
      postLogout({ Cookie: cookie, Referer: "https://evil.example/page" }),
    )) as Response;

    expect(rejected.status).toBe(403);
    expect(rejected.headers.get("Set-Cookie")).toBeNull();
    expect(
      (await getCurrentUser(new Request("http://x/", { headers: { Cookie: cookie } })))?.id,
    ).toBe(saved.id);
  });
});