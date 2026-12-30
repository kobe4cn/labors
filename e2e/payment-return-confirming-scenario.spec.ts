// 发单付款场景 e2e（#3423，照父议题 #3343 的 Scenario；验收 3 的「已入账
// 补付放弃提示」已由 #3407 完成并有测试，本票只走「付款确认中」这条线）：
// Requester 从导航「发布」进发单页，未选 Category 时合计卡的服务费行与
// 合计行都显示「Calculated after choosing a Category」、不出现 NZ$0.00
// （#3405）；选 Category 后按生效费率算出 NZ$6.00，两步提交发布跳付款页；
// Stripe 成功回跳（?paid=1，webhook 未到）详情页状态签与合计行都是
// 「Confirming payment」、整页没有「Awaiting payment」，合计行是
// 「Total due (confirming payment)」（#3423 本票新增）；测试进程直调
// confirmJobPayment 模拟 webhook 到账，不刷新页面，轮询把状态签换成
// 「Waiting for a worker」、合计行回到「Total due」。
//
// 收款实例：e2e 的主服务收款开关关着（run.ts），UI 发布 intent=publish 会
// 503，全流程打收款实例（E2E_PAYMENT_BASE_URL，STRIPE_ALLOW_TEST_KEYS=
// "true"，Stripe 调用由 run.ts 的外部服务桩接住）。Payment Element 要从
// js.stripe.com 加载，CI 不连外网：挡掉，付款完成不了，回跳地址由测试
// 直接访问模拟（webhook 也不会来，到账由 confirmJobPayment 代替）。
//
// 账号：+64210003420（Requester），不与别的文件共用（发码 60 秒限频，整场
// 只登录一次，写法同 requester-post-job-fee-rates）。建号前查重再插：用例
// 超时 Playwright 会重启 worker、对同一个共享库重跑，直接插会撞 users
// 手机号唯一约束。不新建启用的 Category（main-flow 按下拉 16 项断言），
// 用跟随全局的预置 house-cleaning（5% + $0）。
import { expect, test, type BrowserContext, type Page } from "@playwright/test";

import { marketplace, repo } from "./support/db";
import { cancelE2eJob } from "./support/flow";
import { pngSize } from "./support/job-map";
import { switchLang } from "./support/lang";
import { loginSoon } from "./support/login";
import { clickNav, waitForHydration } from "./support/navigation";

const PAYMENT_BASE_URL = process.env.E2E_PAYMENT_BASE_URL;
if (PAYMENT_BASE_URL === undefined) {
  throw new Error(
    "e2e 缺少 E2E_PAYMENT_BASE_URL：应由 npm run e2e（e2e/run.ts）注入收款实例地址",
  );
}

const DESKTOP = { width: 1280, height: 720 };
const DEVICES = [
  { key: "iphone15", viewport: { width: 393, height: 852 }, dpr: 3 },
  { key: "pixel8", viewport: { width: 412, height: 915 }, dpr: 2.625 },
] as const;

const REQUESTER = {
  phone: "+64210003420",
  role: "requester",
  displayName: "E2E Payment Return Requester 3420",
} as const;

const REQUESTER_NAV = /^Requester main navigation$/;
const POST_JOB_ITEM = /^Post a job$/;

const JOB_TITLE = "E2E payment return confirming job";
const PRICE_INPUT = "120";
const PRICE_TEXT = "NZ$120.00";
// 预置 house-cleaning 跟随全局费率（5% + $0）：Service Fee NZ$6.00；
// 支付手续费按全局 2.7% + $0.30、基数价格 + Service Fee（12600 × 270‰
// = 340.2 → 340 + 30 = 370 → NZ$3.70）；合计三项 = NZ$129.70（#2993）。
const FEE_TEXT = "NZ$6.00";
const PAYMENT_FEE_TEXT = "NZ$3.70";
const TOTAL_TEXT = "NZ$129.70";
const SERVICE_FEE_PENDING = "Calculated after choosing a Category";

