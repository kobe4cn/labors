// No-show 场景走通（#2603，父票 #2552 的 Scenario）：Requester 登录，从
// 「我的 Job」进入已判 No-show 的 Job 详情，看到 No-show 卡片（判定时间、
// 自动取消时限、Job 价格与 Service Fee 两行退款金额，ADR 0004），点
// 「取消并全额退款」并确认（#2602 打通的取消流程，ADR 0022），Job 显示
// 已取消，退款卡金额 = Job 价格 + Service Fee（推进一次后两行都是已退）。
//
// 没有 No-show 种子数据：把 Time Window 开始挪到 2 小时前，跑一轮
// noShowRule 判定（同 main-flow 的 #2602 / #2547 用例）。退款派发照
// refund-flow 的约定：取消只记账本，测试进程 advanceRefunds() 推进一次，
// Stripe 桩收到退款后详情页才从 Refund processing 换成 Refunded。
import { readFile } from "node:fs/promises";

import { expect, test, type Page } from "@playwright/test";

import { FakeNotifier } from "../app/core/fakes";
import { noShowRule } from "../app/core/no-show-rule";
import { advanceRefunds, pool, repo } from "./support/db";
import { grab, publishE2eJob } from "./support/flow";
import { switchLang } from "./support/lang";
import { login } from "./support/login";
import { fullPageScreenshot } from "./support/screenshot";

const REQUESTER_PHONE = "+64210000001";
/** 本文件现建的抢单 Worker 手机号（判 No-show 后不能出现在详情页上，#2684）。 */
const GRABBER_PHONE = "+64210002603";

/** #2684 验收标准 3：1440 桌面直接改视口截图；iPhone 15（393×852）
 *  按票面要求 DPR 3，用带 deviceScaleFactor 的新 context（写法同
 *  main-flow 的两机型截图，沿用登录态）。 */
const DESKTOP_VIEWPORT = { width: 1440, height: 900 } as const;
const IPHONE15 = {
  viewport: { width: 393, height: 852 },
  dpr: 3,
} as const;

/** 金额在界面上的文案（Money 组件：NZ$ 加两位小数）。 */
function nzd(cents: number): string {
  return `NZ$${(cents / 100).toFixed(2)}`;
}

/** 详情页 h1 里的状态徽章文案（Requester 视角）。 */
function statusBadge(page: Page, status: string) {
  return page.getByRole("heading", { level: 1 }).getByText(status, {
    exact: true,
  });
}

/** 时刻行的展示串（formatDateTime：日期 + 时间，en-NZ）。 */
const MOMENT_PATTERN = /\d{1,2} [A-Za-z]{3} 20\d\d, \d{1,2}:\d{2} [ap]m/;

/** Requester 登录后从主导航「My jobs」进列表，按标题点进这张 Job 的详情。 */
async function openJobDetailFromMyJobs(page: Page, title: string, jobId: string) {
  await login(page, REQUESTER_PHONE, "/");
  const nav = page.getByRole("navigation", {
    name: "Requester main navigation",
  });
  const myJobs = nav.getByRole("link", { name: "My jobs" });
  await myJobs.click();
  await expect(page).toHaveURL(/\/requester\/jobs$/);

  const detailPath = `/requester/jobs/${jobId}`;
  const row = page
    .getByRole("row")
    .filter({ has: page.locator(`a[href="${detailPath}"]`) });
  await expect(row).toHaveCount(1);
  const titleLink = row.getByRole("link", { name: title });
  await expect(titleLink).toHaveCount(1);
  await titleLink.click();
  await expect(page).toHaveURL(new RegExp(`${detailPath}$`));
  await expect(page.getByRole("heading", { name: title })).toBeVisible();
}

