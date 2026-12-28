// 质保期 Dispute 走通检查（#2027，#1336 拆 3/3）：照父票 Scenario 把两条
// 入口各走一遍，进同一张只读证据页 /operator/disputes/warranty/<claimId>。
// 入口一：侧栏「Warranty claims」→ Claim 队列 → 打开有 Dispute 的 Claim
// 详情 →「View dispute」；入口二：侧栏「Dispute」→ 列表「阶段」列显示
// Warranty 的那一行（按本用例的 Job 标题定位——共享库里还有 #2025、#2026
// 等用例留下的未结案 Dispute，不能只找「Warranty」）。除登录（/login）外
// 全程只用导航和页面点击：登录后把 page.goto 换成直接抛错的函数。
//
// 自成一个文件，不并进 main-flow：那边 #2026 的用例已覆盖入口一的大部分，
// 但没断言照片；这里重写造数（真实命令层，同款夹具换手机号和 Job 标题），
// 另造一条 Acceptance 阶段的 Dispute（两次打回），列表里两类行都在、
// 「阶段」列一个 Acceptance 一个 Warranty。造数留下的行不清理（与
// #2025 / #2026 同口径），本文件按字母序排在 main-flow 之后、也不影响
// 后面的用例（没有别的文件按行数断言 Dispute 列表）。
import { expect, test, type Page } from "@playwright/test";

import { cardOf, cell, rowsOf } from "./support/detail-rows";
import {
  acceptAssignment,
  grabAndCheckIn,
  publishE2eJob,
  raiseE2eWarrantyDisputeWithPhoto,
  raiseWarrantyClaim,
  refuseWarrantyClaim,
  rejectOnce,
  submitEvidence,
} from "./support/flow";
import { pool, repo, warrantyClaims } from "./support/db";
import { login } from "./support/login";
import { clickNav, forbidDirectNavigation } from "./support/navigation";

const OPERATOR_NAV = "Operator main navigation";
// 本文件独有的账号（#2027）：Worker 不登录（造数走夹具），只有 Operator
// 登录一次。第一个用例用 199 / 200；第二个用例（#2137）用 203 / 204——
// 201 / 202 已被 auto-grab-scenario.spec.ts 占用，整套 e2e 一起跑会撞号。
const WORKER_PHONE = "+64210000199";
const OPERATOR_PHONE = "+64210000200";
const VERDICT_WORKER_PHONE = "+64210000203";
const VERDICT_OPERATOR_PHONE = "+64210000204";
// 第三个用例（#2138）：Worker 不登录；普通运营提交裁决，另一位财务确认。
const CONFIRM_WORKER_PHONE = "+64210000205";
const CONFIRM_GENERAL_PHONE = "+64210000206";
const CONFIRM_FINANCE_PHONE = "+64210000207";
// 第四个用例（#2109）：照 #1338 Scenario 从 Dispute 列表入口走完整个裁决。
const SCENARIO_WORKER_PHONE = "+64210000208";
const SCENARIO_GENERAL_PHONE = "+64210000209";
const SCENARIO_FINANCE_PHONE = "+64210000210";
// 第五个用例（#2145）：确认按钮只在可确认时出现。
const BLOCKED_WORKER_PHONE = "+64210000211";
const BLOCKED_GENERAL_PHONE = "+64210000212";
const BLOCKED_FINANCE_PHONE = "+64210000213";
// 第六个用例（#3185 2/2）：页面开着时裁决被驳回并重新提交，旧页面确认
// 409 冲突。
const STALE_WORKER_PHONE = "+64210000223";
const STALE_GENERAL_PHONE = "+64210000224";
const STALE_FINANCE_PHONE = "+64210000225";

