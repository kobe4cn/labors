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

import { cardOf } from "./support/detail-rows";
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
import { repo } from "./support/db";
import { login } from "./support/login";
import { clickNav, forbidDirectNavigation } from "./support/navigation";

const OPERATOR_NAV = "Operator main navigation";
// 本文件独有的账号（#2027：199–203 号段当前没人用）：Worker 不登录（造数
// 走夹具），只有 Operator 登录一次。
const WORKER_PHONE = "+64210000199";
const OPERATOR_PHONE = "+64210000200";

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
    // 质保行不查 Claim，状态列是「—」。
    await expect(warrantyRow.getByText("—", { exact: true })).toBeVisible();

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
});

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
