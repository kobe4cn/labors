// 费率（6e/6）整场景走通（#2997，父票 #2881 的 Scenario，ADR 0033 排期
// 生效、发布时快照）：财务从导航「Fee rates」排一条 1 小时后生效的变更
//（Service Fee 0% + $0、支付手续费 3% + $0.30）；生效前 Requester 从导航
// 「Post a job」发的 Job A（120 元）按旧费率（5% + $0 / 2.7% + $0.30），
// 付款页 NZ$6.00 / NZ$3.70 / 合计 NZ$129.70；然后测试进程直接把这条排期的
// effective_from 改到过去（模拟「到点」，不依赖真实时间流逝，也不加定时
// 任务——生效靠服务器每次请求按 effective_from ≤ now 实时算），再从导航
// 打开费率页确认「Currently effective」已是新值；生效后发的 Job B（120 元）在发单页、付款页按新费率
//（Service Fee NZ$0.00、支付手续费 NZ$3.90、合计 NZ$123.90），详情页
// 价格区与 Operator 资金流水（财务从 Job 详情「Funds ledger」进）一致，
// Job A 的金额不变。最后两机型（iPhone 15 / Pixel 8）截图四个金额页：
// 发单页、付款页、Requester 详情页、Operator 资金流水，合计卡四行金额
// 右对齐、不换行不截断（走通截图的文字描述按验收标准贴在父票 #2881 的
// 评论里）。
//
// 收款实例：主服务收款开关关着，UI 发布 intent=publish 会 503，Requester
// 全程打收款实例（E2E_PAYMENT_BASE_URL，写法同
// requester-post-job-fee-rates），财务留在主实例，两个实例共用一个库。
// 付款页的 Stripe.js 要从 js.stripe.com 加载，CI 不连外网：page.route
// 挡掉，付款页的金额行是服务端渲染的，不依赖它。付款页截图用的 Job C
// 由测试进程直接落 pendingPayment 付款记录（saveJobAwaitingPayment，金额
// 与 Job B 同款三项）+ 占位 intent id（#1012 起 loader 要求有 intent 才
// 渲染付款页），不在两台机型上重走 UI 发布。
//
// 账号：+64210029970（财务 Operator）、+64210029971（Requester），号段
// 本票专用（发码 60 秒限频，每个号整场只登录一次；建号前查重再插——用例
// 超时 Playwright 会重启 worker、对同一个共享库重跑，直接插会撞 users
// 手机号唯一约束）。
//
// 排期只追加且不进 run.ts 开跑前的整表清空（只留 initial）：afterAll 的
// finally 里把本票追加的排期行删掉（只留迁移的 initial）、发布的三张 Job
// 补到账确认转 open 再取消，所以无论和别的 spec 谁先谁后，后跑的 spec
// 看到的都是初始费率（main-flow 断言过 "No scheduled changes."）；片内
// workers: 1 串行（playwright.config.ts）。helper 不从别的 spec import：导入
// .spec.ts 会把那边的用例一起注册（见 fee-rates-scenario 文件头），下面
// 的 helper 都是从那里抄来的。
import { expect, test, type BrowserContext, type Locator, type Page } from "@playwright/test";

import { PRESET_CATEGORIES, snapshotOf } from "../app/core/category";
import type { FeeRates } from "../app/core/ports";
import { formatDateTime, TIME_ZONE } from "../app/i18n/datetime";
import { nzLocalToUtc } from "../app/i18n/nz-time";
import { resetFeeRateSchedules } from "../scripts/reuse-db";
import { marketplace, pool, repo } from "./support/db";
import { cancelE2eJob } from "./support/flow";
import { pngSize } from "./support/job-map";
import { switchLang } from "./support/lang";
import { loginSoon } from "./support/login";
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

/** 迁移 drizzle/0101 的 initial 行（= DEFAULT_FEE_RATES）在页面上的展示。 */
const INITIAL_SERVICE_FEE = "5% + NZ$0.00";
const INITIAL_PAYMENT_FEE = "2.7% + NZ$0.30";
const SAVED_BANNER =
  "Saved. The schedule takes effect automatically at its effective time.";
