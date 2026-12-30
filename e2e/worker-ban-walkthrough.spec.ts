// Ban 走通检查（#1505 拆 1/2 = #2071 流程 1，拆 2/2 = #2072/#2073 流程 2）：
// 流程 1——Operator 从侧栏「Workers」给专用 Worker 下 Ban（带到期日）→
// Worker 从通知铃进 /worker/me#ban 看到理由与到期日，open Job 的「Grab
// this job」禁用并只显示通用 Ban 文案（#1960 的设计，理由在列表顶部与
// #ban 区块），已启用的 Auto-Grab Rule 显示「Paused」；手上已 Check-in 的
// 那张单照常从界面交付（Submit evidence）、Requester 从界面确认验收，
// 账本对这张 Job 新增与未被 Ban 时一样的结算分录；Operator 在同一行提前
// 解除，Worker 收到解除通知、回到那张 open Job 的「Grab this job」可点。
// 流程 2——不解除，到期自动恢复（#2073）：Operator 从「Workers」表单给
// worker2 下 Ban、设 NZ 后天的日期（见 banExpiryNzIso；worker2 会
// 收到 Ban 通知，通知路径流程 1 已断言，流程 2 不进通知铃、从 Jobs 进）。
// 到期前 Grab 禁用、Operator 行 Banned、Auto-Grab「Paused」是 Ban 文案。
// 服务端判定用墙钟（serverClock，无可替换的时钟端口），e2e 拨不了时钟：
// 到期前跑 dev 专用 CLI scripts/dev-expire-ban-cli.ts，给该 Worker 追加一条
// expires_at 已过去的 ban 事件（不改、不删旧事件；#2073 人的决定：方案 E
// 不动时钟改数据；CLI 是本文件唯一的旁路），再从导航重新进页面一次性
// 断言（不再 expect.poll）：Grab 可点并 Grab 成功、Operator 行 Not banned、
// Paused 块不消失（paused = enabled && !eligibility.ok）但原因换成
// Newcomer 文案（新 Worker 还没做过 Job）。
// 每一步在 1280 宽和 390 宽（en）各存一张整页截图到 test-results/，走通
// 报告按截图文件名列在 #1493。
// 四个专用账号整场各登录一次（发码有 60 秒 / 号码限频），登录后装
// forbidDirectNavigation：全程只走导航和页面点击（流程 2 只有 dev CLI 让
// Ban 到期走子进程）。playwright workers=1、共享一个库：不 Ban 种子
// worker-1 / worker-2，本文件的 Ban 要么提前解除（流程 1）、要么到期
// （流程 2 由 CLI 追加的已到期事件推成未 Ban），用例结束时都失效。验收
// 会给专用 Worker 记一笔应付，而他没有银行账户：本文件按字母序必须排在
// main-flow 与 payout-walkthrough 之后，否则 main-flow 的「Payables waiting
// on a bank account」会多出一行（#2071 验收）。
// 新 Worker 是 newcomer：Auto-Grab 的「Paused」断言要用 Ban 那条文案
// （banned 排资格判断第一位，#1963），不能只断言标题。
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { expect, test, type BrowserContext, type Page } from "@playwright/test";

import { PRESET_CATEGORIES } from "../app/core/category";
import { EQUIPMENT_IDS } from "../app/core/equipment";
import { formatDayKey, localDayKey } from "../app/i18n/datetime";
import { parseExpiryDate } from "../app/operator/credential-review-form";
import { repo } from "./support/db";
import {
  PLACEHOLDER_PHOTO,
  grabAndCheckIn,
  publishE2eJob,
} from "./support/flow";
import { gotoOpenJobCard } from "./support/job-toolbar";
import { login } from "./support/login";
import { clickNav, forbidDirectNavigation } from "./support/navigation";
import { fullPageScreenshot } from "./support/screenshot";

const TSX = fileURLToPath(new URL("../node_modules/.bin/tsx", import.meta.url));
const EXPIRE_BAN_CLI = fileURLToPath(
  new URL("../scripts/dev-expire-ban-cli.ts", import.meta.url),
);

/**
 * 本文件独有的账号（号段 +6421000150 开头，不与别的文件共用）：
 * 发码有 60 秒 / 号码的限频，每个账号整场只登录一次。
 * worker2 只给流程 2 用：Operator 表单下 Ban（有通知可点，流程 2 不进
 * 通知铃）、dev CLI 让它到期后从导航进入 Grab。
 */
const ACCOUNTS = {
  requester: { id: "requester-2071", phone: "+64210001502", role: "requester" },
  worker: {
    id: "worker-2071",
    phone: "+64210001501",
    role: "worker",
    displayName: "Ban Flow Worker 2071",
  },
  worker2: {
    id: "worker-2072",
    phone: "+64210001504",
    role: "worker",
    displayName: "Ban Flow Worker 2072",
  },
  operator: { id: "operator-2071", phone: "+64210001503", role: "operator" },
} as const;

