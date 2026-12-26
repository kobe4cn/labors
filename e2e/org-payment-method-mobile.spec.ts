// Organization 付款方式页手机窄屏 e2e（#3025，R5-04）：管理员从底部导航
// 「企业」（en：Organization）进付款方式页，iPhone 15 393×852@DPR3 与
// Pixel 8 412×915@DPR2.625（机型表与截图写法同 refund-registration-mobile）
// 下页面不横向溢出、绑定区域完整可见，两台机型各截一张。
//
// 实例选择：主服务收款开关关着（STRIPE_ALLOW_TEST_KEYS 置空），付款方式页
// loader 在进命令层前就 503（organization-walkthrough 同款），页面根本不
// 渲染——所以本 spec 的 baseURL 用 run.ts 另起的收款实例
//（E2E_PAYMENT_BASE_URL，#1994：STRIPE_ALLOW_TEST_KEYS=true）。
//
// 不点「Add payment method」：收款实例有 publishableKey（测试前缀假值），
// 点了会真调网关建 Customer / SetupIntent，而外部服务桩只桩了
// /v1/refunds 与 /v1/payment_intents（run.ts：其余接口回 503），intent=start
// 会以 500 收场且页面不渲染错误提示（fetcher 错误，#1923 只给 confirm 留了
// 提示）。所以「绑定区域」断言卡片内的空态 + 按钮；Payment Element 要等
// intent=start 成功拿到 clientSecret 才挂载，e2e 里走不到，Card 输入框的
// 可见性由 Stripe 测试模式人工复验覆盖（票面验收 3，PR 正文写明）。布局
// 修正在 StripeSetupForm 的组件测试里断言（accordion + card 排第一）。
// 防御起见仍挡掉 js.stripe.com：CI 不连外网，真加载了也是挂。
//
// 造数据与登录照 organization-walkthrough：号码 +64210000245 整场唯一，
// 不用种子账号（发码 60 秒限频，整场只登录一次，两台手机共用
// storageState）；组织名整场唯一（e2e 串行共用一个库）。注册组织走 UI
//（列表页没有别的入口，walkthrough 同款步骤），入口自底部导航进列表页。
import {
  expect,
  test,
  type BrowserContext,
  type Locator,
  type Page,
  type TestInfo,
} from "@playwright/test";

import { repo } from "./support/db";
import { pngSize } from "./support/job-map";
import { loginSoon } from "./support/login";
import { clickNav } from "./support/navigation";

const PAYMENT_BASE_URL = process.env.E2E_PAYMENT_BASE_URL;
if (PAYMENT_BASE_URL === undefined) {
  throw new Error(
    "e2e 缺少 E2E_PAYMENT_BASE_URL：应由 npm run e2e（e2e/run.ts）注入收款实例地址",
  );
}

const ADMIN_PHONE = "+64210000245";
const ORG_NAME = "E2E Org PM Mobile 3025 Ltd";
const NZBN = "9429041234507";

/** #3025 验收的两台手机。 */
type Viewport = { width: number; height: number };
const DEVICES = [
  { key: "iphone15", viewport: { width: 393, height: 852 }, dpr: 3 },
  { key: "pixel8", viewport: { width: 412, height: 915 }, dpr: 2.625 },
] as const;

/** 元素的横向溢出量（scrollWidth − clientWidth，溢出为正）。 */
const overflowOf = (locator: Locator) =>
  locator.evaluate((el) => el.scrollWidth - el.clientWidth);

/** 手机视口截图（写法同 refund-registration-mobile 的 takeShot）：按机型
 * 命名存进 test-results 并挂成附件，断言尺寸是机型视口对应的物理像素。
 * focus 是「Add payment method」按钮——绑定区域在页面下方，先滚进视口再截。 */
async function takeShot(
  testInfo: TestInfo,
  name: string,
  page: Page,
  viewport: Viewport,
  dpr: number,
  focus: Locator,
): Promise<void> {
  const file = testInfo.outputPath(name);
  await focus.scrollIntoViewIfNeeded();
  await expect(focus).toBeInViewport();
  await page.screenshot({ path: file });
  const size = await pngSize(file);
  // 物理像素 = 视口 × DPR（同 refund-registration-mobile）。
  expect(size.width, name).toBe(Math.round(viewport.width * dpr));
  expect(size.height, name).toBe(Math.round(viewport.height * dpr));
  await testInfo.attach(name.replace(/\.png$/, ""), {
    path: file,
    contentType: "image/png",
  });
}

/** 从底部导航进到本场的付款方式页，断言绑定区域布局（#3025 验收 2）：
 * 页面不横向溢出（main 与 root 外包层分别断言——两层都是
 * overflow-y-auto，x 方向也算 auto，document.scrollingElement 查不出来，
 * main-flow #814 同款分层断言）、绑定卡片自身不溢出，标题、空态与绑定
 * 按钮都在视口内。返回「Add payment method」按钮（截图的 focus）。 */
