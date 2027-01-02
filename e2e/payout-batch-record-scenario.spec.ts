// 父议题场景 e2e（#3800，#3734 拆 2，REF-052 / POUT-042 / LEDG-013）：
// 财务从 /operator/payouts 打开「Run payout」确认框（长名字工人的名字
// 单行截断、title 放全名，Amount 列完整可见，iPhone 15 与 Pixel 8 各
// 截一张）→ 执行打款 → 进新批次 /operator/payouts/:payoutId，「Mark all
// as transferred」整批登记成功后「Record the whole batch」卡片不再显示
//（REF-052）→ 再从企业单 Job 详情进资金流水，Direction 标明企业付款方
//（LEDG-013，#3799 已做展示，这里走页面钉住场景）。
//
// 自成一个文件：用自己的账号（号码段 …3801–3802，此前没被用过）和
// Job，不依赖别的文件的链。Run payout 是全量扫 PAYABLE（共库里可能有
// 本票之外的残留应付，批次里也就有别的 Worker 行），弹窗合计与整批登记
// 的「已登记 N 行」不写死；本票 Worker 的行按显示名 / 收款户名定位，
// 行金额是自己的两张单（NZ$240.00）。
import { expect, test, type BrowserContext, type Locator, type Page } from "@playwright/test";

import type { Payout } from "../app/core/ports";
import { pool, repo } from "./support/db";
import {
  acceptAssignment,
  grabAndCheckIn,
  publishE2eJob,
  seedE2eOrganization,
  submitEvidence,
} from "./support/flow";
import { pngSize } from "./support/job-map";
import { loginSoon, LOGIN_SOON_TIMEOUT_MS } from "./support/login";
import { clickNav, waitForHydration } from "./support/navigation";
import { fullPageScreenshot } from "./support/screenshot";

type Viewport = { width: number; height: number };

const DESKTOP: Viewport = { width: 1280, height: 720 };

/** 票面指定的两台手机（POUT-042）。 */
const IPHONE_15: Viewport = { width: 393, height: 852 };
const PIXEL_8: Viewport = { width: 412, height: 915 };
const DPR = new Map<Viewport, number>([
  [IPHONE_15, 3],
  [PIXEL_8, 2.625],
]);

const WORKER = {
  id: "worker-3800-longname",
  phone: "+64210003801",
  role: "worker",
  // POUT-042：显示名 20+ 字符，确认框里单行截断、title 放全名。
  displayName: "Tanumafili Tuiasosopo Leota",
  bank: {
    accountName: "Payout Worker 3800",
    accountNumber: "12-3456-0000380-000",
  },
} as const;

const OPERATOR = {
  id: "operator-3800-finance",
  phone: "+64210003802",
  role: "operator",
  operatorPermission: "finance",
} as const;

const LONG_NAME = WORKER.displayName;
/** 本票 Worker 的行金额：两张 NZ$120.00 的单都验收，无 Recovery 扣回。 */
const MY_AMOUNT = "NZ$240.00";
const ORG_NAME = "E2E Payout Scenario Org Ltd";
const ORG_JOB_TITLE = "E2E payout scenario org job";
const PERSONAL_JOB_TITLE = "E2E payout scenario personal job";

let orgJobId = "";
let financePage: Page;
const contexts: BrowserContext[] = [];

/** Operator：窄屏（lg 以下）侧栏收起，先点 ☰ 展开；宽屏没有这个按钮。 */
async function expandSidebar(page: Page): Promise<void> {
  const expand = page.getByRole("button", {
    name: "Expand sidebar",
    exact: true,
  });
  if ((await expand.count()) > 0) {
    await expand.click();
  }
}

/** 从侧栏导航进打款页。 */
async function openOperatorPayouts(page: Page): Promise<void> {
  await expandSidebar(page);
  await clickNav(
    page,
    /^Operator main navigation$/,
    /^Payouts & reconciliation$/,
  );
  await expect(page).toHaveURL(/\/operator\/payouts$/);
}

/** 打开「Run payout」确认框，返回弹窗定位器。 */
async function openConfirmDialog(page: Page): Promise<Locator> {
  const runButton = page.getByRole("button", { name: "Run payout" });
  await expect(runButton).toBeEnabled();
  await runButton.click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  return dialog;
}

/** 本票 Worker 在弹窗明细表里的一行：按长显示名定位（DOM 文本不因 CSS
 *  截断而变），断言名字格截断 + title 全名、Amount 格完整可见（POUT-042
 *  验收标准 2）。 */
