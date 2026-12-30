// 发单遇 Stripe 持续限流的场景 e2e（#3510，#3415 后续）：Requester 在收款
// 实例上从导航「发布」进发布页，两步提交（确认 → Post at this price），
// 发布发出的 PaymentIntent 创建请求被外部服务桩按登记金额一律拦成 429
//（#3414 的重试装饰器共试 3 次、每次都被拦）——页面回到主表单，role=
// alert 显示「Payment service is busy / 支付服务繁忙」，表单回填输入值；
// 库内该单 jobs.status=paymentFailed，job_payments.status=failed、
// failure_reason=rate_limited、payment_intent_id 为空，没有该 Job 的账本
// 分录；桩收到且只收到 3 次创建请求、金额都等于登记值。英文一轮、切中文
// 再一轮（中文轮重新走 review → publish）。
//
// 收款实例：e2e 的主服务收款开关关着（run.ts），UI 发布 intent=publish 会
// 503，所以全流程打收款实例（E2E_PAYMENT_BASE_URL，STRIPE_ALLOW_TEST_KEYS=
// "true"，Stripe 调用由 run.ts 的外部服务桩接住）。
//
// 限流开关：桩按金额登记（scripts/external-api-stub.ts 的控制路由）——
// 真实适配器发给桩的只有 amount / currency / transfer_group / metadata
// 这些字段，jobId 发布前拿不到，金额是唯一能由 e2e 控制、又不改产品代码
// 的字段。价格用不常见的 NZ$351.07：登记的金额不碰同库别的 spec 的发单。
// 登记后一直有效（中英两轮、--repeat-each 的重跑都拦同一个金额，Set 重复
// 登记无副作用）；失败单本来就是 paymentFailed、不在可抢列表，不用取消。
// 中文轮之后清空登记（DELETE 控制路由），用回填的表单再发一次，断言恢复
// 后跳付款页、只建 1 次意图、只多 1 张单；afterAll 再清空一次，并把这张
// 单补到账确认后取消。
//
// 每轮在确认页合计卡上读 Total due 换算成分再登记（不按费率自己算——
// 别的 spec 可能改过全局费率），并读确认步骤带去 publish 的隐藏字段
// submissionToken；失败后 loader 会换新令牌，「该令牌只对应一张单」按
// 令牌断言。
//
// 账号：+64210003510（Requester），不与别的文件共用（发码 60 秒限频），
// 不加入任何 Organization——以 Organization 名义失败会记 gateway_error
// 并回 402，不是这里的限流路径。整场只登录一次（beforeAll，中英两轮和
// --repeat-each 的重跑都复用同一页），建号前查重再插：用例超时 Playwright
// 会重启 worker、对同一个共享库重跑，直接插会撞 users 手机号唯一约束。
import { expect, test, type BrowserContext, type Page } from "@playwright/test";

import type { Lang } from "../app/i18n";

import { marketplace, pool, repo } from "./support/db";
import {
  clearStubRateLimitedAmounts,
  registerStubRateLimitedAmount,
  stubPaymentIntentAmounts,
} from "./support/external-api-stub";
import { switchLang } from "./support/lang";
import { cancelE2eJob } from "./support/flow";
import { loginSoon } from "./support/login";
import { clickNav, forbidDirectNavigation } from "./support/navigation";

const PAYMENT_BASE_URL = process.env.E2E_PAYMENT_BASE_URL;
if (PAYMENT_BASE_URL === undefined) {
  throw new Error(
    "e2e 缺少 E2E_PAYMENT_BASE_URL：应由 npm run e2e（e2e/run.ts）注入收款实例地址",
  );
}

const DESKTOP = { width: 1280, height: 720 };

const REQUESTER = {
  phone: "+64210003510",
  role: "requester",
  displayName: "E2E Rate Limited Requester 3510",
} as const;

/** 发布页填的表单值：价格 351.07（35107 分）是不常见值，见文件头。 */
const PRICE_INPUT = "351.07";
const PRICE_CENTS = 35_107;
const JOB_TITLE = "E2E rate limited job 3510";
const JOB_DESCRIPTION =
  "Published while the stub rate-limits PaymentIntent creation.";
