// 补付经 Stripe 退款 webhook 退满后，运营流水与发单方详情里这笔补付的显示
// 和标之前一致的场景 e2e（#3782，#3685 拆 4，VAR-015 的场景收口）：
// Worker 抢单签到 → 提出 Variation、发单方批准并付款（补付当场生效）→
// 财务运营打开 Job 流水、发单方打开 Job 详情，记下这笔补付的行 → 有人
// 在 Stripe 后台把这笔补付全额退回（refund.updated、succeeded、不带
// metadata，即网关外退款）→ 库里补付 refunded、退款凭据是这条退款的退款
// 号 → 两页重新打开，补付的行、金额、时间逐字不变。
//
// 金额口径（同 variation-abandon-refund）：追加 3000，初始全局费率
//（Service Fee 5% + $0、支付手续费 2.7% + $0.30）下追加 Service Fee 150、
// 追加支付手续费 (3000 + 150) × 2.7% = 85 → 加 30 = 115，实收 3265。webhook
// 事件的 amount 就是实收全额：实收已含两笔费，core 不再相加。
//
// 行的文案：Variation 补付在运营流水里是三行各自独立的类型（Variation /
// Variation Service Fee / Variation Payment Fee），不带「Top-up ·」前缀
//——那是价格补付（price_change）的标记，#3780 的主链路用例已覆盖。时间格
// 是账本分录的 at，与补付生效时刻 appliedAt 取自同一次读时钟
//（ports/job.ts 的 applyTopUp 注释）：标 refunded 只改 updated_at，时间格
// 仍是生效时刻，所以每次读都拿 appliedAt 的格式化文案对整格。
//
// 账号：发单方、Worker、财务 Operator 都用本轮 RUN_KEY 生成的新号（不用
// 共享的 requester-1）；发码 60 秒限频，每个账号整场只登录一次，换页面用
// storageState 开新 context。费率在批准那一刻按生效值定下（ADR 0018），
// 开头先断言生效费率等于初始值，被污染时直接失败、不按脏费率出数。
import {
  expect,
  test,
  type Browser,
  type BrowserContext,
  type Locator,
  type Page,
} from "@playwright/test";

import { serviceFeeFor } from "../app/core/category";
import { DEFAULT_FEE_RATES, effectiveFeeRates } from "../app/core/fee-rates";
import { paymentFeeFor } from "../app/core/payment-fee";
import type {
  Job,
  OperatorPermission,
  TopUp,
  User,
  UserRole,
} from "../app/core/ports";
import { formatDateTime } from "../app/i18n/datetime";

import { repo } from "./support/db";
import {
  approveVariationE2e,
  cancelE2eJob,
  grabAndCheckIn,
  proposeVariation,
  publishE2eJob,
} from "./support/flow";
import { loginSoon } from "./support/login";
import { postStripeWebhookEvent } from "./support/stripe-webhook";

/** 本轮跑次键：三个账号都用它生成专用号（写法同 operator-job-events）。 */
const RUN_KEY = Date.now().toString(36);
const PHONE_SUFFIX = (parseInt(RUN_KEY, 36) % 1_000_000)
  .toString()
  .padStart(6, "0");
// 号段 …48–…50 本文件专用（…41–…44 归 variation-abandon-refund，…45–…47
// 归 operator-funds-display-scenario）。
const REQUESTER_PHONE = `+64210048${PHONE_SUFFIX}`;
const FINANCE_PHONE = `+64210049${PHONE_SUFFIX}`;
const WORKER_PHONE = `+64210050${PHONE_SUFFIX}`;
// 标题带本轮键：重跑会留下同名旧单，按标题找单时不串。
const JOB_TITLE = `E2E variation top-up refunded walk ${RUN_KEY}`;

const VARIATION_CENTS = 3_000;
const DESKTOP = { width: 1280, height: 800 } as const;

/** 发单方 Job 详情里已批准 Variation 区块的标题（en，
 *  requester.jobDetail.variation.approvedSection）。 */
const APPROVED_SECTION_EN =
  "Approved variations (charged separately, not included in the total above)";

