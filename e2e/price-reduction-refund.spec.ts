// Grab 前降价的退款行场景 e2e（#3702，REF-007/REF-051，接 #3017 的价格
// 变更场景）：Requester 发布 Job（120 元）→ Grab 前在详情页降价到 100 →
// 详情页多一张「降价退款」卡（同 memo 的两条差价分录 "Refund Secured
// Amount" / "Refund Service Fee"，详情页退款卡只取每种 memo 最后一条、
// 看不到降价的那几条，#3702）；卡内一行 Job 价格 NZ$20.00、一行
// Service Fee NZ$1.00、合计 NZ$21.00（初始费率 Service Fee 5% + $0：
// 600 − 500 = 100；支付手续费降价不退，ADR 0033 §6）。财务 Operator
// 打开该 Job 的资金流水页，看到这两条退款行（类型列 Refund · Job
// Price / Refund · Service Fee，#3427）与真实状态：未派发时 Awaiting
// dispatch（#3699 文案），advanceRefunds 派发到账后变 Refunded，发单方
// 卡同步变 Refunded。
//
// 收款实例：Requester 全程打收款实例（改价入口依赖收款开着，主服务收款
// 关着，写法同 price-change-cancel-refund / top-up-walkthrough）；财务
// Operator 留主实例。浏览器里不确认付款：Stripe.js 要从 js.stripe.com
// 加载，CI 不连外网；到账由测试进程调 advanceRefunds 模拟调度派发。
//
// 账号：+64210029990/91（Requester / 财务），建号前查重再插（用例超时
// Playwright 会重启 worker 重跑，直接插会撞 users 手机号唯一约束，写法
// 同 price-change-cancel-refund）。
//
// 费率：本文件按字母序紧跟 price-change-cancel-refund（场景同源、费率
// 环境一致），开头先断言当前生效费率等于 DEFAULT_FEE_RATES——被污染时
// 直接失败，不按脏费率出数。
import { expect, type Page, test } from "@playwright/test";

import {
  ABANDONMENT_VARIATION_MEMO,
  ABANDONMENT_VARIATION_PAYMENT_FEE_MEMO,
  ABANDONMENT_VARIATION_SERVICE_FEE_MEMO,
} from "../app/core/abandonment-variation-refund";
import { serviceFeeFor } from "../app/core/category";
import { DEFAULT_FEE_RATES, effectiveFeeRates } from "../app/core/fee-rates";
import { advanceRefunds, repo } from "./support/db";
import {
  abandon,
  approveVariationE2e,
  cancelE2eJob,
  changeE2eJobPrice,
  grabAndCheckIn,
  proposeVariation,
  publishE2eJob,
} from "./support/flow";
import { pngSize } from "./support/job-map";
import { switchLang } from "./support/lang";
import { login } from "./support/login";
import { fullPageScreenshot } from "./support/screenshot";

const PAYMENT_BASE_URL = process.env.E2E_PAYMENT_BASE_URL;
if (PAYMENT_BASE_URL === undefined) {
  throw new Error(
    "e2e 缺少 E2E_PAYMENT_BASE_URL：应由 npm run e2e（e2e/run.ts）注入收款实例地址",
  );
}

const FIRST_PRICE = 12_000;
const LOWERED_PRICE = 10_000;
const JOB_TITLE = "E2E price reduction refund job";
const REQUESTER_PHONE = "+64210029990";
const FINANCE_PHONE = "+64210029991";

/** 金额在界面上的文案（Money 组件：NZ$ 加两位小数，zh-CN 同格式）。 */
function nzd(cents: number): string {
  return `NZ$${(cents / 100).toFixed(2)}`;
}

/** 当前（及 10 分钟内）生效的全局费率等于初始值（写法同
 * price-change-cancel-refund：排期只追加，只能按生效值判断）。 */
