// 补付失效的付款页（#3725，PAY-043，ADR 0018）：Requester 停在补付付款页
// 期间这笔补付的 PaymentIntent 被 cancelAndVoidTopUp 取消，再点付款时
// Stripe 会回 payment_intent_unexpected_state（intent 状态 canceled）——
// 页面要显示可读的失效说明（复用 stale 文案，price_change 档）和回 Job
// 详情页的链接（在那里重新发起），不甩 Stripe 的原文。照 Scenario 从详情
// 页加价走到付款页，点付款、断言说明与链接、点链接回详情页；按验收在
// iPhone 15（393×852@DPR3）截一张挂附件（写法同 top-up-permission-scenario
// 的机型档）。
//
// 收款实例：主服务收款关着（run.ts），baseURL 用收款实例
//（E2E_PAYMENT_BASE_URL）——加价 action 走到 createTopUpPaymentIntent 建
// PI（外部服务桩 routeStripePaymentIntents），付款页 loader 下发 client
// secret。Stripe.js 用桩：CI 不连外网，page.route 把 js.stripe.com 换成
// 一段最小脚本（elements 能 create/mount/on/off/update/destroy，
// confirmPayment resolve 成 canceled 的失效错误）——本票只验证前端对失效
// 错误的呈现，失效错误是模拟的，不真取消 PI（Browser check 里写明）。
// 桩只在本 spec 的 page.route 里用，不进正式代码（#3725）。
//
// 账号：+64210002366（Requester），不与别的文件共用（发码 60 秒限频，每
// 个账号整场 e2e 只登录一次）。建号前查重再插：用例超时 Playwright 会重
// 启 worker、对同一个共享库重跑，直接插会撞 users 手机号唯一约束（写法
// 同 top-up-walkthrough）。
//
// 清理：workers=1、全部文件共用一个临时库且不 truncate，仍 open 的单会
// 留在所有 Worker 的可抢列表里（写法同 top-up-permission-scenario），Job
// 放进 finally 取消；context 同样在 finally 关闭。移动端列表没有 table，
// 登录后直接进详情页（本票场景从详情页加价开始，入口不是列表）。
import { expect, test } from "@playwright/test";

import { repo } from "./support/db";
import { cancelE2eJob, publishE2eJob } from "./support/flow";
import { pngSize } from "./support/job-map";
import { login } from "./support/login";

const PAYMENT_BASE_URL = process.env.E2E_PAYMENT_BASE_URL;
if (PAYMENT_BASE_URL === undefined) {
  throw new Error(
    "e2e 缺少 E2E_PAYMENT_BASE_URL：应由 npm run e2e（e2e/run.ts）注入收款实例地址",
  );
}

const JOB_TITLE = "E2E top-up expired job";

// #3725 验收的手机档（同 top-up-permission-scenario 的 iphone15）。
const IPHONE_15 = {
  viewport: { width: 393, height: 852 },
  dpr: 3,
} as const;

// 失效文案：en 字典的 price_change 档 stale 键（付款页按 topUpKind 复用），
// 链接文字是本票新加的 key。
const EXPIRED_TITLE = "This top-up can no longer be paid";
const EXPIRED_BODY = "Cancel this top-up, then change the price again.";
const BACK_TO_JOB = "Back to the Job";
// 桩回的 Stripe 原文：失效分支不该出现它（先有说明的正向断言，这个否定
// 断言才不空过，#1101）。
const STRIPE_ORIGINAL_MESSAGE =
  "This PaymentIntent could not be confirmed because it has been canceled.";

const REQUESTER = {
  phone: "+64210002366",
  role: "requester",
  displayName: "E2E Top-up Expired Requester 2366",
} as const;

/**
 * Stripe.js 桩（只在本 spec 的 page.route 里应答，不进正式代码）：
 * window.Stripe 返回的客户端要过 react-stripe-js 的 isStripe 校验
 *（elements / createToken / createPaymentMethod / confirmCardPayment 都是
 * 函数，缺一个 loadStripe 的包装 promise 就 reject、Elements 一直空）；
 * elements() 的实例能 create/mount/on/off/update/destroy（PaymentElement
 * 挂载需要的最小接口，off 也在清理路径上被调，不能少）；confirmPayment
 * 对已取消的 PaymentIntent 回真实 SDK 的失效形状：code
 * payment_intent_unexpected_state 带 canceled 的 intent。
 */
const STRIPE_JS_STUB = `
window.Stripe = function () {
  function makeElement() {
    return {
      mount: function () {},
      on: function () {},
      off: function () {},
      update: function () {},
      destroy: function () {},
    };
  }
  var elements = {
    create: function () {
      return makeElement();
    },
    on: function () {},
    off: function () {},
    update: function () {},
    destroy: function () {},
  };
  return {
    elements: function () {
      return elements;
    },
    createToken: function () {},
    createPaymentMethod: function () {},
    confirmCardPayment: function () {},
    confirmPayment: function () {
      return Promise.resolve({
        error: {
          type: "invalid_request_error",
          code: "payment_intent_unexpected_state",
          message: ${JSON.stringify(STRIPE_ORIGINAL_MESSAGE)},
          payment_intent: { id: "pi_e2e_stub", status: "canceled" },
        },
      });
    },
  };
};
`;

