// 质保超额报错显示剩余额度走通检查（#3447，质保显示补漏 3/3）：照父议题
// #3378 的 Scenario 把两处超额报错从运营导航入口各走一遍，并验证另派工人
// 的 Earnings 返修费行。
//
// 造数（发布、抢单、验收、质保、另派、返修提交、确认、发起 Dispute）走
// 真实命令层；页面只走两处报错：财务在 Claim2 详情页另派 90.01（超累计
// 上限，剩余 120.00 − 30.00 = NZ$90.00）→ 返修费字段下显示带金额的
// feeOverCap 文案、Claim 仍是 Refused；普通运营在 Dispute 证据页提交
// 90.01 退款裁决 → 金额字段下显示带金额的 amountOverCap 文案、表单回显
// 退款与 90.01、页面不出「待财务确认」、账本一条不增。最后另派工人打开
// Earnings，「Funds by assignment」里这张单的分项「Repair fee NZ$30.00」。
//
// 截图两张：另派报错 1440×900、裁决报错 iPhone 15（393×852@DPR3），挂成
// 附件供 PR 的 Browser check 引用。手机上下文复用桌面会话的 storageState
//（login 的发码有 60 秒限频，每个账号只登录一次；写法同
// warranty-dispute-walkthrough 复用会话的无 JS 上下文）。
//
// 文件名以 warranty- 开头、按字母序排在 warranty-notifications 之后、
// warranty-walkthrough 之前（workers: 1 串行）：留下的 Claim2（refused）
// 与未结案 Dispute 都按本单标题定位，不碰别的用例的全局断言；不跑打款，
// 留下的 PAYABLE 不进任何后续用例的合计断言。
import {
  expect,
  test,
  type Browser,
  type BrowserContext,
  type Locator,
  type Page,
  type TestInfo,
} from "@playwright/test";

import { pngSize } from "./support/job-map";
import { cardOf, cell, rowsOf } from "./support/detail-rows";
import { repo, warrantyClaims } from "./support/db";
import {
  acceptAssignment,
  grabAndCheckIn,
  publishE2eJob,
  raiseE2eWarrantyDisputeWithPhoto,
  raiseWarrantyClaim,
  refuseWarrantyClaim,
  submitEvidence,
} from "./support/flow";
import { login } from "./support/login";
import {
  clickNav,
  forbidDirectNavigation,
  waitForHydration,
} from "./support/navigation";

const DESKTOP = { width: 1280, height: 800 } as const;
const OPERATOR_WIDE = { width: 1440, height: 900 } as const;
const IPHONE_15 = { width: 393, height: 852 } as const;
const IPHONE_15_DPR = 3;

// 本票账号：手机号用 330–334 段（全仓没人用），不占用共用种子账号。
const REQUESTER = {
  id: "requester-3447",
  phone: "+64210000330",
  role: "requester",
} as const;
const ORIGINAL_WORKER = {
  id: "worker-3447-original",
  phone: "+64210000331",
  role: "worker",
} as const;
const REPAIR_WORKER = {
  id: "worker-3447-repair",
  phone: "+64210000332",
  role: "worker",
} as const;
const GENERAL = {
  id: "operator-3447-general",
  phone: "+64210000333",
  role: "operator",
  operatorPermission: "general",
} as const;
const FINANCE = {
  id: "operator-3447-finance",
  phone: "+64210000334",
  role: "operator",
  operatorPermission: "finance",
} as const;

// 标题整套 e2e 唯一：Claim 队列与 Dispute 列表都按它定位。
const JOB_TITLE = "E2E warranty overcap walkthrough job";
const CLAIM_ONE = "The deck railing wobbles after the repair.";
const CLAIM_TWO = "The deck paint is peeling again.";
const DISPUTE_STATEMENT = "Worker only tightened one bolt.";

