// 打款走通检查（#1634，#1502 拆 1/2）：财务从导航把人工打款（ADR 0015）
// 完整走一遍——生成「待转账」批次、导出付款文件、逐行与全批登记转账
// 结果、对账页四组差异全 0；转账失败的一行退款后进下一批再付，对账
// 仍是全 0，Worker 收入页的「已打款累计」随之到位。除登录（/login）外
// 全程只用导航和页面点击：登录后把 page.goto 换成直接抛错的函数，写成
// goto 会当场红。
//
// 每一步（一个稳定的状态）在两种宽度下各从该宽度的导航入口进一次、核对
// 一遍状态、截一张整页 en 截图（文件名
// test-results/payout-1502-<轮次>-<序号>-<角色>-<描述>-{desktop|390}-en.png）。
// 动作只在主宽度（桌面 1280）做：先截另一宽度再回主宽度，同一步的两种
// 宽度才是同一个状态。动作之后的结果由下一步从导航重新进来核对（确认
// 已经落库，不只是当前页的即时反馈）。
//
// 自成一个文件，不并进 main-flow.spec.ts：那边是一条共用种子账号的串行
// 链，这里用自己的账号和 Job，不依赖也不改动那条链的金额断言。造数
// （发布、验收）走 flow.ts 的夹具；Run payout、导出、登记一律走界面。
// 全量跑时批次里可能有本票之外的残留应付行（main-flow / operator-bonus
// 给 worker-1 留了 NZ$25.00 应付，有银行账户、会进同一批，还带 #334 的
// NZ$12.34 Recovery 扣回），本票的断言一律按收款户名（建批那一刻的账户
// 快照）定位自己的行；CSV 与行状态的强断言直接和库里这一批的批次行
// 逐一对照，与批次里有没有别人的行无关。
import { readFile } from "node:fs/promises";

import {
  expect,
  test,
  type BrowserContext,
  type Locator,
  type Page,
} from "@playwright/test";

import type {
  Payout,
  PayoutBatchLineForExport,
} from "../app/core/ports";
import { repo } from "./support/db";
import {
  acceptAssignment,
  grabAndCheckIn,
  publishE2eJob,
  submitEvidence,
} from "./support/flow";
import { login } from "./support/login";
import { clickNav, forbidDirectNavigation } from "./support/navigation";
import { fullPageScreenshot } from "./support/screenshot";

type Viewport = { width: number; height: number };

const DESKTOP: Viewport = { width: 1280, height: 720 };
const MOBILE: Viewport = { width: 390, height: 844 };

/**
 * 本票的三个 Worker（号码段 …175–177，warranty-1490 用到 …171–174；发码
 * 有 60 秒 / 号码的限频，种子账号在同一轮里刚被别的文件登录过时会限着）。
 * 银行账户由测试进程直接写库（页面填写走 #1306 的用例）：账号合法、虚构，
 * 银行 12 支行 3456 在登记范围表里——行上不标「不在登记范围内」。户名是
 * 建批那一刻的批次行快照，页面按它定位行。每人一张 NZ$120.00 的单
 * （flow.ts 夹具的统一价），验收后 PAYABLE 12000。
 */
const WORKERS = {
  workerA: {
    id: "worker-1634-a",
    phone: "+64210000175",
    role: "worker",
    bank: { accountName: "Payout Worker A", accountNumber: "12-3456-0000002-000" },
    jobTitle: "E2E payout walkthrough job A",
  },
  workerB: {
    id: "worker-1634-b",
    phone: "+64210000176",
    role: "worker",
    bank: { accountName: "Payout Worker B", accountNumber: "12-3456-0000003-000" },
    jobTitle: "E2E payout walkthrough job B",
  },
  workerC: {
    id: "worker-1634-c",
    phone: "+64210000177",
    role: "worker",
    bank: { accountName: "Payout Worker C", accountNumber: "12-3456-0000004-000" },
    jobTitle: "E2E payout walkthrough job C",
  },
} as const;

/** 财务 Operator（…178）：Run payout 与转账登记只有财务能提交
 *  （ADR 0006）。不在 app/i18n 的预置用户名表里，登记列的「操作人」
 *  按 displayName → 种子预置名 → id 本身取（#1536，#1690），这里没有
 *  displayName，显示 id。 */
const OPERATOR = {
  id: "operator-1634-finance",
  phone: "+64210000178",
  role: "operator",
  operatorPermission: "finance",
} as const;

/** 转账结果登记填的内容：流水号 / 失败原因（自由文本，不进日志）。 */
const REFERENCE_A = "TX-A-1634";
const REFERENCE_BATCH = "TX-BATCH-1634";
const REFERENCE_B = "TX-B2-1634";
const FAIL_REASON = "Bank declined the transfer (e2e walkthrough)";

/** 验收后、未进批次时的收入页三张卡（三位 Worker 从不欠 Recovery，
 *  没有「Outstanding Recovery」那张）。 */
