// 退款 pending → 确认场景 e2e（#2977，#2947 拆 3/3 的走通）：照 #2947 的
// Scenario——Requester 从「我的工单」打开已付款、未被 Grab 的 Job，在详情
// 页取消；桩（控制路由 POST /__stub/stripe-refund-pending-intents）对本单
// 的 PaymentIntent 登记了「退款回 pending」，推进退款派发后 gateway_refunds
// 落 2 行 pending、详情页退款区显示「退款处理中」、通知列表没有本单的
// 退款通知；对本单每笔退款发签名的 refund.updated（succeeded）后，详情页
// 显示「已退款」、通知列表恰好一条完整「退款已原路退回」文案，同一事件
// 原样重放仍是 1 条（乱序守卫幂等）。zh-CN 与 en 各断言一遍通知全文与
// 详情退款区标题；iPhone 15（393×852）与 Pixel 8（412×915）两机型下截图
// pending 时的详情退款区与确认后的通知列表（写法同 refund-notification
// 的 DEVICES + takeShot）。
//
// 与 main-flow 的 #2976 用例的区别：那条用签名的 pending 事件把 succeeded
// 盖成 pending、只有 en、无截图；本场景靠桩真实回 pending（登记按
// PaymentIntent，不影响别的 spec 遗留退款——advanceRefunds 扫整个 e2e
// 库，全局开关会误伤）、从「我的工单」界面取消、补 zh-CN 与两机型截图。
//
// 通知计数按完整文案断言（#2851 的写法）：标题整套 e2e 唯一，requester-1
// 的收件箱被共享，才能只命中本单。推进用 advanceRefundsWithInbox(jobId)：
// pending 时派发不发通知，确认补发只落本单。
import {
  expect,
  test,
  type Locator,
  type Page,
  type TestInfo,
} from "@playwright/test";

import type { Job } from "../app/core/ports";
import { advanceRefundsWithInbox, repo } from "./support/db";
import { registerStubPendingRefundIntent } from "./support/external-api-stub";
import { publishE2eJob } from "./support/flow";
import { pngSize } from "./support/job-map";
import { switchLang } from "./support/lang";
import { login } from "./support/login";
import { postStripeWebhookEvent } from "./support/stripe-webhook";

const REQUESTER_PHONE = "+64210000001";
// 标题整套 e2e 唯一：通知文案里带标题，按完整文案计数才只命中本单。
const JOB_TITLE = "E2E refund pending-confirm job";

// 完整通知文案（notifications.event.jobRefunded，标题由通知页填进模板）。
// en 文案含双引号，模板字符串拼。
const noticeText = {
  en: `Refund for job "${JOB_TITLE}" has been issued to your original payment method and usually arrives within a few minutes to a few business days.`,
  "zh-CN": `工单「${JOB_TITLE}」的退款已原路退回，通常几分钟到几个工作日到账。`,
} as const;

// 详情页退款区标题（requester.jobDetail.refundProcessing.title /
// requester.jobDetail.refund.title）。
const processingTitle = {
  en: "Refund processing",
  "zh-CN": "退款处理中",
} as const;
const refundedTitle = { en: "Refunded", "zh-CN": "已退款" } as const;

/** #2977 验收的两台手机（写法同 refund-notification）。 */
type Viewport = { width: number; height: number };
const DEVICES = [
  { key: "iphone15", viewport: { width: 393, height: 852 }, dpr: 3 },
  { key: "pixel8", viewport: { width: 412, height: 915 }, dpr: 2.625 },
] as const;

/** 手机视口截图（写法同 refund-notification 的 takeShot）：按机型命名存进
 * test-results 并挂成附件，断言尺寸就是机型视口。focus 是要突出的元素；
 * alsoVisible 是页头标题，先滚到顶再确认 focus 也在视口里。 */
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
  // 浏览器滚动最近的可滚动祖先（写法同 refund-notification）。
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

