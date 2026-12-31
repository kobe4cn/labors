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
// 也与详情页同口径了：Requester My jobs 列表 #3651 起、企业 Org jobs
// 列表 #3652 起、Worker My assignments 列表 #3653 起结案行都换成
// Resolved，列表口径由本文件第二个用例 #3655 断言；
// Worker 裁决卡里也有「Resolved」字样），
// Operator 证据页徽章不在 h1 里，按 assignmentId 那个说明文字前紧邻的
// span.rounded-full 定位（写法同 main-flow #2150）。Job 标题全局唯一、
// 不含 "Resolved"、"dispute" 等词。
//
// 文件名按字母序排在 main-flow、payout-walkthrough 之后（workers: 1）：
// 拆分结案会给没绑银行账户的 Worker 记 PAYABLE，排在前面会改坏 main-flow
// 写死的行数。用例里的单在结束前都确认结案，不给后面的 spec 留未结案的
// Dispute 行。账号不跨用例共用（发码 60 秒限频，每个账号整场 e2e 只登录
// 一次）：#2166 的页面账号是 Requester / Worker / 提交裁决的 general
// Operator 三个（2166 号段），确认裁决的 finance Operator 只走命令层、
// 不登录页面；#3655 另用 65500 号段（+6421365500x）的一套，finance
// Operator 同样只走命令层。
//
// #3655（结案徽章 5，第二个用例）：照父票 #3641 的 Scenario 补只走导航的
// 场景链路。同一 Requester 的个人单与以 Organization 名义发布的企业单
//（ADR 0007：requesterId 是 orgId，publishedBy 补发布成员）都走完整拆分
// 结案，然后三方从各自导航看列表与详情的一致性：Requester 的 My jobs 与
// 企业 Org jobs、Worker 的 My assignments（结案单在 Completed 分组、不在
// In progress），英文 Resolved、中文「已结案」（switchLang 切换、用完切回
// en）；Operator Jobs 卡片（视口 1024，xl 1280 以下才是卡片）与 Job 详情
// 「Status」行是 Resolved 不是 Grabbed；另按 iPhone 15 / Pixel 8 两台
// 机型各截一张 My jobs 列表页（登录态存 storageState 给设备 context
// 复用，不重复发码）。
import {
  expect,
  test,
  type BrowserContext,
  type Locator,
  type Page,
  type TestInfo,
} from "@playwright/test";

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
import { takeShot } from "./support/job-map";
import { switchLang } from "./support/lang";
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

// #3655 用例的账号（65500 号段）与单：个人单 + 企业单各一张，标题全局
// 唯一、不含 "Resolved"、"dispute" 等词。
const LIST_ACCOUNTS = {
  requester: { id: "requester-3655", phone: "+64213655001", role: "requester" },
  worker: { id: "worker-3655", phone: "+64213655002", role: "worker" },
  // 提交裁决的 general Operator（ADR 0006），页面动作全走导航。
  operator: {
    id: "operator-3655",
    phone: "+64213655003",
    role: "operator",
    operatorPermission: "general",
  },
  // 确认裁决的 finance Operator（四眼原则），只走命令层。
  confirmingOperator: {
    id: "operator-3655-confirm",
    phone: "+64213655004",
    role: "operator",
    operatorPermission: "finance",
  },
} as const;

const ORG_NAME = "E2E Badge 3655 Org Ltd";
const PERSONAL_JOB_TITLE = "E2E badge 3655 personal job";
const ORG_JOB_TITLE = "E2E badge 3655 org job";

/** #3655 验收的两台手机（机型表写法同 payment-fee-refund #3020）。 */
type Viewport = { width: number; height: number };
const DEVICES = [
  { key: "iphone15", viewport: { width: 393, height: 852 }, dpr: 3 },
  { key: "pixel8", viewport: { width: 412, height: 915 }, dpr: 2.625 },
] as const;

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

/** Operator Job 详情「Status」那一行里的徽章（#3655）：按 DetailRow 的
 * 标签 span 定位，写法同上面的 jobDetailAssignmentBadge；中文标签是
 * 「状态」，本用例只在英文界面断言这一行。 */
const jobDetailStatusBadge = (page: Page) =>
  page
    .locator("span.text-muted-foreground")
    .filter({ hasText: /^Status$/ })
    .locator("xpath=following-sibling::span[1]")
    .locator("span.rounded-full");

/** Requester 两个列表（My jobs / 企业 Org jobs）里这张 Job 所在的表格行：
 * md 以上是表格、以下是 CSS 隐藏的 ul 卡片，getByRole("row") 天然只算
 * 表格那份（#1101：先数行，再数徽章，定位不到时不能空过）。 */
const tableRowOf = (page: Page, href: string) =>
  page
    .getByRole("main")
    .getByRole("row")
    .filter({ has: page.locator(`a[href="${href}"]`) });

