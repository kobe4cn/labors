// 退款登记页手机窄屏 e2e（#2992）：#2991 审核发现登记页在手机窄屏下金额
// 列被截断。修法照 #814：金额内容不折行，溢出交给 DataTable 自己的
// overflow-auto 容器横滚。本 spec 断言 #2992 验收的两台手机（393×852
// DPR 3、412×915 DPR 2.625，机型表与截图写法同 refund-notification 的
// DEVICES + takeShot）下每行金额单元格未被裁切、金额能滚进视口，页面
// 本身（main 与外壳层）不横向滚动；桌面 1280×800 下表格容器不横滚、
// 金额可见（布局与改前一致）。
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
 * 最后一条分录的金额格——页面滚动发生在表格容器与 main 里
 * （window.scrollY 恒为 0），先 scrollIntoViewIfNeeded 让金额进视口再截，
 * 免得首列 sticky 与右侧渐隐把它盖住。 */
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

/** 在当前视口断言登记页金额不截断（#2992）：每条待登记分录的金额格存在
 * 且唯一、未被裁切（scrollWidth ≤ clientWidth），滚进视口——表格容器溢出
 * 时可横向滚动，金额始终能完整出现在视口里；页面本身（main 与外壳层）
 * 不横滚，溢出只发生在 DataTable 自己的容器里。返回登记表容器。 */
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
    // 首列 sticky 与右侧渐隐都可能盖住金额：滚到金额再断言在视口内。
    await amountCell.scrollIntoViewIfNeeded();
    await expect(amountCell).toBeInViewport();
  }

  // 页面不横滚按 main-flow #814 的分层断言：main 与 root.tsx 的外包层都
  // 是 overflow-y-auto，x 方向也被算成 auto，溢出只在这两层内部滚，
  // document.scrollingElement 查不出来，所以两层分别断言。
  await expect
    .poll(() => overflowOf(page.locator("main")))
    .toBeLessThanOrEqual(0);
  const rootWrap = page.locator("body > div.flex.min-h-0");
  await expect.poll(() => overflowOf(rootWrap)).toBeLessThanOrEqual(0);

  return tableWrap;
}

test("退款登记页手机窄屏：金额不被裁切、页面不横滚，桌面布局不变（#2992）", async ({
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
      const tableWrap = await assertAmountsVisible(page);

      if (device.key === "desktop") {
        // 桌面：表格容器无横向溢出（≤ 0），金额直接可见。
        expect(await overflowOf(tableWrap)).toBeLessThanOrEqual(0);
      } else {
        // 手机：表格在自身容器内横滚（容器可滚、金额已滚进视口），
        // 两台机型各截一张（验收标准要求附图）。
        expect(await overflowOf(tableWrap)).toBeGreaterThan(0);
        const focus = page
          .getByRole("row")
          .filter({ hasText: "Payment Fee" })
          .locator("td")
          .filter({ hasText: "NZ$" });
        await takeShot(
          testInfo,
          `refund-registration-2992-${device.key}.png`,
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
