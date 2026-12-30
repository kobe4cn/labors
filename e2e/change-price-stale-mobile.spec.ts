// 发单方改价落败、价格被并发改动的价格专用提示（#3435）e2e。
//
// Scenario：Requester 打开自己 open 单的详情页（标签页 A），另一个标签页
// B 先把价格降掉，A 再提交改价——409 重读后「改价或取消」卡片内、按钮
// 下方出现「价格刚刚被改为 NZ$100.00，请确认后再改价」（en："The price
// was just changed to NZ$100.00. Please check it before changing
// again."），卡片外（页面底部）没有同一条红字。中英文各走一遍，
// iPhone 15（393×852，DPR 3）各截一张，提示滚进视口后截图。
//
// 账号现建：号段 +64210000248 起，不与别的 spec 共用（发码 60 秒限频，
// 本账号整场只登录一次）；Job 用 publishE2eJob（NZ$120.00）发在这位
// Requester 名下。并发方是同一会话的另一个标签页（写法同 main-flow
// #3200 的取消重读）。截图的 DPR 只能在建 context 时设：沿用登录态另开
// 带 deviceScaleFactor 的 context（写法同 fee-rates-scenario），落败提示
// 只在 action 返回后的那次渲染里存在，所以交互就发生在这个 DPR 3 的
// 页面里，不能事后再换页面截。
import {
  expect,
  test,
  type BrowserContext,
  type Page,
  type TestInfo,
} from "@playwright/test";

import { repo } from "./support/db";
import { publishE2eJob } from "./support/flow";
import { takeShot } from "./support/job-map";
import { switchLang } from "./support/lang";
import { login } from "./support/login";

const REQUESTER_ID = "requester-3435";
const REQUESTER_PHONE = "+64210000248";
const JOB_TITLE = "E2E change price stale job";

/** #3435 验收的截图口径：iPhone 15（393×852，DPR 3）。 */
const IPHONE15 = { viewport: { width: 393, height: 852 }, dpr: 3 } as const;

/** 详情页上要用到的两种语言文案（界面语言跟 users.lang，整个 context
 *  同语言）。stale 的金额按各自流程里 B 降到的价写死：en 从 120 降到
 *  100，zh 在 100 的基础上再降到 80。fill 是 A 填的新价，必须是相对
 *  页面当前价的「降价」（e2e 环境收款开关关着，加价会被客户端的
 *  priceIncreaseUnavailable 拦下、提交按钮直接禁用，走不到 409）。 */
const COPY = {
  en: {
    cardTitle: "Change price or cancel",
    priceLabel: "New job price",
    priceCardLabel: "Job price",
    submit: "Update price",
    fill: "110",
    stale: "The price was just changed to NZ$100.00. Please check it before changing again.",
  },
  zh: {
    cardTitle: "改价或取消",
    priceLabel: "新的工单价格",
    priceCardLabel: "工单价格",
    submit: "更新价格",
    fill: "90",
    stale: "价格刚刚被改为 NZ$80.00，请确认后再改价",
  },
} as const;

/** 界面上的金额文案（Money 组件：NZ$ 加两位小数）。 */
function nzd(dollars: string): string {
  return `NZ$${Number(dollars).toFixed(2)}`;
}

