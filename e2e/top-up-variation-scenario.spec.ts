// Top-up 5e：Variation 补付场景 e2e（#2188，#1989 拆 5/5，照父票 #1989
// 的 Scenario，ADR 0018）。两条线：
//
// 1. Requester 在详情页待批准的 Variation 卡片上点「Approve」，跳到付款页
//    分开看到追加金额与追加的 Service Fee；到账（测试进程调 confirmTopUp，
//    与 webhook 同一命令）后回详情页，Variation 显示已批准，Worker 收到
//    恰一条批准通知。
// 2. 点「Approve」后不付款，把提出时刻挪过 2 小时窗口、跑推进：Variation
//    被推进按拒绝写库，详情页显示已拒绝；之后再模拟到账，钱不能生效、
//    全额退回（Top-up 转 refunded），Worker 只有拒绝通知、没有批准通知。
//
// 收款实例与账号：同 top-up-walkthrough（#1994）——主服务收款开关关着，
// 本 spec 的 baseURL 用 run.ts 另起的收款实例（E2E_PAYMENT_BASE_URL），
// 浏览器里不确认付款：Stripe.js 从 js.stripe.com 加载，CI 不连外网，
// page.route 挡掉；到账由测试进程调 confirmTopUp。批准成功的那次走
// marketplaceWithInbox（批准通知要写库），晚到的退回走 confirmLateTopUp
//（退款要打外部服务桩）。四个账号 +64210002362–…365 不与别的文件共用
//（发码 60 秒限频，每个账号整场 e2e 只登录一次），建号前查重再插——
// 用例超时 Playwright 会重启 worker、对同一个共享库重跑，直接插会撞
// users 手机号唯一约束。
//
// 清理：两条线结束时 Job 都已被 Grab（不在可抢列表里），失败时可能停在
// open，finally 里取消仍 open 的单（写法同 top-up-walkthrough）。超时线
// 挪的是自己那条 Assignment 的提出时刻，不碰共享时钟（system_state）。
import { expect, test } from "@playwright/test";

import { VARIATION_RESPONSE_WINDOW_MS } from "../app/core/variation";

import {
  advanceVariationTimeout,
  backdateLatestVariation,
  confirmLateTopUp,
  marketplaceWithInbox,
  repo,
} from "./support/db";
import {
  cancelE2eJob,
  grabAndCheckIn,
  proposeVariation,
  publishE2eJob,
} from "./support/flow";
import { login } from "./support/login";

const PAYMENT_BASE_URL = process.env.E2E_PAYMENT_BASE_URL;
if (PAYMENT_BASE_URL === undefined) {
  throw new Error(
    "e2e 缺少 E2E_PAYMENT_BASE_URL：应由 npm run e2e（e2e/run.ts）注入收款实例地址",
  );
}

const APPROVED_JOB_TITLE = "E2E top-up variation approved job";
const TIMEOUT_JOB_TITLE = "E2E top-up variation timeout job";

// publishE2eJob 固定价格 12000 分（NZ$120.00）；Variation 追加 4000 分
// （NZ$40.00），追加的 Service Fee 按 general-repair 的 500 bps 算是
// NZ$2.00（不含固定 30c，数值同 main-flow 的 #602 用例）。
const VARIATION_AMOUNT_TEXT = "NZ$40.00";
const VARIATION_FEE_TEXT = "NZ$2.00";
const VARIATION_NOTE = "Replace the broken fence paling.";

const APPROVE_REQUESTER = {
  phone: "+64210002362",
  role: "requester",
  displayName: "E2E Top-up Variation Approve Requester 2362",
} as const;
const APPROVE_WORKER = {
  phone: "+64210002363",
  role: "worker",
  displayName: "E2E Top-up Variation Approve Worker 2363",
} as const;
const TIMEOUT_REQUESTER = {
  phone: "+64210002364",
  role: "requester",
  displayName: "E2E Top-up Variation Timeout Requester 2364",
} as const;
const TIMEOUT_WORKER = {
  phone: "+64210002365",
  role: "worker",
  displayName: "E2E Top-up Variation Timeout Worker 2365",
} as const;

