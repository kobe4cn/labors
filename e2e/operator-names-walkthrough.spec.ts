// Operator 后台名字走通检查（#1691，#1536 拆 3/3 的收尾票）：用真实注册
// 的非预置账号（一个有显示名、一个没有）从 Operator 导航依次进 Credential
// 审核、Recovery、对账、质保队列与 Claim 详情、打款批次明细、Dispute 证据
// 页，外加外壳顶栏与账号页，断言名字按全站统一口径显示——displayName →
// 种子预置名 → 用户 id 本身（app/operator/user-names.ts 的 userDisplayName）
// ——且没有「Unknown user」、没有手机号（ADR 0013：手机号不下发）。
// 除登录（/login）外全程只用导航和页面点击：登录后把 page.goto 换成直接
// 抛错的函数，写成 goto 会当场红。
//
// 三个名字分支各有一处按元素断言（先断言目标元素存在且唯一，再做否定
// 断言）：
// - displayName：「Wallace Booth」（Worker，Claim 队列 / 详情、Credential
//   队列、Recovery 行、对账待转账组）与「Ops Alice」（财务 Operator：外壳
//   顶栏、账号页、批次登记记录的操作人、Dispute 裁决提交人）；
// - 种子预置名：「Requester 1」（种子 requester-1，Claim 队列 / 详情、
//   Dispute 聊天发送人）；
// - 用户 id 本身：没有显示名的 worker-1691-plain（Credential 队列、
//   Recovery 行、对账待转账组、Claim 返修单 Worker、Dispute 聊天发送人）。
//
// 每步（一个稳定状态）从导航入口进一次、核对、截一张整页 en 截图（文件名
// test-results/operator-names-1691-<序号>-<描述>-desktop-en.png）。动作在
// 截图之后做，动作后的结果由下一步从导航重新进来核对（确认落库，不只是
// 当前页的即时反馈）。
//
// 自成一个文件：用自己的账号和 Job，不依赖也不改动主链路的金额断言。造数
// （发布、验收、Recovery 配对账、Claim 发起与拒绝、Dispute 与裁决、聊天、
// Run payout、登记一行已转账）走 flow.ts 夹具与真实命令门面；只有 Claim 的
// 另派走界面（财务表单，也是本票要核对的名字来源）。
//
// 收尾账务保持成对冲平：Recovery 照 Guarantee 赔付的真实记账记一对账
// （GUARANTEE 净额恒为 0，#334 用例同款），Run payout 与登记本身账实一致，
// 整场跑完对账页四组差异仍是 NZ$0.00，不打乱后面的 payout-walkthrough
//（本文件按文件名字母序排在它之前）。
import {
  expect,
  test,
  type BrowserContext,
  type Locator,
  type Page,
} from "@playwright/test";

import { createChat } from "../app/core/chat";
import { FakeNotifier } from "../app/core/fakes";
import type { Payout } from "../app/core/ports";
import { PostgresChatStore } from "../app/db/postgres-chat-store";
import { marketplace, pool, repo } from "./support/db";
import { cardOf, cell, rowsOf } from "./support/detail-rows";
import {
  acceptAssignment,
  grabAndCheckIn,
  publishE2eJob,
  raiseE2eDisputeWithPhoto,
  raiseWarrantyClaim,
  rejectOnce,
  refuseWarrantyClaim,
  submitE2eCredential,
  submitEvidence,
  submitMoneyVerdict,
} from "./support/flow";
import { login } from "./support/login";
import { clickNav, forbidDirectNavigation } from "./support/navigation";
import { fullPageScreenshot } from "./support/screenshot";

const DESKTOP = { width: 1280, height: 720 };

/**
 * 本票专用账号（号码段 …185–187，本票开始前 grep 过全仓没有占用；发码有
 * 60 秒 / 号码的限频，Operator 整场只登录一次）。三个名字分支：
 * - workerNamed 有显示名，Worker 名各页显示「Wallace Booth」；
 * - workerPlain 没有显示名、也不在预置账号的名字表里，各页显示 id 本身；
 * - 财务 Operator 有显示名，外壳顶栏 / 账号页显示「Ops Alice」，批次登记
 *   的操作人与 Dispute 裁决提交人也是它。另派只有财务能提交（ADR 0006）。
 * requester 用种子 requester-1（预置名「Requester 1」，不登录）。
 */
