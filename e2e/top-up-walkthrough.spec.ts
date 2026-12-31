// Top-up 走通的场景 e2e（#1994，#1491 拆 10/10，照父票 #1491 的 Scenario，
// ADR 0018）：Requester 从「My jobs」列表点进一张 open 的 Job，详情页把
// 价格改高并提交，跳到付款页看到差额与差额的 Service Fee 两个金额；到账
// （测试进程调 confirmTopUp，与 webhook 同一命令）后回详情页，价格处显示
// 新价格、「待补付」不再出现（到账前先验 #3135：已有待补付时改成不同价格
// 留在详情页提示先付款或放弃，同价重复提交直接进同一笔付款页）；同一用例接着以 Worker 登录，抢单列表里这张
// Job 的卡片唯一且显示新价格，点进详情「You receive」也是新价格。
//
// 收款实例：e2e 的主服务收款开关关着（run.ts），本 spec 的 baseURL 用
// run.ts 另起的收款实例（E2E_PAYMENT_BASE_URL，STRIPE_ALLOW_TEST_KEYS=
// "true"）——加价 action 走到 createTopUpPaymentIntent 建 PI（外部服务桩，
// run.ts 注册 routeStripePaymentIntents），付款页 loader 查 intent 下发
// client secret。浏览器里不确认付款：Stripe.js 要从 js.stripe.com 加载，
// CI 不连外网，page.route 挡掉（金额行是服务端渲染的，不依赖它）；到账由
// 测试进程调 confirmTopUp 模拟 webhook（#1491 的 sandcastle:decided 评论
// 决定 A）。夹具 publishE2eJob 走测试进程的 marketplace（Fake 网关 +
// withInstantPayment），发布即 open，不依赖收款开关。
//
// 账号：+64210002360（Requester）、+64210002361（Worker），不与别的文件
// 共用（发码 60 秒限频，每个账号整场 e2e 只登录一次；…352–…355 已被
// main-flow / top-up-permission-scenario 占用）。建号前查重再插：用例超时
// Playwright 会重启 worker、对同一个共享库重跑，直接插会撞 users 手机号
// 唯一约束（写法同 top-up-permission-scenario 的用例开头）。
//
// 清理：workers=1、全部文件共用一个临时库且不 truncate，仍 open 的单会
// 留在所有 Worker 的可抢列表里（写法同 top-up-permission-scenario），Job
// 放进 finally 取消；两个 context 同样在 finally 关闭。开放阶段压到 0 再
// 发布（confirmTopUp 到账会重开 Priority Window，新号在窗口内看不到这张
// 单，Worker 也就定位不到卡片），快照在 finally 原样写回（写法同
// worker-job-list-live）。
import { expect, test } from "@playwright/test";

import { PRESET_CATEGORIES } from "../app/core/category";
import { EQUIPMENT_IDS } from "../app/core/equipment";

import { marketplace, repo } from "./support/db";
import { cancelE2eJob, publishE2eJob } from "./support/flow";
import { gotoOpenJobCard } from "./support/job-toolbar";
import { login } from "./support/login";

const PAYMENT_BASE_URL = process.env.E2E_PAYMENT_BASE_URL;
if (PAYMENT_BASE_URL === undefined) {
  throw new Error(
    "e2e 缺少 E2E_PAYMENT_BASE_URL：应由 npm run e2e（e2e/run.ts）注入收款实例地址",
  );
}

const JOB_TITLE = "E2E top-up walkthrough job";
// publishE2eJob 固定价格 12000 分（NZ$120.00，Service Fee NZ$6.00）；改到
// NZ$150.00 后差额 NZ$30.00、差额的 Service Fee NZ$1.50（数值同
// #2353 / #2354）。newPrice 必须等于 job.price + amount，否则 confirmTopUp
// 判为补付期间降过价、全额退回，详情页不会变成新价。
const ORIGINAL_PRICE_TEXT = "NZ$120.00";
const NEW_PRICE_TEXT = "NZ$150.00";
const TOP_UP_AMOUNT_TEXT = "NZ$30.00";
const TOP_UP_FEE_TEXT = "NZ$1.50";
// 支付手续费（#2964，ADR 0033 §6）：初始费率 2.7% + 30c，基数是差额 +
// 差额的 Service Fee：(3000 + 150) × 2.7% = 85.05 → 85，加 30 = 115；
// PaymentIntent 与「放弃补付」确认框的金额都是三项合计 3265。
const TOP_UP_PAYMENT_FEE_CENTS = 115;
const TOP_UP_TOTAL_CENTS = 3265;
const TOP_UP_TOTAL_TEXT = "NZ$32.65";
// 到账后再降价到 NZ$100.00（#2964：降价不退支付手续费）。
const LOWERED_PRICE_TEXT = "NZ$100.00";