// 支付手续费 0/0 的长叫法（GLOSSARY「Payment Fee」：设为 0 时由平台承担）。
const NOT_CHARGED = "Not charged (covered by the platform)";
// 服务费 0/0 用短叫法，复用 operator.categoryEdit.feeMode.off（#3723）。
const SERVICE_FEE_NOT_CHARGED = "Not charged";
const NEW_PAYMENT_FEE = "3% + NZ$0.30";
/** 排期的新费率（ADR 0033 §6）：支付手续费基数 = 价格 + Service Fee。 */
const NEW_RATES: FeeRates = {
  serviceFee: { bps: 0, fixed: 0 },
  paymentFee: { bps: 300, fixed: 30 },
};

/** 发布页价格框填的字符串。 */
const PRICE_INPUT = "120";
const PRICE_CENTS = 12_000;
const JOB_CATEGORY = "house-cleaning";

/** 金额在界面上的文案（Money 组件：NZ$ 加两位小数，zh-CN 同格式）。 */
function nzd(cents: number): string {
  return `NZ$${(cents / 100).toFixed(2)}`;
}

/**
 * 两张 Job 的三项金额（分）：Job A 旧费率 5% + $0 / 2.7% + 30c——
 * fee 600、paymentFee round(12600 × 270‰) + 30 = 370、合计 12970；Job B
 * 新费率 0% + $0 / 3% + 30c——fee 0、paymentFee round(12000 × 300‰) + 30
 * = 390、合计 12390。
 */
const JOB_A_CENTS = { fee: 600, paymentFee: 370, total: 12_970 };
const JOB_B_CENTS = { fee: 0, paymentFee: 390, total: 12_390 };

const JOB_A = {
  title: "E2E fee rates walkthrough job A",
  fee: nzd(JOB_A_CENTS.fee),
  paymentFee: nzd(JOB_A_CENTS.paymentFee),
  total: nzd(JOB_A_CENTS.total),
} as const;
const JOB_B = {
  title: "E2E fee rates walkthrough job B",
  fee: nzd(JOB_B_CENTS.fee),
  paymentFee: nzd(JOB_B_CENTS.paymentFee),
  total: nzd(JOB_B_CENTS.total),
} as const;
/** 付款页截图的 Job C：付款记录金额与 Job B 同款（新费率）。 */
const JOB_C_TITLE = "E2E fee rates walkthrough job C";

const REQUESTER_NAV = /^Requester main navigation$/;
const OPERATOR_NAV = /^Operator main navigation$/;
const POST_JOB_ITEM = /^Post a job$/;

/** 迁移 drizzle/0101 的初始费率（resetFeeRateState 后的当前生效值）。 */
const INITIAL_RATES: FeeRates = {
  serviceFee: { bps: 500, fixed: 0 },
  paymentFee: { bps: 270, fixed: 30 },
};

const FINANCE = {
  id: "operator-2997-finance",
  phone: "+64210029970",
  role: "operator",
  operatorPermission: "finance",
} as const;
const REQUESTER = {
  phone: "+64210029971",
  role: "requester",
  displayName: "E2E Fee Rates Walkthrough Requester 2997",
} as const;

let finance: Page;
let requester: Page;
let requesterId: string | undefined;
const contexts: BrowserContext[] = [];
/** 本票发布 / 落库的 Job：afterAll 里补到账确认转 open 再取消。 */
const jobIds: string[] = [];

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

/** 费率页按 h2 标题定位的卡片（main div.rounded-card，同 fee-rates-scenario）。 */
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

/**
 * 提交费率排期表单（文案与结构同 fee-rates-scenario 的 submitFeeRates）：
 * 不传 date / time 且 immediate 时是「立即生效」。成功后落在 ?saved=1 且
 * 出现成功提示。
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
 * 排一条 1 小时后生效的排期：生效时刻取整分再加 60 分钟，按新西兰本地
 * 墙钟填日期与时间，断言文本用同一时刻的 formatDateTime（en）。离现在
 * 足够远，Job A 发布再慢也落在生效前；「到点」由测试直接改库模拟。
 */
