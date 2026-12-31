// Guarantee 原路退回走通检查（#3040，4/4）：照议题 Scenario 把整条流程从
// 各角色导航入口走一遍。造数（发布、抢单、验收、质保争议）走真实命令层；
// 退款派发由测试进程推进（advanceRefundsWithInbox：规则照生产接线
// notifier，jobRefunded 站内通知写进同一个库）。除登录外全程只用导航和
// 页面点击：每个登录后的 page 装 forbidDirectNavigation，写成 goto 会当场红。
//
// 流程：第一单 NZ$120 验收后财务先跑一批打款清掉应付（不先清，第二批
// 应付是 240，50% 上限扣不到 60）；发单方提质保、工人拒绝、升级为
// Dispute；普通运营从「Dispute」列表进证据页提交 Refund NZ$100.00 →
// 待财务确认；财务同样从列表进同一页确认 → Resolved、Claim 显示
//「Refunded under the Guarantee」。派发前发单方详情页 Warranty 卡标题是
//「Guarantee refund of NZ$100.00 processing」（#3700：处理中不写
// Refunded）、状态行「Refund processing」。派发后：标题变为
//「Refunded NZ$100.00 under the Guarantee」，状态行「Refunded to original
// payment method」、通知列表恰好一条退款通知、点开落回详情；财务在该
// Job 的 Funds ledger 看到「Guarantee payout」行 Refunded、Totals 计入
// Refunded to requester，对账页 Guarantee 组「已退成功」（#3335 之二）
// 恰好多 NZ$100.00。
// 第二单验收后再跑一批：弹窗「Recovery deducted -NZ$60.00」（每次最多扣
// 应付 50% 的上限），抽屉「Payout detail」本工人一行 Paid / Recovered 各
// NZ$60.00，库里剩 NZ$40.00 未扣，对账页 Recovery 组差异 0。最后
// iPhone 15（393×852@DPR3）与 Pixel 8（412×915@DPR2.625）两机型截图
// 发单方详情页、通知列表、资金流水页，断言金额行不出视口宽度（写法同
// refund-notification 的 DEVICES + takeShot）。
//
// 共享库不写死全库合计：对账页按裁决前两列基线断言差值（这笔退款派发
// 成功，落在「已退成功」，两列之和也按基线 + NZ$100.00 断言）；打款弹窗的 Workers / Payable / Recovery / 实付按
// planPayout + splitPayoutPlan 对当前账本现算（弹窗与统计卡就是同一份算法），本工人一行
// 再按已知金额断言（共享库里别人的应付与 Recovery 遗留只进合计，不影响
// 本工人一行与对账差值）。
//
// 文件名以 warranty- 开头、按字母序排在 main-flow、payout-walkthrough 之后
// （workers: 1，同 requester-auto-accept-notification、worker-ban-walkthrough）：
// 本文件真跑两批 Payout run，排在前面会改坏 main-flow #374「从未打款」时
// 统计卡「上次打款时间」为「—」的断言。
import { expect, test, type Locator, type Page, type TestInfo } from "@playwright/test";

import type { LedgerEntry } from "../app/core/ledger";
import { splitPayoutPlan } from "../app/core/payout-batch";
import { planPayout, type PayoutPlanLine } from "../app/core/payout-summary";
import type { Job } from "../app/core/ports";
import { outstandingRecovery } from "../app/core/recovery";
import { formatNzd } from "../app/i18n/money";
import { cardOf, cell, rowsOf } from "./support/detail-rows";
import { advanceRefunds, advanceRefundsWithInbox, repo } from "./support/db";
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

const DESKTOP = { width: 1280, height: 800 } as const;

