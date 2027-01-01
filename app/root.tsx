import {
  Form,
  Link,
  isRouteErrorResponse,
  Links,
  Meta,
  Outlet,
  Scripts,
  ScrollRestoration,
  useLocation,
  useMatches,
  useRouteError,
  useRouteLoaderData,
} from "react-router";
import type { ShouldRevalidateFunctionArgs } from "react-router";

import { useEffect } from "react";

import type { Route } from "./+types/root";
import { roleHomePath } from "./auth/role-home";
import { getCurrentUser } from "./auth/session.server";
import {
  SUPPORTED_LANGS,
  resolveLang,
  t,
  type Lang,
  type MessageKey,
} from "./i18n";
import { isNetworkErrorResult } from "./form-network-error";
import { getLang } from "./i18n/lang.server";
import { Button } from "./ui/button";
import { EmptyState } from "./ui/empty-state";
import { AlertTriangle, Globe, XCircle, type IconComponent } from "./ui/icons";
import { markHydrated } from "./ui/hydration";
import { ScrollContainerReset } from "./ui/scroll-reset";
// Inter 自托管（沙箱和国内网络都连不上 Google Fonts），字体族名为 "Inter Variable"。
import "@fontsource-variable/inter";
import "./app.css";

export async function loader({ request }: Route.LoaderArgs) {
  // 界面语言来自用户偏好 / lang cookie（#76），不再依赖开发会话。
  // homePath（issue 155）：错误页「回到首页」按角色指向本角色首页
  // （roleHomePath），未登录回 /——Worker、Operator 不再经 / 多跳一次。
  // lang 与 homePath 基于同一个 user，只读一次库（#252）。
  // 只返回这三个字段加登录与否的布尔，手机号、id 等用户信息不进 hydration
  // 数据；姓名只在 /account 自己的 loader 里下发给本人（#1030）。
  const user = await getCurrentUser(request);
  const homePath = user === undefined ? "/" : roleHomePath(user.role);
  // invalidRole（#3824）：已登录但角色是白名单外的脏值（roleHomePath 回 /），
  // 顶栏不渲染「账号」入口（/account 本身对这类账号只显示异常说明，
  // #3873）。复用上面算好的 homePath 判断，不查库；只下发布尔，role 原值
  // 不进 hydration 数据。
  const invalidRole = user !== undefined && homePath === "/";
  return {
    lang: await getLang(request, { user }),
    homePath,
    loggedIn: user !== undefined,
    invalidRole,
  };
}

// 网络中断不重读（#3133，R6 JOB-039 / CHK-014）：叶子路由的 action 中断时
// clientAction 返回 { networkError: true }，叶子自己的 shouldRevalidate 只
// 能挡住叶子，root loader（lang / homePath / loggedIn）默认仍会重读，中断
// 还在时这条 .data GET 也失败、整页跳 500。中断结果一律跳过；其余照默认
//（登录等 action 之后靠重读更新导航身份，不能动）。
export function shouldRevalidate({
  actionResult,
  defaultShouldRevalidate,
}: ShouldRevalidateFunctionArgs) {
  if (isNetworkErrorResult(actionResult)) {
    return false;
  }
  return defaultShouldRevalidate;
}

