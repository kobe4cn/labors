// Payout 登记转账失败 → Worker 收到通知的场景验收（#2920，#2831 拆 2/2）：
// 财务在批次明细页把含本票 Worker 的一行登记为「转账失败」（填原因），
// 该 Worker 点顶栏铃铛进通知页，列表恰好多一条含 NZ$ 金额的完整文案条目，
// 点击落到「我的」页的银行账户区块（#bank-account）；切换 en 后文案也
// 完整；失败后重新预览，确认框该 Worker 笔数只计收入分录（1，POUT-006，
// #3659）并留 1440×900 打款确认框截图；最后在 iPhone 15 / Pixel 8 下
// 各截一张 Worker 通知列表。
// 造数（发布、抢单、验收）走 flow.ts 夹具——测试进程接的是 FakeNotifier，
// 不产生通知；财务的登记走界面，服务端接真实的 PG 通知（#2900）。
// helper 从 payout-transferred-notifications / payout-walkthrough 抄过来
// 不 import：导入 .spec.ts 会把那边的用例一起注册（见提交 6de66bac）。
// 「Run payout」会把所有有 PAYABLE、又有银行账户的 Worker 打进同一批
// （共库时批次里有本票之外的行），所以行按收款户名定位、通知条数按
// 基线相对断言。
import {
  expect,
  test,
  type BrowserContext,
  type Locator,
  type Page,
} from "@playwright/test";

import type { Payout } from "../app/core/ports";
import { pool, repo } from "./support/db";
import {
  acceptAssignment,
  grabAndCheckIn,
  publishE2eJob,
  submitEvidence,
} from "./support/flow";
import { pngSize } from "./support/job-map";
import { login } from "./support/login";
import { clickNav, forbidDirectNavigation } from "./support/navigation";
import { fullPageScreenshot } from "./support/screenshot";
import { switchLang } from "./support/lang";

const DESKTOP = { width: 1280, height: 720 };

/** 票面指定的两台手机。 */
const DEVICES = [
  { key: "iphone15", viewport: { width: 393, height: 852 }, dpr: 3 },
  { key: "pixel8", viewport: { width: 412, height: 915 }, dpr: 2.625 },
] as const;

const WORKER_NOTIFICATIONS = "/worker/notifications";
const BELL_NAME = /^Notifications( \(\d+ unread\))?$/;
const EMPTY_TITLE = "No notifications";

/**
 * 通知文案（#2919 定稿）：中文与英文各一份，都要完整出现。金额是本票
 * Worker 那一行的行金额（夹具的 Job 一口价 NZ$120，全新 Worker 无扣回），
 * 与 lib 里 formatNzd(12_000) 的输出一致。
 */
const LINE_AMOUNT_CENTS = 12_000;
const ZH_TEXT =
  "你有一笔 NZ$120.00 的打款未成功，请到收款设置检查银行账户信息，核对后平台会重新打款。";
const EN_TEXT =
  "A payout of NZ$120.00 to you didn't go through. Please check your bank account details in payout settings; we'll retry once they're confirmed.";

/**
 * 本文件独有的账号（号码段 …2932–2933）：发码有 60 秒 / 号码的限频，
 * 每个号整场只登录一次。财务必须是 finance（Run payout 与登记只有财务
 * 能提交，ADR 0006）。
 */
const ACCOUNTS = {
  worker: {
    id: "worker-2920",
    phone: "+64210002932",
    role: "worker",
    bank: {
      accountName: "Payout Worker 2920",
      accountNumber: "12-3456-0000292-000",
    },
    jobTitle: "E2E payout failed notification job",
  },
  operator: {
    id: "operator-2920-finance",
    phone: "+64210002933",
    role: "operator",
    operatorPermission: "finance",
  },
} as const;

let payoutBatch: Payout | undefined;

/** 点顶栏铃铛进通知页（客户端跳转），返回通知条目定位器。 */
async function openNotifications(page: Page, url: string): Promise<Locator> {
  const bell = page.getByRole("link", { name: BELL_NAME });
  await expect(bell).toHaveCount(1);
  await bell.click();
  await expect(page).toHaveURL(url);
  return page.getByRole("listitem");
}

