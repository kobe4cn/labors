// 费率（6f/6）对账的场景 e2e（#3017，接 #2997 的 sandcastle:decided 决定
// A）：Price Change 之后、Grab 前取消，发单方退款卡、账本取消退款分录与
// 财务资金流水的合计能不能对上。
//
// 加价（初始费率：Service Fee 5% + $0、支付手续费 2.7% + $0.30，#2883）：
// 120 元的 Job 首付 12000 + 600 + 370（(12000+600)×2.7% = 340 → 加 30），
// 详情页加价到 150、付款页补付 3000 + 150 + 115（(3000+150)×2.7% = 85 →
// 加 30），confirmTopUp 到账后才改 job.price。取消时三笔退款 = 三项净额
// 15000 / 750 / 485（370 + 115，支付手续费按每笔实际收的退）：退款卡
// 三行之和 = 取消退款分录 = 资金流水「Refunded to requester」=
// 「Collected」= 16235。
//
// 降价：120 元的 Job 付款后降到 100，同一事务里改 job.price 并立刻退差价
// （Secured 2000 + Service Fee 100，支付手续费差额不退，ADR 0033 §6）。
// 取消时三笔退款 = 三项净额 10000 / 500 / 370：退款卡三行之和 = 取消
// 退款分录 = 10870；但「Refunded to requester」把降价时先退的差价也算
// 进去 = 10870 + 2100 = 12970 =「Collected」，不等于退款卡之和——这是
// 决定 A 的断言口径，不改产品代码；实测对不上时才回到 #3017 第 3 条改
// cancel-settlement.ts。
//
// 收款实例：Requester 全程打收款实例（主服务收款关着，加价走不到付款页，
// 写法同 top-up-walkthrough / payment-fee-refund-scenario）；财务 Operator
// 留主实例，从 Job 详情的「Funds ledger」（只有财务看得到）进资金流水。
// 浏览器里不确认付款：Stripe.js 要从 js.stripe.com 加载，CI 不连外网，
// page.route 挡掉；到账由测试进程调 confirmTopUp 模拟 webhook（#1491 的
// 决定 A）。
//
// 账号：+64210029980/81（加价场景的 Requester / 财务）、+64210029982/83
// （降价场景），两个 test 各用新账号（发码 60 秒限频，每个账号整场只登录
// 一次）；建号前查重再插（用例超时 Playwright 会重启 worker 重跑，直接插
// 会撞 users 手机号唯一约束，写法同 payment-fee-refund-scenario）。
//
// 费率：本文件按字母序排在 fee-rates-*（在收尾恢复初始费率）之后跑，每
// 个 test 开头先断言当前生效费率（effectiveFeeRates）等于
// DEFAULT_FEE_RATES——被污染时直接失败，不按脏费率出数。取消退款
// 断言取「取消之后新增的分录」，不按 memo 全量：降价场景里同名 memo 的
// 降价分录要排除（#3017 的 Watch out）。
import { expect, test, type Page } from "@playwright/test";

import { serviceFeeFor } from "../app/core/category";
import { DEFAULT_FEE_RATES, effectiveFeeRates } from "../app/core/fee-rates";
import type { LedgerEntry } from "../app/core/ledger";
import { paymentFeeFor } from "../app/core/payment-fee";
import { marketplace, repo } from "./support/db";
import { stubPaymentIntentAmounts } from "./support/external-api-stub";
import { cancelE2eJob, publishE2eJob } from "./support/flow";
import { login } from "./support/login";

const PAYMENT_BASE_URL = process.env.E2E_PAYMENT_BASE_URL;
if (PAYMENT_BASE_URL === undefined) {
  throw new Error(
    "e2e 缺少 E2E_PAYMENT_BASE_URL：应由 npm run e2e（e2e/run.ts）注入收款实例地址",
  );
}

const JOB_TITLE_TOPUP = "E2E price change top-up cancel refund job";
const JOB_TITLE_LOWER = "E2E price change lower cancel refund job";
const REQUESTER_TOPUP_PHONE = "+64210029980";
const FINANCE_TOPUP_PHONE = "+64210029981";
const REQUESTER_LOWER_PHONE = "+64210029982";
const FINANCE_LOWER_PHONE = "+64210029983";

