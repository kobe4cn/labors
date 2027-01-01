// Credential 驳回理由场景走通（#2800，UAT R4 G3 第 2 步，接 #2799 的
// 入口）：Operator 在后台导航 → Credentials 审核队列里通过一条、驳回另一
// 条——不填理由点「Reject」回 400、该行显示理由必填错误且记录仍在队列；
// 填了理由再驳回，记录退出队列；Worker 从「我的」→「My credentials」进入，
// 被驳回的卡片显示理由，已通过的卡片没有理由这一项。
//
// 驳回理由按 Worker 语言机翻（#3537，#3517 场景 e2e）：理由是 Operator 写
// 的中文，en 界面的 Worker 看到英文译文、「Machine translated」标记，点
// 「Show original」看到中文原文；zh-CN 界面与理由同语言，直接显示原文、
// 没有标记。e2e 的翻译上游是一律回 503 的桩，en 译文直接往
// content_translations 预置（sourceHashOf 定位，用完删掉，写法同
// worker-ban.spec.ts）；不预置译文时（上游 503）页面照常 200、显示原文、
// 没有标记。
//
// 通知直达锚点（#3067）：Worker 另从顶栏铃铛（Worker 端通知入口，不在
// 底部导航）进通知页，驳回通知那一行唯一且含理由（#3536 起按机翻插译文）；
// 点它落回 Credentials 列表并滚到被驳回的那张卡（URL 带 #cred-<id>，
// 卡片在视口内）。
//
// 机器翻译（#3536）：en 界面的 Worker 看中文驳回理由的通知——预置了
// 译文时正文插英文译文、条目下有「Machine translated」，「Show
// original」展开区里是完整中文原文；不预置（上游桩 503）时正文是中文
// 原文、没有标记与展开区。
//
// 截图（#2800 验收标准 3 + #3067 + #3537 验收标准 3）：Operator 表单桌面
// 截图一张；Worker 的 credentials 页（en 译文）与通知页在 iPhone 15
// （393×852@DPR3）与 Pixel 8（412×915@DPR2.625）各一张，另有 credentials
// 页的中文界面一张（iPhone 15），挂成测试附件供 PR 的 Browser check 引用。
// DEVICES、takeShot、storageState 换视口的写法照
// e2e/identity-verification-scenario.spec.ts，DPR 写法照
// refund-registration-mobile.spec.ts。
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

import { sourceHashOf } from "../app/core/translation";
import { pool, rawRepo } from "./support/db";
import { submitE2eCredential } from "./support/flow";
import { pngSize } from "./support/job-map";
import { loginSoon } from "./support/login";
import { clickNav, forbidDirectNavigation } from "./support/navigation";
import { fullPageScreenshot } from "./support/screenshot";
import { switchLang } from "./support/lang";
import { isoDateYearsAhead } from "./support/dates";

const WORKER_ID = "worker-2800";
const WORKER_PHONE = "+64210002801";
const OPERATOR_ID = "operator-2800";
const OPERATOR_PHONE = "+64210002802";

/** Operator 填的驳回理由（Worker 卡片按原文断言）。 */
const REJECT_REASON = "照片模糊，请重拍证件页";

/**
 * REJECT_REASON 的英文机器译文（#3536）：预置进 content_translations
 *（e2e 的翻译上游一律 503，不预置就回落原文）。
 */
const REJECT_REASON_EN = "The photo is blurry, please retake the document page";

/** Operator 表单的桌面视口（验收标准 3：桌面截图检查 Operator 表单）。 */
const DESKTOP = { width: 1280, height: 800 } as const;

type Viewport = { width: number; height: number };

/** 票面指定的两台手机（#3067：带 DPR，截图按物理像素断言）。 */
const IPHONE_15: Viewport = { width: 393, height: 852 };
const PIXEL_8: Viewport = { width: 412, height: 915 };
const DEVICES = [
  { key: "iphone15", viewport: IPHONE_15, dpr: 3 },
  { key: "pixel8", viewport: PIXEL_8, dpr: 2.625 },
] as const;

/** 通过 Police Vetting 填的到期日（三年后的固定一天，必晚于今天）。 */
const EXPIRES_ON = isoDateYearsAhead(3, "06-30");

type StorageState = Awaited<ReturnType<BrowserContext["storageState"]>>;

