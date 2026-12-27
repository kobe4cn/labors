// 抢单列表实时更新的场景 e2e（#2195，#1108 拆 5/5）：照 #1108 的
// Scenario，在生产构建（react-router-serve）里从 Worker 的「抢单」页
// 走到「列表自动变化」。列表页的实时更新是 #2194 的浏览器端防抖（1 秒）
// 加 loader 重新加载，信号来自 #2191 的 NOTIFY（发布 / Grab / 改价都发）
// 与 #2192 的 /worker/job-list-events。断言超时给 10 秒（票面口径）。
//
// 「不刷新」要能断言：页面上设 window.__marker = 1，变化出现后再读——
// 整页刷新会丢，React Router 的 revalidate（.data 取数）不丢。
// 等 SSE 连上再造数据，否则信号会在连接前发出（写法同 main-flow 的
// #2194 用例：Promise.all 包 waitForResponse 与 goto，按 pathname 过滤）。
//
// 开放阶段压到 0（favoriteMinutes / priorityMinutes）：发布时起算的
// Favorite / Priority Window 会挡新号 Grab（详情页按钮禁用「X 分钟后
// 开放」），写法同 auto-grab-scenario；快照在 finally 原样写回。新号
// 本身是 newcomer（0 完成单恒满足，drizzle/0025），不用动 tier_rules。
//
// 共享 e2e 库的还原（含失败时，finally）：仍 open 的 Job 取消，否则会
// 留在所有 Worker 的可抢列表里；openPhaseConfig 写回快照（open_phase_config
// 不进 truncateAll，run.ts PRESERVED_TABLES）。本票被别人抢走的那张
// Job 不取消（已不是 open，不在可抢列表里）。
//
// 抢单页分页后（#3089，一页 30 张，默认按开始时间）：Worker 停在列表
// 不刷新、不能翻页，单都用 publishE2eJobStartingSoon 发（开始时间约 1
// 小时后），排在第 1 页；publishE2eJob 的「明天 + 序号 × 3 小时」在共用
// 库里会被挤到后面的页。
//
// 号段 …301–…308 不与别的文件共用（发码 60 秒限频，每个账号整场 e2e
// 只登录一次；199–215 已被占用）。
import { expect, test, type Page } from "@playwright/test";

import { PRESET_CATEGORIES } from "../app/core/category";
import { EQUIPMENT_IDS } from "../app/core/equipment";

import { repo } from "./support/db";
import {
  cancelE2eJob,
  changeE2eJobPrice,
  publishE2eJobStartingSoon,
} from "./support/flow";
import { login } from "./support/login";
import { fullPageScreenshot } from "./support/screenshot";

const WORKER_A_PHONE = "+64210000301";
const WORKER_B_PHONE = "+64210000302";
const REQUESTER_PHONE = "+64210000303";
const WORKER_PHONE = "+64210000304";
const REQUESTER_2_PHONE = "+64210000305";
const WORKER_MOBILE_PHONE = "+64210000306";
const WORKER_DESKTOP_PHONE = "+64210000307";
const REQUESTER_3_PHONE = "+64210000308";

const GRAB_RACE_JOB_TITLE = "E2E live list grab race job";
const PUBLISH_REPRICE_JOB_TITLE = "E2E live list publish and reprice job";
const SCREENSHOT_JOB_TITLE = "E2E live list screenshot job";

/** publishE2eJob 的价格（NZ$120.00）与改价目标（涨价走 top-up 路径）。 */
const ORIGINAL_PRICE_TEXT = "NZ$120.00";
const RAISED_PRICE_CENTS = 15000;
const RAISED_PRICE_TEXT = "NZ$150.00";

/** 手机宽视口（截图用，同 auto-grab-scenario 的 MOBILE）。 */
const MOBILE = { width: 390, height: 844 };
/** 桌面宽视口（截图用，Desktop Chrome 的默认宽）。 */
const DESKTOP = { width: 1280, height: 720 };

/** 列表自动变化的断言预算（票面口径：10 秒内）。 */
const LIVE_TIMEOUT_MS = 10_000;

type MarkerWindow = { __marker?: number };

/**
 * Worker 的完整资料：常驻 Ōtāhuhu 到 publishE2eJob 默认地址（Mount
 * Wellington）约 3.5 km、50km 半径内；Category 全选、Equipment 全选
 * ——Jobs 可见性按资料过滤（写法同 seed / auto-grab-scenario）。
 */
async function saveCompleteWorkerProfile(userId: string): Promise<void> {
  await repo.saveWorkerProfile({
    userId,
    homeSuburb: "Ōtāhuhu",
    homeCity: "Auckland",
    radiusKm: 50,
    categoryIds: PRESET_CATEGORIES.map((category) => category.id),
    equipment: [...EQUIPMENT_IDS],
  });
}

/**
 * Favorite / Priority Window 压到 0 并返回开场快照：窗口在发布时起算，
 * 不压的话库里的高档 Worker（前面的用例攒够了完成单）会让新号在窗口内
 * waiting、Grab 按钮禁用。快照在 finally 原样写回（auto-grab-scenario
 * 同口径）。
 */
