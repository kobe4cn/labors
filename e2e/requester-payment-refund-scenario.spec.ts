// Requester 付款到退款全流程的场景 e2e（#1877，#1852 拆 6/6）：照父票
// #1852 的 Scenario 把三条已上线的子能力串成一条链路——requester-1 从
// 导航 My jobs 进入待付款单 → 带 paid=1 回跳详情页（自动等付款结果，
// #1874）→ 确认到账后不刷新变 Waiting for a worker → 取消后退款区显示
// 「Refund processing」和两行应退金额（#1875）→ 推进后显示「Refunded」
// 和实际退款金额 → 导航回 My jobs，这一行 Job price、Service Fee 与详情
// 页两行金额一致（#1872）。只写 e2e，不改正式代码。
//
// 付款这一步只能模拟回跳：e2e 服务进程的收款开关关着（e2e/run.ts 的
// STRIPE_ALLOW_TEST_KEYS 为空），走不了真实 Stripe checkout，回跳地址由
// 本用例直接打开（生产里由 Stripe 跳转完成），不加 forbidDirectNavigation。
// webhook 用测试进程直调 confirmJobPayment 模拟（与 Stripe webhook 同一
// 命令）：浏览器端每 2 秒重取一次、最多 15 次（约 30 秒，
// app/requester/payment-return-poller.tsx），confirmJobPayment 要在这个
// 窗口内调用。
//
// 整场 e2e 共用一个库、没有逐用例 truncate，桩记录跨用例累积，
// advanceRefunds 扫的是整个库：列表行按本单 href 定位，退款请求按本单
// PaymentIntent 过滤；不往 system_state 注入未来时钟。
import { expect, test, type Locator, type Page } from "@playwright/test";

import { PRESET_CATEGORIES, snapshotOf } from "../app/core/category";
import { advanceRefunds, marketplace, repo } from "./support/db";
import { stubRefundRequests } from "./support/external-api-stub";
import { login } from "./support/login";
import { clickNav } from "./support/navigation";
import { fullPageScreenshot } from "./support/screenshot";

const REQUESTER_PHONE = "+64210000001";

/** 金额在界面上的文案（Money 组件：NZ$ 加两位小数）。 */
function nzd(cents: number): string {
  return `NZ$${(cents / 100).toFixed(2)}`;
}

/** 详情页 h1 里的状态徽章文案（Requester 视角）。 */
function statusBadge(page: Page, status: string) {
  return page.getByRole("heading", { level: 1 }).getByText(status, {
    exact: true,
  });
}

// seed 的付款金额：fee $6.00 = 生效全局费率 5% + $0，与发布时按 Category 快照费率
// 算出的一致（ADR 0004：Job 价格与 Service Fee 分开）。
const PRICE_CENTS = 12_000;
const FEE_CENTS = 600;

/**
 * 一张停在 pendingPayment 的 $120 general-repair 单 + pending 付款记录。
 * 照 e2e/requester-pay.spec.ts 的同名夹具照写（那边未导出）：repo 直写
 * （saveJobAwaitingPayment 同一事务落 Job 与付款记录），时间窗取明天，与
 * 生产发布的形状一致。intent id 全局唯一（PaymentIntentConflictError），
 * 每张 Job 各用一个；标题本场独有，截图里好认。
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
      title: "E2E payment refund scenario job",
      description: { text: "Paid then refunded in the scenario.", lang: "en" },
      price: PRICE_CENTS,
      timeWindow: {
        start,
        end: new Date(start.getTime() + 2 * 60 * 60 * 1000),
      },
      status: "open",
      publishedAt: new Date(),
      category: snapshotOf(preset),
    },
    { price: PRICE_CENTS, fee: FEE_CENTS },
  );
  // #1012 起 loader 要求付款记录已有 intent id 才往下走，否则 302 回详情；
  // 门槛不配 Stripe 公钥（网关不被调用），id 用占位即可。
  await repo.setJobPaymentIntent(job.id, `pi_e2e_pay_${job.id}`);
  return job;
}

/**
 * 桩上发给某个 PaymentIntent 的退款请求（照 e2e/refund-flow.spec.ts 照
 * 写）：推进规则扫的是整个 e2e 库，前面用例取消、过期过的单的退款也在
 * 记录里——断言前先按本单过滤。
 */
async function refundRequestsFor(paymentIntent: string) {
  return (await stubRefundRequests()).filter(
    (refund) => refund.paymentIntent === paymentIntent,
  );
}

