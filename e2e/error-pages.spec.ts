// 错误页本地化 e2e（#220）：已登录、偏好简体中文的 Worker 在页面里用表单
// 向不存在的地址发 POST——错误页应是 405、<html lang="zh-CN"> 的中文
// 「无法处理这个请求」。登录走 support/login（直调发码 + 浏览器提交真实
// verify action）；语言偏好同样用原生表单走真实的 /lang action 写进
// users.lang，不直接改库。
//
// #3304 加三条：405 补测「路由存在但无 action」的 POST（框架对两种 405
// 走同一错误页，lang 由 entry.server 补）；general Operator 打开财务页得
// 403 中文错误页（顶栏照常渲染）；跨站 Origin 的 POST 被框架先以 400
// 拒绝属预期行为（PERM-040/061），不要求 403。
//
// #3665 加一条：general Operator 在财务专属页的 action 上 POST——action
// 抛的 403 不走 root loader，lang 由 entry.server 补写，错误页同样中文，
// 响应状态行是标准的 Forbidden。
import { expect, test } from "@playwright/test";

import { repo } from "./support/db";
import { switchLang } from "./support/lang";
import { login } from "./support/login";

// 专用 general Operator（#3304）：种子里的 operator-2 被 main-flow 等用例
// 以英文界面使用，不能改它的 users.lang；专用账号只在本文件切中文。
const GENERAL_OPERATOR = {
  id: "operator-3304",
  phone: "+64213304001",
  role: "operator" as const,
  operatorPermission: "general" as const,
};

test.beforeAll(async () => {
  await repo.createUser(GENERAL_OPERATOR);
});