async function compressOpenPhase(): Promise<
  Awaited<ReturnType<typeof repo.getOpenPhaseConfig>>
> {
  const snapshot = await repo.getOpenPhaseConfig();
  await repo.saveOpenPhaseConfig({
    ...snapshot,
    favoriteMinutes: 0,
    priorityMinutes: 0,
  });
  return snapshot;
}

/** 按标题定位一张 Job 的整卡链接（卡片是列表里唯一带这个 href 前缀的链接）。 */
function jobRow(page: Page, title: string) {
  return page
    .locator('a[href^="/worker/jobs/"]')
    .filter({ hasText: title });
}

/**
 * 打开抢单列表页并等到 SSE 连上（200）：之后的发布 / 改价 / 抢单信号
 * 才会被推到这条连接。写法同 main-flow 的 #2194 用例。
 */
async function openJobsPageWithLive(page: Page): Promise<void> {
  const [events] = await Promise.all([
    page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === "/worker/job-list-events",
    ),
    page.goto("/worker/jobs"),
  ]);
  expect(events.status()).toBe(200);
}

/** 在页面上设「不刷新」标记。 */
async function setNoReloadMarker(page: Page): Promise<void> {
  await page.evaluate(() => {
    (window as unknown as MarkerWindow).__marker = 1;
  });
}

/** 断言「不刷新」标记还在：丢了就是整页刷新过，AC 不成立。 */
async function expectNoReloadMarker(page: Page): Promise<void> {
  expect(
    await page.evaluate(() => (window as unknown as MarkerWindow).__marker),
  ).toBe(1);
}

/** finally 里的还原（含失败时）：失败只记日志，不顶掉 try 里原本的失败。 */
async function restoreOpenPhase(
  snapshot: Awaited<ReturnType<typeof repo.getOpenPhaseConfig>>,
): Promise<void> {
  try {
    await repo.saveOpenPhaseConfig(snapshot);
  } catch (error) {
    console.error(`还原 open_phase_config 失败：${String(error)}`);
  }
}

/** finally 里的还原（含失败时）：仍 open 的 Job 取消，不留进可抢列表。 */
async function cancelIfStillOpen(
  requesterId: string,
  jobId: string | undefined,
): Promise<void> {
  if (jobId === undefined) {
    return;
  }
  try {
    const job = await repo.getJob(jobId);
    if (job?.status === "open") {
      await cancelE2eJob(requesterId, jobId);
    }
  } catch (error) {
    console.error(`还原 Job 失败：${String(error)}`);
  }
}

test("两个 Worker 停在抢单页：A 在页面上抢走 Job，B 不刷新 10 秒内看到这一行消失（#2195）", async ({
  browser,
}) => {
  const workerA = await repo.createUser({
    phone: WORKER_A_PHONE,
    role: "worker",
  });
  const workerB = await repo.createUser({
    phone: WORKER_B_PHONE,
    role: "worker",
  });
  const requester = await repo.createUser({
    phone: REQUESTER_PHONE,
    role: "requester",
  });
  const openPhaseSnapshot = await compressOpenPhase();
  let jobId: string | undefined;
  try {
    await saveCompleteWorkerProfile(workerA.id);
    await saveCompleteWorkerProfile(workerB.id);
    const job = await publishE2eJobStartingSoon(requester.id, GRAB_RACE_JOB_TITLE);
    jobId = job.id;

    // ---- A、B 两个 browser context 分别登录，都停在 /worker/jobs，且
    // 都等 SSE 连上（B 的连接必须在 A 抢单前就绪）。----
    const contextA = await browser.newContext();
    const pageA = await contextA.newPage();
    await login(pageA, WORKER_A_PHONE, "/worker/me");
    await openJobsPageWithLive(pageA);

    const contextB = await browser.newContext();
    const pageB = await contextB.newPage();
    await login(pageB, WORKER_B_PHONE, "/worker/me");
    await openJobsPageWithLive(pageB);

    // 两人列表里都有同一张 Job：按标题定位，先断言存在且唯一（#1101）。
    const rowA = jobRow(pageA, GRAB_RACE_JOB_TITLE);
    const rowB = jobRow(pageB, GRAB_RACE_JOB_TITLE);
    await expect(rowA).toHaveCount(1);
    await expect(rowB).toHaveCount(1);
    await setNoReloadMarker(pageB);

    // ---- A 走页面：从列表点进详情页，点 Grab（列表卡上没有抢单按钮）。----
    await rowA.click();
    await expect(pageA).toHaveURL(new RegExp(`/worker/jobs/${job.id}$`));
    await pageA
      .getByRole("button", { name: "Grab this job", exact: true })
      .click();
    // Grab 成功跳本单 Assignment（抢空会留在详情页，下面的 URL 断言先红）。
    await expect(pageA).toHaveURL(/\/worker\/assignments\/[^/]+$/);
    const grabbed = await repo.getJob(job.id);
    expect(grabbed?.status).toBe("grabbed");

    // ---- B 不刷新：10 秒内这张 Job 从列表消失；标记还在（没有整页刷新）。----
    await expect(rowB).toHaveCount(0, { timeout: LIVE_TIMEOUT_MS });
    await expectNoReloadMarker(pageB);
  } finally {
    await cancelIfStillOpen(requester.id, jobId);
    await restoreOpenPhase(openPhaseSnapshot);
  }
});