const ACCOUNTS = {
  workerNamed: { id: "worker-1691-named", phone: "+64210000185", role: "worker" },
  workerPlain: { id: "worker-1691-plain", phone: "+64210000186", role: "worker" },
  operator: {
    id: "operator-1691-finance",
    phone: "+64210000187",
    role: "operator",
    operatorPermission: "finance",
  },
} as const;

const NAMED_DISPLAY = "Wallace Booth";
const OPERATOR_DISPLAY = "Ops Alice";
/** 种子 requester-1 的预置名（app/i18n 的 userNameKey 静态映射）。 */
const SEED_REQUESTER_DISPLAY = "Requester 1";

/** 银行账户（测试进程直写，#1306 的用例同款）：银行 12 支行 3456 在登记
 *  范围表里。户名是建批那一刻的批次行快照，页面按它定位行。 */
const BANK = {
  workerNamed: { accountName: "Names Walk Named", accountNumber: "12-3456-0000005-000" },
  workerPlain: { accountName: "Names Walk Plain", accountNumber: "12-3456-0000006-000" },
} as const;

const JOB_TITLE = {
  a: "E2E operator names walkthrough job A",
  b: "E2E operator names walkthrough job B",
  c: "E2E operator names walkthrough job C",
} as const;

const CLAIM_DESCRIPTION = "The deck railing is still wobbly after the visit";
const REPAIR_FEE = 5000;
/** 裁决提交后登记的流水号（批次登记记录里按它定位操作人所在行）。 */
const BANK_REFERENCE = "TX-1691-NAMED";
/** Dispute 聊天的两条消息（互不相同，也不同于 Dispute 说明的固定文案）。 */
const CHAT_FROM_WORKER = "Chat from the worker: I finished the fence on Tuesday.";
const CHAT_FROM_REQUESTER =
  "Chat from the requester: the gate hinge is still squeaking.";

/** 手机号否定断言用的片段：两位 Worker 与 Operator 的号码都盖上。 */
const PHONE_FRAGMENTS = ["+6421", "021 000", "000185", "000186", "000187"];

/**
 * 外壳顶栏的 Operator 名字：页头里唯一的 span.min-w-0.truncate.font-medium
 * （app/ui/shell-operator.tsx）。按元素断言，不整页搜字。
 */
function shellName(page: Page): Locator {
  return page.locator("header span.min-w-0.truncate.font-medium");
}

/** 外壳顶栏显示的是财务 Operator 的显示名（每页都核对一遍）。 */
async function expectShellShowsDisplayName(page: Page): Promise<void> {
  const name = shellName(page);
  await expect(name).toHaveCount(1);
  await expect(name).toHaveText(OPERATOR_DISPLAY);
}

/** 本页没有「Unknown user」、没有手机号（否定断言前调用方已断言目标
 *  元素存在且唯一；只搜 main，外壳顶栏的名字与本断言无关）。 */
async function expectNoUnknownUserOrPhone(page: Page): Promise<void> {
  const main = page.getByRole("main");
  await expect(main.getByText("Unknown user")).toHaveCount(0);
  const text = await main.innerText();
  for (const fragment of PHONE_FRAGMENTS) {
    expect(text, `页面出现了手机号片段 ${fragment}`).not.toContain(fragment);
  }
}

/**
 * 财务 Operator：侧栏入口（窄屏先点 ☰ 展开；桌面没有这个按钮）。入口唯一
 * 由 clickNav 断言，点开后核对地址。
 */
async function openOperatorPage(
  page: Page,
  nav: RegExp,
  path: RegExp,
): Promise<void> {
  const expand = page.getByRole("button", { name: "Expand sidebar", exact: true });
  if ((await expand.count()) > 0) {
    await expand.click();
    await expect(
      page.getByRole("button", { name: "Collapse sidebar", exact: true }),
    ).toHaveCount(1);
  }
  await clickNav(page, /^Operator main navigation$/, nav);
  await expect(page).toHaveURL(path);
}

/** 打款页历史行末尾的批次链接（P<批次序号>）→ 批次明细页（写法照
 *  payout-walkthrough：react-router 的 Link，客户端导航等 URL 变化）。 */
async function openBatchDetail(page: Page, payout: Payout): Promise<void> {
  await openOperatorPage(
    page,
    /^Payouts & reconciliation$/,
    /\/operator\/payouts$/,
  );
  const link = page.getByRole("link", { name: `P${payout.seq}`, exact: true });
  await expect(link).toHaveCount(1);
  await Promise.all([
    page.waitForURL(new RegExp(`/operator/payouts/${payout.id}$`)),
    link.click(),
  ]);
  await expect(page).toHaveURL(new RegExp(`/operator/payouts/${payout.id}$`));
}

