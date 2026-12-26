// 网关外退款登记入口的场景 e2e（#2197，#2095 拆 2/2）：照 #1995 的
// Scenario——财务 Operator 打开运营端 Job 详情页，从「登记网关外退款」
// 入口进登记页，选一条待登记的退款分录，填 Stripe 退款号和原因，确认框
// 里核对分录标签、金额与退款号后确认，看到登记成功、这条分录从待登记
// 列表消失；普通运营打开同一详情页看不到入口。只写 e2e 与桩的接线，不
// 改正式代码。
//
// #2277（#2096 拆 6/6）把 #2096 Scenario 的三条分支收齐在本文件：Top-up
// 拆分路径（#2309 用例）、部分退款差额确认（#2334 用例）、refund.failed
// 满 24 小时后作废并重新派发（本票用例）；普通运营直开登记页 403 补在
// #2197 用例末尾。作废分支的时间推进是把 gateway_refunds.created_at 拨回
// 25 小时——Web 进程用真实墙钟，共享的 system_state 不能注入未来时刻。
//
// 夹具 publishE2eJob + cancelE2eJob（Grab 前取消）：账本落两条待派发的
// 退款分录（工单价格、平台服务费，#2139）——调度没推进，分录就停在待
// 登记列表里。登记的退款号先经桩的控制路由（POST /__stub/stripe-refunds，
// #2197）登记，服务进程的 getRefund 才查得到；核对通过后写
// gateway_refunds 与审计表 gateway_refund_registrations。
//
// 整场 e2e 共用一个库、没有逐用例 truncate：账号、Job、退款号都用本场
// 独有的 id / 号段；桩记录跨用例累积，只断言本用例前后的增量。退款号与
// 原因只出现在断言里，不打进别的日志。
import { expect, test, type Page } from "@playwright/test";

import type { LedgerEntry } from "../app/core/ledger";
import { advanceRefunds, pool, repo } from "./support/db";
import {
  cancelE2eJob,
  changeE2eJobPrice,
  publishE2eJob,
} from "./support/flow";
import { cardOf } from "./support/detail-rows";
import { registerStubRefund, stubRequests } from "./support/external-api-stub";
import { switchLang } from "./support/lang";
import { login } from "./support/login";
import { fullPageScreenshot } from "./support/screenshot";
import { postStripeWebhookEvent } from "./support/stripe-webhook";

// 发码 60 秒限频：两个账号都现建、各只登录一次。号段 +64210000214 起，
// 不与别的 spec 共用。
const FINANCE_OPERATOR_PHONE = "+64210000214";
const GENERAL_OPERATOR_PHONE = "+64210000215";

/** 金额在界面上的文案（Money 组件：NZ$ 加两位小数）。 */
function nzd(cents: number): string {
  return `NZ$${(cents / 100).toFixed(2)}`;
}

/** 这张 Job 在账本里 memo 对应的那条分录（先断言恰好一条）。 */
async function refundEntryOf(
  jobId: string,
  memo: string,
): Promise<LedgerEntry> {
  const entries = (await repo.listLedgerEntries()).filter(
    (entry) => entry.jobId === jobId && entry.memo === memo,
  );
  expect(entries).toHaveLength(1);
  const [entry] = entries;
  if (entry === undefined) {
    throw new Error(`账本里没有 memo 为 ${memo} 的分录`);
  }
  return entry;
}

/** 首次付款的 PaymentIntent id（publishE2eJob 即付款，#1573 同款夹具）。 */
async function paidIntentOf(jobId: string): Promise<string> {
  const payment = await repo.getJobPayment(jobId);
  if (payment === undefined || payment.paymentIntentId === undefined) {
    throw new Error(
      "publishE2eJob 之后 job_payments 里没有这张单的 PaymentIntent",
    );
  }
  return payment.paymentIntentId;
}

/** gateway_refunds 里这张 Job 的行（按分录 id 排，断言不依赖返回顺序）。 */
async function gatewayRefundsFor(jobId: string) {
  return (await repo.listGatewayRefunds())
    .filter((record) => record.jobId === jobId)
    .sort((a, b) => a.ledgerEntryId.localeCompare(b.ledgerEntryId));
}

/** 登记审计表里这张 Job 的行。 */
async function refundRegistrationsFor(jobId: string) {
  const { rows } = await pool.query<{
    ledger_entry_id: string;
    refund_id: string;
    amount: string;
    reason: string;
    operator_id: string;
  }>(
    // amount 是 int8：pg 驱动原样回字符串，这里转回数（分）再断言。
    "SELECT ledger_entry_id, refund_id, amount::text AS amount, reason, " +
      "operator_id FROM gateway_refund_registrations " +
      "WHERE job_id = $1 ORDER BY refund_id",
    [jobId],
  );
  return rows.map((row) => ({ ...row, amount: Number(row.amount) }));
}

/** 待登记分录表里来源标签等于 label 的那一行（先断言恰好一行）。 */
async function entryRow(page: Page, label: string) {
  const row = page.getByRole("row").filter({ hasText: label });
  await expect(row).toHaveCount(1);
  return row;
}

