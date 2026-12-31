// 工人端横屏可视高度（LAY-017，#3739）：手机横屏（高度不足约 500px）
// 打开抢单列表，工具行随滚动收起（app.css 的 short: 变体），内容区可视
// 高度 ≥ 视口高度的 50%。量法（吸顶改收起前 iPhone 只剩约 187px / Pixel
// 恰好压线 206px）：滚过工具行后，「真正露出列表的高度」= TabBar 顶 −
// max(标题栏底, 工具行底)——工具行若仍吸顶就吃掉一截，收起后整段都算
// 列表。竖屏（高 852/915）不触发 short:，吸顶行为由 worker-jobs-toolbar
// 的两机型用例锁住，这里不重复。
//
// 视口直接写 852×393 / 915×412（Playwright 没有 Pixel 8 横屏设备描述，
// devices["iPhone 15 landscape"] 尺寸不一致，不用）。beforeAll 造 6 张
// open Job、Worker 资料全 Category 半径 50km（写法同 worker-jobs-toolbar）；
// 账号本文件专用（号段 +642100037392 起，发码 60 秒限频，整场只登录一次）。
import { expect, test, type BrowserContext, type Page, type TestInfo } from "@playwright/test";

import { t } from "../app/i18n";
import { PRESET_CATEGORIES } from "../app/core/category";
import { EQUIPMENT_IDS } from "../app/core/equipment";
import { repo } from "./support/db";
import { pngSize } from "./support/job-map";
import { cancelE2eJob, publishE2eJob } from "./support/flow";
import { login } from "./support/login";

const WORKER = {
  id: "worker-3739",
  phone: "+642100037392",
  role: "worker" as const,
};
const REQUESTER = {
  id: "requester-3739",
  phone: "+642100037393",
  role: "requester" as const,
};

/** 票面指定的两台手机横屏（宽高对调）。 */
const DEVICES = [
  { key: "iphone15-landscape", viewport: { width: 852, height: 393 }, dpr: 3 },
  { key: "pixel8-landscape", viewport: { width: 915, height: 412 }, dpr: 2.625 },
] as const;

// 发 6 张单让列表滚得动（工具行必须能滚出视口顶）。
const JOB_COUNT = 6;
const jobTitle = (n: number) => `E2E landscape 3739 job ${n}`;

/** Worker 外壳的滚动区（页面里有两个 data-scroll-reset，外壳这层才有
    relative，写法同 worker-jobs-toolbar 的 shellScroller）。 */
const shellScroller = (page: Page) => page.locator(".relative[data-scroll-reset]");

/** 视口截图存 test-results 并挂附件，断言物理像素 = 视口 × DPR（写法同
    reconciliation-mobile 的 takeShot；不用 fullPage：它会临时拉高视口）。 */
async function takeShot(
  testInfo: TestInfo,
  name: string,
  page: Page,
  device: (typeof DEVICES)[number],
): Promise<void> {
  const file = testInfo.outputPath(name);
  await page.screenshot({ path: file });
  const size = await pngSize(file);
  expect(size.width, name).toBe(Math.round(device.viewport.width * device.dpr));
  expect(size.height, name).toBe(Math.round(device.viewport.height * device.dpr));
  await testInfo.attach(name.replace(/\.png$/, ""), {
    path: file,
    contentType: "image/png",
  });
}

