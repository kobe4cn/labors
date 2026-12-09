import {
  Form,
  isRouteErrorResponse,
  Links,
  Meta,
  Outlet,
  Scripts,
  ScrollRestoration,
  useLocation,
  useRouteLoaderData,
} from "react-router";

import type { Route } from "./+types/root";
import { SUPPORTED_LANGS, t, type Lang } from "./i18n";
import { getLang } from "./i18n/lang.server";
import { Button } from "./ui/button";
// Inter 自托管（沙箱和国内网络都连不上 Google Fonts），字体族名为 "Inter Variable"。
import "@fontsource-variable/inter";
import "./app.css";

export async function loader({ request }: Route.LoaderArgs) {
  // 界面语言来自用户偏好 / lang cookie（#76），不再依赖开发会话。
  return { lang: await getLang(request) };
}

// 语言切换器条（#76）：POST 到 /lang 保存偏好（已登录写 users.lang，未登录
// 写 lang cookie），跳回当前页。生产环境也显示，不依赖开发会话；角色页面
// 做出顶栏入口（MASTER.md 第 4 节）前的全局过渡方案。可点元素 ≥ 44px（#52）。
function LanguageSwitcher({ lang }: { lang: Lang }) {
  const { pathname, search } = useLocation();
  return (
    <Form
      method="post"
      action="/lang"
      className="flex flex-none items-center justify-end gap-3 bg-muted px-4 py-1.5"
    >
      <input type="hidden" name="redirectTo" value={`${pathname}${search}`} />
      <label
        htmlFor="lang"
        className="text-sm text-muted-foreground"
      >
        {t(lang, "common.switcher.lang")}
      </label>
      <select
        id="lang"
        name="lang"
        defaultValue={lang}
        className="min-h-11 cursor-pointer rounded-control border border-input bg-card px-3 text-sm text-foreground"
      >
        {SUPPORTED_LANGS.map((supported) => (
          <option key={supported} value={supported}>
            {t(lang, `common.lang.${supported}`)}
          </option>
        ))}
      </select>
      <Button type="submit" variant="secondary">
        {t(lang, "common.switcher.submit")}
      </Button>
    </Form>
  );
}

export function Layout({ children }: { children: React.ReactNode }) {
  // 出错页拿不到 root loader 数据时默认英文。
  const root = useRouteLoaderData<typeof loader>("root");
  const lang = root?.lang ?? "en";

  return (
    <html lang={lang}>
      <head>
        <meta charSet="utf-8" />
        <meta
          name="viewport"
          content="width=device-width, initial-scale=1, viewport-fit=cover"
        />
        <Meta />
        <Links />
      </head>
      <body className="flex h-dvh flex-col">
        {/* 语言切换不依赖开发会话，生产环境也显示（#76）。 */}
        <LanguageSwitcher lang={lang} />
        {/* 高度链（150）：body 占满动态视口、语言条 flex-none 固定高，
            页面内容放进占满剩余高度的包裹层里单独滚动，外壳的 h-full 因此
            落在「视口减语言条」上，底部 TabBar 贴视口底部。 */}
        <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
          {children}
        </div>
        <ScrollRestoration />
        <Scripts />
      </body>
    </html>
  );
}

export default function App() {
  return <Outlet />;
}

export function ErrorBoundary({ error }: Route.ErrorBoundaryProps) {
  let message = "Oops!";
  let details = "An unexpected error occurred.";
  let stack: string | undefined;

  if (isRouteErrorResponse(error)) {
    message = error.status === 404 ? "404" : "Error";
    details =
      error.status === 404
        ? "The requested page could not be found."
        : error.statusText || details;
  } else if (import.meta.env.DEV && error && error instanceof Error) {
    details = error.message;
    stack = error.stack;
  }

  return (
    <main className="pt-16 p-4 container mx-auto">
      <h1>{message}</h1>
      <p>{details}</p>
      {stack && (
        <pre className="w-full p-4 overflow-x-auto">
          <code>{stack}</code>
        </pre>
      )}
    </main>
  );
}
