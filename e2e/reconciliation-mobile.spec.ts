// 对账页手机窄屏 e2e（#3340）：#1498 起对账页是四组「账本 / 对照 / 差异」
// 数据加一组「缺银行账户的待付」，全部是 DataTable；393/412 宽度下金额列
// 被裁、「差异」列要横滚才看得到。#3340 起双布局：桌面同一张 DataTable
// 包进 hidden md:block，同一批行在 md:hidden 的卡片列表里再渲染一份（每
// 行一张卡：Worker 名或「总计」做标题，账本 / 对照 / 差异按 标签 / 值 三
// 行，差异非 0 标红），任一视口只看得见一份，「差异」与金额整串直接可见。
//
// 断言（验收标准 1）：桌面基线（1280×800）表格布局照旧、手机卡片列表不可
// 见；两台验收机型（393×852 DPR 3、412×915 DPR 2.625，机型表与截图写法
// 同 refund-registration-mobile 的 DEVICES + takeShot）里卡片列表可见，
// 带「差异」行的卡片恰好覆盖四组三列数据（PENDING 至少含总计卡、PAIDOUT、
// Guarantee、Recovery），每张卡片的每个金额 dd 都整串在视口（toBeInViewport
// ratio 1，不被裁），页面本身（main 与外壳层）不横滚。表格断言不能拿到
// 手机上跑：hidden md:block 后表格 display:none，getByRole 匹配不到。
//
// 造数：不造。e2e 共用一个库，对账页读全库账本，前面的 spec 记了什么分
// 录这里照实显示——卡片数量不写死，按「含 Difference 标签的卡片 ≥ 4」这
// 个结构下限断言，逐卡遍历。页面 loader 是 requireOperator(request,
// "finance")，普通运营 403，账号必须 finance，直开对账页 URL。
import { expect, test, type Locator, type Page, type TestInfo } from "@playwright/test";

import { repo } from "./support/db";
import { pngSize } from "./support/job-map";
import { loginSoon } from "./support/login";

// 号段 +64210000345 起，不与别的 spec 共用。
const FINANCE_OPERATOR_PHONE = "+64210000345";

/** #3340 验收的两台手机（写法同 refund-registration-mobile）。 */
type Viewport = { width: number; height: number };
const DEVICES = [
  { key: "iphone15", viewport: { width: 393, height: 852 }, dpr: 3 },
  { key: "pixel8", viewport: { width: 412, height: 915 }, dpr: 2.625 },
] as const;

/** 元素的横向溢出量（scrollWidth − clientWidth，溢出为正）。 */
const overflowOf = (locator: Locator) =>
  locator.evaluate((el) => el.scrollWidth - el.clientWidth);

/** 手机视口截图（写法同 refund-registration-mobile 的 takeShot）：按机型
 * 命名存进 test-results 并挂成附件，断言尺寸是机型视口对应的物理像素。
 * focus 是最后一张卡片——页面滚动发生在 main 里（window.scrollY 恒为 0），
 * 先 scrollIntoViewIfNeeded 让它进视口再截。 */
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
  // 物理像素 = 视口 × DPR（同 refund-registration-mobile）。
  expect(size.width, name).toBe(Math.round(viewport.width * dpr));
  expect(size.height, name).toBe(Math.round(viewport.height * dpr));
  await testInfo.attach(name.replace(/\.png$/, ""), {
    path: file,
    contentType: "image/png",
  });
}