/** 一行「标签 → 金额」：label 是页面上整格 / 整行的文案。 */
type AmountRow = readonly [label: string, cents: number];

/** 金额在界面上的文案（Money 组件：NZ$ 加两位小数）。 */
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

/** 每个账号整场只登录一次：登录后存 storageState 给开页面用的 context
 *  （写法同 operator-job-events）。 */
async function loginAndSaveState(
  browser: Browser,
  phone: string,
): Promise<Awaited<ReturnType<BrowserContext["storageState"]>>> {
  const context = await browser.newContext({ viewport: DESKTOP });
  try {
    const page = await context.newPage();
    await loginSoon(page, phone, "/");
    return await context.storageState();
  } finally {
    await context.close();
  }
}

/** 用 storageState 开一个桌面视口的 context，用完关掉。 */
async function withContext<T>(
  browser: Browser,
  storageState: Awaited<ReturnType<BrowserContext["storageState"]>>,
  run: (page: Page) => Promise<T>,
): Promise<T> {
  const context = await browser.newContext({
    viewport: DESKTOP,
    storageState,
  });
  try {
    const page = await context.newPage();
    return await run(page);
  } finally {
    await context.close();
  }
}

/** 运营资金流水里类型格（第 2 列）恰好是 label 的那一行（先断言恰好
 *  一行）。类型文案只有字母和空格，直接拼进正则。 */
function operatorLedgerRow(page: Page, label: string): Locator {
  return page
    .getByRole("table")
    .locator("tbody tr")
    .filter({
      has: page.locator("td:nth-child(2)", {
        hasText: new RegExp(`^${label}$`),
      }),
    });
}

/** 财务运营打开 Job 流水（`/operator/jobs/:jobId/ledger`）：补付的每一行
 *  恰好一行、时间格是补付生效时刻、金额格整格等于手算的金额；返回补付
 *  各行的整行文本和整张表的各行文本，供标 refunded 前后比较。 */
async function readOperatorLedger(
  page: Page,
  job: Job,
  topUpRows: readonly AmountRow[],
  appliedAt: Date,
): Promise<{ topUpRows: string[]; tableRows: string[] }> {
  await page.goto(`/operator/jobs/${job.id}/ledger`);
  await expect(
    page.getByRole("heading", { name: "Funds ledger", exact: true }),
  ).toHaveCount(1);
  await expect(page.getByRole("table")).toHaveCount(1);
  const rows: string[] = [];
  for (const [label, cents] of topUpRows) {
    const row = operatorLedgerRow(page, label);
    await expect(row).toHaveCount(1);
    await expect(row.locator("td:nth-child(1)")).toHaveText(
      formatDateTime(appliedAt, "en"),
    );
    await expect(row.locator("td:nth-child(3)")).toHaveText(nzd(cents));
    const [text] = await row.allInnerTexts();
    if (text === undefined) {
      throw new Error(`运营流水里补付的「${label}」行读不到文本`);
    }
    rows.push(text);
  }
  const tableRows = await page
    .getByRole("table")
    .locator("tbody tr")
    .allInnerTexts();
  return { topUpRows: rows, tableRows };
}

/** 发单方打开 Job 详情（`/requester/jobs/:jobId`）：已批准 Variation 区块
 *  里补付的每一行恰好一行、金额是行里一个独立的元素且等于手算的金额；
 *  返回各行文本和区块整段文本，供标 refunded 前后比较。行标签
 *  「Subtotal」「Payment Fee」在页面上方的合计里也有，所以只在区块内找。 */
async function readRequesterDetail(
  page: Page,
  job: Job,
  variationRows: readonly AmountRow[],
): Promise<{ rows: string[]; section: string }> {
  await page.goto(`/requester/jobs/${job.id}`);
  await expect(page.getByRole("heading", { name: job.title })).toBeVisible();
  const heading = page.getByText(APPROVED_SECTION_EN, { exact: true });
  await expect(heading).toHaveCount(1);
  const section = heading.locator("..");
  const rows: string[] = [];
  for (const [label, cents] of variationRows) {
    const labelElement = section.getByText(label, { exact: true });
    await expect(labelElement).toHaveCount(1);
    const row = labelElement.locator("..");
    await expect(row.getByText(nzd(cents), { exact: true })).toHaveCount(1);
    rows.push(await row.innerText());
  }
  return { rows, section: await section.innerText() };
}

