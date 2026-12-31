// 费率（3b/6）场景 e2e（#2940，照父票 #2878 的 Scenario；合计卡自 #2993
// 起单列支付手续费）：Requester 从导航「发布」进发布页，合计卡的 Service
// Fee 按所选 Category 的生效费率显示——跟随全局的预置 house-cleaning 是
// 5% + $0（NZ$120 单收 NZ$6.00、支付手续费 NZ$3.70、合计 NZ$129.70），
// 单独设置 6% + $0.50 的测试 Category 收 NZ$7.70、支付手续费 NZ$3.75、
// 合计 NZ$131.45；两步提交（确认 → Post at this price）发布成功跳付款页，
// 库里付款记录的 fee 与合计卡一致，快照记当时的 serviceFeeRate 与
// paymentFeeRate；最后两机型（iPhone 15 / Pixel 8）截图合计卡。
//
// 收款实例：e2e 的主服务收款开关关着（run.ts），UI 发布 intent=publish 会
// 503，所以全流程打收款实例（E2E_PAYMENT_BASE_URL，STRIPE_ALLOW_TEST_KEYS=
// "true"，Stripe 调用由 run.ts 的外部服务桩接住）——发布落在收款实例后
// Job 是 pendingPayment（无 webhook），清理时测试进程直调
// confirmJobPayment 转 open 再取消（写法同 job-photos-scenario 的
// afterAll，只是先补到账确认）。
//
// 账号：+64210002940（Requester），不与别的文件共用（发码 60 秒限频，整场
// 只登录一次，写法同 top-up-walkthrough）。建号前查重再插：用例超时
// Playwright 会重启 worker、对同一个共享库重跑，直接插会撞 users 手机号
// 唯一约束。
//
// 测试 Category：saveCategory 覆盖式 upsert（id 固定 test-fee-rates-2940），
// 从预置 house-cleaning spread、只改费率与「跟随全局」——不与 main-flow
// 改过的 Category 冲突。不给全局费率加排期：排期表只追加，追加会改变同
// 一片里后跑的 spec（main-flow 等）按全局生效费率算的金额（片内
// workers: 1 串行，见 playwright.config.ts，没有并行 spec）。
import { expect, test, type BrowserContext, type Page } from "@playwright/test";

import { PRESET_CATEGORIES } from "../app/core/category";
import { effectiveFeeRates } from "../app/core/fee-rates";
import { resetFeeRateSchedules } from "../scripts/reuse-db";

import { marketplace, pool, repo } from "./support/db";
import { cancelE2eJob } from "./support/flow";
import { pngSize } from "./support/job-map";
import { switchLang } from "./support/lang";
import { loginSoon } from "./support/login";
import { clickNav, forbidDirectNavigation } from "./support/navigation";
import { fullPageScreenshot } from "./support/screenshot";
import { stubPaymentIntentAmounts } from "./support/external-api-stub";

const PAYMENT_BASE_URL = process.env.E2E_PAYMENT_BASE_URL;
if (PAYMENT_BASE_URL === undefined) {
  throw new Error(
    "e2e 缺少 E2E_PAYMENT_BASE_URL：应由 npm run e2e（e2e/run.ts）注入收款实例地址",
  );
}

const DESKTOP = { width: 1280, height: 720 };

/** 票面指定的两台手机（合计卡截图）。 */
const DEVICES = [
  { key: "iphone15", viewport: { width: 393, height: 852 }, dpr: 3 },
  { key: "pixel8", viewport: { width: 412, height: 915 }, dpr: 2.625 },
] as const;

const REQUESTER = {
  phone: "+64210002940",
  role: "requester",
  displayName: "E2E Fee Rates Requester 2940",
} as const;

/** 单独设置费率的测试 Category：6% + $0.50，不跟随全局。 */
const TEST_CATEGORY_ID = "test-fee-rates-2940";
const TEST_CATEGORY_NAME = "E2E fee rates category 2940";

/** 发布页价格框填的字符串与两张单的标题。 */
const PRICE_INPUT = "120";
const PRICE_CENTS = 12_000;
const GLOBAL_TITLE = "E2E fee rates global job";
const CUSTOM_TITLE = "E2E fee rates custom job";

const GLOBAL_FEE_TEXT = "NZ$6.00";
// 支付手续费（#2993）：基数 = 价格 + Service Fee，全局 270/30——12600 ×
// 270‰ + 30 = 370。合计 = 价格 + Service Fee + 支付手续费 = 12970。
const GLOBAL_PAYMENT_FEE_TEXT = "NZ$3.70";
const GLOBAL_TOTAL_TEXT = "NZ$129.70";
const CUSTOM_FEE_TEXT = "NZ$7.70";
// 单独设置 Service Fee 的 Category：支付手续费仍按全局 270/30 算，基数
// 12770 分 → round(344.79) + 30 = 375。合计 13145。
const CUSTOM_PAYMENT_FEE_TEXT = "NZ$3.75";
const CUSTOM_TOTAL_TEXT = "NZ$131.45";

