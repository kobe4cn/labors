// 场景验收（#2938，#2877 拆 2e/6）：财务排期全局费率与 Category 费率
// 「跟随全局 / 自定义」（#3308 起统一叫法）的走通检查，外加两机型截图与「当前不收」的
// 桌面截图（#3079，中英各一张）。财务从侧栏进
// 「Fee rates」：当前生效是迁移写入的初始费率（Service Fee 5% + NZ$0.00、
// 支付手续费 2.7% + NZ$0.30）；排一条 1 分钟后生效的排期出现在「待生效」，
// 撤销后原条标「已被替代」、同刻追加一条撤销前的值；勾「立即生效」改
// Service Fee 0% + $0 当前生效显示「Not charged」，再立即生效改回初始值。
// 普通运营导航没有「Fee rates」、直连 403；财务把 exterior-washing 改成
// 自定义 6% + $0 再改回跟随全局，普通运营只见只读段落。
//
// 排期只追加且不进 run.ts 开跑前的整表清空（只留 initial）：用例内先排
// 期撤销、再立即生效改 0%、最后立即生效改回默认（顺序反了到 T 时刻费率
// 会被改回去），afterAll 把本文件追加的行（含撤销生成的行）删掉、
// exterior-washing 恢复跟随全局。无论和别的 spec 谁先谁后，后跑的 spec
// 看到的都是初始费率（main-flow 断言过 "No scheduled changes."）；片内
// workers: 1 串行（playwright.config.ts），不存在并行污染。
//
// 不真等 1 分钟：到点自动生效由路由测试覆盖（#2936）。撤销与立即生效的
// 断言都在生效时刻 T（至少 60 秒后）之前完成。helper 不从 main-flow /
// payout-failed import：导入 .spec.ts 会把那边的用例一起注册（见提交
// 6de66bac）。
import { expect, test, type BrowserContext, type Page } from "@playwright/test";

import { formatDateTime, TIME_ZONE } from "../app/i18n/datetime";
import { nzLocalToUtc } from "../app/i18n/nz-time";
import { resetFeeRateSchedules } from "../scripts/reuse-db";
import { pool, repo } from "./support/db";
import { pngSize } from "./support/job-map";
import { switchLang } from "./support/lang";
import { login } from "./support/login";
import { clickNav, forbidDirectNavigation } from "./support/navigation";
import { fullPageScreenshot } from "./support/screenshot";

const DESKTOP = { width: 1280, height: 720 };

/** 票面指定的两台手机。 */
const DEVICES = [
  { key: "iphone15", viewport: { width: 393, height: 852 }, dpr: 3 },
  { key: "pixel8", viewport: { width: 412, height: 915 }, dpr: 2.625 },
] as const;

const FEE_RATES = "/operator/fee-rates";
const CATEGORIES = "/operator/categories";
/** 种子 Category（PRESET_CATEGORIES，en 名见 app/i18n/en/category.ts）。 */
const CATEGORY_ID = "exterior-washing";
const CATEGORY_NAME_EN = "Exterior / water-blast / window washing";
/** 全程不动、一直跟随全局的种子 Category（#3028 按行对照用）。 */
const UNTOUCHED_NAME_EN = "Plumbing";

/** 迁移 drizzle/0101 的 initial 行（= DEFAULT_FEE_RATES）在页面上的展示。 */
const INITIAL_SERVICE_FEE = "5% + NZ$0.00";
const INITIAL_PAYMENT_FEE = "2.7% + NZ$0.30";
const SAVED_BANNER =
  "Saved. The schedule takes effect automatically at its effective time.";
// 支付手续费 0/0 的长叫法（GLOSSARY「Payment Fee」：设为 0 时由平台承担）。
const NOT_CHARGED = "Not charged (covered by the platform)";
// 服务费 0/0 用短叫法，复用 operator.categoryEdit.feeMode.off（#3723）。
const SERVICE_FEE_NOT_CHARGED = "Not charged";

