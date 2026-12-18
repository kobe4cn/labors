// Ban 4a（#2071，#1505 拆 1/2）：流程 1 走通检查——Operator 从侧栏
// 「Workers」给专用 Worker 下 Ban（带到期日）→ Worker 从通知铃进
// /worker/me#ban 看到理由与到期日，open Job 的「Grab this job」禁用并只
// 显示通用 Ban 文案（#1960 的设计，理由在列表顶部与 #ban 区块），已启用
// 的 Auto-Grab Rule 显示「Paused」；手上已 Check-in 的那张单照常从界面
// 交付（Submit evidence）、Requester 从界面确认验收，账本对这张 Job 新增
// 与未被 Ban 时一样的结算分录；Operator 在同一行提前解除，Worker 收到
// 解除通知、回到那张 open Job 的「Grab this job」可点。
//
// 三个专用账号整场各登录一次（发码有 60 秒 / 号码限频），登录后装
// forbidDirectNavigation：全程只走导航和页面点击。只有夹具造数（给
// Worker 补资料、发两张 Job、Grab 并 Check-in、预置一条已启用的
// Auto-Grab Rule）走测试进程；下 Ban、解除、交付、验收都走界面。
// playwright workers=1、
// 共享一个库：不 Ban 种子 worker-1 / worker-2，本用例的 Ban 在用例内
// 解除干净。验收会给专用 Worker 记一笔应付，而他没有银行账户：本文件按
// 字母序必须排在 main-flow 与 payout-walkthrough 之后，否则 main-flow
// 的「Payables waiting on a bank account」会多出一行（#2071 验收）。新 Worker 是 newcomer：Auto-Grab 的「Paused」断言要用 Ban
// 那条文案（banned 排资格判断第一位，#1963），不能只断言标题。
// 截图与两条流程的走通报告由 #2072 补，本票的步骤写成可复用的顺序。
import { expect, test, type BrowserContext, type Page } from "@playwright/test";

import { PRESET_CATEGORIES } from "../app/core/category";
import { EQUIPMENT_IDS } from "../app/core/equipment";
import { localDayKey } from "../app/i18n/datetime";
import { repo } from "./support/db";
import {
  PLACEHOLDER_PHOTO,
  grabAndCheckIn,
  publishE2eJob,
} from "./support/flow";
import { login } from "./support/login";
import { clickNav, forbidDirectNavigation } from "./support/navigation";

/**
 * 本文件独有的账号（号段 +6421000150 开头，不与别的文件共用）：
 * 发码有 60 秒 / 号码的限频，每个账号整场只登录一次。
 */
const ACCOUNTS = {
  requester: { id: "requester-2071", phone: "+64210001502", role: "requester" },
  worker: {
    id: "worker-2071",
    phone: "+64210001501",
    role: "worker",
    displayName: "Ban Flow Worker 2071",
  },
  operator: { id: "operator-2071", phone: "+64210001503", role: "operator" },
} as const;

const BAN_REASON = "Ban 4a walkthrough #2071";
const UNBAN_REASON = "Unban walkthrough #2071";

// 通知与 Ban 区块文案（app/i18n/en/notifications.ts、worker.ts，
// #2011 / #2012 定稿，不改）。
const BANNED_NOTICE =
  "The platform has paused you from grabbing new jobs. Open to see the reason and end date.";
const UNBANNED_NOTICE =
  "You can grab new jobs again. The platform has lifted the pause.";
const BAN_BLOCK_TITLE = "Paused from grabbing new jobs";
// Job 详情页被 Ban 时的通用文案（#1960 的设计：不带 Operator 写的理由）。
const BAN_GRAB_TEXT = "Your account has been banned from grabbing new jobs.";

const WORKER_NAME = ACCOUNTS.worker.displayName;
const DESKTOP = { width: 1280, height: 720 };

const IN_PROGRESS_TITLE = "E2E ban walkthrough flow 1 in-progress job";
const OPEN_TITLE = "E2E ban walkthrough flow 1 open job";