/** 每个账号（page）上次在通知页看到的条数：断言只比基线，不写死绝对条数。 */
const baselines = new Map<Page, number>();

/**
 * 记基线：进通知页数一遍当前条数。第一次访问等「列表或空状态」渲染完再数
 * （全新账号是空状态，没有 ul），之后的访问顺手断言没有计划外的通知。
 */
async function recordBaseline(page: Page, url: string): Promise<void> {
  await openNotifications(page, url);
  if (!baselines.has(page)) {
    await expect(
      page.getByRole("list").or(page.getByText(EMPTY_TITLE, { exact: true })),
    ).toBeVisible();
    baselines.set(page, await page.getByRole("listitem").count());
  } else {
    await expect(page.getByRole("listitem")).toHaveCount(baselines.get(page)!);
  }
}

/**
 * 断言对方收到恰好一条新通知并点它：列表比基线恰好多 1，最新一条的
 * 文案就是 text（列表 seq 倒序，新条目在最前）；点击后当前页停在
 * targetUrl。已读与否由调用方自己断言（有的用例点击后还要在被跳到的
 * 页面上继续断言，不能先回通知页）。
 */
async function clickNewestNotice(
  page: Page,
  url: string,
  text: string,
  targetUrl: RegExp,
): Promise<void> {
  const items = await openNotifications(page, url);
  const expected = (baselines.get(page) ?? 0) + 1;
  await expect(items).toHaveCount(expected);
  baselines.set(page, expected);
  const button = items.first().getByRole("button", { name: text });
  await expect(button).toHaveCount(1);
  await button.click();
  await expect(page).toHaveURL(targetUrl);
}

/** Worker：导航「Me」（底栏和桌面是同一个导航）→「我的」页。 */
async function openWorkerMe(page: Page): Promise<void> {
  await clickNav(page, /^Worker main navigation$/, /^Me$/);
  await expect(page).toHaveURL(/\/worker\/me$/);
}

/** Operator：窄屏（lg 以下）侧栏收起，先点 ☰ 展开；宽屏没有这个按钮。 */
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

/** Operator：打款页历史行末尾的批次链接（P<批次序号>）→ 批次明细页。 */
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
async function batchLinesOf(payoutId: string) {
  return (await repo.getPayoutBatch(payoutId))?.lines ?? [];
}

/** 批次明细表里按收款户名（建批那一刻的快照）定位的一行。 */
function batchRow(page: Page, accountName: string): Locator {
  return page
    .getByRole("table")
    .locator("tbody tr")
    .filter({ hasText: accountName });
}

let worker: Page;
let operator: Page;
const contexts: BrowserContext[] = [];

test.beforeAll(async ({ browser }) => {
  // 造数：账号、银行账户、一张已验收的单（发布 → Grab + Check-in →
  // 提交完工证据 → Requester 验收；requester-1 是种子账号，不登录）。
  // 验收给 Worker 记 PAYABLE，Run payout 才有他的一行。
  await repo.createUser(ACCOUNTS.worker);
  await repo.saveWorkerBankAccount(
    { userId: ACCOUNTS.worker.id, ...ACCOUNTS.worker.bank },
    new Date(),
  );
  const job = await publishE2eJob("requester-1", ACCOUNTS.worker.jobTitle);
  const assignment = await grabAndCheckIn(ACCOUNTS.worker.id, job.id);
  await submitEvidence(ACCOUNTS.worker.id, assignment.id);
  await acceptAssignment("requester-1", assignment.id);
  await repo.createUser(ACCOUNTS.operator);

  const open = async (phone: string): Promise<Page> => {
    const context = await browser.newContext({ viewport: DESKTOP });
    contexts.push(context);
    const page = await context.newPage();
    // 每个账号整场只登录一次（发码 60 秒限频），登录后落在角色首页。
    await login(page, phone, "/");
    forbidDirectNavigation(page);
    return page;
  };
  worker = await open(ACCOUNTS.worker.phone);
  operator = await open(ACCOUNTS.operator.phone);
});

