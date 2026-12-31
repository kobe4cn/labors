// 打款登记的双击防重与原因长度校验 e2e（#3643，第八轮 POUT-011/POUT-022）：
// 财务在「打款与对账」点「执行打款」后双击确认框里的「确认打款」——只发
// 一次 POST、照常建批，页面不出现 409（打款金额已变化）类报错；批次明细
// 页的「失败原因」框填 501 字——计数显示 501/500、出现超长提示、登记按钮
// 禁用、点击不发请求；删到 500 字后双击「转账失败」——只发一次 POST、该
// 行登记成功，不出现「该行已有结果」提示。截 1440×900 整页图（en 一张；
// 中英文文案由渲染测试覆盖）。
//
// 打款扫全库 PAYABLE（别的 spec 会留残留应付）：批次数断言用相对值
// 「加 1」，批次明细页可能有多行——行级断言全部收敛到本 spec 的 Worker
// 那一行（按银行账号定位），不写死金额（同 payout-preview-changed 的
// 头注释）。
import { expect, test, type Page, type Request } from "@playwright/test";

import { repo } from "./support/db";
import { login } from "./support/login";
import { clickNav, waitForHydration } from "./support/navigation";
import { fullPageScreenshot } from "./support/screenshot";

const VIEWPORT = { width: 1440, height: 900 };

// 固定 id：run.ts 每轮 TRUNCATE 全表后重跑也安全。Worker 的银行账号落在
// 12-3456 系（payout-walkthrough 的登记范围表里）。
const OPERATOR = {
  id: "operator-3643-finance",
  phone: "+64213643001",
  role: "operator",
  operatorPermission: "finance",
} as const;
const WORKER = {
  id: "worker-3643-banked",
  phone: "+64213643002",
  role: "worker",
} as const;
const ACCOUNT = "12-3456-0000364-000";

const REASON_LIMIT = 500;
const OVERLONG_HINT =
  "The failure reason is over the 500-character limit. Shorten it to record the result.";