/** Dispute 列表里这张单的链接 → 证据页。 */
async function openDisputeEvidence(
  page: Page,
  jobTitle: string,
  assignmentId: string,
): Promise<void> {
  await openOperatorPage(page, /^Dispute$/, /\/operator\/disputes$/);
  const link = page.getByRole("link", { name: jobTitle, exact: true });
  await expect(link).toHaveCount(1);
  await Promise.all([
    page.waitForURL(new RegExp(`/operator/disputes/${assignmentId}$`)),
    link.click(),
  ]);
  await expect(page).toHaveURL(new RegExp(`/operator/disputes/${assignmentId}$`));
}

/** 质保队列里这张 Job 的那一行（按 Job 标题过滤；恰好一行由调用方断言）。 */
function claimQueueRow(page: Page, jobTitle: string): Locator {
  return page.locator("table tbody tr").filter({ hasText: jobTitle });
}

/** 截一张整页图。 */
async function capture(page: Page, shot: string): Promise<void> {
  await fullPageScreenshot(
    page,
    `test-results/operator-names-1691-${shot}-desktop-en.png`,
  );
}

interface Step {
  /** 截图文件名里的一段：<序号>-<描述>。 */
  shot: string;
  /** 从所在页点导航进到目标页。 */
  enter: () => Promise<void>;
  /** 这一步的状态。 */
  verify: () => Promise<void>;
  /** 离开这一步的动作：截图之后做。 */
  act?: () => Promise<void>;
}

/** 走一步：进 → 核对 → 截图 → 动作。 */
async function step(page: Page, { shot, enter, verify, act }: Step): Promise<void> {
  await enter();
  await verify();
  await capture(page, shot);
  await act?.();
}

let operator: Page;
const contexts: BrowserContext[] = [];
let credentialNamedId: string | undefined;
// 证号带本次运行的后缀：审核队列里可能还有别的用例留下的同类型待审
// 申请（CI 全量 e2e 共用一个库），按证号定位才唯一。
const LICENCE_SUFFIX = Date.now().toString(36);
const LICENCE_NAMED = `E2E-OPSNAME-NAMED-${LICENCE_SUFFIX}`;
const LICENCE_PLAIN = `E2E-OPSNAME-PLAIN-${LICENCE_SUFFIX}`;
let credentialPlainId: string | undefined;

/** beforeAll 造好的数传给用例：打款批次、Job A 的 Assignment（Claim 归属）
 *  与 Job C 的 Assignment（Dispute 证据页地址）——这三样界面上都拿不到。 */
const fixture: {
  payout?: Payout;
  assignmentAId?: string;
  assignmentCId?: string;
} = {};