const PAYABLE_EARNINGS = [
  ["Locked in assignments", "NZ$0.00"],
  ["Ready for payout", "NZ$120.00"],
  ["Total paid out", "NZ$0.00"],
] as const;
/** 登记已转账后的两张卡。 */
const PAID_EARNINGS = [
  ["Ready for payout", "NZ$0.00"],
  ["Total paid out", "NZ$120.00"],
] as const;
/** 登记转账失败退款后的两张卡：钱回到待打款，还没算已打款。 */
const REFUND_EARNINGS = [
  ["Ready for payout", "NZ$120.00"],
  ["Total paid out", "NZ$0.00"],
] as const;

/** 对账页的四个账组（每组都有「Difference」列，任一差异非 0 整组标红）；
 *  第五组「Payables waiting on a bank account」只是清单、没有对照值，
 *  不参与标红。标题来自 app/i18n/en/operator-reconciliation.ts 的字典。 */
const LEDGER_GROUP_TITLES = [
  "Payouts pending transfer",
  "Paid out",
  "Guarantee",
  "Recovery",
] as const;
const ALL_GROUP_TITLES = [
  ...LEDGER_GROUP_TITLES,
  "Payables waiting on a bank account",
] as const;

interface Step {
  /** 截图文件名里的一段：<轮次>-<序号>-<角色>-<描述>。 */
  shot: string;
  page: Page;
  /** 从所在页点导航进到目标页；两种宽度下都走一遍。 */
  enter: () => Promise<void>;
  /** 这一步的状态；两种宽度下都要成立。 */
  verify: () => Promise<void>;
  /** 离开这一步的动作：只在主宽度、两张截图都截完之后做。 */
  act?: () => Promise<void>;
}

/** 截一张整页图；390 宽下顺带断言页面没有横向溢出。 */
async function capture(page: Page, shot: string, viewport: Viewport) {
  if (viewport === MOBILE) {
    const scrollWidth = await page.evaluate(
      () => document.documentElement.scrollWidth,
    );
    expect(scrollWidth, `${shot}：390 宽下页面出现横向溢出`).toBeLessThanOrEqual(
      MOBILE.width,
    );
  }
  const width = viewport === DESKTOP ? "desktop" : "390";
  await fullPageScreenshot(
    page,
    `test-results/payout-1502-${shot}-${width}-en.png`,
  );
}

/** 走一步：另一宽度进一次并截图 → 主宽度进一次、截图 → 做动作。 */
async function walkthrough(primary: Viewport, step: Step): Promise<void> {
  const other = primary === DESKTOP ? MOBILE : DESKTOP;
  await step.page.setViewportSize(other);
  await step.enter();
  await step.verify();
  await capture(step.page, step.shot, other);
  await step.page.setViewportSize(primary);
  await step.enter();
  await step.verify();
  await capture(step.page, step.shot, primary);
  await step.act?.();
}

/** Worker：导航「Earnings」（底栏和桌面是同一个导航）→ 收入页。 */
async function openWorkerEarnings(page: Page): Promise<void> {
  await clickNav(page, /^Worker main navigation$/, /^Earnings$/);
  await expect(page).toHaveURL(/\/worker\/earnings$/);
}

/** Operator：窄屏（lg 以下）侧栏收起，先点 ☰ 展开（展开后它的标签变成
 *  Collapse sidebar）；宽屏没有这个按钮。 */
async function expandSidebar(page: Page): Promise<void> {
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
}

/** Operator：侧栏「Payouts & reconciliation」→ 打款页。 */
async function openOperatorPayouts(page: Page): Promise<void> {
  await expandSidebar(page);
  await clickNav(
    page,
    /^Operator main navigation$/,
    /^Payouts & reconciliation$/,
  );
  await expect(page).toHaveURL(/\/operator\/payouts$/);
}

/** Operator：侧栏「Reconciliation」→ 对账页。 */
async function openOperatorReconciliation(page: Page): Promise<void> {
  await expandSidebar(page);
  await clickNav(page, /^Operator main navigation$/, /^Reconciliation$/);
  await expect(page).toHaveURL(/\/operator\/reconciliation$/);
}

/** Operator：打款页历史行末尾的批次链接（P<批次序号>，#1310）→ 批次
 *  明细页。这是 react-router 的 <Link>（app/routes/operator.payouts.tsx 的
 *  BatchLink），点击是客户端导航，不触发整页 load，等 URL 变化。 */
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

/** 库里这一批的批次行（getPayoutBatch 按行号返回，带完整账号）。 */
// 完整账号只从 getPayoutBatch 读（#1722，ADR 0015）：listPayoutLines
// 只剩掩码，这里要核对 CSV 与明细的账号，走 export 读法。
async function batchLinesOf(
  payoutId: string,
): Promise<PayoutBatchLineForExport[]> {
  return (await repo.getPayoutBatch(payoutId))?.lines ?? [];
}

/** 一个账本账户的余额：转入 (+) − 转出 (−)，与 app/core/ledger.ts 的
 *  balances 同一口径（登记与账本同事务，ADR 0015）。 */
