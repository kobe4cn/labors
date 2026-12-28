// 退款登记页手机窄屏 e2e：#2992 审核发现登记页在手机窄屏下金额列被截断，
// 当时的修法是金额不折行、溢出交给 DataTable 自己的 overflow-auto 容器横滚。
// #3305 起手机改用卡片布局（md:hidden 的 <ul>，每条分录一张卡，金额与
// 「登记退款」按钮直接可见，不再横滚表格），桌面保留同一张 DataTable，
// #2992 的断言只留在桌面基线（1280×800）：表格容器不横滚、金额直接可见。
// 手机断言两台验收机型（393×852 DPR 3、412×915 DPR 2.625，机型表与截图
// 写法同 refund-notification 的 DEVICES + takeShot）：每条分录的卡片里金额
// 与「登记退款」按钮完整可见（toBeInViewport ratio 1），页面本身（main 与
// 外壳层）不横向滚动。表格断言不能拿到手机上跑：hidden md:block 后表格
// display:none，getByRole 匹配不到。
//
// 造数据与登录照 refund-registration-scenario 的 #2197 用例：
// publishE2eJob + cancelE2eJob（Grab 前取消）得到工单价格、平台服务费、
// 支付手续费三条待登记分录；登记页 loader/action 都是
// requireOperator(request, "finance")，普通运营 403，账号必须 finance，
// 直开登记页 URL。整场 e2e 共用一个库：operator 的 id 与手机号、Job
// 标题都用本场独有的值。
import { expect, test, type Locator, type Page, type TestInfo } from "@playwright/test";

import { repo } from "./support/db";
import { cancelE2eJob, publishE2eJob } from "./support/flow";
import { pngSize } from "./support/job-map";
import { loginSoon } from "./support/login";

// 发码 60 秒限频：本账号整场只登录一次，桌面与两台手机复用 storageState。
// 号段 +64210000243 起，不与别的 spec 共用。
const FINANCE_OPERATOR_PHONE = "+64210000243";

// 标题整套 e2e 唯一。
const JOB_TITLE = "E2E refund registration mobile layout job";

/** #2992 验收的两台手机（写法同 refund-notification）。 */
type Viewport = { width: number; height: number };
const DEVICES = [
  { key: "iphone15", viewport: { width: 393, height: 852 }, dpr: 3 },
  { key: "pixel8", viewport: { width: 412, height: 915 }, dpr: 2.625 },
] as const;

/** 待登记的三条分录（来源标签，en 界面）。 */
const ENTRY_LABELS = ["Job price", "Service Fee", "Payment Fee"];

/** 元素的横向溢出量（scrollWidth − clientWidth，溢出为正）。 */
const overflowOf = (locator: Locator) =>
  locator.evaluate((el) => el.scrollWidth - el.clientWidth);

/** 手机视口截图（写法同 refund-notification 的 takeShot）：按机型命名存进
 * test-results 并挂成附件，断言尺寸是机型视口对应的物理像素。focus 是
 * 最后一张卡片的「登记退款」按钮——页面滚动发生在 main 里
 * （window.scrollY 恒为 0），先 scrollIntoViewIfNeeded 让按钮进视口再截。 */
async function takeShot(
  testInfo: TestInfo,
  name: string,
  page: Page,
  viewport: Viewport,
  dpr: number,
  focus: Locator,
): Promise<void> {
  const file = testInfo.outputPath(name);
  await focus.scrollIntoViewIfNeeded();
  await expect(focus).toBeInViewport();
  await page.screenshot({ path: file });
  const size = await pngSize(file);
  // 物理像素 = 视口 × DPR（同 refund-notification）。
  expect(size.width, name).toBe(Math.round(viewport.width * dpr));
  expect(size.height, name).toBe(Math.round(viewport.height * dpr));
  await testInfo.attach(name.replace(/\.png$/, ""), {
    path: file,
    contentType: "image/png",
  });
}

/** 桌面基线（#2992）：断言登记表金额不截断。每条待登记分录的金额格存在
 * 且唯一、未被裁切（scrollWidth ≤ clientWidth）、直接在视口里；桌面表格
 * 容器无横向溢出（≤ 0）。返回登记表容器。 */
async function assertAmountsVisible(page: Page): Promise<Locator> {
  await expect(
    page.getByRole("heading", {
      name: "External refund registration",
      exact: true,
    }),
  ).toBeVisible();

  // 登记表容器（页面上还有失败退款表，按内容挑出待登记这张）。
  const tableWrap = page
    .locator("div.overflow-auto.rounded-control.border.border-border")
    .filter({ hasText: "Job price" });
  await expect(tableWrap).toHaveCount(1);

  for (const label of ENTRY_LABELS) {
    const row = page.getByRole("row").filter({ hasText: label });
    await expect(row).toHaveCount(1);
    // 金额格：行内恰好一个含 NZ$ 的 td。
    const amountCell = row.locator("td").filter({ hasText: "NZ$" });
    await expect(amountCell).toHaveCount(1);
    // 金额内容未被裁切：nowrap 后单元格不小于内容（scrollWidth ≤ clientWidth）。
    expect(await overflowOf(amountCell)).toBeLessThanOrEqual(0);
    // 金额直接在视口内（桌面无需滚动表格）。
    await expect(amountCell).toBeInViewport();
  }

  // 表格容器自身也不横滚。
  expect(await overflowOf(tableWrap)).toBeLessThanOrEqual(0);

  return tableWrap;
}

