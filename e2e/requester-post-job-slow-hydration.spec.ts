// 慢水合保留水合前的输入 e2e（#3507）：发单页 SSR 出来后、JS 水合接管
// 前，用户已经能操作原生表单控件——此前受控控件的初始 state 是空值，水合
// 提交时 React 会把 DOM 改回 prop，慢网 / 慢机上用户先选好的 Category、
// 填好的价格被悄悄清空（合计卡服务费跟着变回「Calculated after choosing
// a Category」）。这里用 page.route 把 /assets/*.js 延迟约 2 秒（只拦 JS，
// 不拦 HTML 和 .data），在延迟窗口里选 Category「delivery」、填价格 120，
// 等水合标记（waitForHydration）出现后断言两个值还在、服务费按所选
// Category 显示非 0 金额。
//
// 期望金额不写死：全局费率排期可能被同片里先跑的 spec 改过（单 worker
// 串行，见 playwright.config.ts），先用不延迟 JS 的正常页面对同样的输入
// 读出 Service Fee 作期望值，慢水合页断言同一个值。
//
// 账号：本文件专用 Requester（+64210003507，建号前查重再插，写法同
// fee-rates），整场只登录一次。第二个用例在慢水合保留值后真的发单
// （票要求「再成功发单」），发出的单 afterAll 补到账确认转 open 再取消，
// 不留在 Worker 可抢列表里。
import { expect, test, type BrowserContext, type Page } from "@playwright/test";

import { marketplace, repo } from "./support/db";
import { cancelE2eJob } from "./support/flow";
import { loginSoon } from "./support/login";
import { waitForHydration } from "./support/navigation";
import { switchLang } from "./support/lang";

// 发单要能真的付款：主实例没有收款配置（显示「Online payments are not
// available yet」、没有提交按钮），整个文件打收款实例（同 fee-rates）。
const PAYMENT_BASE_URL = process.env.E2E_PAYMENT_BASE_URL;
if (PAYMENT_BASE_URL === undefined) {
  throw new Error(
    "e2e 缺少 E2E_PAYMENT_BASE_URL：应由 npm run e2e（e2e/run.ts）注入收款实例地址",
  );
}

const REQUESTER = {
  phone: "+64210003507",
  role: "requester",
  displayName: "E2E Slow Hydration Requester 3507",
} as const;
const NEW_JOB_PATH = "/requester/jobs/new";
const CATEGORY_ID = "delivery";
const PRICE_INPUT = "120";
const DESKTOP = { width: 1280, height: 720 };
/** JS 延迟：足够在水合前完成下面两次输入操作。 */
const JS_DELAY_MS = 2_000;
// 「待计算」文案（app/i18n/en/requester.ts，#3405）：服务费没算出来时
// Service Fee 行显示它，不该在选了 Category 之后出现。
const SERVICE_FEE_PENDING_EN = "Calculated after choosing a Category";

let context: BrowserContext;
let page: Page;
let requesterId: string | undefined;
const publishedJobIds: string[] = [];

test.beforeAll(async ({ browser }) => {
  if ((await repo.getUserByPhone(REQUESTER.phone)) === undefined) {
    await repo.createUser(REQUESTER);
  }
  requesterId = (await repo.getUserByPhone(REQUESTER.phone))!.id;
  context = await browser.newContext({
    viewport: DESKTOP,
    baseURL: PAYMENT_BASE_URL,
  });
  page = await context.newPage();
  // 撞上 60 秒发码限频时等满窗口重试一次（Playwright 重启 worker 重跑时）。
  await loginSoon(page, REQUESTER.phone, NEW_JOB_PATH);
  // 界面语言固定 en（前面的 spec 可能改过这个号的 users.lang），金额与
  // 「待计算」文案断言才稳定。
  await switchLang(page, "en", NEW_JOB_PATH);
});

