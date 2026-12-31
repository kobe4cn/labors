// 免责退出显示场景 e2e（#3130，票面验收）：签到（带定位、Time Window
// 内）后提 Variation 被发单方拒绝，Worker 在 Assignment 详情点免责退出
//（Assignment withdrawn、Job 同事务 cancelled，账本 Call-out Fee 40.00
// 进 PAYABLE、其余退发单方）。之后 Worker 再打开该 Assignment 详情，
// 徽章从灰叉的「Withdrawn」换成「Withdrawn without penalty · Job
// cancelled」（zh「已免责退出 · 工单已取消」），徽章下另起一行
// 「Call-out Fee：NZ$X 已计入收入」——金额按账本实付（直接从账本读出来
// 用 formatNzd 拼期望串，与收入页同一口径），文案是票面原文。中英文都
// 按元素断言（h1 里的 StatusBadge、恰好一条 Call-out 行）；最后 iPhone 15
//（393×852 @DPR3）与 Pixel 8（412×915 @DPR2.625）各截一张，物理像素
// 断言写法同 worker-cancelled-by-requester。
//
// 造数走 Core 命令（写法同 worker-cancelled-by-requester / main-flow）：
// 窗口开着的新单（publishE2eJobWithOpenWindow）→ grab → 等墙钟越过窗口
// 开始 → 带定位 checkIn（Call-out Fee 要 checkedInAt 落在窗口内且带定位）
// → proposeVariation → rejectVariation → withdrawAfterRejectedVariation。
// Worker / Requester 现建账号（号段 +6421000313xx，避开既有场景；发码
// 60 秒限频按账号算，Worker 整场只登录一次，换视口用 storageState 新建
// context）。
import { expect, test, type Browser, type BrowserContext, type Locator, type Page, type TestInfo } from "@playwright/test";

import type { Job, User } from "../app/core/ports";
import { formatNzd } from "../app/i18n/money";

import { repo } from "./support/db";
import {
  checkIn,
  grab,
  grabAndCheckIn,
  proposeVariation,
  publishE2eJob,
  publishE2eJobWithOpenWindow,
  rejectVariation,
  withdrawAfterRejectedVariation,
} from "./support/flow";
import { pngSize } from "./support/job-map";
import { switchLang } from "./support/lang";
import { clickNav } from "./support/navigation";
import { loginSoon } from "./support/login";

/** 本文件专用账号（新号段，避开既有场景的号段）。 */
const WORKER_ID = "worker-3130";
const WORKER_PHONE = "+642100031301";
const REQUESTER_ID = "requester-3130";
const REQUESTER_PHONE = "+642100031302";
/** 标题整套 e2e 唯一（列表卡片按 href 定位，标题只用于排查）。 */
const WITHDRAWN_TITLE = "E2E penalty free withdraw display job";

/** 徽章文案（worker.assignment.status.withdrewPenaltyFree）。 */
const PENALTY_FREE_BADGE = {
  en: "Withdrawn without penalty · Job cancelled",
  "zh-CN": "已免责退出 · 工单已取消",
} as const;

/** 免责退出确认框的文案（#3758 VAR-006，en 字典，改字典时这里一起改）。 */
const WITHDRAW_DIALOG = {
  title: "Withdraw without penalty?",
  body: "After withdrawing you won't be able to submit completion evidence, and the job will be cancelled.",
  noCallOutFee: "No Call-out Fee is paid for withdrawing.",
  cancel: "Cancel",
  confirm: "Confirm withdrawal",
} as const;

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

/** 详情页 h1 里的状态徽章（StatusBadge，写法同
 * worker-cancelled-by-requester）。 */
function statusBadge(page: Page) {
  return page.getByRole("heading", { level: 1 }).locator("span.rounded-full");
}

/** 徽章下的 Call-out 行（恰好一个元素，文案整句精确匹配）。 */
function callOutLine(page: Page, text: string) {
  return page.getByText(text, { exact: true });
}

