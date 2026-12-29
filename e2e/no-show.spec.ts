// No-show 场景 e2e（#2562，No-show 20/20，父票 #2533 的 Scenario）：Worker
// Grab 后把 Time Window 回拨到截止之后，推进一轮判定（advanceNoShow）→
// Worker 通知点进任务详情：No-show 卡片、没有 Check-in 按钮 →「我的」
// Reliability 明细有 No-show −40 → Requester 通知点进 Job 详情：No-show
// 卡片 → 取消并全额退款 → Cancelled，退款卡 Job 价格 + Service Fee 两行
// 全退（ADR 0022）。Requester 卡片页与 Worker 任务详情页在 iPhone 15 /
// Pixel 8 各截一张整页图（取消之前截，test-results/2562/）。
//
// 验收 2 的两条支线不在这里重写（#2562 的 sandcastle:decided，选项 A）：
// 「延长结束时间 → 重新放出 → 另一个 Worker 在抢单列表看到并 Grab」在
// e2e/main-flow.spec.ts 的「No-show 后延长重新放出：Worker 抢单列表、Job
// 详情、任务详情都按新结束时间显示（#2707）」，「Worker 申诉 → Operator
// 裁定误判成立 → 明细里这次 No-show 标为已撤销」在 e2e/no-show-appeal.spec.ts 的
// 误判裁定场景（#2695），两者都有可失败的断言、CI 全量跑。
//
// 没有种子数据：窗口开始挪到 2 小时前（同 no-show-cancel-scenario 的造数，
// 共享 system_state 不能注入未来时钟，只能回拨窗口），advanceNoShow 跑
// noShowRule 并把双方站内通知真实落库（现有 spec 直接调规则用
// FakeNotifier，通知页是空的）。账号现建（号段 +6421002562x），判
// No-show 扣 Reliability，不弄脏共享 worker-1 / requester-1；发码 60 秒
// 限频按账号算，两方各开一个 context、各登录一次。
import { expect, test } from "@playwright/test";

import { advanceNoShow, advanceRefunds, pool, repo } from "./support/db";
import { grab, publishE2eJob } from "./support/flow";
import { login } from "./support/login";
import { fullPageScreenshot } from "./support/screenshot";

// 票面指定的两种真机视口（写法同 mobile-shell-scroll-height）。
const IPHONE_15 = { width: 393, height: 852 };
const PIXEL_8 = { width: 412, height: 915 };

const WORKER_PHONE = "+64210025621";
const REQUESTER_PHONE = "+64210025622";
const JOB_TITLE = "E2E no-show scenario job";
const SCREENSHOT_DIR = "test-results/2562";

/** 金额在界面上的文案（Money 组件：NZ$ 加两位小数）。 */
function nzd(cents: number): string {
  return `NZ$${(cents / 100).toFixed(2)}`;
}