const ADDRESS = {
  street: "2 Queen St",
  suburb: "Auckland Central",
  city: "Auckland",
  postcode: "1010",
};

/** 限流提示文案（app/i18n 的 requester.postJob.paymentBusy.*），按语言整句断言。 */
const BUSY_COPY: Record<Lang, { title: string; body: string }> = {
  en: {
    title: "Payment service is busy",
    body: "Please try again in a moment. You have not been charged.",
  },
  "zh-CN": {
    title: "支付服务繁忙",
    body: "请稍后重试，本次未扣款。",
  },
};

/** 确认页合计卡的合计行标签（common.price.total），按语言定位。 */
const TOTAL_LABEL: Record<Lang, string> = {
  en: "Total due",
  "zh-CN": "合计应付",
};

/** 发单方外壳导航的可访问名（requester.shell.navLabel），分语言。 */
const REQUESTER_NAV: Record<Lang, RegExp> = {
  en: /^Requester main navigation$/,
  "zh-CN": /^发单方主导航$/,
};

/** 走场景要点的文案都分语言（导航项、按钮、确认页标题），照字典原样。 */
const LABELS: Record<Lang, { navItem: RegExp; confirm: string; review: string; publish: string }> = {
  en: {
    navItem: /^Post a job$/,
    confirm: "Confirm and pay",
    review: "Review your job",
    publish: "Post at this price",
  },
  "zh-CN": {
    navItem: /^发布工单$/,
    confirm: "确认并付款",
    review: "确认发布",
    publish: "仍按此价发布",
  },
};

let context: BrowserContext | undefined;
let page: Page | undefined;
/** 恢复后发布成功的 Job：afterAll 补到账确认转 open 再取消（同 requester-post-job-fee-rates）。 */
const publishedJobIds: string[] = [];

test.beforeAll(async ({ browser }) => {
  test.setTimeout(180_000);
  // 建号查重再插（理由见文件头）。
  if ((await repo.getUserByPhone(REQUESTER.phone)) === undefined) {
    await repo.createUser(REQUESTER);
  }
  // 全流程打收款实例（文件头）：发布 intent=publish 在主服务会 503。
  context = await browser.newContext({
    baseURL: PAYMENT_BASE_URL,
    viewport: DESKTOP,
  });
  page = await context.newPage();
  // 恢复后发布会跳付款页：挡掉 Stripe.js，不出外网（同 requester-post-job-fee-rates）。
  await page.route("https://js.stripe.com/**", (route) => route.abort());
  // 发码 60 秒限频：worker 重启后的重跑撞 too_soon 时等出窗口重试一次。
  await loginSoon(page, REQUESTER.phone, "/");
});

test.afterAll(async () => {
  // 限流登记清空，不串到后续用例；失败单是 paymentFailed，不用取消（见文件头）。
  await clearStubRateLimitedAmounts();
  const requesterId = (await repo.getUserByPhone(REQUESTER.phone))?.id;
  for (const jobId of publishedJobIds) {
    if ((await repo.getJob(jobId))?.status === "pendingPayment") {
      const payment = await repo.getJobPayment(jobId);
      await marketplace().confirmJobPayment(jobId, payment?.paymentIntentId);
    }
    if ((await repo.getJob(jobId))?.status === "open" && requesterId !== undefined) {
      await cancelE2eJob(requesterId, jobId);
    }
  }
  if (context !== undefined) {
    await context.close();
  }
});

/**
 * 确认页合计卡的 Total due，换算成分（发布请求建意图的金额就是它）。
 * 不按费率自己算——别的 spec 可能改过全局费率。金额文本形如 NZ$355.02
 *（本票价格下不足 NZ$1,000；带千分位也兼容），按合计行的文本取数。
 */