const FIRST_PRICE = 12_000;
const TOP_UP_PRICE = 15_000;
const LOWERED_PRICE = 10_000;

/** 金额在界面上的文案（Money 组件：NZ$ 加两位小数，zh-CN 同格式）。 */
function nzd(cents: number): string {
  return `NZ$${(cents / 100).toFixed(2)}`;
}

/** 一笔付款 / Top-up 的支付手续费：基数 = 该笔价格 + 对应 Service Fee
 *（ADR 0033 §6），不手写金额。 */
function payFee(priceCents: number, serviceFeeCents: number): number {
  return paymentFeeFor(
    priceCents + serviceFeeCents,
    DEFAULT_FEE_RATES.paymentFee,
  );
}

/** 当前（及 10 分钟内）生效的全局费率等于初始值。排期只追加，fee-rates-*
 * 收尾是追加一条初始值来恢复，所以表里会留历史行，只能按生效值判断。 */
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

/** 这张 Job 当前所有分录的 id（取消前拍快照，取消退款按「新增」取）。 */
async function jobEntryIds(jobId: string): Promise<Set<string>> {
  const ids = new Set<string>();
  for (const entry of await repo.listLedgerEntries()) {
    if (entry.jobId === jobId) ids.add(entry.id);
  }
  return ids;
}

/** 快照之后新增分录里 memo 对应的那条（先断言恰好一条）：不按 memo 全量
 * 取——降价场景里同名 memo 的降价分录已在快照里，取全量会拿到两条。 */
async function newLedgerEntryOf(
  jobId: string,
  memo: string,
  knownIds: ReadonlySet<string>,
): Promise<LedgerEntry> {
  const entries = (await repo.listLedgerEntries()).filter(
    (entry) =>
      entry.jobId === jobId && entry.memo === memo && !knownIds.has(entry.id),
  );
  expect(entries).toHaveLength(1);
  const [entry] = entries;
  if (entry === undefined) {
    throw new Error(`快照之后没有 memo 为 ${memo} 的新分录`);
  }
  return entry;
}

/** 资金流水 Totals 卡里 dt 为 label 的那项金额（dd 里只有 Money 一个值）。 */
function totalOf(page: Page, label: string) {
  return page
    .locator("dt", { hasText: new RegExp(`^${label}$`) })
    .locator("xpath=following-sibling::dd[1]");
}

/**
 * 填新价并提交改价（#3829）：改价框是受控 MoneyInput，水合前 fill 的值
 * 会在水合提交时被改回原价，提交变成「价格未变」留在详情页——是 e2e
 * 没等水合，不是业务竞态。login 已等落点水合；fill 后再确认值还在、
 * 按钮可用，确认提交前输入没被重置。
 */
async function submitNewPrice(page: Page, amount: string): Promise<void> {
  const newPrice = page.getByLabel("New job price");
  await newPrice.fill(amount);
  await expect(newPrice).toHaveValue(amount);
  const updateButton = page.getByRole("button", { name: "Update price" });
  await expect(updateButton).toBeEnabled();
  await updateButton.click();
}

