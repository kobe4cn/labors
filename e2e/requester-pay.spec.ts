// 个人 Requester 付款页（#1011，#520 拆）的浏览器验收：三行金额
// （Job 价格 / Service Fee / 合计）、本人门禁（Worker 得 404）、非
// pendingPayment 跳回 Job 详情；#1482 起待付款的单从列表和详情页的
// 「Pay now」入口回到本页。pendingPayment 的 Job 在测试进程里
// 直写库：e2e 用生产构建起服务、不配 Stripe，从 UI 发布会 503，夹具
// 的 publishE2eJob 也包着 withInstantPayment、发布即 open——都停在
// 不了 pendingPayment。造数只写 jobs / job_payments，不碰
// e2e/support/flow.ts（主链路夹具）。
import { expect, test, type Page } from "@playwright/test";

import { PRESET_CATEGORIES, snapshotOf } from "../app/core/category";
import { marketplace, repo } from "./support/db";
import { publishE2eJob } from "./support/flow";
import { login } from "./support/login";
import { fullPageScreenshot } from "./support/screenshot";

const REQUESTER_PHONE = "+64210000001";
const WORKER_PHONE = "+64210000002";

/**
 * 一张停在 pendingPayment 的 $120 general-repair 单 + pending 付款记录
 * （fee $6.00 = 生效全局费率 5% + $0，与发布时按 Category 快照费率算出的一致）。
 * repo 直写（saveJobAwaitingPayment 同一事务落 Job 与付款记录），时间窗
 * 取明天，与生产发布的形状一致。
 */
