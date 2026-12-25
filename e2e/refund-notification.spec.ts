// 退款通知场景 e2e（#2887，#2826 拆 3/3，场景验收）：照 #2826 的
// Scenario 从入口走到结果——Requester 发布即付款的 Job 在 Grab 前于详情
// 页取消，退款派发跑一轮（advanceRefundsWithInbox：规则照生产接线
// notifier，站内通知写进同一个库）后，/requester/notifications 恰好一条
// 该 Job 的完整「退款已原路退回」通知，点开直达 Job 详情、退款卡显示
// 已退款；切 en 后通知与详情都是英文。最后 iPhone 15（393×852）与
// Pixel 8（412×915）两机型下截图通知列表（写法同 no-show-appeal 的
// DEVICES + takeShot，refund-flow 的 screenshotDesktopAndPhone 只截 390
// 宽，用不上）。
//
// 通知计数按完整文案断言（#2851 的写法）：requester-1 的收件箱被整套
// e2e 共享、条数很多，标题必须唯一才能只命中本单这一条。推进用
// advanceRefundsWithInbox(jobId) 而不是 advanceRefunds：后者给规则不接
// notifier（多份 spec 按 requester-1 通知总数计数），前者把本轮扫到的
// 别的 Job 的 jobRefunded 过滤掉，只落本单的通知。
import {
  expect,
  test,
  type Locator,
  type Page,
  type TestInfo,
} from "@playwright/test";

import type { Job } from "../app/core/ports";
import { advanceRefundsWithInbox } from "./support/db";
import { publishE2eJob } from "./support/flow";
import { pngSize } from "./support/job-map";
import { login } from "./support/login";
import { switchLang } from "./support/lang";

const REQUESTER_PHONE = "+64210000001";
// 标题整套 e2e 唯一：通知文案里带标题，按完整文案计数才只命中本单。
const JOB_TITLE = "E2E refund refunded-notice job";

// 完整通知文案（#2886 落地的 key notifications.event.jobRefunded，标题
// 由通知页填进模板）。en 文案含双引号，模板字符串拼。
const noticeText = {
  en: `Refund for job "${JOB_TITLE}" has been issued to your original payment method and usually arrives within a few minutes to a few business days.`,
  "zh-CN": `工单「${JOB_TITLE}」的退款已原路退回，通常几分钟到几个工作日到账。`,
} as const;

/** #2887 验收的两台手机（写法同 no-show-appeal）。 */
type Viewport = { width: number; height: number };
const DEVICES = [
  { key: "iphone15", viewport: { width: 393, height: 852 }, dpr: 3 },
  { key: "pixel8", viewport: { width: 412, height: 915 }, dpr: 2.625 },
] as const;

/** 手机视口截图（写法同 no-show-appeal 的 takeShot）：按机型命名存进
 *  test-results 并挂成附件，断言尺寸就是机型视口。focus 是本单那条通知
 *  的文案；alsoVisible 是页头标题，先滚到顶再确认 focus 也在视口里。 */
async function takeShot(
  testInfo: TestInfo,
  name: string,
  page: Page,
  viewport: Viewport,
  dpr: number,
  focus: Locator,
  alsoVisible: Locator[],
): Promise<void> {
  const file = testInfo.outputPath(name);
  // 页面滚动在内层容器里（window.scrollY 恒为 0），用 scrollIntoView 让
  // 浏览器滚动最近的可滚动祖先（写法同 no-show-appeal）。
  if (alsoVisible.length > 0) {
    await alsoVisible[0].evaluate((el) =>
      el.scrollIntoView({ block: "start", inline: "nearest" }),
    );
  }
  await focus.scrollIntoViewIfNeeded();
  for (const locator of [focus, ...alsoVisible]) {
    await expect(locator).toBeInViewport();
  }
  await page.screenshot({ path: file });
  const size = await pngSize(file);
  // 物理像素 = 视口 × DPR（同 worker-jobs-category-groups-scenario）。
  expect(size.width, name).toBe(Math.round(viewport.width * dpr));
  expect(size.height, name).toBe(Math.round(viewport.height * dpr));
  await testInfo.attach(name.replace(/\.png$/, ""), {
    path: file,
    contentType: "image/png",
  });
}

/**
 * 以 Requester 登录后从导航进详情（不用 page.goto，写法同
 * refund-flow 的同名辅助）：登录落在角色首页，点「My jobs」到列表页，
 * 再点列表里这张单的标题链接。
 */
async function openJobDetailFromMyJobs(page: Page, job: Job) {
  await login(page, REQUESTER_PHONE, "/");
  const nav = page.getByRole("navigation", {
    name: "Requester main navigation",
  });
  const myJobs = nav.getByRole("link", { name: "My jobs" });
  await myJobs.click();
  await expect(page).toHaveURL(/\/requester\/jobs$/);

  const detailPath = `/requester/jobs/${job.id}`;
  // 该行 = 标题链接指向这张 Job 的表格行（先断言恰好一行）。
  const row = page
    .getByRole("row")
    .filter({ has: page.locator(`a[href="${detailPath}"]`) });
  await expect(row).toHaveCount(1);
  const titleLink = row.getByRole("link", { name: job.title });
  await expect(titleLink).toHaveCount(1);
  await titleLink.click();
  await expect(page).toHaveURL(new RegExp(`${detailPath}$`));
  await expect(page.getByRole("heading", { name: job.title })).toBeVisible();
}

