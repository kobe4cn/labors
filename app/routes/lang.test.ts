// /lang 的 action 契约（#76）：切换界面语言——已登录写 users.lang（换浏览器
// 登录仍生效），未登录只写 lang cookie；跳回 redirectTo 只放行站内路径；
// 跨站 Origin POST 400、不写库不写 cookie（资源路由的拒绝码，见
// app/http.server；外站 Referer 等拿不到同源证据的仍 403）。走公开的表单
// 接口，不连 PostgreSQL——repository.server 换成内存 fake（写法同
// app/routes/login.test.ts）。
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { Route } from "./+types/lang";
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
  const lang = await import("./lang");
  const { commitLogin } = await import("../auth/session.server");
  return { lang, commitLogin };
}

// body 收宽到 BodyInit：除了表单，还要能发畸形请求体的原始字节（#326）。
// 默认带同站 Origin：#1067 起无 Origin/Referer 的 POST 会被 403，正常路径
// 的用例不该撞上它。
function postForm(
  body: BodyInit,
  headers: Record<string, string> = {},
): Route.ActionArgs {
  return {
    request: new Request("http://x/lang", {
      method: "POST",
      body,
      headers: { Origin: "http://x", ...headers },
    }),
    params: {},
    context: {},
  } as Route.ActionArgs;
}

beforeEach(() => {
  state.repo = new InMemoryRepository();
});

describe("/lang action：保存语言偏好", () => {
  it("未登录 POST：302 跳回 redirectTo，写 lang cookie，不动库", async () => {
    const { lang } = await loadRoute();
    const saved = await state.repo!.createUser({
      id: "worker-1",
      phone: "+64210000002",
      role: "worker",
    });

    const response = (await lang.action(
      postForm(
        new URLSearchParams({ lang: "zh-CN", redirectTo: "/login" }),
      ),
    )) as Response;

    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe("/login");
    const setCookie = response.headers.get("Set-Cookie")!;
    expect(setCookie).toContain("lang=");
    expect(setCookie).toContain("HttpOnly");
    // 未登录不碰用户记录。
    expect((await state.repo!.getUser(saved.id))?.lang).toBeUndefined();
  });

  it("已登录 POST：写 users.lang，也写 lang cookie", async () => {
    const { lang, commitLogin } = await loadRoute();
    const saved = await state.repo!.createUser({
      id: "worker-1",
      phone: "+64210000002",
      role: "worker",
    });
    const session = await commitLogin(new Request("http://x/"), saved.id);

    const response = (await lang.action(
      postForm(new URLSearchParams({ lang: "zh-CN", redirectTo: "/" }), {
        Cookie: session,
      }),
    )) as Response;

    expect(response.status).toBe(302);
    expect((await state.repo!.getUser(saved.id))?.lang).toBe("zh-CN");
    expect(response.headers.get("Set-Cookie")).toContain("lang=");
  });

  // zh-TW 已删除（#584 2/2）：POST /lang 提交它按非法语言处理，和其他
  // 非法值一样回落 en，不 500。
  it("已登录 POST zh-TW：按非法值回落 en", async () => {
    const { lang, commitLogin } = await loadRoute();
    const saved = await state.repo!.createUser({
      id: "worker-1",
      phone: "+64210000002",
      role: "worker",
    });
    const session = await commitLogin(new Request("http://x/"), saved.id);

    const response = (await lang.action(
      postForm(new URLSearchParams({ lang: "zh-TW", redirectTo: "/" }), {
        Cookie: session,
      }),
    )) as Response;

    expect(response.status).toBe(302);
    expect((await state.repo!.getUser(saved.id))?.lang).toBe("en");
    // 回落的 en 也会写进 cookie。
    const setCookie = response.headers.get("Set-Cookie")!;
    const { getLang } = await import("../i18n/lang.server");
    expect(
      await getLang(
        new Request("http://x/", { headers: { Cookie: setCookie } }),
      ),
    ).toBe("en");
  });

  it("不受支持的 lang 值：回落 en", async () => {
    const { lang } = await loadRoute();

    const response = (await lang.action(
      postForm(new URLSearchParams({ lang: "fr", redirectTo: "/" })),
    )) as Response;

    expect(response.status).toBe(302);
    expect(
      (await state.repo!.getUser("worker-1"))?.lang,
    ).toBeUndefined();
    // 回落的 en 也会写进 cookie。
    const setCookie = response.headers.get("Set-Cookie")!;
    const { getLang } = await import("../i18n/lang.server");
    expect(await getLang(new Request("http://x/", {
      headers: { Cookie: setCookie },
    }))).toBe("en");
  });
});

