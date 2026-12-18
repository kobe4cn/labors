// 退出登录的场景 e2e（#1480 拆 4/4、#1527）：照 #1480 的 Scenario 从入口走到
// 结果——未登录首页看到登录入口 → 登录（不带目标）落到角色首页 → 再开 / 仍在
// 角色首页 → 从入口点「退出登录」→ 回到首页看到登录入口 → 再开角色页被送回
// 登录页。Worker 在 390×844、zh-CN 下走（按钮在「我的」页页尾，入口是底栏
// 「我的」）；Requester 在默认视口、英文下走（按钮在页头）。
// 另有三个自己挂 RequesterShell 的页面各一条（/account、Assignment 聊天页的
// Requester 视角、付款页）：页头的「Sign out」唯一，点击回到首页。
//
// 登录走 support/login（测试进程直调发码 + 浏览器提交真实 verify action）。发码
// 有 60 秒限频，同账号一场 e2e 只能登录一次：每条用例各用一个专用号码，避开
// seed 的 …0000xx 段和别的 spec 占用的 …091–099、…152–154。
import {
  expect,
  test,
  type Locator,
  type Page,
} from "@playwright/test";

import { PRESET_CATEGORIES, snapshotOf } from "../app/core/category";
import { repo } from "./support/db";
import { grab, publishE2eJob } from "./support/flow";
import { switchLang } from "./support/lang";
import { login } from "./support/login";

const SCENARIO_WORKER_PHONE = "+64210000155";
const SCENARIO_REQUESTER_PHONE = "+64210000156";
const ACCOUNT_PAGE_PHONE = "+64210000157";
const CHAT_PAGE_PHONE = "+64210000158";
const PAY_PAGE_PHONE = "+64210000159";
/** 聊天页造数时 Grab 的 Worker：页面要有 Assignment 才存在。 */
const CHAT_WORKER_PHONE = "+64210000160";

/** zh-CN 文案（common.home.*、common.ui.signOut、common.nav.worker.me、
 *  worker.shell.navLabel）写死字面量、不引字典：改了措辞这里要变红。 */
const ZH_HOME_TITLE = "欢迎使用 Labors";
const ZH_LOG_IN = "登录";
const ZH_SIGN_OUT = "退出登录";
const ZH_ME = "我的";
const ZH_WORKER_NAV_LABEL = "工人主导航";

/** 未登录的首页 `/`：介绍标题可见，去登录的链接可见且唯一（指向 /login）。 */
async function expectSignedOutHome(
  page: Page,
  lang: "en" | "zh-CN",
): Promise<void> {
  await expect(page).toHaveURL("/");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(
    lang === "zh-CN" ? ZH_HOME_TITLE : "Welcome to Labors",
  );
  const loginLink = page.getByRole("link", {
    name: lang === "zh-CN" ? ZH_LOG_IN : "Log in",
    exact: true,
  });
  await expect(loginLink).toHaveCount(1);
  await expect(loginLink).toBeVisible();
  await expect(loginLink).toHaveAttribute("href", "/login");
}

/** Requester 页头（唯一的 <header>）里唯一的退出按钮：type=submit，所在表单
 *  原生 POST /logout——/logout 是没有组件的 resource route，换成 React Router
 *  的 <Form> 会走 fetch、不整页跳转。定位限定在 <header> 内：页面内容里还有
 *  别的表单（/account 的姓名表单、聊天页的发送表单）。 */
