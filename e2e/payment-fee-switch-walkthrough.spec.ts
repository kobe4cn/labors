// 支付手续费开关（6/6）走通 e2e（#3047，串联 #3041/#3044/#3045/#3046 的
// 场景）：财务从导航「Fee rates」把全局支付手续费关掉（勾「不收」立即
// 生效），Requester 从导航「Post a job」发的 NZ$120 单只有 Service Fee
// NZ$6.00、没有 Payment Fee 行、合计 NZ$126.00；恢复全局（取消勾选、
// 预填 2.7 / 0.30 立即生效）后，把 exterior-washing 设成自定义 3% + $0.50
//（列表与编辑页都显示生效值），这个 Category 下的 Job B 按发单快照收
// NZ$4.28、合计 NZ$130.28，到账后从 UI 加价 NZ$140 的 Top-up 沿用快照
//（(20 + 1.00) × 3% + 0.50 = NZ$1.13）；再把 Category 关掉，Job C 不收、
// 合计 NZ$126.00，之前发的单金额不变。普通运营导航没有「Fee rates」、
// 直连 403，在 Category 编辑页带费率字段 POST 403 不写库、不带费率字段
// 302 正常保存（正向对照，证明 403 来自权限而非同源校验）。最后 iPhone 15
// 与 Pixel 8 各截五个页面（费率页 / Category 编辑页 / Category 列表 /
// 发单页合计卡 / 付款页，10 张）。
//
// 全局费率与 categories 是全库共享状态：afterAll 的 finally 里把排期表
// 清回只留 initial、exterior-washing 六列费率恢复预置值（warranty_days
// 一并恢复：正向对照把它改成 10 以证明 302 真的落库）。本文件按字母序
// 排在 payout-*、price-change-*、requester-post-job-fee-rates、top-up-*
// 之前，这些 spec 都依赖全局费率，恢复漏掉会把它们串坏。
//
// 收款只在收款实例开（E2E_PAYMENT_BASE_URL）：UI 发布的 Job 停在
// pendingPayment，测试进程直调 confirmJobPayment 转 open（写法同
// requester-post-job-fee-rates）；加价走 UI 不走 changeE2eJobPrice（它
// 直接到账，不出现付款页）。Job B 清理时先放弃没付的 Top-up 再取消
//（cancelJob 不处理挂着的 Top-up）。
//
// 账号用专用号段 +64210030470–472（finance / general / requester，别的
// 文件没用）：发码 60 秒限频，Requester 首次登录用 loginSoon 兜 too_soon。
// 建号前查重再插：用例超时 Playwright 重启 worker 对同一共享库重跑时，
// 直接插会撞 users 手机号唯一约束。
//
// helper 不从其他 spec import：导入 .spec.ts 会把那边的用例一起注册
//（见提交 6de66bac），要用的私有 helper 复制到本文件。expectTotalCard
// 改按「Total due」定位卡：详情页「Change price or cancel」卡里藏着关闭
// 态的取消确认，按「Service Fee」定位会把那张卡也匹配进来。
import { expect, test, type BrowserContext, type Page } from "@playwright/test";

import { resetFeeRateSchedules } from "../scripts/reuse-db";
import { marketplace, pool, repo } from "./support/db";
import { stubPaymentIntentAmounts } from "./support/external-api-stub";
import { cancelE2eJob } from "./support/flow";
import { pngSize } from "./support/job-map";
import { switchLang } from "./support/lang";
import { login, loginSoon } from "./support/login";
import { clickNav, forbidDirectNavigation } from "./support/navigation";
import { fullPageScreenshot } from "./support/screenshot";

const PAYMENT_BASE_URL = process.env.E2E_PAYMENT_BASE_URL;
if (PAYMENT_BASE_URL === undefined) {
  throw new Error(
    "e2e 缺少 E2E_PAYMENT_BASE_URL：应由 npm run e2e（e2e/run.ts）注入收款实例地址",
  );
}

const DESKTOP = { width: 1280, height: 720 };

/** 票面指定的两台手机。 */
const DEVICES = [
  { key: "iphone15", viewport: { width: 393, height: 852 }, dpr: 3 },
  { key: "pixel8", viewport: { width: 412, height: 915 }, dpr: 2.625 },
] as const;

const FEE_RATES = "/operator/fee-rates";
const CATEGORIES = "/operator/categories";
/** 场景 Category（种子 exterior-washing，预置跟随全局 500/30）。 */
const CATEGORY_ID = "exterior-washing";
const CATEGORY_NAME_EN = "Exterior / water-blast / window washing";

/** 迁移 drizzle/0101 的 initial 行在页面上的展示（全局费率基线）。 */
const INITIAL_SERVICE_FEE_TEXT = "5% + NZ$0.00";
const INITIAL_PAYMENT_FEE_TEXT = "2.7% + NZ$0.30";
const NOT_CHARGED = "Not charged (covered by the platform)";
const SAVED_BANNER =
  "Saved. The schedule takes effect automatically at its effective time.";
const PAYMENT_FEE_OFF_CHECKBOX =
  "Don't charge Payment Fee (covered by the platform)";