test.describe.serial("质保期 Dispute 走通检查（#2027）", () => {
  let generalPage: Page | undefined;

  test.afterAll(async () => {
    await generalPage?.context().close();
  });

  test("普通运营从两条入口走到质保期 Dispute 证据页：Claim 队列点「View dispute」、Dispute 列表点 Warranty 行；列表两类行都在、阶段列分开（#2027）", async ({
    browser,
  }) => {
    // ---- 造数（真实命令层，同 main-flow #2026 的用例）：----
    const worker = await repo.createUser({
      phone: WORKER_PHONE,
      role: "worker",
    });
    // 入口一的 Claim：验收 → 发起 Claim → 原 Worker 拒绝 → Requester 带
    // 1 张照片发起质保期 Dispute。
    const warrantyTitle = "E2E warranty dispute walkthrough";
    const claimDescription = "The deck railing came loose once more";
    const disputeStatement = "Refused to re-secure the railing.";
    const job = await publishE2eJob("requester-1", warrantyTitle);
    const assignment = await grabAndCheckIn(worker.id, job.id);
    await submitEvidence(worker.id, assignment.id);
    await acceptAssignment("requester-1", assignment.id);
    const claim = await raiseWarrantyClaim(
      "requester-1",
      assignment.id,
      claimDescription,
    );
    await refuseWarrantyClaim(worker.id, claim.id);
    const dispute = await raiseE2eWarrantyDisputeWithPhoto(
      "requester-1",
      claim.id,
      disputeStatement,
    );
    // 列表里的 Acceptance 行：第二张 Job 两次打回自动进 disputed（没有
    // Dispute 记录）。标题不同，列表按标题断言才不会命中两行。
    const acceptanceTitle = "E2E acceptance dispute walkthrough";
    const acceptanceJob = await publishE2eJob("requester-1", acceptanceTitle);
    const acceptance = await grabAndCheckIn(worker.id, acceptanceJob.id);
    await submitEvidence(worker.id, acceptance.id);
    await rejectOnce("requester-1", acceptance.id);
    await submitEvidence(worker.id, acceptance.id);
    await rejectOnce("requester-1", acceptance.id);

    // 普通运营（general 档，ADR 0006：非资金功能不区分档位）。
    await repo.createUser({
      phone: OPERATOR_PHONE,
      role: "operator",
      operatorPermission: "general",
    });
    const context = await browser.newContext();
    const page = await context.newPage();
    generalPage = page;
    await login(page, OPERATOR_PHONE, "/operator/categories");
    forbidDirectNavigation(page);

    // ---- 入口一：侧栏「Warranty claims」→ 队列 → Claim 详情 →
    // 「View dispute」→ 证据页。----
    await clickNav(page, new RegExp(OPERATOR_NAV), /Warranty claims/);
    await expect(page).toHaveURL(/\/operator\/warranty-claims$/);
    await page.getByRole("link", { name: warrantyTitle, exact: true }).click();
    await expect(page).toHaveURL(
      new RegExp(`/operator/warranty-claims/${claim.id}$`),
    );
    const claimCard = cardOf(page, "Claim");
    await expect(claimCard).toHaveCount(1);
    const viewDispute = claimCard.getByRole("link", {
      name: "View dispute",
      exact: true,
    });
    await expect(viewDispute).toHaveAttribute(
      "href",
      `/operator/disputes/warranty/${claim.id}`,
    );
    await viewDispute.click();
    await expect(page).toHaveURL(
      new RegExp(`/operator/disputes/warranty/${claim.id}$`),
    );
    await expectEvidence(page, claimDescription, disputeStatement, dispute);

    // ---- 入口二：侧栏「Dispute」→ 列表 → Warranty 行 → 同一张证据页。
    // 全程不再输网址。----
    await clickNav(page, new RegExp(OPERATOR_NAV), /^Dispute$/);
    await expect(page).toHaveURL(/\/operator\/disputes$/);

    // 「阶段」列表头；两类行都在：本用例的 Acceptance 行与 Warranty 行
    //（别的用例留下的 Warranty 行可能还有，按 Job 标题定位）。
    await expect(
      page.getByRole("columnheader", { name: "Stage", exact: true }),
    ).toHaveCount(1);
    const acceptanceRow = page
      .getByRole("row")
      .filter({ hasText: acceptanceTitle });
    await expect(acceptanceRow).toHaveCount(1);
    await expect(
      acceptanceRow.getByText("Acceptance", { exact: true }),
    ).toBeVisible();
    await expect(
      acceptanceRow.getByRole("link", { name: acceptanceTitle, exact: true }),
    ).toHaveAttribute("href", `/operator/disputes/${acceptance.id}`);
    const warrantyRow = page
      .getByRole("row")
      .filter({ hasText: warrantyTitle });
    await expect(warrantyRow).toHaveCount(1);
    await expect(
      warrantyRow.getByText("Warranty", { exact: true }),
    ).toBeVisible();
    // 质保行不查 Claim，状态列是「—」；来源列（#1351）对质保行也是「—」。
    const warrantyCells = warrantyRow.getByRole("cell");
    await expect(warrantyCells.nth(2)).toHaveText("—");
    await expect(warrantyCells.nth(3)).toHaveText("—");

    await warrantyRow
      .getByRole("link", { name: warrantyTitle, exact: true })
      .click();
    await expect(page).toHaveURL(
      new RegExp(`/operator/disputes/warranty/${claim.id}$`),
    );
    // 同一张证据页：同样的三项断言。
    await expectEvidence(page, claimDescription, disputeStatement, dispute);

    // 回列表点 Acceptance 行：到验收阶段的证据页。
    await clickNav(page, new RegExp(OPERATOR_NAV), /^Dispute$/);
    await expect(page).toHaveURL(/\/operator\/disputes$/);
    await acceptanceRow
      .getByRole("link", { name: acceptanceTitle, exact: true })
      .click();
    await expect(page).toHaveURL(
      new RegExp(`/operator/disputes/${acceptance.id}$`),
    );
    // 验收阶段证据页的 h1 是 Job 标题（#1211 的页面按 Assignment 拼标题），
    // 「Dispute evidence」只在浏览器标签的 metaTitle 里，不是 heading。
    await expect(
      page.getByRole("heading", {
        level: 1,
        name: acceptanceTitle,
        exact: true,
      }),
    ).toBeVisible();
  });

  // #2108 拆 5c-1：裁决表单不开 JS 也可用。造数同上一个用例的夹具，换
  // 手机号和 Job 标题；关掉 JS 的 context 靠 storageState 带会话（login
  // 辅助走 page.evaluate，无 JS 下用不了，写法同 main-flow #1613 的无 JS
  // 用例）。整页 POST：金额填 abc 提交后页面是 400 的响应重渲染——退款
  // 仍选中、金额回显 abc、错误挂在金额框上、记录没写；改填 10.00 再提交
  // 后区块显示待财务确认与 NZ$10.00，表单收起。
  test("不开 JS 提交裁决：金额框服务端渲染就有、不带 required；金额 abc 提交回显种类与金额并报金额错误、记录不变；改填 10.00 提交后待财务确认 NZ$10.00、表单收起（#2108 拆 5c-1）", async ({
    browser,
  }) => {
    const worker = await repo.createUser({
      phone: VERDICT_WORKER_PHONE,
      role: "worker",
    });
    const verdictTitle = "E2E warranty verdict without JS";
    const job = await publishE2eJob("requester-1", verdictTitle);
    const assignment = await grabAndCheckIn(worker.id, job.id);
    await submitEvidence(worker.id, assignment.id);
    await acceptAssignment("requester-1", assignment.id);
    const claim = await raiseWarrantyClaim(
      "requester-1",
      assignment.id,
      "The gate latch came loose again",
    );
    await refuseWarrantyClaim(worker.id, claim.id);
    await raiseE2eWarrantyDisputeWithPhoto(
      "requester-1",
      claim.id,
      "Latch still broken after the repair visit.",
    );
    await repo.createUser({
      phone: VERDICT_OPERATOR_PHONE,
      role: "operator",
      operatorPermission: "general",
    });

    // 登录要靠 page.evaluate（无 JS 下用不了）：先在带 JS 的 context 登录，
    // 再把会话 storageState 带进关掉 JS 的 context（写法同 main-flow
    // #1613 的无 JS 用例）。
    const loginContext = await browser.newContext({
      baseURL: process.env.E2E_BASE_URL,
    });
    try {
      const loginPage = await loginContext.newPage();
      await login(
        loginPage,
        VERDICT_OPERATOR_PHONE,
        `/operator/disputes/warranty/${claim.id}`,
      );
      const noJsContext = await browser.newContext({
        baseURL: process.env.E2E_BASE_URL,
        javaScriptEnabled: false,
        storageState: await loginPage.context().storageState(),
      });
      try {
        const noJs = await noJsContext.newPage();
        const response = await noJs.goto(
          `/operator/disputes/warranty/${claim.id}`,
        );
        expect(response?.status()).toBe(200);
        const form = noJs.getByTestId("warranty-verdict-form");
        await expect(form).toHaveCount(1);
        const refund = form.getByRole("radio", { name: "Refund" });
        const reject = form.getByRole("radio", { name: "Reject" });
        const amount = form.getByRole("textbox", {
          name: "Refund amount (NZD)",
        });
        // 不开 JS：服务端渲染的 HTML 里金额框就在、不带 required（选
        // 「驳回」提交不被浏览器校验挡住）；radio 默认都不选。
        await expect(amount).toBeVisible();
        await expect(amount).not.toHaveAttribute("required");
        await expect(refund).not.toBeChecked();
        await expect(reject).not.toBeChecked();

        // 选「退款」、金额填 abc 整页提交：回到本页（400 响应），退款
        // 仍是选中状态、金额框里是 abc、错误挂在金额框上；裁决区块仍是
        // Not ruled（记录没写）。
        await refund.check();
        await amount.fill("abc");
        await form.getByRole("button", { name: "Submit ruling" }).click();
        await expect(noJs).toHaveURL(
          new RegExp(`/operator/disputes/warranty/${claim.id}$`),
        );
        await expect(refund).toBeChecked();
        await expect(reject).not.toBeChecked();
        await expect(amount).toHaveValue("abc");
        await expect(amount).toHaveAttribute("aria-invalid", "true");
        await expect(
          form.getByText(
            "Enter a refund amount above NZ$0 and no more than the remaining Guarantee allowance for this job (refunds already paid and repair fees are deducted).",
          ),
        ).toBeVisible();
        const verdictRows = rowsOf(cardOf(noJs, "Ruling status"));
        await expect(cell(verdictRows, "Status")).toHaveText(/^Not ruled$/);

        // 改填 10.00 再整页提交：区块显示待财务确认、Refund、NZ$10.00，
        // 表单不再出现。
        await amount.fill("10.00");
        await form.getByRole("button", { name: "Submit ruling" }).click();
        await expect(noJs).toHaveURL(
          new RegExp(`/operator/disputes/warranty/${claim.id}$`),
        );
        await expect(cell(verdictRows, "Status")).toHaveText(
          /^Pending finance confirmation$/,
        );
        await expect(cell(verdictRows, "Ruling")).toHaveText(/^Refund$/);
        await expect(cell(verdictRows, "Refund amount")).toHaveText(
          /^NZ\$10\.00$/,
        );
        await expect(form).toHaveCount(0);
      } finally {
        await noJsContext.close();
      }
    } finally {
      await loginContext.close();
    }
  });

  // #2108 拆 5c-2（#2138 Browser check）：普通运营提交退款 10.00 后看不到
  // 「Confirm ruling」按钮（只看到「须由另一位财务确认」的提示）；换财务
  // 打开同一页有按钮，点了回本页、区块变 Resolved、按钮消失；账本多两条
  // Guarantee 分录（GUARANTEE → REQUESTER、RECOVERY:<w> → GUARANTEE），
  // Claim 变 guaranteed。
  test("普通运营提交退款后看不到确认按钮；财务点「Confirm ruling」后区块变 Resolved、按钮消失，账本多两条 Guarantee 分录、Claim 变 guaranteed（#2138）", async ({
    browser,
  }) => {
    const worker = await repo.createUser({
      phone: CONFIRM_WORKER_PHONE,
      role: "worker",
    });
    const job = await publishE2eJob(
      "requester-1",
      "E2E warranty verdict confirmation",
    );
    const assignment = await grabAndCheckIn(worker.id, job.id);
    await submitEvidence(worker.id, assignment.id);
    await acceptAssignment("requester-1", assignment.id);
    const claim = await raiseWarrantyClaim(
      "requester-1",
      assignment.id,
      "The fence gate hinge broke again",
    );
    await refuseWarrantyClaim(worker.id, claim.id);
    await raiseE2eWarrantyDisputeWithPhoto(
      "requester-1",
      claim.id,
      "Worker refused to come back and fix the hinge.",
    );
    await repo.createUser({
      phone: CONFIRM_GENERAL_PHONE,
      role: "operator",
      operatorPermission: "general",
    });
    const finance = await repo.createUser({
      phone: CONFIRM_FINANCE_PHONE,
      role: "operator",
      operatorPermission: "finance",
    });
    const evidenceUrl = `/operator/disputes/warranty/${claim.id}`;

    // ---- 普通运营：提交退款 10.00 → 待财务确认，没有确认按钮。----
    const generalContext = await browser.newContext();
    try {
      const general = await generalContext.newPage();
      await login(general, CONFIRM_GENERAL_PHONE, evidenceUrl);
      const form = general.getByTestId("warranty-verdict-form");
      await form.getByRole("radio", { name: "Refund" }).check();
      await form
        .getByRole("textbox", { name: "Refund amount (NZD)" })
        .fill("10.00");
      await form.getByRole("button", { name: "Submit ruling" }).click();
      const rows = rowsOf(cardOf(general, "Ruling status"));
      await expect(cell(rows, "Status")).toHaveText(
        /^Pending finance confirmation$/,
      );
      await expect(cell(rows, "Refund amount")).toHaveText(/^NZ\$10\.00$/);
      // 提交人本人只看到提示；按钮和确认表单都不在。
      await expect(
        general.getByText(
          "A ruling you submitted must be confirmed by another finance operator.",
        ),
      ).toBeVisible();
      await expect(
        general.getByRole("button", { name: "Confirm ruling" }),
      ).toHaveCount(0);
      await expect(general.getByTestId("warranty-verdict-confirm")).toHaveCount(
        0,
      );
    } finally {
      await generalContext.close();
    }

    // ---- 财务：同一页有按钮，点了回本页、Resolved、按钮消失。----
    const ledgerBefore = (await repo.listLedgerEntries()).length;
    const financeContext = await browser.newContext();
    try {
      const page = await financeContext.newPage();
      await login(page, CONFIRM_FINANCE_PHONE, evidenceUrl);
      const rows = rowsOf(cardOf(page, "Ruling status"));
      await expect(cell(rows, "Status")).toHaveText(
        /^Pending finance confirmation$/,
      );
      const confirm = page.getByRole("button", { name: "Confirm ruling" });
      await expect(confirm).toBeVisible();
      await confirm.click();
      await expect(page).toHaveURL(new RegExp(`${evidenceUrl}$`));
      await expect(cell(rows, "Status")).toHaveText(/^Resolved$/);
      await expect(cell(rows, "Ruling")).toHaveText(/^Refund$/);
      await expect(confirm).toHaveCount(0);
      await expect(page.getByTestId("warranty-verdict-confirm")).toHaveCount(0);
    } finally {
      await financeContext.close();
    }

    // 账本多两条 Guarantee 分录，Claim 变 guaranteed，记下确认人。
    const entries = await repo.listLedgerEntries();
    expect(entries.length).toBe(ledgerBefore + 2);
    // 两条分录的 memo 都带 claim id（写法见 app/core/warranty-claim.ts）。
    const added = entries
      .filter((e) => e.memo.includes(claim.id))
      .map((e) => ({
      from: e.from,
      to: e.to,
      amount: e.amount,
    }));
    expect(added).toHaveLength(2);
    expect(added).toEqual(
      expect.arrayContaining([
        { from: "GUARANTEE", to: "REQUESTER:requester-1", amount: 1000 },
        { from: `RECOVERY:${worker.id}`, to: "GUARANTEE", amount: 1000 },
      ]),
    );
    const { rows: disputeRows } = await pool.query<{
      confirmed_by: string | null;
      resolved_at: Date | null;
      status: string;
    }>(
      `select d.confirmed_by, d.resolved_at, c.status
         from warranty_disputes d join warranty_claims c on c.id = d.claim_id
        where d.claim_id = $1`,
      [claim.id],
    );
    expect(disputeRows).toHaveLength(1);
    expect(disputeRows[0].confirmed_by).toBe(finance.id);
    expect(disputeRows[0].resolved_at).not.toBeNull();
    expect(disputeRows[0].status).toBe("guaranteed");
  });

  // #1338 Scenario 走通（#2109）：普通运营从侧栏「Dispute」→ 列表的
  // Warranty 行进证据页，提交退款 10.00 → 待财务确认、NZ$10.00、表单
  // 消失、没有「Confirm ruling」；财务同样从列表进同一页点确认 →
  // Resolved，Claim 状态行显示 guaranteed 的文案（与 Requester 页面的
  // requester.jobDetail.warranty.status.guaranteed 一致），库里 Claim 为
  // guaranteed。四眼原则：提交人与确认人是两个账号。自己造一条
  // Dispute，不依赖前面用例的数据。登录后禁止直接输网址。
  test("照 #1338 Scenario 从 Dispute 列表走完：普通运营提交退款 10.00 后待财务确认、表单消失、没有确认按钮；财务确认后 Resolved、Claim 状态显示 guaranteed（#2109）", async ({
    browser,
  }) => {
    const worker = await repo.createUser({
      phone: SCENARIO_WORKER_PHONE,
      role: "worker",
    });
    const title = "E2E warranty dispute scenario";
    const job = await publishE2eJob("requester-1", title);
    const assignment = await grabAndCheckIn(worker.id, job.id);
    await submitEvidence(worker.id, assignment.id);
    await acceptAssignment("requester-1", assignment.id);
    const claim = await raiseWarrantyClaim(
      "requester-1",
      assignment.id,
      "The shower door seal is leaking again",
    );
    await refuseWarrantyClaim(worker.id, claim.id);
    await raiseE2eWarrantyDisputeWithPhoto(
      "requester-1",
      claim.id,
      "Worker refused to reseal the shower door.",
    );
    await repo.createUser({
      phone: SCENARIO_GENERAL_PHONE,
      role: "operator",
      operatorPermission: "general",
    });
    await repo.createUser({
      phone: SCENARIO_FINANCE_PHONE,
      role: "operator",
      operatorPermission: "finance",
    });
    const evidenceUrl = `/operator/disputes/warranty/${claim.id}`;

    // ---- 普通运营：列表入口 → 提交退款 10.00。----
    const generalContext = await browser.newContext();
    try {
      const general = await generalContext.newPage();
      await login(general, SCENARIO_GENERAL_PHONE, "/operator/categories");
      forbidDirectNavigation(general);
      await openFromDisputeList(general, title, evidenceUrl);

      const form = general.getByTestId("warranty-verdict-form");
      await expect(form).toHaveCount(1);
      await form.getByRole("radio", { name: "Refund" }).check();
      await form
        .getByRole("textbox", { name: "Refund amount (NZD)" })
        .fill("10.00");
      await form.getByRole("button", { name: "Submit ruling" }).click();

      const verdictCard = cardOf(general, "Ruling status");
      await expect(verdictCard).toHaveCount(1);
      const rows = rowsOf(verdictCard);
      await expect(cell(rows, "Status")).toHaveText(
        /^Pending finance confirmation$/,
      );
      await expect(cell(rows, "Refund amount")).toHaveText(/^NZ\$10\.00$/);
      await expect(form).toHaveCount(0);
      await expect(
        general.getByRole("button", { name: "Confirm ruling" }),
      ).toHaveCount(0);
    } finally {
      await generalContext.close();
    }

    // ---- 财务：同样从列表进同一页 → 确认裁决。----
    const financeContext = await browser.newContext();
    try {
      const page = await financeContext.newPage();
      await login(page, SCENARIO_FINANCE_PHONE, "/operator/categories");
      forbidDirectNavigation(page);
      await openFromDisputeList(page, title, evidenceUrl);

      const verdictCard = cardOf(page, "Ruling status");
      await expect(verdictCard).toHaveCount(1);
      const rows = rowsOf(verdictCard);
      await expect(cell(rows, "Status")).toHaveText(
        /^Pending finance confirmation$/,
      );
      // 确认前 Claim 是 refused：状态行显示 Refused，确认后才变。
      const claimCard = cardOf(page, "Claim");
      await expect(claimCard).toHaveCount(1);
      const claimStatus = cell(rowsOf(claimCard), "Claim status");
      await expect(claimStatus).toHaveText(/^Refused$/);

      const confirm = page.getByRole("button", { name: "Confirm ruling" });
      await expect(confirm).toHaveCount(1);
      await confirm.click();
      await expect(page).toHaveURL(new RegExp(`${evidenceUrl}$`));
      await expect(cell(rows, "Status")).toHaveText(/^Resolved$/);
      await expect(confirm).toHaveCount(0);
      await expect(claimStatus).toHaveText(/^Refunded under the Guarantee$/);
    } finally {
      await financeContext.close();
    }

    await expect
      .poll(
        async () =>
          (await warrantyClaims().getForOperator(claim.id))?.claim.status,
      )
      .toBe("guaranteed");
  });

  // #2145 Browser check：普通运营提交退款裁决后，财务打开证据页有
  // 「Confirm ruling」；把 Claim 改成 guaranteed 后刷新：没有按钮，出
  // claimNotRefundable 那行说明；恢复 refused、把 submitted_by 置空后
  // 刷新：没有按钮、也没有说明，不进错误页。库里两种状态都是直接 SQL
  // 改的（页面走不到），全程账本不变、Dispute 不被确认。
  test("财务只在可确认时看到「Confirm ruling」：Claim 已不在 refused 时出说明、提交人为空时不出按钮也不进错误页（#2145）", async ({
    browser,
  }) => {
    const worker = await repo.createUser({
      phone: BLOCKED_WORKER_PHONE,
      role: "worker",
    });
    const job = await publishE2eJob(
      "requester-1",
      "E2E warranty verdict not confirmable",
    );
    const assignment = await grabAndCheckIn(worker.id, job.id);
    await submitEvidence(worker.id, assignment.id);
    await acceptAssignment("requester-1", assignment.id);
    const claim = await raiseWarrantyClaim(
      "requester-1",
      assignment.id,
      "The sofa leg was scratched during the move",
    );
    await refuseWarrantyClaim(worker.id, claim.id);
    await raiseE2eWarrantyDisputeWithPhoto(
      "requester-1",
      claim.id,
      "Worker refused to fix the scratch.",
    );
    const general = await repo.createUser({
      phone: BLOCKED_GENERAL_PHONE,
      role: "operator",
      operatorPermission: "general",
    });
    await repo.createUser({
      phone: BLOCKED_FINANCE_PHONE,
      role: "operator",
      operatorPermission: "finance",
    });
    // 提交裁决走真实命令（UI 提交已由 #2138 的用例覆盖）。
    await warrantyClaims().submitDisputeVerdict(general.id, claim.id, {
      kind: "refund",
      amount: "10.00",
    });
    const evidenceUrl = `/operator/disputes/warranty/${claim.id}`;
    const ledgerBefore = await repo.listLedgerEntries();
    const blockedNote =
      "This refund verdict can't be confirmed: the claim is no longer refused or timed out (e.g. already guaranteed or reassigned).";

    const context = await browser.newContext();
    try {
      const page = await context.newPage();
      await login(page, BLOCKED_FINANCE_PHONE, evidenceUrl);
      const rows = rowsOf(cardOf(page, "Ruling status"));
      const confirm = page.getByRole("button", { name: "Confirm ruling" });

      // 可确认：有按钮，没有说明。
      await expect(cell(rows, "Status")).toHaveText(
        /^Pending finance confirmation$/,
      );
      await expect(confirm).toBeVisible();
      await expect(page.getByText(blockedNote)).toHaveCount(0);

      // Claim 已 guaranteed（退款裁决）：说明唯一出现，按钮和表单都不在。
      await pool.query(
        `update warranty_claims set status = 'guaranteed' where id = $1`,
        [claim.id],
      );
      await page.reload();
      await expect(page.getByText(blockedNote)).toHaveCount(1);
      await expect(page.getByText(blockedNote)).toBeVisible();
      await expect(cell(rows, "Status")).toHaveText(
        /^Pending finance confirmation$/,
      );
      await expect(confirm).toHaveCount(0);
      await expect(page.getByTestId("warranty-verdict-confirm")).toHaveCount(0);

      // 恢复 refused、提交人置空（旧记录）：不进错误页，没有按钮也没有说明。
      await pool.query(
        `update warranty_claims set status = 'refused' where id = $1`,
        [claim.id],
      );
      await pool.query(
        `update warranty_disputes set submitted_by = null where claim_id = $1`,
        [claim.id],
      );
      await page.reload();
      await expect(
        page.getByRole("heading", {
          level: 1,
          name: "Warranty dispute",
          exact: true,
        }),
      ).toBeVisible();
      await expect(cell(rows, "Status")).toHaveText(
        /^Pending finance confirmation$/,
      );
      await expect(confirm).toHaveCount(0);
      await expect(page.getByTestId("warranty-verdict-confirm")).toHaveCount(0);
      await expect(page.getByText(blockedNote)).toHaveCount(0);
    } finally {
      await context.close();
    }

    // 账本不变，Dispute 没被确认。
    expect(await repo.listLedgerEntries()).toEqual(ledgerBefore);
    const { rows: disputeRows } = await pool.query<{
      confirmed_by: string | null;
      resolved_at: Date | null;
    }>(
      `select confirmed_by, resolved_at from warranty_disputes where claim_id = $1`,
      [claim.id],
    );
    expect(disputeRows).toEqual([{ confirmed_by: null, resolved_at: null }]);
  });

  // #3185 Scenario（2/2）：财务打开待确认裁决的详情页 → 期间裁决被驳回
  // 并按不同金额重新提交 → 财务在旧页面点「Confirm ruling」→ 看到冲突
  // 提示，账本条数不变；刷新后看到新金额，再确认结案。驳回与重提走真实
  // 命令（驳回按钮由 #3186 接上，这里不走页面）。
  test("页面开着时裁决被驳回重提：旧页面点「Confirm ruling」出冲突提示、账本不变；刷新见新金额，再确认结案（#3185 2/2）", async ({
    browser,
  }) => {
    const worker = await repo.createUser({
      phone: STALE_WORKER_PHONE,
      role: "worker",
    });
    const job = await publishE2eJob(
      "requester-1",
      "E2E warranty verdict stale page conflict",
    );
    const assignment = await grabAndCheckIn(worker.id, job.id);
    await submitEvidence(worker.id, assignment.id);
    await acceptAssignment("requester-1", assignment.id);
    const claim = await raiseWarrantyClaim(
      "requester-1",
      assignment.id,
      "The wardrobe door came off its track",
    );
    await refuseWarrantyClaim(worker.id, claim.id);
    await raiseE2eWarrantyDisputeWithPhoto(
      "requester-1",
      claim.id,
      "Worker refused to reattach the door.",
    );
    const general = await repo.createUser({
      phone: STALE_GENERAL_PHONE,
      role: "operator",
      operatorPermission: "general",
    });
    const finance = await repo.createUser({
      phone: STALE_FINANCE_PHONE,
      role: "operator",
      operatorPermission: "finance",
    });
    // 第一次裁决 10.00：记下页面将读到的那次提交时刻（表单隐藏域的值）。
    const submitted = await warrantyClaims().submitDisputeVerdict(
      general.id,
      claim.id,
      { kind: "refund", amount: "10.00" },
    );
    const firstSubmittedAt = submitted.submittedAt;
    if (firstSubmittedAt === undefined) {
      throw new Error("setup: verdict not submitted");
    }
    const evidenceUrl = `/operator/disputes/warranty/${claim.id}`;
    const conflictNote =
      "This dispute has already been ruled on or resolved. Reload the page to see the current state.";

    const context = await browser.newContext();
    try {
      const page = await context.newPage();
      await login(page, STALE_FINANCE_PHONE, evidenceUrl);
      const rows = rowsOf(cardOf(page, "Ruling status"));
      await expect(cell(rows, "Status")).toHaveText(
        /^Pending finance confirmation$/,
      );
      await expect(cell(rows, "Refund amount")).toHaveText(/^NZ\$10\.00$/);
      const ledgerBefore = (await repo.listLedgerEntries()).length;

      // 页面开着时：财务驳回、原提交人按不同金额重新提交（真实命令）。
      const facade = warrantyClaims();
      await facade.rejectDisputeVerdict(finance.id, claim.id, firstSubmittedAt);
      await facade.submitDisputeVerdict(general.id, claim.id, {
        kind: "refund",
        amount: "60.00",
      });

      // 旧页面点确认：409 冲突提示，账本条数不变。
      const confirm = page.getByRole("button", { name: "Confirm ruling" });
      await expect(confirm).toBeVisible();
      await confirm.click();
      await expect(page.getByText(conflictNote)).toBeVisible();
      await expect(cell(rows, "Status")).toHaveText(
        /^Pending finance confirmation$/,
      );
      // action 409 不重跑 loader：旧金额留在页面上，刷新后才看到新值。
      await expect(cell(rows, "Refund amount")).toHaveText(/^NZ\$10\.00$/);
      expect((await repo.listLedgerEntries()).length).toBe(ledgerBefore);

      // 刷新后看到新金额；再确认结案。
      await page.reload();
      const freshRows = rowsOf(cardOf(page, "Ruling status"));
      await expect(cell(freshRows, "Refund amount")).toHaveText(
        /^NZ\$60\.00$/,
      );
      await confirm.click();
      await expect(page).toHaveURL(new RegExp(`${evidenceUrl}$`));
      await expect(cell(freshRows, "Status")).toHaveText(/^Resolved$/);
      await expect(confirm).toHaveCount(0);
    } finally {
      await context.close();
    }

    // 结案写了 Guarantee 两条账：金额是重提后的 60.00（6000 分），不是
    // 旧页面的 10.00。
    const entries = await repo.listLedgerEntries();
    const added = entries
      .filter((e) => e.memo.includes(claim.id))
      .map((e) => ({ from: e.from, to: e.to, amount: e.amount }));
    // 一次且仅一次：本 Claim 恰好两条（旧页面的 409 没有写任何一条）。
    expect(added).toHaveLength(2);
    expect(added).toEqual(
      expect.arrayContaining([
        { from: "GUARANTEE", to: "REQUESTER:requester-1", amount: 6000 },
        { from: `RECOVERY:${worker.id}`, to: "GUARANTEE", amount: 6000 },
      ]),
    );
    const { rows: disputeRows } = await pool.query<{
      confirmed_by: string | null;
      resolved_at: Date | null;
      // bigint 经 pg 回来是字符串（写法同 main-flow 的 readVerdict）。
      amount_cents: string | null;
      status: string;
    }>(
      `select d.confirmed_by, d.resolved_at, d.amount_cents, c.status
         from warranty_disputes d join warranty_claims c on c.id = d.claim_id
        where d.claim_id = $1`,
      [claim.id],
    );
    expect(disputeRows).toHaveLength(1);
    expect(disputeRows[0].confirmed_by).toBe(finance.id);
    expect(disputeRows[0].resolved_at).not.toBeNull();
    expect(disputeRows[0].amount_cents).toBe("6000");
    expect(disputeRows[0].status).toBe("guaranteed");
  });
});

