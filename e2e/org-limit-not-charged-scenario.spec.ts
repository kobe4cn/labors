// 场景验收（#3726，#3658 拆 5）：两条从入口走到结果的走通检查，补付失效
// 那一段由 #3725 自带，本票不写。
//
// Requester（验收 1）：Organization 已授权 Member（单张上限 NZ$500）从
// 导航进「Post a job」，选 Organization 名义填 NZ$470（合计 NZ$507.12 超
// 上限），确认步骤出现 overLimit 提示、发布按钮禁用；返回改成 NZ$463.39
//（46339 + 2317 + 1344 = 合计恰好 NZ$500.00，不算超），提示消失、按钮可
// 点，点发布跳 Job 详情、显示 "Processing payment"。发布能到详情靠外部
// 服务桩按约定回 processing（#3726 的 sandcastle:decided 选 A：confirm=true
// 且 payment_method 以 pm_e2e_ok_ 开头）——单停在 pendingPayment 等到账，
// 没有这条分支会结成 paymentFailed、回表单显示扣款失败。
//
// Operator（验收 2）：finance 从导航进「Fee rates」，把 Service Fee 与
// 支付手续费都勾「不收」立即生效：当前生效卡两格分别显示 "Not charged"
// （短叫法，#3658 拆 2）与 "Not charged (covered by the platform)"；再进
// Settings 的 Category 编辑页，支付手续费单选叫
// "Not charged (covered by the platform)"（#3724 的统一措辞）。
//
// 费率排期表只追加（ADR 0033），且 Operator 段把全局两项改成 0/0 立即
// 生效：beforeAll 先把表清回只留 initial（压平前面 spec 的残留），afterAll
// 的 finally 再清一次——不恢复会串坏字母序在本文件后面的 payout-* 等
// spec。两个 test 按声明顺序跑（playwright.config.ts workers: 1），
// Requester 段先于 Operator 段按默认费率算合计。
//
// 账号专用号段 +64210037260–37262（admin / member / finance operator）：
// 发码 60 秒限频，每个号整场只登录一次，首次登录用 loginSoon 兜 too_soon。
// 建号前按号查重再插：worker 重启对同一共享库重跑时直接插会撞 users
// 手机号唯一约束。Organization 每次造新的（NZBN 撞 organizations_nzbn_unique，
// 查库取下一个没用过的尾号），Member 的旧组织在重跑时会一起出现在下拉里，所以
// selectOption 按 org.id 选、不按 label。
//
// helper 不从其他 spec import（见提交 6de66bac）：payment-fee-switch-
// walkthrough 的 expandSidebar / cardOf / openFeeRates / openCategories /
// openCategoryEdit 复制到本文件；submitFeeRates 补上它没有的服务费「不收」
// 分支（勾选框勾上后输入框禁用，fill 会等到超时，不填）。
import { expect, test, type Page, type Request } from "@playwright/test";

import { effectiveFeeRates } from "../app/core/fee-rates";
import { quoteFees } from "../app/requester/fee-quote";
import { resetFeeRateSchedules } from "../scripts/reuse-db";
import { marketplace, pool, repo } from "./support/db";
import { stubPaymentIntentAmounts } from "./support/external-api-stub";
import { cancelE2eJob, nextUnusedNzbn } from "./support/flow";
import { loginSoon } from "./support/login";
import { clickNav, waitForHydration } from "./support/navigation";

const PAYMENT_BASE_URL = process.env.E2E_PAYMENT_BASE_URL;
if (PAYMENT_BASE_URL === undefined) {
  throw new Error(
    "e2e 缺少 E2E_PAYMENT_BASE_URL：应由 npm run e2e（e2e/run.ts）注入收款实例地址",
  );
}

const DESKTOP = { width: 1280, height: 720 };

const FEE_RATES = "/operator/fee-rates";
const CATEGORIES = "/operator/categories";

/** 迁移 drizzle/0101 的 initial 行（= 本票 Requester 段算合计的费率）。 */
const INITIAL_SERVICE_FEE_TEXT = "5% + NZ$0.00";
const INITIAL_PAYMENT_FEE_TEXT = "2.7% + NZ$0.30";
/** 「不收」的两种叫法：服务费短、支付手续费带「平台承担」（GLOSSARY）。 */
const SERVICE_FEE_NOT_CHARGED = "Not charged";
const PAYMENT_FEE_NOT_CHARGED = "Not charged (covered by the platform)";
const SAVED_BANNER =
  "Saved. The schedule takes effect automatically at its effective time.";