async function assertLongNameRow(dialog: Locator): Promise<void> {
  const row = dialog.getByRole("row").filter({ hasText: LONG_NAME });
  await expect(row).toHaveCount(1);
  // 名字格：截断层整段类名精确断言（上限写错、漏 truncate 都变红），
  // 完整名字放 title 悬停可看。
  const nameCell = row.getByRole("cell").nth(0);
  const truncateSpan = nameCell.locator("span.truncate");
  await expect(truncateSpan).toHaveCount(1);
  await expect(truncateSpan).toHaveAttribute("title", LONG_NAME);
  await expect(truncateSpan).toHaveAttribute("class", "block max-w-[7rem] truncate");
  // 笔数与金额：两张单 = 2 笔 PAYABLE、NZ$240.00（共库残留行在别的
  // Worker 名下，不影响这一行）。
  await expect(row.getByRole("cell").nth(1)).toHaveText("2");
  const amountCell = row.getByRole("cell").nth(2);
  await expect(amountCell).toHaveText(MY_AMOUNT);
  // Amount 单元格完整落在视口（= 弹窗可视区）内；明细表容器不再横向
  // 溢出——Amount 不用横滑就能看到（先滚进来再量）。
  await amountCell.scrollIntoViewIfNeeded();
  await expect(amountCell).toBeInViewport({ ratio: 1 });
  await expect
    .poll(() =>
      dialog
        .getByRole("table")
        .evaluate((table) => {
          const wrap = table.closest(".overflow-auto");
          return wrap === null ? Number.NaN : wrap.scrollWidth - wrap.clientWidth;
        }),
    )
    .toBeLessThanOrEqual(0);
}

/** 取消关掉弹窗（预览不真打款）。 */
async function cancelDialog(page: Page, dialog: Locator): Promise<void> {
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(dialog).toBeHidden();
}

/** 票面指定机型出一张确认框整页截图（沿用登录态新开 context，不重新
 *  登录），出图宽 = 视口 × DPR。 */
async function confirmDialogShot(
  page: Page,
  viewport: Viewport,
  path: string,
): Promise<void> {
  const dpr = DPR.get(viewport) ?? 1;
  const context = await page.context().browser()!.newContext({
    viewport,
    deviceScaleFactor: dpr,
    storageState: await page.context().storageState(),
  });
  try {
    const shotPage = await context.newPage();
    await shotPage.goto("/");
    await waitForHydration(shotPage);
    await openOperatorPayouts(shotPage);
    const dialog = await openConfirmDialog(shotPage);
    await assertLongNameRow(dialog);
    await fullPageScreenshot(shotPage, path);
    const size = await pngSize(path);
    expect(size.width, path).toBe(Math.round(viewport.width * dpr));
    expect(size.height, path).toBeGreaterThanOrEqual(
      Math.round(viewport.height * dpr),
    );
    await cancelDialog(shotPage, dialog);
  } finally {
    await context.close();
  }
}

/** 财务从打款页历史行末尾的批次链接进批次明细页。 */
async function openBatchDetail(page: Page, payout: Payout): Promise<void> {
  await openOperatorPayouts(page);
  const link = page.getByRole("link", { name: `P${payout.seq}`, exact: true });
  await expect(link).toHaveCount(1);
  await Promise.all([
    page.waitForURL(new RegExp(`/operator/payouts/${payout.id}$`)),
    link.click(),
  ]);
  await expect(page).toHaveURL(new RegExp(`/operator/payouts/${payout.id}$`));
}

/** 登记表单（<Form method="post">）POST 到本路由的 .data。 */
function recordPost(page: Page, path: string) {
  return page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      new URL(response.request().url()).pathname === `${path}.data`,
  );
}

test.setTimeout(240_000);

/** 一张本票 Worker 已验收的单（重跑幂等）：上一轮留下的同名 Job（e2e
 *  文件专用标题，别的文件撞不上）只在「这张单给本 Worker 的 PAYABLE 分录
 *  还没进任何打款批次」时复用——第 3 条用例把整批登记已转账后，上一轮的
 *  单已无可打款的应付，再复用就没有本票 Worker 的行、Run payout 按钮也
 *  不亮（#3940）；没有才发布并走 抢单→打卡→交证→验收 的链。「已进批」
 *  的口径同 core 的 coveredPayableEntryIds：failed 行的钱已退回
 *  PAYABLE，不算覆盖。企业单（orgName 传了）按 ADR 0007 以 Organization
 *  名义发布，publishedBy 补成发布 Member，详情页才显示企业名；组织只在
 *  真要发布时才种（seedE2eOrganization 不查重，重种会留同名新组织）。 */
