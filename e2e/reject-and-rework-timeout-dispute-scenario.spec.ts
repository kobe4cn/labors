// Dispute 后续 5/5（#2399，#433 拆；照父票 #433 的 Scenario 从入口走到
// 结果的场景 e2e）。两个场景：
//
// 场景 1（财务驳回）：general Operator（operator-2 的权限档位）从 Operator
// 导航进 Dispute 列表、点 Job 标题进证据页，界面上提交「Pay worker in
// full」，状态变「Pending finance confirmation」；finance Operator
//（operator-1 的权限档位）从列表打开同一页填原因（#3814）点「Reject
// ruling」，页面回到「Not ruled」、资金类裁决表单重新出现，Worker /
// Requester / 托管三个账户的余额与整本账都和驳回前一致（驳回不动钱）；
// general 刷新后重新
// 提交「Split by percentage」30%，finance 刷新后确认结案，页面显示
// 「Resolved」。驳回与确认都带上页面加载时读到的 submittedAt（#2407），
// 所以 finance 每次动手前都重新加载页面。
//
// 场景 2（返工超时终裁）：一条 Rework 已下达满 48 小时、Worker 没有重交
// 证据的单子，测试进程推进一次（advanceRefunds 的 autoDisputeDue）把它
// 退回 disputed——退回不写 escalate 留痕，所以证据页显示返工超时提示、
// 不显示「Rework 后交终裁」提示（#2398 区分的两条），资金类裁决表单照常
// 出现；这条单子还在 Dispute 列表里，来源列是「Escalated after
// rework」（disputed + reworkOrderedAt，不是 Other）。general 界面提交
// 「Refund requester in full」，finance 从列表打开同一页确认，显示
// 「Resolved」。
//
// 造数走 flow.ts 夹具（写法同 resolved-dispute-badge-scenario）：发布 →
// Grab + 签到 → 交证据 → 打回 → Worker 带照片发起 Dispute。裁决在界面上
// 提交（不走 submitMoneyVerdict 命令，#2399 验收标准的入口要求）。
//
// 文件名按字母序排在 main-flow、payout-walkthrough 之后（workers: 1）：
// 拆分结案会给没绑银行账户的 Worker 记 PAYABLE，排在前面会改坏 main-flow
// #374 写死的「Payables waiting on a bank account」行数。两张单都在用例
// 里确认结案，不给后面的 spec（requester-split-verdict-scenario、
// resolved-dispute-badge-scenario 等）留未结案的 Dispute 行。
//
// 账号全走 2399 号段（+64212399xxx，目前没人用），不登录种子 operator-1
// / operator-2：发码按号码限频 60 秒，main-flow 等文件已经登录过它们。
// serial：两个场景共用同一个库与登录态，general / finance 各只登录一次
// （beforeAll 建页并登录），下 Rework 的 Operator 只走命令层、不占发码。
import { expect, test, type Page } from "@playwright/test";

import { REWORK_WINDOW_MS } from "../app/core/acceptance";
import { balances, type LedgerEntry } from "../app/core/ledger";
import {
  advanceRefunds,
  backdateReworkOrder,
  repo,
} from "./support/db";
import {
  grabAndCheckIn,
  orderRework,
  publishE2eJob,
  raiseE2eDisputeWithPhoto,
  rejectOnce,
  submitEvidence,
} from "./support/flow";
import { login } from "./support/login";
import { clickNav, forbidDirectNavigation } from "./support/navigation";
import { rejectRulingWithReason } from "./support/reject-ruling";

const ACCOUNTS = {
  requester: { id: "requester-2399", phone: "+64212399001", role: "requester" },
  worker: { id: "worker-2399", phone: "+64212399002", role: "worker" },
  // operator-2 的权限档位（general）：界面上提交裁决。
  operator: {
    id: "operator-2399",
    phone: "+64212399003",
    role: "operator",
    operatorPermission: "general",
    displayName: "Ops General 2399",
  },
  // operator-1 的权限档位（finance）：驳回与确认（四眼原则：驳回人 /
  // 确认人不能是提交人）。
  financeOperator: {
    id: "operator-2399-finance",
    phone: "+64212399004",
    role: "operator",
    operatorPermission: "finance",
    displayName: "Ops Finance 2399",
  },
  // 下 Rework 的 Operator：只走命令层（flow.orderRework），不登录页面。
  reworkOperator: {
    id: "operator-2399-rework",
    phone: "+64212399005",
    role: "operator",
    operatorPermission: "general",
  },
} as const;

