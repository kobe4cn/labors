// 被发单方取消显示场景 e2e（#3027，票面验收）：签到（带定位、Time Window
// 内）后发单方取消，Worker 的 Assignment 详情徽章从「Withdrawn」换成
// 「发单方已取消」，徽章下另起一行「Call-out Fee：NZ$X 已计入收入」——
// 金额按账本实付（直接从账本读出来用 formatNzd 拼期望串，与收入页同一
// 口径），文案是票面原文。只 Grab 未签到被取消的只换徽章、不加 Call-out
// 行（同一 Worker 的另一张单对照）。中英文都按元素断言（h1 里的
// StatusBadge、恰好一条 Call-out 行）；最后 iPhone 15（393×852 @DPR3）与
// Pixel 8（412×915 @DPR2.625）各截一张，物理像素断言写法同
// refund-registration-mobile。
//
// 造数走 Core 命令（写法同 main-flow 的 #2810 用例）：窗口开着的新单
//（publishE2eJobWithOpenWindow）→ grab → 等墙钟越过窗口开始 → 带定位
// checkIn（Call-out Fee 要 checkedInAt 落在窗口内且带定位）→ 发单方
// cancelE2eJob；对照单不签到直接取消。Worker / Requester 现建账号（号段
// +6421000310xx，避开既有场景；发码 60 秒限频按账号算，Worker 整场只
// 登录一次，换视口用 storageState 新建 context）。
import { expect, test, type Browser, type BrowserContext, type Locator, type Page, type TestInfo } from "@playwright/test";

import type { Job, User } from "../app/core/ports";
import { formatNzd } from "../app/i18n/money";

import { repo } from "./support/db";
import { cancelE2eJob, checkIn, grab, publishE2eJob, publishE2eJobWithOpenWindow } from "./support/flow";
import { pngSize } from "./support/job-map";
import { switchLang } from "./support/lang";
import { clickNav } from "./support/navigation";
import { loginSoon } from "./support/login";

/** 本文件专用账号（新号段，避开既有场景的号段）。 */
const WORKER_ID = "worker-3027";
const WORKER_PHONE = "+642100031001";
const REQUESTER_ID = "requester-3027";
const REQUESTER_PHONE = "+642100031002";
/** 标题整套 e2e 唯一（列表卡片按 href 定位，标题只用于排查）。 */
const LOCATED_TITLE = "E2E cancelled by requester display job";
const GRAB_ONLY_TITLE = "E2E cancelled by requester grab only job";

/** 徽章文案（worker.assignment.status.cancelledByRequester）。 */
const CANCELLED_BADGE = {
  en: "Cancelled by requester",
  "zh-CN": "发单方已取消",
} as const;

/** 票面指定的两台手机（DPR 对应物理像素断言，写法同
 * refund-registration-mobile）。 */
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

/** 详情页 h1 里的状态徽章（StatusBadge，写法同 no-show-overturned-display）。 */
function statusBadge(page: Page) {
  return page.getByRole("heading", { level: 1 }).locator("span.rounded-full");
}

/** 徽章下的 Call-out 行（恰好一个 <p>，文案整句精确匹配）。 */
function callOutLine(page: Page, text: string) {
  return page.getByText(text, { exact: true });
}

/**
 * 手机视口截图（写法同 no-show-overturned-display 的 takeShot，尺寸断言
 * 是机型视口对应的物理像素 = 视口 × DPR，同 refund-registration-mobile）：
 * 先把徽章滚进视口、断言徽章与 Call-out 行都在视口里再截。
 */
