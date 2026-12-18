// 退出登录 e2e（#1480 拆 2/4、3/4：Worker 见 #1525，Requester / Operator 见
// #1526）：点「Sign out」——原生表单 POST /logout 作废会话、整页跳回首页 `/`
//（未登录的首页有去登录的链接）；之后再开受保护的页面会被送回登录页。
// Worker 的按钮在「我的」页页尾，Requester / Operator 的在页头。
// 手机视口（390×844）：Worker 按钮整个在底栏上方、点击成功，证明没被外壳的
// TabBar 遮挡；Requester 顶栏很挤（铃铛 + 用户菜单 + 退出按钮），按钮要 44px
// 高、整个落在视口内、点击成功；Operator 顶栏遇到很长的名字时省略的是名字，
// 退出按钮不会被挤出屏幕。
// 登录走 support/login（直调发码 + 浏览器提交真实 verify action）。发码有
// 60 秒限频、同账号一场 e2e 只能登录一次：账号是本 spec 专用的号，避开
// seed 的 …0000xx 段——main-flow.spec.ts 从 +64210000099 往下占那一段。
import {
  expect,
  test,
  type Locator,
  type Page,
} from "@playwright/test";

import { repo } from "./support/db";
import { login } from "./support/login";

const LOGOUT_WORKER_PHONE = "+64210000152";
const LOGOUT_REQUESTER_PHONE = "+64210000153";
const LOGOUT_OPERATOR_PHONE = "+64210000154";

/** Worker 外壳里单独滚动的内容区带 data-scroll-reset（app/ui/shell-worker.tsx），
 * 底栏 TabBar 是它的下一个兄弟。根布局的包裹层（app/root.tsx）也带这个属性，
 * 不能只按属性选内容区。 */
const SCROLL_AREA = "[data-scroll-reset]";

/** Requester / Operator 页头（唯一的 <header>）里唯一的「Sign out」按钮：
 *  type=submit，所在表单原生 POST /logout——/logout 是没有组件的 resource
 *  route，换成 React Router 的 <Form> 会走 fetch、不整页跳转。定位限定在
 *  <header> 内：两个角色的页面内容里还有别的表单（筛选、列表）。 */
async function headerSignOutButton(page: Page): Promise<Locator> {
  const header = page.locator("header");
  await expect(header).toHaveCount(1);
  const signOut = header.getByRole("button", { name: "Sign out", exact: true });
  await expect(signOut).toHaveCount(1);
  await expect(signOut).toHaveAttribute("type", "submit");
  const logoutForm = header.locator("form[action='/logout']");
  await expect(logoutForm).toHaveCount(1);
  await expect(logoutForm).toHaveAttribute("method", "post");
  // 按钮就在这张表单里。
  await expect(
    logoutForm.getByRole("button", { name: "Sign out", exact: true }),
  ).toHaveCount(1);
  return signOut;
}

/** 点退出之后三个外壳都一样（验收标准「点击后到 /，再访问受保护页面 302 到
 *  /login」）：POST /logout 302 到 /、首页出现「Log in」链接、会话作废后
 *  guardedPath 被送回登录页。 */
async function clickSignOutAndAssertSignedOut(
  page: Page,
  signOut: Locator,
  guardedPath: string,
): Promise<void> {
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
      new URL(response.url()).pathname === guardedPath,
  );
  await page.goto(guardedPath);
  const redirected = await guarded;
  expect(redirected.status()).toBe(302);
  expect(redirected.headers().location).toMatch(/^\/login\?redirectTo=/);
  await expect(page).toHaveURL(/\/login\?redirectTo=/);
}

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
    page.locator(":has(> form[action='/logout']:last-child)"),
  ).toHaveCount(1);

  // 手机视口（验收标准 3）：底栏 TabBar 由外壳渲染、内容区单独滚动。滚到
  // 内容末尾后，按钮整个落在底栏上方。
  await page.setViewportSize({ width: 390, height: 844 });
  const tabBar = page.locator(`${SCROLL_AREA} ~ nav`);
  await expect(tabBar).toHaveCount(1);
  await expect(tabBar).toBeVisible();
  // 底栏的前一个兄弟（相邻兄弟选择器，#847 去掉 xpath 上溯）。
  const scrollArea = page.locator(
    ':has(+ nav[aria-label="Worker main navigation"])',
  );
  await expect(scrollArea).toHaveCount(1);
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

  await clickSignOutAndAssertSignedOut(page, signOut, "/worker/jobs");
});

test("Requester 在页头点「Sign out」：整页回到首页、会话作废；390 宽下顶栏按钮 44px 高、没被挤出屏幕", async ({
  page,
}) => {
  await repo.createUser({ phone: LOGOUT_REQUESTER_PHONE, role: "requester" });
  await login(page, LOGOUT_REQUESTER_PHONE, "/requester/jobs");

  const signOut = await headerSignOutButton(page);

  // 手机视口（验收标准 3）：按钮高 ≥44px，整个落在视口内；顶栏其余部分也没有
  // 横向溢出（页面不出横向滚动条）。
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(signOut).toBeVisible();
  const button = await signOut.boundingBox();
  if (!button) {
    throw new Error("退出按钮没有布局盒子");
  }
  expect(button.height).toBeGreaterThanOrEqual(44);
  expect(button.x).toBeGreaterThanOrEqual(0);
  expect(button.x + button.width).toBeLessThanOrEqual(390);
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth),
  ).toBeLessThanOrEqual(390);
  await page.screenshot({ path: "test-results/requester-1526-sign-out-390.png" });

  // 仍然在 390 宽下点击：click() 会确认按钮没有被别的元素盖住。
  await clickSignOutAndAssertSignedOut(page, signOut, "/requester/jobs");
});

test("Operator 在页头点「Sign out」：整页回到首页、会话作废；长名字不会把按钮挤出屏幕", async ({
  page,
}) => {
  // 非种子账号没有 displayName：外壳顶栏按 #1536 的口径显示用户 id 本身
  //（不再是「Unknown user」）。
  const operator = await repo.createUser({
    phone: LOGOUT_OPERATOR_PHONE,
    role: "operator",
    operatorPermission: "general",
  });
  await login(page, LOGOUT_OPERATOR_PHONE, "/operator/jobs");

  const signOut = await headerSignOutButton(page);

  // 窄屏 + 很长的名字（页头显示的名字目前都取自字典、都很短，这里直接把文字
  // 换成长串来模拟）：被省略的是名字，权限标签和退出按钮仍完整在屏幕内。
  await page.setViewportSize({ width: 390, height: 844 });
  // 名字是页头里唯一带截断样式的文字。按文字定位的话，换完文字定位就失效了，
  // 所以先确认它是名字，之后按结构定位。
  const name = page.locator("header span.truncate");
  await expect(name).toHaveCount(1);
  await expect(name).toHaveText(operator.id);
  await name.evaluate((element) => {
    element.textContent =
      "A very very very very very very very long operator name";
  });
  expect(
    await name.evaluate((element) => element.scrollWidth > element.clientWidth),
  ).toBe(true);
  const button = await signOut.boundingBox();
  if (!button) {
    throw new Error("退出按钮没有布局盒子");
  }
  expect(button.height).toBeGreaterThanOrEqual(44);
  expect(button.x + button.width).toBeLessThanOrEqual(390);
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth),
  ).toBeLessThanOrEqual(390);
  // 回调在浏览器里执行，拿不到测试进程的变量：id 作为参数传进去。
  await name.evaluate((element, id) => {
    element.textContent = id;
  }, operator.id);

  await clickSignOutAndAssertSignedOut(page, signOut, "/operator/jobs");
});