test("退款登记入口场景：财务 Operator 从详情页入口登记站外退款，普通运营看不到入口（#2197）", async ({
  page,
}) => {
  // 付款后、Grab 前取消：两条退款分录停在待派发（= 待登记）状态。
  const job = await publishE2eJob(
    "requester-1",
    "E2E refund registration scenario job",
  );
  await cancelE2eJob("requester-1", job.id);
  const paymentIntent = await paidIntentOf(job.id);
  const priceEntry = await refundEntryOf(job.id, "Refund Secured Amount");

  // 先在桩上登记这笔站外退款：金额等于工单价格分录、挂在首次付款上、
  // 已成功——登记页的核对（存在、已成功、属于首次付款、金额相等）要全过。
  const refundId = `re_e2e_reg_${Date.now().toString(36)}`;
  const reason = "Refunded manually in the Stripe dashboard";
  await registerStubRefund({
    id: refundId,
    paymentIntent,
    amount: priceEntry.amount,
    status: "succeeded",
  });

  // 基线：登记前后查库与桩记录都只比增量（整场共用库和桩）。
  const refundsBefore = await gatewayRefundsFor(job.id);
  const registrationsBefore = await refundRegistrationsFor(job.id);
  expect(refundsBefore).toEqual([]);
  expect(registrationsBefore).toEqual([]);

  // Scenario 1：财务 Operator 登录，打开这张 Job 的运营端详情页。
  await repo.createUser({
    id: "operator-2197-finance",
    phone: FINANCE_OPERATOR_PHONE,
    role: "operator",
    operatorPermission: "finance",
  });
  await login(page, FINANCE_OPERATOR_PHONE, `/operator/jobs/${job.id}`);
  const heading = page.getByRole("heading", { level: 1 });
  await expect(heading).toHaveCount(1);
  await expect(heading).toHaveText(job.title);

  // Scenario 2：详情页的财务专属入口进登记页（普通运营没有这个链接，
  // 场景末尾用另一个账号断言）。
  const entryLink = page.getByRole("link", {
    name: "Register external refunds",
  });
  await expect(entryLink).toHaveCount(1);
  await entryLink.click();
  await expect(page).toHaveURL(new RegExp(`/operator/jobs/${job.id}/refunds$`));

  // Scenario 3：待登记列表里三条分录（工单价格、平台服务费、#2967 起的
  // 支付手续费），选工单价格那条（来源标签按来源本地化显示，#2196）。
  const priceRow = await entryRow(page, "Job price");
  await entryRow(page, "Service Fee");
  await entryRow(page, "Payment Fee");
  await priceRow.getByRole("button", { name: "Register refund" }).click();

  // Scenario 4：填退款号和原因，提交（首提交只弹确认框）。
  const refundIdInput = page.getByLabel("Stripe refund id", { exact: true });
  const reasonInput = page.getByLabel("Reason", { exact: true });
  await expect(refundIdInput).toHaveCount(1);
  await refundIdInput.fill(refundId);
  await reasonInput.fill(reason);
  await page
    .locator("form")
    .getByRole("button", { name: "Register refund" })
    .click();

  // Scenario 5：确认框核对分录标签、金额、退款号与原因（#2196、
  // MASTER.md 第 7 节），点确认真正提交。
  const dialog = page.getByRole("dialog");
  await expect(
    dialog.getByRole("heading", { name: "Confirm registration" }),
  ).toBeVisible();
  await expect(dialog.getByText("Job price", { exact: true })).toHaveCount(1);
  await expect(dialog.getByText(nzd(priceEntry.amount))).toHaveCount(1);
  await expect(dialog.getByText(refundId)).toHaveCount(1);
  await expect(dialog.getByText(reason)).toHaveCount(1);
  await fullPageScreenshot(
    page,
    "test-results/refund-registration-2197-confirm-desktop-en.png",
  );
  const stubBeforeConfirm = await stubRequests();
  await dialog.getByRole("button", { name: "Confirm registration" }).click();

  // Scenario 6：登记成功——成功提示出现（role="status"，页面另有 info
  // 提示也是 status，按文案过滤），表单卡收起，工单价格那条分录从待登记
  // 列表消失（平台服务费那条还在）。
  const success = page.getByRole("status").filter({
    hasText: "Refund registered",
  });
  await expect(success).toHaveCount(1);
  await expect(success).toBeVisible();
  await expect(
    page.getByRole("heading", { name: "Register an external refund" }),
  ).toHaveCount(0);
  await expect(
    page.getByRole("row").filter({ hasText: "Job price" }),
  ).toHaveCount(0);
  await entryRow(page, "Service Fee");
  await expect(page.getByText("No refund entries to register")).toHaveCount(0);
  await fullPageScreenshot(
    page,
    "test-results/refund-registration-2197-registered-desktop-en.png",
  );

  // 登记的动作确实问过桩：服务进程按退款号发了 GET /v1/refunds/<id>
  //（STRIPE_API_BASE 接线，#2197），确认前后桩只收到这一条。
  expect(await stubRequests()).toEqual([
    ...stubBeforeConfirm,
    `/v1/refunds/${refundId}`,
  ]);

  // 查库：gateway_refunds 与登记审计各多一条，字段一一对应；原因照填的
  // 存进审计（不进日志）。
  const refundsAfter = await gatewayRefundsFor(job.id);
  expect(refundsAfter).toEqual([
    {
      ledgerEntryId: priceEntry.id,
      jobId: job.id,
      paymentIntentId: paymentIntent,
      amount: priceEntry.amount,
      reference: refundId,
      // 落库时间（#2342 起读路径带出，作废的 24 小时从这里起算）
      createdAt: expect.any(Date),
    },
  ]);
  const registrationsAfter = await refundRegistrationsFor(job.id);
  expect(registrationsAfter).toEqual([
    {
      ledger_entry_id: priceEntry.id,
      refund_id: refundId,
      amount: priceEntry.amount,
      reason,
      operator_id: "operator-2197-finance",
    },
  ]);

  // Scenario 7：普通运营打开同一个详情页——h1 在且唯一，「登记网关外
  // 退款」入口不渲染（页面照常能核对，#2094 的门禁在登记页自己身上）。
  await repo.createUser({
    id: "operator-2197-general",
    phone: GENERAL_OPERATOR_PHONE,
    role: "operator",
    operatorPermission: "general",
  });
  await login(page, GENERAL_OPERATOR_PHONE, `/operator/jobs/${job.id}`);
  const generalHeading = page.getByRole("heading", { level: 1 });
  await expect(generalHeading).toHaveCount(1);
  await expect(generalHeading).toHaveText(job.title);
  await expect(
    page.getByRole("link", { name: "Register external refunds" }),
  ).toHaveCount(0);

  // #2277：普通运营直接打开登记页——页面请求 403 错误页、.data 请求直达
  // loader 同样 403（门禁在登记页 loader 自己的 requireOperator 上）；
  // 财务那笔登记不受影响，库里仍只有一条登记。
  const refundsPath = `/operator/jobs/${job.id}/refunds`;
  const forbidden = await page.goto(refundsPath);
  expect(forbidden?.status()).toBe(403);
  await expect(
    page.getByRole("heading", { name: "You don't have access to this page" }),
  ).toBeVisible();
  const origin = new URL(page.url()).origin;
  const forbiddenData = await page.request.get(
    `${origin}${refundsPath}.data`,
  );
  expect(forbiddenData.status()).toBe(403);
  expect(await refundRegistrationsFor(job.id)).toHaveLength(1);
});