async function balanceOf(account: string): Promise<number> {
  let sum = 0;
  for (const entry of await repo.listLedgerEntries()) {
    if (entry.to === account) {
      sum += entry.amount;
    } else if (entry.from === account) {
      sum -= entry.amount;
    }
  }
  return sum;
}

/** 导出文件的期望内容：表头固定；数据行与库里这一批的批次行逐一相同
 *  （按行号升序），金额是两位小数的元（#1310）。 */
function expectedCsv(
  payout: Payout,
  lines: readonly PayoutBatchLineForExport[],
): string {
  const rows = [...lines]
    .sort((a, b) => a.lineNo - b.lineNo)
    .map((line) =>
      [
        line.accountName,
        line.accountNumber,
        `${Math.trunc(line.amount / 100)}.${String(line.amount % 100).padStart(2, "0")}`,
        "Worko",
        "Payout",
        `P${payout.seq}-${line.lineNo}`,
      ].join(","),
    );
  // 开头是 UTF-8 BOM（U+FEFF），用转义写、别在源码里放不可见字符。
  return `\uFEFF${[
    "Payee name,Account number,Amount,Particulars,Code,Reference",
    ...rows,
  ].join("\r\n")}\r\n`;
}

/** 批次明细表里按收款户名（建批那一刻的快照）定位的一行。 */
function batchRow(page: Page, accountName: string): Locator {
  return page
    .getByRole("table")
    .locator("tbody tr")
    .filter({ hasText: accountName });
}

/** Worker 收入页的统计卡：外壳顶栏与页头各一个「Earnings」（#910）；
 *  卡片按标签定位（有没有「未结 Recovery」卡随欠款而定，不数张数），
 *  逐张断言标签与金额同格。 */
async function expectEarningsCards(
  page: Page,
  expected: ReadonlyArray<readonly [label: string, value: string]>,
): Promise<void> {
  await expect(
    page.getByRole("heading", { level: 1, name: "Earnings" }),
  ).toHaveCount(2);
  for (const [label, value] of expected) {
    const card = page.locator("div.grid > div").filter({ hasText: label });
    await expect(card).toHaveCount(1);
    await expect(card).toContainText(value);
  }
  await expect(page.getByText("Outstanding Recovery")).toHaveCount(0);
}

/** 对账页的一个账组卡：组里每一行（含 Total 行）的 Difference 格都是
 *  NZ$0.00。列位置按表头找，不写死下标（PAYOUT_PENDING 组比别的组多一
 *  列 Worker）；行取组里的第一张表——Recovery 组的「Outstanding < 0」
 *  子表（若有）不在这张表里。 */
async function expectGroupDiffZero(page: Page, title: string): Promise<void> {
  const group = page.locator("main div.rounded-card").filter({
    has: page.getByRole("heading", { name: title, exact: true }),
  });
  await expect(group).toHaveCount(1);
  const table = group.getByRole("table").first();
  if ((await table.count()) === 0) {
    // 390 宽下表格在 hidden md:block 里（#3340），改查手机卡片的 Difference 行。
    const diffs = group
      .locator("ul.md\\:hidden > li dl > div")
      .filter({ has: page.locator("dt", { hasText: /^Difference$/ }) })
      .locator("dd");
    const diffCount = await diffs.count();
    expect(diffCount, `对账组「${title}」手机卡片没有 Difference 行`).toBeGreaterThan(0);
    for (let index = 0; index < diffCount; index++) {
      await expect(diffs.nth(index)).toHaveText("NZ$0.00");
    }
    return;
  }
  const headers = await table.locator("thead th").allTextContents();
  const diffIndex = headers.findIndex((text) => text.trim() === "Difference");
  expect(
    diffIndex,
    `对账组「${title}」表头里没有 Difference 列：${headers.join(" | ")}`,
  ).toBeGreaterThan(-1);
  const rows = table.locator("tbody tr");
  const rowCount = await rows.count();
  expect(rowCount, `对账组「${title}」没有数据行`).toBeGreaterThan(0);
  for (let index = 0; index < rowCount; index++) {
    await expect(
      rows.nth(index).getByRole("cell").nth(diffIndex),
    ).toHaveText("NZ$0.00");
  }
}

/** 对账页全貌：五个组卡标题都在，四个账组逐行差异 NZ$0.00，整页没有
 *  「Difference found」标红提示（任一组有差异才会出现，#1446）。 */
async function expectReconciliationBalanced(page: Page): Promise<void> {
  for (const title of ALL_GROUP_TITLES) {
    await expect(
      page.getByRole("heading", { name: title, exact: true }),
    ).toHaveCount(1);
  }
  for (const title of LEDGER_GROUP_TITLES) {
    await expectGroupDiffZero(page, title);
  }
  await expect(page.getByText("Difference found")).toHaveCount(0);
}

let workerA: Page;
let workerB: Page;
let workerC: Page;
let operator: Page;
const contexts: BrowserContext[] = [];