/** 侧栏收起时先展开（窄屏才有这个按钮；1440 宽没有）。 */
async function expandSidebar(page: Page): Promise<void> {
  const expand = page.getByRole("button", {
    name: /^(Expand sidebar|展开侧栏)$/,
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
    /^(Operator main navigation|运营主导航)$/,
    /^(Payouts & reconciliation|打款与对账)$/,
  );
  await expect(page).toHaveURL(/\/operator\/payouts$/);
}

/** 记录期间发往打款路由的 POST：断言恰好一次用。 */
function collectPayoutPosts(page: Page): Request[] {
  const posts: Request[] = [];
  page.on("request", (request) => {
    if (
      request.method() === "POST" &&
      request.url().includes("/operator/payouts")
    ) {
      posts.push(request);
    }
  });
  return posts;
}

/** 本 spec 的 Worker 在批次表里的那一行：按银行账号定位，别的 spec 留下
 *  的应付让批次多行时也不串行。 */
function payoutRow(page: Page) {
  return page.getByRole("row").filter({ hasText: ACCOUNT });
}

test.beforeAll(async () => {
  await repo.createUser(OPERATOR);
  await repo.createUser(WORKER);
  await repo.saveWorkerBankAccount(
    {
      userId: WORKER.id,
      accountName: "T 3643",
      accountNumber: ACCOUNT,
    },
    new Date(),
  );
  // 种子里没有可打款数据：入账一笔应付（$100.00），金额不写进断言。
  await repo.appendLedgerEntry({
    at: new Date(),
    from: "BONUS",
    to: `PAYABLE:${WORKER.id}`,
    amount: 10_000,
    memo: "e2e payout record guards payable (3643)",
  });
});

test("确认打款与登记结果双击各只发一次 POST，501 字原因被前端挡下不发请求", async ({
  page,
}) => {
  test.setTimeout(180_000);
  await page.setViewportSize(VIEWPORT);
  await login(page, OPERATOR.phone, "/");
  await waitForHydration(page);

  // ── 第 1 步：打开确认框并双击确认——只发一次 POST，照常建批，没有
  // 409 提示（POUT-011）。
  await openOperatorPayouts(page);
  await waitForHydration(page);
  const payoutsBefore = await repo.listPayouts();

  await page.getByRole("button", { name: "Run payout", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  const confirm = dialog.getByRole("button", { name: /^Confirm payout NZ\$/ });
  await expect(confirm).toBeVisible();

  const runPosts = collectPayoutPosts(page);
  await confirm.dblclick();
  // fetcher.submit 的导航包在 startTransition 里，POST 在下一拍才发出：
  // 先 poll 等它出现，全部落定后再锁死恰好一次（防重缺失时这里是 2）。
  await expect.poll(() => runPosts.length, { timeout: 10_000 }).toBe(1);
  await expect
    .poll(async () => (await runPosts[0]!.response())?.status())
    .toBe(200);
  await expect(dialog).toBeHidden();
  await expect(
    page
      .getByRole("alert")
      .filter({ hasText: "The payout amount has changed" }),
  ).toHaveCount(0);
  await expect
    .poll(async () => (await repo.listPayouts()).length)
    .toBe(payoutsBefore.length + 1);
  // 批次建好、页面落定之后再数一遍：双击没有发出第二次 POST。
  expect(runPosts).toHaveLength(1);
  const payout = (await repo.listPayouts()).find(
    (created) => !payoutsBefore.some((before) => before.id === created.id),
  );

  // ── 第 2 步：进新批次明细页，失败原因框填 501 字——计数 501/500、
  // 超长提示出现、「转账失败」按钮禁用、点击不发请求（POUT-022）。
  await page.goto(`/operator/payouts/${payout!.id}`);
  await waitForHydration(page);

  const row = payoutRow(page);
  await expect(row).toHaveCount(1);
  // 状态格先断言「待转账」：后面的「已失败」按同一格比，不靠整行文本
  // （「Transfer failed」按钮也含 failed 字样，整行匹配分不清）。
  const statusCell = row.getByRole("cell").nth(7);
  await expect(statusCell).toHaveText("Pending transfer");

  const reasonInput = row.locator('input[name="reason"]');
  await expect(reasonInput).toHaveCount(1);
  const failButton = row.getByRole("button", {
    name: "Transfer failed",
    exact: true,
  });
  await expect(failButton).toHaveCount(1);

  // 计数初始 0/500，只挂在本行的原因框上。
  await expect(row.getByText("0/500 characters", { exact: true })).toHaveCount(
    1,
  );
  await reasonInput.fill("a".repeat(REASON_LIMIT + 1));
  await expect(
    row.getByText("501/500 characters", { exact: true }),
  ).toBeVisible();
  await expect(row.getByText(OVERLONG_HINT)).toBeVisible();
  await expect(failButton).toBeDisabled();
  // 501 字超长提示的现场（POUT-022 的前端拦截态）。
  await fullPageScreenshot(
    page,
    "test-results/payout-3643-record-guards-501-hint-1440-en.png",
  );

  const recordPosts = collectPayoutPosts(page);
  // 禁用按钮收不到 click（普通 click 会被 Playwright 的可点击性检查一直
  // 等可用），用 force 把点击真打上去：不应发生任何提交。有没有漏网的
  // POST，第 3 步落定后用 recordPosts 恰好一次兜住。
  await failButton.click({ force: true });
  expect(recordPosts).toHaveLength(0);

  // ── 第 3 步：删到 500 字——提示消失、按钮恢复，双击登记——只发一次
  // POST，该行登记成功，不出现「该行已有结果」（409 alreadyRecorded）。
  await reasonInput.fill("a".repeat(REASON_LIMIT));
  await expect(
    row.getByText("500/500 characters", { exact: true }),
  ).toBeVisible();
  await expect(row.getByText(OVERLONG_HINT)).toHaveCount(0);
  await expect(failButton).toBeEnabled();

  await failButton.dblclick();
  // 同第 1 步：POST 在下一拍才发出，先 poll 等它，落定后锁死恰好一次。
  await expect.poll(() => recordPosts.length, { timeout: 10_000 }).toBe(1);
  await expect
    .poll(async () => (await recordPosts[0]!.response())?.status())
    .toBe(200);
  await expect(
    page
      .getByRole("alert")
      .filter({ hasText: "This line already has a transfer result" }),
  ).toHaveCount(0);
  // 本行登记成功：状态格变 Failed、登记信息（操作人 / 时间）出现，本行
  // 的登记表单随之消失。
  await expect(statusCell).toHaveText("Failed");
  await expect(
    row.getByRole("cell").filter({ hasText: "Recorded at" }),
  ).toHaveCount(1);
  await expect(reasonInput).toHaveCount(0);
  // 页面全部落定后再数一遍：501 字那次的点击没有漏发 POST，双击也恰好
  // 一次（防重缺失时这里是 2 或 3）。
  expect(recordPosts).toHaveLength(1);

  await fullPageScreenshot(
    page,
    "test-results/payout-3643-record-guards-1440-en.png",
  );
});
