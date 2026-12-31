// 运营资金展示口径的走通场景 e2e（#3642 的 Scenario，#3661 负责收口）：
// finance Operator 走完三步，中英文各断言一遍——
//   ① 打款页预览（POUT-006/#3659）：Run payout 确认框里该 Worker 的笔数
//      只计收入分录（一张 NZ$120 的单显示 1 笔）；确认进批后在批次明细
//      把该行登记成「转账失败」，回到打款页重开确认框——冲回分录不计，
//      仍是 1 笔 NZ$120.00，留 1440×900 打款确认框截图；
//   ② 运营 Job 详情 →「Funds ledger」（LEDG-012/024/#3660）：开始前放弃、
//      已付 Variation 的 Job，三条退款行类型格显示独立的 Variation 退款
//      文案，合计是净额口径、heading 旁注明「Net」；
//   ③ 退款差额已在网关外退回的 Job 流水（LEDG-022 与 #3716）：价格行
//      状态格只标「Refunded outside the gateway」，合计里抵扣部分从
//      「Refund shortfall」挪进单列的「Refunded outside platform」、
//      shortfall 行不再渲染，留 1440×900 运营流水截图。
// 造数：发布 / 抢单 / 验收 / Variation / 放弃 / 取消走 flow.ts 夹具，
// 网关退款与网关外事件、银行账户直接调 core（写法同
// operator-job-ledger 的 shortfall 用例 + main-flow #3127 的事件写法；
// 退款派发由测试进程 advanceRefunds() 推进）。放弃扣 Reliability：本
// 文件用 RUN_KEY 生成的专用 Worker 与号段，不碰共享账号；发码 60 秒
// 限频，财务整场只登录一次。金额按初始全局费率手算，开头先断言当前
// 生效费率等于初始值（写法同 variation-abandon-refund，被 fee-rates-*
// 污染时当场红）。helpers 从 payout-failed-notifications /
// variation-abandon-refund 抄过来不 import：导入 .spec.ts 会把那边的
// 用例一起注册（见提交 6de66bac）。Run payout 是全量扫 PAYABLE（共库
// 时批次里有本票之外的残留行），行一律按本票 Worker id 定位。
import {
  expect,
  test,
  type Locator,
  type Page,
} from "@playwright/test";

import { serviceFeeFor } from "../app/core/category";
import { DEFAULT_FEE_RATES, effectiveFeeRates } from "../app/core/fee-rates";
import { paymentFeeFor } from "../app/core/payment-fee";
import type {
  OperatorPermission,
  Payout,
  User,
  UserRole,
} from "../app/core/ports";

import { advanceRefunds, repo } from "./support/db";
import {
  abandon,
  acceptAssignment,
  approveVariationE2e,
  cancelE2eJob,
  grabAndCheckIn,
  proposeVariation,
  publishE2eJob,
  submitEvidence,
} from "./support/flow";
import { pngSize } from "./support/job-map";
import { login } from "./support/login";
import { clickNav } from "./support/navigation";
import { fullPageScreenshot } from "./support/screenshot";
import { switchLang } from "./support/lang";

/** 本轮跑次键：全部账号与 Job 标题都用它生成（重跑不撞旧数据）。 */
const RUN_KEY = Date.now().toString(36);
const PHONE_SUFFIX = (parseInt(RUN_KEY, 36) % 1_000_000)
  .toString()
  .padStart(6, "0");
// 号段 …45–…47 本文件专用（其它 spec 用到 …02/03/28–35/41–44/5xx 等）。
const FINANCE_PHONE = `+64210045${PHONE_SUFFIX}`;
const PAYOUT_WORKER_PHONE = `+64210046${PHONE_SUFFIX}`;
const ABANDON_WORKER_PHONE = `+64210047${PHONE_SUFFIX}`;
const BANK_ACCOUNT_NAME = `Funds Display Worker ${RUN_KEY}`;
const DESKTOP = { width: 1280, height: 720 };
// 票面指定的截图尺寸（#3642 验收：打款确认框 + 运营流水各一张）。
const SHOT_VIEWPORT = { width: 1440, height: 900 };
// 夹具 Job 一口价 NZ$120；Variation 追加 NZ$30。
const LINE_AMOUNT_CENTS = 12_000;
const VARIATION_CENTS = 3_000;