test("场景：加价补付到账后 Grab 前取消，退款卡三行之和 = 取消退款分录，资金流水「Refund awaiting dispatch」=「Collected」（#3017、#3427）", async ({
  browser,
}) => {
  test.setTimeout(120_000);
  await expectInitialFeeRates();
  // 建号查重再插（理由见文件头）。
  if ((await repo.getUserByPhone(REQUESTER_TOPUP_PHONE)) === undefined) {
    await repo.createUser({
      phone: REQUESTER_TOPUP_PHONE,
      role: "requester",
      displayName: "E2E Price Change Cancel Top-up Requester",
    });
  }
  const requester = (await repo.getUserByPhone(REQUESTER_TOPUP_PHONE))!;
  if ((await repo.getUserByPhone(FINANCE_TOPUP_PHONE)) === undefined) {
    await repo.createUser({
      phone: FINANCE_TOPUP_PHONE,
      role: "operator",
      operatorPermission: "finance",
    });
  }

  // 金额全由初始费率算出（首付、Top-up、取消退款三项净额）。
  const firstServiceFee = serviceFeeFor(
    FIRST_PRICE,
    DEFAULT_FEE_RATES.serviceFee,
  );
  const firstPaymentFee = payFee(FIRST_PRICE, firstServiceFee);
  const priceDiff = TOP_UP_PRICE - FIRST_PRICE;
  const topUpServiceFee = serviceFeeFor(
    priceDiff,
    DEFAULT_FEE_RATES.serviceFee,
  );
  const topUpPaymentFee = payFee(priceDiff, topUpServiceFee);

  let jobId: string | undefined;
  // Requester 的 context 指到收款实例（加价、付款都在它上面）；财务
  // Operator 用主服务（默认 baseURL）看资金流水。
  const requesterContext = await browser.newContext({
    baseURL: PAYMENT_BASE_URL,
  });
  const operatorContext = await browser.newContext();
  try {
    const job = await publishE2eJob(requester.id, JOB_TITLE_TOPUP);
    jobId = job.id;

    // 首付三项（publishE2eJob 走测试进程的 Fake 网关，不经过桩）。
    const payment = await repo.getJobPayment(job.id);
    expect(payment?.price).toBe(FIRST_PRICE);
    expect(payment?.fee).toBe(firstServiceFee);
    expect(payment?.paymentFee).toBe(firstPaymentFee);

    // 建意图金额断言的基线：桩的记录跨用例累积，加价后按增量断言。
    const intentsBefore = (await stubPaymentIntentAmounts()).length;

    // ---- Requester（收款实例）：登录落详情页，加价到 150，提交后跳付款页
    //（写法同 payment-fee-refund-scenario）----
    const requesterPage = await requesterContext.newPage();
    // Payment Element 要从 js.stripe.com 加载，CI 不连外网：挡掉。
    await requesterPage.route("https://js.stripe.com/**", (route) =>
      route.abort(),
    );
    await login(requesterPage, REQUESTER_TOPUP_PHONE, `/requester/jobs/${job.id}`);
    await expect(
      requesterPage.getByRole("heading", { name: "Change price or cancel" }),
    ).toBeVisible();
    await submitNewPrice(requesterPage, "150.00");
    await expect(requesterPage).toHaveURL(
      new RegExp(`/requester/jobs/${job.id}/pay\\?topUp=[^&]+$`),
    );
    const topUpId = new URL(requesterPage.url()).searchParams.get("topUp");
    if (topUpId === null || topUpId === "") {
      throw new Error(`付款页 URL 没带 topUp：${requesterPage.url()}`);
    }

    // ---- Top-up 记下三项；桩上本单只新建这一条意图，金额是三项合计 ----
    const topUp = await repo.getTopUp(topUpId);
    if (topUp === undefined || topUp.paymentIntentId === undefined) {
      throw new Error(
        `top-up ${topUpId} 没有存下的 PaymentIntent，加价 action 应已建意图`,
      );
    }
    expect(topUp.amount).toBe(priceDiff);
    expect(topUp.fee).toBe(topUpServiceFee);
    expect(topUp.paymentFee).toBe(topUpPaymentFee);
    expect((await stubPaymentIntentAmounts()).slice(intentsBefore)).toEqual([
      priceDiff + topUpServiceFee + topUpPaymentFee,
    ]);

    // ---- 到账（模拟 webhook）：job.price 这时才改成新价 ----
    await marketplace().confirmTopUp(topUp.id, topUp.paymentIntentId);
    expect((await repo.getJob(job.id))?.price).toBe(TOP_UP_PRICE);

    // ---- 取消前拍分录快照（账本里只有首付和 Top-up 的收款分录）；详情页
    // 价格处是新价，取消：按钮 → 确认框 → Refund processing（调度没推进，
    // 分录停在待派发）----
    const entryIdsBeforeCancel = await jobEntryIds(job.id);
    await requesterPage.goto(`/requester/jobs/${job.id}`);
    const jobPrice = requesterPage
      .getByText("Job price", { exact: true })
      .filter({ visible: true })
      .locator("..");
    await expect(jobPrice).toHaveCount(1);
    await expect(jobPrice).toContainText(nzd(TOP_UP_PRICE));
    const cancelButton = requesterPage.getByRole("button", {
      name: "Cancel job",
    });
    await expect(cancelButton).toHaveCount(1);
    await cancelButton.click();
    const dialog = requesterPage.getByRole("dialog");
    await expect(
      dialog.getByRole("heading", { name: "Cancel this job" }),
    ).toBeVisible();
    await dialog.getByRole("button", { name: "Cancel job" }).click();
    const processingHeading = requesterPage.getByRole("heading", {
      name: "Refund processing",
      exact: true,
    });
    await expect(processingHeading).toHaveCount(1);
    // 退款卡三行加合计行（#2996，ADR 0033，#3020）：分项恰好 3 行，金额 = 三项净额（Job
    // 价格取 job.price，另两行取最后一条退款分录）。
    const processingRows = processingHeading
      .locator("..")
      .locator(":scope > div > div");
    await expect(processingRows.locator(":scope > span:first-child")).toHaveText([
      "Job price",
      "Service Fee",
      "Payment Fee",
      "Refund total",
    ]);
    const cardAmounts = {
      jobPrice: TOP_UP_PRICE,
      serviceFee: firstServiceFee + topUpServiceFee,
      paymentFee: firstPaymentFee + topUpPaymentFee,
    };
    await expect(processingRows).toHaveText([
      new RegExp(`Job price\\s*${nzd(cardAmounts.jobPrice).replace(/[$.]/g, "\\$&")}`),
      new RegExp(`Service Fee\\s*${nzd(cardAmounts.serviceFee).replace(/[$.]/g, "\\$&")}`),
      new RegExp(`Payment Fee\\s*${nzd(cardAmounts.paymentFee).replace(/[$.]/g, "\\$&")}`),
      // 三项都在途时 Refund processing 卡三行下加退款合计行（#3020）。
      new RegExp(
        `Refund total\\s*${nzd(
          cardAmounts.jobPrice + cardAmounts.serviceFee + cardAmounts.paymentFee,
        ).replace(/[$.]/g, "\\$&")}`,
      ),
    ]);

    // ---- 账本：取消新增三条退款分录，金额与退款卡三行一致，三行之和 =
    // 发单方实付合计（首付 + Top-up 三项）----
    const securedRefund = await newLedgerEntryOf(
      job.id,
      "Refund Secured Amount",
      entryIdsBeforeCancel,
    );
    const feeRefund = await newLedgerEntryOf(
      job.id,
      "Refund Service Fee",
      entryIdsBeforeCancel,
    );
    const paymentFeeRefund = await newLedgerEntryOf(
      job.id,
      "Refund Payment Fee",
      entryIdsBeforeCancel,
    );
    expect(securedRefund.amount).toBe(cardAmounts.jobPrice);
    expect(feeRefund.amount).toBe(cardAmounts.serviceFee);
    expect(paymentFeeRefund.amount).toBe(cardAmounts.paymentFee);
    const refundSum =
      securedRefund.amount + feeRefund.amount + paymentFeeRefund.amount;
    expect(refundSum).toBe(
      cardAmounts.jobPrice + cardAmounts.serviceFee + cardAmounts.paymentFee,
    );
    const paidTotal = (await repo.listLedgerEntries())
      .filter(
        (entry) =>
          entry.jobId === job.id && entry.from === `REQUESTER:${requester.id}`,
      )
      .reduce((total, entry) => total + entry.amount, 0);
    expect(paidTotal).toBe(
      FIRST_PRICE +
        firstServiceFee +
        firstPaymentFee +
        priceDiff +
        topUpServiceFee +
        topUpPaymentFee,
    );
    expect(refundSum).toBe(paidTotal);

    // ---- 财务（主实例）：Job 详情 →「Funds ledger」（只有财务看得到）→
    // #3427 起退款合计只计实际退成功：取消退款还没派发到网关，退款
    // 合计 0、全额进「Refund awaiting dispatch」单列；「Collected」
    // 不变，仍是全部实付（服务费 / 手续费全额退回，净额 0 不显示）。----
    const operatorPage = await operatorContext.newPage();
    await login(operatorPage, FINANCE_TOPUP_PHONE, `/operator/jobs/${job.id}`);
    await expect(operatorPage.getByRole("heading", { level: 1 })).toHaveText(
      job.title,
    );
    const ledgerLink = operatorPage.getByRole("link", { name: "Funds ledger" });
    await expect(ledgerLink).toHaveCount(1);
    await ledgerLink.click();
    await expect(operatorPage).toHaveURL(
      new RegExp(`/operator/jobs/${job.id}/ledger$`),
    );
    await expect(totalOf(operatorPage, "Refunded to requester")).toHaveText(
      nzd(0),
    );
    await expect(
      totalOf(operatorPage, "Refund awaiting dispatch"),
    ).toHaveText(nzd(refundSum));
    await expect(totalOf(operatorPage, "Collected")).toHaveText(nzd(paidTotal));
    // 价格补付三行（#3499）：首付三行仍是原类型，补付三行标成
    // Top-up · …。九行按时间正序：首付 → 补付 → 取消退款；先断言行数
    // 再按类型列（第 2 格）精确断言（Playwright 文案区分大小写）。
    const ledgerRows = operatorPage.getByRole("table").locator("tbody tr");
    await expect(ledgerRows).toHaveCount(9);
    await expect(ledgerRows.nth(0).locator("td").nth(1)).toHaveText(
      "Secured Amount",
    );
    await expect(ledgerRows.nth(1).locator("td").nth(1)).toHaveText(
      "Service Fee",
    );
    await expect(ledgerRows.nth(2).locator("td").nth(1)).toHaveText(
      "Payment Fee",
    );
    await expect(ledgerRows.nth(3).locator("td").nth(1)).toHaveText(
      "Top-up · Job Price",
    );
    await expect(ledgerRows.nth(4).locator("td").nth(1)).toHaveText(
      "Top-up · Service Fee",
    );
    await expect(ledgerRows.nth(5).locator("td").nth(1)).toHaveText(
      "Top-up · Payment Fee",
    );
  } finally {
    await operatorContext.close();
    await requesterContext.close();
    // 仍 open 的单取消，不留在所有 Worker 的可抢列表里（写法同
    // top-up-walkthrough）。
    if (jobId !== undefined) {
      try {
        const current = await repo.getJob(jobId);
        if (current?.status === "open") {
          await cancelE2eJob(requester.id, jobId);
        }
      } catch (error) {
        console.error(`还原 Job 失败：${String(error)}`);
      }
    }
  }
});