const BAN_REASON = "Ban 4a walkthrough #2071";
const BAN_REASON_2 = "Ban 4b walkthrough #2072";
const UNBAN_REASON = "Unban walkthrough #2071";

// 通知与 Ban 区块文案（app/i18n/en/notifications.ts、worker.ts）。
// 解除通知与 Ban 区块仍是 #2011 / #2012 定稿不改；Ban 通知 #3314 起带
// 到期日与理由（渲染时读当前 Ban 状态拼出，见 bannedNoticeWithReason）。
const UNBANNED_NOTICE =
  "You can grab new jobs again. The platform has lifted the pause.";
const BAN_BLOCK_TITLE = "Paused from grabbing new jobs";
// Job 详情页被 Ban 时的通用文案（#1960 的设计：不带 Operator 写的理由；
// #3307 起与横幅同套 paused 口径，不再写 banned）。
const BAN_GRAB_TEXT = "You've been paused from grabbing new jobs.";

const WORKER_NAME = ACCOUNTS.worker.displayName;
const WORKER2_NAME = ACCOUNTS.worker2.displayName;

const IN_PROGRESS_TITLE = "E2E ban walkthrough flow 1 in-progress job";
const OPEN_TITLE = "E2E ban walkthrough flow 1 open job";
const FLOW2_OPEN_TITLE = "E2E ban walkthrough flow 2 open job";

type Viewport = { width: number; height: number };

const DESKTOP: Viewport = { width: 1280, height: 720 };
const MOBILE: Viewport = { width: 390, height: 844 };

type Flow = "flow1" | "flow2";

interface Step {
  /** 截图文件名里的一段：<序号>-<角色>-<描述>。 */
  shot: string;
  page: Page;
  /** 从所在页点导航进到目标页；两种宽度下都走一遍。 */
  enter: () => Promise<void>;
  /** 这一步的状态；两种宽度下都要成立。 */
  verify: () => Promise<void>;
  /** 离开这一步的动作：只在主宽度、两张截图都截完之后做。 */
  act?: () => Promise<void>;
}

let requester: Page;
let worker: Page;
let worker2: Page;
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
  worker2 = await open(ACCOUNTS.worker2);
  operator = await open(ACCOUNTS.operator);
});

test.afterAll(async () => {
  for (const context of contexts) {
    await context.close();
  }
});

/** NZ 时区「后天」的 ISO 日期（YYYY-MM-DD），两个流程的 Ban 到期日都用它。
 *  Workers 行的到期日显示的就是这一天（expiresLabelOf 取
 *  localDayKey(expiresAt - 1ms)）。不取表单能设的最早一天「明天」
 *  （#2299）：取值和提交之间跨过 NZ 午夜时，「明天」变成今天，服务端按
 *  「必须晚于今天」挡成 400，行状态停在 Not banned。 */
function banExpiryNzIso(): string {
  const [y, m, d] = localDayKey(new Date()).split("-").map(Number);
  return new Date(Date.UTC(y!, m! - 1, d! + 2)).toISOString().slice(0, 10);
}

/** Ban 通知文案（#3314，NOTI-029）：带到期日与理由。到期日与 Operator
 *  表单提交的同源——服务端用 parseExpiryDate 把所填 NZ 日期换成次日
 *  00:00（NZ 时间）的 Date，通知写最后生效日（即所填那天，含当天）；
 *  通知页渲染时读当前 Ban 状态，下着 Ban 看就是这条。 */
function bannedNoticeWithReason(
  reason: string,
  expiresOnNzIso: string,
): string {
  const expiresAt = parseExpiryDate(expiresOnNzIso, new Date());
  if (expiresAt === null) {
    throw new Error(`ban 到期日 ${expiresOnNzIso} 已不是未来的日期`);
  }
  return `The platform has paused you from grabbing new jobs until ${formatDayKey(localDayKey(new Date(expiresAt.getTime() - 1)), "en")} (inclusive). Reason: ${reason}. You can grab again automatically after that date; see Me for details.`;
}

/** 跑 dev 专用 CLI 让指定手机号 Worker 的 Ban 到期（#2073）：流程 2 全程
 *  唯一的旁路，其余只走导航和页面点击。用 Playwright 进程自己的 env
 *  （DATABASE_URL 等由 e2e/run.ts 注入；测试进程没设 NODE_ENV=production，
 *  只有 run.ts 起的服务进程设了，CLI 的 isProduction() 不会拒绝运行）。 */
function runExpireBanCli(
  phone: string,
): { status: number; stdout: string; stderr: string } {
  const result = spawnSync(TSX, [EXPIRE_BAN_CLI, phone], {
    encoding: "utf8",
    timeout: 60_000,
    env: process.env,
  });
  if (result.error) throw result.error;
  return {
    status: result.status ?? -1,
    stdout: result.stdout,
    stderr: result.stderr,
  };
}

/** Operator：窄屏（lg 以下）侧栏收起，先点 ☰ 展开（展开后它的标签变成
 *  Collapse sidebar）；宽屏没有这个按钮。 */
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