test.describe.serial("错误页", () => {
  test("中文 Worker POST 不存在的地址：405 中文错误页", async ({ page }) => {
    await login(page, "+64210000002", "/");

    // 切到简体中文：与登录同款的原生表单提交（POST 自带本站 Origin），
    // /lang 的 action 写 users.lang，跳回 /。
    await switchLang(page, "zh-CN");
    // 跳回 / 后语言条随 root loader 的 lang 一起变中文。
    await expect(page.getByLabel("语言")).toBeVisible();

    // 页面里向不存在的地址发同源 POST：等导航响应拿到状态码，再断言
    // 错误页文案与 <html lang>。
    const notFoundResponse = page.waitForResponse(
      (response) => new URL(response.url()).pathname === "/no-such-page",
    );
    await page.evaluate(() => {
      const form = document.createElement("form");
      form.method = "post";
      form.action = "/no-such-page";
      document.body.appendChild(form);
      form.submit();
    });
    expect((await notFoundResponse).status()).toBe(405);

    await expect(page.locator("html")).toHaveAttribute("lang", "zh-CN");
    await expect(page.getByText("无法处理这个请求")).toBeVisible();
    await expect(page.getByText("这种请求方式或地址不受支持。")).toBeVisible();
  });

  // #3304（PERM-055）：框架对「路由匹配、但没有 action」的 POST 也回
  // 405，与「路由不存在」同一张错误页——这半个用例锁住 lang 补写对两种
  // 405 都生效（/worker/earnings 只有 loader，是真实路由）。
  test("中文 Worker POST 无 action 的页面：405 中文错误页", async ({
    page,
  }) => {
    await login(page, "+64210000002", "/");
    await switchLang(page, "zh-CN");
    await expect(page.getByLabel("语言")).toBeVisible();

    const response = page.waitForResponse(
      (response) => new URL(response.url()).pathname === "/worker/earnings",
    );
    await page.evaluate(() => {
      const form = document.createElement("form");
      form.method = "post";
      form.action = "/worker/earnings";
      document.body.appendChild(form);
      form.submit();
    });
    expect((await response).status()).toBe(405);

    await expect(page.locator("html")).toHaveAttribute("lang", "zh-CN");
    await expect(page.getByText("无法处理这个请求")).toBeVisible();
    await expect(page.getByText("这种请求方式或地址不受支持。")).toBeVisible();
  });

  // #3304（验收标准 1）：中文 general Operator 打开财务专属页——403 错误
  // 页整体中文（root loader 照常跑，lang 从 root 下发，不靠 entry.server
  // 的补写），顶栏也照常渲染。
  test("中文 general Operator 打开财务专属页：403 中文错误页", async ({
    page,
  }) => {
    await login(page, GENERAL_OPERATOR.phone, "/");
    await switchLang(page, "zh-CN");
    await expect(page.getByLabel("语言")).toBeVisible();

    // requireOperator(request, "finance") 先于读库抛 403：Job id 不存在
    // 也停在 403，不会被 404 抢先。
    const response = await page.goto("/operator/jobs/job-e2e-3304/refunds");

    expect(response?.status()).toBe(403);
    await expect(page.locator("html")).toHaveAttribute("lang", "zh-CN");
    await expect(page.getByText("没有权限访问这个页面")).toBeVisible();
    await expect(page.getByText("如果你认为这是误判，请联系平台客服。")).toBeVisible();
    // 顶栏照常渲染：语言条可见（顶栏其余文案随 root 的 lang 走中文）。
    await expect(page.getByLabel("语言")).toBeVisible();
  });

  // #3665（验收标准 2）：中文 general Operator 在财务专属页的 action 上
  // POST——requireOperator 在 action 里抛的 403 不走 root loader，lang 靠
  // entry.server 补写（#3665），错误页整体中文；响应的状态行是标准的
  // Forbidden（entry.server 显式写，dev / 生产一致），不是框架给没带
  // statusText 的 data() 兜底的 "Internal Server Error"。
  test("中文 general Operator 在财务专属页 action 上 POST：403 中文错误页、statusText Forbidden", async ({
    page,
  }) => {
    await login(page, GENERAL_OPERATOR.phone, "/");
    await switchLang(page, "zh-CN");
    await expect(page.getByLabel("语言")).toBeVisible();

    // requireOperator(request, "finance") 在 action 里最先校验权限（先于
    // 表单校验与写库，#3644 拆 1 的顺序）：Job id 不存在也停在 403，
    // POST 无副作用。原生表单 POST 走文档请求路径（带本站 Origin，过
    // 框架 CSRF 检查），与上面 405 的两条用例同款。
    const response = page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname ===
        "/operator/jobs/job-e2e-3665/refunds",
    );
    await page.evaluate(() => {
      const form = document.createElement("form");
      form.method = "post";
      form.action = "/operator/jobs/job-e2e-3665/refunds";
      document.body.appendChild(form);
      form.submit();
    });

    const forbidden = await response;
    expect(forbidden.status()).toBe(403);
    expect(forbidden.statusText()).toBe("Forbidden");
    await expect(page.locator("html")).toHaveAttribute("lang", "zh-CN");
    // error.403 的中文标题按元素断言（EmptyState 把标题渲染成 h1）。
    await expect(
      page.getByRole("heading", { level: 1, name: "没有权限访问这个页面" }),
    ).toBeVisible();
  });

  // #3304（PERM-040/061）：带跨站 Origin 的写请求由 React Router 的 action
  // CSRF 检查先以 400 拒绝（先于 action 执行，拒绝本身有效、无副作用）。
  // 这是预期行为，不要求改成 403；POST 的目标必须是「有组件的路由」——
  // resource 路由（如 /lang，无组件无 ErrorBoundary）走 handleResourceRequest、
  // 不经过框架检查，由各自 action 里的 rejectCrossSitePost 守住：跨站
  // Origin 回空体 400，Referer 或无来源头仍 403（#3638）。
  // 框架检查只比 Origin 头，所以请求必须真的带跨站 Origin（真实浏览器的
  // 跨站表单 POST 一定带）。page.request 不是浏览器、带不上 Origin；浏览器
  // 内 fetch 又禁改 Origin——因此用 Node 的 fetch 直发（测试进程没有禁头
  // 限制），baseURL 由 run.ts 经 E2E_BASE_URL 注入（同
  // e2e/form-network-error-g3.spec.ts 直读 env 的用法）。打 /login、表单体
  // 随便填：400 发生在 action 之前，不会碰登录逻辑。
  test("跨站 Origin 的 POST：框架先以 400 拒绝（预期行为）", async () => {
    const baseURL = process.env.E2E_BASE_URL;
    if (!baseURL) {
      throw new Error("E2E_BASE_URL 没注入，拿不到 baseURL");
    }
    const response = await fetch(`${baseURL}/login`, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        origin: "https://cross-site.example",
      },
      body: "phone=%2B64210000002",
    });

    expect(response.status).toBe(400);
    // 响应体固定是框架的 "Bad Request"：证明拒绝发生在框架层（app 层的
    // rejectCrossSitePost 回的是空体 400/403，靠响应体是不是空串区分是哪
    // 一层拦下；到不了这行就说明分层变了）。
    expect(await response.text()).toBe("Bad Request");
  });
});