/** 上次推进时间（system_state.lastAdvancedAt）的毫秒数；从没推进过是 null。 */
async function lastAdvancedAt(): Promise<number | null> {
  const state = await repo.getSystemState();
  return state === undefined ? null : state.lastAdvancedAt.getTime();
}

/**
 * 推进一步，并确认规则确实执行了（不是「时钟不动」分支直接返回）：上次
 * 推进时间变了（照 e2e/refund-flow.spec.ts 照写）。
 */
async function advanceOnce(): Promise<void> {
  const advancedBefore = await lastAdvancedAt();
  await advanceRefunds();
  const advancedAfter = await lastAdvancedAt();
  expect(advancedAfter).not.toBeNull();
  expect(advancedAfter).not.toBe(advancedBefore);
}

/**
 * 从导航 My jobs 打开列表，按本单 href 定位那一行（先断言恰好一行）。
 * 外壳导航是普通 <a>（app/ui/nav.tsx 不用 Link），点击是整页跳转：
 * clickNav 等的是 load 而不是只等 URL，登录落在角色首页（requester 的
 * 就是 My jobs）时同址点击也会重新加载。
 */
async function myJobsRowOf(page: Page, jobId: string): Promise<Locator> {
  await clickNav(page, /^Requester main navigation$/, /^My jobs$/);
  await expect(page).toHaveURL(/\/requester\/jobs$/);
  const row = page
    .getByRole("row")
    .filter({ has: page.locator(`a[href="/requester/jobs/${jobId}"]`) });
  await expect(row).toHaveCount(1);
  return row;
}

/**
 * My jobs 列表里本单的 Job price、Service Fee 两格：先确认两个表头存在
 * 且唯一、且 price 在 fee 之前（列序），再按列序取这一行的 cell——列序
 * 变了取错列，金额断言会失败。
 */
async function priceAndFeeCells(page: Page, row: Locator) {
  const table = page.getByRole("table");
  const priceHeader = table.getByRole("columnheader", {
    name: "Job price",
    exact: true,
  });
  const feeHeader = table.getByRole("columnheader", {
    name: "Service Fee",
    exact: true,
  });
  await expect(priceHeader).toHaveCount(1);
  await expect(feeHeader).toHaveCount(1);
  const indexOf = (header: Locator) =>
    header.evaluate((el) => {
      const parent = el.parentElement;
      if (!parent) {
        throw new Error("表头不在表行里，取不到列序");
      }
      return Array.from(parent.children).indexOf(el);
    });
  const priceIndex = await indexOf(priceHeader);
  const feeIndex = await indexOf(feeHeader);
  expect(priceIndex).toBeLessThan(feeIndex);
  return {
    priceCell: row.getByRole("cell").nth(priceIndex),
    feeCell: row.getByRole("cell").nth(feeIndex),
  };
}

