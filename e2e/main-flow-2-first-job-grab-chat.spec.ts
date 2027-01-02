// 主链路 e2e 第 2 段（共 4 段，#3975）：第一张 Job 的发布、Requester 详情
// 与付款、Worker 可抢列表、抢单、通知和聊天。原 main-flow.spec.ts 的第
// 53–163 条用例，顺序和断言未改。四个文件按字母序 = 原来的用例顺序：
// main-flow-1-public-publish-org.spec.ts（未登录页、发布页、Organization）
// → 本文件 → main-flow-3-4-core.spec.ts（核心流程）→
// main-flow-5-warranty-identity-audit.spec.ts（质保、定位、身份核验、审计）。
// 各文件都能在新库上单独跑；共用的手机号常量和 helper 在
// support/main-flow-shared.ts。
//
// 本文件跑完后库里留着第一张 Job（worker-1 抢到、还没 Check-in，带两条
// 聊天消息）等数据，后面的 main-flow-3-4-core.spec.ts 要用；那个文件的
// beforeAll 查到就复用、查不到就自己造，所以两边各自单独跑都行。
//
// 主链路 e2e 场景（#194，2/3 见 #231）：跑在生产构建 + 临时库上，由
// npm run e2e（e2e/run.ts）编排。serial：步骤之间共享同一个临时库与
// 登录态，必须按顺序走。requester-1 / worker-1 各占一个 context（worker
// 必须单独 context，共用会顶掉 requester 的会话 cookie），整场各只登录
// 一次（发码 60 秒限频）。本票做 Requester 侧已有页面的真实断言：发布页
// 无支付入口、列表 / 详情的价格拆分、404 与 403；发布页的 UI 发布是
// test.fixme（需要在线支付网关，尚未开票），Job 由 support/flow 夹具发布。
// Worker 侧（#235）：可抢列表 → 详情抢单 → Assignment 详情 → 列表消失 →
// worker-2 看已被抢走的 closed 视图（#3424）→ requester 打开 worker 区 403。
// #232 起 Worker / Requester 的后续动作由 support/flow 夹具代做（Worker 端
// Check-in / Evidence 的 UI 已由 #320 落地、有自己的真实用例；#239 起
// Requester 端的确认验收也走 UI；#1094 起打回（Requester 详情页的打回
// 按钮）也走 UI）。Payout 也走 UI（#1309）：财务二次确认后执行（#375 的执行
// 按钮），打款页统计与历史行抽屉有真实断言。
import {
  expect,
  test,
  type APIResponse,
  type Locator,
  type Page,
} from "@playwright/test";
import { PRESET_CATEGORIES, snapshotOf } from "../app/core/category";
import { t, type Lang } from "../app/i18n";
import { CATEGORY_GROUPS } from "../app/worker/category-group";
import { assertCents } from "../app/core/money";
import { EQUIPMENT_IDS } from "../app/core/equipment";
import { DEFAULT_NO_SHOW_GRACE_MINUTES } from "../app/core/no-show";
import { FakeNotifier } from "../app/core/fakes";
import { noShowRule } from "../app/core/no-show-rule";
import {
  formatCheckInOpensAt,
  formatDateTime,
  formatTimeWindow,
  localDayKey,
} from "../app/i18n/datetime";
import { nzLocalToUtc } from "../app/i18n/nz-time";
import { formatNzd } from "../app/i18n/money";
import { lookupSuburb } from "../app/core/nz-suburbs";
import { sourceHashOf } from "../app/core/translation";
import { toDateTimeLocalValue } from "../app/requester/reopen-end-form";
import {
  advanceRefunds,
  confirmLateTopUp,
  e2ePhotoStore,
  marketplace,
  pool,
  rawRepo,
  repo,
  setJobCoords,
} from "./support/db";
import { zoomUntil } from "./support/job-map";
import { stubRefundRequests, stubRequests } from "./support/external-api-stub";
import { switchLang } from "./support/lang";
import { login, loginSoon, LOGIN_SOON_TIMEOUT_MS } from "./support/login";
import {
  REQUESTER_PHONE,
  WORKER_PHONE,
  WORKER2_PHONE,
  expectJobStatus,
  demoOrganization,
  demoOrganizationPaymentMethodPath,
  expectPaymentMethodPageForbidden,
  PAYMENT_METHOD_ACTION_FORMS,
  PAYMENT_METHOD_ACTION_TARGETS,
  ledgerFinance,
  ledgerTotalsCard,
  ledgerTotalsRowCents,
} from "./support/main-flow-shared";
import { submitNativeForm } from "./support/native-form";
import { clickNav, waitForHydration } from "./support/navigation";
import { fullPageScreenshot } from "./support/screenshot";
import {
  postRawStripeWebhookBody,
  postStripeWebhookEvent,
} from "./support/stripe-webhook";
import {
  chooseJobSort,
  gotoOpenJobCard,
  jobSortSelect,
} from "./support/job-toolbar";
import {
  abandon,
  cancelE2eJob,
  changeE2eJobPrice,
  checkIn,
  grab,
  grabAndCheckIn,
  PLACEHOLDER_PHOTO,
  publishE2eJob,
  publishE2eJobStartingSoon,
  publishE2eJobWithOpenWindow,
  seedE2eOrganization,
  submitEvidence,
} from "./support/flow";
// seed 只建 requester-1（app/db/seed.ts）：现建第二个 Requester，用来断言
// 「别人的单」对 requester-1 是 404。号码取 E.164 且不在 seed 里。
const OTHER_REQUESTER_PHONE = "+64210000099";

/**
 * 付款方式页 action（#1319）被门禁挡下：状态码符合预期，并且不带
 * Set-Cookie（被拒的请求不能动会话 cookie）。
 *
 * expected 是 "4xx" 时只要求是 4xx、不是 5xx，不写死状态码：带外站 Origin
 * 的请求在生产构建下先被 React Router 的 CSRF 检查挡下（400），去掉框架
 * 这一层时由路由的 rejectCrossSitePost 挡（403），被谁拦下都算安全，口径同
 * scripts/smoke-prod.ts。能精确到 403 的是框架放行、只能靠路由自己挡的请求。
 */
async function expectActionRejected(
  responsePromise: Promise<APIResponse>,
  expected: "4xx" | 403,
  label: string,
) {
  const response = await responsePromise;
  const status = response.status();
  expect(status, `${label}：是 4xx`).toBeGreaterThanOrEqual(400);
  expect(status, `${label}：不是 5xx`).toBeLessThan(500);
  if (expected === 403) {
    expect(status, `${label}：状态码`).toBe(403);
  }
  expect(
    response
      .headersArray()
      .filter((header) => header.name.toLowerCase() === "set-cookie"),
    `${label}：不带 Set-Cookie`,
  ).toEqual([]);
}

test.describe.serial("主链路（2/4）：第一张 Job 的发布、抢单、通知、聊天", () => {
  let requesterPage: Page | undefined;
  let workerPage: Page | undefined;
  let worker2Page: Page | undefined;
  // #3007 运营 Job 资金流水页要 finance 权限，交叉核对详情页合计的专用
  // finance Operator（不复用 operator-1，避开 60 秒发码限频）：整场只
  // 登录一次，登录在 support/main-flow-shared.ts 的 ledgerFinance 里。
  let ledgerFinancePage: Page | undefined;
  /** 夹具发布的 Job id：serial 的用例之间共享。 */
  let jobId = "";
  /** 同一张 Job 的标题：通知文案插标题（#1052），取不到才回落编号。 */
  let jobTitle = "";
  /** worker-1 在 UI 上抢第一张 Job 得到的 Assignment id（#235）。 */
  let assignmentId = "";
  /** requester-1 的 no-warranty open Job id（#739 拉黑过滤的断言用）。 */
  let noWarrantyJobId = "";
  /** 别的 Requester（OTHER_REQUESTER_PHONE）发的 Job id（#637 ?from= 反例用）。 */
  let otherRequesterJobId = "";

  test.beforeAll(async ({ browser }) => {
    // 手建 context 要自己给 baseURL（config 的 use 只作用于默认 context）。
    requesterPage = await (
      await browser.newContext({ baseURL: process.env.E2E_BASE_URL })
    ).newPage();
    workerPage = await (
      await browser.newContext({ baseURL: process.env.E2E_BASE_URL })
    ).newPage();
    worker2Page = await (
      await browser.newContext({ baseURL: process.env.E2E_BASE_URL })
    ).newPage();
    ledgerFinancePage = await (
      await browser.newContext({ baseURL: process.env.E2E_BASE_URL })
    ).newPage();
    // 单独跑本文件时 requester-1 还没登录（原来由第 1 段登好）；连跑时第 1
    // 段末尾刚登过，会撞发码 60 秒限频，所以用 loginSoon 等窗口。hook 的时限
    // 从 hook 开始算，预算要先给足（support/login.ts）。worker-1、worker-2
    // 由各自的第一个用例登录。
    test.setTimeout(LOGIN_SOON_TIMEOUT_MS);
    await loginSoon(requesterPage, REQUESTER_PHONE, "/requester/jobs");
  });

  test.afterAll(async () => {
    await requesterPage?.context().close();
    await workerPage?.context().close();
    await worker2Page?.context().close();
    await ledgerFinancePage?.context().close();
  });
  test("夹具发布 Job：列表页表格里 Job price 与 Service Fee 各一列", async () => {
    const page = requesterPage!;
    const job = await publishE2eJob("requester-1");
    jobId = job.id;
    jobTitle = job.title;

    await page.goto("/requester/jobs");
    // 表格（PC）与卡片（手机）同时在 DOM 里：断言限定在表格的行内，
    // 免得 getByText 命中两份金额（strict 违规）。
    const row = page
      .getByRole("table")
      .getByRole("row")
      .filter({ hasText: "E2E main flow job" });
    // 列顺序：标题、状态、Time Window、Job price、Service Fee。
    await expect(row.getByRole("cell").nth(3)).toContainText("NZ$120.00");
    await expect(row.getByRole("cell").nth(4)).toContainText("NZ$6.00");
  });

  // #695 决定 Q1=A：支付失败的单还没记账，列表的 Job price 与 Service Fee
  // 两格取付款记录的金额，不显示账本净额 NZ$0.00。支付失败的单在测试
  // 进程里直写库（同 e2e/requester-pay.spec.ts：生产构建不配 Stripe，UI
  // 发布到不了 pendingPayment），再结算成 failed。
  test("列表页：支付失败的单徽章 Payment failed，Job price 与 Service Fee 取付款记录的金额（#695 Q1=A）", async () => {
    const page = requesterPage!;
    const preset = PRESET_CATEGORIES.find((c) => c.id === "general-repair");
    if (!preset) {
      throw new Error("PRESET_CATEGORIES 里没有 general-repair");
    }
    const start = new Date(Date.now() + 24 * 60 * 60 * 1000);
    const title = "E2E failed payment job";
    const failedJob = await repo.saveJobAwaitingPayment(
      {
        requesterId: "requester-1",
        title,
        description: { text: "Payment failed.", lang: "en" },
        price: 12_000,
        timeWindow: {
          start,
          end: new Date(start.getTime() + 2 * 60 * 60 * 1000),
        },
        status: "open",
        publishedAt: new Date(),
        category: snapshotOf(preset),
      },
      { price: 12_000, fee: 600 },
    );
    expect(await repo.settleJobPayment(failedJob.id, "failed", [])).toBe(
      true,
    );

    await page.goto("/requester/jobs");
    // PC 表格：先断言这一行存在且唯一，再做「不是 NZ$0.00」的否定断言。
    // 列顺序：标题、状态、Time Window、Job price、Service Fee。
    const row = page
      .getByRole("table")
      .getByRole("row")
      .filter({ hasText: title });
    await expect(row).toHaveCount(1);
    await expect(row.getByRole("cell").nth(1)).toContainText("Payment failed");
    await expect(row.getByRole("cell").nth(3)).toContainText("NZ$120.00");
    await expect(row.getByRole("cell").nth(4)).toContainText("NZ$6.00");
    await expect(row).not.toContainText("NZ$0.00");

    // 手机卡片（桌面视口被 md:hidden 收起来，文本断言不要求可见）。
    const card = page
      .locator('ul[class*="md:hidden"]')
      .locator("li", { hasText: title });
    await expect(card).toHaveCount(1);
    await expect(card).toContainText("Payment failed");
    await expect(card).toContainText("NZ$120.00");
    await expect(card).toContainText("NZ$6.00");
    await expect(card).not.toContainText("NZ$0.00");

    // zh-CN：徽章「支付失败」，两格金额相同。看完切回英文，不把语言
    // 偏好漏给后面的步骤（同 #506 的写法）。
    await switchLang(page, "zh-CN", "/requester/jobs");
    const zhRow = page
      .getByRole("table")
      .getByRole("row")
      .filter({ hasText: title });
    await expect(zhRow).toHaveCount(1);
    await expect(zhRow.getByRole("cell").nth(1)).toContainText("支付失败");
    await expect(zhRow.getByRole("cell").nth(3)).toContainText("NZ$120.00");
    await expect(zhRow.getByRole("cell").nth(4)).toContainText("NZ$6.00");
    await expect(zhRow).not.toContainText("NZ$0.00");
    const zhCard = page
      .locator('ul[class*="md:hidden"]')
      .locator("li", { hasText: title });
    await expect(zhCard).toHaveCount(1);
    await expect(zhCard).toContainText("支付失败");
    await expect(zhCard).toContainText("NZ$6.00");
    await switchLang(page, "en", "/requester/jobs");
    await expect(
      page
        .getByRole("table")
        .getByRole("row")
        .filter({ hasText: title })
        .getByRole("cell")
        .nth(1),
    ).toContainText("Payment failed");
  });

  // #1413（#695 决定 Q2=A）接上 #1414 的详情页按钮：Requester 在详情页
  // 点「Hide from my jobs」隐藏支付失败的单——回到列表页、单子不再列出，
  // 详情页照常能打开但按钮已不在；付款恢复成功（webhook 晚到）后单子
  // 重新出现在列表里（#1413 移交：此前只有单测覆盖）。支付失败单在测试
  // 进程里直写库。
  test("列表页：详情页点隐藏按钮后单子不再列出，详情页仍能打开；付款恢复成功后回到列表（#1414）", async () => {
    const page = requesterPage!;
    const preset = PRESET_CATEGORIES.find((c) => c.id === "general-repair");
    if (!preset) {
      throw new Error("PRESET_CATEGORIES 里没有 general-repair");
    }
    const failedJob = async (title: string) => {
      const start = new Date(Date.now() + 24 * 60 * 60 * 1000);
      const job = await repo.saveJobAwaitingPayment(
        {
          requesterId: "requester-1",
          title,
          description: { text: "Payment failed.", lang: "en" },
          price: 13_000,
          timeWindow: {
            start,
            end: new Date(start.getTime() + 2 * 60 * 60 * 1000),
          },
          status: "open",
          publishedAt: new Date(),
          category: snapshotOf(preset),
        },
        { price: 13_000, fee: 680 },
      );
      expect(await repo.settleJobPayment(job.id, "failed", [])).toBe(true);
      return job;
    };
    const hiddenTitle = "E2E 1414 hidden failed job";
    const visibleTitle = "E2E 1414 visible failed job";
    await failedJob(visibleTitle);
    const hidden = await failedJob(hiddenTitle);
    const rowOf = (title: string) =>
      page.getByRole("table").getByRole("row").filter({ hasText: title });

    // 详情页：支付失败单的隐藏卡在——提示、按钮、发布链接。
    await page.goto(`/requester/jobs/${hidden.id}`);
    const hideButton = page.getByRole("button", { name: "Hide from my jobs" });
    await expect(hideButton).toBeVisible();
    await expect(
      page.getByText(
        "Payment failed. This job is read-only — publish a new job to continue.",
      ),
    ).toBeVisible();
    await expect(
      page.getByRole("link", { name: "Publish a new job" }),
    ).toBeVisible();

    // 点隐藏 → 回到列表页，单子不在列表里。
    await hideButton.click();
    await page.waitForURL("**/requester/jobs");
    // 先断言未隐藏的那行在（页面已渲染），再断言隐藏的不在。
    await expect(rowOf(visibleTitle)).toHaveCount(1);
    await expect(rowOf(visibleTitle).getByRole("cell").nth(1)).toContainText(
      "Payment failed",
    );
    await expect(rowOf(hiddenTitle)).toHaveCount(0);
    await expect(
      page
        .locator('ul[class*="md:hidden"]')
        .locator("li", { hasText: hiddenTitle }),
    ).toHaveCount(0);

    // 再开详情页照常打开（只读不拦查看），按钮已不在。
    await page.goto(`/requester/jobs/${hidden.id}`);
    await expect(page.getByRole("heading", { name: hiddenTitle })).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Hide from my jobs" }),
    ).toHaveCount(0);

    // 付款恢复成功（#1413 移交）：补写 Payment Intent 后确认成功，
    // 单子转回 open、重新出现在列表里。
    await repo.setJobPaymentIntent(hidden.id, "pi_e2e_1414");
    await marketplace().confirmJobPayment(hidden.id, "pi_e2e_1414");
    await page.goto("/requester/jobs");
    await expect(rowOf(hiddenTitle)).toHaveCount(1);
  });

  // #695 决定 Q1=A（#1411）：详情页的价格卡对支付失败、待付款的单取付款
  // 记录的金额，合计行写明还没扣款；不显示账本净额 NZ$0.00。两张单在
  // 测试进程里直写库（同上一条列表用例）：待付款的不结算，支付失败的
  // 结算成 failed。两张的金额不同，串页一看就对不上。
  test("详情页：支付失败 / 待付款的单价格卡取付款记录的金额，合计行标「未扣款」「待付款」（#695 Q1=A）", async () => {
    const page = requesterPage!;
    const preset = PRESET_CATEGORIES.find((c) => c.id === "general-repair");
    if (!preset) {
      throw new Error("PRESET_CATEGORIES 里没有 general-repair");
    }
    const saveAwaiting = (title: string, price: number, fee: number) => {
      const start = new Date(Date.now() + 24 * 60 * 60 * 1000);
      return repo.saveJobAwaitingPayment(
        {
          requesterId: "requester-1",
          title,
          description: { text: "Awaiting payment.", lang: "en" },
          price,
          timeWindow: {
            start,
            end: new Date(start.getTime() + 2 * 60 * 60 * 1000),
          },
          status: "open",
          publishedAt: new Date(),
          category: snapshotOf(preset),
        },
        { price, fee },
      );
    };
    const failedTitle = "E2E failed payment detail job";
    const failedJob = await saveAwaiting(failedTitle, 80_000, 4_200);
    expect(await repo.settleJobPayment(failedJob.id, "failed", [])).toBe(
      true,
    );
    const pendingTitle = "E2E awaiting payment detail job";
    const pendingJob = await saveAwaiting(pendingTitle, 60_000, 3_150);

    // 价格卡 = Card 根节点（app/ui/card.tsx 的 bg-card）里有 Job 价格标签的
    // 那张。这两种状态没有改价 / 取消入口（确认块里会再出现一次 Job 价格
    // 的标签，见下面「详情页：Job price、Service Fee、Total due 三行分开」），
    // 所以标签只在价格卡里：先断言卡恰好一张，再在卡里按行断言。
    const priceCard = (jobPriceLabel: string) =>
      page
        .locator("main .bg-card")
        .filter({ has: page.getByText(jobPriceLabel, { exact: true }) });
    // 价格卡的一行：标签和金额同在一个 flex 行里（app/ui/price-breakdown.tsx）。
    const rowAmount = (card: Locator, label: string) =>
      card.getByText(label, { exact: true }).locator("..");
    /** 三行依次是 Job 价格、Service Fee、合计，另断言整页没有 NZ$0.00。 */
    const expectPriceRows = async (
      labels: readonly [string, string, string],
      amounts: readonly [string, string, string],
    ) => {
      const card = priceCard(labels[0]);
      await expect(card).toHaveCount(1);
      await expect(card).toBeVisible();
      for (const [index, label] of labels.entries()) {
        await expect(rowAmount(card, label)).toContainText(amounts[index]!);
      }
      await expect(page.getByText("NZ$0.00")).toHaveCount(0);
    };

    // 支付失败（en）：合计标签写明「未扣款」。
    await page.goto(`/requester/jobs/${failedJob.id}`);
    await expect(
      page.getByRole("heading", { name: failedTitle }),
    ).toBeVisible();
    await expectPriceRows(
      ["Job price", "Service Fee", "Total (not charged)"],
      ["NZ$800.00", "NZ$42.00", "NZ$842.00"],
    );

    // 支付失败（zh-CN）：金额相同，合计标签「合计（未扣款）」。
    await switchLang(page, "zh-CN", `/requester/jobs/${failedJob.id}`);
    await expect(
      page.getByRole("heading", { name: failedTitle }),
    ).toBeVisible();
    await expectPriceRows(
      ["工单价格", "平台服务费", "合计（未扣款）"],
      ["NZ$800.00", "NZ$42.00", "NZ$842.00"],
    );

    // 待付款（zh-CN）：合计标签「合计（待付款）」。详情页对待付款的单不
    // 重定向，照常渲染。
    await page.goto(`/requester/jobs/${pendingJob.id}`);
    await expect(
      page.getByRole("heading", { name: pendingTitle }),
    ).toBeVisible();
    await expectPriceRows(
      ["工单价格", "平台服务费", "合计（待付款）"],
      ["NZ$600.00", "NZ$31.50", "NZ$631.50"],
    );

    // 待付款（en）：合计标签「Total due (awaiting payment)」。看完停在英文，
    // 不把语言偏好漏给后面的步骤。
    await switchLang(page, "en", `/requester/jobs/${pendingJob.id}`);
    await expectPriceRows(
      ["Job price", "Service Fee", "Total due (awaiting payment)"],
      ["NZ$600.00", "NZ$31.50", "NZ$631.50"],
    );
  });

  // #2809（UAT4 X8，票面 Browser check）：以 Organization 名义发布、还在
  // 等离线扣款 webhook 的单，详情页状态签是「Processing payment」、价格
  // 明细下方有扣款 info 提示，没有「Awaiting payment」状态签和 Pay now；
  // 不刷新页面，扣款确认后轮询把状态签换成「Waiting for a worker」、提示
  // 消失。e2e 跑生产构建、没有支付网关，UI 发布走不到：Org 单由
  // saveJobAwaitingPayment 直接落成 pendingPayment（requesterId 是演示
  // Organization、publishedBy 是 requester-1，与以 Organization 名义发布
  // 落库的字段一致），webhook 的推进用测试进程直调 confirmJobPayment
  // 代替（同 #1414 用例的付款恢复）。中间态在 iPhone 15（393×852）下
  // 断言。另一张个人 pendingPayment 单做回归：仍是「Awaiting payment」
  // 和 Pay now 链接，没有「Processing payment」。
  test("详情页：Organization 名义待扣款显示「Processing payment」并自动更新，个人待付款单不变（#2809）", async () => {
    const page = requesterPage!;
    const demoOrg = await demoOrganization();
    const preset = PRESET_CATEGORIES.find((c) => c.id === "general-repair");
    if (!preset) {
      throw new Error("PRESET_CATEGORIES 里没有 general-repair");
    }
    const saveAwaiting = (
      requesterId: string,
      title: string,
      publishedBy?: string,
    ) => {
      const start = new Date(Date.now() + 24 * 60 * 60 * 1000);
      return repo.saveJobAwaitingPayment(
        {
          requesterId,
          title,
          description: { text: "Awaiting payment.", lang: "en" },
          price: assertCents(12_000),
          timeWindow: {
            start,
            end: new Date(start.getTime() + 2 * 60 * 60 * 1000),
          },
          status: "open",
          publishedAt: new Date(),
          category: snapshotOf(preset),
          ...(publishedBy === undefined ? {} : { publishedBy }),
        },
        { price: assertCents(12_000), fee: assertCents(600) },
      );
    };
    const orgTitle = "E2E org charge processing job";
    const orgJob = await saveAwaiting(demoOrg.id, orgTitle, "requester-1");
    const personalTitle = "E2E personal awaiting payment job";
    const personalJob = await saveAwaiting("requester-1", personalTitle);

    const viewport = page.viewportSize();
    await page.setViewportSize({ width: 393, height: 852 });
    try {
      await page.goto(`/requester/jobs/${orgJob.id}`);
      await expect(page.getByRole("heading", { name: orgTitle })).toBeVisible();
      const processing = page.getByText("Processing payment", { exact: true });
      await expect(processing).toHaveCount(1);
      await expect(processing).toBeVisible();
      const notice = page.getByText(
        "Charging the Organization's payment method",
        { exact: true },
      );
      await expect(notice).toHaveCount(1);
      await expect(notice.locator("..")).toContainText(
        "We are charging the Organization's payment method. This page updates automatically — no need to refresh.",
      );
      await expect(
        page.getByText("Awaiting payment", { exact: true }),
      ).toHaveCount(0);
      await expect(page.getByRole("link", { name: "Pay now" })).toHaveCount(0);

      // 不刷新：页面里留个标记，状态推进后标记还在就说明没有整页重载。
      await page.evaluate(() => {
        (window as unknown as { __e2e2809?: boolean }).__e2e2809 = true;
      });
      await repo.setJobPaymentIntent(orgJob.id, "pi_e2e_2809");
      await marketplace().confirmJobPayment(orgJob.id, "pi_e2e_2809");
      const waiting = page.getByText("Waiting for a worker", { exact: true });
      await expect(waiting).toHaveCount(1);
      await expect(waiting).toBeVisible();
      await expect(processing).toHaveCount(0);
      await expect(notice).toHaveCount(0);
      expect(
        await page.evaluate(
          () => (window as unknown as { __e2e2809?: boolean }).__e2e2809,
        ),
      ).toBe(true);
    } finally {
      if (viewport) {
        await page.setViewportSize(viewport);
      }
    }

    // 个人待付款单（回归）：状态签仍是「Awaiting payment」，有 Pay now。
    await page.goto(`/requester/jobs/${personalJob.id}`);
    await expect(
      page.getByRole("heading", { name: personalTitle }),
    ).toBeVisible();
    const awaiting = page.getByText("Awaiting payment", { exact: true });
    await expect(awaiting).toHaveCount(1);
    await expect(awaiting).toBeVisible();
    await expect(page.getByRole("link", { name: "Pay now" })).toHaveAttribute(
      "href",
      `/requester/jobs/${personalJob.id}/pay`,
    );
    await expect(
      page.getByText("Processing payment", { exact: true }),
    ).toHaveCount(0);
    await expect(
      page.getByText("Charging the Organization's payment method", {
        exact: true,
      }),
    ).toHaveCount(0);

    // 收尾：Org 单已转 open，取消掉，不留在 Worker 的可抢列表里。
    await cancelE2eJob(demoOrg.id, orgJob.id);
  });

  // #3406（票面 Browser check）：个人待付款单付款成功回跳（?paid=1）、
  // webhook 还没到时，标题旁状态签与提示条都是「Confirming payment」，
  // 没有 Pay now；不刷新页面，webhook 到账后轮询把状态签换成「Waiting
  // for a worker」、提示消失。不带 ?paid=1 打开同一张待付款单仍是
  // 「Awaiting payment」和 Pay now。e2e 没有支付网关：单由
  // saveJobAwaitingPayment 直接落成 pendingPayment，webhook 用测试进程直调
  // confirmJobPayment 代替（同上面 #2809 的写法）。
  test("详情页：付款回跳后状态签与提示显示「Confirming payment」，到账后免刷新变「Waiting for a worker」（#3406）", async () => {
    const page = requesterPage!;
    const preset = PRESET_CATEGORIES.find((c) => c.id === "general-repair");
    if (!preset) {
      throw new Error("PRESET_CATEGORIES 里没有 general-repair");
    }
    const start = new Date(Date.now() + 24 * 60 * 60 * 1000);
    const title = "E2E payment return confirming job";
    const job = await repo.saveJobAwaitingPayment(
      {
        requesterId: "requester-1",
        title,
        description: { text: "Awaiting payment.", lang: "en" },
        price: assertCents(12_000),
        timeWindow: {
          start,
          end: new Date(start.getTime() + 2 * 60 * 60 * 1000),
        },
        status: "open",
        publishedAt: new Date(),
        category: snapshotOf(preset),
      },
      { price: assertCents(12_000), fee: assertCents(600) },
    );
    const intentId = `pi_e2e_3406_${job.id}`;
    await repo.setJobPaymentIntent(job.id, intentId);
    const heading = page.getByRole("heading", { level: 1 });

    // 不带 ?paid=1：状态签「Awaiting payment」，有 Pay now，没有确认中提示。
    await page.goto(`/requester/jobs/${job.id}`);
    await expect(heading).toContainText(title);
    const awaitingBadge = heading.getByText("Awaiting payment", {
      exact: true,
    });
    await expect(awaitingBadge).toHaveCount(1);
    await expect(awaitingBadge).toBeVisible();
    await expect(page.getByRole("link", { name: "Pay now" })).toHaveAttribute(
      "href",
      `/requester/jobs/${job.id}/pay`,
    );
    await expect(
      page.getByRole("status").filter({ hasText: "Confirming payment" }),
    ).toHaveCount(0);

    // 付款回跳先到（付款记录 pending）：状态签与提示条都是「Confirming
    // payment」，Pay now 收起。
    await page.goto(`/requester/jobs/${job.id}?paid=1`);
    const confirmingBadge = heading.getByText("Confirming payment", {
      exact: true,
    });
    await expect(confirmingBadge).toHaveCount(1);
    await expect(confirmingBadge).toBeVisible();
    const confirmingNotice = page
      .getByRole("status")
      .filter({ hasText: "Confirming payment" });
    await expect(confirmingNotice).toHaveCount(1);
    await expect(confirmingNotice).toBeVisible();
    await expect(page.getByRole("link", { name: "Pay now" })).toHaveCount(0);
    await expect(awaitingBadge).toHaveCount(0);

    // 不刷新：页面里留个标记，状态推进后标记还在就说明没有整页重载。
    await page.evaluate(() => {
      (window as unknown as { __e2e3406?: boolean }).__e2e3406 = true;
    });
    await marketplace().confirmJobPayment(job.id, intentId);
    const waitingBadge = heading.getByText("Waiting for a worker", {
      exact: true,
    });
    await expect(waitingBadge).toHaveCount(1);
    await expect(waitingBadge).toBeVisible();
    // 新状态签在且唯一之后再否定：确认中的状态签与提示都消失。
    await expect(confirmingBadge).toHaveCount(0);
    await expect(confirmingNotice).toHaveCount(0);
    await expect(page.getByRole("link", { name: "Pay now" })).toHaveCount(0);
    expect(
      await page.evaluate(
        () => (window as unknown as { __e2e3406?: boolean }).__e2e3406,
      ),
    ).toBe(true);

    // 收尾：单已转 open，取消掉，不留在 Worker 的可抢列表里。
    await cancelE2eJob("requester-1", job.id);
  });

  // #506：zh-CN 的金额与时间窗口按新西兰格式显示——年月日、24 小时制
  // 补零、紧凑范围符，金额 NZ$ 前缀两位小数。夹具的时间窗口是相对时间，
  // 断言格式而非具体值。断言完切回英文，不把语言偏好漏给后面的步骤
  // （同 #505 的写法）。
  test("列表页：zh-CN 的时间窗口 24 小时制补零、金额 NZ$ 前缀（#506）", async () => {
    const page = requesterPage!;
    await switchLang(page, "zh-CN", "/requester/jobs");
    const row = page
      .getByRole("table")
      .getByRole("row")
      .filter({ hasText: "E2E main flow job" });
    // 列顺序：标题、状态、时间窗口、工单价格、平台服务费。夹具按当前
    // 时刻起算，NZ 晚间跑会跨日（终点再带一次日期），正则两种都放行。
    await expect(row.getByRole("cell").nth(2)).toHaveText(
      /^\d{4}年\d{1,2}月\d{1,2}日 \d{2}:\d{2}–(\d{4}年\d{1,2}月\d{1,2}日 )?\d{2}:\d{2}$/,
    );
    await expect(row.getByRole("cell").nth(3)).toHaveText("NZ$120.00");

    // 切回英文：en 仍是 12 小时制 am/pm、半角逗号与空格范围符。
    await switchLang(page, "en", "/requester/jobs");
    await expect(
      page
        .getByRole("table")
        .getByRole("row")
        .filter({ hasText: "E2E main flow job" })
        .getByRole("cell")
        .nth(2),
    ).toHaveText(
      /^\d{1,2} [A-Z][a-z]{2} \d{4}, \d{1,2}:\d{2} [ap]m – (\d{1,2} [A-Z][a-z]{2} \d{4}, )?\d{1,2}:\d{2} [ap]m$/,
    );
  });

  test("详情页：Job price、Service Fee、Payment Fee、Total due 分行", async () => {
    const page = requesterPage!;
    await page.goto(`/requester/jobs/${jobId}`);
    await expect(
      page.getByRole("heading", { name: "E2E main flow job" }),
    ).toBeVisible();
    // Job price / Service Fee 的金额在改价/取消卡里还各出现一次（关闭的
    // 原生 <dialog> 也一直在 DOM 里，#394）：限定在价格明细的行内断言，
    // 行标签在 DOM 里先于确认框，用 .first() 取明细那行。
    await expect(
      page.getByText("Job price", { exact: true }).first().locator(".."),
    ).toContainText("NZ$120.00");
    await expect(
      page.getByText("Service Fee", { exact: true }).first().locator(".."),
    ).toContainText("NZ$6.00");
    // 支付手续费（#2994）：夹具发布即扣款（withInstantPayment），已入账
    // 的取账本首条 Payment Fee——120+6 的 2.7% 取 3.40 加固定 0.30 得
    // 3.70；价格明细行没有 role：从行文案向上找一行，断言同行金额。
    // #3020 起取消确认框（关闭的原生 <dialog> 一直在 DOM 里）也有
    // Payment Fee 行：同上面 Job price / Service Fee 用 .first() 取明细
    // 那行（价格区在改价/取消卡之前）。
    await expect(
      page.getByText("Payment Fee").first().locator(".."),
    ).toContainText("NZ$3.70");
    // 价格明细行没有 role：从「Total due」文案向上找一行，断言同行金额
    // （#2994 起合计按三项算：120 + 6 + 3.70 = 129.70）。
    await expect(page.getByText("Total due").locator("..")).toContainText(
      "NZ$129.70",
    );
  });

  // Grab 前的改价与取消（#394）：另建一张独立的 Job，改价 + 取消都会
  // 终结这张单，不能动主链路那张。e2e 跑生产构建、支付网关不可用，
  // 加价入口按门禁直接禁用（生产里加价走不到，Browser check 用开发
  // 服务补截图）。
  test("详情页：open 时改价与取消（#394）", async () => {
    const page = requesterPage!;
    const job = await publishE2eJob("requester-1", "E2E reprice job");
    await page.goto(`/requester/jobs/${job.id}`);
    await expect(
      page.getByRole("heading", { name: "E2E reprice job" }),
    ).toBeVisible();
    // open 的单才显示「改价或取消」卡：改价表单与取消入口都在。
    await expect(
      page.getByRole("heading", { name: "Change price or cancel" }),
    ).toBeVisible();
    await expect(page.getByLabel("New job price")).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Cancel job" }),
    ).toBeVisible();

    // 加价（高于原价 NZ$120）：网关不可用，提示加价未开放且提交禁用。
    await page.getByLabel("New job price").fill("150");
    await expect(
      page.getByText("the price can't be increased"),
    ).toBeVisible();
    await expect(page.getByRole("button", { name: "Update price" })).toBeDisabled();

    // 降价到 NZ$110：提交后 Job price / Service Fee / Total due 都按新价
    // 更新（fee = 生效全局费率 5% + $0 = NZ$5.50）。「Job price」「Service Fee」在
    // 取消确认框里也各出现一行，用 .first() 取价格明细里的那行。
    await page.getByLabel("New job price").fill("110");
    await page.getByRole("button", { name: "Update price" }).click();
    await expect(
      page.getByText("Job price", { exact: true }).first().locator(".."),
    ).toContainText("NZ$110.00");
    await expect(
      page.getByText("Service Fee", { exact: true }).first().locator(".."),
    ).toContainText("NZ$5.50");
    // 支付手续费不变（#2994、#3007）：价格区按这张单实际收取的支付手续
    // 费合计算，降价的差额退款不是 to PAYMENT_FEE 的「Payment Fee」分录
    //（D3 降价不退），仍是首付款那笔 NZ$3.70。合计 110 + 5.50 + 3.70 =
    // 119.20。
    await expect(
      page.getByText("Payment Fee", { exact: true }).first().locator(".."),
    ).toContainText("NZ$3.70");
    await expect(page.getByText("Total due").locator("..")).toContainText(
      "NZ$119.20",
    );

    // #3007 交叉核对：运营 Job 资金流水（finance）的收款合计是这张单
    // 所有成功付款的实付（120.00 + 6.00 + 3.70 = NZ$129.70，降价退款
    // 不动收款），详情页合计等于收款合计 − 退款合计 − 待派发（净实付
    // 129.70 − 0 − 10.50 = NZ$119.20）。#3427 起 Refunded 只计实际退
    // 成功：降价退款还没派发到网关，退款合计是 0、差额进「Refund
    // awaiting dispatch」单列。必须在下面取消之前比对：已退款的单详情
    // 页不再渲染 PriceBreakdown。
    const finance = await ledgerFinance(ledgerFinancePage!);
    await finance.goto(`/operator/jobs/${job.id}/ledger`);
    const decreaseTotals = ledgerTotalsCard(finance);
    const collected = await ledgerTotalsRowCents(decreaseTotals, "Collected");
    // 英文合计卡的退款行标签是全称「Refunded to requester」。
    const refunded = await ledgerTotalsRowCents(
      decreaseTotals,
      "Refunded to requester",
    );
    const awaiting = await ledgerTotalsRowCents(
      decreaseTotals,
      "Refund awaiting dispatch",
    );
    expect(collected).toBe(12_970);
    expect(refunded).toBe(0);
    expect(awaiting).toBe(1_050);
    expect(collected - refunded - awaiting).toBe(11_920);

    // 中英文都要覆盖（口径见 prep 的 sandcastle:decided 评论）：中文再
    // 断言价格区两行与合计卡的收款 / 退款，断言完切回英文（两个账号
    // 都切回，不把 zh-CN 漏给后面的用例）。
    await switchLang(page, "zh-CN", `/requester/jobs/${job.id}`);
    await expect(
      page.getByText("支付手续费", { exact: true }).first().locator(".."),
    ).toContainText("NZ$3.70");
    await expect(page.getByText("合计应付").locator("..")).toContainText(
      "NZ$119.20",
    );
    await switchLang(finance, "zh-CN", `/operator/jobs/${job.id}/ledger`);
    const zhTotals = ledgerTotalsCard(finance);
    expect(await ledgerTotalsRowCents(zhTotals, "收款合计")).toBe(12_970);
    // #3427：退款还没派发时退款合计 0、差额进「待派发」单列。
    expect(await ledgerTotalsRowCents(zhTotals, "退款合计")).toBe(0);
    expect(await ledgerTotalsRowCents(zhTotals, "待派发")).toBe(1_050);
    await switchLang(finance, "en", `/operator/jobs/${job.id}/ledger`);
    await switchLang(page, "en", `/requester/jobs/${job.id}`);

    // 取消：先出二次确认框（正文写明退款两行金额），确认后徽章变
    // Cancelled、退款金额显示出来、入口整块消失。
    await page.getByRole("button", { name: "Cancel job" }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toBeVisible();
    await expect(
      dialog.getByText("Cancelling will refund what you paid for this job:"),
    ).toBeVisible();
    await expect(dialog).toContainText("NZ$110.00");
    await expect(dialog).toContainText("NZ$5.50");
    await dialog.getByRole("button", { name: "Cancel job" }).click();
    // 等提交回合完成（退款卡只在 loader 重读到 cancelled 后出现），
    // 再断言徽章；这里过早 goto 会打断还没发出的提交 POST。网关退款要等
    // 调度推进派发，刚取消时显示「Refund processing」、不显示
    // 「Refunded」（#1875）。
    // #3702 起降过价的单还多一张「降价退款」卡（卡内也有 Refund
    // processing 行）：改按退款卡的 h2 定位，断言对象仍是同一张卡。
    await expect(
      page.getByRole("heading", { name: "Refund processing", exact: true }),
    ).toBeVisible();
    await expect(page.getByText("Refunded", { exact: true })).toHaveCount(0);
    await expectJobStatus(page, job.id, "Cancelled");
    const refundCard = page
      .getByRole("heading", { name: "Refund processing", exact: true })
      .locator("..");
    await expect(refundCard).toContainText("NZ$110.00");
    await expect(refundCard).toContainText("NZ$5.50");
    // 发布时金额卡（#695 拆 4d-4，#1412）：降过价的单照旧显示发布那一刻
    // 的 NZ$120.00 / NZ$6.00（付款记录的金额），退款区另列降价后的金额。
    // 按 h2 定位到这张卡、先断言唯一，再断言两行与卡内没有合计。
    const publishHeading = page.getByRole("heading", {
      name: "Amount at publish",
      exact: true,
    });
    await expect(publishHeading).toHaveCount(1);
    const publishCard = publishHeading.locator("..");
    await expect(
      publishCard.getByText("Job price", { exact: true }).locator(".."),
    ).toContainText("NZ$120.00");
    await expect(
      publishCard.getByText("Service Fee", { exact: true }).locator(".."),
    ).toContainText("NZ$6.00");
    await expect(publishCard.getByText("Total due")).toHaveCount(0);
    // 已取消的单一律不渲染 PriceBreakdown（#894，#783 的决定）：
    // 没有「Total due」合计（取消后服务费取账本净额会是 0，对不上）。
    await expect(page.getByText("Total due")).toHaveCount(0);
    await expect(page.getByLabel("New job price")).toHaveCount(0);
    await expect(
      page.getByRole("button", { name: "Cancel job" }),
    ).toHaveCount(0);

    // #1872：My jobs 列表这一行两格与详情页退款卡两行同口径——
    // 降过价的单显示取消时的价 NZ$110.00 与最后一条退款分录 NZ$5.50，
    // Service Fee 不是账本净额 NZ$0.00。
    await page.goto("/requester/jobs");
    const listRow = page
      .getByRole("table")
      .getByRole("row")
      .filter({ hasText: "E2E reprice job" });
    await expect(listRow.getByRole("cell").nth(1)).toContainText("Cancelled");
    await expect(listRow.getByRole("cell").nth(3)).toContainText("NZ$110.00");
    await expect(listRow.getByRole("cell").nth(4)).toContainText("NZ$5.50");
  });

  // 改价输入框随重读同步到新价（#3200 浏览器验收 ⚠️）：标签页 A 自己
  // 改过价（输入框里是手输的值），标签页 B 再降价后，A 取消拿到 409
  // 重读，输入框跟着价格卡显示 80.00，不再停在 A 早先手输的 100。
  // 价格变化导致取消落败的专用提示（#3324），中英文各一条。
  const PRICE_STALE_EN =
    "The price has changed, so the cancellation amounts may be different. Check the updated amounts and confirm again.";
  const PRICE_STALE_ZH =
    "价格已变化，取消的金额可能不同。请查看更新后的金额再确认。";
  test("详情页：标签页 A 改过价后被别处降价，409 重读后改价输入框显示新价（#3200）", async () => {
    const page = requesterPage!;
    const job = await publishE2eJob("requester-1", "E2E price input resync job");
    await login(page, REQUESTER_PHONE, `/requester/jobs/${job.id}`);
    const priceCard = page
      .getByText("Job price", { exact: true })
      .first()
      .locator("..");
    // 标签页 A 先自己降到 100（输入框里留的是手输的「100」）。
    await page.getByLabel("New job price").fill("100");
    await page.getByRole("button", { name: "Update price" }).click();
    await expect(priceCard).toContainText("NZ$100.00");
    await page.getByRole("button", { name: "Cancel job" }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toContainText("NZ$100.00");

    // 标签页 B 降到 80。
    const pageB = await page.context().newPage();
    await pageB.goto(`/requester/jobs/${job.id}`);
    await pageB.getByLabel("New job price").fill("80");
    await pageB.getByRole("button", { name: "Update price" }).click();
    await expect(
      pageB.getByText("Job price", { exact: true }).first().locator(".."),
    ).toContainText("NZ$80.00");
    await pageB.close();

    // A 按旧价确认 → 409 重读：价格卡与改价输入框都是 80.00。阶段没变、
    // 只有价格变了，提示用价格专用文案（#3324），不是泛指的 stale。
    await dialog.getByRole("button", { name: "Cancel job" }).click();
    await expect(page.getByRole("alert")).toHaveText(PRICE_STALE_EN);
    await expect(priceCard).toContainText("NZ$80.00");
    await expect(page.getByLabel("New job price")).toHaveValue("80.00");

    // 中文界面重复一遍（#3324 Browser check）：A 打开取消确认框（按
    // 80.00），B 降到 60，A 按旧价确认 → 中文价格专用文案。用完切回 en。
    const detailUrl = `/requester/jobs/${job.id}`;
    try {
      await switchLang(page, "zh-CN", detailUrl);
      await expect(
        page.getByRole("button", { name: "取消工单", exact: true }),
      ).toBeVisible({ timeout: 60_000 });
      await page.getByRole("button", { name: "取消工单", exact: true }).click();
      const zhDialog = page.getByRole("dialog");
      await expect(zhDialog).toContainText("NZ$80.00");
      const zhPageB = await page.context().newPage();
      await zhPageB.goto(detailUrl);
      await zhPageB.getByLabel("新的工单价格").fill("60");
      await zhPageB.getByRole("button", { name: "更新价格" }).click();
      await expect(
        zhPageB.getByText("工单价格", { exact: true }).first().locator(".."),
      ).toContainText("NZ$60.00");
      await zhPageB.close();
      await zhDialog.getByRole("button", { name: "取消工单" }).click();
      await expect(page.getByRole("alert")).toHaveText(PRICE_STALE_ZH);
      await expect(
        page.getByText("工单价格", { exact: true }).first().locator(".."),
      ).toContainText("NZ$60.00");
    } finally {
      await switchLang(page, "en", detailUrl);
      await expect(
        page.getByRole("button", { name: "Cancel job", exact: true }),
      ).toBeVisible({ timeout: 60_000 });
    }
  });

  // 先降价、后到的取消按确认价判 stale（#3200）：确认框按页面加载时的
  // 120.00 显示退款金额，另一个标签页把价格降到 80.00 后再确认，action
  // 比对 cancelPrice 与当前价不一致 → 409 重读，提示用价格专用文案
  //（#3324）；重读后按 80.00 确认才取消成功、按 80.00 退款。
  test("详情页：降价与取消先后执行，取消按新价重读（#3200）", async () => {
    const page = requesterPage!;
    const job = await publishE2eJob("requester-1", "E2E stale cancel job");
    // 单跑这条时 requesterPage 还没有会话（登录在链首的用例里），自己
    // 登一次（写法同上面 #2195 的中途重登）。
    await login(page, REQUESTER_PHONE, `/requester/jobs/${job.id}`);
    // 标签页 A：打开取消确认框（按 120.00 算的退款金额）。
    await page.getByRole("button", { name: "Cancel job" }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText("NZ$120.00");

    // 标签页 B（同一会话）：把价格降到 80.00。
    const pageB = await page.context().newPage();
    await pageB.goto(`/requester/jobs/${job.id}`);
    await pageB.getByLabel("New job price").fill("80");
    await pageB.getByRole("button", { name: "Update price" }).click();
    await expect(
      pageB.getByText("Job price", { exact: true }).first().locator(".."),
    ).toContainText("NZ$80.00");

    // 标签页 A 按旧价 120.00 确认：409 重读，Job 仍 open、价格 80.00，
    // 页面出现价格专用的重读提示（#3324：阶段没变、只有价格变了）。
    await dialog.getByRole("button", { name: "Cancel job" }).click();
    await expect(page.getByRole("alert")).toHaveText(PRICE_STALE_EN);
    // Requester 视角 open 的徽章文案（#159），不是 common.status.open。
    await expectJobStatus(page, job.id, "Waiting for a worker");
    await expect(
      page.getByText("Job price", { exact: true }).first().locator(".."),
    ).toContainText("NZ$80.00");
    await expect(page.getByLabel("New job price")).toHaveValue("80.00");
    await pageB.close();

    // 重读后重新确认：确认框按 80.00 算退款金额，确认后取消成功。
    await page.getByRole("button", { name: "Cancel job" }).click();
    const freshDialog = page.getByRole("dialog");
    await expect(freshDialog).toBeVisible();
    await expect(freshDialog).toContainText("NZ$80.00");
    await freshDialog.getByRole("button", { name: "Cancel job" }).click();
    // #3702 起降过价的单还多一张「降价退款」卡（卡内也有 Refund
    // processing 行）：改按退款卡的 h2 定位，断言对象仍是同一张卡。
    await expect(
      page.getByRole("heading", { name: "Refund processing", exact: true }),
    ).toBeVisible();
    await expectJobStatus(page, job.id, "Cancelled");
    const refundCard = page
      .getByRole("heading", { name: "Refund processing", exact: true })
      .locator("..");
    await expect(refundCard).toContainText("NZ$80.00");
  });

  // Core cancelJob 带 expected price（#3316）：页面确认框带回 cancelPrice
  // 且与当前价一致时，路由把确认价透传给 Core；价格没变照常取消。并发
  // 窗口（路由比价通过后、Core 读价前被降价 → 409 cancelStale）浏览器
  // 里造不出来，由路由测试「Core cancelJob 读价前被降价」覆盖。
  test("详情页：取消请求带确认价透传 Core，价格未变照常取消（#3316）", async () => {
    const page = requesterPage!;
    const job = await publishE2eJob("requester-1", "E2E expected price cancel job");
    await login(page, REQUESTER_PHONE, `/requester/jobs/${job.id}`);
    await page.getByRole("button", { name: "Cancel job" }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText("NZ$120.00");
    const cancelResponse = page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        response.url().includes(`/requester/jobs/${job.id}`),
    );
    await dialog.getByRole("button", { name: "Cancel job" }).click();
    const response = await cancelResponse;
    expect(response.request().postData()).toContain("cancelPrice=12000");
    expect(response.status()).not.toBe(409);
    await expect(
      page.getByText("Refund processing", { exact: true }),
    ).toBeVisible();
    await expectJobStatus(page, job.id, "Cancelled");
    await expect(page.getByText(PRICE_STALE_EN)).toHaveCount(0);
  });

  // 退款差额按终态显示（#2335 Browser check）：差额记录是终止状态，不会
  // 自动补退，Requester 详情页单独成「Refund shortfall」卡，写已退与差额
  // 两个金额，不再算进「Refund processing」。夹具发一张单、Grab 前取消
  //（账本三条退款分录，#2967 起含支付手续费那笔），直写网关结果：平台服务费全额退出（gateway_refunds），
  // 工单价格只退 NZ$80.00、差额 NZ$40.00（gateway_refunds +
  // gateway_refund_shortfalls，同派发封顶的写法）。先 zh-CN 再 English，
  // 结束时切回 English 不影响后面的用例。
  test("详情页：退款差额按终态显示「已退 X，差额 Y 不会自动退回」，不算处理中（#2335）", async () => {
    const page = requesterPage!;
    const job = await publishE2eJob("requester-1", "E2E refund shortfall job");
    await cancelE2eJob("requester-1", job.id);
    const entries = (await repo.listLedgerEntries()).filter(
      (entry) => entry.jobId === job.id,
    );
    const priceEntry = entries.find(
      (entry) => entry.memo === "Refund Secured Amount",
    );
    const feeEntry = entries.find((entry) => entry.memo === "Refund Service Fee");
    if (priceEntry === undefined || feeEntry === undefined) {
      throw new Error("取消后账本里缺工单价格 / 平台服务费的退款分录");
    }
    const paymentIntentId =
      (await repo.getJobPayment(job.id))?.paymentIntentId ?? "pi_e2e_2335";
    await repo.recordGatewayRefund({
      ledgerEntryId: feeEntry.id,
      jobId: job.id,
      paymentIntentId,
      amount: assertCents(feeEntry.amount),
      reference: "re_e2e_2335_fee",
    });
    await repo.recordGatewayRefund({
      ledgerEntryId: priceEntry.id,
      jobId: job.id,
      paymentIntentId,
      amount: assertCents(8000),
      reference: "re_e2e_2335_price",
    });
    // 支付手续费随整单退款一起退（ADR 0033，#2996）：这笔也全额退出，
    // 和平台服务费一样进「已退款」卡，不留在处理中。
    const paymentFeeEntry = entries.find(
      (entry) => entry.memo === "Refund Payment Fee",
    );
    if (paymentFeeEntry !== undefined) {
      await repo.recordGatewayRefund({
        ledgerEntryId: paymentFeeEntry.id,
        jobId: job.id,
        paymentIntentId,
        amount: assertCents(paymentFeeEntry.amount),
        reference: "re_e2e_2335_payment_fee",
      });
    }
    await repo.recordGatewayRefundShortfall({
      ledgerEntryId: priceEntry.id,
      jobId: job.id,
      paymentIntentId,
      entryAmount: assertCents(priceEntry.amount),
      refundedAmount: assertCents(8000),
      shortfall: assertCents(priceEntry.amount - 8000),
    });

    const detailPath = `/requester/jobs/${job.id}`;
    await page.goto(detailPath);
    if (page.url().includes("/login")) {
      await login(page, REQUESTER_PHONE, detailPath);
    }
    try {
      await switchLang(page, "zh-CN", detailPath);
      const zhHeading = page.getByRole("heading", {
        name: "退款差额",
        exact: true,
      });
      await expect(zhHeading).toHaveCount(1);
      const zhCard = zhHeading.locator("..");
      await expect(zhCard).toContainText("工单价格");
      await expect(zhCard).toContainText(
        "已退 NZ$80.00，差额 NZ$40.00 不会自动退回。",
      );
      await expect(page.getByText("退款处理中", { exact: true })).toHaveCount(0);
      // 平台服务费全额退出，进「已退款」卡。
      const zhRefunded = page.getByRole("heading", {
        name: "已退款",
        exact: true,
      });
      await expect(zhRefunded).toHaveCount(1);
      await expect(zhRefunded.locator("..")).toContainText("NZ$6.00");
      await expect(zhRefunded.locator("..")).not.toContainText("工单价格");
      // 有差额时「发布时金额」卡只列三项分项，不出「退款合计」（#3221）：
      // 差额不自动退回，合计会把它当成已退金额。
      const zhOriginal = page
        .getByRole("heading", { name: "发布时金额", exact: true })
        .locator("..");
      await expect(zhOriginal).toContainText("工单价格NZ$120.00");
      await expect(zhOriginal).toContainText("平台服务费NZ$6.00");
      await expect(zhOriginal).not.toContainText("退款合计");

      await switchLang(page, "en", detailPath);
      const enHeading = page.getByRole("heading", {
        name: "Refund shortfall",
        exact: true,
      });
      await expect(enHeading).toHaveCount(1);
      const enCard = enHeading.locator("..");
      await expect(enCard).toContainText("Job price");
      await expect(enCard).toContainText(
        "Refunded NZ$80.00; NZ$40.00 will not be refunded automatically.",
      );
      await expect(
        page.getByText("Refund processing", { exact: true }),
      ).toHaveCount(0);
      const enRefunded = page.getByRole("heading", {
        name: "Refunded",
        exact: true,
      });
      await expect(enRefunded).toHaveCount(1);
      await expect(enRefunded.locator("..")).toContainText("Service Fee");
      await expect(enRefunded.locator("..")).not.toContainText("Job price");
      const enOriginal = page
        .getByRole("heading", { name: "Amount at publish", exact: true })
        .locator("..");
      await expect(enOriginal).toContainText("Job priceNZ$120.00");
      await expect(enOriginal).toContainText("Service FeeNZ$6.00");
      await expect(enOriginal).not.toContainText("Refund total");
    } finally {
      await switchLang(page, "en", detailPath);
    }
  });

  // 网关外退款抵扣差额（#3127 REF-036，方案 A）：取消前有人在 Stripe 后台
  // 对该单的 PaymentIntent 退过款（gateway_refund_events.origin =
  // "external"，不挂在退款分录上），取消后派发按可退余额封顶，只退了剩
  // 下的部分、其余写成差额记录。succeeded 的网关外退款按退款卡行序
  //（Job price → Service Fee → Payment Fee）抵扣各行差额，算进「已退」；
  // pending / failed 的不抵（#2975 方案 A），页面与改前一致。夹具发三张
  // 单、Grab 前取消，直写网关结果（写法同上面 #2335）：
  // - 额度 NZ$115.00 正好覆盖两行差额（110 + 5）→ 三行全在「Refunded」；
  // - 额度 NZ$50.00 只够抵一部分 Job price → 已退 60、差额 60，Service
  //   Fee 差额 5 不动；
  // - 只有 pending + failed 的网关外退款 → 仍显示「已退 80，差额 40」。
  test("详情页：取消前已有网关外退款时，succeeded 的额度按行序抵扣差额算进已退，pending / failed 不抵（#3127）", async () => {
    const page = requesterPage!;
    const seedCancelledWithExternal = async (
      title: string,
      externals: readonly {
        refundId: string;
        amount: number;
        status: "succeeded" | "pending" | "failed";
      }[],
      priceRefunded: number,
      feeRefunded: number,
    ): Promise<string> => {
      const job = await publishE2eJob("requester-1", title);
      await cancelE2eJob("requester-1", job.id);
      const entries = (await repo.listLedgerEntries()).filter(
        (entry) => entry.jobId === job.id,
      );
      const priceEntry = entries.find(
        (entry) => entry.memo === "Refund Secured Amount",
      );
      const feeEntry = entries.find(
        (entry) => entry.memo === "Refund Service Fee",
      );
      const paymentFeeEntry = entries.find(
        (entry) => entry.memo === "Refund Payment Fee",
      );
      if (priceEntry === undefined || feeEntry === undefined) {
        throw new Error("取消后账本里缺工单价格 / 平台服务费的退款分录");
      }
      const paymentIntentId =
        (await repo.getJobPayment(job.id))?.paymentIntentId ??
        `pi_e2e_3127_${job.id}`;
      // 网关外退款发生在取消之前（事件时间取一小时前）
      const before = new Date(Date.now() - 60 * 60 * 1000);
      for (const external of externals) {
        await repo.recordGatewayRefundEvent({
          refundId: external.refundId,
          paymentIntentId,
          amount: assertCents(external.amount),
          origin: "external",
          status: external.status,
          at: before,
        });
      }
      for (const [entry, refunded, suffix] of [
        [priceEntry, priceRefunded, "price"],
        [feeEntry, feeRefunded, "fee"],
      ] as const) {
        const reference = `re_e2e_3127_${suffix}_${job.id}`;
        await repo.recordGatewayRefund({
          ledgerEntryId: entry.id,
          jobId: job.id,
          paymentIntentId,
          amount: assertCents(refunded),
          reference,
        });
        if (refunded < entry.amount) {
          await repo.recordGatewayRefundShortfall({
            ledgerEntryId: entry.id,
            jobId: job.id,
            paymentIntentId,
            entryAmount: assertCents(entry.amount),
            refundedAmount: assertCents(refunded),
            shortfall: assertCents(entry.amount - refunded),
          });
        }
      }
      if (paymentFeeEntry !== undefined) {
        await repo.recordGatewayRefund({
          ledgerEntryId: paymentFeeEntry.id,
          jobId: job.id,
          paymentIntentId,
          amount: assertCents(paymentFeeEntry.amount),
          reference: `re_e2e_3127_payment_fee_${job.id}`,
        });
      }
      return `/requester/jobs/${job.id}`;
    };
    const openDetail = async (detailPath: string) => {
      await page.goto(detailPath);
      if (page.url().includes("/login")) {
        await login(page, REQUESTER_PHONE, detailPath);
      }
      await switchLang(page, "en", detailPath);
    };
    const refundedCard = page
      .getByRole("heading", { name: "Refunded", exact: true })
      .locator("..");
    const shortfallHeading = page.getByRole("heading", {
      name: "Refund shortfall",
      exact: true,
    });
    const originalCard = page
      .getByRole("heading", { name: "Amount at publish", exact: true })
      .locator("..");

    // 1. 额度覆盖全部差额：三行都已退，合计 NZ$129.70，没有差额卡
    const coveredPath = await seedCancelledWithExternal(
      "E2E external refund covered job",
      [{ refundId: "re_e2e_3127_external_full", amount: 11500, status: "succeeded" }],
      1000,
      100,
    );
    await openDetail(coveredPath);
    await expect(
      page.getByRole("heading", { name: "Refunded", exact: true }),
    ).toHaveCount(1);
    await expect(refundedCard).toContainText("Job priceNZ$120.00");
    await expect(refundedCard).toContainText("Service FeeNZ$6.00");
    await expect(refundedCard).toContainText("Payment FeeNZ$3.70");
    await expect(refundedCard).toContainText("Refund totalNZ$129.70");
    await expect(shortfallHeading).toHaveCount(0);
    // 全退（差额都被抵扣）时「Amount at publish」卡照常显示退款合计（#3221）
    await expect(originalCard).toContainText("Refund totalNZ$129.70");
    const main = page.getByRole("main");
    await expect(main).not.toContainText("will not be refunded");
    await expect(main).not.toContainText("re_e2e_3127_external_full");

    // 2. 额度只够抵一部分 Job price：Job price 已退 60、差额 60，
    //    Service Fee 差额 5 不动
    const partialPath = await seedCancelledWithExternal(
      "E2E external refund partial job",
      [{ refundId: "re_e2e_3127_external_part", amount: 5000, status: "succeeded" }],
      1000,
      100,
    );
    await openDetail(partialPath);
    await expect(shortfallHeading).toHaveCount(1);
    const partialCard = shortfallHeading.locator("..");
    await expect(partialCard).toContainText(
      "Refunded NZ$60.00; NZ$60.00 will not be refunded automatically.",
    );
    await expect(partialCard).toContainText(
      "Refunded NZ$1.00; NZ$5.00 will not be refunded automatically.",
    );
    // 有差额：「Amount at publish」卡只列分项，不显示退款合计（#3221）
    await expect(originalCard).toContainText("Service FeeNZ$6.00");
    await expect(originalCard).not.toContainText("Refund total");

    // 3. 只有 pending / failed 的网关外退款：与改前一致（#2975 方案 A）
    const pendingPath = await seedCancelledWithExternal(
      "E2E external refund pending job",
      [
        { refundId: "re_e2e_3127_external_pending", amount: 4000, status: "pending" },
        { refundId: "re_e2e_3127_external_failed", amount: 4000, status: "failed" },
      ],
      8000,
      600,
    );
    await openDetail(pendingPath);
    await expect(shortfallHeading).toHaveCount(1);
    await expect(shortfallHeading.locator("..")).toContainText(
      "Refunded NZ$80.00; NZ$40.00 will not be refunded automatically.",
    );
    await expect(refundedCard).toContainText("Service FeeNZ$6.00");
    await expect(refundedCard).not.toContainText("Job price");
  });

  // 网关外退款后取消的 Refunded 卡合计拆分（#3718，REF-035 方案 A，#3656
  // 拆 3 浏览器验收沉淀）：付款 120.00 / 6.00 / 3.70，取消前在 Stripe 后台
  // 网关外退了 50.00（succeeded），取消后平台只派发了 70.00 / 6.00 / 3.70
  //（Job price 差额 50.00 被网关外退款抵扣）→ 退款合计 129.70，合计下分
  // 「Refunded by platform」79.70 与「Refunded directly in Stripe」50.00
  // 两行；zh-CN 为「平台已退」「已在 Stripe 直接退回」。没有网关外退款的
  // 全退取消单不出现这两行。造数写法同上面 #3127 用例。
  test("详情页：网关外退款后取消，Refunded 卡合计下拆「平台已退」与「已在 Stripe 直接退回」两行，无网关外退款时不显示（#3718）", async () => {
    const page = requesterPage!;
    const seedCancelled = async (
      title: string,
      external: number,
      priceRefunded: number,
    ): Promise<string> => {
      const job = await publishE2eJob("requester-1", title);
      await cancelE2eJob("requester-1", job.id);
      const entries = (await repo.listLedgerEntries()).filter(
        (entry) => entry.jobId === job.id,
      );
      const priceEntry = entries.find(
        (entry) => entry.memo === "Refund Secured Amount",
      );
      const feeEntry = entries.find(
        (entry) => entry.memo === "Refund Service Fee",
      );
      const paymentFeeEntry = entries.find(
        (entry) => entry.memo === "Refund Payment Fee",
      );
      if (
        priceEntry === undefined ||
        feeEntry === undefined ||
        paymentFeeEntry === undefined
      ) {
        throw new Error("取消后账本里缺三项退款分录");
      }
      const paymentIntentId =
        (await repo.getJobPayment(job.id))?.paymentIntentId ??
        `pi_e2e_3718_${job.id}`;
      if (external > 0) {
        await repo.recordGatewayRefundEvent({
          refundId: `re_e2e_3718_external_${job.id}`,
          paymentIntentId,
          amount: assertCents(external),
          origin: "external",
          status: "succeeded",
          at: new Date(Date.now() - 60 * 60 * 1000),
        });
      }
      for (const [entry, refunded, suffix] of [
        [priceEntry, priceRefunded, "price"],
        [feeEntry, feeEntry.amount, "fee"],
        [paymentFeeEntry, paymentFeeEntry.amount, "payment_fee"],
      ] as const) {
        await repo.recordGatewayRefund({
          ledgerEntryId: entry.id,
          jobId: job.id,
          paymentIntentId,
          amount: assertCents(refunded),
          reference: `re_e2e_3718_${suffix}_${job.id}`,
        });
        if (refunded < entry.amount) {
          await repo.recordGatewayRefundShortfall({
            ledgerEntryId: entry.id,
            jobId: job.id,
            paymentIntentId,
            entryAmount: assertCents(entry.amount),
            refundedAmount: assertCents(refunded),
            shortfall: assertCents(entry.amount - refunded),
          });
        }
      }
      return `/requester/jobs/${job.id}`;
    };
    const openDetail = async (detailPath: string) => {
      await page.goto(detailPath);
      if (page.url().includes("/login")) {
        await login(page, REQUESTER_PHONE, detailPath);
      }
      await switchLang(page, "en", detailPath);
    };
    /** Refunded 卡里文案恰好为 label 的那一行（先断言存在且唯一）。 */
    const rowOf = async (card: Locator, label: string) => {
      const labelEl = card.getByText(label, { exact: true });
      await expect(labelEl).toHaveCount(1);
      return labelEl.locator("..");
    };

    const splitPath = await seedCancelled(
      "E2E external refund split job",
      5000,
      7000,
    );
    try {
      await openDetail(splitPath);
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
      await expect(
        await rowOf(card, "Refunded directly in Stripe"),
      ).toHaveText("Refunded directly in StripeNZ$50.00");
      await expect(
        page.getByRole("heading", { name: "Refund shortfall", exact: true }),
      ).toHaveCount(0);

      await switchLang(page, "zh-CN", splitPath);
      const zhHeading = page.getByRole("heading", {
        name: "已退款",
        exact: true,
      });
      await expect(zhHeading).toHaveCount(1);
      const zhCard = zhHeading.locator("..");
      await expect(await rowOf(zhCard, "退款合计")).toHaveText(
        "退款合计NZ$129.70",
      );
      await expect(await rowOf(zhCard, "平台已退")).toHaveText(
        "平台已退NZ$79.70",
      );
      await expect(await rowOf(zhCard, "已在 Stripe 直接退回")).toHaveText(
        "已在 Stripe 直接退回NZ$50.00",
      );
    } finally {
      await switchLang(page, "en", splitPath);
    }

    // 没有网关外退款的全退取消单：Refunded 卡存在且唯一，拆分两行为 0
    const plainPath = await seedCancelled(
      "E2E full refund no external job",
      0,
      12000,
    );
    await openDetail(plainPath);
    const plainHeading = page.getByRole("heading", {
      name: "Refunded",
      exact: true,
    });
    await expect(plainHeading).toHaveCount(1);
    const plainCard = plainHeading.locator("..");
    await expect(await rowOf(plainCard, "Refund total")).toHaveText(
      "Refund totalNZ$129.70",
    );
    await expect(
      plainCard.getByText("Refunded by platform", { exact: true }),
    ).toHaveCount(0);
    await expect(
      plainCard.getByText("Refunded directly in Stripe", { exact: true }),
    ).toHaveCount(0);
  });

  // Grab 后取消卡与开工后放弃提示的网关外退款抵扣（#3187 浏览器验收沉淀，
  // 同上面 #3127 的退款卡口径）：派发按可退余额封顶只退了 NZ$10.00 / 13.00、
  // 其余写成差额记录时，同一 PI 上 origin=external 的 succeeded 退款按行
  // 抵扣成「已退」，封顶到该行差额；pending / failed 不抵。Grab 后取消
  // 与开工后放弃各用现建 Worker（withdrawn Assignment 不弄脏 worker-1）。
  test("详情页：Grab 后取消卡与开工后放弃提示同样用网关外 succeeded 退款抵扣差额，pending / failed 不抵（#3187）", async () => {
    const page = requesterPage!;
    const openDetail = async (detailPath: string) => {
      await page.goto(detailPath);
      if (page.url().includes("/login")) {
        await login(page, REQUESTER_PHONE, detailPath);
      }
      await switchLang(page, "en", detailPath);
    };
    // 给一条退款分录造「派发只退 refunded、其余写差额」的网关记录
    const seedShortfall = async (
      jobId: string,
      memo: string,
      refunded: number,
      suffix: string,
    ): Promise<{ paymentIntentId: string; entryAmount: number }> => {
      const entry = (await repo.listLedgerEntries()).find(
        (candidate) => candidate.jobId === jobId && candidate.memo === memo,
      );
      if (entry === undefined) {
        throw new Error(`账本里缺 ${memo} 分录`);
      }
      const paymentIntentId =
        (await repo.getJobPayment(jobId))?.paymentIntentId ??
        `pi_e2e_3187_${suffix}_${jobId}`;
      await repo.recordGatewayRefund({
        ledgerEntryId: entry.id,
        jobId,
        paymentIntentId,
        amount: assertCents(refunded),
        reference: `re_e2e_3187_${suffix}_${jobId}`,
      });
      await repo.recordGatewayRefundShortfall({
        ledgerEntryId: entry.id,
        jobId,
        paymentIntentId,
        entryAmount: assertCents(entry.amount),
        refundedAmount: assertCents(refunded),
        shortfall: assertCents(entry.amount - refunded),
      });
      return { paymentIntentId, entryAmount: entry.amount };
    };
    const recordExternal = (
      refundId: string,
      paymentIntentId: string,
      amount: number,
      status: "succeeded" | "pending" | "failed",
    ) =>
      repo.recordGatewayRefundEvent({
        refundId,
        paymentIntentId,
        amount: assertCents(amount),
        origin: "external",
        status,
        at: new Date(Date.now() - 60 * 60 * 1000),
      });
    const main = page.getByRole("main");

    // 1. Grab 后取消卡（#1876 的两格 + 差额行）
    const cancelJob = await publishE2eJob(
      "requester-1",
      "E2E external refund post-grab cancel job",
    );
    const cancelGrabber = await repo.createUser({
      phone: "+64210031871",
      role: "worker",
    });
    await grab(cancelGrabber.id, cancelJob.id);
    await cancelE2eJob("requester-1", cancelJob.id);
    const cancelPath = `/requester/jobs/${cancelJob.id}`;
    const cancelSeed = await seedShortfall(cancelJob.id, "Refund", 1300, "cancel");
    expect(cancelSeed.entryAmount).toBe(12000);
    const cancelCard = page
      .getByText("Amounts after cancelling", { exact: true })
      .locator("..");

    // 1a. 只有 pending / failed 的网关外退款：与改前一致
    await recordExternal("re_e2e_3187_cancel_pending", cancelSeed.paymentIntentId, 10700, "pending");
    await recordExternal("re_e2e_3187_cancel_failed", cancelSeed.paymentIntentId, 10700, "failed");
    await openDetail(cancelPath);
    await expect(cancelCard).toContainText("Job price refundedNZ$13.00");
    await expect(cancelCard).toContainText(
      "Job price shortfall (will not be refunded automatically)NZ$107.00",
    );

    // 1b. succeeded 5000：已退 63，差额剩 57，两格之和仍是 120
    await recordExternal("re_e2e_3187_cancel_part", cancelSeed.paymentIntentId, 5000, "succeeded");
    await openDetail(cancelPath);
    await expect(cancelCard).toContainText("Job price refundedNZ$63.00");
    await expect(cancelCard).toContainText(
      "Job price shortfall (will not be refunded automatically)NZ$57.00",
    );

    // 1c. 再来 succeeded 20000（超过剩余差额）：封顶到该行，已退 120，没有差额行
    await recordExternal("re_e2e_3187_cancel_rest", cancelSeed.paymentIntentId, 20000, "succeeded");
    await openDetail(cancelPath);
    await expect(cancelCard).toContainText("Job price refundedNZ$120.00");
    await expect(cancelCard).not.toContainText("will not be refunded");
    await expect(main).not.toContainText("re_e2e_3187_cancel_rest");

    // 2. 开工后放弃提示（partial → refunded）
    const abandonJob = await publishE2eJobWithOpenWindow(
      "requester-1",
      "E2E external refund abandon after start job",
    );
    const abandonGrabber = await repo.createUser({
      phone: "+64210031872",
      role: "worker",
    });
    const abandonAssignment = await grab(abandonGrabber.id, abandonJob.id);
    await expect
      .poll(() => Date.now())
      .toBeGreaterThan(abandonJob.timeWindow.start.getTime());
    await abandon(abandonGrabber.id, abandonAssignment.id);
    const abandonPath = `/requester/jobs/${abandonJob.id}`;
    const abandonSeed = await seedShortfall(
      abandonJob.id,
      "Refund Secured Amount (Abandonment)",
      1000,
      "abandon",
    );
    expect(abandonSeed.entryAmount).toBe(12000);
    const partialHint = (refunded: string, shortfall: string) =>
      `The worker abandoned this job after the start time. ${refunded} of the job price has been refunded; ${shortfall} will not be refunded automatically. The Service Fee and the Payment Fee (NZ$3.70) are not refunded. You can re-publish it with the same details.`;

    // 2a. pending / failed 不抵：仍是 partial，已退 10、差额 110
    await recordExternal("re_e2e_3187_abandon_pending", abandonSeed.paymentIntentId, 11000, "pending");
    await recordExternal("re_e2e_3187_abandon_failed", abandonSeed.paymentIntentId, 11000, "failed");
    await openDetail(abandonPath);
    await expect(
      main.getByText(partialHint("NZ$10.00", "NZ$110.00"), { exact: true }),
    ).toBeVisible();

    // 2b. 部分抵扣：仍是 partial，已退 60、差额 60
    await recordExternal("re_e2e_3187_abandon_part", abandonSeed.paymentIntentId, 5000, "succeeded");
    await openDetail(abandonPath);
    await expect(
      main.getByText(partialHint("NZ$60.00", "NZ$60.00"), { exact: true }),
    ).toBeVisible();

    // 2c. 抵扣后差额为 0：恢复「已退回」文案
    await recordExternal("re_e2e_3187_abandon_rest", abandonSeed.paymentIntentId, 6000, "succeeded");
    await openDetail(abandonPath);
    await expect(
      main.getByText(
        "The worker abandoned this job after the start time. The job price has been refunded; the Service Fee and the Payment Fee (NZ$3.70) are not refunded. You can re-publish it with the same details.",
        { exact: true },
      ),
    ).toBeVisible();
    await expect(main).not.toContainText("will not be refunded");
  });

  // 按 Stripe 退款状态显示（#2946 Browser check）：有网关退款记录还不够，
  // 退款号在 gateway_refund_events 里最新状态是 pending 时金额全部留在
  // 「Refund processing」，不出现「Refunded」；同一退款号收到更晚的
  // succeeded 后刷新，金额进「Refunded」、处理中消失。夹具发一张单、Grab
  // 前取消，测试进程推进派发（外部服务桩记 gateway_refunds），再用和服务
  // 进程同一个 webhook 密钥签 refund.updated 发到真实路由。事件时间取
  // 派发之后（#2945 派发时可能已写过一条事件，守卫按时间先后覆盖）。
  // 补发通知（#2976）：advanceRefunds 的派发规则不接 notifier，pending
  // 期间通知列表没有本单的 jobRefunded；两笔退款逐笔确认，第一笔确认时
  // 另一笔还 pending 不发，第二笔确认后 webhook 补发恰好一条；同一批
  // succeeded 事件原样重放仍是一条。按完整文案计数（标题整套唯一）。
  test("详情页：网关退款 pending 显示「Refund processing」，succeeded 后才显示「Refunded」，并补发一条退款通知（#2946，#2976）", async () => {
    const page = requesterPage!;
    const jobTitle = "E2E gateway refund status job";
    const refundNotice = page.getByText(
      `Refund for job "${jobTitle}" has been issued to your original payment method and usually arrives within a few minutes to a few business days.`,
      { exact: true },
    );
    const job = await publishE2eJob("requester-1", jobTitle);
    await cancelE2eJob("requester-1", job.id);
    await advanceRefunds();
    const intentId = (await repo.getJobPayment(job.id))?.paymentIntentId;
    const records = (await repo.listGatewayRefunds()).filter(
      (record) => record.jobId === job.id,
    );
    if (intentId === undefined || records.length !== 3) {
      // 三笔：工单价格、平台服务费、支付手续费（#2967，派发候选自 #2966
      // 起 认 PAYMENT_FEE 出资的分录）。
      throw new Error("推进后这张单没有三笔网关退款记录");
    }
    const startedAt = Math.floor(Date.now() / 1000);
    const postStatus = async (
      status: string,
      created: number,
      targets: readonly (typeof records)[number][] = records,
    ) => {
      for (const record of targets) {
        expect(
          await postStripeWebhookEvent(page.request, {
            id: `evt_e2e_2946_${record.reference}_${status}`,
            type: "refund.updated",
            created,
            object: {
              id: record.reference,
              object: "refund",
              payment_intent: intentId,
              amount: record.amount,
              status,
              metadata: { ledgerEntryId: record.ledgerEntryId },
            },
          }),
        ).toBe(200);
      }
    };

    await postStatus("pending", startedAt + 60);
    const detailPath = `/requester/jobs/${job.id}`;
    await page.goto(detailPath);
    if (page.url().includes("/login")) {
      await login(page, REQUESTER_PHONE, detailPath);
    }
    const processing = page.getByRole("heading", {
      name: "Refund processing",
      exact: true,
    });
    await expect(processing).toHaveCount(1);
    await expect(processing.locator("..")).toContainText("NZ$120.00");
    await expect(processing.locator("..")).toContainText("NZ$6.00");
    await expect(
      page.getByRole("heading", { name: "Refunded", exact: true }),
    ).toHaveCount(0);
    // 发单方页面不出现退款号、PaymentIntent、状态原词（#1875）
    const main = page.getByRole("main");
    for (const internal of [records[0]!.reference, intentId, "pending"]) {
      await expect(main).not.toContainText(internal);
    }

    // pending 期间没有本单退款通知：先断言通知页已渲染，0 条才不是空过
    await page.goto("/requester/notifications");
    await expect(
      page.getByRole("heading", { name: "Notifications", exact: true }),
    ).toBeVisible();
    await expect(refundNotice).toHaveCount(0);

    // 逐笔确认（#2976）：前两笔确认时第三笔（#2967 起多了支付手续费）还
    // pending，不发；先等通知页标题可见，0 条才不是空过
    await postStatus("succeeded", startedAt + 120, records.slice(0, 2));
    await page.reload();
    await expect(
      page.getByRole("heading", { name: "Notifications", exact: true }),
    ).toBeVisible();
    await expect(refundNotice).toHaveCount(0);
    await postStatus("succeeded", startedAt + 120, [records[2]!]);
    await page.goto(detailPath);
    const refunded = page.getByRole("heading", {
      name: "Refunded",
      exact: true,
    });
    await expect(refunded).toHaveCount(1);
    await expect(refunded.locator("..")).toContainText("NZ$120.00");
    await expect(refunded.locator("..")).toContainText("NZ$6.00");
    await expect(
      page.getByRole("heading", { name: "Refund processing", exact: true }),
    ).toHaveCount(0);

    // 两笔都确认后补发恰好一条（#2976）；同一批事件重放不再发
    await page.goto("/requester/notifications");
    await expect(refundNotice).toHaveCount(1);
    await postStatus("succeeded", startedAt + 120);
    await page.reload();
    await expect(
      page.getByRole("heading", { name: "Notifications", exact: true }),
    ).toBeVisible();
    await expect(refundNotice).toHaveCount(1);

    // 断言完删掉这条通知：后面的铃铛用例（#654 / #837）要求 requester-1
    // 只有一条未读 jobGrabbed，翻页用例（#655）按通知总条数计数
    await pool.query(
      `delete from notifications
       where user_id = 'requester-1' and kind = 'jobRefunded'
         and params->>'jobId' = $1`,
      [job.id],
    );
  });

  // Price Change 的 Top-up 到账（#2039，#1987 拆 3/5，ADR 0018）：e2e 跑
  // 生产构建、不连 Stripe，从 UI 走不到补付；夹具直写库造 pending 的
  // Top-up 并补写 intent（同 marketplace.test.ts 的造法，不经
  // changeJobPrice——它目前还是加价立即生效），再用和服务进程同一个
  // STRIPE_WEBHOOK_SECRET（e2e/run.ts 显式给的 whsec_e2e）签名，从浏览器
  // 上下文 POST 到真实的 webhook 路由。
  test("Top-up 到账 webhook：带 topUpId 的 succeeded 改价记两笔、重放不重复记账，failed / canceled 什么都不动（#2039）", async () => {
    const page = requesterPage!;
    const postIntentEvent = (
      type: string,
      intentId: string,
      metadata: Record<string, string>,
      eventId: string,
      charged: { amount: number; currency: string } = {
        amount: 3265,
        currency: "nzd",
      },
    ) =>
      postStripeWebhookEvent(page.request, {
        id: eventId,
        type,
        object: {
          id: intentId,
          object: "payment_intent",
          // 实收三项合计 3000 + 150 + 115（#2964 起补付的 PI 收支付手续费）。
          // succeeded 按实收 amount_received 核对（SYS-041）：缺了会被
          // 判金额不符、Top-up 不生效。
          amount: charged.amount,
          amount_received: charged.amount,
          currency: charged.currency,
          customer: null,
          metadata,
        },
      });
    const ledgerOf = async (jobId: string) =>
      (await repo.listLedgerEntries())
        .filter((entry) => entry.jobId === jobId)
        .map((entry) => `${entry.memo}:${entry.amount}`);

    // 到账前：NZ$120 的单（fee NZ$6.00），pending Top-up 加价到 NZ$150
    //（差额 NZ$30、Service Fee NZ$1.50、支付手续费 NZ$1.15：3150 × 2.7%
    // 取整 85 加固定 30，#2964）。
    const job = await publishE2eJob("requester-1", "E2E top-up job");
    const topUp = await repo.savePendingTopUp({
      jobId: job.id,
      kind: "price_change",
      newPrice: assertCents(15000),
      amount: assertCents(3000),
      fee: assertCents(150),
      paymentFee: assertCents(115),
    });
    const intentId = `pi_e2etopup${Date.now()}`;
    await repo.setTopUpPaymentIntent(topUp.id, intentId);
    const ledgerBefore = await ledgerOf(job.id);
    await page.goto(`/requester/jobs/${job.id}`);
    await expect(
      page.getByText("Job price", { exact: true }).first().locator(".."),
    ).toContainText("NZ$120.00");

    // intent 一致但实收少 1 分 / 币种是 aud 的 succeeded（SYS-041，
    // #3630）：都回 200（不让 Stripe 重投），但 Top-up 仍 pending、Job
    // 价格不变、账本不多一行；详情页仍显示原价。
    const metadata = { jobId: job.id, topUpId: topUp.id };
    for (const [eventId, charged] of [
      ["evt_e2e_topup_short", { amount: 3264, currency: "nzd" }],
      ["evt_e2e_topup_aud", { amount: 3265, currency: "aud" }],
    ] as const) {
      expect(
        await postIntentEvent(
          "payment_intent.succeeded",
          intentId,
          metadata,
          eventId,
          charged,
        ),
      ).toBe(200);
    }
    expect(await ledgerOf(job.id)).toEqual(ledgerBefore);
    expect((await repo.getTopUp(topUp.id))?.status).toBe("pending");
    expect((await repo.getJob(job.id))?.price).toBe(12000);
    await page.reload();
    await expect(
      page.getByText("Job price", { exact: true }).first().locator(".."),
    ).toContainText("NZ$120.00");

    // 结构口径（SYS-039，#3630）：签名有效、是对象但缺 data（含 {}）
    // 按 ignored 回 200；体不是对象或不是 JSON 仍回 400。都不动账本。
    for (const body of [
      "{}",
      JSON.stringify({ type: "x" }),
      JSON.stringify({ type: "payment_intent.succeeded" }),
    ]) {
      expect(await postRawStripeWebhookBody(page.request, body)).toBe(200);
    }
    for (const body of ["[]", '"x"', "null", "42", "not json{"]) {
      expect(await postRawStripeWebhookBody(page.request, body)).toBe(400);
    }
    expect(await ledgerOf(job.id)).toEqual(ledgerBefore);

    // succeeded（带 topUpId）：200；Job 改成 NZ$150、账本多 Secured
    // Amount NZ$30、Service Fee NZ$1.50 与 Payment Fee NZ$1.15 三笔、
    // Top-up 转 applied。
    expect(
      await postIntentEvent(
        "payment_intent.succeeded",
        intentId,
        metadata,
        "evt_e2e_topup_succeeded",
      ),
    ).toBe(200);
    expect(await ledgerOf(job.id)).toEqual([
      ...ledgerBefore,
      "Secured Amount:3000",
      "Service Fee:150",
      "Payment Fee:115",
    ]);
    expect((await repo.getTopUp(topUp.id))?.status).toBe("applied");
    expect((await repo.getJob(job.id))?.price).toBe(15000);

    // 同一事件重放两次：两次都 200，账本仍只多那三笔。
    for (let i = 0; i < 2; i++) {
      expect(
        await postIntentEvent(
          "payment_intent.succeeded",
          intentId,
          metadata,
          "evt_e2e_topup_succeeded",
        ),
      ).toBe(200);
    }
    expect(await ledgerOf(job.id)).toEqual([
      ...ledgerBefore,
      "Secured Amount:3000",
      "Service Fee:150",
      "Payment Fee:115",
    ]);

    // Requester 详情页按新价显示：NZ$150.00，Service Fee 6.00 + 1.50。
    await page.goto(`/requester/jobs/${job.id}`);
    await expect(
      page.getByText("Job price", { exact: true }).first().locator(".."),
    ).toContainText("NZ$150.00");
    await expect(
      page.getByText("Service Fee", { exact: true }).first().locator(".."),
    ).toContainText("NZ$7.50");
    // 支付手续费（#3007）：价格区是首付款 NZ$3.70 与 Top-up 到账那笔
    // NZ$1.15 之和 NZ$4.85。合计 150 + 7.50 + 4.85 = 162.35。
    await expect(
      page.getByText("Payment Fee", { exact: true }).first().locator(".."),
    ).toContainText("NZ$4.85");
    await expect(page.getByText("Total due").locator("..")).toContainText(
      "NZ$162.35",
    );

    // #3007 交叉核对：详情页合计 = 发单方实付 = 运营资金流水（finance）
    // 的收款合计（首笔 PI 129.70 + 补付 PI 32.65 = NZ$162.35，无退款）。
    const finance = await ledgerFinance(ledgerFinancePage!);
    await finance.goto(`/operator/jobs/${job.id}/ledger`);
    const topUpTotals = ledgerTotalsCard(finance);
    const topUpCollected = await ledgerTotalsRowCents(
      topUpTotals,
      "Collected",
    );
    // 16 235 = 15000 + 750 + 485：与详情页三项合计逐分相等。
    expect(topUpCollected).toBe(16_235);

    // 中英文都要覆盖：中文再断言价格区两行、合计与合计卡的收款，断言完
    // 切回英文（两个账号都切回）。
    await switchLang(page, "zh-CN", `/requester/jobs/${job.id}`);
    await expect(
      page.getByText("支付手续费", { exact: true }).first().locator(".."),
    ).toContainText("NZ$4.85");
    await expect(page.getByText("合计应付").locator("..")).toContainText(
      "NZ$162.35",
    );
    await switchLang(finance, "zh-CN", `/operator/jobs/${job.id}/ledger`);
    expect(
      await ledgerTotalsRowCents(ledgerTotalsCard(finance), "收款合计"),
    ).toBe(16_235);
    await switchLang(finance, "en", `/operator/jobs/${job.id}/ledger`);
    await switchLang(page, "en", `/requester/jobs/${job.id}`);

    // 第二笔 pending Top-up 的 failed / canceled（带 topUpId）：都 200，
    // 不走 failJobPayment——Job 仍 open、价格不变，付款记录、账本、
    // Top-up 都不变。
    const second = await repo.savePendingTopUp({
      jobId: job.id,
      kind: "price_change",
      newPrice: assertCents(17000),
      amount: assertCents(2000),
      fee: assertCents(100),
    });
    const secondIntent = `pi_e2etopupfail${Date.now()}`;
    await repo.setTopUpPaymentIntent(second.id, secondIntent);
    const paymentBefore = await repo.getJobPayment(job.id);
    const ledgerAfterApply = await ledgerOf(job.id);
    for (const type of [
      "payment_intent.payment_failed",
      "payment_intent.canceled",
    ]) {
      expect(
        await postIntentEvent(
          type,
          secondIntent,
          { jobId: job.id, topUpId: second.id },
          `evt_e2e_topup_${type}`,
        ),
      ).toBe(200);
    }
    const jobAfter = await repo.getJob(job.id);
    expect(jobAfter?.status).toBe("open");
    expect(jobAfter?.price).toBe(15000);
    expect(await repo.getJobPayment(job.id)).toEqual(paymentBefore);
    expect(await ledgerOf(job.id)).toEqual(ledgerAfterApply);
    expect((await repo.getTopUp(second.id))?.status).toBe("pending");

    // 收尾：取消这张单，不让它留在 Worker 的可抢列表里影响后面的用例。
    await cancelE2eJob("requester-1", job.id);
  });

  // #3558（PAY-019 后续）：Stripe webhook 判付款失败时按事件类型写原因码，
  // 与超时对账共用 failureReasonForSettledIntent——payment_failed 写
  // card_declined、canceled 写 payment_canceled；事件体里的 object.status
  // 不参与。后到的事件、重放都不覆盖已有原因（含发布时写的
  // requires_action），账本 0 行。e2e 没有支付网关：待付款单由
  // saveJobAwaitingPayment 直接落库并补写 intent，事件用服务进程同一个
  // STRIPE_WEBHOOK_SECRET 签名、从浏览器上下文 POST 到真实路由。两种到达
  // 顺序（webhook / 对账先后）的 PG 测试在 app/db/postgres-repository.test.ts。
  test("Stripe 失败 webhook：payment_failed 记 card_declined、canceled 记 payment_canceled，后到与重放不覆盖、账本不动（#3558）", async () => {
    const page = requesterPage!;
    const preset = PRESET_CATEGORIES.find((c) => c.id === "general-repair");
    if (!preset) {
      throw new Error("PRESET_CATEGORIES 里没有 general-repair");
    }
    const awaitingJob = async (label: string) => {
      const start = new Date(Date.now() + 24 * 60 * 60 * 1000);
      const job = await repo.saveJobAwaitingPayment(
        {
          requesterId: "requester-1",
          title: `E2E webhook failure reason ${label}`,
          description: { text: "Awaiting payment.", lang: "en" },
          price: assertCents(12_000),
          timeWindow: {
            start,
            end: new Date(start.getTime() + 2 * 60 * 60 * 1000),
          },
          status: "open",
          publishedAt: new Date(),
          category: snapshotOf(preset),
        },
        { price: assertCents(12_000), fee: assertCents(600) },
      );
      const intentId = `pi_e2e_3558_${label}_${Date.now()}`;
      await repo.setJobPaymentIntent(job.id, intentId);
      return { job, intentId };
    };
    let eventSeq = 0;
    const postFailure = (type: string, jobId: string, intentId: string) => {
      eventSeq += 1;
      return postStripeWebhookEvent(page.request, {
        id: `evt_e2e_3558_${Date.now()}_${eventSeq}`,
        type,
        object: {
          id: intentId,
          object: "payment_intent",
          amount: 12_600,
          currency: "nzd",
          customer: "cus_e2e_3558",
          // 事件体不可信：故意写成别的状态，原因码仍按事件类型推导。
          status: "succeeded",
          metadata: { jobId },
        },
      });
    };
    const reasonOf = async (jobId: string) =>
      (await repo.getJobPayment(jobId))?.failureReason;
    const ledgerRowsOf = async (jobId: string) =>
      (await repo.listLedgerEntries()).filter((entry) => entry.jobId === jobId)
        .length;

    const canceled = await awaitingJob("canceled");
    const declined = await awaitingJob("declined");
    const presetReason = await awaitingJob("preset");
    // 发布时已判失败、写了 requires_action 的单（相当于对账 / 发布先到）。
    expect(
      await repo.settleJobPayment(
        presetReason.job.id,
        "failed",
        [],
        "requires_action",
      ),
    ).toBe(true);

    // 详情页先是「Awaiting payment」。
    const heading = page.getByRole("heading", { level: 1 });
    await page.goto(`/requester/jobs/${canceled.job.id}`);
    await expect(heading).toContainText(canceled.job.title);
    await expect(
      heading.getByText("Awaiting payment", { exact: true }),
    ).toBeVisible();

    // webhook 先到：两种失败事件各写各的码，Job 转支付失败。
    expect(
      await postFailure(
        "payment_intent.canceled",
        canceled.job.id,
        canceled.intentId,
      ),
    ).toBe(200);
    expect(
      await postFailure(
        "payment_intent.payment_failed",
        declined.job.id,
        declined.intentId,
      ),
    ).toBe(200);
    expect(await reasonOf(canceled.job.id)).toBe("payment_canceled");
    expect(await reasonOf(declined.job.id)).toBe("card_declined");
    expect((await repo.getJob(canceled.job.id))?.status).toBe("paymentFailed");
    expect((await repo.getJob(declined.job.id))?.status).toBe("paymentFailed");

    // 后到的另一类事件、同类重放、对已有 requires_action 的单发事件：都
    // 200，原因码不变。
    for (const [type, target] of [
      ["payment_intent.payment_failed", canceled],
      ["payment_intent.canceled", canceled],
      ["payment_intent.canceled", declined],
      ["payment_intent.canceled", presetReason],
      ["payment_intent.payment_failed", presetReason],
    ] as const) {
      expect(await postFailure(type, target.job.id, target.intentId)).toBe(
        200,
      );
    }
    expect(await reasonOf(canceled.job.id)).toBe("payment_canceled");
    expect(await reasonOf(declined.job.id)).toBe("card_declined");
    expect(await reasonOf(presetReason.job.id)).toBe("requires_action");
    for (const { job } of [canceled, declined, presetReason]) {
      expect(await ledgerRowsOf(job.id)).toBe(0);
    }

    // 页面：同一张单刷新后是「Payment failed」，合计行标「未扣款」。
    await page.goto(`/requester/jobs/${canceled.job.id}`);
    await expect(
      heading.getByText("Payment failed", { exact: true }),
    ).toBeVisible();
    await expect(page.getByText("Total (not charged)")).toBeVisible();

    // 断言完删掉判失败发给 requester-1 的通知：后面的铃铛用例（#654 /
    // #837）要求 requester-1 只有一条未读 jobGrabbed（同 #2130 的收尾）。
    await pool.query(
      `delete from notifications
       where user_id = 'requester-1' and params->>'jobId' = any($1)`,
      [[canceled.job.id, declined.job.id, presetReason.job.id]],
    );
  });

  // Stripe 退款事件（#2130，#1996 拆 5/6）：同上一条，用服务进程的
  // STRIPE_WEBHOOK_SECRET 签名，从浏览器上下文 POST 到真实的 webhook 路由。
  // 网关外（不带 ledgerEntryId）的 refund.created 计入已退金额，之后取消
  // 这张单、测试进程推进一次派发：桩只收到扣掉网关外退款后的余额。平台
  // 退款收到 refund.failed 后落 failed，再推进也不重发。不可信的事件体
  // 一律 200 且不写库。告警行（opsAlert）在服务进程的 stderr 里，由路由
  // 单测 app/routes/payments.stripe.webhook.test.ts 断言。
  test("Stripe 退款 webhook：网关外退款计入、派发按余额封顶，refund.failed 落 failed 不重发，不可信事件体不写库（#2130）", async () => {
    const page = requesterPage!;
    let eventSeq = 0;
    const postRefundEvent = (type: string, refund: unknown) => {
      eventSeq += 1;
      return postStripeWebhookEvent(page.request, {
        id: `evt_e2e_refund_${eventSeq}`,
        type,
        created: Math.floor(Date.now() / 1000),
        object: refund,
      });
    };
    const eventOf = async (refundId: string) =>
      (await repo.listGatewayRefundEvents()).find(
        (event) => event.refundId === refundId,
      );
    const stubRefundsFor = async (paymentIntent: string) =>
      (await stubRefundRequests()).filter(
        (refund) => refund.paymentIntent === paymentIntent,
      );

    const job = await publishE2eJob("requester-1", "E2E gateway refund event job");
    const payment = await repo.getJobPayment(job.id);
    const intentId = payment?.paymentIntentId;
    if (payment === undefined || intentId === undefined) {
      throw new Error("publishE2eJob 之后没有这张单的 PaymentIntent");
    }
    // 可退余额按 PaymentIntent 实收（#2958）：#2959 起发布实收三项合计，
    // 封顶与派发随之按 price + fee + paymentFee（#2967 起账本退款分录
    // 含支付手续费那笔）。
    const paidTotal = payment.price + payment.fee + payment.paymentFee;

    // 网关外退款 NZ$50：200，记成 external / succeeded。
    const externalId = `re_e2eext${Date.now()}`;
    expect(
      await postRefundEvent("refund.created", {
        id: externalId,
        object: "refund",
        payment_intent: intentId,
        amount: 5000,
        status: "succeeded",
        metadata: {},
      }),
    ).toBe(200);
    expect(await eventOf(externalId)).toMatchObject({
      paymentIntentId: intentId,
      amount: 5000,
      origin: "external",
      status: "succeeded",
    });

    // 取消后推进一次：桩上这张单的退款合计 = 已付 − 网关外的 NZ$50，
    // 都带分录 id；再推一次不再发。
    await cancelE2eJob("requester-1", job.id);
    expect(await stubRefundsFor(intentId)).toEqual([]);
    await advanceRefunds();
    const dispatched = await stubRefundsFor(intentId);
    expect(dispatched.length).toBeGreaterThan(0);
    expect(dispatched.reduce((sum, refund) => sum + refund.amount, 0)).toBe(
      paidTotal - 5000,
    );
    expect(dispatched.every((refund) => refund.ledgerEntryId !== null)).toBe(
      true,
    );
    await advanceRefunds();
    expect(await stubRefundsFor(intentId)).toEqual(dispatched);

    // 平台发出的第一笔退款在网关上失败：refund.failed 200、落 failed /
    // platform；同一事件重放仍 200；再推进也不给这条分录重发。
    const platformRecord = (await repo.listGatewayRefunds()).find(
      (record) =>
        record.jobId === job.id &&
        record.ledgerEntryId === dispatched[0]!.ledgerEntryId,
    );
    if (platformRecord === undefined) {
      throw new Error("推进后 gateway_refunds 里没有第一笔退款的记录");
    }
    const failedRefund = {
      id: platformRecord.reference,
      object: "refund",
      payment_intent: intentId,
      amount: platformRecord.amount,
      status: "failed",
      metadata: { ledgerEntryId: platformRecord.ledgerEntryId },
    };
    for (let i = 0; i < 2; i++) {
      expect(await postRefundEvent("refund.failed", failedRefund)).toBe(200);
    }
    expect(await eventOf(platformRecord.reference)).toMatchObject({
      origin: "platform",
      status: "failed",
    });
    await advanceRefunds();
    expect(await stubRefundsFor(intentId)).toEqual(dispatched);

    // 不可信的事件体：退款号不是 re_ 开头、payment_intent 是对象、金额
    // 不是正整数、status 不在白名单、退款号带换行——都 200，不写库。
    const badIds = [
      "e2ebadprefix",
      "re_e2ebadintent",
      "re_e2ebadamount",
      "re_e2ebadstatus",
      "re_e2ebad\nline",
    ];
    const badBodies = [
      { id: badIds[0], payment_intent: intentId, amount: 100, status: "succeeded" },
      { id: badIds[1], payment_intent: { id: intentId }, amount: 100, status: "succeeded" },
      { id: badIds[2], payment_intent: intentId, amount: -100, status: "succeeded" },
      { id: badIds[3], payment_intent: intentId, amount: 100, status: "refunded" },
      { id: badIds[4], payment_intent: intentId, amount: 100, status: "failed" },
    ];
    for (const body of badBodies) {
      expect(await postRefundEvent("refund.created", body)).toBe(200);
    }
    const stored = (await repo.listGatewayRefundEvents()).map(
      (event) => event.refundId,
    );
    for (const id of badIds) {
      expect(stored).not.toContain(id);
    }
  });

  // 付款页 ?topUp= 补付分支（#2123，#1988 拆 1/3，ADR 0018 / 0004 / 0007）：
  // UI 加价走不到 pending Top-up（生产构建不连 Stripe，详情页加价被网关
  // 开关拦下），夹具直写库造 pending Top-up 并补写 intent（同上一条
  // #2039）。e2e 没放行收款，付款控件不渲染、显示「暂时无法付款」，但
  // 差额与 Service Fee 差额两行照常显示。之后几种挡不住的情况——不属于
  // 这张单、重复键、恶意值、Job 已不是 open——页面与 .data
  // 请求都 404。
  test("付款页 ?topUp=：pending Top-up 分开显示差额与 Service Fee，不可信的 topUp 一律 404（#2123）", async () => {
    const page = requesterPage!;
    const job = await publishE2eJob("requester-1", "E2E top-up pay job");
    const topUp = await repo.savePendingTopUp({
      jobId: job.id,
      kind: "price_change",
      newPrice: assertCents(15000),
      amount: assertCents(3000),
      fee: assertCents(150),
    });
    await repo.setTopUpPaymentIntent(topUp.id, `pi_e2etopuppay${Date.now()}`);
    const otherJob = await publishE2eJob("requester-1", "E2E top-up pay other job");
    const payPath = (jobId: string, query: string) =>
      `/requester/jobs/${jobId}/pay?${query}`;
    const expect404 = async (p: Page, jobId: string, query: string) => {
      const response = await p.goto(payPath(jobId, query));
      expect(response?.status(), query).toBe(404);
      await expect(
        p.getByRole("heading", { name: "Page not found" }),
      ).toBeVisible();
      const dataResponse = await p.request.get(
        `/requester/jobs/${jobId}/pay.data?${query}`,
        { maxRedirects: 0 },
      );
      expect(dataResponse.status(), `.data ${query}`).toBe(404);
    };

    // pending、属于这张 open 单、本人：标题「Pay the top-up」，差额
    // NZ$30.00 与 Service Fee 差额 NZ$1.50 各一行，下方一行加粗的「Total
    // due」是两者之和 NZ$31.50（#2812，= topUp.amount + topUp.fee），只有
    // 这一个合计行。
    const ok = await page.goto(payPath(job.id, `topUp=${topUp.id}`));
    expect(ok?.status()).toBe(200);
    await expect(
      page.getByRole("heading", { name: "Pay the top-up" }),
    ).toBeVisible();
    await expect(page).toHaveTitle("Pay the top-up · Worko");
    await expect(
      page.getByText("Top-up amount", { exact: true }).locator(".."),
    ).toContainText("NZ$30.00");
    await expect(
      page
        .getByText("Service Fee for the top-up", { exact: true })
        .locator(".."),
    ).toContainText("NZ$1.50");
    await expect(page.getByText("Total due", { exact: true })).toHaveCount(1);
    await expect(
      page.getByText("Total due", { exact: true }).locator(".."),
    ).toContainText("NZ$31.50");
    const okData = await page.request.get(
      `/requester/jobs/${job.id}/pay.data?topUp=${topUp.id}`,
    );
    expect(okData.status()).toBe(200);

    // 不属于这张单、重复键、各类恶意值：都 404。
    await expect404(page, otherJob.id, `topUp=${topUp.id}`);
    for (const query of [
      `topUp=${topUp.id}&topUp=${topUp.id}`,
      "topUp=",
      "topUp=%20%20",
      `topUp=${"a".repeat(2000)}`,
      "topUp=%2F%2Fevil.example",
      "topUp=%5Cevil",
      "topUp=javascript%3Aalert(1)%40evil",
      "topUp=%EF%BC%8Fevil",
      "topUp=%00%0A",
      "topUp=null",
      "topUp=undefined",
    ]) {
      await expect404(page, job.id, query);
    }

    // Job 已不是 open（取消后）：同一笔 Top-up 也 404。
    await cancelE2eJob("requester-1", job.id);
    await expect404(page, job.id, `topUp=${topUp.id}`);
    await cancelE2eJob("requester-1", otherJob.id);
  });

  // 付款页核对补付还能不能付（#2125，#1988 拆 3/3）：加价 → 补付期间
  // 降价后，现价 + 差额 ≠ newPrice，付完会被 confirmTopUp 全额退回，付款页
  // 不下发付款要素、提示放弃后重新加价。降价走真实 changeJobPrice（不调
  // 网关），pending Top-up 仍直写库造（同上一条 #2123）。PI canceled / 金额
  // 对不上要网关返回真实 PI，e2e 不连 Stripe，由
  // app/routes/requester.jobs.$jobId.pay.test.ts 的 #2125 用例覆盖。
  test("付款页 ?topUp=：加价后补付期间降价，提示这笔补付已不能付款、不发起付款（#2125）", async () => {
    const page = requesterPage!;
    const job = await publishE2eJob("requester-1", "E2E stale top-up job");
    const topUp = await repo.savePendingTopUp({
      jobId: job.id,
      kind: "price_change",
      newPrice: assertCents(15000),
      amount: assertCents(3000),
      fee: assertCents(150),
    });
    await repo.setTopUpPaymentIntent(topUp.id, `pi_e2etopupstale${Date.now()}`);
    const payPath = `/requester/jobs/${job.id}/pay?topUp=${topUp.id}`;
    const staleTitle = page.getByText("This top-up can no longer be paid");

    // 降价前对得上：不出现「已不能付款」，只是 e2e 没放行收款。
    await page.goto(payPath);
    await expect(
      page.getByRole("heading", { name: "Pay the top-up" }),
    ).toBeVisible();
    await expect(
      page.getByText("Online payment is temporarily unavailable"),
    ).toBeVisible();
    await expect(staleTitle).toHaveCount(0);

    // 补付期间降价到 NZ$110：Top-up 仍 pending，110 + 30 ≠ 150。
    await changeE2eJobPrice("requester-1", job.id, 11000);
    expect((await repo.getTopUp(topUp.id))?.status).toBe("pending");

    // 付款页：差额两行照常，唯一一条提示让 Requester 放弃后重新加价；没有
    // 「暂时无法付款」「测试支付」、没有 Pay now 按钮。
    await page.goto(payPath);
    await expect(staleTitle).toBeVisible();
    await expect(
      page.getByText("Cancel this top-up, then change the price again."),
    ).toBeVisible();
    await expect(
      page.getByText("Top-up amount", { exact: true }).locator(".."),
    ).toContainText("NZ$30.00");
    await expect(
      page.getByText("Online payment is temporarily unavailable"),
    ).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Pay now" })).toHaveCount(0);
    const staleData = await page.request.get(
      `/requester/jobs/${job.id}/pay.data?topUp=${topUp.id}`,
    );
    expect(staleData.status()).toBe(200);
    expect(await staleData.text()).toContain('topUpStale",true');
    await fullPageScreenshot(
      page,
      "test-results/requester-pay-top-up-stale.png",
    );

    await cancelE2eJob("requester-1", job.id);
  });

  // 付款页 ?topUp= 的付款权限（#2352，#2172 拆 2/4，ADR 0010）：本场自建
  // Organization（requester-1 唯一 admin + 一个普通 Member）。Price
  // Change 补付 $120 → $150，新总额 = 150 + general-repair 跟随全局的 5% + $0
  // = NZ$157.50（15750 分），加支付手续费 455 后三项合计 16205（#2964）：
  // 没被授予额度、额度 16204 的 Member 页面与 .data 都 404（和其他门禁
  // 同一个 404）；额度 16205 的 Member、admin
  // 200。补付期间降过价（stale）时，admin 看到「已不能付款」，无额度
  // Member 仍是 404，不能从 stale 提示探出补付存在。Variation 补付不加
  // 额度门禁，无额度 Member 也能打开。网关 0 次调用（e2e 进程外的服务端
  // 网关看不到）由 app/routes/requester.jobs.$jobId.pay.test.ts 覆盖。
  test("付款页 ?topUp=：无额度或额度不够的 Member 打开 Price Change 补付 404，额度足够与 admin 200，Variation 任何 Member 可开（#2352）", async ({
    browser,
  }) => {
    const memberPhone = "+64210002352";
    await repo.createUser({
      phone: memberPhone,
      role: "requester",
      displayName: "E2E Top-up Member",
    });
    const member = (await repo.getUserByPhone(memberPhone))!;
    const organization = await seedE2eOrganization("E2E Top-up Permission Ltd");
    await repo.addOrganizationMember({
      orgId: organization.id,
      userId: member.id,
      role: "member",
    });
    const setLimit = (limit: number | null) =>
      repo.setOrganizationMemberPaymentLimit(
        organization.id,
        member.id,
        limit === null ? null : assertCents(limit),
      );

    const job = await publishE2eJob(organization.id, "E2E org top-up job");
    const topUp = await repo.savePendingTopUp({
      jobId: job.id,
      kind: "price_change",
      newPrice: assertCents(15000),
      amount: assertCents(3000),
      fee: assertCents(150),
    });
    await repo.setTopUpPaymentIntent(topUp.id, `pi_e2etopupperm${Date.now()}`);
    const variationJob = await publishE2eJob(
      organization.id,
      "E2E org variation top-up job",
    );
    // 专门的 Worker 来 Grab：用例结束时取消这张单，不能在 worker-1 的
    // 「我的工单」里留下取消的 Assignment（后面 #300 断言「已完成」为空）。
    const grabber = await repo.createUser({
      phone: "+64210023521",
      role: "worker",
    });
    const assignment = await grab(grabber.id, variationJob.id);
    const variationTopUp = await repo.savePendingTopUp({
      jobId: variationJob.id,
      kind: "variation",
      assignmentId: assignment.id,
      variationIndex: 0,
      amount: assertCents(2000),
      fee: assertCents(100),
    });
    await repo.setTopUpPaymentIntent(
      variationTopUp.id,
      `pi_e2etopuppermvar${Date.now()}`,
    );

    const priceChangeQuery = `topUp=${topUp.id}`;
    const expectStatus = async (
      p: Page,
      jobId: string,
      query: string,
      status: 200 | 404,
    ) => {
      const response = await p.goto(`/requester/jobs/${jobId}/pay?${query}`);
      expect(response?.status(), query).toBe(status);
      await expect(
        p.getByRole("heading", {
          name: status === 404 ? "Page not found" : "Pay the top-up",
        }),
      ).toBeVisible();
      const dataResponse = await p.request.get(
        `/requester/jobs/${jobId}/pay.data?${query}`,
        { maxRedirects: 0 },
      );
      expect(dataResponse.status(), `.data ${query}`).toBe(status);
    };

    const context = await browser.newContext({
      baseURL: process.env.E2E_BASE_URL,
    });
    const memberPage = await context.newPage();
    try {
      await login(memberPage, memberPhone, "/requester/jobs");

      // 没被授予额度：Price Change 404；Variation 200，差额两行照常。
      await setLimit(null);
      await expectStatus(memberPage, job.id, priceChangeQuery, 404);
      await expectStatus(
        memberPage,
        variationJob.id,
        `topUp=${variationTopUp.id}`,
        200,
      );
      await expect(
        memberPage.getByText("Top-up amount", { exact: true }).locator(".."),
      ).toContainText("NZ$20.00");

      // 额度差 1 分（16204）：404；恰好等于三项合计（16205，#2964：15750 + 支付手续费 15750 × 2.7% → 425 + 30）：200。
      await setLimit(16204);
      await expectStatus(memberPage, job.id, priceChangeQuery, 404);
      await setLimit(16205);
      await expectStatus(memberPage, job.id, priceChangeQuery, 200);
      await expect(
        memberPage.getByText("Top-up amount", { exact: true }).locator(".."),
      ).toContainText("NZ$30.00");

      // admin（requester-1）不限额：200。
      await expectStatus(requesterPage!, job.id, priceChangeQuery, 200);

      // 补付期间降价到 NZ$110（stale）：admin 看到「已不能付款」；无额度
      // Member 仍是 404。
      await changeE2eJobPrice(organization.id, job.id, 11000);
      expect((await repo.getTopUp(topUp.id))?.status).toBe("pending");
      await expectStatus(requesterPage!, job.id, priceChangeQuery, 200);
      await expect(
        requesterPage!.getByText("This top-up can no longer be paid"),
      ).toBeVisible();
      await setLimit(null);
      await expectStatus(memberPage, job.id, priceChangeQuery, 404);
    } finally {
      await context.close();
    }

    // Organization 单的 requesterId 是组织 id（Core 命令按它校验归属）。
    await cancelE2eJob(organization.id, job.id);
    await cancelE2eJob(organization.id, variationJob.id);
  });

  // 详情页待补付（#2124，#1988 拆 2/3，ADR 0018）：UI 加价走不到 pending
  // Top-up（生产构建不连 Stripe，加价被网关开关拦下，见上一条 #2123），
  // 夹具直写库造 pending Top-up 并补写 intent。pending 时价格明细仍是旧
  // 价，下方「Top-up pending」徽章 + 新价格 + 去付款页的链接；到账
  // （confirmTopUp，与 webhook 同一命令）后只剩新价格；Job 被 Grab 后
  // 即使库里还留着 pending 也不显示。否定断言前先断言价格元素唯一。
  test("详情页待补付：pending 显示旧价、徽章、新价格与付款链接，到账后只显示新价格，被 Grab 后不显示（#2124）", async () => {
    const page = requesterPage!;
    // 取消确认框（关着）里也有一行 Job price，只数可见的那一个。
    const jobPrice = () =>
      page
        .getByText("Job price", { exact: true })
        .filter({ visible: true })
        .locator("..");

    // pending：旧价 NZ$120.00 仍在明细里，徽章旁是新价格 NZ$150.00，
    // 链接指向这笔 Top-up 的付款页，点进去是补付分支。
    const job = await publishE2eJob("requester-1", "E2E top-up detail job");
    const topUp = await repo.savePendingTopUp({
      jobId: job.id,
      kind: "price_change",
      newPrice: assertCents(15000),
      amount: assertCents(3000),
      fee: assertCents(150),
    });
    const intentId = `pi_e2etopupdetail${Date.now()}`;
    await repo.setTopUpPaymentIntent(topUp.id, intentId);
    await page.goto(`/requester/jobs/${job.id}`);
    await expect(jobPrice()).toHaveCount(1);
    await expect(jobPrice()).toContainText("NZ$120.00");
    const badge = page.getByText("Top-up pending", { exact: true });
    await expect(badge).toBeVisible();
    await expect(badge.locator("..")).toContainText("NZ$150.00");
    const payLink = page.getByRole("link", { name: "Pay the top-up" });
    await expect(payLink).toHaveAttribute(
      "href",
      `/requester/jobs/${job.id}/pay?topUp=${topUp.id}`,
    );
    await payLink.click();
    await expect(page).toHaveURL(
      new RegExp(`/requester/jobs/${job.id}/pay\\?topUp=${topUp.id}$`),
    );
    await expect(
      page.getByRole("heading", { name: "Pay the top-up" }),
    ).toBeVisible();

    // 到账：Job 改成 NZ$150.00，徽章与付款链接都不在。
    await marketplace().confirmTopUp(topUp.id, intentId);
    await page.goto(`/requester/jobs/${job.id}`);
    await expect(jobPrice()).toHaveCount(1);
    await expect(jobPrice()).toContainText("NZ$150.00");
    await expect(page.getByText("Top-up pending", { exact: true })).toHaveCount(
      0,
    );
    await expect(
      page.getByRole("link", { name: "Pay the top-up" }),
    ).toHaveCount(0);

    // Job 不是 open：另一张单留着 pending Top-up 后被 Grab，详情页不显示
    // 待补付与付款链接。
    const grabbedJob = await publishE2eJob(
      "requester-1",
      "E2E top-up grabbed job",
    );
    await repo.savePendingTopUp({
      jobId: grabbedJob.id,
      kind: "price_change",
      newPrice: assertCents(15000),
      amount: assertCents(3000),
      fee: assertCents(150),
    });
    const grabber = await repo.createUser({
      phone: "+64210000084",
      role: "worker",
    });
    await grab(grabber.id, grabbedJob.id);
    await page.goto(`/requester/jobs/${grabbedJob.id}`);
    await expect(
      page
        .getByRole("heading", { level: 1 })
        .getByText("Worker assigned", { exact: true }),
    ).toBeVisible();
    await expect(jobPrice()).toHaveCount(1);
    await expect(jobPrice()).toContainText("NZ$120.00");
    await expect(page.getByText("Top-up pending", { exact: true })).toHaveCount(
      0,
    );
    await expect(
      page.getByRole("link", { name: "Pay the top-up" }),
    ).toHaveCount(0);
  });

  // 放弃补付（#2294，#1990 拆 2/5，ADR 0018）：夹具直写库造 pending
  // Top-up（同 #2124，UI 加价走不到）。不补写 intent：放弃时没有 PI 就
  // 不调网关、直接作废，e2e 的 Stripe 桩没有取消 PI 的路由。第一张单：
  // 「放弃补付」→ 确认框 → 确认，回详情页，徽章与付款链接都消失、价格
  // 仍是旧价、库里转 void。第二张单：加价后补付期间降价（110 + 30 ≠
  // 150），详情页不给付款链接，只有失效说明与「放弃补付」，zh-CN 同步。
  // 否定断言前先断言「放弃补付」按钮唯一。
  test("详情页放弃补付：确认后回详情页、待补付消失价格不变；补付期间降过价只给失效说明与放弃按钮，中英两套（#2294）", async () => {
    const page = requesterPage!;
    const jobPrice = () =>
      page
        .getByText("Job price", { exact: true })
        .filter({ visible: true })
        .locator("..");

    const job = await publishE2eJob("requester-1", "E2E abandon top-up job");
    const topUp = await repo.savePendingTopUp({
      jobId: job.id,
      kind: "price_change",
      newPrice: assertCents(15000),
      amount: assertCents(3000),
      fee: assertCents(150),
    });
    await page.goto(`/requester/jobs/${job.id}`);
    const abandon = page.getByRole("button", { name: "Abandon top-up" });
    await expect(abandon).toHaveCount(1);
    await expect(
      page.getByRole("link", { name: "Pay the top-up" }),
    ).toBeVisible();
    await expect(jobPrice()).toContainText("NZ$120.00");
    await abandon.click();
    const dialog = page.getByRole("dialog");
    await expect(
      dialog.getByRole("heading", { name: "Abandon this top-up?" }),
    ).toBeVisible();
    await expect(
      dialog.getByText(
        "This cancels the pending payment. The job stays at its current price.",
      ),
    ).toBeVisible();
    await dialog.getByRole("button", { name: "Abandon top-up" }).click();
    await expect(page.getByText("Top-up pending", { exact: true })).toHaveCount(
      0,
    );
    await expect(page).toHaveURL(new RegExp(`/requester/jobs/${job.id}$`));
    await expect(
      page.getByRole("link", { name: "Pay the top-up" }),
    ).toHaveCount(0);
    await expect(
      page.getByRole("button", { name: "Abandon top-up" }),
    ).toHaveCount(0);
    await expect(jobPrice()).toHaveCount(1);
    await expect(jobPrice()).toContainText("NZ$120.00");
    expect((await repo.getTopUp(topUp.id))?.status).toBe("void");
    expect((await repo.getJob(job.id))?.price).toBe(12000);

    // 失效的待补付：加价到 NZ$150 后降价到 NZ$110。
    const staleJob = await publishE2eJob(
      "requester-1",
      "E2E stale abandon top-up job",
    );
    const staleTopUp = await repo.savePendingTopUp({
      jobId: staleJob.id,
      kind: "price_change",
      newPrice: assertCents(15000),
      amount: assertCents(3000),
      fee: assertCents(150),
    });
    await changeE2eJobPrice("requester-1", staleJob.id, 11000);
    await page.goto(`/requester/jobs/${staleJob.id}`);
    await expect(
      page.getByRole("button", { name: "Abandon top-up" }),
    ).toHaveCount(1);
    await expect(
      page.getByText("The price has changed; this top-up no longer applies"),
    ).toBeVisible();
    await expect(page.getByText("Top-up pending", { exact: true })).toBeVisible();
    await expect(
      page.getByRole("link", { name: "Pay the top-up" }),
    ).toHaveCount(0);

    await switchLang(page, "zh-CN", `/requester/jobs/${staleJob.id}`);
    const abandonZh = page.getByRole("button", { name: "放弃补付" });
    await expect(abandonZh).toHaveCount(1);
    await expect(page.getByText("价格已变，这笔补付已失效")).toBeVisible();
    await expect(page.getByRole("link", { name: "去付款" })).toHaveCount(0);
    await fullPageScreenshot(
      page,
      "test-results/requester-detail-top-up-stale-zh.png",
    );
    // 中文界面放弃这笔失效的补付：回详情页，待补付消失，价格仍是降价后的。
    await abandonZh.click();
    await page
      .getByRole("dialog")
      .getByRole("button", { name: "放弃补付" })
      .click();
    await expect(page.getByText("待补付", { exact: true })).toHaveCount(0);
    await expect(page.getByText("价格已变，这笔补付已失效")).toHaveCount(0);
    expect((await repo.getTopUp(staleTopUp.id))?.status).toBe("void");
    await switchLang(page, "en", `/requester/jobs/${staleJob.id}`);
    // 这张单降过价，#3702 起降价退款卡也有一行 Job price：.first() 取
    // 价格明细那行（价格区在降价退款卡之前）。
    await expect(
      page.getByText("Job price", { exact: true }).first().locator(".."),
    ).toContainText("NZ$110.00");

    await cancelE2eJob("requester-1", job.id);
    await cancelE2eJob("requester-1", staleJob.id);
  });

  // webhook 抢先付款后再放弃补付（#3407，PAY-040，ADR 0018）：夹具直写库
  // 造 pending Price Change 补付并写 PI id（confirmTopUp 只认记录上的
  // intent），打开详情页点「放弃补付」弹出确认框后，后台用
  // confirmLateTopUp（与 webhook 同一命令）把这笔推进成 applied——价格
  // 120 → 150、账本多 Secured Amount 与 Service Fee 两笔。再点确认：
  // action 回 409，页面出现 role="alert" 的「无法放弃」提示，URL 仍是
  // 本详情页，价格与账本不再变动；中文界面同一流程用第二张单验文案。
  test("放弃补付时 webhook 已先付款：显示「这笔补付已经付款成功，无法放弃」提示、仍在本页、价格账本不变，中英两套（#3407）", async () => {
    const page = requesterPage!;
    const ledgerCount = async (jobId: string) =>
      (await repo.listLedgerEntries()).filter((e) => e.jobId === jobId)
        .length;
    const seedPaidAfterDialog = async (
      title: string,
      abandonName: string,
    ) => {
      const job = await publishE2eJob("requester-1", title);
      const topUp = await repo.savePendingTopUp({
        jobId: job.id,
        kind: "price_change",
        newPrice: assertCents(15000),
        amount: assertCents(3000),
        fee: assertCents(150),
      });
      const intentId = `pi_e2e3407${Date.now()}`;
      await repo.setTopUpPaymentIntent(topUp.id, intentId);
      await page.goto(`/requester/jobs/${job.id}`);
      const abandon = page.getByRole("button", { name: abandonName });
      await expect(abandon).toHaveCount(1);
      await abandon.click();
      const dialog = page.getByRole("dialog");
      await expect(dialog).toBeVisible();
      // 确认框开着时 webhook 先到：补付转 applied，价格与账本已变。
      await confirmLateTopUp(topUp.id, intentId);
      expect((await repo.getTopUp(topUp.id))?.status).toBe("applied");
      expect((await repo.getJob(job.id))?.price).toBe(15000);
      const ledgerAfterWebhook = await ledgerCount(job.id);
      const response = page.waitForResponse(
        (r) =>
          r.request().method() === "POST" &&
          new URL(r.url()).pathname.startsWith(`/requester/jobs/${job.id}`),
      );
      await dialog.getByRole("button", { name: abandonName }).click();
      expect((await response).status()).toBe(409);
      return { job, topUp, ledgerAfterWebhook };
    };

    const en = await seedPaidAfterDialog(
      "E2E abandon top-up already paid job",
      "Abandon top-up",
    );
    await expect(
      page.getByRole("alert").filter({
        hasText:
          "This top-up has already been paid, so it can no longer be abandoned",
      }),
    ).toBeVisible();
    await expect(page).toHaveURL(new RegExp(`/requester/jobs/${en.job.id}$`));
    expect((await repo.getTopUp(en.topUp.id))?.status).toBe("applied");
    expect((await repo.getJob(en.job.id))?.price).toBe(15000);
    expect(await ledgerCount(en.job.id)).toBe(en.ledgerAfterWebhook);

    await switchLang(page, "zh-CN", "/requester/jobs");
    const zh = await seedPaidAfterDialog(
      "E2E abandon top-up already paid zh job",
      "放弃补付",
    );
    await expect(
      page
        .getByRole("alert")
        .filter({ hasText: "这笔补付已经付款成功，无法放弃" }),
    ).toBeVisible();
    await expect(page).toHaveURL(new RegExp(`/requester/jobs/${zh.job.id}$`));
    expect((await repo.getJob(zh.job.id))?.price).toBe(15000);
    expect(await ledgerCount(zh.job.id)).toBe(zh.ledgerAfterWebhook);
    await switchLang(page, "en", "/requester/jobs");

    await cancelE2eJob("requester-1", en.job.id);
    await cancelE2eJob("requester-1", zh.job.id);
  });

  // 生效后退满的补付按「已生效」认（#3780，VAR-015，ADR 0018）：#3781 /
  // #3782 会把退满的补付标成 refunded（markTopUpRefunded 只改状态与
  // updated_at，applied_at 原样保留）。同上一条的流程，确认框开着时
  // 补付先生效、再被标成 refunded：再点确认仍回 409「无法放弃」。运营
  // 资金流水里这笔补付的行（收款、服务费两行）在 refunded 前后完全相同（时间取 applied_at，
  // 不随 updated_at 变成退款时刻、不变回首付行）。反面：补付没生效就被
  // 退回（applied_at 为空）的，放弃照旧 302 回本页、不出提示。
  test("生效后退满（refunded）的补付：放弃仍提示「无法放弃」，运营流水补付行前后不变；未生效就退回的照旧回本页（#3780）", async () => {
    const page = requesterPage!;
    // 整条主链路跑时前面的步骤已登录；单跑本条（--grep "#3780"）时补登。
    await page.goto("/requester/jobs");
    if (new URL(page.url()).pathname === "/login") {
      await login(page, REQUESTER_PHONE, "/requester/jobs");
    }
    const abandonName = "Abandon top-up";
    const alreadyPaid =
      "This top-up has already been paid, so it can no longer be abandoned";
    const openAbandonDialog = async (jobId: string) => {
      await page.goto(`/requester/jobs/${jobId}`);
      const abandon = page.getByRole("button", { name: abandonName });
      await expect(abandon).toHaveCount(1);
      await abandon.click();
      const dialog = page.getByRole("dialog");
      await expect(dialog).toBeVisible();
      return dialog;
    };
    const confirmAbandon = async (jobId: string, dialog: Locator) => {
      const response = page.waitForResponse(
        (r) =>
          r.request().method() === "POST" &&
          new URL(r.url()).pathname.startsWith(`/requester/jobs/${jobId}`),
      );
      await dialog.getByRole("button", { name: abandonName }).click();
      return (await response).status();
    };

    const job = await publishE2eJob(
      "requester-1",
      "E2E abandon refunded top-up job",
    );
    const topUp = await repo.savePendingTopUp({
      jobId: job.id,
      kind: "price_change",
      newPrice: assertCents(15000),
      amount: assertCents(3000),
      fee: assertCents(150),
    });
    const intentId = `pi_e2e3780${Date.now()}`;
    await repo.setTopUpPaymentIntent(topUp.id, intentId);
    const dialog = await openAbandonDialog(job.id);
    await confirmLateTopUp(topUp.id, intentId);
    const applied = await repo.getTopUp(topUp.id);
    expect(applied?.status).toBe("applied");
    expect(applied?.appliedAt).toBeInstanceOf(Date);

    // 运营流水：先记下 applied 时整张表，补付三行带 Top-up 前缀。
    const finance = await ledgerFinance(ledgerFinancePage!);
    await finance.goto(`/operator/jobs/${job.id}/ledger`);
    const ledgerRows = finance.getByRole("table").locator("tbody tr");
    const topUpTypeCells = ledgerRows
      .locator("td:nth-child(2)")
      .filter({ hasText: /^Top-up · / });
    await expect(topUpTypeCells).toHaveText([
      "Top-up · Job Price",
      "Top-up · Service Fee",
    ]);
    await expect(
      ledgerRows.filter({ hasText: "Top-up · Job Price" }),
    ).toContainText("NZ$30.00");
    const rowsWhileApplied = await ledgerRows.allInnerTexts();

    // 退满：状态 refunded、applied_at 不变、updated_at 晚于 applied_at。
    expect(await repo.markTopUpRefunded(topUp.id, "re_e2e3780")).toBe(true);
    const refunded = await repo.getTopUp(topUp.id);
    expect(refunded?.status).toBe("refunded");
    expect(refunded?.appliedAt?.getTime()).toBe(applied!.appliedAt!.getTime());
    expect(refunded!.updatedAt.getTime()).toBeGreaterThan(
      applied!.appliedAt!.getTime(),
    );
    await finance.reload();
    await expect(topUpTypeCells).toHaveText([
      "Top-up · Job Price",
      "Top-up · Service Fee",
    ]);
    expect(await ledgerRows.allInnerTexts()).toEqual(rowsWhileApplied);

    // 发单方：确认框是 pending 时打开的，现在补付已退满，放弃仍 409。
    const ledgerBefore = (await repo.listLedgerEntries()).filter(
      (e) => e.jobId === job.id,
    ).length;
    expect(await confirmAbandon(job.id, dialog)).toBe(409);
    await expect(
      page.getByRole("alert").filter({ hasText: alreadyPaid }),
    ).toBeVisible();
    await expect(page).toHaveURL(new RegExp(`/requester/jobs/${job.id}$`));
    expect((await repo.getTopUp(topUp.id))?.status).toBe("refunded");
    expect((await repo.getJob(job.id))?.price).toBe(15000);
    expect(
      (await repo.listLedgerEntries()).filter((e) => e.jobId === job.id)
        .length,
    ).toBe(ledgerBefore);

    // 反面：pending 补付没生效就被退回（applied_at 为空），放弃照旧
    // 回本页：没有「无法放弃」提示、待补付消失、价格不变。
    const unappliedJob = await publishE2eJob(
      "requester-1",
      "E2E abandon unapplied refunded top-up job",
    );
    const unapplied = await repo.savePendingTopUp({
      jobId: unappliedJob.id,
      kind: "price_change",
      newPrice: assertCents(15000),
      amount: assertCents(3000),
      fee: assertCents(150),
    });
    await repo.setTopUpPaymentIntent(
      unapplied.id,
      `pi_e2e3780u${Date.now()}`,
    );
    const unappliedDialog = await openAbandonDialog(unappliedJob.id);
    expect(await repo.markTopUpRefunded(unapplied.id, "re_e2e3780u")).toBe(
      true,
    );
    expect((await repo.getTopUp(unapplied.id))?.appliedAt).toBeUndefined();
    // 回跳经单次 fetch 封装，状态码不固定；只要求不是 4xx / 5xx。
    expect(
      await confirmAbandon(unappliedJob.id, unappliedDialog),
    ).toBeLessThan(400);
    await expect(
      page.getByText("Top-up pending", { exact: true }).filter({
        visible: true,
      }),
    ).toHaveCount(0);
    await expect(page.getByText(alreadyPaid)).toHaveCount(0);
    await expect(page).toHaveURL(
      new RegExp(`/requester/jobs/${unappliedJob.id}$`),
    );
    expect((await repo.getJob(unappliedJob.id))?.price).toBe(12000);

    await cancelE2eJob("requester-1", job.id);
    await cancelE2eJob("requester-1", unappliedJob.id);
  });

  // 补付权限（#2353，#2172 拆 3/4，ADR 0010 / 0018）：Organization 单的
  // Price Change 待补付——admin（requester-1）看到「去付款」「放弃补付」，
  // 放弃确认框写明这笔待补付的金额（差额 NZ$30 + Service Fee NZ$1.50 =
  // NZ$31.50）；没被授予额度的普通 Member 仍看到待补付与金额，两个按钮
  // 换成一行提示，中英两套。pending Top-up 夹具直写库造（UI 加价被网关
  // 开关拦下走不到）。否定断言前先断言待补付区块存在且唯一。额度足够 /
  // 不够的 Member 只在路由单测里覆盖。
  test("Organization 待补付按付款权限显示：admin 有「去付款」「放弃补付」、确认框写金额，无额度 Member 只见提示，中英两套（#2353）", async ({
    browser,
  }) => {
    const organization = await seedE2eOrganization("E2E Top-up Permission Org Ltd");
    const member = await repo.createUser({
      phone: "+64210002353",
      role: "requester",
      displayName: "E2E Top-up Member",
    });
    await repo.addOrganizationMember({
      orgId: organization.id,
      userId: member.id,
      role: "member",
    });
    const orgJob = await publishE2eJob(
      organization.id,
      "E2E org top-up permission job",
    );
    const topUp = await repo.savePendingTopUp({
      jobId: orgJob.id,
      kind: "price_change",
      newPrice: assertCents(15000),
      amount: assertCents(3000),
      fee: assertCents(150),
    });
    const topUpBadge = (page: Page, label: string) =>
      page.getByText(label, { exact: true }).filter({ visible: true });

    // admin：区块唯一，两个按钮都在；确认框正文后跟金额行。
    const page = requesterPage!;
    await page.goto(`/requester/jobs/${orgJob.id}`);
    await expect(topUpBadge(page, "Top-up pending")).toHaveCount(1);
    await expect(topUpBadge(page, "Top-up pending").locator("..")).toContainText(
      "NZ$150.00",
    );
    await expect(
      page.getByRole("link", { name: "Pay the top-up" }),
    ).toBeVisible();
    const abandon = page.getByRole("button", { name: "Abandon top-up" });
    await expect(abandon).toHaveCount(1);
    await expect(
      page.getByText(
        "This top-up needs to be completed by a member with permission to pay",
      ),
    ).toHaveCount(0);
    await abandon.click();
    const dialog = page.getByRole("dialog");
    await expect(
      dialog.getByRole("heading", { name: "Abandon this top-up?" }),
    ).toBeVisible();
    await expect(
      dialog.getByText("Top-up amount (incl. Service Fee and Payment Fee)").locator(".."),
    ).toContainText("NZ$31.50");
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await expect(dialog).toHaveCount(0);

    await switchLang(page, "zh-CN", `/requester/jobs/${orgJob.id}`);
    await expect(topUpBadge(page, "待补付")).toHaveCount(1);
    await expect(page.getByRole("link", { name: "去付款" })).toBeVisible();
    const abandonZh = page.getByRole("button", { name: "放弃补付" });
    await expect(abandonZh).toHaveCount(1);
    await abandonZh.click();
    const dialogZh = page.getByRole("dialog");
    await expect(
      dialogZh.getByRole("heading", { name: "确定放弃这笔补付吗？" }),
    ).toBeVisible();
    await expect(
      dialogZh.getByText("待补付金额（含平台服务费和支付手续费）").locator(".."),
    ).toContainText("NZ$31.50");
    await dialogZh.getByRole("button", { name: "取消" }).click();
    await expect(dialogZh).toHaveCount(0);
    await switchLang(page, "en", `/requester/jobs/${orgJob.id}`);

    // 没有额度的 Member：区块与金额在，两个按钮都没有，换成一行提示。
    const context = await browser.newContext({
      baseURL: process.env.E2E_BASE_URL,
    });
    const memberPage = await context.newPage();
    try {
      await login(memberPage, "+64210002353", "/");
      await memberPage.goto(`/requester/jobs/${orgJob.id}`);
      await expect(topUpBadge(memberPage, "Top-up pending")).toHaveCount(1);
      await expect(
        topUpBadge(memberPage, "Top-up pending").locator(".."),
      ).toContainText("NZ$150.00");
      await expect(
        memberPage.getByText(
          "This top-up needs to be completed by a member with permission to pay",
        ),
      ).toBeVisible();
      await expect(
        memberPage.getByRole("link", { name: "Pay the top-up" }),
      ).toHaveCount(0);
      await expect(
        memberPage.getByRole("button", { name: "Abandon top-up" }),
      ).toHaveCount(0);

      await switchLang(memberPage, "zh-CN", `/requester/jobs/${orgJob.id}`);
      await expect(topUpBadge(memberPage, "待补付")).toHaveCount(1);
      await expect(
        memberPage.getByText("需要由有付款权限的成员完成补付"),
      ).toBeVisible();
      await expect(memberPage.getByRole("link", { name: "去付款" })).toHaveCount(
        0,
      );
      await expect(
        memberPage.getByRole("button", { name: "放弃补付" }),
      ).toHaveCount(0);
    } finally {
      await context.close();
    }
    expect((await repo.getTopUp(topUp.id))?.status).toBe("pending");

    await cancelE2eJob(organization.id, orgJob.id);
  });

  // 放弃补付场景 e2e（#2297，#1990 拆 5/5，ADR 0018）：照父票 Scenario 从
  // 「我的 Job」列表点进详情走完整场景（#2294 的用例是直接打开详情页，不
  // 走入口）。pending Top-up 夹具直写库造、不补写 intent（同 #2294：没有
  // PI 放弃就不调网关，e2e 的 Stripe 桩没有取消 PI 的路由）；UI 加价被
  // 网关开关拦下走不到 pending。按钮与文案的中英两套由 #2294 的用例覆盖，
  // 这里按场景断言入口、放弃前后与失效分支。
  test("放弃补付场景：从「我的 Job」点进待补付详情，放弃并确认后待补付与付款链接消失、价格仍是旧价（#2297）", async () => {
    const page = requesterPage!;
    const jobPrice = () =>
      page
        .getByText("Job price", { exact: true })
        .filter({ visible: true })
        .locator("..");

    const job = await publishE2eJob("requester-1", "E2E abandon scenario job");
    const topUp = await repo.savePendingTopUp({
      jobId: job.id,
      kind: "price_change",
      newPrice: assertCents(15000),
      amount: assertCents(3000),
      fee: assertCents(150),
    });

    // 入口：「我的 Job」列表这一行点标题链接进详情。
    await page.goto("/requester/jobs");
    const listRow = page
      .getByRole("table")
      .getByRole("row")
      .filter({ hasText: "E2E abandon scenario job" });
    await expect(listRow).toHaveCount(1);
    await listRow
      .getByRole("link", { name: "E2E abandon scenario job" })
      .click();
    await expect(page).toHaveURL(new RegExp(`/requester/jobs/${job.id}$`));

    // 场景第 1 步：旧价、「待补付」徽章旁的新价格、「去付款」与「放弃补付」都在。
    await expect(jobPrice()).toHaveCount(1);
    await expect(jobPrice()).toContainText("NZ$120.00");
    const badge = page.getByText("Top-up pending", { exact: true });
    await expect(badge).toBeVisible();
    await expect(badge.locator("..")).toContainText("NZ$150.00");
    await expect(
      page.getByRole("link", { name: "Pay the top-up" }),
    ).toBeVisible();
    const abandon = page.getByRole("button", { name: "Abandon top-up" });
    await expect(abandon).toHaveCount(1);

    // 场景第 2 步：放弃并确认后回详情页，「待补付」与付款链接消失，价格
    // 仍是旧价，库里转 void。
    await abandon.click();
    const dialog = page.getByRole("dialog");
    await expect(
      dialog.getByRole("heading", { name: "Abandon this top-up?" }),
    ).toBeVisible();
    await dialog.getByRole("button", { name: "Abandon top-up" }).click();
    await expect(page).toHaveURL(new RegExp(`/requester/jobs/${job.id}$`));
    await expect(page.getByText("Top-up pending", { exact: true })).toHaveCount(
      0,
    );
    await expect(
      page.getByRole("link", { name: "Pay the top-up" }),
    ).toHaveCount(0);
    await expect(
      page.getByRole("button", { name: "Abandon top-up" }),
    ).toHaveCount(0);
    await expect(jobPrice()).toHaveCount(1);
    await expect(jobPrice()).toContainText("NZ$120.00");
    expect((await repo.getTopUp(topUp.id))?.status).toBe("void");
    expect((await repo.getJob(job.id))?.price).toBe(12000);

    await cancelE2eJob("requester-1", job.id);
  });

  test("放弃补付场景：补付期间降过价的待补付显示失效、只能放弃，放弃后只显示当前价格（#2297）", async () => {
    const page = requesterPage!;

    // 加价到 NZ$150 的 pending Top-up，补付期间降价到 NZ$110：110 + 30 ≠ 150，
    // Top-up 仍 pending（降价不动它，由详情页按 stale 显示）。
    const job = await publishE2eJob("requester-1", "E2E stale scenario job");
    const topUp = await repo.savePendingTopUp({
      jobId: job.id,
      kind: "price_change",
      newPrice: assertCents(15000),
      amount: assertCents(3000),
      fee: assertCents(150),
    });
    await changeE2eJobPrice("requester-1", job.id, 11000);
    expect((await repo.getTopUp(topUp.id))?.status).toBe("pending");

    // 入口同上：「我的 Job」列表点进详情。
    await page.goto("/requester/jobs");
    const listRow = page
      .getByRole("table")
      .getByRole("row")
      .filter({ hasText: "E2E stale scenario job" });
    await expect(listRow).toHaveCount(1);
    await listRow.getByRole("link", { name: "E2E stale scenario job" }).click();
    await expect(page).toHaveURL(new RegExp(`/requester/jobs/${job.id}$`));

    // 场景第 3 步：不给「去付款」，只有失效说明与「放弃补付」。
    await expect(
      page.getByText("Top-up pending", { exact: true }),
    ).toBeVisible();
    await expect(
      page.getByText("The price has changed; this top-up no longer applies"),
    ).toBeVisible();
    await expect(
      page.getByRole("link", { name: "Pay the top-up" }),
    ).toHaveCount(0);
    const abandon = page.getByRole("button", { name: "Abandon top-up" });
    await expect(abandon).toHaveCount(1);

    // 放弃后恢复成只显示当前价格：徽章、失效说明、放弃按钮、付款链接都消失。
    await abandon.click();
    await page
      .getByRole("dialog")
      .getByRole("button", { name: "Abandon top-up" })
      .click();
    await expect(page).toHaveURL(new RegExp(`/requester/jobs/${job.id}$`));
    await expect(page.getByText("Top-up pending", { exact: true })).toHaveCount(
      0,
    );
    await expect(
      page.getByText("The price has changed; this top-up no longer applies"),
    ).toHaveCount(0);
    await expect(
      page.getByRole("button", { name: "Abandon top-up" }),
    ).toHaveCount(0);
    await expect(
      page.getByRole("link", { name: "Pay the top-up" }),
    ).toHaveCount(0);
    // 降过价的单（#3702）除价格卡外降价退款卡也有一行 Job price：
    // .first() 取价格明细那行（价格区在降价退款卡之前）。降价退款卡以
    // 外仍只有一行 Job price（原 toHaveCount(1) 的口径，失效补付的价格
    // 行不再出现）。
    const reductionCardJobPrice = page
      .getByRole("heading", { name: "Price reduction refunds", exact: true })
      .locator("..")
      .getByText("Job price", { exact: true });
    await expect(reductionCardJobPrice).toHaveCount(1);
    await expect(
      page.getByText("Job price", { exact: true }).filter({ visible: true }),
    ).toHaveCount(2);
    const detailJobPrice = page
      .getByText("Job price", { exact: true })
      .first()
      .locator("..");
    await expect(detailJobPrice).toBeVisible();
    await expect(detailJobPrice).toContainText("NZ$110.00");
    expect((await repo.getTopUp(topUp.id))?.status).toBe("void");
    expect((await repo.getJob(job.id))?.price).toBe(11000);

    await cancelE2eJob("requester-1", job.id);
  });

  // Grab 后取消（#632 / #782 / #784 / #893）：#784 起取消入口在 Assignment
  // 处于 grabbed / checkedIn 时也显示，这里走真实 UI（按钮 → 确认框 →
  // 提交）。详情页与列表页徽章都显示 Cancelled（不是 Withdrawn），
  // 详情页也不显示 Grab 前那套「Refunded」退款区——Grab 后 Service Fee
  // 不退（ADR 0004）；金额改由「取消后的金额」卡按账本显示（#893），
  // 不再渲染带 Total due 的 PriceBreakdown。
  test("Grab 后取消：取消入口与确认框写明金额，徽章显示 Cancelled、取消金额卡按账本显示（#782、#784、#893）", async () => {
    const page = requesterPage!;
    const job = await publishE2eJob("requester-1", "E2E post-grab cancel job");
    // 抢单用现建的 Worker（写法同下面的第二个 Requester）：withdrawn
    // Assignment 会进 Worker 的「已完成」列表，用共享的 worker-1 会
    // 弄脏后面「已完成是空状态」的断言（#300）。
    const grabber = await repo.createUser({
      phone: "+64210000098",
      role: "worker",
    });
    await grab(grabber.id, job.id);

    // 被 Grab 后（还没 Check-in）：取消入口在、改价表单不在；确认框是
    // Check-in 前的文案，退回整笔 Job 价格、Service Fee 不退，没签到
    // 就没有 Call-out Fee 行。
    await page.goto(`/requester/jobs/${job.id}`);
    await expect(
      page
        .getByRole("heading", { level: 1 })
        .getByText("Worker assigned", { exact: true }),
    ).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Cancel job" }),
    ).toBeVisible();
    await expect(page.getByLabel("New job price")).toHaveCount(0);
    await page.getByRole("button", { name: "Cancel job" }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toBeVisible();
    await expect(
      dialog.getByText(
        "The worker hasn't checked in yet. Cancelling will refund the job price held for this job; the Service Fee and Payment Fee are not refunded:",
      ),
    ).toBeVisible();
    await expect(dialog).toContainText("NZ$120.00");
    await expect(dialog).toContainText("NZ$6.00");
    await expect(dialog).not.toContainText("Call-out Fee");
    await dialog.getByRole("button", { name: "Cancel job" }).click();
    // 等提交回合完成（金额卡只在 loader 重读到 cancelled 后出现），
    // 再断言徽章；这里过早 goto 会打断还没发出的提交 POST。
    await expect(
      page.getByText("Amounts after cancelling", { exact: true }),
    ).toBeVisible();

    await expectJobStatus(page, job.id, "Cancelled");
    await expect(page.getByText("Refunded", { exact: true })).toHaveCount(0);
    // 取消金额卡（#893）：没 Check-in 就取消，Call-out Fee 为 0 不出行；
    // 退回整笔托管净额 NZ$120.00，Service Fee NZ$6.00 不退（#893 验收）。
    const cancelAmountsCard = page
      .getByText("Amounts after cancelling", { exact: true })
      .locator("..");
    // 网关退款还没派发（refund 调度没推进）：应退金额显示处理中行，
    // 不说「refunded」（#1876）。
    await expect(cancelAmountsCard).toContainText("Job price refund processing");
    await expect(cancelAmountsCard).not.toContainText("Job price refunded");
    await expect(cancelAmountsCard).toContainText("NZ$120.00");
    await expect(cancelAmountsCard).toContainText("Service Fee (not refunded)");
    await expect(cancelAmountsCard).toContainText("NZ$6.00");
    await expect(cancelAmountsCard).not.toContainText("Call-out Fee");
    // 发布时金额卡只给 Grab 前取消的单（#1412）：Grab 后取消不渲染。
    await expect(
      page.getByRole("heading", { name: "Amount at publish", exact: true }),
    ).toHaveCount(0);
    // 没有 PriceBreakdown：不显示「Total due」合计。
    await expect(page.getByText("Total due")).toHaveCount(0);
    // 「改价或取消」入口只在 open 的单上显示。
    await expect(
      page.getByRole("button", { name: "Cancel job" }),
    ).toHaveCount(0);

    // 列表页这一行的徽章也是 Cancelled（不是 Withdrawn）。
    await page.goto("/requester/jobs");
    const row = page.getByRole("row", { name: /E2E post-grab cancel job/ });
    await expect(row).toBeVisible();
    await expect(row.getByText("Cancelled", { exact: true })).toBeVisible();
    await expect(row.getByText("Withdrawn", { exact: true })).toHaveCount(0);
  });

  // Check-in 后取消（#2810，UAT R4 G6，票面 Browser check）：确认框正文
  // 按「这次实际要付的 Call-out Fee 是否大于 0」选，不再按「是否已签到」。
  // 窗口内带定位签到 → 写会付 Call-out Fee，Call-out Fee / 退回余额 /
  // Service Fee 不退三行；签到不带定位 → 写不付 Call-out Fee 的原因，只有
  // 退回全额与 Service Fee 不退两行，确认取消后取消金额卡与确认框一致。
  // 未签到的文案由上面的 Grab 后取消用例覆盖。现建 Worker 抢单（理由同上）。
  test("Check-in 后取消：确认框按实际 Call-out Fee 选文案，金额与取消后金额卡一致（#2810）", async () => {
    const page = requesterPage!;

    // 1. 窗口内带定位签到：会付 Call-out Fee，三行金额。
    const locatedJob = await publishE2eJobWithOpenWindow(
      "requester-1",
      "E2E cancel after located check-in",
    );
    const locatedWorker = await repo.createUser({
      phone: "+642100028100",
      role: "worker",
    });
    const locatedAssignment = await grab(locatedWorker.id, locatedJob.id);
    // Call-out Fee 只给签到时刻落在 Time Window 内的签到：等真实墙钟越过
    // start 再签到（同免责退出用例），不靠固定延时。
    await expect
      .poll(() => Date.now())
      .toBeGreaterThan(locatedJob.timeWindow.start.getTime());
    await checkIn(locatedWorker.id, locatedAssignment.id, {
      lat: -36.9151,
      lng: 174.8549,
      accuracyM: 25,
      capturedAt: new Date(),
    });
    await page.goto(`/requester/jobs/${locatedJob.id}`);
    await page.getByRole("button", { name: "Cancel job" }).click();
    const locatedDialog = page.getByRole("dialog");
    await expect(locatedDialog).toBeVisible();
    await expect(
      locatedDialog.getByText(
        "The worker has checked in within the Time Window with location. Cancelling will pay the Call-out Fee for the visit to the worker and refund the rest; the Service Fee and Payment Fee are not refunded:",
      ),
    ).toBeVisible();
    await expect(
      locatedDialog
        .getByText("Call-out Fee (paid to worker)", { exact: true })
        .locator(".."),
    ).toContainText("NZ$40.00");
    await expect(
      locatedDialog.getByText("Job price refunded", { exact: true }).locator(".."),
    ).toContainText("NZ$80.00");
    await expect(
      locatedDialog
        .getByText("Service Fee (not refunded)", { exact: true })
        .locator(".."),
    ).toContainText("NZ$6.00");
    // 只看不取消：关掉确认框，单子仍是 Worker assigned。
    await locatedDialog.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(locatedDialog).toBeHidden();

    // 2. 签到不带定位：不付 Call-out Fee，写明原因，退回全额。
    const unlocatedJob = await publishE2eJobWithOpenWindow(
      "requester-1",
      "E2E cancel after unlocated check-in",
    );
    const unlocatedWorker = await repo.createUser({
      phone: "+642100028101",
      role: "worker",
    });
    const unlocatedAssignment = await grab(unlocatedWorker.id, unlocatedJob.id);
    await expect
      .poll(() => Date.now())
      .toBeGreaterThan(unlocatedJob.timeWindow.start.getTime());
    await checkIn(unlocatedWorker.id, unlocatedAssignment.id);
    await page.goto(`/requester/jobs/${unlocatedJob.id}`);
    await page.getByRole("button", { name: "Cancel job" }).click();
    const unlocatedDialog = page.getByRole("dialog");
    await expect(unlocatedDialog).toBeVisible();
    await expect(
      unlocatedDialog.getByText(
        "The worker has checked in, but not within the Time Window with location, so no Call-out Fee applies. Cancelling will refund the job price held for this job; the Service Fee and Payment Fee are not refunded:",
      ),
    ).toBeVisible();
    await expect(unlocatedDialog).not.toContainText("Call-out Fee (paid to worker)");
    await expect(
      unlocatedDialog.getByText("Job price refunded", { exact: true }).locator(".."),
    ).toContainText("NZ$120.00");
    await expect(
      unlocatedDialog
        .getByText("Service Fee (not refunded)", { exact: true })
        .locator(".."),
    ).toContainText("NZ$6.00");

    // 3. 确认取消：取消金额卡与确认框一致——退回 NZ$120.00、Service Fee
    //    NZ$6.00 不退，没有 Call-out Fee 行。
    await unlocatedDialog.getByRole("button", { name: "Cancel job" }).click();
    const cancelAmountsCard = page
      .getByText("Amounts after cancelling", { exact: true })
      .locator("..");
    await expect(cancelAmountsCard).toBeVisible();
    await expectJobStatus(page, unlocatedJob.id, "Cancelled");
    await expect(cancelAmountsCard).toContainText("Job price refund processing");
    await expect(cancelAmountsCard).toContainText("NZ$120.00");
    await expect(cancelAmountsCard).toContainText("Service Fee (not refunded)");
    await expect(cancelAmountsCard).toContainText("NZ$6.00");
    await expect(cancelAmountsCard).not.toContainText("Call-out Fee");

    // 收尾：带定位那单也取消掉，不把在岗单留给后面的用例。先抹掉签到定位
    // 再取消：真付 Call-out Fee 会给现建 Worker 留一笔应付——Payout 页的
    // 「缺银行账户」名单按 worker-1 过滤断言（#3071），多一行不影响，
    // 这里只是少留杂数据。三行金额上面已经核对过。
    const stripped = await pool.query(
      "update assignments set check_in_lat = null, check_in_lng = null, check_in_accuracy_m = null, check_in_located_at = null where id = $1",
      [locatedAssignment.id],
    );
    expect(stripped.rowCount).toBe(1);
    await page.goto(`/requester/jobs/${locatedJob.id}`);
    await page.getByRole("button", { name: "Cancel job" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Cancel job" }).click();
    const locatedCard = page
      .getByText("Amounts after cancelling", { exact: true })
      .locator("..");
    await expect(locatedCard).toContainText("NZ$120.00");
    await expect(locatedCard).not.toContainText("Call-out Fee");
  });

  // No-show 后取消（#2602，票面 Browser check；ADR 0022）：Worker 被判
  // No-show（Assignment 转 withdrawn、写 noShowAt，Job 仍 grabbed）后，
  // 详情页的取消入口是 No-show 卡的「Cancel and refund in full」（#3445
  // 起唯一一枚，通用「Cancel job」随「改价或取消」卡一起隐藏）；确认框
  // 换成全额退款文案，Job 价格与 Service Fee 各一行（ADR 0004 分开展
  // 示）。确认后 Job 变 Cancelled、取消按钮消失，账本把 SECURED 与 FEE
  // 都退回 Requester。没有 No-show 种子数据：把 Time Window 挪到 2 小时
  // 前，跑一轮 noShowRule 造数据。
  test("No-show 后取消：确认框写明全额退款（Job 价格与 Service Fee 两行），取消后 Cancelled 且两笔都退（#2602）", async () => {
    const page = requesterPage!;
    const job = await publishE2eJob("requester-1", "E2E no-show cancel job");
    // 现建 Worker 抢单：withdrawn Assignment 会进 Worker 的「已完成」列表，
    // 不弄脏共享的 worker-1（同上面 Grab 后取消的用例）。
    const grabber = await repo.createUser({
      phone: "+64210002602",
      role: "worker",
    });
    const assignment = await grab(grabber.id, job.id);
    const moved = await pool.query(
      "update jobs set time_window_start = now() - interval '2 hours', time_window_end = now() + interval '3 hours' where id = $1",
      [job.id],
    );
    expect(moved.rowCount).toBe(1);
    await noShowRule({ repo: rawRepo, notifier: new FakeNotifier() })(
      new Date(),
    );
    const judged = await repo.getAssignment(assignment.id);
    expect(judged?.status).toBe("withdrawn");
    expect(judged?.noShowAt).toBeInstanceOf(Date);
    expect((await repo.getJob(job.id))?.status).toBe("grabbed");

    // 1. 已判 No-show 的单：取消入口在——#3445 起是 No-show 卡的
    //    「Cancel and refund in full」一枚（通用「Cancel job」只剩关闭
    //    确认框里那枚，不可见）。
    await page.goto(`/requester/jobs/${job.id}`);
    await expect(
      page
        .getByRole("button", { name: "Cancel job" })
        .filter({ visible: true }),
    ).toHaveCount(0);
    const refundButton = page.getByRole("button", {
      name: "Cancel and refund in full",
    });
    await expect(refundButton).toHaveCount(1);

    // 2. 确认框：全额退款正文，Job 价格与 Service Fee 两行退回金额。
    await refundButton.click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toBeVisible();
    await expect(
      dialog.getByText(
        "The worker was marked as a no-show. Cancelling will refund everything you paid for this job:",
      ),
    ).toBeVisible();
    await expect(
      dialog.getByText("Job price (refunded)", { exact: true }).locator(".."),
    ).toContainText("NZ$120.00");
    await expect(
      dialog.getByText("Service Fee (refunded)", { exact: true }).locator(".."),
    ).toContainText("NZ$6.00");
    await expect(dialog).not.toContainText("the Service Fee is not refunded");

    // 3. 确认取消：标题徽章变 Cancelled，取消入口消失。
    await dialog.getByRole("button", { name: "Cancel job" }).click();
    await expect(
      page
        .getByRole("heading", { level: 1 })
        .getByText("Cancelled", { exact: true }),
    ).toBeVisible();
    await expect(refundButton).toHaveCount(0);

    // 账本：SECURED、FEE 与 PAYMENT_FEE 各退一笔给 Requester，金额等于
    // 托管、服务费与支付手续费。
    expect((await repo.getJob(job.id))?.status).toBe("cancelled");
    const refunds = (await repo.listLedgerEntries())
      .filter((entry) => entry.jobId === job.id && entry.to === "REQUESTER:requester-1")
      .map((entry) => ({ from: entry.from, amount: entry.amount, memo: entry.memo }));
    expect(refunds).toEqual([
      { from: `SECURED:${job.id}`, amount: 12000, memo: "Refund Secured Amount" },
      { from: "FEE", amount: 600, memo: "Refund Service Fee" },
      // 退 Service Fee 时一并退支付手续费（#2967，ADR 0033 §6）：370。
      { from: "PAYMENT_FEE", amount: 370, memo: "Refund Payment Fee" },
    ]);
  });

  // 发单方详情页并发落败不再 500（#3134，G3 CAN-024、PCH-018，票面
  // Browser check）：页面里用 Promise.all 同时 POST 两个动钱操作，落败方
  // 回 409（重读后状态或价格已变 → cancelStale / conflict），不是「Something
  // went wrong」。谁赢取决于时序。No-show 段（CAN-024）两种时序都是「恰好
  // 一个成功、一个 409」（#3828）：取消先完成 → 重新放出时单已 Cancelled，
  // 409；重新放出先完成 → 取消带期望状态 grabbed，与 Core 重读到的 open 不
  // 符（或 route 开头按 cancelPhase 早退），409 cancelStale。以前两个请求
  // 错开时会「先重新放出、再按 open 单整单退款」，两个都成功。降价段
  //（PCH-018）仍只约束「不 500、至少一个成功、页面与库一致」。
  test("并发落败返回 409：No-show 单同时重新放出与取消、open 单同时降价与取消，刷新不出错误页且显示库里的状态与价格（#3134）", async ({
    browser,
  }) => {
    // 自带 Requester 与登录：不依赖前面用例的登录态、不弄脏 requester-1。
    const requester = await repo.createUser({
      phone: "+64210003130",
      role: "requester",
    });
    const context = await browser.newContext({
      baseURL: process.env.E2E_BASE_URL,
    });
    try {
      const page = await context.newPage();
      /** 在页面里同时 POST 两个表单，返回各自的状态（302 记 "redirect"）与
       *  响应正文（302 的 opaqueredirect 读不到正文，给空串）。 */
      const raceTwo = (
        path: string,
        first: Record<string, string>,
        second: Record<string, string>,
      ) =>
        page.evaluate(
          async ({ path, first, second }) => {
            const post = async (fields: Record<string, string>) => {
              const response = await fetch(path, {
                method: "POST",
                body: new URLSearchParams(fields),
                redirect: "manual",
              });
              return response.type === "opaqueredirect"
                ? { status: "redirect" as const, body: "" }
                : { status: response.status, body: await response.text() };
            };
            return Promise.all([post(first), post(second)]);
          },
          { path, first, second },
        );
      const badge = page.getByRole("heading", { level: 1 });

      // 1. No-show 后可重新放出的单（剩余 3 小时 ≥ 宽限 + 60 分钟）：
      //    同时 POST reopen 与 cancel（cancelPhase=withdrawn）。
      const noShowJob = await publishE2eJob(requester.id, "E2E 3134 no-show race");
      const grabber = await repo.createUser({
        phone: "+64210003134",
        role: "worker",
      });
      const assignment = await grab(grabber.id, noShowJob.id);
      const moved = await pool.query(
        "update jobs set time_window_start = now() - interval '2 hours', time_window_end = now() + interval '3 hours' where id = $1",
        [noShowJob.id],
      );
      expect(moved.rowCount).toBe(1);
      await noShowRule({ repo: rawRepo, notifier: new FakeNotifier() })(
        new Date(),
      );
      expect((await repo.getAssignment(assignment.id))?.noShowAt).toBeInstanceOf(
        Date,
      );
      await login(page, "+64210003130", `/requester/jobs/${noShowJob.id}`);
      await expect(
        page.getByRole("button", { name: "Re-release to other workers" }),
      ).toBeVisible();
      const [noShowReopen, noShowCancel] = await raceTwo(
        `/requester/jobs/${noShowJob.id}`,
        { intent: "reopen" },
        { intent: "cancel", cancelPhase: "withdrawn" },
      );
      // 恰好一个成功（302）、一个 409：哪种时序都一样，不再两个都放行。
      const noShowStatuses = [noShowReopen, noShowCancel].map(
        (result) => result.status,
      );
      expect(
        noShowStatuses.filter((status) => status === "redirect"),
      ).toHaveLength(1);
      expect(noShowStatuses.filter((status) => status === 409)).toHaveLength(1);
      // 409 一方的响应里有对应的冲突提示，不是错误页。浏览器里的 Promise.all
      // 不保证真重叠，不断言落败的一定是取消：按落败方分别断言。
      const noShowLoser =
        noShowReopen.status === 409 ? noShowReopen : noShowCancel;
      expect(noShowLoser.body.length).toBeGreaterThan(0);
      expect(noShowLoser.body).not.toContain("Something went wrong");
      if (noShowCancel.status === 409) {
        // 取消落败：cancelStale 的文案恰好一条——route 开头按 cancelPhase
        // 早退是通用 stale；Core 读到状态已被重新放出改走、重读后是点明当前
        // 状态的 statusStale（#3828）。重新放出不动账，也没有退款分录。
        const cancelStaleCopies = [
          "status or price has changed since you opened this page",
          "This job is now Waiting for a worker",
        ];
        expect(
          cancelStaleCopies.filter((copy) => noShowCancel.body.includes(copy)),
        ).toHaveLength(1);
        const refunds = (await repo.listLedgerEntries()).filter(
          (entry) =>
            entry.jobId === noShowJob.id &&
            entry.to === `REQUESTER:${requester.id}`,
        );
        expect(refunds).toHaveLength(0);
      } else {
        // 重新放出落败：单已 Cancelled，提示是通用的 editConflict 文案。
        expect(noShowReopen.body).toContain(
          "be changed or cancelled here. Refresh to see the latest status.",
        );
      }
      await page.reload();
      await expect(page.getByText("Something went wrong")).toHaveCount(0);
      const noShowAfter = await repo.getJob(noShowJob.id);
      // 取消成功 → Cancelled；只有重新放出成功（取消 409）→ 待抢单。
      expect(noShowAfter?.status).toBe(
        noShowStatuses[1] === "redirect" ? "cancelled" : "open",
      );
      await expect(
        badge.getByText(
          noShowAfter?.status === "open" ? "Waiting for a worker" : "Cancelled",
          { exact: true },
        ),
      ).toBeVisible();

      // 1b. 票面 Browser check（#3828）：No-show 单打开取消确认框后，另一个
      //     标签页先重新放出，回原页确认取消 → 409，冲突提示恰好一条；刷新
      //     后徽章是 Waiting for a worker，库里 open、没有退款分录。
      const staleJob = await publishE2eJob(
        requester.id,
        "E2E 3828 no-show stale cancel",
      );
      const staleGrabber = await repo.createUser({
        phone: "+64210003828",
        role: "worker",
      });
      const staleAssignment = await grab(staleGrabber.id, staleJob.id);
      const staleMoved = await pool.query(
        "update jobs set time_window_start = now() - interval '2 hours', time_window_end = now() + interval '3 hours' where id = $1",
        [staleJob.id],
      );
      expect(staleMoved.rowCount).toBe(1);
      await noShowRule({ repo: rawRepo, notifier: new FakeNotifier() })(
        new Date(),
      );
      expect(
        (await repo.getAssignment(staleAssignment.id))?.noShowAt,
      ).toBeInstanceOf(Date);
      await page.goto(`/requester/jobs/${staleJob.id}`);
      await page
        .getByRole("button", { name: "Cancel and refund in full" })
        .click();
      const staleDialog = page.getByRole("dialog");
      await expect(staleDialog).toBeVisible();
      const otherTab = await context.newPage();
      await otherTab.goto(`/requester/jobs/${staleJob.id}`);
      await otherTab
        .getByRole("button", { name: "Re-release to other workers" })
        .click();
      await expect(
        otherTab
          .getByRole("heading", { level: 1 })
          .getByText("Waiting for a worker", { exact: true }),
      ).toBeVisible();
      await otherTab.close();
      const staleCancelResponse = page.waitForResponse(
        (response) =>
          response.request().method() === "POST" &&
          response.url().includes(`/requester/jobs/${staleJob.id}`),
      );
      await staleDialog.getByRole("button", { name: "Cancel job" }).click();
      expect((await staleCancelResponse).status()).toBe(409);
      const staleAlert = page
        .getByRole("alert")
        .filter({ hasText: "since you opened this page" });
      await expect(staleAlert).toHaveCount(1);
      await page.reload();
      await expect(
        badge.getByText("Waiting for a worker", { exact: true }),
      ).toBeVisible();
      expect((await repo.getJob(staleJob.id))?.status).toBe("open");
      expect(
        (await repo.listLedgerEntries()).filter(
          (entry) =>
            entry.jobId === staleJob.id &&
            entry.to === `REQUESTER:${requester.id}`,
        ),
      ).toHaveLength(0);

      // 2. open 的单同时 POST 降价到 80 与取消：都不 500、至少一个成功；
      //    刷新后页面不是错误页，Job price 等于库里当前价格。
      const openJob = await publishE2eJob(requester.id, "E2E 3134 price race");
      await page.goto(`/requester/jobs/${openJob.id}`);
      await expect(page.getByLabel("New job price")).toHaveValue("120.00");
      const priceStatuses = (
        await raceTwo(
          `/requester/jobs/${openJob.id}`,
          { intent: "changePrice", price: "80.00" },
          { intent: "cancel", cancelPhase: "open" },
        )
      ).map((result) => result.status);
      for (const status of priceStatuses) {
        expect([409, "redirect"]).toContain(status);
      }
      expect(priceStatuses).toContain("redirect");
      await page.reload();
      await expect(page.getByText("Something went wrong")).toHaveCount(0);
      const openAfter = await repo.getJob(openJob.id);
      expect(openAfter).toBeDefined();
      if (openAfter!.status === "open") {
        // 取消落败（降价赢）：仍待抢单，金额区和改价框都是降价后的价格。
        expect(openAfter!.price).toBe(8000);
        await expect(
          badge.getByText("Waiting for a worker", { exact: true }),
        ).toBeVisible();
        await expect(
          page.getByText("Job price", { exact: true }).first().locator(".."),
        ).toContainText(formatNzd(openAfter!.price, "en"));
        await expect(page.getByLabel("New job price")).toHaveValue("80.00");
      } else {
        // 取消赢（或降价先完成、取消按新价结算）：Cancelled。取消后金额区
        // 第一行是「发布时金额」，不拿它和库里价格比。
        expect(openAfter!.status).toBe("cancelled");
        await expect(
          badge.getByText("Cancelled", { exact: true }),
        ).toBeVisible();
      }
    } finally {
      await context.close();
    }
  });

  // #3539（浏览器验收）：发单方取消分支出错时的重读改为只按本 Job 读
  // Assignment。evidenceSubmitted 的单（Job 仍是 grabbed）不带 cancelPhase
  // 提交取消：Core 拒绝 → 重读本 Job 的 Assignment 判定已不可取消 → 409
  // 与「状态已变」提示，不是错误页；Job 与 Assignment 不变。自带 Requester
  // 与登录，不弄脏 requester-1。
  test("取消出错重读：evidenceSubmitted 的单提交取消回 409 与状态已变提示，单子不变（#3539）", async ({
    browser,
  }) => {
    const requester = await repo.createUser({
      phone: "+64210035393",
      role: "requester",
    });
    const worker = await repo.createUser({
      phone: "+64210035394",
      role: "worker",
    });
    const context = await browser.newContext({
      baseURL: process.env.E2E_BASE_URL,
    });
    try {
      const job = await publishE2eJob(requester.id, "E2E 3539 cancel reread");
      const assignment = await grabAndCheckIn(worker.id, job.id);
      await submitEvidence(worker.id, assignment.id);
      const path = `/requester/jobs/${job.id}`;
      const page = await context.newPage();
      await login(page, "+64210035393", path);
      await expect(
        page
          .getByRole("heading", { level: 1 })
          .getByText("Evidence submitted", { exact: true }),
      ).toBeVisible();

      const response = page.waitForResponse(
        (r) => r.request().method() === "POST" && r.url().includes(path),
      );
      await submitNativeForm(page, path, { intent: "cancel" });
      expect((await response).status()).toBe(409);
      await expect(
        page.getByRole("alert").filter({
          hasText: "This job's status has changed",
        }),
      ).toBeVisible();
      await expect(page.getByText("Something went wrong")).toHaveCount(0);
      expect((await repo.getJob(job.id))?.status).toBe("grabbed");
      expect((await repo.getAssignment(assignment.id))?.status).toBe(
        "evidenceSubmitted",
      );
    } finally {
      await context.close();
    }
  });

  // 改价并发落败按页面确认的旧价拒绝（#3201，#784「动钱操作的确认金额以
  // 页面加载时为准」）：两个标签页都在 NZ$120 时打开详情页，A 先降到 80
  // 生效；B 还停在 120 的页面再提交「降到 100」——以前服务端按重读到的 80
  // 当成加价 80→100、留下 pending 的 price_change Top-up；现在改价表单带
  // 隐藏的 expectedPrice（页面加载时的价格，分），与库里价格不同回 409，
  // 显示「状态已变、请刷新」提示，价格仍是 80，没有 Top-up。刷新后按新的
  // 确认价照常降价；expectedPrice 不合法回 400、不动数据。自带 Requester
  // 与登录，不弄脏 requester-1。
  test("改价并发落败：旧页面的降价按确认价 409、不留 Top-up，刷新后照常降价，expectedPrice 不合法 400（#3201）", async ({
    browser,
  }) => {
    const requester = await repo.createUser({
      phone: "+64210032010",
      role: "requester",
    });
    const context = await browser.newContext({
      baseURL: process.env.E2E_BASE_URL,
    });
    try {
      const job = await publishE2eJob(requester.id, "E2E 3201 stale reprice");
      const path = `/requester/jobs/${job.id}`;
      const stale = await context.newPage();
      await login(stale, "+64210032010", path);
      const fresh = await context.newPage();
      await fresh.goto(path);
      const priceRow = (page: typeof stale) =>
        page.getByText("Job price", { exact: true }).first().locator("..");
      for (const page of [stale, fresh]) {
        await expect(page.getByLabel("New job price")).toHaveValue("120.00");
        await expect(page.locator('input[name="expectedPrice"]')).toHaveValue(
          "12000",
        );
      }

      // A：降到 80，生效。
      await fresh.getByLabel("New job price").fill("80");
      await fresh.getByRole("button", { name: "Update price" }).click();
      await expect(priceRow(fresh)).toContainText("NZ$80.00");
      await expect(fresh.locator('input[name="expectedPrice"]')).toHaveValue(
        "8000",
      );

      // B：旧页面（确认价仍是 12000）提交降到 100 → 409 与冲突提示。
      await expect(stale.locator('input[name="expectedPrice"]')).toHaveValue(
        "12000",
      );
      await stale.getByLabel("New job price").fill("100");
      const conflict = stale.waitForResponse(
        (response) => response.request().method() === "POST",
      );
      await stale.getByRole("button", { name: "Update price" }).click();
      expect((await conflict).status()).toBe(409);
      // 状态没变、只有价格变了：价格专用提示带重读到的当前价（#3435）。
      await expect(
        stale.getByRole("alert").filter({
          hasText:
            "The price was just changed to NZ$80.00. Please check it before changing again.",
        }),
      ).toHaveCount(1);
      await expect(
        stale.getByText("This job's status has changed", { exact: false }),
      ).toHaveCount(0);
      await expect(stale.getByText("Something went wrong")).toHaveCount(0);
      expect((await repo.getJob(job.id))?.price).toBe(8000);
      expect(
        (await repo.getTopUpsByJobIds([job.id])).get(job.id) ?? [],
      ).toEqual([]);

      // 刷新后按新的确认价（8000）照常降到 60。
      await stale.reload();
      await expect(stale.locator('input[name="expectedPrice"]')).toHaveValue(
        "8000",
      );
      await stale.getByLabel("New job price").fill("60");
      await stale.getByRole("button", { name: "Update price" }).click();
      await expect(priceRow(stale)).toContainText("NZ$60.00");
      expect((await repo.getJob(job.id))?.price).toBe(6000);

      // expectedPrice 是不可信输入：不合法（全角数字、前导零、File）400，
      // 价格与 Top-up 不变。
      const statuses = await stale.evaluate(async (target) => {
        const out: number[] = [];
        const bad: (string | File)[] = [
          "６０００",
          "06000",
          "60\n00",
          new File(["6000"], "x.txt"),
        ];
        for (const value of bad) {
          const body = new FormData();
          body.set("intent", "changePrice");
          body.set("price", "50.00");
          body.set("expectedPrice", value);
          const response = await fetch(target, {
            method: "POST",
            body,
            redirect: "manual",
          });
          out.push(response.status);
        }
        return out;
      }, path);
      expect(statuses).toEqual([400, 400, 400, 400]);
      expect((await repo.getJob(job.id))?.price).toBe(6000);
      expect(
        (await repo.getTopUpsByJobIds([job.id])).get(job.id) ?? [],
      ).toEqual([]);
    } finally {
      await context.close();
    }
  });

  // No-show 后重新放出（#2660，票面 Browser check；ADR 0022）：已判
  // No-show、Time Window 剩余 ≥ 宽限 + 60 分钟时，No-show 卡片里有
  // 「Re-release to other workers」次要按钮，标题旁状态签是 No-show 专用
  // 签（不是 Worker withdrew），#3445 起通用「Cancel job」随「改价或取消」
  // 卡一起隐藏；剩余不足
  // 的单不显示按钮，强行 POST intent=reopen 被拒（409）且 Job 不变；Worker
  // 页面 POST 403。点按钮后状态签变 Waiting for a worker、卡片消失，另一个
  // Worker 在可抢列表里看到这张单并 Grab 成功。现建 Requester 与 Worker，
  // 自带登录，不依赖前面用例的登录态、不弄脏共享账号。没有 No-show 种子
  // 数据：同上，把 Time Window 挪到 2 小时前，跑一轮 noShowRule 造数据。
  test("No-show 后重新放出：门槛满足才有按钮、No-show 状态签、取消入口唯一（#3445），放出后待抢单、另一个 Worker 能 Grab（#2660）", async ({
    browser,
  }) => {
    const requester = await repo.createUser({
      phone: "+642100026600",
      role: "requester",
    });
    const noShowWorker = await repo.createUser({
      phone: "+642100026601",
      role: "worker",
    });
    const nextWorker = await repo.createUser({
      phone: "+642100026602",
      role: "worker",
    });
    // 下一个 Worker 的资料：常驻 Ōtāhuhu（离夹具的 Mount Wellington 约
    // 3.5 km），Category / Equipment 全选，可抢列表里才看得到这张单。
    // 被判 No-show 的 Worker 同样存一份（#3062：要打开 Job 详情看禁用的
    // Grab，没有资料详情页会 404）。
    for (const worker of [nextWorker, noShowWorker]) {
      await repo.saveWorkerProfile({
        userId: worker.id,
        homeSuburb: "Ōtāhuhu",
        homeCity: "Auckland",
        radiusKm: 50,
        categoryIds: PRESET_CATEGORIES.map((category) => category.id),
        equipment: [...EQUIPMENT_IDS],
      });
    }

    /** 发一张单让 noShowWorker 抢，窗口挪到 2 小时前开始、endMinutes 分钟后结束，再判 No-show。 */
    const judgedNoShowJob = async (title: string, endMinutes: number) => {
      const job = await publishE2eJob(requester.id, title);
      const assignment = await grab(noShowWorker.id, job.id);
      const moved = await pool.query(
        "update jobs set time_window_start = now() - interval '2 hours', time_window_end = now() + make_interval(mins => $2) where id = $1",
        [job.id, endMinutes],
      );
      expect(moved.rowCount).toBe(1);
      await noShowRule({ repo: rawRepo, notifier: new FakeNotifier() })(
        new Date(),
      );
      const judged = await repo.getAssignment(assignment.id);
      expect(judged?.status).toBe("withdrawn");
      expect(judged?.noShowAt).toBeInstanceOf(Date);
      expect((await repo.getJob(job.id))?.status).toBe("grabbed");
      return job;
    };
    // 剩余 3 小时 ≥ 宽限 30 + 60 分钟：能重新放出。剩余 85 分钟：不够。
    const job = await judgedNoShowJob("E2E no-show reopen job", 180);
    const shortJob = await judgedNoShowJob("E2E no-show reopen too late", 85);

    const requesterContext = await browser.newContext({
      baseURL: process.env.E2E_BASE_URL,
    });
    const workerContext = await browser.newContext({
      baseURL: process.env.E2E_BASE_URL,
    });
    try {
      const page = await requesterContext.newPage();
      const noShowHeading = page.getByRole("heading", {
        name: "Worker marked as No-show",
        exact: true,
      });
      const reopenButton = page.getByRole("button", {
        name: "Re-release to other workers",
      });
      const badge = page.getByRole("heading", { level: 1 });

      // 1. 剩余不足：卡片在且唯一，但没有重新放出按钮；强行 POST 被拒，
      //    Job 仍是 grabbed、reopenedAt 为空。
      await login(page, "+642100026600", `/requester/jobs/${shortJob.id}`);
      await expect(noShowHeading).toHaveCount(1);
      await expect(reopenButton).toHaveCount(0);
      const forced = await page.evaluate(async (path) => {
        const response = await fetch(path, {
          method: "POST",
          body: new URLSearchParams({ intent: "reopen" }),
        });
        return response.status;
      }, `/requester/jobs/${shortJob.id}`);
      expect(forced).toBe(409);
      const unchanged = await repo.getJob(shortJob.id);
      expect(unchanged?.status).toBe("grabbed");
      expect(unchanged?.reopenedAt).toBeUndefined();

      // 1b. 延长后重新放出（#2706，票面 Browser check）：剩余 85 分钟的
      //     卡片给「Extend the Time Window to after X…」提示、datetime-local
      //     结束时间输入框和「Extend and re-release」按钮（没有上面的直接
      //     重新放出按钮）。绕过 max 直接 POST 原结束 + 12 小时 + 1 分钟：
      //     400，Job 不变；填 X 之后的时间提交：待抢单、Time Window 结束
      //     时间是刚填的值。
      const noShowCard = page.locator("div", { has: noShowHeading }).last();
      await expect(
        noShowCard.getByText(/^Extend the Time Window to after .+ to re-release this job$/),
      ).toBeVisible();
      const newEndInput = noShowCard.getByLabel("New Time Window end");
      await expect(newEndInput).toHaveAttribute("type", "datetime-local");
      const inputMin = await newEndInput.getAttribute("min");
      expect(inputMin).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/);
      await expect(newEndInput).toHaveValue(inputMin!);
      const extendButton = noShowCard.getByRole("button", {
        name: "Extend and re-release",
      });
      await expect(extendButton).toHaveCount(1);
      const originalEnd = unchanged!.timeWindow.end;
      const tooLate = toDateTimeLocalValue(
        new Date(originalEnd.getTime() + 12 * 60 * 60_000 + 60_000),
      );
      const tooLateStatus = await page.evaluate(
        async ({ path, newEnd }) => {
          const response = await fetch(path, {
            method: "POST",
            body: new URLSearchParams({ intent: "reopen", newEnd }),
          });
          return response.status;
        },
        { path: `/requester/jobs/${shortJob.id}`, newEnd: tooLate },
      );
      expect(tooLateStatus).toBe(400);
      const stillNoShow = await repo.getJob(shortJob.id);
      expect(stillNoShow?.status).toBe("grabbed");
      expect(stillNoShow?.timeWindow.end).toEqual(originalEnd);
      expect(stillNoShow?.reopenedAt).toBeUndefined();
      // 填 X 之后 15 分钟（min 本身就是整分的新西兰墙钟值）。
      const minUtc = nzLocalToUtc(...(inputMin!.split("T") as [string, string]));
      const chosenEnd = new Date(minUtc!.getTime() + 15 * 60_000);
      await newEndInput.fill(toDateTimeLocalValue(chosenEnd));
      await extendButton.click();
      await expect(
        badge.getByText("Waiting for a worker", { exact: true }),
      ).toBeVisible();
      // #2687：放出后卡片退化为精简说明卡——标题仍在（恰好一张），
      // 重新放出按钮与自动取消时限不再出现。
      await expect(noShowHeading).toHaveCount(1);
      await expect(reopenButton).toHaveCount(0);
      await expect(
        page.getByText("Auto-cancel deadline", { exact: true }),
      ).toHaveCount(0);
      const extended = await repo.getJob(shortJob.id);
      expect(extended?.status).toBe("open");
      expect(extended?.timeWindow.end).toEqual(chosenEnd);
      await expect(
        page.getByText(formatTimeWindow(extended!.timeWindow, "en"), {
          exact: true,
        }),
      ).toBeVisible();

      // 2. 剩余足够：卡片里有按钮；状态签是 No-show 专用签，不是
      //    Worker withdrew；#3445 起通用「Cancel job」随「改价或取消」
      //    卡隐藏（关闭的确认框 <dialog> 里那枚不进无障碍树，匹配 0），
      //    唯一取消入口是卡片里的「Cancel and refund in full」红色主按钮。
      await page.goto(`/requester/jobs/${job.id}`);
      await expect(noShowHeading).toHaveCount(1);
      await expect(reopenButton).toHaveCount(1);
      await expect(badge.getByText("No-show", { exact: true })).toBeVisible();
      await expect(badge.getByText("Worker withdrew", { exact: true })).toHaveCount(0);
      await expect(
        page.getByRole("button", { name: "Cancel job", exact: true }),
      ).toHaveCount(0);
      const refundButton = page.getByRole("button", {
        name: "Cancel and refund in full",
      });
      await expect(refundButton).toHaveCount(1);
      await expect(refundButton).toHaveClass(/\bbg-destructive\b/);

      // 3. Worker 用页面 POST 提交 intent=reopen：403，Job 不变。
      const workerPage = await workerContext.newPage();
      await login(workerPage, "+642100026602", "/worker/jobs");
      const workerPost = await workerPage.evaluate(async (path) => {
        const response = await fetch(path, {
          method: "POST",
          body: new URLSearchParams({ intent: "reopen" }),
        });
        return response.status;
      }, `/requester/jobs/${job.id}`);
      expect(workerPost).toBe(403);
      expect((await repo.getJob(job.id))?.status).toBe("grabbed");

      // 4. Requester 点按钮：状态签变 Waiting for a worker，No-show 卡片
      //    退化为精简说明卡（#2687：标题仍在，按钮与时限不再出现）。
      await reopenButton.click();
      await expect(
        badge.getByText("Waiting for a worker", { exact: true }),
      ).toBeVisible();
      await expect(noShowHeading).toHaveCount(1);
      await expect(reopenButton).toHaveCount(0);
      await expect(
        page.getByText("Auto-cancel deadline", { exact: true }),
      ).toHaveCount(0);
      const reopened = await repo.getJob(job.id);
      expect(reopened?.status).toBe("open");
      expect(reopened?.reopenedAt).toBeInstanceOf(Date);

      // 4b. 原 No-show 的 Worker 打开重新放出的单（#3062）：loader 事先
      //     评估下发 noShowOnThisJob，Grab 按钮直接禁用、原因提示恰好一条，
      //     不渲染可提交的抢单表单；绕过禁用按钮直接 POST 仍是 409，没有
      //     新 Assignment。
      const noShowContext = await browser.newContext({
        baseURL: process.env.E2E_BASE_URL,
      });
      try {
        const noShowPage = await noShowContext.newPage();
        await login(noShowPage, "+642100026601", `/worker/jobs/${job.id}`);
        await expect(noShowPage).toHaveURL(
          new RegExp(`/worker/jobs/${job.id}$`),
        );
        const noShowReason = noShowPage.getByRole("alert").filter({
          hasText:
            "You were marked a No-show on this job and can't grab it again.",
        });
        await expect(noShowReason).toHaveCount(1);
        await expect(noShowReason).toBeVisible();
        const disabledGrab = noShowPage.getByRole("button", {
          name: "Grab this job",
        });
        await expect(disabledGrab).toHaveCount(1);
        await expect(disabledGrab).toBeDisabled();
        await expect(
          noShowPage.locator('form input[name="expectedPrice"]'),
        ).toHaveCount(0);
        const forcedGrab = await noShowPage.evaluate(async (path) => {
          const response = await fetch(path, {
            method: "POST",
            body: new URLSearchParams({ expectedPrice: "1" }),
          });
          return response.status;
        }, `/worker/jobs/${job.id}`);
        expect(forcedGrab).toBe(409);
        await expect
          .poll(
            async () =>
              (await repo.listAssignments()).filter((a) => a.jobId === job.id)
                .length,
          )
          .toBe(1);
        expect((await repo.getJob(job.id))?.status).toBe("open");
      } finally {
        await noShowContext.close();
      }

      // 5. 另一个 Worker 在可抢列表里看到这张单，点进去 Grab 成功。
      // 抢单页分页后（#3089）：逐页找这张单的卡片，不假设它在第 1 页。
      const listLink = await gotoOpenJobCard(workerPage, job.id);
      await expect(listLink.first()).toBeVisible();
      await listLink.first().click();
      await expect(workerPage).toHaveURL(new RegExp(`/worker/jobs/${job.id}$`));
      await workerPage.getByRole("button", { name: "Grab this job" }).click();
      await expect(workerPage).toHaveURL(/\/worker\/assignments\/[^/]+$/);
      const nextAssignmentId = workerPage.url().split("/").pop() as string;
      const nextAssignment = await repo.getAssignment(nextAssignmentId);
      expect(nextAssignment?.status).toBe("grabbed");
      expect(nextAssignment?.workerId).toBe(nextWorker.id);
      expect((await repo.getJob(job.id))?.status).toBe("grabbed");
    } finally {
      await requesterContext.close();
      await workerContext.close();
    }
  });

  // No-show 后延长重新放出（#2707，票面 Browser check；ADR 0022）：剩余
  // 时间不够直接重新放出的 No-show 单，Requester 在「New Time Window end」
  // 填 X 之后的时间提交，Job 变回待抢单，新结束时间在 Worker 端三处生效
  // ——抢单列表卡片、Job 详情、Grab 后的任务详情都按新 timeWindow 显示
  // （三处 loader 都直接读 job.timeWindow，不改业务代码）。Auto-Grab 按
  // 新结束时间匹配的规则单测在 app/core/auto-grab-match.test.ts。现建
  // Requester 与两个 Worker（号段 +64210002707x），自带登录，不弄脏共享
  // 账号。没有 No-show 种子数据：同 #2660，把 Time Window 挪到 2 小时前
  // 跑一轮 noShowRule。期望文案一律用 formatTimeWindow 现算、不写死字符
  // 串：延长后的窗口从 now-2h 起到 min+15，跑在午夜附近会跨本地日、
  // 两端都带日期。
  test("No-show 后延长重新放出：Worker 抢单列表、Job 详情、任务详情都按新结束时间显示（#2707）", async ({
    browser,
  }) => {
    const requester = await repo.createUser({
      phone: "+642100027070",
      role: "requester",
    });
    const noShowWorker = await repo.createUser({
      phone: "+642100027071",
      role: "worker",
    });
    const nextWorker = await repo.createUser({
      phone: "+642100027072",
      role: "worker",
    });
    // 下一个 Worker 的资料：常驻 Ōtāhuhu（离夹具的 Mount Wellington 约
    // 3.5 km），Category / Equipment 全选；不存资料的话 Job 详情会 404。
    await repo.saveWorkerProfile({
      userId: nextWorker.id,
      homeSuburb: "Ōtāhuhu",
      homeCity: "Auckland",
      radiusKm: 50,
      categoryIds: PRESET_CATEGORIES.map((category) => category.id),
      equipment: [...EQUIPMENT_IDS],
    });

    /** 发一张单让 noShowWorker 抢，窗口挪到 2 小时前开始、endMinutes 分钟后结束，再判 No-show。 */
    const judgedNoShowJob = async (title: string, endMinutes: number) => {
      const job = await publishE2eJob(requester.id, title);
      const assignment = await grab(noShowWorker.id, job.id);
      const moved = await pool.query(
        "update jobs set time_window_start = now() - interval '2 hours', time_window_end = now() + make_interval(mins => $2) where id = $1",
        [job.id, endMinutes],
      );
      expect(moved.rowCount).toBe(1);
      await noShowRule({ repo: rawRepo, notifier: new FakeNotifier() })(
        new Date(),
      );
      const judged = await repo.getAssignment(assignment.id);
      expect(judged?.status).toBe("withdrawn");
      expect(judged?.noShowAt).toBeInstanceOf(Date);
      expect((await repo.getJob(job.id))?.status).toBe("grabbed");
      return job;
    };
    // 剩余 85 分钟 < 门槛 90（宽限 30 + 路程 60）：页面只有延长输入框，
    // 没有直接重新放出按钮，所以才需要走延长。
    const job = await judgedNoShowJob("E2E no-show extend reopen job", 85);

    const requesterContext = await browser.newContext({
      baseURL: process.env.E2E_BASE_URL,
    });
    const workerContext = await browser.newContext({
      baseURL: process.env.E2E_BASE_URL,
    });
    try {
      const page = await requesterContext.newPage();
      const noShowHeading = page.getByRole("heading", {
        name: "Worker marked as No-show",
        exact: true,
      });
      const badge = page.getByRole("heading", { level: 1 });

      // 1. 剩余不足：No-show 卡片在且唯一，卡片里有「延长到 X 点之后
      //    即可重新放出」提示、datetime-local 结束时间输入框和
      //    「Extend and re-release」按钮。
      await login(page, "+642100027070", `/requester/jobs/${job.id}`);
      await expect(noShowHeading).toHaveCount(1);
      const noShowCard = page.locator("div", { has: noShowHeading }).last();
      await expect(
        noShowCard.getByText(
          /^Extend the Time Window to after .+ to re-release this job$/,
        ),
      ).toBeVisible();
      const newEndInput = noShowCard.getByLabel("New Time Window end");
      await expect(newEndInput).toHaveAttribute("type", "datetime-local");
      const inputMin = await newEndInput.getAttribute("min");
      expect(inputMin).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/);
      const extendButton = noShowCard.getByRole("button", {
        name: "Extend and re-release",
      });
      await expect(extendButton).toHaveCount(1);

      // 2. 填 min 之后 15 分钟提交：状态签变 Waiting for a worker，
      //    No-show 卡片退化为精简说明卡（#2687：标题仍在，按钮与时限
      //    不出现），库里 open、结束时间是刚填的值，详情页 Time Window
      //    显示新窗口的文案。
      const minUtc = nzLocalToUtc(
        ...(inputMin!.split("T") as [string, string]),
      );
      const chosenEnd = new Date(minUtc!.getTime() + 15 * 60_000);
      await newEndInput.fill(toDateTimeLocalValue(chosenEnd));
      await extendButton.click();
      await expect(
        badge.getByText("Waiting for a worker", { exact: true }),
      ).toBeVisible();
      await expect(noShowHeading).toHaveCount(1);
      const extended = await repo.getJob(job.id);
      expect(extended?.status).toBe("open");
      expect(extended?.timeWindow.end).toEqual(chosenEnd);
      const newWindowText = formatTimeWindow(extended!.timeWindow, "en");
      await expect(page.getByText(newWindowText, { exact: true })).toBeVisible();

      // 3–5. 另一个 Worker：抢单列表卡片、Job 详情、Grab 后的任务详情
      //     三处都显示同一份新窗口文案。
      const workerPage = await workerContext.newPage();
      await login(workerPage, "+642100027072", "/worker/jobs");
      // 抢单页分页后（#3089）：逐页找这张单的卡片，不假设它在第 1 页。
      const card = (
        await gotoOpenJobCard(workerPage, job.id, { navigate: false })
      ).first();
      await expect(card).toBeVisible();
      await expect(
        card.getByText(newWindowText, { exact: true }),
      ).toBeVisible();
      await card.click();
      await expect(workerPage).toHaveURL(
        new RegExp(`/worker/jobs/${job.id}$`),
      );
      await expect(
        workerPage.getByText(newWindowText, { exact: true }),
      ).toBeVisible();
      await workerPage.getByRole("button", { name: "Grab this job" }).click();
      await expect(workerPage).toHaveURL(/\/worker\/assignments\/[^/]+$/);
      await expect(
        workerPage.getByText(newWindowText, { exact: true }),
      ).toBeVisible();
      const assignmentId = workerPage.url().split("/").pop() as string;
      const nextAssignment = await repo.getAssignment(assignmentId);
      expect(nextAssignment?.status).toBe("grabbed");
      expect(nextAssignment?.workerId).toBe(nextWorker.id);
      expect((await repo.getJob(job.id))?.status).toBe("grabbed");
    } finally {
      await requesterContext.close();
      await workerContext.close();
    }
  });

  // 迟到提示（#2816 X10，票面 Browser check）：Worker 已抢单、Time Window
  // 开始已过 10 分钟仍未签到，Assignment 详情的 Check-in 卡片顶部出现
  // 「You're late — check in before HH:MM」，HH:MM 是开始 + 宽限（默认 30
  // 分钟）按 NZ 时间格式化；中文是「已迟到，请在 HH:MM 前签到」。对照：
  // 同一 Worker 另一张尚未开始的单不出现提示。现建 Worker（号段
  // +64210028160），自带登录，不弄脏共享账号；没有迟到种子数据，同 #2547
  // 把 Time Window 挪到 10 分钟前。
  test("迟到提示：开始后未签到时 Check-in 卡片显示「请在 开始 + 宽限 前签到」，开始前不显示，en / zh-CN（#2816）", async ({
    browser,
  }) => {
    const lateWorker = await repo.createUser({
      phone: "+642100028160",
      role: "worker",
    });
    const lateJob = await publishE2eJob("requester-1", "E2E late check-in hint job");
    const lateAssignment = await grab(lateWorker.id, lateJob.id);
    const futureJob = await publishE2eJob("requester-1", "E2E late check-in hint future job");
    const futureAssignment = await grab(lateWorker.id, futureJob.id);
    const moved = await pool.query<{ time_window_start: Date }>(
      "update jobs set time_window_start = date_trunc('minute', now()) - interval '10 minutes', time_window_end = now() + interval '3 hours' where id = $1 returning time_window_start",
      [lateJob.id],
    );
    expect(moved.rowCount).toBe(1);
    const deadline = new Date(
      moved.rows[0]!.time_window_start.getTime() +
        DEFAULT_NO_SHOW_GRACE_MINUTES * 60_000,
    );
    const context = await browser.newContext({
      baseURL: process.env.E2E_BASE_URL,
    });
    const page = await context.newPage();
    try {
      // 1. 迟到的单：提示在 Check-in 卡片里、在 Check in 按钮之上，时刻是
      //    开始 + 30 分钟（同一天只写时间，跨 NZ 午夜带日期）。签到仍开放（按钮可点）。
      await login(page, "+642100028160", `/worker/assignments/${lateAssignment.id}`);
      const checkInHeading = page.getByRole("heading", { name: "Check in", exact: true });
      const checkInCard = page.locator("div", { has: checkInHeading }).last();
      const lateHint = checkInCard.getByText(
        `You're late — check in before ${formatCheckInOpensAt(deadline, new Date(), "en")}`,
        { exact: true },
      );
      await expect(lateHint).toBeVisible();
      // 开始 + 宽限跨过 NZ 午夜时（NZ 23:40 之后跑）提示带日期
      // （formatCheckInOpensAt 跨天规则），日期段可选。
      await expect(lateHint).toHaveText(
        / before (\d{1,2} [A-Za-z]{3} 20\d\d, )?\d{1,2}:\d{2} [ap]m$/,
      );
      await expect(
        checkInCard.getByRole("button", { name: "Check in", exact: true }),
      ).toBeEnabled();

      // 2. 中文：「已迟到，请在 HH:MM 前签到」（24 小时制）。
      await switchLang(page, "zh-CN", `/worker/assignments/${lateAssignment.id}`);
      await expect(
        page.getByText(
          `已迟到，请在 ${formatCheckInOpensAt(deadline, new Date(), "zh-CN")} 前签到`,
          { exact: true },
        ),
      ).toBeVisible();

      // 3. 尚未开始的单：签到卡片在（显示开放时刻），没有迟到提示。
      await switchLang(page, "en", `/worker/assignments/${futureAssignment.id}`);
      await expect(page.getByText(/^Check-in opens at /)).toBeVisible();
      await expect(page.getByText(/^You're late/)).toHaveCount(0);
    } finally {
      await context.close();
    }
  });

  // 重新放出的单的签到提示（#3063，#3031 部分 3）：Job 判 No-show 后重新
  // 放出、新 Worker 抢到，一抢到就过了窗口起点（grabbedAt），签到卡片
  // 的提示是「Check in before HH:MM」/「请在 HH:MM 前签到」，不含 late /
  // 迟到；HH:MM 是 noShowDeadline（grabbedAt + 路程 + 宽限）。普通单真正
  // 迟到仍是迟到文案，由上一条用例覆盖。现建 Requester 与两个 Worker（号段
  // +6421000306xx），造 No-show 同 #2707。
  // 浏览器验收（#3063）曾发现新 Worker 打开这张 Assignment 详情是 404
  //（getAssignmentForJob 取了第一条、即旧 No-show 行），已改为取最新成交
  // 的那条（currentAssignmentForJob），本用例同时守住这条回归。
  test("重新放出的单：新 Worker 的签到提示是「请在 HH:MM 前签到」、不含迟到，en / zh-CN（#3063）", async ({
    browser,
  }) => {
    const requester = await repo.createUser({
      phone: "+642100030640",
      role: "requester",
    });
    const noShowWorker = await repo.createUser({
      phone: "+642100030641",
      role: "worker",
    });
    const nextWorker = await repo.createUser({
      phone: "+642100030642",
      role: "worker",
    });
    const job = await publishE2eJob(requester.id, "E2E reopened check-in hint job");
    const judgedAssignment = await grab(noShowWorker.id, job.id);
    const moved = await pool.query(
      "update jobs set time_window_start = now() - interval '2 hours', time_window_end = now() + interval '3 hours' where id = $1",
      [job.id],
    );
    expect(moved.rowCount).toBe(1);
    await noShowRule({ repo: rawRepo, notifier: new FakeNotifier() })(new Date());
    expect((await repo.getAssignment(judgedAssignment.id))?.noShowAt).toBeInstanceOf(Date);
    await marketplace().reopenAfterNoShow(requester.id, job.id);
    const assignment = await grab(nextWorker.id, job.id);
    const deadline = await marketplace().noShowDeadlineFor(nextWorker.id, assignment.id);
    expect(deadline).toBeInstanceOf(Date);

    const context = await browser.newContext({
      baseURL: process.env.E2E_BASE_URL,
    });
    const page = await context.newPage();
    try {
      const path = `/worker/assignments/${assignment.id}`;
      await login(page, "+642100030642", path);
      const checkInHeading = page.getByRole("heading", { name: "Check in", exact: true });
      const checkInCard = page.locator("div", { has: checkInHeading }).last();
      // 1. 英文：卡片里唯一一条提示，完整文案是截止时刻，不含 late。
      const hint = checkInCard.getByText(
        `Check in before ${formatCheckInOpensAt(deadline!, new Date(), "en")}`,
        { exact: true },
      );
      await expect(hint).toHaveCount(1);
      await expect(hint).toBeVisible();
      await expect(checkInCard.getByText(/late/i)).toHaveCount(0);
      await expect(
        checkInCard.getByRole("button", { name: "Check in", exact: true }),
      ).toBeEnabled();

      // 2. 中文：「请在 HH:MM 前签到」，不含「迟到」。
      await switchLang(page, "zh-CN", path);
      const zhHeading = page.getByRole("heading", { name: "到场签到", exact: true });
      const zhCard = page.locator("div", { has: zhHeading }).last();
      await expect(
        zhCard.getByText(
          `请在 ${formatCheckInOpensAt(deadline!, new Date(), "zh-CN")} 前签到`,
          { exact: true },
        ),
      ).toBeVisible();
      await expect(zhCard.getByText(/迟到/)).toHaveCount(0);
      await switchLang(page, "en", path);
    } finally {
      await context.close();
    }
  });

  // 延长超上限（#2816 X11，票面 Browser check）：已判 No-show、剩余不足
  // 门槛的单，Requester 在 No-show 卡片填晚于「原结束时间 + 12 小时」的
  // 结束时间点「Extend and re-release」：400，字段下写明「The latest end
  // time allowed is <时间>」/「最晚只能延到 <时间>」，单、Assignment、
  // 账本都不动；填早于当前结束时间仍是原文案「The end time is invalid」。
  // 输入框自带 max（= 上限）只作选择器提示；表单带 noValidate，照常点击
  // 不被 Chromium 原生校验气泡拦下，请求发出后由服务端写明最晚时刻。
  // 现建 Requester 与 Worker（号段 +64210002816x），同 #2707 判 No-show。
  test("No-show 延长超上限：字段下写明最晚能延到几点，单子不动；早于当前结束时间仍是原文案，en / zh-CN（#2816）", async ({
    browser,
  }) => {
    const requester = await repo.createUser({
      phone: "+642100028161",
      role: "requester",
    });
    const noShowWorker = await repo.createUser({
      phone: "+642100028162",
      role: "worker",
    });
    const job = await publishE2eJob(requester.id, "E2E no-show extend too late job");
    const assignment = await grab(noShowWorker.id, job.id);
    const moved = await pool.query(
      "update jobs set time_window_start = now() - interval '2 hours', time_window_end = date_trunc('minute', now()) + interval '85 minutes' where id = $1",
      [job.id],
    );
    expect(moved.rowCount).toBe(1);
    await noShowRule({ repo: rawRepo, notifier: new FakeNotifier() })(new Date());
    expect((await repo.getAssignment(assignment.id))?.status).toBe("withdrawn");
    const before = await repo.getJob(job.id);
    expect(before?.status).toBe("grabbed");
    const maxEnd = new Date(before!.timeWindow.end.getTime() + 12 * 3_600_000);
    const ledgerCount = async () =>
      Number(
        (await pool.query<{ n: string }>("select count(*) as n from ledger_entries"))
          .rows[0]!.n,
      );
    const ledgerBefore = await ledgerCount();

    const context = await browser.newContext({
      baseURL: process.env.E2E_BASE_URL,
    });
    const page = await context.newPage();
    /** 在 No-show 卡片照常填 newEnd 并点击提交，等 400 回来。 */
    const submitNewEnd = async (value: Date, buttonName: string) => {
      const input = page.locator('input[name="newEnd"]');
      // 表单自带 noValidate（#2816 X11）：照常点击就会发出请求，不被原生气泡拦下。
      expect(
        await input.evaluate(
          (element) => (element as HTMLInputElement).form!.noValidate,
        ),
      ).toBe(true);
      await input.fill(toDateTimeLocalValue(value));
      const response = page.waitForResponse(
        (r) =>
          r.request().method() === "POST" &&
          new URL(r.url()).pathname.startsWith(`/requester/jobs/${job.id}`),
      );
      await page.getByRole("button", { name: buttonName, exact: true }).click();
      expect((await response).status()).toBe(400);
    };
    try {
      await login(page, "+642100028161", `/requester/jobs/${job.id}`);
      const noShowHeading = page.getByRole("heading", {
        name: "Worker marked as No-show",
        exact: true,
      });
      await expect(noShowHeading).toHaveCount(1);
      const noShowCard = page.locator("div", { has: noShowHeading }).last();
      // 输入框的 max 就是上限（原生校验与服务端同一口径）。
      await expect(noShowCard.getByLabel("New Time Window end")).toHaveAttribute(
        "max",
        toDateTimeLocalValue(maxEnd),
      );

      // 1. 超上限 1 小时：字段下写明最晚时刻，不是「无效」原文案。
      await submitNewEnd(new Date(maxEnd.getTime() + 3_600_000), "Extend and re-release");
      await expect(
        noShowCard.getByText(
          `The latest end time allowed is ${formatDateTime(maxEnd, "en")}`,
          { exact: true },
        ),
      ).toBeVisible();
      await expect(noShowCard.getByText("The end time is invalid")).toHaveCount(0);

      // 2. 单子、Assignment、账本都不动；状态签仍是 No-show。
      const after = await repo.getJob(job.id);
      expect(after?.status).toBe("grabbed");
      expect(after?.timeWindow.end).toEqual(before!.timeWindow.end);
      expect(after?.reopenedAt).toBeUndefined();
      expect((await repo.getAssignment(assignment.id))?.status).toBe("withdrawn");
      expect(await ledgerCount()).toBe(ledgerBefore);
      await expect(noShowHeading).toHaveCount(1);

      // 3. 早于当前结束时间：仍是原文案。
      await submitNewEnd(
        new Date(before!.timeWindow.end.getTime() - 3_600_000),
        "Extend and re-release",
      );
      await expect(
        noShowCard.getByText("The end time is invalid", { exact: true }),
      ).toBeVisible();
      await expect(noShowCard.getByText(/^The latest end time allowed/)).toHaveCount(0);

      // 4. 中文：「最晚只能延到 <时间>」。
      await switchLang(page, "zh-CN", `/requester/jobs/${job.id}`);
      await submitNewEnd(new Date(maxEnd.getTime() + 3_600_000), "延长并重新放出");
      await expect(
        page.getByText(`最晚只能延到 ${formatDateTime(maxEnd, "zh-CN")}`, {
          exact: true,
        }),
      ).toBeVisible();
      expect((await repo.getJob(job.id))?.status).toBe("grabbed");
      await switchLang(page, "en", `/requester/jobs/${job.id}`);
    } finally {
      await context.close();
    }
  });

  // 原 No-show 的 Worker 不能再抢同一张单（#2659，票面 Browser check；
  // #2557 的验收标准）：判 No-show 后 Requester 用 Core 命令重新放出，原
  // Worker 打开详情页看到的是 Grab 表单（不是「查看我的工单」入口），点
  // Grab 被拒，提示框显示 noShowOnThisJob 文案（中英文各一次），不生成
  // Assignment、Job 仍 open、「我的工单」进行中为空；同一名 Worker 抢别
  // 的单照常成功，另一个 Worker 抢这张单成功。现建 Requester 与两个
  // Worker（号段 +64210002659x），自带登录，不弄脏共享账号。没有 No-show
  // 种子数据：同 #2660，把 Time Window 挪到 2 小时前跑一轮 noShowRule。
  test("原 No-show 的 Worker 重新放出后再抢同一张单被拒（中英文提示），抢别的单不受影响、另一个 Worker 能抢（#2659）", async ({
    browser,
  }) => {
    const requester = await repo.createUser({
      phone: "+642100026590",
      role: "requester",
    });
    const noShowWorker = await repo.createUser({
      phone: "+642100026591",
      role: "worker",
    });
    const nextWorker = await repo.createUser({
      phone: "+642100026592",
      role: "worker",
    });
    // 两个 Worker 都要有资料：常驻 Ōtāhuhu、Category / Equipment 全选，
    // 详情页才看得到这张单（没资料时 Worker 详情页对开放单 404）。
    for (const worker of [noShowWorker, nextWorker]) {
      await repo.saveWorkerProfile({
        userId: worker.id,
        homeSuburb: "Ōtāhuhu",
        homeCity: "Auckland",
        radiusKm: 50,
        categoryIds: PRESET_CATEGORIES.map((category) => category.id),
        equipment: [...EQUIPMENT_IDS],
      });
    }

    const job = await publishE2eJob(requester.id, "E2E no-show regrab job");
    const otherJob = await publishE2eJob(requester.id, "E2E no-show other job");
    const judgedAssignment = await grab(noShowWorker.id, job.id);
    const moved = await pool.query(
      "update jobs set time_window_start = now() - interval '2 hours', time_window_end = now() + interval '3 hours' where id = $1",
      [job.id],
    );
    expect(moved.rowCount).toBe(1);
    await noShowRule({ repo: rawRepo, notifier: new FakeNotifier() })(
      new Date(),
    );
    const judged = await repo.getAssignment(judgedAssignment.id);
    expect(judged?.status).toBe("withdrawn");
    expect(judged?.noShowAt).toBeInstanceOf(Date);
    // 重新放出走 Requester 页面的同一条 Core 命令（页面按钮 #2660 已验）。
    const reopened = await marketplace().reopenAfterNoShow(requester.id, job.id);
    expect(reopened.status).toBe("open");

    const assignmentsOnJob = async () =>
      (await repo.listAssignments()).filter((a) => a.jobId === job.id);
    const before = await assignmentsOnJob();
    expect(before).toHaveLength(1);

    const noShowContext = await browser.newContext({
      baseURL: process.env.E2E_BASE_URL,
    });
    const nextContext = await browser.newContext({
      baseURL: process.env.E2E_BASE_URL,
    });
    try {
      const page = await noShowContext.newPage();
      const detailPath = `/worker/jobs/${job.id}`;

      // 1. 原 Worker 打开重新放出的单（#3062）：loader 事先评估出
      //    noShowOnThisJob，Grab 按钮直接禁用，提示框出英文文案。
      await login(page, "+642100026591", detailPath);
      const grabButton = page.getByRole("button", { name: "Grab this job" });
      await expect(grabButton).toBeDisabled();
      const enAlert = page.getByRole("alert").filter({
        hasText:
          "You were marked a No-show on this job and can't grab it again.",
      });
      await expect(enAlert).toBeVisible();

      // 2. 绕过禁用按钮直接 POST：仍是 409，不生成 Assignment，Job 仍 open。
      const forced = await page.evaluate(async (path) => {
        const response = await fetch(path, {
          method: "POST",
          body: new URLSearchParams({ expectedPrice: "1" }),
        });
        return response.status;
      }, detailPath);
      expect(forced).toBe(409);
      await expect
        .poll(async () => (await assignmentsOnJob()).length)
        .toBe(1);
      expect((await repo.getJob(job.id))?.status).toBe("open");

      // 3. 中文界面：按钮同样禁用，提示框是中文文案。
      await switchLang(page, "zh-CN", detailPath);
      const zhGrab = page.getByRole("button", { name: "抢单", exact: true });
      await expect(zhGrab).toBeDisabled();
      await expect(
        page.getByRole("alert").filter({
          hasText: "你在这张工单上已被判定 No-show（未到场），不能再抢这单。",
        }),
      ).toBeVisible();

      // 4. 「我的工单」进行中为空：这张单没有变成他的进行中工单。
      await page.goto("/worker/assignments");
      await expect(page.getByText("还没有进行中的工单")).toBeVisible();

      // 5. 同一名 Worker 抢别的单不受影响。
      await page.goto(`/worker/jobs/${otherJob.id}`);
      await page.getByRole("button", { name: "抢单", exact: true }).click();
      await expect(page).toHaveURL(/\/worker\/assignments\/[^/]+$/);
      expect((await repo.getJob(otherJob.id))?.status).toBe("grabbed");
      await switchLang(page, "en", "/worker/jobs");

      // 6. 另一个 Worker 抢这张单成功。
      const nextPage = await nextContext.newPage();
      await login(nextPage, "+642100026592", detailPath);
      await nextPage.getByRole("button", { name: "Grab this job" }).click();
      await expect(nextPage).toHaveURL(/\/worker\/assignments\/[^/]+$/);
      await expect
        .poll(async () => (await assignmentsOnJob()).length)
        .toBe(2);
      const after = await assignmentsOnJob();
      expect(
        after.find((a) => a.status === "grabbed")?.workerId,
      ).toBe(nextWorker.id);
      expect((await repo.getJob(job.id))?.status).toBe("grabbed");
    } finally {
      await noShowContext.close();
      await nextContext.close();
    }
  });

  test("不存在的 jobId 与别的 Requester 的 Job：都是 404 错误页", async () => {
    const page = requesterPage!;
    const missing = await page.goto("/requester/jobs/does-not-exist");
    expect(missing?.status()).toBe(404);
    await expect(
      page.getByRole("heading", { name: "Page not found" }),
    ).toBeVisible();

    // 别人的单：现建第二个 Requester 并用夹具给他发一张 Job；对
    // requester-1 必须和不存在的 jobId 一样 404，不带单子内容。
    const other = await repo.createUser({
      phone: OTHER_REQUESTER_PHONE,
      role: "requester",
    });
    const otherJob = await publishE2eJob(other.id);
    otherRequesterJobId = otherJob.id;
    const foreign = await page.goto(`/requester/jobs/${otherJob.id}`);
    expect(foreign?.status()).toBe(404);
    await expect(
      page.getByRole("heading", { name: "Page not found" }),
    ).toBeVisible();
    await expect(page.getByText("E2E main flow job")).toHaveCount(0);
  });

  // #637 Browser check 第 2、3 步：发布页 ?from= 预填。预填只看
  // job.requesterId === user.id，不需要 Job 过期、也不提交表单，所以夹具
  // 发一张 requester-1 的 open 单即可。第 1 步（开工后放弃过期的详情页
  // 提示与「重新发布」链接）不在这里：夹具时间窗从明天起，推不到开工后
  //（同 #631 的限制），由 app/routes/requester.jobs.$jobId.test.ts 的
  // loader 用例与 requester.jobs.$jobId.render.test.tsx 的 render 用例覆盖。
  test("发布页 ?from=：本人的单预填，不存在的 id 与别人的单不预填（#637）", async () => {
    const page = requesterPage!;
    const job = await publishE2eJob("requester-1", "E2E republish source job");
    const tomorrowNz = (() => {
      const [y, m, d] = localDayKey(new Date()).split("-").map(Number);
      return new Date(Date.UTC(y, m - 1, d + 1)).toISOString().slice(0, 10);
    })();

    // (a) 本人的单：标题、描述、价格、地址四字段与原单一致，日期仍是默认的明天。
    await page.goto(`/requester/jobs/new?from=${job.id}`);
    const title = page.getByLabel("Job title");
    await expect(title).toBeVisible();
    await expect(title).toHaveValue("E2E republish source job");
    await expect(page.getByLabel("Description")).toHaveValue(
      "Job published by the e2e main-flow fixture.",
    );
    await expect(page.getByLabel("Job price")).toHaveValue("120.00");
    await expect(page.getByLabel("Street address")).toHaveValue(
      "1 Smoke Test Lane",
    );
    await expect(page.getByLabel("Suburb")).toHaveValue("Mount Wellington");
    await expect(page.getByLabel("City")).toHaveValue("Auckland");
    await expect(page.getByLabel("Postcode")).toHaveValue("1060");
    await expect(page.getByLabel("Date", { exact: true })).toHaveValue(
      tomorrowNz,
    );

    // (b) 不存在的 id：页面正常渲染（200），标题输入框为空。
    const missing = await page.goto("/requester/jobs/new?from=not-a-real-id");
    expect(missing?.status()).toBe(200);
    await expect(title).toBeVisible();
    await expect(title).toHaveValue("");

    // (c) 别的 Requester 的单（上面 404 用例发的）：同样不预填。
    expect(otherRequesterJobId).not.toBe("");
    const foreign = await page.goto(
      `/requester/jobs/new?from=${otherRequesterJobId}`,
    );
    expect(foreign?.status()).toBe(200);
    await expect(title).toBeVisible();
    await expect(title).toHaveValue("");
  });

  // #3095：详情页「再发一单」入口放宽到本人所有状态的非过期单。夹具
  // 单是 open（详情页入口语义上的「开放中」，已完成 / 已取消同一条
  // canCopy 布尔），从详情页点链接进发布页，预填与 ?from= 直开一致；
  // 日期 / 时段不预填。
  test("详情页再发一单：本人 open 单点「Post a similar job」进发布页，预填内容、日期时段不跟着旧单（#3095）", async () => {
    const page = requesterPage!;
    const job = await publishE2eJob("requester-1", "E2E copy source job");
    const tomorrowNz = (() => {
      const [y, m, d] = localDayKey(new Date()).split("-").map(Number);
      return new Date(Date.UTC(y, m - 1, d + 1)).toISOString().slice(0, 10);
    })();

    // 自己登录（写法同上面 #1157 的用例：单独 grep 跑这条用例时前面
    // 的登录没跑，不能靠夹具的现成会话）。
    await login(page, REQUESTER_PHONE, "/requester/jobs");
    await page.goto(`/requester/jobs/${job.id}`);
    const copyLink = page.getByRole("link", { name: "Post a similar job" });
    await expect(copyLink).toBeVisible();
    // 等浏览器真正完成跳转再查预填（e2e 假通过排除）。
    const navigation = page.waitForURL(
      `/requester/jobs/new?from=${job.id}`,
    );
    await copyLink.click();
    await navigation;

    const title = page.getByLabel("Job title");
    await expect(title).toBeVisible();
    await expect(title).toHaveValue("E2E copy source job");
    await expect(page.getByLabel("Description")).toHaveValue(
      "Job published by the e2e main-flow fixture.",
    );
    await expect(page.getByLabel("Street address")).toHaveValue(
      "1 Smoke Test Lane",
    );
    // 日期 / 时段不按旧单预填：仍是发布页自己的 defaults（明天、
    // 09:00–11:00，同上面 #637 用例的口径；旧单的时间窗是 now+24h+slot
    // 序错开，时段几乎必然不是 09:00–11:00）。
    await expect(page.getByLabel("Date", { exact: true })).toHaveValue(
      tomorrowNz,
    );
    await expect(page.getByLabel("Start time")).toHaveValue("09:00");
    await expect(page.getByLabel("End time")).toHaveValue("11:00");
  });

  // #3334：企业名义的单开放「再发一单」。requester-1 是 seed 的 Demo
  // Organization Ltd 管理员，夹具以该企业名义发一张 open 单，从详情页点
  // 「Post a similar job」：内容与地址按源单预填，发布身份预选该企业；
  // 确认步骤显示组织名义、提交请求体带 onBehalfOf=orgId。生产构建没有
  // 支付网关，publish 在进命令层之前 503（同 #1434 用例），提交后新单
  // 归属企业的完整落库由 app/routes/requester.jobs.new.test.ts 的用例
  //（沙箱 dev 有网关）覆盖。
  test("详情页再发一单：企业单预填、发布身份预选该企业（#3334）", async () => {
    const page = requesterPage!;
    const org = await demoOrganization();
    const job = await publishE2eJob(org.id, "E2E org copy source job");

    // 自己登录（写法同上面 #3095 的用例：单独 grep 跑这条用例时前面的
    // 登录没跑，不能靠夹具的现成会话）。
    await login(page, REQUESTER_PHONE, "/requester/jobs");
    await page.goto(`/requester/jobs/${job.id}`);
    const copyLink = page.getByRole("link", { name: "Post a similar job" });
    await expect(copyLink).toBeVisible();
    // 等浏览器真正完成跳转再查预填（e2e 假通过排除）。
    const navigation = page.waitForURL(`/requester/jobs/new?from=${job.id}`);
    await copyLink.click();
    await navigation;

    const title = page.getByLabel("Job title");
    await expect(title).toBeVisible();
    await expect(title).toHaveValue("E2E org copy source job");
    await expect(page.getByLabel("Description")).toHaveValue(
      "Job published by the e2e main-flow fixture.",
    );
    await expect(page.getByLabel("Job price")).toHaveValue("120.00");
    await expect(page.getByLabel("Street address")).toHaveValue(
      "1 Smoke Test Lane",
    );
    await expect(page.getByLabel("Suburb")).toHaveValue("Mount Wellington");
    await expect(page.getByLabel("City")).toHaveValue("Auckland");
    await expect(page.getByLabel("Postcode")).toHaveValue("1060");
    // 发布身份预选该企业（?from= 的 prefill 带 onBehalfOf），不落回
    // 「以个人名义」；日期 / 时段不预填，仍是 defaults。
    const publishAs = page.getByRole("combobox", { name: "Publish as" });
    await expect(publishAs).toHaveCount(1);
    await expect(publishAs).toHaveValue(org.id);
    const tomorrowNz = (() => {
      const [y, m, d] = localDayKey(new Date()).split("-").map(Number);
      return new Date(Date.UTC(y, m - 1, d + 1)).toISOString().slice(0, 10);
    })();
    await expect(page.getByLabel("Date", { exact: true })).toHaveValue(
      tomorrowNz,
    );

    // 走到确认步骤：「Publish as」行的值只有企业名（#3693），hidden
    // onBehalfOf 带该企业 id（写法同 #1434 用例）。
    const reviewed = page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        new URL(response.url()).pathname.startsWith("/requester/jobs/new"),
    );
    await page
      .locator('form:has(input[name="price"])')
      .evaluate((form) => (form as HTMLFormElement).requestSubmit());
    expect((await reviewed).status()).toBe(200);
    await expect(
      page.getByText("Review your job", { exact: true }),
    ).toBeVisible();
    // 「Publish as」行：label 只出现一次，值只有企业名。
    const reviewAsLabel = page.getByText("Publish as", { exact: true });
    await expect(reviewAsLabel).toHaveCount(1);
    const reviewAsRow = reviewAsLabel.locator("xpath=..");
    await expect(reviewAsRow).toHaveCount(1);
    await expect(
      reviewAsRow.getByText("Demo Organization Ltd", { exact: true }),
    ).toBeVisible();
    const hidden = page.locator('input[type="hidden"][name="onBehalfOf"]');
    await expect(hidden).toHaveCount(1);
    await expect(hidden).toHaveValue(org.id);

    // 提交 publish：请求体带 onBehalfOf；生产构建没有支付网关，action
    // 在进命令层前 503（归属企业的落库断言在路由测试里）。
    const published = page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        new URL(response.url()).pathname.startsWith("/requester/jobs/new"),
    );
    const body = await hidden.evaluate((input) => {
      const form = (input as HTMLInputElement).form!;
      const intent = document.createElement("input");
      intent.type = "hidden";
      intent.name = "intent";
      intent.value = "publish";
      form.appendChild(intent);
      const fields = new FormData(form);
      form.requestSubmit();
      return {
        intent: fields.get("intent"),
        onBehalfOf: fields.get("onBehalfOf"),
      };
    });
    expect((await published).status()).toBe(503);
    expect(body.intent).toBe("publish");
    expect(body.onBehalfOf).toBe(org.id);
  });

  // Organization 名义的 Job（#767 拆 2+3，票面 Browser check）：admin
  // Member（requester-1）打开详情页能看到单子与 Organization 名，改价、
  // 取消都以 onBehalfOf 生效；非成员打开同一个 URL 与不存在的 id 一样
  // 404。非成员用现建 Requester（独占一个 context，用完即关）：共享的
  // requester-1 是 admin Member，OTHER_REQUESTER_PHONE 已被上一个用例
  // 用掉（手机号唯一）。
  test("Organization 单详情：Member 打开并改价取消，非成员 404（#767）", async ({
    browser,
  }) => {
    const page = requesterPage!;
    const organization = await seedE2eOrganization();
    const orgJob = await publishE2eJob(
      organization.id,
      "E2E org detail job",
    );

    // admin Member 打开：标题、价格与 Organization 名都可见（不是 404）。
    const response = await page.goto(`/requester/jobs/${orgJob.id}`);
    expect(response?.status()).toBe(200);
    await expect(
      page.getByRole("heading", { name: "E2E org detail job" }),
    ).toBeVisible();
    // Organization 名一行：标签 + 组织名（span 单独成元素，直接断言它）。
    await expect(
      page.getByText("E2E Organization Ltd", { exact: true }),
    ).toBeVisible();

    // #986 剩余：同一详情页的 zh-CN 视角。标题与组织名是用户内容
    // （不随语言变），按钮换成中文；Organization 标签 en / zh-CN 都是
    // 「Organization」，不能用它区分语言，改断言「更新价格」。
    await switchLang(page, "zh-CN", `/requester/jobs/${orgJob.id}`);
    await expect(
      page.getByRole("heading", { name: "E2E org detail job" }),
    ).toBeVisible();
    await expect(
      page.getByText("E2E Organization Ltd", { exact: true }),
    ).toBeVisible();
    await expect(
      page.getByRole("button", { name: "更新价格" }),
    ).toBeVisible();
    // #3303（CAN-037）：中文界面时间窗卡里 Organization 标签显示「企业」，
    // 组织名之外页面不再出现英文「Organization」（组织名是用户内容，
    // 「E2E Organization Ltd」本身带这个词，先剔掉再查）。标签是组织名
    // span 所在 <p> 里的裸文本节点，按整行文字断言。
    const orgNameRow = page
      .getByText("E2E Organization Ltd", { exact: true })
      .locator("..");
    await expect(orgNameRow).toHaveText(/^企业\s*E2E Organization Ltd$/);
    const mainText = (await page.locator("main").innerText()).replaceAll(
      "E2E Organization Ltd",
      "",
    );
    expect(mainText).not.toContain("Organization");

    // 切回 en，不把语言偏好漏给后面的步骤。先用英文按钮断言确认页面
    // 已经是英文再往下改价：后面的 getByLabel / getByRole 都按英文文案
    // 找元素（写法同 #362 发布页那段）。
    await switchLang(page, "en", `/requester/jobs/${orgJob.id}`);
    await expect(
      page.getByRole("button", { name: "Update price" }),
    ).toBeVisible();

    // 改价到 NZ$110（onBehalfOf 生效）：价格明细按新价更新。
    await page.getByLabel("New job price").fill("110");
    await page.getByRole("button", { name: "Update price" }).click();
    await expect(
      page.getByText("Job price", { exact: true }).first().locator(".."),
    ).toContainText("NZ$110.00");

    // 取消（onBehalfOf 生效）：确认框出来后确认，等提交回合完成（退款卡
    // 只在 loader 重读到 cancelled 后出现；过早 goto 会打断提交 POST，
    // 写法同 #394 用例），再断言徽章。
    await page.getByRole("button", { name: "Cancel job" }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toBeVisible();
    await dialog.getByRole("button", { name: "Cancel job" }).click();
    // 网关退款要等调度推进派发，刚取消时显示「Refund processing」（#1875）。
    // #3702 起降过价的单还多一张「降价退款」卡：改按退款卡的 h2 定位。
    await expect(
      page.getByRole("heading", { name: "Refund processing", exact: true }),
    ).toBeVisible();
    await expectJobStatus(page, orgJob.id, "Cancelled");

    // 非成员：现建 Requester 打开同一个 URL，与不存在的 id 一样 404。
    await repo.createUser({ phone: "+64210000097", role: "requester" });
    const outsiderContext = await browser.newContext({
      baseURL: process.env.E2E_BASE_URL,
    });
    const outsiderPage = await outsiderContext.newPage();
    try {
      await login(outsiderPage, "+64210000097", "/");
      const denied = await outsiderPage.goto(
        `/requester/jobs/${orgJob.id}`,
      );
      expect(denied?.status()).toBe(404);
      await expect(
        outsiderPage.getByRole("heading", { name: "Page not found" }),
      ).toBeVisible();
      await expect(outsiderPage.getByText("E2E org detail job")).toHaveCount(0);
    } finally {
      await outsiderContext.close();
    }
  });

  // 未授权 Member 与组织单的改价（#1038 决定 B、#1137 拆 3/3）：普通成员
  // （付款上限为 NULL）打开组织工单详情页能看到改价表单（非成员是 404，
  // #767 已锁）；降价照常成功——命令层对降价不查上限，提交 302 回本页、
  // 价格更新、不冒 ErrorBoundary（票面「同一人降价照常成功」的页面视角）。
  // 加价方向的 403（未授权）/ 400（超本人上限）字段提示到不了 e2e：e2e
  // 跑的是生产构建，网关开关按 #520 关着，加价在进命令层之前就被 #590 的
  // 「加价不可用」前后端一致拦下（上面 #767 的改价是降价，不受此限）。
  // 这两条提示由单元测试（app/routes/requester.jobs.$jobId.test.ts，页面
  // 与 .data 两种请求）与 dev 环境的浏览器验收覆盖；这里顺带锁定成员
  // 视角的加价拦截与禁用提交，价格保持原样。
  test("Organization 单：未授权 Member 能打开改价表单，加价被网关开关拦下，降价照常（#1038 决定 B）", async ({
    browser,
  }) => {
    const organization = await seedE2eOrganization("E2E Gate Org Ltd");
    // 手机号避开 0…96（后面 #1065 免责退出的 Worker 用它，一场 e2e 手机
    // 号唯一）与 0…97/98/99（前面用例已占）。
    const member = await repo.createUser({
      phone: "+64210000095",
      role: "requester",
    });
    await repo.addOrganizationMember({
      orgId: organization.id,
      userId: member.id,
      role: "member",
    });
    const orgJob = await publishE2eJob(
      organization.id,
      "E2E org payment gate job",
    );

    const context = await browser.newContext({
      baseURL: process.env.E2E_BASE_URL,
    });
    const page = await context.newPage();
    try {
      await login(page, "+64210000095", "/");
      await page.goto(`/requester/jobs/${orgJob.id}`);
      await expect(
        page.getByRole("button", { name: "Update price" }),
      ).toBeVisible();

      // 加价方向：输入更高的价格立即出现「加价不可用」的字段提示、提交
      // 按钮禁用（客户端判定与 action 同一判定，成员视角同个人单），
      // 点不出去、价格不动。
      await page.getByLabel("New job price").fill("130");
      await expect(
        page.getByText(
          "Online payment isn't open yet, so the price can't be increased. You can lower the price or cancel the job.",
        ),
      ).toBeVisible();
      await expect(
        page.getByRole("button", { name: "Update price" }),
      ).toBeDisabled();

      // 降价方向：未授权的普通成员降价不查上限（#1038 决定 B），提交
      // 成功回本页，价格明细按新价更新（写法同上面 #767 的改价）。
      await page.getByLabel("New job price").fill("110");
      await page.getByRole("button", { name: "Update price" }).click();
      await expect(
        page.getByText("Job price", { exact: true }).first().locator(".."),
      ).toContainText("NZ$110.00");
    } finally {
      await context.close();
    }
  });

  // 组织工单的照片对 Member 放行（#1182，票面 Browser check）：admin
  // Member（requester-1）打开 evidenceSubmitted 的组织工单详情页，验收块
  // 的开工前照片与完工照片经 /photos/:ref 真取回来（不是撕图占位，
  // naturalWidth > 0），en / zh-CN 各截一张。非成员与被移出后的 404 由
  // app/routes/photos.test.ts 覆盖（requester-1 是唯一 admin，移不出去）。
  test("组织工单详情：Member 的开工前与完工照片能加载（#1182）", async () => {
    const page = requesterPage!;
    const organization = await seedE2eOrganization("E2E Photo Org Ltd");
    const orgJob = await publishE2eJob(organization.id, "E2E org photo job");
    const assignment = await grabAndCheckIn("worker-1", orgJob.id);
    await submitEvidence("worker-1", assignment.id);

    const response = await page.goto(`/requester/jobs/${orgJob.id}`);
    expect(response?.status()).toBe(200);
    await expect(
      page.getByRole("heading", { name: "E2E org photo job" }),
    ).toBeVisible();
    await expect(
      page
        .getByRole("heading", { level: 1 })
        .getByText("Evidence submitted", { exact: true }),
    ).toBeVisible();

    // 照片数量按夹具（checkIn 1 张开工前、submitEvidence 2 张完工）逐张
    // 等解码完成：src 是 /photos/:ref 且 naturalWidth > 0（照片路由对
    // Member 放行的端到端证明）。
    async function expectPhotosLoaded(locator: Locator, count: number) {
      await expect(locator).toHaveCount(count);
      for (const photo of await locator.all()) {
        await expect(photo).toBeVisible();
        await expect(photo).toHaveAttribute("src", /^\/photos\/[0-9a-f-]{36}$/);
        await expect
          .poll(() =>
            photo.evaluate((el) => (el as HTMLImageElement).naturalWidth),
          )
          .toBeGreaterThan(0);
      }
    }
    await expectPhotosLoaded(page.getByAltText("Before start"), 1);
    await expectPhotosLoaded(page.getByAltText("After completion"), 2);
    // 整页截图（e2e/support/screenshot.ts）：让标题、状态徽章、验收区块与
    // 两组照片都在图里。
    const fullScreenshot = (path: string) => fullPageScreenshot(page, path);
    await fullScreenshot("test-results/requester-1182-org-photos-en.png");

    // zh-CN 视角：同一页照片 alt 换成中文，同样真加载。
    await switchLang(page, "zh-CN", `/requester/jobs/${orgJob.id}`);
    await expectPhotosLoaded(page.getByAltText("开工前"), 1);
    await expectPhotosLoaded(page.getByAltText("完工后"), 2);
    await fullScreenshot("test-results/requester-1182-org-photos-zh-CN.png");

    // 切回 en，不把语言偏好漏给后面的步骤（写法同 #767 用例）。
    await switchLang(page, "en", `/requester/jobs/${orgJob.id}`);
    await expect(
      page.getByAltText("Before start", { exact: true }),
    ).toHaveCount(1);
  });

  test("worker-1 访问 /requester/jobs：403 错误页", async () => {
    const page = workerPage!;
    await login(page, WORKER_PHONE, "/");
    // error-pages.spec.ts 按字母序先跑，把 worker-1 的 users.lang 设成了
    // zh-CN；本票断言的是英文 403 文案，先走真实的 /lang action 切回英文
    //（support/lang 的原生表单提交）。
    await switchLang(page, "en");
    await expect(page.getByLabel("Language")).toBeVisible();

    const response = await page.goto("/requester/jobs");
    expect(response?.status()).toBe(403);
    await expect(
      page.getByRole("heading", { name: "You don't have access to this page" }),
    ).toBeVisible();
  });

  // Job 发布照片（#2266，票面 Browser check）：沙箱 / 生产构建发布不了
  // 新单（需要在线支付网关），Job 由 publishE2eJob 发、照片经 e2ePhotoStore
  // 放进 S3 桩再 saveJobPhotoRefs 挂到单上（与发布页保存照片同一个端口）。
  // requester-1 打开详情页：照片区块标题可见、区块里恰 1 张图且真加载；
  // 没照片的单：Description 在、照片区块标题不在。Org 成员 / Operator /
  // 其他 Requester 的放行矩阵由 app/routes/photos.test.ts 覆盖；Worker
  // 的放行规则（#2267）见下一个用例。
  test("Requester 详情页显示 Job 照片（#2266）", async () => {
    const page = requesterPage!;
    const photoJob = await publishE2eJob("requester-1", "E2E job photo job");
    const ref = await e2ePhotoStore().put(
      Uint8Array.from(PLACEHOLDER_PHOTO.buffer),
      "image/png",
    );
    await repo.saveJobPhotoRefs(photoJob.id, [ref]);

    const response = await page.goto(`/requester/jobs/${photoJob.id}`);
    expect(response?.status()).toBe(200);
    await expect(
      page.getByRole("heading", { name: "E2E job photo job" }),
    ).toBeVisible();
    const photosHeading = page.getByRole("heading", {
      name: "Photos",
      exact: true,
    });
    await expect(photosHeading).toBeVisible();
    const photos = photosHeading.locator("..").locator("img");
    await expect(photos).toHaveCount(1);
    await expect(photos.first()).toHaveAttribute("src", `/photos/${ref}`);
    await expect(photos.first()).toHaveAttribute("alt", "Job photo 1");
    await expect
      .poll(() =>
        photos
          .first()
          .evaluate((el) => (el as HTMLImageElement).naturalWidth),
      )
      .toBeGreaterThan(0);
    await fullPageScreenshot(page, "test-results/requester-2266-job-photos.png");

    // 没照片的单：先断言页面主体（Description 标题）在，再断言照片区块不在。
    const plainJob = await publishE2eJob("requester-1", "E2E job without photos");
    await page.goto(`/requester/jobs/${plainJob.id}`);
    await expect(
      page.getByRole("heading", { name: "Description", exact: true }),
    ).toBeVisible();
    await expect(
      page.getByRole("heading", { name: "Photos", exact: true }),
    ).toHaveCount(0);
  });

  // #3708（#3662 拆 2，票面 Browser check）：企业单工单页的 Favorite /
  // Block 记到企业名下（owner_id = orgId）并记标记人。普通 Member 拉黑接单
  // 的 Worker → 已拉黑 + Remove，库里 ownerId 是 orgId、markedBy 是该成员，
  // 个人名下没有新行；Org Admin（requester-1）打开同一张单也看到已拉黑且
  // 有 Remove；admin 点 Remove 再拉黑后，Member 打开只见「Blocked」、没有
  // Remove（否定断言前先断言状态存在且唯一），直接 POST 撤销得 403、库不变。
  test("企业单工单页：Member 拉黑记到企业名下，admin 可撤；admin 的标记 Member 看得到但没有 Remove、POST 403（#3708）", async ({
    browser,
  }) => {
    const page = requesterPage!;
    const organization = await seedE2eOrganization("E2E Org Mark 3708 Ltd");
    const member = await repo.createUser({
      phone: "+64210003708",
      role: "requester",
      displayName: "E2E Mark Member",
    });
    await repo.addOrganizationMember({
      orgId: organization.id,
      userId: member.id,
      role: "member",
    });
    const orgJob = await publishE2eJob(organization.id, "E2E org mark job");
    const jobPath = `/requester/jobs/${orgJob.id}`;
    // 新建的 Worker 接单：不占 worker-1 在主链路里的并发名额。
    const grabber = await repo.createUser({
      phone: "+642100037081",
      role: "worker",
    });
    await grab(grabber.id, orgJob.id);
    const blockedText = (p: Page) => p.getByText("Blocked", { exact: true });
    const removeButton = (p: Page) => p.getByRole("button", { name: "Remove" });

    const context = await browser.newContext({
      baseURL: process.env.E2E_BASE_URL,
    });
    const memberPage = await context.newPage();
    try {
      // 1. Member 拉黑：已拉黑 + Remove；记在企业名下、标记人是该成员。
      await login(memberPage, "+64210003708", jobPath);
      await memberPage.goto(jobPath);
      await waitForHydration(memberPage);
      await memberPage
        .getByRole("button", { name: "Block this worker" })
        .click();
      await expect(blockedText(memberPage)).toHaveCount(1);
      await expect(removeButton(memberPage)).toBeVisible();
      await expect
        .poll(async () =>
          (await repo.listRequesterMarks(organization.id)).map((m) => ({
            workerId: m.workerId,
            kind: m.kind,
            markedBy: m.markedBy,
          })),
        )
        .toEqual([{ workerId: grabber.id, kind: "block", markedBy: member.id }]);
      await expect
        .poll(() => repo.listRequesterMarks(member.id))
        .toEqual([]);

      // 2. Org Admin 打开同一张单：已拉黑，有 Remove。单跑本用例时
      // requesterPage 还没登录（同 #3187 的写法补登录）。
      await page.goto(jobPath);
      if (page.url().includes("/login")) {
        await login(page, REQUESTER_PHONE, jobPath);
        await page.goto(jobPath);
      }
      await waitForHydration(page);
      await expect(blockedText(page)).toHaveCount(1);
      await expect(removeButton(page)).toBeVisible();

      // 3. admin 点 Remove，再拉黑：标记人变成 admin。
      await removeButton(page).click();
      const block = page.getByRole("button", { name: "Block this worker" });
      await expect(block).toBeVisible();
      await expect(blockedText(page)).toHaveCount(0);
      await waitForHydration(page);
      await block.click();
      await expect(blockedText(page)).toHaveCount(1);
      await expect(removeButton(page)).toBeVisible();
      await expect
        .poll(async () =>
          (await repo.listRequesterMarks(organization.id)).map((m) => m.markedBy),
        )
        .toEqual(["requester-1"]);

      // Member 再打开：状态存在且唯一，没有 Remove，也没有新建按钮。
      await memberPage.goto(jobPath);
      await expect(blockedText(memberPage)).toHaveCount(1);
      await expect(blockedText(memberPage)).toBeVisible();
      await expect(removeButton(memberPage)).toHaveCount(0);
      await expect(
        memberPage.getByRole("button", { name: "Block this worker" }),
      ).toHaveCount(0);

      // 绕过页面直接 POST 撤销：403，标记不变。
      const status = await memberPage.evaluate(async () => {
        const response = await fetch(location.pathname, {
          method: "POST",
          body: new URLSearchParams({ intent: "unmarkWorker", markWorkerSeq: "1" }),
          redirect: "manual",
        });
        return response.status;
      });
      expect(status).toBe(403);
      await expect
        .poll(async () =>
          (await repo.listRequesterMarks(organization.id)).map((m) => ({
            kind: m.kind,
            markedBy: m.markedBy,
          })),
        )
        .toEqual([{ kind: "block", markedBy: "requester-1" }]);
    } finally {
      await context.close();
      await repo.removeRequesterMark(organization.id, grabber.id);
      await cancelE2eJob(organization.id, orgJob.id);
    }
  });

  // #3709（#3662 拆 3）：企业单上标记 / 撤销 Worker 写审计，经运营「审计
  // 记录」页可查。本场自建 Organization（requester-1 管理员 + 专用 Member）
  // 和专用接单 Worker、general Operator。① Member 在企业单工单页收藏 →
  // audit_log 恰好 +1，审计页最新一行「Worker mark set」：操作人是 Member、
  // 主体是 Worker、对象是这条 Assignment、范围是该 Organization、理由「—」；
  // 撤销 → 恰好 +1，最新一行「Worker mark removed」；拉黑 → 恰好 +1「Worker
  // mark set」。② admin 改成收藏后，Member 直接 POST 改写 / 撤销得 403，
  // 审计条数不变。③ 个人单上 requester-1 收藏、撤销，审计条数不变。
  // ④ 审计页切中文：两个动作码显示「标记工人（收藏 / 拉黑）」「撤销工人标记」。
  // #3912：审计只记真实变化——同 kind 再标（收藏后再 POST 收藏、拉黑后
  // 再 POST 拉黑）、没有标记时撤销（停在旧页面上的提交）都照常 302，审计
  // 条数不变。
  test("企业单上标记 / 撤销 Worker 写审计：Member 收藏、撤销、拉黑各 +1 条，同 kind 重标与无标记撤销不写，403 与个人单不写，审计页中英文动作名（#3709、#3912）", async ({
    browser,
  }) => {
    const orgName = "E2E Org Mark Audit 3709 Ltd";
    const memberName = "E2E Mark Audit Member";
    const workerName = "E2E Mark Audit Worker";
    const organization = await seedE2eOrganization(orgName);
    const member = await repo.createUser({
      phone: "+642100037091",
      role: "requester",
      displayName: memberName,
    });
    await repo.addOrganizationMember({
      orgId: organization.id,
      userId: member.id,
      role: "member",
    });
    await repo.createUser({
      phone: "+642100037092",
      role: "operator",
      operatorPermission: "general",
    });
    // 新建的 Worker 接单：不占 worker-1 在主链路里的并发名额。
    const grabber = await repo.createUser({
      phone: "+642100037093",
      role: "worker",
      displayName: workerName,
    });
    const orgJob = await publishE2eJob(organization.id, "E2E org mark audit job");
    const assignment = await grab(grabber.id, orgJob.id);
    const personalJob = await publishE2eJob(
      "requester-1",
      "E2E personal mark audit job",
    );
    await grab(grabber.id, personalJob.id);
    const orgJobPath = `/requester/jobs/${orgJob.id}`;
    const personalJobPath = `/requester/jobs/${personalJob.id}`;

    const auditCount = async () =>
      Number(
        (await pool.query<{ n: string }>("select count(*) as n from audit_log"))
          .rows[0].n,
      );
    const latestRow = (p: Page) => p.locator("main tbody tr").first();
    const expectLatest = (p: Page, actor: string, action: string) =>
      expect(latestRow(p).getByRole("cell")).toHaveText([
        /\S/,
        actor,
        action,
        workerName,
        `assignment ${assignment.id.slice(0, 8)}…`,
        orgName,
        "—",
      ]);
    const removeButton = (p: Page) => p.getByRole("button", { name: "Remove" });
    // 直接 POST 工单页的标记表单（模拟停在旧页面上的提交），返回 fetch 的
    // 响应类型：302 在 redirect: "manual" 下是 opaqueredirect。
    const postMark = (p: Page, fields: Record<string, string>) =>
      p.evaluate(
        async (body) =>
          (
            await fetch(location.pathname, {
              method: "POST",
              body: new URLSearchParams(body),
              redirect: "manual",
            })
          ).type,
        { markWorkerSeq: "1", ...fields },
      );

    const memberContext = await browser.newContext({
      baseURL: process.env.E2E_BASE_URL,
    });
    const operatorContext = await browser.newContext({
      baseURL: process.env.E2E_BASE_URL,
    });
    try {
      const memberPage = await memberContext.newPage();
      const operator = await operatorContext.newPage();
      await login(operator, "+642100037092", "/operator/audit-log");
      await expect(
        operator.getByRole("heading", { level: 1, name: "Audit log" }),
      ).toBeVisible();

      // ① Member 收藏 → +1「Worker mark set」。
      await login(memberPage, "+642100037091", orgJobPath);
      await memberPage.goto(orgJobPath);
      await waitForHydration(memberPage);
      let before = await auditCount();
      await memberPage
        .getByRole("button", { name: "Favorite this worker" })
        .click();
      await expect(memberPage.getByText("Favorited", { exact: true })).toBeVisible();
      await expect(removeButton(memberPage)).toBeVisible();
      await expect.poll(auditCount).toBe(before + 1);
      await operator.reload();
      await expectLatest(operator, memberName, "Worker mark set");

      // #3912：同 kind 再收藏一次 → 仍 302，审计条数不变。
      before = await auditCount();
      expect(
        await postMark(memberPage, { intent: "markWorker", kind: "favorite" }),
      ).toBe("opaqueredirect");
      expect(await auditCount()).toBe(before);

      // 撤销 → +1「Worker mark removed」。
      before = await auditCount();
      await waitForHydration(memberPage);
      await removeButton(memberPage).click();
      const block = memberPage.getByRole("button", { name: "Block this worker" });
      await expect(block).toBeVisible();
      await expect.poll(auditCount).toBe(before + 1);
      await operator.reload();
      await expectLatest(operator, memberName, "Worker mark removed");

      // 拉黑 → +1「Worker mark set」。
      before = await auditCount();
      await waitForHydration(memberPage);
      await block.click();
      await expect(memberPage.getByText("Blocked", { exact: true })).toBeVisible();
      await expect.poll(auditCount).toBe(before + 1);
      await operator.reload();
      await expectLatest(operator, memberName, "Worker mark set");
      // #3912：同 kind 再拉黑一次 → 仍 302，审计条数不变。
      before = await auditCount();
      expect(
        await postMark(memberPage, { intent: "markWorker", kind: "block" }),
      ).toBe("opaqueredirect");
      expect(await auditCount()).toBe(before);
      // 收尾本步：Member 撤掉自己的拉黑（+1 条 remove），给下一步留空。
      await waitForHydration(memberPage);
      before = await auditCount();
      await removeButton(memberPage).click();
      await expect(block).toBeVisible();
      await expect.poll(auditCount).toBe(before + 1);
      // #3912：已经没有标记时再撤销（停在旧页面上的 Remove）→ 仍 302，
      // 审计条数不变。
      before = await auditCount();
      expect(await postMark(memberPage, { intent: "unmarkWorker" })).toBe(
        "opaqueredirect",
      );
      expect(await auditCount()).toBe(before);

      // ② admin 的收藏 Member 改不了：POST 改写 / 撤销 403，审计条数不变。
      await repo.setRequesterMark(
        organization.id,
        grabber.id,
        "favorite",
        "requester-1",
      );
      await memberPage.goto(orgJobPath);
      await expect(memberPage.getByText("Favorited", { exact: true })).toBeVisible();
      await expect(removeButton(memberPage)).toHaveCount(0);
      before = await auditCount();
      const statuses = await memberPage.evaluate(async () => {
        const post = async (fields: Record<string, string>) =>
          (
            await fetch(location.pathname, {
              method: "POST",
              body: new URLSearchParams(fields),
              redirect: "manual",
            })
          ).status;
        return [
          await post({ intent: "markWorker", kind: "block", markWorkerSeq: "1" }),
          await post({ intent: "unmarkWorker", markWorkerSeq: "1" }),
        ];
      });
      expect(statuses).toEqual([403, 403]);
      expect(await auditCount()).toBe(before);

      // ③ 个人单：requester-1 收藏、撤销，审计条数不变。单跑本用例时
      // requesterPage 还没登录（同 #3708 用例补登录）。
      const page = requesterPage!;
      await page.goto(personalJobPath);
      if (page.url().includes("/login")) {
        await login(page, REQUESTER_PHONE, personalJobPath);
        await page.goto(personalJobPath);
      }
      await waitForHydration(page);
      before = await auditCount();
      await page.getByRole("button", { name: "Favorite this worker" }).click();
      await expect(removeButton(page)).toBeVisible();
      await expect
        .poll(async () => (await repo.listRequesterMarks("requester-1")).length)
        .toBeGreaterThan(0);
      await waitForHydration(page);
      await removeButton(page).click();
      await expect(
        page.getByRole("button", { name: "Favorite this worker" }),
      ).toBeVisible();
      expect(await auditCount()).toBe(before);

      // ④ 审计页中文动作名（最新两条企业单记录是 set、remove）。
      await switchLang(operator, "zh-CN", "/operator/audit-log");
      await expect(
        operator.getByRole("heading", { level: 1, name: "审计记录" }),
      ).toBeVisible();
      const rows = operator.locator("main tbody tr");
      await expect(rows.nth(0).getByRole("cell").nth(2)).toHaveText(
        "撤销工人标记",
      );
      await expect(rows.nth(1).getByRole("cell").nth(2)).toHaveText(
        "标记工人（收藏 / 拉黑）",
      );
    } finally {
      await memberContext.close();
      await operatorContext.close();
      await repo.removeRequesterMark(organization.id, grabber.id);
      await repo.removeRequesterMark("requester-1", grabber.id);
      await cancelE2eJob(organization.id, orgJob.id);
      await cancelE2eJob("requester-1", personalJob.id);
    }
  });

  // Job 照片按 Job 可见性对 Worker 放行（#2267，#1492 拆 4/6）：沙箱 /
  // 生产构建发布不了新单，Job 由 publishE2eJob 发（requester-1、
  // general-repair、Mount Wellington），照片经 e2ePhotoStore 放进 S3 桩。
  // 现建一个 Worker（号码整场唯一；资料同 seed：常驻 Ōtāhuhu 半径 50km、
  // 全部 Category，见 WORKER3_PHONE 用例的说明），新 context 登录：
  // 开放阶段按抢单列表口径——可见 200 image/png；Service Area 改到
  // Christchurch、被 requester-1 Block 时都 404（与「不存在」同一个
  // 404），改回 / 解除后又是 200。Grab 后本单 Worker 200、worker-1（不是
  // 本单 Worker）404；取消后连本单 Worker 也 404，requester-1 仍 200。
  // 缺 Credential 一格由 app/routes/photos.test.ts 覆盖。
  test("Worker 按 Job 可见性取 Job 照片：开放可见 / 出 Service Area / 被 Block / Grab 后 / 取消后（#2267）", async ({
    browser,
  }) => {
    const job = await publishE2eJob("requester-1", "E2E worker job photo job");
    const ref = await e2ePhotoStore().put(
      Uint8Array.from(PLACEHOLDER_PHOTO.buffer),
      "image/png",
    );
    await repo.saveJobPhotoRefs(job.id, [ref]);
    const photoPath = `/photos/${ref}`;

    const viewer = await repo.createUser({
      phone: "+64210002267",
      role: "worker",
    });
    const profile = {
      userId: viewer.id,
      homeSuburb: "Ōtāhuhu",
      homeCity: "Auckland",
      radiusKm: 50,
      categoryIds: PRESET_CATEGORIES.map((category) => category.id),
      equipment: [...EQUIPMENT_IDS],
    };
    await repo.saveWorkerProfile(profile);

    const context = await browser.newContext({
      baseURL: process.env.E2E_BASE_URL,
    });
    const page = await context.newPage();
    const expectPhoto = async (target: Page, status: 200 | 404) => {
      const response = await target.request.get(photoPath);
      expect(response.status()).toBe(status);
      if (status === 200) {
        expect(response.headers()["content-type"]).toBe("image/png");
        expect((await response.body()).byteLength).toBe(
          PLACEHOLDER_PHOTO.buffer.byteLength,
        );
      }
    };
    try {
      await login(page, "+64210002267", "/worker/jobs");
      // 抢单列表能看到这张单——照片与列表同一套口径。
      // 分页后（#3089）逐页找这张单的卡片。
      await expect(
        await gotoOpenJobCard(page, job.id, { navigate: false }),
      ).not.toHaveCount(0);
      await expectPhoto(page, 200);
      // 浏览器直接打开原图地址：200，渲染出图片。
      const navigation = await page.goto(photoPath);
      expect(navigation?.status()).toBe(200);
      expect(navigation?.headers()["content-type"]).toBe("image/png");

      // 出 Service Area：常驻改到 Christchurch → 404；改回 → 200。
      await repo.saveWorkerProfile({
        ...profile,
        homeSuburb: "Riccarton",
        homeCity: "Christchurch",
      });
      await expectPhoto(page, 404);
      await repo.saveWorkerProfile(profile);
      await expectPhoto(page, 200);

      // 被 Requester Block → 404；解除 → 200。
      await repo.setRequesterMark("requester-1", viewer.id, "block");
      await expectPhoto(page, 404);
      await repo.removeRequesterMark("requester-1", viewer.id);
      await expectPhoto(page, 200);

      // Grab 后：本单 Worker 200，worker-1（不是本单 Worker）404。
      await grab(viewer.id, job.id);
      await expectPhoto(page, 200);
      await expectPhoto(workerPage!, 404);

      // 取消后：连本单 Worker 也 404；本单 Requester 仍 200。
      await cancelE2eJob("requester-1", job.id);
      await expectPhoto(page, 404);
      await expectPhoto(requesterPage!, 200);
    } finally {
      await context.close();
    }
  });

  // Worker 的 Job 详情页显示照片（#2268，#1492 拆 5/6，票面 Browser
  // check）：Job 由 publishE2eJob 发（Mount Wellington），照片经
  // e2ePhotoStore 放进 S3 桩再 saveJobPhotoRefs。现建一个 Worker（号码
  // 整场唯一，资料同 #2267 用例），新 context 登录：带照片的开放单详情页
  // 有「Photos」区块、恰 1 张图（alt「Job photo 1」）且真加载；没照片的
  // 开放单先断言 Description 在、再断言没有照片区块；Grab 后本单 Worker
  // 仍看到照片。loader 判不可见时返回空 photoSrcs 由
  // app/routes/worker.jobs.$jobId.test.ts 覆盖。
  test("Worker 详情页显示 Job 照片：开放单有图 / 无照片单无区块 / Grab 后仍可见（#2268）", async ({
    browser,
  }) => {
    const photoJob = await publishE2eJob(
      "requester-1",
      "E2E worker detail photo job",
    );
    const ref = await e2ePhotoStore().put(
      Uint8Array.from(PLACEHOLDER_PHOTO.buffer),
      "image/png",
    );
    await repo.saveJobPhotoRefs(photoJob.id, [ref]);
    const plainJob = await publishE2eJob(
      "requester-1",
      "E2E worker detail plain job",
    );

    const viewer = await repo.createUser({
      phone: "+64210002268",
      role: "worker",
    });
    await repo.saveWorkerProfile({
      userId: viewer.id,
      homeSuburb: "Ōtāhuhu",
      homeCity: "Auckland",
      radiusKm: 50,
      categoryIds: PRESET_CATEGORIES.map((category) => category.id),
      equipment: [...EQUIPMENT_IDS],
    });

    const context = await browser.newContext({
      baseURL: process.env.E2E_BASE_URL,
    });
    const page = await context.newPage();
    const expectOnePhoto = async () => {
      const photosHeading = page.getByRole("heading", {
        name: "Photos",
        exact: true,
      });
      await expect(photosHeading).toBeVisible();
      const photos = photosHeading.locator("..").locator("img");
      await expect(photos).toHaveCount(1);
      await expect(photos.first()).toHaveAttribute("src", `/photos/${ref}`);
      await expect(photos.first()).toHaveAttribute("alt", "Job photo 1");
      await expect
        .poll(() =>
          photos
            .first()
            .evaluate((el) => (el as HTMLImageElement).naturalWidth),
        )
        .toBeGreaterThan(0);
    };
    try {
      await login(page, "+64210002268", `/worker/jobs/${photoJob.id}`);
      await expect(
        page.getByRole("heading", { name: "E2E worker detail photo job" }),
      ).toBeVisible();
      await expectOnePhoto();
      await fullPageScreenshot(page, "test-results/worker-2268-job-photos.png");

      // 没照片的开放单：页面主体在，照片区块不在。
      const response = await page.goto(`/worker/jobs/${plainJob.id}`);
      expect(response?.status()).toBe(200);
      await expect(
        page.getByRole("heading", { name: "Description", exact: true }),
      ).toBeVisible();
      await expect(
        page.getByRole("heading", { name: "Photos", exact: true }),
      ).toHaveCount(0);

      // Grab 后本单 Worker 打开详情页仍看到照片。
      await grab(viewer.id, photoJob.id);
      await page.goto(`/worker/jobs/${photoJob.id}`);
      await expectOnePhoto();
    } finally {
      await context.close();
    }
  });

  // #1316：Organization 管理员的付款方式页，对象是 seed 建的演示
  // Organization（requester-1 当管理员；主链路的 "E2E Organization Ltd" 是
  // 另一个组织，按名字区分）。生产构建没配 Stripe 密钥：Worker 是 403
  //（角色门禁在前），管理员自己访问是 503（收款开关关闭）。未绑定 / 已绑定
  // 的正常态生产走不到，截图见浏览器验收。
  test("付款方式页：worker-1 访问 403，管理员在生产未配 Stripe 时 503（#1316）", async () => {
    const path = await demoOrganizationPaymentMethodPath();

    // Worker：上一步已登录、已切回英文。
    await expectPaymentMethodPageForbidden(workerPage!, path);

    // 管理员（requesterPage，英文）：收款开关关闭，loader 抛 503，root
    // 错误页照实显示状态码。
    const requester = requesterPage!;
    const adminResponse = await requester.goto(path);
    expect(adminResponse?.status()).toBe(503);
    await expect(requester.getByText("503", { exact: true })).toBeVisible();
    await expect(
      requester.getByRole("heading", { name: "Something went wrong" }),
    ).toBeVisible();
  });

  // #2177：Worker 打开「我的 Organization」列表页与 .data 都是 403。
  test("我的 Organization：worker-1 访问页面与 .data 都是 403（#2177）", async () => {
    await expectPaymentMethodPageForbidden(
      workerPage!,
      "/requester/organizations",
    );
    // #2178：注册页同样 403（页面与 .data）。
    await expectPaymentMethodPageForbidden(
      workerPage!,
      "/requester/organizations/new",
    );
  });

  // #2182（票面 Browser check）：Organization 名下 Job 列表页。新建一个
  // Organization（requester-1 管理员）再加一个 Member（手机号 …2182 整场
  // 唯一）：组织下还没单时显示空状态；以组织名义发一张单、Member 个人名下
  // 发一张、Demo Organization Ltd 名下发一张后，Member 从「我的
  // Organization」点该行的「Jobs」进 /requester/organizations/<id>/jobs，
  // 本组织那一行存在且唯一（标题链到详情页、带状态徽章与价格），另外两张
  // 不出现；点标题进 /requester/jobs/<jobId>。最后 worker-1（上面已登录、
  // 已切回英文）访问页面与 .data 都是 403。
  test("Organization Job 列表：Member 从列表页进入只看到本组织的单，空状态，worker-1 403（#2182）", async ({
    browser,
  }) => {
    const member = await repo.createUser({
      phone: "+64210002182",
      role: "requester",
    });
    const organization = await seedE2eOrganization("E2E Org Jobs Ltd");
    await repo.addOrganizationMember({
      orgId: organization.id,
      userId: member.id,
      role: "member",
    });
    const jobsPath = `/requester/organizations/${organization.id}/jobs`;

    const context = await browser.newContext({
      baseURL: process.env.E2E_BASE_URL,
    });
    const page = await context.newPage();
    try {
      await login(page, "+64210002182", jobsPath);
      await expect(
        page.getByRole("heading", { level: 1, name: "Organization jobs" }),
      ).toBeVisible();
      await expect(
        page.getByText("No jobs in this Organization yet"),
      ).toBeVisible();
      await expect(page.locator("table")).toHaveCount(0);

      const orgJob = await publishE2eJob(
        organization.id,
        "E2E org jobs list job",
      );
      const personalJob = await publishE2eJob(
        member.id,
        "E2E org jobs personal job",
      );
      const demoOrg = await demoOrganization();
      const otherOrgJob = await publishE2eJob(
        demoOrg.id,
        "E2E org jobs other org job",
      );

      await page.goto("/requester/organizations");
      const orgRow = page
        .locator("[data-organization-row]")
        .filter({ hasText: "E2E Org Jobs Ltd" });
      await expect(orgRow).toHaveCount(1);
      await orgRow.getByRole("link", { name: "Jobs" }).click();
      await expect(page).toHaveURL(new RegExp(`${jobsPath}$`));
      await expect(
        page.getByRole("heading", { level: 1, name: "Organization jobs" }),
      ).toBeVisible();

      const orgLink = page.locator(
        `tbody a[href="/requester/jobs/${orgJob.id}"]`,
      );
      await expect(orgLink).toHaveCount(1);
      await expect(orgLink).toHaveText("E2E org jobs list job");
      // 手机卡片列表（R5-16，#3033）里也有同一链接，表格行按 tbody 内找。
      const row = page.locator("tbody tr").filter({
        has: page.locator(`a[href="/requester/jobs/${orgJob.id}"]`),
      });
      await expect(
        row.getByText("Waiting for a worker", { exact: true }),
      ).toBeVisible();
      await expect(row.getByText("NZ$120.00", { exact: true })).toBeVisible();
      await expect(row.getByText("NZ$6.00", { exact: true })).toBeVisible();
      await expect(page.locator("tbody tr")).toHaveCount(1);
      await expect(
        page.locator(`a[href="/requester/jobs/${personalJob.id}"]`),
      ).toHaveCount(0);
      await expect(
        page.locator(`a[href="/requester/jobs/${otherOrgJob.id}"]`),
      ).toHaveCount(0);

      await orgLink.click();
      await expect(page).toHaveURL(new RegExp(`/requester/jobs/${orgJob.id}$`));
      await expect(
        page
          .getByRole("heading", { level: 1 })
          .getByText("E2E org jobs list job"),
      ).toBeVisible();
    } finally {
      await context.close();
    }

    await expectPaymentMethodPageForbidden(workerPage!, jobsPath);
  });

  // #3624（票面 Browser check 的沉淀）：企业 Job 列表服务端分页，每页
  // 50 条。专用 Organization + 专用 Member（手机号 …3624 整场唯一）：51 张
  // 单挂在 org 名下、状态 cancelled、publishedAt 从 2020 年逐分钟递增——
  // 排在运营 Job 列表的最后（publishedAt 倒序），不把别的用例的单挤出
  // 运营列表第 1 页，也不进任何人的个人列表（requesterId 是 orgId）。
  // 第 1 页是最新 50 张（最早那张不在），点「下一页」到 ?page=2 看到最早
  // 那张；?page=99 越界压回最后一页。
  test("Organization Job 列表：?page= 服务端分页，第 1 页 50 张，翻页看到最早那张（#3624）", async ({
    browser,
  }) => {
    const member = await repo.createUser({
      phone: "+64210003624",
      role: "requester",
    });
    const organization = await seedE2eOrganization("E2E Org Pager Ltd");
    await repo.addOrganizationMember({
      orgId: organization.id,
      userId: member.id,
      role: "member",
    });
    const jobsPath = `/requester/organizations/${organization.id}/jobs`;
    const base = Date.UTC(2020, 0, 1);
    const jobs: { id: string }[] = [];
    for (let i = 0; i < 51; i++) {
      const publishedAt = new Date(base + i * 60 * 1000);
      const saved = await rawRepo.saveJob({
        requesterId: organization.id,
        title: `E2E org pager job ${String(i + 1).padStart(3, "0")}`,
        description: {
          text: "Filler job for organization pagination.",
          lang: "en",
        },
        price: 5000,
        timeWindow: {
          start: publishedAt,
          end: new Date(publishedAt.getTime() + 2 * 60 * 60 * 1000),
        },
        status: "cancelled",
        publishedAt,
      });
      jobs.push(saved);
    }
    const oldest = jobs[0]!;
    const newest = jobs[50]!;

    const context = await browser.newContext({
      baseURL: process.env.E2E_BASE_URL,
    });
    const page = await context.newPage();
    try {
      await login(page, "+64210003624", jobsPath);
      const pager = page.getByRole("navigation", { name: "Pagination" });

      // 第 1 页：最新 50 张（最新那张在、最早那张不在），分页条显示
      // 页码与总数。
      await expect(page.locator("tbody tr")).toHaveCount(50);
      await expect(pager.getByText("Page 1 of 2 · 51 total")).toBeVisible();
      const newestLink = page.locator(
        `tbody a[href="/requester/jobs/${newest.id}"]`,
      );
      await expect(newestLink).toHaveCount(1);
      await expect(newestLink).toHaveText("E2E org pager job 051");
      await expect(
        page.locator(`a[href="/requester/jobs/${oldest.id}"]`),
      ).toHaveCount(0);

      // 下一页：URL 带 ?page=2，最早那张出现在表格里。
      await pager.getByRole("link", { name: "Next" }).click();
      await expect(page).toHaveURL(new RegExp(`${jobsPath}\\?page=2$`));
      await expect(pager.getByText("Page 2 of 2 · 51 total")).toBeVisible();
      await expect(page.locator("tbody tr")).toHaveCount(1);
      await expect(
        page.locator(`tbody a[href="/requester/jobs/${oldest.id}"]`),
      ).toHaveCount(1);

      // 越界 ?page=99 压回最后一页：显示的还是最早那张。
      await page.goto(`${jobsPath}?page=99`);
      await expect(pager.getByText("Page 2 of 2 · 51 total")).toBeVisible();
      await expect(
        page.locator(`tbody a[href="/requester/jobs/${oldest.id}"]`),
      ).toHaveCount(1);
    } finally {
      await context.close();
    }
  });

  // #3625（票面 Browser check 的沉淀）：发单方 Job 列表服务端分页——个人
  // 单与所属 Organization 的单合并成一个发布主体集合、一次取页。专用
  // requester（手机号 …3625 整场唯一）+ 专用 Organization：51 张单交错
  // 挂在个人与 org 名下（偶数序号 org、奇数序号个人，含最早一张在 org
  // 名下）、状态 cancelled、publishedAt 从 2020 年逐分钟递增——排在运营
  // Job 列表的最后，也不进任何别人的个人列表（requesterId 都不是他们）。
  // 第 1 页是合并后最新的 50 张，点「下一页」到 ?page=2 看到最早那张
  //（org 名下，Organization 名列照常显示），回第 1 页最新的那张在最前。
  test("Requester Job 列表：?page= 服务端分页，个人单与 Organization 单合并取页（#3625）", async ({
    browser,
  }) => {
    const member = await repo.createUser({
      phone: "+64210003625",
      role: "requester",
    });
    const organization = await seedE2eOrganization("E2E Requester Pager Ltd");
    await repo.addOrganizationMember({
      orgId: organization.id,
      userId: member.id,
      role: "member",
    });
    const jobsPath = "/requester/jobs";
    const base = Date.UTC(2020, 0, 1);
    const jobs: { id: string }[] = [];
    for (let i = 0; i < 51; i++) {
      const publishedAt = new Date(base + i * 60 * 1000);
      const saved = await rawRepo.saveJob({
        requesterId: i % 2 === 0 ? organization.id : member.id,
        title: `E2E requester pager job ${String(i + 1).padStart(3, "0")}`,
        description: {
          text: "Filler job for requester pagination.",
          lang: "en",
        },
        price: 5000,
        timeWindow: {
          start: publishedAt,
          end: new Date(publishedAt.getTime() + 2 * 60 * 60 * 1000),
        },
        status: "cancelled",
        publishedAt,
      });
      jobs.push(saved);
    }
    const oldest = jobs[0]!;
    const newest = jobs[50]!;

    const context = await browser.newContext({
      baseURL: process.env.E2E_BASE_URL,
    });
    const page = await context.newPage();
    try {
      await login(page, "+64210003625", jobsPath);
      const pager = page.getByRole("navigation", { name: "Pagination" });

      // 第 1 页：合并后最新 50 张（最新那张在、最早那张不在），分页条
      // 显示页码与总数；最新那张挂 org 名下，Organization 名列照常显示。
      await expect(page.locator("tbody tr")).toHaveCount(50);
      await expect(pager.getByText("Page 1 of 2 · 51 total")).toBeVisible();
      const newestLink = page.locator(
        `tbody a[href="/requester/jobs/${newest.id}"]`,
      );
      await expect(newestLink).toHaveCount(1);
      await expect(newestLink).toHaveText("E2E requester pager job 051");
      await expect(
        page
          .locator("tbody tr")
          .filter({ has: page.locator(`a[href="/requester/jobs/${newest.id}"]`) }),
      ).toContainText("E2E Requester Pager Ltd");
      await expect(
        page.locator(`a[href="/requester/jobs/${oldest.id}"]`),
      ).toHaveCount(0);

      // 下一页：URL 带 ?page=2，只有最早那张（org 名下，名列照常显示）。
      await pager.getByRole("link", { name: "Next" }).click();
      await expect(page).toHaveURL(new RegExp(`${jobsPath}\\?page=2$`));
      await expect(pager.getByText("Page 2 of 2 · 51 total")).toBeVisible();
      await expect(page.locator("tbody tr")).toHaveCount(1);
      const oldestLink = page.locator(
        `tbody a[href="/requester/jobs/${oldest.id}"]`,
      );
      await expect(oldestLink).toHaveCount(1);
      await expect(oldestLink).toHaveText("E2E requester pager job 001");
      await expect(
        page
          .locator("tbody tr")
          .filter({ has: page.locator(`a[href="/requester/jobs/${oldest.id}"]`) }),
      ).toContainText("E2E Requester Pager Ltd");

      // 回第 1 页：URL 的 ?page= 去掉，最新那张回到第一行。
      await pager.getByRole("link", { name: "Previous" }).click();
      await expect(page).toHaveURL(new RegExp(`${jobsPath}$`));
      await expect(pager.getByText("Page 1 of 2 · 51 total")).toBeVisible();
      await expect(
        page.locator("tbody tr").first(),
      ).toContainText("E2E requester pager job 051");
    } finally {
      await context.close();
    }
  });

  // #2013（票面 Browser check）：Worker 打开 Operator「Worker」列表得 403
  //（页面与 .data）。worker-1 上面已登录、已切回英文。
  test("Worker 列表：worker-1 访问 /operator/workers 与 .data 都是 403（#2013）", async () => {
    const page = workerPage!;
    const response = await page.goto("/operator/workers");
    expect(response?.status()).toBe(403);
    await expect(
      page.getByRole("heading", { name: "You don't have access to this page" }),
    ).toBeVisible();
    const origin = new URL(process.env.E2E_BASE_URL!).origin;
    const dataResponse = await page.request.get(`${origin}/operator/workers.data`);
    expect(dataResponse.status()).toBe(403);
  });

  // #2015：Worker 打开 Operator 的 Ban 历史详情页同样 403（页面与 .data）。
  test("Ban 历史详情：worker-1 访问 /operator/workers/:id 与 .data 都是 403（#2015）", async () => {
    const page = workerPage!;
    const response = await page.goto("/operator/workers/worker-2");
    expect(response?.status()).toBe(403);
    await expect(
      page.getByRole("heading", { name: "You don't have access to this page" }),
    ).toBeVisible();
    const origin = new URL(process.env.E2E_BASE_URL!).origin;
    const dataResponse = await page.request.get(
      `${origin}/operator/workers/worker-2.data`,
    );
    expect(dataResponse.status()).toBe(403);
  });

  // #1319 / #1390：付款方式 action（intent=start / confirm / remove）的门禁，
  // 文档 POST 与页面实际发的 .data POST 都测。
  // - Worker：角色门禁在前，403。
  // - 跨站 POST（管理员会话）：带外站 Origin / Origin: null 的请求先被框架的
  //   CSRF 检查挡下（400），只断言 4xx（见 expectActionRejected）；框架放行、
  //   只能靠路由自己的同源校验（rejectCrossSitePost）挡的是「只带外站
  //   Referer」和「不带任何来源头」两种，必须是 403。这几种都用管理员发：
  //   去掉同源校验，请求会进到 action（start 得 503、confirm 得 400、remove
  //   在生产 e2e 的未绑定状态下直接成功），403 只能来自它。被拒的响应都
  //   不带 Set-Cookie。
  // - 管理员同源发 intent=start：生产构建没配 Stripe 密钥，收款开关关闭，
  //   action 返回 503（不建 Customer / SetupIntent 由路由测试锁住）。
  test("付款方式页：action（start / confirm / remove）的门禁——Worker 403、跨站 POST 被拒、开关关闭时 start 得 503（#1319、#1390）", async () => {
    const path = await demoOrganizationPaymentMethodPath();
    const origin = new URL(process.env.E2E_BASE_URL!).origin;
    const requester = requesterPage!;
    const crossSiteCases: Array<[string, Record<string, string>, "4xx" | 403]> =
      [
        ["外站 Origin", { Origin: "https://evil.example" }, "4xx"],
        ["Origin: null", { Origin: "null" }, "4xx"],
        ["只带外站 Referer", { Referer: "https://evil.example/" }, 403],
        ["不带任何来源头", {}, 403],
      ];

    for (const form of PAYMENT_METHOD_ACTION_FORMS) {
      for (const target of PAYMENT_METHOD_ACTION_TARGETS) {
        const label = `intent=${form.intent}${target}`;
        // Worker（上一步已登录、英文）。
        await expectActionRejected(
          workerPage!.request.post(`${origin}${path}${target}`, {
            form,
            headers: { Origin: origin },
            maxRedirects: 0,
          }),
          403,
          `Worker 同源 ${label}`,
        );

        // 管理员：跨站与缺同源证据的 POST。
        for (const [caseLabel, headers, expected] of crossSiteCases) {
          await expectActionRejected(
            requester.request.post(`${origin}${path}${target}`, {
              form,
              headers,
              maxRedirects: 0,
            }),
            expected,
            `管理员 ${caseLabel} ${label}`,
          );
        }
      }
    }

    // 管理员同源发 intent=start：收款开关关闭 → 503。文档 POST 由 root 错误
    // 页接住；.data POST 保留状态码，返回体是 action 返回的数据。
    const startDocument = await requester.request.post(`${origin}${path}`, {
      form: { intent: "start" },
      headers: { Origin: origin },
      maxRedirects: 0,
    });
    expect(startDocument.status()).toBe(503);
    expect(await startDocument.text()).toContain("Something went wrong");

    const startData = await requester.request.post(`${origin}${path}.data`, {
      form: { intent: "start" },
      headers: { Origin: origin },
      maxRedirects: 0,
    });
    expect(startData.status()).toBe(503);
    // 单次抓取的线格式（turbo-stream 的 JSON 数组）：只有 paymentsUnavailable
    // 一个字段，整个响应体里没有 clientSecret，所以整条比对。
    const payload: unknown = await startData.json();
    expect(payload).toEqual([{ _1: 2 }, "data", { _3: 4 }, "paymentsUnavailable", true]);

    // #1923：confirm 被命令层拒绝不再抛给错误页，按返回体回 { bindFailed:
    // true }、状态原样（形状不合法的 setupIntentId 在命令层是 403），页面
    // 留在原地提示「绑定失败」。返回体只有这个标记，不带任何 id。
    const confirmRejected = await requester.request.post(
      `${origin}${path}.data`,
      {
        form: { intent: "confirm", setupIntentId: "not a setup intent" },
        headers: { Origin: origin },
        maxRedirects: 0,
      },
    );
    expect(confirmRejected.status()).toBe(403);
    expect(await confirmRejected.json()).toEqual([
      { _1: 2 },
      "data",
      { _3: 4 },
      "bindFailed",
      true,
    ]);

    // 缺 setupIntentId（#1923 决定 3 的这一半自 #3309 起改掉）：仍是 400，
    // 但按返回体回 { bindFailed: true }，页面留在原地提示「绑定失败」，
    // 不再抛进错误边界。返回体只有这个标记，不带任何 id。
    const confirmMalformed = await requester.request.post(
      `${origin}${path}.data`,
      {
        form: { intent: "confirm" },
        headers: { Origin: origin },
        maxRedirects: 0,
      },
    );
    expect(confirmMalformed.status()).toBe(400);
    expect(await confirmMalformed.json()).toEqual([
      { _1: 2 },
      "data",
      { _3: 4 },
      "bindFailed",
      true,
    ]);
  });

  // #3637：/lang、/logout 是资源路由，跨站 Origin（外站或 null）的 POST 回
  // 空体 400，与 UI 路由 action 被框架 CSRF 检查拒绝时的 400 一致；拿不到
  // 同源证据的（只带外站 Referer、不带任何来源头）仍 403。被拒的请求不带
  // Set-Cookie、不写库：之后 requester 仍登录、界面语言仍是英文。
  test("/lang、/logout 跨站 POST：外站 Origin / Origin: null 400，外站 Referer 与无来源头 403，会话与语言不变（#3637）", async () => {
    const requester = requesterPage!;
    const origin = new URL(process.env.E2E_BASE_URL!).origin;
    const cases: Array<[string, Record<string, string>, 400 | 403]> = [
      ["外站 Origin", { Origin: "https://evil.example" }, 400],
      ["Origin: null", { Origin: "null" }, 400],
      ["只带外站 Referer", { Referer: "https://evil.example/" }, 403],
      ["不带任何来源头", {}, 403],
    ];
    const targets: Array<[string, Record<string, string>]> = [
      ["/lang", { lang: "zh-CN", redirectTo: "/requester/jobs" }],
      ["/logout", {}],
    ];

    for (const [path, form] of targets) {
      for (const [caseLabel, headers, expected] of cases) {
        const response = await requester.request.post(`${origin}${path}`, {
          form,
          headers,
          maxRedirects: 0,
        });
        const label = `${path} ${caseLabel}`;
        expect(response.status(), `${label}：状态码`).toBe(expected);
        expect(await response.text(), `${label}：空响应体`).toBe("");
        expect(
          response
            .headersArray()
            .filter((header) => header.name.toLowerCase() === "set-cookie"),
          `${label}：不带 Set-Cookie`,
        ).toEqual([]);
      }
    }

    // 会话没被点掉、users.lang 没被改：仍停在 requester 页面，界面是英文。
    const page = await requester.goto("/requester/jobs");
    expect(page?.status()).toBe(200);
    await expect(requester).toHaveURL(/\/requester\/jobs$/);
    await expect(requester.locator("html")).toHaveAttribute("lang", "en");
  });

  // #829：worker-1 已登录时直接 POST 地址查询资源路由，requireRole 挡成 403。
  test("地址查询资源路由：worker-1 直接 POST 得 403（#829）", async () => {
    const page = workerPage!;
    const origin = new URL(process.env.E2E_BASE_URL!).origin;
    const response = await page.request.post("/requester/address-lookup", {
      form: { intent: "suggest", q: "Queen St" },
      headers: { Origin: origin },
    });
    expect(response.status()).toBe(403);
  });

  // 账号页（#1030，Worker）：三个角色共用一页，Worker 外壳也能打开，
  // 姓名为空（种子账号没填，且 Requester 用例结束时已清空）。
  test("账号页：Worker 外壳打开，姓名输入框为空（#1030）", async () => {
    const page = workerPage!;
    await page.goto("/account");
    await expect(
      page.getByText(
        "Your display name is optional and only visible to you and Operators.",
      ),
    ).toBeVisible();
    await expect(page.getByLabel("Display name")).toHaveValue("");
    // 外壳是 Worker 的：Worker 导航里有「Earnings」入口（Requester /
    // Operator 外壳都没有）。
    await expect(
      page
        .getByRole("navigation", { name: "Worker main navigation" })
        .getByRole("link", { name: "Earnings" }),
    ).toBeVisible();
  });

  // Worker 侧（#235，票面 Browser check）：可抢列表 → 详情抢单 → Assignment
  // 详情 → 列表消失 → worker-2 看「已被抢走」→ requester 打开 worker 区 403。
  // 夹具发过两张同名单（本单与「别的 Requester」那张，标题都是
  // E2E main flow job），列表断言用卡片链接的 href 区分。
  test("worker-1 可抢列表：有夹具发布的 Job，卡片上没有抢单按钮", async () => {
    const page = workerPage!;
    // 抢单页分页后（#3089）：逐页找这张单的卡片，不假设它在第 1 页。
    const card = await gotoOpenJobCard(page, jobId);
    await expect(card).toBeVisible();
    await expect(card).toContainText("E2E main flow job");
    await expect(card).toContainText("NZ$120.00");
    // Requester 评分（#490，票面 Browser check）：夹具没有评分，卡片
    // 第三行显示「暂无评分」；有评分的展示走路由与渲染测试。
    await expect(card).toContainText("No ratings yet");
    // 卡片是整卡链接，不带抢单按钮（抢单只在详情页底部操作栏）。
    await expect(card.getByRole("button")).toHaveCount(0);
  });

  // 抢单列表实时更新（#2194，#1108 拆 4/5，票面 Browser check）：列表页连
  // /worker/job-list-events（200、text/event-stream），首次 open 不重新加载；
  // 1 秒内三次 pg_notify('job_opened') 只多一条 /worker/jobs.data；
  // visibilityState 变 hidden 时关掉连接、后台期间的通知不加载，变回
  // visible 建新连接并多一条（#2250）。另开一个同 context 的标签页（共用
  // worker-1 的会话），用 init script 包一层 EventSource 记录 open 次数和
  // 实例——只有连上之后发的通知才会推到这条连接。
  // 无头浏览器切标签不改 visibilityState，所以直接改属性并派发事件。
  //
  // 「不该加载」的计数不能动作后立刻读（request 事件异步送回，改坏了也可能
  // 读到旧值）：每条都等后一个正向动作发出的请求到达再用 expect.poll 断言
  // 总数恰好为 N。同一页面的 request 事件按发出顺序送达，后一个请求的事件
  // 到了，之前多出来的请求事件一定已经在 dataRequests 里。后一个请求按记录
  // 时刻认（晚于正向动作开始的时刻），不会被多出来的那条冒充。
  test("worker-1 可抢列表：收到变化信号防抖后重新加载一次，切到后台断开、切回前台重连再加载一次（#2194、#2250）", async () => {
    const page = await workerPage!.context().newPage();
    try {
      await page.addInitScript(() => {
        const w = window as unknown as {
          __jobListOpens: number;
          __jobListSources: EventSource[];
          EventSource: typeof EventSource;
        };
        w.__jobListOpens = 0;
        w.__jobListSources = [];
        const Native = w.EventSource;
        w.EventSource = class extends Native {
          constructor(url: string | URL, init?: EventSourceInit) {
            super(url, init);
            w.__jobListSources.push(this);
            this.addEventListener("open", () => {
              w.__jobListOpens += 1;
            });
          }
        };
      });
      const dataRequests: { url: string; at: number }[] = [];
      page.on("request", (request) => {
        if (new URL(request.url()).pathname === "/worker/jobs.data") {
          dataRequests.push({ url: request.url(), at: Date.now() });
        }
      });
      // 等一条在 since 之后记录到的 .data 请求（正向动作发出的那条）。
      const waitForDataSince = (since: number) =>
        expect
          .poll(() => dataRequests.filter((entry) => entry.at >= since).length)
          .toBeGreaterThanOrEqual(1);

      // 抢单页分页后（#3089）：先逐页找到夹具单所在的页，再整页打开那一页
      // 等 SSE 连上（整页加载会重置 __jobListOpens）；找页时点「下一页」
      // 发的 .data 不算进下面的计数，清掉。
      await gotoOpenJobCard(page, jobId);
      const jobPageUrl = page.url();
      dataRequests.length = 0;
      const [events] = await Promise.all([
        page.waitForResponse(
          (response) =>
            new URL(response.url()).pathname === "/worker/job-list-events",
        ),
        page.goto(jobPageUrl),
      ]);
      expect(events.status()).toBe(200);
      expect(events.headers()["content-type"]).toContain("text/event-stream");
      await expect(
        page.locator(`a[href="/worker/jobs/${jobId}"]`),
      ).toBeVisible();
      await expect
        .poll(() =>
          page.evaluate(
            () =>
              (window as unknown as { __jobListOpens: number }).__jobListOpens,
          ),
        )
        .toBe(1);

      // 1 秒内三次变化信号 → 防抖后恰好一条 .data；同时锁住首次 open 不触发
      // 重新加载（否则总数是 2）。防抖那条最早在最后一次通知后 1 秒发出，
      // 按「通知发完 + 半个防抖窗口」认它：首次 open 若误触发，那条在通知
      // 之前就发了，认不成它。
      for (let i = 0; i < 3; i += 1) {
        await pool.query("select pg_notify('job_opened', 'e2e')");
      }
      await waitForDataSince(Date.now() + 500);
      await expect.poll(() => dataRequests.length).toBe(1);

      const setVisibility = (state: "hidden" | "visible") =>
        page.evaluate((value) => {
          Object.defineProperty(document, "visibilityState", {
            configurable: true,
            get: () => value,
          });
          document.dispatchEvent(new Event("visibilitychange"));
        }, state);

      const readSources = () =>
        page.evaluate(() =>
          (
            window as unknown as { __jobListSources: EventSource[] }
          ).__jobListSources.map((source) => source.readyState),
        );

      // 变 hidden：唯一的连接被关掉（CLOSED = 2），后台期间再来的变化信号
      // 没有连接接收。
      await setVisibility("hidden");
      await expect.poll(readSources).toEqual([2]);
      await pool.query("select pg_notify('job_opened', 'e2e')");

      // 变回 visible：建第二条连接、补一次重新加载；新连接的首次 open 不再
      // 加载。
      const visibleSince = Date.now();
      await setVisibility("visible");
      await waitForDataSince(visibleSince);
      await expect
        .poll(() =>
          page.evaluate(
            () =>
              (window as unknown as { __jobListOpens: number }).__jobListOpens,
          ),
        )
        .toBe(2);
      await expect.poll(readSources).toEqual([2, 1]);

      // 同步点：新连接上再来一次信号，等它防抖后的那条到达，总数恰好 3
      // （1 防抖 + 1 切回前台 + 1 这次）。hidden 没关连接时后台那次通知会
      // 多一条，新连接首次 open 误触发也会多一条，都会是 4；它们都比这条
      // 早发出，不会被后来的重新加载取消掉。
      await pool.query("select pg_notify('job_opened', 'e2e')");
      await waitForDataSince(Date.now() + 500);
      await expect.poll(() => dataRequests.length).toBe(3);
      await expect(
        page.locator(`a[href="/worker/jobs/${jobId}"]`),
      ).toBeVisible();
    } finally {
      await page.close();
    }
  });

  // 大约距离（#1828，票面 Browser check）+ 取货 / 送达区域（#2429，ADR
  // 0019）：worker-1 常驻 Ōtāhuhu，普通单取货 Mount Wellington——suburb
  // 中心点估算约 3.48 km，卡片「~3 km」；送货单取货 Mount Wellington、
  // 送达 Ponsonby（约 11.31 km），卡片写明「to pickup」并另显示
  //「Pickup to drop-off ~11 km」，区域级标明「Pickup: … → Drop-off: …」，
  // 街道门牌、邮编与 Pickup Reference 仍不下发。
  // 数值口径以 app/core/job-distance.test.ts 为准。两张单验完即取消，
  // 不影响后面按列表断言的用例。
  test("worker-1 可抢列表与详情：卡片与详情页显示大约距离与取货 / 送达区域、取货到送达距离，中英文（#1828、#2429、#2430）", async () => {
    // 两张单都在本用例里发（写法同下面的排序用例）：普通单默认取货
    // Mount Wellington（离常驻 Ōtāhuhu 约 3.5 km）。不借用前面的夹具
    // jobId——单跑（--grep）时那个用例没跑，jobId 是空串。
    // 抢单页分页后（#3089）：本用例停在列表第 1 页断言（切语言后整页重载回第 1 页），发开始
    // 时间约 1 小时后的单排到第 1 页。
    const normalJob = await publishE2eJobStartingSoon(
      "requester-1",
      "E2E distance normal job",
    );
    const deliveryJob = await publishE2eJobStartingSoon(
      "requester-1",
      "E2E distance delivery job",
      "delivery",
    );
    const page = workerPage!;
    try {
      await page.goto("/worker/me");
      // 单跑（--grep）时前面的登录步骤没跑，这里补登录（写法同下面
      // #2453 用例）：没会话时 /worker/me 会重定向到登录页，Worker
      // 导航不存在，clickNav 会空等。
      if (page.url().includes("/login")) {
        await login(page, WORKER_PHONE, "/worker/me");
      }
      await clickNav(page, /^Worker main navigation$/, /^Jobs$/);
      await expect(page).toHaveURL(/\/worker\/jobs$/);

      const card = page.locator(`a[href="/worker/jobs/${normalJob.id}"]`);
      await expect(card).toHaveCount(1);
      await expect(card).toContainText("~3 km");
      await expect(card).not.toContainText("to pickup");
      await expect(card).not.toContainText("Pickup to drop-off");

      const deliveryCard = page.locator(
        `a[href="/worker/jobs/${deliveryJob.id}"]`,
      );
      await expect(deliveryCard).toHaveCount(1);
      // 取货 / 送达区域（#2429，ADR 0019）：卡片标明两段区域，取货段
      // 含取货 suburb / 城市，送达段含放开的送达 suburb / 城市。
      await expect(deliveryCard).toContainText(
        "Pickup: Mount Wellington, Auckland",
      );
      await expect(deliveryCard).toContainText("Drop-off: Ponsonby, Auckland");
      await expect(deliveryCard).toContainText("~3 km to pickup");
      await expect(deliveryCard).toContainText("Pickup to drop-off ~11 km");
      // 街道门牌、Pickup Reference 仍是 restricted：SSR HTML（含 loader
      // 数据）里没有（送达区域本身已放开，见上面的卡片断言）。
      const content = await page.content();
      expect(content).not.toContain("128 Ponsonby Road");
      expect(content).not.toContain("PM-48213");
      // #2428（ADR 0019）+ #2429：命令层放开送达 suburb / city，列表卡片
      // 已显示送达区域；客户端导航拉的列表与详情 loader 数据里仍没有送达
      // 街道门牌、邮编和 Pickup Reference（详情页的显示由 #2430 接上）。
      for (const path of [
        "/worker/jobs.data",
        `/worker/jobs/${deliveryJob.id}.data`,
      ]) {
        const data = await page.evaluate(
          (url) => fetch(url).then((response) => response.text()),
          path,
        );
        // 先确认拿到的是这张单的 loader 数据，再断言没有受限字段。
        expect(data).toContain("E2E distance delivery job");
        expect(data).not.toContain("128 Ponsonby Road");
        expect(data).not.toContain("PM-48213");
        expect(data).not.toContain('"1011"');
      }

      // 详情页（#2430，ADR 0019）：送货单地点行标明「Pickup」，另有送达
      // 区域与取货到送达距离两行；按 data-testid 逐个元素断言。页面与
      // 详情 loader 数据（上面的 .data 循环）都没有送达街道门牌、邮编和
      // Pickup Reference。
      await page.goto(`/worker/jobs/${deliveryJob.id}`);
      await expect(page.getByTestId("job-pickup-area")).toHaveText(
        "Pickup: Mount Wellington, Auckland",
      );
      await expect(page.getByTestId("job-dropoff-area")).toHaveText(
        "Drop-off: Ponsonby, Auckland",
      );
      await expect(page.getByTestId("job-pickup-to-dropoff")).toHaveText(
        "Pickup to drop-off ~11 km",
      );
      const detailContent = await page.content();
      expect(detailContent).not.toContain("128 Ponsonby Road");
      expect(detailContent).not.toContain("PM-48213");
      expect(detailContent).not.toContain("dropoffPostcode");
      // 非送货单详情：地点照旧，没有取货标签、送达行和取货到送达距离。
      await page.goto(`/worker/jobs/${normalJob.id}`);
      await expect(page.getByText("Mount Wellington, Auckland")).toBeVisible();
      await expect(page.getByTestId("job-pickup-area")).toHaveCount(0);
      await expect(page.getByTestId("job-dropoff-area")).toHaveCount(0);
      await expect(page.getByTestId("job-pickup-to-dropoff")).toHaveCount(0);

      await switchLang(page, "zh-CN", "/worker/jobs");
      await expect(card).toContainText("约 3 km");
      await expect(deliveryCard).toContainText("约 3 km 到取货点");
      await expect(deliveryCard).toContainText("取货到送达约 11 km");
      // #2429：中文界面标明取货 / 送达区域，没有英文标签残留。
      await expect(deliveryCard).toContainText(
        "取货：Mount Wellington, Auckland",
      );
      await expect(deliveryCard).toContainText("送达：Ponsonby, Auckland");
      // #2430：中文详情页同样三行，没有英文标签残留。
      await page.goto(`/worker/jobs/${deliveryJob.id}`);
      await expect(page.getByTestId("job-pickup-area")).toHaveText(
        "取货：Mount Wellington, Auckland",
      );
      await expect(page.getByTestId("job-dropoff-area")).toHaveText(
        "送达：Ponsonby, Auckland",
      );
      await expect(page.getByTestId("job-pickup-to-dropoff")).toHaveText(
        "取货到送达约 11 km",
      );
    } finally {
      await switchLang(page, "en", "/worker/jobs");
      await cancelE2eJob("requester-1", normalJob.id);
      await cancelE2eJob("requester-1", deliveryJob.id);
    }
  });

  // 抢单页地图打底（#2453、#2455）：可抢列表 loader 的开放单行带取货
  // suburb 中心点 pickupCenter、送货行再带送达 suburb 中心点
  // dropoffCenter（#2455，ADR 0019 放开送达区域之后），返回值带常驻区域
  // 中心点 homeCenter（worker-1 常驻 Ōtāhuhu）。坐标来自 suburb 中心点
  // 大表，不是 Job 的门牌坐标：给送货单补上与中心点不同的四个坐标，断言
  // 行值等于 lookupSuburb 现算的中心点，loader 数据里不出现门牌坐标；
  // 详情页 loader 不带这些字段。读的是客户端路由的 loaderData（.data
  // 同源）。
  test("worker-1 可抢列表 loader：开放单行带取货 suburb 中心点、送货行带送达 suburb 中心点，带常驻区域中心点，不是门牌坐标（#2453、#2455）", async () => {
    const job = await publishE2eJob(
      "requester-1",
      "E2E pickup center delivery job",
      "delivery",
    );
    const doorCoords = {
      addressLat: -36.912345,
      addressLng: 174.678901,
      dropoffLat: -36.851234,
      dropoffLng: 174.763321,
    };
    await setJobCoords(job.id, doorCoords);
    const pickupCenter = lookupSuburb("Mount Wellington", "Auckland");
    const homeCenter = lookupSuburb("Ōtāhuhu", "Auckland");
    const dropoffCenter = lookupSuburb("Ponsonby", "Auckland");
    expect(pickupCenter).toBeDefined();
    expect(homeCenter).toBeDefined();
    expect(dropoffCenter).toBeDefined();
    const page = workerPage!;
    type Center = { lat: number; lng: number };
    type ListData = {
      homeCenter: Center | null;
      rows: { id: string; pickupCenter?: Center; dropoffCenter?: Center }[];
    };
    const loaderData = (routeId: string) =>
      page.evaluate(
        (id) =>
          (
            window as unknown as {
              __reactRouterDataRouter?: {
                state: { loaderData: Record<string, unknown> };
              };
            }
          ).__reactRouterDataRouter?.state.loaderData[id] ?? null,
        routeId,
      );
    try {
      await page.goto("/worker/jobs");
      // 单跑（--grep）时前面的登录步骤没跑，这里补登录。
      if (page.url().includes("/login")) {
        await login(page, WORKER_PHONE, "/worker/jobs");
      }
      await expect(page).toHaveURL(/\/worker\/jobs$/);
      // 抢单页分页后（#3089）：翻到这张单所在的页，下面读的是那一页的
      // loaderData。
      const card = await gotoOpenJobCard(page, job.id, { navigate: false });
      await expect(card).toHaveCount(1);
      await expect(card).toContainText("~3 km to pickup");

      // 等 hydrate 完成、客户端路由拿到 loaderData。
      await expect.poll(() => loaderData("routes/worker.jobs")).not.toBeNull();
      const data = (await loaderData("routes/worker.jobs")) as ListData;
      expect(data.homeCenter).toEqual(homeCenter);
      const rows = data.rows.filter((row) => row.id === job.id);
      expect(rows).toHaveLength(1);
      expect(rows[0].pickupCenter).toEqual(pickupCenter);
      // 列表里每一行都带中心点（可见性已要求 suburb 查得到，ADR 0009）。
      for (const row of data.rows) {
        expect(row).toHaveProperty("pickupCenter");
      }
      const serialized = JSON.stringify(data);
      for (const value of Object.values(doorCoords)) {
        expect(serialized).not.toContain(String(value));
      }
      // 送货行带送达 suburb 中心点（#2455，ADR 0019）：行值等于 suburb
      // 中心点大表现算值，不是送达门牌坐标（上面 serialized 的循环已挡
      // dropoffLat / dropoffLng）。
      expect(rows[0].dropoffCenter).toEqual(dropoffCenter);

      // 详情页 loader 不带 pickupCenter / homeCenter。
      await page.goto(`/worker/jobs/${job.id}`);
      await expect
        .poll(() => loaderData("routes/worker.jobs.$jobId"))
        .not.toBeNull();
      const detail = (await loaderData("routes/worker.jobs.$jobId")) as Record<
        string,
        unknown
      >;
      expect(detail).not.toHaveProperty("pickupCenter");
      expect(detail).not.toHaveProperty("homeCenter");
    } finally {
      await cancelE2eJob("requester-1", job.id);
    }
  });

  // 排序切换（#1829，票面验收标准 3）：worker-1 常驻 Ōtāhuhu，先发
  // Mount Wellington 单、再发 Ōtāhuhu 单（后发布 → 开始更晚、距离更近
  // <1 km）——默认按开始时间 Mt Wellington 在前，按距离反过来。列表里
  // 还有别的用例留下的单，只比较这两张卡（按 href 定位）的相对顺序。
  // 用完取消，不影响后面按列表断言的用例。
  test("worker-1 可抢列表：按开始时间 / 按距离切换，URL 记住选择（#1829）", async () => {
    // 抢单页分页后（#3089）：本用例停在列表第 1 页断言（本页两张卡的先后顺序），发开始
    // 时间约 1 小时后的单排到第 1 页。
    const farJob = await publishE2eJobStartingSoon(
      "requester-1",
      "E2E sort by distance far job",
    );
    const nearJob = await publishE2eJobStartingSoon(
      "requester-1",
      "E2E sort by distance near job",
      "general-repair",
      { suburb: "Ōtāhuhu", city: "Auckland" },
    );
    const page = workerPage!;
    /** 卡片列表（ul 里的整卡链接）按文档顺序的 href：外壳导航的 Jobs
     *  项 href 是 /worker/jobs（不带 /<id>），不会混进来。 */
    const cardHrefs = () =>
      page.evaluate(() =>
        [...document.querySelectorAll("ul a[href^='/worker/jobs/']")].map(
          (a) => a.getAttribute("href"),
        ),
      );
    /** first 在 second 之前的文档序距离（负数=在前，都缺位时报错重试）。 */
    const orderGap = async (first: string, second: string) => {
      const hrefs = await cardHrefs();
      const at = (id: string) => hrefs.indexOf(`/worker/jobs/${id}`);
      expect(at(first)).toBeGreaterThanOrEqual(0);
      expect(at(second)).toBeGreaterThanOrEqual(0);
      return at(first) - at(second);
    };
    try {
      await page.goto("/worker/me");
      await clickNav(page, /^Worker main navigation$/, /^Jobs$/);
      await expect(page).toHaveURL(/\/worker\/jobs$/);

      // zh-CN 下卡片显示「约 N km」（<1 km 不带「约」，见 distance-format）。
      await switchLang(page, "zh-CN", "/worker/jobs");
      const farCard = page.locator(`a[href="/worker/jobs/${farJob.id}"]`);
      const nearCard = page.locator(`a[href="/worker/jobs/${nearJob.id}"]`);
      await expect(farCard).toHaveCount(1);
      await expect(nearCard).toHaveCount(1);
      await expect(nearCard).toContainText("<1 km");
      await expect(farCard).toContainText("约 3 km");
      // 默认按开始时间：先发布的远单在前。
      await expect.poll(() => orderGap(farJob.id, nearJob.id)).toBeLessThan(0);

      // 选「距离」：URL 变成 ?sort=distance，顺序反过来（由近到远）。
      await chooseJobSort(page, "zh-CN", "distance");
      await expect(page).toHaveURL(/\/worker\/jobs\?sort=distance$/);
      await expect.poll(() => orderGap(nearJob.id, farJob.id)).toBeLessThan(0);
      // 选中项跟 URL 走（#2621 拆 2/4：排序由链接改成下拉）。
      await expect(jobSortSelect(page, "zh-CN")).toHaveValue("distance");

      // 刷新后仍是按距离：URL、顺序、选中项都不丢（选择只记在 URL）。
      await page.reload();
      await expect(page).toHaveURL(/\/worker\/jobs\?sort=distance$/);
      await expect.poll(() => orderGap(nearJob.id, farJob.id)).toBeLessThan(0);
      await expect(jobSortSelect(page, "zh-CN")).toHaveValue("distance");

      // 选「开始时间」回默认项：URL 带 ?sort=start（原生 GET 表单会把
      // 默认值也写进 URL，行为固定在测试里；服务端 parseJobSort 照常
      // 解析），顺序恢复按开始时间，选中项换回来。
      await chooseJobSort(page, "zh-CN", "start");
      await expect(page).toHaveURL(/\/worker\/jobs\?sort=start$/);
      await expect.poll(() => orderGap(farJob.id, nearJob.id)).toBeLessThan(0);
      await expect(jobSortSelect(page, "zh-CN")).toHaveValue("start");
    } finally {
      await switchLang(page, "en", "/worker/jobs");
      await cancelE2eJob("requester-1", farJob.id);
      await cancelE2eJob("requester-1", nearJob.id);
    }
  });

  // 列表 / 地图切换（#2574）：默认列表高亮、URL 不带 view；点「Map」进
  // ?view=map、卡片列表不渲染；刷新不丢；切排序保留 view、切视图保留
  // sort；点「List」回默认地址、卡片回来；zh-CN 下切换项是「列表」「地
  // 图」。e2e/run.ts 固定给 e2e 服务配了 LINZ_BASEMAPS_API_KEY（#2575），
  // 所以这里实际走地图容器分支：断言容器里恰好一个指向 LINZ 署名页的
  // 「CC BY 4.0」链接。没配 key 的「Map unavailable」降级分支在 e2e 里
  // 不再走到，降级提示由 app/routes/worker.jobs.render.test.tsx 覆盖。本用
  // 例用一张单（空列表也显示切换条，#2575 起）。
  test("worker-1 可抢列表：列表 / 地图切换，URL 记住视图并与排序互相保留（#2574）", async () => {
    // 抢单页分页后（#3089）：本用例停在列表第 1 页断言（列表 / 地图 / 排序来回切），发开始
    // 时间约 1 小时后的单排到第 1 页。
    const job = await publishE2eJobStartingSoon(
      "requester-1",
      "E2E map view toggle job",
    );
    const page = workerPage!;
    // run.ts 固定配了假底图 key，点「Map」会请求 LINZ 瓦片：一律挡掉，
    // 不连外网（#2614 代理验收）。
    const blockTiles = (route: { abort(): Promise<void> }) => route.abort();
    await page.route("https://basemaps.linz.govt.nz/**", blockTiles);
    const card = page.locator(`ul a[href="/worker/jobs/${job.id}"]`);
    const viewNav = page.getByRole("navigation", { name: "View", exact: true });
    const listLink = viewNav.getByRole("link", { name: "List", exact: true });
    const mapLink = viewNav.getByRole("link", { name: "Map", exact: true });
    /** 地图视图的两种状态恰好出现一种，并按出现的那种断言内容。 */
    const expectMapView = async () => {
      await expect(card).toHaveCount(0);
      const frame = page.getByTestId("job-map");
      const unavailable = page.getByTestId("job-map-unavailable");
      await expect(frame.or(unavailable)).toHaveCount(1);
      if ((await frame.count()) === 1) {
        const links = frame.locator(
          'a[href="https://www.linz.govt.nz/linz-copyrights"]',
        );
        await expect(links).toHaveCount(1);
        await expect(links).toHaveText("CC BY 4.0");
        await expect(page.getByTestId("job-map-attribution")).toContainText(
          "© Toitū Te Whenua LINZ",
        );
      } else {
        await expect(
          unavailable.getByText("Map unavailable", { exact: true }),
        ).toBeVisible();
      }
    };
    try {
      await page.goto("/worker/me");
      await clickNav(page, /^Worker main navigation$/, /^Jobs$/);
      await expect(page).toHaveURL(/\/worker\/jobs$/);
      await expect(card).toHaveCount(1);
      await expect(listLink).toHaveAttribute("aria-current", "page");
      await expect(mapLink).not.toHaveAttribute("aria-current", "page");

      // 点「Map」：?view=map，卡片不再显示，地图视图（降级或容器）出现。
      await mapLink.click();
      await expect(page).toHaveURL(/\/worker\/jobs\?view=map$/);
      await expect(mapLink).toHaveAttribute("aria-current", "page");
      await expectMapView();

      // 刷新后仍是地图视图（选择只记在 URL）。
      await page.reload();
      await expect(page).toHaveURL(/\/worker\/jobs\?view=map$/);
      await expect(mapLink).toHaveAttribute("aria-current", "page");
      await expectMapView();

      // 切「Distance」排序：URL 同时带 sort 与 view；视图切换项保留 sort。
      await chooseJobSort(page, "en", "distance");
      await expect(page).toHaveURL(/\/worker\/jobs\?sort=distance&view=map$/);
      await expectMapView();
      await expect(listLink).toHaveAttribute(
        "href",
        "/worker/jobs?sort=distance",
      );

      // 点「List」：回到列表、保留 sort，卡片回来；再切回默认排序，地址
      // 不带任何参数（默认值不写进 URL）。
      await listLink.click();
      await expect(page).toHaveURL(/\/worker\/jobs\?sort=distance$/);
      await expect(card).toHaveCount(1);
      await expect(listLink).toHaveAttribute("aria-current", "page");
      // 切回默认排序：URL 带 ?sort=start（原生 GET 表单会把默认值也写进
      // URL，行为固定在测试里，#2627）。
      await chooseJobSort(page, "en", "start");
      await expect(page).toHaveURL(/\/worker\/jobs\?sort=start$/);
      await expect(card).toHaveCount(1);

      // 非法值（全角近形字符）回落列表。
      await page.goto("/worker/jobs?view=%EF%BD%8D%EF%BD%81%EF%BD%90");
      await expect(card).toHaveCount(1);
      await expect(listLink).toHaveAttribute("aria-current", "page");

      // zh-CN：切换项为「列表」「地图」，当前项仍是列表。
      await switchLang(page, "zh-CN", "/worker/jobs");
      const zhNav = page.getByRole("navigation", { name: "视图", exact: true });
      await expect(
        zhNav.getByRole("link", { name: "列表", exact: true }),
      ).toHaveAttribute("aria-current", "page");
      await expect(
        zhNav.getByRole("link", { name: "地图", exact: true }),
      ).toHaveAttribute("href", "/worker/jobs?view=map");
    } finally {
      await switchLang(page, "en", "/worker/jobs");
      await page.unroute("https://basemaps.linz.govt.nz/**", blockTiles);
      await cancelE2eJob("requester-1", job.id);
    }
  });

  // 地图本体（#2575 Browser check）：列表视图和其他页面不加载 leaflet，
  // 切到地图后才加载。e2e/run.ts 固定给 e2e 服务配了假 key
  // LINZ_BASEMAPS_API_KEY=e2e-test-key（门槛和 CI 都走地图分支，不读
  // .env），瓦片请求在本用例里用 page.route 挡掉、不连外网。接着断言：
  // Leaflet 容器、Mount Wellington 聚合点的数字等于
  // 列表里该区域的单数、点开后弹出框里的卡片与列表同一份距离文案、半径
  // 按钮切换选中态、点弹出卡片进详情能看到抢单按钮。另发一张别的
  // suburb（Remuera）、别的大类（house-cleaning）的单，断言两个标注的
  // 类型标识不同、aria-label 各自以大类名结尾（#2726）。
  test("worker-1 可抢列表：地图按需加载 Leaflet、suburb 聚合点与弹出卡片（#2575）", async () => {
    // 抢单页分页后（#3089）：本用例停在列表第 1 页断言（地图只画当前页），发开始
    // 时间约 1 小时后的单排到第 1 页。
    const jobA = await publishE2eJobStartingSoon(
      "requester-1",
      "E2E map cluster job A",
    );
    const jobB = await publishE2eJobStartingSoon(
      "requester-1",
      "E2E map cluster job B",
    );
    // #2726：Remuera 在 e2e 里没人用过；house-cleaning 不在
    // licensedTrades 里，发布不会强制带证件要求（worker 没有有效证件也
    // 看得到这张单）。
    const jobR = await publishE2eJobStartingSoon(
      "requester-1",
      "E2E map cluster job R",
      "house-cleaning",
      { suburb: "Remuera", city: "Auckland" },
    );
    let jobC: { id: string } | null = null;
    const page = workerPage!;
    const originalViewport = page.viewportSize();
    const leafletRequests: string[] = [];
    const onRequest = (request: { url(): string }) => {
      if (/leaflet|maplibre|job-map-view/i.test(request.url())) {
        leafletRequests.push(request.url());
      }
    };
    page.on("request", onRequest);
    // 底图矢量样式 / 瓦片、桥接插件的加载全程不许抛未捕获错误（#2635：
    // style 请求被挡退回栅格，页面不报错、不崩）。页面里其他模块本来的
    // 未捕获错误也会被一起抓出来。
    const pageErrors: string[] = [];
    const onPageError = (error: Error) => {
      pageErrors.push(error.message);
    };
    page.on("pageerror", onPageError);
    // 底图瓦片（LINZ）一律挡掉：假 key 拿不到瓦片，也不依赖外网。
    const blockTiles = (route: { abort(): Promise<void> }) => route.abort();
    await page.route("https://basemaps.linz.govt.nz/**", blockTiles);
    try {
      // 其他页面与列表视图：不请求含 leaflet 的 chunk。
      await page.goto("/worker/me");
      // 顶栏和正文各有一个「My settings」标题，等正文那个出现。
      await expect(
        page.getByRole("heading", { name: "My settings", exact: true }).last(),
      ).toBeVisible();
      await clickNav(page, /^Worker main navigation$/, /^Jobs$/);
      await expect(page).toHaveURL(/\/worker\/jobs$/);
      const cardA = page.locator(`ul a[href="/worker/jobs/${jobA.id}"]`);
      const cardB = page.locator(`ul a[href="/worker/jobs/${jobB.id}"]`);
      await expect(cardA).toHaveCount(1);
      await expect(cardB).toHaveCount(1);
      await page.waitForLoadState("networkidle");
      expect(leafletRequests).toEqual([]);

      // 列表里的距离文案与 Mount Wellington 取货单数（弹出框要对得上）。
      // 标题 / 价格也在这里按字符串记下：切到地图后列表卸载（视图互斥），
      // 不能再回列表定位取文本（#2637）。
      const distanceA = await cardA.getByTestId("job-distance").innerText();
      const distanceB = await cardB.getByTestId("job-distance").innerText();
      const titleA = await cardA.getByRole("heading").innerText();
      const priceA = await cardA.getByTestId("job-price").innerText();
      const titleB = await cardB.getByRole("heading").innerText();
      const mwCount = await page
        .locator("ul a[href^='/worker/jobs/']")
        .filter({ hasText: "Mount Wellington, Auckland" })
        .count();
      expect(mwCount).toBeGreaterThanOrEqual(2);

      const viewNav = page.getByRole("navigation", { name: "View", exact: true });
      await viewNav.getByRole("link", { name: "Map", exact: true }).click();
      await expect(page).toHaveURL(/\/worker\/jobs\?view=map$/);
      const frame = page.getByTestId("job-map");
      await expect(page.getByTestId("job-map-unavailable")).toHaveCount(0);

      // 切到地图后才加载 Leaflet，容器与署名出现。
      await expect(frame.locator(".leaflet-container")).toBeVisible();
      // 生产构建里 Leaflet 与 maplibre 打进懒加载的 job-map-view-*.js /
      // .css（chunk 名不含 leaflet），dev 下是 node_modules/.vite/deps/
      // 里的模块——两种都算「切到地图后才加载」。
      expect(leafletRequests.length).toBeGreaterThan(0);
      await expect(page.getByTestId("job-map-attribution")).toContainText(
        "CC BY 4.0",
      );
      // 署名是可点的链接，指向 LINZ 署名页（#2637：CC BY 4.0 要求链到
      // 官方页，ADR 0020；job-map-frame 的 LINZ_ATTRIBUTION_URL）。
      await expect(
        page
          .getByTestId("job-map-attribution")
          .getByRole("link", { name: "CC BY 4.0" }),
      ).toHaveAttribute("href", "https://www.linz.govt.nz/linz-copyrights");

      // Mount Wellington 聚合点：数字等于列表里该区域的单数。标注
      // （#2724）按 Category 大类着色加图标，aria-label 在旧的
      // 「{n} jobs in {area}」后面接大类名——数量要精确（跟列表一致），
      // 大类名整段跑正则前缀（主链路里都是 general-repair 单，但同库
      // 其他场景留下的单不归本用例管）。
      const cluster = frame.getByRole("img", {
        name: new RegExp(`^${mwCount} jobs in Mount Wellington, Auckland:`),
      });
      // 初始视野里相距不到 44px 的聚合点会合并（#2737）：放大到 Mount
      // Wellington 单独成标注再断言。
      await zoomUntil(frame, async () => (await cluster.count()) === 1);
      await expect(cluster).toHaveText(String(mwCount));
      // 标注触控区不小于 44×44 CSS px（#2724 验收：CLUSTER_SIZE 40 → 44）。
      const clusterBox = await cluster.boundingBox();
      expect(clusterBox).not.toBeNull();
      expect(clusterBox!.width).toBeGreaterThanOrEqual(44);
      expect(clusterBox!.height).toBeGreaterThanOrEqual(44);
      // 类型标识（#2726）：Mount Wellington 的开放单都是 general-repair
      // （单类 repairInstall），Remuera 是单张 house-cleaning（单类
      // cleaning，无数量角标）——两个标注的 data-category-group 不同，
      // aria-label 各自以大类名结尾。定位限定在 .leaflet-marker-icon
      // 下：图例项也带 data-category-group（图例在 #2725 用例里断言）。
      const mwMarker = frame.locator(".leaflet-marker-icon").filter({
        has: page.getByRole("img", {
          name: `${mwCount} jobs in Mount Wellington, Auckland: Repair & install`,
        }),
      });
      await expect(mwMarker).toHaveCount(1);
      const mwGroup = mwMarker.locator("[data-category-group]");
      await expect(mwGroup).toHaveCount(1);
      await expect(mwGroup).toHaveAttribute(
        "data-category-group",
        "repairInstall",
      );
      const remueraMarker = frame.locator(".leaflet-marker-icon").filter({
        has: page.getByRole("img", {
          name: "1 job in Remuera, Auckland: Cleaning",
        }),
      });
      await expect(remueraMarker).toHaveCount(1);
      const remueraGroup = remueraMarker.locator("[data-category-group]");
      await expect(remueraGroup).toHaveCount(1);
      await expect(remueraGroup).toHaveAttribute(
        "data-category-group",
        "cleaning",
      );
      // 地图下半截在首屏外时（页面在顶部），第一次点聚合点就要弹出：
      // Leaflet 按下时给地图容器 focus，不能让外壳滚动区跟着滚走、让
      // click 落空（#2575 浏览器验收问题 2）。不先 scrollIntoView。
      // 视口用 390×520：#2628 起地图框高度按两行工具条重算、390×844 下整
      // 个框都在首屏内，矮视口下框按 min-h-80 兜底、下半截才落到首屏外。
      const shortViewportHeight = 520;
      await page.setViewportSize({ width: 390, height: shortViewportHeight });
      // 等抢单列表 SSE 连上（后面要靠推送刷新验证地图视野不跳回）。
      await Promise.all([
        page.waitForResponse(
          (response) =>
            new URL(response.url()).pathname === "/worker/job-list-events",
        ),
        page.reload(),
      ]);
      // 刷新后地图回到初始视野，Mount Wellington 又并进合并点（#2737）。
      // 临时恢复 390×844 让左下角「+」在首屏内，像用户一样放大到它单独成
      // 标注（不滚动外壳滚动区），再切回矮视口（Leaflet 跟着重排、缩放
      // 级别不变）；点「+」会让地图容器拿到焦点，blur 掉，下面仍验「第一
      // 次按下地图」的 focus 路径。
      await page.setViewportSize({ width: 390, height: 844 });
      await zoomUntil(frame, async () => (await cluster.count()) === 1);
      await page.setViewportSize({ width: 390, height: shortViewportHeight });
      await page.evaluate(() => {
        (document.activeElement as HTMLElement | null)?.blur();
      });
      await expect(cluster).toHaveText(String(mwCount));
      const frameBox = await frame.boundingBox();
      expect(frameBox).not.toBeNull();
      expect(frameBox!.y + frameBox!.height).toBeGreaterThan(
        shortViewportHeight,
      );
      await cluster.click();
      const popup = frame.locator(".leaflet-popup-content");
      await expect(popup.locator("a[href^='/worker/jobs/']")).toHaveCount(
        mwCount,
      );
      // 首次点击已验完，恢复 390×844：后面的弹出框排版、半径、缩放与点
      // 弹出卡片链接都按原来的手机首屏量（矮视口下弹出卡片会落在 TabBar
      // 后面，链接点不到）。
      await page.setViewportSize({ width: 390, height: 844 });
      // 弹出框按渲染后的卡片排版（#2575 浏览器验收问题 1：曾按空内容算成
      // 约 97px 宽、卡片被裁切）：宽度足够放下卡片，且不超出 390px 屏幕。
      // 弹出后 Leaflet 还会按新尺寸重排、autoPan 平移地图，位置要等它停
      // 下来再量（web-first 轮询，不用固定延时）。
      const popupBox = async () => {
        const box = await frame.locator(".leaflet-popup").boundingBox();
        return box === null
          ? null
          : { x: Math.round(box.x), right: Math.round(box.x + box.width), width: box.width };
      };
      // 缩放控件「+ / −」（z-index 800）不能压在弹出框上（#2575 review：
      // 390px 下曾挡住标题开头的数字）：两者的 boundingBox 不相交。
      const zoomOverlapsPopup = async () => {
        const zoom = await frame.locator(".leaflet-control-zoom").boundingBox();
        const pop = await frame.locator(".leaflet-popup").boundingBox();
        if (zoom === null || pop === null) {
          return true;
        }
        return (
          zoom.x < pop.x + pop.width &&
          pop.x < zoom.x + zoom.width &&
          zoom.y < pop.y + pop.height &&
          pop.y < zoom.y + zoom.height
        );
      };
      await expect
        .poll(async () => {
          const box = await popupBox();
          return (
            box !== null &&
            box.width >= 240 &&
            box.x >= 0 &&
            box.right <= 390 &&
            !(await zoomOverlapsPopup())
          );
        }, { message: "弹出框宽度 ≥240、整个落在 390px 屏幕内且不被缩放控件压住", timeout: 5000 })
        .toBe(true);
      const popupA = popup.locator(`a[href="/worker/jobs/${jobA.id}"]`);
      const popupB = popup.locator(`a[href="/worker/jobs/${jobB.id}"]`);
      await expect(popupA.getByTestId("job-distance")).toHaveText(distanceA);
      await expect(popupB.getByTestId("job-distance")).toHaveText(distanceB);
      // 卡片标题、价格与列表里同一单一致（#2637：卡片与列表共用
      // OpenJobCard、同一份行，标题是 h2；对照的是切地图前记下的
      // titleA / priceA / titleB 字符串）。
      await expect(popupA.getByRole("heading")).toHaveText(titleA);
      await expect(popupA.getByTestId("job-price")).toHaveText(priceA);
      await expect(popupB.getByRole("heading")).toHaveText(titleB);

      // 半径按钮：10 / 20 / 50 km 逐档点过去，各自变成选中态（#2637：
      // 三档都要能切，之前的循环漏了中间档 20）。弹出框开着时切半径
      // 先关掉弹出框（#2575 review：fitBounds 改了缩放，开着的弹出框顶部
      // 会滑到画布上沿外被裁掉）——进循环前弹出框是开着的。
      // 缩放级别读地图容器的 data-zoom（moveend 时由视图更新）：矢量底图
      // 没有 .leaflet-tile-container img 可读，栅格兜底也统一走这个
      // （#2632 decided）。不写死数值。
      const tileZoom = async (): Promise<number | null> => {
        const raw = await frame
          .locator('[data-testid="job-map-canvas"]')
          .getAttribute("data-zoom");
        return raw !== null && /^\d+(\.\d+)?$/.test(raw) ? Number(raw) : null;
      };
      // 等缩放动画停下再读：Leaflet 动画期间给 map pane 挂
      // .leaflet-zoom-anim、结束时摘掉；读到的值收窄成 number。
      const zoomAnim = frame.locator(".leaflet-zoom-anim");
      const settledZoom = async (): Promise<number> => {
        await expect(zoomAnim).toHaveCount(0);
        await expect.poll(tileZoom).not.toBeNull();
        const zoom = await tileZoom();
        if (zoom === null) {
          throw new Error("读不到当前瓦片层的缩放级别");
        }
        return zoom;
      };
      const radius = frame.getByRole("group", { name: "Radius", exact: true });
      await expect(frame.locator(".leaflet-popup")).toHaveCount(1);
      // 半径 fitBounds 的缩放动画在下一帧才开始：先等缩放级别朝预期方向
      // 变了，再等动画停下，不读到上一档的旧值。进循环前为了让 Mount
      // Wellington 单独成标注已手动放大过（#2737），级别比 10 km 档还大，
      // 所以按 50 km（缩小）→ 10 km（放大）→ 20 km（缩小）的顺序逐档点，
      // 三档仍都切过、每档都断言方向。
      let zoomPrev = await settledZoom();
      for (const km of [50, 10, 20]) {
        const button = radius.getByRole("button", {
          name: `${km} km`,
          exact: true,
        });
        await button.click();
        await expect(frame.locator(".leaflet-popup")).toHaveCount(0);
        await expect(button).toHaveAttribute("aria-pressed", "true");
        await expect(
          radius.locator("button[aria-pressed='true']"),
        ).toHaveCount(1);
        const prev = zoomPrev;
        if (km === 10) {
          await expect.poll(tileZoom).toBeGreaterThan(prev);
        } else {
          await expect.poll(tileZoom).toBeLessThan(prev);
        }
        zoomPrev = await settledZoom();
      }

      // 键盘打开聚合点（#2614 代理验收：Leaflet 图钉有 role=button 和
      // tabindex，但 Enter 只派发 keypress、不转 click）：聚焦图钉按 Enter
      // 弹出同一组卡片，再点卡片里的「Close」关掉。
      // has 里的定位器相对图钉本身求值，不能带外层 frame 前缀。
      const clusterButton = frame.locator(".leaflet-marker-icon").filter({
        has: page.getByRole("img", {
          name: new RegExp(`^${mwCount} jobs in Mount Wellington, Auckland:`),
        }),
      });
      // 50 km 视野下 Mount Wellington 又并进合并点（#2737）：先放大到它
      // 单独成标注。
      await zoomUntil(frame, async () => (await clusterButton.count()) === 1);
      await expect(clusterButton).toHaveAttribute("role", "button");
      await clusterButton.focus();
      await page.keyboard.press("Enter");
      await expect(popup.locator("a[href^='/worker/jobs/']")).toHaveCount(
        mwCount,
      );
      await frame
        .locator(".leaflet-popup")
        .getByRole("button", { name: "Close", exact: true })
        .click();
      await expect(frame.locator(".leaflet-popup")).toHaveCount(0);

      // 推送刷新不改用户调过的视野（#2575 review）：点「+」放大一级再
      // 「−」退回（#2637：两枚按钮都验过），别人发布一张新单触发
      // useJobListLive 重新加载后，缩放级别不变（曾因 homeCenter 新对象
      // 让半径圈 effect 重跑 fitBounds、跳回初始视野）。
      const zoomBefore = await settledZoom();
      // 缩放控件挂在左下角容器里（#2637：job-map-view 用
      // L.control.zoom({ position: "bottomleft" })，Leaflet 把它放
      // .leaflet-bottom.leaflet-left）。
      await expect(
        frame.locator(".leaflet-bottom.leaflet-left .leaflet-control-zoom"),
      ).toHaveCount(1);
      await frame.locator(".leaflet-control-zoom-in").click();
      await expect.poll(tileZoom).toBe(zoomBefore + 1);
      // 「−」退回原级别：+ / − 两个按钮都驱动 data-zoom（#2637）。
      await frame.locator(".leaflet-control-zoom-out").click();
      await expect.poll(tileZoom).toBe(zoomBefore);
      jobC = await publishE2eJobStartingSoon(
        "requester-1",
        "E2E map cluster job C",
      );
      const clusterAfter = frame.getByRole("img", {
        name: new RegExp(`^${mwCount + 1} jobs in Mount Wellington, Auckland:`),
      });
      await expect(clusterAfter).toHaveText(String(mwCount + 1), {
        timeout: 10_000,
      });
      // 刷新后各 effect 已跑完。被 fitBounds 拉回时缩放动画要等下一帧才
      // 开始、结束后才镜像到 data-zoom：所以先等动画状态结束，再在动画
      // 没在跑的前提下连续读两次缩放级别都等于放大后的值，不让第一次
      // 读到旧值就假通过。
      await page.waitForLoadState("networkidle");
      await expect(async () => {
        await expect(zoomAnim).toHaveCount(0, { timeout: 0 });
        const first = await tileZoom();
        await expect(zoomAnim).toHaveCount(0, { timeout: 0 });
        const second = await tileZoom();
        expect([first, second], "推送刷新后缩放级别不变").toEqual([
          zoomBefore,
          zoomBefore,
        ]);
      }).toPass({ timeout: 10_000 });

      // 弹出卡片进详情：看到抢单按钮。
      await clusterAfter.click();
      await popupA.click();
      await expect(page).toHaveURL(new RegExp(`/worker/jobs/${jobA.id}$`));
      await expect(
        page.getByRole("button", { name: "Grab this job" }),
      ).toBeVisible();
      // 底图走完整个生命周期（含进详情时的地图卸载）没有未捕获错误：
      // 矢量样式被挡、退回栅格、栅格瓦片也被挡，都只走兜底不抛错。
      expect(pageErrors).toEqual([]);
    } finally {
      page.off("request", onRequest);
      page.off("pageerror", onPageError);
      await page.unroute("https://basemaps.linz.govt.nz/**", blockTiles);
      if (originalViewport !== null) {
        await page.setViewportSize(originalViewport);
      }
      await cancelE2eJob("requester-1", jobA.id);
      await cancelE2eJob("requester-1", jobB.id);
      await cancelE2eJob("requester-1", jobR.id);
      if (jobC !== null) {
        await cancelE2eJob("requester-1", jobC.id);
      }
    }
  });

  // 地图大类图例与弹出卡片大类图标（#2725 Browser check）：393×852 下
  // 地图框内顶部 5 项图例（顺序、data-category-group、色点颜色、名称与
  // CATEGORY_GROUPS 一致），切中文名称换成中文、最多两行、地图框底边
  // 不动（图例在框内只压缩画布）；点开聚合点，弹出框里每张工单前的
  // 小图标 data-category-group 与该标注一致；新开列表视图没有图例。
  // 两张单用别的 spec 没用过的 Grey Lynn + rubbish-removal（movingDelivery
  // 单类点），聚合点不被主链路其他 general-repair 单混成 mixed。
  test("worker-1 可抢列表：地图大类图例与弹出卡片大类图标（#2725）", async () => {
    const area = { suburb: "Grey Lynn", city: "Auckland" };
    // 抢单页分页后（#3089）：本用例停在列表第 1 页断言（地图只画当前页），发开始
    // 时间约 1 小时后的单排到第 1 页。
    const jobA = await publishE2eJobStartingSoon("requester-1", "E2E map legend job A", "rubbish-removal", area);
    const jobB = await publishE2eJobStartingSoon("requester-1", "E2E map legend job B", "rubbish-removal", area);
    const page = workerPage!;
    const originalViewport = page.viewportSize();
    const blockTiles = (route: { abort(): Promise<void> }) => route.abort();
    await page.route("https://basemaps.linz.govt.nz/**", blockTiles);
    const hexToRgb = (hex: string) => {
      const n = Number.parseInt(hex.slice(1), 16);
      return `rgb(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255})`;
    };
    const frame = page.getByTestId("job-map");
    /** 图例逐项断言，返回各项所在行的 top（去重后即行数）与框底边。 */
    const expectLegend = async (lang: Lang) => {
      const legend = frame.getByRole("list", {
        name: t(lang, "worker.jobs.map.legendLabel"),
        exact: true,
      });
      await expect(legend).toBeVisible();
      const items = legend.getByRole("listitem");
      await expect(items).toHaveCount(CATEGORY_GROUPS.length);
      await expect(items).toHaveText(
        CATEGORY_GROUPS.map((group) => t(lang, group.nameKey)),
      );
      const facts = await items.evaluateAll((els) =>
        els.map((el) => ({
          key: (el as HTMLElement).dataset.categoryGroup,
          color: getComputedStyle(el.querySelector("span")!).backgroundColor,
          top: Math.round(el.getBoundingClientRect().top),
        })),
      );
      expect(facts.map(({ key, color }) => ({ key, color }))).toEqual(
        CATEGORY_GROUPS.map((group) => ({
          key: group.key,
          color: hexToRgb(group.color),
        })),
      );
      // 393px 下允许换行，但最多两行；不出现横向滚动。
      expect(new Set(facts.map((fact) => fact.top)).size).toBeLessThanOrEqual(2);
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth),
      ).toBeLessThanOrEqual(393);
      // 图例在地图框内（框内顶部），框高按 frame 的定高不变。
      const legendBox = await legend.boundingBox();
      const frameBox = await frame.boundingBox();
      expect(legendBox).not.toBeNull();
      expect(frameBox).not.toBeNull();
      expect(legendBox!.y).toBeGreaterThanOrEqual(frameBox!.y);
      expect(legendBox!.y + legendBox!.height).toBeLessThanOrEqual(
        frameBox!.y + frameBox!.height,
      );
      return Math.round(frameBox!.y + frameBox!.height);
    };
    try {
      await page.setViewportSize({ width: 393, height: 852 });
      await page.goto("/worker/jobs?view=map");
      await expect(frame.locator(".leaflet-container")).toBeVisible();
      const bottomEn = await expectLegend("en");

      // 切中文：名称换成中文，地图框底边 y 与切换前相同。
      await switchLang(page, "zh-CN", "/worker/jobs?view=map");
      await expect(frame.locator(".leaflet-container")).toBeVisible();
      const bottomZh = await expectLegend("zh-CN");
      expect(bottomZh).toBe(bottomEn);

      // 点开 Grey Lynn 聚合点：弹出框里 2 张工单前各有一个大类小图标，
      // data-category-group 与标注一致（movingDelivery）。
      const cluster = frame.getByRole("img", {
        name: "Grey Lynn, Auckland 有 2 张单：运输搬运",
        exact: true,
      });
      // 聚合点按 44px 屏幕距离合并（#2737）：默认 20 km（z9）下 Grey Lynn
      // 与 Mount Wellington 相距约 43px，主链路前面留下的 Mount Wellington
      // 开放单会把 Grey Lynn 并进合并点、单 suburb 标注不存在；先放大到
      // 分开（z10 约 86px）再断言。
      await zoomUntil(frame, async () => (await cluster.count()) === 1);
      await expect(cluster).toHaveText("2");
      const markerGroup = await cluster.evaluate(
        (el) =>
          (el.closest("[data-category-group]") as HTMLElement | null)?.dataset
            .categoryGroup ??
          (el.querySelector("[data-category-group]") as HTMLElement | null)
            ?.dataset.categoryGroup,
      );
      expect(markerGroup).toBe("movingDelivery");
      await cluster.click();
      const popup = frame.locator(".leaflet-popup-content");
      for (const job of [jobA, jobB]) {
        const link = popup.locator(`a[href="/worker/jobs/${job.id}"]`);
        await expect(link).toHaveCount(1);
        // 图标与卡片同在一行容器里：卡片外包一层，图标是该容器第一个子元素。
        const icon = link.locator(
          "xpath=ancestor::div[span[@data-category-group]][1]/span[@data-category-group]",
        );
        await expect(icon).toHaveCount(1);
        await expect(icon).toBeVisible();
        await expect(icon).toHaveAttribute("data-category-group", markerGroup!);
        await expect(icon).toHaveAttribute("aria-hidden", "true");
      }
      await expect(popup.locator("span[data-category-group]")).toHaveCount(2);

      // 新开页面直接进列表视图：没有图例。
      await page.goto("/worker/jobs");
      await expect(page.locator(`ul a[href="/worker/jobs/${jobA.id}"]`)).toHaveCount(1);
      await expect(
        page.getByRole("list", { name: "类型图例", exact: true }),
      ).toHaveCount(0);
      await expect(page.getByTestId("job-map-legend")).toHaveCount(0);
    } finally {
      await switchLang(page, "en", "/worker/jobs");
      await expect(
        page.getByRole("list", { name: "Job types", exact: true }),
      ).toHaveCount(0);
      await page.unroute("https://basemaps.linz.govt.nz/**", blockTiles);
      if (originalViewport !== null) {
        await page.setViewportSize(originalViewport);
      }
      await cancelE2eJob("requester-1", jobA.id);
      await cancelE2eJob("requester-1", jobB.id);
    }
  });

  // 聚合点按 44px 屏幕距离合并（#2737 Browser check）：390×844 下选
  // 10 km，Ellerslie 与 Mount Wellington 相距不到 44px、只出现一个合并
  // 点，数字是成员单数之和，aria-label 列出成员 suburb（en 用 "; "
  // 连接、没有单 suburb 标注的「: 大类名」）；点开合并点先放大
  //（data-zoom 变大）、成员各自成标注；切中文后同一合并点是
  //「…、…共有 N 张单」。同库别的用例留下的开放单也可能并进来，成员和
  // 总数不写死：总数按列表里各成员区域的单数加起来对。
  test("worker-1 可抢列表：地图聚合点按屏幕距离合并、点开放大分开、中文文案（#2737）", async () => {
    const ellerslie = { suburb: "Ellerslie", city: "Auckland" };
    // 抢单页分页后（#3089）：本用例停在列表第 1 页断言（地图只画当前页），发开始
    // 时间约 1 小时后的单排到第 1 页。
    const jobE = await publishE2eJobStartingSoon("requester-1", "E2E map merge job Ellerslie", "general-repair", ellerslie);
    const jobM = await publishE2eJobStartingSoon("requester-1", "E2E map merge job Mount Wellington");
    const page = workerPage!;
    const originalViewport = page.viewportSize();
    const blockTiles = (route: { abort(): Promise<void> }) => route.abort();
    await page.route("https://basemaps.linz.govt.nz/**", blockTiles);
    const frame = page.getByTestId("job-map");
    const canvas = frame.getByTestId("job-map-canvas");
    const zoomAnim = frame.locator(".leaflet-zoom-anim");
    const readZoom = async () => Number(await canvas.getAttribute("data-zoom"));
    const settledZoom = async (): Promise<number> => {
      await expect(zoomAnim).toHaveCount(0);
      await expect(canvas).toHaveAttribute("data-zoom", /^\d+(\.\d+)?$/);
      return readZoom();
    };
    // 进地图视图并选 10 km（半径是组件状态，换页 / 切语言后回到 20 km）。
    const openMapAt10Km = async (tenKmLabel: string) => {
      await page.goto("/worker/jobs?view=map");
      await expect(frame.locator(".leaflet-container")).toBeVisible();
      const zoom20 = await settledZoom();
      const button = frame.getByRole("button", { name: tenKmLabel, exact: true });
      await button.click();
      await expect(button).toHaveAttribute("aria-pressed", "true");
      await expect.poll(readZoom).toBeGreaterThan(zoom20);
      return settledZoom();
    };
    // 合并点的 aria-label 没有「:」/「：」（单 suburb 标注才接大类名）。
    const mergedEn = frame.getByRole("img", {
      name: /^\d+ jobs in (?=[^:]*Ellerslie, Auckland)(?=[^:]*Mount Wellington, Auckland)[^:]*$/,
    });
    const mergedZh = frame.getByRole("img", {
      name: /^(?=[^：]*Ellerslie, Auckland)(?=[^：]*Mount Wellington, Auckland)[^：]*共有 \d+ 张单$/,
    });
    const singleEllerslie = frame.getByRole("img", {
      name: /^\d+ jobs? in Ellerslie, Auckland:/,
    });
    const singleMountWellington = frame.getByRole("img", {
      name: /^\d+ jobs? in Mount Wellington, Auckland:/,
    });
    try {
      await page.setViewportSize({ width: 390, height: 844 });
      await openMapAt10Km("10 km");

      // 10 km：两个 suburb 只有一个合并点、没有各自的标注，角标是合计数。
      await expect(mergedEn).toHaveCount(1);
      await expect(singleEllerslie).toHaveCount(0);
      await expect(singleMountWellington).toHaveCount(0);
      const labelEn = (await mergedEn.getAttribute("aria-label"))!;
      const [, totalText, areasText] = /^(\d+) jobs in (.+)$/.exec(labelEn)!;
      const total = Number(totalText);
      await expect(mergedEn).toHaveText(String(total));
      const members = areasText!.split("; ");
      expect(members).toEqual(
        expect.arrayContaining(["Ellerslie, Auckland", "Mount Wellington, Auckland"]),
      );

      // 合计数 = 列表里各成员区域的单数之和。
      await page.goto("/worker/jobs");
      await expect(page.locator(`ul a[href="/worker/jobs/${jobE.id}"]`)).toHaveCount(1);
      let sum = 0;
      for (const area of members) {
        sum += await page
          .locator("ul a[href^='/worker/jobs/']")
          .filter({ hasText: area })
          .count();
      }
      expect(sum).toBe(total);

      // 点开合并点：先放大（data-zoom 变大），成员各自成标注、不弹列表。
      const zoom10 = await openMapAt10Km("10 km");
      await expect(mergedEn).toHaveCount(1);
      await mergedEn.click();
      await expect.poll(readZoom).toBeGreaterThan(zoom10);
      await settledZoom();
      await expect(mergedEn).toHaveCount(0);
      await expect(singleEllerslie).toHaveCount(1);
      await expect(singleMountWellington).toHaveCount(1);
      await expect(frame.locator(".leaflet-popup")).toHaveCount(0);

      // 中文：同一合并点的 aria-label 是「…、…共有 N 张单」。
      await switchLang(page, "zh-CN", "/worker/jobs?view=map");
      await openMapAt10Km("10 公里");
      await expect(mergedZh).toHaveCount(1);
      await expect(mergedZh).toHaveAttribute(
        "aria-label",
        `${members.join("、")}共有 ${total} 张单`,
      );
      await expect(mergedZh).toHaveText(String(total));
    } finally {
      await switchLang(page, "en", "/worker/jobs");
      await page.unroute("https://basemaps.linz.govt.nz/**", blockTiles);
      if (originalViewport !== null) {
        await page.setViewportSize(originalViewport);
      }
      await cancelE2eJob("requester-1", jobE.id);
      await cancelE2eJob("requester-1", jobM.id);
    }
  });

  // 底图两条路径（#2635 Browser check）：上一条用例把 LINZ 全挡掉、走的
  // 是「样式拿不到 → 退回栅格」；这里补另外两条。
  // 1. 有 WebGL：style.json 用 page.route 回一份只有背景层的最小样式（不连
  //    外网、不用真 key），底图由 MapLibre 渲染——容器里有
  //    canvas.maplibregl-canvas（在 tile pane 里），没有栅格瓦片 img；
  //    聚合点、弹出卡片、缩放控件、署名照常在 GL 画布上方。无头 Chromium
  //    没有 WebGL 时这一段改为断言栅格兜底（并记 annotation）。
  // 2. 无 WebGL：同一登录态另开一页，init script 让 getContext("webgl*")
  //    返回 null——出现 .leaflet-tile-container img 栅格瓦片、不请求矢量
  //    样式、聚合点照常显示，全程没有未捕获错误。
  test("worker-1 可抢列表：地图底图有 WebGL 走 MapLibre 矢量、无 WebGL 退回栅格（#2635）", async () => {
    // 抢单页分页后（#3089）：本用例停在列表第 1 页断言（地图只画当前页），发开始
    // 时间约 1 小时后的单排到第 1 页。
    const job = await publishE2eJobStartingSoon(
      "requester-1",
      "E2E map vector basemap job",
    );
    const page = workerPage!;
    const pageErrors: string[] = [];
    const onPageError = (error: Error) => {
      pageErrors.push(error.message);
    };
    const styleRequests: string[] = [];
    const onRequest = (request: { url(): string }) => {
      if (request.url().startsWith("https://basemaps.linz.govt.nz/v1/styles/")) {
        styleRequests.push(request.url());
      }
    };
    const minimalStyle = JSON.stringify({
      version: 8,
      sources: {},
      layers: [
        { id: "bg", type: "background", paint: { "background-color": "#cfe3c8" } },
      ],
    });
    const blockLinz = (route: { abort(): Promise<void> }) => route.abort();
    const serveStyle = (route: {
      fulfill(options: { status: number; contentType: string; body: string; headers: Record<string, string> }): Promise<void>;
    }) =>
      route.fulfill({
        status: 200,
        contentType: "application/json",
        body: minimalStyle,
        headers: { "access-control-allow-origin": "*" },
      });
    // 后注册的路由优先：样式回最小样式，其余 LINZ 请求（瓦片等）一律挡掉。
    await page.context().route("https://basemaps.linz.govt.nz/**", blockLinz);
    await page
      .context()
      .route("https://basemaps.linz.govt.nz/v1/styles/**", serveStyle);
    page.on("pageerror", onPageError);
    let noGlPage: Page | null = null;
    try {
      await page.goto("/worker/jobs?view=map");
      const frame = page.getByTestId("job-map");
      await expect(frame.locator(".leaflet-container")).toBeVisible();
      await page.getByRole("button", { name: "10 km", exact: true }).click();
      await expect(
        page.getByRole("button", { name: "10 km", exact: true }),
      ).toHaveAttribute("aria-pressed", "true");
      const cluster = frame.getByRole("img", {
        name: /^\d+ jobs? in Mount Wellington, Auckland/,
      });
      await expect(cluster).toBeVisible();

      const hasWebgl = await page.evaluate(
        () => document.createElement("canvas").getContext("webgl2") !== null,
      );
      if (hasWebgl) {
        const glCanvas = frame.locator(".leaflet-tile-pane canvas.maplibregl-canvas");
        await expect(glCanvas).toHaveCount(1);
        await expect(glCanvas).toBeVisible();
        await expect(frame.locator(".leaflet-tile-container img")).toHaveCount(0);
      } else {
        test.info().annotations.push({
          type: "note",
          description: "无头 Chromium 没有 WebGL2，矢量路径改为断言栅格兜底",
        });
        await expect(
          frame.locator(".leaflet-tile-container img").first(),
        ).toBeAttached();
      }

      // 署名与缩放控件在 GL 画布上方：中心点命中的就是它们自己。
      const hitsItself = (selector: string) =>
        page.locator(selector).first().evaluate((element) => {
          element.scrollIntoView({ block: "center" });
          const rect = element.getBoundingClientRect();
          const hit = document.elementFromPoint(
            rect.x + rect.width / 2,
            rect.y + rect.height / 2,
          );
          return hit !== null && element.contains(hit);
        });
      await expect
        .poll(() => hitsItself('[data-testid="job-map-attribution"]'))
        .toBe(true);
      await expect.poll(() => hitsItself(".leaflet-control-zoom-in")).toBe(true);

      // Mount Wellington 聚合点能点开卡片。
      await cluster.click();
      await expect(
        frame.locator(`.leaflet-popup-content a[href="/worker/jobs/${job.id}"]`),
      ).toBeVisible();

      // 无 WebGL：同一登录态另开一页，探测与 MapLibre 都拿不到 WebGL。
      noGlPage = await page.context().newPage();
      await noGlPage.addInitScript(() => {
        const original = HTMLCanvasElement.prototype.getContext;
        HTMLCanvasElement.prototype.getContext = function (
          this: HTMLCanvasElement,
          type: string,
          ...rest: unknown[]
        ) {
          if (/webgl/i.test(type)) {
            return null;
          }
          return (original as (...args: unknown[]) => unknown).call(
            this,
            type,
            ...rest,
          );
        } as typeof HTMLCanvasElement.prototype.getContext;
      });
      noGlPage.on("pageerror", onPageError);
      noGlPage.on("request", onRequest);
      await noGlPage.goto("/worker/jobs?view=map");
      const noGlFrame = noGlPage.getByTestId("job-map");
      await expect(noGlFrame.locator(".leaflet-container")).toBeVisible();
      await expect(
        // aria-label 后面还接大类名（#2724），锚回数与前缀即可。
        noGlFrame.getByRole("img", { name: /^\d+ jobs? in Mount Wellington, Auckland/ }),
      ).toBeVisible();
      await expect(
        noGlFrame.locator(".leaflet-tile-container img").first(),
      ).toBeAttached();
      await expect(noGlFrame.locator("canvas.maplibregl-canvas")).toHaveCount(0);
      await noGlPage.waitForLoadState("networkidle");
      expect(styleRequests).toEqual([]);
      expect(pageErrors).toEqual([]);
    } finally {
      page.off("pageerror", onPageError);
      if (noGlPage !== null) {
        await noGlPage.close();
      }
      await page
        .context()
        .unroute("https://basemaps.linz.govt.nz/v1/styles/**", serveStyle);
      await page.context().unroute("https://basemaps.linz.govt.nz/**", blockLinz);
      await cancelE2eJob("requester-1", job.id);
    }
  });

  // 375px 视口（#1829，票面验收标准 2）：手机宽度下卡片第二行的距离
  // 不换行（nowrap）、不挤掉价格——断言距离元素高度只有一行（text-sm
  // 单行 20px，换行会到 40px）、价格元素可见，并按票面 Browser check
  // 截整页图；视口在 finally 里恢复（写法照 #1612 的 390 切换）。
  test("worker-1 可抢列表 375px：距离不换行、价格可见（#1829）", async () => {
    const job = await publishE2eJob("requester-1", "E2E 375px layout job");
    const page = workerPage!;
    const original = page.viewportSize();
    try {
      await page.setViewportSize({ width: 375, height: 812 });
      await page.goto("/worker/me");
      await clickNav(page, /^Worker main navigation$/, /^Jobs$/);
      await expect(page).toHaveURL(/\/worker\/jobs$/);

      // 抢单页分页后（#3089）：逐页找这张单的卡片，不假设它在第 1 页。
      const card = await gotoOpenJobCard(page, job.id, { navigate: false });
      await expect(card).toHaveCount(1);
      const distance = card.getByTestId("job-distance");
      await expect(distance).toBeVisible();
      await expect(distance).toContainText("~3 km");
      // 价格可见（不因第二行加长被挤出卡片）。
      const price = card.getByTestId("job-price");
      await expect(price).toBeVisible();
      // 距离元素高度只有一行（单行 20px，留余量到 30；换行会到 40）。
      const box = await distance.boundingBox();
      expect(box?.height).toBeGreaterThan(0);
      expect(box?.height).toBeLessThan(30);

      await fullPageScreenshot(page, "test-results/worker-jobs-1829-375.png");
    } finally {
      if (original) {
        await page.setViewportSize(original);
      }
      await cancelE2eJob("requester-1", job.id);
    }
  });

  // 距离说明与详情距离（#2426，票面验收标准 3 的 375px 截图）：列表
  // 有位置行（#2626 起可见的是常驻区域依据，完整说明句在 sr-only，
  // 句子文字中英都含常驻区域 Ōtāhuhu，按 testid 定位不挑语言），详情
  // 页地点行下方有到取货点的大约距离；两页各截一张 375px 整页图。视口在
  // finally 里恢复（写法照上面的 #1829 375px 用例）。
  test("worker-1 375px：列表距离说明带常驻区域，详情页显示到取货点距离（#2426）", async () => {
    const job = await publishE2eJob("requester-1", "E2E distance note job");
    const page = workerPage!;
    const original = page.viewportSize();
    try {
      await page.setViewportSize({ width: 375, height: 812 });
      await page.goto("/worker/me");
      await clickNav(page, /^Worker main navigation$/, /^Jobs$/);
      await expect(page).toHaveURL(/\/worker\/jobs$/);

      // 列表：位置行可见（#2626：可见的是常驻区域依据 + 小号按钮），
      // 完整说明句收进 sr-only（恰好一处），句子仍带 Ōtāhuhu。
      await expect(page.getByTestId("location-row")).toBeVisible();
      const note = page.getByTestId("distance-note");
      await expect(note).toHaveCount(1);
      await expect(note).toContainText("Ōtāhuhu");
      await fullPageScreenshot(page, "test-results/worker-jobs-2426-note-375.png");

      // 详情：地点行下方的到取货点距离可见（en「~3 km」、zh「约 3 km」
      // 都含 km），单号说明一行不挑语言。
      await page.goto(`/worker/jobs/${job.id}`);
      const distance = page.getByTestId("job-distance");
      await expect(distance).toBeVisible();
      await expect(distance).toContainText("km");
      await fullPageScreenshot(
        page,
        "test-results/worker-job-detail-2426-distance-375.png",
      );
    } finally {
      if (original) {
        await page.setViewportSize(original);
      }
      await cancelE2eJob("requester-1", job.id);
    }
  });

  // 「使用当前位置」（#2497 票面 Browser check，拿到定位的路径）：进页
  // 不请求定位（init 脚本给 getCurrentPosition 计数，进页为 0）、距离按
  // 常驻 Ōtāhuhu；点按钮后距离改按设备坐标现算并标「按当前位置」，「按
  // 距离」按新距离由近到远，URL 只有 ?sort=distance、链接里没有坐标。
  // 设备坐标放在 Mount Wellington 中心点：默认夹具单（Mount Wellington）
  // 变成 <1 km、Ōtāhuhu 单约 3 km，排序和按常驻地址时正好相反。定位权
  // 限只给 workerPage 的 context，finally 里收回（后面的签到用例不受影
  // 响）。zh-CN 下按钮与标注是中文。
  test("worker-1 可抢列表：点「使用当前位置」后距离与按距离排序改按当前位置，en / zh-CN（#2497）", async () => {
    // 抢单页分页后（#3089）：本用例停在列表第 1 页断言（本页按当前位置重排），发开始
    // 时间约 1 小时后的单排到第 1 页。
    const mountWellingtonJob = await publishE2eJobStartingSoon(
      "requester-1",
      "E2E current location Mount Wellington job",
    );
    const otahuhuJob = await publishE2eJobStartingSoon(
      "requester-1",
      "E2E current location Ōtāhuhu job",
      "general-repair",
      { suburb: "Ōtāhuhu", city: "Auckland" },
    );
    const device = lookupSuburb("Mount Wellington", "Auckland");
    if (device === undefined) throw new Error("Mount Wellington 没有中心点");
    const page = workerPage!;
    const context = page.context();
    const cardHrefs = () =>
      page.evaluate(() =>
        [...document.querySelectorAll("ul a[href^='/worker/jobs/']")].map(
          (a) => a.getAttribute("href"),
        ),
      );
    const orderGap = async (first: string, second: string) => {
      const hrefs = await cardHrefs();
      const at = (id: string) => hrefs.indexOf(`/worker/jobs/${id}`);
      expect(at(first)).toBeGreaterThanOrEqual(0);
      expect(at(second)).toBeGreaterThanOrEqual(0);
      return at(first) - at(second);
    };
    const geoCalls = () =>
      page.evaluate(
        () => (window as unknown as { __geoCalls?: number }).__geoCalls,
      );
    // 只在本页装计数器（不改 context 的 init 脚本，免得影响后面的用例）。
    const installCounter = () =>
      page.evaluate(() => {
        const w = window as unknown as { __geoCalls?: number };
        if (w.__geoCalls !== undefined) return;
        w.__geoCalls = 0;
        const geo = navigator.geolocation;
        const original = geo.getCurrentPosition.bind(geo);
        geo.getCurrentPosition = (...args) => {
          w.__geoCalls = (w.__geoCalls ?? 0) + 1;
          return original(...args);
        };
      });
    try {
      await context.grantPermissions(["geolocation"]);
      await context.setGeolocation({
        latitude: device.lat,
        longitude: device.lng,
      });
      await page.goto("/worker/jobs?sort=distance");
      const mwCard = page.locator(`a[href="/worker/jobs/${mountWellingtonJob.id}"]`);
      const otaCard = page.locator(`a[href="/worker/jobs/${otahuhuJob.id}"]`);
      const button = page.getByRole("button", {
        name: "Use current location",
        exact: true,
      });
      // 按钮挂载后才渲染：它可见即已 hydrate，再装计数器。
      await expect(button).toBeVisible();
      await installCounter();
      expect(await geoCalls()).toBe(0);
      const note = page.getByTestId("distance-note");
      await expect(note).toContainText("Ōtāhuhu");
      // 位置行（#2626 Browser check）：左边可见的是当前依据（常驻地址
      // 「Ōtāhuhu, Auckland」或「当前位置」），右边小号按钮可见短文案、
      // 可访问名称保留完整文案；整行只占一行（行高等于按钮高度），按钮
      // 触控区不小于 44×44。
      const row = page.getByTestId("location-row");
      const basisText = row.locator(".truncate");
      const expectLocationRow = async (basis: string, buttonText: string) => {
        await expect(basisText).toHaveText(basis);
        const rowButton = row.getByRole("button");
        await expect(rowButton).toHaveText(buttonText);
        const line = await row.locator(":scope > div").first().boundingBox();
        const box = await rowButton.boundingBox();
        expect(box!.height).toBeGreaterThanOrEqual(44);
        expect(box!.width).toBeGreaterThanOrEqual(44);
        expect(line!.height).toBeLessThanOrEqual(box!.height + 1);
        await expect(basisText).toHaveCSS("text-overflow", "ellipsis");
        await expect(basisText).toHaveCSS("white-space", "nowrap");
      };
      await expectLocationRow("Ōtāhuhu, Auckland", "Current location");
      await expect(otaCard.getByTestId("job-distance")).toHaveText("<1 km");
      await expect(mwCard.getByTestId("job-distance")).toHaveText("~3 km");
      await expect
        .poll(() => orderGap(otahuhuJob.id, mountWellingtonJob.id))
        .toBeLessThan(0);

      await button.click();
      // #2577：说明行换成完整句子，按钮换成「改回常驻地址」。
      await expect(note).toHaveText(
        "Distances are estimated from your current location",
      );
      await expect(
        page.getByRole("button", { name: "Use home address", exact: true }),
      ).toBeVisible();
      await expectLocationRow("Current location", "Home address");
      await expect(mwCard.getByTestId("job-distance")).toHaveText(
        "<1 km · by current location",
      );
      await expect(otaCard.getByTestId("job-distance")).toHaveText(
        "~3 km · by current location",
      );
      await expect
        .poll(() => orderGap(mountWellingtonJob.id, otahuhuJob.id))
        .toBeLessThan(0);
      expect(await geoCalls()).toBe(1);
      // 坐标不进 URL、链接或表单。
      await expect(page).toHaveURL(/\/worker\/jobs\?sort=distance$/);
      const leaked = await page.evaluate(
        ({ lat, lng }) =>
          [...document.querySelectorAll("a[href], form[action]")]
            .map((el) => el.getAttribute("href") ?? el.getAttribute("action") ?? "")
            .filter(
              (url) =>
                url.includes(String(lat).slice(0, 6)) ||
                url.includes(String(lng).slice(0, 6)),
            ),
        { lat: device.lat, lng: device.lng },
      );
      expect(leaked).toEqual([]);

      // zh-CN：切语言是整页跳转，会话内保持（#2498）从 sessionStorage
      // 恢复定位——不点按钮也已按当前位置，且不再请求定位；说明行、
      // 「改回常驻地址」按钮（#2577）与卡片标注都是中文。
      await switchLang(page, "zh-CN", "/worker/jobs?sort=distance");
      const zhHomeButton = page.getByRole("button", {
        name: "改回常驻地址",
        exact: true,
      });
      await expect(zhHomeButton).toBeVisible();
      await expect(note).toHaveText("距离按你的当前位置估算");
      await expectLocationRow("当前位置", "改回常驻地址");
      await expect(mwCard.getByTestId("job-distance")).toHaveText(
        "<1 km · 按当前位置",
      );
      await expect(otaCard.getByTestId("job-distance")).toHaveText(
        "约 3 km · 按当前位置",
      );

      // 「改回常驻地址」（#2577 Browser check）：切语言是整页跳转，计数器
      // 要重装；改回只动浏览器状态——说明行回到常驻句子、卡片标注消失、
      // 「按距离」回到常驻顺序、sessionStorage 清掉，不请求定位。
      await installCounter();
      expect(await geoCalls()).toBe(0);
      await zhHomeButton.click();
      const zhCurrentButton = page.getByRole("button", {
        name: "使用当前位置",
        exact: true,
      });
      await expect(zhCurrentButton).toBeVisible();
      await expect(zhHomeButton).toHaveCount(0);
      await expect(note).toHaveText("距离按你的常驻地址估算：Ōtāhuhu, Auckland");
      await expectLocationRow("Ōtāhuhu, Auckland", "当前位置");
      await expect(otaCard.getByTestId("job-distance")).toHaveText("<1 km");
      await expect(mwCard.getByTestId("job-distance")).toHaveText("约 3 km");
      await expect
        .poll(() => orderGap(otahuhuJob.id, mountWellingtonJob.id))
        .toBeLessThan(0);
      expect(
        await page.evaluate(() =>
          sessionStorage.getItem("labors.worker.currentLocation"),
        ),
      ).toBeNull();

      // 往返详情页（站内跳转，计数器还在）：仍是常驻版本，不重新请求定位。
      await mwCard.click();
      await expect(page).toHaveURL(
        new RegExp(`/worker/jobs/${mountWellingtonJob.id}$`),
      );
      await page.goBack();
      await expect(page).toHaveURL(/\/worker\/jobs\?sort=distance$/);
      await expect(zhCurrentButton).toBeVisible();
      await expect(note).toHaveText("距离按你的常驻地址估算：Ōtāhuhu, Auckland");
      await expect(mwCard.getByTestId("job-distance")).toHaveText("约 3 km");
      expect(await geoCalls()).toBe(0);

      // 再点「使用当前位置」：重新请求一次定位，切回当前位置版本。
      await zhCurrentButton.click();
      await expect(note).toHaveText("距离按你的当前位置估算");
      await expect(zhHomeButton).toBeVisible();
      await expect(mwCard.getByTestId("job-distance")).toHaveText(
        "<1 km · 按当前位置",
      );
      await expect
        .poll(() => orderGap(mountWellingtonJob.id, otahuhuJob.id))
        .toBeLessThan(0);
      expect(await geoCalls()).toBe(1);
    } finally {
      await context.clearPermissions();
      // workerPage 是后续用例共用的标签页：清掉会话内保存的定位
      // （#2498），后面的用例仍按常驻区域估算。
      await page.evaluate(() =>
        sessionStorage.removeItem("labors.worker.currentLocation"),
      );
      await switchLang(page, "en", "/worker/jobs");
      await cancelE2eJob("requester-1", mountWellingtonJob.id);
      await cancelE2eJob("requester-1", otahuhuJob.id);
    }
  });

  // Organization 名义发布的 Job（#748，票面 Browser check）：可抢列表与
  // 详情显示 Organization 名称和它的整体评分，不显示发布的 Member。夹具
  // 造 Organization（requester-1 当 admin Member）并以 orgId 发布；这张单
  // 没人抢，一直留在列表里，后面的列表断言都按 href / title 定位，不受
  // 影响。有评分的展示走路由与渲染测试（夹具没有评分）。
  test("worker-1 可抢列表与详情：Organization 单显示名称与评分，个人单没有名称行（#748）", async () => {
    const organization = await seedE2eOrganization();
    const orgJob = await publishE2eJob(
      organization.id,
      "E2E organization job",
    );

    const page = workerPage!;

    // Organization 单的卡片：名称行 + 评分行（夹具没有评分，「暂无评分」）。
    // 抢单页分页后（#3089）：两张卡各自逐页找，不假设在第 1 页。
    const orgCard = await gotoOpenJobCard(page, orgJob.id);
    await expect(orgCard).toBeVisible();
    await expect(orgCard).toContainText("E2E Organization Ltd");
    await expect(orgCard).toContainText("No ratings yet");
    // 个人 Requester（requester-1）的卡片没有名称行：场里唯一的名称就是
    // Organization 名，卡片不含它即没有名称行。
    const personalCard = await gotoOpenJobCard(page, jobId);
    await expect(personalCard).toContainText("E2E main flow job");
    await expect(personalCard).not.toContainText("E2E Organization Ltd");

    // 详情：名称与评分行都在；页面不出现 Member（requester-1）的电话。
    await page.goto(`/worker/jobs/${orgJob.id}`);
    await expect(page.getByText("E2E Organization Ltd")).toBeVisible();
    await expect(page.getByText("No ratings yet")).toBeVisible();
    expect(await page.content()).not.toContain(REQUESTER_PHONE);
  });

  // #3358（#3299 拆分，抢单列表组织名改一条批量查询）：列表里同时有多个
  // 不同 Organization 的单和个人单时，每张卡的名称对得上自己的 Organization
  //（批量查回的 Map 不串号），个人单仍没有名称行。另造一个 Organization，
  // 名字不是 #748 那个的子串，断言互不误中；单没人抢，一直留在列表里。
  test("worker-1 可抢列表：多个 Organization 的单各显示自己的名称，个人单没有名称行（#3358）", async () => {
    const second = await seedE2eOrganization("E2E Second Org Ltd");
    const secondJob = await publishE2eJob(second.id, "E2E second org job");
    const firstOrgName = "E2E Organization Ltd";

    const page = workerPage!;
    const secondCard = await gotoOpenJobCard(page, secondJob.id);
    await expect(secondCard).toContainText("E2E second org job");
    await expect(secondCard).toContainText("E2E Second Org Ltd");
    await expect(secondCard).not.toContainText(firstOrgName);

    const personalCard = await gotoOpenJobCard(page, jobId);
    await expect(personalCard).toContainText("E2E main flow job");
    await expect(personalCard).not.toContainText(firstOrgName);
    await expect(personalCard).not.toContainText("E2E Second Org Ltd");
  });

  // #985（#767 拆 1/3，票面 Browser check）：requester-1 是 Organization 的
  // admin Member，「我的工单」列表里也出现 Organization 名下的 Job，同一行
  // 标出 Organization 名；个人单那一行不标。夹具另造一个 Organization
  //（requester-1 当 admin Member）并以 orgId 发布，名字与 #748 那个不同，
  // 断言互不串行。这张单没人抢，一直留在两边的列表里，后续断言都按
  // 标题定位，不受影响。
  test("requester-1 我的工单：Organization 的 Job 在列表里并标名称，个人单不标（#985）", async () => {
    const organization = await seedE2eOrganization("E2E Requester Org Ltd");
    const orgJob = await publishE2eJob(
      organization.id,
      "E2E requester org job",
    );
    // 个人行 / 卡片的断言用本测试新建的单：列表改成服务端分页（#3625）后
    // 每页只有最新 50 张，早建的「E2E main flow job」可能落在第 2 页，
    // 第 1 页上找不到它那一行。
    const personalJob = await publishE2eJob(
      "requester-1",
      "E2E requester personal job 985",
    );

    const page = requesterPage!;
    await page.goto("/requester/jobs");

    // PC 表格：Organization 的 Job 一行里标题链接与名称同在。
    const orgRow = page
      .getByRole("table")
      .getByRole("row")
      .filter({ hasText: "E2E requester org job" });
    await expect(orgRow).toBeVisible();
    await expect(orgRow).toContainText("E2E Requester Org Ltd");
    await expect(
      orgRow.locator(`a[href="/requester/jobs/${orgJob.id}"]`),
    ).toBeVisible();

    // 个人单那一行不标名称（表头不算：按行过滤后断言）。
    const personalRow = page
      .getByRole("table")
      .getByRole("row")
      .filter({ hasText: "E2E requester personal job 985" });
    await expect(personalRow).toHaveCount(1);
    await expect(personalRow).not.toContainText("E2E Requester Org Ltd");
    await expect(
      personalRow.locator(`a[href="/requester/jobs/${personalJob.id}"]`),
    ).toBeVisible();

    // 手机卡片：卡片列表在桌面视口被 md:hidden 收起来，文本断言不要求
    // 可见（写法同上面外壳导航的 mobileNav 计数）。
    const cards = page.locator('ul[class*="md:hidden"]');
    const orgCard = cards.locator("li", {
      hasText: "E2E requester org job",
    });
    await expect(orgCard).toContainText("E2E Requester Org Ltd");
    const personalCard = cards.locator("li", {
      hasText: "E2E requester personal job 985",
    });
    await expect(personalCard).toHaveCount(1);
    await expect(personalCard).not.toContainText("E2E Requester Org Ltd");
  });

  test("worker-1 抢单：详情点 Grab this job，跳到 Assignment 详情", async () => {
    const page = workerPage!;
    await page.goto(`/worker/jobs/${jobId}`);

    // 质保期（#329，票面 Browser check）：抢单前就能看到 Category 快照的
    // 天数（夹具发布用 general-repair，30 天）。标签与数值是同一段落里
    // 的两个节点，段落文本连着（「Warranty30 days」），断言分开写。
    await expect(page.getByText("Warranty")).toBeVisible();
    await expect(page.getByText("30 days", { exact: true })).toBeVisible();

    // Requester 评分（#593，票面 Browser check）：种子数据和 e2e 夹具都
    // 没有评分，抢单前显示「暂无评分」；有评分的展示走 Browser check 截图。
    await expect(page.getByText("No ratings yet")).toBeVisible();

    const grab = page.getByRole("button", { name: "Grab this job" });
    await expect(grab).toBeVisible();
    await grab.click();

    // 抢单成功 302 到 Assignment 详情：URL、工单标题、「已抢单」状态。
    await expect(page).toHaveURL(/\/worker\/assignments\/[0-9a-f-]+$/);
    assignmentId = new URL(page.url()).pathname.split("/").pop()!;
    await expect(
      page.getByRole("heading", { name: "E2E main flow job" }),
    ).toBeVisible();
    // 状态徽章在 h1 里；#301 起详情页顶部 Timeline 也有「已抢单」节点，
    // 按 heading 限定到徽章，避免 getByText 命中两个元素。
    await expect(
      page
        .getByRole("heading", { level: 1 })
        .locator("span", { hasText: /^Grabbed$/ }),
    ).toBeVisible();
    // 地址（#577，票面 Browser check）：Acceptance 之前显示完整地址
    //（街道、suburb、city、postcode，夹具地址见 support/flow.ts），页面
    // 里没有 requester 电话（任何时候都不下发）。标签与数值是同一段落
    // 里的两个节点（段落全文「Address1 Smoke Test Lane…」），断言分开
    // 写（写法同上面的质保期）。标签用锚定段首的 /^Address/ 匹配段落：
    // getByText 的 exact 匹配对的是元素全文，段落全文多了地址，命中不
    // 了「Address」（#801，验收后那一步同写法）。
    await expect(
      page.locator("p", { hasText: /^Address/ }),
    ).toBeVisible();
    await expect(
      page.getByText("1 Smoke Test Lane, Mount Wellington, Auckland, 1060"),
    ).toBeVisible();
    expect(await page.content()).not.toContain(REQUESTER_PHONE);
  });

  // 站内通知 4b（#654，票面 Browser check）+ 5b（#837）：上面 UI 抢单后
  // requester 收到 jobGrabbed 站内通知。顶栏铃铛先亮（未读角标 1、
  // aria-label 带数），点它进通知页；点一条先标记已读再按跳转表跳到
  // /requester/jobs/:jobId，布局 loader 重跑后角标消失。夹具的 marketplace
  // 用 FakeNotifier 不落库，只有 UI 抢单走服务端 PostgresNotifier，所以
  // 这一步必须排在 UI 抢单之后（此前 requester 没有别的通知，未读恰好
  // 是 1；下面翻页用例依赖本用例恰好留下 1 条已读通知，不能多产生）。
  test("requester-1 顶栏铃铛与通知页：jobGrabbed 未读，点它标记已读并跳 Job 详情（#654 / #837）", async () => {
    const page = requesterPage!;
    // #837：顶栏铃铛带未读角标，指向通知页。
    await page.goto("/requester/jobs");
    const bell = page.getByRole("link", { name: "Notifications (1 unread)" });
    await expect(bell).toBeVisible();
    await expect(bell).toHaveAttribute("href", "/requester/notifications");
    // 角标是铃铛链接里唯一的 span，显示未读数。
    await expect(bell.locator("span")).toHaveText("1");

    await bell.click();
    await expect(page).toHaveURL("/requester/notifications");

    // 页头未读数 1；唯一未读条目是 jobGrabbed，文案插 Job 标题
    //（#1052；#27：不含电话、地址）。
    await expect(page.getByText("Unread: 1")).toBeVisible();
    const unread = page.locator("[data-unread]");
    await expect(unread).toHaveCount(1);
    await expect(unread).toContainText(
      `Your job "${jobTitle}" has been grabbed.`,
    );

    // #1056：通知列表显示 Job 标题，不出现 jobId 或 UUID 形态的回落
    // 编号（标题取不到才回落，#1052）。同名词汇不外溢：断言限定在
    // main ul 里（别的 Requester 也发了同名 Job，:845 附近）。
    const listText = (await page.locator("main ul").textContent()) ?? "";
    expect(listText).not.toContain(jobId);
    expect(listText).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-/);

    // #1056（票面 Browser check）：通知页 1280 与 390 宽各截一张
    //（标题可见、无 UUID）。截图只能放在这条用例里：之后的用例会
    // 插入 25 条回落编号的通知（job-older-*），翻页用例还依赖「只剩
    // 1 条已读通知」（:1143）。
    await page.screenshot({
      path: "test-results/requester-1056-notifications-1280.png",
    });
    const requesterViewport = page.viewportSize();
    await page.setViewportSize({ width: 390, height: 844 });
    try {
      await page.screenshot({
        path: "test-results/requester-1056-notifications-390.png",
      });
    } finally {
      if (requesterViewport) {
        await page.setViewportSize(requesterViewport);
      }
    }

    // 点通知：action 标记已读后 302 到 Job 详情。
    await unread.click();
    await expect(page).toHaveURL(`/requester/jobs/${jobId}`);

    // #837：布局 loader 随导航重跑，未读清零，角标消失、aria-label 不带数
    //（exact 排除通知页 PageHeader 的同名标题——这里在 Job 详情页，本就
    // 只有铃铛，写法同 worker 用例）。
    const quiet = page.getByRole("link", { name: "Notifications", exact: true });
    await expect(quiet).toBeVisible();
    await expect(quiet.locator("span")).toHaveCount(0);

    // 回通知页：未读清零，条目还在但已是已读样式（无 data-unread）。
    await page.goto("/requester/notifications");
    await expect(page.getByText("Unread: 0")).toBeVisible();
    await expect(page.locator("[data-unread]")).toHaveCount(0);
    await expect(
      page.getByText(`Your job "${jobTitle}" has been grabbed.`),
    ).toBeVisible();
  });

  // 站内通知 4c（#655，票面 Browser check）：上一条点完后 requester-1
  // 有 1 条已读通知，这里直插 25 条已读通知（走真实库，seq 递增）凑出
  // 两页：第一页 20 条 + 「更早的通知」链接；点它地址带 ?before=，第二
  // 页 6 条、链接消失、未读数仍是全部通知的未读数（0，不随翻页变化）。
  // 非法游标（%00）回落第一页，不报错。插库放这一步而不是夹具阶段：
  // 更早的步骤依赖「requester 只有 1 条通知」。
  test("requester-1 通知页翻页：满 20 条给「更早的通知」，非法游标回落第一页（#655）", async () => {
    const page = requesterPage!;
    for (let i = 0; i < 25; i += 1) {
      await pool.query(
        `insert into notifications (id, user_id, kind, params, created_at, read_at)
         values ($1, 'requester-1', 'newJobAvailable', $2::jsonb, now(), now())`,
        [crypto.randomUUID(), JSON.stringify({ jobId: `job-older-${i}` })],
      );
    }

    await page.goto("/requester/notifications");
    // 26 条（上面 1 条 jobGrabbed + 25 条直插）：第一页 20 条。
    await expect(page.getByText("Unread: 0")).toBeVisible();
    await expect(page.locator("main li")).toHaveCount(20);

    // 点「更早的通知」：地址带 ?before=，第二页 6 条、链接消失，
    // 未读数不随翻页变化。
    const older = page.getByRole("link", { name: "Older notifications" });
    await expect(older).toBeVisible();
    await older.click();
    await expect(page).toHaveURL(/\/requester\/notifications\?before=/);
    await expect(page.locator("main li")).toHaveCount(6);
    await expect(
      page.getByRole("link", { name: "Older notifications" }),
    ).toHaveCount(0);
    await expect(page.getByText("Unread: 0")).toBeVisible();

    // #994：第二页点一条没有目标页的通知（newJobAvailable，Requester
    // 无目的地）：302 回本页且原样保留 ?before= 游标（URL 与点击前完全
    // 相同），仍显示第二页的 6 条，不弹回第一页。
    // 点击前后 URL 相同，直接比 URL 会在 POST 完成前就通过；所以先把
    // 第二页的一条（最早插入的 job-older-0）改回未读，点它后等
    // 「Unread: 0」出现——说明 action 已处理、页面已重新取数——再比 URL。
    const secondPageUrl = page.url();
    await pool.query(
      `update notifications set read_at = null
       where user_id = 'requester-1' and params->>'jobId' = 'job-older-0'`,
    );
    await page.reload();
    await expect(page.getByText("Unread: 1")).toBeVisible();
    const unreadOnSecond = page.locator("main li [data-unread]");
    await expect(unreadOnSecond).toHaveCount(1);
    await unreadOnSecond.click();
    await expect(page.getByText("Unread: 0")).toBeVisible();
    await expect(page).toHaveURL(secondPageUrl);
    await expect(page.locator("main li")).toHaveCount(6);
    await expect(page.locator("[data-unread]")).toHaveCount(0);

    // 非法游标（NUL）：回落第一页，返回 200（页面正常渲染 20 条）。
    const response = await page.goto("/requester/notifications?before=%00");
    expect(response?.status()).toBe(200);
    await expect(page.locator("main li")).toHaveCount(20);
    await expect(
      page.getByRole("link", { name: "Older notifications" }),
    ).toBeVisible();
  });

  // 站内通知（#1449，票面 Browser check；#1339 的拆）：离线扣卡需要验证
  // 的 paymentVerificationRequired 通知，点它跳该 Organization 的付款
  // 方式页（回来完成验证 = 管理员重新绑卡），不是 Job 详情。这里直插
  //（真正发出在 #1450），必须排在翻页用例之后——翻页用例依赖它之前
  // requester-1 恰好 26 条通知。
  //
  // 通知列表经 PostgresNotifier.eventFromRow 读回，新 kind 的 PG 读回在
  // 本票（#1449 拍板：读回和写入侧白名单是同一件事的两半）。
  // 生产构建没配 Stripe 密钥，付款方式页 loader 是 503（同 #1316 的用
  // 例），所以只断言地址和错误页；付款方式页的标题在浏览器验收里看。
  test("requester-1 点 paymentVerificationRequired 通知：标记已读并跳到该 Organization 的付款方式页（#1449）", async () => {
    const page = requesterPage!;
    const demoOrg = await demoOrganization();
    const paymentMethodPath = `/requester/organizations/${demoOrg.id}/payment-method`;
    await pool.query(
      `insert into notifications (id, user_id, kind, params, created_at)
       values ($1, 'requester-1', 'paymentVerificationRequired', $2::jsonb, now())`,
      [
        crypto.randomUUID(),
        JSON.stringify({ jobId, orgId: demoOrg.id }),
      ],
    );

    // 最新一条排在最前：未读恰好 1 条，文案是完整固定文案（插 Job 标题，
    // exact：整段文字一字不差）。文案 span 在按钮里，按元素定位。
    await page.goto("/requester/notifications");
    await expect(page.getByText("Unread: 1")).toBeVisible();
    const unread = page.locator("main li [data-unread]");
    await expect(unread).toHaveCount(1);
    const englishText =
      `Payment for job "${jobTitle}" needs verification and the job was not ` +
      "published. Re-add your card under Payment method, then republish the job.";
    await expect(
      page.getByText(englishText, { exact: true }),
    ).toHaveCount(1);

    // 手机 390（#1470）：通知卡片纵向排列，时间（tabular-nums）在文案
    // 下方、不与文案同行，文案用满卡片宽度（≥ 按钮宽 80%），卡片不横向
    // 溢出视口。查完恢复原视口，后面的点击与断言回到桌面布局。
    const mobileViewport = page.viewportSize();
    await page.setViewportSize({ width: 390, height: 844 });
    try {
      const time = unread.locator("span.tabular-nums");
      await expect(time).toHaveCount(1);
      const text = unread.getByText(englishText, { exact: true });
      const buttonBox = await unread.boundingBox();
      const textBox = await text.boundingBox();
      const timeBox = await time.boundingBox();
      expect(buttonBox).not.toBeNull();
      expect(textBox).not.toBeNull();
      expect(timeBox).not.toBeNull();
      // 时间框顶边 ≥ 文案框底边：时间在文案下方。
      expect(timeBox!.y).toBeGreaterThanOrEqual(
        textBox!.y + textBox!.height,
      );
      expect(textBox!.width).toBeGreaterThanOrEqual(
        buttonBox!.width * 0.8,
      );
      expect(buttonBox!.x + buttonBox!.width).toBeLessThanOrEqual(390);
    } finally {
      if (mobileViewport) {
        await page.setViewportSize(mobileViewport);
      }
    }

    // 桌面宽度恢复左右两栏：时间在文案右侧、同一行顶部对齐，不折行。
    const desktopText = await unread
      .getByText(englishText, { exact: true })
      .boundingBox();
    const desktopTime = await unread
      .locator("span.tabular-nums")
      .boundingBox();
    expect(desktopText).not.toBeNull();
    expect(desktopTime).not.toBeNull();
    expect(desktopTime!.x).toBeGreaterThanOrEqual(
      desktopText!.x + desktopText!.width,
    );
    expect(Math.abs(desktopTime!.y - desktopText!.y)).toBeLessThan(4);
    expect(desktopTime!.height).toBeLessThanOrEqual(24);

    // 点它：action 先标记已读，再 302 到付款方式页（不是 Job 详情）。
    // 收款开关关闭，页面是 503 错误页。
    await unread.click();
    await expect(page).toHaveURL(paymentMethodPath);
    await expect(page.getByText("503", { exact: true })).toBeVisible();
    await expect(
      page.getByRole("heading", { name: "Something went wrong" }),
    ).toBeVisible();

    // 回通知页：未读清零，条目还在但已是已读样式。
    await page.goto("/requester/notifications");
    await expect(page.getByText("Unread: 0")).toBeVisible();
    await expect(page.locator("[data-unread]")).toHaveCount(0);
    await expect(
      page.getByText(englishText, { exact: true }),
    ).toBeVisible();

    // 中文文案：同一条通知是完整固定文案。断言完切回英文，不把语言
    // 偏好漏给后面的步骤（同 #362 的写法）。
    await switchLang(page, "zh-CN", "/requester/notifications");
    await expect(
      page.getByText(
        `工单「${jobTitle}」付款需要验证，未能发布。请到「付款方式」重新绑定，完成后重新发布工单。`,
        { exact: true },
      ),
    ).toHaveCount(1);
    await switchLang(page, "en", "/requester/notifications");
    await expect(
      page.getByText(englishText, { exact: true }),
    ).toHaveCount(1);
  });

  // 站内通知基建（#1778，#1534 拆 1/9；浏览器验收沉淀）：Requester 收的
  // 几类新通知（variationProposed / disputeOpened / disputeResolved /
  // assignmentAbandoned，以及 #1825 的 assignmentAbandonedExpired）显示 en 与 zh-CN 文案（插 Job 标题，取不到回落
  // 编号），点开 302 到跳转表的地址。触发点由后续子票接，这里直插已读行
  //（不改未读数），用例结束删掉，不影响后面步骤的通知条数。
  test("requester-1 站内新通知（含开始后放弃 assignmentAbandonedExpired）：en / zh-CN 文案带标题、取不到回落编号，点开跳到对应地址（#1778、#1825）", async () => {
    const page = requesterPage!;
    const missingJobId = `job-missing-1778-${crypto.randomUUID()}`;
    const rows: { kind: string; params: Record<string, string> }[] = [
      { kind: "variationProposed", params: { jobId, assignmentId } },
      { kind: "disputeOpened", params: { jobId, assignmentId } },
      { kind: "disputeResolved", params: { jobId, assignmentId } },
      { kind: "assignmentAbandoned", params: { jobId, assignmentId } },
      {
        kind: "assignmentAbandoned",
        params: { jobId: missingJobId, assignmentId: "asg-missing-1778" },
      },
      // 开始后放弃（#1825）：单已过期、不会重新开放，文案和开始前不同。
      { kind: "assignmentAbandonedExpired", params: { jobId, assignmentId } },
      {
        kind: "assignmentAbandonedExpired",
        params: { jobId: missingJobId, assignmentId: "asg-missing-1825" },
      },
    ];
    const ids = rows.map(() => crypto.randomUUID());
    try {
      for (const [i, row] of rows.entries()) {
        await pool.query(
          `insert into notifications (id, user_id, kind, params, created_at, read_at)
           values ($1, 'requester-1', $2, $3::jsonb, now(), now())`,
          [ids[i], row.kind, JSON.stringify(row.params)],
        );
      }
      const cases = [
        {
          en: `A Variation has been proposed for job "${jobTitle}". Please review it.`,
          zh: `工单「${jobTitle}」有一项新的 Variation，请查看。`,
          href: `/requester/jobs/${jobId}#variation`,
        },
        {
          en: `A Dispute has been opened for job "${jobTitle}"; an Operator will decide.`,
          zh: `工单「${jobTitle}」已开 Dispute，由运营裁决。`,
          href: `/requester/jobs/${jobId}`,
        },
        {
          en: `The Dispute for job "${jobTitle}" has been resolved.`,
          zh: `工单「${jobTitle}」的 Dispute 已裁决完毕。`,
          href: `/requester/jobs/${jobId}`,
        },
        {
          en: `The assignment for job "${jobTitle}" was abandoned and the job is open to grab again.`,
          zh: `工人已放弃承接的工单「${jobTitle}」，工单重新开放抢单。`,
          href: `/requester/jobs/${jobId}`,
        },
        {
          en: `The assignment for job "${missingJobId}" was abandoned and the job is open to grab again.`,
          zh: `工人已放弃承接的工单「${missingJobId}」，工单重新开放抢单。`,
          href: `/requester/jobs/${missingJobId}`,
        },
        {
          en: `The Worker abandoned job "${jobTitle}" after the Time Window started. The job has expired and will not reopen for grabbing. The Job price will be refunded to your original payment method; the Service Fee is not refunded.`,
          zh: `工人在时间窗口开始后放弃了工单「${jobTitle}」，工单已过期，不会重新开放抢单。工单价格将原路退回，平台服务费不退。`,
          href: `/requester/jobs/${jobId}`,
        },
        {
          en: `The Worker abandoned job "${missingJobId}" after the Time Window started. The job has expired and will not reopen for grabbing. The Job price will be refunded to your original payment method; the Service Fee is not refunded.`,
          zh: `工人在时间窗口开始后放弃了工单「${missingJobId}」，工单已过期，不会重新开放抢单。工单价格将原路退回，平台服务费不退。`,
          href: `/requester/jobs/${missingJobId}`,
        },
      ];

      await page.goto("/requester/notifications");
      for (const c of cases) {
        await expect(page.getByText(c.en, { exact: true })).toHaveCount(1);
      }
      await switchLang(page, "zh-CN", "/requester/notifications");
      for (const c of cases) {
        await expect(page.getByText(c.zh, { exact: true })).toHaveCount(1);
      }
      await switchLang(page, "en", "/requester/notifications");

      // 逐条点开：action 302 到跳转表的地址（#variation 带锚点）。
      for (const c of cases) {
        await page.goto("/requester/notifications");
        await page
          .locator("main li")
          .filter({ hasText: c.en })
          .getByRole("button")
          .click();
        await expect(page).toHaveURL(c.href);
      }
    } finally {
      await pool.query(`delete from notifications where id = any($1)`, [ids]);
    }
  });

  // #578：本单 Worker 重开自己抢到的 Job 详情，底部是去 Assignment 详情
  // 的入口，不是「已被抢走」；别的 Worker 仍是禁用的「已被抢走」（下面
  // worker-2 的用例继续验证）。
  test("worker-1 重开自己抢到的 Job 详情：入口去 Assignment，不是 Already grabbed（#578）", async () => {
    const page = workerPage!;
    await page.goto(`/worker/jobs/${jobId}`);

    const entry = page.getByRole("link", { name: "View my assignment" });
    await expect(entry).toBeVisible();
    await expect(entry).toHaveAttribute(
      "href",
      `/worker/assignments/${assignmentId}`,
    );
    await expect(
      page.getByRole("button", { name: "Already grabbed" }),
    ).toHaveCount(0);

    // 入口直达 Assignment 详情。
    await entry.click();
    await expect(page).toHaveURL(`/worker/assignments/${assignmentId}`);
    await expect(
      page.getByRole("heading", { name: "E2E main flow job" }),
    ).toBeVisible();
  });

  // #3874：抢单失败分支重读到 grabbed 时先看 Assignment 归属。抢赢的人
  // 重复提交抢单（双击、503 后重试）走的就是这条分支：以前回 409 taken
  //（「已被别人抢走」），现在按成功路径 302 到他自己的 Assignment，库里
  // 仍只有一条 Assignment。「提交后步骤抛错」浏览器里造不出来，由路由
  // 与 core 单测覆盖；别人抢同单仍是 409 taken，见下面 worker-2 的用例。
  test("worker-1 抢赢后重复提交抢单：302 回自己的 Assignment，不是 409 taken（#3874）", async () => {
    const page = workerPage!;
    await page.goto(`/worker/jobs/${jobId}`);
    const { rows } = await pool.query<{ price: string }>(
      "select price from jobs where id = $1",
      [jobId],
    );
    const response = await page.request.post(`/worker/jobs/${jobId}`, {
      form: { expectedPrice: rows[0]!.price },
      // 同源表单提交一样带 Origin（allowedActionOrigins 校验）。
      headers: { Origin: new URL(page.url()).origin },
      maxRedirects: 0,
    });
    expect(response.status()).toBe(302);
    expect(response.headers()["location"]).toBe(
      `/worker/assignments/${assignmentId}`,
    );
    const count = await pool.query<{ n: string }>(
      "select count(*)::text as n from assignments where job_id = $1",
      [jobId],
    );
    expect(count.rows[0]!.n).toBe("1");
  });

  // #707：本单 Worker 视角的 Job 详情、Assignment 详情，页面和 .data
  // 响应都不下发 Requester 电话（#577 的口径；#705 / #706 的运营侧查询
  // 不能把电话带到 Worker 侧）。只读，复用 worker-1 会话（发码 60 秒
  // 限频）。只断言电话：本单 Worker 本来就看得到完整地址，街道不算
  // 泄漏标记；worker-1 自己的电话是 +64210000002，比对用完整串。
  test("worker-1 的 Job / Assignment 详情：页面与 .data 都没有 Requester 电话（#707）", async () => {
    const page = workerPage!;

    for (const path of [
      `/worker/jobs/${jobId}`,
      `/worker/assignments/${assignmentId}`,
    ]) {
      await page.goto(path);
      expect(await page.content()).not.toContain(REQUESTER_PHONE);

      // .data 是单测够不到的真实出口（turbo-stream 序列化）：与浏览器
      // context 共用 cookie。先确认 200（会话与路由都通），再看 E.164
      // 和国内写法两种电话格式。
      const res = await page.request.get(`${path}.data`);
      expect(res.status()).toBe(200);
      const body = await res.text();
      expect(body).not.toContain(REQUESTER_PHONE);
      expect(body).not.toContain("0210000001");
    }
  });

  // Assignment 聊天页（#105，票面 Browser check）：Grabbed 时双方可发。先
  // worker-1 发一条，下一个用例 requester 在同一页看到并回复。
  // 入口与返回（#1528 聊天入口 1/3，票面 Browser check）：不再直开
  // /assignments/:id/chat，从 Assignment 详情页的「聊天」链接点进去（按角色
  // 找链接：名字重复 Playwright 直接报错），发完再点「Back to details」
  // 回到详情页。
  test("worker-1 从 Assignment 详情页点「聊天」进入聊天页：空状态，发送后消息出现，再返回详情（#105、#1528）", async () => {
    const page = workerPage!;
    await page.goto(`/worker/assignments/${assignmentId}`);

    const chatLink = page.getByRole("link", { name: "Chat", exact: true });
    await expect(chatLink).toHaveAttribute(
      "href",
      `/assignments/${assignmentId}/chat`,
    );
    await chatLink.click();
    await expect(page).toHaveURL(`/assignments/${assignmentId}/chat`);

    // 外壳与空状态：没有消息时显示空状态卡，发送表单在。
    await expect(
      page.getByText("No messages yet"),
    ).toBeVisible();
    const body = page.getByPlaceholder("Type a message");
    await expect(body).toBeVisible();

    await body.fill("Hello from worker");
    await page.getByRole("button", { name: "Send" }).click();

    // POST 后 redirect 回本页：消息出现，元信息行带 Worker 角色标签
    //（标签与时间在同一段落，「Worker · <时间>」，用 containText 断言）。
    const sent = page.locator("li").filter({ hasText: "Hello from worker" });
    await expect(sent).toHaveCount(1);
    await expect(sent.locator("p.text-xs")).toContainText("Worker");
    await expect(page.getByText("No messages yet")).toHaveCount(0);
    // 发送成功后输入框清空，避免重复发送。
    await expect(page.getByPlaceholder("Type a message")).toHaveValue("");

    // 内容翻译（#806，票面 Browser check 1-2）：Worker 切到简体中文再发一条
    // 中文消息（原文语言取发送者界面语言 zh-CN），下一个用例由英文界面的
    // Requester 打开，验证翻译上游 503（#1359）时只显示中文原文。
    await switchLang(page, "zh-CN", `/assignments/${assignmentId}/chat`);
    await page.getByPlaceholder("输入消息").fill("你好，明天见");
    await page.getByRole("button", { name: "发送" }).click();
    await expect(
      page.locator("li").filter({ hasText: "你好，明天见" }),
    ).toHaveCount(1);
    await expect(page.getByPlaceholder("输入消息")).toHaveValue("");
    // 切回英文，不把语言偏好漏给后面的用例。
    await switchLang(page, "en", `/assignments/${assignmentId}/chat`);
    await expect(page.getByPlaceholder("Type a message")).toBeVisible();

    // 返回详情（#1528）：Worker 的返回链接指向这张 Assignment 的详情页，
    // 点击后回到详情（等 URL 变完再断言标题，避免在旧页面上空过）。
    const backToDetail = page.getByRole("link", {
      name: "Back to details",
      exact: true,
    });
    await expect(backToDetail).toHaveAttribute(
      "href",
      `/worker/assignments/${assignmentId}`,
    );
    await backToDetail.click();
    await expect(page).toHaveURL(`/worker/assignments/${assignmentId}`);
    await expect(
      page.getByRole("link", { name: "Chat", exact: true }),
    ).toBeVisible();
  });

  // 聊天拒绝非法字符（#3321 浏览器验收沉淀，#3398 改专门提示）：浏览器把
  // 孤立代理项编码成 U+FFFD 再提交，服务端看到的就是替换字符；两种输入都
  // 400、字段下出现 chat.error.invalidCharacters 的专门提示（不再是长度
  // 提示）、输入保留不清空、不落库（这张单的消息数不变）。被拒的消息
  // 不写库也不发通知，不影响下一用例「未读恰好是 1」的断言。
  test("worker-1 聊天页：含孤立代理项或 U+FFFD 的消息被拒并提示非法字符、不落库（#3321、#3398）", async () => {
    const page = workerPage!;
    const countMessages = async () =>
      Number(
        (
          await pool.query<{ n: string }>(
            "select count(*) as n from chat_messages where assignment_id = $1",
            [assignmentId],
          )
        ).rows[0].n,
      );
    const before = await countMessages();
    await page.goto(`/assignments/${assignmentId}/chat`);
    const body = page.getByPlaceholder("Type a message");
    const invalidCharactersHint = page.getByText(
      "Your message contains characters we can't recognise. Delete them and send again.",
    );
    const lengthHint = page.getByText(
      "Enter a message of 1 to 2000 characters.",
    );
    const waitForChatPost = () =>
      page.waitForResponse(
        (r) =>
          r.request().method() === "POST" &&
          new URL(r.url()).pathname.startsWith(`/assignments/${assignmentId}/chat`),
      );

    for (const text of ["hi \uD800 lone", "price � ok"]) {
      // fill 不接受孤立代理项，直接写 textarea 的 value（React 受控输入要
      // 走原生 setter + input 事件）。
      await body.evaluate((element: HTMLTextAreaElement, value: string) => {
        const setter = Object.getOwnPropertyDescriptor(
          HTMLTextAreaElement.prototype,
          "value",
        )!.set!;
        setter.call(element, value);
        element.dispatchEvent(new Event("input", { bubbles: true }));
      }, text);
      const response = waitForChatPost();
      await page.getByRole("button", { name: "Send" }).click();
      expect((await response).status()).toBe(400);
      await expect(invalidCharactersHint).toBeVisible();
      await expect(lengthHint).toHaveCount(0);
      // 输入保留不清空：400 不重读、表单不重挂载（#3398 验收标准）。
      await expect(body).toHaveValue(text);
      await expect(body).toHaveAttribute("aria-invalid", "true");
    }

    // 反例（#3398 decided：新提示只覆盖非法字符）：只输入空格仍显示长度
    // 提示。textarea 带 required，空格非空能提交。
    await body.fill("   ");
    const blankResponse = waitForChatPost();
    await page.getByRole("button", { name: "Send" }).click();
    expect((await blankResponse).status()).toBe(400);
    await expect(lengthHint).toBeVisible();
    await expect(invalidCharactersHint).toHaveCount(0);
    await expect(body).toHaveValue("   ");
    expect(await countMessages()).toBe(before);
  });

  // 入口（#1529；#1530 聊天入口 3/3 的全程点击）：Requester 不再直接输
  // 聊天页网址，从 Job 详情页的「Chat」链接点进去（详情页有未放弃的
  // Assignment 时才出现，#1529），回复后照旧点「Back to details」回详情。
  // 只回复一条：下一用例靠「worker-1 的未读恰好是 1」断言铃铛角标。
  test("requester-1 从 Job 详情页点「Chat」进入聊天页：看到 worker 的消息并回复，再返回 Job 详情（#105、#1529、#1530）", async () => {
    const page = requesterPage!;
    await page.goto(`/requester/jobs/${jobId}`);

    const chatLink = page.getByRole("link", { name: "Chat", exact: true });
    await expect(chatLink).toHaveAttribute(
      "href",
      `/assignments/${assignmentId}/chat`,
    );
    // 进聊天页之前先取桩的请求记录做基线（#1359，#1302 的 E2）：下面只看
    // 进聊天页前后的增量。记录跨用例累积，只有 pathname。
    const requestsBefore = await stubRequests();
    await chatLink.click();
    await expect(page).toHaveURL(`/assignments/${assignmentId}/chat`);

    // Requester 外壳下同一份列表：worker 刚发的消息在，靠角色标签区分。
    await expect(page.getByText("Hello from worker")).toBeVisible();
    // 内容翻译（#806）：worker 用中文（zh-CN）发的消息，英文界面的
    // Requester 打开时语言不同、会走翻译；E2E 给服务进程配了假的
    // GOOGLE_TRANSLATE_API_KEY，GOOGLE_TRANSLATE_API_BASE 指向进程内外部
    // 服务桩、一律 503，拿不到译文——正文只显示中文原文，不出现「机器
    // 翻译」标记和「查看原文」入口。
    await expect(page.getByText("你好，明天见")).toBeVisible();
    await expect(page.getByText("Machine translated")).toHaveCount(0);
    await expect(page.getByText("Show original")).toHaveCount(0);
    // 翻译请求确实打到了桩上（证明没出外网，CI 不连外网）。上游 503 时
    // 失败不写缓存，每次渲染都会再请求，所以只断言增量里有翻译路径，不
    // 对条数做精确断言。
    const requests = (await stubRequests()).slice(requestsBefore.length);
    expect(requests).toContain("/language/translate/v2");

    const body = page.getByPlaceholder("Type a message");
    await body.fill("Hi from requester");
    await page.getByRole("button", { name: "Send" }).click();

    // 两条都在，自己那条的元信息行带 Requester 角色标签（写法同上一用例）。
    const reply = page.locator("li").filter({ hasText: "Hi from requester" });
    await expect(reply).toHaveCount(1);
    await expect(reply.locator("p.text-xs")).toContainText("Requester");
    await expect(page.getByText("Hello from worker")).toBeVisible();
    await expect(page.getByPlaceholder("Type a message")).toHaveValue("");

    // 返回详情（#1528）：Requester 的返回链接指向这张 Job 的详情页，点击后
    // 回到详情。进入方向见本用例开头的「Chat」链接（#1529），回到详情后
    // 链接还在，入口和返回形成闭环。
    const backToDetail = page.getByRole("link", {
      name: "Back to details",
      exact: true,
    });
    await expect(backToDetail).toHaveAttribute("href", `/requester/jobs/${jobId}`);
    await backToDetail.click();
    await expect(page).toHaveURL(`/requester/jobs/${jobId}`);
    await expect(
      page.getByRole("link", { name: "Chat", exact: true }),
    ).toHaveAttribute("href", `/assignments/${assignmentId}/chat`);
  });

  // Requester 侧的同一份拒绝行为（#3398 验收标准：发单方与工人的聊天框
  // 都显示专门提示）。放在 requester 回复之后、铃铛用例之前：被拒的消息
  // 不写库也不发通知，不影响下一用例「未读恰好是 1」的断言。
  test("requester-1 聊天页：含 U+FFFD 的消息被拒并提示非法字符、输入保留、不落库（#3398）", async () => {
    const page = requesterPage!;
    const countMessages = async () =>
      Number(
        (
          await pool.query<{ n: string }>(
            "select count(*) as n from chat_messages where assignment_id = $1",
            [assignmentId],
          )
        ).rows[0].n,
      );
    const before = await countMessages();
    await page.goto(`/assignments/${assignmentId}/chat`);
    const body = page.getByPlaceholder("Type a message");

    // fill 不接受孤立代理项，写含 U+FFFD 的值也要走原生 setter + input
    // 事件（同 worker 侧用例）。
    const text = "see you � soon";
    await body.evaluate((element: HTMLTextAreaElement, value: string) => {
      const setter = Object.getOwnPropertyDescriptor(
        HTMLTextAreaElement.prototype,
        "value",
      )!.set!;
      setter.call(element, value);
      element.dispatchEvent(new Event("input", { bubbles: true }));
    }, text);
    const response = page.waitForResponse(
      (r) =>
        r.request().method() === "POST" &&
        new URL(r.url()).pathname.startsWith(`/assignments/${assignmentId}/chat`),
    );
    await page.getByRole("button", { name: "Send" }).click();
    expect((await response).status()).toBe(400);
    await expect(
      page.getByText(
        "Your message contains characters we can't recognise. Delete them and send again.",
      ),
    ).toBeVisible();
    await expect(body).toHaveValue(text);
    expect(await countMessages()).toBe(before);
  });

  // 站内通知 5a（#836，票面 Browser check）：上一用例 requester 回复后
  // worker-1 收到一条 chatMessage 站内通知（夹具的 marketplace 用
  // FakeNotifier 不落库，聊天 action 走服务端 PostgresNotifier，所以这一步
  // 必须排在 requester 回复之后——此前 worker 没有别的通知，未读恰好是 1）。
  // 顶栏铃铛显示未读角标、aria-label 带数；点铃铛进通知页，点这条通知
  // 标记已读并直达聊天页（#1530：不再跳 Assignment 详情）。聊天页不在
  // Worker 布局里、没有铃铛，所以断言完 URL 后回 Assignment 详情页，布局
  // loader 重跑，角标消失。
  test("worker-1 顶栏铃铛：未读角标，点聊天通知标记已读后直达聊天页、角标消失（#836、#1530）", async () => {
    const page = workerPage!;
    // #1056：直插一条已读的 newJobAvailable（requester-1 那张 Job），
    // Worker 通知页因此有一条带 Job 标题的通知（现有那条 chatMessage
    // 自 #1809 起带 jobId，同样显示 Job 标题，#1785）。必须已读：本用例的未读
    // 断言（铃铛 1、[data-unread] 计数 1）都依赖未读只有 chatMessage。
    await pool.query(
      `insert into notifications (id, user_id, kind, params, created_at, read_at)
       values ($1, 'worker-1', 'newJobAvailable', $2::jsonb, now(), now())`,
      [crypto.randomUUID(), JSON.stringify({ jobId })],
    );
    await page.goto("/worker/jobs");

    const bell = page.getByRole("link", { name: "Notifications (1 unread)" });
    await expect(bell).toBeVisible();
    await expect(bell).toHaveAttribute("href", "/worker/notifications");
    // 角标是铃铛链接里唯一的 span，显示未读数。
    await expect(bell.locator("span")).toHaveText("1");

    await bell.click();
    await expect(page).toHaveURL("/worker/notifications");

    // #1056：newJobAvailable 那一行插 Job 标题，不出现 jobId 或 UUID
    // 形态的回落编号。chatMessage 那行的文案见下面 #1785 的断言。
    // 1280 宽（默认视口）截一张。
    // （Worker 外壳的内容区是 div 不是 main，列表用 ul li 锚定。）
    const newJobRow = page.locator("ul li").filter({
      // #3314（NOTI-006）：newJobAvailable 的文案带城区（这张单走
      // publishE2eJob 的默认地址，suburb 是 Mount Wellington）。
      hasText: `New job "${jobTitle}" in Mount Wellington is available to grab.`,
    });
    await expect(newJobRow).toBeVisible();
    const newJobRowText = (await newJobRow.textContent()) ?? "";
    expect(newJobRowText).not.toContain(jobId);
    expect(newJobRowText).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-/);

    // #1785（票面 Browser check）：上一用例 requester 回复产生的
    // chatMessage 经真实 chat.ts 写入、带 jobId，通知行插 Job 标题；同一
    // 行不出现 Assignment UUID，也不带聊天正文（#27 红线）。
    const chatRow = page.locator("ul li").filter({
      hasText: `New chat message on job "${jobTitle}".`,
    });
    await expect(chatRow).toHaveCount(1);
    const chatRowText = (await chatRow.textContent()) ?? "";
    expect(chatRowText).not.toContain(assignmentId);
    expect(chatRowText).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-/);
    expect(chatRowText).not.toContain("Hi from requester");
    await page.screenshot({
      path: "test-results/worker-1056-notifications-1280.png",
    });

    // #1051（票面 Browser check）：390 宽下通知页——顶栏标题用通知页
    // 自己的标题（不再是 Jobs），底栏一项都不高亮（底栏四项里没有通知）。
    // 用 header h1 锚定外壳顶栏标题：通知页自己的 PageHeader 也是 h1
    // "Notifications"，但不在 <header> 里。
    const originalViewport = page.viewportSize();
    await page.setViewportSize({ width: 390, height: 844 });
    try {
      await expect(page.locator("header h1")).toHaveText("Notifications");
      await expect(page.locator('[aria-current="page"]')).toHaveCount(0);
      // #1056：带标题的那一行在 390 宽下同样可见（引号写法即 #1184 的
      // 断言）。#1148：390 宽的引号浏览器验收证据，en 一张。
      await expect(newJobRow).toBeVisible();
      await page.screenshot({
        path: "test-results/worker-1051-notifications-390.png",
      });
      await page.screenshot({
        path: "test-results/worker-1056-notifications-390.png",
      });
      await page.screenshot({
        path: "test-results/worker-1148-notifications-390-en.png",
      });

      // #1148（票面 Browser check）：切 zh-CN 后同一行用「」括住标题，
      // 再截一张；switchLang 只提交表单不等跳转，用中文文案断言等页面
      // 稳定（写法同 #362 / #383 的用例）。
      const zhNewJobRow = page.locator("ul li").filter({
        hasText: `Mount Wellington 的新工单「${jobTitle}」可以抢单。`,
      });
      await switchLang(page, "zh-CN", "/worker/notifications");
      await expect(zhNewJobRow).toBeVisible();
      // #1785：zh-CN 下聊天通知同样插标题，用「」括住。
      await expect(
        page.locator("ul li").filter({
          hasText: `工单「${jobTitle}」有新的聊天消息。`,
        }),
      ).toHaveCount(1);
      await page.screenshot({
        path: "test-results/worker-1148-notifications-390-zh-CN.png",
      });

      // 切回英文，不把语言偏好漏给后面的用例（error-pages.spec.ts 也会改
      // worker-1 的 users.lang，见那边的注释）；等英文文案出现再继续。
      await switchLang(page, "en", "/worker/notifications");
      await expect(newJobRow).toBeVisible();
    } finally {
      if (originalViewport) {
        await page.setViewportSize(originalViewport);
      }
    }

    const unread = page.locator("[data-unread]");
    await expect(unread).toHaveCount(1);
    await unread.click();
    // #1530：聊天通知直达本单聊天页，落到的就是刚才那段对话。
    await expect(page).toHaveURL(`/assignments/${assignmentId}/chat`);
    await expect(page.getByText("Hi from requester")).toBeVisible();

    // 角标消失要在 Worker 布局里看（聊天页没有铃铛）：回 Assignment 详情
    // 页，布局 loader 重跑后未读清零，角标消失，aria-label 不再带数。
    await page.goto(`/worker/assignments/${assignmentId}`);
    const quiet = page.getByRole("link", { name: "Notifications", exact: true });
    await expect(quiet).toBeVisible();
    await expect(quiet.locator("span")).toHaveCount(0);
  });

  // 站内通知基建（#1778，#1534 拆 1/9；浏览器验收沉淀）：Worker 收的新
  // 通知（variationResponded 批准 / 拒绝、disputeOpened / disputeResolved、
  // credentialReviewed 通过 / 驳回）显示 en 与 zh-CN 文案，点开 302 到跳转
  // 表的地址；上一用例留下的 newJobAvailable 点开直达 Job 详情（#1534 的
  // 决定，作废 #539 的「先回本页」）。直插已读行，用例结束删掉。
  test("worker-1 新通知：en / zh-CN 文案，点开跳到对应地址；newJobAvailable 直达 Job 详情（#1778）", async () => {
    const page = workerPage!;
    const rows: { kind: string; params: Record<string, string | boolean> }[] = [
      { kind: "variationResponded", params: { jobId, assignmentId, approved: true } },
      { kind: "variationResponded", params: { jobId, assignmentId, approved: false } },
      { kind: "disputeOpened", params: { jobId, assignmentId } },
      { kind: "disputeResolved", params: { jobId, assignmentId } },
      { kind: "credentialReviewed", params: { credentialId: "cred-e2e-1778-a", verified: true } },
      { kind: "credentialReviewed", params: { credentialId: "cred-e2e-1778-b", verified: false } },
    ];
    const ids = rows.map(() => crypto.randomUUID());
    try {
      for (const [i, row] of rows.entries()) {
        await pool.query(
          `insert into notifications (id, user_id, kind, params, created_at, read_at)
           values ($1, 'worker-1', $2, $3::jsonb, now(), now())`,
          [ids[i], row.kind, JSON.stringify(row.params)],
        );
      }
      const assignmentPath = `/worker/assignments/${assignmentId}`;
      const cases = [
        {
          en: `The Variation for job "${jobTitle}" was approved.`,
          zh: `工单「${jobTitle}」的 Variation 已批准。`,
          href: assignmentPath,
        },
        {
          en: `The Variation for job "${jobTitle}" was rejected.`,
          zh: `工单「${jobTitle}」的 Variation 已拒绝。`,
          href: assignmentPath,
        },
        {
          en: `A Dispute has been opened for job "${jobTitle}"; an Operator will decide.`,
          zh: `工单「${jobTitle}」已开 Dispute，由运营裁决。`,
          href: assignmentPath,
        },
        {
          en: `The Dispute for job "${jobTitle}" has been resolved.`,
          zh: `工单「${jobTitle}」的 Dispute 已裁决完毕。`,
          href: assignmentPath,
        },
        {
          en: "Your Credential has been verified.",
          zh: "你的 Credential 已通过核验。",
          href: "/worker/credentials#cred-cred-e2e-1778-a",
        },
        {
          en: "Your Credential was rejected. Please update it and submit it again.",
          zh: "你的 Credential 已被驳回，请更新后重新提交。",
          href: "/worker/credentials#cred-cred-e2e-1778-b",
        },
        {
          // #3314（NOTI-006）：newJobAvailable 的文案带城区（publishE2eJob
          // 默认地址的 suburb）。
          en: `New job "${jobTitle}" in Mount Wellington is available to grab.`,
          zh: `Mount Wellington 的新工单「${jobTitle}」可以抢单。`,
          href: `/worker/jobs/${jobId}`,
        },
      ];

      await page.goto("/worker/notifications");
      for (const c of cases) {
        await expect(page.getByText(c.en, { exact: true })).toHaveCount(1);
      }
      await switchLang(page, "zh-CN", "/worker/notifications");
      for (const c of cases) {
        await expect(page.getByText(c.zh, { exact: true })).toHaveCount(1);
      }
      await switchLang(page, "en", "/worker/notifications");

      for (const c of cases) {
        await page.goto("/worker/notifications");
        await page
          .locator("ul li")
          .filter({ hasText: c.en })
          .getByRole("button")
          .click();
        await expect(page).toHaveURL(c.href);
      }
    } finally {
      await pool.query(`delete from notifications where id = any($1)`, [ids]);
    }
  });

  // 自动抢单的两个站内通知事件（#1951，#1114 拆 3/9；浏览器验收沉淀）：
  // autoGrabbed 带 Job 标题与城区（#3314）、不出现街道和价格，点开 302
  // 到 Assignment 详情并标记已读；autoGrabPaused 不带业务数据，点开到
  // Auto-Grab Rule 设置页。直插未读行（发事件的是 #1114 的其他子票），
  // 用例结束删掉。
  test("worker-1 自动抢单通知：autoGrabbed / autoGrabPaused 的 en / zh-CN 文案，点开跳 Assignment 详情与设置页并标记已读（#1951）", async () => {
    const page = workerPage!;
    const grabbedId = crypto.randomUUID();
    const pausedId = crypto.randomUUID();
    // #3314（NOTI-006）：autoGrabbed 的文案带城区（jobId 那张单走
    // publishE2eJob 的默认地址，suburb 是 Mount Wellington）。
    const grabbed = {
      en: `Your Auto-Grab Rule grabbed job "${jobTitle}" in Mount Wellington for you.`,
      zh: `你的 Auto-Grab Rule 已为你抢到 Mount Wellington 的工单「${jobTitle}」。`,
    };
    const paused = {
      en: "Your Auto-Grab Rule has been paused because your Reliability fell below the threshold. It takes effect again automatically once your Reliability recovers.",
      zh: "你的 Auto-Grab Rule 已暂停：Reliability 低于门槛。Reliability 回到门槛后会自动恢复生效。",
    };
    try {
      await pool.query(
        `insert into notifications (id, user_id, kind, params, created_at)
         values ($1, 'worker-1', 'autoGrabbed', $2::jsonb, now()),
                ($3, 'worker-1', 'autoGrabPaused', '{}'::jsonb, now())`,
        [grabbedId, JSON.stringify({ jobId, assignmentId }), pausedId],
      );
      const { rows } = await pool.query<{ address_street: string; address_suburb: string }>(
        `select address_street, address_suburb from jobs where id = $1`,
        [jobId],
      );
      const job = rows[0]!;

      await page.goto("/worker/notifications");
      const grabbedRow = page.locator("ul li").filter({ hasText: grabbed.en });
      await expect(grabbedRow).toHaveCount(1);
      await expect(page.locator("ul li").filter({ hasText: paused.en })).toHaveCount(1);

      await switchLang(page, "zh-CN", "/worker/notifications");
      const grabbedZh = page.locator("ul li").filter({ hasText: grabbed.zh });
      await expect(grabbedZh).toHaveCount(1);
      await expect(page.locator("ul li").filter({ hasText: paused.zh })).toHaveCount(1);
      // 不含街道、价格这类业务数据：先断言唯一，再否定（价格显示带
      // NZ$ / $）。城区（#3314）在文案里：断言恰含查库读回的 suburb。
      const zhText = await grabbedZh.innerText();
      expect(zhText).toContain(job.address_suburb);
      expect(zhText).not.toContain(job.address_street);
      expect(zhText).not.toContain("$");
      await switchLang(page, "en", "/worker/notifications");

      await page.goto("/worker/notifications");
      await page
        .locator("ul li")
        .filter({ hasText: grabbed.en })
        .getByRole("button")
        .click();
      await expect(page).toHaveURL(`/worker/assignments/${assignmentId}`);
      await page.goto("/worker/notifications");
      await expect(
        page.locator("ul li").filter({ hasText: grabbed.en }).locator("[data-unread]"),
      ).toHaveCount(0);

      await page
        .locator("ul li")
        .filter({ hasText: paused.en })
        .getByRole("button")
        .click();
      await expect(page).toHaveURL("/worker/me/auto-grab");

      const read = await pool.query<{ id: string }>(
        `select id from notifications where id = any($1) and read_at is not null`,
        [[grabbedId, pausedId]],
      );
      expect(read.rows).toHaveLength(2);
    } finally {
      await pool.query(`delete from notifications where id = any($1)`, [
        [grabbedId, pausedId],
      ]);
    }
  });

  // 打款失败通知（#2919，#2831 拆 1/2；浏览器验收沉淀）：payoutFailed
  // 带金额（NZ$ 格式插进句中），不出现 payoutLineId；点开标记已读并 302
  // 到「我的」页银行账户区块 /worker/me#bank-account。真正发出在 #2831
  // 的第 2 片，这里直插未读行，用例结束删掉，不影响后面步骤的通知条数。
  test("worker-1 打款失败通知：payoutFailed 的 zh-CN / en 文案带 NZ$ 金额、不含 payoutLineId，点开跳 /worker/me#bank-account 并标记已读（#2919）", async () => {
    const page = workerPage!;
    const noticeId = crypto.randomUUID();
    const payoutLineId = `payout-line-e2e-2919-${crypto.randomUUID()}`;
    const text = {
      zh: "你有一笔 NZ$123.45 的打款未成功，请到收款设置检查银行账户信息，核对后平台会重新打款。",
      en: "A payout of NZ$123.45 to you didn't go through. Please check your bank account details in payout settings; we'll retry once they're confirmed.",
    };
    try {
      await pool.query(
        `insert into notifications (id, user_id, kind, params, created_at)
         values ($1, 'worker-1', 'payoutFailed', $2::jsonb, now())`,
        [noticeId, JSON.stringify({ payoutLineId, amount: 12345 })],
      );

      await switchLang(page, "zh-CN", "/worker/notifications");
      const zhRow = page.locator("ul li").filter({ hasText: text.zh });
      await expect(zhRow).toHaveCount(1);
      await expect(zhRow.locator("[data-unread]")).toHaveCount(1);
      await expect(page.locator("body")).not.toContainText(payoutLineId);

      await zhRow.getByRole("button").click();
      await expect(page).toHaveURL("/worker/me#bank-account");
      await page.goto("/worker/notifications");
      const readRow = page.locator("ul li").filter({ hasText: text.zh });
      await expect(readRow).toHaveCount(1);
      await expect(readRow.locator("[data-unread]")).toHaveCount(0);
      const read = await pool.query<{ id: string }>(
        `select id from notifications where id = $1 and read_at is not null`,
        [noticeId],
      );
      expect(read.rows).toHaveLength(1);

      await switchLang(page, "en", "/worker/notifications");
      await expect(page.locator("ul li").filter({ hasText: text.en })).toHaveCount(1);
      await expect(page.locator("body")).not.toContainText(payoutLineId);
    } finally {
      await pool.query(`delete from notifications where id = $1`, [noticeId]);
    }
  });

  // No-show 申诉裁定的专用通知（#2732、#3312，浏览器验收沉淀）：Worker 的
  // noShowAppealResolved 按 overturned 分「申诉成立」「No-show 维持」两条
  // 文案，点开 302 到 Assignment 详情；Requester 的
  // noShowOverturnedRequester（撤销）与 noShowUpheldRequester（维持，#3312）
  // 各一条文案，点开都到 Job 详情。en / zh-CN 都按整段文案断言，不复用
  // disputeResolved。真正发出在 #2733，这里直插未读行，用例结束删掉，
  // 不影响后面步骤的通知条数。
  test("No-show 申诉裁定通知：Worker 成立 / 维持与 Requester 撤销 / 维持的 en / zh-CN 文案，点开跳 Assignment / Job 详情（#2732、#3312）", async () => {
    const worker = workerPage!;
    const requester = requesterPage!;
    const overturnedId = crypto.randomUUID();
    const upheldId = crypto.randomUUID();
    const requesterNoticeId = crypto.randomUUID();
    const requesterUpheldId = crypto.randomUUID();
    const overturned = {
      en: `Your No-show appeal for job "${jobTitle}" was accepted; the deducted Reliability has been restored.`,
      zh: `你的 No-show 申诉成立，扣掉的 Reliability 已恢复（工单「${jobTitle}」）。`,
    };
    const upheld = {
      en: `Your No-show appeal for job "${jobTitle}" was rejected; the No-show stands.`,
      zh: `你的 No-show 申诉未成立，No-show 维持（工单「${jobTitle}」）。`,
    };
    const requesterText = {
      en: `The Worker's No-show for job "${jobTitle}" has been overturned; the refund is not affected.`,
      zh: `该工人的 No-show 已撤销，退款不受影响（工单「${jobTitle}」）。`,
    };
    const requesterUpheldText = {
      en: `The Worker's No-show appeal was not upheld; the No-show stands (job "${jobTitle}").`,
      zh: `该工人的 No-show 申诉未成立，No-show 维持（工单「${jobTitle}」）。`,
    };
    try {
      await pool.query(
        `insert into notifications (id, user_id, kind, params, created_at)
         values ($1, 'worker-1', 'noShowAppealResolved', $2::jsonb, now()),
                ($3, 'worker-1', 'noShowAppealResolved', $4::jsonb, now()),
                ($5, 'requester-1', 'noShowOverturnedRequester', $6::jsonb, now()),
                ($7, 'requester-1', 'noShowUpheldRequester', $8::jsonb, now())`,
        [
          overturnedId,
          JSON.stringify({ jobId, assignmentId, overturned: true }),
          upheldId,
          JSON.stringify({ jobId, assignmentId, overturned: false }),
          requesterNoticeId,
          JSON.stringify({ jobId, assignmentId }),
          requesterUpheldId,
          JSON.stringify({ jobId, assignmentId }),
        ],
      );

      // Worker：两条文案按元素各恰好一条（exact：整段一字不差）。
      await worker.goto("/worker/notifications");
      await expect(worker.getByText(overturned.en, { exact: true })).toHaveCount(1);
      await expect(worker.getByText(upheld.en, { exact: true })).toHaveCount(1);
      await switchLang(worker, "zh-CN", "/worker/notifications");
      await expect(worker.getByText(overturned.zh, { exact: true })).toHaveCount(1);
      await expect(worker.getByText(upheld.zh, { exact: true })).toHaveCount(1);
      await switchLang(worker, "en", "/worker/notifications");

      // 成立 / 维持都跳本单 Assignment 详情，并标记已读。
      for (const text of [overturned.en, upheld.en]) {
        await worker.goto("/worker/notifications");
        await worker
          .locator("ul li")
          .filter({ hasText: text })
          .getByRole("button")
          .click();
        await expect(worker).toHaveURL(`/worker/assignments/${assignmentId}`);
      }

      // Requester：撤销 / 维持两条文案，点开都到 Job 详情。
      await requester.goto("/requester/notifications");
      await expect(
        requester.getByText(requesterText.en, { exact: true }),
      ).toHaveCount(1);
      await expect(
        requester.getByText(requesterUpheldText.en, { exact: true }),
      ).toHaveCount(1);
      await switchLang(requester, "zh-CN", "/requester/notifications");
      await expect(
        requester.getByText(requesterText.zh, { exact: true }),
      ).toHaveCount(1);
      await expect(
        requester.getByText(requesterUpheldText.zh, { exact: true }),
      ).toHaveCount(1);
      await switchLang(requester, "en", "/requester/notifications");
      for (const text of [requesterText.en, requesterUpheldText.en]) {
        await requester.goto("/requester/notifications");
        await requester
          .locator("main li")
          .filter({ hasText: text })
          .getByRole("button")
          .click();
        await expect(requester).toHaveURL(`/requester/jobs/${jobId}`);
      }

      const read = await pool.query<{ id: string }>(
        `select id from notifications where id = any($1) and read_at is not null`,
        [[overturnedId, upheldId, requesterNoticeId, requesterUpheldId]],
      );
      expect(read.rows).toHaveLength(4);
    } finally {
      await pool.query(`delete from notifications where id = any($1)`, [
        [overturnedId, upheldId, requesterNoticeId, requesterUpheldId],
      ]);
    }
  });

  test("抢单后：worker-1 的可抢列表里这张单消失，同名的另一张还在", async () => {
    const page = workerPage!;

    // 抢单页分页后（#3089）：逐页找到底，所有页都没有这张单。
    await expect(await gotoOpenJobCard(page, jobId)).toHaveCount(0);
    // 「别的 Requester」那张仍是 open，标题相同，还在列表里（逐页找它的卡片）。
    await expect(
      await gotoOpenJobCard(page, otherRequesterJobId),
    ).toContainText("E2E main flow job");
  });

  // 质保期 N = 0（#329，票面 Browser check）：delivery 类目的 Job 详情
  // 显示「No warranty」，不出现天数。#689（票面 Browser check）：同一张
  // 送货单 Grab 前还显示货物尺寸和重量（180 kg），Pickup Reference 与
  // 送达街道不下发。
  test("worker-1 打开 delivery 类目的可抢 Job 详情：No warranty、尺寸与重量可见且不泄露提货单号与送达街道（#329 / #689）", async () => {
    const page = workerPage!;
    const noWarrantyJob = await publishE2eJob(
      "requester-1",
      "E2E no-warranty job",
      "delivery",
    );
    noWarrantyJobId = noWarrantyJob.id;
    await page.goto(`/worker/jobs/${noWarrantyJob.id}`);

    await expect(page.getByText("No warranty", { exact: true })).toBeVisible();
    await expect(page.getByText("days", { exact: true })).toHaveCount(0);
    // 货物尺寸和重量（#689）：取值来自 support/flow 的 delivery 载荷。
    // 标签和值同段渲染（写法同 warranty），按值断言；标签三语在
    // Browser check 截图与路由测试里覆盖。
    await expect(
      page.getByText("12 lengths of 4.8 m timber"),
    ).toBeVisible();
    await expect(page.getByText("180 kg")).toBeVisible();
    // Grab 前不下发 Pickup Reference 与送达街道（restricted 字段）。
    await expect(page.getByText("PM-48213")).toHaveCount(0);
    await expect(page.getByText("128 Ponsonby Road")).toHaveCount(0);
  });

  // #739（票面 Browser check）：主单已被 worker-1 接，requester-1 的
  // 详情页出现标记卡——未标记时「收藏 / 拉黑」两个按钮。点拉黑后显示
  // 「Blocked」+ Remove、两个标记按钮消失；#874 的过滤让 worker-1 的
  // 可抢列表里 requester-1 的其他 open Job（上一条的 no-warranty 单）按
  // 不存在处理，别的 Requester 的同名单不受影响。点 Remove 后按钮回来、
  // no-warranty 单重新可见——整场结束时标记清零，不影响后面 worker-1
  // 接 requester-1 单的步骤（标 Block 也不动这张已接下的单，#874 设计）。
  test("requester-1 详情页拉黑接单的 Worker：显示已拉黑与取消，worker 可抢列表按 Block 过滤（#739）", async () => {
    const page = requesterPage!;
    await page.goto(`/requester/jobs/${jobId}`);
    // goto 后立刻点击撞上 hydrate 进行中会在水合窗口里抖动（#3489）：
    // 先等水合接管再点（networkidle 不行，SSE 长连接等不到）。
    await waitForHydration(page);

    const favorite = page.getByRole("button", { name: "Favorite this worker" });
    const block = page.getByRole("button", { name: "Block this worker" });
    await expect(favorite).toBeVisible();
    await expect(block).toBeVisible();

    await block.click();
    // 302 回详情：已拉黑状态 + Remove，两个标记按钮消失。
    await expect(page.getByText("Blocked", { exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Remove" })).toBeVisible();
    await expect(favorite).toHaveCount(0);
    await expect(block).toHaveCount(0);

    // worker-1 的可抢列表（#874）：requester-1 的 no-warranty 单消失，
    // 别的 Requester 的同名单（E2E main flow job）还在。
    const workerList = workerPage!;
    // 抢单页分页后（#3089）：逐页找到底，所有页都没有这张单；同名单逐页
    // 找它的卡片。
    await expect(
      await gotoOpenJobCard(workerList, noWarrantyJobId),
    ).toHaveCount(0);
    await expect(
      await gotoOpenJobCard(workerList, otherRequesterJobId),
    ).toContainText("E2E main flow job");

    // 点 Remove：两个标记按钮回来、Blocked 状态消失，可抢列表恢复。
    // 拉黑的 POST 302 后页面仍是水合过的——<Form> 水合后由 react-router
    // 接管走客户端导航，不整页重载（#3507），标记还在、这次等待立即通过；
    // 留着兜底上面步骤真的发生整页重载的情形（#3489）。
    await waitForHydration(page);
    await page.getByRole("button", { name: "Remove" }).click();
    await expect(favorite).toBeVisible();
    await expect(block).toBeVisible();
    await expect(page.getByText("Blocked", { exact: true })).toHaveCount(0);

    await expect(
      await gotoOpenJobCard(workerList, noWarrantyJobId),
    ).toBeVisible();
  });

  // #2260（#1479 拆 2/4，票面 Browser check）：Favorite / Block 名单页
  // /requester/workers 只读查看。上一条收尾已把标记清零：先看到空状态；
  // 在主单详情页收藏 worker-1 后直接打开名单页地址（导航入口由 #2318
  // 接上，走通场景见下面 #2318 的用例），
  // 表格恰好一行、类型 Favorite、标题链到主单详情；.data 里不含
  // workerId（#739）。点标题跳到详情页。收尾点 Remove 把标记清零，不影响
  // 后面的步骤（Favorite 会改变发布页的专属期判断）。
  test("requester-1 名单页：空状态，收藏接单 Worker 后一行 Favorite 链到主单详情，数据不含 workerId（#2260）", async () => {
    const page = requesterPage!;
    await page.goto("/requester/workers");
    await expect(
      page.getByRole("heading", { level: 1, name: "Favorites & blocks" }),
    ).toBeVisible();
    // #2317（票面 Browser check）：标签页标题与 h1 同一用词；zh-CN 下 h1 /
    // 标题是「收藏与拉黑」。走真实 /lang action 切语言，断言完切回英文，
    // 不把语言偏好漏给后面的步骤。
    await expect(page).toHaveTitle("Favorites & blocks · Worko");
    await switchLang(page, "zh-CN", "/requester/workers");
    try {
      await expect(
        page.getByRole("heading", { level: 1, name: "收藏与拉黑" }),
      ).toBeVisible();
      await expect(page).toHaveTitle("收藏与拉黑 · Worko");
    } finally {
      await switchLang(page, "en", "/requester/workers");
    }
    await expect(
      page.getByRole("heading", { level: 1, name: "Favorites & blocks" }),
    ).toBeVisible();
    await expect(
      page.getByText("You have not marked any workers yet."),
    ).toBeVisible();
    await expect(page.locator("table")).toHaveCount(0);

    await page.goto(`/requester/jobs/${jobId}`);
    await page.getByRole("button", { name: "Favorite this worker" }).click();
    await expect(page.getByText("Favorited", { exact: true })).toBeVisible();

    try {
      await page.goto("/requester/workers");
      const rows = page.locator("tbody tr");
      await expect(rows).toHaveCount(1);
      await expect(rows.first().locator("td").first()).toHaveText("Favorite");
      const link = rows.first().getByRole("link");
      await expect(link).toHaveAttribute("href", `/requester/jobs/${jobId}`);
      await expect(link).toHaveText("E2E main flow job");

      // 行已渲染，再断言 .data 里没有 Worker 的 id（否定断言不空过）。
      const data = await page.evaluate(async () => {
        const res = await fetch("/requester/workers.data");
        return { status: res.status, body: await res.text() };
      });
      expect(data.status).toBe(200);
      expect(data.body).toContain(jobId);
      expect(data.body).not.toContain("worker-1");

      await link.click();
      await expect(page).toHaveURL(`/requester/jobs/${jobId}`);
    } finally {
      await page.goto(`/requester/jobs/${jobId}`);
      await page.getByRole("button", { name: "Remove" }).click();
      await expect(
        page.getByRole("button", { name: "Favorite this worker" }),
      ).toBeVisible();
    }

    // #2306：撤销后行数减少（1 → 0），名单页重新渲染成空状态、没有残留
    // 的行（行 key 改用 jobId 后，行数变化不再靠下标对齐）。
    await page.goto("/requester/workers");
    await expect(
      page.getByText("You have not marked any workers yet."),
    ).toBeVisible();
    await expect(page.locator("tbody tr")).toHaveCount(0);
  });

  // #2307（#2261 拆 3b，票面 Browser check）：名单页按 jobId 撤销。上一条
  // 收尾已把标记清零：在主单详情页拉黑 worker-1，名单页出现一行 Block、
  // 行内有 Remove 按钮，表单只带 jobId 与 scope（不带 workerId，#739；
  // scope=personal 说明改的是个人标记，#3710）；点 Remove 后回到
  // /requester/workers、这一行消失、显示空状态；详情页的标记按钮回来
  // （标记确实删了）。整场结束时标记清零，不影响后面的步骤。
  test("requester-1 名单页撤销：拉黑接单 Worker 后在名单页点 Remove，行消失回到空状态（#2307）", async () => {
    const page = requesterPage!;
    await page.goto(`/requester/jobs/${jobId}`);
    await page.getByRole("button", { name: "Block this worker" }).click();
    await expect(page.getByText("Blocked", { exact: true })).toBeVisible();

    try {
      await page.goto("/requester/workers");
      const rows = page.locator("tbody tr");
      await expect(rows).toHaveCount(1);
      const row = rows.first();
      await expect(row.locator("td").first()).toHaveText("Block");
      const remove = row.getByRole("button", { name: "Remove" });
      await expect(remove).toBeVisible();
      // 表单只提交两个 hidden 字段：jobId（值是这一行的 Job）与 scope
      // （个人行是 personal，#3710），没有 workerId。
      const fields = await row
        .locator("form input")
        .evaluateAll((inputs) =>
          inputs.map((i) => [
            (i as HTMLInputElement).name,
            (i as HTMLInputElement).value,
          ]),
        );
      expect(fields).toEqual([
        ["jobId", jobId],
        ["scope", "personal"],
      ]);

      await remove.click();
      await expect(page).toHaveURL("/requester/workers");
      await expect(
        page.getByText("You have not marked any workers yet."),
      ).toBeVisible();
      await expect(page.locator("tbody tr")).toHaveCount(0);
    } finally {
      // 失败时也把标记清零：已撤销则详情页直接是两个标记按钮。
      await page.goto(`/requester/jobs/${jobId}`);
      const removeOnDetail = page.getByRole("button", { name: "Remove" });
      if ((await removeOnDetail.count()) > 0) {
        await removeOnDetail.click();
      }
    }
    await expect(
      page.getByRole("button", { name: "Block this worker" }),
    ).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Favorite this worker" }),
    ).toBeVisible();
  });

  // #2318（#2262 拆 4b，#1479 场景验收）：名单入口恢复后的走通 e2e。
  // 上一条收尾已把标记清零：在 Job 详情页收藏 worker-1 → 从导航点进名单页，
  // 看到这一行（标题链接到该 Job）→ 点撤销后这一行消失 → 回到详情页，
  // Favorite / Block 两个按钮都恢复。整场结束时标记清零，不影响后面的
  // 步骤（Favorite 会改变发布页的专属期判断）。
  test("requester-1 名单走通：详情页收藏，从导航进名单页看到该行，撤销后行消失、详情页按钮恢复（#2318）", async () => {
    const page = requesterPage!;
    await page.goto(`/requester/jobs/${jobId}`);
    await page.getByRole("button", { name: "Favorite this worker" }).click();
    await expect(page.getByText("Favorited", { exact: true })).toBeVisible();

    try {
      // 从导航点进名单页：导航链接与名单页 h1 同名，限定在 nav 里找。
      await page
        .getByRole("navigation", { name: "Requester main navigation" })
        .getByRole("link", { name: "Favorites & blocks" })
        .click();
      await expect(page).toHaveURL("/requester/workers");
      await expect(
        page.getByRole("heading", { level: 1, name: "Favorites & blocks" }),
      ).toBeVisible();
      // 票面 Browser check：名单页上名单入口高亮，「My jobs」不高亮；
      // 手机底栏（桌面视口隐藏，用 locator）的名单入口同样高亮。
      const mainNav = page.getByRole("navigation", {
        name: "Requester main navigation",
      });
      await expect(
        mainNav.getByRole("link", { name: "Favorites & blocks" }),
      ).toHaveAttribute("aria-current", "page");
      await expect(
        mainNav.getByRole("link", { name: "My jobs" }),
      ).not.toHaveAttribute("aria-current", "page");
      await expect(
        page.locator(
          'nav[aria-label="Requester mobile navigation"] a[href="/requester/workers"]',
        ),
      ).toHaveAttribute("aria-current", "page");

      // 恰好一行、标题链接指向主单（主链路里有多张同名「E2E main flow
      // job」，按 href 区分）；行渲染出来之后再点行内的 Remove。
      const rows = page.locator("tbody tr");
      await expect(rows).toHaveCount(1);
      const row = rows.first();
      await expect(row.locator("td").first()).toHaveText("Favorite");
      const link = row.getByRole("link");
      await expect(link).toHaveAttribute("href", `/requester/jobs/${jobId}`);
      const remove = row.getByRole("button", { name: "Remove" });
      await expect(remove).toBeVisible();
      await remove.click();
      await expect(page).toHaveURL("/requester/workers");
      await expect(rows).toHaveCount(0);
      await expect(
        page.getByText("You have not marked any workers yet."),
      ).toBeVisible();
    } finally {
      // 失败时也把标记清零（写法照上面 #2217 用例的 finally）：已撤销则
      // 名单里已没有这一行，removeRequesterMark 再删一次也不影响。
      await repo.removeRequesterMark("requester-1", "worker-1");
    }

    await page.goto(`/requester/jobs/${jobId}`);
    await expect(
      page.getByRole("button", { name: "Favorite this worker" }),
    ).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Block this worker" }),
    ).toBeVisible();
  });

  // 我的工单列表（#300，票面 Browser check）：刚抢的单在「进行中」，
  // 卡片链接到 Assignment 详情；此时还没验收，「已完成」是空状态。
  // 同名单按卡片链接的 href 区分（同上）。
  test("worker-1 我的工单：进行中出现刚抢的单（#300）", async () => {
    const page = workerPage!;
    await page.goto("/worker/assignments");

    const card = page.locator(`a[href="/worker/assignments/${assignmentId}"]`);
    await expect(card).toBeVisible();
    await expect(card).toContainText("E2E main flow job");
    await expect(card.getByText("Grabbed", { exact: true })).toBeVisible();
    await expect(
      page.getByText("No completed assignments yet"),
    ).toBeVisible();
  });

  // 内容翻译（#808，票面 Browser check 1-2）：Worker 切到简体中文打开两个
  // 列表——Job 标题原文是 en，阅读者语言不同会走翻译；E2E 的翻译上游
  // 是回 503 的桩（#1359），拿不到译文，标题只显示英文原文，列表照常
  // 渲染。切回英文，不把语言偏好漏给后面的用例（写法同 #806 的聊天用例）。
  test("worker-1 切中文后：两个列表的标题上游 503 时照常显示英文原文（#808）", async () => {
    const page = workerPage!;
    await switchLang(page, "zh-CN", "/worker/jobs");
    // 可抢列表：标题照常显示原文（卡片数不变，同名单唯一）。抢单页分页后
    // （#3089）逐页找那张同名单（别的 Requester 发的）的卡片。
    await expect(
      await gotoOpenJobCard(page, otherRequesterJobId, { navigate: false }),
    ).toContainText("E2E main flow job");
    // 我的工单：进行中那单的标题照常显示原文（组标题此时是中文文案）。
    await page.goto("/worker/assignments");
    const card = page.locator(`a[href="/worker/assignments/${assignmentId}"]`);
    await expect(card).toBeVisible();
    await expect(card).toContainText("E2E main flow job");
    await expect(page.getByText("进行中")).toBeVisible();

    // #2475：失败的译文不写缓存（下次请求重试）——上面已经走过一次可抢
    // 列表、上游 503；再打开一次，增量里仍有翻译请求打到桩上（缓存若
    // 记下了失败，这次就不会再请求），标题照常显示原文。
    const requestsBefore = await stubRequests();
    await expect(
      await gotoOpenJobCard(page, otherRequesterJobId),
    ).toContainText("E2E main flow job");
    const requests = (await stubRequests()).slice(requestsBefore.length);
    expect(requests).toContain("/language/translate/v2");

    await switchLang(page, "en", "/worker/jobs");
    await expect(
      await gotoOpenJobCard(page, otherRequesterJobId, { navigate: false }),
    ).toContainText("E2E main flow job");
  });

  // 列表标题译文批量读取（#2476）：一页标题的已有译文一次批量取缓存。
  // E2E 的翻译上游是回 503 的桩，拿不到真译文；这里直接往译文缓存表
  // 预置「E2E main flow job」en→zh-CN 的译文，Worker 切中文打开两个
  // 列表，卡片显示缓存里的译文（命中缓存不调上游）。查库次数固定为 1
  // 由 postgres-repository.test.ts「批量取 1 行 / 5 行已缓存标题」与
  // 两个路由测试的 getManyCalls 断言覆盖。结束删掉这条缓存、切回英文，
  // 不影响后面断言英文标题的用例。
  test("worker-1 切中文后：两个列表的标题显示缓存里的译文（#2476）", async () => {
    const page = workerPage!;
    const translated = "【E2E 译文】主链路工单";
    const sourceHash = sourceHashOf({ text: "E2E main flow job", lang: "en" });
    await pool.query(
      `insert into content_translations (source_hash, target_lang, translated, created_at)
       values ($1, 'zh-CN', $2, now())
       on conflict (source_hash, target_lang) do update set translated = excluded.translated`,
      [sourceHash, translated],
    );
    try {
      await switchLang(page, "zh-CN", "/worker/jobs");
      // 抢单页分页后（#3089）：逐页找那张同名单（别的 Requester 发的）的
      // 卡片，在它所在的页上断言。
      const otherCard = await gotoOpenJobCard(page, otherRequesterJobId, {
        navigate: false,
      });
      await expect(otherCard).toContainText(translated);
      await expect(page.getByText(translated)).toBeVisible();
      await expect(page.getByText("E2E main flow job")).toHaveCount(0);

      await page.goto("/worker/assignments");
      const card = page.locator(
        `a[href="/worker/assignments/${assignmentId}"]`,
      );
      await expect(card).toBeVisible();
      await expect(card).toContainText(translated);
      await expect(card).not.toContainText("E2E main flow job");
      await expect(page.getByText("进行中")).toBeVisible();
    } finally {
      await pool.query(
        `delete from content_translations where source_hash = $1 and target_lang = 'zh-CN'`,
        [sourceHash],
      );
      await switchLang(page, "en", "/worker/jobs");
    }
    await expect(
      await gotoOpenJobCard(page, otherRequesterJobId, { navigate: false }),
    ).toContainText("E2E main flow job");
  });

  // #153（手机布局 2/2，票面 Browser check 的长内容情况）：390×844 下可抢
  // 列表超过一屏，TabBar 仍贴视口底部、页面本身不滚（只有中间内容区滚）。
  // 复用本组已登录的 worker-1 页面（同号 60 秒限频，不重新登录）。
  test("worker-1 手机 390：列表超一屏时 TabBar 贴视口底、只有中间区域滚动（#153）", async () => {
    const page = workerPage!;
    // 夹具再发 8 张不同标题的 open Job（标题互不相同，避免按标题断言的
    // 用例命中多行）：加上已有那张共 9 张卡片，390 宽下超过一屏。
    for (let i = 1; i <= 8; i++) {
      await publishE2eJob("requester-1", `E2E tall list job ${i}`);
    }

    const original = page.viewportSize();
    await page.setViewportSize({ width: 390, height: 844 });
    try {
      await page.goto("/worker/jobs");
      // 列表上方新增排序切换条（#1829）后页面上有两个 nav[aria-label]，
      // 泛化选择器会撞上 strict mode：点名 TabBar 的可访问名（本组用例
      // 跑在英文界面上，#385 等也断言英文标题）。
      const tabbar = page.locator('nav[aria-label="Worker main navigation"]');
      await expect(tabbar).toBeVisible();

      // TabBar 底边贴视口底部（844），页面级滚动条始终不动。
      const expectPinned = async () => {
        const box = await tabbar.boundingBox();
        expect(box).not.toBeNull();
        expect(box!.y + box!.height).toBeCloseTo(844, 0);
        expect(
          await page.evaluate(() => document.scrollingElement!.scrollTop),
        ).toBe(0);
      };
      await expectPinned();

      // 中间滚动区（TabBar 的前一个兄弟节点）滚到底再断言一次。
      const scrolled = await page.evaluate(() => {
        const scroller = document.querySelector(
          'nav[aria-label="Worker main navigation"]',
        )!.previousElementSibling as HTMLElement;
        scroller.scrollTop = scroller.scrollHeight;
        return scroller.scrollTop;
      });
      expect(scrolled).toBeGreaterThan(0);
      await expectPinned();
    } finally {
      // playwright.config.ts 只配了 Desktop Chrome：用完改回原视口，
      // 免得影响后面的用例。
      if (original) {
        await page.setViewportSize(original);
      }
    }
  });

  // #160：pathname 变化时外壳内容区滚回顶部（框架的 ScrollRestoration 只管
  // window）。复用上一条留下的 9 张卡片和已登录的 worker-1 页面（同号 60 秒
  // 限频，不重新登录）。
  test("worker-1 手机 390：列表滚到底后点进详情，内容区从顶部开始显示（#160）", async () => {
    const page = workerPage!;
    const original = page.viewportSize();
    // 高度降到 460：详情页（夹具描述只有一句话）在 844 高下不满一屏，
    // scrollHeight <= clientHeight 时浏览器会自动把 scrollTop 夹到 0，
    // 去掉归零也照样通过。560 下可滚范围只有 26px，460 下约 126px；
    // 下面先断言详情页能滚（> 100）再 poll 归零。
    await page.setViewportSize({ width: 390, height: 460 });
    try {
      await page.goto("/worker/jobs");
      // 外壳滚动区还是 TabBar 的前一个兄弟节点；root 的内容包裹层也带
      // data-scroll-reset，不能用「第一个带标记的元素」选。
      const scrolled = await page.evaluate(() => {
        // 列表上方还有排序切换条的 nav（#1829）：点名 TabBar 才能拿到
        // 外壳滚动区（TabBar 的前一个兄弟节点）。
        const scroller = document.querySelector(
          'nav[aria-label="Worker main navigation"]',
        )!.previousElementSibling as HTMLElement;
        scroller.scrollTop = scroller.scrollHeight;
        return scroller.scrollTop;
      });
      expect(scrolled).toBeGreaterThan(0);

      // 点最后一张卡片的 <Link>（整卡是链接）；导航栏 / TabBar 的项是
      // 普通 <a>，点了会整页刷新，复现不了本票要修的行为。
      // 打标记证明走的是客户端导航：点击若落在 hydration 之前会整页加载，
      // 新文档 scrollTop 天然是 0，去掉归零也会假通过（#988 验收补测）。
      await page.evaluate(() => {
        (window as { __spa160?: number }).__spa160 = 1;
      });
      await page.locator('a[href^="/worker/jobs/"]').last().click();
      await expect(page).toHaveURL(/\/worker\/jobs\/[^/]+$/);
      expect(
        await page.evaluate(() => (window as { __spa160?: number }).__spa160),
      ).toBe(1);
      // 等详情页渲染出来，再确认这一页内容区真的能滚（否则 scrollTop
      // 会被浏览器夹到 0，归零断言测不到东西）。
      await expect(
        page.getByRole("button", { name: "Grab this job" }),
      ).toBeAttached();
      await expect
        .poll(() =>
          page.evaluate(() => {
            const scroller = document.querySelector("nav[aria-label]")!
              .previousElementSibling as HTMLElement;
            return scroller.scrollHeight - scroller.clientHeight;
          }),
        )
        .toBeGreaterThan(100);

      // pathname 变化后归零：effect 在 commit 之后执行，用 poll 等。
      await expect
        .poll(() =>
          page.evaluate(() => {
            const scroller = document.querySelector("nav[aria-label]")!
              .previousElementSibling as HTMLElement;
            return scroller.scrollTop;
          }),
        )
        .toBe(0);

      await page.screenshot({
        path: "test-results/worker-160-scroll-reset-detail-top.png",
      });
    } finally {
      if (original) {
        await page.setViewportSize(original);
      }
    }
  });

  test("worker-2：列表里没有这张单，直链详情走 closed 视图（#3424）", async () => {
    const page = worker2Page!;
    await login(page, WORKER2_PHONE, "/worker/jobs");

    // 抢单页分页后（#3089）：逐页找到底，所有页都没有这张单；同名单逐页
    // 找它的卡片。
    await expect(
      await gotoOpenJobCard(page, jobId, { navigate: false }),
    ).toHaveCount(0);
    await expect(
      await gotoOpenJobCard(page, otherRequesterJobId),
    ).toContainText("E2E main flow job");

    // 直接打开已被抢走的工单详情：closed 视图（#3424，PERM-029 精简分支
    // 的 taken kind）——标题、状态徽标、一句说明与「返回工单大厅」入口；
    // 没有描述、价格、地址，也没有「已被抢走」按钮。.data 仍只下发
    // kind / lang / title / status。
    const response = await page.goto(`/worker/jobs/${jobId}`);
    expect(response?.status()).toBe(200);
    await expect(
      page.getByRole("heading", { level: 2, name: jobTitle }),
    ).toBeVisible();
    await expect(page.getByText("Grabbed", { exact: true })).toBeVisible();
    await expect(
      page.getByText("This job has been grabbed by someone else"),
    ).toBeVisible();
    const back = page.getByRole("link", { name: "Back to jobs" });
    await expect(back).toBeVisible();
    await expect(back).toHaveAttribute("href", "/worker/jobs");
    // 不再渲染任何按钮（语言切换是 select，不算 button）。
    await expect(page.getByRole("button")).toHaveCount(0);
    await expect(
      page.getByText("Job published by the e2e main-flow fixture."),
    ).toHaveCount(0);
    await expect(page.getByRole("heading", { name: "Description" })).toHaveCount(0);
    await expect(page.getByText("NZ$", { exact: false })).toHaveCount(0);
    await expect(page.getByText("Mount Wellington")).toHaveCount(0);
    await expect(page.getByText("Requester rating")).toHaveCount(0);
    const data = await page.evaluate(async (path) => {
      const res = await fetch(`${path}.data`);
      return { status: res.status, body: await res.text() };
    }, `/worker/jobs/${jobId}`);
    expect(data.status).toBe(200);
    expect(data.body).toContain('"taken"');
    expect(data.body).not.toContain("description");
    expect(data.body).not.toContain("priceCents");
    expect(data.body).not.toContain("Job published by the e2e main-flow fixture.");
  });
});