// #2309：拆分路径（退款前 Top-up 已生效）的号段 +64210000216 起。
const SPLIT_FINANCE_OPERATOR_PHONE = "+64210000216";

/** 这张 Job 的资金来源（首次付款 / 已生效的 Top-up，各恰好一个）：
 * Top-up 的 PaymentIntent id 与两边实收额都从这里取，不写死费率。 */
async function fundingSourcesOf(jobId: string) {
  const sources = (await repo.getJobFundingSources([jobId])).get(jobId) ?? [];
  const initial = sources.filter((source) => source.kind === "initial_payment");
  const topUps = sources.filter((source) => source.kind === "top_up");
  expect(initial).toHaveLength(1);
  expect(topUps).toHaveLength(1);
  return { initial: initial[0]!, topUp: topUps[0]! };
}

/** 行或确认框里 <dt>label</dt> 紧跟的 <dd>（已登记 / 剩余金额）。 */
function ddAfter(scope: ReturnType<Page["locator"]>, label: string) {
  return scope
    .locator("dt", { hasText: new RegExp(`^${label}$`) })
    .locator("xpath=following-sibling::dd[1]");
}

test("拆分路径登记场景：Top-up 后整单取消，工单价格分录按 PaymentIntent 逐笔登记，显示已登记 / 剩余，登满才消失（#2309）", async ({
  page,
}) => {
  // 付款 → 加价（Top-up 即时到账生效）→ Grab 前取消：退款分录 at 晚于
  // Top-up 生效时间，走拆分路径。
  const published = await publishE2eJob(
    "requester-1",
    "E2E split refund registration job",
  );
  await changeE2eJobPrice("requester-1", published.id, published.price + 5_000);
  await cancelE2eJob("requester-1", published.id);
  const jobId = published.id;
  const priceEntry = await refundEntryOf(jobId, "Refund Secured Amount");
  const { initial, topUp } = await fundingSourcesOf(jobId);
  // 应登口径：先登 Top-up——min(Top-up 实收, 分录剩余) = Top-up 实收；
  // 再登首次付款——分录剩下的部分。前提是 Top-up 实收小于分录金额。
  const topUpPart = topUp.amount;
  const initialPart = priceEntry.amount - topUpPart;
  expect(topUpPart).toBeLessThan(priceEntry.amount);
  expect(initialPart).toBeLessThanOrEqual(initial.amount);

  const stamp = Date.now().toString(36);
  const wrongRefundId = `re_e2e_split_wrong_${stamp}`;
  const topUpRefundId = `re_e2e_split_topup_${stamp}`;
  const initialRefundId = `re_e2e_split_initial_${stamp}`;
  const reason = "Refunded per payment in the Stripe dashboard";
  await registerStubRefund({
    id: wrongRefundId,
    paymentIntent: topUp.paymentIntentId,
    amount: topUpPart - 1,
    status: "succeeded",
  });
  await registerStubRefund({
    id: topUpRefundId,
    paymentIntent: topUp.paymentIntentId,
    amount: topUpPart,
    status: "succeeded",
  });
  await registerStubRefund({
    id: initialRefundId,
    paymentIntent: initial.paymentIntentId,
    amount: initialPart,
    status: "succeeded",
  });
  expect(await repo.listGatewayRefundParts([jobId])).toEqual([]);

  await repo.createUser({
    id: "operator-2309-finance",
    phone: SPLIT_FINANCE_OPERATOR_PHONE,
    role: "operator",
    operatorPermission: "finance",
  });
  await login(page, SPLIT_FINANCE_OPERATOR_PHONE, `/operator/jobs/${jobId}`);
  const entryLink = page.getByRole("link", {
    name: "Register external refunds",
  });
  await expect(entryLink).toHaveCount(1);
  await entryLink.click();
  await expect(page).toHaveURL(new RegExp(`/operator/jobs/${jobId}/refunds$`));

  // 工单价格那一行：已登记 0、剩余等于分录金额。
  let priceRow = await entryRow(page, "Job price");
  await expect(ddAfter(priceRow, "Registered")).toHaveText(nzd(0));
  await expect(ddAfter(priceRow, "Remaining")).toHaveText(
    nzd(priceEntry.amount),
  );

  const refundIdInput = page.getByLabel("Stripe refund id", { exact: true });
  const reasonInput = page.getByLabel("Reason", { exact: true });
  const formSubmit = page
    .locator("form")
    .getByRole("button", { name: "Register refund" });
  const dialog = page.getByRole("dialog");
  const confirm = dialog.getByRole("button", { name: "Confirm registration" });

  // 金额不对的 Top-up 退款：拆分口径的错误提示，不写 parts。
  await priceRow.getByRole("button", { name: "Register refund" }).click();
  await refundIdInput.fill(wrongRefundId);
  await reasonInput.fill(reason);
  await formSubmit.click();
  await expect(confirm).toBeVisible();
  await expect(ddAfter(dialog, "Registered")).toHaveText(nzd(0));
  await expect(ddAfter(dialog, "Remaining")).toHaveText(nzd(priceEntry.amount));
  await confirm.click();
  const mismatch = page.getByText(
    "For a split entry, each refund must equal the smaller of the amount that payment could still refund at registration time and the entry's remaining amount. Check the refund against that amount.",
    { exact: true },
  );
  await expect(mismatch).toHaveCount(1);
  await expect(mismatch).toBeVisible();
  expect(await repo.listGatewayRefundParts([jobId])).toEqual([]);

  // 改填金额等于应登额的 Top-up 退款：确认后成功提示，行仍在，剩余减少。
  await refundIdInput.fill(topUpRefundId);
  await formSubmit.click();
  await expect(confirm).toBeVisible();
  await confirm.click();
  const success = page.getByRole("status").filter({
    hasText: "Refund registered",
  });
  await expect(success).toHaveCount(1);
  await expect(
    page.getByRole("heading", { name: "Register an external refund" }),
  ).toHaveCount(0);
  priceRow = await entryRow(page, "Job price");
  await expect(ddAfter(priceRow, "Registered")).toHaveText(nzd(topUpPart));
  await expect(ddAfter(priceRow, "Remaining")).toHaveText(nzd(initialPart));
  await fullPageScreenshot(
    page,
    "test-results/refund-registration-2309-split-partial-desktop-en.png",
  );

  // 再登首次付款上剩下的那笔：这一行登满后从列表消失，平台服务费那行还在。
  await priceRow.getByRole("button", { name: "Register refund" }).click();
  await refundIdInput.fill(initialRefundId);
  await reasonInput.fill(reason);
  await formSubmit.click();
  await expect(confirm).toBeVisible();
  await expect(ddAfter(dialog, "Registered")).toHaveText(nzd(topUpPart));
  await expect(ddAfter(dialog, "Remaining")).toHaveText(nzd(initialPart));
  await confirm.click();
  await expect(success).toHaveCount(1);
  await expect(
    page.getByRole("row").filter({ hasText: "Job price" }),
  ).toHaveCount(0);
  await entryRow(page, "Service Fee");

  const parts = (await repo.listGatewayRefundParts([jobId]))
    .filter((part) => part.ledgerEntryId === priceEntry.id)
    .map((part) => ({
      paymentIntentId: part.paymentIntentId,
      amount: part.amount,
      reference: part.reference,
    }));
  expect(parts).toEqual(
    expect.arrayContaining([
      {
        paymentIntentId: topUp.paymentIntentId,
        amount: topUpPart,
        reference: topUpRefundId,
      },
      {
        paymentIntentId: initial.paymentIntentId,
        amount: initialPart,
        reference: initialRefundId,
      },
    ]),
  );
  expect(parts).toHaveLength(2);

  // #2320：没有待登记分录的 Job（付款后未取消，账本里没有退款分录），
  // 登记页空状态说明按「登记完」口径——原路径有网关记录、拆分登满都算。
  const settled = await publishE2eJob(
    "requester-1",
    "E2E refund registration empty job",
  );
  await page.goto(`/operator/jobs/${settled.id}/refunds`);
  await expect(page.getByText("No refund entries to register")).toHaveCount(1);
  await expect(
    page.getByText(
      "Every refund entry of this job has been registered in full.",
      { exact: true },
    ),
  ).toBeVisible();
  await expect(page.getByText("already has a gateway record")).toHaveCount(0);

  // zh-CN 顶部说明：普通分录那句不含「完全」，拆分口径写明「登记时该笔
  // 付款还能退的金额」；空状态说明同步。看完切回 en。
  await switchLang(page, "zh-CN", `/operator/jobs/${settled.id}/refunds`);
  const zhHint = page.getByText(
    "整单退款在账本里最多记三条分录：工单价格一条、平台服务费一条，收过支付手续费的再加支付手续费一条，请在 Stripe 后台按分录分别退款。普通分录一次退在首次付款上，退款金额不能超过分录金额；比分录少时须先确认差额才能登记，差额不会再自动退。拆分登记的分录（显示已登记 / 剩余金额，退款前工单有过补付）按付款逐笔退、逐笔登记：每笔应等于登记时该笔付款还能退的金额与分录剩余金额中较小的那个，所以先登哪一笔会影响后一笔的应登金额。",
    { exact: true },
  );
  await expect(zhHint).toHaveCount(1);
  await expect(zhHint).toBeVisible();
  await expect(zhHint).not.toContainText("完全");
  await expect(
    page.getByText("本工单的每条退款分录都已登记完。", { exact: true }),
  ).toBeVisible();
  await fullPageScreenshot(
    page,
    "test-results/refund-registration-2320-empty-desktop-zh-CN.png",
  );
  await switchLang(page, "en", `/operator/jobs/${settled.id}/refunds`);
  await expect(page.getByText("No refund entries to register")).toHaveCount(1);
});