test("场景：降价后 Grab 前取消，退款卡三行之和 = 取消退款分录，资金流水「Refund awaiting dispatch」= 退款卡之和 + 降价退款 =「Collected」（#3017、#3427）", async ({
  browser,
}) => {
  test.setTimeout(120_000);
  await expectInitialFeeRates();
  if ((await repo.getUserByPhone(REQUESTER_LOWER_PHONE)) === undefined) {
    await repo.createUser({
      phone: REQUESTER_LOWER_PHONE,
      role: "requester",
      displayName: "E2E Price Change Cancel Lower Requester",
    });
  }
  const requester = (await repo.getUserByPhone(REQUESTER_LOWER_PHONE))!;
  if ((await repo.getUserByPhone(FINANCE_LOWER_PHONE)) === undefined) {
    await repo.createUser({
      phone: FINANCE_LOWER_PHONE,
      role: "operator",
      operatorPermission: "finance",
    });
  }

  const firstServiceFee = serviceFeeFor(
    FIRST_PRICE,
    DEFAULT_FEE_RATES.serviceFee,
  );
  const firstPaymentFee = payFee(FIRST_PRICE, firstServiceFee);

  let jobId: string | undefined;
  const requesterContext = await browser.newContext({
    baseURL: PAYMENT_BASE_URL,
  });
  const operatorContext = await browser.newContext();
  try {
    const job = await publishE2eJob(requester.id, JOB_TITLE_LOWER);
    jobId = job.id;
    const payment = await repo.getJobPayment(job.id);
    expect(payment?.price).toBe(FIRST_PRICE);
    expect(payment?.fee).toBe(firstServiceFee);
    expect(payment?.paymentFee).toBe(firstPaymentFee);

    // ---- Requester：登录落详情页，降价到 100：直接生效（同一事务改
    // job.price 并退差价：Secured 2000 + Service Fee 100，支付手续费差额
    // 不退，ADR 0033 §6；写法同 top-up-walkthrough 的降价段）----
    const requesterPage = await requesterContext.newPage();
    await login(requesterPage, REQUESTER_LOWER_PHONE, `/requester/jobs/${job.id}`);
    await expect(
      requesterPage.getByRole("heading", { name: "Change price or cancel" }),
    ).toBeVisible();
    const jobPrice = requesterPage
      .getByText("Job price", { exact: true })
      .filter({ visible: true })
      .locator("..");
    await expect(jobPrice).toHaveCount(1);
    await submitNewPrice(requesterPage, "100.00");
    // #3702 起降价后详情页多一张「降价退款」卡（也有一行 Job price）：
    // 价格明细行的标签在 DOM 里先于它，用 .first() 仍取价格明细那行。
    await expect(
      requesterPage
        .getByText("Job price", { exact: true })
        .first()
        .locator(".."),
    ).toContainText(nzd(LOWERED_PRICE));
    expect((await repo.getJob(job.id))?.price).toBe(LOWERED_PRICE);

    // 降价退的两笔与它们的和（资金流水合计要用）；支付手续费没有出账。
    const loweredSecuredAmount = FIRST_PRICE - LOWERED_PRICE;
    const loweredFeeAmount =
      firstServiceFee -
      serviceFeeFor(LOWERED_PRICE, DEFAULT_FEE_RATES.serviceFee);
    const entriesAfterLowering = (await repo.listLedgerEntries()).filter(
      (entry) => entry.jobId === job.id,
    );
    const loweredRefunds = entriesAfterLowering.filter(
      (entry) => entry.to === `REQUESTER:${requester.id}`,
    );
    expect(
      loweredRefunds.map((entry) => `${entry.memo}|${entry.amount}`).sort(),
    ).toEqual(
      [
        `Refund Secured Amount|${loweredSecuredAmount}`,
        `Refund Service Fee|${loweredFeeAmount}`,
      ].sort(),
    );
    // 正例在先：首付确实记了 REQUESTER → PAYMENT_FEE 的分录，下面「降价
    // 没退支付手续费」的否定断言才不是空过。
    expect(entriesAfterLowering.some((e) => e.to === "PAYMENT_FEE")).toBe(
      true,
    );
    expect(
      entriesAfterLowering.filter((entry) => entry.from === "PAYMENT_FEE"),
    ).toEqual([]);
    const loweredRefundSum = loweredRefunds.reduce(
      (total, entry) => total + entry.amount,
      0,
    );
    expect(loweredRefundSum).toBe(loweredSecuredAmount + loweredFeeAmount);

    // ---- 取消前拍分录快照（降价的两笔已在里面），取消走确认框 →
    // Refund processing：退款卡三行之和 = 取消那三笔退款（不含降价退款）----
    const entryIdsBeforeCancel = new Set(
      entriesAfterLowering.map((entry) => entry.id),
    );
    const cancelButton = requesterPage.getByRole("button", {
      name: "Cancel job",
    });
    await expect(cancelButton).toHaveCount(1);
    await cancelButton.click();
    const dialog = requesterPage.getByRole("dialog");
    await expect(
      dialog.getByRole("heading", { name: "Cancel this job" }),
    ).toBeVisible();
    await dialog.getByRole("button", { name: "Cancel job" }).click();
    const processingHeading = requesterPage.getByRole("heading", {
      name: "Refund processing",
      exact: true,
    });
    await expect(processingHeading).toHaveCount(1);
    const processingRows = processingHeading
      .locator("..")
      .locator(":scope > div > div");
    await expect(processingRows.locator(":scope > span:first-child")).toHaveText([
      "Job price",
      "Service Fee",
      "Payment Fee",
      "Refund total",
    ]);
    const cardAmounts = {
      jobPrice: LOWERED_PRICE,
      serviceFee: serviceFeeFor(LOWERED_PRICE, DEFAULT_FEE_RATES.serviceFee),
      paymentFee: firstPaymentFee,
    };
    await expect(processingRows).toHaveText([
      new RegExp(`Job price\\s*${nzd(cardAmounts.jobPrice).replace(/[$.]/g, "\\$&")}`),
      new RegExp(`Service Fee\\s*${nzd(cardAmounts.serviceFee).replace(/[$.]/g, "\\$&")}`),
      new RegExp(`Payment Fee\\s*${nzd(cardAmounts.paymentFee).replace(/[$.]/g, "\\$&")}`),
      // 三项都在途时 Refund processing 卡三行下加退款合计行（#3020）。
      new RegExp(
        `Refund total\\s*${nzd(
          cardAmounts.jobPrice + cardAmounts.serviceFee + cardAmounts.paymentFee,
        ).replace(/[$.]/g, "\\$&")}`,
      ),
    ]);

    // ---- 账本：取消新增三条退款分录，金额与退款卡三行一致 ----
    const securedRefund = await newLedgerEntryOf(
      job.id,
      "Refund Secured Amount",
      entryIdsBeforeCancel,
    );
    const feeRefund = await newLedgerEntryOf(
      job.id,
      "Refund Service Fee",
      entryIdsBeforeCancel,
    );
    const paymentFeeRefund = await newLedgerEntryOf(
      job.id,
      "Refund Payment Fee",
      entryIdsBeforeCancel,
    );
    expect(securedRefund.amount).toBe(cardAmounts.jobPrice);
    expect(feeRefund.amount).toBe(cardAmounts.serviceFee);
    expect(paymentFeeRefund.amount).toBe(cardAmounts.paymentFee);
    const refundSum =
      securedRefund.amount + feeRefund.amount + paymentFeeRefund.amount;
    expect(refundSum).toBe(
      cardAmounts.jobPrice + cardAmounts.serviceFee + cardAmounts.paymentFee,
    );

    // ---- 财务：#3427 起退款合计只计实际退成功——退款还没派发到网关，
    // 退款合计 0、全额进「Refund awaiting dispatch」单列 = 退款卡之和 +
    // 降价退款；「Collected」= 发单方实付合计（只有首付）----
    const paidTotal = (await repo.listLedgerEntries())
      .filter(
        (entry) =>
          entry.jobId === job.id && entry.from === `REQUESTER:${requester.id}`,
      )
      .reduce((total, entry) => total + entry.amount, 0);
    expect(paidTotal).toBe(FIRST_PRICE + firstServiceFee + firstPaymentFee);
    // 决定 A 的口径：退款卡之和 + 降价退款 = 发单方实付合计（= Collected）。
    expect(refundSum + loweredRefundSum).toBe(paidTotal);
    const operatorPage = await operatorContext.newPage();
    await login(operatorPage, FINANCE_LOWER_PHONE, `/operator/jobs/${job.id}`);
    await expect(operatorPage.getByRole("heading", { level: 1 })).toHaveText(
      job.title,
    );
    const ledgerLink = operatorPage.getByRole("link", { name: "Funds ledger" });
    await expect(ledgerLink).toHaveCount(1);
    await ledgerLink.click();
    await expect(operatorPage).toHaveURL(
      new RegExp(`/operator/jobs/${job.id}/ledger$`),
    );
    await expect(totalOf(operatorPage, "Refunded to requester")).toHaveText(
      nzd(0),
    );
    await expect(
      totalOf(operatorPage, "Refund awaiting dispatch"),
    ).toHaveText(nzd(refundSum + loweredRefundSum));
    await expect(totalOf(operatorPage, "Collected")).toHaveText(nzd(paidTotal));
  } finally {
    await operatorContext.close();
    await requesterContext.close();
    if (jobId !== undefined) {
      try {
        const current = await repo.getJob(jobId);
        if (current?.status === "open") {
          await cancelE2eJob(requester.id, jobId);
        }
      } catch (error) {
        console.error(`还原 Job 失败：${String(error)}`);
      }
    }
  }
});