test.describe.serial("改价并发落败的价格专用提示（#3435）", () => {
  // 每个用例都是全新 context：第一个用例 login 后把登录态存下来给第二个
  // 用例用（同一手机号 60 秒发码限频，整场不能再走一遍 login）。
  let storage: Awaited<ReturnType<BrowserContext["storageState"]>>;
  let jobDetailPath = "";

  /** 另开一个标签页把价格降掉（并发方 B），返回前等价格卡已显示新价。 */
  async function lowerPriceFromTabB(
    pageA: Page,
    lang: keyof typeof COPY,
    value: string,
  ): Promise<void> {
    const pageB = await pageA.context().newPage();
    await pageB.goto(jobDetailPath);
    await pageB.getByLabel(COPY[lang].priceLabel).fill(value);
    await pageB.getByRole("button", { name: COPY[lang].submit }).click();
    await expect(
      pageB
        .getByText(COPY[lang].priceCardLabel, { exact: true })
        .first()
        .locator(".."),
    ).toContainText(nzd(value));
    await pageB.close();
  }

  /** 场景主体：A 按页面加载时的旧价填好新价 → B 先降价 → A 提交，409
   *  重读后断言提示只在「改价或取消」卡片内出现一次，再按 iPhone 15
   *  截图。B 降到的价（newPriceDollars）决定提示文案里的金额。 */
  async function staleChangePriceScenario(
    pageA: Page,
    lang: keyof typeof COPY,
    testInfo: TestInfo,
  ): Promise<void> {
    await pageA.goto(jobDetailPath);
    await expect(
      pageA.getByRole("heading", { name: COPY[lang].cardTitle, exact: true }),
    ).toBeVisible();
    // A 先按页面加载时的价填好一个降价（真实并发里 A 打开页面在前），
    // 此刻还没提交。
    await pageA.getByLabel(COPY[lang].priceLabel).fill(COPY[lang].fill);
    await lowerPriceFromTabB(pageA, lang, lang === "en" ? "100" : "80");

    // A 提交：expectedPrice（页面加载时的价）与 action 读到的价不同
    // → 409 重读。提示是价格专用文案，金额是服务端重读的当前价。
    await pageA.getByRole("button", { name: COPY[lang].submit }).click();
    const stale = pageA.getByText(COPY[lang].stale, { exact: true });
    await expect(stale).toHaveCount(1);

    // 提示在「改价或取消」卡片内（#3435）：卡片里恰好一条 alert、文案
    // 就是这条；整页恰好一条同文案元素，卡片外不再重复。
    const card = pageA
      .getByRole("heading", { name: COPY[lang].cardTitle, exact: true })
      .locator("..");
    await expect(card.getByRole("alert")).toHaveCount(1);
    await expect(card.getByRole("alert")).toHaveText(COPY[lang].stale);

    // iPhone 15 截图：提示滚进视口后截（takeShot 断言物理像素 = 视口
    // × DPR），中英各一张挂成附件。
    await takeShot(
      testInfo,
      `change-price-stale-${lang}-iphone15.png`,
      pageA,
      card.getByRole("alert"),
      [],
      { viewport: IPHONE15.viewport, dpr: IPHONE15.dpr },
    );
  }

  test("en：并发降价后改价落败，提示在卡片内（iPhone 15 截图）", async ({
    page,
    browser,
  }, testInfo) => {
    await repo.createUser({
      id: REQUESTER_ID,
      phone: REQUESTER_PHONE,
      role: "requester",
    });
    const job = await publishE2eJob(REQUESTER_ID, JOB_TITLE);
    jobDetailPath = `/requester/jobs/${job.id}`;
    // 登录在普通 context（拿 storageState）；交互与截图在 DPR 3 的
    // iPhone 15 context 里（见文件头注释）。
    await login(page, REQUESTER_PHONE, jobDetailPath);
    storage = await page.context().storageState();
    const context = await browser.newContext({
      baseURL: process.env.E2E_BASE_URL,
      viewport: IPHONE15.viewport,
      deviceScaleFactor: IPHONE15.dpr,
      storageState: await page.context().storageState(),
    });
    try {
      await staleChangePriceScenario(
        await context.newPage(),
        "en",
        testInfo,
      );
    } finally {
      await context.close();
    }
  });

  test("zh-CN：同场景的中文提示（iPhone 15 截图）", async (
    { browser },
    testInfo,
  ) => {
    test.setTimeout(180_000);
    const context = await browser.newContext({
      baseURL: process.env.E2E_BASE_URL,
      viewport: IPHONE15.viewport,
      deviceScaleFactor: IPHONE15.dpr,
      // 登录态来自第一个用例（每个用例都是全新 context，且同号 60 秒
      // 发码限频，这里不能再走一遍 login）。
      storageState: storage,
    });
    const page = await context.newPage();
    try {
      // 新页在 about:blank，switchLang 的表单要有站内地址才解析得了
      // /lang：先 goto 详情页（此刻还是 en），再切中文写 users.lang
      // （真实 /lang action），等详情页出中文按钮。
      await page.goto(jobDetailPath);
      await switchLang(page, "zh-CN", jobDetailPath);
      await expect(
        page.getByRole("button", { name: COPY.zh.submit, exact: true }),
      ).toBeVisible({ timeout: 60_000 });
      await staleChangePriceScenario(page, "zh", testInfo);
      // 用完切回 en（users.lang 是账号级的，不给后面的会话留中文）。
      await switchLang(page, "en", jobDetailPath);
      await expect(
        page.getByRole("button", { name: COPY.en.submit, exact: true }),
      ).toBeVisible({ timeout: 60_000 });
    } finally {
      await context.close();
    }
  });
});