// #2321：行按钮禁用与换选不带旧错误的号段 +64210000240 起。
const SCENARIO_FINANCE_OPERATOR_PHONE = "+64210000240";

test("行按钮只随登记表单的提交状态禁用，换选后新表单不带上一条的错误（#2321）", async ({
  page,
}) => {
  // 原路径（整单取消、无 Top-up）：金额不符走 amountMismatch，不是拆分
  // 口径的 amountMismatchSplit。
  const job = await publishE2eJob(
    "requester-1",
    "E2E refund registration 2321 job",
  );
  await cancelE2eJob("requester-1", job.id);
  const paymentIntent = await paidIntentOf(job.id);
  const priceEntry = await refundEntryOf(job.id, "Refund Secured Amount");

  // 金额比分录多 1 分、挂在首次付款上、已成功：登记页的其他核对（存在、
  // 已成功、属于首次付款）都过，只卡金额相等这一条。#2334 之后退款少于
  // 分录走差额确认步骤（不再直接报 amountMismatch），所以这里用多 1 分
  // ——大于分录没有确认步骤，错误照旧。
  const refundId = `re_e2e_2321_${Date.now().toString(36)}`;
  const reason = "Refunded manually, one cent over the entry amount";
  await registerStubRefund({
    id: refundId,
    paymentIntent,
    amount: priceEntry.amount + 1,
    status: "succeeded",
  });

  await repo.createUser({
    id: "operator-2321-finance",
    phone: SCENARIO_FINANCE_OPERATOR_PHONE,
    role: "operator",
    operatorPermission: "finance",
  });

  // 入口：财务 Operator 从 Job 详情页的「登记网关外退款」进登记页。
  await login(page, SCENARIO_FINANCE_OPERATOR_PHONE, `/operator/jobs/${job.id}`);
  const entryLink = page.getByRole("link", {
    name: "Register external refunds",
  });
  await expect(entryLink).toHaveCount(1);
  await entryLink.click();
  await expect(page).toHaveURL(new RegExp(`/operator/jobs/${job.id}/refunds$`));
  const priceRow = await entryRow(page, "Job price");
  const feeRow = await entryRow(page, "Service Fee");

  const refundIdInput = page.getByLabel("Stripe refund id", { exact: true });
  const reasonInput = page.getByLabel("Reason", { exact: true });
  // shell 里还有语言切换、登出的 form，登记表单按「带退款号输入框」
  // 从页面所有 form 里挑出来，唯一性断言也落在它身上。
  const registrationForm = page.locator("form").filter({
    has: page.getByLabel("Stripe refund id", { exact: true }),
  });
  const formSubmit = registrationForm.getByRole("button", {
    name: "Register refund",
  });
  const dialogConfirm = page
    .getByRole("dialog")
    .getByRole("button", { name: "Confirm registration" });
  const mismatch = page.getByText(
    "The refund amount must not exceed the selected entry amount.",
    { exact: true },
  );

  // 选工单价格行，提交金额不符的退款号，确认后表单里出现 amountMismatch
  // 完整文案（不是拆分口径那句）。
  await priceRow.getByRole("button", { name: "Register refund" }).click();
  await refundIdInput.fill(refundId);
  await reasonInput.fill(reason);
  await formSubmit.click();
  await expect(dialogConfirm).toBeVisible();
  // 扣住这次登记请求，锁住「提交进行中行按钮禁用」的接线（#2332 代理
  // 验收补充）：表单上报 submitting 后两行行按钮都禁用，放行后再恢复。
  let releaseSubmission!: () => void;
  const submissionHeld = new Promise<void>((resolve) => {
    releaseSubmission = resolve;
  });
  const refundsRoute = `**/operator/jobs/${job.id}/refunds*`;
  await page.route(refundsRoute, async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    await submissionHeld;
    await route.fallback();
  });
  await dialogConfirm.click();
  await expect(
    priceRow.getByRole("button", { name: "Register refund" }),
  ).toBeDisabled();
  await expect(
    feeRow.getByRole("button", { name: "Register refund" }),
  ).toBeDisabled();
  releaseSubmission();
  await expect(mismatch).toHaveCount(1);
  await page.unroute(refundsRoute);
  await expect(mismatch).toBeVisible();
  await fullPageScreenshot(
    page,
    "test-results/refund-registration-2321-mismatch-desktop-en.png",
  );

  // 提交结束（失败也算结束）后，表单提交按钮和两行的「登记退款」行
  // 按钮都恢复可点。
  await expect(formSubmit).toBeEnabled();
  await expect(
    priceRow.getByRole("button", { name: "Register refund" }),
  ).toBeEnabled();
  await expect(
    feeRow.getByRole("button", { name: "Register refund" }),
  ).toBeEnabled();

  // 换选平台服务费行：新表单恰好一个，上一条提交失败的错误不出现，
  // 退款号与原因都是空的（匿名 fetcher 随 key 换人重新挂载）。
  await expect(
    page.getByRole("heading", { name: "Register an external refund" }),
  ).toHaveCount(1);
  await feeRow.getByRole("button", { name: "Register refund" }).click();
  await expect(
    page.getByRole("heading", { name: "Register an external refund" }),
  ).toHaveCount(1);
  await expect(registrationForm).toHaveCount(1);
  await expect(mismatch).toHaveCount(0);
  await expect(refundIdInput).toHaveValue("");
  await expect(reasonInput).toHaveValue("");

  // 表单开着但没提交时行按钮保持可点：busy 只随提交状态，不随选中。
  await expect(
    priceRow.getByRole("button", { name: "Register refund" }),
  ).toBeEnabled();
  await expect(
    feeRow.getByRole("button", { name: "Register refund" }),
  ).toBeEnabled();
});

