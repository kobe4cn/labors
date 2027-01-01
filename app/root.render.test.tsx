// 全局 ErrorBoundary 渲染测试（#154）：403 / 404 / 其余 4xx（405 等）/
// 500 四类正式错误页，文案来自字典（en / zh-CN），root loader 数据取不到时
// 回落英文；开发模式
// 显示堆栈、生产模式不泄露 error.message 与 stack。写法照
// app/routes/requester.jobs.render.test.tsx（createRoutesStub + hydrationData）。
// root.tsx import 了 lang.server 等 server 模块，直接加载即可（参照 dev.ui.test.tsx）。
import { renderToStaticMarkup } from "react-dom/server";
import { createRoutesStub, UNSAFE_ErrorResponseImpl } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import App, { ErrorBoundary, Layout } from "./root";
import type { Lang } from "./i18n";

/** 渲染 root 的 ErrorBoundary；lang 省略时模拟 root loader 自己失败（拿不到语言）。 */
function renderBoundary(error: unknown, lang?: Lang, homePath?: string): string {
  const Stub = createRoutesStub([
    { id: "root", path: "/", Component: App, ErrorBoundary },
  ]);
  return renderToStaticMarkup(
    <Stub
      initialEntries={["/"]}
      hydrationData={{
        ...(lang
          ? {
              loaderData: {
                root: { lang, ...(homePath ? { homePath } : {}) },
              },
            }
          : {}),
        errors: { root: error },
      }}
    />,
  );
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("ErrorBoundary：403 / 404 / 500 三类文案（en）", () => {
  it("403：没有权限文案、状态码与回首页链接", () => {
    const html = renderBoundary(
      new UNSAFE_ErrorResponseImpl(403, "", null),
      "en",
    );

    // renderToStaticMarkup 会把撇号转义成 &#x27;。
    expect(html).toContain("You don&#x27;t have access to this page");
    expect(html).toContain("403");
    // 回首页入口按角色指向本角色首页（#155）；不传 homePath 时（旧
    // loaderData、测试缺省）仍链 /。
    expect(html).toContain('href="/"');
    expect(html).toContain("Back to home");
  });

  it("403：homePath 用 root loader 给的本角色首页（如 requester）", () => {
    const html = renderBoundary(
      new UNSAFE_ErrorResponseImpl(403, "", null),
      "en",
      "/requester/jobs",
    );

    expect(html).toContain('href="/requester/jobs"');
    expect(html).not.toContain('href="/"');
  });

  it("404：页面不存在文案与状态码", () => {
    const html = renderBoundary(
      new UNSAFE_ErrorResponseImpl(404, "", null),
      "en",
    );

    expect(html).toContain("Page not found");
    expect(html).toContain("404");
    expect(html).toContain('href="/"');
  });

  it("500：出错文案与状态码（ErrorResponse 没有文字也不取 statusText）", () => {
    const html = renderBoundary(
      new UNSAFE_ErrorResponseImpl(500, "Internal Server Error", null),
      "en",
    );

    expect(html).toContain("Something went wrong");
    expect(html).toContain("500");
    // 文案只用字典，不透传 statusText。
    expect(html).not.toContain("Internal Server Error");
  });

  it("未知错误（非 ErrorResponse）按 500 显示", () => {
    const html = renderBoundary(new Error("boom"), "en");

    expect(html).toContain("Something went wrong");
    expect(html).toContain("500");
  });
});

describe("ErrorBoundary：404 以外的 4xx（405 等）通用文案", () => {
  it("405：英文通用文案与状态码，不透传 statusText", () => {
    const html = renderBoundary(
      new UNSAFE_ErrorResponseImpl(405, "Method Not Allowed", null),
      "en",
    );

    expect(html).toContain("Can&#x27;t process this request");
    expect(html).toContain("405");
    expect(html).toContain('href="/"');
    expect(html).not.toContain("Method Not Allowed");
  });

  it("405：中文通用文案与状态码", () => {
    const html = renderBoundary(
      new UNSAFE_ErrorResponseImpl(405, "", null),
      "zh-CN",
    );

    expect(html).toContain("无法处理这个请求");
    expect(html).toContain("405");
    expect(html).toContain("回到首页");
  });

  it("502 仍归 500 一类（服务端问题）", () => {
    const html = renderBoundary(
      new UNSAFE_ErrorResponseImpl(502, "", null),
      "en",
    );

    expect(html).toContain("Something went wrong");
    expect(html).toContain("502");
  });
});

describe("ErrorBoundary：zh-CN 文案", () => {
  it("403：没有权限文案与回到首页", () => {
    const html = renderBoundary(
      new UNSAFE_ErrorResponseImpl(403, "", null),
      "zh-CN",
    );

    expect(html).toContain("没有权限访问这个页面");
    expect(html).toContain("403");
    expect(html).toContain("回到首页");
  });

  it("404：页面不存在文案", () => {
    const html = renderBoundary(
      new UNSAFE_ErrorResponseImpl(404, "", null),
      "zh-CN",
    );

    expect(html).toContain("页面不存在");
    expect(html).toContain("404");
  });

  it("500：出错文案", () => {
    const html = renderBoundary(new Error("boom"), "zh-CN");

    expect(html).toContain("出错了");
    expect(html).toContain("请稍后再试");
    expect(html).toContain("500");
  });
});

describe("ErrorBoundary：错误页标题用 h1 并设置页面标题（#221）", () => {
  // 四类 × 中英文：标题文字在 <h1> 里（类名 font-semibold 不变），页面标题
  // 「<错误标题> · Worko」。renderToStaticMarkup 不做提升，<title> 原地
  // 序列化（真机 SSR 由 React 19 提升到 <head>）；撇号转义成 &#x27;。
  it.each([
    {
      kind: "403（en）",
      error: new UNSAFE_ErrorResponseImpl(403, "", null),
      lang: "en" as Lang,
      heading: "You don&#x27;t have access to this page",
      status: "403",
    },
    {
      kind: "403（zh-CN）",
      error: new UNSAFE_ErrorResponseImpl(403, "", null),
      lang: "zh-CN" as Lang,
      heading: "没有权限访问这个页面",
      status: "403",
    },
    {
      kind: "404（en）",
      error: new UNSAFE_ErrorResponseImpl(404, "", null),
      lang: "en" as Lang,
      heading: "Page not found",
      status: "404",
    },
    {
      kind: "404（zh-CN）",
      error: new UNSAFE_ErrorResponseImpl(404, "", null),
      lang: "zh-CN" as Lang,
      heading: "页面不存在",
      status: "404",
    },
    {
      kind: "405 归 4xx（en）",
      error: new UNSAFE_ErrorResponseImpl(405, "", null),
      lang: "en" as Lang,
      heading: "Can&#x27;t process this request",
      status: "405",
    },
    {
      kind: "405 归 4xx（zh-CN）",
      error: new UNSAFE_ErrorResponseImpl(405, "", null),
      lang: "zh-CN" as Lang,
      heading: "无法处理这个请求",
      status: "405",
    },
    {
      kind: "500（en）",
      error: new UNSAFE_ErrorResponseImpl(500, "", null),
      lang: "en" as Lang,
      heading: "Something went wrong",
      status: "500",
    },
    {
      kind: "500（zh-CN）",
      error: new Error("boom"),
      lang: "zh-CN" as Lang,
      heading: "出错了",
      status: "500",
    },
  ])(
    "$kind：标题在 h1 里、页面标题「<错误标题> · Worko」",
    ({ error, lang, heading, status }) => {
      const html = renderBoundary(error, lang);

      expect(html).toMatch(new RegExp(`<h1[^>]*>${heading}</h1>`));
      expect(html).toContain(`<title>${heading} · Worko</title>`);
      // 状态码那行保持 <p>，不变成第二个标题。
      expect(html).toMatch(new RegExp(`<p[^>]*>${status}</p>`));
    },
  );
});

describe("ErrorBoundary：root loader 数据取不到时回落英文", () => {
  it("没有 root loaderData 的 404 显示英文文案与英文页面标题", () => {
    const html = renderBoundary(new UNSAFE_ErrorResponseImpl(404, "", null));

    expect(html).toContain("Page not found");
    expect(html).not.toContain("页面不存在");
    expect(html).toContain("<title>Page not found · Worko</title>");
  });

  it("root loader 失败时 403 的回首页链接回落 /", () => {
    const html = renderBoundary(new UNSAFE_ErrorResponseImpl(403, "", null));

    expect(html).toContain("403");
    expect(html).toContain('href="/"');
  });
});

describe("ErrorBoundary：生产模式不泄露错误详情", () => {
  const secret = new Error("secret-detail");

  it("开发模式显示堆栈（import.meta.env.DEV）", () => {
    const html = renderBoundary(secret, "en");

    expect(html).toContain("secret-detail");
    expect(html).toContain("    at ");
  });

  it("生产模式（DEV=false）不显示 error.message 与堆栈", () => {
    vi.stubEnv("DEV", false);
    const html = renderBoundary(secret, "en");

    expect(html).toContain("Something went wrong");
    expect(html).not.toContain("secret-detail");
    expect(html).not.toContain("    at ");
  });
});

// 语言切换条的账号页入口（#1030）：正常渲染走 Layout（App 只是 <Outlet/>，
// 直接渲染不经过 Layout）+ root loaderData。错误页拿不到 loader 数据时
// loggedIn 按 false 处理，不出现链接；invalidRole 省略按 false 处理（正常
// 已登录出现链接，#3824 角色无效的账号不出现）。
function renderApp(loaderData: {
  lang: Lang;
  homePath?: string;
  loggedIn: boolean;
  invalidRole?: boolean;
}): string {
  const Page = () => (
    <Layout>
      <App />
    </Layout>
  );
  const Stub = createRoutesStub([{ id: "root", path: "/", Component: Page }]);
  return renderToStaticMarkup(
    <Stub
      initialEntries={["/"]}
      hydrationData={{ loaderData: { root: loaderData } }}
    />,
  );
}

// 语言下拉的服务端渲染（#1208）：下拉是非受控 select，当前语言只靠
// defaultValue 落到 option 的 selected 上（没有 JS 时浏览器也据此显示）。
// 逐个 option 元素取出 value、selected 和文案，不在整段 HTML 里搜字。
function langOptions(html: string) {
  const select = html.match(/<select[^>]*>[\s\S]*?<\/select>/)?.[0];
  if (select === undefined) {
    throw new Error("页面里没有语言下拉（<select>）");
  }
  return [
    ...select.matchAll(
      /<option value="([^"]*)"( selected="")?>([^<]*)<\/option>/g,
    ),
  ].map(([, value, selected, label]) => ({
    value,
    selected: selected !== undefined,
    label,
  }));
}