let requester: Page;
let worker: Page;
let operator: Page;
const contexts: BrowserContext[] = [];

test.beforeAll(async ({ browser }) => {
  const open = async (
    account: (typeof ACCOUNTS)[keyof typeof ACCOUNTS],
  ): Promise<Page> => {
    await repo.createUser(account);
    const context = await browser.newContext({ viewport: DESKTOP });
    contexts.push(context);
    const page = await context.newPage();
    // 每个账号整场只登录一次（发码 60 秒限频），登录后落在角色首页。
    await login(page, account.phone, "/");
    forbidDirectNavigation(page);
    return page;
  };
  requester = await open(ACCOUNTS.requester);
  worker = await open(ACCOUNTS.worker);
  operator = await open(ACCOUNTS.operator);
});

test.afterAll(async () => {
  for (const context of contexts) {
    await context.close();
  }
});

/** Operator：侧栏「Workers」→ /operator/workers，workers 项高亮。 */
async function openOperatorWorkers(page: Page): Promise<void> {
  await clickNav(page, /^Operator main navigation$/, /^Workers$/);
  await expect(page).toHaveURL(/\/operator\/workers$/);
  const item = page
    .getByRole("navigation", { name: "Operator main navigation" })
    .getByRole("link", { name: "Workers", exact: true });
  await expect(item).toHaveCount(1);
  await expect(item).toHaveAttribute("aria-current", "page");
}

/** 这张 Job 的账本条目（整表读出后按 jobId 过滤，写法同 main-flow）。 */
async function ledgerOf(jobId: string) {
  return (await repo.listLedgerEntries()).filter(
    (entry) => entry.jobId === jobId,
  );
}

/** 这张 Job 此刻的账本条目 id：后面的断言只看基线之后新增了什么。 */
async function ledgerBaseline(jobId: string): Promise<Set<string>> {
  const ids = new Set((await ledgerOf(jobId)).map((entry) => entry.id));
  expect(ids.size).toBeGreaterThan(0);
  return ids;
}

/** 基线之后这张 Job 新增的账本条目，每条压成 [from, to, amount, memo]。 */
async function ledgerAddedSince(jobId: string, baseline: ReadonlySet<string>) {
  return (await ledgerOf(jobId))
    .filter((entry) => !baseline.has(entry.id))
    .map((entry) => [entry.from, entry.to, entry.amount, entry.memo] as const);
}