// #2334：原路径部分退款的差额确认步骤，号段 +64210000241。
const SHORTFALL_FINANCE_OPERATOR_PHONE = "+64210000241";

test("部分退款登记场景：退款少于分录时确认框切差额确认，取消不写库，确认后登记并写差额（#2334）", async ({
  page,
}) => {
  // 付款后、Grab 前取消：整单退款、无 Top-up，工单价格分录走原路径。
  const job = await publishE2eJob(
    "requester-1",
    "E2E partial refund registration job",
  );
  await cancelE2eJob("requester-1", job.id);
  const paymentIntent = await paidIntentOf(job.id);
  const priceEntry = await refundEntryOf(job.id, "Refund Secured Amount");

  // 站外只退了分录金额少 5 元：挂在首次付款上、已成功，只差金额。
  const shortfall = 500;
  const refundAmount = priceEntry.amount - shortfall;
  expect(refundAmount).toBeGreaterThan(0);
  const refundId = `re_e2e_2334_${Date.now().toString(36)}`;
  const reason = "Partially refunded in the Stripe dashboard";
  await registerStubRefund({
    id: refundId,
    paymentIntent,
    amount: refundAmount,
    status: "succeeded",
  });

  /** 三张表（gateway_refunds、登记审计、差额）都还没有这张单的行。 */
  async function expectNothingWritten() {
    const outcomes = await repo.listGatewayRefundOutcomes([job.id]);
    expect(outcomes.refunds).toEqual([]);
    expect(outcomes.shortfalls).toEqual([]);
    expect(await refundRegistrationsFor(job.id)).toEqual([]);
  }
  await expectNothingWritten();

  // Browser check 1：财务 Operator 打开详情页，从入口进登记页，看到
  // 工单价格那一行。
  await repo.createUser({
    id: "operator-2334-finance",
    phone: SHORTFALL_FINANCE_OPERATOR_PHONE,
    role: "operator",
    operatorPermission: "finance",
  });
  await login(page, SHORTFALL_FINANCE_OPERATOR_PHONE, `/operator/jobs/${job.id}`);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(job.title);
  await page.getByRole("link", { name: "Register external refunds" }).click();
  await expect(page).toHaveURL(new RegExp(`/operator/jobs/${job.id}/refunds$`));
  const priceRow = await entryRow(page, "Job price");
  await fullPageScreenshot(
    page,
    "test-results/refund-registration-2334-01-list-desktop-en.png",
  );

  // Browser check 2：选这一行，填退款号和原因提交，第一步确认后弹窗切到
  // 差额确认：退款金额、差额与「差额不会再自动退」。
  await priceRow.getByRole("button", { name: "Register refund" }).click();
  const registrationForm = page.locator("form").filter({
    has: page.getByLabel("Stripe refund id", { exact: true }),
  });
  await page.getByLabel("Stripe refund id", { exact: true }).fill(refundId);
  await page.getByLabel("Reason", { exact: true }).fill(reason);
  const dialog = page.getByRole("dialog");

  /** 提交表单并点第一步「确认登记」，等弹窗切到差额确认。 */
  async function submitUntilShortfallStep() {
    await registrationForm
      .getByRole("button", { name: "Register refund" })
      .click();
    await expect(
      dialog.getByRole("heading", { name: "Confirm registration" }),
    ).toBeVisible();
    await dialog.getByRole("button", { name: "Confirm registration" }).click();
    await expect(
      dialog.getByRole("heading", { name: "Confirm partial refund" }),
    ).toBeVisible();
  }
  await submitUntilShortfallStep();
  await expect(ddAfter(dialog, "Refund amount")).toHaveText(nzd(refundAmount));
  await expect(ddAfter(dialog, "Shortfall")).toHaveText(nzd(shortfall));
  await expect(
    dialog.getByText("The shortfall will not be refunded automatically.", {
      exact: true,
    }),
  ).toBeVisible();
  await expect(
    dialog.getByRole("button", { name: "Confirm and register" }),
  ).toBeVisible();
  await fullPageScreenshot(
    page,
    "test-results/refund-registration-2334-02-shortfall-desktop-en.png",
  );
  await expectNothingWritten();

  // Browser check 3：点取消，弹窗关闭，该行仍在列表里，不写库。
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(dialog).toHaveCount(0);
  await entryRow(page, "Job price");
  await expect(
    page.getByRole("status").filter({ hasText: "Refund registered" }),
  ).toHaveCount(0);
  await fullPageScreenshot(
    page,
    "test-results/refund-registration-2334-03-cancelled-desktop-en.png",
  );
  await expectNothingWritten();

  // Browser check 4：再提交一次并点确认，看到登记成功，该行从列表消失；
  // gateway_refunds 与差额表各一行。
  await submitUntilShortfallStep();
  await dialog.getByRole("button", { name: "Confirm and register" }).click();
  const success = page.getByRole("status").filter({
    hasText: "Refund registered",
  });
  await expect(success).toBeVisible();
  await expect(
    page.getByRole("row").filter({ hasText: "Job price" }),
  ).toHaveCount(0);
  await entryRow(page, "Service Fee");
  await fullPageScreenshot(
    page,
    "test-results/refund-registration-2334-04-registered-desktop-en.png",
  );
  const outcomes = await repo.listGatewayRefundOutcomes([job.id]);
  expect(outcomes.refunds).toEqual([
    expect.objectContaining({
      ledgerEntryId: priceEntry.id,
      amount: refundAmount,
      reference: refundId,
    }),
  ]);
  expect(outcomes.shortfalls).toEqual([
    expect.objectContaining({
      ledgerEntryId: priceEntry.id,
      entryAmount: priceEntry.amount,
      refundedAmount: refundAmount,
      shortfall,
    }),
  ]);
  expect(await refundRegistrationsFor(job.id)).toEqual([
    expect.objectContaining({
      ledger_entry_id: priceEntry.id,
      refund_id: refundId,
      amount: refundAmount,
      operator_id: "operator-2334-finance",
    }),
  ]);

  // zh-CN：平台服务费那条也少退，差额确认文案为「差额不会再自动退。」
  // （只看到第二步、取消，不登记）。
  const feeEntry = await refundEntryOf(job.id, "Refund Service Fee");
  const feeRefundId = `re_e2e_2334_fee_${Date.now().toString(36)}`;
  await registerStubRefund({
    id: feeRefundId,
    paymentIntent,
    amount: feeEntry.amount - 1,
    status: "succeeded",
  });
  await switchLang(page, "zh-CN", `/operator/jobs/${job.id}/refunds`);
  const feeRow = page.getByRole("row").filter({ hasText: "平台服务费" });
  await expect(feeRow).toHaveCount(1);
  await feeRow.getByRole("button", { name: "登记退款" }).click();
  await page.getByLabel("Stripe 退款号", { exact: true }).fill(feeRefundId);
  await page.getByLabel("原因", { exact: true }).fill(reason);
  await page.locator("form").getByRole("button", { name: "登记退款" }).click();
  await dialog.getByRole("button", { name: "确认登记" }).click();
  await expect(
    dialog.getByRole("heading", { name: "确认部分退款" }),
  ).toBeVisible();
  await expect(ddAfter(dialog, "差额")).toHaveText(nzd(1));
  await expect(
    dialog.getByText("差额不会再自动退。", { exact: true }),
  ).toBeVisible();
  await fullPageScreenshot(
    page,
    "test-results/refund-registration-2334-05-shortfall-desktop-zh.png",
  );
  await dialog.getByRole("button", { name: "取消" }).click();
  await expect(dialog).toHaveCount(0);
  await switchLang(page, "en", `/operator/jobs/${job.id}/refunds`);
});

