// 费率（5e/6）走通的场景 e2e（#2968，照父票 #2880 的 Scenario，ADR 0033
// §6）：Requester 发布 120 元的 Job 并付款（首付含支付手续费 3.70），详情
// 页加价到 150、付款页补付 32.65（差额 30.00 + Service Fee 1.50 + 支付
// 手续费 1.15），Grab 前在详情页取消（先显示 Refund processing），账本
// 生成三条退款分录——工单价格 150.00、平台服务费 7.50、支付手续费 4.85
// （370 + 115：退 Service Fee 的路径一并退支付手续费，#2967）；财务
// Operator 从工单详情的「登记网关外退款」进登记页，待登记列表三行齐全、
// 支付手续费那行摘要是「支付手续费」NZ$4.85；看完登记页再推进退款，桩按
// 分录收到退款请求、支付手续费那笔合计 485。
//
// 收款实例：加价和付款必须在收款实例上做（主服务收款关着，加价会被拦下
// 走不到付款页），Requester 的 baseURL 用 E2E_PAYMENT_BASE_URL（写法同
// top-up-walkthrough）；财务 Operator 在主服务上看登记页。浏览器里不确认
// 付款：Stripe.js 要从 js.stripe.com 加载，CI 不连外网，page.route 挡掉
//（付款页的金额行是服务端渲染的，不依赖它）；到账由测试进程调
// confirmTopUp 模拟 webhook（#1491 的 sandcastle:decided 决定 A）。
//
// 金额（初始费率：Service Fee 5%、支付手续费 2.7% + 30c，#2964）：首付
// 12000 + 600 + 370（(12000+600)×2.7% = 340.2 → 340，加 30）；Top-up
// 3000 + 150 + 115（(3000+150)×2.7% = 85.05 → 85，加 30），PaymentIntent
// 三项合计 3265。取消后 refundEntriesForJob 按账本净额生成三条：15000 /
// 750 / 485。派发把每条分录按「最新 Top-up → 首次付款」拆到两张
// PaymentIntent，按分录 id 合计断言，不写死拆到哪张。
//
// 账号：+64210029680（Requester）、+64210029681（财务 Operator），不与
// 别的文件共用（发码 60 秒限频，每个账号整场 e2e 只登录一次）。建号前
// 查重再插：用例超时 Playwright 会重启 worker、对同一个共享库重跑，直接
// 插会撞 users 手机号唯一约束（写法同 top-up-walkthrough）。
//
// 顺序：登记页只列还没派发的退款分录，advanceRefunds 一推进三条分录都
// 派发、从登记页消失——必须先看登记页、再推进退款并断言桩（#2309 用例
// 同款顺序）。桩记录跨用例累积：建意图金额先取基线再按增量断言；退款
// 请求按分录 id 过滤，只断言本单的。
//
// #3020（R5-01，只改展示不改金额）：Grab 前取消弹窗按元素断言三项全退
// 行 + 退款合计行（合计＝三项之和）；另建第二张单走「Worker 带定位签到
// 后取消」——部分退款路径，弹窗与取消后金额卡列「Payment Fee (not
// refunded)」NZ$3.70、没有合计行。#3808（REF-005 / REF-015，同样只改文案
// 不改金额）：Grab 前取消弹窗三行分项的标签都带「(refunded)」后缀（Job
// price / Service Fee 原先不带，与 No-show 取消确认框写法不一致），桌面与
// 两台机型视口各断言一遍。两台验收机型（iPhone 15 393×852 DPR 3、
// Pixel 8 412×915 DPR 2.625，机型表与截图写法同
// refund-registration-mobile 的 DEVICES + takeShot）各截一张取消弹窗、
// 一张退款卡（终态 Refunded 卡，含退款合计行）：登录态存 storageState，
// 设备 context 用同登录态另开，不重复发码。
import { expect, test, type Locator, type Page, type TestInfo } from "@playwright/test";

