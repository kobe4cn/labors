// Guarantee 线下转账登记走通检查（#3060，6/6）：照议题 Scenario 把「赔付
// 原路退款失败 → 财务登记线下转账 → 发单方看到 → 资金流水已退」从各角色
// 导航入口走一遍。造数（发布、抢单、验收、质保被拒、升级 Dispute）走真实
// 命令层；裁决走界面（四眼原则：GENERAL 提交、FINANCE 确认，写法同
// warranty-guarantee-refund-walkthrough #3040）；退款派发由测试进程推进
//（advanceRefunds：桩回 succeeded、不接 inbox——jobRefunded 通知不落库，
// 发单方通知列表最后恰好只有线下转账那一条），再用与服务进程同一个
// STRIPE_WEBHOOK_SECRET 签一条 refund.failed 让这笔退款异步失败（写法同
// refund-registration-scenario #2277）；线下转账登记走登记页 UI（#3057
// 落地的表单，入口在 Job 详情页头）。
//
// 除登录外全程只用导航和页面点击：每个登录后的 page 装
// forbidDirectNavigation，写成 goto 会当场红。末尾两机型截图阶段照 #3040
// 开新 context 直接 goto（渲染检查点、不算流程步），断言金额行不出视口。
//
// 共享库不写死全库合计：流水页只看本 Job 的（Totals 按单统计），登记前
// 后的退款合计按本单断言；对账页 Guarantee 两列按裁决确认前的基线读
// 差值（#3335 之二）。文件名以 warranty-guarantee-o 开头、按字母序
// 排在 warranty-guarantee-refund-walkthrough（#3040）之前（workers: 1）：
// 本票给专用 Worker 留下未入批的应付与未结 Recovery，但没绑银行账户的
// Worker 不进 #3040 的打款批次行，它的对账差值又按当前库现算，互不影响。
import {
  expect,
  test,
  type Locator,
  type Page,
  type TestInfo,
} from "@playwright/test";

import type { Job } from "../app/core/ports";
import { advanceRefunds, repo } from "./support/db";
import { cardOf, cell, rowsOf } from "./support/detail-rows";
import {
  acceptAssignment,
  grabAndCheckIn,
  publishE2eJob,
  raiseE2eWarrantyDisputeWithPhoto,
  raiseWarrantyClaim,
  refuseWarrantyClaim,
  submitEvidence,
} from "./support/flow";
import { pngSize } from "./support/job-map";
import { login } from "./support/login";
import { clickNav, forbidDirectNavigation } from "./support/navigation";
import {
  guaranteeColumnCents,
  guaranteeReconCard,
} from "./support/reconciliation";
import { postStripeWebhookEvent } from "./support/stripe-webhook";

const DESKTOP = { width: 1280, height: 800 } as const;

// 本票账号：手机号用 460–463 段（e2e、scripts、app 都没人用），不占用
// 共用种子账号。Worker 不登录（造数走命令层），也不绑银行账户——本票
// 不跑打款批次；FINANCE 不设 displayName，Recorded by 不按名字断言。
const REQUESTER = {
  id: "requester-3060",
  phone: "+64210000460",
  role: "requester",
} as const;
const WORKER = { id: "worker-3060", phone: "+64210000461", role: "worker" } as const;
const GENERAL = {
  id: "operator-3060-general",
  phone: "+64210000462",
  role: "operator",
  operatorPermission: "general",
} as const;
const FINANCE = {
  id: "operator-3060-finance",
  phone: "+64210000463",
  role: "operator",
  operatorPermission: "finance",
} as const;

// 标题整套 e2e 唯一：Dispute 列表、运营 Jobs 列表、发单方列表都按标题
// 定位，通知文案里也带标题。
const JOB_TITLE = "E2E guarantee offline transfer walkthrough job";
const CLAIM_DESCRIPTION = "The resealed shower door still leaks";
const DISPUTE_STATEMENT = "Worker refused to reseal the shower door.";
const REFUND_INPUT = "100.00";
// 裁决金额（分）：对账页两列（#3335 之二）按差值断言用。
const REFUND_CENTS = 10_000;

