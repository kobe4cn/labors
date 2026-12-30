// 发单付款体验整条场景 e2e（#3409，父票 #3339 的 Scenario）：只补 e2e，
// 不改业务代码。四步串在一个 serial describe 里按场景顺序走：
//   1. 发单页填价、不选 Category：费用预览的 Service Fee 与合计行显示
//      「Calculated after choosing a Category」，不出现 NZ$0.00；选
//      house-cleaning 后按生效费率实时出金额（#3405 的口径，单步用例见
//      main-flow 的 #305）。
//   2. 待付款单付款成功回跳（?paid=1）：状态签与提示条都是「Confirming
//      payment」，到账（测试进程直调 confirmJobPayment 模拟 webhook）后
//      免刷新变「Waiting for a worker」（#3406 的口径）。
//   3. pending 补付被后台先推进成 applied 后再在确认框里点「Abandon
//      top-up」：action 回 409，页面显示「这笔补付已经付款成功，无法
//      放弃」，仍停在详情页、价格与账本不再变（#3407 的口径）。
//   4. 无付款额度的 Organization Member 打开本组织 open 单详情页：改价
//      表单保留、常驻「需由有付款权限的成员操作」提示，填高于现价时显示
//      无权限错误并禁提交，取消表单照常存在（#3421 的范围：人已决定只拦
//      加价，降价与取消不受影响）。
//
// 账号（+64213409001 起，本段目前无人使用）：…001 Requester（第 1–3 步）、
// …002 Organization 管理员（只建号不登录）、…003 无额度 Member（第 4 步，
// 在收款实例上登录）。默认英文界面（新建号码 users.lang 为空）。发码
// 60 秒限频，每个号整场只登录一次；建号前按手机号查重再插——用例超时
// Playwright 会重启 worker、beforeAll 对同一个共享库重跑，直接插会撞
// users 手机号唯一约束（写法同 job-photos-scenario）。Organization 只在
// 第 4 步创建一次，NZBN 用 9429034090xx 段，不与 seedE2eOrganization 的
// 9429035681 段、#3421 的 9429034210 段撞。
//
// 第 4 步必须打收款实例（E2E_PAYMENT_BASE_URL，写法同
// price-change-cancel-refund / top-up-walkthrough）：主服务收款开关关着，
// 加价先被「加价未开放」拦（拦截顺序同 action：收款开关先于权限），只断言
// 「提交禁用」会因为别的原因空过——无权限错误文案和禁提交要一起断。
//
// 清理：workers=1、全部 spec 共用一个临时库且不 truncate，仍 open 的单会
// 留在所有 Worker 的可抢列表里（写法同 job-photos-scenario），第 2–4 步
// 各自在 finally 里把本场造出的还 open 的单取消（第 1 步不发单；第 2 步
// 失败在到账前时单还是 pendingPayment，不进可抢列表，留着不影响别的用例）。
import { expect, test, type BrowserContext, type Page } from "@playwright/test";

import { PRESET_CATEGORIES, snapshotOf } from "../app/core/category";
import { assertCents } from "../app/core/money";
import type { Job } from "../app/core/ports";

import { confirmLateTopUp, marketplace, repo } from "./support/db";
import { cancelE2eJob, publishE2eJob } from "./support/flow";
import { login } from "./support/login";

const REQUESTER_PHONE = "+64213409001";
const ORG_ADMIN_PHONE = "+64213409002";
const ORG_MEMBER_PHONE = "+64213409003";

const ORG_NAME = "E2E Payment Experience Org Ltd";
const ORG_NZBN = "9429034090001";

// publishE2eJob 固定价格 12000 分（NZ$120.00）；补付差额 NZ$30、Service
// Fee NZ$1.50（数值同 #2353 / #3407）。savePendingTopUp 要求 newPrice =
// 现价 + amount，否则补付判为失效。
const TOP_UP_NEW_PRICE_CENTS = 15_000;
const TOP_UP_AMOUNT_CENTS = 3_000;
const TOP_UP_FEE_CENTS = 150;

// #3421 的两段英文文案（app/i18n/en/requester.ts）：常驻提示按 <p> 元素
// 定位；无权限错误在输入高于现价时出现在输入框下方。
const HINT_TEXT =
  "Raising the price needs to be done by a member with permission to pay";
const NOT_AUTHORIZED_TEXT =
  "You don't have permission to use the Organization's payment method to raise the price.";

let requesterContext: BrowserContext | undefined;
let requesterPage: Page;
let requesterUserId: string;

