// 运营宽表 1440×900 巡检（#3672，#3645）：#3669 修过审计页与 Category 页，
// 这里把验收 1 列出的其余 12 个运营页面逐页过一遍——1440×900 下页面级无
// 横向溢出（document 与每层 [data-scroll-reset]），**每张表**（不是只看
// main 里最后一张）最后一列的表头完整落在视口内，每页截图。
//
// 造数走真实命令层（写法同 operator-job-ledger）：长标题的 Job（120 上限
// 内塞一个 90 字符长单词——不折行的 min-content 宽是撑宽列表列的最坏数据）、
// 验收后打款一批（打款历史与批次行有数据，顺带把库里残留应付全量扫走）、
// 质保 Claim（测试期间队列有行，afterAll 拒绝 → 另派 → 返修 → 确认
// 结案，不留队列残留）、Ban
// 历史（Worker 详情的 reason 列有长文案素材）。退款登记表的三张表需要
// 完整退款流才有行，这里整页空态（不渲染表）。
//
// 登录一次。无参数页面直接 goto；带参数页面（Job 资金流水 / 退款、批次、
// Worker 详情）和二级入口（Tier 规则、证书类型、奖金候选）从列表或详情页
// 点链接进去，id 不写死。侧栏走通的覆盖在
// operator-visibility-1440-scenario.spec.ts。
import {
  expect,
  test,
  type Locator,
  type Page,
  type TestInfo,
} from "@playwright/test";

import type { Job } from "../app/core/ports";
import type { Payout } from "../app/core/ports/payout";
import { marketplace, repo, warrantyClaims } from "./support/db";
import {
  acceptAssignment,
  grabAndCheckIn,
  publishE2eJob,
  raiseWarrantyClaim,
  refuseWarrantyClaim,
  submitEvidence,
} from "./support/flow";
import { login } from "./support/login";
import { assertNoHorizontalOverflow } from "./support/overflow";
import {
  DESKTOP,
  expectEveryTableLastColumnInViewport,
  takeShot,
} from "./support/wide-table";

const FINANCE = {
  id: "operator-3672-wide",
  phone: "+642100031801",
  role: "operator",
  operatorPermission: "finance",
  displayName: "Ops Wide 3672",
} as const;
const REQUESTER = {
  id: "requester-3672-wide",
  phone: "+642100031802",
  role: "requester",
  displayName: "Req Wide 3672",
} as const;
const WORKER = {
  id: "worker-3672-wide",
  phone: "+642100031803",
  role: "worker",
  displayName: "Worker Wide 3672",
} as const;
/** 收尾另派返修的 Worker（原 Worker 拒绝后由财务另派给他）。 */
const REPAIR_WORKER = {
  id: "worker-3672-wide-repair",
  phone: "+642100031804",
  role: "worker",
  displayName: "Worker Wide 3672 Repair",
} as const;

/** 长标题：120 上限内、带 90 字符长单词（不折行，最坏数据）。 */
const LONG_TITLE = `E2E 3672 wide sweep ${"t".repeat(90)}`;

/** Ban 理由长文案：Worker 详情 reason 列的截断素材。 */
const LONG_REASON =
  "e2e-3672 long ban reason: worker repeatedly arrived late without notice and abandoned confirmed jobs across multiple sites ";
const CLAIM_DESCRIPTION =
  "e2e-3672 warranty claim: latch still loose after the repair visit, requesting warranty repair";

let job: Job;
let payout: Payout;

