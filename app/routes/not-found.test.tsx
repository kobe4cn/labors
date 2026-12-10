// 未匹配 URL 兜底 404 / 405 的集成测试（issue 154 打回第 1、2 条，issue 220
// 补写请求与已登录用例）：完全未匹配的 URL 也要走 root loader（界面语言生效），
// 由表末尾的 splat 路由抛 404 冒泡到 root ErrorBoundary；写请求（POST / PUT /
// DELETE）走同一条路由的 action 抛 405，action 出错时 root loader 不执行，
// 语言改从错误数据里取。createRoutesStub 的初始渲染不跑 loader，这里用
// createStaticHandler 走真实的服务端路由匹配 + loader / action 执行，再静态
// 渲染整页（root 的 Layout 输出 <html lang>）。root loader 只在带会话 cookie
// 时才连库（getCurrentUser），带会话的用例把 repository.server 换成内存 fake，
// 不需要数据库。
// Meta / Links / Scripts / ScrollRestoration 是 framework-only 组件，经典静态
// 渲染里没有框架上下文会抛错；错误页行为与它们的输出无关，mock 成空。
import { renderToStaticMarkup } from "react-dom/server";
import {
  createStaticHandler,
  createStaticRouter,
  StaticRouterProvider,
  useParams,
  useRouteError,
} from "react-router";
import type { RouteObject } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import routesConfig from "../routes";
import { InMemoryRepository } from "../core/fakes";
import { serializeLangCookie } from "../i18n/lang.server";
import App, { ErrorBoundary, Layout, loader as rootLoader } from "../root";
import NotFound, { action as notFoundAction, loader as notFoundLoader } from "./not-found";
import type { Route } from "./+types/not-found";

// 带会话 cookie 的用例（已登录 404 / 405）需要用户记录，仓库换成内存 fake
// （写法同 app/routes/lang.test.ts）。不带 cookie 的用例不会触发仓库调用。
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

vi.mock("react-router", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react-router")>();
  return {
    ...actual,
    Meta: () => null,
    Links: () => null,
    Scripts: () => null,
    ScrollRestoration: () => null,
  };
});

// 框架模式里 root ErrorBoundary 的 error / params 由框架注入
// （withErrorBoundaryProps）；经典 errorElement 里用 useRouteError /
// useParams 等价注入。Layout 包住正常渲染和错误渲染两条路径，与框架
// 服务端渲染的结构一致。
function RootBoundary() {
  return (
    <Layout>
      <ErrorBoundary error={useRouteError()} params={useParams()} />
    </Layout>
  );
}

// 与 app/routes.ts 的挂载方式一致：root 下挂一条兜底 splat（GET 走 loader 抛
// 404，写方法走 action 抛 405）。数组固定在模块顶层，query 和
// createStaticRouter 必须用同一份（组件身份变了匹配会失效）。
const ssrRoutes: RouteObject[] = [
  {
    id: "root",
    path: "/",
    loader: rootLoader,
    Component: () => (
      <Layout>
        <App />
      </Layout>
    ),
    ErrorBoundary: RootBoundary,
    children: [
      {
        id: "not-found-fallback",
        path: "*",
        Component: NotFound,
        loader: notFoundLoader,
        // action 只用 request；生成的 Route.ActionArgs 带 params["*"]，与静态
        // 路由对象的泛型 Params<string> 不兼容，这里按仓库测试惯例
        // （as Route.ActionArgs，写法同 app/routes/lang.test.ts）适配一次。
        action: ({ request }) => notFoundAction({ request } as Route.ActionArgs),
      },
    ],
  },
];

beforeEach(() => {
  state.repo = new InMemoryRepository();
});

/** 对未匹配 URL 做一次静态渲染，返回整页 HTML、状态码和 action / loader 头里的全部 Set-Cookie。 */
async function renderUnmatched(
  init?: RequestInit,
): Promise<{ html: string; status: number; setCookies: string[] }> {
  const { query } = createStaticHandler(ssrRoutes);
  const context = await query(new Request("http://x/no-such-page", init));
  if (context instanceof Response) {
    throw new Error("未匹配 URL 不应得到重定向响应");
  }
  const router = createStaticRouter(ssrRoutes, context);
  const html = renderToStaticMarkup(
    <StaticRouterProvider router={router} context={context} />,
  );
  // StaticHandlerContext 的 actionHeaders / loaderHeaders 按路由 id 分组
  // （Record<string, Headers>），Set-Cookie 可能多条，逐个收出来断言。
  const setCookies = [
    ...Object.values(context.actionHeaders),
    ...Object.values(context.loaderHeaders),
  ].flatMap((headers) => headers.getSetCookie());
  return { html, status: context.statusCode, setCookies };
}