/**
 * 支付手续费覆盖（#3044）的两个测试 Category：Service Fee 都跟随全局
 * （NZ$6.00）；一个关闭支付手续费（快照 0/0，合计卡不显示 Payment Fee
 * 行，合计 NZ$126.00），一个自定义 4% + $0.20（基数 12600 × 4% = 504 +
 * 20 = 524，合计 NZ$131.24）。
 */
const PAYMENT_FEE_OFF_CATEGORY_ID = "test-payment-fee-off-3044";
const PAYMENT_FEE_CUSTOM_CATEGORY_ID = "test-payment-fee-custom-3044";
const PAYMENT_FEE_OFF_TITLE = "E2E payment fee off job";
const PAYMENT_FEE_CUSTOM_TITLE = "E2E payment fee custom job";
const PAYMENT_FEE_OFF_TOTAL_TEXT = "NZ$126.00";
const PAYMENT_FEE_CUSTOM_TEXT = "NZ$5.24";
const PAYMENT_FEE_CUSTOM_TOTAL_TEXT = "NZ$131.24";

const REQUESTER_NAV = /^Requester main navigation$/;
const POST_JOB_ITEM = /^Post a job$/;

/**
 * 确认页停留期间费率排期生效（#3425）：发布被拦下后确认页按新费率展示
 * 的三项金额——Service Fee 12000 × 10% = 1200（NZ$12.00）、支付手续费
 * 13200 × 270‰ + 30 = 386（NZ$3.86，基数含 Service Fee）、合计 13586
 * （NZ$135.86）。
 */
const FEE_RATES_CHANGED_TITLE = "E2E fee rates changed job";
const FEE_RATES_CHANGED_FEE_TEXT = "NZ$12.00";
const FEE_RATES_CHANGED_PAYMENT_FEE_TEXT = "NZ$3.86";
const FEE_RATES_CHANGED_TOTAL_TEXT = "NZ$135.86";

let requesterId: string | undefined;
let context: BrowserContext | undefined;
let page: Page | undefined;
/** 本场 UI 发布的 Job：afterAll 里补到账确认转 open 再取消（见文件头）。 */
const publishedJobIds: string[] = [];

/**
 * 合计卡 = main 里含「Service Fee」标签的那张 bg-card。价格输入卡的
 * Field label 也叫「Job price」，不能用 Job price 定位卡；价格 help 文案
 * 里虽提到 Service Fee，但那是整句文本，exact 匹配不受影响。行 = 标签的
 * 父级 flex 行（app/ui/price-breakdown.tsx 的 Row），金额断言在行上，
 * 写法同 main-flow 的 expectPriceRows。#2993 起合计卡是四行：Job price /
 * Service Fee / Payment Fee / Total due。
 */
async function expectTotalCard(
  page: Page,
  feeText: string,
  paymentFeeText: string | null,
  totalText: string,
): Promise<void> {
  const card = page
    .locator("main .bg-card")
    .filter({ has: page.getByText("Service Fee", { exact: true }) });
  await expect(card).toHaveCount(1);
  await expect(card).toBeVisible();
  // paymentFeeText 为 null（#3044，Category 关闭支付手续费）：支付手续费
  // 为 0 时 PriceBreakdown 不渲染这一行，合计卡只剩三行。
  if (paymentFeeText === null) {
    await expect(card.getByText("Payment Fee", { exact: true })).toHaveCount(0);
  }
  const rows: (readonly [string, string])[] = [
    ["Job price", "NZ$120.00"],
    ["Service Fee", feeText],
    ...(paymentFeeText === null
      ? []
      : [["Payment Fee", paymentFeeText] as const]),
    ["Total due", totalText],
  ];
  for (const [label, amount] of rows) {
    const label$ = card.getByText(label, { exact: true });
    await expect(label$).toHaveCount(1);
    await expect(label$.locator("..")).toContainText(amount);
  }
}