test.beforeAll(async () => {
  for (const user of [FINANCE, REQUESTER, WORKER, REPAIR_WORKER]) {
    if ((await repo.getUser(user.id)) === undefined) {
      await repo.createUser(user);
    }
  }
  // 长标题单：验收进批，Jobs 列表、资金流水、退款页共用它。
  job = await publishE2eJob(REQUESTER.id, LONG_TITLE);
  const assignment = await grabAndCheckIn(WORKER.id, job.id);
  await submitEvidence(WORKER.id, assignment.id);
  await acceptAssignment(REQUESTER.id, assignment.id);
  // 质保 Claim：队列有行（长说明素材）；afterAll 走完结案路径，不占队列。
  const claim = await raiseWarrantyClaim(
    REQUESTER.id,
    assignment.id,
    CLAIM_DESCRIPTION,
  );
  // 银行账户 + 验收 → 一批扫走当前全部应付（含残留）：打款历史有行、
  // 批次行有明细、对账页有数。不断言批次里有几行（#1904 同款口径）。
  await repo.saveWorkerBankAccount(
    {
      userId: WORKER.id,
      accountName: "Wide Worker 3672 Bank Account",
      accountNumber: "12-3456-0000036-000",
    },
    new Date(),
  );
  payout = await marketplace().runPayout(FINANCE.id);
  await marketplace().recordPayoutBatchResult(FINANCE.id, payout.id, {
    outcome: "paid",
  });
  // Ban 历史：Worker 详情的 reason 列长文案。
  expect(
    await repo.banWorker({
      workerId: WORKER.id,
      operatorId: FINANCE.id,
      reason: LONG_REASON,
      expiresAt: null,
      at: new Date(),
    }),
  ).toBe(true);
  // Claim 留到 afterAll 再结案：质保队列在测试期间有行（长说明素材）。
  openClaimId = claim.id;
});

/**
 * 测试期间开着的那张 Claim：afterAll 走完结案路径，不把队列残留留给后面
 * 的 spec（#1904）。只拒绝不够——refused 本身就在待处理队列里
 * （operator.warranty-claims.tsx 头注释：refused、timedOut、reassigned、
 * recoveryEscalated），所以照场景 spec 的收尾：原 Worker 拒绝 → 财务另派
 * 给另一个 Worker → 新 Worker 提交返修 → Requester 确认结案。
 */
let openClaimId: string | undefined;

/** 另派返修的报价（照 warranty-walkthrough 的 REPAIR_FEE）。 */
const REPAIR_FEE = "50.00";

test.afterAll(async () => {
  if (openClaimId !== undefined) {
    await refuseWarrantyClaim(WORKER.id, openClaimId);
    await warrantyClaims().assignRepair(
      FINANCE.id,
      openClaimId,
      REPAIR_WORKER.id,
      REPAIR_FEE,
    );
    await warrantyClaims().submitAssignedRepair(REPAIR_WORKER.id, openClaimId);
    await warrantyClaims().confirm(REQUESTER.id, openClaimId);
    const queue = await warrantyClaims().listOperatorQueue();
    expect(
      queue.map((claim) => claim.id),
      "收尾后待处理队列里不应留着本 spec 的 Claim",
    ).not.toContain(openClaimId);
  }
});

/** 当前页面已经到位：等 h1 出现（页面真的加载到位），再跑三层断言与截图。 */
async function sweep(
  page: Page,
  testInfo: TestInfo,
  name: string,
  heading: string | RegExp,
  minTables = 1,
): Promise<void> {
  await expect(
    page.getByRole("heading", { level: 1, name: heading }),
  ).toBeVisible();
  await assertNoHorizontalOverflow(page);
  await expectEveryTableLastColumnInViewport(page, minTables);
  await takeShot(testInfo, name, page);
}

/** 无参数页面直接打开再巡检。 */
async function sweepUrl(
  page: Page,
  testInfo: TestInfo,
  name: string,
  url: string,
  heading: string | RegExp,
  minTables = 1,
): Promise<void> {
  await page.goto(url);
  await sweep(page, testInfo, name, heading, minTables);
}

/**
 * 带参数页面从列表 / 详情页点链接进去（id 不写死，实现指引的口径）：
 * 点 main 里的链接、等 URL 落到目标路径，再巡检。
 */
async function clickThrough(
  page: Page,
  link: Locator,
  url: RegExp,
): Promise<void> {
  await expect(link).toBeVisible();
  await Promise.all([page.waitForURL(url), link.click()]);
}