test.beforeAll(async ({ browser }) => {
  // 造数：账号与显示名、银行账户、三张单（A/B 验收进应付、C 打回进
  // Dispute）、Claim（发起后原 Worker 拒绝，财务才能另派）、裁决与聊天、
  // Credential 申请两条。requester 全用种子 requester-1，不登录。
  await repo.createUser(ACCOUNTS.workerNamed);
  await repo.createUser(ACCOUNTS.workerPlain);
  await repo.createUser(ACCOUNTS.operator);
  await repo.updateUserDisplayName(ACCOUNTS.workerNamed.id, NAMED_DISPLAY);
  await repo.updateUserDisplayName(ACCOUNTS.operator.id, OPERATOR_DISPLAY);
  await repo.saveWorkerBankAccount(
    { userId: ACCOUNTS.workerNamed.id, ...BANK.workerNamed },
    new Date(),
  );
  await repo.saveWorkerBankAccount(
    { userId: ACCOUNTS.workerPlain.id, ...BANK.workerPlain },
    new Date(),
  );

  // Job A（workerNamed）与 Job B（workerPlain）：发布 → Grab + Check-in →
  // 提交完工证据 → Requester 验收（12000 分 PAYABLE，进 Run payout）。
  const jobA = await publishE2eJob("requester-1", JOB_TITLE.a);
  const assignmentA = await grabAndCheckIn(ACCOUNTS.workerNamed.id, jobA.id);
  fixture.assignmentAId = assignmentA.id;
  await submitEvidence(ACCOUNTS.workerNamed.id, assignmentA.id);
  await acceptAssignment("requester-1", assignmentA.id);
  const jobB = await publishE2eJob("requester-1", JOB_TITLE.b);
  const assignmentB = await grabAndCheckIn(ACCOUNTS.workerPlain.id, jobB.id);
  await submitEvidence(ACCOUNTS.workerPlain.id, assignmentB.id);
  await acceptAssignment("requester-1", assignmentB.id);

  // Job C（workerPlain）：验收前被打回一次 → Worker 带照片发起 Dispute →
  // 财务提交资金裁决（待财务确认；确认才动钱，这里不动）。再以双方身份
  // 各发一条聊天：证据页聊天发送人一个显示 id、一个显示种子预置名。
  const jobC = await publishE2eJob("requester-1", JOB_TITLE.c);
  const assignmentC = await grabAndCheckIn(ACCOUNTS.workerPlain.id, jobC.id);
  fixture.assignmentCId = assignmentC.id;
  await submitEvidence(ACCOUNTS.workerPlain.id, assignmentC.id);
  await rejectOnce("requester-1", assignmentC.id);
  await raiseE2eDisputeWithPhoto(ACCOUNTS.workerPlain.id, assignmentC.id);
  await submitMoneyVerdict(ACCOUNTS.operator.id, assignmentC.id, {
    kind: "payWorker",
  });
  const chat = createChat({
    clock: { now: () => new Date() },
    repo,
    store: new PostgresChatStore(pool),
    notifier: new FakeNotifier(),
  });
  const workerPlainUser = await repo.getUser(ACCOUNTS.workerPlain.id);
  const requesterUser = await repo.getUser("requester-1");
  if (workerPlainUser === undefined || requesterUser === undefined) {
    throw new Error("聊天发送人账号不存在");
  }
  await chat.send(workerPlainUser, assignmentC.id, CHAT_FROM_WORKER);
  await chat.send(requesterUser, assignmentC.id, CHAT_FROM_REQUESTER);

  // Job A 的质保 Claim：Requester 发起、原 Worker（workerNamed）拒绝——
  // refused 之后财务才能另派（另派走界面，不写账本；确认才记账，这里
  // 不确认，Claim 停在 reassigned）。
  const claim = await raiseWarrantyClaim(
    "requester-1",
    assignmentA.id,
    CLAIM_DESCRIPTION,
  );
  await refuseWarrantyClaim(ACCOUNTS.workerNamed.id, claim.id);

  // Credential 申请两条（证号唯一，审核页按证号定位）。
  const credentialNamed = await submitE2eCredential(
    ACCOUNTS.workerNamed.id,
    "electrician",
    LICENCE_NAMED,
  );
  const credentialPlain = await submitE2eCredential(
    ACCOUNTS.workerPlain.id,
    "plumber",
    LICENCE_PLAIN,
  );
  credentialNamedId = credentialNamed.id;
  credentialPlainId = credentialPlain.id;

  // Run payout（真实命令门面，财务身份）：A、B 的应付进同一批「待转账」。
  // 批次里可能有本票之外的残留应付行，断言一律按收款户名定位自己的行。
  const payout = await marketplaceRunPayout(ACCOUNTS.operator.id);
  // workerNamed 那一行登记「已转账」：批次明细页的登记记录里操作人显示
  // 「Ops Alice」。workerPlain 的行保持待转账：对账页待转账组按 id 显示。
  const lines = await repo.listPayoutLines();
  const namedLine = lines.find(
    (line) => line.payoutId === payout.id && line.accountName === BANK.workerNamed.accountName,
  );
  if (namedLine === undefined) {
    throw new Error(`批次里没有 ${BANK.workerNamed.accountName} 的行`);
  }
  await marketplace().recordPayoutLineResult(ACCOUNTS.operator.id, payout.id, {
    lineId: namedLine.id,
    outcome: "paid",
    bankReference: BANK_REFERENCE,
    reason: undefined,
  });
  fixture.payout = payout;

  // Recovery 夹具（#334 用例同款）：Run payout 之后才记——runPayout 会把
  // 在押 Recovery 从应付里扣回（PAYABLE → RECOVERY 的扣回分录），先记就
  // 会被这一批冲平。照 Guarantee 赔付的真实记账记一对账，GUARANTEE 净额
  // 恒为 0，对账页 Recovery 组守恒。两位 Worker 各欠一笔（金额不同，行
  // 按名字 + 金额定位）。
  await repo.appendLedgerEntry({
    at: new Date(),
    from: "GUARANTEE",
    to: "REQUESTER:requester-1",
    amount: 5000,
    memo: "Guarantee payout for operator names walkthrough (e2e fixture)",
  });
  await repo.appendLedgerEntry({
    at: new Date(),
    from: `RECOVERY:${ACCOUNTS.workerNamed.id}`,
    to: "GUARANTEE",
    amount: 5000,
    memo: "Recovery for operator names walkthrough (e2e fixture)",
  });
  await repo.appendLedgerEntry({
    at: new Date(),
    from: "GUARANTEE",
    to: "REQUESTER:requester-1",
    amount: 4000,
    memo: "Guarantee payout for operator names walkthrough (e2e fixture)",
  });
  await repo.appendLedgerEntry({
    at: new Date(),
    from: `RECOVERY:${ACCOUNTS.workerPlain.id}`,
    to: "GUARANTEE",
    amount: 4000,
    memo: "Recovery for operator names walkthrough (e2e fixture)",
  });

  // 唯一登录的账号：财务 Operator（发码 60 秒限频），登录后落在角色首页。
  const context = await browser.newContext({ viewport: DESKTOP });
  contexts.push(context);
  operator = await context.newPage();
  await login(operator, ACCOUNTS.operator.phone, "/");
  forbidDirectNavigation(operator);
});

