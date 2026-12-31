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
import { expect, test } from "@playwright/test";

import { serviceFeeFor } from "../app/core/category";
import { DEFAULT_FEE_RATES, effectiveFeeRates } from "../app/core/fee-rates";
import { advanceRefunds, repo } from "./support/db";
import { cancelE2eJob, publishE2eJob } from "./support/flow";
import { login } from "./support/login";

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
