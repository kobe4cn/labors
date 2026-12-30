// Ban 3e（#2012，#1504 拆 5/5）：Operator 下 Ban / 解除各给 Worker 发一条
// 站内通知（不发短信），Worker 从通知点进「我的」页的暂停提示区块，解除后
// 提示消失。下 Ban / 解除页面走不到（Operator 命令），由测试进程直调
// marketplaceWithInbox() 的生产组装（通知落库、短信出口是 FakeSmsSender，
// 一并断言「没发短信」）。专用 Worker（playwright workers=1、共享库，
// 不能 Ban 共享的 worker-1 / worker-2），解除在同一用例里做完。桌面与 390
// 宽各一套截图存 test-results/worker-ban/（#1493 决定 Q9）。到期场景 e2e
// 拨不了服务端时钟，由 #2009 / #2010 的单元测试覆盖，这里只走解除。
import { expect, test, type Browser, type Page } from "@playwright/test";

import { sourceHashOf } from "../app/core/translation";
import { formatDayKey, localDayKey } from "../app/i18n/datetime";
import { marketplaceWithInbox, pool, repo } from "./support/db";
import { login } from "./support/login";
import { fullPageScreenshot } from "./support/screenshot";
import { switchLang } from "./support/lang";

const WORKER_PHONE = "+64212012001";
// #3533 的机翻用例单独一个号（同文件号段、不同号）：同号 60 秒限频，
// 两个用例挨着跑时不复用登录。
const TRANSLATED_BAN_WORKER_PHONE = "+64212012002";
// #3581 的中文界面用例再一个号：理由是英文、预置 zh-CN 译文，与上面
// #3533 用例（理由是中文、预置 en 译文）不共用登录。
const ZH_TRANSLATED_BAN_WORKER_PHONE = "+64212012003";
const BAN_REASON = "Repeated no-shows";

// 解除通知文案（app/i18n/en/notifications.ts，#2011 定稿，不改）。
const UNBANNED_NOTICE =
  "You can grab new jobs again. The platform has lifted the pause.";

/** Ban 通知文案（#3314，NOTI-029）：带到期日与理由，通知页渲染时读当前
 *  Ban 状态拼出来（下着 Ban 看就是这条；解除后回落不带理由的旧文案）。
 *  到期日与页面同源：core 的 banWorker 原样存 expiresAt，渲染用
 *  最后生效的 NZ 本地日（expiresAt 前 1ms，含当天，同「我的」页）。 */
function bannedNoticeText(reason: string, expiresAt: Date): string {
  return `The platform has paused you from grabbing new jobs until ${formatDayKey(localDayKey(new Date(expiresAt.getTime() - 1)), "en")} (inclusive). Reason: ${reason}. You can grab again automatically after that date; see Me for details.`;
}

/** 手机宽视口（#2012 验收标准：390 宽截图）。 */
const MOBILE = { width: 390, height: 844 };
// iPhone 15（393×852，#3533 验收标准 3 的截图机型，写法同
// distance-and-ban-display.spec.ts）。
const IPHONE_15 = { width: 393, height: 852 };

// iPhone 15（393×852@3）：新开带 deviceScaleFactor 的 context、沿用当前
// 登录态与语言 cookie，截视口图并断言出图尺寸 = 视口 × DPR（写法同
// refund-notification.spec.ts）。pagePath 是要截的页面（#3581：接单列表
// 与「我的」页都要截），showOriginal 时先点开该页 Ban 提示的「查看原文」。
async function iphoneShot(
  browser: Browser,
  page: Page,
  path: string,
  showOriginal: boolean,
  pagePath = "/worker/me",
) {
  const context = await browser.newContext({
    viewport: IPHONE_15,
    deviceScaleFactor: 3,
    storageState: await page.context().storageState(),
  });
  try {
    const shotPage = await context.newPage();
    await shotPage.goto(pagePath);
    const alert = shotPage.locator("#ban").getByRole("alert");
    await expect(alert).toHaveCount(1);
    if (showOriginal) {
      await alert.locator("summary").click();
    }
    const png = await shotPage.screenshot({ path });
    expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([
      IPHONE_15.width * 3,
      IPHONE_15.height * 3,
    ]);
  } finally {
    await context.close();
  }
}