/**
 * 手机视口截图（写法同 worker-cancelled-by-requester 的 takeShot，尺寸
 * 断言是机型视口对应的物理像素 = 视口 × DPR）：先把徽章滚进视口、断言
 * 徽章与 Call-out 行都在视口里再截。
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
let withdrawnJob: Job;
let withdrawnAssignmentId = "";
/** 免责退出那单实拿的 Call-out Fee（账本实付，分）。 */
let paidFee = 0;

test.describe.serial("免责退出显示场景（#3130）", () => {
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

    withdrawnJob = await publishE2eJobWithOpenWindow(requester.id, WITHDRAWN_TITLE);
    const assignment = await grab(worker.id, withdrawnJob.id);
    withdrawnAssignmentId = assignment.id;
    // Call-out Fee 只给签到时刻落在 Time Window 内的签到：等真实墙钟越过
    // start 再签到（同 main-flow 的 #2810 用例），不靠固定延时。
    await expect
      .poll(() => Date.now())
      .toBeGreaterThan(withdrawnJob.timeWindow.start.getTime());
    await checkIn(worker.id, assignment.id, {
      lat: -36.9151,
      lng: 174.8549,
      accuracyM: 25,
      capturedAt: new Date(),
    });
    await proposeVariation(worker.id, assignment.id, {
      amount: 5_000,
      note: "Tap replacement needed",
    });
    await rejectVariation(requester.id, assignment.id);
    await withdrawAfterRejectedVariation(worker.id, assignment.id);

    // 造数核对：免责退出确实 Assignment withdrawn、Job 同事务 cancelled，
    // Call-out Fee 进了 PAYABLE（general-repair 的 callOutFee 4000 分、
    // 托管净额 12000 分取小）——页面展示的金额必须就是这笔实付。
    const withdrawn = await repo.getAssignment(assignment.id);
    expect(withdrawn?.status).toBe("withdrawn");
    const cancelledJob = await repo.getJob(withdrawnJob.id);
    expect(cancelledJob?.status).toBe("cancelled");
    paidFee = (await repo.listLedgerEntries())
      .filter(
        (entry) =>
          entry.to === `PAYABLE:${worker.id}` &&
          entry.jobId === withdrawnJob.id &&
          entry.memo === "Call-out Fee",
      )
      .reduce((sum, entry) => sum + entry.amount, 0);
    expect(paidFee).toBe(4_000);

    // Worker 整场只登录一次（发码 60 秒限频）；落在首页，详情一律从底部
    // 导航进「我的工单」再点卡片（票面的入口要求）。
    workerState = await loginAndSaveState(browser, WORKER_PHONE, "/");
  });

  test("免责退出且 Job 已取消：徽章换成「已免责退出 · 工单已取消」，Call-out 行金额与账本实付一致（中英）（#3130）", async ({
    browser,
  }) => {
    await withContext(
      browser,
      { viewport: { width: 393, height: 852 }, dpr: 3, storageState: workerState },
      async (page) => {
        // storageState 的新 context 落在 about:blank：先到首页，底部导航
        // 才在可访问性树里（写法同 worker-cancelled-by-requester）。
        await page.goto("/");
        // 从底部导航进「我的工单」再进该 Assignment（票面的入口要求）。
        await clickNav(page, /^Worker main navigation$/, /^Assignments$/);
        await expect(page).toHaveURL(/\/worker\/assignments$/);
        const card = page.locator(
          `a[href="/worker/assignments/${withdrawnAssignmentId}"]`,
        );
        await expect(card).toHaveCount(1);
        await card.click();
        await expect(page).toHaveURL(
          new RegExp(`/worker/assignments/${withdrawnAssignmentId}$`),
        );

        // en：徽章不再是灰叉的 Withdrawn，换成「Withdrawn without
        // penalty · Job cancelled」；Call-out 行恰好一条、金额用 formatNzd
        // 拼账本实付（同 loader 的服务端格式化）。
        await expect(statusBadge(page)).toHaveCount(1);
        await expect(statusBadge(page)).toHaveText(PENALTY_FREE_BADGE.en);
        const enLine = `Call-out Fee ${formatNzd(paidFee, "en")} credited to your earnings`;
        const enCallOut = callOutLine(page, enLine);
        await expect(enCallOut).toHaveCount(1);
        await expect(enCallOut).toBeVisible();

        // zh：徽章与 Call-out 行换中文（切完重新 goto，按新语言渲染）。
        const detailPath = `/worker/assignments/${withdrawnAssignmentId}`;
        await switchLang(page, "zh-CN", detailPath);
        await page.goto(detailPath);
        await expect(statusBadge(page)).toHaveText(PENALTY_FREE_BADGE["zh-CN"]);
        const zhLine = `Call-out Fee：${formatNzd(paidFee, "zh-CN")} 已计入收入`;
        const zhCallOut = callOutLine(page, zhLine);
        await expect(zhCallOut).toHaveCount(1);
        await expect(zhCallOut).toBeVisible();
        // 别串成「发单方已取消」（#3027 的文案）：两类 withdrawn 靠
        // withdrawnAt 分开。
        await expect(page.getByText("发单方已取消")).toHaveCount(0);
      },
    );
  });

  test("两机型截图：免责退出的详情，徽章与 Call-out 行各一张（#3130）", async ({
    browser,
  }, testInfo) => {
    test.setTimeout(300_000);
    const detailPath = `/worker/assignments/${withdrawnAssignmentId}`;
    for (const device of DEVICES) {
      await withContext(
        browser,
        { viewport: device.viewport, dpr: device.dpr, storageState: workerState },
        async (page) => {
          await page.goto(detailPath);
          // 截图用中文（徽章「已免责退出 · 工单已取消」与中文 Call-out 行）。
          // switchLang 已落回 detailPath，不再 goto（会打断导航，ERR_ABORTED）。
          await switchLang(page, "zh-CN", detailPath);
          await expect(page.locator("html")).toHaveAttribute("lang", "zh-CN");
          const badge = statusBadge(page);
          await expect(badge).toHaveText(PENALTY_FREE_BADGE["zh-CN"]);
          const line = callOutLine(
            page,
            `Call-out Fee：${formatNzd(paidFee, "zh-CN")} 已计入收入`,
          );
          await expect(line).toHaveCount(1);
          await expect(line).toBeInViewport();
          await takeShot(
            testInfo,
            `penalty-free-withdraw-3130-${device.key}.png`,
            page,
            device.viewport,
            device.dpr,
            badge,
          );
        },
      );
    }
  });
});