// 剩余额度：Job 价格 NZ$120（publishE2eJob 固定 12000），确认第一张
// Claim 的另派返修费占 NZ$30.00；超累计上限提交 90.01 → 剩余 NZ$90.00。
const OVER_AMOUNT = "90.01";
const REMAINING_TEXT = "NZ$90.00";
const ASSIGN_OVER_CAP_NOTE = `The repair fee exceeds the remaining Guarantee allowance of ${REMAINING_TEXT} for this job. Enter a smaller fee and submit again.`;
const VERDICT_OVER_CAP_NOTE = `The refund amount exceeds the remaining Guarantee allowance of ${REMAINING_TEXT} for this job. Enter a smaller amount and submit again.`;

type Viewport = { width: number; height: number };

/** Operator / Worker：窄屏（lg 以下）侧栏收起，先点 ☰ 展开；宽屏没有这个
 *  按钮（写法照 fee-rates-scenario 的 expandSidebar）。iPhone 视口整页跳转
 *  后侧栏回到收起态，所以每次点导航前都要走一遍。 */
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

/** 视口截图：先等报错文字进视口再截，按视口与 DPR 断言物理像素，挂成
 *  附件（写法同 distance-and-ban-display 的 shotAtDevice、
 *  warranty-guarantee-refund-walkthrough 的 takeShot；1440×900 照
 *  operator-audit-log-walkthrough）。 */
async function shot(
  testInfo: TestInfo,
  page: Page,
  name: string,
  viewport: Viewport,
  dpr: number,
  focus: Locator,
): Promise<void> {
  const file = testInfo.outputPath(name);
  await focus.scrollIntoViewIfNeeded();
  await expect(focus).toBeInViewport();
  await page.screenshot({ path: file });
  const size = await pngSize(file);
  expect(size.width, name).toBe(Math.round(viewport.width * dpr));
  expect(size.height, name).toBe(Math.round(viewport.height * dpr));
  await testInfo.attach(name.replace(/\.png$/, ""), {
    path: file,
    contentType: "image/png",
  });
}