/** 通知列表里本单那条通知（整行按钮，按完整文案命中）。 */
function noticeButton(page: Page, lang: keyof typeof noticeText) {
  return page.getByRole("button", { name: noticeText[lang] });
}

test("退款通知场景：Requester 取消已付款 Job → 推进一轮退款派发 → 通知列表恰好一条完整「退款已原路退回」，点开直达详情显示已退款，en 文案为英文，两机型截图（#2887、#2826）", async ({
  browser,
  page,
}, testInfo) => {
  const job = await publishE2eJob("requester-1", JOB_TITLE);

  // 取消（入口照 Scenario 走界面）：详情页按钮 → 确认框 → 确认。等提交
  // 回合完成（退款卡只在 loader 重读到 cancelled 后出现）再往下。
  await openJobDetailFromMyJobs(page, job);
  const cancelButton = page.getByRole("button", { name: "Cancel job" });
  await expect(cancelButton).toHaveCount(1);
  await cancelButton.click();
  const dialog = page.getByRole("dialog");
  await expect(
    dialog.getByRole("heading", { name: "Cancel this job" }),
  ).toBeVisible();
  await dialog.getByRole("button", { name: "Cancel job" }).click();
  // 取消生效：退款分录已记账、网关还没退（调度没推进），退款卡显示
  // 「Refund processing」，不显示「Refunded」（写法同 refund-flow）。
  const processingHeading = page.getByRole("heading", {
    name: "Refund processing",
    exact: true,
  });
  await expect(processingHeading).toHaveCount(1);
  await expect(processingHeading).toBeVisible();

  // 推进前：通知列表已加载（页头 h1），本单的完整文案一条都没有。
  const listUrl = "/requester/notifications";
  await page.goto(listUrl);
  await expect(
    page.getByRole("heading", { name: "Notifications" }),
  ).toBeVisible();
  await expect(page.getByText(noticeText.en, { exact: true })).toHaveCount(0);

  // 推进一轮退款派发（通知照生产接线，只落本 Job 的）。
  await advanceRefundsWithInbox(job.id);

  // en：恰好一条，点开直达 Job 详情，退款卡标题「Refunded」。
  await page.goto(listUrl);
  const enNotice = noticeButton(page, "en");
  await expect(enNotice).toHaveCount(1);
  await expect(page.getByText(noticeText.en, { exact: true })).toHaveCount(1);
  await enNotice.click();
  await expect(page).toHaveURL(`/requester/jobs/${job.id}`);
  const refundedHeading = page.getByRole("heading", {
    name: "Refunded",
    exact: true,
  });
  await expect(refundedHeading).toHaveCount(1);
  await expect(refundedHeading).toBeVisible();

  // zh-CN：同样恰好一条，点开同样直达详情，退款卡标题「已退款」。
  await switchLang(page, "zh-CN", listUrl);
  await expect(
    page.getByRole("heading", { name: "通知", exact: true }),
  ).toBeVisible();
  const zhNotice = noticeButton(page, "zh-CN");
  await expect(zhNotice).toHaveCount(1);
  await expect(page.getByText(noticeText["zh-CN"], { exact: true })).toHaveCount(1);
  await zhNotice.click();
  await expect(page).toHaveURL(`/requester/jobs/${job.id}`);
  const zhRefundedHeading = page.getByRole("heading", {
    name: "已退款",
    exact: true,
  });
  await expect(zhRefundedHeading).toHaveCount(1);
  await expect(zhRefundedHeading).toBeVisible();

  // 两机型截图（写法同 no-show-appeal 的循环）：通知列表里本单那条在
  // 视口里，页头标题也要入镜。
  // 每台机型新开带 deviceScaleFactor 的 context，沿用当前登录态。
  const storageState = await page.context().storageState();
  for (const device of DEVICES) {
    const context = await browser.newContext({
      viewport: device.viewport,
      deviceScaleFactor: device.dpr,
      storageState,
    });
    try {
      const shotPage = await context.newPage();
      await shotPage.goto(listUrl);
      const zhText = shotPage.getByText(noticeText["zh-CN"], { exact: true });
      await expect(zhText).toHaveCount(1);
      await takeShot(
        testInfo,
        `refund-notification-2887-${device.key}.png`,
        shotPage,
        device.viewport,
        device.dpr,
        zhText,
        [shotPage.getByRole("heading", { name: "通知", exact: true })],
      );
    } finally {
      await context.close();
    }
  }

  // 结束前切回 en，不把语言偏好漏给后面的用例（写法同 main-flow）。
  await switchLang(page, "en", listUrl);
});