// 发单方 Warranty 卡的两种金额标题与两种退款状态行（en，
// requester.jobDetail.warranty.guaranteeRefund.*：登记前 failed 按 #2975
// 方案 A 也算处理中，标题用 amountProcessing、不写 Refunded（#3700）；
// 登记后是线下转账已退，标题回到 Refunded …）。
const REFUNDED_AMOUNT_TEXT = "Refunded NZ$100.00 under the Guarantee";
const PROCESSING_AMOUNT_TEXT = "Guarantee refund of NZ$100.00 processing";
const PROCESSING_STATUS_TEXT = "Refund processing";
const OFFLINE_STATUS_TEXT = "Refunded by bank transfer";

// jobRefundedOffline 站内通知的完整文案（en，notifications.event.jobRefundedOffline）。
const OFFLINE_NOTICE = `The Guarantee payout for job "${JOB_TITLE}" has been refunded to you by offline bank transfer.`;

// 登记表单（en，operator.refundRegistration.offlineTransfer.*）：转账日期
// 不能晚于奥克兰今天，否则登记被拒，填奥克兰今天。
const BANK_REFERENCE = "GT-0001";
const TRANSFER_NOTE = "Paid by bank transfer";
const aucklandToday = (): string =>
  new Intl.DateTimeFormat("en-CA", { timeZone: "Pacific/Auckland" }).format(
    new Date(),
  );

// #3060 验收的两台机型（写法同 #3040 / refund-registration-mobile）。
type Viewport = { width: number; height: number };
const DEVICES = [
  { key: "iphone15", viewport: { width: 393, height: 852 }, dpr: 3 },
  { key: "pixel8", viewport: { width: 412, height: 915 }, dpr: 2.625 },
] as const;

/** 手机视口截图（写法同 #3040 的 takeShot）：按机型命名存进 test-results
 *  并挂成附件，先滚到顶、确认 focus 与 alsoVisible 都在视口里再截，断言
 *  尺寸就是机型视口的物理像素。 */
async function takeShot(
  testInfo: TestInfo,
  name: string,
  page: Page,
  viewport: Viewport,
  dpr: number,
  focus: Locator,
  alsoVisible: Locator[] = [],
): Promise<void> {
  const file = testInfo.outputPath(name);
  // 页面滚动在内层容器里（window.scrollY 恒为 0），用 scrollIntoView 让
  // 浏览器滚动最近的可滚动祖先（写法同 refund-notification）。
  if (alsoVisible.length > 0) {
    await alsoVisible[0]!.evaluate((el) =>
      el.scrollIntoView({ block: "start", inline: "nearest" }),
    );
  }
  await focus.scrollIntoViewIfNeeded();
  for (const locator of [focus, ...alsoVisible]) {
    await expect(locator).toBeInViewport();
  }
  await page.screenshot({ path: file });
  const size = await pngSize(file);
  expect(size.width, name).toBe(Math.round(viewport.width * dpr));
  expect(size.height, name).toBe(Math.round(viewport.height * dpr));
  await testInfo.attach(name.replace(/\.png$/, ""), {
    path: file,
    contentType: "image/png",
  });
}

/** 金额行不出视口宽度（#3060 验收标准 2）：左缘不越界、右缘不超视口。 */
async function expectWithinViewportWidth(
  locator: Locator,
  viewport: Viewport,
  name: string,
): Promise<void> {
  const box = await locator.boundingBox();
  expect(box, name).not.toBeNull();
  expect(box!.x, name).toBeGreaterThanOrEqual(0);
  expect(box!.x + box!.width, name).toBeLessThanOrEqual(viewport.width);
}

/** 侧栏折叠时先展开（写法同 #3040）。 */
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

/** Operator：侧栏「Dispute」→ 列表里按 Job 标题定位 Warranty 行 → 点进
 *  证据页（写法同 #3040 的 openFromDisputeList）。 */
