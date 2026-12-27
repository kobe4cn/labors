// 发单方取消已被抢的单的站内通知场景 e2e（#3026，R5-05，场景验收）：
// 签到（带定位、Time Window 内）后发单方取消，Worker 的通知列表恰好一条
// 完整「已被发单方取消，Call-out Fee 已计入收入」通知，点开直达该
// Assignment 详情；对照单只 Grab 未签到就被取消，通知只有取消句、没有
// Call-out 那一句（同一 Worker 的收件箱对照）。中英文都按完整文案断言，
// en 顺带锁详情页「Cancelled by requester」徽章（#3027 落地的文案）。
// 最后 iPhone 15（393×852 @DPR3）与 Pixel 8（412×915 @DPR2.625）各截
// 一张通知列表页，物理像素断言写法同 worker-cancelled-by-requester。
//
// 造数走 Core 命令（写法同 worker-cancelled-by-requester）：窗口开着的
// 新单（publishE2eJobWithOpenWindow）→ grab → 等墙钟越过窗口开始 → 带定位
// checkIn（Call-out Fee 要 checkedInAt 落在窗口内且带定位）→ 发单方取消。
// 取消这步走 marketplaceWithInbox().commands.cancelJob（写法同
// notifications.spec 的批准步）：普通 marketplace() 的 notifier 是测试
// 进程里的 FakeNotifier，通知落不了库；生产组装的 PostgresNotifier 写进
// 同一个库，Worker 的通知页才读得到（#3026 起 cancelJob 给本单 Worker 发
// jobCancelledByRequester）。对照单不签到直接取消。
//
// 入口说明：Worker 通知页的入口是顶栏铃铛（MASTER.md 第 6 节：通知图标
// 常驻顶栏；底栏四项没有通知，#1051），票面「从导航进入」按现设计从
// 铃铛进（写法同 auto-grab-scenario），通知页地址不直接输（截图用例的
// goto 用 storageState 登录态后直达，同 identity-verification-scenario）。
//
// Worker / Requester 现建专用账号（号段 +6421000310xx，避开既有场景；
// 发码 60 秒限频按账号算，Worker 整场只登录一次，换视口用 storageState
// 新建 context）。专用全新账号的收件箱是空的：本票的取消恰好两条通知，
// 直接断言绝对条数（同 no-show-auto-cancel-notification 的「恰好一条」
// 口径），不用记基线。
import { expect, test, type Browser, type BrowserContext, type Locator, type Page, type TestInfo } from "@playwright/test";

import type { User } from "../app/core/ports";

import { marketplaceWithInbox, repo } from "./support/db";
import { checkIn, grab, publishE2eJob, publishE2eJobWithOpenWindow } from "./support/flow";
import { pngSize } from "./support/job-map";
import { switchLang } from "./support/lang";
import { loginSoon } from "./support/login";

/** 本文件专用账号（新号段，避开既有场景的号段）。 */
const WORKER_ID = "worker-3026";
const WORKER_PHONE = "+642100031011";
const REQUESTER_ID = "requester-3026";
const REQUESTER_PHONE = "+642100031012";
/** 标题整套 e2e 唯一：通知文案里带标题，按完整文案定位才只命中本单。 */
const LOCATED_TITLE = "E2E cancelled by requester notice job";
const GRAB_ONLY_TITLE = "E2E cancelled by requester notice grab only job";

const WORKER_NOTIFICATIONS = "/worker/notifications";

/** 通知完整文案（#3026 落地的两个 key，标题由通知页填进模板）。en 文案
 * 含双引号，模板字符串拼。 */
const noticeText = {
  located: {
    en: `Job "${LOCATED_TITLE}" has been cancelled by the requester. Your Call-out Fee has been credited to your earnings.`,
    "zh-CN": `工单「${LOCATED_TITLE}」已被发单方取消，Call-out Fee 已计入收入。`,
  },
  grabOnly: {
    en: `Job "${GRAB_ONLY_TITLE}" has been cancelled by the requester.`,
    "zh-CN": `工单「${GRAB_ONLY_TITLE}」已被发单方取消。`,
  },
} as const;