// 本票账号：手机号用 400–499 段（e2e、scripts、app 都没人用），不占用
// 共用种子账号。Worker 不登录（造数与入批前提都走命令层 / 写库）。
const REQUESTER = {
  id: "requester-3040",
  phone: "+64210000400",
  role: "requester",
} as const;
const WORKER = { id: "worker-3040", phone: "+64210000401", role: "worker" } as const;
const GENERAL = {
  id: "operator-3040-general",
  phone: "+64210000402",
  role: "operator",
  operatorPermission: "general",
} as const;
const FINANCE = {
  id: "operator-3040-finance",
  phone: "+64210000403",
  role: "operator",
  operatorPermission: "finance",
} as const;
// 银行账户（入批前提，ADR 0015）：合法、虚构；页面填写不在本票范围。
const BANK = {
  accountName: "Guarantee Worker 3040",
  accountNumber: "12-3456-0000304-000",
} as const;

// 标题整套 e2e 唯一：两个列表与 Dispute 列表都按标题定位，通知文案里
// 也带标题。
const JOB_ONE_TITLE = "E2E guarantee refund walkthrough job one";
const JOB_TWO_TITLE = "E2E guarantee refund walkthrough job two";
const CLAIM_DESCRIPTION = "The resealed shower door still leaks";
const DISPUTE_STATEMENT = "Worker refused to reseal the shower door.";
const REFUND_INPUT = "100.00";
const REFUND_CENTS = 10_000;

// jobRefunded 站内通知的完整文案（en，notifications.event.jobRefunded）。
const REFUND_NOTICE = `Refund for job "${JOB_ONE_TITLE}" has been issued to your original payment method and usually arrives within a few minutes to a few business days.`;

const REFUNDED_AMOUNT_TEXT = "Refunded NZ$100.00 under the Guarantee";
const REFUNDED_STATUS_TEXT = "Refunded to original payment method";
// 派发前（无网关记录，view 层归 processing）的标题（#3700）。
const PROCESSING_AMOUNT_TEXT = "Guarantee refund of NZ$100.00 processing";
const PROCESSING_STATUS_TEXT = "Refund processing";

// #3040 验收的两台机型（写法同 refund-notification.spec.ts）。
type Viewport = { width: number; height: number };
const DEVICES = [
  { key: "iphone15", viewport: { width: 393, height: 852 }, dpr: 3 },
  { key: "pixel8", viewport: { width: 412, height: 915 }, dpr: 2.625 },
] as const;

/** 手机视口截图（写法同 refund-notification.spec.ts 的本地 takeShot）：
 *  按机型命名存进 test-results 并挂成附件，先滚到顶、确认 focus 与
 *  alsoVisible 都在视口里再截，断言尺寸就是机型视口的物理像素。 */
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

/** 金额行不出视口宽度（#3040 验收标准 2）：左缘不越界、右缘不超视口。 */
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

/** 侧栏折叠时先展开（写法同 payout-walkthrough）。 */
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

/** Operator：侧栏「Dispute」→ 列表里按 Job 标题定位 Warranty 行（共享库
 *  里还有别的用例留下的行）→ 点进证据页（写法同 warranty-dispute-
 *  walkthrough 的 openFromDisputeList）。 */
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

/** Operator：侧栏「Jobs」→ 列表按标题定位 Job 行 → 详情页 → 页头
 *  「Funds ledger」链接 → 流水页（只有财务看得到这个链接）。 */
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

/** Operator：侧栏「Payouts & reconciliation」→ 打款页（写法同
 *  payout-walkthrough 的 openOperatorPayouts）。 */
async function openOperatorPayouts(page: Page): Promise<void> {
  await expandSidebar(page);
  await clickNav(page, /^Operator main navigation$/, /^Payouts & reconciliation$/);
  await expect(page).toHaveURL(/\/operator\/payouts$/);
}

/** Operator：侧栏「Reconciliation」→ 对账页（写法同 payout-walkthrough）。 */
async function openReconciliation(page: Page): Promise<void> {
  await expandSidebar(page);
  await clickNav(page, /^Operator main navigation$/, /^Reconciliation$/);
  await expect(page).toHaveURL(/\/operator\/reconciliation$/);
}

/** Requester：导航「My jobs」（宽屏）/「Jobs」（手机底栏）→ 列表按标题
 *  定位 → 详情页。两种外壳导航同屏只有一套在可访问性树里，一个正则配两端。 */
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