test.describe.serial("工人端横屏可视高度（LAY-017）", () => {
  test.setTimeout(180_000);

  let jobIds: string[] = [];
  let storageState: Awaited<ReturnType<BrowserContext["storageState"]>>;

  test.beforeAll(async ({ browser }) => {
    // 建号查重再插（重跑不撞 users 主键，写法同 worker-jobs-toolbar）。
    if ((await repo.getUser(WORKER.id)) === undefined) {
      await repo.createUser(WORKER);
    }
    if ((await repo.getUser(REQUESTER.id)) === undefined) {
      await repo.createUser(REQUESTER);
    }
    // 常驻 Ōtāhuhu、全 Category / Equipment、半径 50：自发单都在范围内，
    // 位置行渲染、列表有卡片可滚。
    await repo.saveWorkerProfile({
      userId: WORKER.id,
      homeSuburb: "Ōtāhuhu",
      homeCity: "Auckland",
      radiusKm: 50,
      categoryIds: PRESET_CATEGORIES.map((category) => category.id),
      equipment: [...EQUIPMENT_IDS],
    });
    for (let n = 1; n <= JOB_COUNT; n += 1) {
      const job = await publishE2eJob(REQUESTER.id, jobTitle(n));
      jobIds.push(job.id);
    }
    const loginContext = await browser.newContext();
    try {
      const loginPage = await loginContext.newPage();
      await login(loginPage, WORKER.phone, "/");
      storageState = await loginContext.storageState();
    } finally {
      await loginContext.close();
    }
  });

  test.afterAll(async () => {
    for (const jobId of jobIds) {
      await cancelE2eJob(REQUESTER.id, jobId);
    }
  });

  for (const device of DEVICES) {
    test(`抢单列表横屏 ${device.viewport.width}×${device.viewport.height}：工具行随滚动收起，列表可视高度 ≥ 视口一半`, async ({
      browser,
    }, testInfo) => {
      const context = await browser.newContext({
        viewport: device.viewport,
        deviceScaleFactor: device.dpr,
        storageState,
      });
      try {
        const page = await context.newPage();
        await page.goto("/worker/jobs");
        const toolbar = page.getByTestId("jobs-toolbar");
        // 「使用当前位置」只在挂载后渲染：它出现即已水合，下面的量高才
        // 量得到最终布局（写法同 worker-jobs-toolbar）。
        await expect(
          page.getByTestId("use-current-location"),
        ).toHaveCount(1);
        await expect(toolbar).toHaveCount(1);

        // 滚到列表底：工具行要么被滚出视口顶（short: 生效，收起），要么
        // 被吸顶机制钉住（改坏/回归时）。
        await shellScroller(page).evaluate((el) => {
          el.scrollTop = el.scrollHeight;
        });

        const navLabel = t("en", "common.devUi.shells.workerNavLabel");
        const tabBar = page.getByRole("navigation", { name: navLabel });
        const header = page.locator("header");
        const tabBarBox = await tabBar.boundingBox();
        const headerBox = await header.boundingBox();
        const toolbarBox = await toolbar.boundingBox();
        expect(tabBarBox, "TabBar 量不到").not.toBeNull();
        expect(headerBox, "标题栏量不到").not.toBeNull();
        expect(toolbarBox, "工具行量不到").not.toBeNull();

        const tabBarTop = tabBarBox!.y;
        const headerBottom = headerBox!.y + headerBox!.height;
        const toolbarBottom = toolbarBox!.y + toolbarBox!.height;

        // 机制锁：滚过之后工具行必须已经收起（盒底不高过标题栏底），不能
        // 被吸顶钉在标题栏下沿。没有这条时高度断言在 Pixel 横屏改前恰好
        // 等于 50% 压线通过（206 ≥ 206），抓不住改坏。
        expect(
          toolbarBottom,
          `工具行应随滚动收起（盒底 ${toolbarBottom} 应 ≤ 标题栏底 ${headerBottom}）`,
        ).toBeLessThanOrEqual(headerBottom + 1);

        // 验收标准：真正露出列表的高度 = TabBar 顶 − max(标题栏底, 工具行
        // 底) ≥ 视口高 × 0.5。
        const visibleListHeight = tabBarTop - Math.max(headerBottom, toolbarBottom);
        const minHeight = device.viewport.height * 0.5;
        expect(
          visibleListHeight,
          `列表可视高度 ${visibleListHeight}px 应 ≥ 视口高一半 ${minHeight}px`,
        ).toBeGreaterThanOrEqual(minHeight);

        await takeShot(
          testInfo,
          `worker-3739-landscape-${device.key}.png`,
          page,
          device,
        );
      } finally {
        await context.close();
      }
    });
  }
});
