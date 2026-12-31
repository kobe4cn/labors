// 手机竖屏运营宽表（FEE-027，#3739）：iPhone 15 / Pixel 8 竖屏视口打开
// 费率页与 Category 列表——名称列与末列（撤销按钮 / 编辑入口）不横滑
// 就在视口内：页面（document 与滚动容器层）不横向溢出，待生效排期表开
// stickyLastColumn 后撤销按钮固定在右（Category 列表 #3645 起已开，
// 这里照同一口径锁住），每页面每机型留截图。
//
// 账号本文件专用（号段 +642100037391 起，发码 60 秒 / 号码限频，整场只
// 登录一次）：费率排期只有 finance 能看（ADR 0006，operator-2 是 general
// 会 403）。待生效排期用 repo.appendFeeRateSchedule 直写（生效时刻放在
// 将来，撤销按钮才渲染）；排期只追加，afterAll resetFeeRateSchedules
// 清掉只留 initial，不给后面的 spec 留待生效行。
import { expect, test, type BrowserContext, type Locator, type Page, type TestInfo } from "@playwright/test";

import { resetFeeRateSchedules } from "../scripts/reuse-db";
import { pool, repo } from "./support/db";
import { pngSize } from "./support/job-map";
import { login } from "./support/login";
import { assertNoHorizontalOverflow } from "./support/overflow";
import { fullPageScreenshot } from "./support/screenshot";

const FINANCE_OPERATOR = {
  id: "operator-3739-finance",
  phone: "+642100037391",
  role: "operator",
  operatorPermission: "finance",
} as const;

/** 票面指定的两台手机竖屏（写法同 fee-rates-scenario）。 */
const DEVICES = [
  { key: "iphone15", viewport: { width: 393, height: 852 }, dpr: 3 },
  { key: "pixel8", viewport: { width: 412, height: 915 }, dpr: 2.625 },
] as const;

const FEE_RATES = "/operator/fee-rates";
const CATEGORIES = "/operator/categories";

/** 费率页按 h2 标题定位的卡片（写法同 fee-rates-scenario 的 cardOf）。 */
function cardOf(page: Page, title: string) {
  return page.locator("main div.rounded-card").filter({
    has: page.getByRole("heading", { level: 2, name: title, exact: true }),
  });
}

/** 盒子完整落在视口宽度内（左缘 ≥ 0 且右缘 ≤ 视口宽）：不横滑就能看到。 */
function expectBoxWithinViewportWidth(
  box: { x: number; width: number } | null,
  viewportWidth: number,
  label: string,
): void {
  expect(box, `${label}量不到`).not.toBeNull();
  expect(box!.x, `${label}左缘应在视口内`).toBeGreaterThanOrEqual(0);
  expect(
    box!.x + box!.width,
    `${label}右缘 ${box!.x + box!.width} 应 ≤ 视口宽 ${viewportWidth}`,
  ).toBeLessThanOrEqual(viewportWidth);
}

/** 首列表头唯一且完整落在视口宽度内。 */
async function expectFirstColumnHeaderInViewport(
  table: Locator,
  headerName: string,
  viewportWidth: number,
): Promise<void> {
  const th = table.getByRole("columnheader").filter({
    hasText: headerName,
  });
  await expect(th, "首列表头应恰好一个").toHaveCount(1);
  await expect(th).toBeVisible();
  expectBoxWithinViewportWidth(
    await th.boundingBox(),
    viewportWidth,
    `首列表头「${headerName}」`,
  );
}

/** 整页截图存 test-results（写法同 fee-rates-scenario 的 expectPngSize：
    宽 = 视口 × DPR，高 ≥ 视口 × DPR）。 */
async function takeShot(
  testInfo: TestInfo,
  name: string,
  page: Page,
  device: (typeof DEVICES)[number],
): Promise<void> {
  const file = testInfo.outputPath(name);
  await fullPageScreenshot(page, file);
  const size = await pngSize(file);
  expect(size.width, name).toBe(Math.round(device.viewport.width * device.dpr));
  expect(size.height, name).toBeGreaterThanOrEqual(
    Math.round(device.viewport.height * device.dpr),
  );
  await testInfo.attach(name.replace(/\.png$/, ""), {
    path: file,
    contentType: "image/png",
  });
}

