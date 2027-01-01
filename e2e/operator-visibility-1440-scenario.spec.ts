// 运营可见性场景 e2e（#3672，#3645 的 Scenario 收尾）：1440×900，全程
// 用导航和点击进入（forbidDirectNavigation，写法同 warranty-walkthrough）。
// 财务 Operator 依次走：
//   1. 侧栏 Dispute 队列 → 证据页 → 点「Reject ruling」→ 回到证据页看到
//      「Verdict rejections」恰好一行（#3670 的卡片），「原因」单元格是
//      刚填的原因（#3815）；
//   2. 侧栏 Jobs → 点标题进做过另派返修的 Job 详情 → 事件记录有
//      「Repair reassigned」「Reassigned repair submitted」各一行（#3671）；
//   3. 侧栏 Audit log、Settings（进 /operator/categories）：页面不横滚、
//      最后一列表头完整落在视口内。
// 每一步截图。造数走真实命令层（写法同 dispute-reject-verdict、
// warranty-overcap-walkthrough）：财务 Operator 是唯一的浏览器登录账号，
// 其余角色只走命令层、不占发码限频。
//
// 收尾不留残留（#1904）：驳回后的 Dispute 重新提交并确认结案（不进批次、
// 只退发单方），另派的 Claim 由 Requester 确认结案，队列恢复原样。
import { expect, test, type Page } from "@playwright/test";

import { repo, warrantyClaims } from "./support/db";
import { cardOf } from "./support/detail-rows";
import {
  clickNav,
  forbidDirectNavigation,
  waitForHydration,
} from "./support/navigation";
import {
  acceptAssignment,
  confirmMoneyVerdict,
  grabAndCheckIn,
  publishE2eJob,
  raiseE2eDisputeWithPhoto,
  raiseWarrantyClaim,
  refuseWarrantyClaim,
  rejectOnce,
  submitEvidence,
  submitMoneyVerdict,
} from "./support/flow";
import { switchLang } from "./support/lang";
import { login } from "./support/login";
import { assertNoHorizontalOverflow } from "./support/overflow";
import { rejectRulingWithReason } from "./support/reject-ruling";
import {
  DESKTOP,
  expectLastColumnHeaderInViewport,
  takeShot,
} from "./support/wide-table";

const FINANCE = {
  id: "operator-3672-vis-finance",
  phone: "+642100031806",
  role: "operator",
  operatorPermission: "finance",
  displayName: "Ops Finance 3672",
} as const;
const GENERAL = {
  id: "operator-3672-vis-general",
  phone: "+642100031807",
  role: "operator",
} as const;
const REQUESTER = {
  id: "requester-3672-vis",
  phone: "+642100031808",
  role: "requester",
  displayName: "Req Vis 3672",
} as const;
const WORKER_A = {
  id: "worker-3672-vis-a",
  phone: "+642100031809",
  role: "worker",
  displayName: "Worker Vis 3672 A",
} as const;
const WORKER_B = {
  id: "worker-3672-vis-b",
  phone: "+642100031810",
  role: "worker",
  displayName: "Worker Vis 3672 B",
} as const;

// 每次运行唯一的短标记：重跑 / 重试时旧数据还在库里，按标题定位列表行
// 永远只命中本场造的那两单。
const RUN_TAG = Date.now().toString(36);
const DISPUTE_TITLE = `E2E 3672 visibility dispute ${RUN_TAG}`;
const REASSIGN_TITLE = `E2E 3672 visibility reassign ${RUN_TAG}`;
const CLAIM_DESCRIPTION =
  "e2e-3672 visibility claim: deck boards warped within warranty period";
const REPAIR_FEE = "50.00";
/** 驳回裁决的原因（#3814：页面驳回必填原因）。 */
const REJECT_REASON = "e2e-3672 evidence incomplete";

/**
 * Job 详情事件记录里另派返修的两行（#3671）：桌面（≥768）是四列表格，
 * 1440 视口走表格分支。文案按单元格精确匹配，两行各恰好一次，提交行
 * 排在另派行之后。
 */