test(
  "照 #3378 Scenario 走质保超额报错：财务另派 90.01 与普通运营提交 90.01 裁决都显示剩余 NZ$90.00、账本不变，另派工人 Earnings 有返修费行（#3447）",
  async ({ browser }, testInfo) => {
    test.setTimeout(420_000);
    const contexts: BrowserContext[] = [];
    const open = async (options: Parameters<Browser["newContext"]>[0]) => {
      const context = await browser.newContext(options);
      contexts.push(context);
      return context;
    };

    // ---- 造数：账号与第一单走到验收（真实命令层）。----
    for (const user of [REQUESTER, ORIGINAL_WORKER, REPAIR_WORKER, GENERAL, FINANCE]) {
      await repo.createUser(user);
    }
    const job = await publishE2eJob(REQUESTER.id, JOB_TITLE);
    const assignment = await grabAndCheckIn(ORIGINAL_WORKER.id, job.id);
    await submitEvidence(ORIGINAL_WORKER.id, assignment.id);
    await acceptAssignment(REQUESTER.id, assignment.id);

    // ---- Claim1：拒绝 → 财务另派返修费 NZ$30.00 → 返修 Worker 提交 →
    //      发单方确认：账本恰好两条——GUARANTEE→PAYABLE 3000 与原 Worker
    //      的等额 RECOVERY→GUARANTEE（ADR 0004 边界 3）。----
    const claim1 = await raiseWarrantyClaim(
      REQUESTER.id,
      assignment.id,
      CLAIM_ONE,
    );
    await refuseWarrantyClaim(ORIGINAL_WORKER.id, claim1.id);
    await warrantyClaims().assignRepair(
      FINANCE.id,
      claim1.id,
      REPAIR_WORKER.id,
      "30.00",
    );
    await warrantyClaims().submitAssignedRepair(REPAIR_WORKER.id, claim1.id);
    await warrantyClaims().confirm(REQUESTER.id, claim1.id);
    const claim1Entries = (await repo.listLedgerEntries())
      .filter((entry) => entry.memo.includes(claim1.id))
      .map((entry) => ({
        from: entry.from,
        to: entry.to,
        amount: entry.amount,
      }));
    expect(claim1Entries).toHaveLength(2);
    expect(claim1Entries).toEqual(
      expect.arrayContaining([
        { from: "GUARANTEE", to: `PAYABLE:${REPAIR_WORKER.id}`, amount: 3_000 },
        { from: `RECOVERY:${ORIGINAL_WORKER.id}`, to: "GUARANTEE", amount: 3_000 },
      ]),
    );

    // ---- Claim2：同一张单再发起并拒绝（Claim1 已 closed，#1698 不挡；
    //      它留给下面的超额报错与 Dispute）。----
    const claim2 = await raiseWarrantyClaim(
      REQUESTER.id,
      assignment.id,
      CLAIM_TWO,
    );
    await refuseWarrantyClaim(ORIGINAL_WORKER.id, claim2.id);

    try {
      // ---- 财务：Claim 队列 → Claim2 详情 → 另派 90.01 超累计上限：
      //      返修费字段下显示带剩余 NZ$90.00 的文案，Claim 仍是 Refused。----
      const financeContext = await open({ viewport: OPERATOR_WIDE });
      const finance = await financeContext.newPage();
      await login(finance, FINANCE.phone, "/");
      forbidDirectNavigation(finance);
      await expandSidebar(finance);
      await clickNav(finance, /^Operator main navigation$/, /Warranty claims/);
      await expect(finance).toHaveURL(/\/operator\/warranty-claims$/);
      // 默认队列不含 closed：按标题恰好一行，就是 refused 的 Claim2。
      const claimRow = finance.getByRole("row").filter({ hasText: JOB_TITLE });
      await expect(claimRow).toHaveCount(1);
      await Promise.all([
        finance.waitForURL(new RegExp(`/operator/warranty-claims/${claim2.id}$`)),
        claimRow.getByRole("link", { name: JOB_TITLE, exact: true }).click(),
      ]);
      await finance.getByLabel("Worker id", { exact: true }).fill(REPAIR_WORKER.id);
      await finance.getByLabel("Repair fee (NZD)", { exact: true }).fill(OVER_AMOUNT);
      await finance
        .getByRole("button", { name: "Reassign", exact: true })
        .click();
      const assignError = finance.getByText(ASSIGN_OVER_CAP_NOTE);
      await expect(assignError).toBeVisible();
      const claimRows = rowsOf(cardOf(finance, "Claim"));
      await expect(cell(claimRows, "Status")).toHaveText(/^Refused$/);
      // 表单还在、没有多出返修单卡（另派被拒，什么都不落）。
      await expect(cardOf(finance, "Reassign repair")).toHaveCount(1);
      await expect(cardOf(finance, "Reassigned repair")).toHaveCount(0);
      await shot(
        testInfo,
        finance,
        "assign-overcap-1440x900.png",
        OPERATOR_WIDE,
        1,
        assignError,
      );

      // ---- 普通运营：Dispute 列表 → 证据页提交 90.01 退款裁决超累计
      //      上限：金额字段下显示带剩余 NZ$90.00 的文案、表单回显退款与
      //      90.01、页面不出「待财务确认」、账本一条不增。----
      await raiseE2eWarrantyDisputeWithPhoto(
        REQUESTER.id,
        claim2.id,
        DISPUTE_STATEMENT,
      );
      const evidenceUrl = `/operator/disputes/warranty/${claim2.id}`;
      const generalContext = await open({ viewport: DESKTOP });
      const general = await generalContext.newPage();
      await login(general, GENERAL.phone, "/");
      forbidDirectNavigation(general);
      await expandSidebar(general);
      await clickNav(general, /^Operator main navigation$/, /^Dispute$/);
      await expect(general).toHaveURL(/\/operator\/disputes$/);
      const disputeRow = general.getByRole("row").filter({ hasText: JOB_TITLE });
      await expect(disputeRow).toHaveCount(1);
      await Promise.all([
        general.waitForURL(new RegExp(`${evidenceUrl}$`)),
        disputeRow.getByRole("link", { name: JOB_TITLE, exact: true }).click(),
      ]);

      const ledgerBefore = await repo.listLedgerEntries();
      const verdictForm = general.getByTestId("warranty-verdict-form");
      await expect(verdictForm).toHaveCount(1);
      await verdictForm.getByRole("radio", { name: "Refund" }).check();
      await verdictForm
        .getByRole("textbox", { name: "Refund amount (NZD)" })
        .fill(OVER_AMOUNT);
      await verdictForm.getByRole("button", { name: "Submit ruling" }).click();
      const verdictError = general.getByText(VERDICT_OVER_CAP_NOTE);
      await expect(verdictError).toBeVisible();
      // 回显与「没有进待财务确认」：表单还在（进了待确认表单会消失）、
      // 退款还选中、金额还是 90.01。
      await expect(verdictForm).toHaveCount(1);
      await expect(
        verdictForm.getByRole("radio", { name: "Refund" }),
      ).toBeChecked();
      await expect(
        verdictForm.getByRole("textbox", { name: "Refund amount (NZD)" }),
      ).toHaveValue(OVER_AMOUNT);
      await expect(
        general.getByText("Pending finance confirmation"),
      ).toHaveCount(0);
      // 不写账：提交被拒前后全库账本一条不差（amountOverCap 只是显示）。
      expect(await repo.listLedgerEntries()).toEqual(ledgerBefore);

      // ---- iPhone 15 视口（393×852@DPR3）：复用同一会话的 storageState
      //      （每账号只登录一次），再提交一次同样的裁决，截金额字段报错。----
      const mobileContext = await open({
        viewport: IPHONE_15,
        deviceScaleFactor: IPHONE_15_DPR,
        storageState: await generalContext.storageState(),
      });
      const mobile = await mobileContext.newPage();
      await mobile.goto("/");
      forbidDirectNavigation(mobile);
      await expandSidebar(mobile);
      await clickNav(mobile, /^Operator main navigation$/, /^Dispute$/);
      await expect(mobile).toHaveURL(/\/operator\/disputes$/);
      const mobileRow = mobile.getByRole("row").filter({ hasText: JOB_TITLE });
      await expect(mobileRow).toHaveCount(1);
      await Promise.all([
        mobile.waitForURL(new RegExp(`${evidenceUrl}$`)),
        mobileRow.getByRole("link", { name: JOB_TITLE, exact: true }).click(),
      ]);
      const mobileForm = mobile.getByTestId("warranty-verdict-form");
      await expect(mobileForm).toHaveCount(1);
      await mobileForm.getByRole("radio", { name: "Refund" }).check();
      await mobileForm
        .getByRole("textbox", { name: "Refund amount (NZD)" })
        .fill(OVER_AMOUNT);
      await mobileForm.getByRole("button", { name: "Submit ruling" }).click();
      const mobileError = mobile.getByText(VERDICT_OVER_CAP_NOTE);
      await expect(mobileError).toBeVisible();
      await shot(
        testInfo,
        mobile,
        "verdict-overcap-iphone15.png",
        IPHONE_15,
        IPHONE_15_DPR,
        mobileError,
      );

      // ---- 另派工人：Earnings 的「Funds by assignment」这张单一行，
      //      分项「Repair fee NZ$30.00」（写法照 main-flow #3446）。----
      const workerContext = await open({ viewport: DESKTOP });
      const repairWorker = await workerContext.newPage();
      await login(repairWorker, REPAIR_WORKER.phone, "/");
      forbidDirectNavigation(repairWorker);
      await expandSidebar(repairWorker);
      await clickNav(repairWorker, /^Worker main navigation$/, /^Earnings$/);
      await expect(repairWorker).toHaveURL(/\/worker\/earnings$/);
      await waitForHydration(repairWorker);
      const funds = repairWorker.locator("section", {
        has: repairWorker.getByRole("heading", {
          name: "Funds by assignment",
        }),
      });
      const earningsRow = funds
        .locator("tbody tr")
        .filter({
          has: repairWorker.getByRole("cell", { name: JOB_TITLE, exact: true }),
        });
      await expect(earningsRow).toHaveCount(1);
      const amountCell = earningsRow.getByRole("cell").nth(1);
      await expect(
        amountCell.locator("div > div").filter({ hasText: "Repair fee" }),
      ).toHaveText("Repair fee NZ$30.00");
      await expect(
        earningsRow.getByText("Repair fee", { exact: true }),
      ).toBeVisible();
    } finally {
      for (const context of contexts) {
        await context.close();
      }
    }
  },
);
