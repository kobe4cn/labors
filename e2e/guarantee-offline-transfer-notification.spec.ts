// Guarantee 线下转账登记的通知场景 e2e（#3196，#3056 拆 2/6 之三，场景
// 验收）：财务登记「已线下转账」（运营登记入口由 #3057 接，本票按票面
// 用数据库造数直接调登记命令）之后，Requester 在 /requester/notifications
// 恰好一条该单的完整中文文案「工单「<标题>」的 Guarantee 赔付已通过线下
// 转账退回。」（先断言计数为 1，再断言文本），点开直达 Job 详情；切 en
// 后是英文文案。两机型截图（写法同 refund-notification 的 DEVICES +
// takeShot）。结束保持 en（默认语言，不漏给后面的用例）。
//
// 造数（共用一个 e2e 库）：
// - Guarantee 赔付分录照真实记账形状：GUARANTEE → REQUESTER:<本文件专用 Requester>、
//   memo 用 GUARANTEE_PAYOUT_MEMO_PREFIX + UUID（#3037 的新格式）；补一笔
//   RECOVERY:<worker> → GUARANTEE 同金额的配对分录（GUARANTEE 净额恒为 0，
//   #334 用例同款）——只记单边会让 GUARANTEE 净额不为 0，打乱对账；本
//   文件按文件名字母序排在 payout-walkthrough 之前。
// - failed 网关退款：recordGatewayRefund + recordGatewayRefundEvent
//  （origin "platform"、status "failed"），金额走 assertCents。
// - 登记走 marketplaceWithInbox()（notifier 照生产组装，站内通知写进
//   同一个库，通知页才读得到）的 recordGuaranteeOfflineTransfer。
import { randomUUID } from "node:crypto";

import {
  expect,
  test,
  type Locator,
  type Page,
  type TestInfo,
} from "@playwright/test";

import { GUARANTEE_PAYOUT_MEMO_PREFIX } from "../app/core/guarantee-refund";
import { assertCents } from "../app/core/money";
import { localDayKey } from "../app/i18n/datetime";
import { marketplaceWithInbox, repo } from "./support/db";
import { publishE2eJob } from "./support/flow";
import { pngSize } from "./support/job-map";
import { login } from "./support/login";
import { switchLang } from "./support/lang";

// 本文件专用的 Requester：用 requester-1 会让排在后面的 main-flow
//「我的工单」空状态断言失败。
const REQUESTER = {
  id: "requester-3196",
  phone: "+64210003197",
  role: "requester",
} as const;
// 标题整套 e2e 唯一：通知文案里带标题，按完整文案计数才只命中本单。
const JOB_TITLE = "E2E guarantee offline transfer notice job";
// Guarantee 赔付金额（原路退款失败的那笔，也是线下转账登记的金额）。
const AMOUNT_CENTS = 12_345;
// 配对分录记在本文件专用的 Worker 名下（没有银行账户、不进任何 Payout 批次）：
// 记到 worker-1 会让排在后面的 main-flow 里 worker-1 未结 Recovery 不再是 NZ$12.34。
const RECOVERY_WORKER = {
  id: "worker-3196-recovery",
  phone: "+64210003196",
  role: "worker",
} as const;

// 完整通知文案（#3195 落地的 key notifications.event.jobRefundedOffline，
// 标题由通知页填进模板）。
const noticeText = {
  en: `The Guarantee payout for job "${JOB_TITLE}" has been refunded to you by offline bank transfer.`,
  "zh-CN": `工单「${JOB_TITLE}」的 Guarantee 赔付已通过线下转账退回。`,
} as const;

/** #3196 验收的两台手机（写法同 refund-notification / no-show-appeal）。 */
type Viewport = { width: number; height: number };
const DEVICES = [
  { key: "iphone15", viewport: { width: 393, height: 852 }, dpr: 3 },
  { key: "pixel8", viewport: { width: 412, height: 915 }, dpr: 2.625 },
] as const;

/** 手机视口截图（写法同 refund-notification 的 takeShot）：按机型命名存
 * 进 test-results 并挂成附件，断言尺寸就是机型视口。focus 是本单那条通知
 * 的文案；alsoVisible 是页头标题，先滚到顶再确认 focus 也在视口里。 */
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
  // 物理像素 = 视口 × DPR（同 refund-notification）。
  expect(size.width, name).toBe(Math.round(viewport.width * dpr));
  expect(size.height, name).toBe(Math.round(viewport.height * dpr));
  await testInfo.attach(name.replace(/\.png$/, ""), {
    path: file,
    contentType: "image/png",
  });
}