/** 发布页填表（Category + 内容 + 地址 + 价格）。 */
async function fillPostJobForm(
  page: Page,
  categoryId: string,
  title: string,
): Promise<void> {
  // networkidle 等 JS 加载完、水合结束（写法同 #3082）：水合前选的
  // Category 会被受控 select 重置成空——load 事件只等资源加载完，水合
  // 渲染在慢机上可能更晚完成（#3391 的 CI 偶发根因），合计卡 Service
  // Fee 就按 0 算。
  await page.waitForLoadState("networkidle");
  const categorySelect = page.locator('select[name="categoryId"]');
  await categorySelect.selectOption(categoryId);
  // 水合完成的兜底证据：React 接管受控 select 后若仍把值重置，这里当场
  // 红，而不是等合计卡金额断言才暴露成 NZ$0.00。
  await expect(categorySelect).toHaveValue(categoryId);
  await page.locator('input[name="title"]').fill(title);
  await page
    .locator('textarea[name="description"]')
    .fill("Published to check the effective Service Fee rate.");
  await page.locator('input[name="addressStreet"]').fill("1 Main St");
  await page.locator('input[name="addressSuburb"]').fill("Ōtāhuhu");
  await page.locator('input[name="addressCity"]').fill("Auckland");
  await page.locator('input[name="addressPostcode"]').fill("1062");
  await page.locator('input[name="price"]').fill(PRICE_INPUT);
  // 填完价格再断言一次：水合发生在 select 之后、填表中途把值重置的情
  // 况，这里也能抓到。
  await expect(categorySelect).toHaveValue(categoryId);
}

test.beforeAll(async ({ browser }) => {
  // 建号查重再插（理由见文件头）；saveCategory 是覆盖式 upsert，重跑
  // 幂等。测试 Category 从预置 spread，补齐全部必填参数，只改费率与
  // 跟随标记（feeFollowsGlobal: false = 单独设置）。
  if ((await repo.getUserByPhone(REQUESTER.phone)) === undefined) {
    await repo.createUser(REQUESTER);
  }
  requesterId = (await repo.getUserByPhone(REQUESTER.phone))!.id;
  const houseCleaning = PRESET_CATEGORIES.find(
    (category) => category.id === "house-cleaning",
  );
  if (houseCleaning === undefined) {
    throw new Error("预置 Category 里找不到 house-cleaning");
  }
  await repo.saveCategory({
    ...houseCleaning,
    id: TEST_CATEGORY_ID,
    names: { en: TEST_CATEGORY_NAME },
    serviceFeeRate: { bps: 600, fixed: 50 },
    feeFollowsGlobal: false,
  });
  // 支付手续费覆盖的两个测试 Category（#3044）：Service Fee 跟随全局，
  // 只改支付手续费模式。
  await repo.saveCategory({
    ...houseCleaning,
    id: PAYMENT_FEE_OFF_CATEGORY_ID,
    names: { en: "E2E payment fee off category 3044" },
    feeFollowsGlobal: true,
    paymentFeeMode: "off",
  });
  await repo.saveCategory({
    ...houseCleaning,
    id: PAYMENT_FEE_CUSTOM_CATEGORY_ID,
    names: { en: "E2E payment fee custom category 3044" },
    feeFollowsGlobal: true,
    paymentFeeMode: "custom",
    paymentFeeRate: { bps: 400, fixed: 20 },
  });
  // 全流程打收款实例（文件头）：发布 intent=publish 在主服务会 503。
  context = await browser.newContext({
    baseURL: PAYMENT_BASE_URL,
    viewport: DESKTOP,
  });
  page = await context.newPage();
  // Payment Element 要从 js.stripe.com 加载，CI 不连外网：挡掉，付款页的
  // 金额行是服务端渲染的，不依赖它（写法同 top-up-walkthrough）。
  await page.route("https://js.stripe.com/**", (route) => route.abort());
});

test.afterAll(async () => {
  // UI 发布的单落在收款实例、没有 webhook，停在 pendingPayment：测试进程
  // 直调 confirmJobPayment（无 webhook 的现行做法，同 main-flow #1414 用例）
  // 转 open，再取消，不留在所有 Worker 的可抢列表里。
  for (const jobId of [...new Set(publishedJobIds)]) {
    try {
      const job = await repo.getJob(jobId);
      if (job?.status === "pendingPayment") {
        const payment = await repo.getJobPayment(jobId);
        await marketplace().confirmJobPayment(jobId, payment?.paymentIntentId);
      }
      if ((await repo.getJob(jobId))?.status === "open" && requesterId !== undefined) {
        await cancelE2eJob(requesterId, jobId);
      }
    } catch (error) {
      console.error(`清理 Job ${jobId} 失败：${String(error)}`);
    }
  }
  // 测试 Category 用完停用：main-flow 等按下拉/勾选项数断言（16 个
  // option、15 个 Category），留着启用的会让换序或单独重跑时数目对不上。
  for (const categoryId of [
    TEST_CATEGORY_ID,
    PAYMENT_FEE_OFF_CATEGORY_ID,
    PAYMENT_FEE_CUSTOM_CATEGORY_ID,
  ]) {
    const testCategory = await repo.getCategory(categoryId);
    if (testCategory !== undefined) {
      await repo.saveCategory({ ...testCategory, active: false });
    }
  }
  if (context !== undefined) {
    await context.close();
  }
  // #3425 的用例正常结束时会自己清排期，这里兜底：用例中途断言失败也得
  // 把追加的全局排期清掉，别的 spec 看到的才是初始费率。
  await resetFeeRateSchedules(pool);
});