test.afterAll(async () => {
  for (const context of contexts) {
    await context.close();
  }
});

test("财务逐行登记转账失败 → Worker 通知恰好多一条、点击落到银行账户区块", async () => {
  // Worker 先记通知基线（全新账号是空状态，0 条）。
  await openWorkerMe(worker);
  await recordBaseline(worker, WORKER_NOTIFICATIONS);

  // 财务：Run payout（批次里有共库的残留行，弹窗数字不写死），按
  // listPayouts 前后差集锁定新批次。
  await openOperatorPayouts(operator);
  const runButton = operator.getByRole("button", { name: "Run payout" });
  await expect(runButton).toBeEnabled();
  const payoutsBefore = await repo.listPayouts();
  await runButton.click();
  const dialog = operator.getByRole("dialog");
  await expect(dialog).toBeVisible();
  const confirmButton = dialog.getByRole("button", {
    name: /^Confirm payout NZ\$/,
  });
  await expect(confirmButton).toBeVisible();
  const payoutPost = recordPost(operator, "/operator/payouts");
  await confirmButton.click();
  expect((await payoutPost).status()).toBe(200);
  await expect(dialog).toBeHidden();
  const created = (await repo.listPayouts()).filter(
    (payout) => !payoutsBefore.some((before) => before.id === payout.id),
  );
  expect(created).toHaveLength(1);
  payoutBatch = created[0]!;

  // 本票 Worker 在批次里恰好一行、待转账、行金额是 NZ$120（Run payout
  // 不发通知；金额写死断言是为了钉住下面通知文案里的 NZ$120.00）。
  const mine = (await batchLinesOf(payoutBatch.id)).filter(
    (line) => line.workerId === ACCOUNTS.worker.id,
  );
  expect(mine).toHaveLength(1);
  expect(mine[0]).toMatchObject({
    workerId: ACCOUNTS.worker.id,
    status: "pending",
    amount: LINE_AMOUNT_CENTS,
  });
  await recordBaseline(worker, WORKER_NOTIFICATIONS);

  // 财务进批次明细页，按收款户名找到那一行，填原因、登记「转账失败」。
  const batchPath = `/operator/payouts/${payoutBatch.id}`;
  await openBatchDetail(operator, payoutBatch);
  const row = batchRow(operator, ACCOUNTS.worker.bank.accountName);
  await expect(row).toHaveCount(1);
  await row
    .getByLabel("Failure reason", { exact: true })
    .fill("Account name does not match");
  const failedPost = recordPost(operator, batchPath);
  await row
    .getByRole("button", { name: "Transfer failed", exact: true })
    .click();
  expect((await failedPost).status()).toBe(200);
  await expect(row.getByRole("cell").nth(7)).toHaveText("Failed");

  // Worker：通知列表恰好多一条，含 NZ$ 金额的完整文案；点击落到「我的」
  // 页的银行账户区块（先在跳到的页面上断言表单，再回通知页看已读）。
  await clickNewestNotice(
    worker,
    WORKER_NOTIFICATIONS,
    EN_TEXT,
    /\/worker\/me#bank-account$/,
  );
  const bankForm = worker.locator("#bank-account");
  await expect(bankForm).toHaveCount(1);
  await expect(
    bankForm.getByRole("textbox", { name: "Account name", exact: true }),
  ).toBeVisible();

  // 已读：回到通知页，未读数归零、铃铛名字不再带「unread」（全新账号
  // 只有这一条）。
  await openNotifications(worker, WORKER_NOTIFICATIONS);
  await expect(worker.getByText("Unread: 0", { exact: true })).toBeVisible();
  await expect(
    worker.getByRole("link", { name: /^Notifications$/ }),
  ).toHaveCount(1);
});

