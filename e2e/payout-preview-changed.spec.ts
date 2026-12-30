// 打款预览指纹 e2e（#3532，#3515 拆 2/2）：财务在「打款与对账」打开确认
// 弹窗之后，账本又入账一笔应付——点「确认打款」提交的是旧预览的指纹，锁内
// 重算不一致，请求被 409 payoutChanged 拒绝：页面出现「打款金额已变化，请
// 重新确认」，统计卡按最新合计刷新，库内没有新批次；重新打开确认框再确认，
// 照新合计建批。中英文各走一遍、各截一张 1440×900 整页图（提示文案随语言
// 变化是本票的验收点）。
//
// 打款扫全库 PAYABLE（别的 spec 会留残留应付），断言全部用相对值：合计
// 「变大了多少」（本 spec 入账的笔）、批次数「不变 / 加 1」，不写死金额
// （同 e2e/operator-job-ledger.spec.ts 的头注释）。
import { expect, test, type Page } from "@playwright/test";

import { repo } from "./support/db";
import { login } from "./support/login";
import { clickNav, waitForHydration } from "./support/navigation";
import { fullPageScreenshot } from "./support/screenshot";
import { switchLang } from "./support/lang";

const VIEWPORT = { width: 1440, height: 900 };

// 固定 id：run.ts 每轮 TRUNCATE 全表后重跑也安全。Worker 的银行账号落在
// 12-3456-0000210 系（12 支行 3456 在 payout-walkthrough 的登记范围表里）。
const OPERATOR = {
  id: "operator-3532-finance",
  phone: "+64210000211",
  role: "operator",
  operatorPermission: "finance",
} as const;
const WORKER = {
  id: "worker-3532-banked",
  phone: "+64210000210",
  role: "worker",
} as const;

type Lang = "en" | "zh-CN";

/** 侧栏收起时先展开（窄屏才有这个按钮，中英文文案不同；宽屏没有）。 */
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

/** 「执行打款」按钮：确认框从这里打开。 */
function runPayoutButton(page: Page, lang: Lang) {
  return page.getByRole("button", {
    name: lang === "en" ? "Run payout" : "执行打款",
  });
}

/** 统计卡的「待打款总额」解析成整数分。页面口径是 NZ$ + 千分位，
 *  与语言无关（money.ts 所有语言统一 NZ$ 前缀）。 */
async function statPayableTotal(page: Page, lang: Lang): Promise<number> {
  const label = lang === "en" ? "Payable now" : "待打款总额";
  const text = await page
    .locator("div.grid > div")
    .filter({ hasText: label })
    .innerText();
  const match = text.match(/NZ\$([\d,]+\.\d{2})/);
  expect(match, `统计卡里应有 NZ$ 金额：${text}`).not.toBeNull();
  return Math.round(Number(match![1]!.replace(/,/g, "")) * 100);
}

test.beforeAll(async () => {
  await repo.createUser(OPERATOR);
  await repo.createUser(WORKER);
  await repo.saveWorkerBankAccount(
    {
      userId: WORKER.id,
      accountName: "T 3532",
      accountNumber: "12-3456-0000210-000",
    },
    new Date(),
  );
  // 基础应付：$100.00。之后的合计断言全部相对它（页面还会扫出别的 spec
  // 留下的应付，不写死）。
  await repo.appendLedgerEntry({
    at: new Date(),
    from: "BONUS",
    to: `PAYABLE:${WORKER.id}`,
    amount: 10_000,
    memo: "e2e payout preview changed base payable (3532)",
  });
});

test("确认打款提交预览指纹，账本变了被 409 拒绝并刷新，再确认照新合计执行", async ({
  page,
}) => {
  // 中英文两整轮（导航、弹窗、409 刷新、再执行、截图）在一个用例里，
  // 默认 30 秒装不下（distance-and-ban-display 同款 180 秒）。
  test.setTimeout(180_000);
  await page.setViewportSize(VIEWPORT);
  // 每个账号整场只登录一次（发码 60 秒限频），登录后落在角色首页。
  await login(page, OPERATOR.phone, "/");
  await waitForHydration(page);

  // 先英文一轮（进页前入账 $50、弹窗开着再入 $50），再切中文重走（两笔
  // 都是 $70——两轮金额不同，第二轮能证明显的是「新」合计而不是碰巧相等）。
  await payoutChangedCycle(page, "en", 5_000, 5_000);
  await switchLang(page, "zh-CN", "/operator/payouts");
  await payoutChangedCycle(page, "zh-CN", 7_000, 7_000);
});

/** 一个语言轮：本票验收标准的完整三步场景。preCents 是进页前预存的
 *  应付、extraCents 是弹窗开着时再入账的应付（分）——上一轮结尾的打款
 *  已把全库 PAYABLE 清零，不预存页面会「还没有待打款余额」、「执行打款」
 *  置灰，弹窗打不开。两轮金额不同（理由见调用处）。 */