async function seedAwaitingPaymentJob() {
  const preset = PRESET_CATEGORIES.find((c) => c.id === "general-repair");
  if (!preset) {
    throw new Error("PRESET_CATEGORIES 里没有 general-repair");
  }
  const start = new Date(Date.now() + 24 * 60 * 60 * 1000);
  const job = await repo.saveJobAwaitingPayment(
    {
      requesterId: "requester-1",
      title: "E2E pay page job",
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
    { price: 12_000, fee: 600 },
  );
  // #1012 起 loader 要求付款记录已有 intent id 才往下走，否则 302 回详情；
  // 门槛不配 Stripe 公钥（网关不被调用），id 用占位即可；intent id 全局
  // 唯一（PaymentIntentConflictError），每张 Job 各用一个。
  await repo.setJobPaymentIntent(job.id, `pi_e2e_pay_${job.id}`);
  return job;
}

/** 没配 Stripe 时付款页的样子（#1012）：标题、三行金额分开、暂时无法
 *  付款的提示，没有付款按钮。从列表 / 详情页的入口进来后用它核对落地
 *  页（#1482）。断言都等元素可见，不靠固定延时。 */
async function expectPayPageWithoutStripe(page: Page) {
  await expect(
    page.getByRole("heading", { name: "Pay for this job" }),
  ).toBeVisible();
  await expect(
    page.getByText("Job price", { exact: true }).locator(".."),
  ).toContainText("NZ$120.00");
  await expect(
    page.getByText("Service Fee", { exact: true }).locator(".."),
  ).toContainText("NZ$6.00");
  await expect(page.getByText("Total due").locator("..")).toContainText(
    "NZ$126.00",
  );
  await expect(
    page.getByText("Online payment is temporarily unavailable"),
  ).toBeVisible();
  // 否定断言前先确认按钮定位在页面上唯一缺失：表单没渲染，Pay now
  // 按钮一个都不该有。
  await expect(page.getByRole("button", { name: "Pay now" })).toHaveCount(0);
}

// #1482：离开付款页后，待付款的单从列表和详情页都能回到付款页。
test("列表里待付款的行有「Pay now」入口：点进付款页，看到标题与三行金额（#1482）", async ({ page }) => {
  const job = await seedAwaitingPaymentJob();
  await login(page, REQUESTER_PHONE, "/requester/jobs");

  // 该行 = 标题链接指向这张 Job 的表格行（先断言恰好一行）。e2e 只跑
  // Desktop Chrome，手机卡片的 md:hidden 链接不可见，getByRole 不命中，
  // 所以行内叫「Pay now」的链接恰好一个。
  const row = page
    .getByRole("row")
    .filter({ has: page.locator(`a[href="/requester/jobs/${job.id}"]`) });
  await expect(row).toHaveCount(1);
  const payLink = row.getByRole("link", { name: "Pay now" });
  await expect(payLink).toHaveCount(1);
  await expect(payLink).toHaveAttribute(
    "href",
    `/requester/jobs/${job.id}/pay`,
  );
  await payLink.click();

  await expect(page).toHaveURL(`/requester/jobs/${job.id}/pay`);
  await expectPayPageWithoutStripe(page);
});

test("详情页价格卡下有「Pay now」按钮：点进付款页（#1482）", async ({ page }) => {
  const job = await seedAwaitingPaymentJob();
  await login(page, REQUESTER_PHONE, `/requester/jobs/${job.id}`);

  const payButton = page.getByRole("link", { name: "Pay now" });
  await expect(payButton).toHaveCount(1);
  // 非回跳打开（URL 不带 paid=1）：没有「付款确认中」提示（#1874）。
  await expect(page.getByRole("status")).toHaveCount(0);
  await expect(payButton).toHaveAttribute(
    "href",
    `/requester/jobs/${job.id}/pay`,
  );
  await payButton.click();

  await expect(page).toHaveURL(`/requester/jobs/${job.id}/pay`);
  await expectPayPageWithoutStripe(page);
});

test("本人打开：Job 价格、Service Fee、合计三行分开，没配 Stripe 显示暂时无法付款（#1012）", async ({ page }) => {
  const job = await seedAwaitingPaymentJob();
  await login(page, REQUESTER_PHONE, `/requester/jobs/${job.id}/pay`);

  // 本页只有一张金额卡（没有详情页那些 <dialog>），不用 .first() 限定。
  await expect(
    page.getByRole("heading", { name: "Pay for this job" }),
  ).toBeVisible();
  await expect(
    page.getByText("Job price", { exact: true }).locator(".."),
  ).toContainText("NZ$120.00");
  await expect(
    page.getByText("Service Fee", { exact: true }).locator(".."),
  ).toContainText("NZ$6.00");
  await expect(page.getByText("Total due").locator("..")).toContainText(
    "NZ$126.00",
  );
  // 门槛不配 Stripe 公钥：显示「暂时无法付款」提示，不渲染付款控件
  // （Payment Element 只在公钥与 client secret 齐了才出现，#1012）。
  await expect(
    page.getByText("Online payment is temporarily unavailable"),
  ).toBeVisible();
  // 否定断言前先确认按钮定位在页面上唯一缺失：表单没渲染，Pay now
  // 按钮一个都不该有。
  await expect(page.getByRole("button", { name: "Pay now" })).toHaveCount(0);
});

test("Worker 打开同一地址：404", async ({ page }) => {
  const job = await seedAwaitingPaymentJob();
  await login(page, WORKER_PHONE, "/");
  // 未参与门禁的非本人直接 404：root ErrorBoundary 出正式错误页。
  const response = await page.goto(`/requester/jobs/${job.id}/pay`);
  expect(response?.status()).toBe(404);
  await expect(page.getByRole("heading", { name: "Page not found" })).toBeVisible();
});

test("open 的 Job：302 回详情页，看到可抢状态", async ({ page }) => {
  // publishE2eJob 发布后立刻 open（withInstantPayment）。
  const job = await publishE2eJob("requester-1");
  await login(page, REQUESTER_PHONE, "/");
  await page.goto(`/requester/jobs/${job.id}/pay`);

  await expect(page).toHaveURL(`/requester/jobs/${job.id}`);
  // Requester 详情页对 open 的文案是「Waiting for a worker」
  // （requester.status.open，Worker 侧才是「可抢」）。
  await expect(
    page
      .getByRole("heading", { level: 1 })
      .getByText("Waiting for a worker", { exact: true }),
  ).toBeVisible();
});

// #1874：付款回跳（?paid=1）先到、webhook 后到。详情页发现付款还没确认
// 时显示「付款确认中」（提示与状态签，#3406）并收起 Pay now，浏览器端
// 每 2 秒重取一次（最多 15 次）；确认到账后不刷新页面直接看到新状态。
// webhook 用测试进程调真实的 confirmJobPayment 模拟（与 Stripe webhook
// 同一命令：pendingPayment + 记录 pending → settleJobPayment 转 open）。
test("付款回跳先到、webhook 后到：详情页自动等结果，确认后免刷新看到新状态（#1874）", async ({ page }) => {
  const job = await seedAwaitingPaymentJob();
  await login(page, REQUESTER_PHONE, "/");
  // Stripe 成功回跳的形状：?paid=1 之外还带 redirect_status 与
  // payment_intent（client secret 不会出现在回跳 URL，loader 也只读 paid）。
  await page.goto(
    `/requester/jobs/${job.id}?paid=1&redirect_status=succeeded&payment_intent=pi_e2e_pay_${job.id}`,
  );

  // 回跳先到：付款还没确认——「付款确认中」提示在（info 色调，
  // role="status"），标题旁状态签同换「Confirming payment」（#3406，
  // 不再是「Awaiting payment」），Pay now 收起。
  const confirming = page.getByRole("status").filter({
    hasText: "Confirming payment",
  });
  await expect(confirming).toHaveCount(1);
  const confirmingBadge = page
    .getByRole("heading", { level: 1 })
    .getByText("Confirming payment", { exact: true });
  await expect(confirmingBadge).toHaveCount(1);
  await expect(confirmingBadge).toBeVisible();
  await expect(page.getByRole("link", { name: "Pay now" })).toHaveCount(0);

  // 两种宽度各截一张（1280 / 390，en）：这张提示是本票新增的页面变化。
  await fullPageScreenshot(
    page,
    "test-results/payment-return-1874-confirming-desktop-en.png",
  );
  await page.setViewportSize({ width: 390, height: 844 });
  await fullPageScreenshot(
    page,
    "test-results/payment-return-1874-confirming-390-en.png",
  );

  // webhook 后到：测试进程直调 confirmJobPayment（无 intent 参数的现行
  // 分支就是给「已拿到回执」的推进用的）。
  await marketplace().confirmJobPayment(job.id);

  // 不刷新、不导航：轮询的 revalidate 自己把新状态带出来（Job 转 open，
  // 提示消失，Playwright 的自动重试覆盖 2 秒的轮询间隔）。
  const waitingBadge = page
    .getByRole("heading", { level: 1 })
    .getByText("Waiting for a worker", { exact: true });
  await expect(waitingBadge).toHaveCount(1);
  await expect(waitingBadge).toBeVisible();
  // 新状态签在且唯一之后再否定：确认中的状态签与提示都消失。
  await expect(confirmingBadge).toHaveCount(0);
  await expect(confirming).toHaveCount(0);
  // 确认后也不该再有付款入口：open 单没有 Pay now。
  await expect(page.getByRole("link", { name: "Pay now" })).toHaveCount(0);
});