/** 通知列表里本单那条通知（整行按钮，按完整文案命中）。 */
function noticeButton(page: Page, lang: keyof typeof noticeText) {
  return page.getByRole("button", { name: noticeText[lang] });
}

test("Guarantee 线下转账通知场景：登记成功 → Requester 通知列表恰好一条完整中文文案，点开直达详情，en 文案为英文，两机型截图（#3196）", async ({
  browser,
  page,
}, testInfo) => {
  await repo.createUser(REQUESTER);
  await repo.createUser(RECOVERY_WORKER);
  const job = await publishE2eJob(REQUESTER.id, JOB_TITLE);

  // 造数：Guarantee 赔付分录 + RECOVERY 配对分录（同金额，GUARANTEE 净额
  // 恒为 0，写法同 operator-names-walkthrough）。
  const guaranteeEntry = await repo.appendLedgerEntry({
    at: new Date(),
    from: "GUARANTEE",
    to: `REQUESTER:${REQUESTER.id}`,
    amount: assertCents(AMOUNT_CENTS),
    jobId: job.id,
    memo: `${GUARANTEE_PAYOUT_MEMO_PREFIX}${randomUUID()}`,
  });
  await repo.appendLedgerEntry({
    at: new Date(),
    from: `RECOVERY:${RECOVERY_WORKER.id}`,
    to: "GUARANTEE",
    amount: assertCents(AMOUNT_CENTS),
    memo: "Recovery for guarantee offline transfer notice job (e2e fixture)",
  });

  // failed 的网关退款（平台发起、还没退到账）：线下转账登记的放行前提。
  const reference = `re_e2e_got_${randomUUID()}`;
  const paymentIntentId =
    (await repo.getJobPayment(job.id))?.paymentIntentId ??
    `pi_e2e_got_${job.id}`;
  await repo.recordGatewayRefund({
    ledgerEntryId: guaranteeEntry.id,
    jobId: job.id,
    paymentIntentId,
    amount: assertCents(AMOUNT_CENTS),
    reference,
  });
  await repo.recordGatewayRefundEvent({
    refundId: reference,
    paymentIntentId,
    amount: assertCents(AMOUNT_CENTS),
    origin: "platform",
    status: "failed",
    at: new Date(),
  });

  // 登记命令（notifier 照生产组装，jobRefundedOffline 落同一个库）。
  const { commands } = marketplaceWithInbox();
  await commands.recordGuaranteeOfflineTransfer({
    jobId: job.id,
    ledgerEntryId: guaranteeEntry.id,
    transferDate: localDayKey(new Date()),
    bankReference: "BK-e2e-guarantee-3196",
    note: "",
    operatorId: "op-finance-e2e",
  });

  // zh-CN：通知列表里本单的完整文案恰好一条（先计数、再点开）。
  const listUrl = "/requester/notifications";
  await login(page, REQUESTER.phone, "/");
  await switchLang(page, "zh-CN", listUrl);
  await expect(
    page.getByRole("heading", { name: "通知", exact: true }),
  ).toBeVisible();
  const zhNotice = noticeButton(page, "zh-CN");
  await expect(zhNotice).toHaveCount(1);
  await expect(
    page.getByText(noticeText["zh-CN"], { exact: true }),
  ).toHaveCount(1);

  // 点开直达 Job 详情。
  await zhNotice.click();
  await expect(page).toHaveURL(`/requester/jobs/${job.id}`);
  await expect(page.getByRole("heading", { name: job.title })).toBeVisible();

  // 切 en 后显示英文文案：同样恰好一条。
  await switchLang(page, "en", listUrl);
  await expect(
    page.getByRole("heading", { name: "Notifications" }),
  ).toBeVisible();
  const enNotice = noticeButton(page, "en");
  await expect(enNotice).toHaveCount(1);
  await expect(page.getByText(noticeText.en, { exact: true })).toHaveCount(1);

  // 两机型截图（写法同 refund-notification 的循环）：切回 zh，通知列表里
  // 本单那条在视口里，页头标题也要入镜。
  // 每台机型新开带 deviceScaleFactor 的 context，沿用当前登录态。
  await switchLang(page, "zh-CN", listUrl);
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
        `guarantee-offline-transfer-notification-3196-${device.key}.png`,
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