// renderToStaticMarkup 会把文案里的单引号转义成 &#x27;，断言前还原成可读原文。
function visible(html: string): string {
  return html.replaceAll("&#x27;", "'");
}

describe("未匹配 URL 的兜底 404（跟随界面语言）", () => {
  it("带 zh-CN 偏好：中文文案、<html lang=\"zh-CN\">、状态码 404", async () => {
    const { html, status } = await renderUnmatched({
      headers: { Cookie: await serializeLangCookie("zh-CN") },
    });

    expect(status).toBe(404);
    expect(html).toContain('lang="zh-CN"');
    expect(html).toContain("页面不存在");
    expect(html).toContain("你要访问的页面不存在或已被移动。");
    expect(html).toContain("回到首页");
    expect(html).toContain('href="/"');
    expect(html).not.toContain("Page not found");
  });

  it("未登录（无偏好）：英文文案、lang=\"en\"、状态码 404", async () => {
    const { html, status } = await renderUnmatched();

    expect(status).toBe(404);
    expect(html).toContain('lang="en"');
    expect(html).toContain("Page not found");
    expect(html).toContain('href="/"');
    expect(html).not.toContain("页面不存在");
  });

  it("已登录 users.lang=zh-CN、无 lang cookie：中文 404（用户偏好优先）", async () => {
    const saved = await state.repo!.createUser({
      id: "worker-1",
      phone: "+64210000002",
      role: "worker",
      lang: "zh-CN",
    });
    const { commitLogin } = await import("../auth/session.server");
    const session = await commitLogin(new Request("http://x/"), saved.id);

    const { html, status } = await renderUnmatched({
      headers: { Cookie: session },
    });

    expect(status).toBe(404);
    expect(html).toContain('lang="zh-CN"');
    expect(html).toContain("页面不存在");
    expect(html).not.toContain("Page not found");
  });
});

describe("未匹配 URL 的写请求兜底 405（跟随界面语言）", () => {
  // 测试环境没设 APP_ORIGIN，rejectCrossSitePost 回落用 request.url 的 origin，
  // 同站 Origin 就是 http://x（真实请求里浏览器会带应用源）。
  it.each(["POST", "PUT", "DELETE"] as const)(
    "%s：405 而不是 5xx，错误页英文，没有 Set-Cookie",
    async (method) => {
      const { html, status, setCookies } = await renderUnmatched({
        method,
        headers: { Origin: "http://x" },
      });

      expect(status).toBe(405);
      expect(html).toContain('lang="en"');
      expect(visible(html)).toContain("Can't process this request");
      expect(setCookies).toEqual([]);
    },
  );

  it("已登录 users.lang=zh-CN 的同站 POST：中文文案、<html lang=\"zh-CN\">、405", async () => {
    const saved = await state.repo!.createUser({
      id: "worker-1",
      phone: "+64210000002",
      role: "worker",
      lang: "zh-CN",
    });
    const { commitLogin } = await import("../auth/session.server");
    const session = await commitLogin(new Request("http://x/"), saved.id);

    const { html, status } = await renderUnmatched({
      method: "POST",
      headers: { Cookie: session, Origin: "http://x" },
    });

    expect(status).toBe(405);
    expect(html).toContain('lang="zh-CN"');
    expect(html).toContain("无法处理这个请求");
    expect(html).toContain("这种请求方式或地址不受支持。");
    expect(html).not.toContain("Can't process this request");
  });

  it("getLang 失败（数据库不可用）：仍是 405，错误页回落英文而不是 5xx", async () => {
    // 带会话 cookie 才会让 getLang 连库（读用户记录）；签发会话后再让查询挂掉。
    const saved = await state.repo!.createUser({
      id: "worker-1",
      phone: "+64210000002",
      role: "worker",
      lang: "zh-CN",
    });
    const { commitLogin } = await import("../auth/session.server");
    const session = await commitLogin(new Request("http://x/"), saved.id);
    vi.spyOn(state.repo!, "getUser").mockRejectedValue(new Error("db down"));

    const { html, status } = await renderUnmatched({
      method: "POST",
      headers: { Cookie: session, Origin: "http://x" },
    });

    expect(status).toBe(405);
    expect(html).toContain('lang="en"');
    expect(visible(html)).toContain("Can't process this request");
  });

  it("跨站 POST：403 挡下，不带 405 错误页", async () => {
    const { status } = await renderUnmatched({
      method: "POST",
      headers: { Origin: "https://evil.example" },
    });

    expect(status).toBe(403);
  });
});

describe("路由表登记兜底 splat", () => {
  it("app/routes.ts 末尾登记 route(\"*\") 指向 not-found", () => {
    expect(routesConfig[routesConfig.length - 1]).toMatchObject({
      path: "*",
      file: "routes/not-found.tsx",
    });
  });
});