test("场景：跟随全局的预置 Category 发布 NZ$120，合计卡 Service Fee NZ$6.00，库 fee 600、paymentFee 370、PaymentIntent 12970、账本含 PAYMENT_FEE（#2940、#2959）", async () => {
  // 登录 + 建号查重 + 语言可能要等限频窗口：一次 e2e 里 30 秒不够。
  test.setTimeout(180_000);
  const requesterPage = page!;
  // 发码 60 秒限频：worker 重启后的重跑撞 too_soon 时等出窗口重试一次。
  await loginSoon(requesterPage, REQUESTER.phone, "/");
  // 本用例断言英文文案；走真实的 /lang action 切回英文（写法同
  // requester-post-job-field-errors）。
  await switchLang(requesterPage, "en");
  forbidDirectNavigation(requesterPage);

  // 场景入口：导航「发布」进发布页（走通检查不直接输网址）。
  await clickNav(requesterPage, REQUESTER_NAV, POST_JOB_ITEM);
  await expect(requesterPage).toHaveURL(/\/requester\/jobs\/new$/);

  await fillPostJobForm(requesterPage, "house-cleaning", GLOBAL_TITLE);
  // 合计卡：跟随全局 → 生效全局费率 5% + $0。
  await expectTotalCard(requesterPage, GLOBAL_FEE_TEXT, GLOBAL_PAYMENT_FEE_TEXT, GLOBAL_TOTAL_TEXT);

  // 第一步确认：review 步骤的合计卡同额。
  await requesterPage.getByRole("button", { name: "Confirm and pay" }).click();
  await expect(
    requesterPage.getByText("Review your job", { exact: true }),
  ).toHaveCount(1);
  await expectTotalCard(requesterPage, GLOBAL_FEE_TEXT, GLOBAL_PAYMENT_FEE_TEXT, GLOBAL_TOTAL_TEXT);

  // 建意图金额断言的基线：桩的记录跨用例累积，发布后按增量断言。
  const intentAmountsBefore = (await stubPaymentIntentAmounts()).length;

  // 发布：302 到付款页。
  await Promise.all([
    requesterPage.waitForURL(/\/requester\/jobs\/[^/]+\/pay$/),
    requesterPage
      .getByRole("button", { name: "Post at this price" })
      .click(),
  ]);
  const jobId = new URL(requesterPage.url()).pathname.split("/")[3]!;
  publishedJobIds.push(jobId);
  // 付款页（#2993）：同样四行，合计 NZ$129.70 = 下面断言的 PaymentIntent
  // 金额 12970。
  await expectTotalCard(requesterPage, GLOBAL_FEE_TEXT, GLOBAL_PAYMENT_FEE_TEXT, GLOBAL_TOTAL_TEXT);

  // 库断言：付款记录 fee = 600 分 = 合计卡的 NZ$6.00，paymentFee =
  // 12600 × 270‰ + 30 = 370 = 合计卡的 NZ$3.70（#2959，合计卡自 #2993
  // 起显示这一行）；快照记当时的生效费率（Service Fee 跟随全局 500/0，
  // 支付手续费 270/30）。
  const job = await repo.getJob(jobId);
  expect(job?.status).toBe("pendingPayment");
  expect(job?.price).toBe(PRICE_CENTS);
  expect(job?.category?.serviceFeeRate).toEqual({ bps: 500, fixed: 0 });
  expect(job?.category?.paymentFeeRate).toEqual({ bps: 270, fixed: 30 });
  const payment = await repo.getJobPayment(jobId);
  expect(payment?.status).toBe("pending");
  expect(payment?.price).toBe(PRICE_CENTS);
  expect(payment?.fee).toBe(600);
  expect(payment?.paymentFee).toBe(370);

  // PaymentIntent 三项合计一笔收：本次发布只建了这一条意图，金额
  // 12000 + 600 + 370 = 12970（#2959）。
  expect((await stubPaymentIntentAmounts()).slice(intentAmountsBefore)).toEqual(
    [12_970],
  );

  // 确认付款（webhook 不会来，测试进程直调，写法同文件头说明）：账本
  // 三笔——Secured Amount、Service Fee、Payment Fee（from REQUESTER、
  // to PAYMENT_FEE、370）。afterAll 里再补的 confirm 对已 open 的单
  // 是空操作，取消清理照旧。
  await marketplace().confirmJobPayment(jobId);
  const entries = (await repo.listLedgerEntries()).filter(
    (entry) => entry.jobId === jobId,
  );
  expect(entries.map((entry) => [entry.to, entry.amount])).toEqual([
    [`SECURED:${jobId}`, 12_000],
    ["FEE", 600],
    ["PAYMENT_FEE", 370],
  ]);
  expect(entries[2]).toMatchObject({
    from: `REQUESTER:${requesterId}`,
    memo: "Payment Fee",
  });
});

