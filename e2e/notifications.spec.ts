// 站内通知的场景 e2e（#1786，#1817 改走收款实例）：照父票 #1534 的
// Scenario 把前面几张子票串起来验——#1779：Worker 在 Assignment 详情页
// 提出 Variation 后 Requester 从通知页点通知，直达 Job 详情的 #variation
// 锚点；#1780：批准后 Worker 从通知页点通知，直达 Assignment 详情看到
// 「Variation approved」；#1778 / #1534 的决定：newJobAvailable 直达 Job
// 详情。
//
// 批准走补付（ADR 0018，#2186）：两个 context 都指到收款实例
//（E2E_PAYMENT_BASE_URL，e2e/run.ts 另起、STRIPE_ALLOW_TEST_KEYS=true，
// 收款开关为真），Requester 在 #variation 区块点「Approve」跳到付款页，
// 到账由测试进程调 confirmTopUp 模拟 webhook（做法同 #2188：必须用批准
// action 落库的 paymentIntentId，经 marketplaceWithInbox 调，通知才照
// 生产组装写库；批准不发短信）。
//
// newJobAvailable 的现成入口只有抢单推送窗口（#1108），夹具造不出那条
// 事件，照 main-flow 的先例直接往 notifications 插一条（表结构见
// app/db/schema.ts，params 只要 jobId），afterAll 按 id 删：各 spec 共用
// 同一个库，用例之间不重置。
//
// 账号：发码有 60 秒限频，种子账号已在别的 spec 里登录过，beforeAll 现建
// 一对不复用；Worker 要带资料（Ōtāhuhu、半径 50km、全部类目和设备，
// 写法同 app/db/seed.ts）才看得到发在 Mount Wellington 的单，缺资料时
// /worker/jobs/:jobId 直接 404（#387）。号码避开 e2e 已占用的段。
import { expect, test, type Page } from "@playwright/test";

import { PRESET_CATEGORIES } from "../app/core/category";
import { EQUIPMENT_IDS } from "../app/core/equipment";
import { marketplaceWithInbox, pool, repo } from "./support/db";
import { grabAndCheckIn, publishE2eJob } from "./support/flow";
import { login } from "./support/login";

const PAYMENT_BASE_URL = process.env.E2E_PAYMENT_BASE_URL;
if (PAYMENT_BASE_URL === undefined) {
  throw new Error(
    "e2e 缺少 E2E_PAYMENT_BASE_URL：应由 npm run e2e（e2e/run.ts）注入收款实例地址",
  );
}

const NOTICE_REQUESTER_PHONE = "+64211786001";
const NOTICE_WORKER_PHONE = "+64211786002";