test("场景：Requester 停在补付付款页期间补付失效，再点付款显示可读说明并回 Job 详情（#3725）", async ({
  browser,
}, testInfo) => {
  // 建号查重再插（理由见文件头）。
  if ((await repo.getUserByPhone(REQUESTER.phone)) === undefined) {
    await repo.createUser(REQUESTER);
  }
  const requester = (await repo.getUserByPhone(REQUESTER.phone))!;

  let jobId: string | undefined;
  const context = await browser.newContext({
    baseURL: PAYMENT_BASE_URL,
    viewport: IPHONE_15.viewport,
    deviceScaleFactor: IPHONE_15.dpr,
  });
  try {
    const job = await publishE2eJob(requester.id, JOB_TITLE);
    jobId = job.id;

    const page = await context.newPage();
    // Stripe.js 用桩（CI 不连外网）：confirmPayment 回 canceled 的失效
    // 错误——模拟「停在本页期间这笔补付的 PI 被 cancelAndVoidTopUp 取消」。
    await page.route("https://js.stripe.com/**", (route) =>
      route.fulfill({
        status: 200,
        contentType: "application/javascript; charset=utf-8",
        body: STRIPE_JS_STUB,
      }),
    );

    await login(page, REQUESTER.phone, "/");
    await page.goto(`/requester/jobs/${job.id}`);

    // ---- 详情页加价（publishE2eJob 固定 12000 → 15000）：提交后跳到
    // 补付付款页（写法同 top-up-walkthrough）----
    await expect(
      page.getByRole("heading", { name: "Change price or cancel" }),
    ).toBeVisible();
    await page.getByLabel("New job price").fill("150.00");
    await page.getByRole("button", { name: "Update price" }).click();
    await expect(page).toHaveURL(
      new RegExp(`/requester/jobs/${job.id}/pay\\?topUp=[^&]+$`),
    );
    await expect(
      page.getByRole("heading", { name: "Pay the top-up" }),
    ).toBeVisible();
    // 「Pay now」可见说明 loader 下发了 client secret、Payment Element
    //（桩）挂好——正是本票场景：Requester 停在本页的此刻。
    await expect(page.getByRole("button", { name: "Pay now" })).toBeVisible();

    // 点付款：桩回失效错误，页面显示可读说明 + 回详情链接，不显示
    // Stripe 原文。页头另有「测试支付」提示条（收款实例开
    // STRIPE_ALLOW_TEST_KEYS，同款 Alert、role=alert），失效说明按它含的
    // 文字定位、断言恰一个（否定断言才不空过，#1101；按元素断言，不在
    // 整段 HTML 里搜字）。
    await page.getByRole("button", { name: "Pay now" }).click();
    const alert = page
      .getByRole("alert")
      .filter({ hasText: EXPIRED_TITLE });
    await expect(alert).toHaveCount(1);
    await expect(alert).toContainText(EXPIRED_BODY);
    const backLink = page.getByRole("link", { name: BACK_TO_JOB });
    await expect(backLink).toHaveCount(1);
    await expect(backLink).toHaveAttribute(
      "href",
      `/requester/jobs/${job.id}`,
    );
    await expect(page.getByText(STRIPE_ORIGINAL_MESSAGE)).toHaveCount(0);

    // ---- 截图（验收：iPhone 15，393×852@DPR3）一张：说明和链接都要在
    // 视口里（写法同 top-up-permission-scenario 的物理像素断言）----
    await expect(alert).toBeInViewport();
    await expect(backLink).toBeInViewport();
    const file = testInfo.outputPath("top-up-expired-3725-iphone15.png");
    await page.screenshot({ path: file });
    const size = await pngSize(file);
    expect(size.width).toBe(
      Math.round(IPHONE_15.viewport.width * IPHONE_15.dpr),
    );
    expect(size.height).toBe(
      Math.round(IPHONE_15.viewport.height * IPHONE_15.dpr),
    );

    // ---- 点链接回 Job 详情页，在那里可以重新发起补付 ----
    await backLink.click();
    await expect(page).toHaveURL(new RegExp(`/requester/jobs/${job.id}$`));
  } finally {
    await context.close();
    if (jobId !== undefined) {
      try {
        // 仍 open 的单取消，不留在所有 Worker 的可抢列表里（已取消的再
        // 取消会抛，先查状态；本票的单不会被抢，只会是 open）。
        const current = await repo.getJob(jobId);
        if (current?.status === "open") {
          await cancelE2eJob(requester.id, jobId);
        }
      } catch (error) {
        console.error(`取消 Job 失败（清理）：${String(error)}`);
      }
    }
  }
});
