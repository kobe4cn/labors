// 退出登录 e2e（#1480 拆 2/4，#1525）：Worker 在「我的」页页尾点「Sign out」
// ——原生表单 POST /logout 作废会话、整页跳回首页 `/`（未登录的首页有去
// 登录的链接）；之后再开受保护的页面会被送回登录页。390×844 视口下按钮
// 整个在底栏上方、点击成功，证明它没有被外壳的 TabBar 遮挡。
// 登录走 support/login（直调发码 + 浏览器提交真实 verify action）。发码有
// 60 秒限频、同账号一场 e2e 只能登录一次：账号是本 spec 专用的号，避开
// seed 的 …0000xx 段——main-flow.spec.ts 从 +64210000099 往下占那一段。
import { expect, test } from "@playwright/test";

import { repo } from "./support/db";
import { login } from "./support/login";

const LOGOUT_WORKER_PHONE = "+64210000152";

/** Worker 外壳里单独滚动的内容区带 data-scroll-reset（app/ui/shell-worker.tsx），
 * 底栏 TabBar 是它的下一个兄弟。根布局的包裹层（app/root.tsx）也带这个属性，
 * 不能只按属性选内容区。 */
const SCROLL_AREA = "[data-scroll-reset]";

test("Worker 在「我的」页点「Sign out」：整页回到首页、会话作废；390 宽下按钮没被底栏遮挡", async ({
  page,
}) => {
  await repo.createUser({ phone: LOGOUT_WORKER_PHONE, role: "worker" });
  await login(page, LOGOUT_WORKER_PHONE, "/worker/me");

  // 表单结构：/logout 是没有组件的 resource route，按钮所在的原生表单必须
  // 整页 POST /logout；表单是页面根节点的最后一个子元素（内容流末尾）。
  const signOut = page.getByRole("button", { name: "Sign out", exact: true });
  await expect(signOut).toHaveCount(1);
  await expect(signOut).toHaveAttribute("type", "submit");
  const logoutForm = page.locator("form[action='/logout']");
  await expect(logoutForm).toHaveCount(1);
  await expect(logoutForm).toHaveAttribute("method", "post");
  await expect(
    logoutForm.locator("xpath=..").locator(":scope > :last-child[action='/logout']"),
  ).toHaveCount(1);

  // 手机视口（验收标准 3）：底栏 TabBar 由外壳渲染、内容区单独滚动。滚到
  // 内容末尾后，按钮整个落在底栏上方。
  await page.setViewportSize({ width: 390, height: 844 });
  const tabBar = page.locator(`${SCROLL_AREA} ~ nav`);
  await expect(tabBar).toHaveCount(1);
  await expect(tabBar).toBeVisible();
  const scrollArea = tabBar.locator("xpath=preceding-sibling::*[1]");
  await expect(scrollArea).toHaveAttribute("data-scroll-reset", "true");
  await scrollArea.evaluate((element) => {
    element.scrollTo(0, element.scrollHeight);
  });
  await expect(signOut).toBeInViewport();
  const button = await signOut.boundingBox();
  const bar = await tabBar.boundingBox();
  if (!button || !bar) {
    throw new Error("退出按钮或底栏没有布局盒子");
  }
  expect(button.y + button.height).toBeLessThanOrEqual(bar.y);
  await page.screenshot({ path: "test-results/worker-1525-sign-out-390.png" });

  // 点击：原生表单发起整页导航——导航请求本身就是 POST /logout，响应
  // 302 到 /（换成 React Router 的 <Form> 走 fetch，这里等不到导航请求）。
  const logoutNavigation = page.waitForResponse(
    (response) =>
      response.request().isNavigationRequest() &&
      new URL(response.url()).pathname === "/logout",
  );
  await signOut.click();
  const signedOut = await logoutNavigation;
  expect(signedOut.request().method()).toBe("POST");
  expect(signedOut.status()).toBe(302);
  expect(signedOut.headers().location).toBe("/");
  await expect(page).toHaveURL("/");

  // 未登录的首页：去登录的链接可见、唯一。
  const loginLink = page.getByRole("link", { name: "Log in", exact: true });
  await expect(loginLink).toHaveCount(1);
  await expect(loginLink).toBeVisible();

  // 会话已作废：受保护页面 302 到 /login（带 redirectTo），页面落到登录页。
  const guarded = page.waitForResponse(
    (response) =>
      response.request().isNavigationRequest() &&
      new URL(response.url()).pathname === "/worker/jobs",
  );
  await page.goto("/worker/jobs");
  const redirected = await guarded;
  expect(redirected.status()).toBe(302);
  expect(redirected.headers().location).toMatch(/^\/login\?redirectTo=/);
  await expect(page).toHaveURL(/\/login\?redirectTo=/);
});