test("转账失败后重新预览：确认框该 Worker 笔数只计收入分录为 1，1440×900 截图（POUT-006，#3659）", async ({
  browser,
}) => {
  // 1440×900 是票面指定的截图尺寸：沿用 Operator 已登录的 storageState
  // 新开 context，不重新登录（避开发码限频）。
  const storageState = await operator.context().storageState();
  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    storageState,
  });
  const page = await context.newPage();
  try {
    // storageState 带着会话 cookie：先加载角色首页，导航才渲染出来。
    await page.goto("/");
    await openOperatorPayouts(page);
    const runButton = page.getByRole("button", { name: "Run payout" });
    await expect(runButton).toBeEnabled();
    await runButton.click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toBeVisible();
    // 失败后该 Worker 未覆盖的 PAYABLE 条目是原收入 + 冲回共 2 条，但
    // 笔数只计收入分录 → 1；金额不受冲回影响。共库里可能有本票之外的
    // 残留行，行按 Worker id（弹窗显示名回落 id）定位。
    const row = dialog.getByRole("row").filter({ hasText: ACCOUNTS.worker.id });
    await expect(row).toHaveCount(1);
    await expect(row.getByRole("cell").nth(1)).toHaveText("1");
    await expect(row.getByRole("cell").nth(2)).toHaveText("NZ$120.00");
    const file = "test-results/payout-3659-confirm-dialog-1440x900.png";
    await fullPageScreenshot(page, file);
    const size = await pngSize(file);
    expect(size.width).toBe(1440);
    expect(size.height).toBeGreaterThanOrEqual(900);
    // 只看预览不真打款：取消关掉弹窗。
    await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(dialog).toBeHidden();
  } finally {
    await context.close();
  }
});

test("切换 zh-CN 后含金额的文案完整，切回 en 后文案也完整", async () => {
  // zh-CN：切换语言直接落到通知页；已读的通知仍在列表里，含 NZ$ 金额的
  // 中文文案完整。
  await switchLang(worker, "zh-CN", WORKER_NOTIFICATIONS);
  await expect(worker.getByRole("listitem").first()).toBeVisible();
  await expect(worker.getByRole("button", { name: ZH_TEXT })).toHaveCount(1);
  await expect(worker.getByRole("button", { name: ZH_TEXT })).toBeVisible();

  // 切回 en：同一份通知，英文文案也完整。
  await switchLang(worker, "en", WORKER_NOTIFICATIONS);
  await expect(worker.getByRole("button", { name: EN_TEXT })).toHaveCount(1);
  await expect(worker.getByRole("button", { name: EN_TEXT })).toBeVisible();
});

test("两机型截图 Worker 通知列表（2 张）", async ({ browser }) => {
  // DPR 只能在建 context 时设：沿用 Worker 已登录的 storageState，每台
  // 机型新开一个带 deviceScaleFactor 的 context（不重新登录，避开限频）。
  const storageState = await worker.context().storageState();
  for (const device of DEVICES) {
    const context = await browser.newContext({
      viewport: device.viewport,
      deviceScaleFactor: device.dpr,
      storageState,
    });
    try {
      const page = await context.newPage();
      await page.goto(WORKER_NOTIFICATIONS);
      // 每张之前：列表可见、条目数与基线一致（≥1）、本票通知在图里。
      const list = page.getByRole("list");
      await expect(list).toBeVisible();
      await expect(list).toHaveCount(1);
      await expect(page.getByRole("listitem")).toHaveCount(
        baselines.get(worker)!,
      );
      const notice = page.getByRole("button", { name: EN_TEXT });
      await expect(notice).toHaveCount(1);
      await expect(notice).toBeVisible();
      const file = `test-results/payout-2920-worker-notifications-${device.key}.png`;
      await fullPageScreenshot(page, file);
      // 出图尺寸按 DPR 换算：宽等于视口宽 × DPR，整页截图高不小于视口高 × DPR。
      const size = await pngSize(file);
      expect(size.width).toBe(Math.round(device.viewport.width * device.dpr));
      expect(size.height).toBeGreaterThanOrEqual(
        Math.round(device.viewport.height * device.dpr),
      );
    } finally {
      await context.close();
    }
  }
});