/** 本文件专用账号（号段 +64210030470 起）。 */
const FINANCE = {
  id: "operator-3047-finance",
  phone: "+64210030470",
  role: "operator",
  operatorPermission: "finance",
} as const;
const GENERAL = {
  id: "operator-3047-general",
  phone: "+64210030471",
  role: "operator",
  operatorPermission: "general",
} as const;
const REQUESTER = {
  phone: "+64210030472",
  role: "requester",
  displayName: "E2E Payment Fee Switch Requester 3047",
} as const;

/** 发布价 NZ$120 与三张单的合计卡（ADR 0004：价格与 Service Fee 分行）。 */
const PRICE_CENTS = 12_000;
const GLOBAL_FEE_TEXT = "NZ$6.00";
/** 全局关闭：Service Fee NZ$6.00、没有 Payment Fee 行、合计 NZ$126.00。 */
const JOB_A = {
  title: "E2E payment fee switch job A",
  fee: GLOBAL_FEE_TEXT,
  paymentFee: null,
  total: "NZ$126.00",
} as const;
/** Category 自定义 3% + $0.50：(12000 + 600) × 3% + 50 = 428。 */
const JOB_B = {
  title: "E2E payment fee switch job B",
  fee: GLOBAL_FEE_TEXT,
  paymentFee: "NZ$4.28",
  total: "NZ$130.28",
} as const;
/** Category 关闭：与全局关闭同款，合计卡只有三行。 */
const JOB_C = {
  title: "E2E payment fee switch job C",
  fee: GLOBAL_FEE_TEXT,
  paymentFee: null,
  total: "NZ$126.00",
} as const;

const REQUESTER_NAV = /^Requester main navigation$/;
const POST_JOB_ITEM = /^Post a job$/;

/** 本场 UI 发布的 Job：afterAll 里补到账确认转 open 再取消（见文件头）。 */
const publishedJobIds: string[] = [];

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
async function openCategoryEdit(
  page: Page,
  name: string,
  id: string,
): Promise<void> {
  await openCategories(page);
  const row = categoryRow(page, name);
  await expect(row).toHaveCount(1);
  await row.getByRole("link", { name: "Edit", exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`${CATEGORIES}/${id}$`));
}

/**
 * 提交「立即生效」的费率排期（本票只做立即生效，没有排期到未来时刻的
 * 分支）：paymentFeeOff 勾「不收」，勾上时支付手续费输入框禁用（fill
 * 会等到超时），不要填。成功后落在 ?saved=1 且出现成功提示。
 */