/**
 * 把一张单推到「checkedIn、有待批准 Variation」：Worker 直调真实命令
 * Grab、签到并提出追加（金额 4000，说明存英文原文）。批准的入口在
 * Requester 的详情页，这里只备好状态。
 */
async function setupCheckedInJobWithVariation(
  requesterId: string,
  workerId: string,
  title: string,
): Promise<{ jobId: string; assignmentId: string }> {
  const job = await publishE2eJob(requesterId, title);
  const assignment = await grabAndCheckIn(workerId, job.id);
  await proposeVariation(workerId, assignment.id, {
    amount: 4000,
    note: VARIATION_NOTE,
  });
  return { jobId: job.id, assignmentId: assignment.id };
}

/** finally 里的还原（含失败时）：失败只记日志，不顶掉 try 里原本的失败。 */
async function cancelIfStillOpen(
  requesterId: string,
  jobId: string | undefined,
): Promise<void> {
  if (jobId === undefined) {
    return;
  }
  try {
    const current = await repo.getJob(jobId);
    if (current?.status === "open") {
      await cancelE2eJob(requesterId, jobId);
    }
  } catch (error) {
    console.error(`还原 Job 失败：${String(error)}`);
  }
}

test("场景：Requester 批准 Variation、补付到账，Variation 已批准、Worker 收到恰一条批准通知（#2188）", async ({
  browser,
}) => {
  // 建号查重再插（理由见文件头）。
  if ((await repo.getUserByPhone(APPROVE_REQUESTER.phone)) === undefined) {
    await repo.createUser(APPROVE_REQUESTER);
  }
  const requester = (await repo.getUserByPhone(APPROVE_REQUESTER.phone))!;
  if ((await repo.getUserByPhone(APPROVE_WORKER.phone)) === undefined) {
    await repo.createUser(APPROVE_WORKER);
  }
  const worker = (await repo.getUserByPhone(APPROVE_WORKER.phone))!;

  let jobId: string | undefined;
  // 两个角色各一个 context，都指到收款实例：批准、付款都在它上面（主
  // 服务收款关着，批准会被拦下走不到付款页）。
  const requesterContext = await browser.newContext({
    baseURL: PAYMENT_BASE_URL,
  });
  const workerContext = await browser.newContext({
    baseURL: PAYMENT_BASE_URL,
  });
  try {
    const setup = await setupCheckedInJobWithVariation(
      requester.id,
      worker.id,
      APPROVED_JOB_TITLE,
    );
    jobId = setup.jobId;

    // ---- Requester：登录直达详情页（发给 Worker 的通知里也带这个标题，
    // 按标题过滤定位）----
    const requesterPage = await requesterContext.newPage();
    // Payment Element 要从 js.stripe.com 加载，CI 不连外网：挡掉，付款页
    // 的金额行是服务端渲染的，不依赖它。
    await requesterPage.route("https://js.stripe.com/**", (route) =>
      route.abort(),
    );
    await login(
      requesterPage,
      APPROVE_REQUESTER.phone,
      `/requester/jobs/${jobId}`,
    );

    // ---- 待批准卡片唯一（#variation 锚点同时只加在一处），点「Approve」
    // 跳付款页 ----
    const variationCard = requesterPage.locator("#variation");
    await expect(variationCard).toHaveCount(1);
    await expect(
      requesterPage.getByRole("heading", { name: "Variation from the worker" }),
    ).toBeVisible();
    await expect(variationCard).toContainText(VARIATION_AMOUNT_TEXT);
    await requesterPage.getByRole("button", { name: "Approve" }).click();
    await expect(requesterPage).toHaveURL(
      new RegExp(`/requester/jobs/${jobId}/pay\\?topUp=[^&]+$`),
    );
    const topUpId = new URL(requesterPage.url()).searchParams.get("topUp");
    if (topUpId === null || topUpId === "") {
      throw new Error(`付款页 URL 没带 topUp：${requesterPage.url()}`);
    }

    // ---- 付款页：追加金额与追加的 Service Fee 两行分开（标签按元素断言，
    // 金额在同一行）----
    await expect(
      requesterPage.getByRole("heading", { name: "Pay the top-up" }),
    ).toBeVisible();
    await expect(
      requesterPage
        .getByText("Top-up amount", { exact: true })
        .locator(".."),
    ).toContainText(VARIATION_AMOUNT_TEXT);
    await expect(
      requesterPage
        .getByText("Service Fee for the top-up", { exact: true })
        .locator(".."),
    ).toContainText(VARIATION_FEE_TEXT);

    // ---- 到账（模拟 webhook）：测试进程调 confirmTopUp，与 webhook 同一
    // 命令。走 marketplaceWithInbox——批准通知要写进库，Worker 的通知页
    // 才看得到；成功路径不调网关。PI id 是批准 action 建意图时落库的那笔
    //（桩自增的 pi_e2e_<n>）。
    const topUp = await repo.getTopUp(topUpId);
    if (topUp === undefined || topUp.paymentIntentId === undefined) {
      throw new Error(
        `top-up ${topUpId} 没有存下的 PaymentIntent，批准 action 应已建意图`,
      );
    }
    await marketplaceWithInbox().commands.confirmTopUp(
      topUp.id,
      topUp.paymentIntentId,
    );

    // ---- 回详情页（到账不经浏览器，手动 goto）：#variation 唯一并已
    // 变成已批准区块（锚点此时落在批准区块上），待批准卡片不再显示
    //（否定断言之前上面已断言过它存在且唯一）----
    await requesterPage.goto(`/requester/jobs/${jobId}`);
    const approvedSection = requesterPage.locator("#variation");
    await expect(approvedSection).toHaveCount(1);
    await expect(approvedSection).toContainText(
      "Approved variations (charged separately, not included in the total above)",
    );
    await expect(approvedSection).toContainText(VARIATION_AMOUNT_TEXT);
    await expect(
      requesterPage.getByRole("heading", { name: "Variation from the worker" }),
    ).toHaveCount(0);

    // ---- Worker：通知页里批准通知恰一条，没有拒绝通知（先断言参照物
    // 批准通知存在且唯一，#1101）----
    const workerPage = await workerContext.newPage();
    await login(workerPage, APPROVE_WORKER.phone, "/worker/notifications");
    const approvedNotice = workerPage.getByRole("button", {
      name: `The Variation for job "${APPROVED_JOB_TITLE}" was approved.`,
    });
    await expect(approvedNotice).toHaveCount(1);
    await expect(
      workerPage.getByRole("button", {
        name: `The Variation for job "${APPROVED_JOB_TITLE}" was rejected.`,
      }),
    ).toHaveCount(0);
  } finally {
    await workerContext.close();
    await requesterContext.close();
    await cancelIfStillOpen(requester.id, jobId);
  }
});