test.afterAll(async () => {
  // 写法同 fee-rates：没有 webhook，单停在 pendingPayment，直调
  // confirmJobPayment 转 open 再取消。
  for (const jobId of publishedJobIds) {
    try {
      if ((await repo.getJob(jobId))?.status === "pendingPayment") {
        const payment = await repo.getJobPayment(jobId);
        await marketplace().confirmJobPayment(jobId, payment?.paymentIntentId);
      }
      if ((await repo.getJob(jobId))?.status === "open" && requesterId !== undefined) {
        await cancelE2eJob(requesterId, jobId);
      }
    } catch (error) {
      console.error(`清理 Job ${jobId} 失败：${String(error)}`);
    }
  }
  await context.close();
});

/**
 * 合计卡 = main 里含「Service Fee」标签的那张 bg-card，金额读 Service Fee
 * 行里的 Money（span.tabular-nums，写法同 fee-rates spec 的 expectTotalCard：
 * 价格输入卡的 Field label 也叫 Job price，不能用 Job price 定位卡）。
 */
async function serviceFeeText(target: Page): Promise<string> {
  const card = target
    .locator("main .bg-card")
    .filter({ has: target.getByText("Service Fee", { exact: true }) });
  await expect(card).toHaveCount(1);
  const money = card
    .getByText("Service Fee", { exact: true })
    .locator("..")
    .locator("span.tabular-nums");
  await expect(money).toHaveCount(1);
  return (await money.innerText()).trim();
}

test("慢水合：水合前选的 Category 和价格保留，服务费按所选 Category 实时算（#3507）", async () => {
  // 参照页（不延迟 JS）：同样的输入读出期望 Service Fee。登录后整页跳转
  // 落到发单页，先等水合再操作。
  await waitForHydration(page);
  await page.locator('select[name="categoryId"]').selectOption(CATEGORY_ID);
  await page.locator('input[name="price"]').fill(PRICE_INPUT);
  const expectedFee = await serviceFeeText(page);
  // 期望值本身要是非 0 金额：待计算文案或 NZ$0.00 说明参照页就错了。
  expect(expectedFee).toMatch(/^NZ\$\d+\.\d{2}$/);
  expect(expectedFee).not.toBe("NZ$0.00");

  // 慢水合页：只延迟 JS 资源，HTML 与 .data 照常。
  const slow = await context.newPage();
  await slow.route("**/assets/**/*.js", async (route) => {
    await new Promise((resolve) => setTimeout(resolve, JS_DELAY_MS));
    await route.continue();
  });
  // domcontentloaded 会被延迟的模块脚本拖到水合之后（defer 语义），要赶
  // 在水合前操作只能等 commit。
  await slow.goto(NEW_JOB_PATH, { waitUntil: "commit" });
  // 水合标记不在 = React 还没接管；下面的输入发生在水合前。延迟没生效时
  // 这里会红，不会静默变成「水合后的输入」。
  await expect(slow.locator('html[data-hydrated="true"]')).toHaveCount(0);
  await slow.locator('select[name="categoryId"]').selectOption(CATEGORY_ID);
  await slow.locator('input[name="price"]').fill(PRICE_INPUT);
  // 输入先落在 DOM（原生控件不依赖 JS）：先断言存在，水合后再比对不被清。
  await expect(slow.locator('select[name="categoryId"]')).toHaveValue(
    CATEGORY_ID,
  );
  await expect(slow.locator('input[name="price"]')).toHaveValue(PRICE_INPUT);

  // 水合接管后：两个值都还在（此前这里当场红——React 把 DOM 改回空 prop），
  // 服务费与参照页一致（非 0、不是待计算文案）。
  await waitForHydration(slow);
  await expect(slow.locator('select[name="categoryId"]')).toHaveValue(
    CATEGORY_ID,
  );
  await expect(slow.locator('input[name="price"]')).toHaveValue(PRICE_INPUT);
  const slowFee = await serviceFeeText(slow);
  expect(slowFee).toBe(expectedFee);
  await expect(
    slow.getByText(SERVICE_FEE_PENDING_EN, { exact: true }),
  ).toHaveCount(0);
  await slow.close();
});