describe("语言切换条：下拉按 lang 选中（#1208）", () => {
  it.each([
    { lang: "en" as Lang, selectedLabel: "English" },
    { lang: "zh-CN" as Lang, selectedLabel: "中文" },
  ])("lang=$lang：只有 $selectedLabel 选项带 selected", ({ lang, selectedLabel }) => {
    const html = renderApp({ lang, homePath: "/", loggedIn: true });
    const options = langOptions(html);

    // 选项显示语言自身的名称，不随界面语言翻译（#2440）：两种界面语言下
    // 选项文案都是 English / 中文，变的只有选中项。
    expect(options).toEqual([
      { value: "en", selected: lang === "en", label: "English" },
      { value: "zh-CN", selected: lang === "zh-CN", label: "中文" },
    ]);
    // 下拉存在、两个选项都在（上面没有抛），再数整页：selected 只此一处。
    expect(html.split(" selected").length).toBe(2);
  });
});

// 选中即切换（#2440）：可见的「语言」label 改成 select 的 aria-label，
// 「切换」按钮只留在 noscript 退路里。SSR 输出的是真实 HTML，noscript 里的
// 按钮会出现在标记里，否定断言前先把 noscript 整段剥掉。
describe("语言切换条：选中即切换（#2440）", () => {
  it.each([
    { lang: "en" as Lang, switcherAriaLabel: "Language" },
    { lang: "zh-CN" as Lang, switcherAriaLabel: "语言" },
  ])(
    "lang=$lang：select 的可访问名是「$switcherAriaLabel」，页面上没有可见 label",
    ({ lang, switcherAriaLabel }) => {
      const html = renderApp({ lang, homePath: "/", loggedIn: false });
      const selects = [...html.matchAll(/<select[^>]*>/g)].map(([tag]) => tag);
      expect(selects).toHaveLength(1);
      expect(selects[0]).toContain(`aria-label="${switcherAriaLabel}"`);
      expect(html).not.toContain("<label");
      expect(html).not.toContain('for="lang"');
    },
  );

  it("noscript 退路里恰有 1 个 Switch 按钮，noscript 之外没有可见的「切换」按钮", () => {
    const html = renderApp({ lang: "en", homePath: "/", loggedIn: false });
    const noscripts = [...html.matchAll(/<noscript>([\s\S]*?)<\/noscript>/g)].map(
      ([, inner]) => inner,
    );
    // 先断言 noscript 存在且恰有 1 个按钮，下面的否定断言才不空过。
    expect(noscripts).toHaveLength(1);
    expect(noscripts[0].split("<button").length - 1).toBe(1);
    expect(noscripts[0]).toContain(">Switch<");

    const withoutNoscript = html.replace(
      /<noscript>[\s\S]*?<\/noscript>/g,
      "",
    );
    expect(withoutNoscript).not.toContain(">Switch<");
  });
});