test("场景：批准后不付款、窗口超时按拒绝处理，晚到的补付全额退回（#2188）", async ({
  browser,
}) => {
  // 建号查重再插（理由见文件头）。
  if ((await repo.getUserByPhone(TIMEOUT_REQUESTER.phone)) === undefined) {
    await repo.createUser(TIMEOUT_REQUESTER);
  }
  const requester = (await repo.getUserByPhone(TIMEOUT_REQUESTER.phone))!;
  if ((await repo.getUserByPhone(TIMEOUT_WORKER.phone)) === undefined) {
    await repo.createUser(TIMEOUT_WORKER);
  }
  const worker = (await repo.getUserByPhone(TIMEOUT_WORKER.phone))!;

  let jobId: string | undefined;
  const requesterContext = await browser.newContext({
    baseURL: PAYMENT_BASE_URL,
  });
  const workerContext = await browser.newContext({
    baseURL: PAYMENT_BASE_URL,
  });
  try {
    const setup = await setupCheckedInJobWithVariation(
      requester.id,
      worker.id,
      TIMEOUT_JOB_TITLE,
    );
    jobId = setup.jobId;

    // ---- Requester 点「Approve」记下待补付，之后不付款 ----
    const requesterPage = await requesterContext.newPage();
    await requesterPage.route("https://js.stripe.com/**", (route) =>
      route.abort(),
    );
    await login(
      requesterPage,
      TIMEOUT_REQUESTER.phone,
      `/requester/jobs/${jobId}`,
    );
    const variationCard = requesterPage.locator("#variation");
    await expect(variationCard).toHaveCount(1);
    await expect(
      requesterPage.getByRole("heading", { name: "Variation from the worker" }),
    ).toBeVisible();
    await requesterPage.getByRole("button", { name: "Approve" }).click();
    await expect(requesterPage).toHaveURL(
      new RegExp(`/requester/jobs/${jobId}/pay\\?topUp=[^&]+$`),
    );
    const topUpId = new URL(requesterPage.url()).searchParams.get("topUp");
    if (topUpId === null || topUpId === "") {
      throw new Error(`付款页 URL 没带 topUp：${requesterPage.url()}`);
    }
    const topUp = await repo.getTopUp(topUpId);
    if (topUp === undefined || topUp.paymentIntentId === undefined) {
      throw new Error(
        `top-up ${topUpId} 没有存下的 PaymentIntent，批准 action 应已建意图`,
      );
    }

    // ---- 把提出时刻挪过 2 小时窗口（不碰共享时钟）再推进：拒绝、作废
    // 补付都是推进规则做的，所以查库断言，不看页面 ----
    await backdateLatestVariation(
      setup.assignmentId,
      VARIATION_RESPONSE_WINDOW_MS + 60_000,
    );
    await advanceVariationTimeout();
    const afterAdvance = await repo.getAssignment(setup.assignmentId);
    expect(afterAdvance?.variations.at(-1)?.status).toBe("rejected");

    // ---- 详情页：被拒卡片唯一、显示「Rejected」----
    await requesterPage.goto(`/requester/jobs/${jobId}`);
    const rejectedCard = requesterPage.locator("#variation");
    await expect(rejectedCard).toHaveCount(1);
    await expect(
      rejectedCard.getByText("Rejected", { exact: true }),
    ).toBeVisible();

    // ---- 晚到到账（模拟 webhook）：钱不能生效，全额退回；Variation 仍
    // 是拒绝。取消 PI 的桩路由不存在，推进的作废失败后这笔留在 pending，
    // 正由这里兜底退回 ----
    await confirmLateTopUp(topUp.id, topUp.paymentIntentId);
    const lateTopUp = await repo.getTopUp(topUp.id);
    expect(lateTopUp?.status).toBe("refunded");
    const afterLate = await repo.getAssignment(setup.assignmentId);
    expect(afterLate?.variations.at(-1)?.status).toBe("rejected");

    // ---- Worker：恰一条拒绝通知，没有批准通知（先断言参照物拒绝通知
    // 存在且唯一，#1101）----
    const workerPage = await workerContext.newPage();
    await login(workerPage, TIMEOUT_WORKER.phone, "/worker/notifications");
    const rejectedNotice = workerPage.getByRole("button", {
      name: `The Variation for job "${TIMEOUT_JOB_TITLE}" was rejected.`,
    });
    await expect(rejectedNotice).toHaveCount(1);
    await expect(
      workerPage.getByRole("button", {
        name: `The Variation for job "${TIMEOUT_JOB_TITLE}" was approved.`,
      }),
    ).toHaveCount(0);
  } finally {
    await workerContext.close();
    await requesterContext.close();
    await cancelIfStillOpen(requester.id, jobId);
  }
});