async function openFromDisputeList(
  page: Page,
  title: string,
  evidenceUrl: string,
): Promise<void> {
  await expandSidebar(page);
  await clickNav(page, /^Operator main navigation$/, /^Dispute$/);
  await expect(page).toHaveURL(/\/operator\/disputes$/);
  const row = page.getByRole("row").filter({ hasText: title });
  await expect(row).toHaveCount(1);
  await expect(row.getByText("Warranty", { exact: true })).toBeVisible();
  await row.getByRole("link", { name: title, exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`${evidenceUrl}$`));
}

/** Operator：侧栏「Reconciliation」→ 对账页（写法同 #3040 的
 *  openReconciliation）。 */
async function openReconciliation(page: Page): Promise<void> {
  await expandSidebar(page);
  await clickNav(page, /^Operator main navigation$/, /^Reconciliation$/);
  await expect(page).toHaveURL(/\/operator\/reconciliation$/);
}

/** Operator：侧栏「Jobs」→ 列表按标题定位 Job 行 → 详情页 → 页头
 *  「Funds ledger」链接 → 流水页（只有财务看得到这个链接；写法同
 *  #3040 的 openJobLedgerFromJobsNav）。 */
async function openJobLedgerFromJobsNav(page: Page, job: Job): Promise<void> {
  await expandSidebar(page);
  await clickNav(page, /^Operator main navigation$/, /^Jobs$/);
  await expect(page).toHaveURL(/\/operator\/jobs$/);
  const row = page.getByRole("row").filter({ hasText: job.title });
  await expect(row).toHaveCount(1);
  await Promise.all([
    page.waitForURL(new RegExp(`/operator/jobs/${job.id}$`)),
    row.getByRole("link", { name: job.title, exact: true }).click(),
  ]);
  const link = page.getByRole("link", { name: "Funds ledger", exact: true });
  await expect(link).toHaveCount(1);
  await Promise.all([
    page.waitForURL(new RegExp(`/operator/jobs/${job.id}/ledger$`)),
    link.click(),
  ]);
  await expect(
    page.getByRole("heading", { name: "Funds ledger", exact: true }),
  ).toBeVisible();
}

/** Requester：导航「My jobs」（宽屏）/「Jobs」（手机底栏）→ 列表按标题
 *  定位 → 详情页。两种外壳导航同屏只有一套在可访问性树里，一个正则配
 *  两端（写法同 #3040 的 openRequesterJobDetail）。 */
async function openRequesterJobDetail(page: Page, job: Job): Promise<void> {
  await clickNav(
    page,
    /^Requester (main|mobile) navigation$/,
    /^My jobs$|^Jobs$/,
  );
  await expect(page).toHaveURL(/\/requester\/jobs$/);
  const row = page.getByRole("row").filter({ hasText: job.title });
  await expect(row).toHaveCount(1);
  await Promise.all([
    page.waitForURL(new RegExp(`/requester/jobs/${job.id}$`)),
    row.getByRole("link", { name: job.title, exact: true }).click(),
  ]);
  await expect(page.getByRole("heading", { name: job.title })).toBeVisible();
}

/** 流水页里类型列恰好等于 type 的那一行：方向列也可能含同词，按格的
 *  精确可访问名取（写法同 #3040 的 ledgerRowOfType）。 */
function ledgerRowOfType(page: Page, type: string): Locator {
  return page
    .getByRole("table")
    .locator("tbody tr")
    .filter({ has: page.getByRole("cell", { name: type, exact: true }) });
}