const REQUESTER = {
  phone: "+64210002360",
  role: "requester",
  displayName: "E2E Top-up Walkthrough Requester 2360",
} as const;
const WORKER = {
  phone: "+64210002361",
  role: "worker",
  displayName: "E2E Top-up Walkthrough Worker 2361",
} as const;

/**
 * Worker 的完整资料：常驻 Ōtāhuhu 到 publishE2eJob 默认地址（Mount
 * Wellington）约 3.5 km、50km 半径内；Category 全选、Equipment 全选
 * ——Jobs 可见性按资料过滤，没资料的新号一张单都看不到（写法同
 * worker-job-list-live / seed）。
 */
async function saveCompleteWorkerProfile(userId: string): Promise<void> {
  await repo.saveWorkerProfile({
    userId,
    homeSuburb: "Ōtāhuhu",
    homeCity: "Auckland",
    radiusKm: 50,
    categoryIds: PRESET_CATEGORIES.map((category) => category.id),
    equipment: [...EQUIPMENT_IDS],
  });
}

/**
 * Favorite / Priority Window 压到 0 并返回开场快照：窗口在发布时起算、
 * confirmTopUp 到账以生效时刻重开 Priority Window，不压的话新号在窗口内
 * waiting、抢单列表里看不到这张单。快照在 finally 原样写回
 *（worker-job-list-live 同口径）。
 */
async function compressOpenPhase(): Promise<
  Awaited<ReturnType<typeof repo.getOpenPhaseConfig>>
> {
  const snapshot = await repo.getOpenPhaseConfig();
  await repo.saveOpenPhaseConfig({
    ...snapshot,
    favoriteMinutes: 0,
    priorityMinutes: 0,
  });
  return snapshot;
}

/** finally 里的还原（含失败时）：失败只记日志，不顶掉 try 里原本的失败。 */
async function restoreOpenPhase(
  snapshot: Awaited<ReturnType<typeof repo.getOpenPhaseConfig>>,
): Promise<void> {
  try {
    await repo.saveOpenPhaseConfig(snapshot);
  } catch (error) {
    console.error(`还原 open_phase_config 失败：${String(error)}`);
  }
}