// 语言切换器条（#76）：POST 到 /lang 保存偏好（已登录写 users.lang，未登录
// 写 lang cookie），跳回当前页。生产环境也显示，不依赖开发会话；角色页面
// 做出顶栏入口（MASTER.md 第 4 节）前的全局过渡方案。可点元素 ≥ 44px（#52）。
//
// 下拉是非受控 select，defaultValue 只在挂载时取一次。root 不重挂载而 lang
// 变了时（登录后、任意 action 之后所有 loader 重新校验），文案和 <html lang>
// 都换了，下拉却停在挂载时的值。所以 select 按 lang 加 key：lang 变化时
// 重挂载（代价是失焦），让非受控 select 的选中项和当前语言一致；lang 没变时
// 保留用户选了还没提交的值。不要改成受控 value + 本地 state：lang 变化时还得
// 再同步一次本地 state，容易漏。
//
// 选中即切换（#2440）：onChange 里选到另一种语言立即 requestSubmit()，没有
// 可见的「切换」按钮。仍用 RR 的 <Form>（不要 fetcher、不要 form.submit()，
// 后者会绕过客户端路由整页提交），禁用 JS 时退化成原生表单提交，<noscript>
// 里的按钮兜底提交（React 不水合 noscript 内容，里面不放有状态的东西）。
// 水合完成之前改下拉不会提交，这段空窗可以接受——禁 JS 时有 noscript 按钮。
// 平台差异（#2440 decided 评论）：Windows/Linux 的 Chrome 在收起的下拉上按
// 上下方向键会直接触发 change，也就直接提交切换；macOS 和手机要打开弹出
// 列表确认后才触发。只有两种语言，误触一次切过去再选回来即可。
function LanguageSwitcher({
  lang,
  loggedIn,
  invalidRole,
}: {
  lang: Lang;
  loggedIn: boolean;
  invalidRole: boolean;
}) {
  const { pathname, search } = useLocation();
  return (
    <div className="flex flex-none items-center justify-end gap-3 bg-muted px-4 py-1.5">
      <Form method="post" action="/lang" className="flex items-center gap-3">
        <input type="hidden" name="redirectTo" value={`${pathname}${search}`} />
        {/* 字号 text-base、sm: 起回落 text-sm：手机宽度 16px，防 iOS Safari 聚焦
            自动放大（#2423）。不复用 CONTROL_CLASS，那串带 w-full 会把顶栏下拉撑满。 */}
        <select
          key={lang}
          id="lang"
          name="lang"
          defaultValue={lang}
          aria-label={t(lang, "common.switcher.lang")}
          onChange={(e) => {
            if (e.currentTarget.value !== lang) {
              e.currentTarget.form?.requestSubmit();
            }
          }}
          className="min-h-11 cursor-pointer rounded-control border border-input bg-card px-3 text-base sm:text-sm text-foreground"
        >
          {SUPPORTED_LANGS.map((supported) => (
            <option key={supported} value={supported}>
              {t(lang, `common.switcher.option.${supported}`)}
            </option>
          ))}
        </select>
        {/* noscript 退路（#2440）：禁用 JS 时 onChange 不触发，靠这个按钮提交。
            启用 JS 的浏览器把 noscript 内容当纯文本，按钮不可见、不可点。 */}
        <noscript>
          <Button type="submit" variant="secondary">
            {t(lang, "common.switcher.submit")}
          </Button>
        </noscript>
      </Form>
      {/* 账号页入口（#1030）：只在已登录时出现，放在 /lang 的 Form 之外，
          免得点它把语言一起提交；可点元素 ≥ 44px（#52）。错误页拿不到
          loader 数据时按未登录处理（不出现）。角色无效（invalidRole，
          #3824）的账号不出现：/account 对它只显示与 / 同款的异常说明
          （#3873），不是账号页，顶栏不给「账号」入口；退出登录用异常说明
          页（InvalidRoleNotice）里的按钮。 */}
      {loggedIn && !invalidRole && (
        <Link
          to="/account"
          className="flex min-h-11 items-center text-sm font-semibold text-primary hover:underline"
        >
          {t(lang, "account.link")}
        </Link>
      )}
    </div>
  );
}

// root loader 没执行时（action 抛错不跑 loader、loader 自己失败）错误页的
// 语言兜底（issue 220）：错误响应的数据里带 lang（not-found 的 action 抛
// 405 时带上），其余错误（loader 抛的原始错误）一律回落英文。
function errorLang(error: unknown): Lang {
  return isRouteErrorResponse(error) ? resolveLang(error.data?.lang) : "en";
}