// 两个 Job 的标题全局唯一、不含「Resolved」「dispute」等状态词（写法同
// resolved-dispute-badge-scenario）：列表按标题定位行，不会混到另一张。
const REJECT_JOB_TITLE = "E2E finance reject scenario job";
const REWORK_TIMEOUT_JOB_TITLE = "E2E rework timeout ruling job";
// 财务驳回裁决时填的原因（#3814：页面驳回必填原因）。
const REJECT_REASON = "e2e-2399 ruling needs more evidence";

// 驳回前后要比对的三条账户余额（#2399 验收标准 1：Worker 和 Requester 的
// 账面金额不变；托管账户一并比，写法同 dispute-reject-verdict 的账本断言）。
function accountBalances(
  entries: readonly LedgerEntry[],
  workerId: string,
  requesterId: string,
  jobId: string,
): { payable: number; requester: number; secured: number } {
  const map = balances(entries);
  return {
    payable: map.get(`PAYABLE:${workerId}`) ?? 0,
    requester: map.get(`REQUESTER:${requesterId}`) ?? 0,
    secured: map.get(`SECURED:${jobId}`) ?? 0,
  };
}

// 裁决卡：标题是 h2，卡片是它的父元素（写法同 dispute-reject-verdict）。
const rulingCardOf = (page: Page) =>
  page.getByRole("heading", { name: "Ruling status" }).locator("..");

// Operator：导航「Dispute」→ 列表点 Job 标题进证据页（写法同
// resolved-dispute-badge-scenario 的 openOperatorDispute）。
async function openOperatorDispute(
  page: Page,
  jobTitle: string,
  assignmentId: string,
): Promise<void> {
  await clickNav(page, /^Operator main navigation$/, /^Dispute$/);
  await expect(page).toHaveURL(/\/operator\/disputes$/);
  const evidenceLink = page.getByRole("link", { name: jobTitle, exact: true });
  await expect(evidenceLink).toHaveCount(1);
  await expect(evidenceLink).toHaveAttribute(
    "href",
    `/operator/disputes/${assignmentId}`,
  );
  await evidenceLink.click();
  await expect(page).toHaveURL(
    new RegExp(`/operator/disputes/${assignmentId}$`),
  );
  await expect(
    page.getByRole("heading", { level: 1, name: jobTitle }),
  ).toBeVisible();
}