test.afterAll(async () => {
  // Credential 申请退回，审核队列恢复原样（写法照 #1689 的收尾）。
  for (const id of [credentialNamedId, credentialPlainId]) {
    if (id !== undefined) {
      await repo.reviewCredential(id, {
        status: "rejected",
        reason: "照片模糊，请重拍证件页",
        reviewedBy: ACCOUNTS.operator.id,
        reviewedAt: new Date(),
      });
    }
  }
  for (const context of contexts) {
    await context.close();
  }
});

/** Run payout 的门面调用（db.ts 的 marketplace 组装，财务身份）。 */
function marketplaceRunPayout(operatorId: string): Promise<Payout> {
  return marketplace().runPayout(operatorId);
}

test.describe.serial("Operator 名字走通检查", () => {
  test.setTimeout(300_000);

  test(
    "财务 Operator 从导航依次进账号页、Credential 审核、Recovery、对账、质保队列与 Claim 详情（另派给没有显示名的 Worker）、打款批次明细、Dispute 证据页：名字按 displayName → 种子预置名 → 用户 id 显示，没有 Unknown user 和手机号，每页截图（#1691 验收标准 3）",
    async () => {
      const payout = fixture.payout;
      if (payout === undefined || fixture.assignmentAId === undefined) {
        throw new Error("beforeAll 没有建出打款批次或 Job A");
      }
      // Claim id 界面上拿不到：按 Assignment 从库里取（写法照
      // warranty-walkthrough 的 claimIdOf；Assignment 本场新建，恰好一条）。
      const claimRows = await pool.query<{ id: string }>(
        "select id from warranty_claims where assignment_id = $1",
        [fixture.assignmentAId],
      );
      expect(claimRows.rows).toHaveLength(1);
      const claimId = claimRows.rows[0]?.id ?? "";

      // 0. 根布局的「Account」链接（登录即显示）→ 账号页：外壳顶栏是
      //    「Ops Alice」，本页姓名表单也是它；没有 Unknown user 和手机号。
      await step(operator, {
        shot: "00-account-shell",
        enter: async () => {
          const accountLink = operator.getByRole("link", {
            name: "Account",
            exact: true,
          });
          await expect(accountLink).toHaveCount(1);
          await Promise.all([
            operator.waitForURL(/\/account$/),
            accountLink.click(),
          ]);
          await expect(operator).toHaveURL(/\/account$/);
        },
        verify: async () => {
          await expectShellShowsDisplayName(operator);
          const displayName = operator.getByLabel("Display name");
          await expect(displayName).toHaveCount(1);
          await expect(displayName).toHaveValue(OPERATOR_DISPLAY);
          await expectNoUnknownUserOrPhone(operator);
        },
      });

      // 1. 侧栏「Credential review」→ 审核队列：每条申请一个 <dl>，按
      //    证号的 <dd> 找到申请，再取「Worker」那组的 <dd>：
      //    有显示名的显示「Wallace Booth」、没有的显示 id 本身。
      await step(operator, {
        shot: "01-credentials",
        enter: () =>
          openOperatorPage(
            operator,
            /^Credential review$/,
            /\/operator\/credentials$/,
          ),
        verify: async () => {
          await expectShellShowsDisplayName(operator);
          const workerOf = (licence: string) =>
            operator
              .locator("dl")
              .filter({
                has: operator.locator("dd", {
                  hasText: new RegExp(`^${licence}$`),
                }),
              })
              .locator("div")
              .filter({ has: operator.locator("dt", { hasText: /^Worker$/ }) })
              .locator("dd");
          await expect(workerOf(LICENCE_NAMED)).toHaveText(
            NAMED_DISPLAY,
          );
          await expect(workerOf(LICENCE_PLAIN)).toHaveText(
            ACCOUNTS.workerPlain.id,
          );
          await expectNoUnknownUserOrPhone(operator);
        },
      });

      // 2. 侧栏「Recovery」→ 处理页：两位 Worker 各一行（有显示名的显示
      //    显示名，没有的显示 id），欠款金额各行不同，按名字 + 金额定位。
      await step(operator, {
        shot: "02-recoveries",
        enter: () =>
          openOperatorPage(operator, /^Recovery$/, /\/operator\/recoveries$/),
        verify: async () => {
          await expectShellShowsDisplayName(operator);
          const namedRow = operator.getByRole("row", { name: /Wallace Booth/ });
          await expect(namedRow).toHaveCount(1);
          await expect(namedRow.getByText("NZ$50.00", { exact: true })).toHaveCount(1);
          const plainRow = operator.getByRole("row", {
            name: /worker-1691-plain/,
          });
          await expect(plainRow).toHaveCount(1);
          await expect(plainRow.getByText("NZ$40.00", { exact: true })).toHaveCount(1);
          await expectNoUnknownUserOrPhone(operator);
        },
      });

      // 3. 侧栏「Reconciliation」→ 对账页：五组标题都在，四个账组逐行
      //    差异 NZ$0.00（整页没有「Difference found」）；待转账组里没有
      //    显示名的 Worker 按 id 一行（有显示名那位的行已登记进 Paid out，
      //    不再出现在待转账组）。
      await step(operator, {
        shot: "03-reconciliation",
        enter: () =>
          openOperatorPage(
            operator,
            /^Reconciliation$/,
            /\/operator\/reconciliation$/,
          ),
        verify: async () => {
          await expectShellShowsDisplayName(operator);
          await expectReconciliationBalanced(operator);
          const pendingGroup = reconciliationGroup(
            operator,
            "Payouts pending transfer",
          );
          await expect(pendingGroup).toHaveCount(1);
          // 待转账组逐 Worker 一行：没有显示名的那位按 id 本身（已登记
          // 「已转账」的那位钱已出 PAYOUT_PENDING，不再出现在这组）。
          const pendingRows = pendingGroup
            .getByRole("table")
            .locator("tbody tr");
          const plainRow = pendingRows.filter({
            hasText: ACCOUNTS.workerPlain.id,
          });
          await expect(plainRow).toHaveCount(1);
          await expect(
            pendingRows.filter({ hasText: NAMED_DISPLAY }),
          ).toHaveCount(0);
          await expectNoUnknownUserOrPhone(operator);
        },
      });

      // 4. 侧栏「Warranty claims」→ 队列：这张单恰好一行，Requester 列是
      //    种子预置名、原 Worker 列是显示名（按单元格断言，#1690 同款）。
      await step(operator, {
        shot: "04-warranty-queue",
        enter: () =>
          openOperatorPage(
            operator,
            /^Warranty claims$/,
            /\/operator\/warranty-claims$/,
          ),
        verify: async () => {
          await expectShellShowsDisplayName(operator);
          const row = claimQueueRow(operator, JOB_TITLE.a);
          await expect(row).toHaveCount(1);
          const cells = row.locator("td");
          await expect(cells).toHaveCount(5);
          await expect(cells.nth(1)).toHaveText(SEED_REQUESTER_DISPLAY);
          await expect(cells.nth(2)).toHaveText(NAMED_DISPLAY);
          await expectNoUnknownUserOrPhone(operator);
        },
      });

      // 5. 点标题进 Claim 详情：Claim 卡的 Requester / 原 Worker 两行同
      //    队列口径；此刻还是 Refused，只有「Reassign repair」表单。截图
      //    后财务另派给没有显示名的 workerPlain（按 id 手填），返修单卡
      //    出现，Worker 行显示 id 本身。
      await step(operator, {
        shot: "05-warranty-claim-refused",
        enter: async () => {
          await openOperatorPage(
            operator,
            /^Warranty claims$/,
            /\/operator\/warranty-claims$/,
          );
          const link = claimQueueRow(operator, JOB_TITLE.a).getByRole("link", {
            name: JOB_TITLE.a,
            exact: true,
          });
          await expect(link).toHaveCount(1);
          await Promise.all([
            operator.waitForURL(
              new RegExp(`/operator/warranty-claims/${claimId}$`),
            ),
            link.click(),
          ]);
          await expect(operator).toHaveURL(
            new RegExp(`/operator/warranty-claims/${claimId}$`),
          );
        },
        verify: async () => {
          await expectShellShowsDisplayName(operator);
          await expect(
            operator.getByRole("heading", {
              name: "Warranty claim",
              exact: true,
            }),
          ).toHaveCount(1);
          const claimCard = cardOf(operator, "Claim");
          await expect(claimCard).toHaveCount(1);
          const claimRows = rowsOf(claimCard);
          await expect(cell(claimRows, "Requester")).toHaveText(
            SEED_REQUESTER_DISPLAY,
          );
          await expect(cell(claimRows, "Original Worker")).toHaveText(
            NAMED_DISPLAY,
          );
          await expect(cell(claimRows, "Status")).toHaveText(/^Refused$/);
          await expect(cardOf(operator, "Reassign repair")).toHaveCount(1);
          await expect(cardOf(operator, "Reassigned repair")).toHaveCount(0);
          await expectNoUnknownUserOrPhone(operator);
        },
        act: async () => {
          await operator
            .getByLabel("Worker id", { exact: true })
            .fill(ACCOUNTS.workerPlain.id);
          await operator
            .getByLabel("Repair fee (NZD)", { exact: true })
            .fill(String(REPAIR_FEE / 100));
          await operator
            .getByRole("button", { name: "Reassign", exact: true })
            .click();
          await expect(cardOf(operator, "Reassigned repair")).toHaveCount(1);
        },
      });

      // 6. 同一条路重进详情（已落库）：Claim 是 Reassigned，返修单卡里
      //    Worker 行是 id 本身、另派表单收起。
      await step(operator, {
        shot: "06-warranty-claim-reassigned",
        enter: async () => {
          await openOperatorPage(
            operator,
            /^Warranty claims$/,
            /\/operator\/warranty-claims$/,
          );
          const link = claimQueueRow(operator, JOB_TITLE.a).getByRole("link", {
            name: JOB_TITLE.a,
            exact: true,
          });
          await expect(link).toHaveCount(1);
          await Promise.all([
            operator.waitForURL(
              new RegExp(`/operator/warranty-claims/${claimId}$`),
            ),
            link.click(),
          ]);
          await expect(operator).toHaveURL(
            new RegExp(`/operator/warranty-claims/${claimId}$`),
          );
        },
        verify: async () => {
          await expectShellShowsDisplayName(operator);
          const claimRows = rowsOf(cardOf(operator, "Claim"));
          await expect(cell(claimRows, "Status")).toHaveText(/^Reassigned$/);
          const repairRows = rowsOf(cardOf(operator, "Reassigned repair"));
          await expect(repairRows).toHaveCount(1);
          await expect(cell(repairRows, "Worker")).toHaveText(
            ACCOUNTS.workerPlain.id,
          );
          await expect(cell(repairRows, "Repair fee")).toHaveText(
            /^NZ\$50\.00$/,
          );
          await expect(cardOf(operator, "Reassign repair")).toHaveCount(0);
          await expectNoUnknownUserOrPhone(operator);
        },
      });

      // 7. 侧栏「Payouts & reconciliation」→ 历史行的批次链接 → 批次明细：
      //    自己的两行按收款户名定位（批次里可能有本票之外的残留行）；
      //    已登记那行的登记记录操作人是「Ops Alice」，待转账那行没有登记
      //    记录。批次行是银行户名快照，不是 Worker 名。
      await step(operator, {
        shot: "07-payout-batch",
        enter: () => openBatchDetail(operator, payout),
        verify: async () => {
          await expectShellShowsDisplayName(operator);
          await expect(operator.locator("h1")).toHaveText(
            `Payout batch P${payout.seq}`,
          );
          const paidRow = operator
            .getByRole("table")
            .locator("tbody tr")
            .filter({ hasText: BANK.workerNamed.accountName });
          await expect(paidRow).toHaveCount(1);
          await expect(
            paidRow.getByText("Transferred", { exact: true }),
          ).toHaveCount(1);
          const record = paidRow.locator("dl");
          await expect(record).toHaveCount(1);
          await expect(record.locator("dt")).toHaveText([
            "Operator",
            "Recorded at",
            "Bank reference",
          ]);
          await expect(record.locator("dd")).toContainText([
            OPERATOR_DISPLAY,
            /\d{4}/,
            BANK_REFERENCE,
          ]);
          const pendingRow = operator
            .getByRole("table")
            .locator("tbody tr")
            .filter({ hasText: BANK.workerPlain.accountName });
          await expect(pendingRow).toHaveCount(1);
          await expect(
            pendingRow.getByText(OPERATOR_DISPLAY, { exact: true }),
          ).toHaveCount(0);
          await expectNoUnknownUserOrPhone(operator);
        },
      });

      // 8. 侧栏「Dispute」→ 列表里这张单的链接 → 证据页：裁决区块状态是
      //    待财务确认、提交人是「Ops Alice」；聊天两条消息的发送人一条是
      //    id 本身（Worker）、一条是种子预置名（Requester），按消息定位
      //    后核对发送人那一行。
      await step(operator, {
        shot: "08-dispute-evidence",
        enter: () => {
          if (fixture.assignmentCId === undefined) {
            throw new Error("beforeAll 没有记录 Job C 的 Assignment id");
          }
          return openDisputeEvidence(operator, JOB_TITLE.c, fixture.assignmentCId);
        },
        verify: async () => {
          await expectShellShowsDisplayName(operator);
          const rulingCard = cardOf(operator, "Ruling status");
          await expect(rulingCard).toHaveCount(1);
          await expect(
            rulingCard.getByText("Pending finance confirmation", {
              exact: true,
            }),
          ).toHaveCount(1);
          // 裁决卡与质保 Claim 卡的骨架不同：<dl> 外还包着一层 div（不是
          // 卡片的直接子元素），rowsOf 的 ./dl 取不到；改成卡内按 dt 标签
          // 取 dd（标签整串比对，不会撞到「Submitted at」）。
          await expect(
            rulingCard
              .locator("dt", { hasText: /^Submitted by$/ })
              .locator("..")
              .locator("dd"),
          ).toHaveText(OPERATOR_DISPLAY);
          const chatCard = cardOf(operator, "Chat history");
          await expect(chatCard).toHaveCount(1);
          const fromWorker = chatCard
            .locator("ul > li")
            .filter({ hasText: CHAT_FROM_WORKER });
          await expect(fromWorker).toHaveCount(1);
          // 发送人那行是 li 的直接子 <p>（正文在里层的 div 里还有自己的
          // <p>，不限定会取到两个）；发送人与时间之间的「·」是独立 span
          //（JSX 换行不吃进文本），名字后面允许没有空格。
          await expect(fromWorker.locator(":scope > p")).toHaveText(
            new RegExp(`^${ACCOUNTS.workerPlain.id}\\s*·`),
          );
          const fromRequester = chatCard
            .locator("ul > li")
            .filter({ hasText: CHAT_FROM_REQUESTER });
          await expect(fromRequester).toHaveCount(1);
          await expect(fromRequester.locator(":scope > p")).toHaveText(
            new RegExp(`^${SEED_REQUESTER_DISPLAY}\\s*·`),
          );
          await expectNoUnknownUserOrPhone(operator);
        },
      });
    },
  );
});