// 顶栏语言与正文同源（#3410）：正文语言出自外壳与叶子 loader，它们每次
// 导航都重跑 getLang，始终是 users.lang 的当前值；顶栏若只读 root?.lang，
// 就要求 root 的数据在任何情况下都跟正文一样新。这一点其实没有契约：RR8
// 的 single fetch 在普通 GET 导航会连同 root 的数据一起重取（#3410 复现
// 阶段 e2e 实测 root.lang 能跟上），但 action 返回 4xx 时整轮跳过重验证、
// #3133 的网络中断又靠 root 自己的 shouldRevalidate 返回 false 跳过——
// 这些路径下 root?.lang 会停在旧值，而本标签页之外发生的切换（另一个
// 标签页、另一台设备改了 users.lang）已让正文是新语言，顶栏就会出现
// 「正文中文、下拉 English」。语言改为取 useMatches() 里最深一个
// loaderData 带合法 lang 的路由：loader 下发的 lang 都出自 getLang（输出
// 恒在白名单内），这里仍逐个过滤，白名单外的脏值不算、继续往上找。
// matches 里都没有（错误页拿不到 loader 数据等）再回落 root?.lang，最后
// errorLang。不选「root 在导航时强制重校验」：每次导航都要多读一次会话
// 与库，还影响 #3133 的中断不重读（议题 decided 评论：方案 A）。
function matchLoaderDataLang(loaderData: unknown): Lang | undefined {
  if (typeof loaderData !== "object" || loaderData === null || !("lang" in loaderData)) {
    return undefined;
  }
  // find 的比较是同一性比较，命中白名单时返回的就是那个 Lang。
  return SUPPORTED_LANGS.find((supported) => supported === loaderData.lang);
}

function deepestMatchLang(
  matches: ReturnType<typeof useMatches>,
): Lang | undefined {
  for (let index = matches.length - 1; index >= 0; index--) {
    const lang = matchLoaderDataLang(matches[index].loaderData);
    if (lang !== undefined) {
      return lang;
    }
  }
  return undefined;
}

export function Layout({ children }: { children: React.ReactNode }) {
  // 语言取最深一个带合法 lang 的路由数据（见 deepestMatchLang 的注释，
  // #3410）；出错页拿不到任何 loader 数据时，从错误数据里读语言（正常
  // 渲染时 useRouteError() 为 undefined，也回落英文）。
  const root = useRouteLoaderData<typeof loader>("root");
  const routeError = useRouteError();
  const lang =
    deepestMatchLang(useMatches()) ?? root?.lang ?? errorLang(routeError);

  // 水合标记（#3507）：只在客户端 effect 里给 <html> 打 data-hydrated，
  // SSR 输出里没有（render 测试锁住）——标记早于水合出现的话，e2e 等它
  // 就没意义了。e2e 的 waitForHydration 等这个标记；react-router 自己的
  // initialized 在水合渲染开始时就是 true，等不到 React 接管表单。
  useEffect(() => {
    markHydrated(document.documentElement);
  }, []);

  return (
    <html lang={lang}>
      <head>
        <meta charSet="utf-8" />
        <meta
          name="viewport"
          content="width=device-width, initial-scale=1, viewport-fit=cover"
        />
        {/* 品牌图标：现代浏览器用 SVG，老浏览器回落 /favicon.ico（16/32/48），
            iOS 添加到主屏幕用 180px 的 apple-touch-icon。 */}
        <link rel="icon" href="/favicon.ico" sizes="any" />
        <link rel="icon" href="/favicon.svg" type="image/svg+xml" />
        <link rel="apple-touch-icon" href="/apple-touch-icon.png" />
        <Meta />
        <Links />
      </head>
      <body className="flex h-dvh flex-col">
        {/* 语言切换不依赖开发会话，生产环境也显示（#76）；账号页入口
            只在已登录且角色有效时出现（#1030、#3824）。错误页拿不到
            loader 数据时按未登录处理（不出现）。 */}
        <LanguageSwitcher
          lang={lang}
          loggedIn={root?.loggedIn ?? false}
          invalidRole={root?.invalidRole ?? false}
        />
        {/* 高度链（150）：body 占满动态视口、语言条 flex-none 固定高，
            页面内容放进占满剩余高度的包裹层里单独滚动，外壳的 h-full 因此
            落在「视口减语言条」上，底部 TabBar 贴视口底部。不在外壳里的页面
            在这一层滚，data-scroll-reset 让 pathname 变化时也归零（#160）。 */}
        <div
          data-scroll-reset
          className="flex min-h-0 flex-1 flex-col overflow-y-auto"
        >
          {children}
        </div>
        {/* 外壳内容区随 pathname 变化滚回顶部（#160），框架的 ScrollRestoration
            只管 window。 */}
        <ScrollContainerReset />
        <ScrollRestoration />
        <Scripts />
      </body>
    </html>
  );
}