async function assertBindingAreaVisible(page: Page): Promise<Locator> {
  // 入口照验收：底部导航「企业」（en：Organization）进组织列表。
  await clickNav(page, /^Requester mobile navigation$/, /^Organization$/);
  await expect(page).toHaveURL(/\/requester\/organizations$/);
  const row = page
    .locator("[data-organization-row]")
    .filter({ hasText: ORG_NAME });
  await expect(row).toHaveCount(1);
  await row.getByRole("link", { name: "Payment method" }).click();
  await expect(page).toHaveURL(/\/requester\/organizations\/[^/]+\/payment-method$/);

  await expect(
    page.getByRole("heading", { name: "Payment method", exact: true }),
  ).toBeVisible();
  // 绑定区域：未绑定的空态 + 绑定按钮（见文件头，不点绑定）。
  const empty = page.getByText("No payment method saved yet");
  await expect(empty).toHaveCount(1);
  const bind = page.getByRole("button", { name: "Add payment method" });
  await expect(bind).toHaveCount(1);

  // 绑定区域完整可见：标题、空态、按钮都不被裁切。
  await expect(
    page.getByRole("heading", { name: "Payment method", exact: true }),
  ).toBeInViewport();
  await expect(empty).toBeInViewport();
  await expect(bind).toBeInViewport();

  // 页面不横滚：main 与 root 外包层分别断言（refund-registration-mobile
  // 同款）；绑定卡片自身也不横向溢出。
  await expect
    .poll(() => overflowOf(page.locator("main")))
    .toBeLessThanOrEqual(0);
  await expect
    .poll(() => overflowOf(page.locator("body > div.flex.min-h-0")))
    .toBeLessThanOrEqual(0);
  const card = page.locator("div.rounded-card.border");
  await expect(card).toHaveCount(1);
  expect(await overflowOf(card)).toBeLessThanOrEqual(0);
  return bind;
}

test("付款方式页手机窄屏：无横向溢出、绑定区域完整可见（#3025）", async ({
  browser,
}, testInfo) => {
  test.setTimeout(240_000);
  await repo.createUser({ phone: ADMIN_PHONE, role: "requester" });

  // 第一台手机（iPhone 15）里登录并注册组织；登录态存下来给第二台复用。
  const first = await browser.newContext({
    baseURL: PAYMENT_BASE_URL,
    viewport: DEVICES[0].viewport,
    deviceScaleFactor: DEVICES[0].dpr,
  });
  let storageState: Awaited<ReturnType<BrowserContext["storageState"]>>;
  try {
    const page = await first.newPage();
    // CI 不连外网：真去加载 js.stripe.com 也是挂，防御性挡掉（本页 Elements
    // 只在点绑定成功后挂载，正常走不到；top-up 系列同款写法）。
    await page.route("https://js.stripe.com/**", (route) => route.abort());
    await loginSoon(page, ADMIN_PHONE, "/");
    await clickNav(page, /^Requester mobile navigation$/, /^Organization$/);
    await expect(page).toHaveURL(/\/requester\/organizations$/);

    // 注册组织（walkthrough 同款步骤），本人成为管理员。
    await page.getByRole("link", { name: "Register an Organization" }).click();
    await expect(page).toHaveURL(/\/requester\/organizations\/new$/);
    await page.getByLabel("Organization name").fill(ORG_NAME);
    await page.getByLabel("NZBN").fill(NZBN);
    await page.getByRole("button", { name: "Register", exact: true }).click();
    await expect(page).toHaveURL(/\/requester\/organizations$/);
    const row = page
      .locator("[data-organization-row]")
      .filter({ hasText: ORG_NAME });
    await expect(row).toHaveCount(1);
    await expect(row.locator("[data-organization-role]")).toHaveText("Admin");

    await assertBindingAreaVisible(page);
    await takeShot(
      testInfo,
      "org-payment-method-3025-iphone15.png",
      page,
      DEVICES[0].viewport,
      DEVICES[0].dpr,
      page.getByRole("button", { name: "Add payment method" }),
    );
    storageState = await first.storageState();
  } finally {
    await first.close();
  }

  // 第二台手机（Pixel 8）复用登录态，同样的入口与断言。
  const second = await browser.newContext({
    baseURL: PAYMENT_BASE_URL,
    viewport: DEVICES[1].viewport,
    deviceScaleFactor: DEVICES[1].dpr,
    storageState,
  });
  try {
    const page = await second.newPage();
    await page.route("https://js.stripe.com/**", (route) => route.abort());
    await page.goto("/");
    await assertBindingAreaVisible(page);
    await takeShot(
      testInfo,
      "org-payment-method-3025-pixel8.png",
      page,
      DEVICES[1].viewport,
      DEVICES[1].dpr,
      page.getByRole("button", { name: "Add payment method" }),
    );
  } finally {
    await second.close();
  }
});