/** 对账页的一个账组卡（写法照 payout-walkthrough）：组里每一行的
 *  Difference 格都是 NZ$0.00。列位置按表头找，不写死下标。 */
async function expectGroupDiffZero(page: Page, title: string): Promise<void> {
  const group = reconciliationGroup(page, title);
  await expect(group).toHaveCount(1);
  const table = group.getByRole("table").first();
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

function reconciliationGroup(page: Page, title: string): Locator {
  return page.locator("main div.rounded-card").filter({
    has: page.getByRole("heading", { name: title, exact: true }),
  });
}

/** 对账页全貌：五个组卡标题都在，四个账组逐行差异 NZ$0.00，整页没有
 *  「Difference found」标红提示（写法照 payout-walkthrough）。 */
async function expectReconciliationBalanced(page: Page): Promise<void> {
  const ledgerGroups = [
    "Payouts pending transfer",
    "Paid out",
    "Guarantee",
    "Recovery",
  ] as const;
  const allGroups = [...ledgerGroups, "Payables waiting on a bank account"] as const;
  for (const title of allGroups) {
    await expect(
      page.getByRole("heading", { name: title, exact: true }),
    ).toHaveCount(1);
  }
  for (const title of ledgerGroups) {
    await expectGroupDiffZero(page, title);
  }
  await expect(page.getByText("Difference found")).toHaveCount(0);
}