import type { LedgerEntry } from "../app/core/ledger";
import { advanceRefunds, marketplace, repo } from "./support/db";
import {
  cancelE2eJob,
  checkIn,
  grab,
  publishE2eJob,
  publishE2eJobWithOpenWindow,
} from "./support/flow";
import {
  stubPaymentIntentAmounts,
  stubRefundRequests,
} from "./support/external-api-stub";
import { pngSize } from "./support/job-map";
import { switchLang } from "./support/lang";
import { login } from "./support/login";

const PAYMENT_BASE_URL = process.env.E2E_PAYMENT_BASE_URL;
if (PAYMENT_BASE_URL === undefined) {
  throw new Error(
    "e2e 缺少 E2E_PAYMENT_BASE_URL：应由 npm run e2e（e2e/run.ts）注入收款实例地址",
  );
}

const JOB_TITLE = "E2E payment fee refund scenario job";
const CHECKIN_JOB_TITLE = "E2E payment fee refund check-in cancel job";
const REQUESTER_PHONE = "+64210029680";
const FINANCE_OPERATOR_PHONE = "+64210029681";
// #3020 签到后取消用的现建 Worker（号段不与别的 spec 共用，见文件头）。
const WORKER_PHONE = "+64210029682";

/** #3020 验收的两台手机（写法同 refund-registration-mobile）。 */
type Viewport = { width: number; height: number };
const DEVICES = [
  { key: "iphone15", viewport: { width: 393, height: 852 }, dpr: 3 },
  { key: "pixel8", viewport: { width: 412, height: 915 }, dpr: 2.625 },
] as const;

/** 金额在界面上的文案（Money 组件：NZ$ 加两位小数，zh-CN 同格式）。 */
function nzd(cents: number): string {
  return `NZ$${(cents / 100).toFixed(2)}`;
}

/** 金额行的整行断言：label 与金额（Money）之间有空白，$ . 需转义。 */
function rowRegex(label: string, cents: number): RegExp {
  return new RegExp(`${label}\\s*${nzd(cents).replace(/[$.]/g, "\\$&")}`);
}

/** Grab 前取消确认框的金额行（#3020 / #3808）：Job price (refunded) /
 *  Service Fee (refunded) / Payment Fee (refunded) / Refund total 恰好四行，
 *  按元素取每行的首格比标签，再逐行比金额。行容器是弹窗正文里唯一的
 *  div.mt-2.flex.flex-col（ConfirmDialog 的外壳也是 div.mt-2，要避开）。 */
async function expectPreGrabCancelDialogRows(dialog: Locator): Promise<void> {
  const dialogRows = dialog.locator("div.mt-2.flex.flex-col > div");
  await expect(dialogRows).toHaveCount(4);
  await expect(dialogRows.locator(":scope > span:first-child")).toHaveText([
    "Job price (refunded)",
    "Service Fee (refunded)",
    "Payment Fee (refunded)",
    "Refund total",
  ]);
  await expect(dialogRows).toHaveText([
    rowRegex("Job price \\(refunded\\)", 15_000),
    rowRegex("Service Fee \\(refunded\\)", 750),
    rowRegex("Payment Fee \\(refunded\\)", 485),
    rowRegex("Refund total", 16_235),
  ]);
}

/** 手机视口截图（写法同 refund-registration-mobile 的 takeShot）：按机型
 * 命名存进 test-results 并挂成附件，断言尺寸是机型视口对应的物理像素。 */
async function takeShot(
  testInfo: TestInfo,
  name: string,
  page: Page,
  viewport: Viewport,
  dpr: number,
  focus: Locator,
): Promise<void> {
  const file = testInfo.outputPath(name);
  await focus.scrollIntoViewIfNeeded();
  await expect(focus).toBeInViewport();
  await page.screenshot({ path: file });
  const size = await pngSize(file);
  // 物理像素 = 视口 × DPR（同 refund-registration-mobile）。
  expect(size.width, name).toBe(Math.round(viewport.width * dpr));
  expect(size.height, name).toBe(Math.round(viewport.height * dpr));
  await testInfo.attach(name.replace(/\.png$/, ""), {
    path: file,
    contentType: "image/png",
  });
}