let requesterId: string | undefined;
let context: BrowserContext | undefined;
let page: Page | undefined;
/** 本场 UI 发布的 Job：afterAll 里补到账确认转 open 再取消（见文件头）。 */
let publishedJobId: string | undefined;

test.beforeAll(async ({ browser }) => {
  // 建号查重再插（理由见文件头）。
  if ((await repo.getUserByPhone(REQUESTER.phone)) === undefined) {
    await repo.createUser(REQUESTER);
  }
  requesterId = (await repo.getUserByPhone(REQUESTER.phone))!.id;
  // 全流程打收款实例（文件头）：发布 intent=publish 在主服务会 503。
  context = await browser.newContext({
    baseURL: PAYMENT_BASE_URL,
    viewport: DESKTOP,
  });
  page = await context.newPage();
  // Payment Element 要从 js.stripe.com 加载，CI 不连外网：挡掉，付款页的
  // 金额行是服务端渲染的，不依赖它（写法同 requester-post-job-fee-rates）。
  await page.route("https://js.stripe.com/**", (route) => route.abort());
});

test.afterAll(async () => {
  // UI 发布的单落在收款实例、没有 webhook，可能停在 pendingPayment（用例
  // 在到账断言前失败时）：测试进程直调 confirmJobPayment 转 open 再取消，
  // 不留在所有 Worker 的可抢列表里（写法同 requester-post-job-fee-rates）。
  if (publishedJobId !== undefined && requesterId !== undefined) {
    try {
      const job = await repo.getJob(publishedJobId);
      if (job?.status === "pendingPayment") {
        const payment = await repo.getJobPayment(publishedJobId);
        await marketplace().confirmJobPayment(
          publishedJobId,
          payment?.paymentIntentId,
        );
      }
      if ((await repo.getJob(publishedJobId))?.status === "open") {
        await cancelE2eJob(requesterId, publishedJobId);
      }
    } catch (error) {
      console.error(`清理 Job ${publishedJobId} 失败：${String(error)}`);
    }
  }
  if (context !== undefined) {
    await context.close();
  }
});

/** 详情页价格卡 = main 里有合计标签的那张 bg-card：不能按「Job price」
 *  锚定——到账后单子变 open，改价 / 取消卡（含隐藏的取消确认块）里也有
 *  精确的「Job price」标签，会匹配出两张卡。行 = 标签的父级 flex 行
 *  （app/ui/price-breakdown.tsx）。 */
async function expectDetailPriceRows(
  page: Page,
  totalLabel: string,
  rows: readonly (readonly [string, string])[],
): Promise<void> {
  const card = page
    .locator("main .bg-card")
    .filter({ has: page.getByText(totalLabel, { exact: true }) });
  await expect(card).toHaveCount(1);
  await expect(card).toBeVisible();
  for (const [label, amount] of rows) {
    const label$ = card.getByText(label, { exact: true });
    await expect(label$).toHaveCount(1);
    await expect(label$.locator("..")).toContainText(amount);
  }
}

