// 未匹配 URL 兜底 404 的集成测试（issue 154 打回第 1、2 条）：完全未匹配的 URL
// 也要走 root loader（界面语言生效），由表末尾的 splat 路由抛 404 冒泡到
// root ErrorBoundary。createRoutesStub 的初始渲染不跑 loader，这里用
// createStaticHandler 走真实的服务端路由匹配 + loader 执行，再静态渲染整页
// （root 的 Layout 输出 <html lang>）。root loader 只在带会话 cookie 时才连库
// （getCurrentUser），这里不带会话 cookie，不需要数据库。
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
import { describe, expect, it, vi } from "vitest";

import routesConfig from "../routes";
import { serializeLangCookie } from "../i18n/lang.server";
import App, { ErrorBoundary, Layout, loader as rootLoader } from "../root";
import NotFound, { loader as notFoundLoader } from "./not-found";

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

// 与 app/routes.ts 的挂载方式一致：root 下挂一条兜底 splat。数组固定在模块
// 顶层，query 和 createStaticRouter 必须用同一份（组件身份变了匹配会失效）。
const ssrRoutes = [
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
      { id: "not-found-fallback", path: "*", Component: NotFound, loader: notFoundLoader },
    ],
  },
];

/** 对未匹配 URL 做一次服务端渲染，返回整页 HTML 和响应状态码。 */
async function renderUnmatched(
  cookie?: string,
): Promise<{ html: string; status: number }> {
  const { query } = createStaticHandler(ssrRoutes);
  const context = await query(
    new Request("http://x/no-such-page", {
      headers: cookie === undefined ? {} : { Cookie: cookie },
    }),
  );
  if (context instanceof Response) {
    throw new Error("未匹配 URL 不应得到重定向响应");
  }
  const router = createStaticRouter(ssrRoutes, context);
  const html = renderToStaticMarkup(
    <StaticRouterProvider router={router} context={context} />,
  );
  return { html, status: context.statusCode };
}

describe("未匹配 URL 的兜底 404（跟随界面语言）", () => {
  it("带 zh-CN 偏好：中文文案、<html lang=\"zh-CN\">、状态码 404", async () => {
    const { html, status } = await renderUnmatched(
      await serializeLangCookie("zh-CN"),
    );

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
});

describe("路由表登记兜底 splat", () => {
  it("app/routes.ts 末尾登记 route(\"*\") 指向 not-found", () => {
    expect(routesConfig[routesConfig.length - 1]).toMatchObject({
      path: "*",
      file: "routes/not-found.tsx",
    });
  });
});