test("场景：单独设置 6% + $0.50 的 Category 发布 NZ$120，合计卡 Service Fee NZ$7.70，库 fee 770、快照 600/50（#2940）", async () => {
  test.setTimeout(120_000);
  const requesterPage = page!;

  // 当前页停在上一单的付款页：再点导航「发布」回发布页（不直接输网址）。
  await clickNav(requesterPage, REQUESTER_NAV, POST_JOB_ITEM);
  await expect(requesterPage).toHaveURL(/\/requester\/jobs\/new$/);

  await fillPostJobForm(requesterPage, TEST_CATEGORY_ID, CUSTOM_TITLE);
  // 合计卡：单独设置 → Category 自己的 6% + $0.50（12000 × 6% = 720 + 50）。
  await expectTotalCard(requesterPage, CUSTOM_FEE_TEXT, CUSTOM_PAYMENT_FEE_TEXT, CUSTOM_TOTAL_TEXT);

  await requesterPage.getByRole("button", { name: "Confirm and pay" }).click();
  await expect(
    requesterPage.getByText("Review your job", { exact: true }),
  ).toHaveCount(1);
  await expectTotalCard(requesterPage, CUSTOM_FEE_TEXT, CUSTOM_PAYMENT_FEE_TEXT, CUSTOM_TOTAL_TEXT);

  await Promise.all([
    requesterPage.waitForURL(/\/requester\/jobs\/[^/]+\/pay$/),
    requesterPage
      .getByRole("button", { name: "Post at this price" })
      .click(),
  ]);
  const jobId = new URL(requesterPage.url()).pathname.split("/")[3]!;
  publishedJobIds.push(jobId);
  // 付款页（#2993）：四行与合计卡同额（支付手续费取付款记录快照）。
  await expectTotalCard(requesterPage, CUSTOM_FEE_TEXT, CUSTOM_PAYMENT_FEE_TEXT, CUSTOM_TOTAL_TEXT);

  const job = await repo.getJob(jobId);
  expect(job?.status).toBe("pendingPayment");
  expect(job?.price).toBe(PRICE_CENTS);
  expect(job?.category?.serviceFeeRate).toEqual({ bps: 600, fixed: 50 });
  expect(job?.category?.paymentFeeRate).toEqual({ bps: 270, fixed: 30 });
  const payment = await repo.getJobPayment(jobId);
  expect(payment?.status).toBe("pending");
  expect(payment?.price).toBe(PRICE_CENTS);
  expect(payment?.fee).toBe(770);
  // 支付手续费按全局 270/30 算（与 Service Fee 是否跟随全局无关）：
  // 12770 × 270‰ + 30 = 375 = 合计卡的 NZ$3.75（#2959、#2993）。
  expect(payment?.paymentFee).toBe(375);
});

