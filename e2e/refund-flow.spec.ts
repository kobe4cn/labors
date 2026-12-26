// 退款链走通的浏览器验收（#1501）：已付款的 Job 退款 → 测试进程推进一次 →
// Stripe（run.ts 起的进程内外部服务桩）收到退款请求 → Requester 详情页
// 显示已退款，账本这张单抵平。三条路径各一个用例：
// - 取消后退款（#1573，拆 1/3）：Requester 在详情页 Grab 前取消。
// - 过期后退款（#1574，拆 2/3）：一直没人抢，开工时间到点自动过期。
// - Grab 后取消（#1876，#1852 拆 5）：Grab 后在详情页取消，取消金额卡
//   按网关结果显示处理中 → 已退（Service Fee 不退，桩上只有一笔）。
//
// 付款这一步用夹具 publishE2eJob 代替：e2e 用生产构建、收款开关关着
//（Payment Element 要从 js.stripe.com 加载，沙箱不连外网），真实付款页的
// 走查在人工验收票（#1501）。服务进程不向 Stripe 发任何请求——退款只在
// 测试进程的 advanceRefunds() 里发出。
import { expect, test, type Page } from "@playwright/test";

import { netForJob } from "../app/core/job-refund";
import type { LedgerEntry } from "../app/core/ledger";
import type { Job } from "../app/core/ports";
import { advanceRefunds, moveJobStartToPast, pool, repo } from "./support/db";
import { grab, publishE2eJob } from "./support/flow";
import {
  stubRefundRequests,
  type StubRefundRequest,
} from "./support/external-api-stub";
import { login } from "./support/login";
import { switchLang } from "./support/lang";
import { fullPageScreenshot } from "./support/screenshot";

const REQUESTER_PHONE = "+64210000001";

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

/**
 * 桩上发给某个 PaymentIntent 的退款请求。推进规则扫的是整个 e2e 库，
 * 前面用例取消、过期过的单的退款也在记录里——断言前先按本单过滤。
 */
async function refundRequestsFor(paymentIntent: string) {
  return (await stubRefundRequests()).filter(
    (refund) => refund.paymentIntent === paymentIntent,
  );
}

/** gateway_refunds 里某张 Job 的行。 */
async function gatewayRefundsFor(jobId: string) {
  return (await repo.listGatewayRefunds()).filter(
    (record) => record.jobId === jobId,
  );
}

/**
 * gateway_refunds 的行按分录 id 归位：值是 [金额, PaymentIntent id]。
 * 断言用 Map 比对，不依赖库返回的顺序。
 */
function refundRecordsByEntry(
  records: Awaited<ReturnType<typeof gatewayRefundsFor>>,
) {
  return new Map(
    records.map((record) => [
      record.ledgerEntryId,
      [record.amount, record.paymentIntentId] as const,
    ]),
  );
}

/** 上次推进时间（system_state.lastAdvancedAt）的毫秒数；从没推进过是 null。 */
async function lastAdvancedAt(): Promise<number | null> {
  const state = await repo.getSystemState();
  return state === undefined ? null : state.lastAdvancedAt.getTime();
}

/**
 * 这张 Job 在账本里 memo 对应的那条退款分录（先断言恰好一条）。
 */
function refundEntryOf(
  ledger: readonly LedgerEntry[],
  jobId: string,
  memo: string,
): LedgerEntry {
  const entries = ledger.filter(
    (entry) => entry.jobId === jobId && entry.memo === memo,
  );
  expect(entries).toHaveLength(1);
  const [entry] = entries;
  if (entry === undefined) {
    throw new Error(`账本里没有 memo 为 ${memo} 的分录`);
  }
  return entry;
}

