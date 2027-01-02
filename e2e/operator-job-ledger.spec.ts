// 工单资金流水页（#2822，UAT R4 E-8b）：财务 Operator 从 Job 详情页的
// 「Funds ledger」入口进 /operator/jobs/:jobId/ledger；已打款单的验收行
// 带批次序号与 Transferred、没登记银行账户的 Worker 的验收行是
// Awaiting payout、取消单的退款行先 Awaiting dispatch、测试进程
// advanceRefunds() 推进后变 Refunded；退款行类型列统一 Refund、备注
// 区分退的是哪一项（#3427）；底部合计与账本分录一致（#3427 起退款只
// 计实际退成功，待派发 / 差额单列、服务费 / 手续费按净额）；普通
// Operator 详情页没有入口、直连 403；iPhone 15 / Pixel 8 宽度整页截图
// 不横向溢出，中英文各走一遍。造数（发布、验收、取消）走 flow.ts 夹具，
// 建批与登记转账结果直接调 core——打款流程本身在 payout-walkthrough 走
// 界面，这里只需要造出「已进批且已转账」的状态。
//
// 自成一个文件：用自己的账号（号码段 …501–504，此前没被用过）和 Job，
// 不依赖别的文件的链。全量跑时 Run payout 是全量扫 PAYABLE，批次里可能
// 有本票之外的残留应付行（main-flow 给 worker-1 留的 NZ$25.00 等），
// 本票断言一律只看自己这三张 Job 的行与合计，不碰批次全量。
import {
  expect,
  test,
  type BrowserContext,
  type Locator,
  type Page,
} from "@playwright/test";

import { assertCents } from "../app/core/money";
import type { Payout } from "../app/core/ports";
import { advanceRefunds, marketplace, repo } from "./support/db";
import {
  acceptAssignment,
  approveVariationE2e,
  cancelE2eJob,
  grabAndCheckIn,
  proposeVariation,
  publishE2eJob,
  seedE2eOrganization,
  submitEvidence,
} from "./support/flow";
import { switchLang } from "./support/lang";
import { loginSoon, LOGIN_SOON_TIMEOUT_MS } from "./support/login";
import { pngSize } from "./support/job-map";
import { fullPageScreenshot } from "./support/screenshot";

type Viewport = { width: number; height: number };

const DESKTOP: Viewport = { width: 1280, height: 720 };
// 验收标准 3 点名的两台设备。
const IPHONE_15: Viewport = { width: 393, height: 852 };
const PIXEL_8: Viewport = { width: 412, height: 915 };
// 截图按真机像素比出图（写法照 e2e/refund-notification.spec.ts）。
const DPR = new Map<Viewport, number>([
  [IPHONE_15, 3],
  [PIXEL_8, 2.625],
]);

/**
 * 本票的账号：财务与普通 Operator 各一，两位 Worker——A 登记了银行账户
 * （验收后进打款批次），B 没登记（应付永远停在 PAYABLE，页面上是
 * 「待打款」）。银行账户照 payout-walkthrough 的写法由测试进程直接写库。
 */
const FINANCE = {
  id: "operator-2822-finance",
  phone: "+64210000501",
  role: "operator",
  operatorPermission: "finance",
} as const;
const GENERAL = {
  id: "operator-2822-general",
  phone: "+64210000502",
  role: "operator",
  operatorPermission: "general",
} as const;
const WORKER_A = {
  id: "worker-2822-bank",
  phone: "+64210000503",
  role: "worker",
  bank: { accountName: "Ledger Worker A", accountNumber: "12-3456-0000005-000" },
} as const;
const WORKER_B = {
  id: "worker-2822-nobank",
  phone: "+64210000504",
  role: "worker",
} as const;

// 企业单（LEDG-013，#3799）：Direction 的 Requester 一侧标这个企业。
const ORG_NAME = "E2E Ledger Org Ltd";

let paidJobId: string;
let awaitingJobId: string;
let cancelledJobId: string;
let variationJobId: string;
let orgJobId: string;
let payoutSeq: number;

/**
 * 按固定 id 查重再插（#3940）：--repeat-each 每轮换新 worker，beforeAll
 * 重跑，直接插会撞 users 主键。账号身份（银行账户、Assignment 的
 * worker_id）都挂在这个 id 上，所以按 id 查而不是按号。
 */
async function ensureUser(
  seed: Parameters<typeof repo.createUser>[0] & { id: string },
): Promise<Awaited<ReturnType<typeof repo.createUser>>> {
  return (await repo.getUser(seed.id)) ?? (await repo.createUser(seed));
}

/**
 * 一张 Job 的合计（与 app/operator/job-ledger.ts 同口径、独立重算）：
 * 验收标准 1 的「合计与分录加总一致」拿页面实际数字对这份，页面写错或
 * 纯函数口径改动都会红。收款 = 发单方实付：REQUESTER 进 SECURED / FEE /
 * PAYMENT_FEE（价格 + 服务费 + 手续费，等于成功 PaymentIntent 之和，
 * #3003）。退款按 #3427 的口径只计实际退成功：网关确认 succeeded 的
 * 金额 + 已登记线下转账；差额（shortfall 终态）、还没派发的余额、
 * 失败的金额各自单列——已退 + 待派发 + 差额 + 失败 = 退款分录总额。
 * 网关外退回事件的合计抵扣（#3716）不在这份重算里：这里保持抵扣前的
 * 口径，页面已把抵扣部分从差额挪进 Refunded outside platform 单列——
 * 对账时页面差额 + 页面网关外已退 = 这里的差额。
 * 服务费 / 手续费按净额：fee / paymentFee 账户的进账减去退回发单方的
 * 分录金额（全额退回后净额 0）。退款行金额拆分照
 * app/requester/refund-status.ts 的 refundLineDisplay（这里不 import
 * 应用代码，独立重算）。
 */