/** 流水页里类型列恰好等于 type 的那一行：方向列也可能含同词（Recovery
 *  行的方向是「Recovery → Guarantee」），按格的精确可访问名取。 */
function ledgerRowOfType(page: Page, type: string): Locator {
  return page
    .getByRole("table")
    .locator("tbody tr")
    .filter({ has: page.getByRole("cell", { name: type, exact: true }) });
}

/** GUARANTEE → REQUESTER:* 的全库合计（对账页 Guarantee 两列之和的口径
 *  ——已退成功 + 处理中 / 失败恒等于它（#3335 之二），
 *  app/core/reconciliation.ts 按账户方向识别）。 */
function paidToRequestersCents(entries: readonly LedgerEntry[]): number {
  return entries
    .filter(
      (entry) =>
        entry.from === "GUARANTEE" && entry.to.startsWith("REQUESTER:"),
    )
    .reduce((sum, entry) => sum + entry.amount, 0);
}

/** 等打款页的 runPayout POST 回包（写法同 payout-walkthrough 的
 *  recordPost）：弹窗在提交一开始就关，不等回包就读库会读到提交前的
 *  账本——回包 200 才说明 savePayoutWithLines 已提交。 */
function recordPost(page: Page, path: string) {
  return page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      new URL(response.request().url()).pathname === `${path}.data`,
  );
}

/** 打款页预览的同一份算法：planPayout 现算后按 splitPayoutPlan 去掉
 *  没有银行账户的 Worker（app/core/marketplace/payouts.ts previewPayout），
 *  弹窗四个数只按能入批的行累加（operator.payouts.tsx loader）。共享库里
 *  前面的 spec 留下不少没绑账户的应付，直接用 planPayout 合计会多算。 */
interface PreviewPlan {
  lines: PayoutPlanLine[];
  payableTotal: number;
  recoveredTotal: number;
  payoutTotal: number;
}

async function previewPlan(): Promise<PreviewPlan> {
  const { lines } = splitPayoutPlan(
    planPayout(await repo.listLedgerEntries()),
    await repo.listWorkerBankAccounts(),
  );
  return {
    lines,
    payableTotal: lines.reduce((sum, line) => sum + line.payable, 0),
    recoveredTotal: lines.reduce((sum, line) => sum + line.recovered, 0),
    payoutTotal: lines.reduce((sum, line) => sum + line.amount, 0),
  };
}

/** 打款页确认弹窗与 previewPlan 对账：弹窗与统计卡就是同一份算法，
 *  数字该一一对应。 */
async function expectConfirmDialog(
  dialog: Locator,
  plan: PreviewPlan,
): Promise<void> {
  await expect(dialog).toBeVisible();
  await expect(
    dialog.getByText(`Workers to pay: ${plan.lines.length}`),
  ).toBeVisible();
  await expect(
    dialog.getByText(`Payable: ${formatNzd(plan.payableTotal, "en")}`),
  ).toBeVisible();
  if (plan.recoveredTotal > 0) {
    await expect(
      dialog.getByText(
        `Recovery deducted: -${formatNzd(plan.recoveredTotal, "en")}`,
      ),
    ).toBeVisible();
  } else {
    // 扣回为 0 时不显示扣回行（#3743），不要 -NZ$0.00。
    await expect(dialog.getByText(/^Recovery deducted/)).toHaveCount(0);
  }
  await expect(
    dialog.getByText(`Actual payout: ${formatNzd(plan.payoutTotal, "en")}`),
  ).toBeVisible();
  await expect(
    dialog.getByRole("button", {
      name: `Confirm payout ${formatNzd(plan.payoutTotal, "en")}`,
    }),
  ).toBeVisible();
}