/** 夹具发布即付款：这张单付过的 Job 价格、Service Fee、支付手续费，以及退款原路退回的 PaymentIntent。 */
async function paidIntentOf(jobId: string) {
  const payment = await repo.getJobPayment(jobId);
  if (payment === undefined || payment.paymentIntentId === undefined) {
    throw new Error(
      "publishE2eJob 之后 job_payments 里没有这张单的 PaymentIntent",
    );
  }
  return {
    paymentIntent: payment.paymentIntentId,
    price: payment.price,
    fee: payment.fee,
    paymentFee: payment.paymentFee,
  };
}

/**
 * 以 Requester 登录后从导航进详情（不用 page.goto）：登录落在角色首页，
 * 点「My jobs」到列表页，再点列表里这张单的标题链接。
 */
async function openJobDetailFromMyJobs(page: Page, job: Job) {
  await login(page, REQUESTER_PHONE, "/");
  const nav = page.getByRole("navigation", {
    name: "Requester main navigation",
  });
  const myJobs = nav.getByRole("link", { name: "My jobs" });
  await myJobs.click();
  await expect(page).toHaveURL(/\/requester\/jobs$/);
  await expect(myJobs).toHaveAttribute("aria-current", "page");

  const detailPath = `/requester/jobs/${job.id}`;
  // 该行 = 标题链接指向这张 Job 的表格行（先断言恰好一行）。e2e 只跑
  // Desktop Chrome，手机卡片的 md:hidden 链接不可见、getByRole 不命中。
  const row = page
    .getByRole("row")
    .filter({ has: page.locator(`a[href="${detailPath}"]`) });
  await expect(row).toHaveCount(1);
  const titleLink = row.getByRole("link", { name: job.title });
  await expect(titleLink).toHaveCount(1);
  await titleLink.click();
  await expect(page).toHaveURL(new RegExp(`${detailPath}$`));
  await expect(page.getByRole("heading", { name: job.title })).toBeVisible();
}

/**
 * 推进一步，并确认规则确实执行了（不是「时钟不动」分支直接返回）：
 * 上次推进时间变了。返回推进后的上次推进时间，「再推进一次」拿它比对。
 */
async function advanceOnce(): Promise<number> {
  const advancedBefore = await lastAdvancedAt();
  await advanceRefunds();
  const advancedAfter = await lastAdvancedAt();
  expect(advancedAfter).not.toBeNull();
  expect(advancedAfter).not.toBe(advancedBefore);
  if (advancedAfter === null) {
    throw new Error(
      `推进之后 system_state 里没有 lastAdvancedAt：before=${advancedBefore} after=${advancedAfter}`,
    );
  }
  return advancedAfter;
}

/** 桩上这张单的三笔退款请求，和账本里各自对应的那条退款分录。 */
interface RefundsOnStub {
  readonly refunds: StubRefundRequest[];
  readonly securedRefund: LedgerEntry;
  readonly feeRefund: LedgerEntry;
  readonly paymentFeeRefund: LedgerEntry;
}

/**
 * 桩上这张单的 PaymentIntent 恰好收到 3 个退款请求（Job 价格、Service
 * Fee、支付手续费各一笔，#2967），一一对应账本里的三条退款分录：金额是
 * 发布时付款的金额，metadata 里带的是对应分录的 id。
 */
async function expectRefundsOnStub(
  job: Job,
  paid: Awaited<ReturnType<typeof paidIntentOf>>,
): Promise<RefundsOnStub> {
  const refunds = await refundRequestsFor(paid.paymentIntent);
  expect(refunds).toHaveLength(3);
  const ledger = await repo.listLedgerEntries();
  const securedRefund = refundEntryOf(ledger, job.id, "Refund Secured Amount");
  const feeRefund = refundEntryOf(ledger, job.id, "Refund Service Fee");
  const paymentFeeRefund = refundEntryOf(ledger, job.id, "Refund Payment Fee");
  // 三条分录的金额就是发布时付的 Job 价格、Service Fee 与支付手续费。
  expect(securedRefund.amount).toBe(paid.price);
  expect(feeRefund.amount).toBe(paid.fee);
  expect(paymentFeeRefund.amount).toBe(paid.paymentFee);
  const refundByEntry = new Map(
    refunds.map((refund) => [refund.ledgerEntryId, refund]),
  );
  expect(refundByEntry.get(securedRefund.id)?.amount).toBe(securedRefund.amount);
  expect(refundByEntry.get(feeRefund.id)?.amount).toBe(feeRefund.amount);
  expect(refundByEntry.get(paymentFeeRefund.id)?.amount).toBe(
    paymentFeeRefund.amount,
  );
  return { refunds, securedRefund, feeRefund, paymentFeeRefund };
}