test.describe.serial("Ban 走通流程 1", () => {
  test.setTimeout(240_000);

  test("下 Ban → 被拦 → 手上的单照常结算 → 提前解除 → 恢复 Grab（#2071）", async () => {
    // —— 夹具（测试进程）：Worker 资料、一张 Grab 并 Check-in 的进行中
    //    单、一张 open Job；再给 Worker 预置一条已启用的 Auto-Grab
    //    Rule（被 Ban 时 /worker/me/auto-grab 才有「Paused」区块可断言）。
    //    资料必须有（#387，ADR 0009「资料决定可见性」）：没填资料的
    //    Worker 什么 Job 都不可见（isJobVisibleToWorker 直接 false），
    //    接单列表会空、断言不到那张 open Job。形状同 seed（常驻
    //    Ōtāhuhu、半径 50km、全量 Category / Equipment，publishE2eJob
    //    默认的 Mount Wellington 在区内）。
    await repo.saveWorkerProfile({
      userId: ACCOUNTS.worker.id,
      homeSuburb: "Ōtāhuhu",
      homeCity: "Auckland",
      radiusKm: 50,
      categoryIds: PRESET_CATEGORIES.map((category) => category.id),
      equipment: [...EQUIPMENT_IDS],
    });
    const inProgressJob = await publishE2eJob(
      ACCOUNTS.requester.id,
      IN_PROGRESS_TITLE,
    );
    const openJob = await publishE2eJob(ACCOUNTS.requester.id, OPEN_TITLE);
    const assignment = await grabAndCheckIn(
      ACCOUNTS.worker.id,
      inProgressJob.id,
    );
    const autoGrabConfig = await repo.getAutoGrabConfig();
    await repo.saveAutoGrabRule({
      workerId: ACCOUNTS.worker.id,
      categoryIds: ["gardening"],
      areaMode: "maxDistance",
      maxDistanceKm: 10,
      minPriceCents: 5000,
      days: [1, 2, 3, 4, 5],
      startTime: "09:00",
      endTime: "17:00",
      dailyCap: autoGrabConfig.dailyCap,
      minIntervalMinutes: autoGrabConfig.minIntervalMinutes,
      enabled: true,
    });
    // 结算断言的基线：发布已记 Secured Amount + Service Fee 两笔。
    const ledgerBefore = await ledgerBaseline(inProgressJob.id);

    // —— 1. Operator「Workers」：该行填 Reason、NZ 明天到期 → Ban，
    //    行状态变 Banned、到期日是所填的那天。
    await openOperatorWorkers(operator);
    const row = operator.getByRole("row", { name: new RegExp(`^${WORKER_NAME}\\b`) });
    await expect(row).toHaveCount(1);
    await expect(row.getByRole("cell").nth(1)).toHaveText("Not banned");
    const [y, m, d] = localDayKey(new Date()).split("-").map(Number);
    const tomorrowNz = new Date(Date.UTC(y!, m! - 1, d! + 1))
      .toISOString()
      .slice(0, 10);
    await row.getByLabel("Reason").fill(BAN_REASON);
    await row.getByLabel("Expiry date (optional)").fill(tomorrowNz);
    await row.getByRole("button", { name: "Ban", exact: true }).click();
    await expect(row.getByRole("cell").nth(1)).toHaveText("Banned");
    await expect(row.getByRole("cell").nth(2)).toHaveText(tomorrowNz);

    // —— 2. Worker：通知铃 → Ban 通知 → /worker/me#ban 显示标题、到期
    //    日和 Operator 写的理由。
    const bell = worker.getByRole("link", {
      name: /^Notifications( \(\d+ unread\))?$/,
    });
    await expect(bell).toHaveCount(1);
    await bell.click();
    await expect(worker).toHaveURL(/\/worker\/notifications$/);
    const bannedNotice = worker.getByRole("button", { name: BANNED_NOTICE });
    await expect(bannedNotice).toHaveCount(1);
    await bannedNotice.click();
    await expect(worker).toHaveURL(/\/worker\/me#ban$/);
    const banBlock = worker.locator("#ban");
    await expect(banBlock).toHaveCount(1);
    const banAlert = banBlock.getByRole("alert");
    await expect(
      banAlert.getByText(BAN_BLOCK_TITLE, { exact: true }),
    ).toHaveCount(1);
    await expect(banAlert.getByText(/^Until /)).toHaveCount(1);
    await expect(
      banAlert.getByText(`Reason: ${BAN_REASON}`, { exact: true }),
    ).toHaveCount(1);

    // —— 3. Jobs：列表顶部同一份 Ban 提示（理由在这里断言）；点 open Job
    //    进详情，「Grab this job」禁用、只有通用 Ban 文案、没有理由。
    await clickNav(worker, /^Worker main navigation$/, /^Jobs$/);
    await expect(worker).toHaveURL(/\/worker\/jobs$/);
    const jobsBan = worker.locator("#ban");
    await expect(jobsBan).toHaveCount(1);
    await expect(
      jobsBan.getByText(BAN_BLOCK_TITLE, { exact: true }),
    ).toHaveCount(1);
    await expect(
      jobsBan.getByText(`Reason: ${BAN_REASON}`, { exact: true }),
    ).toHaveCount(1);
    const openCard = worker.locator(`a[href="/worker/jobs/${openJob.id}"]`);
    await expect(openCard).toHaveCount(1);
    await openCard.click();
    await expect(worker).toHaveURL(new RegExp(`/worker/jobs/${openJob.id}$`));
    const grabButton = worker.getByRole("button", { name: "Grab this job" });
    await expect(grabButton).toHaveCount(1);
    await expect(grabButton).toBeDisabled();
    const grabAlert = worker.getByRole("alert");
    await expect(grabAlert).toHaveCount(1);
    await expect(grabAlert.getByText(BAN_GRAB_TEXT, { exact: true })).toHaveCount(1);
    await expect(grabAlert.getByText(BAN_REASON)).toHaveCount(0);

    // Me → Auto-Grab Rule：已启用规则被 Ban 显示「Paused」区块，正文是
    // Ban 那条（banned 排资格判断第一位，不落 newcomer 文案）。
    await clickNav(worker, /^Worker main navigation$/, /^Me$/);
    await expect(worker).toHaveURL(/\/worker\/me$/);
    const autoGrabLink = worker.getByRole("link", {
      name: "Auto-Grab Rule",
      exact: true,
    });
    await expect(autoGrabLink).toHaveCount(1);
    await autoGrabLink.click();
    await expect(worker).toHaveURL(/\/worker\/me\/auto-grab$/);
    const paused = worker.getByTestId("auto-grab-paused");
    await expect(paused).toHaveCount(1);
    await expect(paused.getByText("Paused", { exact: true })).toHaveCount(1);
    await expect(paused.getByText(BAN_GRAB_TEXT, { exact: true })).toHaveCount(1);
    await expect(paused.getByText(/tier is Newcomer/)).toHaveCount(0);

    // —— 4. 手上的单照常做完结算：Assignments → 这张单 → Submit evidence
    //    （界面交付），状态推进到 Evidence submitted。
    await clickNav(worker, /^Worker main navigation$/, /^Assignments$/);
    await expect(worker).toHaveURL(/\/worker\/assignments$/);
    const assignmentCard = worker.locator(
      `a[href="/worker/assignments/${assignment.id}"]`,
    );
    await expect(assignmentCard).toHaveCount(1);
    await assignmentCard.click();
    await expect(worker).toHaveURL(
      new RegExp(`/worker/assignments/${assignment.id}$`),
    );
    const submitButton = worker.getByRole("button", { name: "Submit evidence" });
    await expect(submitButton).toHaveCount(1);
    await worker
      .locator('input[name="photos"]')
      .setInputFiles([PLACEHOLDER_PHOTO, PLACEHOLDER_PHOTO]);
    await worker.locator('textarea[name="note"]').fill("All done, photos attached.");
    await submitButton.click();
    // 提交后完工表单收起、徽章推进到 Evidence submitted。
    await expect(submitButton).toHaveCount(0);
    await expect(
      worker
        .getByRole("heading", { level: 1 })
        .getByText("Evidence submitted", { exact: true }),
    ).toBeVisible();

    // Requester：My jobs → 点标题进详情 → Confirm acceptance → 弹窗按
    // Job 价格确认。被 Ban 的 Worker 的单照常验收。
    await clickNav(
      requester,
      /^Requester (main|mobile) navigation$/,
      /^(My jobs|Jobs)$/,
    );
    await expect(requester).toHaveURL(/\/requester\/jobs$/);
    const titleLink = requester.getByRole("link", {
      name: IN_PROGRESS_TITLE,
      exact: true,
    });
    await expect(titleLink).toHaveCount(1);
    await titleLink.click();
    await expect(requester).toHaveURL(
      new RegExp(`/requester/jobs/${inProgressJob.id}$`),
    );
    const confirmButton = requester.getByRole("button", {
      name: "Confirm acceptance",
    });
    await expect(confirmButton).toHaveCount(1);
    await confirmButton.click();
    const dialog = requester.getByRole("dialog");
    await expect(dialog).toBeVisible();
    await expect(
      dialog.getByText("The worker will receive NZ$120.00"),
    ).toHaveCount(1);
    await dialog.getByRole("button", { name: "Confirm", exact: true }).click();
    await expect(
      requester
        .getByRole("heading", { level: 1 })
        .getByText("Accepted", { exact: true }),
    ).toBeVisible();
    await expect(
      requester.getByRole("button", { name: "Confirm acceptance" }),
    ).toHaveCount(0);

    // 库里核对：Assignment 进入已验收；账本对这张 Job 恰好新增一条结算
    // 分录（Secured Amount 全额转 Worker 应付，与未被 Ban 时一样）。
    const settled = await repo.getAssignment(assignment.id);
    expect(settled?.status).toBe("accepted");
    expect(await ledgerAddedSince(inProgressJob.id, ledgerBefore)).toEqual([
      [`SECURED:${inProgressJob.id}`, `PAYABLE:${ACCOUNTS.worker.id}`, 12000, "Acceptance"],
    ]);

    // Worker 回看手上那张单：徽章 Accepted（被 Ban 不影响这张单结算）。
    await clickNav(worker, /^Worker main navigation$/, /^Assignments$/);
    await expect(worker).toHaveURL(/\/worker\/assignments$/);
    const acceptedCard = worker.locator(
      `a[href="/worker/assignments/${assignment.id}"]`,
    );
    await expect(acceptedCard).toHaveCount(1);
    await acceptedCard.click();
    await expect(worker).toHaveURL(
      new RegExp(`/worker/assignments/${assignment.id}$`),
    );
    await expect(
      worker
        .getByRole("heading", { level: 1 })
        .getByText("Accepted", { exact: true }),
    ).toBeVisible();

    // —— 5. Operator 在同一行填理由 → Unban：行状态回到 Not banned、
    //    到期日清空（提前解除，不用等到期）。
    await openOperatorWorkers(operator);
    const rowAfter = operator.getByRole("row", {
      name: new RegExp(`^${WORKER_NAME}\\b`),
    });
    await expect(rowAfter).toHaveCount(1);
    await rowAfter.getByLabel("Reason").fill(UNBAN_REASON);
    await rowAfter.getByRole("button", { name: "Unban", exact: true }).click();
    await expect(rowAfter.getByRole("cell").nth(1)).toHaveText("Not banned");
    await expect(rowAfter.getByRole("cell").nth(2)).toHaveText("—");

    // Worker：通知铃收到解除通知；点开回「我的」页，#ban 提示消失。
    const bellAfter = worker.getByRole("link", {
      name: /^Notifications( \(\d+ unread\))?$/,
    });
    await expect(bellAfter).toHaveCount(1);
    await bellAfter.click();
    await expect(worker).toHaveURL(/\/worker\/notifications$/);
    const unbannedNotice = worker.getByRole("button", { name: UNBANNED_NOTICE });
    await expect(unbannedNotice).toHaveCount(1);
    await unbannedNotice.click();
    await expect(worker).toHaveURL(/\/worker\/me$/);
    // 先断言页面已加载（credentials 链接在），再断言提示区块没了。
    await expect(
      worker.getByRole("link", { name: "My credentials" }),
    ).toHaveCount(1);
    await expect(worker.locator("#ban")).toHaveCount(0);

    // 回到那张 open Job 详情：「Grab this job」可点、Ban 提示没了。
    await clickNav(worker, /^Worker main navigation$/, /^Jobs$/);
    await expect(worker).toHaveURL(/\/worker\/jobs$/);
    await expect(worker.locator("#ban")).toHaveCount(0);
    const openCardAfter = worker.locator(`a[href="/worker/jobs/${openJob.id}"]`);
    await expect(openCardAfter).toHaveCount(1);
    await openCardAfter.click();
    await expect(worker).toHaveURL(new RegExp(`/worker/jobs/${openJob.id}$`));
    const grabAfter = worker.getByRole("button", { name: "Grab this job" });
    await expect(grabAfter).toHaveCount(1);
    await expect(grabAfter).toBeEnabled();
    await expect(worker.getByRole("alert")).toHaveCount(0);
  });
});