test("No-show 场景：回拨 Time Window 推进判定 → 双方通知点进详情与明细 → Requester 取消全额退款，两机型整页截图（#2562）", async ({
  browser,
}) => {
  const worker = await repo.createUser({
    phone: WORKER_PHONE,
    role: "worker",
  });
  const requester = await repo.createUser({
    phone: REQUESTER_PHONE,
    role: "requester",
  });
  const job = await publishE2eJob(requester.id, JOB_TITLE);
  const assignment = await grab(worker.id, job.id);

  // 挪过 No-show 截止（窗口开始 2 小时前）再推进一轮：end 留 3 小时，自动
  // 取消时限取 min(noShowAt + 2h, end) = noShowAt + 2h。判定前 Requester
  // 没打开过详情页——通知是这一轮推进新写进库的。
  const moved = await pool.query(
    "update jobs set time_window_start = now() - interval '2 hours', time_window_end = now() + interval '3 hours' where id = $1",
    [job.id],
  );
  expect(moved.rowCount).toBe(1);
  await advanceNoShow();
  const judged = await repo.getAssignment(assignment.id);
  expect(judged?.status).toBe("withdrawn");
  expect(judged?.noShowAt).toBeInstanceOf(Date);
  // Job 保持 grabbed 等 Requester 处理（GLOSSARY「No-show」），账本不动。
  expect((await repo.getJob(job.id))?.status).toBe("grabbed");

  const workerContext = await browser.newContext();
  const requesterContext = await browser.newContext();
  const workerPage = await workerContext.newPage();
  const requesterPage = await requesterContext.newPage();
  try {
    // 1. Worker 通知页：No-show 通知恰好一条（button，不是 link），点击
    //    标记已读并直达任务详情。
    await login(workerPage, WORKER_PHONE, "/worker/notifications");
    const workerNotice = workerPage.getByRole("button", {
      name: `You were marked as a No-show on job "${JOB_TITLE}". 40 points were deducted from your Reliability.`,
    });
    await expect(workerNotice).toHaveCount(1);
    await workerNotice.click();
    await expect(workerPage).toHaveURL(
      `/worker/assignments/${assignment.id}`,
    );

    // 2. 任务详情：No-show 卡片唯一、含 Reliability −40；先断言卡片在，
    //    再断言没有 Check-in 按钮（否定断言的前置存在性）。
    const noShowHeading = workerPage.getByRole("heading", {
      name: "Marked as No-show",
      exact: true,
    });
    await expect(noShowHeading).toHaveCount(1);
    await expect(noShowHeading).toBeVisible();
    await expect(
      workerPage.getByText("Reliability −40", { exact: true }),
    ).toHaveCount(1);
    await expect(
      workerPage.getByRole("button", { name: "Check in" }),
    ).toHaveCount(0);

    // 3. 验收标准 3：Worker 任务详情页在两个机型各截一张整页图（截图前
    //    按视口重断卡片可见，切换后布局才算数）。
    for (const [viewport, name] of [
      [IPHONE_15, "iphone15"],
      [PIXEL_8, "pixel8"],
    ] as const) {
      await workerPage.setViewportSize(viewport);
      await expect(noShowHeading).toBeVisible();
      await fullPageScreenshot(
        workerPage,
        `${SCREENSHOT_DIR}/no-show-worker-detail-${name}.png`,
      );
    }

    // 4. Worker「我的」页：Reliability 卡唯一、分数 60（100 − 40），明细
    //    含「No-show」的恰好一条且带 −40。分数与「Minimum score to grab」
    //    的阈值同是 60，必须按 dt 取 dd 断言，不能对整卡搜「60」。
    await workerPage.goto("/worker/me");
    const reliabilityCard = workerPage
      .getByRole("heading", { level: 2, name: "Reliability", exact: true })
      .locator("..");
    await expect(reliabilityCard).toHaveCount(1);
    const score = reliabilityCard.locator(
      'div:has(> dt:text-is("Reliability score")) > dd',
    );
    await expect(score).toHaveText("60");
    const noShowRows = reliabilityCard
      .locator("li")
      .filter({ hasText: "No-show" });
    await expect(noShowRows).toHaveCount(1);
    await expect(noShowRows).toContainText("−40");

    // 5. Requester 通知页：No-show 通知恰好一条，点击直达 Job 详情。
    await login(requesterPage, REQUESTER_PHONE, "/requester/notifications");
    const requesterNotice = requesterPage.getByRole("button", {
      name: `The Worker did not arrive on time for job "${JOB_TITLE}". Please go to the job details to decide what to do.`,
    });
    await expect(requesterNotice).toHaveCount(1);
    await requesterNotice.click();
    await expect(requesterPage).toHaveURL(`/requester/jobs/${job.id}`);

    // 6. Job 详情：No-show 卡片唯一。
    const cardHeading = requesterPage.getByRole("heading", {
      name: "Worker marked as No-show",
      exact: true,
    });
    await expect(cardHeading).toHaveCount(1);
    await expect(cardHeading).toBeVisible();

    // 7. 验收标准 3：Requester No-show 卡片页在两个机型各截一张整页图
    //    ——取消之前截，取消后卡片换成已取消版（#2684）。
    for (const [viewport, name] of [
      [IPHONE_15, "iphone15"],
      [PIXEL_8, "pixel8"],
    ] as const) {
      await requesterPage.setViewportSize(viewport);
      await expect(cardHeading).toBeVisible();
      await fullPageScreenshot(
        requesterPage,
        `${SCREENSHOT_DIR}/no-show-requester-card-${name}.png`,
      );
    }

    // 8. 取消并全额退款：确认框里点「Cancel job」后徽章 Cancelled。
    const refundButton = requesterPage.getByRole("button", {
      name: "Cancel and refund in full",
    });
    await expect(refundButton).toHaveCount(1);
    await refundButton.click();
    const dialog = requesterPage.getByRole("dialog");
    await expect(dialog).toBeVisible();
    await dialog.getByRole("button", { name: "Cancel job" }).click();
    await expect(
      requesterPage
        .getByRole("heading", { level: 1 })
        .getByText("Cancelled", { exact: true }),
    ).toBeVisible();

    // 9. 推进一次退款派发：Refund processing 换成 Refunded，Job 价格与
    //    Service Fee 两行金额（ADR 0022 全额退，含 Service Fee，两者合
    //    起来就是退款额）。账本上到 Requester 的恰是这两笔退款分录。
    await advanceRefunds();
    await requesterPage.reload();
    await expect(
      requesterPage
        .getByRole("heading", { level: 1 })
        .getByText("Cancelled", { exact: true }),
    ).toBeVisible();
    const refundedHeading = requesterPage.getByRole("heading", {
      name: "Refunded",
      exact: true,
    });
    await expect(refundedHeading).toHaveCount(1);
    const refundedCard = refundedHeading.locator("..");
    await expect(
      refundedCard
        .getByText("Job price", { exact: true })
        .locator(".."),
    ).toContainText(nzd(12000));
    await expect(
      refundedCard
        .getByText("Service Fee", { exact: true })
        .locator(".."),
    ).toContainText(nzd(600));
    await expect(
      requesterPage.getByRole("heading", {
        name: "Refund processing",
        exact: true,
      }),
    ).toHaveCount(0);
    const refunds = (await repo.listLedgerEntries())
      .filter(
        (entry) =>
          entry.jobId === job.id &&
          entry.to === `REQUESTER:${requester.id}`,
      )
      .map(({ from, amount, memo }) => ({ from, amount, memo }));
    expect(refunds).toEqual([
      {
        from: `SECURED:${job.id}`,
        amount: 12000,
        memo: "Refund Secured Amount",
      },
      { from: "FEE", amount: 600, memo: "Refund Service Fee" },
      // 退 Service Fee 时一并退支付手续费（#2967，ADR 0033 §6）：370。
      { from: "PAYMENT_FEE", amount: 370, memo: "Refund Payment Fee" },
    ]);
  } finally {
    await workerContext.close();
    await requesterContext.close();
  }
});