/**
 * 详情页「Refunded」卡片的两行金额：Job 价格、Service Fee 各一行，与
 * 退款分录一致（ADR 0004）。金额只在卡片内找——过期单仍渲染 Price
 * Breakdown，整页里同样的金额会出现两次。
 */
async function expectRefundCardRows(
  page: Page,
  securedRefund: LedgerEntry,
  feeRefund: LedgerEntry,
): Promise<void> {
  const refundedHeading = page.getByRole("heading", {
    name: "Refunded",
    exact: true,
  });
  await expect(refundedHeading).toHaveCount(1);
  const refundCard = refundedHeading.locator("..");
  await expect(
    refundCard.getByText("Job price", { exact: true }).locator(".."),
  ).toContainText(nzd(securedRefund.amount));
  await expect(
    refundCard.getByText("Service Fee", { exact: true }).locator(".."),
  ).toContainText(nzd(feeRefund.amount));
  // 退款后不再显示带「Total due」的价格卡（#783；过期单同理），免得
  // 账本净额为 0 的 Service Fee 和合计与退款金额对不上。
  await expect(page.getByText("Total due", { exact: true })).toHaveCount(0);
}

/**
 * Grab 前取消的单的「发布时金额」卡（#1412）：按 h2 标题定位、先断言唯一，
 * 再断言两行金额等于付款记录的 price / fee，卡内没有合计标签。价格 12000
 * 时 Service Fee 600 与退款金额相同，只能按卡断言。
 */
async function expectPublishAmountsCard(
  page: Page,
  paid: { price: number; fee: number },
  labels: { title: string; jobPrice: string; serviceFee: string; total: string },
): Promise<void> {
  const heading = page.getByRole("heading", {
    name: labels.title,
    exact: true,
  });
  await expect(heading).toHaveCount(1);
  const card = heading.locator("..");
  await expect(
    card.getByText(labels.jobPrice, { exact: true }).locator(".."),
  ).toContainText(nzd(paid.price));
  await expect(
    card.getByText(labels.serviceFee, { exact: true }).locator(".."),
  ).toContainText(nzd(paid.fee));
  await expect(card.getByText(labels.total)).toHaveCount(0);
  await expect(page.getByText(labels.total, { exact: true })).toHaveCount(0);
}

/** 当前视口（PC）与 390 宽度各截一张整页图，截完恢复原视口。 */
async function screenshotDesktopAndPhone(
  page: Page,
  name: string,
  lang: string,
): Promise<void> {
  await fullPageScreenshot(page, `test-results/${name}-desktop-${lang}.png`);
  const original = page.viewportSize();
  if (!original) {
    throw new Error("screenshotDesktopAndPhone 需要固定视口");
  }
  await page.setViewportSize({ width: 390, height: 844 });
  try {
    await fullPageScreenshot(page, `test-results/${name}-390-${lang}.png`);
  } finally {
    await page.setViewportSize(original);
  }
}

/**
 * 再推进一次不重复退款。同一毫秒内 advanceToNow 直接返回（测不到去
 * 重）：先等时钟越过上次推进时间；推进后核对上次推进时间变大了（规则
 * 又执行了一轮）、桩上这张单的退款请求一条没多。
 */