test.describe.serial("手机竖屏运营宽表（FEE-027）", () => {
  test.setTimeout(180_000);

  let storageState: Awaited<ReturnType<BrowserContext["storageState"]>>;

  test.beforeAll(async ({ browser }) => {
    // 开场清到只留 initial（不依赖前面 spec 残留的待生效行），再直写一条
    // 1 小时后生效的排期：待生效表恰一行、撤销按钮恰好一个。绕过表单是
    // 刻意的：这里只测布局，排期表单的行为 fee-rates-scenario 已覆盖。
    await resetFeeRateSchedules(pool);
    if ((await repo.getUser(FINANCE_OPERATOR.id)) === undefined) {
      await repo.createUser(FINANCE_OPERATOR);
    }
    await repo.appendFeeRateSchedule({
      effectiveFrom: new Date(Date.now() + 3_600_000),
      rates: {
        serviceFee: { bps: 600, fixed: 0 },
        paymentFee: { bps: 270, fixed: 30 },
      },
      createdBy: FINANCE_OPERATOR.id,
      createdAt: new Date(),
    });
    const loginContext = await browser.newContext();
    try {
      const loginPage = await loginContext.newPage();
      await login(loginPage, FINANCE_OPERATOR.phone, FEE_RATES);
      storageState = await loginContext.storageState();
    } finally {
      await loginContext.close();
    }
  });

  test.afterAll(async () => {
    // 本文件追加的待生效行清掉，只留迁移写入的 initial（排期只追加，
    // 放 finally：用例失败也要清，别给别的 spec 留一条会生效的排期）。
    await resetFeeRateSchedules(pool);
  });

  for (const device of DEVICES) {
    test(`费率页与 Category 列表 ${device.viewport.width}×${device.viewport.height}：名称列与操作列都在视口内、页面不横滚`, async ({
      browser,
    }, testInfo) => {
      const context = await browser.newContext({
        viewport: device.viewport,
        deviceScaleFactor: device.dpr,
        storageState,
      });
      try {
        const page = await context.newPage();

        // 费率页：待生效排期表（首列「Effective from」吸左、撤销按钮吸右）
        // 与页面本身都不横滚。
        await page.goto(FEE_RATES);
        const pendingCard = cardOf(page, "Scheduled, not yet effective");
        const pendingTable = pendingCard.getByRole("table");
        await expect(pendingTable).toHaveCount(1);
        // 前提：待生效表恰一行、撤销按钮恰好一个（beforeAll 造的那条），
        // 没有它这条用例只量到空表、不空过的前提就不成立。
        const revoke = pendingCard.getByRole("button", {
          name: "Revoke",
          exact: true,
        });
        await expect(revoke, "待生效行应有一个撤销按钮").toHaveCount(1);
        await expectFirstColumnHeaderInViewport(
          pendingTable,
          "Effective from",
          device.viewport.width,
        );
        await expect(revoke).toBeVisible();
        expectBoxWithinViewportWidth(
          await revoke.boundingBox(),
          device.viewport.width,
          "撤销按钮（末列）",
        );
        await assertNoHorizontalOverflow(page);
        await takeShot(
          testInfo,
          `operator-3739-fee-rates-${device.key}.png`,
          page,
          device,
        );

        // Category 列表（#3645 起已开 stickyLastColumn）：名称列吸左、
        // 每一行的编辑入口吸右，页面不横滚。
        await page.goto(CATEGORIES);
        const table = page.getByRole("main").getByRole("table");
        await expect(table).toHaveCount(1);
        const editLinks = page
          .getByRole("main")
          .getByRole("link", { name: "Edit", exact: true });
        // 预置类目 15 个，每行一个编辑入口（种子库不清 categories）。
        await expect(editLinks.first()).toBeVisible();
        await expectFirstColumnHeaderInViewport(
          table,
          "Category",
          device.viewport.width,
        );
        const actionsTh = table
          .getByRole("columnheader")
          .filter({ hasText: "Actions" });
        await expect(actionsTh, "末列表头应恰好一个").toHaveCount(1);
        expectBoxWithinViewportWidth(
          await actionsTh.boundingBox(),
          device.viewport.width,
          "末列表头「Actions」",
        );
        const editCount = await editLinks.count();
        expect(editCount, "应有编辑入口可量").toBeGreaterThanOrEqual(1);
        for (let i = 0; i < editCount; i++) {
          expectBoxWithinViewportWidth(
            await editLinks.nth(i).boundingBox(),
            device.viewport.width,
            `编辑入口 #${i + 1}`,
          );
        }
        await assertNoHorizontalOverflow(page);
        await takeShot(
          testInfo,
          `operator-3739-categories-${device.key}.png`,
          page,
          device,
        );
      } finally {
        await context.close();
      }
    });
  }
});