/**
 * 以 Requester 登录后从导航进详情（不用 page.goto，写法同
 * refund-notification 的同名辅助）：登录落在角色首页，点「My jobs」到
 * 列表页，再点列表里这张单的标题链接。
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

test("退款 pending→确认场景：派发回 pending 时详情「退款处理中」且无通知，两笔 refund.updated 确认后「已退款」并恰好一条通知，重放不重复，zh-CN 与 en 断言，两机型截图（#2977、#2947）", async ({
  browser,
  page,
}, testInfo) => {
  const job = await publishE2eJob("requester-1", JOB_TITLE);
  const detailPath = `/requester/jobs/${job.id}`;
  const listUrl = "/requester/notifications";

  // 首次付款的 PaymentIntent id（publishE2eJob 即付款）；必须在取消、
  // 推进之前登记，派发一发生桩就回 succeeded 了。
  const payment = await repo.getJobPayment(job.id);
  if (payment === undefined || payment.paymentIntentId === undefined) {
    throw new Error(
      "publishE2eJob 之后 job_payments 里没有这张单的 PaymentIntent",
    );
  }
  const intentId = payment.paymentIntentId;
  await registerStubPendingRefundIntent(intentId);

  // 取消（入口照 Scenario 走界面）：详情页按钮 → 确认框 → 确认。等提交
  // 回合完成（退款分录已记账、派发没推进，退款卡先出现「Refund
  // processing」）再往下。
  await openJobDetailFromMyJobs(page, job);
  const cancelButton = page.getByRole("button", { name: "Cancel job" });
  await expect(cancelButton).toHaveCount(1);
  await cancelButton.click();
  const dialog = page.getByRole("dialog");
  await expect(
    dialog.getByRole("heading", { name: "Cancel this job" }),
  ).toBeVisible();
  await dialog.getByRole("button", { name: "Cancel job" }).click();
  await expect(
    page.getByRole("heading", {
      name: processingTitle.en,
      exact: true,
    }),
  ).toHaveCount(1);

  // 推进一轮退款派发（通知照生产接线）：桩对本单的 PaymentIntent 回
  // pending，gateway_refunds 每笔退款分录落 1 行（工单价格 NZ$120.00 +
  // Service Fee NZ$6.00；费率 5d #2967 起还有 Refund Payment Fee），
  // 网关状态都是 pending——证明派发真的发生了。期望笔数按账本里本单
  // 退给 Requester 的分录取，不写死，费率规则变了也只验派发与之一致。
  await advanceRefundsWithInbox(job.id);
  const refundAmounts = (await repo.listLedgerEntries())
    .filter(
      (entry) =>
        entry.jobId === job.id && entry.to === "REQUESTER:requester-1",
    )
    .map((entry) => entry.amount)
    .sort((a, b) => a - b);
  expect(refundAmounts).toEqual(expect.arrayContaining([600, 12_000]));
  const dispatched = (await repo.listGatewayRefundOutcomes([job.id])).refunds;
  if (dispatched.length < 2) {
    throw new Error("推进后这张单没有两笔以上网关退款记录");
  }
  expect(
    dispatched.map((record) => record.amount).sort((a, b) => a - b),
  ).toEqual(refundAmounts);
  for (const record of dispatched) {
    expect(record.gatewayStatus).toBe("pending");
  }

  // en：详情页退款区「Refund processing」带两笔金额，没有「Refunded」。
  await page.goto(detailPath);
  const enProcessing = page.getByRole("heading", {
    name: processingTitle.en,
    exact: true,
  });
  await expect(enProcessing).toHaveCount(1);
  await expect(enProcessing).toBeVisible();
  await expect(enProcessing.locator("..")).toContainText("NZ$120.00");
  await expect(enProcessing.locator("..")).toContainText("NZ$6.00");
  await expect(
    page.getByRole("heading", { name: refundedTitle.en, exact: true }),
  ).toHaveCount(0);

  // en：通知列表已加载（页头 h1），本单的完整文案一条都没有。
  await page.goto(listUrl);
  await expect(
    page.getByRole("heading", { name: "Notifications" }),
  ).toBeVisible();
  await expect(page.getByText(noticeText.en, { exact: true })).toHaveCount(0);

  // 签名的 refund.updated（succeeded）：事件 created 取派发后当前秒 + 60
  //（乱序守卫按 created 比先后，桩回的 pending 行记的是派发时刻的秒）。
  // metadata 必须带分录 id，否则记成 platform 外的 external、不补通知。
  const startedAt = Math.floor(Date.now() / 1000);
  const succeededEvent = (record: (typeof dispatched)[number]) => ({
    id: `evt_e2e_2977_${record.reference}_succeeded`,
    type: "refund.updated",
    created: startedAt + 60,
    object: {
      id: record.reference,
      object: "refund",
      payment_intent: intentId,
      amount: record.amount,
      status: "succeeded",
      metadata: { ledgerEntryId: record.ledgerEntryId },
    },
  });
  const postEvent = async (event: ReturnType<typeof succeededEvent>) => {
    expect(
      await postStripeWebhookEvent(page.request, event),
    ).toBe(200);
  };

  // zh-CN：切语言后在详情页再断一遍「退款处理中」，并截两机型 pending
  // 时的退款区（pending 状态必须在发确认事件之前截）。
  await switchLang(page, "zh-CN", detailPath);
  const zhProcessing = page.getByRole("heading", {
    name: processingTitle["zh-CN"],
    exact: true,
  });
  await expect(zhProcessing).toHaveCount(1);
  await expect(zhProcessing).toBeVisible();
  await expect(zhProcessing.locator("..")).toContainText("NZ$120.00");
  await expect(zhProcessing.locator("..")).toContainText("NZ$6.00");
  await expect(
    page.getByRole("heading", { name: refundedTitle["zh-CN"], exact: true }),
  ).toHaveCount(0);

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
      await shotPage.goto(detailPath);
      const processing = shotPage.getByRole("heading", {
        name: processingTitle["zh-CN"],
        exact: true,
      });
      await expect(processing).toHaveCount(1);
      // 退款区整卡居中入镜（标题 + 两笔金额），不硬拉页头：iPhone 上
      // 同框页头会把金额挤到底栏下面，也免得地址入镜。
      const processingCard = processing.locator("..");
      await processingCard.evaluate((el) =>
        el.scrollIntoView({ block: "center", inline: "nearest" }),
      );
      // 门牌地址不入镜（写法同 distance-and-ban-display：visibility: hidden，
      // 不用 mask）；context 截完即关，不用复原。
      const street = job.addressStreet ?? "";
      expect(street).not.toBe("");
      const addressLine = shotPage.locator("p", { hasText: street });
      await expect(addressLine).toHaveCount(1);
      await addressLine.evaluate((el) => {
        (el as HTMLElement).style.visibility = "hidden";
      });
      await expect(shotPage.getByText(street)).toBeHidden();
      await takeShot(
        testInfo,
        `refund-pending-confirm-2977-processing-${device.key}.png`,
        shotPage,
        device.viewport,
        device.dpr,
        processingCard,
        [processing],
      );
    } finally {
      await context.close();
    }
  }

  // 确认除最后一笔外的各笔：状态落库（已确认的 succeeded、最后一笔仍
  // pending），同 Job 还有未到账的退款，通知照旧 0 条——「不发通知」不是
  // webhook 没处理。
  const lastRefund = dispatched[dispatched.length - 1];
  for (const record of dispatched.slice(0, -1)) {
    await postEvent(succeededEvent(record));
  }
  const afterFirst = (await repo.listGatewayRefundOutcomes([job.id])).refunds;
  expect(
    afterFirst.filter((record) => record.gatewayStatus === "succeeded"),
  ).toHaveLength(dispatched.length - 1);
  expect(
    afterFirst.filter((record) => record.gatewayStatus === "pending"),
  ).toHaveLength(1);
  await page.goto(listUrl);
  await expect(
    page.getByRole("heading", { name: "通知", exact: true }),
  ).toBeVisible();
  await expect(page.getByText(noticeText["zh-CN"], { exact: true })).toHaveCount(0);

  // 确认最后一笔：同 Job 所有退款都 succeeded，详情页「已退款」带两笔金额、
  // 「退款处理中」消失，通知恰好一条，点开直达本单详情。
  await postEvent(succeededEvent(lastRefund));
  const afterSecond = (await repo.listGatewayRefundOutcomes([job.id])).refunds;
  for (const record of afterSecond) {
    expect(record.gatewayStatus).toBe("succeeded");
  }
  await page.goto(detailPath);
  const zhRefunded = page.getByRole("heading", {
    name: refundedTitle["zh-CN"],
    exact: true,
  });
  await expect(zhRefunded).toHaveCount(1);
  await expect(zhRefunded).toBeVisible();
  await expect(zhRefunded.locator("..")).toContainText("NZ$120.00");
  await expect(zhRefunded.locator("..")).toContainText("NZ$6.00");
  await expect(
    page.getByRole("heading", {
      name: processingTitle["zh-CN"],
      exact: true,
    }),
  ).toHaveCount(0);
  await page.goto(listUrl);
  const zhNotice = noticeButton(page, "zh-CN");
  await expect(zhNotice).toHaveCount(1);
  await expect(page.getByText(noticeText["zh-CN"], { exact: true })).toHaveCount(1);
  await zhNotice.click();
  await expect(page).toHaveURL(`${detailPath}`);
  await expect(page.getByRole("heading", { name: job.title })).toBeVisible();

  // 同一事件原样重放：乱序守卫（updated_at <= at 不覆盖）幂等，通知仍恰
  // 好一条。
  await postEvent(succeededEvent(lastRefund));
  await page.goto(listUrl);
  await expect(noticeButton(page, "zh-CN")).toHaveCount(1);
  await expect(page.getByText(noticeText["zh-CN"], { exact: true })).toHaveCount(1);

  // 两机型截图确认后的通知列表：本单那条在视口里，页头标题也要入镜。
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
        `refund-pending-confirm-2977-notice-${device.key}.png`,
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

  // en：通知恰好一条完整英文文案，点开直达详情，「Refunded」标题与金额
  // 都在（zh-CN 与 en 各断言一遍通知全文与详情退款区标题）。
  await switchLang(page, "en", listUrl);
  await expect(
    page.getByRole("heading", { name: "Notifications" }),
  ).toBeVisible();
  const enNotice = noticeButton(page, "en");
  await expect(enNotice).toHaveCount(1);
  await expect(page.getByText(noticeText.en, { exact: true })).toHaveCount(1);
  await enNotice.click();
  await expect(page).toHaveURL(`${detailPath}`);
  const enRefunded = page.getByRole("heading", {
    name: refundedTitle.en,
    exact: true,
  });
  await expect(enRefunded).toHaveCount(1);
  await expect(enRefunded).toBeVisible();
  await expect(enRefunded.locator("..")).toContainText("NZ$120.00");
  await expect(enRefunded.locator("..")).toContainText("NZ$6.00");

  // 结束前语言停在 en（switchLang 已写 users.lang，不用再切）。
});