async function expectNoFurtherRefunds(
  paymentIntent: string,
  refunds: readonly StubRefundRequest[],
  advancedAfter: number,
): Promise<void> {
  await expect.poll(() => Date.now()).toBeGreaterThan(advancedAfter);
  await advanceRefunds();
  expect(await lastAdvancedAt()).toBeGreaterThan(advancedAfter);
  expect(await refundRequestsFor(paymentIntent)).toEqual(refunds);
}

test("取消后退款：详情页取消先显示 Refund processing → 推进一次 → Stripe 桩按这张单的 PaymentIntent 收到 Job 价格、Service Fee、支付手续费三笔退款，详情页显示 Refunded；再推进不重复退款（#1573、#1875、#2967）", async ({
  page,
}) => {
  const job = await publishE2eJob(
    "requester-1",
    "E2E refund after cancel job",
  );
  const paid = await paidIntentOf(job.id);

  await openJobDetailFromMyJobs(page, job);

  // 取消：按钮 → 确认框（标题「Cancel this job」）→ 确认按钮。等提交回合
  // 完成（徽章、退款卡只在 loader 重读到 cancelled 后出现）再往下。
  const cancelButton = page.getByRole("button", { name: "Cancel job" });
  await expect(cancelButton).toHaveCount(1);
  await cancelButton.click();
  const dialog = page.getByRole("dialog");
  await expect(
    dialog.getByRole("heading", { name: "Cancel this job" }),
  ).toBeVisible();
  await dialog.getByRole("button", { name: "Cancel job" }).click();
  // 账本记了退款分录、网关还没退（调度没推进）：显示「Refund
  // processing」和应退金额，不显示「Refunded」（#1875）。
  const processingHeading = page.getByRole("heading", {
    name: "Refund processing",
    exact: true,
  });
  await expect(processingHeading).toHaveCount(1);
  await expect(processingHeading).toBeVisible();
  await expect(
    page.getByRole("heading", { name: "Refunded", exact: true }),
  ).toHaveCount(0);
  // 两行应退金额与说明句。
  const processingCard = processingHeading.locator("..");
  await expect(
    processingCard.getByText("Job price", { exact: true }).locator(".."),
  ).toContainText(nzd(paid.price));
  await expect(
    processingCard.getByText("Service Fee", { exact: true }).locator(".."),
  ).toContainText(nzd(paid.fee));
  await expect(
    processingCard.getByText(
      "Your refund has been submitted and usually arrives within a few minutes to a few business days.",
    ),
  ).toBeVisible();
  await fullPageScreenshot(
    page,
    "test-results/refund-flow-1875-1-cancel-refund-processing-desktop-en.png",
  );
  await expect(statusBadge(page, "Cancelled")).toBeVisible();

  // 取消本身不碰 Stripe：服务进程收款开关关着，推进之前桩上这张单的
  // PaymentIntent 一笔退款都没有（下面的 3 笔只能是推进发出去的）。
  expect(await refundRequestsFor(paid.paymentIntent)).toEqual([]);

  // 推进一次。
  const advancedAfter = await advanceOnce();

  const { refunds, securedRefund, feeRefund, paymentFeeRefund } =
    await expectRefundsOnStub(job, paid);
  // gateway_refunds 落了这三笔（分录 id、金额、PaymentIntent 一一对应）。
  const expectedRecords = new Map([
    [securedRefund.id, [securedRefund.amount, paid.paymentIntent] as const],
    [feeRefund.id, [feeRefund.amount, paid.paymentIntent] as const],
    [
      paymentFeeRefund.id,
      [paymentFeeRefund.amount, paid.paymentIntent] as const,
    ],
  ]);
  expect(refundRecordsByEntry(await gatewayRefundsFor(job.id))).toEqual(
    expectedRecords,
  );

  // 重新加载详情页：徽章 Cancelled，「Refunded」卡片两行金额与退款请求
  // 一致（Job 价格、Service Fee 分开两行，ADR 0004）；退款已派发，
  // 「Refund processing」区不再出现（#1875）。
  await page.reload();
  await expect(statusBadge(page, "Cancelled")).toBeVisible();
  await expectRefundCardRows(page, securedRefund, feeRefund);
  await expect(
    page.getByRole("heading", { name: "Refund processing", exact: true }),
  ).toHaveCount(0);
  await fullPageScreenshot(
    page,
    "test-results/refund-flow-1875-2-cancel-refunded-desktop-en.png",
  );
  // 发布时金额卡（#695 拆 4d-4，#1412）：在「Refunded」卡之外另列发布
  // 那一刻的 Job 价格与 Service Fee（付款记录的金额），卡内没有合计。
  // 生产构建下 PC 与 390 宽度、en 与 zh-CN 各截一张（#695 的要求）。
  await expectPublishAmountsCard(page, paid, {
    title: "Amount at publish",
    jobPrice: "Job price",
    serviceFee: "Service Fee",
    total: "Total due",
  });
  await screenshotDesktopAndPhone(
    page,
    "refund-flow-1412-amount-at-publish",
    "en",
  );
  await switchLang(page, "zh-CN", `/requester/jobs/${job.id}`);
  await expect(statusBadge(page, "已取消")).toBeVisible();
  await expectPublishAmountsCard(page, paid, {
    title: "发布时金额",
    jobPrice: "工单价格",
    serviceFee: "平台服务费",
    total: "合计应付",
  });
  await screenshotDesktopAndPhone(
    page,
    "refund-flow-1412-amount-at-publish",
    "zh-CN",
  );
  // 换回 en：users.lang 落库，后面的用例按英文文案断言。
  await switchLang(page, "en", `/requester/jobs/${job.id}`);
  await expect(statusBadge(page, "Cancelled")).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Cancel job" }),
  ).toHaveCount(0);

  await expectNoFurtherRefunds(paid.paymentIntent, refunds, advancedAfter);

  const records = await gatewayRefundsFor(job.id);
  expect(records).toHaveLength(3);
  expect(refundRecordsByEntry(records)).toEqual(expectedRecords);
  // reference 是桩给的退款 id（网关 refund() 返回的就是它）。
  expect(
    records.every((record) => /^re_e2e_\d+$/.test(record.reference)),
  ).toBe(true);
  // 两条分录第二轮不再派发：钱没有退第二次（上面桩上的请求数没变），
  // 也没有被当成「超出可退余额」去写差额记录——gateway_refund_shortfalls
  // 是等人工处理的终态，这里多出一行就是误告警。只看请求数的话，去掉
  // 规则里按分录 id 的去重也发现不了（可退余额为 0 时规则不调网关）。
  // 这张表没有读接口，照别的用例用 SQL 直查。
  const shortfalls = await pool.query(
    "select ledger_entry_id from gateway_refund_shortfalls where job_id = $1",
    [job.id],
  );
  expect(shortfalls.rows).toEqual([]);

  // 账本这张单抵平：SECURED、FEE 与 PAYMENT_FEE 三个账户上该 Job 的净额
  // 都是 0。
  expect(netForJob(job.id, await repo.listLedgerEntries())).toEqual({
    securedNet: 0,
    feeNet: 0,
    paymentFeeNet: 0,
  });
});

