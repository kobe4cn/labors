// 场景验收（#3054，Category 费率修改记录 2/2）：财务从导航 Categories 进
// Exterior washing 编辑页，把支付手续费改成自定义 3% + NZ$0.50 保存，页面
// 底部「Fee change history」追加一行（项目支付手续费、旧值跟随全局 →
// 新值自定义、财务名字）；再改成关闭，最上面多一行；普通运营打开同一页
// 看不到这一节（loader 不下发，不只是前端隐藏）。
//
// category_fee_changes 只追加（迁移触发器拒 UPDATE / DELETE），一轮 e2e
// 只在开跑时被 truncateAllTables 清一次；fee-rates-scenario 改
// exterior-washing 的平台服务费也会留记录，断言一律相对：先数行数、再看
// 最上面一行，不断言总行数。本文件按字母序排在 fee-rates-scenario 之前：
// afterAll 把 exterior-washing 的支付手续费恢复为跟随全局（fee-rates 的
// resetFeeRateState 不恢复支付手续费），否则污染后面按全局费率算金额的
// spec。helper 不从别的 .spec import（导入会把那边的用例一起注册）。
import { expect, test, type BrowserContext, type Page } from "@playwright/test";

import { pool, repo } from "./support/db";
import { login } from "./support/login";
import { clickNav, forbidDirectNavigation } from "./support/navigation";

const DESKTOP = { width: 1280, height: 720 };
const CATEGORIES = "/operator/categories";
/** 种子 Category（PRESET_CATEGORIES，en 名见 app/i18n/en/category.ts）。 */
const CATEGORY_ID = "exterior-washing";
const CATEGORY_NAME_EN = "Exterior / water-blast / window washing";
const HISTORY_TITLE = "Fee change history";

/**
 * 本文件独有的账号（号段 +6421003054x，取自票号）：发码有 60 秒 / 号码
 * 的限频，每个号整场只登录一次。费率只有 finance 能改（ADR 0033 第 7
 * 条）；财务带 displayName——修改记录的操作人显示名字，不带就显示 id。
 */
const ACCOUNTS = {
  finance: {
    id: "operator-3054-finance",
    phone: "+64210030540",
    role: "operator",
    operatorPermission: "finance",
    displayName: "Fee History Finance",
  },
  general: {
    id: "operator-3054-general",
    phone: "+64210030541",
    role: "operator",
    operatorPermission: "general",
  },
} as const;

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

/** 侧栏「Settings」→ Category 列表页，再点 Exterior washing 行内 Edit。 */
async function openCategoryEdit(page: Page): Promise<void> {
  await expandSidebar(page);
  await clickNav(page, /^Operator main navigation$/, /^Settings$/);
  await expect(page).toHaveURL(new RegExp(`${CATEGORIES}$`));
  const row = page
    .getByRole("table")
    .locator("tbody tr")
    .filter({ hasText: CATEGORY_NAME_EN });
  await expect(row).toHaveCount(1);
  await row.getByRole("link", { name: "Edit", exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`${CATEGORIES}/${CATEGORY_ID}$`));
}

/** 「费率修改记录」卡片（按 h2 标题定位）。 */
function historyCard(page: Page) {
  return page.locator("main div.rounded-card").filter({
    has: page.getByRole("heading", { level: 2, name: HISTORY_TITLE, exact: true }),
  });
}

/** 修改记录的数据行：空态行只有一格，滤掉（空态是整宽一格的行）。 */
function historyDataRows(page: Page) {
  return historyCard(page)
    .locator("tbody tr")
    .filter({ has: page.locator("td").nth(1) });
}

/** exterior-washing 的支付手续费恢复为跟随全局（列默认值，drizzle/0104）。 */
async function resetPaymentFee(): Promise<void> {
  await pool.query(
    "UPDATE categories SET payment_fee_mode = 'global', payment_fee_bps = 0, payment_fee_fixed = 0 WHERE id = $1",
    [CATEGORY_ID],
  );
}