// 语言下拉手机宽度 16px（#2423）：iOS Safari 对 <16px 的控件聚焦时自动放大。
// 它不走 field 的 CONTROL_CLASS（那串带 w-full，会把顶栏下拉撑满），自己写字号类；
// 把 class 拆成数组断言，sm:text-sm 本身含 text-sm，整段 toContain 否定会空过。
describe("语言切换条：下拉手机宽度 16px（#2423）", () => {
  it("select#lang 的 class 含 text-base、sm:text-sm，不含单独的 text-sm", () => {
    const html = renderApp({ lang: "en", homePath: "/", loggedIn: false });
    const selects = [...html.matchAll(/<select[^>]*>/g)].map(([tag]) => tag);
    expect(selects).toHaveLength(1);
    expect(selects[0]).toContain('id="lang"');
    const classes = selects[0].match(/class="([^"]*)"/)?.[1]?.split(/\s+/) ?? [];

    expect(classes).toContain("text-base");
    expect(classes).toContain("sm:text-sm");
    expect(classes).not.toContain("text-sm");
  });
});

// 顶栏语言与正文同源（#3410）：客户端导航时 root loader 不重跑（没有
// params 变化的 GET 导航），本标签页之外切换语言后，正文（外壳 / 叶子
// loader 每次导航都重跑）已是新语言、顶栏不能停在旧值。Layout 改取
// useMatches() 里最深一个带合法 lang 的路由数据，root?.lang 只作回落。
// 子路由经 createRoutesStub 挂在 root 下，loaderData 两层各给一份。
function renderWithChildRoute(
  rootData: { lang: Lang; loggedIn: boolean },
  childData: Record<string, unknown> | undefined,
): string {
  const Page = () => (
    <Layout>
      <App />
    </Layout>
  );
  const Child = () => <main>worker</main>;
  const Stub = createRoutesStub([
    {
      id: "root",
      path: "/",
      Component: Page,
      children: [
        { id: "worker", path: "worker/jobs/:jobId", Component: Child },
      ],
    },
  ]);
  return renderToStaticMarkup(
    <Stub
      initialEntries={["/worker/jobs/job-1"]}
      hydrationData={{
        loaderData: {
          root: rootData,
          ...(childData === undefined ? {} : { worker: childData }),
        },
      }}
    />,
  );
}