test("过期后退款：开工时间到点 → 推进一次 → Job 过期，Stripe 桩按这张单的 PaymentIntent 收到 Job 价格、Service Fee、支付手续费三笔退款，账本抵平；再推进不重复退款；详情页显示 Expired 与已退款两行金额（#1574，#2967）", async ({
  page,
}) => {
  const job = await publishE2eJob(
    "requester-1",
    "E2E refund after expiry job",
  );
  const paid = await paidIntentOf(job.id);

  // 夹具的开工时间在明天：改库挪到过去。Job 还是 open、账本没动，桩上
  // 这张单也还没有退款——下面的过期和三笔退款只能是推进做出来的。
  await moveJobStartToPast(job.id);
  expect((await repo.getJob(job.id))?.status).toBe("open");
  expect(await refundRequestsFor(paid.paymentIntent)).toEqual([]);

  // 推进一次：过期规则把 Job 转 expired、写两条退款分录，退款派发规则在
  // 同一轮把它们发给 Stripe。
  const advancedAfter = await advanceOnce();
  expect((await repo.getJob(job.id))?.status).toBe("expired");

  const { refunds, securedRefund, feeRefund } = await expectRefundsOnStub(
    job,
    paid,
  );

  // 账本这张单抵平：SECURED、FEE 与 PAYMENT_FEE 三个账户上该 Job 的净额
  // 都是 0。
  expect(netForJob(job.id, await repo.listLedgerEntries())).toEqual({
    securedNet: 0,
    feeNet: 0,
    paymentFeeNet: 0,
  });

  await expectNoFurtherRefunds(paid.paymentIntent, refunds, advancedAfter);

  // Requester 从导航「My jobs」点标题进详情：「Expired」徽章，「Refunded」
  // 卡片两行金额。
  await openJobDetailFromMyJobs(page, job);
  await expect(statusBadge(page, "Expired")).toBeVisible();
  await expectRefundCardRows(page, securedRefund, feeRefund);
  // 一次推进同时完成过期与退款派发：e2e 里看不到处理中状态，只在推进
  // 后断言没有「Refund processing」（#1875；处理中的显示由 loader /
  // 渲染单元用例覆盖）。
  await expect(
    page.getByRole("heading", { name: "Refund processing", exact: true }),
  ).toHaveCount(0);
});