test("付款到退款全流程：My jobs 进待付款单 → 回跳自动等付款结果 → 取消显示 Refund processing → 推进后 Refunded → 列表金额与详情页一致（#1877，#1852 拆 6/6）", async ({
  page,
}) => {
  const job = await seedAwaitingPaymentJob();
  const paymentIntent = `pi_e2e_pay_${job.id}`;

  // Scenario 1：登录后从导航 My jobs 进入待付款单（点行里的标题链接）。
  await login(page, REQUESTER_PHONE, "/");
  const row = await myJobsRowOf(page, job.id);
  const titleLink = row.getByRole("link", { name: job.title });
  await expect(titleLink).toHaveCount(1);
  await titleLink.click();
  await expect(page).toHaveURL(new RegExp(`/requester/jobs/${job.id}$`));
  await expect(page.getByRole("heading", { name: job.title })).toBeVisible();

  // Scenario 2：付款成功回跳（?paid=1 …）先到，付款还没确认——「付款确认
  // 中」提示在（info 色调，role="status"），状态签同是「Confirming
  // payment」（#3406），Pay now 收起。
  await page.goto(
    `/requester/jobs/${job.id}?paid=1&redirect_status=succeeded&payment_intent=${paymentIntent}`,
  );
  const confirming = page.getByRole("status").filter({
    hasText: "Confirming payment",
  });
  const confirmingBadge = page
    .getByRole("heading", { level: 1 })
    .getByText("Confirming payment", { exact: true });
  await expect(confirmingBadge).toHaveCount(1);
  await expect(confirmingBadge).toBeVisible();
  await expect(confirming).toHaveCount(1);
  await expect(page.getByRole("link", { name: "Pay now" })).toHaveCount(0);
  await fullPageScreenshot(
    page,
    "test-results/scenario-1877-1-payment-return-confirming-desktop-en.png",
  );

  // webhook 后到：测试进程直调 confirmJobPayment。不刷新、不导航：轮询的
  // revalidate 自己把新状态带出来（显式给 10 秒，覆盖 2 秒轮询间隔与
  // Playwright 重试）。
  await marketplace().confirmJobPayment(job.id);
  await expect(
    page
      .getByRole("heading", { level: 1 })
      .getByText("Waiting for a worker", { exact: true }),
  ).toBeVisible({ timeout: 10_000 });
  await expect(confirming).toHaveCount(0);
  await fullPageScreenshot(
    page,
    "test-results/scenario-1877-2-waiting-for-worker-desktop-en.png",
  );

  // Scenario 3：Grab 前取消。按钮 → 确认框（标题「Cancel this job」）→
  // 确认按钮；等提交回合完成（退款卡只在 loader 重读到 cancelled 后出现）。
  const cancelButton = page.getByRole("button", { name: "Cancel job" });
  await expect(cancelButton).toHaveCount(1);
  await cancelButton.click();
  const dialog = page.getByRole("dialog");
  await expect(
    dialog.getByRole("heading", { name: "Cancel this job" }),
  ).toBeVisible();
  await dialog.getByRole("button", { name: "Cancel job" }).click();
  // 网关还没退（调度没推进）：显示「Refund processing」和两行应退金额，
  // 不显示「Refunded」（#1875）。金额只在卡内找，别处也有同样的字。
  const processingHeading = page.getByRole("heading", {
    name: "Refund processing",
    exact: true,
  });
  await expect(processingHeading).toHaveCount(1);
  const processingCard = processingHeading.locator("..");
  await expect(
    processingCard.getByText("Job price", { exact: true }).locator(".."),
  ).toContainText(nzd(PRICE_CENTS));
  await expect(
    processingCard.getByText("Service Fee", { exact: true }).locator(".."),
  ).toContainText(nzd(FEE_CENTS));
  await expect(
    page.getByRole("heading", { name: "Refunded", exact: true }),
  ).toHaveCount(0);
  await expect(statusBadge(page, "Cancelled")).toBeVisible();
  await fullPageScreenshot(
    page,
    "test-results/scenario-1877-3-cancel-refund-processing-desktop-en.png",
  );

  // 取消本身不碰 Stripe：推进之前桩上本单的 PaymentIntent 一笔退款都没有。
  expect(await refundRequestsFor(paymentIntent)).toEqual([]);

  // Scenario 4：调度推进、网关退款写入后重新打开详情页：徽章 Cancelled，
  // 「Refunded」卡片两行金额、无「Refund processing」（#1875）。
  await advanceOnce();
  await page.reload();
  await expect(statusBadge(page, "Cancelled")).toBeVisible();
  const refundedHeading = page.getByRole("heading", {
    name: "Refunded",
    exact: true,
  });
  await expect(refundedHeading).toHaveCount(1);
  await expect(
    page.getByRole("heading", { name: "Refund processing", exact: true }),
  ).toHaveCount(0);
  // 实际退款金额 = 桩收到的退款请求金额（桩把请求金额原样当实际退款金额
  // 返回）：本单的 PaymentIntent 恰好收到 Job 价格、Service Fee 两笔，
  // 卡片两行与之一致。
  const refunds = await refundRequestsFor(paymentIntent);
  expect(
    refunds.map((refund) => refund.amount).sort((a, b) => a - b),
  ).toEqual([FEE_CENTS, PRICE_CENTS]);
  const refundCard = refundedHeading.locator("..");
  await expect(
    refundCard.getByText("Job price", { exact: true }).locator(".."),
  ).toContainText(nzd(PRICE_CENTS));
  await expect(
    refundCard.getByText("Service Fee", { exact: true }).locator(".."),
  ).toContainText(nzd(FEE_CENTS));
  await fullPageScreenshot(
    page,
    "test-results/scenario-1877-4-refunded-desktop-en.png",
  );

  // Scenario 5：从导航回 My jobs，本单那一行 Job price、Service Fee 与
  // 详情页两行金额一致（#1872）。
  const listRow = await myJobsRowOf(page, job.id);
  const { priceCell, feeCell } = await priceAndFeeCells(page, listRow);
  await expect(priceCell).toContainText(nzd(PRICE_CENTS));
  await expect(feeCell).toContainText(nzd(FEE_CENTS));
  await fullPageScreenshot(
    page,
    "test-results/scenario-1877-5-my-jobs-amounts-desktop-en.png",
  );
});