/**
 * 视口截图：按机型 / 页面命名存进 test-results 并挂成附件（写法照
 * identity-verification-scenario 的 takeShot）。full 为 true 时用
 * support/screenshot.ts 的整页截图（卡片列表比手机视口高）。dpr 是所在
 * context 的 deviceScaleFactor（#3067：手机机型带 DPR），截图是物理
 * 像素，断言按「视口 × DPR」比对（写法同 refund-registration-mobile）。
 */
async function takeShot(
  testInfo: TestInfo,
  name: string,
  page: Page,
  viewport: Viewport,
  options: { full?: boolean; dpr?: number } = {},
): Promise<void> {
  const dpr = options.dpr ?? 1;
  const file = testInfo.outputPath(name);
  if (options.full === true) {
    await fullPageScreenshot(page, file);
  } else {
    await page.screenshot({ path: file });
  }
  const size = await pngSize(file);
  expect(size.width, name).toBe(Math.round(viewport.width * dpr));
  if (options.full === true) {
    expect(size.height, name).toBeGreaterThanOrEqual(
      Math.round(viewport.height * dpr),
    );
  } else {
    expect(size.height, name).toBe(Math.round(viewport.height * dpr));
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

    // 被驳回那条的 credential id（#3067 的锚点）：本用例开头删过本 Worker
    // 的残留、只造了这两条，rejected 的 public-liability 恰好一行。
    const rejectedRows = await pool.query(
      "select id from worker_credentials where worker_id = $1 and type_id = 'public-liability' and status = 'rejected'",
      [WORKER_ID],
    );
    expect(rejectedRows.rows).toHaveLength(1);
    const credentialId = rejectedRows.rows[0]!.id as string;

    // 预置理由的 en 译文（#3537）：e2e 的翻译上游是一律回 503 的桩，译文
    // 直接写 content_translations（sourceHash 定位，中文理由推断为
    // zh-CN）；用完删掉，不影响别的用例断言原文。
    const sourceHash = sourceHashOf({ text: REJECT_REASON, lang: "zh-CN" });
    await pool.query(
      `insert into content_translations (source_hash, target_lang, translated, created_at)
       values ($1, 'en', $2, now())
       on conflict (source_hash, target_lang) do update set translated = excluded.translated`,
      [sourceHash, REJECT_REASON_EN],
    );
    try {
      // Worker：两种机型从「我的」进 Credentials，en 界面的驳回卡片显示
      // 英文译文与机翻标记、可展开看原文（#3537），已通过的卡片没有理由项。
      for (const device of DEVICES) {
        const context = await browser.newContext({
          viewport: device.viewport,
          deviceScaleFactor: device.dpr,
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
          const reasonBlock = rejectedRegion.getByTestId(
            "credential-reject-reason",
          );
          // en 界面（#3537）：显示英文译文与「Machine translated」标记，
          // 中文原文收在「Show original」展开区里、收起时不可见。
          await expect(
            reasonBlock.getByText(REJECT_REASON_EN, { exact: true }),
          ).toBeVisible();
          await expect(
            reasonBlock.getByText("Machine translated", { exact: true }),
          ).toBeVisible();
          await expect(reasonBlock.getByText(REJECT_REASON)).toBeHidden();
          await reasonBlock.getByText("Show original").click();
          await expect(
            reasonBlock.getByText(REJECT_REASON, { exact: true }),
          ).toBeVisible();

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
            { full: true, dpr: device.dpr },
          );

          // 通知直达锚点（#3067）：装了走通约束，进通知页必须点顶栏铃铛
          // （Worker 端的通知入口，不在底部导航）。铃铛名称带未读数时是
          // 「Notifications (N unread)」，点开通知归零后回到不带数的形态，
          // 正则兼容两种。
          const bell = worker.getByRole("link", {
            name: /^Notifications( \(\d+ unread\))?$/,
          });
          await expect(bell).toHaveCount(1);
          await bell.click();
          await expect(worker).toHaveURL(/\/worker\/notifications$/);

          // 驳回通知那一行唯一且含理由（按行元素断言，理由在行内文案里；
          // 此时预置了译文，#3536 起通知正文插英文译文）。已通过的核验也
          // 各有一条通知，行数不止一条，按译文圈出驳回那行。
          const rejectNotice = worker
            .getByRole("listitem")
            .filter({ hasText: REJECT_REASON_EN });
          await expect(rejectNotice).toHaveCount(1);
          await expect(rejectNotice.getByRole("button")).toContainText(
            REJECT_REASON_EN,
          );
          await takeShot(
            testInfo,
            `cred-2800-worker-${device.key}-notifications.png`,
            worker,
            device.viewport,
            { full: true, dpr: device.dpr },
          );

          // 点通知：<Form> 的 .data POST，成功 redirect 同样是 202；落回
          // Credentials 列表并滚到被驳回那张卡（URL 带 #cred-<id>，卡片在
          // 视口内，仍显示 rejected 状态与理由）。滚动实测：卡片不高，不滚
          // 也可能整个落进视口，所以再断言内容区真的滚过——页面加载时
          // ScrollContainerReset 把内容区归零，锚点跳转必须把它滚到非零
          // （取条目最近的滚动容器，Worker 外壳的内容区是 div 标记的那个，
          // root 外层还有一个同名标记）。
          const noticeClick = worker.waitForResponse(
            (response) =>
              response.request().method() === "POST" &&
              new URL(response.url()).pathname.startsWith("/worker/notifications"),
          );
          await rejectNotice.getByRole("button").click();
          expect((await noticeClick).status()).toBe(202);
          await expect(worker).toHaveURL(
            new RegExp(`/worker/credentials#cred-${credentialId}$`),
          );
          await expect(rejectedRegion).toBeInViewport();
          await expect
            .poll(() =>
              rejectedRegion.evaluate((el) => {
                const scroller = el.closest("[data-scroll-reset]");
                return scroller instanceof HTMLElement ? scroller.scrollTop : -1;
              }),
            )
            .toBeGreaterThan(0);
          await expect(rejectedRegion.getByText("Rejected")).toBeVisible();
          await expect(
            rejectedRegion
              .getByTestId("credential-reject-reason")
              .getByText(REJECT_REASON_EN, { exact: true }),
          ).toBeVisible();
        } finally {
          await context.close();
        }
      }

      // zh-CN 界面（#3537 验收标准 3 的中文截图）：理由与界面同语言，
      // 显示原文、没有标记与展开区；iPhone 15 再截一张中文整页图。
      const zhContext = await browser.newContext({
        viewport: IPHONE_15,
        deviceScaleFactor: 3,
        storageState: workerState,
      });
      try {
        const zhWorker = await zhContext.newPage();
        await zhWorker.goto("/worker/me");
        forbidDirectNavigation(zhWorker);
        await clickNav(zhWorker, /^Worker main navigation$/, /^Me$/);
        await zhWorker
          .getByRole("link", { name: "My credentials", exact: true })
          .click();
        await expect(zhWorker).toHaveURL(/\/worker\/credentials$/);
        await switchLang(zhWorker, "zh-CN", "/worker/credentials");
        const zhReason = zhWorker.getByTestId("credential-reject-reason");
        await expect(zhReason).toHaveCount(1);
        // 先断言原文在，下面的否定断言才不是空过。
        await expect(
          zhReason.getByText(REJECT_REASON, { exact: true }),
        ).toBeVisible();
        await expect(zhReason.getByText(REJECT_REASON_EN)).toHaveCount(0);
        await expect(
          zhReason.getByText("机器翻译", { exact: true }),
        ).toHaveCount(0);
        await expect(
          zhReason.getByText("查看原文", { exact: true }),
        ).toHaveCount(0);
        await takeShot(
          testInfo,
          "cred-3537-worker-iphone15-credentials-zh.png",
          zhWorker,
          IPHONE_15,
          { full: true, dpr: 3 },
        );

        // 上游失败分支（验收标准 2）：删掉预置译文，e2e 的翻译上游默认
        // 就是 503 桩——en 界面照常 200、显示原文、没有标记。
        await pool.query(
          "delete from content_translations where source_hash = $1 and target_lang = 'en'",
          [sourceHash],
        );
        const reloaded = zhWorker.waitForResponse(
          (response) =>
            response.request().method() === "GET" &&
            new URL(response.url()).pathname === "/worker/credentials",
        );
        await switchLang(zhWorker, "en", "/worker/credentials");
        expect((await reloaded).status()).toBe(200);
        const enReason = zhWorker.getByTestId("credential-reject-reason");
        await expect(
          enReason.getByText(REJECT_REASON, { exact: true }),
        ).toBeVisible();
        await expect(enReason.getByText(REJECT_REASON_EN)).toHaveCount(0);
        await expect(
          enReason.getByText("Machine translated", { exact: true }),
        ).toHaveCount(0);
      } finally {
        await zhContext.close();
      }
    } finally {
      await pool.query(
        "delete from content_translations where source_hash = $1 and target_lang = 'en'",
        [sourceHash],
      );
    }
  });

  test("驳回理由按 Worker 语言机器翻译：通知正文插译文并可查看原文，上游失败回落原文（#3536）", async ({
    browser,
  }, testInfo) => {
    test.setTimeout(120_000);
    // 依赖上一个用例留下的驳回通知（serial：理由是 REJECT_REASON）。预置
    // 译文按 sourceHashOf 定位，用完在 finally 删掉（写法照
    // worker-ban.spec.ts 的 Ban 理由翻译用例）。
    const sourceHash = sourceHashOf({ text: REJECT_REASON, lang: "zh-CN" });
    await pool.query(
      `insert into content_translations (source_hash, target_lang, translated, created_at)
       values ($1, 'en', $2, now())
       on conflict (source_hash, target_lang) do update set translated = excluded.translated`,
      [sourceHash, REJECT_REASON_EN],
    );
    const device = DEVICES[0];
    const context = await browser.newContext({
      viewport: device.viewport,
      deviceScaleFactor: device.dpr,
      storageState: workerState,
    });
    try {
      const worker = await context.newPage();
      await worker.goto("/worker/me");
      forbidDirectNavigation(worker);
      await worker
        .getByRole("link", { name: /^Notifications( \(\d+ unread\))?$/ })
        .click();
      await expect(worker).toHaveURL(/\/worker\/notifications$/);

      // 预置了译文：正文插英文译文（模板句号照旧），条目下有「Machine
      // translated」；中文原文收在「Show original」里，收起时不可见。
      const rejectNotice = worker
        .getByRole("listitem")
        .filter({ hasText: REJECT_REASON_EN });
      await expect(rejectNotice).toHaveCount(1);
      await expect(rejectNotice.getByRole("button")).toContainText(
        `Your Credential was rejected: ${REJECT_REASON_EN}.`,
      );
      await expect(
        rejectNotice.getByText("Machine translated", { exact: true }),
      ).toBeVisible();
      const original = rejectNotice.getByText(REJECT_REASON, { exact: true });
      await expect(original).toBeHidden();
      await takeShot(
        testInfo,
        `cred-3536-worker-${device.key}-notifications-translated.png`,
        worker,
        device.viewport,
        { full: true, dpr: device.dpr },
      );

      // 展开「Show original」：完整中文原文可见。
      await rejectNotice.getByText("Show original", { exact: true }).click();
      await expect(original).toBeVisible();
      await takeShot(
        testInfo,
        `cred-3536-worker-${device.key}-notifications-original.png`,
        worker,
        device.viewport,
        { full: true, dpr: device.dpr },
      );

      // 删掉预置译文后刷新：上游桩 503，正文回落中文原文，没有标记与
      // 展开区（上面断言过标记出现，这里的否定断言不是空过）。
      await pool.query(
        `delete from content_translations where source_hash = $1 and target_lang = 'en'`,
        [sourceHash],
      );
      const reloaded = await worker.reload();
      expect(reloaded?.status()).toBe(200);
      const fallbackNotice = worker
        .getByRole("listitem")
        .filter({ hasText: REJECT_REASON });
      await expect(fallbackNotice).toHaveCount(1);
      await expect(fallbackNotice.getByText(REJECT_REASON)).toBeVisible();
      await expect(worker.getByText(REJECT_REASON_EN)).toHaveCount(0);
      await expect(worker.getByText("Machine translated")).toHaveCount(0);
      await expect(worker.getByText("Show original")).toHaveCount(0);
    } finally {
      await pool.query(
        `delete from content_translations where source_hash = $1 and target_lang = 'en'`,
        [sourceHash],
      );
      await context.close();
    }
  });
});