test.beforeAll(async ({ browser }) => {
  // 建号查重再插（见头注释）。
  for (const phone of [REQUESTER_PHONE, ORG_ADMIN_PHONE, ORG_MEMBER_PHONE]) {
    if ((await repo.getUserByPhone(phone)) === undefined) {
      await repo.createUser({ phone, role: "requester" });
    }
  }
  requesterUserId = (await repo.getUserByPhone(REQUESTER_PHONE))!.id;
  requesterContext = await browser.newContext({
    baseURL: process.env.E2E_BASE_URL,
  });
  requesterPage = await requesterContext.newPage();
  await login(requesterPage, REQUESTER_PHONE, "/requester/jobs");
});

test.afterAll(async () => {
  await requesterContext?.close();
});

/** 还 open 的单取消掉，不留在 Worker 的可抢列表里（写法同
 * top-up-permission-scenario：已取消 / 未到 open 的再取消会抛，先查状态）。 */
async function cancelIfStillOpen(requesterId: string, jobId: string) {
  const current = await repo.getJob(jobId);
  if (current?.status === "open") {
    await cancelE2eJob(requesterId, jobId);
  }
}

test.describe.serial("发单付款体验场景", () => {
  // 步骤 1（#3339 可见结果 1）：发单页费用预览。提交走不到 Core（生产
  // 构建没有支付网关，发布 POST 直接 503），本步只看预览，不发单。
  test("发单页：未选 Category 时费用预览显示待计算文案，选 Category 后按生效费率出金额（#3339 步骤 1）", async () => {
    const page = requesterPage!;
    await page.goto("/requester/jobs/new");
    // networkidle 等 JS 加载完、水合结束（#3391）：goto 只等 load，水合
    // 前选的值会被受控 select 重置成空（写法同 main-flow 的 #305 用例）。
    await page.waitForLoadState("networkidle");

    const pending = "Calculated after choosing a Category";
    const category = page.getByLabel("Category");
    await page.getByLabel("Job price").fill("120");
    // 未选 Category：Service Fee 行与合计行都显示待计算文案（恰好 2 处），
    // 不出现 NZ$0.00 或只含 Job 价格的合计 NZ$120.00（价格行本身仍是
    // NZ$120.00，只出现一次）。
    await expect(page.getByText(pending)).toHaveCount(2);
    await expect(page.getByText("NZ$0.00")).toHaveCount(0);
    await expect(page.getByText("NZ$120.00")).toHaveCount(1);

    // 选 house-cleaning（不选 plumbing：main-flow 会改它的费率参数）：
    // 生效费率是全局初始值（Service Fee 5% + $0、支付手续费 2.7% + $0.30，
    // 基数是价格 + Service Fee）：12000 分的 Service Fee 600、支付手续费
    // 12600 × 2.7% + 30 = 370、合计 12970（已拍板示例 120.00 / 6.00 /
    // 3.70 = 129.70，算法同 main-flow 的 #305）。
    // 选完断言值（#3461）：水合把值重置成空时当场红，不等合计卡金额。
    await category.selectOption("house-cleaning");
    await expect(category).toHaveValue("house-cleaning");
    await page.getByLabel("Job price").fill("120");
    await expect(page.getByText(pending)).toHaveCount(0);
    // 预览行按行元素断言（#1101）：从行标签向上取一行，断言同行金额。
    await expect(
      page.getByText("Service Fee", { exact: true }).locator(".."),
    ).toContainText("NZ$6.00");
    await expect(
      page.getByText("Payment Fee", { exact: true }).locator(".."),
    ).toContainText("NZ$3.70");
    await expect(
      page.getByText("Total due", { exact: true }).locator(".."),
    ).toContainText("NZ$129.70");
  });

  // 步骤 2（#3339 可见结果 2）：付款回跳确认中 → 到账免刷新。e2e 没有
  // 支付网关：单由 saveJobAwaitingPayment 直接落成 pendingPayment，
  // webhook 用测试进程直调 confirmJobPayment 代替（写法同 main-flow 的
  // #3406 用例）。
  test("详情页：付款回跳显示「Confirming payment」，到账后免刷新变「Waiting for a worker」（#3339 步骤 2）", async () => {
    const page = requesterPage!;
    const preset = PRESET_CATEGORIES.find((c) => c.id === "general-repair");
    if (!preset) {
      throw new Error("PRESET_CATEGORIES 里没有 general-repair");
    }
    const start = new Date(Date.now() + 24 * 60 * 60 * 1000);
    let job: Job | undefined;
    try {
      job = await repo.saveJobAwaitingPayment(
        {
          requesterId: requesterUserId,
          title: "E2E payment experience return job",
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
        {
          price: assertCents(12_000),
          fee: assertCents(600),
          // 支付手续费按全局 2.7% + $0.30、基数价格 + Service Fee：370（缺省 0 时合计只有 126.00）。
          paymentFee: assertCents(370),
        },
      );
      const intentId = `pi_e2e_3409_${job.id}`;
      await repo.setJobPaymentIntent(job.id, intentId);

      const heading = page.getByRole("heading", { level: 1 });
      // 付款回跳先到（付款记录还是 pending）：状态签与提示条都是
      //「Confirming payment」，Pay now 收起。
      await page.goto(`/requester/jobs/${job.id}?paid=1`);
      await expect(heading).toContainText("E2E payment experience return job");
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
      // 合计行与状态签一致：确认中时合计行标签也是确认中，金额 = 三项合计。
      const confirmingTotal = page.getByText("Total due (confirming payment)", {
        exact: true,
      });
      await expect(confirmingTotal).toHaveCount(1);
      await expect(confirmingTotal.locator("..")).toContainText("NZ$129.70");

      // 不刷新：页面里留个标记，状态推进后标记还在就说明没有整页重载。
      await page.evaluate(() => {
        (window as unknown as { __e2e3409Paid?: boolean }).__e2e3409Paid = true;
      });
      // 到账；轮询在浏览器端（app/requester/payment-return.ts，每 2 秒
      // 一次），状态签免刷新翻转，打开页面后要尽快模拟到账。
      await marketplace().confirmJobPayment(job.id, intentId);
      const waitingBadge = heading.getByText("Waiting for a worker", {
        exact: true,
      });
      await expect(waitingBadge).toHaveCount(1);
      await expect(waitingBadge).toBeVisible();
      // 新状态签在且唯一之后再否定：确认中的状态签与提示都消失。
      await expect(confirmingBadge).toHaveCount(0);
      await expect(confirmingNotice).toHaveCount(0);
      // 合计行随状态签回到「Total due」，金额不变。
      const paidTotal = page.getByText("Total due", { exact: true });
      await expect(paidTotal).toHaveCount(1);
      await expect(paidTotal.locator("..")).toContainText("NZ$129.70");
      await expect(confirmingTotal).toHaveCount(0);
      expect(
        await page.evaluate(
          () =>
            (window as unknown as { __e2e3409Paid?: boolean }).__e2e3409Paid,
        ),
      ).toBe(true);
    } finally {
      if (job !== undefined) {
        await cancelIfStillOpen(requesterUserId, job.id);
      }
    }
  });

  // 步骤 3（#3339 可见结果 3）：webhook 先付款、再点「放弃补付」。造
  // pending Price Change 补付并写 PI id（confirmTopUp 只认记录上的
  // intent）；确认框开着时后台用 confirmLateTopUp（与 webhook 同一命令）
  // 把这笔推进成 applied，再点确认框里的按钮：action 回 409、显示
  // 「无法放弃」提示、仍在本详情页、价格与账本不再变（写法同 main-flow
  // 的 #3407 用例，本场景只断英文）。
  test("已付款后再放弃补付：显示「无法放弃」提示、仍在本页、价格账本不变（#3339 步骤 3）", async () => {
    const page = requesterPage!;
    const ledgerCount = async (jobId: string) =>
      (await repo.listLedgerEntries()).filter((e) => e.jobId === jobId).length;
    let job: Job | undefined;
    let jobId: string | undefined;
    try {
      job = await publishE2eJob(
        requesterUserId,
        "E2E payment experience abandon top-up job",
      );
      jobId = job.id;
      const topUp = await repo.savePendingTopUp({
        jobId: job.id,
        kind: "price_change",
        newPrice: TOP_UP_NEW_PRICE_CENTS,
        amount: TOP_UP_AMOUNT_CENTS,
        fee: TOP_UP_FEE_CENTS,
      });
      const intentId = `pi_e2e3409${Date.now()}`;
      await repo.setTopUpPaymentIntent(topUp.id, intentId);

      await page.goto(`/requester/jobs/${job.id}`);
      const abandon = page.getByRole("button", { name: "Abandon top-up" });
      await expect(abandon).toHaveCount(1);
      await abandon.click();
      const dialog = page.getByRole("dialog");
      await expect(dialog).toBeVisible();

      // 确认框开着时 webhook 先到：补付转 applied，价格与账本已变。
      await confirmLateTopUp(topUp.id, intentId);
      expect((await repo.getTopUp(topUp.id))?.status).toBe("applied");
      expect((await repo.getJob(job.id))?.price).toBe(TOP_UP_NEW_PRICE_CENTS);
      const ledgerAfterWebhook = await ledgerCount(job.id);

      // 确认框里的按钮和触发按钮同名，要在 dialog 范围内定位。
      const response = page.waitForResponse(
        (r) =>
          r.request().method() === "POST" &&
          new URL(r.url()).pathname.startsWith(`/requester/jobs/${job!.id}`),
      );
      await dialog.getByRole("button", { name: "Abandon top-up" }).click();
      expect((await response).status()).toBe(409);

      await expect(
        page.getByRole("alert").filter({
          hasText:
            "This top-up has already been paid, so it can no longer be abandoned",
        }),
      ).toBeVisible();
      // 页面仍停在详情页；价格与账本不再变。
      await expect(page).toHaveURL(new RegExp(`/requester/jobs/${job.id}$`));
      expect((await repo.getTopUp(topUp.id))?.status).toBe("applied");
      expect((await repo.getJob(job.id))?.price).toBe(TOP_UP_NEW_PRICE_CENTS);
      expect(await ledgerCount(job.id)).toBe(ledgerAfterWebhook);
    } finally {
      if (jobId !== undefined) {
        await cancelIfStillOpen(requesterUserId, jobId);
      }
    }
  });

  // 步骤 4（#3339 可见结果 4，按 #3421 的范围）：无付款额度的 Organization
  // Member 在收款实例上打开本组织 open 单详情页：改价表单保留、常驻提示
  // 只有一条、加价时显示无权限错误并禁提交、取消表单照常存在。
  test("详情页：无额度 Member 看到加价需由有权限成员操作，加价禁提交，取消表单仍在（#3339 步骤 4）", async ({
    browser,
  }) => {
    const paymentBaseUrl = process.env.E2E_PAYMENT_BASE_URL;
    if (paymentBaseUrl === undefined) {
      throw new Error(
        "e2e 缺少 E2E_PAYMENT_BASE_URL：应由 npm run e2e（e2e/run.ts）注入收款实例地址",
      );
    }
    const admin = (await repo.getUserByPhone(ORG_ADMIN_PHONE))!;
    const member = (await repo.getUserByPhone(ORG_MEMBER_PHONE))!;
    const organization = await repo.createOrganizationWithAdmin(
      {
        name: ORG_NAME,
        nzbn: ORG_NZBN,
        createdAt: new Date(),
      },
      admin.id,
    );
    // 不写 paymentLimitCents = 没有付款额度（额度为 0 也算已授权，造无
    // 额度 Member 时不要写 0）。
    await repo.addOrganizationMember({
      orgId: organization.id,
      userId: member.id,
      role: "member",
    });
    const job = await publishE2eJob(
      organization.id,
      "E2E payment experience member job",
    );
    const memberContext = await browser.newContext({
      baseURL: paymentBaseUrl,
    });
    try {
      const page = await memberContext.newPage();
      await login(page, ORG_MEMBER_PHONE, `/requester/jobs/${job.id}`);
      // 改价表单保留：标题与价格输入框存在且唯一。
      await expect(
        page.getByRole("heading", { name: "Change price or cancel" }),
      ).toHaveCount(1);
      await expect(page.getByLabel("New job price")).toHaveCount(1);
      // 常驻提示按 <p> 元素定位（#1101：按元素断言），出现且只出现一次。
      const hint = page.locator("p").filter({ hasText: HINT_TEXT });
      await expect(hint).toHaveCount(1);
      await expect(hint).toBeVisible();

      // 加价（高于原价 NZ$120）：收款开着，拦下它的只有无权限这条客户端
      // 分支——显示无权限错误、提交禁用。
      const updateButton = page.getByRole("button", { name: "Update price" });
      await page.getByLabel("New job price").fill("150");
      await expect(
        page.getByText(NOT_AUTHORIZED_TEXT, { exact: true }),
      ).toBeVisible();
      await expect(updateButton).toBeDisabled();

      // 取消表单照常可用：按钮存在且唯一。
      await expect(
        page.getByRole("button", { name: "Cancel job" }),
      ).toHaveCount(1);
    } finally {
      await memberContext.close();
      await cancelIfStillOpen(organization.id, job.id);
    }
  });
});