async function payoutChangedCycle(
  page: Page,
  lang: Lang,
  preCents: number,
  extraCents: number,
): Promise<void> {
  // ── 第 1 步：预存一笔应付 → 进打款页 → 点「执行打款」，确认框显示合计。
  await repo.appendLedgerEntry({
    at: new Date(),
    from: "BONUS",
    to: `PAYABLE:${WORKER.id}`,
    amount: preCents,
    memo: "e2e payout preview changed pre payable (3532)",
  });
  await openOperatorPayouts(page);
  await waitForHydration(page);
  const beforeTotal = await statPayableTotal(page, lang);

  await runPayoutButton(page, lang).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  const confirmIn = (scope: ReturnType<Page["getByRole"]>) =>
    scope.getByRole("button", { name: /^(Confirm payout|确认打款) NZ\$/ });
  await expect(confirmIn(dialog)).toBeVisible();
  // 确认按钮上的实付合计（= 随后批次合计）：统计卡是应付口径，别的 spec
  // 留下的 Recovery 会让两者不等，第 3 步的新合计按它相对比较。
  const beforePayout = nzdCents(await confirmIn(dialog).innerText());

  // ── 第 2 步：弹窗开着时账本再入账一笔应付（收款 Worker 有银行账户，
  // 会改变入批计划）→ 确认提交的是旧预览的指纹，锁内核对不一致。
  await repo.appendLedgerEntry({
    at: new Date(),
    from: "BONUS",
    to: `PAYABLE:${WORKER.id}`,
    amount: extraCents,
    memo: "e2e payout preview changed extra payable (3532)",
  });
  const payoutsBefore = await repo.listPayouts();

  const post = page.waitForRequest(
    (request) =>
      request.method() === "POST" &&
      request.url().includes("/operator/payouts"),
  );
  await confirmIn(dialog).click();
  const confirmRequest = await post;
  // 确认提交把 loader 下发的指纹原样带回（64 位小写 hex）。
  expect(confirmRequest.postData()).toContain("intent=runPayout");
  expect(confirmRequest.postData()).toMatch(/expectedFingerprint=[0-9a-f]{64}/);
  await expect
    .poll(async () => (await confirmRequest.response())?.status())
    .toBe(409);
  await expect(dialog).toBeHidden();

  // 409 后：本语言的提示文案、统计卡刷新成「旧合计 + 新分录」。
  const alertText =
    lang === "en"
      ? "The payout amount has changed. Please review and confirm again."
      : "打款金额已变化，请重新确认";
  await expect(
    page.getByRole("alert").filter({ hasText: alertText }),
  ).toBeVisible();
  await expect
    .poll(() => statPayableTotal(page, lang))
    .toBe(beforeTotal + extraCents);
  // 失败路径无副作用：库内没有新批次。
  await expect
    .poll(async () => (await repo.listPayouts()).length)
    .toBe(payoutsBefore.length);

  // 1440×900 整页截图：确认框已关、提示和刷新后的统计卡同屏（中英文
  // 各一张是本票的验收点）。
  await fullPageScreenshot(
    page,
    `test-results/payout-3532-preview-changed-1440-${lang}.png`,
  );

  // ── 第 3 步：再打开确认框——确认按钮的合计已是新值——再确认，照新
  // 合计执行成功。
  await runPayoutButton(page, lang).click();
  const dialog2 = page.getByRole("dialog");
  await expect(dialog2).toBeVisible();
  const confirmAgain = confirmIn(dialog2);
  // 确认按钮文本 = 前缀 + 新合计的 NZ$ 文本（money.ts 全语言 NZ$ 前缀、
  // en-NZ/zh-CN 的千分位一致），断言「NZ$ + 新金额」出现。
  await expect
    .poll(async () => nzdCents(await confirmAgain.innerText()))
    .toBe(beforePayout + extraCents);
  const retry = page.waitForRequest(
    (request) =>
      request.method() === "POST" &&
      request.url().includes("/operator/payouts"),
  );
  await confirmAgain.click();
  const retryRequest = await retry;
  await expect
    .poll(async () => (await retryRequest.response())?.status())
    .toBe(200);
  await expect(dialog2).toBeHidden();
  await expect
    .poll(async () => (await repo.listPayouts()).length)
    .toBe(payoutsBefore.length + 1);
  // 新批次照新合计执行：批次各行金额之和 = 刷新后确认框的合计。
  const created = (await repo.listPayouts()).find(
    (payout) => !payoutsBefore.some((old) => old.id === payout.id),
  );
  const createdLines = (await repo.listPayoutLines()).filter(
    (line) => line.payoutId === created!.id,
  );
  expect(createdLines.reduce((sum, line) => sum + line.amount, 0)).toBe(
    beforePayout + extraCents,
  );
}

/** 「NZ$1,234.56」→ 整数分。 */
function nzdCents(text: string): number {
  const match = text.match(/NZ\$([\d,]+\.\d{2})/);
  expect(match, `应有 NZ$ 金额：${text}`).not.toBeNull();
  return Math.round(Number(match![1]!.replace(/,/g, "")) * 100);
}