test(
  "照 #3060 Scenario 从各角色导航入口走完 Guarantee 线下转账登记：界面裁决 Refund NZ$100.00、财务确认、派发后 refund.failed、财务在登记页登记线下转账、发单方详情与通知、资金流水计入已退、对账页两列随失败与登记移动（#3335 之二）、两机型截图金额行不出视口",
  async ({ browser, request }, testInfo) => {
    test.setTimeout(600_000);

    // ---- 造数：账号、第一单走到验收，质保被拒后升级为 Dispute（真实
    //      命令层）。----
    await repo.createUser(REQUESTER);
    await repo.createUser(WORKER);
    await repo.createUser(GENERAL);
    await repo.createUser(FINANCE);
    const job = await publishE2eJob(REQUESTER.id, JOB_TITLE);
    const assignment = await grabAndCheckIn(WORKER.id, job.id);
    await submitEvidence(WORKER.id, assignment.id);
    await acceptAssignment(REQUESTER.id, assignment.id);
    const claim = await raiseWarrantyClaim(
      REQUESTER.id,
      assignment.id,
      CLAIM_DESCRIPTION,
    );
    await refuseWarrantyClaim(WORKER.id, claim.id);
    await raiseE2eWarrantyDisputeWithPhoto(
      REQUESTER.id,
      claim.id,
      DISPUTE_STATEMENT,
    );
    const evidenceUrl = `/operator/disputes/warranty/${claim.id}`;

    // ---- 财务登录（本票一直复用这个桌面会话）。----
    const financeContext = await browser.newContext({ viewport: DESKTOP });
    const finance = await financeContext.newPage();
    await login(finance, FINANCE.phone, "/");
    forbidDirectNavigation(finance);

    // ---- 普通运营：Dispute 列表 → 证据页提交 Refund NZ$100.00 →
    //      待财务确认（四眼原则：提交人与确认人是两个账号）。----
    const generalContext = await browser.newContext({ viewport: DESKTOP });
    let generalState: Awaited<ReturnType<typeof generalContext.storageState>>;
    try {
      const general = await generalContext.newPage();
      await login(general, GENERAL.phone, "/");
      forbidDirectNavigation(general);
      await openFromDisputeList(general, JOB_TITLE, evidenceUrl);

      const form = general.getByTestId("warranty-verdict-form");
      await expect(form).toHaveCount(1);
      await form.getByRole("radio", { name: "Refund" }).check();
      await form
        .getByRole("textbox", { name: "Refund amount (NZD)" })
        .fill(REFUND_INPUT);
      await form.getByRole("button", { name: "Submit ruling" }).click();

      const verdictCard = cardOf(general, "Ruling status");
      await expect(verdictCard).toHaveCount(1);
      const rows = rowsOf(verdictCard);
      await expect(cell(rows, "Status")).toHaveText(
        /^Pending finance confirmation$/,
      );
      await expect(cell(rows, "Refund amount")).toHaveText(/^NZ\$100\.00$/);
      await expect(form).toHaveCount(0);
      await expect(
        general.getByRole("button", { name: "Confirm ruling" }),
      ).toHaveCount(0);
    } finally {
      generalState = await generalContext.storageState();
      await generalContext.close();
    }

    // ---- 财务：裁决确认前先读对账页两列基线（#3335 之二：赔付分录从
    //      入账起就算「处理中 / 失败」，基线必须在确认前读，否则看不到
    //      这笔的增量）。----
    // 读基线前先推进一次退款派发：共享库里前面用例（如 main-flow）留下的
    // 未派发赔付分录会在本单派发时一起发出、把差值带偏，这里先清掉，基线
    // 之后两列只因本单变动（#3335 之二）。
    await advanceRefunds();
    await openReconciliation(finance);
    const reconBaseline = await guaranteeColumnCents(
      guaranteeReconCard(finance),
      "en",
    );

    // ---- 财务：同样从列表进同一页 → 确认裁决 → Resolved、Claim 显示
    //      Refunded under the Guarantee，赔付分录入账。----
    await openFromDisputeList(finance, JOB_TITLE, evidenceUrl);
    const verdictCard = cardOf(finance, "Ruling status");
    const verdictRows = rowsOf(verdictCard);
    await expect(cell(verdictRows, "Status")).toHaveText(
      /^Pending finance confirmation$/,
    );
    const claimStatus = cell(rowsOf(cardOf(finance, "Claim")), "Claim status");
    await expect(claimStatus).toHaveText(/^Refused$/);
    const confirm = finance.getByRole("button", { name: "Confirm ruling" });
    await expect(confirm).toHaveCount(1);
    await confirm.click();
    await expect(finance).toHaveURL(new RegExp(`${evidenceUrl}$`));
    await expect(cell(verdictRows, "Status")).toHaveText(/^Resolved$/);
    await expect(confirm).toHaveCount(0);
    await expect(claimStatus).toHaveText(/^Refunded under the Guarantee$/);

    // ---- 派发这笔 Guarantee 赔付（测试进程推进；桩回 succeeded、不接
    //      inbox，jobRefunded 不落库），再用 webhook 报异步失败。----
    const guaranteeEntry = (await repo.listLedgerEntries()).find(
      (entry) => entry.jobId === job.id && entry.from === "GUARANTEE",
    );
    if (guaranteeEntry === undefined) {
      throw new Error("裁决确认后没有 Guarantee 赔付分录");
    }
    await advanceRefunds();
    const dispatched = (await repo.listGatewayRefunds()).find(
      (record) => record.ledgerEntryId === guaranteeEntry.id,
    );
    if (dispatched === undefined) {
      throw new Error("派发后没有这条分录的网关退款记录");
    }
    const paymentIntentId = (await repo.getJobPayment(job.id))?.paymentIntentId;
    if (paymentIntentId === undefined) {
      throw new Error("这张 Job 没有付款记录，签不出 refund.failed");
    }
    // 与服务进程同一个 STRIPE_WEBHOOK_SECRET 签 refund.failed（metadata
    // 带分录 id，记为 platform），POST 到真实 webhook 路由（写法同
    // #2277）。
    const webhookStatus = await postStripeWebhookEvent(request, {
      id: `evt_e2e_3060_${Date.now().toString(36)}`,
      type: "refund.failed",
      created: Math.floor(Date.now() / 1000),
      object: {
        id: dispatched.reference,
        object: "refund",
        payment_intent: paymentIntentId,
        amount: guaranteeEntry.amount,
        status: "failed",
        metadata: { ledgerEntryId: guaranteeEntry.id },
      },
    });
    expect(webhookStatus).toBe(200);

    // ---- 财务：对账页（webhook 失败后，#3335 之二）：「Processing or
    //      failed」比基线恰好多 NZ$100.00、「Refunded」不变。----
    await openReconciliation(finance);
    const afterFailed = await guaranteeColumnCents(
      guaranteeReconCard(finance),
      "en",
    );
    expect(afterFailed.pending).toBe(reconBaseline.pending + REFUND_CENTS);
    expect(afterFailed.refunded).toBe(reconBaseline.refunded);

    // 普通运营（GENERAL）不能登记线下转账：登记页 loader 与 action 都只放行
    // finance（#3057），带本站 Origin 直接 POST 也回 403、不写库。
    const generalApiContext = await browser.newContext({
      storageState: generalState,
    });
    try {
      const refundsPath = `/operator/jobs/${job.id}/refunds`;
      const deniedView = await generalApiContext.request.get(refundsPath);
      expect(deniedView.status()).toBe(403);
      const deniedPost = await generalApiContext.request.post(refundsPath, {
        headers: { Origin: new URL(deniedView.url()).origin },
        form: {
          intent: "offlineTransfer",
          ledgerEntryId: guaranteeEntry.id,
          transferDate: aucklandToday(),
          bankReference: BANK_REFERENCE,
          note: TRANSFER_NOTE,
        },
        maxRedirects: 0,
      });
      expect(deniedPost.status()).toBe(403);
    } finally {
      await generalApiContext.close();
    }

    // ---- 发单方：详情页 Warranty 卡显示处理中标题 + Refund processing
    //      （原路退款失败也算处理中，#2975 方案 A；标题不写 Refunded，
    //      #3700）。----
    const requesterContext = await browser.newContext({ viewport: DESKTOP });
    const requester = await requesterContext.newPage();
    await login(requester, REQUESTER.phone, "/");
    forbidDirectNavigation(requester);
    await openRequesterJobDetail(requester, job);
    const warrantyCard = requester
      .locator("main div.rounded-card")
      .filter({
        has: requester.getByRole("heading", { name: "Warranty", exact: true }),
      });
    await expect(warrantyCard).toHaveCount(1);
    await expect(
      warrantyCard.getByText(PROCESSING_AMOUNT_TEXT, { exact: true }),
    ).toHaveCount(1);
    await expect(
      warrantyCard.getByText(REFUNDED_AMOUNT_TEXT, { exact: true }),
    ).toHaveCount(0);
    await expect(
      warrantyCard.getByText(PROCESSING_STATUS_TEXT, { exact: true }),
    ).toHaveCount(1);

    // ---- 财务：Funds ledger（登记前）：「Guarantee payout」行第 5 格
    //      Refund failed，Totals 按本单统计：已退 NZ$0.00、失败
    //      NZ$100.00。----
    await openJobLedgerFromJobsNav(finance, job);
    const guaranteeRow = ledgerRowOfType(finance, "Guarantee payout");
    await expect(guaranteeRow).toHaveCount(1);
    await expect(guaranteeRow.getByRole("cell").nth(2)).toHaveText("NZ$100.00");
    await expect(guaranteeRow.getByRole("cell").nth(4)).toHaveText(
      "Refund failed",
    );
    const totalsCard = finance
      .locator("main div.rounded-card")
      .filter({
        has: finance.getByRole("heading", { name: "Totals", exact: true }),
      });
    await expect(totalsCard).toHaveCount(1);
    const refundedTotalRow = totalsCard
      .locator("dl > div")
      .filter({ hasText: "Refunded to requester" });
    await expect(refundedTotalRow).toHaveCount(1);
    await expect(refundedTotalRow.locator("dd")).toHaveText("NZ$0.00");
    const failedTotalRow = totalsCard
      .locator("dl > div")
      .filter({ hasText: "Refund failed" });
    await expect(failedTotalRow).toHaveCount(1);
    await expect(failedTotalRow.locator("dd")).toHaveText("NZ$100.00");

    // ---- 财务：流水页 → Back to job → 详情页头 Register external
    //      refunds 进登记页；Failed refunds 里按退款号定位该行，登记
    //      线下转账（奥克兰今天、GT-0001、备注）。----
    const backLink = finance.getByRole("link", {
      name: "Back to job",
      exact: true,
    });
    await expect(backLink).toHaveCount(1);
    await Promise.all([
      finance.waitForURL(new RegExp(`/operator/jobs/${job.id}$`)),
      backLink.click(),
    ]);
    const registerLink = finance.getByRole("link", {
      name: "Register external refunds",
      exact: true,
    });
    await expect(registerLink).toHaveCount(1);
    await Promise.all([
      finance.waitForURL(new RegExp(`/operator/jobs/${job.id}/refunds$`)),
      registerLink.click(),
    ]);
    const failedCard = finance
      .getByRole("heading", { level: 2, name: "Failed refunds" })
      .locator("..");
    const failedRows = failedCard.locator("tbody tr");
    await expect(failedRows).toHaveCount(1);
    const failedRow = failedRows.filter({ hasText: dispatched.reference });
    await expect(failedRow).toHaveCount(1);
    // 金额由系统给出（失败记录合计）、不可填：行内只显示 NZ$100.00，没有金额输入框。
    await expect(failedRow.getByText("NZ$100.00", { exact: true })).toHaveCount(1);
    await expect(failedRow.getByRole("spinbutton")).toHaveCount(0);
    await expect(failedRow.getByLabel(/amount/i)).toHaveCount(0);
    await failedRow.getByLabel("Transfer date").fill(aucklandToday());
    await failedRow.getByLabel("Bank reference").fill(BANK_REFERENCE);
    await failedRow.getByLabel("Note").fill(TRANSFER_NOTE);
    await failedRow
      .getByRole("button", { name: "Record offline transfer" })
      .click();
    await expect(finance).toHaveURL(/\?saved=offlineTransfer$/);

    // ---- 登记结果：成功提示；该行离开 Failed refunds（只剩空态）；
    //      Offline transfer records 恰好一行，金额 / 日期 / 参考号 /
    //      备注按格断言。----
    const transfersCard = finance
      .getByRole("heading", { level: 2, name: "Offline transfer records" })
      .locator("..");
    await expect(
      transfersCard.getByText(
        "Offline transfer recorded. The refund is treated as settled.",
      ),
    ).toBeVisible();
    // 空态不渲染表格（#3451：不再是 tbody 里的一个 tr），所以不按行数
    // 清零、而按内容断言：原失败行（含 gateway reference）不再出现，
    // 只剩余空态文案。
    await expect(
      failedRows.filter({ hasText: dispatched.reference }),
    ).toHaveCount(0);
    await expect(
      failedCard.getByText("No failed refunds", { exact: true }),
    ).toBeVisible();
    const transferRows = transfersCard.locator("tbody tr");
    await expect(transferRows).toHaveCount(1);
    const transferCells = transferRows.first().getByRole("cell");
    await expect(transferCells.nth(0)).toHaveText("NZ$100.00");
    await expect(transferCells.nth(1)).toHaveText(aucklandToday());
    await expect(transferCells.nth(2)).toHaveText(BANK_REFERENCE);
    await expect(transferCells.nth(3)).toHaveText(TRANSFER_NOTE);

    // ---- 发单方：详情页 Warranty 卡变为 Refunded by bank transfer、
    //      不再显示 Refund processing；铃铛进通知列表恰好一条完整文案，
    //      点开落回详情页。----
    await openRequesterJobDetail(requester, job);
    await expect(warrantyCard).toHaveCount(1);
    await expect(
      warrantyCard.getByText(REFUNDED_AMOUNT_TEXT, { exact: true }),
    ).toHaveCount(1);
    await expect(
      warrantyCard.getByText(OFFLINE_STATUS_TEXT, { exact: true }),
    ).toHaveCount(1);
    await expect(
      warrantyCard.getByText(PROCESSING_STATUS_TEXT, { exact: true }),
    ).toHaveCount(0);
    const bell = requester.getByRole("link", {
      name: /^Notifications( \(\d+ unread\))?$/,
    });
    await expect(bell).toHaveCount(1);
    await bell.click();
    await expect(requester).toHaveURL(/\/requester\/notifications$/);
    const notices = requester.getByRole("listitem");
    await expect(notices).toHaveCount(1);
    const notice = notices.first().getByRole("button", { name: OFFLINE_NOTICE });
    await expect(notice).toHaveCount(1);
    await notice.click();
    await expect(requester).toHaveURL(`/requester/jobs/${job.id}`);

    // ---- 财务：Funds ledger（登记后）：第 5 格 Refunded by offline
    //      transfer NZ$100.00，Totals 已退计入、失败合计行消失（它只在
    //      非零时显示）。----
    await openJobLedgerFromJobsNav(finance, job);
    await expect(guaranteeRow.getByRole("cell").nth(4)).toHaveText(
      "Refunded by offline transfer NZ$100.00",
    );
    await expect(refundedTotalRow.locator("dd")).toHaveText("NZ$100.00");
    await expect(
      totalsCard.getByText("Refund failed", { exact: true }),
    ).toHaveCount(0);

    // ---- 财务：对账页（登记后，#3335 之二验收标准）：NZ$100.00 从
    //      「Processing or failed」移到「Refunded」，两列之和不变。----
    await openReconciliation(finance);
    const afterTransfer = await guaranteeColumnCents(
      guaranteeReconCard(finance),
      "en",
    );
    expect(afterTransfer.pending).toBe(reconBaseline.pending);
    expect(afterTransfer.refunded).toBe(reconBaseline.refunded + REFUND_CENTS);
    expect(afterTransfer.refunded + afterTransfer.pending).toBe(
      reconBaseline.refunded + reconBaseline.pending + REFUND_CENTS,
    );

    // ---- 两机型截图：发单方详情页、通知列表（发单方登录态）与资金
    //      流水页（财务登录态），金额行不出视口宽度。----
    const requesterState = await requesterContext.storageState();
    const financeState = await financeContext.storageState();
    for (const device of DEVICES) {
      const context = await browser.newContext({
        viewport: device.viewport,
        deviceScaleFactor: device.dpr,
        storageState: requesterState,
      });
      try {
        const shot = await context.newPage();
        // 截图是渲染检查点、不算流程步：按 #3040 的写法直载列表页（流程
        // 本体仍全程导航点击、装 forbidDirectNavigation）。本票那条完整
        // 文案在视口里，页头标题入镜。
        await shot.goto("/requester/notifications");
        const shotNotice = shot
          .getByRole("listitem")
          .first()
          .getByRole("button", { name: OFFLINE_NOTICE });
        await expect(shotNotice).toHaveCount(1);
        await takeShot(
          testInfo,
          `guarantee-offline-transfer-3060-${device.key}-notifications.png`,
          shot,
          device.viewport,
          device.dpr,
          shotNotice,
          [shot.getByRole("heading", { name: "Notifications" })],
        );
        await expectWithinViewportWidth(
          shotNotice,
          device.viewport,
          `${device.key} 通知金额行`,
        );
        // 点通知落详情：Warranty 卡的金额行在视口里。
        await shotNotice.click();
        await expect(shot).toHaveURL(`/requester/jobs/${job.id}`);
        const shotAmount = shot.getByText(REFUNDED_AMOUNT_TEXT, {
          exact: true,
        });
        await expect(shotAmount).toHaveCount(1);
        await expect(
          shot.getByText(OFFLINE_STATUS_TEXT, { exact: true }),
        ).toHaveCount(1);
        await takeShot(
          testInfo,
          `guarantee-offline-transfer-3060-${device.key}-job-detail.png`,
          shot,
          device.viewport,
          device.dpr,
          shotAmount,
          [shot.getByRole("heading", { name: "Warranty", exact: true })],
        );
        await expectWithinViewportWidth(
          shotAmount,
          device.viewport,
          `${device.key} 详情页金额行`,
        );
      } finally {
        await context.close();
      }

      const financeShotContext = await browser.newContext({
        viewport: device.viewport,
        deviceScaleFactor: device.dpr,
        storageState: financeState,
      });
      try {
        const shot = await financeShotContext.newPage();
        // 同上：直载 Jobs 列表作起点。Jobs 列表窄屏下不是表格而是卡片
        //（这一页 xl: 1280 起才渲染表格，#1059），不能按行找，改点卡片
        // 里的标题链接进详情，再点页头「Funds ledger」到流水页。
        await shot.goto("/operator/jobs");
        const shotCardLink = shot.getByRole("link", {
          name: job.title,
          exact: true,
        });
        await expect(shotCardLink).toHaveCount(1);
        await Promise.all([
          shot.waitForURL(new RegExp(`/operator/jobs/${job.id}$`)),
          shotCardLink.click(),
        ]);
        const shotLedgerLink = shot.getByRole("link", {
          name: "Funds ledger",
          exact: true,
        });
        await expect(shotLedgerLink).toHaveCount(1);
        await Promise.all([
          shot.waitForURL(new RegExp(`/operator/jobs/${job.id}/ledger$`)),
          shotLedgerLink.click(),
        ]);
        await expect(
          shot.getByRole("heading", { name: "Funds ledger", exact: true }),
        ).toBeVisible();
        // 「Guarantee payout」行金额格与 Totals 的「Refunded to requester」
        // 都在视口里；流水表在窄屏下横向可滚，先滚金额格进视口再截；两
        // 个金额行的横向不越界分别断言。
        const shotGuaranteeRow = ledgerRowOfType(shot, "Guarantee payout");
        await expect(shotGuaranteeRow).toHaveCount(1);
        const shotAmountCell = shotGuaranteeRow.getByRole("cell").nth(2);
        await expect(shotAmountCell).toHaveText("NZ$100.00");
        const shotRefundedTotal = shot
          .locator("main div.rounded-card")
          .filter({
            has: shot.getByRole("heading", { name: "Totals", exact: true }),
          })
          .locator("dl > div")
          .filter({ hasText: "Refunded to requester" })
          .locator("dd");
        await expect(shotRefundedTotal).toHaveText("NZ$100.00");
        await takeShot(
          testInfo,
          `guarantee-offline-transfer-3060-${device.key}-funds-ledger.png`,
          shot,
          device.viewport,
          device.dpr,
          shotAmountCell,
        );
        await expectWithinViewportWidth(
          shotAmountCell,
          device.viewport,
          `${device.key} 流水金额行`,
        );
        await expectWithinViewportWidth(
          shotRefundedTotal,
          device.viewport,
          `${device.key} 合计金额行`,
        );
      } finally {
        await financeShotContext.close();
      }
    }

    await financeContext.close();
    await requesterContext.close();
  },
);
