// Dispute 结案徽章 4/4（#2166，#956 拆；照父票 #956 的 Scenario）：一张
// Job 进 Dispute 后 general Operator 提交拆分裁决、finance Operator 确认
// 结案，Requester、Worker、Operator 三方从各自导航入口打开页面，看到结案
// 后的徽章与文案；同一场景里另一张只提交裁决、未经确认的单三方仍是
// 「In dispute」，确认结案后整页刷新变「Resolved」，两张单最后都不留在
// Operator Dispute 列表里。
//
// 造数走 flow.ts 夹具（写法同 requester-split-verdict-scenario #2164）：
// 发布（价格 NZ$120.00）→ Grab + 签到 → 交证据 → 打回 → Worker 带照片发起
// Dispute → Operator 提交拆分裁决（workerBps 6000：Worker 拿 NZ$72.00，
// 退 Requester NZ$48.00）→ finance Operator 确认（四眼原则）。确认即结案，
// Assignment 仍停在 disputed（#22 决定 2A），徽章看裁决记录的 resolvedAt。
//
// Operator 的入口约束：已结案的单不在 Dispute 列表里，全站也没有别的链接
// 能进结案单证据页（登录后装 forbidDirectNavigation，写成 goto 会当场红）。
// 所以每张单都要趁「已提交、未确认」时先从列表点进证据页断言
// 「In dispute」，再确认结案、停在证据页上整页刷新断言「Resolved」。
//
// 徽章断言全部限定位置：Requester / Worker 的徽章在 h1 里（两边的列表
// 也与详情页同口径了：Requester My jobs 列表 #3651 起、Worker My
// assignments 列表 #3653 起结案行都换成 Resolved，由 main-flow 断言；
// Worker 裁决卡里也有「Resolved」字样），
// Operator 证据页徽章不在 h1 里，按 assignmentId 那个说明文字前紧邻的
// span.rounded-full 定位（写法同 main-flow #2150）。Job 标题全局唯一、
// 不含 "Resolved"、"dispute" 等词。
//
// 文件名按字母序排在 main-flow、payout-walkthrough 之后（workers: 1）：
// 拆分结案会给没绑银行账户的 Worker 记 PAYABLE，排在前面会改坏 main-flow
// 写死的行数。两张单在结束前都确认结案，不给后面的 spec 留未结案的
// Dispute 行。页面登录只有 Requester / Worker / 提交裁决的 general
// Operator 三个账号（2166 号段，整场各登录一次，不撞发码 60 秒限频）；
// 确认裁决的 finance Operator 只走命令层、不登录页面。
import { expect, test, type BrowserContext, type Page } from "@playwright/test";

import type { Job } from "../app/core/ports";
import { repo } from "./support/db";
import {
  confirmMoneyVerdict,
  grabAndCheckIn,
  publishE2eJob,
  raiseE2eDisputeWithPhoto,
  rejectOnce,
  submitEvidence,
  submitMoneyVerdict,
} from "./support/flow";
import { login } from "./support/login";
import { clickNav, forbidDirectNavigation } from "./support/navigation";

const ACCOUNTS = {
  requester: { id: "requester-2166", phone: "+64212166001", role: "requester" },
  worker: { id: "worker-2166", phone: "+64212166002", role: "worker" },
  // 提交裁决的 general Operator（ADR 0006：general 和 finance 都能提交），
  // 页面动作全走导航。
  operator: {
    id: "operator-2166",
    phone: "+64212166003",
    role: "operator",
    operatorPermission: "general",
  },
  // 确认裁决的 finance Operator（四眼原则：确认人不能是提交人）。
  confirmingOperator: {
    id: "operator-2166-confirm",
    phone: "+64212166004",
    role: "operator",
    operatorPermission: "finance",
  },
} as const;

const SPLIT_JOB_TITLE = "E2E badge scenario split job";
const PENDING_JOB_TITLE = "E2E badge scenario pending job";

/** Requester / Worker 详情页 h1 里的状态徽章（StatusBadge，写法同
 * main-flow #2163）：先断言恰好一个，再断言文案。 */
const statusBadge = (page: Page) =>
  page.getByRole("heading", { level: 1 }).locator("span.rounded-full");

async function expectStatusBadge(page: Page, label: string): Promise<void> {
  const badge = statusBadge(page);
  await expect(badge).toHaveCount(1);
  await expect(badge).toHaveText(label);
}

/** Operator 证据页头部的状态徽章：不在 h1 里，是 assignmentId 那个说明
 * span 前紧邻的 rounded-full 徽章（写法同 main-flow #2150）。 */
const evidenceHeaderBadge = (page: Page, assignmentId: string) =>
  page
    .locator("span.text-xs.text-muted-foreground")
    .filter({ hasText: new RegExp(`^${assignmentId}$`) })
    .locator(
      "xpath=preceding-sibling::span[1][contains(@class, 'rounded-full')]",
    );