export default function App() {
  return <Outlet />;
}

// 全局错误页（错误页本地化 1/2，issue 154）：按状态码分四类——403 没有权限、
// 404 页面不存在、其余 4xx（405 等，写请求到不存在地址就是 405）「无法处理这个请求」、
// 5xx 与抛出的未知错误统一「出错了请稍后再试」。文案只走字典，不透传
// statusText / error.message（requireRole 抛的 data(null, { status }) 本就没有
// statusText）；堆栈只在 DEV 且是 Error 实例时显示。「回到首页」按角色指向
// 本角色首页（错误页本地化 2/2，issue 155）。
type ErrorKind = "403" | "404" | "4xx" | "500";

const ERROR_COPY: Record<ErrorKind, { title: MessageKey; body: MessageKey }> = {
  "403": { title: "error.403.title", body: "error.403.body" },
  "404": { title: "error.404.title", body: "error.404.body" },
  "4xx": { title: "error.4xx.title", body: "error.4xx.body" },
  "500": { title: "error.500.title", body: "error.500.body" },
};

const ERROR_ICON: Record<ErrorKind, IconComponent> = {
  "403": XCircle,
  "404": Globe,
  "4xx": AlertTriangle,
  "500": AlertTriangle,
};

function errorKind(status: number): ErrorKind {
  if (status === 403) {
    return "403";
  }
  if (status === 404) {
    return "404";
  }
  if (status >= 400 && status < 500) {
    return "4xx";
  }
  return "500";
}

export function ErrorBoundary({ error }: Route.ErrorBoundaryProps) {
  // root loader 自己失败时（数据库不可用等）拿不到语言与本角色首页，
  // 从错误数据里读语言（issue 220），回落英文和 /，不能抛。
  const root = useRouteLoaderData<typeof loader>("root");
  const lang = root?.lang ?? errorLang(error);
  const homePath = root?.homePath ?? "/";

  // 非错误响应的未知错误没有状态码，按 500；其他状态码（405、502……）数字
  // 照实显示，文案按上面的四类归类。
  const status = isRouteErrorResponse(error) ? error.status : 500;
  const kind = errorKind(status);
  const { title, body } = ERROR_COPY[kind];
  const Icon = ERROR_ICON[kind];
  const stack =
    import.meta.env.DEV && error instanceof Error ? error.stack : undefined;

  return (
    <main className="flex flex-1 flex-col items-center justify-center gap-2 px-4 py-8">
      {/* 页面标题（#221）：React 19 会把 <title> 提升到 <head>。root 不导出
          meta——action 抛错时拿不到 loaderData，直接渲染 <title> 更可靠。 */}
      <title>{`${t(lang, title)} · Worko`}</title>
      <p className="text-sm font-semibold tracking-wide text-muted-foreground tabular-nums">
        {status}
      </p>
      <EmptyState
        icon={<Icon size={24} />}
        titleAs="h1"
        title={t(lang, title)}
        description={t(lang, body)}
        action={
          <Button as="link" to={homePath} variant="primary">
            {t(lang, "error.backHome")}
          </Button>
        }
      />
      {stack ? (
        <pre className="w-full max-w-3xl overflow-x-auto rounded-card bg-muted p-4 text-left text-xs text-muted-foreground">
          <code>{stack}</code>
        </pre>
      ) : null}
    </main>
  );
}