test.beforeAll(async ({ browser }) => {
  // 造数：账号、银行账户、三张已验收的单（发布 → Grab + Check-in →
  // 提交完工证据 → Requester 验收；requester-1 是种子账号，不登录）。
  // 验收给每位 Worker 记 PAYABLE 12000（NZ$120.00 的单，无 Recovery 扣回）。
  for (const worker of Object.values(WORKERS)) {
    await repo.createUser(worker);
    await repo.saveWorkerBankAccount(
      { userId: worker.id, ...worker.bank },
      new Date(),
    );
    const job = await publishE2eJob("requester-1", worker.jobTitle);
    const assignment = await grabAndCheckIn(worker.id, job.id);
    await submitEvidence(worker.id, assignment.id);
    await acceptAssignment("requester-1", assignment.id);
  }
  await repo.createUser(OPERATOR);

  const open = async (phone: string): Promise<Page> => {
    const context = await browser.newContext({ viewport: DESKTOP });
    contexts.push(context);
    const page = await context.newPage();
    // 每个账号整场只登录一次（发码 60 秒限频），登录后落在角色首页。
    await login(page, phone, "/");
    forbidDirectNavigation(page);
    return page;
  };
  workerA = await open(WORKERS.workerA.phone);
  workerB = await open(WORKERS.workerB.phone);
  workerC = await open(WORKERS.workerC.phone);
  operator = await open(OPERATOR.phone);
});

test.afterAll(async () => {
  for (const context of contexts) {
    await context.close();
  }
});