function scheduleInAnHour(): { date: string; time: string; text: string } {
  const at = new Date(Math.floor(Date.now() / 60_000) * 60_000 + 60 * 60_000);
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
 * 合计卡 = main 里含「Total due」行的那张 bg-card。不能按「Service Fee」
 * 定位：详情页藏着关闭态的取消确认 <dialog>（app/ui/dialog.tsx 关闭态
 * 照样渲染 children；#3445 起挂在「Change price or cancel」卡外），Grab
 * 前取消的确认正文有「Job price / Service Fee」两行，会把那一带的容器
 * 也匹配进来。
 * 「Total due」只有 PriceBreakdown 渲染（common.price.total）。价格输入卡
 * 的 Field label 也叫「Job price」，不能用 Job price 定位卡。行 = 标签的
 * 父级 flex 行（app/ui/price-breakdown.tsx 的 Row），金额断言在行上。
 * #2993 起合计卡是四行：Job price / Service Fee / Payment Fee / Total due。
 */
async function expectTotalCard(
  page: Page,
  feeText: string,
  paymentFeeText: string,
  totalText: string,
): Promise<void> {
  const card = page
    .locator("main .bg-card")
    .filter({ has: page.getByText("Total due", { exact: true }) });
  await expect(card).toHaveCount(1);
  await expect(card).toBeVisible();
  for (const [label, amount] of [
    ["Job price", nzd(PRICE_CENTS)],
    ["Service Fee", feeText],
    ["Payment Fee", paymentFeeText],
    ["Total due", totalText],
  ] as const) {
    const label$ = card.getByText(label, { exact: true });
    await expect(label$).toHaveCount(1);
    await expect(label$.locator("..")).toContainText(amount);
  }
}

/**
 * 验收标准 2 的「四行金额对齐、不换行截断」：金额列（tabular-nums span，
 * Money 组件）右边缘对齐（同一张卡 / 同一列里 padding 相同，差 ≤ 1px）、
 * 都不出视口、每个都是单行（换行的金额高度约是单行的两倍）。
 */
async function expectAmountColumnAligned(
  amounts: Locator,
  expectedCount: number,
  device: (typeof DEVICES)[number],
  what: string,
): Promise<void> {
  const rects = await amounts.evaluateAll((els) =>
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

/** 合计卡的 4 行金额（Job price / Service Fee / Payment Fee / Total due）。
 * 按「Total due」定位卡，理由同 expectTotalCard。 */
async function expectTotalCardAligned(
  page: Page,
  device: (typeof DEVICES)[number],
): Promise<void> {
  const card = page
    .locator("main .bg-card")
    .filter({ has: page.getByText("Total due", { exact: true }) });
  await expect(card).toHaveCount(1);
  await expectAmountColumnAligned(
    card.locator("span.tabular-nums"),
    4,
    device,
    "合计卡金额",
  );
}

/**
 * 验收标准 2：表格、单选和输入框不横向溢出（scrollWidth <= clientWidth）。
 * （抄自 fee-rates-scenario 的 expectNoHorizontalOverflow。）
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

/** 只留迁移的 initial 排期（本票没动 Category，一并按预置值恢复）。 */
async function resetFeeRateState(): Promise<void> {
  await resetFeeRateSchedules(pool);
}

/** 发布页填表（Category + 内容 + 地址 + 价格，抄自
 * requester-post-job-fee-rates 的 fillPostJobForm）。 */
async function fillPostJobForm(page: Page, title: string): Promise<void> {
  // networkidle 等 JS 加载完、水合结束（写法同 #3460）：水合前选的
  // Category 会被受控 select 重置成空（#3391 的 CI 偶发根因），合计卡
  // Service Fee 就按 0 算。
  await page.waitForLoadState("networkidle");
  const categorySelect = page.locator('select[name="categoryId"]');
  await categorySelect.selectOption(JOB_CATEGORY);
  // 水合完成的兜底证据：若水合仍把值重置，这里当场红，而不是等合计卡
  // 金额断言才暴露成 NZ$0.00。
  await expect(categorySelect).toHaveValue(JOB_CATEGORY);
  await page.locator('input[name="title"]').fill(title);
  await page
    .locator('textarea[name="description"]')
    .fill("Published to check the effective fee rates.");
  await page.locator('input[name="addressStreet"]').fill("1 Main St");
  await page.locator('input[name="addressSuburb"]').fill("Ōtāhuhu");
  await page.locator('input[name="addressCity"]').fill("Auckland");
  await page.locator('input[name="addressPostcode"]').fill("1062");
  await page.locator('input[name="price"]').fill(PRICE_INPUT);
  // 填完价格再断言一次：水合发生在 select 之后、填表中途把值重置的情
  // 况，这里也能抓到。
  await expect(categorySelect).toHaveValue(JOB_CATEGORY);
}

/**
 * Requester 从导航「Post a job」走完两步发布：合计卡断言在发单页与付款页
 * 各一次（费率在发布时按当时生效值快照，发布后不变）。返回 Job id。
 */
async function publishViaUi(
  page: Page,
  title: string,
  amounts: { fee: string; paymentFee: string; total: string },
): Promise<string> {
  await clickNav(page, REQUESTER_NAV, POST_JOB_ITEM);
  await expect(page).toHaveURL(/\/requester\/jobs\/new$/);
  await fillPostJobForm(page, title);
  await expectTotalCard(page, amounts.fee, amounts.paymentFee, amounts.total);
  await page.getByRole("button", { name: "Confirm and pay" }).click();
  await expect(
    page.getByText("Review your job", { exact: true }),
  ).toHaveCount(1);
  await Promise.all([
    page.waitForURL(/\/requester\/jobs\/[^/]+\/pay$/),
    page.getByRole("button", { name: "Post at this price" }).click(),
  ]);
  const jobId = new URL(page.url()).pathname.split("/")[3]!;
  jobIds.push(jobId);
  await expectTotalCard(page, amounts.fee, amounts.paymentFee, amounts.total);
  return jobId;
}

/** Requester：导航「My jobs」→ 按本单 href 定位列表行再点开详情页（不输
 * 网址）。一行里指向详情的链接不止一个（标题等），所以按 href 过滤行、
 * 断言行唯一，再点行内第一个链接（写法同 requester-payment-refund-scenario
 * 的 myJobsRowOf）。 */
async function openRequesterJobDetail(page: Page, jobId: string): Promise<void> {
  await clickNav(page, REQUESTER_NAV, /^My jobs$/);
  await expect(page).toHaveURL(/\/requester\/jobs$/);
  const row = page
    .getByRole("row")
    .filter({ has: page.locator(`a[href="/requester/jobs/${jobId}"]`) });
  await expect(row).toHaveCount(1);
  // 列表行链接是客户端路由（react-router Link，只发 .data 请求）：没有
  // 整页 load 事件，等 URL 变到详情页即可，价格卡的断言自身会等新页渲染。
  await row.locator(`a[href="/requester/jobs/${jobId}"]`).first().click();
  await expect(page).toHaveURL(new RegExp(`/requester/jobs/${jobId}$`));
}

/** 财务：导航「Jobs」→ 列表按本单 href 定位行再点开详情页（不输网址，
 * 同上一条：行内同 href 的链接不止一个，行链接同样走客户端路由）。 */
async function openOperatorJobDetail(page: Page, jobId: string): Promise<void> {
  await clickNav(page, OPERATOR_NAV, /^Jobs$/);
  await expect(page).toHaveURL(/\/operator\/jobs$/);
  const row = page
    .getByRole("row")
    .filter({ has: page.locator(`a[href="/operator/jobs/${jobId}"]`) });
  await expect(row).toHaveCount(1);
  await row.locator(`a[href="/operator/jobs/${jobId}"]`).first().click();
  await expect(page).toHaveURL(new RegExp(`/operator/jobs/${jobId}$`));
}

/**
 * 付款页截图用的 Job C：测试进程直接落 pendingPayment 的 Job 与付款记录
 *（金额与 Job B 同款三项、新费率快照），再补占位 intent id（#1012）。
 */
async function seedPayPageJob(): Promise<string> {
  const houseCleaning = PRESET_CATEGORIES.find(
    (category) => category.id === JOB_CATEGORY,
  );
  if (houseCleaning === undefined) {
    throw new Error("预置 Category 里找不到 house-cleaning");
  }
  const start = new Date(Date.now() + 24 * 60 * 60 * 1000);
  const job = await repo.saveJobAwaitingPayment(
    {
      requesterId: requesterId!,
      title: JOB_C_TITLE,
      description: {
        text: "Seeded pending-payment job for the pay-page screenshot.",
        lang: "en",
      },
      price: PRICE_CENTS,
      timeWindow: {
        start,
        end: new Date(start.getTime() + 2 * 60 * 60 * 1000),
      },
      status: "open",
      publishedAt: new Date(),
      category: snapshotOf(houseCleaning, NEW_RATES),
    },
    {
      price: PRICE_CENTS,
      fee: JOB_B_CENTS.fee,
      paymentFee: JOB_B_CENTS.paymentFee,
    },
  );
  await repo.setJobPaymentIntent(job.id, `pi_e2e_walkthrough_${job.id}`);
  jobIds.push(job.id);
  return job.id;
}

test.describe.serial("费率走通：排期到点生效前后各页金额（#2997）", () => {
  test.setTimeout(300_000);

  test.beforeAll(async ({ browser }) => {
    // 开场先把基线造好：不依赖前面的 spec（或单独 -g 重跑时上一轮残留）
    // 有没有往 fee_rate_schedules 写过。
    await resetFeeRateState();
    // 建号查重再插（理由见文件头）。
    if ((await repo.getUserByPhone(FINANCE.phone)) === undefined) {
      await repo.createUser(FINANCE);
    }
    if ((await repo.getUserByPhone(REQUESTER.phone)) === undefined) {
      await repo.createUser(REQUESTER);
    }
    requesterId = (await repo.getUserByPhone(REQUESTER.phone))!.id;

    // 财务在主实例，Requester 全程打收款实例（文件头）。
    const financeContext = await browser.newContext({ viewport: DESKTOP });
    contexts.push(financeContext);
    finance = await financeContext.newPage();
    // 发码 60 秒限频：重跑撞 too_soon 时等出窗口重试一次。
    await loginSoon(finance, FINANCE.phone, "/");
    // 断言英文文案；走真实的 /lang action 落 users.lang（重跑兜底）。
    await switchLang(finance, "en");
    forbidDirectNavigation(finance);

    const requesterContext = await browser.newContext({
      baseURL: PAYMENT_BASE_URL,
      viewport: DESKTOP,
    });
    contexts.push(requesterContext);
    requester = await requesterContext.newPage();
    // Payment Element 要从 js.stripe.com 加载，CI 不连外网：挡掉，付款页
    // 的金额行是服务端渲染的，不依赖它。
    await requester.route("https://js.stripe.com/**", (route) => route.abort());
    await loginSoon(requester, REQUESTER.phone, "/");
    await switchLang(requester, "en");
    forbidDirectNavigation(requester);
  });

  test.afterAll(async () => {
    try {
      for (const context of contexts) {
        await context.close();
      }
    } finally {
      // 本票发布的单：UI 发布落在收款实例、没有 webhook，直接确认的转
      // open 后取消；截图用的 Job C 补到账确认再取消——都不留在所有
      // Worker 的可抢列表里。最后删掉本票追加的排期行（含已生效的那条，
      // 只留迁移的 initial），后面的文件看到的仍是初始费率（放 finally：
      // 关 context 出错也要清）。
      for (const jobId of [...new Set(jobIds)]) {
        try {
          const job = await repo.getJob(jobId);
          if (job?.status === "pendingPayment") {
            const payment = await repo.getJobPayment(jobId);
            await marketplace().confirmJobPayment(jobId, payment?.paymentIntentId);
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
      await resetFeeRateState();
    }
  });

  test("财务排期新费率（到点由改库模拟）：生效前 Job A 按旧费率，生效后 Job B 与详情页、Operator 资金流水按新费率；两机型截图四个金额页", async ({
    browser,
  }) => {
    // ---- 财务：导航「Fee rates」→ 当前生效是初始费率 → 排一条 1 小时
    // 后生效的变更（Service Fee 0% + $0、支付手续费 3% + $0.30）----
    await openFeeRates(finance);
    await expect(
      finance.getByRole("heading", { level: 1, name: "Fee rates", exact: true }),
    ).toBeVisible();
    await expectCurrentRates(finance, INITIAL_SERVICE_FEE, INITIAL_PAYMENT_FEE);
    await expect(finance.getByText("No scheduled changes.")).toBeVisible();

    const schedule = scheduleInAnHour();
    await submitFeeRates(finance, {
      date: schedule.date,
      time: schedule.time,
      serviceFeePercent: "0",
      serviceFeeFixed: "0",
      paymentFeePercent: "3",
      paymentFeeFixed: "0.30",
    });
    const pendingRows = cardOf(finance, "Scheduled, not yet effective")
      .locator("tbody tr");
    await expect(pendingRows).toHaveCount(1);
    await expect(pendingRows.nth(0).locator("td").nth(0)).toHaveText(
      schedule.text,
    );
    // Service Fee 两项都是 0：待生效行显示短叫法「不收」（#3723）。
    await expect(pendingRows.nth(0).locator("td").nth(1)).toHaveText(
      SERVICE_FEE_NOT_CHARGED,
    );
    await expect(pendingRows.nth(0).locator("td").nth(2)).toHaveText(
      NEW_PAYMENT_FEE,
    );

    // ---- 生效前：Requester 从导航发布 Job A（120 元）→ 旧费率。发布时
    // 快照三项费率，生效后金额不变（ADR 0033 §5）。----
    const jobAId = await publishViaUi(requester, JOB_A.title, JOB_A);
    const jobA = await repo.getJob(jobAId);
    expect(jobA?.status).toBe("pendingPayment");
    expect(jobA?.price).toBe(PRICE_CENTS);
    expect(jobA?.category?.serviceFeeRate).toEqual(INITIAL_RATES.serviceFee);
    expect(jobA?.category?.paymentFeeRate).toEqual(INITIAL_RATES.paymentFee);
    const paymentA = await repo.getJobPayment(jobAId);
    expect(paymentA?.fee).toBe(JOB_A_CENTS.fee);
    expect(paymentA?.paymentFee).toBe(JOB_A_CENTS.paymentFee);
    // 付款（webhook 不会来，测试进程直调，写法同 requester-post-job-fee-rates）。
    await marketplace().confirmJobPayment(jobAId);

    // ---- 模拟到点：把本票追加的排期的生效时刻直接改到 1 秒前（不真等，
    // 不加定时任务）。生效靠服务器每次请求按 effective_from ≤ now 实时算，
    // 重新打开费率页即见新值。排期只追加（#3138），直改需在事务里临时关
    // 触发器：失败时 ROLLBACK 连同 DISABLE 一起回滚，触发器不会留在关闭
    // 状态。----
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        "ALTER TABLE fee_rate_schedules DISABLE TRIGGER fee_rate_schedules_append_only_trigger",
      );
      const moved = await client.query(
        "UPDATE fee_rate_schedules SET effective_from = now() - interval '1 second' WHERE id <> 'initial'",
      );
      expect(moved.rowCount).toBe(1);
      await client.query(
        "ALTER TABLE fee_rate_schedules ENABLE TRIGGER fee_rate_schedules_append_only_trigger",
      );
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
    await openFeeRates(finance);
    await expectCurrentRates(finance, SERVICE_FEE_NOT_CHARGED, NEW_PAYMENT_FEE);

    // ---- 生效后：Requester 从导航发布 Job B（120 元）→ 发单页与付款页
    // 都按新费率：Service Fee NZ$0.00、支付手续费 NZ$3.90、合计 NZ$123.90。----
    const jobBId = await publishViaUi(requester, JOB_B.title, JOB_B);
    const jobB = await repo.getJob(jobBId);
    expect(jobB?.status).toBe("pendingPayment");
    expect(jobB?.price).toBe(PRICE_CENTS);
    expect(jobB?.category?.serviceFeeRate).toEqual(NEW_RATES.serviceFee);
    expect(jobB?.category?.paymentFeeRate).toEqual(NEW_RATES.paymentFee);
    const paymentB = await repo.getJobPayment(jobBId);
    expect(paymentB?.fee).toBe(JOB_B_CENTS.fee);
    expect(paymentB?.paymentFee).toBe(JOB_B_CENTS.paymentFee);
    await marketplace().confirmJobPayment(jobBId);

    // ---- Job B 详情页价格区按新费率；Job A 详情页金额不变。----
    await openRequesterJobDetail(requester, jobBId);
    await expectTotalCard(requester, JOB_B.fee, JOB_B.paymentFee, JOB_B.total);
    await openRequesterJobDetail(requester, jobAId);
    await expectTotalCard(requester, JOB_A.fee, JOB_A.paymentFee, JOB_A.total);

    // ---- 财务：从 Operator Job 详情「Funds ledger」进 Job B 资金流水：
    // 分录类型「Payment Fee」一行 NZ$3.90，Totals——Collected 是实收三项
    // 合计 NZ$123.90、Payment Fee NZ$3.90；#3427 起净额 0 的行不显示，
    // 零费率的 Platform Service Fee（NZ$0.00）不再列出。----
    await openOperatorJobDetail(finance, jobBId);
    await expect(
      finance.getByRole("heading", { level: 1, name: JOB_B.title, exact: true }),
    ).toBeVisible();
    const ledgerLink = finance.getByRole("link", { name: "Funds ledger" });
    await expect(ledgerLink).toHaveCount(1);
    await Promise.all([
      finance.waitForURL(new RegExp(`/operator/jobs/${jobBId}/ledger$`)),
      ledgerLink.click(),
    ]);
    await expect(
      finance.getByRole("heading", { name: "Funds ledger", exact: true }),
    ).toBeVisible();
    const ledgerRows = finance.getByRole("table").locator("tbody tr");
    // 确认付款记两笔：Secured Amount、Payment Fee（Service Fee 为 0
    // 不写分录，FEE-009，与 Top-up / 退款口径一致）。
    await expect(ledgerRows).toHaveCount(2);
    await expect(ledgerRows.nth(0).locator("td").nth(1)).toHaveText(
      "Secured Amount",
    );
    await expect(ledgerRows.nth(0).locator("td").nth(2)).toHaveText(
      nzd(PRICE_CENTS),
    );
    await expect(ledgerRows.nth(1).locator("td").nth(1)).toHaveText(
      "Payment Fee",
    );
    await expect(ledgerRows.nth(1).locator("td").nth(2)).toHaveText(
      nzd(JOB_B_CENTS.paymentFee),
    );
    const totalsCard = finance
      .locator("main div.rounded-card")
      .filter({
        has: finance.getByRole("heading", { name: "Totals", exact: true }),
      });
    await expect(totalsCard.locator("dt")).toHaveText([
      "Collected",
      "Refunded to requester",
      "Paid to workers",
      "Payment Fee",
    ]);
    await expect(totalsCard.locator("dd")).toHaveText([
      nzd(JOB_B_CENTS.total),
      nzd(0),
      nzd(0),
      nzd(JOB_B_CENTS.paymentFee),
    ]);

    // ---- 两机型截图四个金额页（发单页 / 付款页 / Requester 详情页 /
    // Operator 资金流水）：金额行右对齐、不换行不截断、无横向溢出。
    // DPR 只能在建 context 时设：沿用已登录的 storageState，不重新登录。
    const jobCId = await seedPayPageJob();
    const requesterStorage = await requester.context().storageState();
    const financeStorage = await finance.context().storageState();
    for (const device of DEVICES) {
      const requesterDevice = await browser.newContext({
        baseURL: PAYMENT_BASE_URL,
        viewport: device.viewport,
        deviceScaleFactor: device.dpr,
        storageState: requesterStorage,
      });
      try {
        const page = await requesterDevice.newPage();
        await page.route("https://js.stripe.com/**", (route) => route.abort());

        // 发单页：合计卡按新费率四行。networkidle 等水合（#3391）：
        // goto 只等 load，水合前选的值会被受控 select 重置成空，合计卡
        // 按 0 算。
        await page.goto("/requester/jobs/new");
        await page.waitForLoadState("networkidle");
        const categorySelect = page.locator('select[name="categoryId"]');
        await categorySelect.selectOption(JOB_CATEGORY);
        await expect(categorySelect).toHaveValue(JOB_CATEGORY);
        await page.locator('input[name="price"]').fill(PRICE_INPUT);
        await expect(categorySelect).toHaveValue(JOB_CATEGORY);
        await expectTotalCard(page, JOB_B.fee, JOB_B.paymentFee, JOB_B.total);
        await expectTotalCardAligned(page, device);
        await expectNoHorizontalOverflow(page, device);
        const postFile = `test-results/fee-rates-2997-post-job-${device.key}.png`;
        await fullPageScreenshot(page, postFile);
        await expectPngSize(postFile, device);

        // 付款页（Job C：付款记录金额与 Job B 同款）。
        await page.goto(`/requester/jobs/${jobCId}/pay`);
        await expectTotalCard(page, JOB_B.fee, JOB_B.paymentFee, JOB_B.total);
        await expectTotalCardAligned(page, device);
        await expectNoHorizontalOverflow(page, device);
        const payFile = `test-results/fee-rates-2997-pay-${device.key}.png`;
        await fullPageScreenshot(page, payFile);
        await expectPngSize(payFile, device);

        // Requester 详情页（Job B）价格区。
        await page.goto(`/requester/jobs/${jobBId}`);
        await expectTotalCard(page, JOB_B.fee, JOB_B.paymentFee, JOB_B.total);
        await expectTotalCardAligned(page, device);
        await expectNoHorizontalOverflow(page, device);
        const detailFile = `test-results/fee-rates-2997-requester-detail-${device.key}.png`;
        await fullPageScreenshot(page, detailFile);
        await expectPngSize(detailFile, device);
      } finally {
        await requesterDevice.close();
      }

      const financeDevice = await browser.newContext({
        viewport: device.viewport,
        deviceScaleFactor: device.dpr,
        storageState: financeStorage,
      });
      try {
        const page = await financeDevice.newPage();
        await page.goto(`/operator/jobs/${jobBId}/ledger`);
        await expect(
          page.getByRole("heading", { name: "Funds ledger", exact: true }),
        ).toBeVisible();
        const deviceTotals = page
          .locator("main div.rounded-card")
          .filter({
            has: page.getByRole("heading", { name: "Totals", exact: true }),
          });
        await expect(deviceTotals).toHaveCount(1);
        // #3427：Job B 服务费净额为 0，Totals 不再渲染「Platform service
        // fee」行，金额列从 5 行变 4 行（Collected / Refunded / Paid /
        // Payment Fee）。
        await expectAmountColumnAligned(
          deviceTotals.locator("dd span.tabular-nums"),
          4,
          device,
          "资金流水 Totals 金额",
        );
        await expectNoHorizontalOverflow(page, device);
        const ledgerFile = `test-results/fee-rates-2997-operator-ledger-${device.key}.png`;
        await fullPageScreenshot(page, ledgerFile);
        await expectPngSize(ledgerFile, device);
      } finally {
        await financeDevice.close();
      }
    }
  });
});