/** 金额在界面上的文案（Money 组件：NZ$ 加两位小数，zh-CN 同格式）。 */
function nzd(cents: number): string {
  return `NZ$${(cents / 100).toFixed(2)}`;
}

/** 当前（及 10 分钟内）生效的全局费率等于初始值（写法同
 * variation-abandon-refund；fee-rates-* 收尾会追加初始值恢复）。 */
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

/** 建号先按手机号查重（对同一个共享库重跑时直接插会撞手机号唯一约束，
 * 写法同 variation-abandon-refund / operator-job-events）。 */
async function ensureUser(input: {
  id: string;
  phone: string;
  role: UserRole;
  operatorPermission?: OperatorPermission;
}): Promise<User> {
  const existing = await repo.getUserByPhone(input.phone);
  if (existing !== undefined) {
    return existing;
  }
  return repo.createUser(input);
}

/** Operator：窄屏（lg 以下）侧栏收起，先点 ☰ 展开；宽屏没有这个按钮
 * （写法同 payout-failed-notifications）。 */
async function expandSidebar(page: Page): Promise<void> {
  const expand = page.getByRole("button", {
    name: "Expand sidebar",
    exact: true,
  });
  if ((await expand.count()) > 0) {
    await expand.click();
    await expect(
      page.getByRole("button", { name: "Collapse sidebar", exact: true }),
    ).toHaveCount(1);
  }
}

/** Operator：侧栏「Payouts & reconciliation」→ 打款页。 */
async function openOperatorPayouts(page: Page): Promise<void> {
  await expandSidebar(page);
  await clickNav(
    page,
    /^Operator main navigation$/,
    /^Payouts & reconciliation$/,
  );
  await expect(page).toHaveURL(/\/operator\/payouts$/);
}

/** Operator：打款页历史行末尾的批次链接（P<批次序号>）→ 批次明细页。 */
async function openBatchDetail(page: Page, payout: Payout): Promise<void> {
  await openOperatorPayouts(page);
  const link = page.getByRole("link", { name: `P${payout.seq}`, exact: true });
  await expect(link).toHaveCount(1);
  await Promise.all([
    page.waitForURL(new RegExp(`/operator/payouts/${payout.id}$`)),
    link.click(),
  ]);
  await expect(page).toHaveURL(new RegExp(`/operator/payouts/${payout.id}$`));
}

/** 登记表单（<Form method="post">）POST 到本路由的 .data（写法同
 * payout-failed-notifications）。 */
function recordPost(page: Page, path: string) {
  return page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      new URL(response.request().url()).pathname === `${path}.data`,
  );
}

/** 批次明细表里按收款户名（建批那一刻的快照）定位的一行。 */
function batchRow(page: Page, accountName: string): Locator {
  return page
    .getByRole("table")
    .locator("tbody tr")
    .filter({ hasText: accountName });
}

/** 资金流水 Totals 卡里 dt 为 label 的那项金额，读出并解析回分（写法同
 * variation-abandon-refund 的 totalCentsOf）。 */
async function totalCentsOf(page: Page, label: string): Promise<number> {
  const dd = page
    .locator("dt", { hasText: new RegExp(`^${label}$`) })
    .locator("xpath=following-sibling::dd[1]");
  await expect(dd).toHaveText(/^NZ\$[0-9]+\.[0-9]{2}$/);
  const text = (await dd.textContent()) ?? "";
  const match = text.match(/^NZ\$([0-9]+)\.([0-9]{2})$/);
  if (match === null) {
    throw new Error(`资金流水合计「${label}」不是金额文案：${text}`);
  }
  return Number(match[1]) * 100 + Number(match[2]);
}