async function totalDueCents(page: Page, lang: Lang): Promise<number> {
  const card = page.locator("main .bg-card").filter({
    has: page.getByText(TOTAL_LABEL[lang], { exact: true }),
  });
  await expect(card).toHaveCount(1);
  const label = card.getByText(TOTAL_LABEL[lang], { exact: true });
  await expect(label).toHaveCount(1);
  const rowText = await label.locator("..").innerText();
  const match = rowText.match(/NZ\$(\d+(?:,\d{3})*(?:\.\d+)?)/);
  if (match === null) {
    throw new Error(`合计行文本里取不到金额：${rowText}`);
  }
  const [whole, fraction = ""] = match[1]!.replaceAll(",", "").split(".");
  return Number(whole) * 100 + Number(fraction.padEnd(2, "0").slice(0, 2));
}

/** 发布页填表（Category + 内容 + 地址 + 价格），写法同 requester-post-job-fee-rates。 */
async function fillPostJobForm(page: Page): Promise<void> {
  // networkidle 等 JS 加载完、水合结束（写法同 #3082）：水合前选的
  // Category 会被受控 select 重置成空。
  await page.waitForLoadState("networkidle");
  const categorySelect = page.locator('select[name="categoryId"]');
  await categorySelect.selectOption("house-cleaning");
  await expect(categorySelect).toHaveValue("house-cleaning");
  await page.locator('input[name="title"]').fill(JOB_TITLE);
  await page.locator('textarea[name="description"]').fill(JOB_DESCRIPTION);
  await page.locator('input[name="addressStreet"]').fill(ADDRESS.street);
  await page.locator('input[name="addressSuburb"]').fill(ADDRESS.suburb);
  await page.locator('input[name="addressCity"]').fill(ADDRESS.city);
  await page.locator('input[name="addressPostcode"]').fill(ADDRESS.postcode);
  await page.locator('input[name="price"]').fill(PRICE_INPUT);
}

/**
 * 一轮发布：导航进发布页 → 填表 → 确认 → 在确认页登记限流金额并发布 →
 * 断言提示文案、表单回填、库内状态与无扣款（按 copy 的语言断言）。
 */
async function publishAndExpectRateLimited(
  requesterPage: Page,
  lang: Lang,
): Promise<void> {
  const copy = BUSY_COPY[lang];
  const labels = LABELS[lang];
  // 场景入口：导航「发布」进发布页（走通检查不直接输网址）。
  await clickNav(requesterPage, REQUESTER_NAV[lang], labels.navItem);
  await expect(requesterPage).toHaveURL(/\/requester\/jobs\/new$/);
  await fillPostJobForm(requesterPage);

  // 第一步确认：review 步骤的合计卡。
  await requesterPage.getByRole("button", { name: labels.confirm }).click();
  await expect(
    requesterPage.getByText(labels.review, { exact: true }),
  ).toHaveCount(1);

  // 建意图金额断言的基线：桩的记录跨用例累积，发布后按增量断言。
  const intentAmountsBefore = (await stubPaymentIntentAmounts()).length;
  // 发布前读确认页合计卡的 Total due 登记限流金额，再读确认步骤带去
  // publish 的提交令牌——失败后按它查回 Job。
  const total = await totalDueCents(requesterPage, lang);
  await registerStubRateLimitedAmount(total);
  const token = await requesterPage
    .locator('input[name="submissionToken"]')
    .inputValue();

  // 发布：#3414 的重试装饰器共试 3 次、全被拦，action 回 503 带回主表单
  //（不跳转，等提示出现即 action 完成）。
  await requesterPage.getByRole("button", { name: labels.publish }).click();

  // 提示文案：role=alert 由 Alert 的 destructive 色调给出；先 toHaveCount(1)
  // 再按元素断言标题与正文（写法见 #1101）。
  const alert = requesterPage.getByRole("alert");
  await expect(alert).toHaveCount(1);
  await expect(alert.getByText(copy.title, { exact: true })).toHaveCount(1);
  await expect(alert.getByText(copy.body, { exact: true })).toHaveCount(1);

  // 表单回填：标题、描述、价格、地址保留输入值。
  await expect(requesterPage.locator('input[name="title"]')).toHaveValue(
    JOB_TITLE,
  );
  await expect(requesterPage.locator('textarea[name="description"]')).toHaveValue(
    JOB_DESCRIPTION,
  );
  await expect(requesterPage.locator('input[name="price"]')).toHaveValue(
    PRICE_INPUT,
  );
  await expect(requesterPage.locator('input[name="addressStreet"]')).toHaveValue(
    ADDRESS.street,
  );
  await expect(
    requesterPage.locator('input[name="addressSuburb"]'),
  ).toHaveValue(ADDRESS.suburb);
  await expect(requesterPage.locator('input[name="addressCity"]')).toHaveValue(
    ADDRESS.city,
  );
  await expect(
    requesterPage.locator('input[name="addressPostcode"]'),
  ).toHaveValue(ADDRESS.postcode);

  // 库断言：该令牌只对应一张单，且这张单停在 paymentFailed（loader 换了
  // 新令牌，重试不会被去重挡成查回旧单）。
  const job = await repo.findJobBySubmissionToken(token);
  expect(job?.status).toBe("paymentFailed");
  expect(job?.title).toBe(JOB_TITLE);
  const tokenRows = await pool.query(
    "select count(*)::int as count from jobs where submission_token = $1",
    [token],
  );
  expect(tokenRows.rows[0]?.count).toBe(1);
  const jobId = job!.id;

  // 付款记录：failed、rate_limited，没有 PaymentIntent，价格即输入价格
  //（failure_reason / payment_intent_id 在 job_payments，不在 jobs）。
  const payment = await repo.getJobPayment(jobId);
  expect(payment?.status).toBe("failed");
  expect(payment?.failureReason).toBe("rate_limited");
  expect(payment?.paymentIntentId).toBeUndefined();
  expect(payment?.price).toBe(PRICE_CENTS);

  // 没有扣款：该 Job 没有任何账本分录。
  const entries = (await repo.listLedgerEntries()).filter(
    (entry) => entry.jobId === jobId,
  );
  expect(entries).toEqual([]);

  // 建意图请求：增量正好 3 条（重试装饰器 3 次），金额都等于登记的合计。
  expect(
    (await stubPaymentIntentAmounts()).slice(intentAmountsBefore),
  ).toEqual([total, total, total]);
}