async function submitFeeRates(
  page: Page,
  fields: {
    immediate?: boolean;
    serviceFeePercent: string;
    serviceFeeFixed: string;
    paymentFeeOff?: boolean;
    paymentFeePercent?: string;
    paymentFeeFixed?: string;
  },
): Promise<void> {
  const card = cardOf(page, "Schedule a change");
  const fill = (label: string, value: string) =>
    card.getByLabel(label, { exact: true }).fill(value);
  await fill("Service Fee percent (%)", fields.serviceFeePercent);
  await fill("Service Fee fixed amount (NZ$)", fields.serviceFeeFixed);
  const paymentFeeOff = fields.paymentFeeOff ?? false;
  await card
    .getByRole("checkbox", { name: PAYMENT_FEE_OFF_CHECKBOX, exact: true })
    .setChecked(paymentFeeOff);
  if (!paymentFeeOff) {
    await fill("Payment Fee percent (%)", fields.paymentFeePercent ?? "2.7");
    await fill(
      "Payment Fee fixed amount (NZ$)",
      fields.paymentFeeFixed ?? "0.30",
    );
  }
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
 * 表格、单选和输入框不横向溢出（scrollWidth <= clientWidth）。只量
 * documentElement 是假通过：内容在外壳的 overflow-y-auto 包裹层和
 * `<main>` 里滚，撑宽的内容只会在 main 里横滚。所以同时量 main 及其
 * 祖先中 overflow-x 计算值不是 visible 的滚动容器；DataTable 的
 * `.overflow-auto` 容器是有意横滚，只查它本身不超视口宽。main 里的
 * 输入框、单选和当前生效卡的金额（dd）再逐个断言右边缘不超视口。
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

/**
 * 合计卡 = main 里含「Total due」行的那张 bg-card（「Total due」只有
 * PriceBreakdown 渲染；详情页「Change price or cancel」卡里藏着关闭态
 * 的取消确认，按「Service Fee」定位会把那张卡也匹配进来）。行 = 标签的
 * 父级 flex 行（app/ui/price-breakdown.tsx 的 Row）。paymentFeeText 为
 * null（支付手续费关闭 / 为 0）：PriceBreakdown 不渲染这一行，先断言
 * Total due 行在卡上且唯一，再断言没有 Payment Fee 行（否定断言不能空过）。
 */
async function expectTotalCard(
  page: Page,
  feeText: string,
  paymentFeeText: string | null,
  totalText: string,
): Promise<void> {
  const card = page
    .locator("main .bg-card")
    .filter({ has: page.getByText("Total due", { exact: true }) });
  await expect(card).toHaveCount(1);
  await expect(card).toBeVisible();
  if (paymentFeeText === null) {
    await expect(card.getByText("Payment Fee", { exact: true })).toHaveCount(0);
  }
  const rows: (readonly [string, string])[] = [
    ["Job price", "NZ$120.00"],
    ["Service Fee", feeText],
    ...(paymentFeeText === null
      ? []
      : [["Payment Fee", paymentFeeText] as const]),
    ["Total due", totalText],
  ];
  for (const [label, amount] of rows) {
    const label$ = card.getByText(label, { exact: true });
    await expect(label$).toHaveCount(1);
    await expect(label$.locator("..")).toContainText(amount);
  }
}

/**
 * 合计卡的金额列右对齐、不出视口、单行不截断（抄 fee-rates-walkthrough
 * 的 expectTotalCardAligned，行数按 Payment Fee 行的有无传 3 或 4）。
 */
async function expectTotalCardAligned(
  page: Page,
  expectedCount: number,
  device: (typeof DEVICES)[number],
  what: string,
): Promise<void> {
  const card = page
    .locator("main .bg-card")
    .filter({ has: page.getByText("Total due", { exact: true }) });
  await expect(card).toHaveCount(1);
  const rects = await card.locator("span.tabular-nums").evaluateAll((els) =>
    els.map((el) => {
      const rect = el.getBoundingClientRect();
      return { right: Math.round(rect.right), height: Math.round(rect.height) };
    }),
  );
  expect(rects, `${what}的数量`).toHaveLength(expectedCount);
  for (const rect of rects) {
    expect(
      rect.right,
      `${device.key}（${device.viewport.width}px）：${what}右边缘超出视口，被裁掉`,
    ).toBeLessThanOrEqual(device.viewport.width);
    // 单行高度约 20px（text-sm）；换行的金额会是约 40px 两行。
    expect(rect.height, `${device.key}：${what}换行了`).toBeLessThanOrEqual(30);
  }
  for (const rect of rects) {
    expect(
      Math.abs(rect.right - rects[0]!.right),
      `${device.key}：${what}没有右对齐`,
    ).toBeLessThanOrEqual(1);
  }
}

/** 只留迁移的 initial 排期；exterior-washing 六列费率与 warranty_days
 * 恢复预置值（值与 PRESET_CATEGORIES / 迁移后的库态一致）。 */
async function resetFeeRateState(): Promise<void> {
  await resetFeeRateSchedules(pool);
  await pool.query(
    "UPDATE categories SET fee_bps = 500, fee_fixed = 30, fee_follows_global = true, " +
      "payment_fee_mode = 'global', payment_fee_bps = 0, payment_fee_fixed = 0, " +
      "warranty_days = 7 WHERE id = $1",
    [CATEGORY_ID],
  );
}

/** 发布页填表（Category + 内容 + 地址 + 价格）。 */
async function fillPostJobForm(
  page: Page,
  categoryId: string,
  title: string,
): Promise<void> {
  // networkidle 等 JS 加载完、水合结束（写法同 #3460）：水合前选的
  // Category 会被受控 select 重置成空（#3391 的 CI 偶发根因），合计卡
  // Service Fee 就按 0 算。进页面靠 clickNav（整页跳转，只等 load），
  // 必须等水合。
  await page.waitForLoadState("networkidle");
  const categorySelect = page.locator('select[name="categoryId"]');
  await categorySelect.selectOption(categoryId);
  // 水合完成的兜底证据：若水合仍把值重置，这里当场红，而不是等合计卡
  // 金额断言才暴露成 NZ$0.00。
  await expect(categorySelect).toHaveValue(categoryId);
  await page.locator('input[name="title"]').fill(title);
  await page
    .locator('textarea[name="description"]')
    .fill("Published to check the effective payment fee rate.");
  await page.locator('input[name="addressStreet"]').fill("1 Main St");
  await page.locator('input[name="addressSuburb"]').fill("Ōtāhuhu");
  await page.locator('input[name="addressCity"]').fill("Auckland");
  await page.locator('input[name="addressPostcode"]').fill("1062");
  await page.locator('input[name="price"]').fill("120");
  // 填完价格再断言一次：水合发生在 select 之后、填表中途把值重置的情
  // 况，这里也能抓到。
  await expect(categorySelect).toHaveValue(categoryId);
}

/**
 * Requester 从导航「Post a job」走完两步发布：发单页与付款页各断言一次
 * 合计卡（费率在发布时按当时生效值快照，发布后不变）。返回 Job id。
 */
async function publishViaUi(
  page: Page,
  categoryId: string,
  job: {
    title: string;
    fee: string;
    paymentFee: string | null;
    total: string;
  },
): Promise<string> {
  await clickNav(page, REQUESTER_NAV, POST_JOB_ITEM);
  await expect(page).toHaveURL(/\/requester\/jobs\/new$/);
  await fillPostJobForm(page, categoryId, job.title);
  await expectTotalCard(page, job.fee, job.paymentFee, job.total);
  await page.getByRole("button", { name: "Confirm and pay" }).click();
  await expect(
    page.getByText("Review your job", { exact: true }),
  ).toHaveCount(1);
  await expectTotalCard(page, job.fee, job.paymentFee, job.total);
  await Promise.all([
    page.waitForURL(/\/requester\/jobs\/[^/]+\/pay$/),
    page.getByRole("button", { name: "Post at this price" }).click(),
  ]);
  const jobId = new URL(page.url()).pathname.split("/")[3]!;
  publishedJobIds.push(jobId);
  await expectTotalCard(page, job.fee, job.paymentFee, job.total);
  return jobId;
}

/** Requester：导航「My jobs」→ 按本单 href 定位列表行再点开详情页（不输
 * 网址）。一行里指向详情的链接不止一个（标题等），按 href 过滤行、断言
 * 行唯一，再点行内第一个链接。列表行链接是客户端路由：没有整页 load
 * 事件，等 URL 变到详情页即可。 */
async function openRequesterJobDetail(page: Page, jobId: string): Promise<void> {
  await clickNav(page, REQUESTER_NAV, /^My jobs$/);
  await expect(page).toHaveURL(/\/requester\/jobs$/);
  const row = page
    .getByRole("row")
    .filter({ has: page.locator(`a[href="/requester/jobs/${jobId}"]`) });
  await expect(row).toHaveCount(1);
  await row.locator(`a[href="/requester/jobs/${jobId}"]`).first().click();
  await expect(page).toHaveURL(new RegExp(`/requester/jobs/${jobId}$`));
}

test.describe.serial("支付手续费开关走通（#3047）", () => {
  test.setTimeout(180_000);

  let finance: Page;
  let general: Page;
  let requesterPage: Page;
  let requesterId: string | undefined;
  const contexts: BrowserContext[] = [];
  let jobAId = "";
  let jobBId = "";
  let jobCId = "";
  /** Job B 挂着的没付 Top-up：取消前先放弃（cancelJob 不处理它）。 */
  let pendingTopUpId = "";

  test.beforeAll(async ({ browser }) => {
    // 开场先回基线：不依赖前面的 spec（或单独 -g 重跑时上一轮残留）把
    // 排期表、exterior-washing 改成过什么。
    await resetFeeRateState();
    // 建号查重再插（worker 重启重跑撞手机号唯一约束，见文件头）。
    for (const account of [FINANCE, GENERAL, REQUESTER]) {
      if ((await repo.getUserByPhone(account.phone)) === undefined) {
        await repo.createUser(account);
      }
    }
    requesterId = (await repo.getUserByPhone(REQUESTER.phone))!.id;
    const openOperator = async (
      phone: string,
      walkthrough: boolean,
    ): Promise<Page> => {
      const context = await browser.newContext({ viewport: DESKTOP });
      contexts.push(context);
      const page = await context.newPage();
      await login(page, phone, "/");
      // 财务的走通检查只走导航；普通运营要直连费率页与编辑页验证 403，
      // 不装这个约束。
      if (walkthrough) {
        forbidDirectNavigation(page);
      }
      return page;
    };
    finance = await openOperator(FINANCE.phone, true);
    general = await openOperator(GENERAL.phone, false);
    // 全流程打收款实例（文件头）：发布 intent=publish 在主服务会 503。
    const context = await browser.newContext({
      baseURL: PAYMENT_BASE_URL,
      viewport: DESKTOP,
    });
    contexts.push(context);
    requesterPage = await context.newPage();
    // Payment Element 要从 js.stripe.com 加载，CI 不连外网：挡掉，金额行
    // 是服务端渲染的，不依赖它。
    await requesterPage.route("https://js.stripe.com/**", (route) =>
      route.abort(),
    );
  });

  test.afterAll(async () => {
    try {
      for (const context of contexts) {
        await context.close();
      }
    } finally {
      // Job B 还挂着没付的 Top-up：先放弃再取消。放弃要取消的 PI 在收款
      // 实例进程的网关里，测试进程的网关没有它，会抛「payment intent
      // not found」——失败只记日志：Top-up 留在已取消的 Job 上，没有别的
      // 用例读它；取消本身不依赖放弃成功。
      if (pendingTopUpId !== "" && requesterId !== undefined) {
        try {
          await marketplace().abandonTopUp(requesterId, jobBId);
        } catch (error) {
          console.error(`放弃 Top-up ${pendingTopUpId} 失败：${String(error)}`);
        }
      }
      // UI 发出的单停在 pendingPayment（收款实例没有 webhook）：补到账
      // 确认转 open 再取消，不留在所有 Worker 的可抢列表里。
      for (const jobId of [...new Set(publishedJobIds)]) {
        try {
          const job = await repo.getJob(jobId);
          if (job?.status === "pendingPayment") {
            const payment = await repo.getJobPayment(jobId);
            await marketplace().confirmJobPayment(
              jobId,
              payment?.paymentIntentId,
            );
          }
          if (
            (await repo.getJob(jobId))?.status === "open" &&
            requesterId !== undefined
          ) {
            await cancelE2eJob(requesterId, jobId);
          }
        } catch (error) {
          console.error(`清理 Job ${jobId} 失败：${String(error)}`);
        }
      }
      // 排期表清回只留 initial，exterior-washing 恢复预置。放 finally：
      // 关 context 出错也要清，否则污染后面依赖全局费率的 spec。
      await resetFeeRateState();
    }
  });

  test("财务：全局支付手续费勾「不收」立即生效；Requester 发 Job A，没有 Payment Fee 行、合计 NZ$126.00", async () => {
    // ---- 财务：导航「Fee rates」进费率页，基线是迁移 initial 行。----
    await openFeeRates(finance);
    await expect(
      finance.getByRole("heading", { level: 1, name: "Fee rates", exact: true }),
    ).toBeVisible();
    await expectCurrentRates(
      finance,
      INITIAL_SERVICE_FEE_TEXT,
      INITIAL_PAYMENT_FEE_TEXT,
    );

    // 勾「不收」（服务费保持 5% + 0）立即生效保存：当前生效显示「不收
    //（平台承担）」。
    await submitFeeRates(finance, {
      immediate: true,
      serviceFeePercent: "5",
      serviceFeeFixed: "0",
      paymentFeeOff: true,
    });
    await expectCurrentRates(finance, INITIAL_SERVICE_FEE_TEXT, NOT_CHARGED);

    // ---- Requester（收款实例）：登录 + 切英文 + 只走导航发 Job A。----
    await loginSoon(requesterPage, REQUESTER.phone, "/");
    await switchLang(requesterPage, "en");
    forbidDirectNavigation(requesterPage);
    const intentsBefore = (await stubPaymentIntentAmounts()).length;
    jobAId = await publishViaUi(requesterPage, "house-cleaning", JOB_A);

    // 库断言：快照显式 0/0（不省略键），付款记录 paymentFee 0，意图金额
    // 是两项合计 12600。
    const jobA = await repo.getJob(jobAId);
    expect(jobA?.status).toBe("pendingPayment");
    expect(jobA?.price).toBe(PRICE_CENTS);
    expect(jobA?.category?.serviceFeeRate).toEqual({ bps: 500, fixed: 0 });
    expect(jobA?.category?.paymentFeeRate).toEqual({ bps: 0, fixed: 0 });
    const paymentA = await repo.getJobPayment(jobAId);
    expect(paymentA?.fee).toBe(600);
    expect(paymentA?.paymentFee).toBe(0);
    expect((await stubPaymentIntentAmounts()).slice(intentsBefore)).toEqual([
      12_600,
    ]);

    // 到账（webhook 不会来，测试进程直调）：详情页金额断言要用 open 单。
    await marketplace().confirmJobPayment(jobAId);
  });

  test("财务：恢复全局立即生效；exterior-washing 自定义 3% + NZ$0.50，列表与编辑页都显示生效值", async () => {
    // ---- 费率页：当前 0/0 时「不收」默认勾上（#3079），输入框禁用但
    // 预填默认费率。----
    await openFeeRates(finance);
    const card = cardOf(finance, "Schedule a change");
    await expect(
      card.getByRole("checkbox", {
        name: PAYMENT_FEE_OFF_CHECKBOX,
        exact: true,
      }),
    ).toBeChecked();
    await expect(
      card.getByLabel("Payment Fee percent (%)", { exact: true }),
    ).toHaveValue("2.7");
    await expect(
      card.getByLabel("Payment Fee fixed amount (NZ$)", { exact: true }),
    ).toHaveValue("0.30");

    // 取消勾选、立即生效保存：当前生效回到 2.7% + NZ$0.30。
    await submitFeeRates(finance, {
      immediate: true,
      serviceFeePercent: "5",
      serviceFeeFixed: "0",
      paymentFeePercent: "2.7",
      paymentFeeFixed: "0.30",
    });
    await expectCurrentRates(
      finance,
      INITIAL_SERVICE_FEE_TEXT,
      INITIAL_PAYMENT_FEE_TEXT,
    );

    // ---- Category 编辑页：支付手续费选「Custom」填 3 / 0.50 保存。
    // Service Fee 那组也有单选，按 name + value 定位支付手续费这组。----
    await openCategoryEdit(finance, CATEGORY_NAME_EN, CATEGORY_ID);
    await expect(
      finance.locator('input[name="paymentFeeMode"][value="global"]'),
    ).toBeChecked();
    await expect(finance.getByLabel("Payment Fee (%)", { exact: true })).toHaveCount(0);
    await finance.locator('input[name="paymentFeeMode"][value="custom"]').check();
    await finance.getByLabel("Payment Fee (%)", { exact: true }).fill("3");
    await finance.getByLabel("Payment Fee (fixed)", { exact: true }).fill("0.50");
    await finance.getByRole("button", { name: "Save changes" }).click();
    await expect(finance).toHaveURL(new RegExp(`${CATEGORIES}$`));

    // 列表行：Payment Fee 显示自己的 3% + NZ$0.50，Service Fee 仍跟随全局
    //（#3383 起单元格里是短文案「Global · …」，整句在 title）。
    const exteriorRow = categoryRow(finance, CATEGORY_NAME_EN);
    await expect(exteriorRow).toHaveCount(1);
    await expect(exteriorRow).toContainText("3% + NZ$0.50");
    await expect(exteriorRow).toContainText(
      `Global · ${INITIAL_SERVICE_FEE_TEXT}`,
    );
    const serviceFeeCell = exteriorRow
      .locator("td")
      .filter({ hasText: `Global · ${INITIAL_SERVICE_FEE_TEXT}` });
    await expect(serviceFeeCell).toHaveCount(1);
    await expect(serviceFeeCell.locator("span[title]")).toHaveAttribute(
      "title",
      `Follows global (currently ${INITIAL_SERVICE_FEE_TEXT})`,
    );

    // 重进编辑页：Custom 仍选中，值 3 / 0.50（固定额回显两位小数）。
    await openCategoryEdit(finance, CATEGORY_NAME_EN, CATEGORY_ID);
    await expect(
      finance.locator('input[name="paymentFeeMode"][value="custom"]'),
    ).toBeChecked();
    await expect(finance.getByLabel("Payment Fee (%)", { exact: true })).toHaveValue("3");
    await expect(finance.getByLabel("Payment Fee (fixed)", { exact: true })).toHaveValue("0.50");
  });

  test("Requester 在自定义 Category 发 Job B：Payment Fee NZ$4.28；UI 加价 NZ$140 的 Top-up 沿用快照 NZ$1.13；Job A 金额不变", async () => {
    const intentsBefore = (await stubPaymentIntentAmounts()).length;
    jobBId = await publishViaUi(requesterPage, CATEGORY_ID, JOB_B);

    // 库断言：快照 300/50，付款记录 paymentFee 428 = (12000 + 600) × 3%
    // + 50，意图金额三项合计 13028。
    const jobB = await repo.getJob(jobBId);
    expect(jobB?.status).toBe("pendingPayment");
    expect(jobB?.price).toBe(PRICE_CENTS);
    expect(jobB?.category?.serviceFeeRate).toEqual({ bps: 500, fixed: 0 });
    expect(jobB?.category?.paymentFeeRate).toEqual({ bps: 300, fixed: 50 });
    const paymentB = await repo.getJobPayment(jobBId);
    expect(paymentB?.fee).toBe(600);
    expect(paymentB?.paymentFee).toBe(428);
    expect((await stubPaymentIntentAmounts()).slice(intentsBefore)).toEqual([
      13_028,
    ]);

    // 到账后从详情页 UI 加价到 NZ$140（changeE2eJobPrice 直接到账、不出现
    // 付款页，不走它）。
    await marketplace().confirmJobPayment(jobBId);
    await openRequesterJobDetail(requesterPage, jobBId);
    await expect(
      requesterPage.getByRole("heading", { name: "Change price or cancel" }),
    ).toBeVisible();
    const topUpIntentsBefore = (await stubPaymentIntentAmounts()).length;
    await requesterPage.getByLabel("New job price").fill("140.00");
    await requesterPage.getByRole("button", { name: "Update price" }).click();
    await expect(requesterPage).toHaveURL(
      new RegExp(`/requester/jobs/${jobBId}/pay\\?topUp=[^&]+$`),
    );
    const topUpId = new URL(requesterPage.url()).searchParams.get("topUp");
    if (topUpId === null || topUpId === "") {
      throw new Error(`付款页 URL 没带 topUp：${requesterPage.url()}`);
    }
    pendingTopUpId = topUpId;
    await expect(
      requesterPage.getByRole("heading", { name: "Pay the top-up" }),
    ).toBeVisible();
    // Top-up 三行 + 合计（#2993）：Payment Fee = (2000 + 100) × 3% + 50 =
    // 113，沿用 Job B 发单时的快照（全局此刻已恢复 2.7/0.30，不影响）。
    await expect(
      requesterPage.getByText("Top-up amount", { exact: true }).locator(".."),
    ).toContainText("NZ$20.00");
    await expect(
      requesterPage
        .getByText("Service Fee for the top-up", { exact: true })
        .locator(".."),
    ).toContainText("NZ$1.00");
    await expect(
      requesterPage.getByText("Payment Fee", { exact: true }).locator(".."),
    ).toContainText("NZ$1.13");
    await expect(
      requesterPage.getByText("Total due", { exact: true }).locator(".."),
    ).toContainText("NZ$22.13");
    await expect(
      requesterPage.getByRole("button", { name: "Pay now" }),
    ).toBeVisible();

    // Top-up 记下三项；本笔意图金额是三项合计 2213。
    const topUp = await repo.getTopUp(topUpId);
    expect(topUp?.amount).toBe(2_000);
    expect(topUp?.fee).toBe(100);
    expect(topUp?.paymentFee).toBe(113);
    expect((await stubPaymentIntentAmounts()).slice(topUpIntentsBefore)).toEqual(
      [2_213],
    );

    // 之前发的单金额不变：Job A 详情仍是 Total due NZ$126.00、没有
    // Payment Fee 行。
    await openRequesterJobDetail(requesterPage, jobAId);
    await expectTotalCard(requesterPage, JOB_A.fee, JOB_A.paymentFee, JOB_A.total);
  });

  test("财务：Category 关闭支付手续费；Requester 发 Job C 不收；Job B 详情金额不变", async () => {
    await openCategoryEdit(finance, CATEGORY_NAME_EN, CATEGORY_ID);
    await finance.locator('input[name="paymentFeeMode"][value="off"]').check();
    // 选「关闭」后两个输入框消失。
    await expect(finance.getByLabel("Payment Fee (%)", { exact: true })).toHaveCount(0);
    await finance.getByRole("button", { name: "Save changes" }).click();
    await expect(finance).toHaveURL(new RegExp(`${CATEGORIES}$`));
    // 列表行显示「Not charged (covered by the platform)」。
    const exteriorRow = categoryRow(finance, CATEGORY_NAME_EN);
    await expect(exteriorRow).toHaveCount(1);
    await expect(exteriorRow).toContainText(NOT_CHARGED);

    // Job C：发单页 / 确认步 / 付款页都没有 Payment Fee 行，合计
    // NZ$126.00；快照显式 0/0、付款记录 paymentFee 0。
    const intentsBefore = (await stubPaymentIntentAmounts()).length;
    jobCId = await publishViaUi(requesterPage, CATEGORY_ID, JOB_C);
    const jobC = await repo.getJob(jobCId);
    expect(jobC?.category?.serviceFeeRate).toEqual({ bps: 500, fixed: 0 });
    expect(jobC?.category?.paymentFeeRate).toEqual({ bps: 0, fixed: 0 });
    const paymentC = await repo.getJobPayment(jobCId);
    expect(paymentC?.fee).toBe(600);
    expect(paymentC?.paymentFee).toBe(0);
    expect((await stubPaymentIntentAmounts()).slice(intentsBefore)).toEqual([
      12_600,
    ]);

    // 之前发的单金额不变：Job B 详情仍是 Total due NZ$130.28（有
    // Payment Fee 行 NZ$4.28）。
    await openRequesterJobDetail(requesterPage, jobBId);
    await expectTotalCard(requesterPage, JOB_B.fee, JOB_B.paymentFee, JOB_B.total);
  });

  test("普通运营：导航没有 Fee rates、直连 403；Category 编辑页带费率字段 POST 403 不写库，不带费率字段 302", async () => {
    // 导航存在且唯一（桌面一套，隐藏的另一套不进可访问性树），其中没有
    // 「Fee rates」。
    const nav = general.getByRole("navigation", {
      name: "Operator main navigation",
    });
    await expect(nav).toHaveCount(1);
    await expect(nav.getByRole("link", { name: "Fee rates" })).toHaveCount(0);

    // 直接访问费率页：403 + 无权限标题（loader 的 requireOperator(finance)）。
    const response = await general.goto(FEE_RATES);
    expect(response?.status()).toBe(403);
    await expect(
      general.getByRole("heading", {
        name: "You don't have access to this page",
      }),
    ).toBeVisible();

    // Category 编辑页普通运营打得开，支付手续费是只读「Not charged」，
    // 表单里没有任何费率字段——正向对照的前提：不带费率字段的提交是
    // 普通保存，不是被拦的请求。
    await general.goto("/operator/jobs");
    await openCategoryEdit(general, CATEGORY_NAME_EN, CATEGORY_ID);
    await expect(general.getByText("Payment Fee", { exact: true })).toHaveCount(
      1,
    );
    await expect(general.getByText(NOT_CHARGED, { exact: true })).toBeVisible();
    await expect(general.locator('input[name^="paymentFee"]')).toHaveCount(0);
    await expect(general.locator('input[name="feeMode"]')).toHaveCount(0);

    // 同源 fetch POST（浏览器自动带同源 Origin，排除同源校验的 403）：
    // 带任何费率字段一律 403、不写库；再把 warrantyDays 改成 10 作正向
    // 对照，302 真的落库，说明 403 来自权限而非同源校验。
    const generalPost = (extra: Record<string, string>) =>
      general.evaluate(async (extra) => {
        const form = document
          .querySelector('input[name="warrantyDays"]')
          ?.closest("form");
        if (!form) throw new Error("找不到编辑表单");
        const body = new FormData(form);
        body.set("warrantyDays", "10");
        for (const [name, value] of Object.entries(extra)) {
          body.set(name, value);
        }
        const response = await fetch(location.pathname, {
          method: "POST",
          body,
          redirect: "manual",
        });
        return response.type === "opaqueredirect" ? 302 : response.status;
      }, extra);
    const beforeForbidden = await repo.getCategory(CATEGORY_ID);
    const forbiddenPosts: Record<string, string>[] = [
      { paymentFeeMode: "custom", paymentFeePercent: "9" },
      { paymentFeeMode: "off" },
      { paymentFeeFixed: "1.00" },
      { feeMode: "custom" },
    ];
    for (const extra of forbiddenPosts) {
      expect(await generalPost(extra)).toBe(403);
    }
    expect(await repo.getCategory(CATEGORY_ID)).toEqual(beforeForbidden);
    expect(await generalPost({})).toBe(302);
    const afterGeneral = await repo.getCategory(CATEGORY_ID);
    expect(afterGeneral?.warrantyDays).toBe(10);
    expect(afterGeneral?.feeFollowsGlobal).toBe(true);
    expect(afterGeneral?.serviceFeeRate).toEqual({ bps: 500, fixed: 30 });
    expect(afterGeneral?.paymentFeeMode).toBe("off");
    expect(afterGeneral?.paymentFeeRate).toBeUndefined();
  });

  test("两机型截图五个页面：费率页 / Category 编辑页 / Category 列表 / 发单页合计卡 / 付款页（10 张）", async ({ browser }) => {
    // DPR 只能在建 context 时设：沿用已登录的 storageState，每台机型新开
    // context（不重新登录，避开限频）。财务页走主服务默认 baseURL，
    // Requester 页走收款实例。
    const financeStorage = await finance.context().storageState();
    const requesterStorage = await requesterPage.context().storageState();
    for (const device of DEVICES) {
      const financeContext = await browser.newContext({
        viewport: device.viewport,
        deviceScaleFactor: device.dpr,
        storageState: financeStorage,
      });
      try {
        const page = await financeContext.newPage();

        // 费率页：当前生效 Service Fee 5% + $0、支付手续费 2.7% + $0.30。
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
          INITIAL_SERVICE_FEE_TEXT,
          INITIAL_PAYMENT_FEE_TEXT,
        );
        await expectNoHorizontalOverflow(page, device);
        const ratesFile = `test-results/payment-fee-3047-fee-rates-${device.key}.png`;
        await fullPageScreenshot(page, ratesFile);
        await expectPngSize(ratesFile, device);

        // Category 编辑页：关闭态选中（关闭模式没有全局费率提示——那句
        // 只在「Follow global rate」单选下渲染）。#3724 起单选项叫法与
        // 只读项一致，按可访问名称取这个单选（不再叫「Don't charge …」）。
        await page.goto(`${CATEGORIES}/${CATEGORY_ID}`);
        await expect(
          page.locator('input[name="paymentFeeMode"][value="off"]'),
        ).toBeChecked();
        await expect(
          page.getByRole("radio", { name: NOT_CHARGED }),
        ).toBeVisible();
        await expectNoHorizontalOverflow(page, device);
        const editFile = `test-results/payment-fee-3047-category-edit-${device.key}.png`;
        await fullPageScreenshot(page, editFile);
        await expectPngSize(editFile, device);

        // Category 列表页：exterior 行显示「Not charged (covered by the
        // platform)」。窄屏下表格容器有意横滚（.overflow-auto），先把
        // 这个格滚进可视区再截图，让金额真的在图里；再断言它不出视口。
        await page.goto(CATEGORIES);
        const feeCell = categoryRow(page, CATEGORY_NAME_EN).getByText(
          NOT_CHARGED,
        );
        await expect(feeCell).toBeVisible();
        await feeCell.scrollIntoViewIfNeeded();
        const cellRight = await feeCell.evaluate(
          (el) => el.getBoundingClientRect().right,
        );
        expect(
          cellRight,
          `${device.key}：列表里的支付手续费金额超出视口`,
        ).toBeLessThanOrEqual(device.viewport.width);
        await expectNoHorizontalOverflow(page, device);
        const listFile = `test-results/payment-fee-3047-category-list-${device.key}.png`;
        await fullPageScreenshot(page, listFile);
        await expectPngSize(listFile, device);
      } finally {
        await financeContext.close();
      }

      const requesterContext = await browser.newContext({
        baseURL: PAYMENT_BASE_URL,
        viewport: device.viewport,
        deviceScaleFactor: device.dpr,
        storageState: requesterStorage,
      });
      try {
        const page = await requesterContext.newPage();
        await page.route("https://js.stripe.com/**", (route) => route.abort());

        // 发单页合计卡：选关闭态的 Category，三行合计 NZ$126.00。
        // networkidle 等水合（#3391）：goto 只等 load，水合前选的值会被
        // 受控 select 重置成空，合计卡按 0 算。
        await page.goto("/requester/jobs/new");
        await page.waitForLoadState("networkidle");
        const categorySelect = page.locator('select[name="categoryId"]');
        await categorySelect.selectOption(CATEGORY_ID);
        await expect(categorySelect).toHaveValue(CATEGORY_ID);
        await page.locator('input[name="price"]').fill("120");
        await expect(categorySelect).toHaveValue(CATEGORY_ID);
        await expectTotalCard(page, JOB_C.fee, JOB_C.paymentFee, JOB_C.total);
        await expectTotalCardAligned(
          page,
          3,
          device,
          "发单页合计卡金额",
        );
        await expectNoHorizontalOverflow(page, device);
        const postFile = `test-results/payment-fee-3047-post-job-${device.key}.png`;
        await fullPageScreenshot(page, postFile);
        await expectPngSize(postFile, device);

        // 付款页（Job C）：同样三行。
        await page.goto(`/requester/jobs/${jobCId}/pay`);
        await expectTotalCard(page, JOB_C.fee, JOB_C.paymentFee, JOB_C.total);
        await expectTotalCardAligned(page, 3, device, "付款页金额");
        await expectNoHorizontalOverflow(page, device);
        const payFile = `test-results/payment-fee-3047-pay-${device.key}.png`;
        await fullPageScreenshot(page, payFile);
        await expectPngSize(payFile, device);
      } finally {
        await requesterContext.close();
      }
    }
  });
});