/** Operator：窄屏把侧栏浮层关掉——浮层打开时它会盖住下面的表格，截图里就
 *  看不到 Workers 行了。关浮层不能点浮层里那个 ☰：浮层打开期间 header +
 *  main 整列是 inert（shell-operator.tsx #1150 的焦点管理），☰ 标签虽变成
 *  「Collapse sidebar」却收不到点击；关浮层要用遮罩（aria-hidden 的
 *  backdrop，onClick 关浮层），点在抽屉（w-60 = 240px）右侧。宽屏没有
 *  浮层，是空操作。 */
async function collapseSidebar(page: Page): Promise<void> {
  if ((page.viewportSize()?.width ?? 0) >= 1024) return;
  const backdrop = page.locator("div[aria-hidden=true].fixed.inset-0.z-30");
  if ((await backdrop.count()) > 0) {
    await backdrop.click({ position: { x: 320, y: 400 } });
    await expect(
      page.getByRole("button", { name: "Expand sidebar", exact: true }),
    ).toHaveCount(1);
  }
}

/** Operator：侧栏「Workers」→ /operator/workers，workers 项高亮。 */
async function openOperatorWorkers(page: Page): Promise<void> {
  await expandSidebar(page);
  await clickNav(page, /^Operator main navigation$/, /^Workers$/);
  await expect(page).toHaveURL(/\/operator\/workers$/);
  // 点导航是整页跳转，窄屏侧栏又收起、「Workers」链接不进可访问性树
  // （ payout / warranty 两个走通文件因此只断 URL）：先展开再断言高亮，
  // 宽屏本来就展开，这步是空操作。
  await expandSidebar(page);
  const item = page
    .getByRole("navigation", { name: "Operator main navigation" })
    .getByRole("link", { name: "Workers", exact: true });
  await expect(item).toHaveCount(1);
  await expect(item).toHaveAttribute("aria-current", "page");
  // 窄屏截图要在侧栏收起后拍（展开态是浮层会盖住表格）；断言已做完，收回去。
  await collapseSidebar(page);
}

/** Worker：导航「Jobs」→ /worker/jobs。 */
async function openWorkerJobs(page: Page): Promise<void> {
  await clickNav(page, /^Worker main navigation$/, /^Jobs$/);
  await expect(page).toHaveURL(/\/worker\/jobs$/);
}

/** Worker：Jobs 列表点这张 open Job 的卡片进详情。 */
async function openWorkerOpenJob(page: Page, jobId: string): Promise<void> {
  await openWorkerJobs(page);
  // 抢单页分页后（#3089）共用库里的单可能超过一页：逐页点下一页找到卡片。
  const card = await gotoOpenJobCard(page, jobId, { navigate: false });
  await expect(card).toHaveCount(1);
  await card.click();
  await expect(page).toHaveURL(new RegExp(`/worker/jobs/${jobId}$`));
}

/** Worker：导航「Me」→「Auto-Grab Rule」→ /worker/me/auto-grab。 */
async function openWorkerAutoGrab(page: Page): Promise<void> {
  await clickNav(page, /^Worker main navigation$/, /^Me$/);
  await expect(page).toHaveURL(/\/worker\/me$/);
  const autoGrabLink = page.getByRole("link", {
    name: "Auto-Grab Rule",
    exact: true,
  });
  await expect(autoGrabLink).toHaveCount(1);
  await autoGrabLink.click();
  await expect(page).toHaveURL(/\/worker\/me\/auto-grab$/);
}

/** Worker：导航「Assignments」→ 点这张单的卡片进详情。 */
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

/** Worker：顶栏通知铃 → /worker/notifications。 */
async function openWorkerNotifications(page: Page): Promise<void> {
  const bell = page.getByRole("link", {
    name: /^Notifications( \(\d+ unread\))?$/,
  });
  await expect(bell).toHaveCount(1);
  await bell.click();
  await expect(page).toHaveURL(/\/worker\/notifications$/);
}

/** Worker：通知铃 → 点这条通知 → markReadAndRedirect 跳到目的地。已读的
 *  通知仍留在列表里（notification-list.tsx 按行渲染），可重复点。 */
async function openWorkerNotice(
  page: Page,
  text: string,
  url: RegExp,
): Promise<void> {
  await openWorkerNotifications(page);
  const notice = page.getByRole("button", { name: text });
  await expect(notice).toHaveCount(1);
  await notice.click();
  await expect(page).toHaveURL(url);
}