async function takeShot(
  testInfo: TestInfo,
  name: string,
  page: Page,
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

let workerState: StorageState;
let locatedJob: Job;
let locatedAssignmentId = "";
let grabOnlyAssignmentId = "";
/** 签到后被取消那单的 Call-out Fee（账本实付，分）。 */
let paidFee = 0;

test.describe.serial("被发单方取消显示场景（#3027）", () => {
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

    // 1. 签到（带定位、窗口内）后被取消：会付 Call-out Fee。
    locatedJob = await publishE2eJobWithOpenWindow(requester.id, LOCATED_TITLE);
    const locatedAssignment = await grab(worker.id, locatedJob.id);
    locatedAssignmentId = locatedAssignment.id;
    // Call-out Fee 只给签到时刻落在 Time Window 内的签到：等真实墙钟越过
    // start 再签到（同 main-flow 的 #2810 用例），不靠固定延时。
    await expect
      .poll(() => Date.now())
      .toBeGreaterThan(locatedJob.timeWindow.start.getTime());
    await checkIn(worker.id, locatedAssignment.id, {
      lat: -36.9151,
      lng: 174.8549,
      accuracyM: 25,
      capturedAt: new Date(),
    });
    await cancelE2eJob(requester.id, locatedJob.id);
    const cancelled = await repo.getAssignment(locatedAssignment.id);
    expect(cancelled?.status).toBe("withdrawn");

    // 金额从账本实付读出来（分）：详情页要显示的就是这笔，与收入页同源。
    paidFee = (await repo.listLedgerEntries())
      .filter(
        (entry) =>
          entry.to === `PAYABLE:${worker.id}` &&
          entry.jobId === locatedJob.id &&
          entry.memo === "Call-out Fee",
      )
      .reduce((sum, entry) => sum + entry.amount, 0);
    // general-repair 的 callOutFee 是 NZ$40：造数核对，别让下面的期望串
    // 变成 NZ$0.00 还绿着。
    expect(paidFee).toBe(4_000);

    // 2. 对照：只 Grab 未签到就被取消——只换徽章，没有 Call-out 分录，
    //    详情页不加行。
    const grabOnlyJob = await publishE2eJob(requester.id, GRAB_ONLY_TITLE);
    const grabOnlyAssignment = await grab(worker.id, grabOnlyJob.id);
    grabOnlyAssignmentId = grabOnlyAssignment.id;
    await cancelE2eJob(requester.id, grabOnlyJob.id);

    // Worker 整场只登录一次（发码 60 秒限频）；落在首页，详情一律从底部
    // 导航进「我的工单」再点卡片（票面的入口要求）。
    workerState = await loginAndSaveState(browser, WORKER_PHONE, "/");
  });

  test("签到后被发单方取消：徽章换成「发单方已取消」，Call-out 行金额与账本实付一致；只 Grab 被取消的没有这一行（中英）（#3027）", async ({
    browser,
  }) => {
    await withContext(
      browser,
      { viewport: { width: 393, height: 852 }, dpr: 3, storageState: workerState },
      async (page) => {
        // storageState 的新 context 落在 about:blank：先到首页，底部导航
        // 才在可访问性树里（写法同 distance-and-ban-display 的 worker 页）。
        await page.goto("/");
        // 从底部导航进「我的工单」再进该 Assignment（票面的入口要求）。
        await clickNav(page, /^Worker main navigation$/, /^Assignments$/);
        await expect(page).toHaveURL(/\/worker\/assignments$/);
        const card = page.locator(
          `a[href="/worker/assignments/${locatedAssignmentId}"]`,
        );
        await expect(card).toHaveCount(1);
        await card.click();
        await expect(page).toHaveURL(
          new RegExp(`/worker/assignments/${locatedAssignmentId}$`),
        );

        // en：徽章不再是灰叉的 Withdrawn，换成「Cancelled by requester」；
        // Call-out 行恰好一条、金额用 formatNzd 拼账本实付（同 loader 的
        // 服务端格式化）。
        await expect(statusBadge(page)).toHaveCount(1);
        await expect(statusBadge(page)).toHaveText(CANCELLED_BADGE.en);
        const enLine = `Call-out Fee ${formatNzd(paidFee, "en")} credited to your earnings`;
        const locatedLine = callOutLine(page, enLine);
        await expect(locatedLine).toHaveCount(1);
        await expect(locatedLine).toBeVisible();

        // zh：徽章与 Call-out 行换中文（切完重新 goto，按新语言渲染）。
        const detailPath = `/worker/assignments/${locatedAssignmentId}`;
        await switchLang(page, "zh-CN", detailPath);
        await page.goto(detailPath);
        await expect(statusBadge(page)).toHaveText(CANCELLED_BADGE["zh-CN"]);
        const zhLine = `Call-out Fee：${formatNzd(paidFee, "zh-CN")} 已计入收入`;
        await expect(callOutLine(page, zhLine)).toHaveCount(1);

        // 对照（zh 顺手看，en 在截图用例再锁）：只 Grab 未签到被取消的
        // 另一张单——徽章同样换文案，但没有 Call-out 行。
        await page.goto(`/worker/assignments/${grabOnlyAssignmentId}`);
        await expect(statusBadge(page)).toHaveText(CANCELLED_BADGE["zh-CN"]);
        await expect(callOutLine(page, zhLine)).toHaveCount(0);
        // 签到那单的 Call-out 行也不会串到这里（文案含金额，整句唯一）。
        await expect(page.getByText("已计入收入")).toHaveCount(0);
      },
    );
  });

  test("两机型截图：签到后被取消的详情，徽章与 Call-out 行各一张（#3027）", async ({
    browser,
  }, testInfo) => {
    test.setTimeout(300_000);
    const detailPath = `/worker/assignments/${locatedAssignmentId}`;
    for (const device of DEVICES) {
      await withContext(
        browser,
        { viewport: device.viewport, dpr: device.dpr, storageState: workerState },
        async (page) => {
          await page.goto(detailPath);
          await switchLang(page, "en", detailPath);
          await expect(page.locator("html")).toHaveAttribute("lang", "en");
          const badge = statusBadge(page);
          await expect(badge).toHaveText(CANCELLED_BADGE.en);
          const line = callOutLine(
            page,
            `Call-out Fee ${formatNzd(paidFee, "en")} credited to your earnings`,
          );
          await expect(line).toHaveCount(1);
          await expect(line).toBeInViewport();
          await takeShot(
            testInfo,
            `cancelled-by-requester-3027-${device.key}.png`,
            page,
            device.viewport,
            device.dpr,
            badge,
          );
          // 只 Grab 未签到被取消：只换徽章、没有 Call-out 行，同机型各一张。
          await page.goto(`/worker/assignments/${grabOnlyAssignmentId}`);
          await expect(statusBadge(page)).toHaveText(CANCELLED_BADGE.en);
          await expect(page.getByText("credited to your earnings")).toHaveCount(0);
          await takeShot(
            testInfo,
            `cancelled-by-requester-3027-no-callout-${device.key}.png`,
            page,
            device.viewport,
            device.dpr,
            statusBadge(page),
          );
        },
      );
    }
  });
});
