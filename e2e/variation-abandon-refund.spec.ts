// 开始前放弃退 Variation 后改派验收的走通场景 e2e（#3051，#3015 拆 4/4）：
// A1 抢单并签到 → 提出 Variation、发单方批准并付款 → A1 在 Time Window
// 开始前放弃 → 发单方从导航「My jobs」进详情，「Variation refunds」卡
// 三项与合计 → 财务运营从导航「Jobs」进详情，事件记录的「Abandoned」行
// 带同样三项与合计 → A2 抢单、签到、提交并被验收 → 账本
// `SECURED:<jobId>` 净额归 0，四方（手算 / 页面 / 账本 / 资金流水）一致；
// 发单方退款卡与运营放弃事件在 iPhone 15（393×852，DPR 3）、Pixel 8
//（412×915，DPR 2.625）各截一张，评论到 #3015。
//
// 金额口径（#3048/#3049/#3050 同场景）：Variation 追加 3000，初始全局
// 费率（Service Fee 5% + $0、支付手续费 2.7% + $0.30，#2883）下追加
// Service Fee 150、追加支付手续费 (3000+150)×2.7% = 85 → 加 30 = 115，
// 合计 3265。Variation 批准只把三项托进 SECURED / FEE / PAYMENT_FEE，
// 不改 job.price；开始前放弃把三项原路退回发单方，Job 回 open 后追加
// 金额不进新 Assignment 的价格（#3048），所以 A2 重新抢单、验收只按
// 原始价格 12000 付给 Worker——SECURED 净额 +12000 +3000 −3000 −12000
// = 0。资金流水的「Platform Service Fee」「Payment Fee」是毛流入（含
// A1 的追加费、未扣退款），平衡式要减掉已退的 150 / 115。
//
// 费率：本文件按字母序排在 fee-rates-*（在收尾恢复初始费率）之后跑，
// 开头先断言当前生效费率（effectiveFeeRates）等于 DEFAULT_FEE_RATES
// ——被污染时直接失败，不按脏费率出数（写法同
// price-change-cancel-refund）。
//
// 收款与派发：Variation 批准的补付由 e2e 夹具 withInstantPayment 即时
// 到账（flow.ts 的 approveVariationE2e，不需要 confirmTopUp），退款
// 派发由测试进程调 advanceRefunds()（Stripe 桩回 succeeded）。放弃扣
// Reliability：A1 与 A2 都用本轮 RUN_KEY 生成的新号（复制
// operator-job-events 的写法，重跑不把同一账号逼进暂停期），发单方与
// 财务 Operator 同样专用号、不用共享的 requester-1；发码 60 秒限频，
// 每个账号整场只登录一次，换机型用 storageState 开新 context。
import {
  expect,
  test,
  type Browser,
  type BrowserContext,
  type Locator,
  type Page,
  type TestInfo,
} from "@playwright/test";

import {
  ABANDONMENT_VARIATION_MEMO,
  ABANDONMENT_VARIATION_PAYMENT_FEE_MEMO,
  ABANDONMENT_VARIATION_SERVICE_FEE_MEMO,
} from "../app/core/abandonment-variation-refund";
import { serviceFeeFor } from "../app/core/category";
import { DEFAULT_FEE_RATES, effectiveFeeRates } from "../app/core/fee-rates";
import { balances, type LedgerEntry } from "../app/core/ledger";
import { PAYMENT_FEE_ACCOUNT, paymentFeeFor } from "../app/core/payment-fee";
import type {
  Job,
  OperatorPermission,
  User,
  UserRole,
} from "../app/core/ports";

import { advanceRefunds, repo } from "./support/db";
import {
  abandon,
  acceptAssignment,
  approveVariationE2e,
  cancelE2eJob,
  grabAndCheckIn,
  proposeVariation,
  publishE2eJob,
  submitEvidence,
} from "./support/flow";
import { pngSize } from "./support/job-map";
import { loginSoon } from "./support/login";

/** 本轮跑次键：放弃扣 Reliability 的 Worker 与全部账号都用它生成专用号
 *（写法同 operator-job-events）。 */
const RUN_KEY = Date.now().toString(36);
const PHONE_SUFFIX = (parseInt(RUN_KEY, 36) % 1_000_000)
  .toString()
  .padStart(6, "0");