async function expectReassignEvents(page: Page): Promise<void> {
  const card = page
    .getByRole("heading", { level: 2, name: "Events", exact: true })
    .locator("..");
  await expect(card).toHaveCount(1);
  const rows = card.getByRole("table").locator("tbody tr");
  const reassignedRows = rows.filter({
    has: page.getByRole("cell", { name: "Repair reassigned", exact: true }),
  });
  const submittedRows = rows.filter({
    has: page.getByRole("cell", {
      name: "Reassigned repair submitted",
      exact: true,
    }),
  });
  // 计数用自动重试的 toHaveCount（编码规范：不一次性读取）。
  await expect(reassignedRows).toHaveCount(1);
  await expect(submittedRows).toHaveCount(1);
  // 两者计数都稳定之后再比先后：提交行排在另派行之后。
  const labels = await rows.locator("td:first-child").allInnerTexts();
  expect(labels.indexOf("Reassigned repair submitted")).toBeGreaterThan(
    labels.indexOf("Repair reassigned"),
  );
}

test("财务 Operator 1440×900 走查驳回记录、另派事件、审计与 Category 页（#3672）", async ({
  browser,
}, testInfo) => {
  test.setTimeout(420_000);
  // ---- 造数：两张单。第一单走到 Dispute、裁决已提交（待财务确认）；
  //      第二单验收后发起质保 Claim、原 Worker 拒绝、财务另派、新 Worker
  //      提交返修（真实命令层，与 warranty-overcap-walkthrough 同款）。----
  for (const user of [FINANCE, GENERAL, REQUESTER, WORKER_A, WORKER_B]) {
    // 重试 / 重跑可能留着上一场的账号（库没清时）：先查再建，不撞唯一约束。
    if ((await repo.getUser(user.id)) === undefined) {
      await repo.createUser(user);
    }
  }
  const disputeJob = await publishE2eJob(REQUESTER.id, DISPUTE_TITLE);
  const disputeAssignment = await grabAndCheckIn(WORKER_A.id, disputeJob.id);
  await submitEvidence(WORKER_A.id, disputeAssignment.id);
  await rejectOnce(REQUESTER.id, disputeAssignment.id);
  await raiseE2eDisputeWithPhoto(WORKER_A.id, disputeAssignment.id);
  await submitMoneyVerdict(GENERAL.id, disputeAssignment.id, {
    kind: "payWorker",
  });

  const reassignJob = await publishE2eJob(REQUESTER.id, REASSIGN_TITLE);
  const reassignAssignment = await grabAndCheckIn(WORKER_A.id, reassignJob.id);
  await submitEvidence(WORKER_A.id, reassignAssignment.id);
  await acceptAssignment(REQUESTER.id, reassignAssignment.id);
  const claim = await raiseWarrantyClaim(
    REQUESTER.id,
    reassignAssignment.id,
    CLAIM_DESCRIPTION,
  );
  await refuseWarrantyClaim(WORKER_A.id, claim.id);
  await warrantyClaims().assignRepair(
    FINANCE.id,
    claim.id,
    WORKER_B.id,
    REPAIR_FEE,
  );
  await warrantyClaims().submitAssignedRepair(WORKER_B.id, claim.id);

  const context = await browser.newContext({ viewport: DESKTOP });
  try {
    const page = await context.newPage();
    await login(page, FINANCE.phone, "/operator/disputes");
    // 重跑 / 重试可能把账号留在中文：显式切回 en 再做英文文案断言。
    // switchLang 走原生表单 POST /lang，跳回 Dispute 队列；要在
    // forbidDirectNavigation 之前做。
    await switchLang(page, "en", "/operator/disputes");
    await waitForHydration(page);
    forbidDirectNavigation(page);

    // ── 1. Dispute 队列（侧栏入口）→ 证据页 ────────────────────────
    await expect(
      page.getByRole("heading", { level: 1, name: "Disputes" }),
    ).toBeVisible();
    await takeShot(testInfo, "3672-scenario-01-disputes-queue.png", page);

    // 本场的 Dispute 行（按唯一标题定位）：点标题链进证据页。
    const disputeRow = page.getByRole("row").filter({ hasText: DISPUTE_TITLE });
    await expect(disputeRow).toHaveCount(1);
    await Promise.all([
      page.waitForLoadState("load"),
      disputeRow
        .getByRole("link", { name: DISPUTE_TITLE, exact: true })
        .click(),
    ]);
    // 「Dispute evidence」只在浏览器标签的 metaTitle 里，不是 heading
    // （warranty-dispute-walkthrough 同款坑）：证据页的一级标题是 Job 标题，
    // 按本场的标题断言，顺带证明进的是这张 Dispute 的证据页。
    await expect(
      page.getByRole("heading", { level: 1, name: DISPUTE_TITLE }),
    ).toBeVisible();

    // 财务驳回待确认裁决：填原因（#3814）点「Reject ruling」回到证据页。
    const rulingCard = cardOf(page, "Ruling status");
    await expect(rulingCard).toHaveCount(1);
    await expect(
      rulingCard.getByText("Pending finance confirmation"),
    ).toBeVisible();
    await rejectRulingWithReason(page, rulingCard, REJECT_REASON);
    await expect(
      rulingCard.getByText("Not ruled", { exact: true }),
    ).toBeVisible();

    // 驳回记录卡片（#3670）：恰好一行，驳回人是本场财务的显示名，
    // 「原因」单元格（第六格）是刚在页面上填的原因（#3815）。
    const rejectionCard = cardOf(page, "Verdict rejections");
    await expect(rejectionCard).toHaveCount(1);
    const rejectionRows = rejectionCard.locator("tbody tr");
    await expect(rejectionRows).toHaveCount(1);
    const rejectionCells = rejectionRows.first().locator("td");
    await expect(rejectionCells).toHaveCount(6);
    await expect(rejectionCells.nth(0)).toHaveText("Ops Finance 3672");
    await expect(rejectionCells.nth(2)).toHaveText("Pay worker in full");
    await expect(rejectionCells.nth(5)).toHaveText(REJECT_REASON);
    await assertNoHorizontalOverflow(page);
    await expectLastColumnHeaderInViewport(page);
    await takeShot(testInfo, "3672-scenario-02-verdict-rejection.png", page);

    // 收尾（#1904）：重新提交并确认结案，Dispute 不留在队列里。
    // refundRequester 只退发单方、不给 Worker 记应付。
    await submitMoneyVerdict(GENERAL.id, disputeAssignment.id, {
      kind: "refundRequester",
    });
    await confirmMoneyVerdict(FINANCE.id, disputeAssignment.id);

    // ── 2. Jobs（侧栏入口）→ 另派返修的 Job 详情 → 事件记录 ────────
    await clickNav(page, /^Operator main navigation$/, /^Jobs$/);
    await expect(
      page.getByRole("heading", { level: 1, name: "Jobs" }),
    ).toBeVisible();
    const reassignRow = page.getByRole("row").filter({ hasText: REASSIGN_TITLE });
    await expect(reassignRow).toHaveCount(1);
    await Promise.all([
      page.waitForLoadState("load"),
      reassignRow
        .getByRole("link", { name: REASSIGN_TITLE, exact: true })
        .click(),
    ]);
    await expectReassignEvents(page);
    await takeShot(testInfo, "3672-scenario-03-reassign-events.png", page);

    // 收尾：Requester 确认返修完成，Claim 结案、不留在队列里。
    await warrantyClaims().confirm(REQUESTER.id, claim.id);

    // ── 3. Audit log（侧栏入口）───────────────────────────────────
    await clickNav(page, /^Operator main navigation$/, /^Audit log$/);
    await expect(
      page.getByRole("heading", { level: 1, name: "Audit log" }),
    ).toBeVisible();
    await assertNoHorizontalOverflow(page);
    await expectLastColumnHeaderInViewport(page);
    await takeShot(testInfo, "3672-scenario-04-audit-log.png", page);

    // ── 4. Settings（侧栏入口）→ Category 列表 ────────────────────
    await clickNav(page, /^Operator main navigation$/, /^Settings$/);
    await expect(
      page.getByRole("heading", { level: 1, name: "Categories" }),
    ).toBeVisible();
    await assertNoHorizontalOverflow(page);
    await expectLastColumnHeaderInViewport(page);
    await takeShot(testInfo, "3672-scenario-05-categories.png", page);
  } finally {
    await context.close();
  }
});