async function expectInitialFeeRates(): Promise<void> {
  const schedules = await repo.listFeeRateSchedules();
  const now = Date.now();
  expect(effectiveFeeRates(schedules, new Date(now))).toEqual(
    DEFAULT_FEE_RATES,
  );
  expect(effectiveFeeRates(schedules, new Date(now + 600_000))).toEqual(
    DEFAULT_FEE_RATES,
  );
}

test("场景：Grab 前降价后详情页列出降价退款行，资金流水按真实状态显示该退款行（#3702）", async ({
  browser,
}) => {
  test.setTimeout(120_000);
  await expectInitialFeeRates();
  if ((await repo.getUserByPhone(REQUESTER_PHONE)) === undefined) {
    await repo.createUser({
      phone: REQUESTER_PHONE,
      role: "requester",
      displayName: "E2E Price Reduction Refund Requester",
    });
  }
  const requester = (await repo.getUserByPhone(REQUESTER_PHONE))!;
  if ((await repo.getUserByPhone(FINANCE_PHONE)) === undefined) {
    await repo.createUser({
      phone: FINANCE_PHONE,
      role: "operator",
      operatorPermission: "finance",
    });
  }

  // 费率口径：Service Fee 5% + $0——首付 600、降价后 500，差价退款里
  // Service Fee 那笔是 100。锁住金额，费率被污染时在这里先失败。
  expect(serviceFeeFor(FIRST_PRICE, DEFAULT_FEE_RATES.serviceFee)).toBe(600);
  expect(serviceFeeFor(LOWERED_PRICE, DEFAULT_FEE_RATES.serviceFee)).toBe(500);

  let jobId: string | undefined;
  const requesterContext = await browser.newContext({
    baseURL: PAYMENT_BASE_URL,
  });
  const operatorContext = await browser.newContext();
  try {
    const job = await publishE2eJob(requester.id, JOB_TITLE);
    jobId = job.id;
    const payment = await repo.getJobPayment(job.id);
    expect(payment?.price).toBe(FIRST_PRICE);

    // ---- Requester（收款实例）：登录落详情页，降价前没有降价退款卡
    //（正例在先：下面的否定断言不是空过）----
    const requesterPage = await requesterContext.newPage();
    await login(requesterPage, REQUESTER_PHONE, `/requester/jobs/${job.id}`);
    const cardHeading = requesterPage.getByRole("heading", {
      name: "Price reduction refunds",
      exact: true,
    });
    await expect(cardHeading).toHaveCount(0);
    // 价格明细行的标签在 DOM 里先于取消确认框（关闭的原生 <dialog> 也
    // 在 DOM 里）与降价退款卡，用 .first() 取明细那行（#3702 起降价后
    // 页面会多一行降价退款卡的 Job price）。
    const jobPriceRow = requesterPage
      .getByText("Job price", { exact: true })
      .first()
      .locator("..");
    await expect(jobPriceRow).toContainText(nzd(FIRST_PRICE));

    // ---- Grab 前降价到 100：直接生效（同一事务改 job.price 并退差价）----
    await requesterPage.getByLabel("New job price").fill("100.00");
    await requesterPage
      .getByRole("button", { name: "Update price" })
      .click();
    await expect(jobPriceRow).toContainText(nzd(LOWERED_PRICE));
    expect((await repo.getJob(job.id))?.price).toBe(LOWERED_PRICE);

    // ---- 详情页降价退款卡：恰一组两行，金额与分录一致；调度没推进，
    // 两行都是 Refund processing ----
    await expect(cardHeading).toHaveCount(1);
    const card = cardHeading.locator("..");
    await expect(
      card.getByText("Refund processing", { exact: true }),
    ).toHaveCount(2);
    await expect(
      card.getByText("Job price", { exact: true }).locator(".."),
    ).toContainText(nzd(FIRST_PRICE - LOWERED_PRICE));
    await expect(
      card.getByText("Service Fee", { exact: true }).locator(".."),
    ).toContainText(nzd(100));
    await expect(
      card.getByText("Refund total", { exact: true }).locator(".."),
    ).toContainText(nzd(FIRST_PRICE - LOWERED_PRICE + 100));

    // 账本分录核对：同 memo 两条差价退款，支付手续费没退（ADR 0033 §6）。
    const refundEntries = (await repo.listLedgerEntries()).filter(
      (entry) =>
        entry.jobId === job.id &&
        entry.to === `REQUESTER:${requester.id}`,
    );
    expect(
      refundEntries.map((entry) => `${entry.memo}|${entry.amount}`).sort(),
    ).toEqual(
      ["Refund Secured Amount|2000", "Refund Service Fee|100"].sort(),
    );

    // ---- 财务 Operator（主实例）：资金流水两行退款，未派发时都是
    // Awaiting dispatch（#3699 文案）----
    const operatorPage = await operatorContext.newPage();
    await login(operatorPage, FINANCE_PHONE, `/operator/jobs/${job.id}/ledger`);
    const refundRows = operatorPage
      .getByRole("table")
      .locator("tbody tr")
      .filter({ hasText: "→ Requester" });
    await expect(refundRows).toHaveCount(2);
    const priceRefundRow = refundRows.filter({
      hasText: "Refund · Job Price",
    });
    const feeRefundRow = refundRows.filter({ hasText: "Refund · Service Fee" });
    await expect(priceRefundRow).toHaveCount(1);
    await expect(feeRefundRow).toHaveCount(1);
    await expect(priceRefundRow).toContainText("Awaiting dispatch");
    await expect(feeRefundRow).toContainText("Awaiting dispatch");

    // ---- advanceRefunds 派发到账（模拟调度推进）：资金流水两行变
    // Refunded，发单方卡同步变 Refunded ----
    await advanceRefunds();
    await operatorPage.reload();
    await expect(priceRefundRow).toContainText("Refunded");
    await expect(feeRefundRow).toContainText("Refunded");
    await expect(priceRefundRow).not.toContainText("Awaiting dispatch");
    await expect(feeRefundRow).not.toContainText("Awaiting dispatch");

    await requesterPage.reload();
    await expect(card.getByText("Refunded", { exact: true })).toHaveCount(2);
    await expect(
      card.getByText("Refund processing", { exact: true }),
    ).toHaveCount(0);
  } finally {
    await operatorContext.close();
    await requesterContext.close();
    if (jobId !== undefined) {
      try {
        const current = await repo.getJob(jobId);
        if (current?.status === "open") {
          await cancelE2eJob(requester.id, jobId);
        }
      } catch {
        // 还原失败不影响用例结果（写法同 price-change-cancel-refund）。
      }
    }
  }
});