async function expectEvidenceBadge(
  page: Page,
  assignmentId: string,
  label: string,
): Promise<void> {
  const badge = evidenceHeaderBadge(page, assignmentId);
  await expect(badge).toHaveCount(1);
  await expect(badge).toHaveText(label);
}

/** 裁决卡：标题是 h2，卡片是它的父元素（写法同 requester-split-verdict
 * #2164）。 */
const verdictCard = (page: Page, title: string) =>
  page
    .getByRole("heading", { level: 2, name: title, exact: true })
    .locator("..");

/** Requester：导航「My jobs」（窄屏是「Jobs」）→ 列表里点 Job 标题进详情。 */
async function openRequesterJob(page: Page, job: Job): Promise<void> {
  await clickNav(page, /^Requester main navigation$/, /^(My jobs|Jobs)$/);
  await expect(page).toHaveURL(/\/requester\/jobs$/);
  const title = page.getByRole("link", { name: job.title, exact: true });
  await expect(title).toHaveCount(1);
  await title.click();
  await expect(page).toHaveURL(new RegExp(`/requester/jobs/${job.id}$`));
}

/** Worker：导航「Assignments」→ 工单列表，点这张单的卡片进详情。 */
async function openWorkerAssignment(
  page: Page,
  assignmentId: string,
): Promise<void> {
  await clickNav(page, /^Worker main navigation$/, /^Assignments$/);
  await expect(page).toHaveURL(/\/worker\/assignments$/);
  const card = page.locator(`a[href="/worker/assignments/${assignmentId}"]`);
  await expect(card).toHaveCount(1);
  await card.click();
  await expect(page).toHaveURL(
    new RegExp(`/worker/assignments/${assignmentId}$`),
  );
}

/** Operator Job 详情 Worker 卡「Assignment status」那一行里的徽章（#3128）：
 * 按 DetailRow 的标签 span 定位，取右侧值 span 里的 rounded-full 徽章，
 * 不整页搜字（Job 状态徽章、事件表里也可能有同样文案）。 */
const jobDetailAssignmentBadge = (page: Page) =>
  page
    .locator("span.text-muted-foreground")
    .filter({ hasText: /^Assignment status$/ })
    .locator("xpath=following-sibling::span[1]")
    .locator("span.rounded-full");

async function expectJobDetailAssignmentBadge(
  page: Page,
  label: string,
): Promise<void> {
  const badge = jobDetailAssignmentBadge(page);
  await expect(badge).toHaveCount(1);
  await expect(badge).toHaveText(label);
}

/** Operator：导航「Jobs」→ 列表点 Job 标题进 Job 详情（#3128）。 */
async function openOperatorJob(page: Page, job: Job): Promise<void> {
  await clickNav(page, /^Operator main navigation$/, /^Jobs$/);
  await expect(page).toHaveURL(/\/operator\/jobs$/);
  const link = page.getByRole("link", { name: job.title, exact: true });
  await expect(link).toHaveCount(1);
  await expect(link).toHaveAttribute("href", `/operator/jobs/${job.id}`);
  await link.click();
  await expect(page).toHaveURL(new RegExp(`/operator/jobs/${job.id}$`));
}

/** Operator：导航「Dispute」→ 列表点 Job 标题进证据页（写法同
 * location-mismatch #1904）。 */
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