test("场景：Category 关闭支付手续费发布 NZ$120，合计卡不显示 Payment Fee、合计 NZ$126.00，快照 0/0、paymentFee 0；自定义 4% + $0.20 的合计卡 NZ$5.24 / NZ$131.24、快照 400/20（#3044）", async () => {
  test.setTimeout(120_000);
  const requesterPage = page!;

  await clickNav(requesterPage, REQUESTER_NAV, POST_JOB_ITEM);
  await expect(requesterPage).toHaveURL(/\/requester\/jobs\/new$/);

  // 关闭：合计卡、确认步骤、付款页都只有三行，合计 = 12000 + 600。
  await fillPostJobForm(requesterPage, PAYMENT_FEE_OFF_CATEGORY_ID, PAYMENT_FEE_OFF_TITLE);
  await expectTotalCard(requesterPage, GLOBAL_FEE_TEXT, null, PAYMENT_FEE_OFF_TOTAL_TEXT);
  await requesterPage.getByRole("button", { name: "Confirm and pay" }).click();
  await expect(
    requesterPage.getByText("Review your job", { exact: true }),
  ).toHaveCount(1);
  await expectTotalCard(requesterPage, GLOBAL_FEE_TEXT, null, PAYMENT_FEE_OFF_TOTAL_TEXT);

  const intentAmountsBefore = (await stubPaymentIntentAmounts()).length;
  await Promise.all([
    requesterPage.waitForURL(/\/requester\/jobs\/[^/]+\/pay$/),
    requesterPage
      .getByRole("button", { name: "Post at this price" })
      .click(),
  ]);
  const offJobId = new URL(requesterPage.url()).pathname.split("/")[3]!;
  publishedJobIds.push(offJobId);
  await expectTotalCard(requesterPage, GLOBAL_FEE_TEXT, null, PAYMENT_FEE_OFF_TOTAL_TEXT);

  // 快照显式写 0/0（不省略键，与 ADR 0033 §5 的旧 Job 区分）。
  const offJob = await repo.getJob(offJobId);
  expect(offJob?.category?.serviceFeeRate).toEqual({ bps: 500, fixed: 0 });
  expect(offJob?.category?.paymentFeeRate).toEqual({ bps: 0, fixed: 0 });
  const offPayment = await repo.getJobPayment(offJobId);
  expect(offPayment?.fee).toBe(600);
  expect(offPayment?.paymentFee).toBe(0);
  expect((await stubPaymentIntentAmounts()).slice(intentAmountsBefore)).toEqual(
    [12_600],
  );

  // 自定义：合计卡与确认步骤按 Category 自己的 400/20 预览，快照同值。
  await clickNav(requesterPage, REQUESTER_NAV, POST_JOB_ITEM);
  await expect(requesterPage).toHaveURL(/\/requester\/jobs\/new$/);
  await fillPostJobForm(requesterPage, PAYMENT_FEE_CUSTOM_CATEGORY_ID, PAYMENT_FEE_CUSTOM_TITLE);
  await expectTotalCard(requesterPage, GLOBAL_FEE_TEXT, PAYMENT_FEE_CUSTOM_TEXT, PAYMENT_FEE_CUSTOM_TOTAL_TEXT);
  await requesterPage.getByRole("button", { name: "Confirm and pay" }).click();
  await expect(
    requesterPage.getByText("Review your job", { exact: true }),
  ).toHaveCount(1);
  await expectTotalCard(requesterPage, GLOBAL_FEE_TEXT, PAYMENT_FEE_CUSTOM_TEXT, PAYMENT_FEE_CUSTOM_TOTAL_TEXT);
  await Promise.all([
    requesterPage.waitForURL(/\/requester\/jobs\/[^/]+\/pay$/),
    requesterPage
      .getByRole("button", { name: "Post at this price" })
      .click(),
  ]);
  const customJobId = new URL(requesterPage.url()).pathname.split("/")[3]!;
  publishedJobIds.push(customJobId);
  await expectTotalCard(requesterPage, GLOBAL_FEE_TEXT, PAYMENT_FEE_CUSTOM_TEXT, PAYMENT_FEE_CUSTOM_TOTAL_TEXT);
  const customJob = await repo.getJob(customJobId);
  expect(customJob?.category?.paymentFeeRate).toEqual({ bps: 400, fixed: 20 });
  expect((await repo.getJobPayment(customJobId))?.paymentFee).toBe(524);
});

test("两机型截图发单页合计卡（2 张，#2940）", async ({ browser }) => {
  // DPR 只能在建 context 时设：沿用 Requester 已登录的 storageState，每台
  // 机型新开一个带 deviceScaleFactor 的 context（不重新登录，避开限频；
  // 写法同 payout-failed-notifications 的两机型截图）。
  const storageState = await page!.context().storageState();
  for (const device of DEVICES) {
    const deviceContext = await browser.newContext({
      baseURL: PAYMENT_BASE_URL,
      viewport: device.viewport,
      deviceScaleFactor: device.dpr,
      storageState,
    });
    try {
      const devicePage = await deviceContext.newPage();
      await devicePage.goto("/requester/jobs/new");
      // 合计卡只取决于 Category 与价格：选跟随全局的预置、填 120，
      // 断言四行金额都在卡上再截（合计卡在图里）。networkidle 等 JS 加载
      // 完、水合结束（写法同 #3082）：水合前选的 Category 会被受控
      // select 重置成空（#3391），金额就成了 NZ$0.00。
      await devicePage.waitForLoadState("networkidle");
      const categorySelect = devicePage.locator('select[name="categoryId"]');
      await categorySelect.selectOption("house-cleaning");
      await expect(categorySelect).toHaveValue("house-cleaning");
      await devicePage.locator('input[name="price"]').fill(PRICE_INPUT);
      await expectTotalCard(devicePage, GLOBAL_FEE_TEXT, GLOBAL_PAYMENT_FEE_TEXT, GLOBAL_TOTAL_TEXT);
      const file = `test-results/fee-rates-2940-post-job-total-card-${device.key}.png`;
      await fullPageScreenshot(devicePage, file);
      // 出图尺寸按 DPR 换算：宽等于视口宽 × DPR，整页截图高不小于视口高 × DPR。
      const size = await pngSize(file);
      expect(size.width).toBe(
        Math.round(device.viewport.width * device.dpr),
      );
      expect(size.height).toBeGreaterThanOrEqual(
        Math.round(device.viewport.height * device.dpr),
      );
    } finally {
      await deviceContext.close();
    }
  }
});