test("发单遇 Stripe 持续限流：中英文提示、表单回填、paymentFailed + rate_limited、无 PaymentIntent、无扣款分录、3 次建意图请求（#3510）", async () => {
  test.setTimeout(300_000);
  const requesterPage = page!;
  forbidDirectNavigation(requesterPage);
  // 英文一轮，切中文再一轮（--repeat-each 的重跑从英文轮重来）。
  await switchLang(requesterPage, "en");
  await publishAndExpectRateLimited(requesterPage, "en");
  await switchLang(requesterPage, "zh-CN");
  await publishAndExpectRateLimited(requesterPage, "zh-CN");

  // 限流解除后，用回填的表单再发一次：跳付款页，只建 1 次意图、1 张新单。
  await clearStubRateLimitedAmounts();
  await requesterPage.getByRole("button", { name: LABELS["zh-CN"].confirm }).click();
  await expect(
    requesterPage.getByText(LABELS["zh-CN"].review, { exact: true }),
  ).toHaveCount(1);
  const intentAmountsBefore = (await stubPaymentIntentAmounts()).length;
  const total = await totalDueCents(requesterPage, "zh-CN");
  const token = await requesterPage
    .locator('input[name="submissionToken"]')
    .inputValue();
  await Promise.all([
    requesterPage.waitForURL(/\/requester\/jobs\/[^/]+\/pay$/),
    requesterPage.getByRole("button", { name: LABELS["zh-CN"].publish }).click(),
  ]);
  const jobId = new URL(requesterPage.url()).pathname.split("/")[3]!;
  publishedJobIds.push(jobId);
  expect((await repo.findJobBySubmissionToken(token))?.id).toBe(jobId);
  expect((await repo.getJob(jobId))?.status).toBe("pendingPayment");
  expect((await repo.getJobPayment(jobId))?.paymentIntentId).toBeDefined();
  expect(
    (await stubPaymentIntentAmounts()).slice(intentAmountsBefore),
  ).toEqual([total]);
});