async function ensureAcceptedJob(input: {
  member: string;
  title: string;
  orgName?: string;
}): Promise<string> {
  const reused = await pool.query<{ id: string }>(
    `select j.id from jobs j join assignments a on a.job_id = j.id
     where j.title = $1 and a.worker_id = $2 and a.status = 'accepted'
       and exists (
         select 1 from ledger_entries le
         where le.job_id = j.id and le.to_account = 'PAYABLE:' || $2
           and not exists (
             select 1 from payout_lines pl
             where pl.worker_id = $2 and pl.status <> 'failed'
               and pl.payable_entry_ids ? le.id
           )
       )
     limit 1`,
    [input.title, WORKER.id],
  );
  const existing = reused.rows[0]?.id;
  if (existing !== undefined) return existing;

  const org =
    input.orgName === undefined
      ? undefined
      : await seedE2eOrganization(input.orgName);
  const job = await publishE2eJob(org?.id ?? input.member, input.title);
  if (org !== undefined) {
    await repo.updateJob({ ...job, publishedBy: input.member });
  }
  const assignment = await grabAndCheckIn(WORKER.id, job.id);
  await submitEvidence(WORKER.id, assignment.id);
  await acceptAssignment(org?.id ?? input.member, assignment.id);
  return job.id;
}

test.beforeAll(async ({ browser }) => {
  // 末尾的登录兜底（loginSoon）撞上 too_soon 要等满 61 秒；hook 不吃文件级
  // 的 test.setTimeout，默认 30 秒走不完，先放宽（#3940）。
  test.setTimeout(LOGIN_SOON_TIMEOUT_MS);
  // 造数：Worker（长显示名 + 银行账户）两张已验收的单——个人单与企业
  // 单。验收给 Worker 记两笔 PAYABLE，Run payout 才有他的一行；企业单
  // 的托管分录让流水 Direction 有「企业 → Secured (escrow)」可断言。
  // 用例失败会让 Playwright 换新 worker 重启重跑 beforeAll，临时库还在：
  // 建号查重再插（写法同 job-title-translation-scenario，直接插会撞
  // users 主键）、Job 按标题复用上一轮已验收的、登录用 loginSoon 兜
  // 发码 60 秒限频的 too_soon。
  if ((await repo.getUser(WORKER.id)) === undefined) {
    await repo.createUser(WORKER);
    await repo.saveWorkerBankAccount(
      { userId: WORKER.id, ...WORKER.bank },
      new Date(),
    );
  }
  await ensureAcceptedJob({ member: "requester-1", title: PERSONAL_JOB_TITLE });
  orgJobId = await ensureAcceptedJob({
    member: "requester-1",
    title: ORG_JOB_TITLE,
    orgName: ORG_NAME,
  });

  if ((await repo.getUser(OPERATOR.id)) === undefined) {
    await repo.createUser(OPERATOR);
  }
  const context = await browser.newContext({ viewport: DESKTOP });
  contexts.push(context);
  financePage = await context.newPage();
  // 每个账号整场只登录一次（发码 60 秒限频），登录后落在角色首页。
  await loginSoon(financePage, OPERATOR.phone, "/");
});

test.afterAll(async () => {
  for (const context of contexts) {
    await context.close();
  }
});

test("确认框：iPhone 15 下长名字截断、Amount 列完整可见并截图（POUT-042 验收标准 2）", async () => {
  await financePage.setViewportSize(IPHONE_15);
  await financePage.goto("/");
  await waitForHydration(financePage);
  await openOperatorPayouts(financePage);
  const dialog = await openConfirmDialog(financePage);
  await assertLongNameRow(dialog);
  await cancelDialog(financePage, dialog);
  // 票面机型的整页截图（本页的 storageState 开带 DPR 的 context 重开弹窗）。
  await confirmDialogShot(
    financePage,
    IPHONE_15,
    "test-results/payout-3800-confirm-dialog-iphone15.png",
  );
});

test("确认框：Pixel 8 下长名字截断、Amount 列完整可见并截图（POUT-042 验收标准 2）", async () => {
  await confirmDialogShot(
    financePage,
    PIXEL_8,
    "test-results/payout-3800-confirm-dialog-pixel8.png",
  );
});

