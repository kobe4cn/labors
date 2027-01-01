// 网关外退款后来才确认成功、吸收全部差额时补发 jobRefunded（#3848，
// #3717 的已知缺口，场景验收）。照 #3719 的造数：订单 120.00 / 6.00 /
// 3.70 付款后有人在 Stripe 后台手工退了两笔（30.00、20.00，不带
// ledgerEntryId → external），webhook 先推来的都是 pending；发单方取消，
// 平台派发按可退余额（12970 − 5000）封顶退 79.70，差额 50.00 写在分录
// 上。派发轮末网关外退款还是 pending，不算吸收，通知 0 条。之后 Stripe
// 推来第一笔 succeeded 30.00：只吸收一部分，仍 0 条；第二笔 succeeded
// 20.00 补齐：通知列表恰好一条完整「退款已原路退回」；同一事件原样重放
// 仍是 1 条。
//
// 网关外退款事件全部走签名的真实 webhook 路由（postStripeWebhookEvent），
// 补发通知由 Web 服务进程里的路由接线写进同一个库，Requester 的通知页
// 读得到。派发用 advanceRefundsWithInbox(job.id)：扫全库的
// advanceRefunds 会把别的用例留下的分录一起派掉。单独成文件（不挂
// main-flow 的 serial 链），用本文件专用的 Requester。
import { expect, test, type Page } from "@playwright/test";

import { advanceRefundsWithInbox, repo } from "./support/db";
import { cancelE2eJob, publishE2eJob } from "./support/flow";
import { login } from "./support/login";
import { fullPageScreenshot } from "./support/screenshot";
import { postStripeWebhookEvent } from "./support/stripe-webhook";

const REQUESTER = {
  id: "requester-3848",
  phone: "+64210003848",
  role: "requester",
} as const;
// 标题整套 e2e 唯一：通知文案里带标题，按完整文案计数才只命中本单。
const JOB_TITLE = "E2E external refund late succeeded job";
const IPHONE_15 = { width: 393, height: 852 } as const;
const LIST_URL = "/requester/notifications";

// 完整通知文案（en，key notifications.event.jobRefunded）。
const noticeText = `Refund for job "${JOB_TITLE}" has been issued to your original payment method and usually arrives within a few minutes to a few business days.`;

async function expectNoticeCount(page: Page, count: number): Promise<void> {
  await page.goto(LIST_URL);
  await expect(
    page.getByRole("heading", { name: "Notifications" }),
  ).toBeVisible();
  await expect(page.getByText(noticeText, { exact: true })).toHaveCount(count);
}

test("网关外两笔退款先 pending、取消后派发留下 50.00 差额：第一笔 succeeded 30.00 不发，第二笔 succeeded 20.00 补齐后通知恰好一条，重放不重复（#3848）", async ({
  browser,
}, testInfo) => {
  await repo.createUser(REQUESTER);
  const job = await publishE2eJob(REQUESTER.id, JOB_TITLE);
  const payment = await repo.getJobPayment(job.id);
  if (payment?.paymentIntentId === undefined) {
    throw new Error(`发布付款后查不到本单 PaymentIntent：${job.id}`);
  }
  const intentId = payment.paymentIntentId;

  const context = await browser.newContext({
    viewport: IPHONE_15,
    deviceScaleFactor: 3,
  });
  try {
    const page = await context.newPage();
    await login(page, REQUESTER.phone, LIST_URL);

    // Stripe 后台手工退的两笔，事件 created 用当前秒；确认事件晚 60 秒
    //（乱序守卫按 created 比先后）。不带 metadata.ledgerEntryId → external。
    const startedAt = Math.floor(Date.now() / 1000);
    const manual = [
      { id: `re_e2e_3848_a_${job.id}`, amount: 3_000 },
      { id: `re_e2e_3848_b_${job.id}`, amount: 2_000 },
    ];
    const refundEvent = (
      refund: (typeof manual)[number],
      status: "pending" | "succeeded",
    ) => ({
      id: `evt_e2e_3848_${refund.id}_${status}`,
      type: status === "pending" ? "refund.created" : "refund.updated",
      created: status === "pending" ? startedAt : startedAt + 60,
      object: {
        id: refund.id,
        object: "refund",
        payment_intent: intentId,
        amount: refund.amount,
        status,
        metadata: {},
      },
    });
    for (const refund of manual) {
      expect(
        await postStripeWebhookEvent(page.request, refundEvent(refund, "pending")),
      ).toBe(200);
    }
    // 两笔都以 external / pending 落库（不是 webhook 没处理）。
    const externalRows = async () =>
      (await repo.listExternalGatewayRefundEvents([intentId]))
        .map((row) => [row.amount, row.origin, row.status])
        .sort((a, b) => Number(a[0]) - Number(b[0]));
    expect(await externalRows()).toEqual([
      [2_000, "external", "pending"],
      [3_000, "external", "pending"],
    ]);

    // 取消并派发：退 79.70，差额合计 50.00；轮末 pending 不算吸收，不发。
    await cancelE2eJob(REQUESTER.id, job.id);
    await advanceRefundsWithInbox(job.id);
    const outcomes = await repo.listGatewayRefundOutcomes([job.id]);
    expect(outcomes.refunds.map((record) => record.amount)).toEqual([7_970]);
    expect(
      outcomes.shortfalls.reduce((sum, record) => sum + record.shortfall, 0),
    ).toBe(5_000);
    await expectNoticeCount(page, 0);
    await fullPageScreenshot(
      page,
      testInfo.outputPath("01-notifications-after-dispatch-pending.png"),
    );

    // 第一笔确认 30.00：差额 50.00 只吸收一部分，仍 0 条。
    const [first, second] = manual;
    expect(
      await postStripeWebhookEvent(page.request, refundEvent(first, "succeeded")),
    ).toBe(200);
    expect(await externalRows()).toEqual([
      [2_000, "external", "pending"],
      [3_000, "external", "succeeded"],
    ]);
    await expectNoticeCount(page, 0);
    await fullPageScreenshot(
      page,
      testInfo.outputPath("02-notifications-after-partial-succeeded.png"),
    );

    // 第二笔确认 20.00：差额被全部吸收，恰好一条，点开直达本单详情。
    const secondSucceeded = refundEvent(second, "succeeded");
    expect(await postStripeWebhookEvent(page.request, secondSucceeded)).toBe(
      200,
    );
    expect(await externalRows()).toEqual([
      [2_000, "external", "succeeded"],
      [3_000, "external", "succeeded"],
    ]);
    await expectNoticeCount(page, 1);
    await fullPageScreenshot(
      page,
      testInfo.outputPath("03-notifications-after-full-absorbed.png"),
    );

    // 同一事件原样重放：仍 200、仍恰好一条。
    expect(await postStripeWebhookEvent(page.request, secondSucceeded)).toBe(
      200,
    );
    await expectNoticeCount(page, 1);
    await fullPageScreenshot(
      page,
      testInfo.outputPath("04-notifications-after-replay.png"),
    );

    const detailPath = `/requester/jobs/${job.id}`;
    await page.getByRole("button", { name: noticeText }).click();
    await expect(page).toHaveURL(new RegExp(`${detailPath}$`));
    await expect(page.getByRole("heading", { name: job.title })).toBeVisible();
    await expect(
      page.getByRole("heading", { name: "Refunded", exact: true }),
    ).toHaveCount(1);
    await fullPageScreenshot(
      page,
      testInfo.outputPath("05-job-detail-from-notice.png"),
    );
  } finally {
    await context.close();
  }
});