describe("顶栏语言与正文同源（#3410）", () => {
  it("root 是 en、子路由数据带 lang=zh-CN 时：html lang、下拉选中项、账号入口都是 zh-CN", () => {
    const html = renderWithChildRoute(
      { lang: "en", loggedIn: true },
      { lang: "zh-CN" },
    );

    expect(html).toContain('<html lang="zh-CN">');
    // 下拉的两个选项逐个断言，只有 zh-CN 带 selected。
    expect(langOptions(html)).toEqual([
      { value: "en", selected: false, label: "English" },
      { value: "zh-CN", selected: true, label: "中文" },
    ]);
    // 账号入口文字随语言（#1030）。
    expect(html).toContain(">账号</a>");
    expect(html).not.toContain(">Account</a>");
  });

  it("子路由数据不带 lang 时回落 root 的 lang（en）", () => {
    const html = renderWithChildRoute(
      { lang: "en", loggedIn: true },
      { unreadCount: 3 },
    );

    expect(html).toContain('<html lang="en">');
    expect(langOptions(html)).toEqual([
      { value: "en", selected: true, label: "English" },
      { value: "zh-CN", selected: false, label: "中文" },
    ]);
    expect(html).toContain(">Account</a>");
  });

  it("子路由数据的 lang 是白名单外的脏值（zh-TW）时不采用，回落 root 的 en", () => {
    const html = renderWithChildRoute(
      { lang: "en", loggedIn: true },
      { lang: "zh-TW" },
    );

    expect(html).toContain('<html lang="en">');
    expect(html).toContain(">Account</a>");
  });
});