test("场景：发单页未选 Category 显示占位文案，选 Category 发布付款，回跳「付款确认中」，到账自动显示已付款状态（#3423）", async ({
  browser,
}, testInfo) => {
  // loginSoon 的 too_soon 兜底要等 61 秒，整场流程长（见文件头）。
  test.setTimeout(180_000);
  const requesterPage = page!;
  // 本用例断言英文文案；走真实的 /lang action 切回英文（写法同
  // requester-post-job-fee-rates）。
  await loginSoon(requesterPage, REQUESTER.phone, "/");
  await switchLang(requesterPage, "en");

  // 场景入口：导航「发布」进发单页（走通检查不直接输网址）。
  await clickNav(requesterPage, REQUESTER_NAV, POST_JOB_ITEM);
  await expect(requesterPage).toHaveURL(/\/requester\/jobs\/new$/);

  // 未选 Category：填价格后服务费行与合计行都是占位文案（#3405），不出现
  // NZ$0.00，Job 价格行仍是 NZ$120.00 且只出现一次。
  // networkidle 等 JS 加载完、水合结束（#3391）：水合前填的值会被受控
  // select / input 重置。
  await requesterPage.waitForLoadState("networkidle");
  await requesterPage.getByLabel("Job price").fill(PRICE_INPUT);
  await expect(requesterPage.getByText(SERVICE_FEE_PENDING)).toHaveCount(2);
  await expect(requesterPage.getByText("NZ$0.00")).toHaveCount(0);
  await expect(requesterPage.getByText(PRICE_TEXT)).toHaveCount(1);

  // 选 Category：合计卡按生效的全局费率实时算（house-cleaning 跟随全局
  // 5% + $0），占位文案消失。选完断言值（#3461）：水合把值重置成空时
  // 当场红，不等合计卡金额。
  const categorySelect = requesterPage.locator('select[name="categoryId"]');
  await categorySelect.selectOption("house-cleaning");
  await expect(categorySelect).toHaveValue("house-cleaning");
  await requesterPage.locator('input[name="title"]').fill(JOB_TITLE);
  await requesterPage
    .locator('textarea[name="description"]')
    .fill("Published to check the payment return flow.");
  await requesterPage.locator('input[name="addressStreet"]').fill("1 Main St");
  await requesterPage.locator('input[name="addressSuburb"]').fill("Ōtāhuhu");
  await requesterPage.locator('input[name="addressCity"]').fill("Auckland");
  await requesterPage.locator('input[name="addressPostcode"]').fill("1062");
  // 填完其余字段再断言一次：水合发生在选 Category 之后、填表中途把值
  // 重置的情况，这里也能抓到。
  await expect(categorySelect).toHaveValue("house-cleaning");
  await expect(requesterPage.getByText(SERVICE_FEE_PENDING)).toHaveCount(0);
  await expect(requesterPage.getByText(FEE_TEXT)).toHaveCount(1);
  await expect(requesterPage.getByText(PAYMENT_FEE_TEXT)).toHaveCount(1);
  await expect(requesterPage.getByText(TOTAL_TEXT)).toHaveCount(1);

  // 两步提交发布：302 到付款页。
  await requesterPage.getByRole("button", { name: "Confirm and pay" }).click();
  await expect(
    requesterPage.getByText("Review your job", { exact: true }),
  ).toHaveCount(1);
  await Promise.all([
    requesterPage.waitForURL(/\/requester\/jobs\/[^/]+\/pay$/),
    requesterPage.getByRole("button", { name: "Post at this price" }).click(),
  ]);
  const jobId = new URL(requesterPage.url()).pathname.split("/")[3]!;
  publishedJobId = jobId;
  await expect(
    requesterPage.getByRole("heading", { name: "Pay for this job" }),
  ).toBeVisible();

  // Stripe 成功回跳（webhook 未到）：return_url 只在 ?paid=1 之外带
  // redirect_status 与 payment_intent，payment_intent 取付款记录里发布时
  // 建的 intent id（loader 只读 paid，参数按真实回跳的形状拼全）。
  const payment = await repo.getJobPayment(jobId);
  const paymentIntentId = payment?.paymentIntentId;
  if (paymentIntentId === undefined) {
    throw new Error(`Job ${jobId} 的付款记录没有 paymentIntentId`);
  }
  const returnUrl = `/requester/jobs/${jobId}?paid=1&redirect_status=succeeded&payment_intent=${paymentIntentId}`;
  await requesterPage.goto(returnUrl);
  await waitForHydration(requesterPage);

  // 回跳先到：状态签与提示都是「Confirming payment」（#3406），合计行
  // 是「Total due (confirming payment)」（#3423 本票新增），Pay now 收起，
  // 整页没有「Awaiting payment」（验收标准 1；合计行已按元素断言存在，
  // 再做整页否定断言不会空过）。
  const confirmingBadge = requesterPage
    .getByRole("heading", { level: 1 })
    .getByText("Confirming payment", { exact: true });
  await expect(confirmingBadge).toHaveCount(1);
  await expect(confirmingBadge).toBeVisible();
  const confirmingAlert = requesterPage.getByRole("status").filter({
    hasText: "Confirming payment",
  });
  await expect(confirmingAlert).toHaveCount(1);
  await expect(
    requesterPage.getByText("Total due (confirming payment)", { exact: true }),
  ).toHaveCount(1);
  await expectDetailPriceRows(requesterPage, "Total due (confirming payment)", [
    ["Job price", PRICE_TEXT],
    ["Service Fee", FEE_TEXT],
    ["Payment Fee", PAYMENT_FEE_TEXT],
    ["Total due (confirming payment)", TOTAL_TEXT],
  ]);
  await expect(
    requesterPage.getByRole("link", { name: "Pay now" }),
  ).toHaveCount(0);
  await expect(requesterPage.getByText("Awaiting payment")).toHaveCount(0);

  // 本票新增的页面变化按两台机型截图（写法同 refund-notification）：每台
  // 新开带 deviceScaleFactor 的 context，沿用登录态，重新打开回跳地址
  // （轮询计数从零开始，仍是确认中），断言出图尺寸 = 视口 × DPR。
  const storageState = await context!.storageState();
  for (const device of DEVICES) {
    const shotContext = await browser.newContext({
      baseURL: PAYMENT_BASE_URL,
      viewport: device.viewport,
      deviceScaleFactor: device.dpr,
      storageState,
    });
    try {
      const shotPage = await shotContext.newPage();
      await shotPage.route("https://js.stripe.com/**", (route) =>
        route.abort(),
      );
      await shotPage.goto(returnUrl);
      const shotTotal = shotPage.getByText("Total due (confirming payment)", {
        exact: true,
      });
      await expect(shotTotal).toHaveCount(1);
      await shotTotal.scrollIntoViewIfNeeded();
      await expect(shotTotal).toBeInViewport();
      const file = testInfo.outputPath(
        `payment-return-3423-confirming-${device.key}-en.png`,
      );
      await shotPage.screenshot({ path: file });
      expect(await pngSize(file)).toEqual({
        width: Math.round(device.viewport.width * device.dpr),
        height: Math.round(device.viewport.height * device.dpr),
      });
    } finally {
      await shotContext.close();
    }
  }

  // 截图期间主页面的轮询还在计数（上限约 30 秒）：重开一次回跳地址把
  // 计数归零，确认仍是确认中，再模拟到账，避免慢机上轮询先计满。
  await requesterPage.goto(returnUrl);
  await waitForHydration(requesterPage);
  await expect(confirmingBadge).toHaveCount(1);

  // webhook 到账：测试进程直调 confirmJobPayment（无 intent 参数的现行
  // 分支就是给「已拿到回执」的推进用的，同 #1874 用例）。
  await marketplace().confirmJobPayment(jobId);

  // 不刷新、不导航：轮询的 revalidate 自己把新状态带出来。先断言新状态
  // 签在且唯一（Job 转 open →「Waiting for a worker」），再否定确认中的
  // 状态签与提示都消失；合计行回到「Total due」，金额不变。
  const waitingBadge = requesterPage
    .getByRole("heading", { level: 1 })
    .getByText("Waiting for a worker", { exact: true });
  // 轮询每 2 秒取一次，留足一个慢机周期。
  await expect(waitingBadge).toHaveCount(1, { timeout: 15_000 });
  await expect(waitingBadge).toBeVisible();
  await expect(confirmingBadge).toHaveCount(0);
  await expect(confirmingAlert).toHaveCount(0);
  await expectDetailPriceRows(requesterPage, "Total due", [
    ["Job price", PRICE_TEXT],
    ["Service Fee", FEE_TEXT],
    ["Payment Fee", PAYMENT_FEE_TEXT],
    ["Total due", TOTAL_TEXT],
  ]);
  // 到账后也不该再有付款入口：open 单没有 Pay now。
  await expect(
    requesterPage.getByRole("link", { name: "Pay now" }),
  ).toHaveCount(0);
});