test("场景：已生效的 Variation 补付经 Stripe 退款 webhook 全额退回后标 refunded，运营流水补付行与发单方详情前后一致（#3782、#3685）", async ({
  browser,
  request,
}) => {
  test.setTimeout(300_000);
  await expectInitialFeeRates();

  const requester = await ensureUser({
    id: `requester-3782-${RUN_KEY}`,
    phone: REQUESTER_PHONE,
    role: "requester",
    displayName: "E2E Requester 3782",
  });
  const worker = await ensureUser({
    id: `worker-3782-${RUN_KEY}`,
    phone: WORKER_PHONE,
    role: "worker",
    displayName: `E2E Worker 3782 ${RUN_KEY}`,
  });
  await ensureUser({
    id: `operator-3782-${RUN_KEY}`,
    phone: FINANCE_PHONE,
    role: "operator",
    operatorPermission: "finance",
  });

  // 手算三项，先钉住数字：费率漂移时这里先红，别让对账口径悄悄变化。
  const serviceFee = serviceFeeFor(VARIATION_CENTS, DEFAULT_FEE_RATES.serviceFee);
  const paymentFee = paymentFeeFor(
    VARIATION_CENTS + serviceFee,
    DEFAULT_FEE_RATES.paymentFee,
  );
  const charged = VARIATION_CENTS + serviceFee + paymentFee;
  expect([serviceFee, paymentFee, charged]).toEqual([150, 115, 3265]);
  const topUpRows: readonly AmountRow[] = [
    ["Variation", VARIATION_CENTS],
    ["Variation Service Fee", serviceFee],
    ["Variation Payment Fee", paymentFee],
  ];
  const requesterRows: readonly AmountRow[] = [
    ["Approved additional amount", VARIATION_CENTS],
    ["Additional Service Fee", serviceFee],
    ["Payment Fee", paymentFee],
    ["Subtotal", charged],
  ];

  let jobId: string | undefined;
  try {
    // ---- 造数：抢单 → 签到 → 提 Variation → 批准并付款（e2e 夹具包了
    // withInstantPayment，补付当场到账生效）----
    const job = await publishE2eJob(requester.id, JOB_TITLE);
    jobId = job.id;
    const assignment = await grabAndCheckIn(worker.id, job.id);
    await proposeVariation(worker.id, assignment.id, {
      amount: VARIATION_CENTS,
      note: "Extra timber for the fence repair",
    });
    const approved = await approveVariationE2e(requester.id, assignment.id);
    expect(approved.status).toBe("checkedIn");

    // ---- 库：这个 Job 恰好一笔补付，已生效、带 PaymentIntent ----
    const topUpsOfJob = (await repo.getTopUpsByJobIds([job.id])).get(job.id);
    expect(topUpsOfJob).toHaveLength(1);
    const topUp: TopUp | undefined = topUpsOfJob?.[0];
    if (topUp === undefined || topUp.appliedAt === undefined) {
      throw new Error("Variation 批准后没有读到已生效的补付");
    }
    expect(topUp.kind).toBe("variation");
    expect(topUp.status).toBe("applied");
    expect(topUp.amount).toBe(VARIATION_CENTS);
    expect(topUp.fee).toBe(serviceFee);
    expect(topUp.paymentFee).toBe(paymentFee);
    const paymentIntentId = topUp.paymentIntentId;
    if (paymentIntentId === undefined) {
      throw new Error("已生效的补付没有 PaymentIntent");
    }
    const appliedAt = topUp.appliedAt;

    const requesterState = await loginAndSaveState(browser, REQUESTER_PHONE);
    const operatorState = await loginAndSaveState(browser, FINANCE_PHONE);

    // ---- 标之前：运营打开 Job 流水、发单方打开 Job 详情，记下补付的行 ----
    const ledgerBefore = await withContext(
      browser,
      operatorState,
      (page) => readOperatorLedger(page, job, topUpRows, appliedAt),
    );
    const detailBefore = await withContext(
      browser,
      requesterState,
      (page) => readRequesterDetail(page, job, requesterRows),
    );
    expect(ledgerBefore.topUpRows).toHaveLength(topUpRows.length);
    expect(detailBefore.rows).toHaveLength(requesterRows.length);
    const ledgerRowsBefore = ledgerBefore.tableRows.length;
    expect(ledgerRowsBefore).toBeGreaterThan(topUpRows.length);

    // ---- Stripe 后台手工全额退回：签名的 refund.updated（succeeded），不
    // 带 metadata（网关外退款），amount 是实收全额；created 取当前秒 + 60
    //（乱序守卫按 created 比先后）。----
    const refundId = `re_e2e3782_${RUN_KEY}`;
    const status = await postStripeWebhookEvent(request, {
      id: `evt_e2e3782_${RUN_KEY}`,
      type: "refund.updated",
      created: Math.floor(Date.now() / 1000) + 60,
      object: {
        id: refundId,
        object: "refund",
        payment_intent: paymentIntentId,
        amount: charged,
        status: "succeeded",
      },
    });
    expect(status).toBe(200);

    // ---- 库：补付 refunded、退款凭据是这条退款的退款号；生效时刻不变，
    // updated_at 被改成当前时间（晚于生效时刻）----
    const refunded = await repo.getTopUp(topUp.id);
    expect(refunded?.status).toBe("refunded");
    expect(refunded?.refundReference).toBe(refundId);
    expect(refunded?.appliedAt?.getTime()).toBe(appliedAt.getTime());
    expect(
      refunded?.updatedAt.getTime(),
    ).toBeGreaterThan(appliedAt.getTime());

    // ---- 标之后：两页重新打开，补付的行、金额、时间与标之前逐字相同
    //（整张流水表也逐行相同：这次退款走网关外，账本不新增分录）----
    const ledgerAfter = await withContext(
      browser,
      operatorState,
      (page) => readOperatorLedger(page, job, topUpRows, appliedAt),
    );
    expect(ledgerAfter.topUpRows).toEqual(ledgerBefore.topUpRows);
    expect(ledgerAfter.tableRows).toHaveLength(ledgerRowsBefore);
    expect(ledgerAfter.tableRows).toEqual(ledgerBefore.tableRows);

    const detailAfter = await withContext(
      browser,
      requesterState,
      (page) => readRequesterDetail(page, job, requesterRows),
    );
    expect(detailAfter).toEqual(detailBefore);
  } finally {
    // 仍 open 的单取消，不留在所有 Worker 的可抢列表里（写法同
    // variation-abandon-refund）：只有失败中断才走到。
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

// #3947（#3941 拆 3/3）：已退合计只算网关已确认的退款，同一 PI 上还有
// pending 的退款就不标。造数同上（追加 3000、实收 3265），之后 Stripe 后台
// 对这笔补付分两笔退回（网关外退款，签名的 refund.updated）：re_A 1000 先
// pending、re_B 2265 直接 succeeded 补足——re_B 到达时 re_A 还 pending，补付
// 仍 applied；re_A 转 succeeded 后补付 refunded、退款凭据是让它退满的 re_A；
// 同一事件重投回 200、补付不再被改（updated_at 不变）。
test("场景：补付分两笔退回，一笔 pending 一笔 succeeded 补足时不标，pending 那笔确认后才标 refunded、退款号是它，重投不再改（#3947）", async ({
  request,
}) => {
  test.setTimeout(300_000);
  await expectInitialFeeRates();

  const requester = await ensureUser({
    id: `requester-3782-${RUN_KEY}`,
    phone: REQUESTER_PHONE,
    role: "requester",
    displayName: "E2E Requester 3782",
  });
  const worker = await ensureUser({
    id: `worker-3782-${RUN_KEY}`,
    phone: WORKER_PHONE,
    role: "worker",
    displayName: `E2E Worker 3782 ${RUN_KEY}`,
  });

  const serviceFee = serviceFeeFor(
    VARIATION_CENTS,
    DEFAULT_FEE_RATES.serviceFee,
  );
  const paymentFee = paymentFeeFor(
    VARIATION_CENTS + serviceFee,
    DEFAULT_FEE_RATES.paymentFee,
  );
  const charged = VARIATION_CENTS + serviceFee + paymentFee;
  expect(charged).toBe(3265);
  const firstCents = 1_000;
  const secondCents = charged - firstCents;

  let jobId: string | undefined;
  try {
    const job = await publishE2eJob(requester.id, `${JOB_TITLE} split`);
    jobId = job.id;
    const assignment = await grabAndCheckIn(worker.id, job.id);
    await proposeVariation(worker.id, assignment.id, {
      amount: VARIATION_CENTS,
      note: "Extra timber for the fence repair",
    });
    const approved = await approveVariationE2e(requester.id, assignment.id);
    expect(approved.status).toBe("checkedIn");

    const topUp = (await repo.getTopUpsByJobIds([job.id])).get(job.id)?.[0];
    if (topUp?.paymentIntentId === undefined || topUp.appliedAt === undefined) {
      throw new Error(
        "Variation 批准后没有读到已生效、带 PaymentIntent 的补付",
      );
    }
    expect(topUp.status).toBe("applied");
    const paymentIntentId = topUp.paymentIntentId;

    // created 依次递增（乱序守卫按 created 比先后）。
    const baseCreated = Math.floor(Date.now() / 1000) + 60;
    const refundA = `re_e2e3947a_${RUN_KEY}`;
    const refundB = `re_e2e3947b_${RUN_KEY}`;
    const refundEvent = (
      eventId: string,
      refundId: string,
      amount: number,
      status: "pending" | "succeeded",
      created: number,
    ) =>
      postStripeWebhookEvent(request, {
        id: eventId,
        type: "refund.updated",
        created,
        object: {
          id: refundId,
          object: "refund",
          payment_intent: paymentIntentId,
          amount,
          status,
        },
      });

    // ---- re_A pending、re_B succeeded 补足：re_A 还在途，不标 ----
    expect(
      await refundEvent(
        `evt_e2e3947a1_${RUN_KEY}`,
        refundA,
        firstCents,
        "pending",
        baseCreated,
      ),
    ).toBe(200);
    expect(
      await refundEvent(
        `evt_e2e3947b1_${RUN_KEY}`,
        refundB,
        secondCents,
        "succeeded",
        baseCreated + 1,
      ),
    ).toBe(200);
    const afterB = await repo.getTopUp(topUp.id);
    expect(afterB?.status).toBe("applied");
    expect(afterB?.refundReference).toBeUndefined();

    // ---- re_A 转 succeeded：合计退满，标 refunded、退款号是 re_A ----
    const succeededA = {
      eventId: `evt_e2e3947a2_${RUN_KEY}`,
      created: baseCreated + 2,
    };
    expect(
      await refundEvent(
        succeededA.eventId,
        refundA,
        firstCents,
        "succeeded",
        succeededA.created,
      ),
    ).toBe(200);
    const refunded = await repo.getTopUp(topUp.id);
    expect(refunded?.status).toBe("refunded");
    expect(refunded?.refundReference).toBe(refundA);
    expect(refunded?.appliedAt?.getTime()).toBe(topUp.appliedAt.getTime());

    // ---- 同一事件重投：200，补付不再被改 ----
    expect(
      await refundEvent(
        succeededA.eventId,
        refundA,
        firstCents,
        "succeeded",
        succeededA.created,
      ),
    ).toBe(200);
    const replayed = await repo.getTopUp(topUp.id);
    expect(replayed?.status).toBe("refunded");
    expect(replayed?.refundReference).toBe(refundA);
    expect(replayed?.updatedAt.getTime()).toBe(refunded?.updatedAt.getTime());
  } finally {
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