test.describe.serial("站内通知往返与新单直达（#1786）", () => {
  let requesterPage: Page | undefined;
  let workerPage: Page | undefined;
  let requesterId = "";
  let workerId = "";
  /** 直插的 newJobAvailable 通知 id：afterAll 按 id 删（共享库不重置）。 */
  let insertedNoticeId = "";

  test.beforeAll(async ({ browser }) => {
    const requester = await repo.createUser({
      phone: NOTICE_REQUESTER_PHONE,
      role: "requester",
    });
    requesterId = requester.id;
    const worker = await repo.createUser({
      phone: NOTICE_WORKER_PHONE,
      role: "worker",
    });
    workerId = worker.id;
    await repo.saveWorkerProfile({
      userId: worker.id,
      homeSuburb: "Ōtāhuhu",
      homeCity: "Auckland",
      radiusKm: 50,
      categoryIds: PRESET_CATEGORIES.map((category) => category.id),
      equipment: [...EQUIPMENT_IDS],
    });

    // 手建 context 要自己给 baseURL（config 的 use 只作用于默认 context）。
    // 都指到收款实例：批准、付款在它上面（主服务收款关着，「Approve」不
    // 渲染、action 会 503）；同一份库，通知、详情两边读到的都一样。
    requesterPage = await (
      await browser.newContext({ baseURL: PAYMENT_BASE_URL })
    ).newPage();
    workerPage = await (
      await browser.newContext({ baseURL: PAYMENT_BASE_URL })
    ).newPage();
    // Payment Element 要从 js.stripe.com 加载，CI 不连外网：挡掉，付款页
    // 的金额行是服务端渲染的，不依赖它（同 top-up-variation-scenario）。
    await requesterPage.route("https://js.stripe.com/**", (route) =>
      route.abort(),
    );
    await login(requesterPage, NOTICE_REQUESTER_PHONE, "/requester/jobs");
    await login(workerPage, NOTICE_WORKER_PHONE, "/worker/jobs");
  });

  test.afterAll(async () => {
    if (insertedNoticeId !== "") {
      await pool.query("delete from notifications where id = $1", [
        insertedNoticeId,
      ]);
    }
    await requesterPage?.context().close();
    await workerPage?.context().close();
  });

  // Variation 通知往返：Worker 提出（真实 action，服务端照生产组装把
  // variationProposed 写进 Requester 的通知箱）→ Requester 点通知直达
  // #variation → 页面点「Approve」跳补付页，测试进程 confirmTopUp 到账
  //（落库、不发短信）→ Worker 点「已批准」通知直达 Assignment 详情。
  test("Variation 提出 / 批准后双方各收到站内通知，点开各直达本单详情（#1779、#1780）", async () => {
    const requester = requesterPage!;
    const worker = workerPage!;
    const jobTitle = "E2E notification variation job";
    const job = await publishE2eJob(requesterId, jobTitle);
    const assignment = await grabAndCheckIn(workerId, job.id);
    const assignmentPath = `/worker/assignments/${assignment.id}`;

    // 1. Worker 在 Assignment 详情页提出 Variation（累计不超过 Job 价格
    //    NZ$120），待批准卡片出现。
    await worker.goto(assignmentPath);
    await worker.locator('input[name="variationAmount"]').fill("50");
    await worker
      .locator('textarea[name="variationNote"]')
      .fill("Need extra wall anchors.");
    await worker.getByRole("button", { name: "Send for approval" }).click();
    await expect(
      worker.getByRole("heading", { name: "Variation awaiting approval" }),
    ).toBeVisible();

    // 2. Requester 通知页恰好一条，点开直达 Job 详情的 #variation 锚点。
    await requester.goto("/requester/notifications");
    const proposedNotice = requester.getByRole("button", {
      name: `A Variation has been proposed for job "${jobTitle}". Please review it.`,
    });
    await expect(proposedNotice).toHaveCount(1);
    await proposedNotice.click();
    await expect(requester).toHaveURL(`/requester/jobs/${job.id}#variation`);
    await expect(
      requester.getByRole("heading", { name: "Variation from the worker" }),
    ).toBeVisible();

    // 3. 锚点区块里是待批准卡：「Approve」「Reject」各恰好一个；点
    //    「Approve」跳到本单的补付页（收款放行测试 key，按钮才渲染，
    //    #1817）。
    const variationBlock = requester.locator("#variation");
    await expect(variationBlock).toHaveCount(1);
    const rejectButton = variationBlock.getByRole("button", {
      name: "Reject",
    });
    await expect(rejectButton).toHaveCount(1);
    await expect(rejectButton).toBeVisible();
    const approveButton = variationBlock.getByRole("button", {
      name: "Approve",
    });
    await expect(approveButton).toHaveCount(1);
    await approveButton.click();
    await expect(requester).toHaveURL(
      new RegExp(`/requester/jobs/${job.id}/pay\\?topUp=[^&]+$`),
    );
    const topUpId = new URL(requester.url()).searchParams.get("topUp");
    if (topUpId === null || topUpId === "") {
      throw new Error(`付款页 URL 没带 topUp：${requester.url()}`);
    }

    // 4. 到账（模拟 webhook）：用批准 action 建意图时落库的
    //    paymentIntentId（桩自增的 pi_e2e_<n>，不能自己编）调 confirmTopUp
    //    ——走 marketplaceWithInbox，批准通知照生产组装写库，Worker 的
    //    通知页才看得到；短信出口 0 条（批准不发短信）。
    const topUp = await repo.getTopUp(topUpId);
    if (topUp === undefined || topUp.paymentIntentId === undefined) {
      throw new Error(
        `top-up ${topUpId} 没有存下的 PaymentIntent，批准 action 应已建意图`,
      );
    }
    const { commands, sms } = marketplaceWithInbox();
    await commands.confirmTopUp(topUp.id, topUp.paymentIntentId);
    expect(sms.sent).toHaveLength(0);

    // 5. Worker 通知页恰好一条「已批准」，点开直达 Assignment 详情，
    //    「Variation approved」标题恰好一个。
    await worker.goto("/worker/notifications");
    const approvedNotice = worker.getByRole("button", {
      name: `The Variation for job "${jobTitle}" was approved.`,
    });
    await expect(approvedNotice).toHaveCount(1);
    await approvedNotice.click();
    await expect(worker).toHaveURL(assignmentPath);
    const approvedHeading = worker.getByRole("heading", {
      level: 3,
      name: "Variation approved",
    });
    await expect(approvedHeading).toHaveCount(1);
    await expect(approvedHeading).toBeVisible();
  });

  // newJobAvailable 直达（#1534 的决定，#1778 落地）：单还没被抢，Worker
  // 点通知直达 Job 详情，能看到标题和「Grab this job」。
  test("直插的 newJobAvailable 通知点开后直达 Job 详情（#1778）", async () => {
    const worker = workerPage!;
    const grabJobTitle = "E2E notification grab job";
    const grabJob = await publishE2eJob(requesterId, grabJobTitle);

    insertedNoticeId = crypto.randomUUID();
    await pool.query(
      `insert into notifications (id, user_id, kind, params, created_at, read_at)
       values ($1, $2, 'newJobAvailable', $3::jsonb, now(), null)`,
      [insertedNoticeId, workerId, JSON.stringify({ jobId: grabJob.id })],
    );

    await worker.goto("/worker/notifications");
    // #3314（NOTI-006）：newJobAvailable 的文案带城区（publishE2eJob
    // 默认地址的 suburb）。
    const grabNotice = worker.getByRole("button", {
      name: `New job "${grabJobTitle}" in Mount Wellington is available to grab.`,
    });
    await expect(grabNotice).toHaveCount(1);
    await grabNotice.click();
    await expect(worker).toHaveURL(`/worker/jobs/${grabJob.id}`);
    const titleHeading = worker.getByRole("heading", { name: grabJobTitle });
    await expect(titleHeading).toHaveCount(1);
    await expect(titleHeading).toBeVisible();
    const grabButton = worker.getByRole("button", { name: "Grab this job" });
    await expect(grabButton).toHaveCount(1);
    await expect(grabButton).toBeVisible();
  });
});