test("场景：Requester 详情页加价、付款页补付到账，Worker 在抢单列表和详情看到新价格（#1994）", async ({
  browser,
}) => {
  // 建号查重再插（理由见文件头）。
  if ((await repo.getUserByPhone(REQUESTER.phone)) === undefined) {
    await repo.createUser(REQUESTER);
  }
  const requester = (await repo.getUserByPhone(REQUESTER.phone))!;
  if ((await repo.getUserByPhone(WORKER.phone)) === undefined) {
    await repo.createUser(WORKER);
  }
  const worker = (await repo.getUserByPhone(WORKER.phone))!;
  await saveCompleteWorkerProfile(worker.id);

  const openPhaseSnapshot = await compressOpenPhase();
  let jobId: string | undefined;
  // 两个角色各一个 context，都指到收款实例：加价、付款、抢单列表都在它
  // 上面（主服务收款关着，加价会被拦下走不到付款页）。
  const requesterContext = await browser.newContext({
    baseURL: PAYMENT_BASE_URL,
  });
  const workerContext = await browser.newContext({
    baseURL: PAYMENT_BASE_URL,
  });
  try {
    const job = await publishE2eJob(requester.id, JOB_TITLE);
    jobId = job.id;

    // ---- Requester：登录落「My jobs」列表，按标题定位这张单的行并点进
    // 详情（手机卡片里有同名链接，只在 table 里找，写法同
    // top-up-permission-scenario）----
    const requesterPage = await requesterContext.newPage();
    // Payment Element 要从 js.stripe.com 加载，CI 不连外网：挡掉，付款页
    // 的金额行是服务端渲染的，不依赖它。
    await requesterPage.route("https://js.stripe.com/**", (route) =>
      route.abort(),
    );
    await login(requesterPage, REQUESTER.phone, "/");
    const row = requesterPage
      .getByRole("table")
      .getByRole("row")
      .filter({ hasText: JOB_TITLE });
    await expect(row).toHaveCount(1);
    // 先断言发布时的旧价在这一行里（「Job price」列的 Money；行内恰一个）。
    await expect(row.getByText(ORIGINAL_PRICE_TEXT)).toHaveCount(1);
    await row.getByRole("link", { name: JOB_TITLE }).click();
    await expect(requesterPage).toHaveURL(
      new RegExp(`/requester/jobs/${job.id}$`),
    );

    // ---- 详情页改价：新价 150.00，提交后跳到付款页（加价只记待补付，
    // 没有单独的确认框）----
    await expect(
      requesterPage.getByRole("heading", { name: "Change price or cancel" }),
    ).toBeVisible();
    await requesterPage.getByLabel("New job price").fill("150.00");
    await requesterPage
      .getByRole("button", { name: "Update price" })
      .click();
    // 加价成功跳 ?topUp=<topUpId> 的付款页；topUp id 从 URL 带出来，
    // 到账时要用。
    await expect(requesterPage).toHaveURL(
      new RegExp(`/requester/jobs/${job.id}/pay\\?topUp=[^&]+$`),
    );
    const topUpId = new URL(requesterPage.url()).searchParams.get("topUp");
    if (topUpId === null || topUpId === "") {
      throw new Error(`付款页 URL 没带 topUp：${requesterPage.url()}`);
    }

    // ---- 付款页：差额与差额的 Service Fee 两行（标签按元素断言，金额
    // 在同一行；写法同 main-flow 的补付分支用例）----
    await expect(
      requesterPage.getByRole("heading", { name: "Pay the top-up" }),
    ).toBeVisible();
    await expect(
      requesterPage
        .getByText("Top-up amount", { exact: true })
        .locator(".."),
    ).toContainText(TOP_UP_AMOUNT_TEXT);
    await expect(
      requesterPage
        .getByText("Service Fee for the top-up", { exact: true })
        .locator(".."),
    ).toContainText(TOP_UP_FEE_TEXT);

    // 付款页复用这笔 PI 时按三项合计核对金额（#2964）：对得上才下发
    // client secret、给「Pay now」，对不上会标过期、不给按钮。
    await expect(
      requesterPage.getByRole("button", { name: "Pay now" }),
    ).toBeVisible();

    // ---- Top-up 记下三项（#2964）。PI id 是加价 action 建意图时落库的
    // 那笔（桩自增的 pi_e2e_<n>）；上面的「Pay now」说明付款页 loader 查
    // 到的这笔 PI 金额等于 amount + fee + paymentFee ----
    const topUp = await repo.getTopUp(topUpId);
    if (topUp === undefined || topUp.paymentIntentId === undefined) {
      throw new Error(
        `top-up ${topUpId} 没有存下的 PaymentIntent，加价 action 应已建意图`,
      );
    }
    expect({
      amount: topUp.amount,
      fee: topUp.fee,
      paymentFee: topUp.paymentFee,
    }).toEqual({ amount: 3000, fee: 150, paymentFee: TOP_UP_PAYMENT_FEE_CENTS });
    expect(topUp.amount + topUp.fee + topUp.paymentFee).toBe(
      TOP_UP_TOTAL_CENTS,
    );

    // ---- 详情页「放弃补付」确认框写明三项合计（#2964），点取消不放弃 ----
    await requesterPage.goto(`/requester/jobs/${job.id}`);
    await requesterPage
      .getByRole("button", { name: "Abandon top-up" })
      .click();
    // 确认框没有可访问名称（标题没经 aria-labelledby 关联），按标题文字过滤。
    const abandonDialog = requesterPage
      .getByRole("dialog")
      .filter({ hasText: "Abandon this top-up?" });
    await expect(abandonDialog).toBeVisible();
    await expect(abandonDialog).toContainText(TOP_UP_TOTAL_TEXT);
    await abandonDialog.getByRole("button", { name: "Cancel" }).click();
    await expect(abandonDialog).toHaveCount(0);

    // ---- 已有待补付时改成不同价格（#3135，G3 PCH-007）：不付款，详情页
    // 再改到 180.00——留在详情页（409），role=alert 提示带那笔待补付的新
    // 价 NZ$150.00；Job 价格不变、待补付卡片仍是 150 那笔、库里仍只有这
    // 一笔 Top-up，不再静默跳到旧那笔的付款页 ----
    await requesterPage.getByLabel("New job price").fill("180.00");
    await requesterPage
      .getByRole("button", { name: "Update price" })
      .click();
    await expect(requesterPage.getByRole("alert")).toHaveText(
      `You already have a pending top-up to change the price to ${NEW_PRICE_TEXT}. Pay or abandon it before changing the price again`,
    );
    await expect(requesterPage).toHaveURL(
      new RegExp(`/requester/jobs/${job.id}$`),
    );
    await expect(
      requesterPage
        .getByText("Top-up pending", { exact: true })
        .locator(".."),
    ).toContainText(NEW_PRICE_TEXT);
    await expect(
      requesterPage
        .getByText("Job price", { exact: true })
        .filter({ visible: true })
        .locator(".."),
    ).toContainText(ORIGINAL_PRICE_TEXT);
    const topUpsAfterConflict = (await repo.getTopUpsByJobIds([job.id])).get(
      job.id,
    );
    expect(topUpsAfterConflict?.map((item) => item.id)).toEqual([topUpId]);
    expect((await repo.getJob(job.id))?.price).toBe(12000);

    // ---- 点待补付卡片的「Pay the top-up」：进入那一笔的付款页，合计应付
    // 是那笔的三项合计 ----
    await requesterPage.getByRole("link", { name: "Pay the top-up" }).click();
    await expect(requesterPage).toHaveURL(
      new RegExp(
        `/requester/jobs/${job.id}/pay\\?topUp=${encodeURIComponent(topUpId)}$`,
      ),
    );
    await expect(
      requesterPage.getByText("Total due", { exact: true }).locator(".."),
    ).toContainText(TOP_UP_TOTAL_TEXT);

    // ---- 回详情页再改价 150.00（与待补付目标价相同 = 重复提交）：直接
    // 进入同一笔的付款页，不建第二笔 ----
    await requesterPage.goto(`/requester/jobs/${job.id}`);
    await requesterPage.getByLabel("New job price").fill("150.00");
    await requesterPage
      .getByRole("button", { name: "Update price" })
      .click();
    await expect(requesterPage).toHaveURL(
      new RegExp(
        `/requester/jobs/${job.id}/pay\\?topUp=${encodeURIComponent(topUpId)}$`,
      ),
    );
    await expect(
      requesterPage.getByRole("heading", { name: "Pay the top-up" }),
    ).toBeVisible();
    expect(
      (await repo.getTopUpsByJobIds([job.id]))
        .get(job.id)
        ?.map((item) => item.id),
    ).toEqual([topUpId]);

    // ---- 到账（模拟 webhook）：测试进程调 confirmTopUp，与 webhook 同一
    // 命令。账本在 Service Fee 之后多一笔 PAYMENT_FEE 115（#2964；发布
    // 那三笔是 12000 / 600 / 370，金额不同，不会误配）----
    await marketplace().confirmTopUp(topUp.id, topUp.paymentIntentId);
    const topUpEntries = (await repo.listLedgerEntries())
      .filter(
        (entry) =>
          entry.jobId === job.id &&
          entry.from === `REQUESTER:${requester.id}`,
      )
      .map((entry) => `${entry.to}|${entry.memo}|${entry.amount}`);
    expect(topUpEntries).toEqual(
      expect.arrayContaining([
        `SECURED:${job.id}|Secured Amount|3000`,
        `FEE|Service Fee|150`,
        `PAYMENT_FEE|Payment Fee|${TOP_UP_PAYMENT_FEE_CENTS}`,
      ]),
    );

    // ---- 回详情页：价格处显示新价格，「待补付」徽章与付款链接都不在
    //（否定断言前先断言价格元素存在且唯一；取消确认框里也有一行 Job
    // price，只数可见的那一个，写法同 main-flow 的 #2124 用例）----
    const jobPrice = requesterPage
      .getByText("Job price", { exact: true })
      .filter({ visible: true })
      .locator("..");
    await requesterPage.goto(`/requester/jobs/${job.id}`);
    await expect(jobPrice).toHaveCount(1);
    await expect(jobPrice).toContainText(NEW_PRICE_TEXT);
    await expect(
      requesterPage.getByText("Top-up pending", { exact: true }),
    ).toHaveCount(0);
    await expect(
      requesterPage.getByRole("link", { name: "Pay the top-up" }),
    ).toHaveCount(0);

    // ---- Worker：抢单列表里这张单的卡片唯一（按 href 定位，标题过滤会
    // 撞上库里别的单），卡片内价格元素恰一个且是新价。抢单页分页后
    // （#3089）共用库里的单可能超过一页，逐页找到本单所在页 ----
    const workerPage = await workerContext.newPage();
    await login(workerPage, WORKER.phone, "/");
    const card = await gotoOpenJobCard(workerPage, job.id);
    await expect(card).toHaveCount(1);
    const cardPrice = card.getByTestId("job-price");
    await expect(cardPrice).toHaveCount(1);
    await expect(cardPrice).toHaveText(NEW_PRICE_TEXT);

    // ---- 点进详情：「You receive」下的金额是新价格（没有 testid，按
    // 标签就近定位）----
    await card.click();
    await expect(workerPage).toHaveURL(
      new RegExp(`/worker/jobs/${job.id}$`),
    );
    const youReceive = workerPage
      .getByText("You receive", { exact: true })
      .locator("..");
    await expect(youReceive).toContainText(NEW_PRICE_TEXT);

    // ---- 降价到 100.00（#2964，ADR 0033 §6）：只退 Secured Amount 与
    // Service Fee 的差额（5000 / 250），支付手续费不退——账本里没有任何
    // 从 PAYMENT_FEE 转出的分录。降价直接生效、没有确认框，回本页后价格
    // 处显示 NZ$100.00 ----
    await requesterPage.goto(`/requester/jobs/${job.id}`);
    await requesterPage.getByLabel("New job price").fill("100.00");
    await requesterPage
      .getByRole("button", { name: "Update price" })
      .click();
    // #3702 起降价后详情页多一张「降价退款」卡（也有一行 Job price）：
    // 价格明细行的标签在 DOM 里先于它，用 .first() 仍取价格明细那行。
    await expect(
      requesterPage
        .getByText("Job price", { exact: true })
        .first()
        .locator(".."),
    ).toContainText(LOWERED_PRICE_TEXT);
    const jobEntries = (await repo.listLedgerEntries()).filter(
      (entry) => entry.jobId === job.id,
    );
    expect(
      jobEntries
        .filter((entry) => entry.to === `REQUESTER:${requester.id}`)
        .map((entry) => `${entry.from}|${entry.memo}|${entry.amount}`),
    ).toEqual(
      expect.arrayContaining([
        `SECURED:${job.id}|Refund Secured Amount|5000`,
        `FEE|Refund Service Fee|250`,
      ]),
    );
    expect(jobEntries.filter((entry) => entry.from === "PAYMENT_FEE")).toEqual(
      [],
    );
  } finally {
    await workerContext.close();
    await requesterContext.close();
    await restoreOpenPhase(openPhaseSnapshot);
    // 仍 open 的单取消，不留在所有 Worker 的可抢列表里（写法同
    // worker-job-list-live 的 cancelIfStillOpen）。
    if (jobId !== undefined) {
      try {
        const current = await repo.getJob(jobId);
        if (current?.status === "open") {
          await cancelE2eJob(requester.id, jobId);
        }
      } catch (error) {
        console.error(`还原 Job 失败：${String(error)}`);
      }
    }
  }
});