/** 详情页 h1 里的状态徽章文案（worker.assignment.status.cancelledByRequester）。 */
const CANCELLED_BADGE = {
  en: "Cancelled by requester",
  "zh-CN": "发单方已取消",
} as const;

/**
 * 通知页顶栏铃铛的 aria-label（zh / en 都配上，写法同
 * no-show-auto-cancel-notification 的 BELL_NAME）：未读数来自布局 loader，
 * 可能是旧值，带数与不带数两头都配。
 */
const BELL_NAME = /^(Notifications( \(\d+ unread\))?|通知(（\d+ 条未读）)?)$/;

/** 票面指定的两台手机（DPR 对应物理像素断言，写法同
 * worker-cancelled-by-requester）。 */
type Viewport = { width: number; height: number };
const DEVICES = [
  { key: "iphone15", viewport: { width: 393, height: 852 }, dpr: 3 },
  { key: "pixel8", viewport: { width: 412, height: 915 }, dpr: 2.625 },
] as const;

type StorageState = Awaited<ReturnType<BrowserContext["storageState"]>>;

/** 建号先按手机号查重（worker 重启会让 beforeAll 对同一个共享库重跑）。 */
async function ensureUser(input: { id: string; phone: string; role: User["role"] }): Promise<User> {
  const existing = await repo.getUserByPhone(input.phone);
  if (existing !== undefined) {
    return existing;
  }
  return repo.createUser(input);
}

/** 详情页 h1 里的状态徽章（StatusBadge，写法同 worker-cancelled-by-requester）。 */
function statusBadge(page: Page) {
  return page.getByRole("heading", { level: 1 }).locator("span.rounded-full");
}

/**
 * 点顶栏铃铛进通知页（外壳导航是普通 <a>，整页跳转，写法同
 * support/navigation 的等待口径）：等 load 再断言 URL，返回通知条目
 * 定位器。
 */
async function openNotifications(page: Page): Promise<Locator> {
  const bell = page.getByRole("link", { name: BELL_NAME });
  await expect(bell).toHaveCount(1);
  await Promise.all([page.waitForLoadState("load"), bell.click()]);
  await expect(page).toHaveURL(WORKER_NOTIFICATIONS);
  return page.getByRole("listitem");
}

/** 每个账号整场只登录一次：登录后存 storageState 给换视口的 context 用。 */
async function loginAndSaveState(
  browser: Browser,
  phone: string,
  redirectTo: string,
): Promise<StorageState> {
  const context = await browser.newContext({ viewport: { width: 393, height: 852 } });
  try {
    const page = await context.newPage();
    await loginSoon(page, phone, redirectTo);
    return await context.storageState();
  } finally {
    await context.close();
  }
}

/** 用 storageState 开一个指定机型（视口 + DPR）的 context，用完关掉。 */
async function withContext<T>(
  browser: Browser,
  options: { viewport: Viewport; dpr: number; storageState: StorageState },
  run: (page: Page) => Promise<T>,
): Promise<T> {
  const context = await browser.newContext({
    viewport: options.viewport,
    deviceScaleFactor: options.dpr,
    storageState: options.storageState,
  });
  try {
    const page = await context.newPage();
    return await run(page);
  } finally {
    await context.close();
  }
}

/**
 * 机型视口截图（写法同 worker-cancelled-by-requester 的 takeShot）：物理
 * 像素 = 视口 × DPR，截图后挂到报告附件。
 */