// 慢水合连带清空其他已填字段（#3507 浏览器验收发现）：水合前改了 Category
// 或价格后，惰性初始化读回的 state 与 SSR 输出不一致（汇总卡、Category
// 说明区渲染不同），React 报 hydration mismatch 并在客户端整棵重建，
// 水合前在 Job title 等非受控字段里输入的内容随之丢失。现在首次渲染沿用
// SSR 值、layout effect 里再把读回的值写进 state，水合不再 mismatch；
// 顺带断言控制台没有 hydration 报错。
test("慢水合：水合前改了 Category 和价格，同时填的 Job title 水合后仍在（#3507）", async () => {
  const slow = await context.newPage();
  const hydrationErrors: string[] = [];
  const recordHydrationError = (text: string) => {
    if (/hydrat/i.test(text)) hydrationErrors.push(text);
  };
  slow.on("console", (msg) => {
    if (msg.type() === "error") recordHydrationError(msg.text());
  });
  slow.on("pageerror", (err) => recordHydrationError(err.message));
  await slow.route("**/assets/**/*.js", async (route) => {
    await new Promise((resolve) => setTimeout(resolve, JS_DELAY_MS));
    await route.continue();
  });
  await slow.goto(NEW_JOB_PATH, { waitUntil: "commit" });
  await expect(slow.locator('html[data-hydrated="true"]')).toHaveCount(0);
  await slow.locator('input[name="title"]').fill("Pre-hydration title");
  await slow.locator('select[name="categoryId"]').selectOption(CATEGORY_ID);
  await slow.locator('input[name="price"]').fill(PRICE_INPUT);
  await expect(slow.locator('input[name="title"]')).toHaveValue(
    "Pre-hydration title",
  );

  await waitForHydration(slow);
  await expect(slow.locator('select[name="categoryId"]')).toHaveValue(
    CATEGORY_ID,
  );
  await expect(slow.locator('input[name="price"]')).toHaveValue(PRICE_INPUT);
  await expect(slow.locator('input[name="title"]')).toHaveValue(
    "Pre-hydration title",
  );
  expect(hydrationErrors).toEqual([]);

  // 水合后补齐其余必填项真的发单：读回的 Category 和价格进了提交数据，
  // 库里的单就是用户在水合前选的 delivery、NZ$120。
  await slow
    .locator('textarea[name="description"]')
    .fill("Posted after a slow hydration.");
  await slow.locator('input[name="addressStreet"]').fill("1 Main St");
  await slow.locator('input[name="addressSuburb"]').fill("Ōtāhuhu");
  await slow.locator('input[name="addressCity"]').fill("Auckland");
  await slow.locator('input[name="addressPostcode"]').fill("1062");
  // delivery 的送货字段（DELIVERY_FIELDS），写法同 field-errors spec。
  await slow.locator('input[name="dropoffStreet"]').fill("1 Queen Street");
  await slow.locator('input[name="dropoffSuburb"]').fill("Auckland Central");
  await slow.locator('input[name="dropoffCity"]').fill("Auckland");
  await slow.locator('input[name="dropoffPostcode"]').fill("1010");
  await slow.locator('input[name="pickupReference"]').fill("PM-1");
  await slow.locator('input[name="cargoSize"]').fill("2 boxes");
  await slow.locator('input[name="cargoWeightKg"]').fill("5");
  await slow.getByRole("button", { name: "Confirm and pay" }).click();
  await expect(slow.getByText("Review your job", { exact: true })).toHaveCount(1);
  await Promise.all([
    slow.waitForURL(/\/requester\/jobs\/[^/]+\/pay$/),
    slow.getByRole("button", { name: "Post at this price" }).click(),
  ]);
  const jobId = new URL(slow.url()).pathname.split("/")[3]!;
  publishedJobIds.push(jobId);
  const job = await repo.getJob(jobId);
  expect(job?.price).toBe(12_000);
  expect(job?.category?.categoryId).toBe(CATEGORY_ID);
  await slow.close();
});