async function jobTotals(jobId: string): Promise<{
  collected: number;
  refunded: number;
  refundShortfall: number;
  refundProcessing: number;
  refundDispatched: number;
  refundFailed: number;
  paidToWorker: number;
  serviceFee: number;
  paymentFee: number;
}> {
  const [allEntries, outcomes, parts, transfers] = await Promise.all([
    repo.listLedgerEntries(),
    repo.listGatewayRefundOutcomes([jobId]),
    repo.listGatewayRefundParts([jobId]),
    repo.listGuaranteeOfflineTransfers([jobId]),
  ]);
  let collected = 0;
  let refunded = 0;
  let refundShortfall = 0;
  let refundProcessing = 0;
  let refundDispatched = 0;
  let refundFailed = 0;
  let paidToWorker = 0;
  let serviceFee = 0;
  let paymentFee = 0;
  const isFailedStatus = (status: string | undefined) =>
    status === "failed" || status === "canceled";
  for (const entry of allEntries) {
    if (entry.jobId !== jobId) {
      continue;
    }
    if (
      entry.from.startsWith("REQUESTER:") &&
      (entry.to.startsWith("SECURED:") ||
        entry.to === "FEE" ||
        entry.to === "PAYMENT_FEE")
    ) {
      collected += entry.amount;
    }
    if (entry.to.startsWith("PAYABLE:")) {
      paidToWorker += entry.amount;
    }
    if (entry.to === "FEE") {
      serviceFee += entry.amount;
    }
    if (entry.to === "PAYMENT_FEE") {
      paymentFee += entry.amount;
    }
    // 退款分录（→ Requester，来源 SECURED / FEE / PAYMENT_FEE）：拆成
    // 已退 / 待派发 / 差额 / 失败四段（线下转账登记并入已退）。
    if (
      entry.to.startsWith("REQUESTER:") &&
      (entry.from.startsWith("SECURED:") ||
        entry.from === "FEE" ||
        entry.from === "PAYMENT_FEE")
    ) {
      const refund = outcomes.refunds.find(
        (r) => r.ledgerEntryId === entry.id,
      );
      const shortfall = outcomes.shortfalls.find(
        (s) => s.ledgerEntryId === entry.id,
      );
      const entryParts = parts.filter((p) => p.ledgerEntryId === entry.id);
      const failedPartsCents = entryParts
        .filter((p) => isFailedStatus(p.gatewayStatus))
        .reduce((sum, p) => sum + p.amount, 0);
      // 已退只算已结分笔（succeeded / 无事件行，#3498 与 app 侧
      // isSettledRefundPart 同一口径）；pending / requires_action 进待派发。
      const settledPartsCents =
        entryParts.length === 0
          ? undefined
          : entryParts
              .filter(
                (p) =>
                  p.gatewayStatus === undefined ||
                  p.gatewayStatus === "succeeded",
              )
              .reduce((sum, p) => sum + p.amount, 0);
      const failedRefundCents =
        refund !== undefined && isFailedStatus(refund.gatewayStatus)
          ? refund.amount
          : 0;
      const gatewayUnsettled =
        refund?.gatewayStatus === "pending" ||
        refund?.gatewayStatus === "requires_action" ||
        refund?.gatewayStatus === "failed" ||
        refund?.gatewayStatus === "canceled";
      const settledCents = Math.min(
        shortfall?.refundedAmount ??
          (gatewayUnsettled ? 0 : refund?.amount ?? settledPartsCents ?? 0),
        entry.amount,
      );
      // 差额是终态：剩下的全部进差额段、待派发归 0；否则剩下进待派发。
      const shortfallCents =
        shortfall !== undefined ? Math.max(0, entry.amount - settledCents) : 0;
      let processingCents =
        shortfall !== undefined ? 0 : Math.max(0, entry.amount - settledCents);
      // 失败金额封顶在待派发段内；有线下转账登记时整段挪进已退。
      const rawFailedCents = Math.min(
        failedRefundCents + failedPartsCents,
        processingCents,
      );
      const transfer = transfers.some((t) => t.ledgerEntryId === entry.id);
      if (transfer) {
        refunded += rawFailedCents;
      } else {
        refundFailed += rawFailedCents;
      }
      processingCents -= rawFailedCents;
      // 已派发等待 Stripe（REF-050）：pending / requires_action 的原路径
      // 退款与分笔金额，封顶到处理中余额（挪走失败之后）；待派发只计
      // 未派发余额，两行之和 = 处理中余额。
      const dispatchedRaw =
        (refund !== undefined &&
        (refund.gatewayStatus === "pending" ||
          refund.gatewayStatus === "requires_action")
          ? refund.amount
          : 0) +
        entryParts
          .filter(
            (p) =>
              p.gatewayStatus === "pending" ||
              p.gatewayStatus === "requires_action",
          )
          .reduce((sum, p) => sum + p.amount, 0);
      const dispatchedCents = Math.min(dispatchedRaw, processingCents);
      refunded += settledCents;
      refundShortfall += shortfallCents;
      refundDispatched += dispatchedCents;
      refundProcessing += processingCents - dispatchedCents;
      // 服务费 / 手续费净额（#3427）：按分录全额扣，不看网关进度。
      if (entry.from === "FEE") {
        serviceFee -= entry.amount;
      }
      if (entry.from === "PAYMENT_FEE") {
        paymentFee -= entry.amount;
      }
    }
  }
  return {
    collected,
    refunded,
    refundShortfall,
    refundProcessing,
    refundDispatched,
    refundFailed,
    paidToWorker,
    serviceFee,
    paymentFee,
  };
}

/** Totals 卡里按 dt 文本取那一行的 NZ$ 金额（写法照 main-flow 的
 *  ledgerTotalsRowCents：dt 精确匹配、行内取 NZ$ 金额）。 */
async function totalsRowCents(
  card: Locator,
  label: string,
): Promise<number> {
  const row = card.getByText(label, { exact: true }).locator("..");
  await expect(row).toHaveCount(1);
  const text = await row.innerText();
  const match = text.match(/NZ\$(\d+\.\d{2})/);
  if (match === null) {
    throw new Error(`合计卡「${label}」行里取不到金额：${text}`);
  }
  return Math.round(Number(match[1]) * 100);
}

/** en 界面的金额文本（Money 组件、NZD 两位小数）。 */
const nzd = (cents: number): string =>
  `NZ$${Math.trunc(cents / 100)}.${String(Math.trunc(cents % 100)).padStart(2, "0")}`;

/** 整页截图前先量横向溢出：scrollWidth 超过视口宽就当场红（验收标准 3）。 */
async function screenshotIfFits(
  page: Page,
  device: string,
  viewport: Viewport,
  path: string,
): Promise<void> {
  await page.setViewportSize(viewport);
  await page.goto(page.url());
  const scrollWidth = await page.evaluate(
    () => document.documentElement.scrollWidth,
  );
  expect(
    scrollWidth,
    `${device}（${viewport.width}px）：页面出现横向溢出`,
  ).toBeLessThanOrEqual(viewport.width);
  // 每台机型新开带 deviceScaleFactor 的 context（沿用登录态）出图，
  // 断言出图宽 = 视口 × DPR；整页图高度不小于视口 × DPR。
  const dpr = DPR.get(viewport) ?? 1;
  const context = await page.context().browser()!.newContext({
    viewport,
    deviceScaleFactor: dpr,
    storageState: await page.context().storageState(),
  });
  try {
    const shotPage = await context.newPage();
    await shotPage.goto(page.url());
    await fullPageScreenshot(shotPage, path);
  } finally {
    await context.close();
  }
  const size = await pngSize(path);
  expect(size.width, path).toBe(Math.round(viewport.width * dpr));
  expect(size.height, path).toBeGreaterThanOrEqual(
    Math.round(viewport.height * dpr),
  );
}