// 号段 …41–…44 本文件专用（其它 spec 用到 …02/03/28–35 等号段）。
const REQUESTER_PHONE = `+64210041${PHONE_SUFFIX}`;
const FINANCE_PHONE = `+64210042${PHONE_SUFFIX}`;
const WORKER_A_PHONE = `+64210043${PHONE_SUFFIX}`;
const WORKER_B_PHONE = `+64210044${PHONE_SUFFIX}`;
// 标题带本轮键：两个角色的列表里点进详情时链接名唯一（重跑会留下
// 同名旧单）。
const JOB_TITLE = `E2E variation abandon refund walk ${RUN_KEY}`;

const FIRST_PRICE = 12_000;
const VARIATION_CENTS = 3_000;

/** 票面指定的两台手机（写法同 refund-pending-confirm）。 */
type Viewport = { width: number; height: number };
const DESKTOP: Viewport = { width: 1280, height: 800 };
const DEVICES = [
  { key: "iphone15", viewport: { width: 393, height: 852 }, dpr: 3 },
  { key: "pixel8", viewport: { width: 412, height: 915 }, dpr: 2.625 },
] as const;

/** 金额在界面上的文案（Money 组件：NZ$ 加两位小数，zh-CN 同格式）。 */
function nzd(cents: number): string {
  return `NZ$${(cents / 100).toFixed(2)}`;
}

/** 当前（及 10 分钟内）生效的全局费率等于初始值。排期只追加，fee-rates-*
 * 收尾是追加一条初始值来恢复，所以表里会留历史行，只能按生效值判断。 */
async function expectInitialFeeRates(): Promise<void> {
  const schedules = await repo.listFeeRateSchedules();
  const now = Date.now();
  expect(effectiveFeeRates(schedules, new Date(now))).toEqual(
    DEFAULT_FEE_RATES,
  );
  expect(effectiveFeeRates(schedules, new Date(now + 600_000))).toEqual(
    DEFAULT_FEE_RATES,
  );
}

/** 本 Job 的分录里 memo 对应的那条（先断言恰好一条）：三条放弃退款的
 * memo 是新字符串、精确唯一（#3048），按 memo 直接取。 */
function refundEntryOf(
  entries: readonly LedgerEntry[],
  memo: string,
): LedgerEntry {
  const matches = entries.filter((entry) => entry.memo === memo);
  expect(matches).toHaveLength(1);
  const entry = matches[0];
  if (entry === undefined) {
    throw new Error(`没有 memo 为 ${memo} 的退款分录`);
  }
  return entry;
}

/** 建号先按手机号查重（worker 重启会让同一用例对同一个共享库重跑，
 * 直接插会撞 users 手机号唯一约束，写法同 operator-job-events）。 */
async function ensureUser(input: {
  id?: string;
  phone: string;
  role: UserRole;
  operatorPermission?: OperatorPermission;
  displayName?: string;
}): Promise<User> {
  const existing = await repo.getUserByPhone(input.phone);
  if (existing !== undefined) {
    return existing;
  }
  return repo.createUser(input);
}

/** 每个账号整场只登录一次：登录后存 storageState 给换视口的 context 用
 *（写法同 operator-job-events）。 */
async function loginAndSaveState(
  browser: Browser,
  phone: string,
  redirectTo: string,
): Promise<Awaited<ReturnType<BrowserContext["storageState"]>>> {
  const context = await browser.newContext({ viewport: DEVICES[0].viewport });
  try {
    const page = await context.newPage();
    await loginSoon(page, phone, redirectTo);
    return await context.storageState();
  } finally {
    await context.close();
  }
}

/** 用 storageState 开一个指定机型 / 缩放的 context，用完关掉（写法同
 * operator-job-events）。 */
async function withContext<T>(
  browser: Browser,
  options: {
    viewport: Viewport;
    storageState: Awaited<
      ReturnType<BrowserContext["storageState"]>
    >;
    deviceScaleFactor?: number;
  },
  run: (page: Page) => Promise<T>,
): Promise<T> {
  const context = await browser.newContext({
    viewport: options.viewport,
    storageState: options.storageState,
    ...(options.deviceScaleFactor !== undefined
      ? { deviceScaleFactor: options.deviceScaleFactor }
      : {}),
  });
  try {
    const page = await context.newPage();
    return await run(page);
  } finally {
    await context.close();
  }
}