/** Requester：导航「My jobs」（窄屏文字是「Jobs」）→ 点标题进详情。 */
async function openRequesterJob(
  page: Page,
  jobId: string,
  title: string,
): Promise<void> {
  await clickNav(page, /^Requester (main|mobile) navigation$/, /^(My jobs|Jobs)$/);
  await expect(page).toHaveURL(/\/requester\/jobs$/);
  const titleLink = page.getByRole("link", { name: title, exact: true });
  await expect(titleLink).toHaveCount(1);
  await titleLink.click();
  await expect(page).toHaveURL(new RegExp(`/requester/jobs/${jobId}$`));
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

/** 截一张整页图；390 宽下顺带断言页面没有横向溢出。 */
async function capture(page: Page, shot: string, viewport: Viewport) {
  if (viewport === MOBILE) {
    const scrollWidth = await page.evaluate(
      () => document.documentElement.scrollWidth,
    );
    expect(scrollWidth, `${shot}：390 宽下页面出现横向溢出`).toBeLessThanOrEqual(
      MOBILE.width,
    );
  }
  const width = viewport === DESKTOP ? "desktop" : "390";
  await fullPageScreenshot(
    page,
    `test-results/ban-1505-${shot}-${width}-en.png`,
  );
}

/** 走一步：另一宽度进一次并截图 → 主宽度进一次、截图 → 做动作。 */
async function walkthrough(flow: Flow, primary: Viewport, step: Step): Promise<void> {
  const shot = `${flow}-${step.shot}`;
  const other = primary === DESKTOP ? MOBILE : DESKTOP;
  await step.page.setViewportSize(other);
  await step.enter();
  await step.verify();
  await capture(step.page, shot, other);
  await step.page.setViewportSize(primary);
  await step.enter();
  await step.verify();
  await capture(step.page, shot, primary);
  await step.act?.();
}

test.describe.serial("Ban 走通检查", () => {
  test.setTimeout(240_000);

  test("流程 1：下 Ban → 被拦 → 手上的单照常结算 → 提前解除 → 恢复 Grab（#2071）", async () => {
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
    // Operator 表单填 NZ 的「后天」；Workers 行的到期日显示的就是这一天
    // （expiresLabelOf 取 localDayKey(expiresAt - 1ms)）。Ban 通知文案
    // 带到期日与理由（#3314），到期日从所填日期按服务端同一套解析算出。
    const banExpiry = banExpiryNzIso();
    const bannedNoticeCopy = bannedNoticeWithReason(BAN_REASON, banExpiry);

    const flow = "flow1";
    const step = (step: Step) => walkthrough(flow, DESKTOP, step);

    // 0–1. Operator「Workers」：该行先是 Not banned；填 Reason、NZ 后天
    //      到期 → Ban，行状态变 Banned、到期日是所填的那天（重新进页面
    //      仍在）。
    await step({
      shot: "00-operator-not-banned",
      page: operator,
      enter: () => openOperatorWorkers(operator),
      verify: async () => {
        const row = operator.getByRole("row", {
          name: new RegExp(`^${WORKER_NAME}\\b`),
        });
        await expect(row).toHaveCount(1);
        await expect(row.getByRole("cell").nth(1)).toHaveText("Not banned");
      },
      act: async () => {
        const row = operator.getByRole("row", {
          name: new RegExp(`^${WORKER_NAME}\\b`),
        });
        await row.getByLabel("Reason").fill(BAN_REASON);
        await row.getByLabel("Expiry date (optional)").fill(banExpiry);
        await row.getByRole("button", { name: "Ban", exact: true }).click();
        await expect(row.getByRole("cell").nth(1)).toHaveText("Banned");
        await expect(row.getByRole("cell").nth(2)).toHaveText(banExpiry);
      },
    });
    await step({
      shot: "01-operator-banned",
      page: operator,
      enter: () => openOperatorWorkers(operator),
      verify: async () => {
        const row = operator.getByRole("row", {
          name: new RegExp(`^${WORKER_NAME}\\b`),
        });
        await expect(row).toHaveCount(1);
        await expect(row.getByRole("cell").nth(1)).toHaveText("Banned");
        await expect(row.getByRole("cell").nth(2)).toHaveText(banExpiry);
      },
    });

    // 2–3. Worker：通知铃列出 Ban 通知（#3314：文案带到期日与理由）；点开
    //      → /worker/me#ban 显示标题、到期日和 Operator 写的理由。
    await step({
      shot: "02-worker-notice-banned",
      page: worker,
      enter: () => openWorkerNotifications(worker),
      verify: async () => {
        await expect(
          worker.getByRole("button", { name: bannedNoticeCopy }),
        ).toHaveCount(1);
      },
      act: async () => {
        const bannedNotice = worker.getByRole("button", {
          name: bannedNoticeCopy,
        });
        await expect(bannedNotice).toHaveCount(1);
        await bannedNotice.click();
        await expect(worker).toHaveURL(/\/worker\/me#ban$/);
      },
    });
    await step({
      shot: "03-worker-me-ban",
      page: worker,
      enter: () =>
        openWorkerNotice(worker, bannedNoticeCopy, /\/worker\/me#ban$/),
      verify: async () => {
        const banBlock = worker.locator("#ban");
        await expect(banBlock).toHaveCount(1);
        const banAlert = banBlock.getByRole("alert");
        await expect(
          banAlert.getByText(BAN_BLOCK_TITLE, { exact: true }),
        ).toHaveCount(1);
        await expect(banAlert.getByText(/^Until /)).toHaveCount(1);
        await expect(
          banAlert.getByText("Reason:", { exact: true }),
        ).toHaveCount(1);
        await expect(
          banAlert.getByText(BAN_REASON, { exact: true }),
        ).toHaveCount(1);
      },
    });

    // 4–6. Jobs：列表顶部同一份 Ban 提示（理由在这里断言）；点 open Job
    //      进详情，「Grab this job」禁用、只有通用 Ban 文案、没有理由；
    //      Me → Auto-Grab Rule：已启用规则被 Ban 显示「Paused」，正文是
    //      Ban 那条（banned 排资格判断第一位，不落 newcomer 文案）。
    await step({
      shot: "04-worker-jobs-banned",
      page: worker,
      enter: () => openWorkerJobs(worker),
      verify: async () => {
        const jobsBan = worker.locator("#ban");
        await expect(jobsBan).toHaveCount(1);
        await expect(
          jobsBan.getByText(BAN_BLOCK_TITLE, { exact: true }),
        ).toHaveCount(1);
        await expect(
          jobsBan.getByText("Reason:", { exact: true }),
        ).toHaveCount(1);
        await expect(
          jobsBan.getByText(BAN_REASON, { exact: true }),
        ).toHaveCount(1);
        // 抢单页分页后（#3089）共用库里的单可能超过一页：逐页点下一页找到
        // 这张单所在页再断言卡片（Ban 横幅的有无每页一致，找到后再断言一次）。
        await expect(
          await gotoOpenJobCard(worker, openJob.id, { navigate: false }),
        ).toHaveCount(1);
        await expect(jobsBan).toHaveCount(1);
      },
    });
    await step({
      shot: "05-worker-job-grab-disabled",
      page: worker,
      enter: () => openWorkerOpenJob(worker, openJob.id),
      verify: async () => {
        const grabButton = worker.getByRole("button", { name: "Grab this job" });
        await expect(grabButton).toHaveCount(1);
        await expect(grabButton).toBeDisabled();
        const grabAlert = worker.getByRole("alert");
        await expect(grabAlert).toHaveCount(1);
        await expect(
          grabAlert.getByText(BAN_GRAB_TEXT, { exact: true }),
        ).toHaveCount(1);
        await expect(grabAlert.getByText(BAN_REASON)).toHaveCount(0);
      },
    });
    await step({
      shot: "06-worker-auto-grab-paused",
      page: worker,
      enter: () => openWorkerAutoGrab(worker),
      verify: async () => {
        const paused = worker.getByTestId("auto-grab-paused");
        await expect(paused).toHaveCount(1);
        await expect(paused.getByText("Paused", { exact: true })).toHaveCount(1);
        await expect(
          paused.getByText(BAN_GRAB_TEXT, { exact: true }),
        ).toHaveCount(1);
        await expect(paused.getByText(/tier is Newcomer/)).toHaveCount(0);
      },
    });

    // 7–8. 手上的单照常做完结算：Assignments → 这张单 → Submit evidence
    //      （界面交付），状态推进到 Evidence submitted。
    await step({
      shot: "07-worker-assignment-inprogress",
      page: worker,
      enter: () => openWorkerAssignment(worker, assignment.id),
      verify: async () => {
        await expect(
          worker.getByRole("button", { name: "Submit evidence" }),
        ).toHaveCount(1);
      },
      act: async () => {
        const submitButton = worker.getByRole("button", {
          name: "Submit evidence",
        });
        // 动文件控件前等 hydrate 翻面（#2642）：客户端导航进来翻面还没完
        // 成，翻面前在原生 input 上设的文件会在重建后整个丢掉。
        await expect(
          worker.getByText("Take photo", { exact: true }),
        ).toBeVisible();
        await worker
          .locator('input[name="photos"]')
          .setInputFiles([PLACEHOLDER_PHOTO, PLACEHOLDER_PHOTO]);
        await worker
          .locator('textarea[name="note"]')
          .fill("All done, photos attached.");
        await submitButton.click();
        // 提交后完工表单收起、徽章推进到 Evidence submitted。
        await expect(submitButton).toHaveCount(0);
        await expect(
          worker
            .getByRole("heading", { level: 1 })
            .getByText("Evidence submitted", { exact: true }),
        ).toBeVisible();
      },
    });
    await step({
      shot: "08-worker-evidence-submitted",
      page: worker,
      enter: () => openWorkerAssignment(worker, assignment.id),
      verify: async () => {
        await expect(
          worker.getByRole("button", { name: "Submit evidence" }),
        ).toHaveCount(0);
        await expect(
          worker
            .getByRole("heading", { level: 1 })
            .getByText("Evidence submitted", { exact: true }),
        ).toBeVisible();
      },
    });

    // 9–10. Requester：My jobs → 点标题进详情 → Confirm acceptance →
    //       弹窗按 Job 价格确认。被 Ban 的 Worker 的单照常验收；库里
    //       核对 Assignment 进入已验收、账本对这张 Job 恰好新增一条
    //       结算分录（Secured Amount 全额转 Worker 应付，与未被 Ban 时
    //       一样）。
    await step({
      shot: "09-requester-confirm",
      page: requester,
      enter: () => openRequesterJob(requester, inProgressJob.id, IN_PROGRESS_TITLE),
      verify: async () => {
        await expect(
          requester.getByRole("button", { name: "Confirm acceptance" }),
        ).toHaveCount(1);
      },
      act: async () => {
        const confirmButton = requester.getByRole("button", {
          name: "Confirm acceptance",
        });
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
        const settled = await repo.getAssignment(assignment.id);
        expect(settled?.status).toBe("accepted");
        expect(await ledgerAddedSince(inProgressJob.id, ledgerBefore)).toEqual([
          [
            `SECURED:${inProgressJob.id}`,
            `PAYABLE:${ACCOUNTS.worker.id}`,
            12000,
            "Acceptance",
          ],
        ]);
      },
    });
    await step({
      shot: "10-requester-accepted",
      page: requester,
      enter: () => openRequesterJob(requester, inProgressJob.id, IN_PROGRESS_TITLE),
      verify: async () => {
        await expect(
          requester
            .getByRole("heading", { level: 1 })
            .getByText("Accepted", { exact: true }),
        ).toBeVisible();
        await expect(
          requester.getByRole("button", { name: "Confirm acceptance" }),
        ).toHaveCount(0);
      },
    });

    // 11. Worker 回看手上那张单：徽章 Accepted（被 Ban 不影响这张单结算）。
    await step({
      shot: "11-worker-assignment-accepted",
      page: worker,
      enter: () => openWorkerAssignment(worker, assignment.id),
      verify: async () => {
        await expect(
          worker
            .getByRole("heading", { level: 1 })
            .getByText("Accepted", { exact: true }),
        ).toBeVisible();
      },
    });

    // 12–14. Operator 在同一行填理由 → Unban：行状态回到 Not banned、
    //        到期日清空（提前解除，不用等到期）。Worker：通知铃收到解除
    //        通知；点开回「我的」页，#ban 提示消失。
    await step({
      shot: "12-operator-unbanned",
      page: operator,
      enter: () => openOperatorWorkers(operator),
      verify: async () => {
        const rowAfter = operator.getByRole("row", {
          name: new RegExp(`^${WORKER_NAME}\\b`),
        });
        await expect(rowAfter).toHaveCount(1);
        await expect(rowAfter.getByRole("cell").nth(1)).toHaveText("Banned");
      },
      act: async () => {
        const rowAfter = operator.getByRole("row", {
          name: new RegExp(`^${WORKER_NAME}\\b`),
        });
        await rowAfter.getByLabel("Reason").fill(UNBAN_REASON);
        await rowAfter.getByRole("button", { name: "Unban", exact: true }).click();
        await expect(rowAfter.getByRole("cell").nth(1)).toHaveText("Not banned");
        await expect(rowAfter.getByRole("cell").nth(2)).toHaveText("—");
      },
    });
    await step({
      shot: "13-worker-notice-unbanned",
      page: worker,
      enter: () => openWorkerNotifications(worker),
      verify: async () => {
        await expect(
          worker.getByRole("button", { name: UNBANNED_NOTICE }),
        ).toHaveCount(1);
      },
      act: async () => {
        const unbannedNotice = worker.getByRole("button", {
          name: UNBANNED_NOTICE,
        });
        await expect(unbannedNotice).toHaveCount(1);
        await unbannedNotice.click();
        await expect(worker).toHaveURL(/\/worker\/me$/);
      },
    });
    await step({
      shot: "14-worker-me-unbanned",
      page: worker,
      enter: () => openWorkerNotice(worker, UNBANNED_NOTICE, /\/worker\/me$/),
      verify: async () => {
        // 先断言页面已加载（credentials 链接在），再断言提示区块没了。
        await expect(
          worker.getByRole("link", { name: "My credentials" }),
        ).toHaveCount(1);
        await expect(worker.locator("#ban")).toHaveCount(0);
      },
    });

    // 15–16. 回到 Jobs（Ban 提示没了）→ open Job 详情：「Grab this job」
    //        可点、没有 alert。
    await step({
      shot: "15-worker-jobs-unbanned",
      page: worker,
      enter: () => openWorkerJobs(worker),
      verify: async () => {
        await expect(worker.locator("#ban")).toHaveCount(0);
        // 抢单页分页后（#3089）共用库里的单可能超过一页：逐页点下一页找到
        // 这张单所在页再断言卡片（Ban 横幅的有无每页一致，找到后再断言一次）。
        await expect(
          await gotoOpenJobCard(worker, openJob.id, { navigate: false }),
        ).toHaveCount(1);
        await expect(worker.locator("#ban")).toHaveCount(0);
      },
    });
    await step({
      shot: "16-worker-job-grab-enabled",
      page: worker,
      enter: () => openWorkerOpenJob(worker, openJob.id),
      verify: async () => {
        const grabAfter = worker.getByRole("button", { name: "Grab this job" });
        await expect(grabAfter).toHaveCount(1);
        await expect(grabAfter).toBeEnabled();
        await expect(worker.getByRole("alert")).toHaveCount(0);
      },
    });
  });

  test("流程 2：不解除，到期后自动恢复接单（#2073）", async () => {
    // —— 夹具（测试进程）：给专用 Worker 补资料（#387，ADR 0009，没资料
    //    什么 Job 都不可见），发一张自己的 open Job，预置一条已启用的
    //    Auto-Grab Rule（到期后 Paused 块要换成 Newcomer 文案可断言）。
    //    Ban 走 Operator「Workers」表单、设 NZ 后天的日期（见 step 0，
    //    与流程 1 同一入口）；判定用墙钟（serverClock，无可替换的时钟
    //    端口），e2e 拨不了服务端时钟：到期由 dev 专用 CLI 追加一条
    //    expires_at 已过去的 ban 事件（不改、不删旧事件，#2073 决定
    //    方案 E）。到期前后的断言都靠重新导航：打开的页面不会自动刷新，
    //    loader 也没有缓存。不往 system_state 写未来时间（之后会抛
    //    clock moved backwards），worker_ban_events 的触发器也只许插入、
    //    不许改。
    await repo.saveWorkerProfile({
      userId: ACCOUNTS.worker2.id,
      homeSuburb: "Ōtāhuhu",
      homeCity: "Auckland",
      radiusKm: 50,
      categoryIds: PRESET_CATEGORIES.map((category) => category.id),
      equipment: [...EQUIPMENT_IDS],
    });
    const openJob = await publishE2eJob(ACCOUNTS.requester.id, FLOW2_OPEN_TITLE);
    const autoGrabConfig = await repo.getAutoGrabConfig();
    await repo.saveAutoGrabRule({
      workerId: ACCOUNTS.worker2.id,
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

    const flow = "flow2";
    const step = (step: Step) => walkthrough(flow, DESKTOP, step);
    // 只算一次（#2207 代理验收补充）：跑的过程中跨过 NZ 午夜时，填表与
    // 后面断言用的日期不会对不上
    const banExpiry = banExpiryNzIso();

    // 0. Operator「Workers」：worker2 那行先是 Not banned；填 Reason、
    //    NZ 后天到期 → Ban，行状态变 Banned、到期日是所填的那天（写法
    //    同流程 1 的 step 0）。
    await step({
      shot: "00-operator-not-banned",
      page: operator,
      enter: () => openOperatorWorkers(operator),
      verify: async () => {
        const row = operator.getByRole("row", {
          name: new RegExp(`^${WORKER2_NAME}\\b`),
        });
        await expect(row).toHaveCount(1);
        await expect(row.getByRole("cell").nth(1)).toHaveText("Not banned");
      },
      act: async () => {
        const row = operator.getByRole("row", {
          name: new RegExp(`^${WORKER2_NAME}\\b`),
        });
        await row.getByLabel("Reason").fill(BAN_REASON_2);
        await row.getByLabel("Expiry date (optional)").fill(banExpiry);
        await row.getByRole("button", { name: "Ban", exact: true }).click();
        await expect(row.getByRole("cell").nth(1)).toHaveText("Banned");
        await expect(row.getByRole("cell").nth(2)).toHaveText(banExpiry);
      },
    });

    // 1–4. 到期前：Jobs 列表顶部有 Ban 提示；Job 详情「Grab this job」
    //      禁用、只有通用 Ban 文案；Me → Auto-Grab「Paused」是 Ban 文案；
    //      Operator「Workers」该行是 Banned、到期日是所填的那天。
    await step({
      shot: "01-worker-jobs-banned",
      page: worker2,
      enter: () => openWorkerJobs(worker2),
      verify: async () => {
        const jobsBan = worker2.locator("#ban");
        await expect(jobsBan).toHaveCount(1);
        await expect(
          jobsBan.getByText(BAN_BLOCK_TITLE, { exact: true }),
        ).toHaveCount(1);
        await expect(
          jobsBan.getByText("Reason:", { exact: true }),
        ).toHaveCount(1);
        await expect(
          jobsBan.getByText(BAN_REASON_2, { exact: true }),
        ).toHaveCount(1);
        // 抢单页分页后（#3089）共用库里的单可能超过一页：逐页点下一页找到
        // 这张单所在页再断言卡片（Ban 横幅的有无每页一致，找到后再断言一次）。
        await expect(
          await gotoOpenJobCard(worker2, openJob.id, { navigate: false }),
        ).toHaveCount(1);
        await expect(jobsBan).toHaveCount(1);
      },
    });
    await step({
      shot: "02-worker-job-grab-disabled",
      page: worker2,
      enter: () => openWorkerOpenJob(worker2, openJob.id),
      verify: async () => {
        const grabButton = worker2.getByRole("button", {
          name: "Grab this job",
        });
        await expect(grabButton).toHaveCount(1);
        await expect(grabButton).toBeDisabled();
        const grabAlert = worker2.getByRole("alert");
        await expect(grabAlert).toHaveCount(1);
        await expect(
          grabAlert.getByText(BAN_GRAB_TEXT, { exact: true }),
        ).toHaveCount(1);
        await expect(grabAlert.getByText(BAN_REASON_2)).toHaveCount(0);
      },
    });
    await step({
      shot: "03-worker-auto-grab-paused",
      page: worker2,
      enter: () => openWorkerAutoGrab(worker2),
      verify: async () => {
        const paused = worker2.getByTestId("auto-grab-paused");
        await expect(paused).toHaveCount(1);
        await expect(
          paused.getByText("Paused", { exact: true }),
        ).toHaveCount(1);
        await expect(
          paused.getByText(BAN_GRAB_TEXT, { exact: true }),
        ).toHaveCount(1);
        await expect(paused.getByText(/tier is Newcomer/)).toHaveCount(0);
      },
    });
    await step({
      shot: "04-operator-banned",
      page: operator,
      enter: () => openOperatorWorkers(operator),
      verify: async () => {
        const row = operator.getByRole("row", {
          name: new RegExp(`^${WORKER2_NAME}\\b`),
        });
        await expect(row).toHaveCount(1);
        await expect(row.getByRole("cell").nth(1)).toHaveText("Banned");
        await expect(row.getByRole("cell").nth(2)).toHaveText(banExpiry);
      },
    });

    // 5. dev 专用 CLI 让这条 Ban 到期（#2073 决定：方案 E，不动时钟改
    //    数据；全程唯一的旁路）：给 worker2 追加一条 expires_at 已过去的
    //    ban 事件，不改、不删旧事件。退出码 0、stderr 为空才算到期；
    //    输出文案是脚本自己的固定一行（不含手机号）。
    const expire = runExpireBanCli(ACCOUNTS.worker2.phone);
    expect(expire.status).toBe(0);
    expect(expire.stderr).toBe("");
    expect(expire.stdout).toContain("已让这条 Ban 到期");

    // 6–8. 到期后（expiresAt ≤ now 即失效，读的时候才判定；CLI 追加的
    //      事件已过去，一次性断言，不再 expect.poll）：Job 详情 Grab
    //      可点；Me → Auto-Grab 的 Paused 块不消失（paused = enabled &&
    //      !eligibility.ok），原因从 Ban 换成 Newcomer 文案（先断言块
    //      存在且唯一，再做否定断言）；Operator「Workers」该行回到
    //      Not banned、到期日清空。
    await step({
      shot: "05-worker-job-grab-enabled",
      page: worker2,
      enter: () => openWorkerOpenJob(worker2, openJob.id),
      verify: async () => {
        // #ban 提示只在 Jobs 列表有（详情页被 Ban 时是 alert）；详情页
        // 到期后的状态就是「按钮可点、没有 alert」。
        const grabButton = worker2.getByRole("button", {
          name: "Grab this job",
        });
        await expect(grabButton).toHaveCount(1);
        await expect(grabButton).toBeEnabled();
        await expect(worker2.getByRole("alert")).toHaveCount(0);
      },
    });
    await step({
      shot: "06-worker-auto-grab-newcomer",
      page: worker2,
      enter: () => openWorkerAutoGrab(worker2),
      verify: async () => {
        const paused = worker2.getByTestId("auto-grab-paused");
        await expect(paused).toHaveCount(1);
        await expect(
          paused.getByText("Paused", { exact: true }),
        ).toHaveCount(1);
        await expect(
          paused.getByText(BAN_GRAB_TEXT, { exact: true }),
        ).toHaveCount(0);
        await expect(paused.getByText(/tier is Newcomer/)).toHaveCount(1);
      },
    });
    await step({
      shot: "07-operator-not-banned",
      page: operator,
      enter: () => openOperatorWorkers(operator),
      verify: async () => {
        const row = operator.getByRole("row", {
          name: new RegExp(`^${WORKER2_NAME}\\b`),
        });
        await expect(row).toHaveCount(1);
        await expect(row.getByRole("cell").nth(1)).toHaveText("Not banned");
        await expect(row.getByRole("cell").nth(2)).toHaveText("—");
      },
    });

    // 9. 到期后 Worker 从导航进入能 Grab：点「Grab this job」成功 302 到
    //    Assignment 详情、状态徽章 Grabbed（写法同 main-flow.spec.ts）。
    //    放在最后的独立步骤：Grab 之后 worker2 有了进行中的单，别影响
    //    上面 Auto-Grab / Operator 行的断言。
    await step({
      shot: "08-worker-job-grabbed",
      page: worker2,
      enter: () => openWorkerOpenJob(worker2, openJob.id),
      verify: async () => {
        const grabButton = worker2.getByRole("button", {
          name: "Grab this job",
        });
        await expect(grabButton).toHaveCount(1);
        await expect(grabButton).toBeEnabled();
      },
      act: async () => {
        await worker2.getByRole("button", { name: "Grab this job" }).click();
        await expect(worker2).toHaveURL(/\/worker\/assignments\/[0-9a-f-]+$/);
        await expect(
          worker2
            .getByRole("heading", { level: 1 })
            .locator("span", { hasText: /^Grabbed$/ }),
        ).toBeVisible();
      },
    });
  });
});
