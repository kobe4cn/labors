import {
  Form,
  isRouteErrorResponse,
  Links,
  Meta,
  Outlet,
  Scripts,
  ScrollRestoration,
  useRouteLoaderData,
} from "react-router";

import type { Route } from "./+types/root";
import { DEV_USERS, getDevSession } from "./dev-session.server";
import { SUPPORTED_LANGS, t, userNameKey, type Lang } from "./i18n";
// Inter 自托管（沙箱和国内网络都连不上 Google Fonts），字体族名为 "Inter Variable"。
import "@fontsource-variable/inter";
import "./app.css";

export async function loader({ request }: Route.LoaderArgs) {
  const { user, lang } = await getDevSession(request);
  // 切换器只在开发环境出现；生产构建下不带开发用户（#5 决定 4）。
  return {
    lang,
    devUser: import.meta.env.PROD ? null : user,
    devUsers: import.meta.env.PROD ? [] : DEV_USERS,
  };
}

// 开发切换器条：页面最上方 36px 深色细条（preview.html 的 .devbar）。
// 用户 + 语言，POST 到 /dev/session 后由 cookie 记住。
// 仅是开发工具，不是登录，也不受「可点元素 ≥ 44px」约束（#5 决定 4、#52 决定）。
function DevSwitcher({
  lang,
  devUser,
  devUsers,
}: {
  lang: Lang;
  devUser: { id: string };
  devUsers: { id: string }[];
}) {
  return (
    <Form
      method="post"
      action="/dev/session"
      className="flex h-9 items-center gap-3 bg-foreground px-4 text-sm text-white"
    >
      <span className="rounded-sm bg-warning px-1.5 py-px text-[11px] font-bold tracking-wide">
        DEV
      </span>
      <label htmlFor="dev-user">{t(lang, "common.switcher.user")}</label>
      <select
        id="dev-user"
        name="userId"
        defaultValue={devUser.id}
        className="rounded-md border border-white/20 bg-white/10 px-2 py-1"
      >
        {devUsers.map((user) => (
          <option key={user.id} value={user.id}>
            {t(lang, userNameKey(user.id))}
          </option>
        ))}
      </select>
      <label htmlFor="dev-lang">{t(lang, "common.switcher.lang")}</label>
      <select
        id="dev-lang"
        name="lang"
        defaultValue={lang}
        className="rounded-md border border-white/20 bg-white/10 px-2 py-1"
      >
        {SUPPORTED_LANGS.map((supported) => (
          <option key={supported} value={supported}>
            {t(lang, `common.lang.${supported}`)}
          </option>
        ))}
      </select>
      <button
        type="submit"
        className="rounded-md border border-white/20 bg-white/10 px-3 py-1 hover:bg-white/20"
      >
        {t(lang, "common.switcher.submit")}
      </button>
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
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <Meta />
        <Links />
      </head>
      <body>
        {import.meta.env.DEV && root?.devUser && (
          <DevSwitcher
            lang={lang}
            devUser={root.devUser}
            devUsers={root.devUsers}
          />
        )}
        {children}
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
