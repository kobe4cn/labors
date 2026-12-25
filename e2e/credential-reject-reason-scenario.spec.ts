// Credential 驳回理由场景走通（#2800，UAT R4 G3 第 2 步，接 #2799 的
// 入口）：Operator 在后台导航 → Credentials 审核队列里通过一条、驳回另一
// 条——不填理由点「Reject」回 400、该行显示理由必填错误且记录仍在队列；
// 填了理由再驳回，记录退出队列；Worker 从「我的」→「My credentials」进入，
// 被驳回的卡片显示理由原文，已通过的卡片没有理由这一项。
//
// 截图（验收标准 3）：Operator 表单桌面截图一张；Worker 的 credentials 页
// 在 iPhone 15（393×852）与 Pixel 8（412×915）各一张，挂成测试附件供 PR
// 的 Browser check 引用。DEVICES、takeShot、storageState 换视口的写法照
// e2e/identity-verification-scenario.spec.ts。
//
// 走通检查约束（#1634）：除 /login 与登录落点外不许直接输网址——
// storageState 换视口的 context 先落到角色首页（等同登录落点），装上
// forbidDirectNavigation 后只走外壳导航与页面链接。
//
// 账号专用号段 +6421000280xx（e2e 里已占用的号段见各 spec 头注释），每个
// 号整场只登录一次。worker_credentials 每轮开跑前 TRUNCATE，用例开头仍删
// 掉本 Worker 的残留再造数（重试 / beforeAll 重跑都自洁）；执照号带时间
// 后缀，断言按整串匹配不撞历史行。
import { expect, test, type Browser, type BrowserContext, type Page, type TestInfo } from "@playwright/test";

import { pool, rawRepo } from "./support/db";
import { submitE2eCredential } from "./support/flow";
import { pngSize } from "./support/job-map";
import { loginSoon } from "./support/login";
import { clickNav, forbidDirectNavigation } from "./support/navigation";
import { fullPageScreenshot } from "./support/screenshot";

const WORKER_ID = "worker-2800";
const WORKER_PHONE = "+64210002801";
const OPERATOR_ID = "operator-2800";
const OPERATOR_PHONE = "+64210002802";

/** Operator 填的驳回理由（Worker 卡片按原文断言）。 */
const REJECT_REASON = "照片模糊，请重拍证件页";

/** Operator 表单的桌面视口（验收标准 3：桌面截图检查 Operator 表单）。 */
const DESKTOP = { width: 1280, height: 800 } as const;

type Viewport = { width: number; height: number };

/** 票面指定的两台手机（验收标准 3）。 */
const IPHONE_15: Viewport = { width: 393, height: 852 };
const PIXEL_8: Viewport = { width: 412, height: 915 };
const DEVICES = [
  { key: "iphone15", viewport: IPHONE_15 },
  { key: "pixel8", viewport: PIXEL_8 },
] as const;

/** 通过 Police Vetting 填的到期日（三年后的固定一天，必晚于今天）。 */
const EXPIRES_ON = `${new Date().getFullYear() + 3}-06-30`;

type StorageState = Awaited<ReturnType<BrowserContext["storageState"]>>;

/**
 * 视口截图：按机型 / 页面命名存进 test-results 并挂成附件（写法照
 * identity-verification-scenario 的 takeShot）。full 为 true 时用
 * support/screenshot.ts 的整页截图（卡片列表比手机视口高）。
 */
async function takeShot(
  testInfo: TestInfo,
  name: string,
  page: Page,
  viewport: Viewport,
  options: { full?: boolean } = {},
): Promise<void> {
  const file = testInfo.outputPath(name);
  if (options.full === true) {
    await fullPageScreenshot(page, file);
  } else {
    await page.screenshot({ path: file });
  }
  const size = await pngSize(file);
  expect(size.width, name).toBe(viewport.width);
  if (options.full === true) {
    expect(size.height, name).toBeGreaterThanOrEqual(viewport.height);
  } else {
    expect(size.height, name).toBe(viewport.height);
  }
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
  const context = await browser.newContext({ viewport: DESKTOP });
  try {
    const page = await context.newPage();
    await loginSoon(page, phone, redirectTo);
    return await context.storageState();
  } finally {
    await context.close();
  }
}

let workerState: StorageState;
let operatorState: StorageState;