/** 这张 Job 在账本里 memo 对应的那条分录（先断言恰好一条，#2309 同款）。 */
async function ledgerEntryOf(
  jobId: string,
  memo: string,
): Promise<LedgerEntry> {
  const entries = (await repo.listLedgerEntries()).filter(
    (entry) => entry.jobId === jobId && entry.memo === memo,
  );
  expect(entries).toHaveLength(1);
  const [entry] = entries;
  if (entry === undefined) {
    throw new Error(`账本里没有 memo 为 ${memo} 的分录`);
  }
  return entry;
}

/** 桩退款请求里分录 id 等于 ledgerEntryId 的金额合计（至少收到一笔）。 */
async function stubRefundTotalFor(ledgerEntryId: string): Promise<number> {
  const refunds = (await stubRefundRequests()).filter(
    (refund) => refund.ledgerEntryId === ledgerEntryId,
  );
  expect(refunds.length).toBeGreaterThanOrEqual(1);
  return refunds.reduce((total, refund) => total + refund.amount, 0);
}

/** 待登记分录表里来源标签等于 label 的那一行（先断言恰好一行，#2309 同款）。 */
async function entryRow(page: Page, label: string) {
  const row = page.getByRole("row").filter({ hasText: label });
  await expect(row).toHaveCount(1);
  return row;
}

/** 行内 <dt>label</dt> 紧跟的 <dd>（已登记 / 剩余金额，#2309 同款）。 */
function ddAfter(scope: ReturnType<Page["locator"]>, label: string) {
  return scope
    .locator("dt", { hasText: new RegExp(`^${label}$`) })
    .locator("xpath=following-sibling::dd[1]");
}

/** Favorite / Priority Window 压到 0 并返回快照：confirmTopUp 到账会以
 * 生效时刻重开 Priority Window，快照在 finally 原样写回
 *（top-up-walkthrough 同口径）。 */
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

