// 网关外退款后取消：三处金额一致（#3719，#3656 拆 4，场景验收）。照
// #3656 的 Scenario 走：订单 120.00 / 6.00 / 3.70 付款后有人先在 Stripe
// 后台直接退了 50.00（网关外，external 事件），发单方取消订单，平台派发
// 退剩下的 79.70。发单方详情 Refunded 卡合计 129.70、拆「平台已退
// 79.70 / 已在 Stripe 直接退回 50.00」，通知列表恰好一条退款通知；
// finance Operator 的运营流水 Totals 显示 Refunded to requester 79.70、
// Refunded outside platform 50.00、没有 Refund shortfall 行。两处各存
// 一张整页截图（发单方详情 iPhone 15、运营流水 1440×900）。
//
// 造数走 flow.ts 夹具：网关外退款事件种子数据里没有，要自己造（PI 必
// 须用本单真实的——运营 loader 读全表事件，写死的 PI 会串到别的单）；
// 派发用 advanceRefundsWithInbox(job.id) 而不是扫全库的 advanceRefunds
// （会把别的用例留下的分录一起派掉、多写通知），通知照生产接线只落本
// 单的。Stripe 桩对退款一律回 succeeded，派发按可退余额（12970 −
// 5000）封顶到 79.70。只补测试不改业务代码：三处不一致就是前面子票
// （#3716 / #3717 / #3718）的缺陷。单独成文件，不挂 main-flow 的
// serial 链。
import { expect, test, type Locator } from "@playwright/test";

import { advanceRefundsWithInbox, repo } from "./support/db";
import { cancelE2eJob, publishE2eJob } from "./support/flow";
import { pngSize } from "./support/job-map";
import { switchLang } from "./support/lang";
import { login } from "./support/login";
import { fullPageScreenshot } from "./support/screenshot";

// 本文件专用的 Requester：用 requester-1 会让排在后面的 main-flow
//「我的工单」空状态断言失败（同 guarantee-offline-transfer-notification）。
const REQUESTER = {
  id: "requester-3719",
  phone: "+64210003719",
  role: "requester",
} as const;
// 种子里的 finance Operator（app/db/seed.ts：operator-1 财务）。
const FINANCE_PHONE = "+64210000004";
// 标题整套 e2e 唯一：通知文案里带标题，按完整文案计数才只命中本单。
const JOB_TITLE = "E2E external refund cancel consistency job";
const IPHONE_15 = { width: 393, height: 852 } as const;
const LEDGER_DESKTOP = { width: 1440, height: 900 } as const;

// 完整通知文案（en，key notifications.event.jobRefunded，标题由通知页
// 填进模板）。en 文案含双引号，模板字符串拼。
const noticeText = `Refund for job "${JOB_TITLE}" has been issued to your original payment method and usually arrives within a few minutes to a few business days.`;

/** Refunded 卡里文案恰好为 label 的那一行（先断言存在且唯一，#1101；
 *  写法同 main-flow 的 #3718 用例）。 */
async function rowOf(card: Locator, label: string): Promise<Locator> {
  const labelEl = card.getByText(label, { exact: true });
  await expect(labelEl).toHaveCount(1);
  return labelEl.locator("..");
}

/** Totals 卡里按行文本取那一行的 NZ$ 金额（写法照 operator-job-ledger
 *  的 totalsRowCents）。 */
async function totalsRowCents(
  card: Locator,
  label: string,
): Promise<number> {
  const row = card.getByText(label, { exact: true }).locator("..");
  await expect(row).toHaveCount(1);
  const text = await row.innerText();
  const match = text.match(/NZ\$(\d+\.\d{2})/);
  if (match === null) {
    throw new Error(`合计卡「${label}」行里取不到金额：${text}`);
  }
  return Math.round(Number(match[1]) * 100);
}