test("拆分结案后三方页面徽章与文案：结案单 Resolved，待确认单确认前三方 In dispute、确认后变 Resolved，不留在 Dispute 列表（#2166）", async ({
  browser,
}) => {
  for (const account of Object.values(ACCOUNTS)) {
    await repo.createUser(account);
  }

  // 两张单走同一套前置流程进 Dispute：标题不同，Operator 列表按标题定位
  // 才不会混到另一张。
  const splitJob = await publishE2eJob(ACCOUNTS.requester.id, SPLIT_JOB_TITLE);
  const splitAssignment = await grabAndCheckIn(ACCOUNTS.worker.id, splitJob.id);
  await submitEvidence(ACCOUNTS.worker.id, splitAssignment.id);
  await rejectOnce(ACCOUNTS.requester.id, splitAssignment.id);
  await raiseE2eDisputeWithPhoto(ACCOUNTS.worker.id, splitAssignment.id);

  const pendingJob = await publishE2eJob(
    ACCOUNTS.requester.id,
    PENDING_JOB_TITLE,
  );
  const pendingAssignment = await grabAndCheckIn(
    ACCOUNTS.worker.id,
    pendingJob.id,
  );
  await submitEvidence(ACCOUNTS.worker.id, pendingAssignment.id);
  await rejectOnce(ACCOUNTS.requester.id, pendingAssignment.id);
  await raiseE2eDisputeWithPhoto(ACCOUNTS.worker.id, pendingAssignment.id);

  // general Operator 提交两张单的拆分裁决，都停在「待财务确认」：徽章
  // 仍是 In dispute，Dispute 列表（isPending 只看 resolvedAt）还在。
  await submitMoneyVerdict(ACCOUNTS.operator.id, splitAssignment.id, {
    kind: "split",
    workerBps: 6000,
  });
  await submitMoneyVerdict(ACCOUNTS.operator.id, pendingAssignment.id, {
    kind: "split",
    workerBps: 6000,
  });

  const contexts: BrowserContext[] = [];
  try {
    // Operator（general）：趁两张单都待确认时从列表进证据页；结案单已不在
    // 列表、也没有别的链接，只能停在证据页上整页刷新看徽章变化。
    const operatorContext = await browser.newContext();
    contexts.push(operatorContext);
    const operatorPage = await operatorContext.newPage();
    await login(operatorPage, ACCOUNTS.operator.phone, "/");
    forbidDirectNavigation(operatorPage);

    await openOperatorDispute(
      operatorPage,
      SPLIT_JOB_TITLE,
      splitAssignment.id,
    );
    await expectEvidenceBadge(operatorPage, splitAssignment.id, "In dispute");
    // finance Operator 确认 → 结案，同页刷新后徽章换成 Resolved。
    await confirmMoneyVerdict(
      ACCOUNTS.confirmingOperator.id,
      splitAssignment.id,
    );
    await operatorPage.reload();
    await expectEvidenceBadge(operatorPage, splitAssignment.id, "Resolved");

    await openOperatorDispute(
      operatorPage,
      PENDING_JOB_TITLE,
      pendingAssignment.id,
    );
    await expectEvidenceBadge(operatorPage, pendingAssignment.id, "In dispute");

    // Operator Job 详情（#3128）：Worker 卡「Assignment status」徽章与证据页
    // 同口径——结案单 Resolved，待确认单仍是 In dispute。看完回证据页，
    // 后面确认后在证据页上刷新。
    await openOperatorJob(operatorPage, splitJob);
    await expectJobDetailAssignmentBadge(operatorPage, "Resolved");
    await openOperatorJob(operatorPage, pendingJob);
    await expectJobDetailAssignmentBadge(operatorPage, "In dispute");
    await openOperatorDispute(
      operatorPage,
      PENDING_JOB_TITLE,
      pendingAssignment.id,
    );

    // Requester：拆分结案单徽章 Resolved，裁决卡整句写明拆分金额与
    // Service Fee 不退；待确认单仍是 In dispute。
    const requesterContext = await browser.newContext();
    contexts.push(requesterContext);
    const requesterPage = await requesterContext.newPage();
    await login(requesterPage, ACCOUNTS.requester.phone, "/");
    forbidDirectNavigation(requesterPage);

    await openRequesterJob(requesterPage, splitJob);
    await expectStatusBadge(requesterPage, "Resolved");
    const card = verdictCard(requesterPage, "Dispute");
    await expect(card).toHaveCount(1);
    await expect(card.locator("p").first()).toContainText(
      "Decision confirmed: the amount was split (refunded to you NZ$48.00, Service Fee not refunded).",
    );

    await openRequesterJob(requesterPage, pendingJob);
    await expectStatusBadge(requesterPage, "In dispute");

    // Worker：结案单徽章 Resolved，待确认单仍是 In dispute。
    const workerContext = await browser.newContext();
    contexts.push(workerContext);
    const workerPage = await workerContext.newPage();
    await login(workerPage, ACCOUNTS.worker.phone, "/");
    forbidDirectNavigation(workerPage);

    await openWorkerAssignment(workerPage, splitAssignment.id);
    await expectStatusBadge(workerPage, "Resolved");

    await openWorkerAssignment(workerPage, pendingAssignment.id);
    await expectStatusBadge(workerPage, "In dispute");

    // 三方都看过「In dispute」后再确认待确认单：各自当前页整页刷新后都
    // 换成 Resolved（展示换口径，Assignment 状态不变）。
    await confirmMoneyVerdict(
      ACCOUNTS.confirmingOperator.id,
      pendingAssignment.id,
    );
    await requesterPage.reload();
    await expectStatusBadge(requesterPage, "Resolved");
    await workerPage.reload();
    await expectStatusBadge(workerPage, "Resolved");
    await operatorPage.reload();
    await expectEvidenceBadge(operatorPage, pendingAssignment.id, "Resolved");

    // 最后回 Operator Dispute 列表：两张已结案的单都不再出现（不能把
    // 未结案的单留在 Dispute 列表里）。
    await clickNav(operatorPage, /^Operator main navigation$/, /^Dispute$/);
    await expect(operatorPage).toHaveURL(/\/operator\/disputes$/);
    for (const title of [SPLIT_JOB_TITLE, PENDING_JOB_TITLE]) {
      await expect(
        operatorPage.getByRole("link", { name: title, exact: true }),
      ).toHaveCount(0);
    }

    // 待确认单结案后，Operator Job 详情徽章也换成 Resolved（#3128）。
    await openOperatorJob(operatorPage, pendingJob);
    await expectJobDetailAssignmentBadge(operatorPage, "Resolved");
  } finally {
    for (const context of contexts) {
      await context.close();
    }
  }
});