test.describe.serial("打款走通检查", () => {
  test.setTimeout(360_000);

  let payoutBatch1: Payout;
  let payoutBatch2: Payout;

  test(
    "第一轮：三位 Worker 从「Earnings」看到待打款 NZ$120.00，财务从「Payouts & reconciliation」Run payout 生成待转账批次、导出付款文件、逐行登记已转账 / 转账失败、全批登记其余行，对账页四组差异全 0，登记后的行带操作人、时间与流水号 / 原因，三位 Worker 的收入页随之变化；全程只走导航和点击",
    async () => {
      const step = (input: Step) => walkthrough(DESKTOP, input);

      // 1–3. 三位 Worker：导航「Earnings」→ 待打款 NZ$120.00、已打款
      //      NZ$0.00（验收后入 PAYABLE，还没进任何批次）。
      await step({
        shot: "round1-01-worker-a-earnings-payable",
        page: workerA,
        enter: () => openWorkerEarnings(workerA),
        verify: () => expectEarningsCards(workerA, PAYABLE_EARNINGS),
      });
      await step({
        shot: "round1-02-worker-b-earnings-payable",
        page: workerB,
        enter: () => openWorkerEarnings(workerB),
        verify: () => expectEarningsCards(workerB, PAYABLE_EARNINGS),
      });
      await step({
        shot: "round1-03-worker-c-earnings-payable",
        page: workerC,
        enter: () => openWorkerEarnings(workerC),
        verify: () => expectEarningsCards(workerC, PAYABLE_EARNINGS),
      });

      // 4. 财务：侧栏「Payouts & reconciliation」→ 统计卡与「Run payout」
      //    在位。点「Run payout」→ 二次确认弹窗（写明 Worker 数与实付
      //    总额，批次里有本票之外的残留应付时数字会变，不写死）→
      //    Confirm 建批。本票三位 Worker 各一行「待转账」NZ$120.00。
      await step({
        shot: "round1-04-operator-run-payout",
        page: operator,
        enter: () => openOperatorPayouts(operator),
        verify: async () => {
          await expect(
            operator
              .locator("div.grid > div")
              .filter({ hasText: "Payable now" }),
          ).toHaveCount(1);
          await expect(
            operator.getByRole("button", { name: "Run payout" }),
          ).toBeEnabled();
        },
        act: async () => {
          const runButton = operator.getByRole("button", {
            name: "Run payout",
          });
          await expect(runButton).toBeEnabled();
          const payoutsBefore = await repo.listPayouts();
          // PERM-047（#3092）：同源 finance 会话下不带 intent 的 POST
          //（空请求体、空表单、JSON、text/plain、未知 intent）一律 400，
          // 不生成批次；只有确认弹窗显式 intent=runPayout 才打款。
          const probeStatuses = await operator.evaluate(async () => {
            const post = (body?: BodyInit, headers?: HeadersInit) =>
              fetch("/operator/payouts", { method: "POST", body, headers }).then(
                (response) => response.status,
              );
            return [
              await post(),
              await post(new URLSearchParams()),
              await post(JSON.stringify({ intent: "runPayout" }), {
                "content-type": "application/json",
              }),
              await post("intent=runPayout", { "content-type": "text/plain" }),
              await post(new URLSearchParams({ intent: "bogus" })),
            ];
          });
          expect(probeStatuses).toEqual([400, 400, 400, 400, 400]);
          expect(await repo.listPayouts()).toHaveLength(payoutsBefore.length);
          await runButton.click();
          const dialog = operator.getByRole("dialog");
          await expect(dialog).toBeVisible();
          await expect(dialog.getByText(/Workers to pay: \d+/)).toBeVisible();
          const confirmButton = dialog.getByRole("button", {
            name: /^Confirm payout NZ\$/,
          });
          await expect(confirmButton).toBeVisible();
          const payoutPost = recordPost(operator, "/operator/payouts");
          await confirmButton.click();
          expect((await payoutPost).status()).toBe(200);
          await expect(dialog).toBeHidden();
          const created = (await repo.listPayouts()).filter(
            (payout) =>
              !payoutsBefore.some((before) => before.id === payout.id),
          );
          expect(created).toHaveLength(1);
          payoutBatch1 = created[0]!;

          // 批次行：本票三位 Worker 各一行（快照 = 写库的银行账户），
          // 都是「待转账」、金额 12000、没有 Recovery 扣回。批次里可能
          // 还有残留应付的行（含 Recovery 扣回），不断言行数。
          const mine = (await batchLinesOf(payoutBatch1.id))
            .filter((line) =>
              Object.values(WORKERS).some(
                (worker) => worker.id === line.workerId,
              ),
            )
            .sort((a, b) => a.lineNo - b.lineNo);
          expect(
            mine.map((line) => [
              line.accountName,
              line.accountNumber,
              line.amount,
              line.recovered,
              line.status,
            ]),
          ).toEqual([
            ["Payout Worker A", "12-3456-0000002-000", 12_000, 0, "pending"],
            ["Payout Worker B", "12-3456-0000003-000", 12_000, 0, "pending"],
            ["Payout Worker C", "12-3456-0000004-000", 12_000, 0, "pending"],
          ]);
        },
      });

      // 5. 财务：历史行末尾的批次链接（P<批次序号>）进明细页：九列
      //    表头齐全，本票三行与批次行快照一致、都是「待转账」，带两个
      //    登记表单。逐行登记 worker A「已转账」（记流水号）、worker B
      //    「转账失败」（原因必填），再「全批已转账」登记其余的行
      //    （worker C 与批次里可能的残留行，A、B 被跳过）；登记与账本
      //    同事务（ADR 0015）。最后导出付款文件：文件名带批次号、
      //    UTF-8 带 BOM、内容与库里这一批的批次行逐一相同。
      await step({
        shot: "round1-05-operator-batch-pending",
        page: operator,
        enter: () => openBatchDetail(operator, payoutBatch1!),
        verify: async () => {
          const seq = payoutBatch1!.seq;
          await expect(operator.locator("h1")).toHaveText(
            `Payout batch P${seq}`,
          );
          const table = operator.getByRole("table");
          await expect(table).toHaveCount(1);
          await expect(table.locator("thead th")).toHaveText([
            "Line",
            "Payee name",
            "Account number",
            "Amount",
            "Particulars",
            "Code",
            "Reference",
            "Status",
            "Transfer record",
          ]);
          await expect(table.locator("tbody tr")).toHaveCount(
            (await batchLinesOf(payoutBatch1!.id)).length,
          );
          for (const worker of Object.values(WORKERS)) {
            const bank = worker.bank;
            const lines = await batchLinesOf(payoutBatch1!.id);
            const line = lines.find(
              (candidate) => candidate.accountName === bank.accountName,
            );
            expect(line, `批次里没有 ${bank.accountName} 的行`).toBeDefined();
            const row = batchRow(operator, bank.accountName);
            await expect(row).toHaveCount(1);
            const cells = row.getByRole("cell");
            await expect(cells.nth(0)).toHaveText(String(line!.lineNo));
            await expect(cells.nth(1)).toHaveText(bank.accountName);
            await expect(cells.nth(2)).toHaveText(bank.accountNumber);
            await expect(cells.nth(3)).toHaveText("NZ$120.00");
            await expect(cells.nth(4)).toHaveText("Worko");
            await expect(cells.nth(5)).toHaveText("Payout");
            await expect(cells.nth(6)).toHaveText(`P${seq}-${line!.lineNo}`);
            await expect(cells.nth(7)).toHaveText("Pending transfer");
            // 账号在登记范围内，不标「不在登记范围内」（#1605）。
            await expect(
              row.getByTestId("branch-unregistered-badge"),
            ).toHaveCount(0);
            // 待转账的行有两个登记表单（#1441）。
            await expect(row.locator("form")).toHaveCount(2);
          }
        },
        act: async () => {
          const batchPath = `/operator/payouts/${payoutBatch1!.id}`;

          // 逐行登记 worker A「已转账」：流水号进行上的登记信息。
          const rowA = batchRow(operator, WORKERS.workerA.bank.accountName);
          await expect(rowA).toHaveCount(1);
          await rowA
            .getByLabel("Bank reference (optional)", { exact: true })
            .fill(REFERENCE_A);
          const paidPost = recordPost(operator, batchPath);
          await rowA
            .getByRole("button", { name: "Transferred", exact: true })
            .click();
          expect((await paidPost).status()).toBe(200);
          await expect(rowA.getByRole("cell").nth(7)).toHaveText("Transferred");

          // 逐行登记 worker B「转账失败」：原因必填；登记后应付退回，
          // B 的钱回到待打款，进下一批（第二轮验证）。
          const rowB = batchRow(operator, WORKERS.workerB.bank.accountName);
          await expect(rowB).toHaveCount(1);
          await rowB
            .getByLabel("Failure reason", { exact: true })
            .fill(FAIL_REASON);
          const failedPost = recordPost(operator, batchPath);
          await rowB
            .getByRole("button", { name: "Transfer failed", exact: true })
            .click();
          expect((await failedPost).status()).toBe(200);
          await expect(rowB.getByRole("cell").nth(7)).toHaveText("Failed");

          // 全批登记其余的行（#1442）：只登记还待转账的行，已登记的
          // A、B 被跳过。
          const recorded = (await batchLinesOf(payoutBatch1!.id)).filter(
            (line) => line.status === "pending",
          ).length;
          const batchForm = operator.locator(
            'form:has(input[name="intent"][value="batch-paid"])',
          );
          await expect(batchForm).toHaveCount(1);
          await batchForm
            .getByLabel("Bank reference (optional, written to every line)")
            .fill(REFERENCE_BATCH);
          const batchPost = recordPost(operator, batchPath);
          await batchForm
            .getByRole("button", { name: "Mark all as transferred" })
            .click();
          expect((await batchPost).status()).toBe(200);
          await expect(operator.getByRole("status")).toHaveText(
            `Lines recorded: ${recorded}, lines skipped: 2`,
          );
          // 全部行都有结果：登记表单收起。
          await expect(
            operator.getByRole("table").locator("tbody form"),
          ).toHaveCount(0);

          // 落库核对：除 B（失败）外全部已转账；登记记录（#1311）各带
          // 流水号 / 原因与操作人；账本上 A、C 进 PAIDOUT，B 的应付
          // 原路退回 PAYABLE。
          const afterLines = await batchLinesOf(payoutBatch1!.id);
          for (const line of afterLines) {
            expect(line.status).toBe(
              line.accountName === WORKERS.workerB.bank.accountName
                ? "failed"
                : "paid",
            );
          }
          const results = (await repo.listPayoutLineResults()).filter(
            (result) =>
              afterLines.some((line) => line.id === result.payoutLineId),
          );
          expect(results).toHaveLength(afterLines.length);
          const resultOf = (accountName: string) => {
            const line = afterLines.find(
              (candidate) => candidate.accountName === accountName,
            )!;
            return results.find(
              (result) => result.payoutLineId === line.id,
            )!;
          };
          expect(resultOf(WORKERS.workerA.bank.accountName)).toMatchObject({
            outcome: "paid",
            bankReference: REFERENCE_A,
            operatorId: OPERATOR.id,
          });
          expect(resultOf(WORKERS.workerB.bank.accountName)).toMatchObject({
            outcome: "failed",
            reason: FAIL_REASON,
            operatorId: OPERATOR.id,
          });
          expect(resultOf(WORKERS.workerC.bank.accountName)).toMatchObject({
            outcome: "paid",
            bankReference: REFERENCE_BATCH,
            operatorId: OPERATOR.id,
          });
          expect(await balanceOf(`PAIDOUT:${WORKERS.workerA.id}`)).toBe(12_000);
          expect(
            await balanceOf(`PAYOUT_PENDING:${WORKERS.workerA.id}`),
          ).toBe(0);
          expect(await balanceOf(`PAYABLE:${WORKERS.workerB.id}`)).toBe(12_000);
          expect(
            await balanceOf(`PAYOUT_PENDING:${WORKERS.workerB.id}`),
          ).toBe(0);
          expect(await balanceOf(`PAIDOUT:${WORKERS.workerC.id}`)).toBe(12_000);

          // 导出付款文件：整批导出（含批次里可能的残留行），内容与库里
          // 的批次行逐一对照。下载走整页请求，放在动作最后。
          const downloadPromise = operator.waitForEvent("download");
          await operator.getByRole("link", { name: "Download CSV" }).click();
          const download = await downloadPromise;
          expect(download.suggestedFilename()).toBe(
            `payout-P${payoutBatch1!.seq}.csv`,
          );
          const savedPath = await download.path();
          if (!savedPath) {
            throw new Error("付款文件下载没有落盘");
          }
          const csvBytes = await readFile(savedPath);
          // UTF-8 带 BOM，按字节断言：TextDecoder 默认按 spec 剥掉开头
          // 的 BOM，解码时要 ignoreBOM: true（保留 BOM）。
          expect([...csvBytes.subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
          const csv = new TextDecoder("utf-8", { ignoreBOM: true }).decode(
            csvBytes,
          );
          expect(csv).toBe(
            expectedCsv(
              payoutBatch1!,
              await batchLinesOf(payoutBatch1!.id),
            ),
          );
          // 上面的期望是用库里的批次行拼的；再用字面量直接钉住票面要的
          // A/B/C 三行（户名、账号、NZ$120.00 写成 120.00、本批流水号）。
          const csvRows = csv.split("\r\n");
          for (const [name, account] of [
            ["Payout Worker A", "12-3456-0000002-000"],
            ["Payout Worker B", "12-3456-0000003-000"],
            ["Payout Worker C", "12-3456-0000004-000"],
          ] as const) {
            expect(csvRows).toContainEqual(
              expect.stringMatching(
                new RegExp(
                  `^${name},${account},120\\.00,Worko,Payout,P${payoutBatch1!.seq}-\\d+$`,
                ),
              ),
            );
          }
        },
      });

      // 6. 财务：同一条路重进明细页核对登记结果（已落库）：A、C
      //    「Transferred」、B「Failed」；登记列显示操作人（本票财务不在
      //    预置用户名表里，按 #1690 的口径显示 id 本身）、登记时间与流水
      //    号 / 失败原因；登记表单收起。B 的退款落库核对：PAYOUT_PENDING
      //    清零、PAYABLE 回到 12000、PAIDOUT 仍是 0。
      await step({
        shot: "round1-06-operator-batch-recorded",
        page: operator,
        enter: () => openBatchDetail(operator, payoutBatch1!),
        verify: async () => {
          await expect(operator.locator("h1")).toHaveText(
            `Payout batch P${payoutBatch1!.seq}`,
          );
          const recordNote = {
            [WORKERS.workerA.bank.accountName]: REFERENCE_A,
            [WORKERS.workerB.bank.accountName]: FAIL_REASON,
            [WORKERS.workerC.bank.accountName]: REFERENCE_BATCH,
          };
          for (const worker of Object.values(WORKERS)) {
            const bank = worker.bank;
            const failed = bank.accountName === WORKERS.workerB.bank.accountName;
            const row = batchRow(operator, bank.accountName);
            await expect(row).toHaveCount(1);
            await expect(row.locator("form")).toHaveCount(0);
            await expect(row.getByRole("cell").nth(7)).toHaveText(
              failed ? "Failed" : "Transferred",
            );
            const record = row.getByRole("cell").nth(8);
            await expect(record.locator("dt")).toHaveText(
              failed
                ? ["Operator", "Recorded at", "Failure reason"]
                : ["Operator", "Recorded at", "Bank reference"],
            );
            // 操作人按 #1690 的口径显示：这个财务账号没有 displayName、
            // 也不在种子预置名表里，显示 id 本身。
            await expect(record.locator("dd")).toContainText([
              OPERATOR.id,
              /\d{4}/,
              recordNote[bank.accountName]!,
            ]);
          }
        },
        act: async () => {
          expect(await balanceOf(`PAYABLE:${WORKERS.workerB.id}`)).toBe(12_000);
          expect(
            await balanceOf(`PAYOUT_PENDING:${WORKERS.workerB.id}`),
          ).toBe(0);
          expect(await balanceOf(`PAIDOUT:${WORKERS.workerB.id}`)).toBe(0);
        },
      });

      // 7. 财务：侧栏「Reconciliation」→ 五个组卡标题都在，四个账组
      //    逐行差异 NZ$0.00，整页没有「Difference found」（登记与账本
      //    同事务，四组守恒；保证组配对记账，Recovery 组守恒）。
      await step({
        shot: "round1-07-operator-reconciliation",
        page: operator,
        enter: () => openOperatorReconciliation(operator),
        verify: () => expectReconciliationBalanced(operator),
      });

      // 8. Worker A：收入页待打款清零、已打款 NZ$120.00。
      await step({
        shot: "round1-08-worker-a-earnings-paid",
        page: workerA,
        enter: () => openWorkerEarnings(workerA),
        verify: () => expectEarningsCards(workerA, PAID_EARNINGS),
      });

      // 9. Worker C：同 A（全批登记的行）。
      await step({
        shot: "round1-09-worker-c-earnings-paid",
        page: workerC,
        enter: () => openWorkerEarnings(workerC),
        verify: () => expectEarningsCards(workerC, PAID_EARNINGS),
      });

      // 10. Worker B：登记失败退款，待打款回到 NZ$120.00、已打款
      //     NZ$0.00。
      await step({
        shot: "round1-10-worker-b-earnings-refund",
        page: workerB,
        enter: () => openWorkerEarnings(workerB),
        verify: () => expectEarningsCards(workerB, REFUND_EARNINGS),
      });
    },
  );

  test(
    "第二轮：转账失败的 worker B 从导航再走一遍——财务 Run payout 只给他生成一批（弹窗与批次都恰好一行）、登记已转账，对账页四组差异仍全 0，收入页待打款 NZ$0.00、已打款 NZ$120.00；全程只走导航和点击",
    async () => {
      const step = (input: Step) => walkthrough(DESKTOP, input);

      // 11. 财务：打款页待打款回到 NZ$120.00（只有 B 的退款；缺银行
      //     账户的应付不进批次，不在这张卡里）。Run payout：此刻只有
      //     worker B 名下有应付（其他有银行账户的 Worker 都已登记），
      //     弹窗与批次都恰好一行。
      await step({
        shot: "round2-11-operator-run-payout-again",
        page: operator,
        enter: () => openOperatorPayouts(operator),
        verify: async () => {
          const payableCard = operator
            .locator("div.grid > div")
            .filter({ hasText: "Payable now" });
          await expect(payableCard).toHaveCount(1);
          await expect(payableCard).toContainText("NZ$120.00");
        },
        act: async () => {
          const runButton = operator.getByRole("button", {
            name: "Run payout",
          });
          await expect(runButton).toBeEnabled();
          const payoutsBefore = await repo.listPayouts();
          await runButton.click();
          const dialog = operator.getByRole("dialog");
          await expect(dialog.getByText("Workers to pay: 1")).toBeVisible();
          await expect(
            dialog.getByText("Actual payout: NZ$120.00"),
          ).toBeVisible();
          const payoutPost = recordPost(operator, "/operator/payouts");
          await dialog
            .getByRole("button", { name: "Confirm payout NZ$120.00" })
            .click();
          expect((await payoutPost).status()).toBe(200);
          await expect(dialog).toBeHidden();
          const created = (await repo.listPayouts()).filter(
            (payout) =>
              !payoutsBefore.some((before) => before.id === payout.id),
          );
          expect(created).toHaveLength(1);
          payoutBatch2 = created[0]!;
          expect(await batchLinesOf(payoutBatch2.id)).toMatchObject([
            {
              workerId: WORKERS.workerB.id,
              accountName: WORKERS.workerB.bank.accountName,
              accountNumber: WORKERS.workerB.bank.accountNumber,
              amount: 12_000,
              recovered: 0,
              status: "pending",
            },
          ]);
        },
      });

      // 12. 财务：批次链接进第二批明细页：恰好一行，九格与批次行一致；
      //     逐行登记「已转账」，B 的钱进 PAIDOUT，待打款清零。
      await step({
        shot: "round2-12-operator-batch-two",
        page: operator,
        enter: () => openBatchDetail(operator, payoutBatch2!),
        verify: async () => {
          await expect(operator.locator("h1")).toHaveText(
            `Payout batch P${payoutBatch2!.seq}`,
          );
          const table = operator.getByRole("table");
          await expect(table).toHaveCount(1);
          const rows = table.locator("tbody tr");
          await expect(rows).toHaveCount(1);
          const cells = rows.first().getByRole("cell");
          await expect(cells).toHaveCount(9);
          for (const [index, text] of [
            "1",
            WORKERS.workerB.bank.accountName,
            WORKERS.workerB.bank.accountNumber,
            "NZ$120.00",
            "Worko",
            "Payout",
            `P${payoutBatch2!.seq}-1`,
            "Pending transfer",
          ].entries()) {
            await expect(cells.nth(index)).toHaveText(text);
          }
        },
        act: async () => {
          const batchPath = `/operator/payouts/${payoutBatch2!.id}`;
          const row = batchRow(operator, WORKERS.workerB.bank.accountName);
          await expect(row).toHaveCount(1);
          await row
            .getByLabel("Bank reference (optional)", { exact: true })
            .fill(REFERENCE_B);
          const paidPost = recordPost(operator, batchPath);
          await row
            .getByRole("button", { name: "Transferred", exact: true })
            .click();
          expect((await paidPost).status()).toBe(200);
          await expect(row.getByRole("cell").nth(7)).toHaveText("Transferred");
          const line = (await batchLinesOf(payoutBatch2!.id))[0]!;
          expect(line.status).toBe("paid");
          expect(
            (await repo.listPayoutLineResults()).filter(
              (result) => result.payoutLineId === line.id,
            ),
          ).toMatchObject([
            {
              outcome: "paid",
              bankReference: REFERENCE_B,
              operatorId: OPERATOR.id,
            },
          ]);
          expect(await balanceOf(`PAIDOUT:${WORKERS.workerB.id}`)).toBe(12_000);
          expect(await balanceOf(`PAYABLE:${WORKERS.workerB.id}`)).toBe(0);
          expect(
            await balanceOf(`PAYOUT_PENDING:${WORKERS.workerB.id}`),
          ).toBe(0);
        },
      });

      // 13. 财务：对账页四组差异仍全 0（B 的钱走了
      //     PAYABLE → PAYOUT_PENDING → PAIDOUT 一圈，账是平的）。
      await step({
        shot: "round2-13-operator-reconciliation-again",
        page: operator,
        enter: () => openOperatorReconciliation(operator),
        verify: () => expectReconciliationBalanced(operator),
      });

      // 14. Worker B：待打款 NZ$0.00、已打款回到 NZ$120.00（票面验收：
      //     Total paid out = 原金额）。
      await step({
        shot: "round2-14-worker-b-earnings-paid",
        page: workerB,
        enter: () => openWorkerEarnings(workerB),
        verify: () => expectEarningsCards(workerB, PAID_EARNINGS),
      });
    },
  );
});