test(
  "照 #3040 Scenario 从各角色导航入口走完 Guarantee 原路退回：普通运营提交 Refund NZ$100.00、财务确认、派发后发单方详情与通知、资金流水 Refunded、对账页已退成功多 NZ$100.00（#3335 之二）、第二单打款扣回 NZ$60.00、两机型截图金额行不出视口",
  async ({ browser }, testInfo) => {
    test.setTimeout(600_000);

    // ---- 造数：账号、银行账户、第一单走到验收（真实命令层）。----
    await repo.createUser(REQUESTER);
    await repo.createUser(WORKER);
    await repo.createUser(GENERAL);
    await repo.createUser(FINANCE);
    await repo.saveWorkerBankAccount(
      { userId: WORKER.id, ...BANK },
      new Date(),
    );
    const job1 = await publishE2eJob(REQUESTER.id, JOB_ONE_TITLE);
    const assignment1 = await grabAndCheckIn(WORKER.id, job1.id);
    await submitEvidence(WORKER.id, assignment1.id);
    await acceptAssignment(REQUESTER.id, assignment1.id);

    // ---- 财务：导航进打款页跑第一批，把第一单的应付清掉（不先清，
    //      第二批应付 240 的 50% 上限碰不到裁决金额）。----
    const financeContext = await browser.newContext({ viewport: DESKTOP });
    const finance = await financeContext.newPage();
    await login(finance, FINANCE.phone, "/");
    forbidDirectNavigation(finance);
    await openOperatorPayouts(finance);
    const runButton = finance.getByRole("button", { name: "Run payout" });
    await expect(runButton).toBeEnabled();
    const plan1 = await previewPlan();
    const payoutsBefore = await repo.listPayouts();
    await runButton.click();
    await expectConfirmDialog(finance.getByRole("dialog"), plan1);
    const payoutPost1 = recordPost(finance, "/operator/payouts");
    await finance
      .getByRole("dialog")
      .getByRole("button", {
        name: `Confirm payout ${formatNzd(plan1.payoutTotal, "en")}`,
      })
      .click();
    expect((await payoutPost1).status()).toBe(200);
    await expect(finance.getByRole("dialog")).toBeHidden();
    const created1 = (await repo.listPayouts()).filter(
      (payout) => !payoutsBefore.some((before) => before.id === payout.id),
    );
    expect(created1).toHaveLength(1);
    const batch1 = created1[0]!;
    const lines1 = (await repo.getPayoutBatch(batch1.id))?.lines ?? [];
    expect(
      lines1.filter((line) => line.workerId === WORKER.id),
    ).toMatchObject([
      { accountName: BANK.accountName, amount: 12_000, recovered: 0 },
    ]);

    // ---- 造数：发单方提质保、工人拒绝、升级为 Dispute。----
    const claim = await raiseWarrantyClaim(
      REQUESTER.id,
      assignment1.id,
      CLAIM_DESCRIPTION,
    );
    await refuseWarrantyClaim(WORKER.id, claim.id);
    await raiseE2eWarrantyDisputeWithPhoto(
      REQUESTER.id,
      claim.id,
      DISPUTE_STATEMENT,
    );
    // 裁决前的全库两列之和（= 已赔付合计，对账页差值的对照值）与对账页
    // 两列各自的基线（#3335 之二：赔付分录从入账起就算「处理中 / 失败」，
    // 基线必须在裁决确认前读，否则看不到这笔的增量）。
    // 读基线前先推进一次退款派发：共享库里前面用例（如 main-flow）留下的
    // 未派发赔付分录会在本单派发时一起发出、把差值带偏，这里先清掉，基线
    // 之后两列只因本单变动（#3335 之二）。
    await advanceRefunds();
    const paidBefore = paidToRequestersCents(await repo.listLedgerEntries());
    await openReconciliation(finance);
    const reconBaseline = await guaranteeColumnCents(
      guaranteeReconCard(finance),
      "en",
    );
    const evidenceUrl = `/operator/disputes/warranty/${claim.id}`;

    // ---- 普通运营：Dispute 列表 → 证据页提交 Refund NZ$100.00 →
    //      待财务确认（四眼原则：提交人与确认人是两个账号）。----
    const generalContext = await browser.newContext({ viewport: DESKTOP });
    try {
      const general = await generalContext.newPage();
      await login(general, GENERAL.phone, "/");
      forbidDirectNavigation(general);
      await openFromDisputeList(general, JOB_ONE_TITLE, evidenceUrl);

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
      await generalContext.close();
    }

    // ---- 财务：同样从列表进同一页 → 确认裁决 → Resolved。----
    await openFromDisputeList(finance, JOB_ONE_TITLE, evidenceUrl);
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

    // ---- 财务： Funds ledger（派发前）：「Guarantee payout」行待派发，
    //      「Recovery」行已记账。----
    await openJobLedgerFromJobsNav(finance, job1);
    const guaranteeRow = ledgerRowOfType(finance, "Guarantee payout");
    await expect(guaranteeRow).toHaveCount(1);
    await expect(guaranteeRow.getByRole("cell").nth(2)).toHaveText(
      "NZ$100.00",
    );
    await expect(guaranteeRow.getByRole("cell").nth(4)).toHaveText(
      "Awaiting dispatch",
    );
    const recoveryRow = ledgerRowOfType(finance, "Recovery");
    await expect(recoveryRow).toHaveCount(1);
    await expect(recoveryRow.getByRole("cell").nth(2)).toHaveText("NZ$100.00");

    // ---- 发单方：详情页 Warranty 卡（派发前标题为处理中文案、不写
    //      Refunded，状态行 Refund processing，#3700）。----
    const requesterContext = await browser.newContext({ viewport: DESKTOP });
    const requester = await requesterContext.newPage();
    await login(requester, REQUESTER.phone, "/");
    forbidDirectNavigation(requester);
    await openRequesterJobDetail(requester, job1);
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

    // ---- 派发退款（通知照生产接线，只落本 Job 的）。----
    await advanceRefundsWithInbox(job1.id);

    // ---- 发单方：铃铛进通知列表恰好一条，点开落回详情页，退款状态行
    //      变为「Refunded to original payment method」。----
    const bell = requester.getByRole("link", {
      name: /^Notifications( \(\d+ unread\))?$/,
    });
    await expect(bell).toHaveCount(1);
    await bell.click();
    await expect(requester).toHaveURL(/\/requester\/notifications$/);
    const notices = requester.getByRole("listitem");
    await expect(notices).toHaveCount(1);
    const notice = notices.first().getByRole("button", { name: REFUND_NOTICE });
    await expect(notice).toHaveCount(1);
    await notice.click();
    await expect(requester).toHaveURL(`/requester/jobs/${job1.id}`);
    await expect(
      warrantyCard.getByText(REFUNDED_AMOUNT_TEXT, { exact: true }),
    ).toHaveCount(1);
    await expect(
      warrantyCard.getByText(REFUNDED_STATUS_TEXT, { exact: true }),
    ).toHaveCount(1);
    await expect(
      warrantyCard.getByText(PROCESSING_STATUS_TEXT, { exact: true }),
    ).toHaveCount(0);

    // ---- 财务： Funds ledger（派发后）：「Guarantee payout」行已
    //      Refunded，Totals 计入 Refunded to requester。----
    await openJobLedgerFromJobsNav(finance, job1);
    await expect(guaranteeRow.getByRole("cell").nth(4)).toHaveText("Refunded");
    await expect(recoveryRow).toHaveCount(1);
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
    await expect(refundedTotalRow.locator("dd")).toHaveText("NZ$100.00");

    // ---- 财务：对账页 Guarantee 组（#3335 之二）：这笔退款派发成功，
    //      「已退成功」比裁决前基线恰好多 NZ$100.00、「处理中 / 失败」
    //      不变，两列之和 = 裁决前合计 + NZ$100.00（全库合计不写死，
    //      按差值断言）。----
    await openReconciliation(finance);
    const guaranteeCard = guaranteeReconCard(finance);
    await expect(guaranteeCard).toHaveCount(1);
    const afterDispatch = await guaranteeColumnCents(guaranteeCard, "en");
    expect(afterDispatch.refunded).toBe(reconBaseline.refunded + REFUND_CENTS);
    expect(afterDispatch.pending).toBe(reconBaseline.pending);
    expect(afterDispatch.refunded + afterDispatch.pending).toBe(
      paidBefore + REFUND_CENTS,
    );

    // ---- 造数：第二单 NZ$120 走到验收（应付 +12000，未结 Recovery
    //      10000 → 本次扣 min(10000, floor(12000/2)) = 6000）。----
    const job2 = await publishE2eJob(REQUESTER.id, JOB_TWO_TITLE);
    const assignment2 = await grabAndCheckIn(WORKER.id, job2.id);
    await submitEvidence(WORKER.id, assignment2.id);
    await acceptAssignment(REQUESTER.id, assignment2.id);

    // ---- 财务：第二批打款：弹窗按 previewPlan 现算（共享库里可能有别的
    //      Worker 的应付），本工人一行扣 NZ$60.00、实付 NZ$60.00。----
    await openOperatorPayouts(finance);
    const runButton2 = finance.getByRole("button", { name: "Run payout" });
    await expect(runButton2).toBeEnabled();
    const plan2 = await previewPlan();
    expect(
      plan2.lines.find((line) => line.workerId === WORKER.id),
    ).toEqual({ workerId: WORKER.id, payable: 12_000, recovered: 6_000, amount: 6_000 });
    const payoutsBefore2 = await repo.listPayouts();
    await runButton2.click();
    await expectConfirmDialog(finance.getByRole("dialog"), plan2);
    const payoutPost2 = recordPost(finance, "/operator/payouts");
    await finance
      .getByRole("dialog")
      .getByRole("button", {
        name: `Confirm payout ${formatNzd(plan2.payoutTotal, "en")}`,
      })
      .click();
    expect((await payoutPost2).status()).toBe(200);
    await expect(finance.getByRole("dialog")).toBeHidden();
    const created2 = (await repo.listPayouts()).filter(
      (payout) => !payoutsBefore2.some((before) => before.id === payout.id),
    );
    expect(created2).toHaveLength(1);
    const batch2 = created2[0]!;
    const lines2 = (await repo.getPayoutBatch(batch2.id))?.lines ?? [];
    expect(
      lines2.filter((line) => line.workerId === WORKER.id),
    ).toMatchObject([
      { accountName: BANK.accountName, amount: 6_000, recovered: 6_000 },
    ]);

    // ---- 历史行抽屉「Payout detail」：本工人一行 Paid / Recovered 各
    //      NZ$60.00、待转账（抽屉行按 worker id 摆，户名在批次明细页；
    //      批次明细页不显示扣回，扣回只在抽屉里）。----
    const historySection = finance.locator("section", {
      has: finance.getByRole("heading", { name: "Payout history" }),
    });
    const historyRow = historySection
      .getByRole("row")
      .filter({
        has: finance.locator(`a[href="/operator/payouts/${batch2.id}"]`),
      });
    await expect(historyRow).toHaveCount(1);
    await historyRow.click();
    const drawer = finance.getByRole("dialog");
    await expect(
      drawer.getByRole("heading", { name: "Payout detail" }),
    ).toBeVisible();
    const workerRow = drawer.getByRole("row").filter({ hasText: WORKER.id });
    await expect(workerRow).toHaveCount(1);
    await expect(workerRow.getByRole("cell")).toHaveText([
      WORKER.id,
      "NZ$60.00",
      "NZ$60.00",
      "Pending transfer",
    ]);
    // 抽屉是模态（showModal），开着会挡住侧栏——Esc 关掉再走后面的导航
    // （写法同 main-flow：Esc 关抽屉，抽屉里有「Close」按钮也行）。
    await finance.keyboard.press("Escape");
    await expect(drawer).toBeHidden();

    // ---- 扣回规则：50% 上限后库里剩 NZ$40.00 未扣。----
    expect(outstandingRecovery(await repo.listLedgerEntries(), WORKER.id)).toBe(
      4_000,
    );

    // ---- 财务：对账页 Recovery 组差异表本票数据差异 0（赔付 10000 =
    //      已扣回 6000 + 未结 4000）。----
    await openReconciliation(finance);
    const recoveryCard = finance
      .locator("main div.rounded-card")
      .filter({
        has: finance.getByRole("heading", { name: "Recovery", exact: true }),
      });
    await expect(recoveryCard).toHaveCount(1);
    await expect(
      recoveryCard.getByRole("table").locator("tbody tr td").last(),
    ).toHaveText(formatNzd(0, "en"));
    // Guarantee 组两列（#3335 之二）维持派发后的读数：第二单打款只动
    // PAYABLE / RECOVERY，不碰赔付分录。
    const afterSecondPayout = await guaranteeColumnCents(guaranteeCard, "en");
    expect(afterSecondPayout.refunded).toBe(afterDispatch.refunded);
    expect(afterSecondPayout.pending).toBe(afterDispatch.pending);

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
        // 截图是渲染检查点、不算流程步：按 refund-notification 的写法直载
        // 列表页（流程本体仍全程导航点击、装 forbidDirectNavigation）。
        // 本票那条完整文案在视口里，页头标题入镜。
        await shot.goto("/requester/notifications");
        const shotNotice = shot
          .getByRole("listitem")
          .first()
          .getByRole("button", { name: REFUND_NOTICE });
        await expect(shotNotice).toHaveCount(1);
        await takeShot(
          testInfo,
          `guarantee-refund-3040-${device.key}-notifications.png`,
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
        await expect(shot).toHaveURL(`/requester/jobs/${job1.id}`);
        const shotAmount = shot.getByText(REFUNDED_AMOUNT_TEXT, {
          exact: true,
        });
        await expect(shotAmount).toHaveCount(1);
        await expect(
          shot.getByText(REFUNDED_STATUS_TEXT, { exact: true }),
        ).toHaveCount(1);
        await takeShot(
          testInfo,
          `guarantee-refund-3040-${device.key}-job-detail.png`,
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
        // （这一页 xl: 1280 起才渲染表格，#1059），不能按行找，改点卡片
        // 里的标题链接进详情，再点页头「Funds ledger」到流水页。
        await shot.goto("/operator/jobs");
        const shotCardLink = shot.getByRole("link", {
          name: job1.title,
          exact: true,
        });
        await expect(shotCardLink).toHaveCount(1);
        await Promise.all([
          shot.waitForURL(new RegExp(`/operator/jobs/${job1.id}$`)),
          shotCardLink.click(),
        ]);
        const shotLedgerLink = shot.getByRole("link", {
          name: "Funds ledger",
          exact: true,
        });
        await expect(shotLedgerLink).toHaveCount(1);
        await Promise.all([
          shot.waitForURL(new RegExp(`/operator/jobs/${job1.id}/ledger$`)),
          shotLedgerLink.click(),
        ]);
        await expect(
          shot.getByRole("heading", { name: "Funds ledger", exact: true }),
        ).toBeVisible();
        // 「Guarantee payout」行金额格与 Totals 的「Refunded to requester」
        // 都在视口里；流水表在窄屏下横向可滚，先滚金额格进视口再截。
        const shotGuaranteeRow = ledgerRowOfType(shot, "Guarantee payout");
        await expect(shotGuaranteeRow).toHaveCount(1);
        const shotAmountCell = shotGuaranteeRow.getByRole("cell").nth(2);
        const shotRefundedTotal = shot
          .locator("main div.rounded-card")
          .filter({
            has: shot.getByRole("heading", { name: "Totals", exact: true }),
          })
          .locator("dl > div")
          .filter({ hasText: "Refunded to requester" })
          .locator("dd");
        await expect(shotRefundedTotal).toHaveText("NZ$100.00");
        // 只把「Guarantee payout」金额格滚进视口再截：流水表行多，合计卡
        // 在 iPhone 上未必与金额格同屏；两个金额行的横向不越界都单独断言。
        await takeShot(
          testInfo,
          `guarantee-refund-3040-${device.key}-funds-ledger.png`,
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