describe("/lang action：redirectTo 只放行站内路径", () => {
  it.each([
    ["//evil.com", "/"],
    ["/\\evil.com", "/"],
    ["https://evil.com", "/"],
    ["", "/"],
  ])("redirectTo=%j 回落 /", async (submitted, expected) => {
    const { lang } = await loadRoute();

    const response = (await lang.action(
      postForm(new URLSearchParams({ lang: "zh-CN", redirectTo: submitted })),
    )) as Response;

    expect(response.headers.get("Location")).toBe(expected);
  });

  it("站内路径带 search 原样保留", async () => {
    const { lang } = await loadRoute();

    const response = (await lang.action(
      postForm(
        new URLSearchParams({ lang: "zh-CN", redirectTo: "/login?step=code" }),
      ),
    )) as Response;

    expect(response.headers.get("Location")).toBe("/login?step=code");
  });

  // PROJECT.md 恶意输入要求：TAB/LF/CR 会被浏览器从 Location 里剥掉，等于
  // 协议相对外站；全角斜杠、点段规范化后成 //host 的写法同理。这些变体都要
  // 回落 /，而且语言偏好照常保存（不能因为跳转目标非法就不写 cookie）。
  it.each([
    ["/\t/evil.com"],
    ["/\n/evil.com"],
    ["/\r/evil.com"],
    ["/..//evil.com"],
    ["/／evil.com"],
    ["//evil.com"],
  ])("redirectTo=%j：302 回落 /，照常写 lang cookie", async (submitted) => {
    const { lang } = await loadRoute();

    const response = (await lang.action(
      postForm(new URLSearchParams({ lang: "zh-CN", redirectTo: submitted })),
    )) as Response;

    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe("/");
    expect(response.headers.get("Set-Cookie")).toContain("lang=");
  });

  it("已登录 POST 非法 redirectTo：仍写 users.lang 并 302 回落 /", async () => {
    const { lang, commitLogin } = await loadRoute();
    const saved = await state.repo!.createUser({
      id: "worker-1",
      phone: "+64210000002",
      role: "worker",
    });
    const session = await commitLogin(new Request("http://x/"), saved.id);

    const response = (await lang.action(
      postForm(new URLSearchParams({ lang: "zh-CN", redirectTo: "/\t/evil.com" }), {
        Cookie: session,
      }),
    )) as Response;

    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe("/");
    expect((await state.repo!.getUser(saved.id))?.lang).toBe("zh-CN");
    expect(response.headers.get("Set-Cookie")).toContain("lang=");
  });
});

describe("/lang action：跨站防护", () => {
  // 跨站 Origin 的拒绝码是 400：资源路由与 React Router 对 UI 路由 action
  // 的 CSRF 检查回 400 一致（app/http.server、#3632）。
  it.each(["https://evil.example", "null"])(
    "跨站 Origin %s：400，没有 Set-Cookie，也不写库",
    async (origin) => {
      const { lang, commitLogin } = await loadRoute();
      const saved = await state.repo!.createUser({
        id: "worker-1",
        phone: "+64210000002",
        role: "worker",
      });
      const session = await commitLogin(new Request("http://x/"), saved.id);

      const rejected = (await lang.action(
        postForm(new URLSearchParams({ lang: "zh-CN", redirectTo: "/" }), {
          Cookie: session,
          Origin: origin,
        }),
      )) as Response;

      expect(rejected.status).toBe(400);
      expect(rejected.headers.get("Set-Cookie")).toBeNull();
      expect((await state.repo!.getUser(saved.id))?.lang).toBeUndefined();
    },
  );

  it("外站 Referer、无 Origin：仍 403，没有 Set-Cookie，也不写库", async () => {
    const { lang, commitLogin } = await loadRoute();
    const saved = await state.repo!.createUser({
      id: "worker-1",
      phone: "+64210000002",
      role: "worker",
    });
    const session = await commitLogin(new Request("http://x/"), saved.id);

    // 外站 Referer 属「拿不到同源证据」，不随 crossOriginStatus 放宽成 400。
    // postForm 默认带同站 Origin，这里手工构造不带 Origin 的请求。
    const rejected = (await lang.action(
      {
        request: new Request("http://x/lang", {
          method: "POST",
          body: new URLSearchParams({ lang: "zh-CN", redirectTo: "/" }),
          headers: { Cookie: session, Referer: "https://evil.example/page" },
        }),
        params: {},
        context: {},
      } as Route.ActionArgs,
    )) as Response;

    expect(rejected.status).toBe(403);
    expect(rejected.headers.get("Set-Cookie")).toBeNull();
    expect((await state.repo!.getUser(saved.id))?.lang).toBeUndefined();
  });

  it("同站 Origin 照常：302 写 cookie 写库", async () => {
    const { lang, commitLogin } = await loadRoute();
    const saved = await state.repo!.createUser({
      id: "worker-1",
      phone: "+64210000002",
      role: "worker",
    });
    const session = await commitLogin(new Request("http://x/"), saved.id);

    const allowed = (await lang.action(
      postForm(new URLSearchParams({ lang: "zh-CN", redirectTo: "/" }), {
        Cookie: session,
        Origin: "http://x",
      }),
    )) as Response;

    expect(allowed.status).toBe(302);
    expect((await state.repo!.getUser(saved.id))?.lang).toBe("zh-CN");
    expect(allowed.headers.get("Set-Cookie")).toContain("lang=");
  });
});

describe("/lang action：畸形请求体（#326）", () => {
  /** action 抛出的 400 捕下来，返回抛出的值。 */
  async function catchThrown(fn: () => Promise<unknown>): Promise<unknown> {
    let caught: unknown;
    try {
      await fn();
    } catch (error) {
      caught = error;
    }
    return caught;
  }

  it("Content-Type: application/json：400，不写库也不写 cookie", async () => {
    const { lang } = await loadRoute();

    const caught = await catchThrown(() =>
      lang.action(
        postForm('{"lang":"zh-CN"}', { "Content-Type": "application/json" }),
      ),
    );

    expect((caught as { init?: ResponseInit }).init?.status).toBe(400);
    // /lang 是 resource route：抛出的 4xx 原样返回，不走 root ErrorBoundary。
    expect((await state.repo!.getUser("worker-1"))?.lang).toBeUndefined();
  });
});