// Grab 后取消（#1876，#1852 拆 5）：取消金额卡的「退回工单价格」行按
// 网关结果显示——推进前是处理中行（不说 refunded），推进一次后 Stripe
// 桩收到这笔退款、gateway_refunds 落库，卡里换成已退实际金额。Grab 后
// Service Fee 不退（ADR 0004），桩上只有这一笔退款请求。
test("Grab 后取消：取消金额卡先显示 Job 价格退款处理中 → 推进一次 → Stripe 桩收到一笔退款，卡里换成已退实际金额（#1876）", async ({
  page,
}) => {
  const job = await publishE2eJob(
    "requester-1",
    "E2E refund after post-grab cancel job",
  );
  const paid = await paidIntentOf(job.id);
  // 抢单用现建的 Worker（withdrawn Assignment 会进 Worker 的「已完成」
  // 列表，不共用共享 Worker；号码全库没出现过）。Grab 后还没 Check-in：
  // 取消退整笔托管净额，没有 Call-out Fee 行。
  const grabber = await repo.createUser({
    phone: "+64210000291",
    role: "worker",
  });
  await grab(grabber.id, job.id);

  await openJobDetailFromMyJobs(page, job);

  // 取消：按钮 → 确认框 → 确认按钮。等提交回合完成（金额卡只在 loader
  // 重读到 cancelled 后出现）再断言。
  const cancelButton = page.getByRole("button", { name: "Cancel job" });
  await expect(cancelButton).toHaveCount(1);
  await cancelButton.click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "Cancel job" }).click();
  await expect(
    page.getByText("Amounts after cancelling", { exact: true }),
  ).toBeVisible();
  await expect(statusBadge(page, "Cancelled")).toBeVisible();

  // 推进前：卡里是处理中行 + 应退金额，没有「refunded」字样的行（票面
  // 验收标准 1）。金额按行断言——取消确认块里同样的金额会出现，整页
  // toContain 抓不住是哪一行。
  const cancelAmountsCard = page
    .getByText("Amounts after cancelling", { exact: true })
    .locator("..");
  await expect(
    cancelAmountsCard
      .getByText("Job price refund processing", { exact: true })
      .locator(".."),
  ).toContainText(nzd(paid.price));
  await expect(
    cancelAmountsCard.getByText("Job price refunded", { exact: true }),
  ).toHaveCount(0);
  await fullPageScreenshot(
    page,
    "test-results/refund-flow-1876-1-postgrab-cancel-processing-desktop-en.png",
  );

  // 取消本身不碰 Stripe：推进之前桩上这张单的 PaymentIntent 一笔退款
  // 都没有（下面这一笔只能是推进发出去的）。
  expect(await refundRequestsFor(paid.paymentIntent)).toEqual([]);

  // 推进一次：退款派发规则把「Refund」分录发给 Stripe。
  const advancedAfter = await advanceOnce();

  // 桩上恰好一笔，金额等于发布时付的 Job 价格，metadata 带分录 id；
  // gateway_refunds 落了这条分录的记录（Service Fee 不退，没有第二笔）。
  const refunds = await refundRequestsFor(paid.paymentIntent);
  expect(refunds).toHaveLength(1);
  const ledger = await repo.listLedgerEntries();
  const refundEntry = refundEntryOf(ledger, job.id, "Refund");
  expect(refundEntry.amount).toBe(paid.price);
  expect(refunds[0]!.ledgerEntryId).toBe(refundEntry.id);
  expect(refunds[0]!.amount).toBe(paid.price);
  const records = await gatewayRefundsFor(job.id);
  expect(records).toHaveLength(1);
  expect(records[0]!.ledgerEntryId).toBe(refundEntry.id);
  expect(records[0]!.amount).toBe(paid.price);
  expect(records[0]!.paymentIntentId).toBe(paid.paymentIntent);

  // 账本这张单：SECURED 抵平；FEE 净额还是 Service Fee（Grab 后不退）；
  // PAYMENT_FEE 净额还是支付手续费（随 Service Fee、以 Grab 为界，#2967）。
  expect(netForJob(job.id, await repo.listLedgerEntries())).toEqual({
    securedNet: 0,
    feeNet: paid.fee,
    paymentFeeNet: paid.paymentFee,
  });

  // 推进后：卡里换成已退实际金额的一行，处理中行不再出现（验收标准 1
  // 的「gateway_refunds 有记录后显示已退实际金额」）。
  await page.reload();
  await expect(statusBadge(page, "Cancelled")).toBeVisible();
  const refundedCard = page
    .getByText("Amounts after cancelling", { exact: true })
    .locator("..");
  await expect(
    refundedCard
      .getByText("Job price refunded", { exact: true })
      .locator(".."),
  ).toContainText(nzd(paid.price));
  await expect(
    refundedCard.getByText("Job price refund processing", { exact: true }),
  ).toHaveCount(0);
  await fullPageScreenshot(
    page,
    "test-results/refund-flow-1876-2-postgrab-cancel-refunded-desktop-en.png",
  );

  // 再推进不重复退款：同一分录不会派发第二次。
  await expectNoFurtherRefunds(paid.paymentIntent, refunds, advancedAfter);
});