test("场景：打款确认框笔数不含冲回分录、放弃退 Variation 三行独立类型与 Net 标注、网关外已退差额标注（#3642 Scenario，#3661）", async ({
  browser,
}) => {
  test.setTimeout(600_000);
  await expectInitialFeeRates();

  // ---- 手算三项 Variation 费用并钉住（费率漂移时这里先红）。 ----
  const serviceFee = serviceFeeFor(VARIATION_CENTS, DEFAULT_FEE_RATES.serviceFee);
  const paymentFee = paymentFeeFor(
    VARIATION_CENTS + serviceFee,
    DEFAULT_FEE_RATES.paymentFee,
  );
  const refundTotal = VARIATION_CENTS + serviceFee + paymentFee;
  expect([serviceFee, paymentFee, refundTotal]).toEqual([150, 115, 3265]);

  // ---- 造数：打款 Worker（登记银行账户，验收后进 Run payout 全量扫）；
  // 放弃 Worker（不碰共享账号的 Reliability）；两张场景 Job。 ----
  const payoutWorker = await ensureUser({
    id: `worker-3642-payout-${RUN_KEY}`,
    phone: PAYOUT_WORKER_PHONE,
    role: "worker",
  });
  await repo.saveWorkerBankAccount(
    { userId: payoutWorker.id, accountName: BANK_ACCOUNT_NAME, accountNumber: "12-3456-0000364-000" },
    new Date(),
  );
  const payoutJob = await publishE2eJob(
    "requester-1",
    `E2E funds display payout job ${RUN_KEY}`,
  );
  const payoutAssignment = await grabAndCheckIn(payoutWorker.id, payoutJob.id);
  await submitEvidence(payoutWorker.id, payoutAssignment.id);
  await acceptAssignment("requester-1", payoutAssignment.id);

  const abandonWorker = await ensureUser({
    id: `worker-3642-abandon-${RUN_KEY}`,
    phone: ABANDON_WORKER_PHONE,
    role: "worker",
  });
  const variationJob = await publishE2eJob(
    "requester-1",
    `E2E funds display variation job ${RUN_KEY}`,
  );
  // grabAndCheckIn 把 Time Window 挪到 30 分钟后，放弃落在「不足 24 小时」
  // 档：Job 回 open、三条退款分录（Variation 三项原路退回，#3048）。
  const a1 = await grabAndCheckIn(abandonWorker.id, variationJob.id);
  await proposeVariation(abandonWorker.id, a1.id, {
    amount: VARIATION_CENTS,
    note: "Extra timber for the fence repair",
  });
  const approved = await approveVariationE2e("requester-1", a1.id);
  expect(approved.status).toBe("checkedIn");
  const abandoned = await abandon(abandonWorker.id, a1.id);
  expect(abandoned.status).toBe("withdrawn");

  // ---- 场景 ③ 的 Job：取消单三条退款分录，手工落网关退款与网关外
  // 事件（写法同 operator-job-ledger 的 shortfall 用例）。三条分录共用
  // 付款记录上的同一个 PaymentIntent（原路径口径）：价格 12000 退 11900
  // （差额 100）、服务费 600 / 手续费 370 全额退成功，网关外退回 100
  // 恰好抵完价格行的差额。PI 用付款记录里的真实值（回落带本单 id 的
  // 唯一值）——运营 loader 整表读网关事件，写死 PI 会串数据。 ----
  const offsetJob = await publishE2eJob(
    "requester-1",
    `E2E funds display external offset job ${RUN_KEY}`,
  );
  await cancelE2eJob("requester-1", offsetJob.id);
  const offsetEntries = (await repo.listLedgerEntries()).filter(
    (e) => e.jobId === offsetJob.id,
  );
  const byMemo = (memo: string) => {
    const entry = offsetEntries.find((e) => e.memo === memo);
    if (entry === undefined) {
      throw new Error(`夹具缺少退款分录 ${memo}：${offsetJob.id}`);
    }
    return entry;
  };
  const priceEntry = byMemo("Refund Secured Amount");
  const feeEntry = byMemo("Refund Service Fee");
  const payfeeEntry = byMemo("Refund Payment Fee");
  const paymentIntentId =
    (await repo.getJobPayment(offsetJob.id))?.paymentIntentId ??
    `pi_3642_${offsetJob.id}`;
  const at = new Date();
  const seedShortfall = async (
    entry: { id: string; amount: number },
    suffix: string,
    refunded: number,
  ): Promise<void> => {
    const reference = `re_3642_${suffix}_${offsetJob.id}`;
    await repo.recordGatewayRefund({
      ledgerEntryId: entry.id,
      jobId: offsetJob.id,
      paymentIntentId,
      amount: refunded,
      reference,
      createdAt: at,
    });
    await repo.recordGatewayRefundEvent({
      refundId: reference,
      paymentIntentId,
      amount: refunded,
      origin: "platform",
      status: "succeeded",
      at,
    });
    await repo.recordGatewayRefundShortfall({
      ledgerEntryId: entry.id,
      jobId: offsetJob.id,
      paymentIntentId,
      entryAmount: entry.amount,
      refundedAmount: refunded,
      shortfall: entry.amount - refunded,
    });
  };
  const seedSucceeded = async (
    entry: { id: string; amount: number },
    suffix: string,
  ): Promise<void> => {
    const reference = `re_3642_${suffix}_${offsetJob.id}`;
    await repo.recordGatewayRefund({
      ledgerEntryId: entry.id,
      jobId: offsetJob.id,
      paymentIntentId,
      amount: entry.amount,
      reference,
      createdAt: at,
    });
    await repo.recordGatewayRefundEvent({
      refundId: reference,
      paymentIntentId,
      amount: entry.amount,
      origin: "platform",
      status: "succeeded",
      at,
    });
  };
  await seedShortfall(priceEntry, "price", 11_900);
  await seedSucceeded(feeEntry, "fee");
  await seedSucceeded(payfeeEntry, "payfee");
  await repo.recordGatewayRefundEvent({
    refundId: `re_3642_ext_${offsetJob.id}`,
    paymentIntentId,
    amount: 100,
    origin: "external",
    status: "succeeded",
    at,
  });

  // ---- 财务（finance 权限，Run payout 与登记只有财务能提交）登录
  // （整场一次）。 ----
  await ensureUser({
    id: `operator-3642-finance-${RUN_KEY}`,
    phone: FINANCE_PHONE,
    role: "operator",
    operatorPermission: "finance",
  });
  const context = await browser.newContext({ viewport: DESKTOP });
  const page = await context.newPage();
  try {
    await login(page, FINANCE_PHONE, "/");

    // ---- 场景 ①：打款页预览 → 确认进批 → 登记转账失败 → 重开确认框。 ----
    await openOperatorPayouts(page);
    const runButton = page.getByRole("button", { name: "Run payout" });
    await expect(runButton).toBeEnabled();
    const payoutsBefore = new Set((await repo.listPayouts()).map((p) => p.id));
    await runButton.click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toBeVisible();
    // 首次预览：该 Worker 恰好一行，1 笔 NZ$120.00（POUT-006：只计收入
    // 分录；共库的残留行按本票 Worker id 定位）。
    const firstRow = dialog.getByRole("row").filter({ hasText: payoutWorker.id });
    await expect(firstRow).toHaveCount(1);
    await expect(firstRow.getByRole("cell").nth(1)).toHaveText("1");
    await expect(firstRow.getByRole("cell").nth(2)).toHaveText(
      nzd(LINE_AMOUNT_CENTS),
    );
    const payoutPost = recordPost(page, "/operator/payouts");
    await dialog.getByRole("button", { name: /^Confirm payout NZ\$/ }).click();
    expect((await payoutPost).status()).toBe(200);
    await expect(dialog).toBeHidden();
    const created = (await repo.listPayouts()).filter(
      (p) => !payoutsBefore.has(p.id),
    );
    expect(created).toHaveLength(1);
    const payout = created[0]!;

    // 批次明细：按收款户名找到该行，填原因登记「转账失败」（冲回分录
    // 由服务端在同一事务里写下）。
    await openBatchDetail(page, payout);
    const failedRow = batchRow(page, BANK_ACCOUNT_NAME);
    await expect(failedRow).toHaveCount(1);
    await failedRow
      .getByLabel("Failure reason", { exact: true })
      .fill("Account name does not match");
    const failedPost = recordPost(page, `/operator/payouts/${payout.id}`);
    await failedRow
      .getByRole("button", { name: "Transfer failed", exact: true })
      .click();
    expect((await failedPost).status()).toBe(200);
    await expect(failedRow.getByRole("cell").nth(7)).toHaveText("Failed");

    // 1440×900（票面尺寸）重开确认框：原收入 + 冲回共 2 条 PAYABLE
    // 分录，笔数仍只计收入分录 1、金额不受冲回影响（POUT-006）。
    await page.setViewportSize(SHOT_VIEWPORT);
    await openOperatorPayouts(page);
    const rerunButton = page.getByRole("button", { name: "Run payout" });
    await expect(rerunButton).toBeEnabled();
    await rerunButton.click();
    const reopenDialog = page.getByRole("dialog");
    await expect(reopenDialog).toBeVisible();
    const reopenRow = reopenDialog
      .getByRole("row")
      .filter({ hasText: payoutWorker.id });
    await expect(reopenRow).toHaveCount(1);
    await expect(reopenRow.getByRole("cell").nth(1)).toHaveText("1");
    await expect(reopenRow.getByRole("cell").nth(2)).toHaveText(
      nzd(LINE_AMOUNT_CENTS),
    );
    const dialogShot = "test-results/operator-funds-3642-confirm-dialog-1440x900.png";
    await fullPageScreenshot(page, dialogShot);
    const dialogSize = await pngSize(dialogShot);
    expect(dialogSize.width).toBe(1440);
    expect(dialogSize.height).toBeGreaterThanOrEqual(900);
    // 只看预览不真打款：取消关掉弹窗。
    await reopenDialog.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(reopenDialog).toBeHidden();

    // ---- 放弃退款由测试进程推进派发（Stripe 桩回 succeeded），流水
    // 状态格才是 Refunded（写法同 variation-abandon-refund）。场景 ③ 的
    // 分录都已有网关退款记录，不会被这次派发碰。 ----
    await advanceRefunds();

    // ---- 场景 ②：运营 Job 详情 →「Funds ledger」，放弃退 Variation 的
    // 三行类型格独立文案、合计净额口径。 ----
    await page.goto(`/operator/jobs/${variationJob.id}`);
    const ledgerLink = page.getByRole("link", { name: "Funds ledger" });
    await expect(ledgerLink).toHaveCount(1);
    await Promise.all([
      page.waitForURL(new RegExp(`/operator/jobs/${variationJob.id}/ledger$`)),
      ledgerLink.click(),
    ]);
    await expect(
      page.getByRole("heading", { name: "Funds ledger", exact: true }),
    ).toBeVisible();
    const refundRows = page
      .getByRole("table")
      .locator("tbody tr")
      .filter({ hasText: "→ Requester" });
    await expect(refundRows).toHaveCount(3);
    for (const [label, amount] of [
      ["Variation refund", nzd(VARIATION_CENTS)],
      ["Variation Service Fee refund", nzd(serviceFee)],
      ["Variation Payment Fee refund", nzd(paymentFee)],
    ] as const) {
      const row = refundRows.filter({ hasText: label });
      await expect(row).toHaveCount(1);
      await expect(row.locator("td").nth(1)).toHaveText(label);
      await expect(row).toContainText(amount);
      await expect(row).toContainText("Refunded");
    }
    // 合计是净额口径（#3660）：heading 可访问名仍是「Totals」，「Net」
    // 标注在 heading 外面；收款 = 退款 + 付工人 + 两项费用净额。
    await expect(
      page.getByRole("heading", { name: "Totals", exact: true }),
    ).toHaveCount(1);
    await expect(page.getByText("Net", { exact: true })).toHaveCount(1);
    const collected = await totalCentsOf(page, "Collected");
    const refunded = await totalCentsOf(page, "Refunded to requester");
    const serviceFeeNet = await totalCentsOf(page, "Platform Service Fee");
    const paymentFeeNet = await totalCentsOf(page, "Payment Fee");
    expect(refunded).toBe(refundTotal);
    expect(collected).toBe(
      LINE_AMOUNT_CENTS + 600 + 370 + refundTotal,
    );
    // 两项费用合计是净额口径：已退回发单方的 Variation 追加费从毛流入
    // 里扣掉（毛流入 750 / 485，净 600 / 370）。这张单没人验收，托管里
    // 的 12000 还留在 SECURED、不进「Paid to workers」，所以这里不像
    // variation-abandon-refund 那样断言四方平衡式。
    expect(serviceFeeNet).toBe(600);
    expect(paymentFeeNet).toBe(370);

    // ---- 场景 ③：差额已在网关外退回的 Job 流水，价格行状态格只标
    // 「Refunded outside the gateway」，合计里抵扣部分单列进
    // Refunded outside platform、Refund shortfall 行消失（#3716）。 ----
    await page.goto(`/operator/jobs/${offsetJob.id}`);
    const offsetLink = page.getByRole("link", { name: "Funds ledger" });
    await expect(offsetLink).toHaveCount(1);
    await Promise.all([
      page.waitForURL(new RegExp(`/operator/jobs/${offsetJob.id}/ledger$`)),
      offsetLink.click(),
    ]);
    await expect(
      page.getByRole("heading", { name: "Funds ledger", exact: true }),
    ).toBeVisible();
    const offsetRows = page
      .getByRole("table")
      .locator("tbody tr")
      .filter({ hasText: "→ Requester" });
    await expect(offsetRows).toHaveCount(3);
    await expect(offsetRows.nth(0).locator("td").nth(1)).toHaveText(
      "Refund · Job Price",
    );
    await expect(offsetRows.nth(0).locator("td").nth(4)).toHaveText(
      "Refunded outside the gateway",
    );
    await expect(offsetRows.nth(1).locator("td").nth(4)).toHaveText("Refunded");
    await expect(offsetRows.nth(2).locator("td").nth(4)).toHaveText("Refunded");
    expect(await totalCentsOf(page, "Collected")).toBe(12_970);
    expect(await totalCentsOf(page, "Refunded to requester")).toBe(
      11_900 + 600 + 370,
    );
    // 合计（#3716）：差额 100 被网关外退回全额抵扣——Refund shortfall
    // 行不再渲染、Refunded outside platform 单列 100（相加回到退款分录
    // 总额）。
    expect(
      await page.getByText("Refund shortfall", { exact: true }).count(),
    ).toBe(0);
    expect(await totalCentsOf(page, "Refunded outside platform")).toBe(100);

    // 1440×900 运营流水截图：先量横向溢出（写法同 operator-job-ledger 的
    // screenshotIfFits 的量法），再整页出图。
    await page.setViewportSize(SHOT_VIEWPORT);
    await page.goto(page.url());
    const scrollWidth = await page.evaluate(
      () => document.documentElement.scrollWidth,
    );
    expect(scrollWidth, "1440px：页面出现横向溢出").toBeLessThanOrEqual(
      SHOT_VIEWPORT.width,
    );
    const ledgerShot =
      "test-results/operator-funds-3642-external-offset-ledger-1440x900.png";
    await fullPageScreenshot(page, ledgerShot);
    const ledgerSize = await pngSize(ledgerShot);
    expect(ledgerSize.width).toBe(1440);
    expect(ledgerSize.height).toBeGreaterThanOrEqual(900);

    // ---- zh：② 三行「Variation 退款」文案与「净额」标注。 ----
    await switchLang(page, "zh-CN", `/operator/jobs/${variationJob.id}/ledger`);
    await expect(
      page.getByRole("heading", { name: "资金流水", exact: true }),
    ).toBeVisible();
    const zhRefundRows = page
      .getByRole("table")
      .locator("tbody tr")
      .filter({ hasText: "→ 发单方" });
    await expect(zhRefundRows).toHaveCount(3);
    for (const label of [
      "Variation 退款",
      "Variation 平台服务费退款",
      "Variation 支付手续费退款",
    ]) {
      const row = zhRefundRows.filter({ hasText: label });
      await expect(row).toHaveCount(1);
      await expect(row.locator("td").nth(1)).toHaveText(label);
    }
    await expect(page.getByText("净额", { exact: true })).toHaveCount(1);

    // ---- zh：③ 价格行「已在网关外退回」、合计「网关外已退」单列、
    // 「未自动退回」行不再渲染（#3716）。 ----
    await switchLang(page, "zh-CN", `/operator/jobs/${offsetJob.id}/ledger`);
    await expect(
      page.getByRole("heading", { name: "资金流水", exact: true }),
    ).toBeVisible();
    const zhOffsetRows = page
      .getByRole("table")
      .locator("tbody tr")
      .filter({ hasText: "→ 发单方" });
    await expect(zhOffsetRows).toHaveCount(3);
    await expect(zhOffsetRows.nth(0).locator("td").nth(1)).toHaveText(
      "退款 · 工单价格",
    );
    await expect(zhOffsetRows.nth(0).locator("td").nth(4)).toHaveText(
      "已在网关外退回",
    );
    await expect(page.getByText("未自动退回", { exact: true })).toHaveCount(0);
    const zhOutsideTotal = page
      .locator("main dt", { hasText: "网关外已退" })
      .locator("xpath=following-sibling::dd");
    await expect(zhOutsideTotal).toHaveText(nzd(100));
    const zhRefundedTotal = page
      .locator("main dt", { hasText: "退款合计" })
      .locator("xpath=following-sibling::dd");
    await expect(zhRefundedTotal).toHaveText(nzd(11_900 + 600 + 370));
  } finally {
    await context.close();
  }
});