test("网关外退 50.00 再取消 129.70：发单方详情拆两行、通知恰好一条，运营流水 Totals 网关外已退 50.00 且没有 shortfall 行，两张整页截图（#3719）", async ({
  browser,
}, testInfo) => {
  await repo.createUser(REQUESTER);
  const job = await publishE2eJob(REQUESTER.id, JOB_TITLE);
  const payment = await repo.getJobPayment(job.id);
  if (payment?.paymentIntentId === undefined) {
    throw new Error(`发布付款后查不到本单 PaymentIntent：${job.id}`);
  }
  // 取消前网关外已 succeeded 退 50.00（Stripe 后台手工退）
  await repo.recordGatewayRefundEvent({
    refundId: `re_e2e_3719_external_${job.id}`,
    paymentIntentId: payment.paymentIntentId,
    amount: 5_000,
    origin: "external",
    status: "succeeded",
    at: new Date(),
  });
  await cancelE2eJob(REQUESTER.id, job.id);
  await advanceRefundsWithInbox(job.id);

  const detailPath = `/requester/jobs/${job.id}`;

  // 发单方（iPhone 15 视口 393×852）：详情 Refunded 卡拆两行 + 通知
  // 恰好一条。每台机型新开带 deviceScaleFactor 的 context（写法照
  // refund-notification）。
  const iphone = await browser.newContext({
    viewport: IPHONE_15,
    deviceScaleFactor: 3,
  });
  try {
    const page = await iphone.newPage();
    await login(page, REQUESTER.phone, detailPath);
    // 结束前不切别的语言，不会把语言偏好漏给后面的用例。
    await switchLang(page, "en", detailPath);
    const refundedHeading = page.getByRole("heading", {
      name: "Refunded",
      exact: true,
    });
    await expect(refundedHeading).toHaveCount(1);
    const card = refundedHeading.locator("..");
    await expect(await rowOf(card, "Refund total")).toHaveText(
      "Refund totalNZ$129.70",
    );
    await expect(await rowOf(card, "Refunded by platform")).toHaveText(
      "Refunded by platformNZ$79.70",
    );
    await expect(await rowOf(card, "Refunded directly in Stripe")).toHaveText(
      "Refunded directly in StripeNZ$50.00",
    );
    const detailShot = testInfo.outputPath(
      "external-refund-cancel-3719-requester-detail-iphone15.png",
    );
    await fullPageScreenshot(page, detailShot);
    // 出图宽 = 视口 × DPR（fullPageScreenshot 只拉高视口，宽不变）。
    expect((await pngSize(detailShot)).width).toBe(IPHONE_15.width * 3);
    await testInfo.attach("external-refund-cancel-3719-requester-detail", {
      path: detailShot,
      contentType: "image/png",
    });

    // 通知列表：本单的完整退款通知恰好一条（收件箱被整套 e2e 共享，
    // 标题唯一才能只命中本单）。
    const listUrl = "/requester/notifications";
    await page.goto(listUrl);
    await expect(
      page.getByRole("heading", { name: "Notifications" }),
    ).toBeVisible();
    await expect(page.getByText(noticeText, { exact: true })).toHaveCount(1);
  } finally {
    await iphone.close();
  }

  // finance Operator（1440×900）：照 Scenario 从 Job 详情点「Funds
  // ledger」进运营流水，Totals 拆两行、没有 Refund shortfall 行。
  const desktop = await browser.newContext({ viewport: LEDGER_DESKTOP });
  try {
    const page = await desktop.newPage();
    const ledgerPath = `/operator/jobs/${job.id}/ledger`;
    await login(page, FINANCE_PHONE, `/operator/jobs/${job.id}`);
    // 入口在详情页页头，与「Register external refunds」同位置（写法照
    // operator-job-ledger）。
    const ledgerLink = page.getByRole("link", { name: "Funds ledger" });
    await expect(ledgerLink).toHaveCount(1);
    await Promise.all([
      page.waitForURL(new RegExp(`${ledgerPath}$`)),
      ledgerLink.click(),
    ]);
    await switchLang(page, "en", ledgerPath);
    await expect(
      page.getByRole("heading", { name: "Funds ledger", exact: true }),
    ).toBeVisible();
    // 先断言 Totals 卡存在且唯一，再逐行断言（#1101）。
    const totalsCard = page
      .locator("main div.rounded-card")
      .filter({
        has: page.getByRole("heading", { name: "Totals", exact: true }),
      });
    await expect(totalsCard).toHaveCount(1);
    await expect(
      await totalsRowCents(totalsCard, "Refunded to requester"),
    ).toBe(7_970);
    await expect(
      await totalsRowCents(totalsCard, "Refunded outside platform"),
    ).toBe(5_000);
    // Refund shortfall 为 0 时不渲染；上面两行正例已各自 toHaveCount(1)
    // 立住，这里断言的就是「没有这一行」。
    await expect(
      totalsCard.getByText("Refund shortfall", { exact: true }),
    ).toHaveCount(0);
    const ledgerShot = testInfo.outputPath(
      "external-refund-cancel-3719-operator-ledger-1440.png",
    );
    await fullPageScreenshot(page, ledgerShot);
    expect((await pngSize(ledgerShot)).width).toBe(LEDGER_DESKTOP.width);
    await testInfo.attach("external-refund-cancel-3719-operator-ledger", {
      path: ledgerShot,
      contentType: "image/png",
    });
  } finally {
    await desktop.close();
  }
});