test.describe.serial("工单资金流水页（#2822）", () => {
  test.setTimeout(300_000);

  let financeContext: BrowserContext;
  let financePage: Page;

  test.beforeAll(async ({ browser }) => {
    // 末尾的登录兜底（loginSoon）撞上 too_soon 要等满 61 秒，默认的 hook
    // 超时走不完，先放宽；这里只放宽本 hook，自己登录的两个用例在用例体
    // 里各自放宽（#3940）。
    test.setTimeout(LOGIN_SOON_TIMEOUT_MS);
    await ensureUser(FINANCE);
    await ensureUser(GENERAL);
    await ensureUser(WORKER_A);
    await ensureUser(WORKER_B);
    // users.lang 跨轮保留：正常跑完一轮时最后一个财务用例已切回英文，
    // 这行只在上一轮中途失败、停在中文界面时起作用——那时本轮第 1 条
    // 用例起的英文断言（入口链接、表头、合计标签）会红，先把账号拨回英文。
    await repo.updateUserLang(FINANCE.id, "en");
    await repo.saveWorkerBankAccount(
      { userId: WORKER_A.id, ...WORKER_A.bank },
      new Date(),
    );

    // 已打款单：验收 → 同一批 runPayout → 全批登记已转账。
    const paid = await publishE2eJob("requester-1", "E2E ledger paid job");
    const paidAssignment = await grabAndCheckIn(WORKER_A.id, paid.id);
    await submitEvidence(WORKER_A.id, paidAssignment.id);
    await acceptAssignment("requester-1", paidAssignment.id);

    // 企业单（LEDG-013，#3799）：Organization 名下发布并付款到验收，
    // 流水有首付行。publishE2eJob 不写 publishedBy，补成 requester-1
    // （写法同 operator-dispute-audit-log.spec.ts；ADR 0007：requesterId
    // 是 orgId、publishedBy 记发布 Member）——详情拼装只在 publishedBy
    // 有值时查企业名，不补的话 Direction 不显示企业。
    const org = await seedE2eOrganization(ORG_NAME);
    const orgJob = await publishE2eJob(org.id, "E2E ledger org job");
    await repo.updateJob({ ...orgJob, publishedBy: "requester-1" });
    const orgAssignment = await grabAndCheckIn(WORKER_A.id, orgJob.id);
    await submitEvidence(WORKER_A.id, orgAssignment.id);
    await acceptAssignment(org.id, orgAssignment.id);

    // 未进批次单：Worker B 没登记银行账户，验收后应付留在 PAYABLE。
    const awaiting = await publishE2eJob(
      "requester-1",
      "E2E ledger awaiting job",
    );
    const awaitingAssignment = await grabAndCheckIn(WORKER_B.id, awaiting.id);
    await submitEvidence(WORKER_B.id, awaitingAssignment.id);
    await acceptAssignment("requester-1", awaitingAssignment.id);

    // 取消单：不抢（open → cancelled），整单三条退款分录（价格 + 平台
    // 服务费 + 支付手续费，#2967），网关退款先停在待派发。
    const cancelled = await publishE2eJob(
      "requester-1",
      "E2E ledger cancelled job",
    );
    await cancelE2eJob("requester-1", cancelled.id);

    // Variation 单（#2995 验收标准 1 的 `Variation Payment Fee`）：Worker B
    // 抢单签到后提出 NZ$30 的 Variation，Requester 批准（e2e 夹具
    // withInstantPayment 让补付当场到账），账本多出 Variation / Variation
    // Service Fee / Variation Payment Fee 三笔（3000 / 150 / 115）。不验收，
    // 不进打款批次。
    const variation = await publishE2eJob(
      "requester-1",
      "E2E ledger variation job",
    );
    const variationAssignment = await grabAndCheckIn(
      WORKER_B.id,
      variation.id,
    );
    await proposeVariation(WORKER_B.id, variationAssignment.id, {
      amount: 3_000,
      note: "Extra shelf to assemble.",
    });
    await approveVariationE2e("requester-1", variationAssignment.id);

    // 一批扫走当前全部应付（含残留）：worker-2822-bank 的 NZ$120.00 进批
    // 并登记已转账；worker-2822-nobank 没有银行账户，不进批。
    const payout = await marketplace().runPayout(FINANCE.id);
    await marketplace().recordPayoutBatchResult(FINANCE.id, payout.id, {
      outcome: "paid",
    });
    payoutSeq = payout.seq;

    paidJobId = paid.id;
    awaitingJobId = awaiting.id;
    cancelledJobId = cancelled.id;
    variationJobId = variation.id;
    orgJobId = orgJob.id;

    financeContext = await browser.newContext({ viewport: DESKTOP });
    financePage = await financeContext.newPage();
    // 每轮换新 context 重新登录：上一轮登录没走完（挑战还挂着）时，同号
    // 60 秒内再发码会 too_soon，由 loginSoon 等出窗口重试（#3940）。
    await loginSoon(financePage, FINANCE.phone, "/");
  });

  test(
    "财务：从详情页入口进流水页，行按时间正序、验收行带批次与已转账、合计与分录加总一致，两种手机宽度截图不横向溢出（验收标准 1、3）",
    async () => {
      const page = financePage;

      // 入口在详情页页头，与「Register external refunds」同位置。
      await page.goto(`/operator/jobs/${paidJobId}`);
      const link = page.getByRole("link", { name: "Funds ledger" });
      await expect(link).toHaveCount(1);
      await Promise.all([
        page.waitForURL(new RegExp(`/operator/jobs/${paidJobId}/ledger$`)),
        link.click(),
      ]);

      // 四行按时间正序：收款 → 平台服务费 → 支付手续费（#2995 起单列
      // 类型「Payment Fee」，不再显示 memo 原文）→ 验收付工人。
      const table = page.getByRole("table");
      await expect(
        page.getByRole("heading", { name: "Funds ledger", exact: true }),
      ).toBeVisible();
      const rows = table.locator("tbody tr");
      await expect(rows).toHaveCount(4);
      // #3572 loader 改按单读账本：全表里确实有别的 Job 的分录（本文件
      // 另外三张单），页面行数仍等于「整表读后按本 Job 过滤」的条数——
      // 别的 Job 的分录没混进来。对照组用整表读，不用被测的新方法。
      const allEntries = await repo.listLedgerEntries();
      const ownEntries = allEntries.filter((e) => e.jobId === paidJobId);
      expect(ownEntries).toHaveLength(4);
      expect(
        allEntries.some(
          (e) => e.jobId !== undefined && e.jobId !== paidJobId,
        ),
      ).toBe(true);
      await expect(rows.nth(0)).toContainText("Secured Amount");
      await expect(rows.nth(1)).toContainText("Service Fee");
      await expect(rows.nth(2)).toContainText("Payment Fee");
      await expect(rows.nth(3)).toContainText("Acceptance");
      // 类型列本身（第 2 格）是「Payment Fee」、金额 NZ$3.70：资金方向列
      // 也含 "Payment Fee"，只看整行会放过类型列退回 memo 原文的回归。
      await expect(rows.nth(2).locator("td").nth(1)).toHaveText("Payment Fee");
      await expect(rows.nth(2).locator("td").nth(2)).toHaveText("NZ$3.70");

      // 验收行的状态：批次序号 + 已转账（runPayout 后全批登记 paid）。
      await expect(rows.nth(3)).toContainText(
        `Batch #${payoutSeq} · Transferred`,
      );

      // 合计与分录按方向的加总一致（页面数字对库重算），并且是已知值：
      // 统一价 NZ$120 的单——托管 12000、服务费 600、支付手续费 370
      // （初始费率，基数是价格 + 服务费）、验收应付 12000；收款合计 =
      // 价格 + 服务费 + 手续费 = 12970，即首笔 PaymentIntent 的金额
      // （NZ$129.70，#3003）。
      const totalsCard = page
        .locator("main div.rounded-card")
        .filter({
          has: page.getByRole("heading", { name: "Totals", exact: true }),
        });
      const totals = await jobTotals(paidJobId);
      await expect(totalsCard).toContainText(nzd(totals.collected));
      await expect(totalsCard).toContainText(nzd(totals.refunded));
      await expect(totalsCard).toContainText(nzd(totals.paidToWorker));
      await expect(totalsCard).toContainText(nzd(totals.serviceFee));
      await expect(totalsCard).toContainText(nzd(totals.paymentFee));
      expect(totals).toEqual({
        collected: 12_000 + 600 + 370,
        refunded: 0,
        refundShortfall: 0,
        refundProcessing: 0,
        refundDispatched: 0,
        refundFailed: 0,
        paidToWorker: 12_000,
        serviceFee: 600,
        paymentFee: 370,
      });

      // 没登记银行账户的 Worker：验收行还没进批次 → 待打款。
      await page.goto(`/operator/jobs/${awaitingJobId}/ledger`);
      const awaitingRow = page
        .getByRole("table")
        .locator("tbody tr")
        .filter({ hasText: "Acceptance" });
      await expect(awaitingRow).toHaveCount(1);
      await expect(awaitingRow).toContainText("Awaiting payout");

      // 取消单：三条退款分录都还没派发 → 三行都是 Awaiting dispatch。
      // 类型列统一 Refund、备注按来源账户区分退的是哪一项（#3427）；
      // 支付手续费那笔（#2967）的方向仍是 Payment Fee → Requester。
      await page.goto(`/operator/jobs/${cancelledJobId}/ledger`);
      const refundRows = page
        .getByRole("table")
        .locator("tbody tr")
        .filter({ hasText: "→ Requester" });
      await expect(refundRows).toHaveCount(3);
      await expect(refundRows.nth(0)).toContainText("Awaiting dispatch");
      await expect(refundRows.nth(1)).toContainText("Awaiting dispatch");
      await expect(refundRows.nth(2)).toContainText("Payment Fee → Requester");
      await expect(refundRows.nth(2).locator("td").nth(1)).toHaveText(
        "Refund · Payment Fee",
      );
      await expect(refundRows.nth(2)).toContainText("Awaiting dispatch");
      // Totals（#3427）：Refunded 只计实际退成功——还没派发时退款合计
      // 0、待派发单列三条分录之和；服务费 / 手续费全额退回后净额 0，
      // 两行都不显示。
      const cancelledTotals = await jobTotals(cancelledJobId);
      expect(cancelledTotals.refunded).toBe(0);
      expect(cancelledTotals.refundProcessing).toBe(12_000 + 600 + 370);
      expect(
        cancelledTotals.refunded +
          cancelledTotals.refundProcessing +
          cancelledTotals.refundShortfall +
          cancelledTotals.refundFailed,
      ).toBe(12_000 + 600 + 370);
      expect(cancelledTotals.serviceFee).toBe(0);
      expect(cancelledTotals.paymentFee).toBe(0);
      const cancelledTotalsCard = page
        .locator("main div.rounded-card")
        .filter({
          has: page.getByRole("heading", { name: "Totals", exact: true }),
        });
      await expect(cancelledTotalsCard).toContainText(
        nzd(cancelledTotals.refundProcessing),
      );
      await expect(
        await totalsRowCents(
          cancelledTotalsCard,
          "Refund awaiting dispatch",
        ),
      ).toBe(12_000 + 600 + 370);
      await expect(cancelledTotalsCard).not.toContainText(
        "Platform Service Fee",
      );
      await expect(cancelledTotalsCard).not.toContainText("Payment Fee");

      // Variation 单：首付的 Payment Fee（NZ$3.70）类型格仍是
      // 「Payment Fee」，Variation Payment Fee（NZ$1.15）有自己的类型格
      // 「Variation Payment Fee」（#3523），不按 memo 原文显示；合计区
      // 支付手续费 = 两者之和 NZ$4.85；收款合计 = 价格 + 服务费
      // （首付 600 + Variation 150）+ 两笔手续费 = NZ$162.35（两笔
      // PaymentIntent 之和，#3003）。
      await page.goto(`/operator/jobs/${variationJobId}/ledger`);
      const variationFeeRows = page
        .getByRole("table")
        .locator("tbody tr")
        .filter({ hasText: "Requester → Payment Fee" });
      await expect(variationFeeRows).toHaveCount(2);
      await expect(variationFeeRows.nth(0).locator("td").nth(1)).toHaveText(
        "Payment Fee",
      );
      await expect(variationFeeRows.nth(0).locator("td").nth(2)).toHaveText(
        "NZ$3.70",
      );
      await expect(variationFeeRows.nth(1).locator("td").nth(1)).toHaveText(
        "Variation Payment Fee",
      );
      await expect(variationFeeRows.nth(1).locator("td").nth(2)).toHaveText(
        "NZ$1.15",
      );
      const variationTotals = await jobTotals(variationJobId);
      expect(variationTotals).toMatchObject({
        collected: 12_000 + 600 + 370 + 3_000 + 150 + 115,
        paymentFee: 370 + 115,
      });
      const variationTotalsCard = page
        .locator("main div.rounded-card")
        .filter({
          has: page.getByRole("heading", { name: "Totals", exact: true }),
        });
      await expect(variationTotalsCard).toContainText(
        nzd(variationTotals.paymentFee),
      );
      await expect(variationTotalsCard).toContainText(
        nzd(variationTotals.collected),
      );

      // 测试进程推进一次退款派发（refund-flow 的约定），重新进来：三行
      // 状态都变成 Refunded（网关退款记录已落库；支付手续费那笔的派发
      // 候选自 #2966 认 PAYMENT_FEE 出资的分录），类型列的 Refund 备注
      // 不变；Totals 的退款合计此时才是三条分录之和、待派发行消失。
      await advanceRefunds();
      await page.goto(`/operator/jobs/${cancelledJobId}/ledger`);
      const refundedRows = page
        .getByRole("table")
        .locator("tbody tr")
        .filter({ hasText: "→ Requester" });
      await expect(refundedRows).toHaveCount(3);
      await expect(refundedRows.nth(0)).toContainText("Refunded");
      await expect(refundedRows.nth(1)).toContainText("Refunded");
      await expect(refundedRows.nth(2)).toContainText("Refunded");
      await expect(refundedRows.nth(2).locator("td").nth(1)).toHaveText(
        "Refund · Payment Fee",
      );
      const refundedTotals = await jobTotals(cancelledJobId);
      expect(refundedTotals.refunded).toBe(12_000 + 600 + 370);
      expect(refundedTotals.refundProcessing).toBe(0);
      const refundedTotalsCard = page
        .locator("main div.rounded-card")
        .filter({
          has: page.getByRole("heading", { name: "Totals", exact: true }),
        });
      await expect(
        await totalsRowCents(refundedTotalsCard, "Refunded to requester"),
      ).toBe(12_000 + 600 + 370);
      await expect(refundedTotalsCard).not.toContainText(
        "Refund awaiting dispatch",
      );

      // iPhone 15 / Pixel 8 整页截图：表格可横滚（容器内），页面本体
      // 不横向溢出（验收标准 3）。
      await screenshotIfFits(
        page,
        "iPhone 15",
        IPHONE_15,
        "test-results/operator-ledger-2822-iphone-15-en.png",
      );
      // 横滚坐实（此时视口已收到 393）：DataTable 的 overflow-auto 容器
      // 内容确实超宽、容器本身没超过视口——「表格可横滚」不是空话。
      const scrollBox = await page.evaluate(() => {
        const el = document
          .querySelector("table")
          ?.closest(".overflow-auto");
        if (el === null || el === undefined) {
          return null;
        }
        return {
          scrollWidth: el.scrollWidth,
          clientWidth: el.clientWidth,
        };
      });
      expect(scrollBox, "DataTable 外层没有 overflow-auto 容器").not.toBeNull();
      expect(
        scrollBox!.scrollWidth,
        "表格内容没有超出容器：横滚不可用",
      ).toBeGreaterThan(scrollBox!.clientWidth);
      expect(
        scrollBox!.clientWidth,
        "表格容器本身超过了视口宽",
      ).toBeLessThanOrEqual(IPHONE_15.width);
      await screenshotIfFits(
        page,
        "Pixel 8",
        PIXEL_8,
        "test-results/operator-ledger-2822-pixel-8-en.png",
      );
    },
  );

  // LEDG-013（#3799）：企业单的 Direction 在 Requester 一侧标明企业
  // 付款方（首付行与退款行同侧）；个人单不变。退款那一侧由渲染测试
  // 覆盖（app/routes/operator.jobs.$jobId.ledger.render.test.tsx），这里
  // 走页面：en / zh-CN 文案 + 1440×900 截图（验收标准 2）。
  test(
    "财务：企业单流水的 Direction 标明企业付款方，个人单仍是 Requester（LEDG-013 验收标准 1），1440×900 截图（验收标准 2）",
    async () => {
      const page = financePage;
      await page.setViewportSize(DESKTOP);
      // 前一个用例可能把偏好切成了中文，先切回英文（switchLang 自带跳转）。
      await switchLang(page, "en", `/operator/jobs/${orgJobId}/ledger`);

      await expect(
        page.getByRole("heading", { name: "Funds ledger", exact: true }),
      ).toBeVisible();
      // 企业单行数与个人已打款单一致：首付三行 + 验收（打款不写新分录）。
      const rows = page.getByRole("table").locator("tbody tr");
      await expect(rows).toHaveCount(4);
      // 首付行的 Requester 一侧是企业：Direction 列（第 4 格）整格断言，
      // 不在整段 HTML 里搜字。
      const paymentRow = rows.filter({ hasText: "Secured Amount" });
      await expect(paymentRow).toHaveCount(1);
      await expect(paymentRow.locator("td").nth(3)).toHaveText(
        `Organization (${ORG_NAME}) → Secured (escrow)`,
      );
      // 服务费 / 手续费行同向，Requester 一侧同样是企业（描一下即可）。
      await expect(rows.nth(1).locator("td").nth(3)).toHaveText(
        `Organization (${ORG_NAME}) → Service Fee`,
      );

      // 1440×900 整页截图（验收标准 2，DPR 1 出图 1440 宽）。
      await screenshotIfFits(
        page,
        "Desktop 1440",
        { width: 1440, height: 900 },
        "test-results/operator-ledger-3799-org-direction-desktop-en.png",
      );

      // zh-CN：同一行显示 企业（企业名）→ 托管；个人单的「发单方」不受影响
      // （对照 paidJobId）。
      await switchLang(page, "zh-CN", `/operator/jobs/${orgJobId}/ledger`);
      const zhPaymentRow = page
        .getByRole("table")
        .locator("tbody tr")
        .filter({ hasText: `企业（${ORG_NAME}）` });
      await expect(zhPaymentRow).toHaveCount(3);
      await expect(zhPaymentRow.nth(0).locator("td").nth(3)).toHaveText(
        `企业（${ORG_NAME}） → 托管`,
      );
      await page.goto(`/operator/jobs/${paidJobId}/ledger`);
      const zhPersonalRow = page
        .getByRole("table")
        .locator("tbody tr")
        .filter({ hasText: "发单方 → 托管" });
      await expect(zhPersonalRow).toHaveCount(1);
      await expect(zhPersonalRow.locator("td").nth(3)).toHaveText(
        "发单方 → 托管",
      );
    },
  );

  test(
    "财务：中文界面文案齐全，手机宽度截图不横向溢出（验收标准 3）",
    async () => {
      const page = financePage;
      await page.setViewportSize(DESKTOP);
      await switchLang(page, "zh-CN", `/operator/jobs/${paidJobId}/ledger`);

      await expect(
        page.getByRole("heading", { name: "资金流水", exact: true }),
      ).toBeVisible();
      // 验收行：批次 #N · 已转账。
      const acceptanceRow = page
        .getByRole("table")
        .locator("tbody tr")
        .filter({ hasText: "验收付工人" });
      await expect(acceptanceRow).toHaveCount(1);
      await expect(acceptanceRow).toContainText(`批次 #${payoutSeq} · 已转账`);
      // 支付手续费行（#2995）：类型列是「支付手续费」、方向 发单方 → 支付手续费。
      const paymentFeeRow = page
        .getByRole("table")
        .locator("tbody tr")
        .filter({ hasText: "发单方 → 支付手续费" });
      await expect(paymentFeeRow).toHaveCount(1);
      await expect(paymentFeeRow.locator("td").nth(1)).toHaveText("支付手续费");
      await expect(paymentFeeRow.locator("td").nth(2)).toHaveText("NZ$3.70");
      // 合计五项都在（数字上一条已对过库，这里看中文标签）。
      const totalsCard = page
        .locator("main div.rounded-card")
        .filter({
          has: page.getByRole("heading", { name: "合计", exact: true }),
        });
      await expect(totalsCard).toContainText("收款合计");
      await expect(totalsCard).toContainText("退款合计");
      await expect(totalsCard).toContainText("付工人合计");
      await expect(totalsCard).toContainText("平台服务费合计");
      await expect(totalsCard).toContainText("支付手续费合计");

      await screenshotIfFits(
        page,
        "iPhone 15",
        IPHONE_15,
        "test-results/operator-ledger-2822-iphone-15-zh.png",
      );

      // 取消单的 Refund Payment Fee 中文文案（#3427 起类型列统一退款、
      // 备注区分退的是哪一项）：类型格「退款 · 支付手续费」、方向
      // 支付手续费 → 发单方；退款合计此时已推进到 NZ$129.70（上一条
      // 用例 advanceRefunds() 之后全部退成功）。
      await page.setViewportSize(DESKTOP);
      await page.goto(`/operator/jobs/${cancelledJobId}/ledger`);
      const refundFeeRow = page
        .getByRole("table")
        .locator("tbody tr")
        .filter({ hasText: "支付手续费 → 发单方" });
      await expect(refundFeeRow).toHaveCount(1);
      await expect(refundFeeRow.locator("td").nth(1)).toHaveText(
        "退款 · 支付手续费",
      );
      await expect(refundFeeRow.locator("td").nth(2)).toHaveText("NZ$3.70");
      const refundedTotal = page
        .locator("main dt", { hasText: "退款合计" })
        .locator("xpath=following-sibling::dd");
      await expect(refundedTotal).toHaveText(nzd(12_000 + 600 + 370));

      // Variation 单的中文类型格（#3523）：首付行仍是「支付手续费」，
      // Variation 行是「Variation 支付手续费」，两行方向相同。
      await page.goto(`/operator/jobs/${variationJobId}/ledger`);
      const zhVariationFeeRows = page
        .getByRole("table")
        .locator("tbody tr")
        .filter({ hasText: "发单方 → 支付手续费" });
      await expect(zhVariationFeeRows).toHaveCount(2);
      await expect(zhVariationFeeRows.nth(0).locator("td").nth(1)).toHaveText(
        "支付手续费",
      );
      await expect(zhVariationFeeRows.nth(0).locator("td").nth(2)).toHaveText(
        "NZ$3.70",
      );
      await expect(zhVariationFeeRows.nth(1).locator("td").nth(1)).toHaveText(
        "Variation 支付手续费",
      );
      await expect(zhVariationFeeRows.nth(1).locator("td").nth(2)).toHaveText(
        "NZ$1.15",
      );
    },
  );

  // #3427 验收标准 3：财务打开一个全额退款且有 shortfall 的 Job
  // （NZ$120 单，合计 129.70）的流水页：Totals 的 Refunded 不含
  // shortfall、shortfall 单列、无服务费 / 手续费行，三条退款行 Type 都
  // 是 Refund 且备注各不相同。造数照 #2335 main-flow 的播种写法：取消
  // 产生三条退款分录（价格 12000 + 服务费 600 + 手续费 370，#2967），
  // 手工落网关退款——价格那笔退了 11900、剩 100 没退出去（终态差额
  // 记录），服务费 / 手续费两笔全额退成功。
  test(
    "财务：全额退款 + shortfall 的取消单，Totals 的 Refunded 不含差额、差额单列、无服务费 / 手续费行，三条退款行备注各不相同（#3427 验收标准 3）",
    async () => {
      const page = financePage;
      await page.setViewportSize(DESKTOP);

      const job = await publishE2eJob("requester-1", "E2E ledger shortfall job");
      await cancelE2eJob("requester-1", job.id);
      const entries = (await repo.listLedgerEntries()).filter(
        (e) => e.jobId === job.id,
      );
      const byMemo = (memo: string) => {
        const entry = entries.find((e) => e.memo === memo);
        if (entry === undefined) {
          throw new Error(`夹具缺少退款分录 ${memo}：${job.id}`);
        }
        return entry;
      };
      const priceEntry = byMemo("Refund Secured Amount");
      const feeEntry = byMemo("Refund Service Fee");
      const payfeeEntry = byMemo("Refund Payment Fee");
      const at = new Date();
      const seedSucceeded = async (
        entry: { id: string; amount: number },
        paymentIntentId: string,
        amount: number,
      ): Promise<void> => {
        const reference = `re_3427_${paymentIntentId}_${Date.now()}`;
        await repo.recordGatewayRefund({
          ledgerEntryId: entry.id,
          jobId: job.id,
          paymentIntentId,
          amount,
          reference,
          createdAt: at,
        });
        await repo.recordGatewayRefundEvent({
          refundId: reference,
          paymentIntentId,
          amount,
          origin: "platform",
          status: "succeeded",
          at,
        });
      };
      await seedSucceeded(priceEntry, "pi_3427_price", 11_900);
      await repo.recordGatewayRefundShortfall({
        ledgerEntryId: priceEntry.id,
        jobId: job.id,
        paymentIntentId: "pi_3427_price",
        entryAmount: 12_000,
        refundedAmount: 11_900,
        shortfall: 100,
      });
      await seedSucceeded(feeEntry, "pi_3427_fee", 600);
      await seedSucceeded(payfeeEntry, "pi_3427_payfee", 370);

      // en：三条退款行 Type 都是 Refund、备注各不相同（价格 / 服务费 /
      // 手续费），价格那笔状态格带已退与差额两段金额。
      // 前一个用例把偏好切成了中文，先切回英文（switchLang 自带跳转）。
      await switchLang(page, "en", `/operator/jobs/${job.id}/ledger`);
      const refundRows = page
        .getByRole("table")
        .locator("tbody tr")
        .filter({ hasText: "→ Requester" });
      await expect(refundRows).toHaveCount(3);
      await expect(refundRows.nth(0).locator("td").nth(1)).toHaveText(
        "Refund · Job Price",
      );
      await expect(refundRows.nth(1).locator("td").nth(1)).toHaveText(
        "Refund · Service Fee",
      );
      await expect(refundRows.nth(2).locator("td").nth(1)).toHaveText(
        "Refund · Payment Fee",
      );
      await expect(refundRows.nth(0).locator("td").nth(4)).toHaveText(
        "NZ$119.00 refunded · shortfall NZ$1.00",
      );
      // Totals：Refunded = 11900 + 600 + 370（不含差额 100）、差额单列
      // NZ$1.00、待派发行消失、服务费 / 手续费全额退回净额 0 不显示；
      // 四段之和 = 退款分录总额 12970（页面数字与库重算对齐）。
      const totals = await jobTotals(job.id);
      expect(totals.refunded).toBe(11_900 + 600 + 370);
      expect(totals.refundShortfall).toBe(100);
      expect(totals.refundProcessing).toBe(0);
      expect(totals.refundFailed).toBe(0);
      expect(totals.serviceFee).toBe(0);
      expect(totals.paymentFee).toBe(0);
      expect(
        totals.refunded +
          totals.refundProcessing +
          totals.refundShortfall +
          totals.refundFailed,
      ).toBe(12_000 + 600 + 370);
      const totalsCard = page
        .locator("main div.rounded-card")
        .filter({
          has: page.getByRole("heading", { name: "Totals", exact: true }),
        });
      await expect(
        await totalsRowCents(totalsCard, "Collected"),
      ).toBe(12_970);
      await expect(
        await totalsRowCents(totalsCard, "Refunded to requester"),
      ).toBe(11_900 + 600 + 370);
      await expect(
        await totalsRowCents(totalsCard, "Refund shortfall"),
      ).toBe(100);
      await expect(totalsCard).not.toContainText("Refund awaiting dispatch");
      await expect(totalsCard).not.toContainText("Platform Service Fee");
      await expect(totalsCard).not.toContainText("Payment Fee");

      // zh：差额行「未自动退回」、三条备注「退款 · 工单价格 / 服务费 /
      // 支付手续费」、退款合计 NZ$128.70（断言完切回英文）。
      await switchLang(page, "zh-CN", `/operator/jobs/${job.id}/ledger`);
      await expect(
        page.getByRole("heading", { name: "资金流水", exact: true }),
      ).toBeVisible();
      const zhRefundRows = page
        .getByRole("table")
        .locator("tbody tr")
        .filter({ hasText: "→ 发单方" });
      await expect(zhRefundRows).toHaveCount(3);
      await expect(zhRefundRows.nth(0).locator("td").nth(1)).toHaveText(
        "退款 · 工单价格",
      );
      await expect(zhRefundRows.nth(1).locator("td").nth(1)).toHaveText(
        "退款 · 平台服务费",
      );
      await expect(zhRefundRows.nth(2).locator("td").nth(1)).toHaveText(
        "退款 · 支付手续费",
      );
      const zhShortfallTotal = page
        .locator("main dt", { hasText: "未自动退回" })
        .locator("xpath=following-sibling::dd");
      await expect(zhShortfallTotal).toHaveText(nzd(100));
      const zhRefundedTotal = page
        .locator("main dt", { hasText: "退款合计" })
        .locator("xpath=following-sibling::dd");
      await expect(zhRefundedTotal).toHaveText(nzd(11_900 + 600 + 370));
      await switchLang(page, "en", `/operator/jobs/${job.id}/ledger`);
    },
  );

  // LEDG-022（#3661）+ 合计抵扣（#3716）：差额被网关外退回事件抵扣后的
  // 状态格——价格行差额被全额抵掉时只标「已在网关外退回」、不再出现
  // 「差额」；服务费行只被部分抵扣，三段「已退 · 已在网关外退回 · 差额」。
  // 合计同步抵扣：页面上抵掉的金额从 Refund shortfall 挪进
  // Refunded outside platform 单列。造数照 #3427 用例 + main-flow #3127
  // 的网关外事件写法：取消
  // 产生的三条退款分录共用付款记录上的同一个 PaymentIntent（原路径口径，
  // 三项合计一个 PI），外部退回按行序先抵价格行差额（抵完）、剩下的
  // 抵服务费行差额（部分）。PI 用付款记录里的真实值（回落带本单 id 的
  // 唯一值）——运营 loader 是整表读网关事件，写死 PI 会在重跑时把别单
  // 的外部退回算进来。
  test(
    "财务：差额已在网关外退回的行标注 Refunded outside the gateway，部分抵扣显示三段，合计拆出 Refunded outside platform（LEDG-022，#3661 与 #3716）",
    async () => {
      const page = financePage;
      await page.setViewportSize(DESKTOP);

      const job = await publishE2eJob(
        "requester-1",
        "E2E ledger external offset job",
      );
      await cancelE2eJob("requester-1", job.id);
      const entries = (await repo.listLedgerEntries()).filter(
        (e) => e.jobId === job.id,
      );
      const byMemo = (memo: string) => {
        const entry = entries.find((e) => e.memo === memo);
        if (entry === undefined) {
          throw new Error(`夹具缺少退款分录 ${memo}：${job.id}`);
        }
        return entry;
      };
      const priceEntry = byMemo("Refund Secured Amount");
      const feeEntry = byMemo("Refund Service Fee");
      const payfeeEntry = byMemo("Refund Payment Fee");
      const paymentIntentId =
        (await repo.getJobPayment(job.id))?.paymentIntentId ??
        `pi_ledg022_${job.id}`;
      const at = new Date();
      const seedShortfall = async (
        entry: { id: string; amount: number },
        suffix: string,
        refunded: number,
      ): Promise<void> => {
        const reference = `re_ledg022_${suffix}_${job.id}`;
        await repo.recordGatewayRefund({
          ledgerEntryId: entry.id,
          jobId: job.id,
          paymentIntentId,
          amount: refunded,
          reference,
          createdAt: at,
        });
        await repo.recordGatewayRefundEvent({
          refundId: reference,
          paymentIntentId,
          amount: refunded,
          origin: "platform",
          status: "succeeded",
          at,
        });
        await repo.recordGatewayRefundShortfall({
          ledgerEntryId: entry.id,
          jobId: job.id,
          paymentIntentId,
          entryAmount: entry.amount,
          refundedAmount: refunded,
          shortfall: entry.amount - refunded,
        });
      };
      // 价格 12000 退 11900（差额 100）；服务费 600 退 350（差额 250）；
      // 手续费 370 全额退成功（无差额行）。
      await seedShortfall(priceEntry, "price", 11_900);
      await seedShortfall(feeEntry, "fee", 350);
      const payfeeReference = `re_ledg022_payfee_${job.id}`;
      await repo.recordGatewayRefund({
        ledgerEntryId: payfeeEntry.id,
        jobId: job.id,
        paymentIntentId,
        amount: 370,
        reference: payfeeReference,
        createdAt: at,
      });
      await repo.recordGatewayRefundEvent({
        refundId: payfeeReference,
        paymentIntentId,
        amount: 370,
        origin: "platform",
        status: "succeeded",
        at,
      });
      // 网关外退回 200（同一 PI）：按行序先抵价格行差额 100（抵完），
      // 剩 100 抵服务费行差额 250（部分抵扣，剩 150）。
      await repo.recordGatewayRefundEvent({
        refundId: `re_ledg022_ext_${job.id}`,
        paymentIntentId,
        amount: 200,
        origin: "external",
        status: "succeeded",
        at,
      });

      // en：价格行只标 Refunded outside the gateway（无金额、无 shortfall
      // 字样），服务费行三段，手续费行照常 Refunded。
      await switchLang(page, "en", `/operator/jobs/${job.id}/ledger`);
      const refundRows = page
        .getByRole("table")
        .locator("tbody tr")
        .filter({ hasText: "→ Requester" });
      await expect(refundRows).toHaveCount(3);
      await expect(refundRows.nth(0).locator("td").nth(1)).toHaveText(
        "Refund · Job Price",
      );
      await expect(refundRows.nth(1).locator("td").nth(1)).toHaveText(
        "Refund · Service Fee",
      );
      await expect(refundRows.nth(2).locator("td").nth(1)).toHaveText(
        "Refund · Payment Fee",
      );
      await expect(refundRows.nth(0).locator("td").nth(4)).toHaveText(
        "Refunded outside the gateway",
      );
      await expect(refundRows.nth(1).locator("td").nth(4)).toHaveText(
        "NZ$3.50 refunded · NZ$1.00 refunded outside the gateway · shortfall NZ$1.50",
      );
      await expect(refundRows.nth(2).locator("td").nth(4)).toHaveText(
        "Refunded",
      );
      // 1440×900 整页截图（#3642 场景 3 的佐证，DPR 1 出图 1440 宽）。
      await screenshotIfFits(
        page,
        "Desktop 1440",
        { width: 1440, height: 900 },
        "test-results/operator-ledger-3661-external-offset-desktop-en.png",
      );
      // 库重算保持抵扣前口径：Refunded = 11900 + 350 + 370（不含网关外
      // 的 200）、差额合计仍是两行差额 350（页面把它拆成 网关外已退 200
      // + 剩余差额 150）。
      const totals = await jobTotals(job.id);
      expect(totals.refunded).toBe(11_900 + 350 + 370);
      expect(totals.refundShortfall).toBe(350);
      expect(totals.refundProcessing).toBe(0);
      expect(totals.refundFailed).toBe(0);
      const totalsCard = page
        .locator("main div.rounded-card")
        .filter({
          has: page.getByRole("heading", { name: "Totals", exact: true }),
        });
      await expect(
        await totalsRowCents(totalsCard, "Collected"),
      ).toBe(12_970);
      await expect(
        await totalsRowCents(totalsCard, "Refunded to requester"),
      ).toBe(11_900 + 350 + 370);
      // 页面合计（#3716）：网关外已退单列 200、差额只剩抵扣后余额 150，
      // 相加回到抵扣前的 350；已退 + 网关外已退 + 差额 = 退款分录总额
      // 12970。
      await expect(
        await totalsRowCents(totalsCard, "Refunded outside platform"),
      ).toBe(200);
      await expect(
        await totalsRowCents(totalsCard, "Refund shortfall"),
      ).toBe(150);

      // zh：价格行「已在网关外退回」、服务费行三段「已退 · 已在网关外
      // 退回 · 差额」、合计多一行「网关外已退」、差额只剩抵扣后余额
      // （断言完切回英文）。
      await switchLang(page, "zh-CN", `/operator/jobs/${job.id}/ledger`);
      await expect(
        page.getByRole("heading", { name: "资金流水", exact: true }),
      ).toBeVisible();
      const zhRefundRows = page
        .getByRole("table")
        .locator("tbody tr")
        .filter({ hasText: "→ 发单方" });
      await expect(zhRefundRows).toHaveCount(3);
      await expect(zhRefundRows.nth(0).locator("td").nth(4)).toHaveText(
        "已在网关外退回",
      );
      await expect(zhRefundRows.nth(1).locator("td").nth(4)).toHaveText(
        "已退 NZ$3.50 · 已在网关外退回 NZ$1.00 · 差额 NZ$1.50",
      );
      const zhOutsideTotal = page
        .locator("main dt", { hasText: "网关外已退" })
        .locator("xpath=following-sibling::dd");
      await expect(zhOutsideTotal).toHaveText(nzd(200));
      const zhShortfallTotal = page
        .locator("main dt", { hasText: "未自动退回" })
        .locator("xpath=following-sibling::dd");
      await expect(zhShortfallTotal).toHaveText(nzd(150));
      const zhRefundedTotal = page
        .locator("main dt", { hasText: "退款合计" })
        .locator("xpath=following-sibling::dd");
      await expect(zhRefundedTotal).toHaveText(nzd(11_900 + 350 + 370));
      await switchLang(page, "en", `/operator/jobs/${job.id}/ledger`);
    },
  );

  test(
    "普通 Operator：详情页没有资金流水入口，直连流水页 403（验收标准 2）",
    async ({ browser }) => {
      const context = await browser.newContext({ viewport: DESKTOP });
      const page = await context.newPage();
      test.setTimeout(LOGIN_SOON_TIMEOUT_MS); // 登录兜底要等 61 秒
      await loginSoon(page, GENERAL.phone, "/");

      await page.goto(`/operator/jobs/${paidJobId}`);
      await expect(page.getByRole("link", { name: "Funds ledger" })).toHaveCount(
        0,
      );
      // 直连也被页面自己的 loader 挡（ADR 0006：布局与页面 loader 并行，
      // 本页必须自己 requireOperator(request, "finance")）。
      const response = await page.goto(`/operator/jobs/${paidJobId}/ledger`);
      expect(response?.status()).toBe(403);

      await context.close();
    },
  );

  // #2999（票面 Browser check）：原路径网关退款 failed 的取消单，退款行
  // 状态列显示「退款失败」/ "Refund failed"，不再是「待派发」；succeeded
  // 的仍是「已退」。网关 failed 事件只有真实 Stripe webhook 才会来，写法照
  // main-flow 的 #2371：给 Refund Secured Amount 分录直接落一笔网关退款，
  // 再落一条事件。只断言这一行（另两条退款分录没有网关记录，可能被别的
  // 文件的 advanceRefunds() 推进，不碰）。
  test(
    "财务：原路径网关退款 failed 的退款行显示「退款失败」/ Refund failed，succeeded 的仍是「已退」（#2999）",
    async () => {
      const page = financePage;
      await page.setViewportSize(DESKTOP);

      const seedRefund = async (
        title: string,
        status: "failed" | "succeeded",
      ): Promise<string> => {
        const job = await publishE2eJob("requester-1", title);
        await cancelE2eJob("requester-1", job.id);
        const entry = (await repo.listLedgerEntries()).find(
          (e) => e.jobId === job.id && e.memo === "Refund Secured Amount",
        );
        if (entry === undefined) {
          throw new Error(`夹具缺少退款分录：${job.id}`);
        }
        const refundId = `re_e2e2999_${status}_${Date.now()}`;
        const at = new Date();
        await repo.recordGatewayRefund({
          ledgerEntryId: entry.id,
          jobId: job.id,
          paymentIntentId: "pi_e2e2999",
          amount: assertCents(entry.amount),
          reference: refundId,
          createdAt: at,
        });
        await repo.recordGatewayRefundEvent({
          refundId,
          paymentIntentId: "pi_e2e2999",
          amount: assertCents(entry.amount),
          origin: "platform",
          status,
          at,
        });
        return job.id;
      };
      const failedJobId = await seedRefund(
        "E2E ledger failed refund job",
        "failed",
      );
      const succeededJobId = await seedRefund(
        "E2E ledger succeeded refund job",
        "succeeded",
      );

      // 状态列是第 5 格；行按资金方向（托管 → 发单方）找，先断言唯一。
      const securedRefundRow = (direction: string) =>
        page.getByRole("table").locator("tbody tr").filter({
          hasText: direction,
        });

      // 中文：switchLang 等跳转加载完，再按标题等页面就绪。
      await switchLang(page, "zh-CN", `/operator/jobs/${failedJobId}/ledger`);
      await expect(
        page.getByRole("heading", { name: "资金流水", exact: true }),
      ).toBeVisible();
      const zhFailedRow = securedRefundRow("托管 → 发单方");
      await expect(zhFailedRow).toHaveCount(1);
      await expect(zhFailedRow.locator("td").nth(4)).toHaveText("退款失败");
      await expect(zhFailedRow.locator("td").nth(4)).not.toContainText(
        "待派发",
      );

      // 切英文：同一单元格是 Refund failed。
      await switchLang(page, "en", `/operator/jobs/${failedJobId}/ledger`);
      await expect(
        page.getByRole("heading", { name: "Funds ledger", exact: true }),
      ).toBeVisible();
      const enFailedRow = securedRefundRow("Secured (escrow) → Requester");
      await expect(enFailedRow).toHaveCount(1);
      await expect(enFailedRow.locator("td").nth(4)).toHaveText(
        "Refund failed",
      );

      // succeeded 的退款：中文状态列仍是「已退」。
      await switchLang(
        page,
        "zh-CN",
        `/operator/jobs/${succeededJobId}/ledger`,
      );
      await expect(
        page.getByRole("heading", { name: "资金流水", exact: true }),
      ).toBeVisible();
      const zhSucceededRow = securedRefundRow("托管 → 发单方");
      await expect(zhSucceededRow).toHaveCount(1);
      await expect(zhSucceededRow.locator("td").nth(4)).toHaveText("已退");
    },
  );

  // #3498（票面 Browser check）：有 Top-up 的单走分笔退款（#2042），其中
  // 一笔分笔 pending 时，运营流水这一行的已退只算 succeeded 的分笔、pending
  // 的金额进待派发；发单方详情页同一张单的已退金额与运营页相同、pending
  // 部分显示在 Refund processing。Top-up 在 e2e 里造不出来（加价要真实
  // 网关），写法照 refund-flow 的 #2090：取消后直接往价格分录落两笔分笔
  // ——首次付款那笔 succeeded、Top-up 那笔 pending（事件行按 reference
  // 关联）。服务费 / 手续费分录不落分笔，可能被别的文件的
  // advanceRefunds() 推进，只断言价格那一行。
  test(
    "财务与发单方：分笔退款一笔 pending 时，运营流水已退只算 succeeded 分笔、其余已派发等待 Stripe，与发单方详情页已退相等（#3498、REF-050）",
    async ({ browser }) => {
      const page = financePage;
      await page.setViewportSize(DESKTOP);

      const job = await publishE2eJob(
        "requester-1",
        "E2E ledger split refund pending job",
      );
      await cancelE2eJob("requester-1", job.id);
      const priceEntry = (await repo.listLedgerEntries()).find(
        (e) => e.jobId === job.id && e.memo === "Refund Secured Amount",
      );
      if (priceEntry === undefined) {
        throw new Error(`夹具缺少退款分录：${job.id}`);
      }
      const topUpShare = 4_000;
      const originalShare = priceEntry.amount - topUpShare;
      expect(originalShare).toBeGreaterThan(0);
      const at = new Date();
      const seedPart = async (
        paymentIntentId: string,
        amount: number,
        status: "succeeded" | "pending",
      ) => {
        const reference = `re_e2e3498_${priceEntry.id}_${paymentIntentId}`;
        await repo.recordGatewayRefundPart({
          ledgerEntryId: priceEntry.id,
          jobId: job.id,
          paymentIntentId,
          amount: assertCents(amount),
          reference,
          createdAt: at,
        });
        await repo.recordGatewayRefundEvent({
          refundId: reference,
          paymentIntentId,
          amount: assertCents(amount),
          origin: "platform",
          status,
          at,
        });
      };
      await seedPart(`pi_e2e3498_original_${job.id}`, originalShare, "succeeded");
      await seedPart(`pi_e2e3498_topup_${job.id}`, topUpShare, "pending");

      // 运营流水：价格退款行显示部分已退 + 已派发等待 Stripe（REF-050，
      // StatusCell 的 partialDispatched 分支），已退金额只等于 succeeded
      // 分笔，不再是「awaiting dispatch」。上一条用例停在中文界面，
      // 先切回英文。
      await switchLang(page, "en", `/operator/jobs/${job.id}/ledger`);
      await expect(
        page.getByRole("heading", { name: "Funds ledger", exact: true }),
      ).toBeVisible();
      const priceRefundRow = page
        .getByRole("table")
        .locator("tbody tr")
        .filter({ hasText: "Secured (escrow) → Requester" });
      await expect(priceRefundRow).toHaveCount(1);
      await expect(priceRefundRow.locator("td").nth(4)).toHaveText(
        `${nzd(originalShare)} refunded · ${nzd(topUpShare)} dispatched, awaiting Stripe`,
      );
      await fullPageScreenshot(
        page,
        "test-results/operator-ledger-3498-split-pending-desktop-en.png",
      );

      // 发单方详情页：Refunded 区的 Job price 与运营页已退相等，pending
      // 部分在 Refund processing 区。
      const requesterContext = await browser.newContext({ viewport: DESKTOP });
      try {
        const requesterPage = await requesterContext.newPage();
        test.setTimeout(LOGIN_SOON_TIMEOUT_MS); // 登录兜底要等 61 秒
        await loginSoon(requesterPage, "+64210000001", `/requester/jobs/${job.id}`);
        const refundedCard = requesterPage
          .getByRole("heading", { name: "Refunded", exact: true })
          .locator("..");
        await expect(
          refundedCard.getByText("Job price", { exact: true }).locator(".."),
        ).toContainText(nzd(originalShare));
        const processingCard = requesterPage
          .getByRole("heading", { name: "Refund processing", exact: true })
          .locator("..");
        await expect(
          processingCard.getByText("Job price", { exact: true }).locator(".."),
        ).toContainText(nzd(topUpShare));
        await fullPageScreenshot(
          requesterPage,
          "test-results/operator-ledger-3498-requester-detail-desktop-en.png",
        );
      } finally {
        await requesterContext.close();
      }
    },
  );

  // #3699（REF-050 票面 Browser check）：取消单三条退款分录都走原路径
  // 网关退款且状态 pending（已派发到 Stripe、等确认）。运营流水三行状态
  // 都是「Dispatched, awaiting Stripe」、不再是「Awaiting dispatch」；
  // 合计区单列「已派发等待 Stripe」= 三笔 pending 金额之和，「Refund
  // awaiting dispatch」不出现；zh-CN 同一行「已派发，等待 Stripe」，页面
  // 不含「待派发」。
  test(
    "财务：退款已派发到网关（pending）时，运营流水行显示已派发等待 Stripe、合计单列已派发、无待派发（#3699，REF-050）",
    async () => {
      const page = financePage;
      await page.setViewportSize(DESKTOP);

      const job = await publishE2eJob(
        "requester-1",
        "E2E ledger dispatched refund job",
      );
      await cancelE2eJob("requester-1", job.id);
      const refundEntries = (await repo.listLedgerEntries()).filter(
        (e) => e.jobId === job.id && e.to.startsWith("REQUESTER:"),
      );
      expect(refundEntries).toHaveLength(3);
      const at = new Date();
      for (const entry of refundEntries) {
        const paymentIntentId = `pi_e2e3699_${job.id}`;
        const reference = `re_e2e3699_${entry.id}`;
        await repo.recordGatewayRefund({
          ledgerEntryId: entry.id,
          jobId: job.id,
          paymentIntentId,
          amount: entry.amount,
          reference,
          createdAt: at,
        });
        await repo.recordGatewayRefundEvent({
          refundId: reference,
          paymentIntentId,
          amount: entry.amount,
          origin: "platform",
          status: "pending",
          at,
        });
      }
      const dispatchedTotal = refundEntries.reduce(
        (sum, e) => sum + e.amount,
        0,
      );
      const totals = await jobTotals(job.id);
      expect(totals.refundDispatched).toBe(dispatchedTotal);
      expect(totals.refundProcessing).toBe(0);
      expect(totals.refunded).toBe(0);

      // en：三条退款行状态格都是已派发等待 Stripe（先断言行存在且数量
      // 确定，再做否定断言）。
      await switchLang(page, "en", `/operator/jobs/${job.id}/ledger`);
      await expect(
        page.getByRole("heading", { name: "Funds ledger", exact: true }),
      ).toBeVisible();
      const refundRows = page
        .getByRole("table")
        .locator("tbody tr")
        .filter({ hasText: "→ Requester" });
      await expect(refundRows).toHaveCount(3);
      for (let i = 0; i < 3; i++) {
        await expect(refundRows.nth(i).locator("td").nth(4)).toHaveText(
          "Dispatched, awaiting Stripe",
        );
      }
      await expect(page.getByRole("table")).not.toContainText(
        /awaiting dispatch/i,
      );
      const totalsCard = page
        .locator("main div.rounded-card")
        .filter({
          has: page.getByRole("heading", { name: "Totals", exact: true }),
        });
      await expect(totalsCard).toBeVisible();
      expect(
        await totalsRowCents(totalsCard, "Refund dispatched, awaiting Stripe"),
      ).toBe(dispatchedTotal);
      expect(
        await totalsRowCents(totalsCard, "Refunded to requester"),
      ).toBe(0);
      await expect(totalsCard).not.toContainText("Refund awaiting dispatch");
      await fullPageScreenshot(
        page,
        "test-results/operator-ledger-3699-dispatched-desktop-en.png",
      );

      // zh-CN：同一批行显示「已派发，等待 Stripe」、合计「已派发等待
      // Stripe」，页面不含「待派发」（断言完切回英文）。
      await switchLang(page, "zh-CN", `/operator/jobs/${job.id}/ledger`);
      await expect(
        page.getByRole("heading", { name: "资金流水", exact: true }),
      ).toBeVisible();
      const zhRefundRows = page
        .getByRole("table")
        .locator("tbody tr")
        .filter({ hasText: "→ 发单方" });
      await expect(zhRefundRows).toHaveCount(3);
      for (let i = 0; i < 3; i++) {
        await expect(zhRefundRows.nth(i).locator("td").nth(4)).toHaveText(
          "已派发，等待 Stripe",
        );
      }
      const zhTotalsCard = page
        .locator("main div.rounded-card")
        .filter({
          has: page.getByRole("heading", { name: "合计", exact: true }),
        });
      await expect(zhTotalsCard).toBeVisible();
      expect(await totalsRowCents(zhTotalsCard, "已派发等待 Stripe")).toBe(
        dispatchedTotal,
      );
      await expect(page.locator("main")).not.toContainText("待派发");
      await fullPageScreenshot(
        page,
        "test-results/operator-ledger-3699-dispatched-desktop-zh.png",
      );
      await switchLang(page, "en", `/operator/jobs/${job.id}/ledger`);
    },
  );

  test.afterAll(async () => {
    await financeContext?.close();
  });
});