/** 手机视口截图（写法同 refund-pending-confirm 的 takeShot）：出图尺寸 =
 *  视口 × DPR，存 test-results 并挂成附件。focus 是要突出的元素；
 *  alsoVisible 是页头标题，先滚到顶再确认 focus 也在视口里。 */
async function takeShot(
  testInfo: TestInfo,
  name: string,
  page: Page,
  viewport: Viewport,
  dpr: number,
  focus: Locator,
  alsoVisible: Locator[],
): Promise<void> {
  const file = testInfo.outputPath(name);
  // 页面滚动在内层容器里（window.scrollY 恒为 0），用 scrollIntoView 让
  // 浏览器滚动最近的可滚动祖先（写法同 refund-pending-confirm）。
  if (alsoVisible.length > 0) {
    await alsoVisible[0].evaluate((el) =>
      el.scrollIntoView({ block: "start", inline: "nearest" }),
    );
  }
  await focus.scrollIntoViewIfNeeded();
  for (const locator of [focus, ...alsoVisible]) {
    await expect(locator).toBeInViewport();
  }
  await page.screenshot({ path: file });
  const size = await pngSize(file);
  expect(size.width, name).toBe(Math.round(viewport.width * dpr));
  expect(size.height, name).toBe(Math.round(viewport.height * dpr));
  await testInfo.attach(name.replace(/\.png$/, ""), {
    path: file,
    contentType: "image/png",
  });
}

/** 发单方从导航进 Job 详情：角色首页点「My jobs」到列表页，再点这张单
 * 的标题链接（写法同 refund-pending-confirm 的 openJobDetailFromMyJobs）。
 * 导航两套（shell-requester）：桌面顶栏「Requester main navigation」里叫
 * 「My jobs」（hidden md:flex），手机底部标签栏「Requester mobile
 * navigation」里同一项改叫「Jobs」（md:hidden）——用可见的那份。列表在
 * 桌面是表格、手机是卡片，标题链接同样只认可见的那份。 */
async function openRequesterJobDetailFromMyJobs(
  page: Page,
  job: Job,
): Promise<void> {
  await page.goto("/");
  const navLink = page
    .getByRole("navigation", {
      name: /^Requester (main|mobile) navigation$/,
    })
    .getByRole("link", { name: /^(My jobs|Jobs)$/ })
    .filter({ visible: true });
  await expect(navLink).toHaveCount(1);
  await navLink.click();
  await expect(page).toHaveURL(/\/requester\/jobs$/);
  const titleLink = page
    .getByRole("link", { name: job.title, exact: true })
    .filter({ visible: true });
  await expect(titleLink).toHaveCount(1);
  await titleLink.click();
  await expect(page).toHaveURL(new RegExp(`/requester/jobs/${job.id}$`));
  await expect(page.getByRole("heading", { name: job.title })).toBeVisible();
}

/** 财务运营从导航进 Job 详情：角色首页点「Jobs」到列表页，再点这张单
 * 的标题链接（导航项与页头标题同名，断言限定在 navigation 范围内，
 * 写法同 main-flow 的 #840 用例）。运营侧栏是单 nav（shell-operator），
 * 窄屏（lg 以下）收起成浮层，先点 ☰ 展开（写法同 fee-rates-walkthrough
 * 的 expandSidebar）；宽屏没有「Expand sidebar」按钮。 */
async function openOperatorJobDetailFromJobs(
  page: Page,
  job: Job,
): Promise<void> {
  await page.goto("/");
  const expand = page.getByRole("button", {
    name: "Expand sidebar",
    exact: true,
  });
  if ((await expand.count()) > 0) {
    await expand.click();
    await expect(
      page.getByRole("button", { name: "Collapse sidebar", exact: true }),
    ).toHaveCount(1);
  }
  const navLink = page
    .getByRole("navigation", { name: "Operator main navigation" })
    .getByRole("link", { name: "Jobs", exact: true })
    .filter({ visible: true });
  await expect(navLink).toHaveCount(1);
  await navLink.click();
  await expect(page).toHaveURL(/\/operator\/jobs$/);
  const titleLink = page
    .getByRole("link", { name: job.title, exact: true })
    .filter({ visible: true });
  await expect(titleLink).toHaveCount(1);
  await titleLink.click();
  await expect(page).toHaveURL(new RegExp(`/operator/jobs/${job.id}$`));
  await expect(
    page.getByRole("heading", { level: 1, name: job.title }),
  ).toBeVisible();
}