const SERVICE_FEE_OFF_CHECKBOX = "Don't charge Service Fee";
const PAYMENT_FEE_OFF_CHECKBOX =
  "Don't charge Payment Fee (covered by the platform)";

/** 发布价与上限（NZ$463.39 的合计恰好 NZ$500.00：46339 + 2317 + 1344）。 */
const PRICE_AT_LIMIT_CENTS = 46339;
const LIMIT_CENTS = 50000;

/** 本文件专用账号（号段 +64210037260 起）。 */
const ADMIN = {
  phone: "+64210037260",
  role: "requester",
  displayName: "E2E Not Charged Admin 3726",
} as const;
const MEMBER = {
  phone: "+64210037261",
  role: "requester",
  displayName: "E2E Not Charged Member 3726",
} as const;
const FINANCE = {
  id: "operator-3726-finance",
  phone: "+64210037262",
  role: "operator",
  operatorPermission: "finance",
} as const;

const ORG_NAME = "E2E Not Charged Ltd";

/** 按号查重再插（worker 重启重跑撞唯一约束的兜底）。 */
async function ensureUser(
  seed: Parameters<typeof repo.createUser>[0],
): Promise<Awaited<ReturnType<typeof repo.createUser>>> {
  return (
    (await repo.getUserByPhone(seed.phone)) ?? (await repo.createUser(seed))
  );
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

/** 费率页按 h2 标题定位的卡片（main div.rounded-card，同 walkthrough）。 */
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
 * 两项都勾「不收」并立即生效提交：勾选框勾上后对应数字框禁用（解析层
 * 以勾选框为准），不填。成功后落在 ?saved=1 且出现成功提示。
 */
async function submitBothNotCharged(page: Page): Promise<void> {
  const card = cardOf(page, "Schedule a change");
  await card
    .getByRole("checkbox", { name: SERVICE_FEE_OFF_CHECKBOX, exact: true })
    .setChecked(true);
  await card
    .getByRole("checkbox", { name: PAYMENT_FEE_OFF_CHECKBOX, exact: true })
    .setChecked(true);
  await card
    .getByRole("checkbox", { name: "Effective immediately" })
    .setChecked(true);
  await card.getByRole("button", { name: "Save changes" }).click();
  await expect(page).toHaveURL(new RegExp(`${FEE_RATES}\\?saved=1$`));
  await expect(page.getByText(SAVED_BANNER)).toBeVisible();
}

/** 当前生效卡的两行值（Service Fee / Payment Fee 的顺序，整串匹配）。 */
async function expectCurrentRates(
  page: Page,
  serviceFee: string,
  paymentFee: string,
): Promise<void> {
  const current = cardOf(page, "Currently effective");
  await expect(current.locator("dt")).toHaveText(["Service Fee", "Payment Fee"]);
  await expect(current.locator("dd")).toHaveText([serviceFee, paymentFee]);
}

let admin: Awaited<ReturnType<typeof ensureUser>>;
let member: Awaited<ReturnType<typeof ensureUser>>;

test.beforeAll(async () => {
  // 排期表清回只留 initial：Requester 段的合计按默认费率算（前面的 spec
  // 可能追加过排期），Operator 段改完也由 afterAll 恢复成同一基线。
  await resetFeeRateSchedules(pool);
  admin = await ensureUser(ADMIN);
  member = await ensureUser(MEMBER);
  await ensureUser({
    ...FINANCE,
    displayName: "E2E Not Charged Finance 3726",
  });
});

test.afterAll(async () => {
  // Operator 段把全局两项改成了 0/0：放 afterAll 恢复基线，字母序在后面
  // 的 payout-* 等 spec 依赖默认费率。
  await resetFeeRateSchedules(pool);
});

test("Organization Member 合计超单张上限时提示并禁用发布，恰好等于上限时发布成功到详情（#3726）", async ({
  browser,
}) => {
  // 保险丝：默认全局费率下 NZ$463.39 的合计恰好是上限 NZ$500.00。前面的
  // 排期残留或 Operator 段先跑都会让这条先红，而不是在页面上莫名断言失败。
  const category = (await repo.getCategory("gardening"))!;
  const rates = effectiveFeeRates(await repo.listFeeRateSchedules(), new Date());
  const quote = quoteFees(category, rates, PRICE_AT_LIMIT_CENTS);
  expect(PRICE_AT_LIMIT_CENTS + quote.serviceFeeCents + quote.paymentFeeCents).toBe(
    LIMIT_CENTS,
  );

  // NZBN 每次造组织都换尾号（本文件专用号段 9429043726000–999，查库取
  // 号）：organizations_nzbn_unique 不许重复。
  const org = await repo.createOrganizationWithAdmin(
    {
      name: ORG_NAME,
      nzbn: await nextUnusedNzbn("9429043726", 0, 999),
      createdAt: new Date(),
    },
    admin.id,
  );
  await repo.addOrganizationMember({
    orgId: org.id,
    userId: member.id,
    role: "member",
  });
  await repo.setOrganizationMemberPaymentLimit(org.id, member.id, LIMIT_CENTS);
  // 不绑付款方式会出现 NoPaymentMethodWarning、"Confirm and pay" 被禁用；
  // payment_method 用 pm_e2e_ok_ 前缀才能走桩的 processing 分支。
  await repo.setOrganizationStripeCustomer(org.id, "cus_e2e3726");
  expect(
    await repo.setOrganizationPaymentMethod(org.id, "pm_e2e_ok_3726", null),
  ).toBe(true);

  // 收款实例（E2E_PAYMENT_BASE_URL）：主服务收款开关关着，确认步骤没有
  // 发布按钮（写法同 main-flow 的 #3722 用例）。
  const context = await browser.newContext({ baseURL: PAYMENT_BASE_URL });
  const page = await context.newPage();
  let publishedJobId: string | undefined;
  try {
    await loginSoon(page, MEMBER.phone, "/");
    await clickNav(page, /^Requester main navigation$/, /^Post a job$/);
    await waitForHydration(page);

    const publishAs = page.getByRole("combobox", { name: "Publish as" });
    await page.getByLabel("Job title").fill("Per-job limit scenario 3726");
    await page
      .getByLabel("Description")
      .fill("Trim the back hedge and take away clippings.");
    await page.locator('select[name="categoryId"]').selectOption("gardening");
    await expect(page.locator('select[name="categoryId"]')).toHaveValue(
      "gardening",
    );
    await page.getByLabel("Street address").fill("128 Great South Road");
    await page.getByLabel("Suburb", { exact: true }).fill("Epsom");
    await page.getByLabel("City", { exact: true }).fill("Auckland");
    await page.getByLabel("Postcode").fill("1051");
    await page.getByLabel("Job price").fill("470");
    // 按组织 id 选：重跑时 Member 名下有多个同名组织，按 label 会撞。
    await publishAs.selectOption(org.id);
    await expect(publishAs).toHaveValue(org.id);

    const isReviewPost = (response: { request(): Request; url(): string }) =>
      response.request().method() === "POST" &&
      new URL(response.url()).pathname.startsWith("/requester/jobs/new");
    const overReview = page.waitForResponse(isReviewPost);
    await page.getByRole("button", { name: "Confirm and pay" }).click();
    expect((await overReview).status()).toBe(200);
    // 超限提示与禁用的发布按钮（验收 1 前半）。
    const overLimitAlert = page.getByRole("alert").filter({
      hasText: "This amount is over the Organization's per-job limit for you",
    });
    await expect(overLimitAlert).toHaveCount(1);
    await expect(
      page.getByRole("button", { name: "Post at this price" }),
    ).toBeDisabled();

    // 返回改价：合计恰好等于上限，不算超。
    const edited = page.waitForResponse(isReviewPost);
    await page.getByRole("button", { name: "Change price" }).click();
    expect((await edited).status()).toBe(200);
    await page.getByLabel("Job price").fill("463.39");
    await expect(publishAs).toHaveValue(org.id);
    const atLimitReview = page.waitForResponse(isReviewPost);
    await page.getByRole("button", { name: "Confirm and pay" }).click();
    expect((await atLimitReview).status()).toBe(200);
    // Review 卡存在且唯一（否定断言先立住目标），超限提示在卡外、按页面级断言。
    const reviewCard = page.locator("main div.rounded-card").filter({
      has: page.getByRole("heading", {
        level: 2,
        name: "Review your job",
        exact: true,
      }),
    });
    await expect(reviewCard).toHaveCount(1);
    await expect(
      page.getByRole("alert").filter({
        hasText:
          "This amount is over the Organization's per-job limit for you",
      }),
    ).toHaveCount(0);
    await expect(
      page.getByRole("button", { name: "Post at this price" }),
    ).toBeEnabled();

    // 发布成功：Organization 离线扣款的单停在 pendingPayment，回详情页
    // （没有付款页），显示 "Processing payment"；桩收到的建意图金额增量
    // 是三项合计 50000。先取基线再点，整场串行、增量就是本单的。
    // waitForURL 对「当前 URL 已匹配」会立即返回，发单页自己就是
    // /requester/jobs/new、同样命中 /jobs/<尾段>：谓词里排除 new，等的
    // 才是发布后的详情页跳转，id 也不会取成 "new"。
    const amountsBefore = await stubPaymentIntentAmounts();
    await Promise.all([
      page.waitForURL(
        (url) =>
          /\/requester\/jobs\/[^/]+$/.test(url.pathname) &&
          !url.pathname.endsWith("/new"),
      ),
      page.getByRole("button", { name: "Post at this price" }).click(),
    ]);
    publishedJobId = new URL(page.url()).pathname.split("/").pop();
    // 尾段必须是 Job 的 uuid：取成 "new" 说明等错了 URL——waitForURL 对
    // 「当前 URL 已匹配」立即返回，finally 的清理会随之整个跳过。
    expect(publishedJobId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );
    await expect(
      page.getByText("Processing payment", { exact: true }),
    ).toBeVisible();
    const amountsAfter = await stubPaymentIntentAmounts();
    expect(amountsAfter.slice(amountsBefore.length)).toEqual([LIMIT_CENTS]);
  } finally {
    // 发布出的单不补到账会留在所有 Worker 的可抢列表里，干扰后面的
    // spec：先 confirmJobPayment 转 open，再走真实命令取消（写法同
    // walkthrough 的 afterAll）。机构名义的单 requesterId 是 org id
    // （ADR 0007），cancelJob 按它等值判断，要以 org 的身份取消。
    await context.close();
    if (publishedJobId !== undefined) {
      try {
        const job = await repo.getJob(publishedJobId);
        if (job?.status === "pendingPayment") {
          const payment = await repo.getJobPayment(publishedJobId);
          await marketplace().confirmJobPayment(
            publishedJobId,
            payment?.paymentIntentId,
          );
        }
        if ((await repo.getJob(publishedJobId))?.status === "open") {
          await cancelE2eJob(org.id, publishedJobId);
        }
      } catch (error) {
        console.error(`清理 Job ${publishedJobId} 失败：${String(error)}`);
      }
    }
  }
});

test("Operator（finance）：全局两项勾「不收」立即生效，费率页与 Category 编辑页显示「不收」叫法（#3726）", async ({
  browser,
}) => {
  const context = await browser.newContext({ viewport: DESKTOP });
  const finance = await context.newPage();
  try {
    await loginSoon(finance, FINANCE.phone, "/");
    await openFeeRates(finance);

    // 基线是迁移 initial 行：先立住起点，提交没生效时下面的断言才会红。
    await expectCurrentRates(
      finance,
      INITIAL_SERVICE_FEE_TEXT,
      INITIAL_PAYMENT_FEE_TEXT,
    );
    await submitBothNotCharged(finance);
    await expectCurrentRates(
      finance,
      SERVICE_FEE_NOT_CHARGED,
      PAYMENT_FEE_NOT_CHARGED,
    );

    // Category 编辑页：支付手续费单选项叫长叫法（服务费那组也有短叫法
    // 的「Not charged」单选，exact: true 区分开）。
    await openCategoryEdit(finance, "Gardening", "gardening");
    await expect(
      finance.getByRole("radio", {
        name: PAYMENT_FEE_NOT_CHARGED,
        exact: true,
      }),
    ).toHaveCount(1);
  } finally {
    await context.close();
  }
});