/** 行 / 卡片内的状态徽章：恰好一个、文案与详情页同口径。 */
async function expectRowBadge(row: Locator, label: string): Promise<void> {
  const badge = row.locator("span.rounded-full");
  await expect(badge).toHaveCount(1);
  await expect(badge).toHaveText(label);
}

/** Worker 列表的分组 section：标题是 h2（Worker 外壳没有 main 地标，
 * 不能用 getByRole("main")）。 */
const assignmentSection = (page: Page, title: string) =>
  page.locator("section").filter({
    has: page.getByRole("heading", { level: 2, name: title, exact: true }),
  });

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

test("结案后三个列表与运营卡片、详情的徽章一致（#3655）：个人单与企业单 Resolved／已结案，工人列表结案单在 Completed 分组，运营卡片与详情 Status 不是 Grabbed，双机型截图", async ({
  browser,
}, testInfo) => {
  // 三方四个 context、中英两轮加双机型截图，超出默认 30 秒（写法同
  // distance-and-ban-display）。
  test.setTimeout(180_000);
  for (const account of Object.values(LIST_ACCOUNTS)) {
    await repo.createUser(account);
  }
  // 企业单：建一家以本用例 Requester 为管理员的 Organization（NZBN 写死
  // 一个未占用的号，库只在开跑时 TRUNCATE 一次），不共用种子的
  // Demo Organization Ltd（管理员是 requester-1，会塞进别人的列表）。
  const organization = await repo.createOrganizationWithAdmin(
    {
      name: ORG_NAME,
      nzbn: "9429036550001",
      createdAt: new Date(),
    },
    LIST_ACCOUNTS.requester.id,
  );

  // 两张单走同一套前置流程进 Dispute 并拆分结案（造数同 #2166 用例）；
  // 本用例不再看「In dispute」，后面全部断言结案口径。
  const personalJob = await publishE2eJob(
    LIST_ACCOUNTS.requester.id,
    PERSONAL_JOB_TITLE,
  );
  const personalAssignment = await grabAndCheckIn(
    LIST_ACCOUNTS.worker.id,
    personalJob.id,
  );
  await submitEvidence(LIST_ACCOUNTS.worker.id, personalAssignment.id);
  await rejectOnce(LIST_ACCOUNTS.requester.id, personalAssignment.id);
  await raiseE2eDisputeWithPhoto(LIST_ACCOUNTS.worker.id, personalAssignment.id);
  await submitMoneyVerdict(LIST_ACCOUNTS.operator.id, personalAssignment.id, {
    kind: "split",
    workerBps: 6000,
  });

  const orgJob = await publishE2eJob(organization.id, ORG_JOB_TITLE);
  // requesterId 是 orgId（ADR 0007），publishedBy 补成发布的成员（写法同
  // operator-dispute-audit-log #3238）。
  await repo.updateJob({ ...orgJob, publishedBy: LIST_ACCOUNTS.requester.id });
  const orgAssignment = await grabAndCheckIn(
    LIST_ACCOUNTS.worker.id,
    orgJob.id,
  );
  await submitEvidence(LIST_ACCOUNTS.worker.id, orgAssignment.id);
  await rejectOnce(organization.id, orgAssignment.id);
  await raiseE2eDisputeWithPhoto(LIST_ACCOUNTS.worker.id, orgAssignment.id);
  await submitMoneyVerdict(LIST_ACCOUNTS.operator.id, orgAssignment.id, {
    kind: "split",
    workerBps: 6000,
  });

  // finance Operator 确认两张单的裁决：确认即结案，Dispute 列表不留行。
  await confirmMoneyVerdict(
    LIST_ACCOUNTS.confirmingOperator.id,
    personalAssignment.id,
  );
  await confirmMoneyVerdict(
    LIST_ACCOUNTS.confirmingOperator.id,
    orgAssignment.id,
  );

  const contexts: BrowserContext[] = [];
  try {
    // Requester（桌面）：My jobs 里两张结案单的行徽章与详情 h1 一致。
    const requesterContext = await browser.newContext();
    contexts.push(requesterContext);
    const requesterPage = await requesterContext.newPage();
    await login(requesterPage, LIST_ACCOUNTS.requester.phone, "/");
    forbidDirectNavigation(requesterPage);

    await clickNav(requesterPage, /^Requester main navigation$/, /^My jobs$/);
    await expect(requesterPage).toHaveURL(/\/requester\/jobs$/);
    await expectRowBadge(
      tableRowOf(requesterPage, `/requester/jobs/${personalJob.id}`),
      "Resolved",
    );
    await expectRowBadge(
      tableRowOf(requesterPage, `/requester/jobs/${orgJob.id}`),
      "Resolved",
    );
    const personalLink = requesterPage.getByRole("link", {
      name: PERSONAL_JOB_TITLE,
      exact: true,
    });
    await expect(personalLink).toHaveCount(1);
    await personalLink.click();
    await expect(requesterPage).toHaveURL(
      new RegExp(`/requester/jobs/${personalJob.id}$`),
    );
    await expectStatusBadge(requesterPage, "Resolved");

    // 企业 Org jobs（#3652 口径，真正以企业名义发单，不是 main-flow 里
    // 临时改挂企业的个人单）：从 Organization 列表行内的「Jobs」进。
    await clickNav(
      requesterPage,
      /^Requester main navigation$/,
      /^Organization$/,
    );
    await expect(requesterPage).toHaveURL(/\/requester\/organizations$/);
    const orgRow = requesterPage.locator("[data-organization-row]");
    await expect(orgRow).toHaveCount(1);
    const orgJobsLink = orgRow.getByRole("link", { name: "Jobs", exact: true });
    await expect(orgJobsLink).toHaveCount(1);
    await orgJobsLink.click();
    await expect(requesterPage).toHaveURL(
      new RegExp(`/requester/organizations/${organization.id}/jobs$`),
    );
    await expectRowBadge(
      tableRowOf(requesterPage, `/requester/jobs/${orgJob.id}`),
      "Resolved",
    );
    const orgLink = requesterPage.getByRole("link", {
      name: ORG_JOB_TITLE,
      exact: true,
    });
    await expect(orgLink).toHaveCount(1);
    await orgLink.click();
    await expect(requesterPage).toHaveURL(
      new RegExp(`/requester/jobs/${orgJob.id}$`),
    );
    await expectStatusBadge(requesterPage, "Resolved");

    // Worker：结案单在 Completed 分组、不在 In progress（外壳没有 main
    // 地标，直接按 h2 圈 section）。
    const workerContext = await browser.newContext();
    contexts.push(workerContext);
    const workerPage = await workerContext.newPage();
    await login(workerPage, LIST_ACCOUNTS.worker.phone, "/");
    forbidDirectNavigation(workerPage);

    await clickNav(workerPage, /^Worker main navigation$/, /^Assignments$/);
    await expect(workerPage).toHaveURL(/\/worker\/assignments$/);
    await expect(
      workerPage.getByRole("heading", {
        level: 2,
        name: "Completed",
        exact: true,
      }),
    ).toHaveCount(1);
    await expect(
      workerPage.getByRole("heading", {
        level: 2,
        name: "In progress",
        exact: true,
      }),
    ).toHaveCount(1);
    for (const assignmentId of [personalAssignment.id, orgAssignment.id]) {
      const card = workerPage.locator(
        `a[href="/worker/assignments/${assignmentId}"]`,
      );
      await expect(card).toHaveCount(1);
      await expectRowBadge(card, "Resolved");
      await expect(
        assignmentSection(workerPage, "Completed").locator(
          `a[href="/worker/assignments/${assignmentId}"]`,
        ),
      ).toHaveCount(1);
      await expect(
        assignmentSection(workerPage, "In progress").locator(
          `a[href="/worker/assignments/${assignmentId}"]`,
        ),
      ).toHaveCount(0);
    }

    // Operator（视口 1024：xl 1280 以下 Jobs 列表才是卡片）：卡片徽章与
    // Job 详情「Status」行都是 Resolved，不是 Grabbed。
    const operatorContext = await browser.newContext();
    contexts.push(operatorContext);
    const operatorPage = await operatorContext.newPage();
    await login(operatorPage, LIST_ACCOUNTS.operator.phone, "/");
    forbidDirectNavigation(operatorPage);
    await operatorPage.setViewportSize({ width: 1024, height: 720 });

    await clickNav(operatorPage, /^Operator main navigation$/, /^Jobs$/);
    await expect(operatorPage).toHaveURL(/\/operator\/jobs$/);
    // 卡片里的标题链接是唯一可见的那份（xl 以上的表格那份被 CSS 隐藏，
    // getByRole 不算它），从它的祖先 li 圈出整张卡片。
    const cardLink = operatorPage.getByRole("link", {
      name: PERSONAL_JOB_TITLE,
      exact: true,
    });
    await expect(cardLink).toHaveCount(1);
    const jobCard = cardLink.locator("xpath=ancestor::li[1]");
    await expect(jobCard).toHaveCount(1);
    await expectRowBadge(jobCard, "Resolved");
    await expect(jobCard.locator("span.rounded-full")).not.toHaveText(
      "Grabbed",
    );

    await openOperatorJob(operatorPage, personalJob);
    const statusBadgeInDetail = jobDetailStatusBadge(operatorPage);
    await expect(statusBadgeInDetail).toHaveCount(1);
    await expect(statusBadgeInDetail).toHaveText("Resolved");

    // 中文（zh-CN）：三个列表与详情的结案徽章是「已结案」。switchLang 走
    // 原生表单 POST（不经 goto、不触发 forbid），改的是用户自己的 lang，
    // 用完切回 en。中文下 Requester 导航变「我的工单」／「企业」。
    await switchLang(requesterPage, "zh-CN", "/requester/jobs");
    await expectRowBadge(
      tableRowOf(requesterPage, `/requester/jobs/${personalJob.id}`),
      "已结案",
    );
    await expectRowBadge(
      tableRowOf(requesterPage, `/requester/jobs/${orgJob.id}`),
      "已结案",
    );
    const personalLinkZh = requesterPage.getByRole("link", {
      name: PERSONAL_JOB_TITLE,
      exact: true,
    });
    await expect(personalLinkZh).toHaveCount(1);
    await personalLinkZh.click();
    await expect(requesterPage).toHaveURL(
      new RegExp(`/requester/jobs/${personalJob.id}$`),
    );
    await expectStatusBadge(requesterPage, "已结案");

    // 中文下外壳导航的 aria-label 也翻（「发单方主导航」），两套都配。
    await clickNav(
      requesterPage,
      /^(Requester main navigation|发单方主导航)$/,
      /^(Organization|企业)$/,
    );
    await expect(requesterPage).toHaveURL(/\/requester\/organizations$/);
    const orgJobsLinkZh = requesterPage
      .locator("[data-organization-row]")
      .getByRole("link", { name: "工单", exact: true });
    await expect(orgJobsLinkZh).toHaveCount(1);
    await orgJobsLinkZh.click();
    await expect(requesterPage).toHaveURL(
      new RegExp(`/requester/organizations/${organization.id}/jobs$`),
    );
    await expectRowBadge(
      tableRowOf(requesterPage, `/requester/jobs/${orgJob.id}`),
      "已结案",
    );
    const orgLinkZh = requesterPage.getByRole("link", {
      name: ORG_JOB_TITLE,
      exact: true,
    });
    await expect(orgLinkZh).toHaveCount(1);
    await orgLinkZh.click();
    await expect(requesterPage).toHaveURL(
      new RegExp(`/requester/jobs/${orgJob.id}$`),
    );
    await expectStatusBadge(requesterPage, "已结案");
    await switchLang(requesterPage, "en", "/requester/jobs");

    // Worker 中文：结案单在「已完成」分组，徽章「已结案」。
    await switchLang(workerPage, "zh-CN", "/worker/assignments");
    await expect(
      workerPage.getByRole("heading", {
        level: 2,
        name: "已完成",
        exact: true,
      }),
    ).toHaveCount(1);
    await expect(
      workerPage.getByRole("heading", {
        level: 2,
        name: "进行中",
        exact: true,
      }),
    ).toHaveCount(1);
    for (const assignmentId of [personalAssignment.id, orgAssignment.id]) {
      const card = workerPage.locator(
        `a[href="/worker/assignments/${assignmentId}"]`,
      );
      await expect(card).toHaveCount(1);
      await expectRowBadge(card, "已结案");
      await expect(
        assignmentSection(workerPage, "已完成").locator(
          `a[href="/worker/assignments/${assignmentId}"]`,
        ),
      ).toHaveCount(1);
      await expect(
        assignmentSection(workerPage, "进行中").locator(
          `a[href="/worker/assignments/${assignmentId}"]`,
        ),
      ).toHaveCount(0);
    }
    await switchLang(workerPage, "en", "/worker/assignments");

    // iPhone 15 / Pixel 8 各截一张 My jobs 列表页：登录态存 storageState
    // 给设备 context 复用（不重复发码），先 goto("/") 再装 forbid，窄屏
    // 用手机底栏「Jobs」进列表。
    const requesterState = await requesterContext.storageState();
    for (const device of DEVICES) {
      const deviceContext = await browser.newContext({
        viewport: device.viewport,
        deviceScaleFactor: device.dpr,
        storageState: requesterState,
      });
      contexts.push(deviceContext);
      const devicePage = await deviceContext.newPage();
      await devicePage.goto("/");
      forbidDirectNavigation(devicePage);
      await clickNav(
        devicePage,
        /^Requester mobile navigation$/,
        /^(Jobs|工单)$/,
      );
      await expect(devicePage).toHaveURL(/\/requester\/jobs$/);
      await takeShot(
        testInfo,
        `resolved-dispute-badge-3655-my-jobs-${device.key}.png`,
        devicePage,
        devicePage.getByRole("link", { name: PERSONAL_JOB_TITLE, exact: true }),
        [],
        { viewport: device.viewport, dpr: device.dpr },
      );
    }
  } finally {
    for (const context of contexts) {
      await context.close();
    }
  }
});