/**
 * 本文件独有的账号（号段 +64210029380 起，…2934–2937 已被占）：发码有
 * 60 秒 / 号码的限频，每个号整场只登录一次。排期、撤销与 Category 费率
 * 只有 finance 能提交（ADR 0033 第 7 条）。
 */
const ACCOUNTS = {
  finance: {
    id: "operator-2938-finance",
    phone: "+64210029380",
    role: "operator",
    operatorPermission: "finance",
  },
  general: {
    id: "operator-2938-general",
    phone: "+64210029381",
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

/** 费率页按 h2 标题定位的卡片（main div.rounded-card，同 main-flow）。 */
function cardOf(page: Page, title: string) {
  return page.locator("main div.rounded-card").filter({
    has: page.getByRole("heading", { level: 2, name: title, exact: true }),
  });
}

/** 财务：侧栏「Fee rates」→ 费率页（走通检查只走导航，不输网址）。 */
async function openFeeRates(page: Page): Promise<void> {
  await expandSidebar(page);
  const link = page
    .getByRole("navigation", { name: "Operator main navigation" })
    .getByRole("link", { name: "Fee rates", exact: true });
  await expect(link).toHaveCount(1);
  await Promise.all([page.waitForEvent("load"), link.click()]);
  await expect(page).toHaveURL(new RegExp(`${FEE_RATES}$`));
  await expect(link).toHaveAttribute("aria-current", "page");
}

/** 侧栏「Settings」→ Category 列表页。 */
async function openCategories(page: Page): Promise<void> {
  await expandSidebar(page);
  await clickNav(page, /^Operator main navigation$/, /^Settings$/);
  await expect(page).toHaveURL(new RegExp(`${CATEGORIES}$`));
}

/** Category 列表页按 en 名称定位行。 */
function categoryRow(page: Page, name: string) {
  return page
    .getByRole("table")
    .locator("tbody tr")
    .filter({ hasText: name });
}

/** Category 列表页按 en 名称找到行，点行内「Edit」进编辑页。 */
async function openCategoryEdit(page: Page): Promise<void> {
  await openCategories(page);
  const row = categoryRow(page, CATEGORY_NAME_EN);
  await expect(row).toHaveCount(1);
  await row.getByRole("link", { name: "Edit", exact: true }).click();
  await expect(page).toHaveURL(
    new RegExp(`${CATEGORIES}/${CATEGORY_ID}$`),
  );
}

/**
 * 提交费率排期表单（文案与结构同 main-flow 的 submitFeeRates）：不传
 * date / time 且 immediate 时是「立即生效」。成功后落在 ?saved=1 且出现
 * 成功提示。
 */
async function submitFeeRates(
  page: Page,
  fields: {
    date?: string;
    time?: string;
    immediate?: boolean;
    serviceFeePercent: string;
    serviceFeeFixed: string;
    paymentFeePercent?: string;
    paymentFeeFixed?: string;
  },
): Promise<void> {
  const card = cardOf(page, "Schedule a change");
  const fill = (label: string, value: string) =>
    card.getByLabel(label, { exact: true }).fill(value);
  await fill("Effective date (New Zealand time)", fields.date ?? "");
  await fill("Effective time (New Zealand time)", fields.time ?? "");
  await fill("Service Fee percent (%)", fields.serviceFeePercent);
  await fill("Service Fee fixed amount (NZ$)", fields.serviceFeeFixed);
  await fill("Payment Fee percent (%)", fields.paymentFeePercent ?? "2.7");
  await fill("Payment Fee fixed amount (NZ$)", fields.paymentFeeFixed ?? "0.30");
  await card
    .getByRole("checkbox", { name: "Effective immediately" })
    .setChecked(fields.immediate ?? false);
  await card.getByRole("button", { name: "Save changes" }).click();
  await expect(page).toHaveURL(new RegExp(`${FEE_RATES}\\?saved=1$`));
  await expect(page.getByText(SAVED_BANNER)).toBeVisible();
}

/** 当前生效卡的两行值（Service Fee / Payment Fee 的顺序）。 */
async function expectCurrentRates(
  page: Page,
  serviceFee: string,
  paymentFee: string,
): Promise<void> {
  const current = cardOf(page, "Currently effective");
  await expect(current.locator("dt")).toHaveText(["Service Fee", "Payment Fee"]);
  await expect(current.locator("dd")).toHaveText([serviceFee, paymentFee]);
}

/**
 * 排一条 1 分钟后生效的排期：生效时刻取下一个整分再加 1 分钟（离现在
 * 至少 60 秒，断言期间不会真生效），按新西兰本地墙钟填日期与时间，
 * 断言文本用同一时刻的 formatDateTime（en）。
 */
function scheduleInAMinute(): { date: string; time: string; text: string } {
  const at = new Date(Math.floor(Date.now() / 60_000) * 60_000 + 2 * 60_000);
  const date = new Intl.DateTimeFormat("en-CA", {
    timeZone: TIME_ZONE,
  }).format(at);
  const time = new Intl.DateTimeFormat("en-GB", {
    timeZone: TIME_ZONE,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(at);
  const utc = nzLocalToUtc(date, time);
  if (utc === null) {
    throw new Error(`换算不出 UTC：${date} ${time}`);
  }
  return { date, time, text: formatDateTime(utc, "en") };
}

/**
 * 验收标准 2：表格、单选和输入框不横向溢出（scrollWidth <= clientWidth）。
 *
 * 只量 documentElement 是假通过：body 是 h-dvh，内容在 root 的
 * overflow-y-auto 包裹层和外壳的 `<main>` 里滚，overflow-y: auto 会把
 * overflow-x 算成 auto，撑宽的内容只会在 main 里横滚。所以同时量 main
 * 及其祖先中 overflow-x 计算值不是 visible 的滚动容器；DataTable 的
 * `.overflow-auto` 容器是有意横滚，只查它本身不超视口宽。main 里的输入框、
 * 单选和当前生效卡的金额（dd）再逐个断言右边缘不超视口，金额才算完整显示。
 */
async function expectNoHorizontalOverflow(
  page: Page,
  device: (typeof DEVICES)[number],
): Promise<void> {
  const metrics = await page.evaluate(() => {
    const main = document.querySelector("main");
    if (main === null) {
      return null;
    }
    const describe = (el: Element): string =>
      el.tagName.toLowerCase() +
      (el.id === "" ? "" : `#${el.id}`) +
      (el.getAttribute("name") === null
        ? ""
        : `[name=${el.getAttribute("name")}]`) +
      (typeof el.className === "string" && el.className !== ""
        ? `.${el.className.trim().split(/\s+/).join(".")}`
        : "");
    const scrollers: Element[] = [document.documentElement, main];
    for (let el = main.parentElement; el !== null; el = el.parentElement) {
      if (
        el !== document.documentElement &&
        getComputedStyle(el).overflowX !== "visible"
      ) {
        scrollers.push(el);
      }
    }
    const controls = [
      ...main.querySelectorAll('input:not([type="hidden"]), [role="radio"]'),
    ].filter((el) => el.closest(".overflow-auto") === null);
    const amounts = [...main.querySelectorAll("dl dd")];
    return {
      scrollers: scrollers.map((el) => ({
        name: describe(el),
        scrollWidth: el.scrollWidth,
        clientWidth: el.clientWidth,
      })),
      tableWidths: [...main.querySelectorAll(".overflow-auto")].map(
        (el) => el.clientWidth,
      ),
      rights: [...controls, ...amounts].map((el) => ({
        name: describe(el),
        text: el.textContent?.trim() ?? "",
        right: el.getBoundingClientRect().right,
      })),
    };
  });
  expect(metrics, "页面里没有 <main> 滚动容器").not.toBeNull();
  // 祖先里至少有 root 那层 overflow-y-auto 包裹层，量不到说明找错了层。
  expect(
    metrics!.scrollers.length,
    "main 的祖先里没找到 overflow-x 非 visible 的滚动包裹层",
  ).toBeGreaterThan(2);
  for (const box of metrics!.scrollers) {
    expect(
      box.scrollWidth,
      `${device.key}（${device.viewport.width}px）：${box.name} 出现横向溢出`,
    ).toBeLessThanOrEqual(box.clientWidth);
  }
  for (const width of metrics!.tableWidths) {
    expect(
      width,
      `${device.key}：DataTable 容器本身超过了视口宽`,
    ).toBeLessThanOrEqual(device.viewport.width);
  }
  for (const el of metrics!.rights) {
    expect(
      el.right,
      `${device.key}：${el.name}「${el.text}」右边缘超出视口，被裁掉`,
    ).toBeLessThanOrEqual(device.viewport.width);
  }
}

/** 出图尺寸按 DPR 换算：宽等于视口宽 × DPR，整页高不小于视口高 × DPR。 */
async function expectPngSize(
  file: string,
  device: (typeof DEVICES)[number],
): Promise<void> {
  const size = await pngSize(file);
  expect(size.width).toBe(Math.round(device.viewport.width * device.dpr));
  expect(size.height).toBeGreaterThanOrEqual(
    Math.round(device.viewport.height * device.dpr),
  );
}

/** 只留迁移的 initial 排期，exterior-washing 恢复预置费率 + 跟随全局。 */
async function resetFeeRateState(): Promise<void> {
  await resetFeeRateSchedules(pool);
  await pool.query(
    "UPDATE categories SET fee_bps = 500, fee_fixed = 30, fee_follows_global = true WHERE id = $1",
    [CATEGORY_ID],
  );
}

test.describe.serial("全局费率排期与 Category 跟随全局（#2938）", () => {
  test.setTimeout(180_000);

  let finance: Page;
  let general: Page;
  const contexts: BrowserContext[] = [];

  test.beforeAll(async ({ browser }) => {
    // 开场先把基线造好：不依赖前面的 spec（或单独 -g 重跑时上一轮残留）
    // 有没有往 fee_rate_schedules 写过、有没有动过 exterior-washing。
    await resetFeeRateState();
    await repo.createUser(ACCOUNTS.finance);
    await repo.createUser(ACCOUNTS.general);
    const open = async (phone: string, walkthrough: boolean): Promise<Page> => {
      const context = await browser.newContext({ viewport: DESKTOP });
      contexts.push(context);
      const page = await context.newPage();
      // 每个号整场只登录一次（发码 60 秒限频），登录后落在角色首页。
      await login(page, phone, "/");
      // 财务的走通检查只走导航；普通运营要直连费率页验证 403（验收
      // 标准里的「直接访问」），不装这个约束。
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
      // 本文件追加的排期行（含撤销追加的行与立即生效行）全部清掉，只留
      // 迁移写入的 initial；exterior-washing 恢复为预置费率 + 跟随全局
      //（值与 PRESET_CATEGORIES 一致）。run.ts 开跑时不清 categories。
      // 放 finally：关 context 出错也要清，否则污染后面依赖全局费率的 spec。
      await resetFeeRateState();
    }
  });

  test("财务：导航进费率页，排期 1 分钟后生效 → 撤销标已被替代 → 立即生效改 0% 再改回默认", async () => {
    await openFeeRates(finance);
    await expect(
      finance.getByRole("heading", { level: 1, name: "Fee rates", exact: true }),
    ).toBeVisible();
    // 初始全局费率（迁移 initial 行）；待生效为空是后面用例的基线。
    await expectCurrentRates(finance, INITIAL_SERVICE_FEE, INITIAL_PAYMENT_FEE);
    await expect(finance.getByText("No scheduled changes.")).toBeVisible();

    // 排一条 1 分钟后生效的排期（Service Fee 6% + $0，支付手续费不动）：
    // 待生效出现这一条，生效时刻按新西兰时间展示。
    const schedule = scheduleInAMinute();
    await submitFeeRates(finance, {
      date: schedule.date,
      time: schedule.time,
      serviceFeePercent: "6",
      serviceFeeFixed: "0",
    });
    const pendingRows = cardOf(finance, "Scheduled, not yet effective")
      .locator("tbody tr");
    await expect(pendingRows).toHaveCount(1);
    await expect(pendingRows.nth(0).locator("td").nth(0)).toHaveText(
      schedule.text,
    );
    await expect(pendingRows.nth(0).locator("td").nth(1)).toHaveText(
      "6% + NZ$0.00",
    );
    await expect(pendingRows.nth(0).locator("td").nth(2)).toHaveText(
      INITIAL_PAYMENT_FEE,
    );

    // 撤销：原条标「Superseded」且没有撤销按钮；同一生效时刻追加一条
    // 撤销前的值（5% + NZ$0.00），那条仍有撤销按钮；当前生效不变。
    await pendingRows.nth(0).getByRole("button", { name: "Revoke" }).click();
    await expect(pendingRows).toHaveCount(2);
    const superseded = pendingRows.filter({ hasText: "6% + NZ$0.00" });
    await expect(superseded).toHaveCount(1);
    await expect(superseded.getByText("Superseded")).toBeVisible();
    await expect(
      superseded.getByRole("button", { name: "Revoke" }),
    ).toHaveCount(0);
    const revivable = pendingRows.filter({ hasText: INITIAL_SERVICE_FEE });
    await expect(revivable).toHaveCount(1);
    await expect(revivable.locator("td").nth(0)).toHaveText(schedule.text);
    await expect(revivable.getByText("Superseded")).toHaveCount(0);
    await expect(
      revivable.getByRole("button", { name: "Revoke" }),
    ).toHaveCount(1);
    await expectCurrentRates(finance, INITIAL_SERVICE_FEE, INITIAL_PAYMENT_FEE);

    // 勾「立即生效」把 Service Fee 改成 0% + $0：当前生效显示短叫法
    //「不收」（#3723），支付手续费不动（都在生效时刻 T 之前完成）。
    await submitFeeRates(finance, {
      immediate: true,
      serviceFeePercent: "0",
      serviceFeeFixed: "0",
    });
    await expectCurrentRates(finance, SERVICE_FEE_NOT_CHARGED, INITIAL_PAYMENT_FEE);

    // 立即生效改回初始值，当前生效恢复（后续用例与后面的文件都从这里
    // 接着走）。
    await submitFeeRates(finance, {
      immediate: true,
      serviceFeePercent: "5",
      serviceFeeFixed: "0",
    });
    await expectCurrentRates(finance, INITIAL_SERVICE_FEE, INITIAL_PAYMENT_FEE);
  });

  test("普通运营：导航没有 Fee rates，直接访问费率页 403", async () => {
    // 导航存在且唯一（桌面一套，隐藏的另一套不进可访问性树），其中没有
    // 「Fee rates」（先断言存在且唯一，再断言没有，避免空过）。
    const nav = general.getByRole("navigation", {
      name: "Operator main navigation",
    });
    await expect(nav).toHaveCount(1);
    await expect(nav.getByRole("link", { name: "Fee rates" })).toHaveCount(0);

    // 直接访问：403 + 无权限标题（loader 的 requireOperator(finance)）。
    const response = await general.goto(FEE_RATES);
    expect(response?.status()).toBe(403);
    await expect(
      general.getByRole("heading", {
        name: "You don't have access to this page",
      }),
    ).toBeVisible();
  });

  test("财务：Category 自定义 6% + $0 再改回跟随全局；普通运营只见只读费率", async () => {
    // 财务进编辑页：初始跟随全局，选中「Follow global rate」，显示当前
    // 全局费率，没有单独费率输入框。#3045 起支付手续费区块也有一个
    // 「Follow global rate」单选，Service Fee 这一组按 name / value 取。
    await openCategoryEdit(finance);
    await expect(
      finance.locator('input[name="feeMode"][value="global"]'),
    ).toBeChecked();
    await expect(
      finance.getByText("Current global rate: 5% + NZ$0.00"),
    ).toBeVisible();
    await expect(finance.getByLabel("Service Fee (%)")).toHaveCount(0);

    // 改「Custom」6% + $0 保存 → 跳回列表；重开编辑页，模式与
    // 数值都保留（固定额回显两位小数）。#3308 起两个区块的选项文字都叫
    // 「Custom」，按 name / value 取 Service Fee 这一组。
    await finance
      .locator('input[name="feeMode"][value="custom"]')
      .check();
    await finance.getByLabel("Service Fee (%)").fill("6");
    await finance.getByLabel("Service Fee (fixed)").fill("0");
    await finance.getByRole("button", { name: "Save changes" }).click();
    await expect(finance).toHaveURL(new RegExp(`${CATEGORIES}$`));
    // 列表页按行断言（#3028）：自定义费率的行显示自己的费率，不带跟随标签。
    const exteriorRow = categoryRow(finance, CATEGORY_NAME_EN);
    await expect(exteriorRow).toHaveCount(1);
    await expect(exteriorRow).toContainText("6% + NZ$0.00");
    // #3046 起这行的 Payment Fee 格也显示「Follows global (currently …)」
    //（支付手续费仍跟随全局），否定断言收窄到 Service Fee 那一格。
    const serviceFeeCell = exteriorRow
      .locator("td")
      .filter({ hasText: "6% + NZ$0.00" });
    await expect(serviceFeeCell).toHaveCount(1);
    await expect(serviceFeeCell).not.toContainText("Follows global");
    await openCategoryEdit(finance);
    await expect(
      finance.locator('input[name="feeMode"][value="custom"]'),
    ).toBeChecked();
    await expect(finance.getByLabel("Service Fee (%)")).toHaveValue("6");
    await expect(finance.getByLabel("Service Fee (fixed)")).toHaveValue("0.00");

    // 改回「Follow global rate」保存 → 从侧栏导航重新进列表（#3028 验收
    // 标准），按行断言：跟随全局的行显示全局当前生效费率，库里残留的
    // 6% / 0 不透出；全程未动过的 plumbing 同样按行对照。
    await finance.locator('input[name="feeMode"][value="global"]')
      .check();
    await finance.getByRole("button", { name: "Save changes" }).click();
    await expect(finance).toHaveURL(new RegExp(`${CATEGORIES}$`));
    await openCategories(finance);
    await expect(exteriorRow).toHaveCount(1);
    // #3383 起单元格里只显示短文案「Global · …」，完整整句在 title。
    await expect(exteriorRow).toContainText(
      `Global · ${INITIAL_SERVICE_FEE}`,
    );
    const exteriorFeeCell = exteriorRow
      .locator("td")
      .filter({ hasText: `Global · ${INITIAL_SERVICE_FEE}` });
    await expect(exteriorFeeCell).toHaveCount(1);
    await expect(exteriorFeeCell.locator("span[title]")).toHaveAttribute(
      "title",
      `Follows global (currently ${INITIAL_SERVICE_FEE})`,
    );
    const untouchedRow = categoryRow(finance, UNTOUCHED_NAME_EN);
    await expect(untouchedRow).toHaveCount(1);
    await expect(untouchedRow).toContainText(
      `Global · ${INITIAL_SERVICE_FEE}`,
    );
    await openCategoryEdit(finance);
    await expect(
      finance.locator('input[name="feeMode"][value="global"]'),
    ).toBeChecked();
    await expect(finance.getByLabel("Service Fee (%)")).toHaveCount(0);
    await expect(finance.getByLabel("Service Fee (fixed)")).toHaveCount(0);

    // 普通运营打开同一编辑页：只有只读段落（跟随全局 + 当前全局费率），
    // 没有单选、没有输入框（403 页没有外壳导航，先回角色首页再走导航）。
    await general.goto("/operator/jobs");
    await openCategoryEdit(general);
    const readonly = general.getByText(
      `Follows global rate: ${INITIAL_SERVICE_FEE}`,
    );
    await expect(readonly).toHaveCount(1);
    await expect(readonly).toBeVisible();
    await expect(general.getByRole("radio", { name: "Follow global rate" })).toHaveCount(0);
    await expect(general.getByRole("radio", { name: "Custom" })).toHaveCount(0);
    await expect(general.getByLabel("Service Fee (%)")).toHaveCount(0);
    await expect(general.getByLabel("Service Fee (fixed)")).toHaveCount(0);
  });

  test("两机型截图：费率页、Category 编辑页与列表页（6 张）", async ({ browser }) => {
    // DPR 只能在建 context 时设：沿用财务已登录的 storageState，每台机型
    // 新开一个带 deviceScaleFactor 的 context（不重新登录，避开限频）。
    const storageState = await finance.context().storageState();
    for (const device of DEVICES) {
      const context = await browser.newContext({
        viewport: device.viewport,
        deviceScaleFactor: device.dpr,
        storageState,
      });
      try {
        const page = await context.newPage();
        // 费率页：当前生效金额完整可见，页面与表格容器不横向溢出。
        await page.goto(FEE_RATES);
        await expect(
          page.getByRole("heading", {
            level: 1,
            name: "Fee rates",
            exact: true,
          }),
        ).toBeVisible();
        await expectCurrentRates(
          page,
          INITIAL_SERVICE_FEE,
          INITIAL_PAYMENT_FEE,
        );
        await expectNoHorizontalOverflow(page, device);
        const ratesFile = `test-results/fee-rates-2938-${device.key}.png`;
        await fullPageScreenshot(page, ratesFile);
        await expectPngSize(ratesFile, device);

        // Category 编辑页：单选与「当前全局费率」段落完整可见，不溢出。
        await page.goto(`${CATEGORIES}/${CATEGORY_ID}`);
        await expect(
          page.locator('input[name="feeMode"][value="global"]'),
        ).toBeChecked();
        await expect(
          page.getByText("Current global rate: 5% + NZ$0.00"),
        ).toBeVisible();
        await expectNoHorizontalOverflow(page, device);
        const categoryFile = `test-results/category-fee-2938-${device.key}.png`;
        await fullPageScreenshot(page, categoryFile);
        await expectPngSize(categoryFile, device);

        // Category 列表页（#3028）：跟随全局的行显示短文案「Global · …」
        //（#3383 起整句在 title），表格只在 DataTable 容器内横滚，页面
        // 不溢出。
        await page.goto(CATEGORIES);
        await expect(categoryRow(page, UNTOUCHED_NAME_EN)).toContainText(
          `Global · ${INITIAL_SERVICE_FEE}`,
        );
        await expectNoHorizontalOverflow(page, device);
        const listFile = `test-results/category-list-3028-${device.key}.png`;
        await fullPageScreenshot(page, listFile);
        await expectPngSize(listFile, device);
      } finally {
        await context.close();
      }
    }
  });

  test("桌面截图：当前支付手续费「不收」（0/0）打开费率页，「不收」勾选框默认勾上（#3079，中英各一张）", async ({ browser }) => {
    // 干净基线（前面用例留下的排期此刻都已生效，全部清掉只留 initial），
    // 再直接写库追加一条 1 分钟前生效的排期：Service Fee 6% + NZ$0.00、
    // 支付手续费 0/0（ADR 0033 §1 的「关」）。绕过 action 是刻意的：
    // in-the-past 校验只挡表单路径，造「当前不收」必须用过去的生效时刻。
    await resetFeeRateState();
    const now = Date.now();
    await repo.appendFeeRateSchedule({
      effectiveFrom: new Date(now - 60_000),
      rates: {
        serviceFee: { bps: 600, fixed: 0 },
        paymentFee: { bps: 0, fixed: 0 },
      },
      createdBy: ACCOUNTS.finance.id,
      createdAt: new Date(now - 30_000),
    });
    // 沿用财务已登录的 storageState 新开桌面 context（不重新登录，避开
    // 限频）；截图按 dpr 1 断尺寸（宽 = 视口宽 1280，高 ≥ 720）。
    const storageState = await finance.context().storageState();
    const context = await browser.newContext({
      viewport: DESKTOP,
      storageState,
    });
    try {
      const page = await context.newPage();
      await page.goto(FEE_RATES);
      // 等水合结束再动表单：勾选框初值虽是 SSR 直出的，截图也要等
      // React 接管完，避免把水合中间态截进图里。
      await page.waitForLoadState("networkidle");
      const card = cardOf(page, "Schedule a change");
      // 前提：当前生效是「服务费 6%、支付手续费不收」。
      await expectCurrentRates(page, "6% + NZ$0.00", NOT_CHARGED);
      // 表单初始状态（#3079）：当前 0/0 的支付手续费「不收」默认勾上、
      // 两个数字框禁用但仍预填默认费率（取消勾选即得默认值）；非 0/0 的
      // 服务费不勾、预填当前生效值 6/0.00。
      await expect(
        card.getByRole("checkbox", {
          name: "Don't charge Payment Fee (covered by the platform)",
          exact: true,
        }),
      ).toBeChecked();
      await expect(
        card.getByRole("checkbox", {
          name: "Don't charge Service Fee",
          exact: true,
        }),
      ).not.toBeChecked();
      await expect(
        card.getByLabel("Payment Fee percent (%)", { exact: true }),
      ).toBeDisabled();
      await expect(
        card.getByLabel("Payment Fee fixed amount (NZ$)", { exact: true }),
      ).toBeDisabled();
      await expect(
        card.getByLabel("Payment Fee percent (%)", { exact: true }),
      ).toHaveValue("2.7");
      await expect(
        card.getByLabel("Payment Fee fixed amount (NZ$)", { exact: true }),
      ).toHaveValue("0.30");
      await expect(
        card.getByLabel("Service Fee percent (%)", { exact: true }),
      ).not.toBeDisabled();
      await expect(
        card.getByLabel("Service Fee percent (%)", { exact: true }),
      ).toHaveValue("6");
      const enFile = "test-results/fee-rates-3079-en-desktop.png";
      await fullPageScreenshot(page, enFile);
      const enSize = await pngSize(enFile);
      expect(enSize.width).toBe(DESKTOP.width);
      expect(enSize.height).toBeGreaterThanOrEqual(DESKTOP.height);

      // 中文各一张：走真实 POST /lang 切语言（同一页面重开到 zh-CN），
      // 断言同样的初始状态（勾选框中文名称各带费用名）。
      await switchLang(page, "zh-CN", FEE_RATES);
      await page.waitForLoadState("networkidle");
      const zhCard = cardOf(page, "排期新费率");
      await expect(
        zhCard.getByRole("checkbox", {
          name: "支付手续费不收（平台承担）",
          exact: true,
        }),
      ).toBeChecked();
      await expect(
        zhCard.getByRole("checkbox", {
          name: "平台服务费不收",
          exact: true,
        }),
      ).not.toBeChecked();
      await expect(
        zhCard.getByLabel("支付手续费比例（%）", { exact: true }),
      ).toBeDisabled();
      await expect(
        zhCard.getByLabel("支付手续费比例（%）", { exact: true }),
      ).toHaveValue("2.7");
      await expect(
        zhCard.getByLabel("平台服务费比例（%）", { exact: true }),
      ).not.toBeDisabled();
      const zhFile = "test-results/fee-rates-3079-zh-CN-desktop.png";
      await fullPageScreenshot(page, zhFile);
      const zhSize = await pngSize(zhFile);
      expect(zhSize.width).toBe(DESKTOP.width);
      expect(zhSize.height).toBeGreaterThanOrEqual(DESKTOP.height);

      // 本文件专用账号只在这里用：切回 en，不留持久化的 zh-CN。
      await switchLang(page, "en", FEE_RATES);
    } finally {
      await context.close();
      // 新追加的排期行清掉，只留 initial（afterAll 会再兜一遍）。
      await resetFeeRateState();
    }
  });
});