// #2277：refund.failed 作废并重新派发分支（#2371 的入口），号段 +64210000242。
const VOID_FINANCE_OPERATOR_PHONE = "+64210000242";

// #2975 的详情页核对用 requester-1（种子账号，#2277 用例里第一次登录）。
const REQUESTER_PHONE = "+64210000001";

/** gateway_refunds 里这条分录的行（含已作废的），按写入先后排。 */
async function gatewayRefundRowsOf(ledgerEntryId: string) {
  const { rows } = await pool.query<{
    reference: string;
    amount: string;
    voided: boolean;
  }>(
    "SELECT reference, amount::text AS amount, voided_at IS NOT NULL AS voided " +
      "FROM gateway_refunds WHERE ledger_entry_id = $1 ORDER BY created_at",
    [ledgerEntryId],
  );
  return rows.map((row) => ({ ...row, amount: Number(row.amount) }));
}

/** 作废记录表里这条分录的行。 */
async function refundVoidsOf(ledgerEntryId: string) {
  const { rows } = await pool.query<{
    refund_id: string;
    amount: string;
    operator_id: string;
    reason: string;
  }>(
    "SELECT refund_id, amount::text AS amount, operator_id, reason " +
      "FROM gateway_refund_voids WHERE ledger_entry_id = $1",
    [ledgerEntryId],
  );
  return rows.map((row) => ({ ...row, amount: Number(row.amount) }));
}