test.describe.serial("Credential 驳回理由场景", () => {
  test.beforeAll(async ({ browser }) => {
    test.setTimeout(180_000);
    // 建号查重再插：测试超时会让 Playwright 重启 worker、beforeAll 对
    // 同一个共享库重跑，直接插会撞 users 主键（写法同
    // identity-verification-scenario）。
    if ((await rawRepo.getUser(WORKER_ID)) === undefined) {
      await rawRepo.createUser({
        id: WORKER_ID,
        phone: WORKER_PHONE,
        role: "worker",
      });
    }
    if ((await rawRepo.getUser(OPERATOR_ID)) === undefined) {
      await rawRepo.createUser({
        id: OPERATOR_ID,
        phone: OPERATOR_PHONE,
        role: "operator",
        operatorPermission: "general",
      });
    }
    workerState = await loginAndSaveState(browser, WORKER_PHONE, "/worker/me");
    operatorState = await loginAndSaveState(
      browser,
      OPERATOR_PHONE,
      "/operator/jobs",
    );
  });

  test("Operator 驳回必填理由，Worker 的 Credentials 卡片显示理由原文（#2800）", async ({
    browser,
  }, testInfo) => {
    test.setTimeout(180_000);
    // 造数前删掉本 Worker 的残留（专用账号，删的是本文件自己造的数据：
    // 上一次重试可能已经把记录审成 verified / rejected，留在 Worker 页会
    // 多出同名卡片），再造两条 pending：一条通过、一条驳回。
    await pool.query(
      "delete from worker_credentials where worker_id = $1",
      [WORKER_ID],
    );
    await pool.query("delete from notifications where user_id = $1", [
      WORKER_ID,
    ]);
    const suffix = Date.now().toString(36);
    const licenceApproved = `E2E-2800-PV-${suffix}`;
    const licenceRejected = `E2E-2800-PL-${suffix}`;
    await submitE2eCredential(WORKER_ID, "police-vetting", licenceApproved);
    await submitE2eCredential(WORKER_ID, "public-liability", licenceRejected);

    // Operator：桌面视口，storageState 落到角色首页（等同登录落点），装
    // 走通约束后从侧栏导航进审核队列。
    const operatorContext = await browser.newContext({
      viewport: DESKTOP,
      storageState: operatorState,
    });
    try {
      const operator = await operatorContext.newPage();
      await operator.goto("/operator/jobs");
      forbidDirectNavigation(operator);
      await clickNav(operator, /^Operator main navigation$/, /^Credential review$/);
      await expect(operator).toHaveURL(/\/operator\/credentials$/);

      // 队列按执照号整串圈出本票的两行（执照号带时间后缀，不撞别的行）。
      const cardFor = (licence: string) =>
        operator.locator("div.bg-card").filter({ hasText: licence });
      const approvedCard = cardFor(licenceApproved);
      const rejectedCard = cardFor(licenceRejected);
      await expect(approvedCard).toHaveCount(1);
      await expect(rejectedCard).toHaveCount(1);

      // 先通过 Police Vetting：填到期日 → Approve，行退出队列。<Form> 提交
      // 走 single-fetch 的 .data POST，成功 redirect 的 HTTP 状态是 202
      // （302 只在原生整页导航可见，见 main-flow.spec.ts「付款方式页」用例）。
      await approvedCard.getByLabel("Expiry date").fill(EXPIRES_ON);
      const approveResponse = operator.waitForResponse(
        (response) =>
          response.request().method() === "POST" &&
          new URL(response.url()).pathname.startsWith("/operator/credentials"),
      );
      await approvedCard.getByRole("button", { name: "Approve" }).click();
      expect((await approveResponse).status()).toBe(202);
      await expect(approvedCard).toHaveCount(0);

      // 空理由点 Reject：400，该行显示理由必填错误与「Worker 会看到」
      // 说明，记录仍在队列（#2799 核心校验、#2800 字段错误落到行内）。
      const rejectResponse = operator.waitForResponse(
        (response) =>
          response.request().method() === "POST" &&
          new URL(response.url()).pathname.startsWith("/operator/credentials"),
      );
      await rejectedCard.getByRole("button", { name: "Reject" }).click();
      expect((await rejectResponse).status()).toBe(400);
      await expect(rejectedCard).toHaveCount(1);
      await expect(
        rejectedCard.getByText("Enter a reason for rejection."),
      ).toBeVisible();
      await expect(
        rejectedCard.getByText("The Worker will see this reason."),
      ).toBeVisible();
      // 桌面截图 Operator 表单：理由框、说明与行内错误都在。
      await takeShot(
        testInfo,
        "cred-2800-operator-form-error.png",
        operator,
        DESKTOP,
        { full: true },
      );

      // 填理由再驳回：202 回本页（同上，.data redirect），记录退出队列。
      await rejectedCard
        .getByLabel("Reason for rejection")
        .fill(REJECT_REASON);
      const rejectWithReason = operator.waitForResponse(
        (response) =>
          response.request().method() === "POST" &&
          new URL(response.url()).pathname.startsWith("/operator/credentials"),
      );
      await rejectedCard.getByRole("button", { name: "Reject" }).click();
      expect((await rejectWithReason).status()).toBe(202);
      await expect(rejectedCard).toHaveCount(0);
    } finally {
      await operatorContext.close();
    }

    // Worker：两种机型从「我的」进 Credentials，驳回卡片显示理由原文，
    // 已通过的卡片没有理由项。
    for (const device of DEVICES) {
      const context = await browser.newContext({
        viewport: device.viewport,
        storageState: workerState,
      });
      try {
        const worker = await context.newPage();
        await worker.goto("/worker/me");
        forbidDirectNavigation(worker);
        await clickNav(worker, /^Worker main navigation$/, /^Me$/);
        await worker
          .getByRole("link", { name: "My credentials", exact: true })
          .click();
        await expect(worker).toHaveURL(/\/worker\/credentials$/);

        const rejectedRegion = worker.getByRole("region", {
          name: "Public Liability Insurance",
        });
        await expect(rejectedRegion).toHaveCount(1);
        await expect(rejectedRegion.getByText("Rejected")).toBeVisible();
        await expect(
          rejectedRegion.getByText("Reason for rejection"),
        ).toBeVisible();
        await expect(
          rejectedRegion.getByTestId("credential-reject-reason"),
        ).toHaveText(REJECT_REASON);

        const verifiedRegion = worker.getByRole("region", {
          name: "Police Vetting",
        });
        await expect(verifiedRegion).toHaveCount(1);
        await expect(verifiedRegion.getByText("Verified")).toBeVisible();
        // 已通过的卡片没有「驳回理由」项（先断言卡片在，否定断言不空过）。
        await expect(
          verifiedRegion.getByTestId("credential-reject-reason"),
        ).toHaveCount(0);

        await takeShot(
          testInfo,
          `cred-2800-worker-${device.key}-credentials.png`,
          worker,
          device.viewport,
          { full: true },
        );
      } finally {
        await context.close();
      }
    }
  });
});