describe("语言切换条：账号页入口（#1030）", () => {
  it("已登录：出现指向 /account 的链接（每条文案只出现一次）", () => {
    const html = renderApp({ lang: "en", homePath: "/", loggedIn: true });

    expect(html.split('href="/account"').length).toBe(2);
    expect(html).toContain("Account");
  });

  it("未登录：语言切换条还在（带 aria-label 的下拉在），但没有 /account 链接", () => {
    const html = renderApp({ lang: "en", homePath: "/", loggedIn: false });

    // 先断言切换条本身渲染了，再断言没有入口——定位不到时 not 断言会空过。
    expect(html).toContain('aria-label="Language"');
    expect(html).not.toContain('href="/account"');
  });

  it("已登录但角色无效：语言切换条还在，但没有 /account 链接（#3824）", () => {
    const html = renderApp({
      lang: "en",
      homePath: "/",
      loggedIn: true,
      invalidRole: true,
    });

    // 先断言切换条本身渲染了，再断言没有入口（#1101）。
    expect(html).toContain('aria-label="Language"');
    expect(html).not.toContain('href="/account"');
    expect(html).not.toContain(">Account</a>");
  });
});

// 水合标记（#3507）：data-hydrated 只在客户端 effect 里打（root.tsx 的
// Layout），SSR 输出里不能有——标记在服务端就有，e2e 的 waitForHydration
// 等它就失去意义。先断言 <html> 标签渲染了，否定断言才不因渲染失败空过。
describe("水合标记：SSR 输出里没有 data-hydrated（#3507）", () => {
  it("正常页面：<html> 不带 data-hydrated", () => {
    const html = renderApp({ lang: "en", homePath: "/", loggedIn: true });

    expect(html).toContain('<html lang="en">');
    expect(html).not.toContain("data-hydrated");
  });
});