/** exterior-washing 的平台服务费恢复预置值 + 跟随全局（#3426 起本文件会改它）。 */
async function resetServiceFee(): Promise<void> {
  await pool.query(
    "UPDATE categories SET fee_bps = 500, fee_fixed = 30, fee_follows_global = true WHERE id = $1",
    [CATEGORY_ID],
  );
}

test.describe.serial("Category 费率修改记录（#3054）", () => {
  test.setTimeout(180_000);

  let finance: Page;
  let general: Page;
  const contexts: BrowserContext[] = [];

  test.beforeAll(async ({ browser }) => {
    // 开场先恢复支付手续费为跟随全局：不依赖上一轮（或单独 -g 重跑时）
    // 有没有把 exterior-washing 留在 custom / off。
    await resetPaymentFee();
    await repo.createUser(ACCOUNTS.finance);
    await repo.createUser(ACCOUNTS.general);
    const open = async (phone: string, walkthrough: boolean): Promise<Page> => {
      const context = await browser.newContext({ viewport: DESKTOP });
      contexts.push(context);
      const page = await context.newPage();
      // 每个号整场只登录一次（发码 60 秒限频），登录后落在角色首页。
      await login(page, phone, "/");
      // 财务的走通检查只走导航；普通运营最后要断言这一节不存在，也不
      // 输网址（先回角色首页再走导航，403 页没有外壳导航）。
      if (walkthrough) {
        forbidDirectNavigation(page);
      }
      return page;
    };
    finance = await open(ACCOUNTS.finance.phone, true);
    general = await open(ACCOUNTS.general.phone, false);
  });

  test.afterAll(async () => {
    try {
      for (const context of contexts) {
        await context.close();
      }
    } finally {
      // run.ts 开跑时不清 categories；支付手续费留在本文件改过的值上会
      // 污染后面按全局费率算金额的 spec（fee-rates-scenario 的重置不恢复
      // 支付手续费）。放 finally：关 context 出错也要恢复。
      await resetPaymentFee();
      // 平台服务费同理（#3426 的「不收」场景改过它）：恢复预置值 +
      // 跟随全局，不依赖后面的 spec 自己重置。
      await resetServiceFee();
    }
  });

  test("财务：支付手续费改自定义 3% + 0.50 记一行，再改关闭最上面多一行", async () => {
    await openCategoryEdit(finance);
    const history = historyCard(finance);
    await expect(
      history.getByRole("heading", { level: 2, name: HISTORY_TITLE, exact: true }),
    ).toBeVisible();
    // 记录是追加的（别的 spec / 早前保存也会留行）：数当前行数做基线，
    // 只断言相对变化，不断言总行数。
    const before = await historyDataRows(finance).count();

    // 改成自定义 3% + 0.50 保存 → 跳回列表。radio 按表单字段名定位
    // （paymentFeeMode 是支付手续费组独有；页面上 Service Fee 也有一个
    // 「Custom」radio，按名字选会命中两个）。
    await finance.locator('input[name="paymentFeeMode"][value="custom"]').check();
    await finance.getByLabel("Payment Fee (%)", { exact: true }).fill("3");
    await finance.getByLabel("Payment Fee (fixed)", { exact: true }).fill("0.50");
    await finance.getByRole("button", { name: "Save changes" }).click();
    await expect(finance).toHaveURL(new RegExp(`${CATEGORIES}$`));

    // 重开编辑页：多一行，最上面一行是这次保存（倒序）——项目支付
    // 手续费、跟随全局 → 自定义 3% + NZ$0.50、财务名字、时间非空。
    await openCategoryEdit(finance);
    const rows = historyDataRows(finance);
    await expect(rows).toHaveCount(before + 1);
    const firstCells = rows.nth(0).locator("td");
    await expect(firstCells.nth(0)).not.toHaveText("");
    await expect(firstCells.nth(1)).toHaveText("Payment Fee");
    await expect(firstCells.nth(2)).toHaveText(
      "Follows global → Custom: 3% + NZ$0.50",
    );
    await expect(firstCells.nth(3)).toHaveText(
      ACCOUNTS.finance.displayName,
    );

    // 再改成关闭保存：最上面一行变成「自定义 → 不收（平台承担）」，
    // 行数比上一步多 1。
    await finance.locator('input[name="paymentFeeMode"][value="off"]').check();
    await finance.getByRole("button", { name: "Save changes" }).click();
    await expect(finance).toHaveURL(new RegExp(`${CATEGORIES}$`));
    await openCategoryEdit(finance);
    await expect(rows).toHaveCount(before + 2);
    await expect(rows.nth(0).locator("td").nth(2)).toHaveText(
      "Custom: 3% + NZ$0.50 → Not charged (covered by the platform)",
    );
  });

  test("普通运营打开同一页：没有费率修改记录这一节", async () => {
    // 403 页没有外壳导航，先回角色首页再走导航。
    await general.goto("/operator/jobs");
    await openCategoryEdit(general);

    // 页面主体在（h1 是 Category 名、支付手续费只读文案可见——此时是
    // 上一步留下的关闭），但这一节的标题不存在。
    await expect(
      general.getByRole("heading", { name: CATEGORY_NAME_EN, exact: true }),
    ).toBeVisible();
    await expect(
      general.getByText("Not charged (covered by the platform)"),
    ).toBeVisible();
    await expect(
      general.getByRole("heading", {
        level: 2,
        name: HISTORY_TITLE,
        exact: true,
      }),
    ).toHaveCount(0);
    await expect(general.getByText("No changes yet.")).toHaveCount(0);
  });

  // 服务费「不收」三态（#3426）：财务设「不收」保存 → 重开编辑页 off
  // 选中且没有费率输入框；切回「跟随全局」保存 → 重开回显「跟随全局」。
  // 只动平台服务费区块，支付手续费保持上一场景留下的关闭不碰。
  test("财务：服务费设「不收」重开回显 off 且无输入框，切回「跟随全局」回显 global", async () => {
    await openCategoryEdit(finance);

    // 设「不收」保存 → 跳回列表。radio 按表单字段名定位（feeMode 是
    // 服务费组独有；支付手续费组另有同名「off」单选）。
    await finance.locator('input[name="feeMode"][value="off"]').check();
    await finance.getByRole("button", { name: "Save changes" }).click();
    await expect(finance).toHaveURL(new RegExp(`${CATEGORIES}$`));

    // 重开编辑页：「不收」选中、没有服务费费率输入框（输入框只在
    // 自定义模式渲染，这里断言不存在——不只是隐藏）。
    await openCategoryEdit(finance);
    const offRadio = finance.locator('input[name="feeMode"][value="off"]');
    await expect(offRadio).toBeChecked();
    await expect(finance.locator('input[name="feePercent"]')).toHaveCount(0);
    await expect(finance.locator('input[name="feeFixed"]')).toHaveCount(0);

    // 普通运营打开同一页：服务费只读区显示「Not charged」整句（不拼
    // 0% + NZ$0.00），没有服务费单选。exact 匹配，避开支付手续费只读区
    // 的「Not charged (covered by the platform)」。
    await general.goto("/operator/jobs");
    await openCategoryEdit(general);
    await expect(
      general.getByText("Not charged", { exact: true }),
    ).toBeVisible();
    await expect(general.locator('input[name="feeMode"]')).toHaveCount(0);

    // 切回「跟随全局」保存 → 重开回显「跟随全局」（此时费率输入框也不
    // 在，跟随全局同样不渲染输入框）。
    await finance.locator('input[name="feeMode"][value="global"]').check();
    await finance.getByRole("button", { name: "Save changes" }).click();
    await expect(finance).toHaveURL(new RegExp(`${CATEGORIES}$`));
    await openCategoryEdit(finance);
    await expect(
      finance.locator('input[name="feeMode"][value="global"]'),
    ).toBeChecked();
    await expect(finance.locator('input[name="feePercent"]')).toHaveCount(0);
    await expect(finance.locator('input[name="feeFixed"]')).toHaveCount(0);
  });
});