test("场景：确认页停留期间费率排期生效，按旧金额发布被拦下回确认页提示 Fees updated 并展示新金额，不建 Job 不扣款，再次发布按新金额成功（#3425）", async () => {
  test.setTimeout(180_000);
  const requesterPage = page!;

  // 排期是全局的（只追加、不随用例回滚）：开头清回迁移的 initial 行
  // （Service Fee 5% + $0、支付手续费 2.7% + $0.30），确认页先看到基线
  // 金额；结束与 afterAll 各清一次（写法同 fee-rates-scenario）。workers
  // 固定 1（playwright.config.ts），不存在并行污染。
  await resetFeeRateSchedules(pool);

  // 上一用例停在付款页：点导航「发布」回发布页（不直接输网址）。
  await clickNav(requesterPage, REQUESTER_NAV, POST_JOB_ITEM);
  await expect(requesterPage).toHaveURL(/\/requester\/jobs\/new$/);

  // 跟随全局的预置 Category，确认页合计卡按初始费率：NZ$6.00 / NZ$3.70
  // / NZ$129.70。
  await fillPostJobForm(requesterPage, "house-cleaning", FEE_RATES_CHANGED_TITLE);
  await expectTotalCard(requesterPage, GLOBAL_FEE_TEXT, GLOBAL_PAYMENT_FEE_TEXT, GLOBAL_TOTAL_TEXT);
  await requesterPage.getByRole("button", { name: "Confirm and pay" }).click();
  await expect(
    requesterPage.getByText("Review your job", { exact: true }),
  ).toHaveCount(1);
  await expectTotalCard(requesterPage, GLOBAL_FEE_TEXT, GLOBAL_PAYMENT_FEE_TEXT, GLOBAL_TOTAL_TEXT);

  // 建意图金额断言的基线（桩的记录跨用例累积，同上面 #2940 的用例）。
  const intentAmountsBefore = (await stubPaymentIntentAmounts()).length;

  // 停留期间追加一条 1.5 秒后生效的排期（Service Fee 10% + $0、支付手续
  // 费不动 270/30）：绕过财务 action 是刻意的——e2e 要的是「排期在确认
  // 页停留期间生效」这个时刻本身。轮询到本进程看到的排期已生效再点发布
  // （主服务同一个库，两边一致）。
  const now = Date.now();
  await repo.appendFeeRateSchedule({
    effectiveFrom: new Date(now + 1_500),
    rates: {
      serviceFee: { bps: 1000, fixed: 0 },
      paymentFee: { bps: 270, fixed: 30 },
    },
    createdAt: new Date(now),
  });
  await expect
    .poll(async () => {
      const rates = effectiveFeeRates(
        await repo.listFeeRateSchedules(),
        new Date(),
      );
      return rates.serviceFee.bps;
    })
    .toBe(1000);

  // 按旧金额（quoted 600/370 ≠ 现算 1200/386）点发布：被服务端拦下。
  // 「没有跳去付款页」不能只靠不 waitForURL——要等 action 往返完成的证
  // 据，即拦下提示出现；提示由 warning 色调的 Alert 带 role="alert"。
  await requesterPage
    .getByRole("button", { name: "Post at this price" })
    .click();
  await expect(requesterPage).toHaveURL(/\/requester\/jobs\/new$/);
  await expect(
    requesterPage.getByText("Review your job", { exact: true }),
  ).toHaveCount(1);
  await expect(
    requesterPage.getByRole("alert").getByText("Fees updated", { exact: true }),
  ).toBeVisible();
  await expect(
    requesterPage
      .getByRole("alert")
      .getByText(
        "The Service Fee or Payment Fee has changed. Please check the new total below and confirm again.",
        { exact: true },
      ),
  ).toBeVisible();
  // 确认页金额已按重跑 loader 带来的新费率重算（hidden quoted 字段也
  // 一起换成新值，下次提交就能过比对）。
  await expectTotalCard(
    requesterPage,
    FEE_RATES_CHANGED_FEE_TEXT,
    FEE_RATES_CHANGED_PAYMENT_FEE_TEXT,
    FEE_RATES_CHANGED_TOTAL_TEXT,
  );
  // 没建 Job、没建支付意图：库按标题查无此单，意图条数停在发布前。
  const blockedJobs = await pool.query<{ id: string }>(
    "SELECT id FROM jobs WHERE title = $1",
    [FEE_RATES_CHANGED_TITLE],
  );
  expect(blockedJobs.rows).toEqual([]);
  expect((await stubPaymentIntentAmounts()).length).toBe(intentAmountsBefore);

  // 再次发布：quoted（1200/386）与现算一致，发布成功、302 到付款页。
  // 费率被拦下后按钮改口「按新金额发布」（#3722，FEE-032）。
  await Promise.all([
    requesterPage.waitForURL(/\/requester\/jobs\/[^/]+\/pay$/),
    requesterPage
      .getByRole("button", { name: "Post at the new total" })
      .click(),
  ]);
  const jobId = new URL(requesterPage.url()).pathname.split("/")[3]!;
  publishedJobIds.push(jobId);
  // 付款页金额按发布快照：与新费率下的确认页一致。
  await expectTotalCard(
    requesterPage,
    FEE_RATES_CHANGED_FEE_TEXT,
    FEE_RATES_CHANGED_PAYMENT_FEE_TEXT,
    FEE_RATES_CHANGED_TOTAL_TEXT,
  );

  // 快照记生效后的新费率（Service Fee 1000/0、支付手续费 270/30）；扣
  // 款 fee 1200、paymentFee 386、意图一笔 12000 + 1200 + 386 = 13586。
  const job = await repo.getJob(jobId);
  expect(job?.status).toBe("pendingPayment");
  expect(job?.price).toBe(PRICE_CENTS);
  expect(job?.category?.serviceFeeRate).toEqual({ bps: 1000, fixed: 0 });
  expect(job?.category?.paymentFeeRate).toEqual({ bps: 270, fixed: 30 });
  const payment = await repo.getJobPayment(jobId);
  expect(payment?.status).toBe("pending");
  expect(payment?.price).toBe(PRICE_CENTS);
  expect(payment?.fee).toBe(1200);
  expect(payment?.paymentFee).toBe(386);
  expect((await stubPaymentIntentAmounts()).slice(intentAmountsBefore)).toEqual(
    [13_586],
  );

  // 账本三笔（写法同上面 #2940 的用例）：12000 / 1200 / 386。
  await marketplace().confirmJobPayment(jobId);
  const entries = (await repo.listLedgerEntries()).filter(
    (entry) => entry.jobId === jobId,
  );
  expect(entries.map((entry) => [entry.to, entry.amount])).toEqual([
    [`SECURED:${jobId}`, 12_000],
    ["FEE", 1200],
    ["PAYMENT_FEE", 386],
  ]);

  // 排期用完即清：别的（换序重跑的）用例看到的都是初始费率。
  await resetFeeRateSchedules(pool);
});

