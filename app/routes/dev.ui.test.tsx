// /dev/ui 展示页测试：loader 随会话返回语言、生产构建 404（#5 决定 4）、
// 中英文渲染都来自字典（含 8 个状态徽章、Requester/Worker 两版价格拆分）。
// 注意：本文件在 no-raw-colors 守卫的扫描范围内，不能出现裸 hex / Tailwind 原色类字面量。
import { renderToStaticMarkup } from "react-dom/server";
import { createRoutesStub } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Route } from "./+types/dev.ui";

import DevUi, { loader, meta } from "./dev.ui";
import { serializeDevSession } from "../dev-session.server";

function requestWithCookie(cookie?: string): Route.LoaderArgs {
  return {
    request: new Request("http://x/dev/ui", {
      headers: cookie === undefined ? {} : { Cookie: cookie },
    }),
    params: {},
    context: {},
  } as Route.LoaderArgs;
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("dev/ui loader", () => {
  it("语言随会话返回", async () => {
    const cookie = await serializeDevSession({
      userId: "requester-1",
      lang: "zh-CN",
    });
    const data = await loader(requestWithCookie(cookie));

    expect(data.lang).toBe("zh-CN");
  });

  it("无 cookie 时默认 en", async () => {
    const data = await loader(requestWithCookie());

    expect(data.lang).toBe("en");
  });

  it("生产构建下抛出 status 404", async () => {
    vi.stubEnv("PROD", true);

    let caught: unknown;
    try {
      await loader(requestWithCookie());
    } catch (error) {
      caught = error;
    }

    expect(caught).not.toBeUndefined();
    expect((caught as { init?: ResponseInit }).init?.status).toBe(404);
  });
});

describe("dev/ui meta", () => {
  it("标题来自字典", async () => {
    const data = await loader(requestWithCookie());
    const metas = meta({ loaderData: data } as Route.MetaArgs);

    expect(metas).toContainEqual({ title: "UI components · Labors" });
  });
});

describe("dev/ui 渲染", () => {
  // 路由组件需要 data router 上下文，createRoutesStub + hydrationData 同步渲染。
  async function renderPage(cookie?: string) {
    const data = await loader(requestWithCookie(cookie));
    const Stub = createRoutesStub([
      { id: "dev-ui", path: "/dev/ui", Component: DevUi },
    ]);
    return renderToStaticMarkup(
      <Stub
        initialEntries={["/dev/ui"]}
        hydrationData={{ loaderData: { "dev-ui": data } }}
      />,
    );
  }

  it("英文：八个状态徽章各有图标与文字，Evidence submitted 是 warning 色调", async () => {
    const html = await renderPage();

    // 展示页里只有徽章用 rounded-full，正好 8 个。
    expect(html.match(/rounded-full/g)).toHaveLength(8);
    expect(html).toContain("Evidence submitted");
    expect(html).toContain("bg-warning-soft");
    expect(html).toContain("Paid out");
    expect(html).toContain("Cancelled");
    expect(html).toContain("Rejected");
  });

  it("英文：Requester 版三行价格，Worker 版只有 Job price", async () => {
    const html = await renderPage();

    expect(html).toContain("Job price");
    expect(html).toContain("Service Fee");
    expect(html).toContain("Total due");
    // Service Fee 只在 Requester 版出现一次。
    expect(html.match(/Service Fee/g)).toHaveLength(1);
  });

  it("英文：错误示例带 aria-invalid 与错误文字，禁用示例不可输入", async () => {
    const html = await renderPage();

    expect(html).toContain("Choose a suburb from the list.");
    expect(html).toContain('aria-invalid="true"');
    expect(html).toContain("Contact phone");
    expect(html).toMatch(/<input[^>]+disabled/);
  });

  it("英文：MoneyInput 是 decimal 键盘加 NZ$ 前缀", async () => {
    const html = await renderPage();

    // React 19 静态标记保留 inputMode 驼峰写法，浏览器按 HTML 属性大小写不敏感解析。
    expect(html).toContain('inputMode="decimal"');
    expect(html).toContain("NZ$");
  });

  it("中文：状态、价格、表单文案都来自中文字典", async () => {
    const cookie = await serializeDevSession({
      userId: "worker-1",
      lang: "zh-CN",
    });
    const html = await renderPage(cookie);

    expect(html).toContain("UI 组件");
    expect(html).toContain("已提交完工凭证");
    expect(html).toContain("已打款");
    expect(html).toContain("已取消");
    expect(html).toContain("已拒绝");
    expect(html).toContain("工单价格");
    expect(html).toContain("平台服务费");
    expect(html).toContain("合计应付");
    expect(html).toContain("请从列表选择所在城区。");
    // Service Fee 的中文只在 Requester 版出现一次。
    expect(html.match(/平台服务费/g)).toHaveLength(1);
  });
});