test("作废并重新派发场景：已派发的退款收到 refund.failed，满 24 小时后财务在登记页作废，分录回到待登记、下一轮重新派发（#2277）", async ({
  page,
  browser,
}) => {
  // 付款后、Grab 前取消，推进一轮把两条退款分录发到桩（桩回 succeeded、
  // 自增退款号），gateway_refunds 各落一行。
  const job = await publishE2eJob("requester-1", "E2E refund void job");
  await cancelE2eJob("requester-1", job.id);
  const paymentIntent = await paidIntentOf(job.id);
  const priceEntry = await refundEntryOf(job.id, "Refund Secured Amount");
  await advanceRefunds();
  const dispatched = await gatewayRefundRowsOf(priceEntry.id);
  expect(dispatched).toEqual([
    { reference: expect.any(String), amount: priceEntry.amount, voided: false },
  ]);
  const failedRefundId = dispatched[0]!.reference;

  // 异步失败：用服务进程同一个 STRIPE_WEBHOOK_SECRET 签一条 refund.failed
  //（metadata 带分录 id，记为 platform），POST 到真实 webhook 路由。
  const webhookStatus = await postStripeWebhookEvent(page.request, {
    id: `evt_e2e_2277_${Date.now().toString(36)}`,
    type: "refund.failed",
    created: Math.floor(Date.now() / 1000),
    object: {
      id: failedRefundId,
      object: "refund",
      payment_intent: paymentIntent,
      amount: priceEntry.amount,
      status: "failed",
      metadata: { ledgerEntryId: priceEntry.id },
    },
  });
  expect(webhookStatus).toBe(200);

  // #2975：refund.failed 之后，失败的这笔工单价格退款在发单方详情页不
  // 算已退——单独开一个 requester-1 的会话（原页面留给财务的作废流程；
  // requester-1 是种子账号 +64210000001，本场第一次登录，发码 60 秒限
  // 频所以这条会话一直用到测试结束），打开详情页看退款区：「Refund
  // processing」标题恰好一个、工单价格金额在处理中卡里；已退款卡只剩
  // 确实退了的平台服务费 / 支付手续费，没有工单价格金额；没有差额记录，
  // 差额卡不出现。
  const requesterContext = await browser.newContext();
  const requesterPage = await requesterContext.newPage();
  await login(requesterPage, REQUESTER_PHONE, `/requester/jobs/${job.id}`);
  const processingTitle = requesterPage.getByRole("heading", {
    name: "Refund processing",
    exact: true,
  });
  await expect(processingTitle).toHaveCount(1);
  const processingCard = cardOf(requesterPage, "Refund processing");
  await expect(processingCard).toContainText(nzd(priceEntry.amount));
  const refundedTitle = requesterPage.getByRole("heading", {
    name: "Refunded",
    exact: true,
  });
  await expect(refundedTitle).toHaveCount(1);
  await expect(cardOf(requesterPage, "Refunded")).not.toContainText(
    nzd(priceEntry.amount),
  );
  await expect(
    requesterPage.getByText("Refund shortfall", { exact: true }),
  ).toHaveCount(0);

  // 财务 Operator 从详情页入口进登记页：「失败的退款」里有这一行，状态
  // Failed；派发不到 24 小时，按钮禁用并说明何时可作废。
  await repo.createUser({
    id: "operator-2277-finance",
    phone: VOID_FINANCE_OPERATOR_PHONE,
    role: "operator",
    operatorPermission: "finance",
  });
  await login(page, VOID_FINANCE_OPERATOR_PHONE, `/operator/jobs/${job.id}`);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(job.title);
  await page.getByRole("link", { name: "Register external refunds" }).click();
  await expect(page).toHaveURL(new RegExp(`/operator/jobs/${job.id}/refunds$`));
  const failedTitle = page.getByRole("heading", {
    name: "Failed refunds",
    exact: true,
  });
  await expect(failedTitle).toHaveCount(1);
  const failedCard = cardOf(page, "Failed refunds");
  const failedRow = failedCard.getByRole("row").filter({
    hasText: failedRefundId,
  });
  await expect(failedRow).toHaveCount(1);
  await expect(failedRow).toContainText("Failed");
  await expect(failedRow).toContainText(nzd(priceEntry.amount));
  const voidButton = failedRow.getByRole("button", {
    name: "Void and re-dispatch",
  });
  await expect(voidButton).toBeDisabled();
  await expect(
    failedRow.getByText(
      /^The refund was issued less than 24 hours ago\. It can be voided after .+\.$/,
    ),
  ).toBeVisible();
  // 两条分录都已派发、有网关记录：待登记列表为空（工单价格行还没回来）。
  await expect(
    page.getByText("No refund entries to register", { exact: true }),
  ).toBeVisible();
  await fullPageScreenshot(
    page,
    "test-results/refund-registration-2277-01-failed-too-early-desktop-en.png",
  );
  expect(await refundVoidsOf(priceEntry.id)).toEqual([]);

  // 时间推进：Web 进程用真实墙钟，把这笔退款的 created_at 拨回 25 小时
  //（等价于派发后过了 25 小时），刷新后按钮可用、不再有说明。
  await pool.query(
    "UPDATE gateway_refunds SET created_at = created_at - interval '25 hours' " +
      "WHERE reference = $1 AND voided_at IS NULL",
    [failedRefundId],
  );
  await page.reload();
  await expect(failedRow).toHaveCount(1);
  await expect(voidButton).toBeEnabled();
  await expect(
    failedRow.getByText(/less than 24 hours ago/),
  ).toHaveCount(0);

  // 点「作废并重新派发」，确认框里填原因并确认：看到已作废提示，这一行
  // 从失败列表消失，工单价格分录回到待登记列表。
  const reason = "Refund failed at the bank; re-dispatching";
  await voidButton.click();
  const dialog = page.getByRole("dialog");
  await expect(
    dialog.getByRole("heading", { name: "Confirm void" }),
  ).toBeVisible();
  await dialog.getByLabel("Reason", { exact: true }).fill(reason);
  await dialog.getByRole("button", { name: "Confirm void" }).click();
  await expect(
    failedCard.getByRole("status").filter({
      hasText: "Voided. The next dispatch round will refund it again.",
    }),
  ).toBeVisible();
  await expect(dialog).toHaveCount(0);
  await expect(failedRow).toHaveCount(0);
  await expect(
    failedCard.getByText("No failed refunds", { exact: true }),
  ).toBeVisible();
  await entryRow(page, "Job price");
  await fullPageScreenshot(
    page,
    "test-results/refund-registration-2277-02-voided-desktop-en.png",
  );
  expect(await gatewayRefundRowsOf(priceEntry.id)).toEqual([
    { reference: failedRefundId, amount: priceEntry.amount, voided: true },
  ]);
  expect(await refundVoidsOf(priceEntry.id)).toEqual([
    {
      refund_id: failedRefundId,
      amount: priceEntry.amount,
      operator_id: "operator-2277-finance",
      reason,
    },
  ]);

  // 下一轮派发重新退这条分录：新退款号落一行未作废记录，刷新后工单价格
  // 行又离开待登记列表。
  await advanceRefunds();
  const redispatched = await gatewayRefundRowsOf(priceEntry.id);
  expect(redispatched).toEqual([
    { reference: failedRefundId, amount: priceEntry.amount, voided: true },
    { reference: expect.any(String), amount: priceEntry.amount, voided: false },
  ]);
  expect(redispatched[1]!.reference).not.toBe(failedRefundId);
  await page.reload();
  await expect(failedTitle).toHaveCount(1);
  await expect(
    failedCard.getByText("No failed refunds", { exact: true }),
  ).toBeVisible();
  await expect(
    page.getByText("No refund entries to register", { exact: true }),
  ).toBeVisible();

  // #2975（接上）：重新派发成功后，工单价格行回到「已退款」卡，处理中
  // 标题消失。
  await requesterPage.reload();
  await expect(refundedTitle).toHaveCount(1);
  await expect(cardOf(requesterPage, "Refunded")).toContainText(
    nzd(priceEntry.amount),
  );
  await expect(processingTitle).toHaveCount(0);
  await requesterContext.close();
});