test("场景：zh-CN 界面下确认页停留期间费率排期生效，「费率已更新」提示正文不重复标题、用 GLOSSARY 术语（#3596）", async () => {
  test.setTimeout(120_000);
  const requesterPage = page!;

  // 写法同上一个用例（#3425），只换成中文界面、只走到被拦下的提示：
  // 不再发布，不建 Job。开头、结尾各清一次排期。
  await resetFeeRateSchedules(pool);

  // 走真实的 /lang action 切到中文，表单 302 回发布页（不直接输网址）。
  await switchLang(requesterPage, "zh-CN", "/requester/jobs/new");
  await expect(requesterPage).toHaveURL(/\/requester\/jobs\/new$/);
  await expect(
    requesterPage.getByRole("heading", { level: 1, name: "发布工单" }),
  ).toBeVisible();

  const title = "E2E fee rates changed job zh";
  await fillPostJobForm(requesterPage, "house-cleaning", title);
  await requesterPage.getByRole("button", { name: "确认并付款" }).click();
  await expect(
    requesterPage.getByText("确认发布", { exact: true }),
  ).toHaveCount(1);
  await expect(requesterPage.locator("main")).toContainText("NZ$129.70");

  const now = Date.now();
  await repo.appendFeeRateSchedule({
    effectiveFrom: new Date(now + 1_500),
    rates: {
      serviceFee: { bps: 1000, fixed: 0 },
      paymentFee: { bps: 270, fixed: 30 },
    },
    createdAt: new Date(now),
  });
  await expect
    .poll(async () => {
      const rates = effectiveFeeRates(
        await repo.listFeeRateSchedules(),
        new Date(),
      );
      return rates.serviceFee.bps;
    })
    .toBe(1000);

  await requesterPage.getByRole("button", { name: "仍按此价发布" }).click();
  const notice = requesterPage
    .getByRole("alert")
    .filter({ has: requesterPage.getByText("费率已更新", { exact: true }) });
  await expect(notice).toHaveCount(1);
  await expect(notice).toBeVisible();
  await expect(
    notice.getByText(
      "平台服务费或支付手续费已调整，请核对下方新金额后再次确认。",
      { exact: true },
    ),
  ).toBeVisible();
  // 标题与正文不再重复：整页「费率已更新」只出现一次（标题本身）。
  await expect(
    requesterPage.locator("main").getByText("费率已更新"),
  ).toHaveCount(1);
  await expect(requesterPage).toHaveURL(/\/requester\/jobs\/new$/);
  await expect(requesterPage.locator("main")).toContainText("NZ$135.86");

  // 被拦下：没建 Job。
  const blockedJobs = await pool.query<{ id: string }>(
    "SELECT id FROM jobs WHERE title = $1",
    [title],
  );
  expect(blockedJobs.rows).toEqual([]);

  // 切回英文、清排期，不影响换序重跑的用例。
  await switchLang(requesterPage, "en", "/requester/jobs/new");
  await resetFeeRateSchedules(pool);
});