// 网关外退款对降价退款行的读时抵扣（#3850，#3656 口径）：降价退派发
// 失败（终态差额记录）后，运营又在 Stripe 后台对同一 PaymentIntent 直接
// 退了这笔——降价卡要与原退款卡同一口径：succeeded 的网关外退款按行
// 抵扣成「已在 Stripe 直接退回」，抵扣不到的才显示「不会自动退回」；
// pending 的不抵。夹具直写网关结果（写法同 main-flow 的 #3127）。
// 截图是本票验收：iPhone 15（393×852 DPR3）中英文各一张。
test("场景：降价退款派发失败后 Stripe 后台直接退了，降价卡显示已在 Stripe 直接退回（#3850）", async ({
  browser,
}, testInfo) => {
  test.setTimeout(120_000);
  await expectInitialFeeRates();
  if ((await repo.getUserByPhone(REQUESTER_PHONE)) === undefined) {
    await repo.createUser({
      phone: REQUESTER_PHONE,
      role: "requester",
      displayName: "E2E Price Reduction Refund Requester",
    });
  }
  const requester = (await repo.getUserByPhone(REQUESTER_PHONE))!;

  // 金额口径：120.00 → 109.50，差价 10.50、Service Fee 差额 0.52
  //（600 − 548，费率 5% + $0）。派发失败的缺口 10.50 恰好被网关外退款
  // 抵掉，Service Fee 差额按派发成功显示已退。
  const REDUCED_PRICE = 10_950;
  const PRICE_DIFF = FIRST_PRICE - REDUCED_PRICE;
  expect(PRICE_DIFF).toBe(1_050);
  expect(
    serviceFeeFor(FIRST_PRICE, DEFAULT_FEE_RATES.serviceFee) -
      serviceFeeFor(REDUCED_PRICE, DEFAULT_FEE_RATES.serviceFee),
  ).toBe(52);

  const EXTERNAL_JOB_TITLE = "E2E price reduction external refund job";
  let jobId: string | undefined;
  const iphone = await browser.newContext({
    baseURL: PAYMENT_BASE_URL,
    viewport: { width: 393, height: 852 },
    deviceScaleFactor: 3,
  });
  try {
    const job = await publishE2eJob(requester.id, EXTERNAL_JOB_TITLE);
    jobId = job.id;
    await changeE2eJobPrice(requester.id, job.id, REDUCED_PRICE);

    // 降价退款派发失败：差价分录写差额记录（分文未退）；Service Fee 差
    // 额分录按派发成功写 gateway_refunds。同一 PI 上另有 succeeded 的
    // 网关外退款 10.50（运营在 Stripe 后台直接退的）。
    const entries = (await repo.listLedgerEntries()).filter(
      (entry) =>
        entry.jobId === job.id && entry.to === `REQUESTER:${requester.id}`,
    );
    const priceDiffEntry = entries.find(
      (entry) => entry.memo === "Refund Secured Amount",
    );
    const feeDiffEntry = entries.find(
      (entry) => entry.memo === "Refund Service Fee",
    );
    if (priceDiffEntry === undefined || feeDiffEntry === undefined) {
      throw new Error("降价后账本里缺差价 / Service Fee 差额的退款分录");
    }
    const paymentIntentId =
      (await repo.getJobPayment(job.id))?.paymentIntentId ??
      `pi_e2e_3850_${job.id}`;
    await repo.recordGatewayRefundShortfall({
      ledgerEntryId: priceDiffEntry.id,
      jobId: job.id,
      paymentIntentId,
      entryAmount: priceDiffEntry.amount,
      refundedAmount: 0,
      shortfall: priceDiffEntry.amount,
    });
    await repo.recordGatewayRefund({
      ledgerEntryId: feeDiffEntry.id,
      jobId: job.id,
      paymentIntentId,
      amount: feeDiffEntry.amount,
      reference: `re_e2e_3850_fee_${job.id}`,
    });
    await repo.recordGatewayRefundEvent({
      refundId: `re_e2e_3850_external_${job.id}`,
      paymentIntentId,
      amount: PRICE_DIFF,
      origin: "external",
      status: "succeeded",
      at: new Date(Date.now() - 60 * 60 * 1000),
    });

    const page = await iphone.newPage();
    const detailPath = `/requester/jobs/${job.id}`;
    await login(page, REQUESTER_PHONE, detailPath);

    // ---- zh-CN：工单价格行出现「已在 Stripe 直接退回 NZ$10.50」，卡里
    // 没有「不会自动退回」----
    await switchLang(page, "zh-CN", detailPath);
    const zhCard = page
      .getByRole("heading", { name: "降价退款", exact: true })
      .locator("..");
    await expect(zhCard).toHaveCount(1);
    const zhJobPriceRow = zhCard
      .getByText("工单价格", { exact: true })
      .locator("..");
    await expect(zhJobPriceRow).toContainText("已在 Stripe 直接退回");
    await expect(zhJobPriceRow).toContainText(nzd(PRICE_DIFF));
    // Service Fee 差额按派发成功显示「已退 NZ$0.52」。
    const zhFeeRow = zhCard
      .getByText("平台服务费", { exact: true })
      .locator("..");
    await expect(zhFeeRow).toContainText("已退");
    await expect(zhFeeRow).toContainText(nzd(feeDiffEntry.amount));
    // 差额被网关外退款抵掉：卡里没有「不会自动退回」（正例行已在上面
    // 断言存在，这里按卡片段否定，#1101）。
    await expect(zhCard).not.toContainText("不会自动退回");
    const zhBody = await page.locator("body").innerText();
    expect(zhBody).not.toContain("佣金");
    expect(zhBody).not.toContain("争议");
    const zhShot = testInfo.outputPath(
      "price-reduction-external-3850-detail-iphone15-zh.png",
    );
    await fullPageScreenshot(page, zhShot);
    expect((await pngSize(zhShot)).width).toBe(393 * 3);
    await testInfo.attach("price-reduction-external-3850-detail-zh", {
      path: zhShot,
      contentType: "image/png",
    });

    // ---- en：同一行显示 Refunded directly in Stripe NZ$10.50，没有
    // Will not be refunded automatically ----
    await switchLang(page, "en", detailPath);
    const enCard = page
      .getByRole("heading", { name: "Price reduction refunds", exact: true })
      .locator("..");
    await expect(enCard).toHaveCount(1);
    const enJobPriceRow = enCard
      .getByText("Job price", { exact: true })
      .locator("..");
    await expect(enJobPriceRow).toContainText("Refunded directly in Stripe");
    await expect(enJobPriceRow).toContainText(nzd(PRICE_DIFF));
    await expect(enCard).not.toContainText("Will not be refunded automatically");
    const enBody = await page.locator("body").innerText();
    expect(enBody).not.toContain("Commission");
    expect(enBody).not.toContain("Dispute");
    const enShot = testInfo.outputPath(
      "price-reduction-external-3850-detail-iphone15-en.png",
    );
    await fullPageScreenshot(page, enShot);
    expect((await pngSize(enShot)).width).toBe(393 * 3);
    await testInfo.attach("price-reduction-external-3850-detail-en", {
      path: enShot,
      contentType: "image/png",
    });
  } finally {
    await iphone.close();
    if (jobId !== undefined) {
      try {
        const current = await repo.getJob(jobId);
        if (current?.status === "open") {
          await cancelE2eJob(requester.id, jobId);
        }
      } catch {
        // 还原失败不影响用例结果（写法同 price-change-cancel-refund）。
      }
    }
  }
});