async function takeShot(
  testInfo: TestInfo,
  name: string,
  page: Page,
  viewport: Viewport,
  dpr: number,
): Promise<void> {
  const file = testInfo.outputPath(name);
  await page.screenshot({ path: file });
  const size = await pngSize(file);
  expect(size.width, name).toBe(Math.round(viewport.width * dpr));
  expect(size.height, name).toBe(Math.round(viewport.height * dpr));
  await testInfo.attach(name.replace(/\.png$/, ""), {
    path: file,
    contentType: "image/png",
  });
}

test.describe.serial("发单方取消已被抢的单的站内通知（#3026）", () => {
  let locatedAssignmentId = "";
  let grabOnlyAssignmentId = "";
  let workerState: StorageState;

  test.beforeAll(async ({ browser }) => {
    test.setTimeout(180_000);
    const worker = await ensureUser({
      id: WORKER_ID,
      phone: WORKER_PHONE,
      role: "worker",
    });
    const requester = await ensureUser({
      id: REQUESTER_ID,
      phone: REQUESTER_PHONE,
      role: "requester",
    });

    // 1. 签到（带定位、窗口内）后被取消：会付 Call-out Fee，通知带
    //    「已计入收入」句。
    const locatedJob = await publishE2eJobWithOpenWindow(requester.id, LOCATED_TITLE);
    const locatedAssignment = await grab(worker.id, locatedJob.id);
    locatedAssignmentId = locatedAssignment.id;
    // Call-out Fee 只给签到时刻落在 Time Window 内的签到：等真实墙钟越过
    // start 再签到（同 worker-cancelled-by-requester），不靠固定延时。
    await expect
      .poll(() => Date.now())
      .toBeGreaterThan(locatedJob.timeWindow.start.getTime());
    await checkIn(worker.id, locatedAssignment.id, {
      lat: -36.9151,
      lng: 174.8549,
      accuracyM: 25,
      capturedAt: new Date(),
    });
    // 通知要落库（Worker 的通知页读得到）：走 marketplaceWithInbox 的
    // 生产组装，不用普通 marketplace() 的 FakeNotifier。
    await marketplaceWithInbox().commands.cancelJob(requester.id, locatedJob.id);
    const cancelled = await repo.getAssignment(locatedAssignment.id);
    expect(cancelled?.status).toBe("withdrawn");
    // Call-out Fee 实付从账本读出来核对（general-repair 是 NZ$40）：造数
    // 核对，别让下面「已计入收入」的通知建立在一笔 0 分账上。
    const paidFee = (await repo.listLedgerEntries())
      .filter(
        (entry) =>
          entry.to === `PAYABLE:${worker.id}` &&
          entry.jobId === locatedJob.id &&
          entry.memo === "Call-out Fee",
      )
      .reduce((sum, entry) => sum + entry.amount, 0);
    expect(paidFee).toBe(4_000);

    // 2. 对照：只 Grab 未签到就被取消——通知没有 Call-out 那一句。
    const grabOnlyJob = await publishE2eJob(requester.id, GRAB_ONLY_TITLE);
    const grabOnlyAssignment = await grab(worker.id, grabOnlyJob.id);
    grabOnlyAssignmentId = grabOnlyAssignment.id;
    await marketplaceWithInbox().commands.cancelJob(requester.id, grabOnlyJob.id);

    // Worker 整场只登录一次（发码 60 秒限频），登录态给两个用例共用。
    workerState = await loginAndSaveState(browser, WORKER_PHONE, "/");
  });

  test("签到后被取消：通知带 Call-out 已计入收入句，点开直达 Assignment；只 Grab 被取消的没有这一句（中英）（#3026）", async ({
    browser,
  }) => {
    await withContext(
      browser,
      { viewport: { width: 393, height: 852 }, dpr: 3, storageState: workerState },
      async (page) => {
        // storageState 的新 context 落在 about:blank：先到首页，铃铛才在
        // 可访问性树里（写法同 worker-cancelled-by-requester 的首页落点）。
        // 新账号 lang 是默认 en（同 no-show-auto-cancel-notification 的
        // 空状态标题注释），先显式切到 zh 再按中文文案断言。
        await page.goto("/");
        await switchLang(page, "zh-CN", "/");
        // 恰好两条通知（两张被取消的单各一条）。对照单后取消、列表新的
        // 在前：先看对照单那条——只有取消句；点开也直达它的 Assignment
        // 详情。
        const items = await openNotifications(page);
        await expect(items).toHaveCount(2);
        const grabOnlyNotice = page.getByRole("button", {
          name: noticeText.grabOnly["zh-CN"],
        });
        await expect(grabOnlyNotice).toHaveCount(1);
        // 签到那单的 Call-out 句不会串到对照单上（文案带标题，整句唯一）。
        const locatedNotice = page.getByRole("button", {
          name: noticeText.located["zh-CN"],
        });
        await expect(locatedNotice).toHaveCount(1);
        await grabOnlyNotice.click();
        await expect(page).toHaveURL(
          new RegExp(`/worker/assignments/${grabOnlyAssignmentId}$`),
        );

        // 签到那单的通知：完整中文文案（取消 + Call-out Fee 已计入收入），
        // 点开直达该 Assignment 详情，徽章「发单方已取消」（#3027 文案）。
        await openNotifications(page);
        const zhLocated = page.getByRole("button", {
          name: noticeText.located["zh-CN"],
        });
        await expect(zhLocated).toHaveCount(1);
        await zhLocated.click();
        await expect(page).toHaveURL(
          new RegExp(`/worker/assignments/${locatedAssignmentId}$`),
        );
        await expect(statusBadge(page)).toHaveText(CANCELLED_BADGE["zh-CN"]);

        // en：同两条通知（不再新增），切 en 落回通知页按英文完整文案断言；
        // 对照单那条没有 Call-out 句（整句相等已锁），点开签到那单的，
        // 徽章 Cancelled by requester。
        await switchLang(page, "en", WORKER_NOTIFICATIONS);
        await expect(page.getByRole("listitem")).toHaveCount(2);
        const enLocated = page.getByRole("button", { name: noticeText.located.en });
        await expect(enLocated).toHaveCount(1);
        const enGrabOnly = page.getByRole("button", { name: noticeText.grabOnly.en });
        await expect(enGrabOnly).toHaveCount(1);
        await enLocated.click();
        await expect(page).toHaveURL(
          new RegExp(`/worker/assignments/${locatedAssignmentId}$`),
        );
        await expect(statusBadge(page)).toHaveText(CANCELLED_BADGE.en);
      },
    );
  });

  test("两机型截图：zh 通知列表各一张（#3026）", async ({ browser }, testInfo) => {
    test.setTimeout(300_000);
    for (const device of DEVICES) {
      await withContext(
        browser,
        { viewport: device.viewport, dpr: device.dpr, storageState: workerState },
        async (page) => {
          // 用例 1 结束时把 lang 切到了 en（users.lang 持久化），截图按
          // 票面要 zh 通知页：每台机型先落首页再显式切 zh，顺带落回
          // 通知页（新 context 在 about:blank，switchLang 要有 document）。
          await page.goto("/");
          await switchLang(page, "zh-CN", WORKER_NOTIFICATIONS);
          const list = page.getByRole("list");
          await expect(list).toHaveCount(1);
          await expect(list).toBeVisible();
          const located = page.getByRole("button", {
            name: noticeText.located["zh-CN"],
          });
          await expect(located).toHaveCount(1);
          await expect(located).toBeInViewport();
          const grabOnly = page.getByRole("button", {
            name: noticeText.grabOnly["zh-CN"],
          });
          await expect(grabOnly).toHaveCount(1);
          await expect(grabOnly).toBeInViewport();
          await takeShot(
            testInfo,
            `cancelled-by-requester-notice-3026-${device.key}.png`,
            page,
            device.viewport,
            device.dpr,
          );
        },
      );
    }
  });
});