test("按资金来源拆退（#2090）：取消后退款分录只有 gateway_refund_parts——某笔 PI 还没退时显示 Refund processing（差额），各分录 parts 合计满额后显示 Refunded、没有 Refund processing", async ({
  page,
}) => {
  // 有 Top-up 的单在 e2e 里造不出来（加价要真实网关）：取消后直接按派发
  // 规则的写法往 gateway_refund_parts 落记录，模拟「首次付款 + 一笔
  // Top-up」两笔 PaymentIntent 各退一部分（parts 只在网关退款成功后才
  // 写，有一行就是一笔已退）。本用例不推进调度，退款请求不经过桩。
  const job = await publishE2eJob(
    "requester-1",
    "E2E refund by funding source job",
  );
  const paid = await paidIntentOf(job.id);
  const topUpIntent = `pi_e2e_topup_${job.id}`;

  await openJobDetailFromMyJobs(page, job);
  const cancelButton = page.getByRole("button", { name: "Cancel job" });
  await expect(cancelButton).toHaveCount(1);
  await cancelButton.click();
  const dialog = page.getByRole("dialog");
  await expect(
    dialog.getByRole("heading", { name: "Cancel this job" }),
  ).toBeVisible();
  await dialog.getByRole("button", { name: "Cancel job" }).click();
  const processingHeading = page.getByRole("heading", {
    name: "Refund processing",
    exact: true,
  });
  const refundedHeading = page.getByRole("heading", {
    name: "Refunded",
    exact: true,
  });
  await expect(processingHeading).toHaveCount(1);
  await expect(statusBadge(page, "Cancelled")).toBeVisible();

  const ledger = await repo.listLedgerEntries();
  const securedRefund = refundEntryOf(ledger, job.id, "Refund Secured Amount");
  const feeRefund = refundEntryOf(ledger, job.id, "Refund Service Fee");
  const part = (
    entry: LedgerEntry,
    paymentIntentId: string,
    amount: number,
  ) =>
    repo.recordGatewayRefundPart({
      ledgerEntryId: entry.id,
      jobId: job.id,
      paymentIntentId,
      amount,
      reference: `re_e2e_${entry.id}_${paymentIntentId}`,
      createdAt: new Date(),
    });

  // 部分拆退：Job 价格那条只退了 Top-up 那笔（4000），首次付款那笔还没退；
  // Service Fee 那条两笔都退完。价格和 Service Fee 各自和自己的分录比。
  const topUpShare = 4000;
  expect(securedRefund.amount).toBeGreaterThan(topUpShare);
  await part(securedRefund, topUpIntent, topUpShare);
  await part(feeRefund, topUpIntent, 100);
  await part(feeRefund, paid.paymentIntent, feeRefund.amount - 100);
  await page.reload();
  await expect(statusBadge(page, "Cancelled")).toBeVisible();
  await expect(refundedHeading).toHaveCount(1);
  await expect(processingHeading).toHaveCount(1);
  const refundedCard = refundedHeading.locator("..");
  await expect(
    refundedCard.getByText("Job price", { exact: true }).locator(".."),
  ).toContainText(nzd(topUpShare));
  await expect(
    refundedCard.getByText("Service Fee", { exact: true }).locator(".."),
  ).toContainText(nzd(feeRefund.amount));
  const processingCard = processingHeading.locator("..");
  await expect(
    processingCard.getByText("Job price", { exact: true }).locator(".."),
  ).toContainText(nzd(securedRefund.amount - topUpShare));
  await expect(processingCard.getByText("Service Fee", { exact: true })).toHaveCount(0);
  await fullPageScreenshot(
    page,
    "test-results/refund-flow-2090-1-parts-partial-processing-desktop-en.png",
  );

  // 首次付款那笔也退了：两条分录 parts 合计都满额 → 只剩 Refunded。
  await part(
    securedRefund,
    paid.paymentIntent,
    securedRefund.amount - topUpShare,
  );
  // 支付手续费随整单退款一起退（ADR 0033，#2996）：这条分录也退满，
  // 否则第三行留在 Refund processing。
  const paymentFeeRefund = refundEntryOf(ledger, job.id, "Refund Payment Fee");
  await part(paymentFeeRefund, paid.paymentIntent, paymentFeeRefund.amount);
  await page.reload();
  await expect(statusBadge(page, "Cancelled")).toBeVisible();
  await expectRefundCardRows(page, securedRefund, feeRefund);
  await expect(processingHeading).toHaveCount(0);
  await fullPageScreenshot(
    page,
    "test-results/refund-flow-2090-2-parts-full-refunded-desktop-en.png",
  );
});