test("整批登记后卡片消失、企业单流水 Direction 标明企业付款方（REF-052 + LEDG-013 验收标准 3）", async () => {
  const page = financePage;
  await page.setViewportSize(DESKTOP);
  await page.goto("/");
  await waitForHydration(page);
  await openOperatorPayouts(page);

  // 打款：批次里有共库的残留行，合计不写死；按 listPayouts 前后差集锁
  // 定新批次。确认框里本票 Worker 的行 Amount 仍完整可见。
  const dialog = await openConfirmDialog(page);
  const row = dialog.getByRole("row").filter({ hasText: LONG_NAME });
  await expect(row).toHaveCount(1);
  await expect(row.getByRole("cell").nth(2)).toHaveText(MY_AMOUNT);
  const payoutsBefore = await repo.listPayouts();
  const payoutPost = recordPost(page, "/operator/payouts");
  await dialog.getByRole("button", { name: /^Confirm payout NZ\$/ }).click();
  expect((await payoutPost).status()).toBe(200);
  await expect(dialog).toBeHidden();
  const created = (await repo.listPayouts()).filter(
    (payout) => !payoutsBefore.some((before) => before.id === payout.id),
  );
  expect(created).toHaveLength(1);
  const payout = created[0]!;
  const mine = (await repo.getPayoutBatch(payout.id))?.lines.filter(
    (line) => line.workerId === WORKER.id,
  );
  expect(mine).toHaveLength(1);

  // 批次明细页：新批次都是待转账，「Record the whole batch」卡片在
  //（两个表单齐全），本票 Worker 一行待转账。
  await openBatchDetail(page, payout);
  const batchPath = `/operator/payouts/${payout.id}`;
  const batchPaidForm = page.locator(
    'form:has(input[name="intent"][value="batch-paid"])',
  );
  await expect(page.getByRole("heading", { name: "Record the whole batch" })).toBeVisible();
  await expect(batchPaidForm).toHaveCount(1);
  await expect(
    page.locator('form:has(input[name="intent"][value="batch-failed"])'),
  ).toHaveCount(1);
  const lineRow = page
    .getByRole("table")
    .locator("tbody tr")
    .filter({ hasText: WORKER.bank.accountName });
  await expect(lineRow).toHaveCount(1);
  await expect(lineRow.getByRole("cell").nth(7)).toHaveText("Pending transfer");

  // 整批登记：填流水号、点「Mark all as transferred」，成功提示带两个
  // 数（登记数是批次全量行数，共库残留行也在内，不写死；跳过 0）。
  await batchPaidForm.locator('input[name="reference"]').fill("REF-3800");
  const batchRecordPost = recordPost(page, batchPath);
  await batchPaidForm
    .getByRole("button", { name: "Mark all as transferred" })
    .click();
  expect((await batchRecordPost).status()).toBe(200);
  await expect(page.getByRole("status")).toHaveText(
    /^Lines recorded: \d+, lines skipped: 0$/,
  );

  // REF-052：整批登记后卡片（两个表单）不再渲染；批次行表格照常在，
  // 本票 Worker 一行已转账、登记记录带流水号。
  await expect(page.getByRole("heading", { name: "Record the whole batch" })).toHaveCount(0);
  await expect(batchPaidForm).toHaveCount(0);
  await expect(
    page.locator('form:has(input[name="intent"][value="batch-failed"])'),
  ).toHaveCount(0);
  await expect(lineRow).toHaveCount(1);
  await expect(lineRow.getByRole("cell").nth(7)).toHaveText("Transferred");
  await expect(lineRow.getByRole("cell").nth(8)).toContainText("REF-3800");

  // 企业单：从 Job 详情页进资金流水，Direction 标明企业付款方
  //（LEDG-013）；本票走的这条链已把 Worker 的应付打进批次并登记，
  // 流水行数与分录不受打款影响（首付三行 + 验收）。
  await page.goto(`/operator/jobs/${orgJobId}`);
  const ledgerLink = page.getByRole("link", { name: "Funds ledger" });
  await expect(ledgerLink).toHaveCount(1);
  await Promise.all([
    page.waitForURL(new RegExp(`/operator/jobs/${orgJobId}/ledger$`)),
    ledgerLink.click(),
  ]);
  const rows = page.getByRole("table").locator("tbody tr");
  await expect(rows).toHaveCount(4);
  const paymentRow = rows.filter({ hasText: "Secured Amount" });
  await expect(paymentRow).toHaveCount(1);
  await expect(paymentRow.locator("td").nth(3)).toHaveText(
    `Organization (${ORG_NAME}) → Secured (escrow)`,
  );
});