test("场景：加价补付含支付手续费，Grab 前取消，退款含支付手续费，财务在登记页看到「支付手续费」行（#2880、#2968）", async ({
  browser,
}, testInfo) => {
  // 建号查重再插（理由见文件头）。
  if ((await repo.getUserByPhone(REQUESTER_PHONE)) === undefined) {
    await repo.createUser({
      phone: REQUESTER_PHONE,
      role: "requester",
      displayName: "E2E Payment Fee Refund Requester",
    });
  }
  const requester = (await repo.getUserByPhone(REQUESTER_PHONE))!;
  if ((await repo.getUserByPhone(FINANCE_OPERATOR_PHONE)) === undefined) {
    await repo.createUser({
      phone: FINANCE_OPERATOR_PHONE,
      role: "operator",
      operatorPermission: "finance",
    });
  }
  // #3020：签到后取消用的 Worker，同样查重再插。
  if ((await repo.getUserByPhone(WORKER_PHONE)) === undefined) {
    await repo.createUser({ phone: WORKER_PHONE, role: "worker" });
  }

  const openPhaseSnapshot = await compressOpenPhase();
  let jobId: string | undefined;
  let checkInJobId: string | undefined;
  // Requester 的 context 指到收款实例（加价、付款都在它上面）；财务
  // Operator 用主服务（默认 baseURL）看登记页。
  const requesterContext = await browser.newContext({
    baseURL: PAYMENT_BASE_URL,
  });
  const operatorContext = await browser.newContext();
  try {
    const job = await publishE2eJob(requester.id, JOB_TITLE);
    jobId = job.id;

    // 首付已含支付手续费（#2964）：付款记录三项 12000 / 600 / 370，后面
    // 的 485 由这 370 和 Top-up 的 115 合成。
    const payment = await repo.getJobPayment(job.id);
    expect(payment?.price).toBe(12_000);
    expect(payment?.fee).toBe(600);
    expect(payment?.paymentFee).toBe(370);

    // 建意图金额断言的基线：桩的记录跨用例累积，加价后按增量断言（发布
    // 走测试进程的 Fake 网关，不经过桩）。
    const intentsBefore = (await stubPaymentIntentAmounts()).length;

    // ---- Requester：登录直接落详情页，加价到 150，提交后跳付款页 ----
    const requesterPage = await requesterContext.newPage();
    // Payment Element 要从 js.stripe.com 加载，CI 不连外网：挡掉。
    await requesterPage.route("https://js.stripe.com/**", (route) =>
      route.abort(),
    );
    await login(requesterPage, REQUESTER_PHONE, `/requester/jobs/${job.id}`);
    await expect(
      requesterPage.getByRole("heading", { name: "Change price or cancel" }),
    ).toBeVisible();
    // networkidle 等 JS 加载完、hydration 结束（写法同 #3082）：改价框是
    // 受控的 MoneyInput（#3374），水合前 fill 的 150.00 会在 React 接管
    // 时被重置回当前价 120.00，提交成了「价格未变」，页面停在详情页，
    // 下面的 toHaveURL 就超时。
    await requesterPage.waitForLoadState("networkidle");
    await requesterPage.getByLabel("New job price").fill("150.00");
    // fill 后确认受控值没被重置、按钮可用（水合确实完成）再提交：若水合
    // 窗口比 networkidle 还晚，这里立刻红，不会以「价格未变」静默提交、
    // 拖到 toHaveURL 超时。
    await expect(requesterPage.getByLabel("New job price")).toHaveValue(
      "150.00",
    );
    await expect(
      requesterPage.getByRole("button", { name: "Update price" }),
    ).toBeEnabled();
    await requesterPage.getByRole("button", { name: "Update price" }).click();
    // 加价成功跳 ?topUp=<topUpId> 的付款页；topUp id 从 URL 带出来，到账
    // 时要用（写法同 top-up-walkthrough）。
    await expect(requesterPage).toHaveURL(
      new RegExp(`/requester/jobs/${job.id}/pay\\?topUp=[^&]+$`),
    );
    const topUpId = new URL(requesterPage.url()).searchParams.get("topUp");
    if (topUpId === null || topUpId === "") {
      throw new Error(`付款页 URL 没带 topUp：${requesterPage.url()}`);
    }

    // ---- 付款页：差额与差额的 Service Fee 两行（标签按元素断言）----
    await expect(
      requesterPage.getByRole("heading", { name: "Pay the top-up" }),
    ).toBeVisible();
    await expect(
      requesterPage.getByText("Top-up amount", { exact: true }).locator(".."),
    ).toContainText(nzd(3_000));
    await expect(
      requesterPage
        .getByText("Service Fee for the top-up", { exact: true })
        .locator(".."),
    ).toContainText(nzd(150));
    // 付款页复用这笔 PI 时按三项合计核对金额（#2964）：对得上才下发
    // client secret、给「Pay now」。
    await expect(
      requesterPage.getByRole("button", { name: "Pay now" }),
    ).toBeVisible();

    // ---- Top-up 记下三项（#2964）；桩上本单只建了这一条意图，金额是
    // 三项合计 3265（PaymentIntent 金额 NZ$32.65）----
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
    }).toEqual({ amount: 3_000, fee: 150, paymentFee: 115 });
    expect(topUp.amount + topUp.fee + topUp.paymentFee).toBe(3_265);
    expect((await stubPaymentIntentAmounts()).slice(intentsBefore)).toEqual([
      3_265,
    ]);

    // ---- 到账（模拟 webhook）：测试进程调 confirmTopUp，与 webhook 同一
    // 命令。账本在首付三笔（12000 / 600 / 370）之外多三笔：3000 / 150 /
    // 115（金额不同，不会误配）----
    await marketplace().confirmTopUp(topUp.id, topUp.paymentIntentId);
    const paidEntries = (await repo.listLedgerEntries())
      .filter(
        (entry) =>
          entry.jobId === job.id && entry.from === `REQUESTER:${requester.id}`,
      )
      .map((entry) => `${entry.to}|${entry.memo}|${entry.amount}`);
    expect(paidEntries).toEqual(
      expect.arrayContaining([
        `SECURED:${job.id}|Secured Amount|3000`,
        `FEE|Service Fee|150`,
        `PAYMENT_FEE|Payment Fee|115`,
      ]),
    );

    // ---- 回详情页：价格处已是新价（补付生效），Grab 前取消：按钮 →
    // 确认框 → 确认，先显示 Refund processing（调度没推进，分录停在待
    // 派发；写法同 refund-flow 的取消用例）----
    await requesterPage.goto(`/requester/jobs/${job.id}`);
    const jobPrice = requesterPage
      .getByText("Job price", { exact: true })
      .filter({ visible: true })
      .locator("..");
    await expect(jobPrice).toHaveCount(1);
    await expect(jobPrice).toContainText(nzd(15_000));
    const cancelButton = requesterPage.getByRole("button", {
      name: "Cancel job",
    });
    await expect(cancelButton).toHaveCount(1);
    await cancelButton.click();
    const dialog = requesterPage.getByRole("dialog");
    await expect(
      dialog.getByRole("heading", { name: "Cancel this job" }),
    ).toBeVisible();
    // #3020 / #3808：弹窗逐行列全退三项 + 退款合计行，三行分项都带
    // 「(refunded)」后缀（REF-005 / REF-015，与 No-show 取消确认框同一组
    // 标签），合计＝三项之和（150.00 + 7.50 + 4.85 = 162.35）。
    await expectPreGrabCancelDialogRows(dialog);

    // #3020 验收：两台机型各截一张取消弹窗（登录态存 storageState 给设备
    // context 复用；弹窗不在这里确认，截图后关设备 context，回主流程确认
    // 取消）。#3808 验收的 iPhone 15 截图就是这里的 iphone15 那张：截图前
    // 在同一视口再断言一遍三行标签，截图与断言对应同一帧。
    const requesterStorageState = await requesterContext.storageState();
    for (const device of DEVICES) {
      const deviceContext = await browser.newContext({
        viewport: device.viewport,
        deviceScaleFactor: device.dpr,
        storageState: requesterStorageState,
        baseURL: PAYMENT_BASE_URL,
      });
      try {
        const devicePage = await deviceContext.newPage();
        await devicePage.goto(`/requester/jobs/${job.id}`);
        await devicePage.getByRole("button", { name: "Cancel job" }).click();
        const deviceDialog = devicePage.getByRole("dialog");
        await expect(
          deviceDialog.getByRole("heading", { name: "Cancel this job" }),
        ).toBeVisible();
        await expectPreGrabCancelDialogRows(deviceDialog);
        await takeShot(
          testInfo,
          `payment-fee-refund-3020-cancel-dialog-${device.key}.png`,
          devicePage,
          device.viewport,
          device.dpr,
          deviceDialog.getByRole("heading", { name: "Cancel this job" }),
        );
      } finally {
        await deviceContext.close();
      }
    }

    await dialog.getByRole("button", { name: "Cancel job" }).click();
    const processingHeading = requesterPage.getByRole("heading", {
      name: "Refund processing",
      exact: true,
    });
    await expect(processingHeading).toHaveCount(1);
    // 退款卡三行（#2996，ADR 0033）：工单价格、Service Fee、支付手续费
    // 各一行，金额是三条退款分录的净额；三项全退都在途，分项下再加一行
    // 退款合计（#3020），等于三项之和 162.35——行数恰好 4。
    const processingRows = processingHeading
      .locator("..")
      .locator(":scope > div > div");
    await expect(processingRows.locator(":scope > span:first-child")).toHaveText([
      "Job price",
      "Service Fee",
      "Payment Fee",
      "Refund total",
    ]);
    await expect(processingRows).toHaveText([
      new RegExp(`Job price\\s*${nzd(15_000).replace(/[$.]/g, "\\$&")}`),
      new RegExp(`Service Fee\\s*${nzd(750).replace(/[$.]/g, "\\$&")}`),
      new RegExp(`Payment Fee\\s*${nzd(485).replace(/[$.]/g, "\\$&")}`),
      new RegExp(`Refund total\\s*${nzd(16_235).replace(/[$.]/g, "\\$&")}`),
    ]);

    // ---- 账本三条退款分录：价格 15000、Service Fee 750、支付手续费
    // 485（370 + 115，#2967）----
    const securedRefund = await ledgerEntryOf(job.id, "Refund Secured Amount");
    const feeRefund = await ledgerEntryOf(job.id, "Refund Service Fee");
    const paymentFeeRefund = await ledgerEntryOf(job.id, "Refund Payment Fee");
    expect(securedRefund.amount).toBe(15_000);
    expect(feeRefund.amount).toBe(750);
    expect(paymentFeeRefund.amount).toBe(485);
    // 退款合计等于实际收款合计（首付 + Top-up 三项：12970 + 3265）。
    const paidTotal = (await repo.listLedgerEntries())
      .filter(
        (e) => e.jobId === job.id && e.from === `REQUESTER:${requester.id}`,
      )
      .reduce((total, e) => total + e.amount, 0);
    expect(paidTotal).toBe(16_235);
    expect(
      securedRefund.amount + feeRefund.amount + paymentFeeRefund.amount,
    ).toBe(paidTotal);

    // ---- #3020 第二张单：Worker 带定位签到后取消——部分退款路径。弹窗
    // 与取消后金额卡都要列「Payment Fee (not refunded)」NZ$3.70（120 的
    // 2.7% 取 3.40 加固定 0.30），没有退款合计行（Call-out Fee 4000 是
    // general-repair 的品类预设：120 − 40 = 80 退回）----
    const checkInJob = await publishE2eJobWithOpenWindow(
      requester.id,
      CHECKIN_JOB_TITLE,
    );
    checkInJobId = checkInJob.id;
    const checkInWorker = (await repo.getUserByPhone(WORKER_PHONE))!;
    const checkInAssignment = await grab(checkInWorker.id, checkInJob.id);
    // Call-out Fee 只给签到时刻落在 Time Window 内的签到：开放窗口单的
    // start 在 3 秒后，等真实墙钟越过再签到（main-flow 免责退出用例同款）。
    await expect
      .poll(() => Date.now())
      .toBeGreaterThan(checkInJob.timeWindow.start.getTime());
    await checkIn(checkInWorker.id, checkInAssignment.id, {
      lat: -36.8487,
      lng: 174.7636,
      accuracyM: 10,
      capturedAt: new Date(),
    });
    await requesterPage.goto(`/requester/jobs/${checkInJob.id}`);
    await requesterPage.getByRole("button", { name: "Cancel job" }).click();
    const checkInDialog = requesterPage.getByRole("dialog");
    await expect(
      checkInDialog.getByRole("heading", { name: "Cancel this job" }),
    ).toBeVisible();
    await expect(
      checkInDialog.getByText(
        "The worker has checked in within the Time Window with location. Cancelling will pay the Call-out Fee for the visit to the worker and refund the rest; the Service Fee and Payment Fee are not refunded:",
      ),
    ).toBeVisible();
    // 恰好四行：Call-out Fee / Job price refunded / Service Fee (not
    // refunded) / Payment Fee (not refunded)——行数本身断言了没有合计行。
    const checkInDialogRows = checkInDialog.locator(
      "div.mt-2.flex.flex-col > div",
    );
    await expect(checkInDialogRows).toHaveCount(4);
    await expect(
      checkInDialogRows.locator(":scope > span:first-child"),
    ).toHaveText([
      "Call-out Fee (paid to worker)",
      "Job price refunded",
      "Service Fee (not refunded)",
      "Payment Fee (not refunded)",
    ]);
    await expect(checkInDialogRows).toHaveText([
      rowRegex("Call-out Fee \\(paid to worker\\)", 4_000),
      rowRegex("Job price refunded", 8_000),
      rowRegex("Service Fee \\(not refunded\\)", 600),
      rowRegex("Payment Fee \\(not refunded\\)", 370),
    ]);
    await expect(checkInDialog).not.toContainText("Refund total");

    // 确认取消：取消后金额卡与弹窗一致——同一行「Payment Fee (not
    // refunded)」NZ$3.70，没有合计行（部分退款路径不加合计，#3020）。
    await checkInDialog.getByRole("button", { name: "Cancel job" }).click();
    const checkInAmountsCard = requesterPage
      .getByText("Amounts after cancelling", { exact: true })
      .locator("..");
    await expect(checkInAmountsCard).toBeVisible();
    // 行定位与上面 Refund processing 卡同一写法：标题的父级是 Card 根，
    // :scope > div > div 恰好是金额行。
    const checkInCardRows = checkInAmountsCard.locator(":scope > div > div");
    await expect(
      checkInCardRows.locator(":scope > span:first-child"),
    ).toHaveText([
      "Job price refund processing",
      "Call-out Fee (paid to worker)",
      "Service Fee (not refunded)",
      "Payment Fee (not refunded)",
    ]);
    await expect(checkInCardRows).toHaveText([
      rowRegex("Job price refund processing", 8_000),
      rowRegex("Call-out Fee \\(paid to worker\\)", 4_000),
      rowRegex("Service Fee \\(not refunded\\)", 600),
      rowRegex("Payment Fee \\(not refunded\\)", 370),
    ]);
    await expect(checkInAmountsCard).not.toContainText("Refund total");

    // ---- 财务 Operator：主服务登录进详情，切中文，从「登记网关外退款」
    //（只在财务权限显示的入口）进登记页 ----
    const operatorPage = await operatorContext.newPage();
    await login(
      operatorPage,
      FINANCE_OPERATOR_PHONE,
      `/operator/jobs/${job.id}`,
    );
    await switchLang(operatorPage, "zh-CN", `/operator/jobs/${job.id}`);
    await expect(operatorPage.getByRole("heading", { level: 1 })).toHaveText(
      job.title,
    );
    const entryLink = operatorPage.getByRole("link", {
      name: "登记网关外退款",
    });
    await expect(entryLink).toHaveCount(1);
    await entryLink.click();
    await expect(operatorPage).toHaveURL(
      new RegExp(`/operator/jobs/${job.id}/refunds$`),
    );

    // ---- 待登记列表三行齐全（补付生效后才取消，分录走拆分口径，显示
    // 已登记 / 剩余）；「支付手续费」那行剩余 NZ$4.85 ----
    const priceRow = await entryRow(operatorPage, "工单价格");
    const feeRow = await entryRow(operatorPage, "平台服务费");
    const paymentFeeRow = await entryRow(operatorPage, "支付手续费");
    await expect(ddAfter(priceRow, "已登记")).toHaveText(nzd(0));
    await expect(ddAfter(priceRow, "剩余")).toHaveText(nzd(15_000));
    await expect(ddAfter(feeRow, "已登记")).toHaveText(nzd(0));
    await expect(ddAfter(feeRow, "剩余")).toHaveText(nzd(750));
    await expect(ddAfter(paymentFeeRow, "已登记")).toHaveText(nzd(0));
    await expect(ddAfter(paymentFeeRow, "剩余")).toHaveText(nzd(485));
    // #2992：393 宽下拆分金额的「已登记 / 剩余」六行各占一行（不折行）。
    await operatorPage.setViewportSize({ width: 393, height: 852 });
    const splitLines = operatorPage.locator("td dl > div");
    await expect(splitLines).toHaveCount(6);
    for (const line of await splitLines.all()) {
      const lines = await line.evaluate(
        (el) =>
          el.getBoundingClientRect().height /
          parseFloat(getComputedStyle(el).lineHeight),
      );
      expect(lines).toBeLessThan(1.5);
    }
    await operatorPage.setViewportSize({ width: 1280, height: 720 });

    // ---- 看完登记页才推进退款（登记页只列还没派发的分录）：桩按分录
    // 收到退款请求，支付手续费那笔合计 485（NZ$4.85；拆到哪张
    // PaymentIntent 不写死）----
    await advanceRefunds();
    expect(await stubRefundTotalFor(securedRefund.id)).toBe(15_000);
    expect(await stubRefundTotalFor(feeRefund.id)).toBe(750);
    expect(await stubRefundTotalFor(paymentFeeRefund.id)).toBe(485);

    // ---- #3020 验收：推进退款后第一张单的退款卡是终态 Refunded 卡
    // （三行 + 退款合计行），两台机型各截一张（登录态同上复用）----
    for (const device of DEVICES) {
      const deviceContext = await browser.newContext({
        viewport: device.viewport,
        deviceScaleFactor: device.dpr,
        storageState: requesterStorageState,
        baseURL: PAYMENT_BASE_URL,
      });
      try {
        const devicePage = await deviceContext.newPage();
        await devicePage.goto(`/requester/jobs/${job.id}`);
        const refundedHeading = devicePage.getByRole("heading", {
          name: "Refunded",
          exact: true,
        });
        await expect(refundedHeading).toBeVisible();
        // 改过价（120→150）的单：发布时金额卡只列发布时三项，不显示
        // 合计行（#3020 人工决定：三项之和不含 Top-up，既不是实付也不是
        // 退款合计）；全页唯一的「Refund total」在 Refunded 卡，等于实际
        // 退款 16235（#3020 浏览器验收）。
        const publishCard = devicePage
          .getByRole("heading", { name: "Amount at publish", exact: true })
          .locator("..");
        await expect(publishCard).toContainText("Payment Fee");
        await expect(publishCard).not.toContainText("Total paid");
        await expect(publishCard).not.toContainText("Refund total");
        await expect(
          devicePage.getByText("Refund total", { exact: true }),
        ).toHaveCount(1);
        await expect(refundedHeading.locator("..")).toContainText(
          rowRegex("Refund total", 16_235),
        );
        await takeShot(
          testInfo,
          `payment-fee-refund-3020-refund-card-${device.key}.png`,
          devicePage,
          device.viewport,
          device.dpr,
          // 对准整张 Refunded 卡（含退款合计行）：只对准标题时 Pixel 8
          // 视口里看不到合计行。
          refundedHeading.locator(".."),
        );
      } finally {
        await deviceContext.close();
      }
    }
  } finally {
    await operatorContext.close();
    await requesterContext.close();
    await restoreOpenPhase(openPhaseSnapshot);
    // 仍没取消的单取消掉，不留在所有 Worker 的可抢列表里（写法同
    // top-up-walkthrough）：第一张单（Grab 前取消）只可能停在 open，
    // 第二张单（签到后取消）失败时可能停在 open / grabbed，都能取消。
    for (const id of [jobId, checkInJobId]) {
      if (id === undefined) {
        continue;
      }
      try {
        const current = await repo.getJob(id);
        if (current?.status === "open" || current?.status === "grabbed") {
          await cancelE2eJob(requester.id, id);
        }
      } catch (error) {
        console.error(`还原 Job 失败：${String(error)}`);
      }
    }
  }
});
