// 首页测试（#572、#1524）：模板 Welcome 换成简单首页，meta 与正文文案都按
// 根路由的语言走字典。只覆盖 en / zh-CN 两种支持语言（#584 已去掉繁体中文）。
// loader（#1524）：已登录访问 / 按角色 302 到角色首页，未登录和角色值是
// 脏值时返回 null、留在介绍页。repository.server 换成内存 fake（写法同
// app/root.test.ts）；脏角色要写进库里才有，那组用例按 #129 守卫放在
// app/db/postgres-repository.test.ts。
import { renderToStaticMarkup } from "react-dom/server";
import { createRoutesStub, Outlet } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Route } from "./+types/home";

import { commitLogin } from "../auth/session.server";
import { InMemoryRepository } from "../core/fakes";
import type { Repository } from "../core/ports";
import Home, { loader, meta } from "./home";
import { t, type Lang } from "../i18n";

const state = vi.hoisted(() => ({
  repo: undefined as Repository | undefined,
}));

vi.mock("../db/repository.server", async () => {
  const { InMemoryRepository } = await import("../core/fakes");
  return {
    getServerRepository: () => (state.repo ??= new InMemoryRepository()),
    closeServerRepository: async () => {},
  };
});

// home 的 loader 只做重定向、不返回语言，meta 从 matches 里找根路由的
// 语言；测试只喂它会读的字段，其余（location、params 等）不影响行为，按
// 仓库测试惯例（app/routes/dev.ui.test.tsx 的 as Route.MetaArgs）断言。
function metaWithRootLang(lang: Lang | undefined) {
  const rootMatch =
    lang === undefined
      ? []
      : [{ id: "root", loaderData: { lang, homePath: "/" } }];
  return meta({ matches: rootMatch } as unknown as Route.MetaArgs);
}

describe("home meta", () => {
  it("标题与描述来自根路由语言的字典", () => {
    const metas = metaWithRootLang("zh-CN");

    expect(metas).toContainEqual({ title: t("zh-CN", "common.home.metaTitle") });
    expect(metas).toContainEqual({
      name: "description",
      content: t("zh-CN", "common.home.description"),
    });
  });

  it("根路由没有数据（出错页）时回退英文", () => {
    const metas = metaWithRootLang(undefined);

    expect(metas).toContainEqual({ title: t("en", "common.home.metaTitle") });
    expect(metas).toContainEqual({
      name: "description",
      content: t("en", "common.home.description"),
    });
  });
});

describe("home 渲染", () => {
  // 首页组件用 useRouteLoaderData("root") 拿语言：stub 里包一层 id 为
  // "root" 的父路由（写法同 app/routes/not-found.test.tsx，父组件渲染
  // Outlet 让首页出现），语言经 hydrationData 注入，与真实 SSR 的数据一致。
  async function renderHome(lang: Lang) {
    const Stub = createRoutesStub([
      {
        id: "root",
        path: "/",
        Component: Outlet,
        children: [{ index: true, Component: Home }],
      },
    ]);
    return renderToStaticMarkup(
      <Stub
        initialEntries={["/"]}
        hydrationData={{ loaderData: { root: { lang, homePath: "/" } } }}
      />,
    );
  }

  it("英文：标题、介绍与登录链接来自字典，没有模板遗留", async () => {
    const html = await renderHome("en");

    expect(html).toMatch(
      new RegExp(`<h1[^>]*>${t("en", "common.home.title")}</h1>`),
    );
    expect(html).toContain(t("en", "common.home.description"));
    // href 与文案一起断言：链接必须指向 /login 且文字来自字典。
    expect(html).toMatch(
      new RegExp(`<a[^>]*href="/login"[^>]*>${t("en", "common.home.login")}</a>`),
    );
    expect(html).not.toContain("React Router");
    expect(html).not.toContain("What&apos;s next?");
  });

  it("中文：标题、介绍与登录链接来自中文字典", async () => {
    const html = await renderHome("zh-CN");

    expect(html).toMatch(
      new RegExp(`<h1[^>]*>${t("zh-CN", "common.home.title")}</h1>`),
    );
    expect(html).toContain(t("zh-CN", "common.home.description"));
    expect(html).toMatch(
      new RegExp(
        `<a[^>]*href="/login"[^>]*>${t("zh-CN", "common.home.login")}</a>`,
      ),
    );
    expect(html).not.toContain("React Router");
  });

  it.each([
    { lang: "en" as Lang },
    { lang: "zh-CN" as Lang },
  ])("$lang：页脚在 <main> 之外且恰有一个，链接指向 /privacy、/terms，文字随语言", async ({ lang }) => {
    const html = await renderHome(lang);

    // 先确认页脚存在且唯一，位置断言（在 </main> 之后）才有意义（#1101）。
    expect(html.match(/<footer\b/g)?.length).toBe(1);
    expect(html.indexOf("</main>")).toBeLessThan(html.indexOf("<footer"));
    expect(html).toMatch(
      new RegExp(`<a[^>]*href="/privacy"[^>]*>${t(lang, "legal.link.privacy")}</a>`),
    );
    expect(html).toMatch(
      new RegExp(`<a[^>]*href="/terms"[^>]*>${t(lang, "legal.link.terms")}</a>`),
    );
  });
});

function loaderArgs(headers: Record<string, string> = {}): Route.LoaderArgs {
  return {
    request: new Request("http://x/", { headers }),
    params: {},
    context: {},
  } as Route.LoaderArgs;
}

/** 跑 loader 并接住抛出的 Response（重定向）；没抛时返回 loader 的返回值。 */
async function runLoader(headers: Record<string, string> = {}): Promise<unknown> {
  try {
    return await loader(loaderArgs(headers));
  } catch (error) {
    return error;
  }
}

const ROLE_ACCOUNTS = [
  { role: "requester", phone: "+64210000001", home: "/requester/jobs" },
  { role: "worker", phone: "+64210000002", home: "/worker/jobs" },
  { role: "operator", phone: "+64210000004", home: "/operator/jobs" },
] as const;

beforeEach(() => {
  state.repo = new InMemoryRepository();
});

describe("home loader：已登录访问 / 按角色进角色首页（#1524）", () => {
  it.each(ROLE_ACCOUNTS)("$role 登录：302 到 $home", async ({ role, phone, home }) => {
    const saved = await state.repo!.createUser({ phone, role });
    const cookie = await commitLogin(new Request("http://x/"), saved.id);

    const caught = await runLoader({ Cookie: cookie });

    expect(caught).toBeInstanceOf(Response);
    const response = caught as Response;
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe(home);
  });

  it("未登录：不重定向，返回 null（组件照旧渲染介绍和登录按钮）", async () => {
    await state.repo!.createUser({
      id: "worker-1",
      phone: "+64210000002",
      role: "worker",
    });

    await expect(runLoader()).resolves.toBeNull();
  });
});
