// 网关外退款登记入口的场景 e2e（#2197，#2095 拆 2/2）：照 #1995 的
// Scenario——财务 Operator 打开运营端 Job 详情页，从「登记网关外退款」
// 入口进登记页，选一条待登记的退款分录，填 Stripe 退款号和原因，确认框
// 里核对分录标签、金额与退款号后确认，看到登记成功、这条分录从待登记
// 列表消失；普通运营打开同一详情页看不到入口。只写 e2e 与桩的接线，不
// 改正式代码。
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
import { pool, repo } from "./support/db";
import { cancelE2eJob, publishE2eJob } from "./support/flow";
import { registerStubRefund, stubRequests } from "./support/external-api-stub";
import { login } from "./support/login";
import { fullPageScreenshot } from "./support/screenshot";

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
  const stubRequestsBefore = await stubRequests();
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

  // Scenario 3：待登记列表里两条分录（工单价格、平台服务费），选工单
  // 价格那条（来源标签按来源本地化显示，#2196）。
  const priceRow = await entryRow(page, "Job price");
  await entryRow(page, "Service Fee");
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
  await dialog
    .getByRole("button", { name: "Confirm registration" })
    .click();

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
  await expect(page.getByRole("row").filter({ hasText: "Job price" })).toHaveCount(
    0,
  );
  await entryRow(page, "Service Fee");
  await expect(
    page.getByText("No refund entries to register"),
  ).toHaveCount(0);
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
});