// Variation 退款卡按账本分录先后参与网关外退款抵扣（#3883，与运营资金
// 流水页 job-ledger 同一口径）：Worker 抢单签到 → 批准 30 元 Variation
// → 开始前放弃（三条 Variation 退款分录，Job 回 open）→ 降价到 110。
// Variation 金额行与降价差价行的退款派发都失败（全额差额记录），同一
// 首次付款 PI 上有一笔 succeeded 的网关外退款 35.00：按分录先后先抵
// Variation 金额行 30.00，剩 5.00 抵降价差价行，降价卡余下 5.00「不会
// 自动退回」。其余分录按派发成功写 gateway_refunds。截图是本票验收
//（01/02 发单方中英文、03 运营资金流水），作为用例附件输出。
test("场景：开始前放弃退回 Variation 后又降价，网关外退款按分录先后先抵 Variation 卡，与运营资金流水一致（#3883）", async ({
  browser,
}, testInfo) => {
  test.setTimeout(120_000);
  await expectInitialFeeRates();
  if ((await repo.getUserByPhone(REQUESTER_PHONE)) === undefined) {
    await repo.createUser({
      phone: REQUESTER_PHONE,
      role: "requester",
      displayName: "E2E Price Reduction Refund Requester",
    });
  }
  const requester = (await repo.getUserByPhone(REQUESTER_PHONE))!;
  if ((await repo.getUserByPhone(FINANCE_PHONE)) === undefined) {
    await repo.createUser({
      phone: FINANCE_PHONE,
      role: "operator",
      operatorPermission: "finance",
    });
  }
  // 每次运行新建 Worker：连续放弃会扣 Reliability 直至暂停（#898），
  // 用例重跑复用同一个 Worker 会被暂停挡住抢单。
  const worker = await repo.createUser({
    phone: `+6421077${(Date.now() % 100_000).toString().padStart(5, "0")}`,
    role: "worker",
    displayName: "E2E Variation Offset Worker",
  });

  const attachShot = async (shotPage: Page, name: string): Promise<void> => {
    const path = testInfo.outputPath(`${name}.png`);
    await fullPageScreenshot(shotPage, path);
    await testInfo.attach(name, { path, contentType: "image/png" });
  };

  const VARIATION_AMOUNT = 3_000;
  const REDUCED_PRICE = 11_000;
  const PRICE_DIFF = FIRST_PRICE - REDUCED_PRICE;
  const EXTERNAL_AMOUNT = 3_500;
  expect(PRICE_DIFF).toBe(1_000);

  let jobId: string | undefined;
  const requesterContext = await browser.newContext({
    baseURL: PAYMENT_BASE_URL,
  });
  const operatorContext = await browser.newContext();
  try {
    const job = await publishE2eJob(
      requester.id,
      "E2E variation abandonment external refund job",
    );
    jobId = job.id;
    const assignment = await grabAndCheckIn(worker.id, job.id);
    await proposeVariation(worker.id, assignment.id, {
      amount: VARIATION_AMOUNT,
      note: "Extra pipe",
    });
    await approveVariationE2e(requester.id, assignment.id);
    await abandon(worker.id, assignment.id);
    await changeE2eJobPrice(requester.id, job.id, REDUCED_PRICE);

    const paymentIntentId = (await repo.getJobPayment(job.id))?.paymentIntentId;
    if (paymentIntentId == null) {
      throw new Error("首次付款缺 PaymentIntent");
    }
    const entries = (await repo.listLedgerEntries()).filter(
      (entry) =>
        entry.jobId === job.id && entry.to === `REQUESTER:${requester.id}`,
    );
    expect(
      entries.map((entry) => `${entry.memo}|${entry.amount}`).sort(),
    ).toEqual(
      [
        `${ABANDONMENT_VARIATION_MEMO}|${VARIATION_AMOUNT}`,
        `${ABANDONMENT_VARIATION_SERVICE_FEE_MEMO}|150`,
        `${ABANDONMENT_VARIATION_PAYMENT_FEE_MEMO}|115`,
        `Refund Secured Amount|${PRICE_DIFF}`,
        "Refund Service Fee|50",
      ].sort(),
    );
    const shortfallMemos = new Set([
      ABANDONMENT_VARIATION_MEMO,
      "Refund Secured Amount",
    ]);
    for (const entry of entries) {
      if (shortfallMemos.has(entry.memo)) {
        await repo.recordGatewayRefundShortfall({
          ledgerEntryId: entry.id,
          jobId: job.id,
          paymentIntentId,
          entryAmount: entry.amount,
          refundedAmount: 0,
          shortfall: entry.amount,
        });
      } else {
        await repo.recordGatewayRefund({
          ledgerEntryId: entry.id,
          jobId: job.id,
          paymentIntentId,
          amount: entry.amount,
          reference: `re_e2e_3883_${entry.id}`,
        });
      }
    }
    await repo.recordGatewayRefundEvent({
      refundId: `re_e2e_3883_external_${job.id}`,
      paymentIntentId,
      amount: EXTERNAL_AMOUNT,
      origin: "external",
      status: "succeeded",
      at: new Date(),
    });

    const page = await requesterContext.newPage();
    const detailPath = `/requester/jobs/${job.id}`;
    await login(page, REQUESTER_PHONE, detailPath);

    // ---- en ----
    await switchLang(page, "en", detailPath);
    const enVariationCard = page
      .getByRole("heading", { name: "Variation refunds", exact: true })
      .locator("..");
    await expect(enVariationCard).toHaveCount(1);
    const enVariationAmountRow = enVariationCard
      .getByText("Variation amount", { exact: true })
      .locator("..");
    await expect(enVariationAmountRow).toContainText(
      `Refunded directly in Stripe${nzd(VARIATION_AMOUNT)}`,
    );
    await expect(enVariationCard).not.toContainText(
      "Will not be refunded automatically",
    );
    const enPriceCard = page
      .getByRole("heading", { name: "Price reduction refunds", exact: true })
      .locator("..");
    await expect(enPriceCard).toHaveCount(1);
    const enJobPriceRow = enPriceCard
      .getByText("Job price", { exact: true })
      .locator("..");
    await expect(enJobPriceRow).toContainText(
      `Refunded directly in Stripe${nzd(EXTERNAL_AMOUNT - VARIATION_AMOUNT)}`,
    );
    await expect(enJobPriceRow).toContainText(
      `Will not be refunded automatically${nzd(PRICE_DIFF - (EXTERNAL_AMOUNT - VARIATION_AMOUNT))}`,
    );

    await attachShot(page, "01-requester-variation-and-price-reduction-cards-en");

    // ---- zh-CN ----
    await switchLang(page, "zh-CN", detailPath);
    const zhVariationCard = page
      .getByRole("heading", { name: "Variation 退款", exact: true })
      .locator("..");
    await expect(zhVariationCard).toHaveCount(1);
    const zhVariationAmountRow = zhVariationCard
      .getByText("Variation 金额", { exact: true })
      .locator("..");
    await expect(zhVariationAmountRow).toContainText(
      `已在 Stripe 直接退回${nzd(VARIATION_AMOUNT)}`,
    );
    await expect(zhVariationCard).not.toContainText("不会自动退回");
    const zhPriceCard = page
      .getByRole("heading", { name: "降价退款", exact: true })
      .locator("..");
    await expect(zhPriceCard).toHaveCount(1);
    const zhJobPriceRow = zhPriceCard
      .getByText("工单价格", { exact: true })
      .locator("..");
    await expect(zhJobPriceRow).toContainText(
      `已在 Stripe 直接退回${nzd(EXTERNAL_AMOUNT - VARIATION_AMOUNT)}`,
    );
    await expect(zhJobPriceRow).toContainText(
      `不会自动退回${nzd(PRICE_DIFF - (EXTERNAL_AMOUNT - VARIATION_AMOUNT))}`,
    );

    await attachShot(page, "02-requester-variation-and-price-reduction-cards-zh");

    // ---- 财务 Operator：资金流水页「已在 Stripe 直接退回」落在同一条
    // Variation 分录行 ----
    const operatorPage = await operatorContext.newPage();
    await login(operatorPage, FINANCE_PHONE, `/operator/jobs/${job.id}/ledger`);
    const variationRefundRow = operatorPage
      .getByRole("table")
      .locator("tbody tr")
      .filter({ hasText: "Variation refund" })
      .filter({ hasText: nzd(VARIATION_AMOUNT) });
    await expect(variationRefundRow).toHaveCount(1);
    await expect(variationRefundRow).toContainText(
      "Refunded outside the gateway",
    );
    await attachShot(operatorPage, "03-operator-ledger-external-on-variation-row");
  } finally {
    await requesterContext.close();
    await operatorContext.close();
    if (jobId !== undefined) {
      try {
        const current = await repo.getJob(jobId);
        if (current?.status === "open") {
          await cancelE2eJob(requester.id, jobId);
        }
      } catch {
        // 还原失败不影响用例结果（写法同 price-change-cancel-refund）。
      }
    }
  }
});