/** 手机卡片布局（#3305）：断言每条分录的卡片里金额与「登记退款」按钮
 * 完整可见（ratio 1），页面本身（main 与外壳层）不横滚。返回卡片列表。 */
async function assertCardsVisible(page: Page): Promise<Locator> {
  // 标题断言限定在 main（外壳顶栏另有同名 h1 的页面要防 strict mode 撞两）。
  await expect(
    page.locator("main").getByRole("heading", {
      name: "External refund registration",
      exact: true,
    }),
  ).toBeVisible();

  // 卡片列表：md:hidden 的 <ul>（class 里的冒号不能直接进 CSS 选择器，
  // 用 [class~=…] 按 token 匹配），每条待登记分录一张卡。
  const cards = page.locator('ul[class~="md:hidden"] > li');
  await expect(cards).toHaveCount(3);

  for (const label of ENTRY_LABELS) {
    const card = cards.filter({ hasText: label });
    await expect(card).toHaveCount(1);
    // 金额：卡片里含 NZ$ 的加粗串（来源标签也是 font-semibold，按 NZ$
    // 再筛一次才唯一），整串都在视口内（不被裁切）。
    const amount = card.locator("span.font-semibold").filter({ hasText: "NZ$" });
    await expect(amount).toHaveCount(1);
    await amount.scrollIntoViewIfNeeded();
    await expect(amount).toBeInViewport({ ratio: 1 });
    // 「登记退款」按钮完整可见（ratio 1，#3305 验收口径）；按钮在金额
    // 下方，卡片长出视口时先滚进来再断言。
    const button = card.getByRole("button", { name: "Register refund" });
    await expect(button).toHaveCount(1);
    await button.scrollIntoViewIfNeeded();
    await expect(button).toBeInViewport({ ratio: 1 });
  }

  // 页面不横滚按 main-flow #814 的分层断言：main 与 root.tsx 的外包层都
  // 是 overflow-y-auto，x 方向也被算成 auto，溢出只在这两层内部滚，
  // document.scrollingElement 查不出来，所以两层分别断言。
  await expect
    .poll(() => overflowOf(page.locator("main")))
    .toBeLessThanOrEqual(0);
  const rootWrap = page.locator("body > div.flex.min-h-0");
  await expect.poll(() => overflowOf(rootWrap)).toBeLessThanOrEqual(0);

  return cards;
}

test("退款登记页：手机卡片金额与按钮完整可见、页面不横滚；桌面表格不横滚（#2992、#3305）", async ({
  page,
  browser,
}, testInfo) => {
  // 付款后、Grab 前取消：三条退款分录停在待登记列表。
  const job = await publishE2eJob("requester-1", JOB_TITLE);
  await cancelE2eJob("requester-1", job.id);
  await repo.createUser({
    id: "operator-2992-finance",
    phone: FINANCE_OPERATOR_PHONE,
    role: "operator",
    operatorPermission: "finance",
  });
  const refundsUrl = `/operator/jobs/${job.id}/refunds`;
  await loginSoon(page, FINANCE_OPERATOR_PHONE, refundsUrl);
  const storageState = await page.context().storageState();

  // 桌面基线（1280×800）在前，两台验收机型在后，共用同一登录态。
  for (const device of [
    { key: "desktop", viewport: { width: 1280, height: 800 }, dpr: 1 },
    ...DEVICES,
  ]) {
    const context = await browser.newContext({
      viewport: device.viewport,
      deviceScaleFactor: device.dpr,
      storageState,
    });
    try {
      const page = await context.newPage();
      await page.goto(refundsUrl);

      if (device.key === "desktop") {
        // 桌面：表格布局（#2992 基线），金额直接可见、容器不横滚。
        await assertAmountsVisible(page);
      } else {
        // 手机：卡片布局（#3305），金额与按钮完整可见，两台机型各截
        // 一张（附图）。focus 用最后一张卡片的按钮。
        const cards = await assertCardsVisible(page);
        const focus = cards
          .last()
          .getByRole("button", { name: "Register refund" });
        await takeShot(
          testInfo,
          `refund-registration-3305-${device.key}.png`,
          page,
          device.viewport,
          device.dpr,
          focus,
        );
      }
    } finally {
      await context.close();
    }
  }
});