async function headerSignOutButton(page: Page): Promise<Locator> {
  const header = page.locator("header");
  await expect(header).toHaveCount(1);
  const signOut = header.getByRole("button", {
    name: "Sign out",
    exact: true,
  });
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

/** 点退出之后：POST /logout 302 到 /、首页出现去登录的链接，会话作废后
 *  guardedPath 被送回登录页。logIn 是这个界面语言下首页登录链接的文案。 */
async function clickSignOutAndAssertSignedOut(
  page: Page,
  signOut: Locator,
  guardedPath: string,
  logIn: string,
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
  const loginLink = page.getByRole("link", { name: logIn, exact: true });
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

test("Worker 场景（zh-CN、390×844）：首页「登录」→ 登录落到 /worker/jobs → 再开 / 仍在角色首页 → 底栏「我的」→ 页尾「退出登录」→ 回 /；再开 /worker/jobs 被送回 /login", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await repo.createUser({ phone: SCENARIO_WORKER_PHONE, role: "worker" });

  // 未登录先切 zh-CN：写的是 lang cookie；账号没有语言偏好，登录后界面语言
  // 仍跟着 cookie（退出后 cookie 还在，回到首页还是中文）。
  await page.goto("/");
  await switchLang(page, "zh-CN");
  await expectSignedOutHome(page, "zh-CN");

  // 入口：首页的「登录」去登录页；登录不带目标，落到 Worker 的角色首页。
  await page.getByRole("link", { name: ZH_LOG_IN, exact: true }).click();
  await expect(page).toHaveURL("/login");
  await login(page, SCENARIO_WORKER_PHONE, "/");
  await expect(page).toHaveURL("/worker/jobs");

  // 已登录再打开 /：仍回角色首页。
  await page.goto("/");
  await expect(page).toHaveURL("/worker/jobs");

  // 入口：底栏「我的」。
  const tabBar = page.getByRole("navigation", { name: ZH_WORKER_NAV_LABEL });
  await expect(tabBar).toHaveCount(1);
  const meLink = tabBar.getByRole("link", { name: ZH_ME, exact: true });
  await expect(meLink).toHaveCount(1);
  await meLink.click();
  await expect(page).toHaveURL("/worker/me");

  // 「我的」页页尾的「退出登录」：390 宽下在外壳单独滚动的内容区最底
  // （底栏 TabBar 的前一个兄弟），先滚到底再点。
  const signOut = page.getByRole("button", { name: ZH_SIGN_OUT, exact: true });
  await expect(signOut).toHaveCount(1);
  await expect(signOut).toHaveAttribute("type", "submit");
  const scrollArea = page.locator(
    `:has(+ nav[aria-label="${ZH_WORKER_NAV_LABEL}"])`,
  );
  await expect(scrollArea).toHaveCount(1);
  await expect(scrollArea).toHaveAttribute("data-scroll-reset", "true");
  await scrollArea.evaluate((element) => {
    element.scrollTo(0, element.scrollHeight);
  });
  await expect(signOut).toBeInViewport();

  await clickSignOutAndAssertSignedOut(page, signOut, "/worker/jobs", ZH_LOG_IN);
});

test("Requester 场景：首页「Log in」→ 登录落到 /requester/jobs → 再开 / 仍在角色首页 → 页头「Sign out」→ 回 /；再开 /requester/jobs 被送回 /login", async ({
  page,
}) => {
  await repo.createUser({ phone: SCENARIO_REQUESTER_PHONE, role: "requester" });

  await page.goto("/");
  await expectSignedOutHome(page, "en");

  await page.getByRole("link", { name: "Log in", exact: true }).click();
  await expect(page).toHaveURL("/login");
  await login(page, SCENARIO_REQUESTER_PHONE, "/");
  await expect(page).toHaveURL("/requester/jobs");

  // 已登录再打开 /：仍回角色首页。
  await page.goto("/");
  await expect(page).toHaveURL("/requester/jobs");
  await expect(page.getByRole("heading", { name: "My jobs" })).toBeVisible();

  const signOut = await headerSignOutButton(page);
  await clickSignOutAndAssertSignedOut(
    page,
    signOut,
    "/requester/jobs",
    "Log in",
  );
});

test("Requester 的 /account：页头有唯一的「Sign out」，点击回到 /、会话作废", async ({
  page,
}) => {
  await repo.createUser({ phone: ACCOUNT_PAGE_PHONE, role: "requester" });

  await login(page, ACCOUNT_PAGE_PHONE, "/");
  await page.goto("/account");
  await expect(page).toHaveURL("/account");
  await expect(
    page.getByRole("heading", { name: "Account", level: 1 }),
  ).toBeVisible();

  const signOut = await headerSignOutButton(page);
  await clickSignOutAndAssertSignedOut(page, signOut, "/account", "Log in");
});

test("Requester 视角的 Assignment 聊天页：页头有唯一的「Sign out」，点击回到 /、会话作废", async ({
  page,
}) => {
  const requester = await repo.createUser({
    phone: CHAT_PAGE_PHONE,
    role: "requester",
  });
  // Grab 用现建的 Worker，不用 worker-1：抢到的单会留在它的「进行中」里，
  // 弄脏 main-flow.spec.ts 对 worker-1 列表的断言（写法同那边的「Grab 后
  // 取消」）；Time Window 与别的单重不重叠也就无关了。
  const chatWorker = await repo.createUser({
    phone: CHAT_WORKER_PHONE,
    role: "worker",
  });
  const job = await publishE2eJob(requester.id, "E2E sign-out chat job");
  const assignment = await grab(chatWorker.id, job.id);

  await login(page, CHAT_PAGE_PHONE, "/");
  await page.goto(`/assignments/${assignment.id}/chat`);
  await expect(page).toHaveURL(`/assignments/${assignment.id}/chat`);
  await expect(
    page.getByRole("heading", { name: "Chat", level: 1 }),
  ).toBeVisible();

  const signOut = await headerSignOutButton(page);
  await clickSignOutAndAssertSignedOut(
    page,
    signOut,
    `/assignments/${assignment.id}/chat`,
    "Log in",
  );
});

/**
 * 一张停在 pendingPayment 的 $120 general-repair 单 + pending 付款记录
 * （写法同 requester-pay.spec.ts 的同名夹具，requesterId 换成参数）。
 * repo 直写：e2e 用生产构建起服务、不配 Stripe，从 UI 发布停不到
 * pendingPayment。时间窗取明天，与生产发布的形状一致。
 */
async function seedAwaitingPaymentJob(requesterId: string) {
  const preset = PRESET_CATEGORIES.find((c) => c.id === "general-repair");
  if (!preset) {
    throw new Error("PRESET_CATEGORIES 里没有 general-repair");
  }
  const start = new Date(Date.now() + 24 * 60 * 60 * 1000);
  const job = await repo.saveJobAwaitingPayment(
    {
      requesterId,
      title: "E2E sign-out pay page job",
      description: { text: "Waiting for payment.", lang: "en" },
      price: 12_000,
      timeWindow: {
        start,
        end: new Date(start.getTime() + 2 * 60 * 60 * 1000),
      },
      status: "open",
      publishedAt: new Date(),
      category: snapshotOf(preset),
    },
    { price: 12_000, fee: 630 },
  );
  // 付款页 loader 要求付款记录已有 intent id，否则 302 回详情页（详情页页头
  // 也有退出按钮，那样这条用例就测不到付款页了）；门槛不配 Stripe 公钥，
  // id 用占位即可，每张 Job 各用一个（intent id 全局唯一）。
  await repo.setJobPaymentIntent(job.id, `pi_e2e_signout_${job.id}`);
  return job;
}

test("Requester 付款页：页头有唯一的「Sign out」，点击回到 /、会话作废", async ({
  page,
}) => {
  const requester = await repo.createUser({
    phone: PAY_PAGE_PHONE,
    role: "requester",
  });
  const job = await seedAwaitingPaymentJob(requester.id);

  await login(page, PAY_PAGE_PHONE, "/");
  const payPath = `/requester/jobs/${job.id}/pay`;
  await page.goto(payPath);
  await expect(page).toHaveURL(payPath);
  await expect(
    page.getByRole("heading", { name: "Pay for this job", level: 1 }),
  ).toBeVisible();

  const signOut = await headerSignOutButton(page);
  await clickSignOutAndAssertSignedOut(page, signOut, payPath, "Log in");
});