test("已判 No-show 的 Job：详情页 No-show 卡片 → 取消并全额退款 → Cancelled，退款卡 Job 价格与 Service Fee 两行全退（#2603）", async ({
  page,
  browser,
}) => {
  const job = await publishE2eJob("requester-1", "E2E no-show card job");
  // 现建 Worker 抢单：判 No-show 扣 Reliability，不弄脏共享的 worker-1
  //（同 #2602 的用例）。
  const grabber = await repo.createUser({
    phone: GRABBER_PHONE,
    role: "worker",
  });
  const assignment = await grab(grabber.id, job.id);
  // 挪过 No-show 截止（窗口开始 2 小时前）再跑一轮规则判定（生产里在
  // 调度进程的 advanceToNow 里跑）。end 留 3 小时：自动取消时限取
  // min(noShowAt + 2h, end) = noShowAt + 2h，断言不至于两种取值都相等。
  const moved = await pool.query(
    "update jobs set time_window_start = now() - interval '2 hours', time_window_end = now() + interval '3 hours' where id = $1",
    [job.id],
  );
  expect(moved.rowCount).toBe(1);
  await noShowRule({ repo, notifier: new FakeNotifier() })(new Date());
  const judged = await repo.getAssignment(assignment.id);
  expect(judged?.status).toBe("withdrawn");
  expect(judged?.noShowAt).toBeInstanceOf(Date);
  expect((await repo.getJob(job.id))?.status).toBe("grabbed");

  // 1. Requester 从「我的 Job」进详情：No-show 卡片在——标题、判定时间、
  //    自动取消时限、Job 价格与 Service Fee 两行退款金额（ADR 0004）。
  await openJobDetailFromMyJobs(page, "E2E no-show card job", job.id);
  const noShowHeading = page.getByRole("heading", {
    name: "Worker marked as No-show",
    exact: true,
  });
  await expect(noShowHeading).toHaveCount(1);
  const noShowCard = page.locator("div", { has: noShowHeading }).last();
  const markedAt = noShowCard.getByText("Marked at", { exact: true });
  await expect(markedAt).toBeVisible();
  await expect(markedAt.locator("..")).toContainText(MOMENT_PATTERN);
  const autoCancelAt = noShowCard.getByText("Auto-cancel deadline", {
    exact: true,
  });
  await expect(autoCancelAt).toBeVisible();
  await expect(autoCancelAt.locator("..")).toContainText(MOMENT_PATTERN);
  await expect(
    noShowCard.getByText("Job price", { exact: true }).locator(".."),
  ).toContainText(nzd(12000));
  await expect(
    noShowCard.getByText("Service Fee", { exact: true }).locator(".."),
  ).toContainText(nzd(600));
  // #3366：卡片与取消退款卡同一口径，Payment Fee 行（净额 370）与合计行
  // 也在——合计 = Job price + Service Fee + Payment Fee。
  await expect(
    noShowCard.getByText("Payment Fee", { exact: true }).locator(".."),
  ).toContainText(nzd(370));
  const totalRow = noShowCard.getByText("Refund total", { exact: true });
  await expect(totalRow).toBeVisible();
  await expect(totalRow.locator("..")).toContainText(nzd(12000 + 600 + 370));
  // #3445：说明写明三项一起全退；页面只有一个取消入口——「改价或取消」
  // 卡不渲染，可见的取消按钮只有卡片上这一枚（关闭的确认框 <dialog> 里
  // 还有一枚「Cancel job」，不可见，过滤掉）。
  await expect(
    noShowCard.getByText(
      "If you cancel, the job price, Service Fee and Payment Fee will be refunded in full.",
      { exact: true },
    ),
  ).toBeVisible();
  await expect(
    page.getByRole("heading", { name: "Change price or cancel", exact: true }),
  ).toHaveCount(0);
  const cancelButtons = page
    .getByRole("button", { name: /cancel/i })
    .filter({ visible: true });
  await expect(cancelButtons).toHaveCount(1);
  await expect(
    cancelButtons.filter({ hasText: "Cancel and refund in full" }),
  ).toHaveCount(1);

  // 2. 点卡片上的「Cancel and refund in full」→ #2602 的全退确认框
  //    （Job 价格与 Service Fee 两行退回金额），确认按钮是通用「Cancel job」。
  const refundButton = page.getByRole("button", {
    name: "Cancel and refund in full",
  });
  await expect(refundButton).toHaveCount(1);
  await refundButton.click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  await expect(
    dialog.getByText(
      "The worker was marked as a no-show. Cancelling will refund everything you paid for this job:",
    ),
  ).toBeVisible();
  await dialog.getByRole("button", { name: "Cancel job" }).click();

  // 3. 取消成功：徽章 Cancelled，取消入口消失。No-show 卡片保留（#2684）：
  //    只剩标题、判定时间与「本单已取消，将全额退还」，时限、金额和按钮
  //    （取消并全额退款、重新放出）都不出现。
  await expect(statusBadge(page, "Cancelled")).toBeVisible();
  await expect(refundButton).toHaveCount(0);
  await expectCancelledNoShowCard(page, {
    title: "Worker marked as No-show",
    markedAt: "Marked at",
    note: "This job has been cancelled. The job price, Service Fee and Payment Fee will be refunded in full.",
    momentPattern: MOMENT_PATTERN,
  });
  await expect(
    page.getByRole("button", { name: "Re-release to other workers" }),
  ).toHaveCount(0);
  await expect(
    noShowCard.getByText("Auto-cancel deadline", { exact: true }),
  ).toHaveCount(0);
  //    「这位工人」卡：没有头像图片，页面上不出现工人手机号和 id（#2510、#2684）。
  const workerCard = page
    .locator("div", {
      has: page.getByRole("heading", { name: "This worker", exact: true }),
    })
    .last();
  await expect(workerCard).toBeVisible();
  await expect(workerCard.locator("img")).toHaveCount(0);
  const html = await page.content();
  expect(html).not.toContain(GRABBER_PHONE);
  expect(html).not.toContain(GRABBER_PHONE.replace("+64", "0"));
  expect(html).not.toContain(grabber.id);

  // 4. 退款卡金额 = Job 价格 + Service Fee：账本记了退款分录、网关还没
  //    退（调度没推进）时先显示 Refund processing 两行（#1875 的规则）。
  const processingHeading = page.getByRole("heading", {
    name: "Refund processing",
    exact: true,
  });
  await expect(processingHeading).toHaveCount(1);
  const processingCard = processingHeading.locator("..");
  await expect(
    processingCard.getByText("Job price", { exact: true }).locator(".."),
  ).toContainText(nzd(12000));
  await expect(
    processingCard.getByText("Service Fee", { exact: true }).locator(".."),
  ).toContainText(nzd(600));

  // 5. 推进一次退款派发：两行都换成已退，金额与卡片上一致（ADR 0022
  //    全额退，含 Service Fee）。账本 SECURED 与 FEE 各退一笔。
  await advanceRefunds();
  await page.reload();
  await expect(statusBadge(page, "Cancelled")).toBeVisible();
  const refundedHeading = page.getByRole("heading", {
    name: "Refunded",
    exact: true,
  });
  await expect(refundedHeading).toHaveCount(1);
  const refundedCard = refundedHeading.locator("..");
  await expect(
    refundedCard.getByText("Job price", { exact: true }).locator(".."),
  ).toContainText(nzd(12000));
  await expect(
    refundedCard.getByText("Service Fee", { exact: true }).locator(".."),
  ).toContainText(nzd(600));
  await expect(
    page.getByRole("heading", { name: "Refund processing", exact: true }),
  ).toHaveCount(0);
  const refunds = (await repo.listLedgerEntries())
    .filter((entry) => entry.jobId === job.id && entry.to === "REQUESTER:requester-1")
    .map(({ from, amount, memo }) => ({ from, amount, memo }));
  expect(refunds).toEqual([
    {
      from: `SECURED:${job.id}`,
      amount: 12000,
      memo: "Refund Secured Amount",
    },
    { from: "FEE", amount: 600, memo: "Refund Service Fee" },
    // 退 Service Fee 时一并退支付手续费（#2967，ADR 0033 §6）：
    // (12000 + 600) × 2.7% = 340.2 → 340 + 30 = 370。
    { from: "PAYMENT_FEE", amount: 370, memo: "Refund Payment Fee" },
  ]);

  // 6. #2684 验收标准 3：已取消的 No-show 卡片在 1440 与 iPhone 15、
  //    中英文下各截一张整页图（test-results/）。requester-1 是共享账号，
  //    中文截完在 finally 里切回 English，不影响其他用例。
  const detailPath = `/requester/jobs/${job.id}`;
  const cases = [
    {
      lang: "en",
      texts: {
        title: "Worker marked as No-show",
        markedAt: "Marked at",
        note: "This job has been cancelled. The job price, Service Fee and Payment Fee will be refunded in full.",
        momentPattern: MOMENT_PATTERN,
      },
    },
    {
      lang: "zh-CN",
      texts: {
        title: "工人已被判定 No-show（未到场）",
        markedAt: "判定时间",
        note: "本单已取消，工单价格、平台服务费和支付手续费将全额退还。",
        momentPattern: /20\d\d年\d{1,2}月\d{1,2}日 \d{2}:\d{2}/,
      },
    },
  ] as const;
  try {
    for (const { lang, texts } of cases) {
      if (lang !== "en") await switchLang(page, lang, detailPath);
      // 存登录态（含刚切的语言 cookie）在 switchLang 之后取，新
      // context 才继承当前语言。
      const storageState = await page.context().storageState();
      // 1440 桌面：当前 context 直接改视口。
      await page.setViewportSize(DESKTOP_VIEWPORT);
      await expectCancelledNoShowCard(page, texts);
      await fullPageScreenshot(
        page,
        `test-results/no-show-cancelled-${lang}-1440.png`,
      );
      // iPhone 15（393×852、DPR 3）：带 deviceScaleFactor 的新 context
      //（写法同 main-flow），断言与整页截图同上面 1440。
      const shotContext = await browser.newContext({
        baseURL: process.env.E2E_BASE_URL,
        viewport: IPHONE15.viewport,
        deviceScaleFactor: IPHONE15.dpr,
        storageState,
      });
      try {
        const shotPage = await shotContext.newPage();
        await shotPage.goto(detailPath);
        await expectCancelledNoShowCard(shotPage, texts);
        await fullPageScreenshot(
          shotPage,
          `test-results/no-show-cancelled-${lang}-iphone15.png`,
        );
        // 出图宽度 = 视口宽 × DPR（PNG IHDR 宽在第 16-19 字节）。
        const png = await readFile(
          `test-results/no-show-cancelled-${lang}-iphone15.png`,
        );
        expect(png.readUInt32BE(16)).toBe(
          Math.round(IPHONE15.viewport.width * IPHONE15.dpr),
        );
      } finally {
        await shotContext.close();
      }
    }
  } finally {
    await switchLang(page, "en", detailPath);
  }
});

/**
 * 已取消的 No-show 卡片（#2684）：有且只有一张，标题、判定时间（时刻格式）
 * 与取消说明都在，卡片里没有任何按钮。
 */
async function expectCancelledNoShowCard(
  page: Page,
  texts: { title: string; markedAt: string; note: string; momentPattern: RegExp },
) {
  const heading = page.getByRole("heading", { name: texts.title, exact: true });
  await expect(heading).toHaveCount(1);
  const card = page.locator("div", { has: heading }).last();
  const markedAt = card.getByText(texts.markedAt, { exact: true });
  await expect(markedAt).toBeVisible();
  await expect(markedAt.locator("..")).toContainText(texts.momentPattern);
  await expect(card.getByText(texts.note, { exact: true })).toBeVisible();
  await expect(card.getByRole("button")).toHaveCount(0);
}