// VAR-006（#3758，票面 Scenario）：免责退出加二次确认——前置只造到
// 「Variation 被拒」（publish → grab / 签到 → propose → reject，签到走
// grabAndCheckIn：Call-out Fee 为 0，弹窗里是「不支付」那句），然后全程
// 在页面上走：点「免责退出」→ 确认框（role=dialog，标题 + 两条后果 +
// 上门费说明）→ 取消停在原状态 → 再确认 → Job 显示为已取消。iPhone 15
// 给确认框截一张（票面验收，物理像素断言写法同上面的 takeShot）。
test.describe.serial("免责退出二次确认（#3758 VAR-006）", () => {
  const WORKER_ID_3758 = "worker-3758";
  const WORKER_PHONE_3758 = "+642100031311";
  const REQUESTER_ID_3758 = "requester-3758";
  const REQUESTER_PHONE_3758 = "+642100031312";
  const TITLE_3758 = "E2E withdraw confirm dialog job";
  const IPHONE15 = { viewport: { width: 393, height: 852 }, dpr: 3 };

  let job3758: Job;
  let assignmentId3758 = "";
  let workerState3758: StorageState;

  test.beforeAll(async ({ browser }) => {
    test.setTimeout(180_000);
    const worker = await ensureUser({
      id: WORKER_ID_3758,
      phone: WORKER_PHONE_3758,
      role: "worker",
    });
    const requester = await ensureUser({
      id: REQUESTER_ID_3758,
      phone: REQUESTER_PHONE_3758,
      role: "requester",
    });

    job3758 = await publishE2eJob(requester.id, TITLE_3758);
    const assignment = await grabAndCheckIn(worker.id, job3758.id);
    assignmentId3758 = assignment.id;
    await proposeVariation(worker.id, assignment.id, {
      amount: 5_000,
      note: "Tap replacement needed",
    });
    await rejectVariation(requester.id, assignment.id);
    // 造数核对：被拒后仍停在 checkedIn——确认框是页面上唯一的提交入口。
    expect((await repo.getAssignment(assignment.id))?.status).toBe("checkedIn");

    workerState3758 = await loginAndSaveState(browser, WORKER_PHONE_3758, "/");
  });

  test("页面上点免责退出：确认框写明后果，取消停在原状态，确认后 Job 取消；iPhone 15 截图（#3758）", async ({
    browser,
  }, testInfo) => {
    test.setTimeout(180_000);
    const detailPath = `/worker/assignments/${assignmentId3758}`;
    await withContext(
      browser,
      { ...IPHONE15, storageState: workerState3758 },
      async (page) => {
        await page.goto("/");
        // 从底部导航进「我的工单」再进该 Assignment（票面的入口要求）。
        await clickNav(page, /^Worker main navigation$/, /^Assignments$/);
        await expect(page).toHaveURL(/\/worker\/assignments$/);
        const card = page.locator(`a[href="${detailPath}"]`);
        await expect(card).toHaveCount(1);
        await card.click();
        await expect(page).toHaveURL(new RegExp(`${detailPath}$`));
        const trigger = page.getByRole("button", {
          name: "Withdraw without penalty",
        });
        await expect(trigger).toBeVisible();

        // 点「免责退出」→ 确认框（role=dialog）：标题、不能再交完工凭证、
        // Job 取消、上门费说明，都在框里。
        await trigger.click();
        const dialog = page.getByRole("dialog");
        await expect(dialog).toBeVisible();
        await expect(
          dialog.getByRole("heading", { name: WITHDRAW_DIALOG.title }),
        ).toBeVisible();
        await expect(dialog.getByText(WITHDRAW_DIALOG.body)).toBeVisible();
        await expect(
          dialog.getByText(WITHDRAW_DIALOG.noCallOutFee),
        ).toBeVisible();

        // iPhone 15（393×852 @DPR3）给确认框截一张（票面验收）。
        await takeShot(
          testInfo,
          "withdraw-confirm-dialog-3758-iphone15.png",
          page,
          IPHONE15.viewport,
          IPHONE15.dpr,
          dialog,
        );

        // 点取消：框关、不提交，仍停在原状态（触发按钮还在、库仍
        // checkedIn）。
        await dialog
          .getByRole("button", { name: WITHDRAW_DIALOG.cancel, exact: true })
          .click();
        await expect(dialog).toBeHidden();
        await expect(trigger).toBeVisible();
        expect((await repo.getAssignment(assignmentId3758))?.status).toBe(
          "checkedIn",
        );

        // 再点并确认：提交后详情页显示「Withdrawn without penalty · Job
        // cancelled」，触发按钮消失。
        await trigger.click();
        await expect(page.getByRole("dialog")).toBeVisible();
        await page
          .getByRole("dialog")
          .getByRole("button", { name: WITHDRAW_DIALOG.confirm, exact: true })
          .click();
        await expect(statusBadge(page)).toHaveText(PENALTY_FREE_BADGE.en);
        await expect(trigger).toHaveCount(0);
        // 落库核对：Assignment withdrawn、Job 同事务 cancelled（#403）。
        await expect
          .poll(
            async () =>
              (await repo.getAssignment(assignmentId3758))?.status,
            { timeout: 15_000 },
          )
          .toBe("withdrawn");
        expect((await repo.getJob(job3758.id))?.status).toBe("cancelled");
      },
    );
  });
});