test("对账页：手机卡片「差异」与金额完整可见、页面不横滚；桌面表格布局照旧（#3340）", async ({
  page,
  browser,
}, testInfo) => {
  await repo.createUser({
    id: "operator-3340-finance",
    phone: FINANCE_OPERATOR_PHONE,
    role: "operator",
    operatorPermission: "finance",
  });
  const url = "/operator/reconciliation";
  await loginSoon(page, FINANCE_OPERATOR_PHONE, url);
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
      await page.goto(url);

      if (device.key === "desktop") {
        // 桌面：表格布局照旧——可见的表 ≥ 4（六组里缺银行账户与未结 < 0
        // 可能空着），手机卡片列表一份都不可见。
        await expect(
          page.getByRole("heading", { name: "Reconciliation", exact: true }),
        ).toBeVisible();
        const tables = page.getByRole("table");
        expect(await tables.count()).toBeGreaterThanOrEqual(4);
        const tableCount = await tables.count();
        for (let i = 0; i < tableCount; i++) {
          await expect(tables.nth(i)).toBeVisible();
        }
        await expect(page.locator('ul[class~="md:hidden"]:visible')).toHaveCount(
          0,
        );
      } else {
        // 手机：卡片列表可见、桌面表格一份都不可见。
        const cardLists = page.locator('ul[class~="md:hidden"]:visible');
        expect(await cardLists.count()).toBeGreaterThanOrEqual(3);
        await expect(page.locator("table:visible")).toHaveCount(0);

        // 三列组（账本 / 对照 / 差异）至少四张卡：PAYOUT_PENDING 至少含
        // 总计卡、PAIDOUT / Guarantee / Recovery 各一张。（不按 dt 的
        // getByRole 定位：Playwright 给 <dt> 的是 term 角色但没有
        // accessible name，按名字匹配恒为 0。）
        const cards = page.locator('ul[class~="md:hidden"] > li');
        const cardCount = await cards.count();
        expect(cardCount).toBeGreaterThanOrEqual(4);
        const diffCards = cards.filter({ hasText: "Difference" });
        expect(await diffCards.count()).toBeGreaterThanOrEqual(4);

        for (let i = 0; i < cardCount; i++) {
          const card = cards.nth(i);
          // 卡里每个金额 dd 都整串在视口（ratio 1，不被裁）：账本、对照、
          // 差异（或两列组的金额）全走这一条。
          const dds = card.locator("dd");
          const ddCount = await dds.count();
          expect(ddCount, `卡 ${i} 有金额行`).toBeGreaterThanOrEqual(1);
          for (let j = 0; j < ddCount; j++) {
            const dd = dds.nth(j);
            await dd.scrollIntoViewIfNeeded();
            await expect(dd).toBeInViewport({ ratio: 1 });
          }
          // 整卡也在视口（卡片本身不被裁）。
          await card.scrollIntoViewIfNeeded();
          await expect(card).toBeInViewport({ ratio: 1 });
        }
        // 「差异」标签与值成对：含 Difference 标签的卡里，那个标签所在的
        // 标签 / 值行（dt 的直接父 div）恰好一对 dt / dd，各自整串可见。
        const diffCardCount = await diffCards.count();
        for (let i = 0; i < diffCardCount; i++) {
          const diffRow = diffCards
            .nth(i)
            .locator("div:has(> dt)")
            .filter({ hasText: "Difference" });
          await expect(diffRow).toHaveCount(1);
          await expect(diffRow.locator("dd")).toHaveCount(1);
          const diffDt = diffRow.locator("dt");
          const diffDd = diffRow.locator("dd");
          await diffDt.scrollIntoViewIfNeeded();
          await expect(diffDt).toBeInViewport({ ratio: 1 });
          await diffDd.scrollIntoViewIfNeeded();
          await expect(diffDd).toBeInViewport({ ratio: 1 });
        }

        // 页面不横滚按 main-flow #814 的分层断言：main 与 root.tsx 的外包
        // 层都是 overflow-y-auto，x 方向也被算成 auto，溢出只在这两层内部
        // 滚，document.scrollingElement 查不出来，所以两层分别断言。
        await expect
          .poll(() => overflowOf(page.locator("main")))
          .toBeLessThanOrEqual(0);
        await expect
          .poll(() => overflowOf(page.locator("body > div.flex.min-h-0")))
          .toBeLessThanOrEqual(0);

        // 两台机型各截一张（附图），focus 用最后一张卡片。
        await takeShot(
          testInfo,
          `reconciliation-3340-${device.key}.png`,
          page,
          device.viewport,
          device.dpr,
          cards.last(),
        );
      }
    } finally {
      await context.close();
    }
  }
});