test.describe.serial("Dispute 财务驳回与返工超时终裁场景", () => {
  let operatorPage: Page | undefined;
  let financePage: Page | undefined;

  test.beforeAll(async ({ browser }) => {
    for (const account of Object.values(ACCOUNTS)) {
      await repo.createUser(account);
    }
    // 手建 context 要自己给 baseURL（config 的 use 只作用于默认 context）。
    operatorPage = await (
      await browser.newContext({ baseURL: process.env.E2E_BASE_URL })
    ).newPage();
    financePage = await (
      await browser.newContext({ baseURL: process.env.E2E_BASE_URL })
    ).newPage();
    await login(operatorPage, ACCOUNTS.operator.phone, "/");
    forbidDirectNavigation(operatorPage);
    await login(financePage, ACCOUNTS.financeOperator.phone, "/");
    forbidDirectNavigation(financePage);
  });

  test.afterAll(async () => {
    await operatorPage?.context().close();
    await financePage?.context().close();
  });

  // 验收标准 1：general 界面提交全额付 Worker → finance 驳回，回到未
  // 裁决、资金类表单重新出现、账本不动 → general 重新提交按比例拆分 →
  // finance 确认后显示已结案。
  test("场景 1：general 界面提交全额付 Worker，finance 驳回后账本不动，重新拆分、确认结案（#2399）", async () => {
    const page = operatorPage!;
    const finance = financePage!;

    const job = await publishE2eJob(ACCOUNTS.requester.id, REJECT_JOB_TITLE);
    const assignment = await grabAndCheckIn(ACCOUNTS.worker.id, job.id);
    await submitEvidence(ACCOUNTS.worker.id, assignment.id);
    await rejectOnce(ACCOUNTS.requester.id, assignment.id);
    await raiseE2eDisputeWithPhoto(ACCOUNTS.worker.id, assignment.id);

    // general：从导航进 Dispute 列表、点 Job 标题进证据页，未裁决、
    // 资金类裁决表单在。
    await openOperatorDispute(page, REJECT_JOB_TITLE, assignment.id);
    const rulingCard = rulingCardOf(page);
    await expect(rulingCard).toHaveCount(1);
    await expect(
      rulingCard.getByText("Not ruled", { exact: true }),
    ).toBeVisible();

    // 界面提交「全额付 Worker」（不走 submitMoneyVerdict 命令）：待财务
    // 确认，裁决内容行显示「Pay worker in full」。
    await rulingCard
      .getByRole("radio", { name: "Pay worker in full" })
      .check();
    await rulingCard.getByRole("button", { name: "Submit ruling" }).click();
    await expect(
      rulingCard.getByText("Pending finance confirmation"),
    ).toBeVisible();
    await expect(
      rulingCard.locator("dd").filter({ hasText: "Pay worker in full" }),
    ).toHaveCount(1);

    // 驳回前记下整本账与三条账户余额（提交裁决不动账本，快照在这里取）。
    const ledgerBeforeReject = await repo.listLedgerEntries();
    const balancesBeforeReject = accountBalances(
      ledgerBeforeReject,
      ACCOUNTS.worker.id,
      ACCOUNTS.requester.id,
      job.id,
    );

    // finance：从导航进列表打开同一页（最近一次提交之后加载的页面，带的
    // submittedAt 才对），点「驳回」。
    await openOperatorDispute(finance, REJECT_JOB_TITLE, assignment.id);
    const financeCard = rulingCardOf(finance);
    await expect(
      financeCard.getByText("Pending finance confirmation"),
    ).toBeVisible();
    await expect(
      financeCard.getByRole("button", { name: "Reject ruling" }),
    ).toHaveCount(1);
    await rejectRulingWithReason(finance, financeCard, REJECT_REASON);

    // 页面回到未裁决：状态名、确认与驳回入口消失、资金类裁决表单重新
    // 出现（三个资金类 radio）。
    await expect(
      financeCard.getByText("Not ruled", { exact: true }),
    ).toBeVisible();
    await expect(
      financeCard.getByRole("button", { name: "Confirm ruling" }),
    ).toHaveCount(0);
    await expect(
      financeCard.getByRole("button", { name: "Reject ruling" }),
    ).toHaveCount(0);
    for (const option of [
      "Pay worker in full",
      "Refund requester in full",
      "Split by percentage",
    ]) {
      await expect(
        financeCard.getByRole("radio", { name: option }),
      ).toBeVisible();
    }

    // 驳回不动钱：整本账与 Worker / Requester / 托管三条余额都和驳回前
    // 一致（验收标准 1 的账面金额不变）。
    const ledgerAfterReject = await repo.listLedgerEntries();
    expect(ledgerAfterReject).toEqual(ledgerBeforeReject);
    expect(
      accountBalances(
        ledgerAfterReject,
        ACCOUNTS.worker.id,
        ACCOUNTS.requester.id,
        job.id,
      ),
    ).toEqual(balancesBeforeReject);

    // general 刷新后重新提交「Split by percentage」30%：驳回后旧页面还是
    // 待确认状态，reload 才拿得到新表单与页面所见的提交时刻。输入 30 后
    // 预览三行出现（基数 NZ$120.00，Worker 30% → NZ$36.00、退 Requester
    // NZ$84.00）。
    await page.reload();
    await expect(
      rulingCard.getByText("Not ruled", { exact: true }),
    ).toBeVisible();
    await rulingCard
      .getByRole("radio", { name: "Split by percentage" })
      .check();
    await rulingCard.getByLabel("Worker share (%)").fill("30");
    await expect(rulingCard.getByText("Worker receives")).toBeVisible();
    await expect(
      rulingCard.locator("dd").filter({ hasText: "NZ$36.00" }),
    ).toHaveCount(1);
    await rulingCard.getByRole("button", { name: "Submit ruling" }).click();
    await expect(
      rulingCard.getByText("Pending finance confirmation"),
    ).toBeVisible();
    await expect(
      rulingCard
        .locator("dd")
        .filter({ hasText: "Split by percentage · Worker share 30%" }),
    ).toHaveCount(1);

    // finance 刷新（页面必须是重新提交之后加载的，确认带上新提交的时刻，
    // 否则 409）→ 点「确认」→ 弹窗里核对 Job 与裁决内容 → 确认结案。
    await finance.reload();
    await expect(
      financeCard.getByText("Pending finance confirmation"),
    ).toBeVisible();
    await financeCard.getByRole("button", { name: "Confirm ruling" }).click();
    const dialog = finance.getByRole("dialog");
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText(REJECT_JOB_TITLE);
    await expect(dialog).toContainText("Split by percentage · Worker share 30%");
    await dialog.getByRole("button", { name: "Confirm and resolve" }).click();

    // 已结案：状态名、确认留痕（finance Operator，不是提交人），确认与
    // 驳回入口不再出现。
    await expect(
      financeCard.getByText("Resolved", { exact: true }),
    ).toBeVisible();
    const confirmedByRow = financeCard
      .locator("dt", { hasText: /^Confirmed by$/ })
      .locator("..");
    await expect(confirmedByRow).toHaveCount(1);
    await expect(confirmedByRow.locator("dd")).toHaveText("Ops Finance 2399");
    await expect(
      financeCard.getByRole("button", { name: "Confirm ruling" }),
    ).toHaveCount(0);
    await expect(
      financeCard.getByRole("button", { name: "Reject ruling" }),
    ).toHaveCount(0);
  });

  // 验收标准 2：Rework 已下达满 48 小时、Worker 未重交证据，推进一次自动
  // 退回 disputed；单子仍在 Dispute 列表（来源「Escalated after rework」），
  // 证据页显示返工超时提示与资金类裁决表单；general 界面提交全退
  // Requester，finance 确认后显示已结案。
  test("场景 2：返工超时退回后从列表进证据页终裁，general 全退 Requester、finance 确认结案（#2399）", async () => {
    const page = operatorPage!;
    const finance = financePage!;

    const job = await publishE2eJob(
      ACCOUNTS.requester.id,
      REWORK_TIMEOUT_JOB_TITLE,
    );
    const assignment = await grabAndCheckIn(ACCOUNTS.worker.id, job.id);
    await submitEvidence(ACCOUNTS.worker.id, assignment.id);
    await rejectOnce(ACCOUNTS.requester.id, assignment.id);
    await raiseE2eDisputeWithPhoto(ACCOUNTS.worker.id, assignment.id);
    // Operator 下 Rework（命令层），把下达时刻挪到 48 小时窗口外加余量，
    // 推进一次：autoDisputeDue 把它退回 disputed（退回不写 escalate 留痕，
    // #2396 的规则；写法同 main-flow 的 #2398 用例）。
    await orderRework(ACCOUNTS.reworkOperator.id, assignment.id);
    await backdateReworkOrder(assignment.id, REWORK_WINDOW_MS + 60_000);
    await advanceRefunds();
    const returned = await repo.getAssignment(assignment.id);
    expect(returned?.status).toBe("disputed");

    // general：从导航进 Dispute 列表——退回的单子还在列表里，来源列是
    // 「Escalated after rework」而不是「Other」；场景 1 已结案的单子不在
    // 列表里（按标题否定断言，定位用的标题全局唯一）。
    await clickNav(page, /^Operator main navigation$/, /^Dispute$/);
    await expect(page).toHaveURL(/\/operator\/disputes$/);
    const timeoutRow = page
      .locator("table tbody tr")
      .filter({ hasText: REWORK_TIMEOUT_JOB_TITLE });
    await expect(timeoutRow).toHaveCount(1);
    await expect(
      timeoutRow.getByRole("cell", {
        name: "Escalated after rework",
        exact: true,
      }),
    ).toBeVisible();
    await expect(
      page.getByRole("link", { name: REJECT_JOB_TITLE, exact: true }),
    ).toHaveCount(0);

    // 点行里的 Job 标题进证据页（入口是列表，不直接输地址）。
    const evidenceLink = page.getByRole("link", {
      name: REWORK_TIMEOUT_JOB_TITLE,
      exact: true,
    });
    await expect(evidenceLink).toHaveAttribute(
      "href",
      `/operator/disputes/${assignment.id}`,
    );
    await evidenceLink.click();
    await expect(page).toHaveURL(
      new RegExp(`/operator/disputes/${assignment.id}$`),
    );
    await expect(
      page.getByRole("heading", { level: 1, name: REWORK_TIMEOUT_JOB_TITLE }),
    ).toBeVisible();

    // 返工超时提示恰好一条，交终裁提示（escalate 留痕）与 Escalated 两行
    // 都不出现——先断言本条提示在，否定断言才有定位（#1101）。
    const rulingCard = rulingCardOf(page);
    await expect(rulingCard).toHaveCount(1);
    await expect(
      rulingCard.getByText(
        "The Rework deadline passed without resubmission; this dispute is back with an Operator for a final ruling.",
      ),
    ).toHaveCount(1);
    await expect(
      rulingCard.getByText("A Rework was ordered for this dispute"),
    ).toHaveCount(0);
    await expect(
      rulingCard.getByText("Escalated by", { exact: true }),
    ).toHaveCount(0);

    // 资金类裁决表单照常出现；Rework 选项不再出现（每个 Dispute 只下一次）。
    await expect(
      rulingCard.getByRole("radio", { name: "Pay worker in full" }),
    ).toBeVisible();
    await expect(
      rulingCard.getByRole("radio", { name: "Order Rework" }),
    ).toHaveCount(0);

    // general 界面提交「全退 Requester」→ 待财务确认。
    await rulingCard
      .getByRole("radio", { name: "Refund requester in full" })
      .check();
    await rulingCard.getByRole("button", { name: "Submit ruling" }).click();
    await expect(
      rulingCard.getByText("Pending finance confirmation"),
    ).toBeVisible();
    await expect(
      rulingCard.locator("dd").filter({ hasText: "Refund requester in full" }),
    ).toHaveCount(1);

    // finance 从列表打开同一页（最近一次提交之后加载的页面）→ 确认结案。
    await openOperatorDispute(
      finance,
      REWORK_TIMEOUT_JOB_TITLE,
      assignment.id,
    );
    const financeCard = rulingCardOf(finance);
    await expect(
      financeCard.getByText("Pending finance confirmation"),
    ).toBeVisible();
    await expect(
      financeCard.getByRole("button", { name: "Confirm ruling" }),
    ).toHaveCount(1);
    await financeCard.getByRole("button", { name: "Confirm ruling" }).click();
    const dialog = finance.getByRole("dialog");
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText(REWORK_TIMEOUT_JOB_TITLE);
    await expect(dialog).toContainText("Refund requester in full");
    await dialog.getByRole("button", { name: "Confirm and resolve" }).click();

    // 已结案：确认与驳回入口不再出现（不给后面的 spec 留未结案的行）。
    await expect(
      financeCard.getByText("Resolved", { exact: true }),
    ).toBeVisible();
    await expect(
      financeCard.getByRole("button", { name: "Confirm ruling" }),
    ).toHaveCount(0);
    await expect(
      financeCard.getByRole("button", { name: "Reject ruling" }),
    ).toHaveCount(0);
  });
});