/** 发单方「Variation refunds」卡：三行加合计的金额（= 手算）与各行
 * 状态（派发前 Refund processing、派发后 Refunded），返回卡片定位器
 *（截图用）。行定位照 main-flow #3049 用例的 cardRow。 */
async function expectVariationRefundCard(
  page: Page,
  amounts: {
    amount: number;
    serviceFee: number;
    paymentFee: number;
    total: number;
  },
  status: "processing" | "refunded",
): Promise<Locator> {
  const heading = page.getByRole("heading", {
    name: "Variation refunds",
    exact: true,
  });
  await expect(heading).toHaveCount(1);
  const card = heading.locator("..");
  const cardRow = (label: string) =>
    card.getByText(label, { exact: true }).locator("..");
  const rows = [
    ["Variation amount", amounts.amount],
    ["Variation Service Fee", amounts.serviceFee],
    ["Variation Payment Fee", amounts.paymentFee],
    ["Refund total", amounts.total],
  ] as const;
  for (const [label, cents] of rows) {
    const row = cardRow(label);
    await expect(row).toHaveCount(1);
    await expect(row).toContainText(nzd(cents));
    if (label !== "Refund total") {
      if (status === "processing") {
        await expect(row).toContainText("Refund processing");
      } else {
        // 正例在先（Refunded 已出现），否定断言才不空过（#1101）。
        await expect(row).toContainText("Refunded");
        await expect(row).not.toContainText("Refund processing");
      }
    }
  }
  return card;
}

/** 运营 Job 详情「Events」区块的放弃行（桌面是表格、手机是 ul 列表，
 * 断言各自那份）：详情列整格 = 分档 · 三项 · 合计（#3050 的文案）。 */
function abandonedDetailText(input: {
  amount: number;
  serviceFee: number;
  paymentFee: number;
  total: number;
}): string {
  return [
    "Less than 24 hours before the time window",
    `Variation amount refund ${nzd(input.amount)}`,
    `Variation Service Fee refund ${nzd(input.serviceFee)}`,
    `Variation Payment Fee refund ${nzd(input.paymentFee)}`,
    `Total refund ${nzd(input.total)}`,
  ].join(" · ");
}

async function expectDesktopAbandonedRow(
  page: Page,
  workerName: string,
  detail: string,
): Promise<void> {
  const section = page
    .getByRole("heading", { level: 2, name: "Events", exact: true })
    .locator("..");
  await expect(section).toHaveCount(1);
  // 桌面视口只显示表格（窄屏那份 ul md:hidden），只认可见行（写法同
  // operator-job-events 的 #3050 用例）。
  const row = section
    .locator("tbody tr")
    .filter({ visible: true })
    .filter({
      has: page.locator("td:nth-child(1)", { hasText: /^Abandoned$/ }),
    });
  await expect(row).toHaveCount(1);
  await expect(row.locator("td:nth-child(3)")).toContainText(workerName);
  await expect(row.locator("td:nth-child(4)")).toHaveText(detail);
}

/** 资金流水 Totals 卡里 dt 为 label 的那项金额，读出并解析回分（定位
 * 照 price-change-cancel-refund 的 totalOf）。 */
async function totalCentsOf(page: Page, label: string): Promise<number> {
  const dd = page
    .locator("dt", { hasText: new RegExp(`^${label}$`) })
    .locator("xpath=following-sibling::dd[1]");
  await expect(dd).toHaveText(/^NZ\$[0-9]+\.[0-9]{2}$/);
  const text = (await dd.textContent()) ?? "";
  const match = text.match(/^NZ\$([0-9]+)\.([0-9]{2})$/);
  if (match === null) {
    throw new Error(`资金流水合计「${label}」不是金额文案：${text}`);
  }
  return Number(match[1]) * 100 + Number(match[2]);
}