test("Worker 停在抢单页：Requester 发布新 Job 10 秒内出现、改价 10 秒内这一行换新价（#2195）", async ({
  browser,
}) => {
  const worker = await repo.createUser({
    phone: WORKER_PHONE,
    role: "worker",
  });
  const requester = await repo.createUser({
    phone: REQUESTER_2_PHONE,
    role: "requester",
  });
  const openPhaseSnapshot = await compressOpenPhase();
  let jobId: string | undefined;
  try {
    await saveCompleteWorkerProfile(worker.id);

    // ---- 先登录、连上 SSE，再发布（信号要在连接之后发）。----
    const context = await browser.newContext();
    const page = await context.newPage();
    await login(page, WORKER_PHONE, "/worker/me");
    await openJobsPageWithLive(page);
    await setNoReloadMarker(page);

    // ---- Requester 发布一张新 Job：10 秒内列表出现这一行。----
    const job = await publishE2eJobStartingSoon(requester.id, PUBLISH_REPRICE_JOB_TITLE);
    jobId = job.id;
    const row = jobRow(page, PUBLISH_REPRICE_JOB_TITLE);
    await expect(row).toHaveCount(1, { timeout: LIVE_TIMEOUT_MS });
    await expectNoReloadMarker(page);
    // 行内价格元素恰一个，先断言旧价（否定断言的「先存在且唯一」）。
    const price = row.getByTestId("job-price");
    await expect(price).toHaveCount(1);
    await expect(price).toHaveText(ORIGINAL_PRICE_TEXT);

    // ---- Requester 改价：10 秒内这一行显示新价、不再显示旧价。----
    await changeE2eJobPrice(requester.id, job.id, RAISED_PRICE_CENTS);
    await expect(price).toHaveText(RAISED_PRICE_TEXT, {
      timeout: LIVE_TIMEOUT_MS,
    });
    await expect(row).not.toContainText(ORIGINAL_PRICE_TEXT);
    await expectNoReloadMarker(page);
  } finally {
    await cancelIfStillOpen(requester.id, jobId);
    await restoreOpenPhase(openPhaseSnapshot);
  }
});

test("390 与 1280 宽各截「新 Job 自动出现前 / 后」对比图（#2195）", async ({
  browser,
}) => {
  const workerMobile = await repo.createUser({
    phone: WORKER_MOBILE_PHONE,
    role: "worker",
  });
  const workerDesktop = await repo.createUser({
    phone: WORKER_DESKTOP_PHONE,
    role: "worker",
  });
  const requester = await repo.createUser({
    phone: REQUESTER_3_PHONE,
    role: "requester",
  });
  const openPhaseSnapshot = await compressOpenPhase();
  let jobId: string | undefined;
  try {
    await saveCompleteWorkerProfile(workerMobile.id);
    await saveCompleteWorkerProfile(workerDesktop.id);

    // ---- 两个视口各一个 context，都停在抢单页并连上 SSE。----
    const mobileContext = await browser.newContext({ viewport: MOBILE });
    const pageMobile = await mobileContext.newPage();
    await login(pageMobile, WORKER_MOBILE_PHONE, "/worker/me");
    await openJobsPageWithLive(pageMobile);

    const desktopContext = await browser.newContext({ viewport: DESKTOP });
    const pageDesktop = await desktopContext.newPage();
    await login(pageDesktop, WORKER_DESKTOP_PHONE, "/worker/me");
    await openJobsPageWithLive(pageDesktop);

    // ---- 「前」：这张 Job 还不在列表里（标题不与别的用例共用，count 0）。----
    const rowMobile = jobRow(pageMobile, SCREENSHOT_JOB_TITLE);
    const rowDesktop = jobRow(pageDesktop, SCREENSHOT_JOB_TITLE);
    await expect(rowMobile).toHaveCount(0);
    await expect(rowDesktop).toHaveCount(0);

    await fullPageScreenshot(
      pageMobile,
      "test-results/2195-live-mobile-390-before.png",
    );
    await fullPageScreenshot(
      pageDesktop,
      "test-results/2195-live-desktop-1280-before.png",
    );

    // ---- 发布后不刷新，两个视口的列表 10 秒内都出现这一行，再截「后」。----
    const job = await publishE2eJobStartingSoon(requester.id, SCREENSHOT_JOB_TITLE);
    jobId = job.id;
    await expect(rowMobile).toHaveCount(1, { timeout: LIVE_TIMEOUT_MS });
    await expect(rowDesktop).toHaveCount(1, { timeout: LIVE_TIMEOUT_MS });

    await fullPageScreenshot(
      pageMobile,
      "test-results/2195-live-mobile-390-after.png",
    );
    await fullPageScreenshot(
      pageDesktop,
      "test-results/2195-live-desktop-1280-after.png",
    );
  } finally {
    await cancelIfStillOpen(requester.id, jobId);
    await restoreOpenPhase(openPhaseSnapshot);
  }
});
