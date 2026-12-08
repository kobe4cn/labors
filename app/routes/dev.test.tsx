import { renderToStaticMarkup } from "react-dom/server";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";
import type { Route } from "./+types/dev";

import DevHome, { loader, meta } from "./dev";
import { serializeDevSession } from "../dev-session.server";

function requestWithCookie(cookie?: string): Route.LoaderArgs {
  return {
    request: new Request("http://x/dev", {
      headers: cookie === undefined ? {} : { Cookie: cookie },
    }),
    params: {},
    context: {},
  } as Route.LoaderArgs;
}

describe("dev 首页 loader", () => {
  it("默认用户 requester-1 时返回 /dev/requester 入口", async () => {
    const data = await loader(requestWithCookie());

    expect(data.user.id).toBe("requester-1");
    expect(data.user.role).toBe("requester");
    expect(data.entry.to).toBe("/dev/requester");
    expect(data.lang).toBe("en");
  });

  it("worker-2 时返回 /dev/worker 入口", async () => {
    const cookie = await serializeDevSession({ userId: "worker-2", lang: "en" });
    const data = await loader(requestWithCookie(cookie));

    expect(data.user.id).toBe("worker-2");
    expect(data.entry.to).toBe("/dev/worker");
  });

  it("operator-1 时返回 /dev/operator 入口", async () => {
    const cookie = await serializeDevSession({ userId: "operator-1", lang: "en" });
    const data = await loader(requestWithCookie(cookie));

    expect(data.entry.to).toBe("/dev/operator");
  });

  it("语言随会话返回", async () => {
    const cookie = await serializeDevSession({ userId: "requester-1", lang: "zh-CN" });
    const data = await loader(requestWithCookie(cookie));

    expect(data.lang).toBe("zh-CN");
  });
});

describe("dev 首页 meta", () => {
  it("标题来自字典", async () => {
    const data = await loader(requestWithCookie());
    const metas = meta({ loaderData: data } as Route.MetaArgs);

    expect(metas).toContainEqual({ title: "Dev home · Labors" });
  });
});

describe("dev 首页渲染", () => {
  // 路由组件被 react-router 插件包了 WithComponentProps，需要 data router 上下文；
  // createRoutesStub + hydrationData 可以同步渲染出带 loader 数据的 HTML。
  async function renderHome(cookie?: string) {
    const data = await loader(requestWithCookie(cookie));
    const Stub = createRoutesStub([
      { id: "dev", path: "/dev", Component: DevHome },
    ]);
    return renderToStaticMarkup(
      <Stub
        initialEntries={["/dev"]}
        hydrationData={{ loaderData: { dev: data } }}
      />,
    );
  }

  it("中文下用 Card 展示当前用户，入口是 lg 主按钮", async () => {
    const cookie = await serializeDevSession({
      userId: "requester-1",
      lang: "zh-CN",
    });
    const html = await renderHome(cookie);

    expect(html).toContain("当前用户");
    expect(html).toContain("发单方 1");
    expect(html).toContain("（发单方）");
    expect(html).toContain("rounded-card");
    // 可点元素 ≥ 44px：入口按钮用 lg（48px）。
    expect(html).toContain('href="/dev/requester"');
    expect(html).toContain("发单方页面");
    expect(html).toContain("h-12");
    expect(html).toContain("bg-primary");
  });

  it("英文下同一位置显示 Current user 与 Requester page", async () => {
    const html = await renderHome();

    expect(html).toContain("Current user");
    expect(html).toContain("Requester 1");
    expect(html).toContain("(Requester)");
    expect(html).toContain("Requester page");
    expect(html).toContain('href="/dev/requester"');
  });
});