test("场景：A1 开始前放弃退 Variation 后改派 A2 验收，退款卡 = 退款分录 = 手算 = 资金流水、SECURED 归零，两机型截图（#3051、#3015）", async ({
  browser,
}, testInfo) => {
  test.setTimeout(300_000);
  await expectInitialFeeRates();

  const requester = await ensureUser({
    id: `requester-3051-${RUN_KEY}`,
    phone: REQUESTER_PHONE,
    role: "requester",
    displayName: "E2E Requester 3051",
  });
  const workerA = await ensureUser({
    id: `worker-3051a-${RUN_KEY}`,
    phone: WORKER_A_PHONE,
    role: "worker",
    displayName: `E2E Worker 3051A ${RUN_KEY}`,
  });
  const workerB = await ensureUser({
    id: `worker-3051b-${RUN_KEY}`,
    phone: WORKER_B_PHONE,
    role: "worker",
    displayName: `E2E Worker 3051B ${RUN_KEY}`,
  });
  await ensureUser({
    id: `operator-3051-${RUN_KEY}`,
    phone: FINANCE_PHONE,
    role: "operator",
    operatorPermission: "finance",
  });

  // 手算三项（费率在批准那一刻按生效值定下，ADR 0018；上面的
  // expectInitialFeeRates 保证生效值就是默认值）。先钉住数字：费率
  // 漂移时这里先红，别让对账口径悄悄变化。
  const serviceFee = serviceFeeFor(VARIATION_CENTS, DEFAULT_FEE_RATES.serviceFee);
  const paymentFee = paymentFeeFor(
    VARIATION_CENTS + serviceFee,
    DEFAULT_FEE_RATES.paymentFee,
  );
  const refundTotal = VARIATION_CENTS + serviceFee + paymentFee;
  expect([serviceFee, paymentFee, refundTotal]).toEqual([150, 115, 3265]);
  const cardAmounts = {
    amount: VARIATION_CENTS,
    serviceFee,
    paymentFee,
    total: refundTotal,
  };
  const detail = abandonedDetailText(cardAmounts);

  let jobId: string | undefined;
  try {
    const job = await publishE2eJob(requester.id, JOB_TITLE);
    jobId = job.id;

    // ---- A1：抢单 → 签到（helper 把窗口挪到 30 分钟后，放弃落在
    // 「不足 24 小时」档）→ 提 Variation → 批准并付款 → 开始前放弃 ----
    const a1 = await grabAndCheckIn(workerA.id, job.id);
    await proposeVariation(workerA.id, a1.id, {
      amount: VARIATION_CENTS,
      note: "Extra timber for the fence repair",
    });
    const approved = await approveVariationE2e(requester.id, a1.id);
    expect(approved.status).toBe("checkedIn");
    const abandonedA1 = await abandon(workerA.id, a1.id);
    expect(abandonedA1.status).toBe("withdrawn");
    expect(abandonedA1.abandonedAt).toBeInstanceOf(Date);

    // ---- 账本（第 3 方）：三条退款分录，金额 = 手算，三条 at 都等于
    // abandonedAt（#3048 与 Job 回 open 同一事务）----
    const jobEntries = (await repo.listLedgerEntries()).filter(
      (entry) => entry.jobId === job.id,
    );
    const securedRefund = refundEntryOf(jobEntries, ABANDONMENT_VARIATION_MEMO);
    const feeRefund = refundEntryOf(
      jobEntries,
      ABANDONMENT_VARIATION_SERVICE_FEE_MEMO,
    );
    const paymentFeeRefund = refundEntryOf(
      jobEntries,
      ABANDONMENT_VARIATION_PAYMENT_FEE_MEMO,
    );
    expect(securedRefund.amount).toBe(VARIATION_CENTS);
    expect(securedRefund.from).toBe(`SECURED:${job.id}`);
    expect(feeRefund.amount).toBe(serviceFee);
    expect(feeRefund.from).toBe("FEE");
    expect(paymentFeeRefund.amount).toBe(paymentFee);
    expect(paymentFeeRefund.from).toBe(PAYMENT_FEE_ACCOUNT);
    for (const entry of [securedRefund, feeRefund, paymentFeeRefund]) {
      expect(entry.to).toBe(`REQUESTER:${requester.id}`);
      expect(entry.at.getTime()).toBe(abandonedA1.abandonedAt!.getTime());
    }

    // ---- 发单方（第 2 方）：导航「My jobs」→ 详情：退款卡三行 + 合计
    // = 手算，派发前各行「Refund processing」----
    const requesterState = await loginAndSaveState(
      browser,
      REQUESTER_PHONE,
      "/",
    );
    await withContext(
      browser,
      { viewport: DESKTOP, storageState: requesterState },
      async (page) => {
        await openRequesterJobDetailFromMyJobs(page, job);
        await expectVariationRefundCard(page, cardAmounts, "processing");
      },
    );

    // ---- 派发（Stripe 桩回 succeeded）：各行翻「Refunded」，金额不变 ----
    await advanceRefunds();
    await withContext(
      browser,
      { viewport: DESKTOP, storageState: requesterState },
      async (page) => {
        await openRequesterJobDetailFromMyJobs(page, job);
        await expectVariationRefundCard(page, cardAmounts, "refunded");
      },
    );

    // ---- 运营（第 2 方）：导航「Jobs」→ 详情：放弃行详情 = 退款卡
    // 合计口径的三项与合计 ----
    const operatorState = await loginAndSaveState(browser, FINANCE_PHONE, "/");
    await withContext(
      browser,
      { viewport: DESKTOP, storageState: operatorState },
      async (page) => {
        await openOperatorJobDetailFromJobs(page, job);
        await expectDesktopAbandonedRow(page, workerA.displayName!, detail);
      },
    );

    // ---- A2：抢单 → 签到 → 提交 → 发单方验收 ----
    const a2 = await grabAndCheckIn(workerB.id, job.id);
    await submitEvidence(workerB.id, a2.id);
    await acceptAssignment(requester.id, a2.id);

    // ---- 账本：SECURED:<jobId> 净额归 0。收款 12000 + 补付 3000 −
    // 退款 3000 − A2 验收 12000（追加金额已随放弃退回，不进新
    // Assignment 的价格）。碰 SECURED 的分录恰好 4 条，防止净额在分录
    // 缺失时碰巧为 0（少一条退款或收款 SECURED 都不会归 0，但要防
    // 「查错单 → 空表 → 0」的假通过）。
    const entriesAfterAccept = (await repo.listLedgerEntries()).filter(
      (entry) => entry.jobId === job.id,
    );
    const securedEntries = entriesAfterAccept.filter(
      (entry) =>
        entry.from === `SECURED:${job.id}` || entry.to === `SECURED:${job.id}`,
    );
    expect(securedEntries).toHaveLength(4);
    expect(balances(entriesAfterAccept).get(`SECURED:${job.id}`)).toBe(0);
    // 验收付给 A2 的是原始价格：分录 SECURED → PAYABLE:<A2> 恰好一条。
    const payables = entriesAfterAccept.filter(
      (entry) => entry.to === `PAYABLE:${workerB.id}`,
    );
    expect(payables).toHaveLength(1);
    expect(payables[0]?.from).toBe(`SECURED:${job.id}`);
    expect(payables[0]?.amount).toBe(FIRST_PRICE);

    // ---- 运营资金流水（第 4 方）：Job 详情 →「Funds ledger」（只有
    // 财务看得到）：退款合计 = 手算（追加费的退款已派发成功，计入已退）；
    // 平衡式用 #3427 的净额口径——服务费 / 手续费合计是净额，两笔追加费
    // 都全额退回后各剩首付款那份。预付合计 12970（12000 + 600 + 370）+
    // 补付 3265 = 16235。
    await withContext(
      browser,
      { viewport: DESKTOP, storageState: operatorState },
      async (page) => {
        await openOperatorJobDetailFromJobs(page, job);
        const ledgerLink = page.getByRole("link", { name: "Funds ledger" });
        await expect(ledgerLink).toHaveCount(1);
        await ledgerLink.click();
        await expect(page).toHaveURL(
          new RegExp(`/operator/jobs/${job.id}/ledger$`),
        );
        const collected = await totalCentsOf(page, "Collected");
        const refunded = await totalCentsOf(page, "Refunded to requester");
        const paidToWorker = await totalCentsOf(page, "Paid to workers");
        const serviceFeeNet = await totalCentsOf(
          page,
          "Platform Service Fee",
        );
        const paymentFeeNet = await totalCentsOf(page, "Payment Fee");
        expect(refunded).toBe(refundTotal);
        expect(collected).toBe(FIRST_PRICE + 600 + 370 + refundTotal);
        expect(paidToWorker).toBe(FIRST_PRICE);
        expect(collected).toBe(
          refunded + paidToWorker + serviceFeeNet + paymentFeeNet,
        );

        // 三条放弃退款行的类型格（#3660）：各自独立类型键文案，不再
        // 统一显示 Refund；退款已派发成功，状态格照常显示 Refunded。
        const refundRows = page
          .getByRole("table")
          .locator("tbody tr")
          .filter({ hasText: "→ Requester" });
        await expect(refundRows).toHaveCount(3);
        for (const [label, amount] of [
          ["Variation refund", nzd(VARIATION_CENTS)],
          ["Variation Service Fee refund", nzd(serviceFee)],
          ["Variation Payment Fee refund", nzd(paymentFee)],
        ] as const) {
          const row = refundRows.filter({ hasText: label });
          await expect(row).toHaveCount(1);
          await expect(row.locator("td").nth(1)).toHaveText(label);
          await expect(row).toContainText(amount);
          await expect(row).toContainText("Refunded");
        }
        // 合计 heading 的可访问名仍是「Totals」（「Net」标注在 heading
        // 外面，#3660）。
        await expect(
          page.getByRole("heading", { name: "Totals", exact: true }),
        ).toHaveCount(1);
        await expect(page.getByText("Net", { exact: true })).toHaveCount(1);

        // 1440×900 运营流水截图（#3660 验收标准 3）：视口整页一张，
        // 出图尺寸即 1440×900，存 test-results 并挂附件；滚到底让退款
        // 行与合计同框（页面在内层容器里滚，写法同 takeShot）。
        await page.setViewportSize({ width: 1440, height: 900 });
        await page
          .getByRole("heading", { name: "Totals", exact: true })
          .evaluate((el) =>
            el.scrollIntoView({ block: "end", inline: "nearest" }),
          );
        const shot = testInfo.outputPath(
          "operator-ledger-3660-1440x900-en.png",
        );
        await page.screenshot({ path: shot });
        const shotSize = await pngSize(shot);
        expect(shotSize.width).toBe(1440);
        expect(shotSize.height).toBe(900);
        await testInfo.attach("operator-ledger-3660-1440x900-en", {
          path: shot,
          contentType: "image/png",
        });
      },
    );

    // ---- 两机型截图：发单方退款卡与运营放弃行，存 test-results 并挂
    // 附件（按机型命名）；交付时复制进 docs/baselines/3051-*.png，路径
    // 已在 #3015 评论引用 ----
    for (const device of DEVICES) {
      await withContext(
        browser,
        {
          viewport: device.viewport,
          storageState: requesterState,
          deviceScaleFactor: device.dpr,
        },
        async (page) => {
          await openRequesterJobDetailFromMyJobs(page, job);
          const card = await expectVariationRefundCard(
            page,
            cardAmounts,
            "refunded",
          );
          // 卡片整卡入镜即可（验收只要求退款卡），不硬拉页头 h1：手机上
          // 卡片在页面深处，两个元素同框会互相挤出去（写法同
          // refund-pending-confirm 的「不硬拉页头」）。卡内自己的标题与
          // 卡片相邻，一起入镜说明截的是这张卡。
          await takeShot(
            testInfo,
            `3051-requester-card-${device.key}.png`,
            page,
            device.viewport,
            device.dpr,
            card,
            [
              card.getByRole("heading", {
                name: "Variation refunds",
                exact: true,
              }),
            ],
          );
        },
      );
      await withContext(
        browser,
        {
          viewport: device.viewport,
          storageState: operatorState,
          deviceScaleFactor: device.dpr,
        },
        async (page) => {
          await openOperatorJobDetailFromJobs(page, job);
          const section = page
            .getByRole("heading", { level: 2, name: "Events", exact: true })
            .locator("..");
          await expect(section).toHaveCount(1);
          // 手机视口不显示表格，放弃行在 ul 列表里（写法同
          // operator-job-events 的手机断言）。
          await expect(section.getByRole("table")).toBeHidden();
          const item = section
            .getByRole("listitem")
            .filter({ hasText: "Abandoned" });
          await expect(item).toHaveCount(1);
          await expect(item.locator("dd").last()).toHaveText(detail);
          // 只截放弃这一条：整场有 10 来条事件，放弃条在中段，手机视口
          // 装不下「Events」标题与它同框（同 refund-pending-confirm 的
          // 「不硬拉页头」）。
          await takeShot(
            testInfo,
            `3051-operator-abandon-${device.key}.png`,
            page,
            device.viewport,
            device.dpr,
            item,
            [],
          );
        },
      );
    }
  } finally {
    // 仍 open 的单取消，不留在所有 Worker 的可抢列表里（写法同
    // price-change-cancel-refund）：只有失败中断才走到。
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