test(
  "下 Ban / 解除各发一条站内通知，不发短信；点进说明页，解除后提示消失（#2012）",
  async ({ page }) => {
    const worker = await repo.createUser({ phone: WORKER_PHONE, role: "worker" });
    const { commands, sms } = marketplaceWithInbox();

    // Operator 下 Ban（理由 7 天后到期）。expiresAt 原样入库（core 只校验
    // 不改写），通知文案里的到期日由它算出（最后生效日）。
    const banExpiresAt = new Date(Date.now() + 7 * 24 * 60 * 60_000);
    await commands.banWorker({
      workerId: worker.id,
      operatorId: "operator-2",
      reason: BAN_REASON,
      expiresAt: banExpiresAt,
    });
    expect(sms.sent.filter((s) => s.phone === WORKER_PHONE)).toHaveLength(0);

    await login(page, WORKER_PHONE, "/");
    const desktopViewport = page.viewportSize();
    if (!desktopViewport) {
      throw new Error("worker-ban 截图需要固定视口：viewportSize() 为空");
    }

    // 通知页恰好一条 banned 通知按钮（#3314：文案带到期日与理由）。
    await page.goto("/worker/notifications");
    const noticeText = bannedNoticeText(BAN_REASON, banExpiresAt);
    const bannedNotice = page.getByRole("button", { name: noticeText });
    await expect(bannedNotice).toHaveCount(1);
    await expect(bannedNotice).toBeVisible();
    await fullPageScreenshot(
      page,
      "test-results/worker-ban/notifications-banned-desktop.png",
    );

    // 点开 → 「我的」页 #ban 区块：标题、到期日、理由。
    await bannedNotice.click();
    await expect(page).toHaveURL(/\/worker\/me#ban$/);
    const banBlock = page.locator("#ban");
    await expect(banBlock).toHaveCount(1);
    const banAlert = banBlock.getByRole("alert");
    await expect(
      banAlert.getByText("Paused from grabbing new jobs", { exact: true }),
    ).toHaveCount(1);
    await expect(banAlert.getByText(/^Until /)).toHaveCount(1);
    // #3533：理由标签单独一段，理由正文经 TranslatedText 渲染（en 读
    // 英文理由同语言、没有译文）。
    await expect(banAlert.getByText("Reason:", { exact: true })).toHaveCount(1);
    await expect(banAlert.getByText(BAN_REASON, { exact: true })).toHaveCount(1);
    await fullPageScreenshot(page, "test-results/worker-ban/me-ban-desktop.png");

    // 接单列表顶部（#2010 复用同一组件）：同一份标题与理由。
    await page.goto("/worker/jobs");
    const jobsBan = page.locator("#ban");
    await expect(jobsBan).toHaveCount(1);
    await expect(
      jobsBan.getByText("Paused from grabbing new jobs", { exact: true }),
    ).toHaveCount(1);
    await expect(jobsBan.getByText("Reason:", { exact: true })).toHaveCount(1);
    await expect(jobsBan.getByText(BAN_REASON, { exact: true })).toHaveCount(1);
    await fullPageScreenshot(page, "test-results/worker-ban/jobs-ban-desktop.png");

    // 390 宽一套：同样的三个页面。
    await page.setViewportSize(MOBILE);
    await page.goto("/worker/notifications");
    await expect(page.getByRole("button", { name: noticeText })).toHaveCount(1);
    await fullPageScreenshot(
      page,
      "test-results/worker-ban/notifications-banned-390.png",
    );
    await page.goto("/worker/me");
    await expect(page.locator("#ban")).toHaveCount(1);
    await fullPageScreenshot(page, "test-results/worker-ban/me-ban-390.png");
    await page.goto("/worker/jobs");
    await expect(page.locator("#ban")).toHaveCount(1);
    await fullPageScreenshot(page, "test-results/worker-ban/jobs-ban-390.png");
    await page.setViewportSize(desktopViewport);

    // 解除：unbanned 通知、点进「我的」页提示消失；仍然不发短信。
    await commands.unbanWorker({
      workerId: worker.id,
      operatorId: "operator-2",
      reason: "Appeal accepted",
    });
    expect(sms.sent.filter((s) => s.phone === WORKER_PHONE)).toHaveLength(0);

    await page.goto("/worker/notifications");
    const unbannedNotice = page.getByRole("button", { name: UNBANNED_NOTICE });
    await expect(unbannedNotice).toHaveCount(1);
    await unbannedNotice.click();
    await expect(page).toHaveURL(/\/worker\/me$/);
    // 先断言页面已加载（「我的」页有两个 My settings，按 #2009 用例用
    // 「My credentials」链接判断），再断言提示区块没了。
    const credentials = page.getByRole("link", { name: "My credentials" });
    await expect(credentials).toHaveCount(1);
    await expect(page.locator("#ban")).toHaveCount(0);
    expect(sms.sent.filter((s) => s.phone === WORKER_PHONE)).toHaveLength(0);
  },
);

// #3533（验收标准 1、3）：Ban 理由按 Worker 界面语言机翻。e2e 的翻译
// 上游是一律回 503 的桩，en 译文直接往 content_translations 预置
// （sourceHashOf 定位，用完删掉，不影响别的用例）；zh-CN 与理由同语言，
// 翻译层直接短路、连缓存都不查。iPhone 15（393×852）中英文各截整页图，
// en 的能看到译文与「Machine translated」标记。
test(
  "Ban 理由按 Worker 语言机翻：en 显示译文与机翻标记、可查看原文，zh-CN 显示原文（#3533）",
  async ({ browser, page }) => {
    const desktopViewport = page.viewportSize();
    if (!desktopViewport) {
      throw new Error("worker-ban 截图需要固定视口：viewportSize() 为空");
    }
    const reason = "多次接单后无故缺席，平台暂停接单。";
    const translated =
      "Repeated no-shows after accepting jobs. The platform has paused this worker.";
    const sourceHash = sourceHashOf({ text: reason, lang: "zh-CN" });
    await pool.query(
      `insert into content_translations (source_hash, target_lang, translated, created_at)
       values ($1, 'en', $2, now())
       on conflict (source_hash, target_lang) do update set translated = excluded.translated`,
      [sourceHash, translated],
    );
    try {
      const worker = await repo.createUser({
        phone: TRANSLATED_BAN_WORKER_PHONE,
        role: "worker",
      });
      const { commands } = marketplaceWithInbox();
      await commands.banWorker({
        workerId: worker.id,
        operatorId: "operator-2",
        reason,
        expiresAt: null,
      });

      // en 界面（默认语言）：Ban 区块显示预置的英文译文与「Machine
      // translated」标记；中文原文收在「Show original」展开区里（展开
      // 区收起时不可见）。
      await page.setViewportSize(IPHONE_15);
      await login(page, TRANSLATED_BAN_WORKER_PHONE, "/worker/me");
      const banAlert = page.locator("#ban").getByRole("alert");
      await expect(banAlert.getByText(translated, { exact: true })).toBeVisible();
      await expect(
        banAlert.getByText("Machine translated", { exact: true }),
      ).toBeVisible();
      await expect(banAlert.getByText(reason)).toBeHidden();
      await iphoneShot(browser, page, "test-results/worker-ban/me-ban-translated-en-iphone15.png", false);

      // 点「Show original」：展开区里看到中文原文。
      await banAlert.getByText("Show original").click();
      await expect(banAlert.getByText(reason, { exact: true })).toBeVisible();
      await iphoneShot(browser, page, "test-results/worker-ban/me-ban-original-en-iphone15.png", true);

      // 接单列表（#3534）：顶部 Ban 区块与「我的」页共用
      // WorkerBanNotice，同样显示译文与「Machine translated」标记，
      // 中文原文收在「Show original」展开区里。
      await page.goto("/worker/jobs");
      const jobsAlert = page.locator("#ban").getByRole("alert");
      await expect(jobsAlert).toHaveCount(1);
      await expect(
        jobsAlert.getByText(translated, { exact: true }),
      ).toBeVisible();
      await expect(
        jobsAlert.getByText("Machine translated", { exact: true }),
      ).toBeVisible();
      await expect(jobsAlert.getByText(reason)).toBeHidden();
      await jobsAlert.getByText("Show original").click();
      await expect(jobsAlert.getByText(reason, { exact: true })).toBeVisible();
      // #3581：接单列表展开原文后的截图（英文界面），与「我的」页同款。
      await iphoneShot(browser, page, "test-results/worker-ban/jobs-ban-original-en-iphone15.png", true, "/worker/jobs");

      // 切 zh-CN：理由同语言，显示原文、没有「机器翻译」标记（标记在
      // 上面的 en 截图里出现过，这里的否定断言不是空过）。
      await switchLang(page, "zh-CN", "/worker/me");
      const zhAlert = page.locator("#ban").getByRole("alert");
      await expect(zhAlert.getByText(reason, { exact: true })).toBeVisible();
      await expect(zhAlert.getByText(translated)).toHaveCount(0);
      await expect(zhAlert.getByText("机器翻译", { exact: true })).toHaveCount(0);
      await iphoneShot(browser, page, "test-results/worker-ban/me-ban-zh-iphone15.png", false);

      // zh-CN 的接单列表：与「我的」页同口径，显示原文、没有机翻标记。
      await page.goto("/worker/jobs");
      const zhJobsAlert = page.locator("#ban").getByRole("alert");
      await expect(zhJobsAlert).toHaveCount(1);
      await expect(
        zhJobsAlert.getByText(reason, { exact: true }),
      ).toBeVisible();
      await expect(zhJobsAlert.getByText(translated)).toHaveCount(0);
      await expect(
        zhJobsAlert.getByText("机器翻译", { exact: true }),
      ).toHaveCount(0);
    } finally {
      await pool.query(
        `delete from content_translations where source_hash = $1 and target_lang = 'en'`,
        [sourceHash],
      );
      await page.setViewportSize(desktopViewport);
    }
  },
);

// #3581（验收标准 2、3）：中文界面里展开的英文原文与「你仍可以登录…」
// 视觉上分开。现场建一个新 Worker（同号 60 秒限频，不复用上面两个号），
// Ban 理由是英文，往 content_translations 预置 zh-CN 译文（e2e 的翻译
// 上游是一律回 503 的桩，同 #3533 用例的预置写法），用完删掉；iPhone 15
// 截接单列表与「我的」页展开原文后的图，并断言原文与说明句都可见。
test(
  "中文界面：Ban 展开的英文原文与说明句视觉上分开，中英文截图（#3581）",
  async ({ browser, page }) => {
    const desktopViewport = page.viewportSize();
    if (!desktopViewport) {
      throw new Error("worker-ban 截图需要固定视口：viewportSize() 为空");
    }
    const reason = "Repeated no-shows after accepting jobs.";
    const translated = "多次接单后无故缺席，平台暂停该工人接单。";
    const sourceHash = sourceHashOf({ text: reason, lang: "en" });
    await pool.query(
      `insert into content_translations (source_hash, target_lang, translated, created_at)
       values ($1, 'zh-CN', $2, now())
       on conflict (source_hash, target_lang) do update set translated = excluded.translated`,
      [sourceHash, translated],
    );
    try {
      const worker = await repo.createUser({
        phone: ZH_TRANSLATED_BAN_WORKER_PHONE,
        role: "worker",
      });
      const { commands } = marketplaceWithInbox();
      await commands.banWorker({
        workerId: worker.id,
        operatorId: "operator-2",
        reason,
        expiresAt: null,
      });

      // 中文界面：理由按预置译文显示、带「机器翻译」标记，英文原文收在
      // 「查看原文」展开区里（收起时不可见，下面的展开断言才不是空过）。
      await login(page, ZH_TRANSLATED_BAN_WORKER_PHONE, "/");
      await switchLang(page, "zh-CN", "/worker/me");
      const meAlert = page.locator("#ban").getByRole("alert");
      await expect(
        meAlert.getByText(translated, { exact: true }),
      ).toBeVisible();
      await expect(meAlert.getByText("机器翻译", { exact: true })).toBeVisible();
      await expect(meAlert.getByText(reason)).toBeHidden();

      // 展开：英文原文与「你仍可以登录…」各是一段、都可见（样式由
      // render 测试锁）。「我的」页截图。
      await meAlert.getByText("查看原文").click();
      await expect(meAlert.getByText(reason, { exact: true })).toBeVisible();
      await expect(
        meAlert.getByText("你仍可以登录、做完手上的工单、查看收入。", {
          exact: true,
        }),
      ).toBeVisible();
      await iphoneShot(browser, page, "test-results/worker-ban/me-ban-original-zh-iphone15.png", true);

      // 接单列表（共用 WorkerBanNotice）：展开后同样原文、说明句可见，
      // 截 iPhone 15 图。
      await page.goto("/worker/jobs");
      const jobsAlert = page.locator("#ban").getByRole("alert");
      await expect(jobsAlert).toHaveCount(1);
      await jobsAlert.getByText("查看原文").click();
      await expect(jobsAlert.getByText(reason, { exact: true })).toBeVisible();
      await expect(
        jobsAlert.getByText("你仍可以登录、做完手上的工单、查看收入。", {
          exact: true,
        }),
      ).toBeVisible();
      await iphoneShot(browser, page, "test-results/worker-ban/jobs-ban-original-zh-iphone15.png", true, "/worker/jobs");
    } finally {
      await pool.query(
        `delete from content_translations where source_hash = $1 and target_lang = 'zh-CN'`,
        [sourceHash],
      );
      await page.setViewportSize(desktopViewport);
    }
  },
);