/**
 * 侧栏「Dispute」→ 列表里按 Job 标题定位 Warranty 行（共享库里还有别的
 * 用例留下的 Warranty 行）→ 点进证据页。
 */
async function openFromDisputeList(
  page: Page,
  title: string,
  evidenceUrl: string,
): Promise<void> {
  await clickNav(page, new RegExp(OPERATOR_NAV), /^Dispute$/);
  await expect(page).toHaveURL(/\/operator\/disputes$/);
  const row = page.getByRole("row").filter({ hasText: title });
  await expect(row).toHaveCount(1);
  await expect(row.getByText("Warranty", { exact: true })).toBeVisible();
  await row.getByRole("link", { name: title, exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`${evidenceUrl}$`));
}

/**
 * 质保期 Dispute 证据页的三项（#2027 验收标准 2）：Claim 描述、Dispute
 * 说明、1 张 /photos/<ref> 照片。断言写法照 main-flow #2025 的用例：
 * Claim 描述在 Claim 卡片的段落里；说明与照片在 h2「Warranty dispute」
 * 的父元素里；照片要真的读得回来（naturalWidth > 0，不是破图）。
 */
async function expectEvidence(
  page: Page,
  claimDescription: string,
  disputeStatement: string,
  dispute: { photoRefs: string[] },
): Promise<void> {
  await expect(
    page.getByRole("heading", { level: 1, name: "Warranty dispute", exact: true }),
  ).toBeVisible();
  const claimCard = cardOf(page, "Claim");
  await expect(
    claimCard.getByRole("paragraph").filter({ hasText: claimDescription }),
  ).toHaveText(claimDescription);
  const disputeCard = page
    .getByRole("heading", { level: 2, name: "Warranty dispute", exact: true })
    .locator("..");
  await expect(
    disputeCard.getByRole("paragraph").filter({ hasText: disputeStatement }),
  ).toHaveText(disputeStatement);
  const photos = disputeCard.locator("img");
  await expect(photos).toHaveCount(1);
  await expect(photos.nth(0)).toHaveAttribute(
    "src",
    `/photos/${dispute.photoRefs[0]}`,
  );
  await expect
    .poll(() =>
      photos
        .nth(0)
        .evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth),
    )
    .toBeGreaterThan(0);
}