test("运营其余宽表页面 1440×900 不横滚、每张表末列完整可见（#3672）", async ({
  browser,
}, testInfo) => {
  test.setTimeout(240_000);
  const context = await browser.newContext({ viewport: DESKTOP });
  try {
    const page = await context.newPage();
    await login(page, FINANCE.phone, "/operator/jobs");
    const main = page.getByRole("main");

    // ── 1. Jobs 列表（表格只在 xl: 以上渲染，1440 在区间内）────────
    await sweepUrl(
      page,
      testInfo,
      "3672-jobs-desktop.png",
      "/operator/jobs",
      "Jobs",
    );
    // 被截断的长文本单元格带 title 属性、值是全文（Browser check）：
    // 长标题行的第一列（title）截断层悬停能看到完整标题。
    const longTitleRow = page.getByRole("row").filter({ hasText: LONG_TITLE });
    await expect(longTitleRow).toHaveCount(1);
    await expect(
      longTitleRow.getByRole("cell").first().locator("span"),
    ).toHaveAttribute("title", LONG_TITLE);

    // ── 2/3. Job 资金流水、退款登记（表头 = Job 标题）──────────────
    // 从 Jobs 列表点标题进 Job 详情，再点页头的财务入口
    // （operator.jobs.$jobId.tsx 的 Funds ledger / Register external refunds）。
    await clickThrough(
      page,
      longTitleRow.getByRole("link", { name: LONG_TITLE, exact: true }),
      new RegExp(`/operator/jobs/${job.id}$`),
    );
    await clickThrough(
      page,
      main.getByRole("link", { name: "Funds ledger", exact: true }),
      new RegExp(`/operator/jobs/${job.id}/ledger$`),
    );
    await sweep(page, testInfo, "3672-job-ledger-desktop.png", LONG_TITLE);
    await page.goBack();
    await clickThrough(
      page,
      main.getByRole("link", { name: "Register external refunds", exact: true }),
      new RegExp(`/operator/jobs/${job.id}/refunds$`),
    );
    await sweep(
      page,
      testInfo,
      "3672-job-refunds-desktop.png",
      LONG_TITLE,
      // 三个区块（可登记 / 失败 / 线下转账）都没有行时整页不渲染表：
      // 空态即验收口径（「每张表」查的是渲染出来的表），minTables 0。
      0,
    );

    // ── 4/5. 打款历史、批次行 ──────────────────────────────────────
    await sweepUrl(
      page,
      testInfo,
      "3672-payouts-desktop.png",
      "/operator/payouts",
      "Payouts & reconciliation",
    );
    // 打款历史表的「P{seq}」链接进本场造的批次。
    await clickThrough(
      page,
      main.getByRole("link", { name: `P${payout.seq}`, exact: true }),
      new RegExp(`/operator/payouts/${payout.id}$`),
    );
    await sweep(
      page,
      testInfo,
      "3672-payout-batch-desktop.png",
      new RegExp(`^Payout batch P\\d+$`),
    );

    // ── 6/7. 对账、奖金候选（从打款页的入口进）────────────────────
    await sweepUrl(
      page,
      testInfo,
      "3672-reconciliation-desktop.png",
      "/operator/reconciliation",
      "Reconciliation",
    );
    await page.goto("/operator/payouts");
    await clickThrough(
      page,
      main.getByRole("link", { name: "Bonus candidates", exact: true }),
      /\/operator\/bonus-candidates$/,
    );
    await sweep(
      page,
      testInfo,
      "3672-bonus-candidates-desktop.png",
      "Bonus candidates",
    );

    // ── 8/9/10. 费率、Tier 规则（从 Categories 进）、证书类型（从
    //    Credential review 进）──────────────────────────────────────
    await sweepUrl(
      page,
      testInfo,
      "3672-fee-rates-desktop.png",
      "/operator/fee-rates",
      "Fee rates",
    );
    await page.goto("/operator/categories");
    await clickThrough(
      page,
      main.getByRole("link", { name: "Tier rules", exact: true }),
      /\/operator\/tiers$/,
    );
    await sweep(page, testInfo, "3672-tiers-desktop.png", "Tier rules");
    await page.goto("/operator/credentials");
    await clickThrough(
      page,
      main.getByRole("link", { name: "Credential types", exact: true }),
      /\/operator\/credential-types$/,
    );
    await sweep(
      page,
      testInfo,
      "3672-credential-types-desktop.png",
      "Credential types",
    );

    // ── 11/12. Worker 详情（从 Workers 列表点名字进）、质保队列 ────
    await page.goto("/operator/workers");
    await clickThrough(
      page,
      main.getByRole("link", { name: WORKER.displayName, exact: true }),
      new RegExp(`/operator/workers/${WORKER.id}$`),
    );
    await sweep(
      page,
      testInfo,
      "3672-worker-detail-desktop.png",
      WORKER.displayName,
    );
    await sweepUrl(
      page,
      testInfo,
      "3672-warranty-claims-desktop.png",
      "/operator/warranty-claims",
      "Warranty claims",
    );
  } finally {
    await context.close();
  }
});
