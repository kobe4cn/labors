// 手机窄屏下两个 Requester 表格页的卡片列表 e2e（#3033，R5-16）：
// Favorites & blocks（/requester/workers）与 Organization jobs
// （/requester/organizations/:orgId/jobs）在 md 断点以下改用卡片列表、
// 页面不横向溢出；桌面 1280×800 仍是表格（写法照
// refund-registration-mobile 的 DEVICES + takeShot + overflowOf）。
//
// 造数据（support API，整场共用一个库，标题 / 组织名本场独一）：
// requester-1 发布个人单并由本用例新建的 Worker Grab，再
// repo.setRequesterMark 收藏他——名单行有 jobId（链接与撤销按钮都在）；
// seedE2eOrganization 让 requester-1 当 admin Member，以其名义发布一张
// open 的组织单。登录照 refund-registration-scenario：requester-1 整场
// 只登录一次，桌面与两台手机共用 storageState。
//
// 两种布局的可见性由 CSS 类控制、DOM 里都在：卡片断言走 li（手机），
// 表格断言走 tbody tr（桌面），可见性断言不能跨布局复用。
import { expect, test, type Locator, type Page, type TestInfo } from "@playwright/test";

import { repo } from "./support/db";
import { grab, publishE2eJob, seedE2eOrganization } from "./support/flow";
import { pngSize } from "./support/job-map";
import { loginSoon } from "./support/login";

const REQUESTER_PHONE = "+64210000001";

// 标题 / 组织名整套 e2e 唯一。
const FAV_JOB_TITLE = "E2E requester tables mobile favorite job";
const ORG_NAME = "E2E tables mobile org Ltd";
const ORG_JOB_TITLE = "E2E org jobs mobile layout job";

/** #3033 验收的两台手机（写法同 refund-registration-mobile）。 */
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
 * focus 是要展示的卡片里的操作元素，先滚进视口再截。 */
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
  // 物理像素 = 视口 × DPR。
  expect(size.width, name).toBe(Math.round(viewport.width * dpr));
  expect(size.height, name).toBe(Math.round(viewport.height * dpr));
  await testInfo.attach(name.replace(/\.png$/, ""), {
    path: file,
    contentType: "image/png",
  });
}

/** 页面（main 与 root.tsx 的外包层）不横向溢出（#3033 验收：overflow
 * ≤ 0）。两层都是 overflow-y-auto，溢出在层内滚、
 * document.scrollingElement 查不出来，所以分层断言（写法同
 * refund-registration-mobile #814）。 */
async function assertNoHorizontalOverflow(page: Page): Promise<void> {
  await expect.poll(() => overflowOf(page.locator("main"))).toBeLessThanOrEqual(0);
  const rootWrap = page.locator("body > div.flex.min-h-0");
  await expect.poll(() => overflowOf(rootWrap)).toBeLessThanOrEqual(0);
  // 页内可横滚容器也算溢出：R5-16 的症状正是表格在 DataTable 的
  // overflow-auto 外层里横滚，main 本身量不出来。
  await expect
    .poll(() =>
      page.locator("main").evaluate((m) =>
        Math.max(
          0,
          ...Array.from(m.querySelectorAll<HTMLElement>("*"))
            .filter(
              (el) =>
                el.offsetParent !== null &&
                /auto|scroll/.test(getComputedStyle(el).overflowX),
            )
            .map((el) => el.scrollWidth - el.clientWidth),
        ),
      ),
    )
    .toBeLessThanOrEqual(0);
}

test("Favorites 名单与 Organization 工单页手机窄屏：卡片列表、页面不横滚，桌面仍是表格（R5-16）", async ({
  page,
  browser,
}, testInfo) => {
  // 名单行要带 jobId（标题链接 + 撤销按钮）：一个 Worker 给 requester-1
  // 做过一张个人单，再收藏他。另建 Worker（号码 3033 没有别的用例占用）：
  // 整套 e2e 共用库，worker-1 的在途单可能已顶满档位并发上限，抢单会撞
  // concurrencyLimit（写法同 main-flow #1903 用例）。
  const favWorker = await repo.createUser({
    phone: "+64210003033",
    role: "worker",
  });
  const favJob = await publishE2eJob("requester-1", FAV_JOB_TITLE);
  await grab(favWorker.id, favJob.id);
  await repo.setRequesterMark("requester-1", favWorker.id, "favorite");
  // requester-1 当 admin Member 的 Organization，名下一张 open 的单。
  const org = await seedE2eOrganization(ORG_NAME);
  const orgJob = await publishE2eJob(org.id, ORG_JOB_TITLE);

  const favoritesUrl = "/requester/workers";
  const orgJobsUrl = `/requester/organizations/${org.id}/jobs`;
  // 底部导航按页构造：桌面与两台手机各建独立 context，定位器不能跨页复用。
  const mobileNavOn = (p: Page) =>
    p.locator('nav[aria-label="Requester mobile navigation"]');

  await loginSoon(page, REQUESTER_PHONE, favoritesUrl);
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
      const mobile = device.key !== "desktop";
      const favoritesPage = await context.newPage();

      // Favorites & blocks：手机从底部导航进入（验收标准的入口）。
      if (mobile) {
        await favoritesPage.goto("/");
        await mobileNavOn(favoritesPage)
          .locator('a[href="/requester/workers"]')
          .click();
      } else {
        await favoritesPage.goto(favoritesUrl);
      }
      await expect(
        favoritesPage.getByRole("heading", {
          level: 1,
          name: "Favorites & blocks",
        }),
      ).toBeVisible();
      // 收藏过的 Worker 恰好一条记录（DOM 里恰一个 li 卡片）。
      const favCard = favoritesPage
        .locator("li")
        .filter({ hasText: FAV_JOB_TITLE });
      await expect(favCard).toHaveCount(1);

      if (mobile) {
        // 手机：卡片布局可见、表格不可见，页面不横向溢出；卡片含类型、
        // Job 链接与可点的撤销按钮。
        const unmark = favCard.getByRole("button", { name: "Remove" });
        await expect(favCard).toBeVisible();
        await expect(
          favCard.locator(`a[href="/requester/jobs/${favJob.id}"]`),
        ).toBeVisible();
        await expect(unmark).toBeVisible();
        await expect(unmark).toBeEnabled();
        await expect(favoritesPage.locator("div.hidden.md\\:block")).not.toBeVisible();
        await expect(favoritesPage.locator("ul.md\\:hidden")).toBeVisible();
        await assertNoHorizontalOverflow(favoritesPage);
        // 撤销按钮可点：点掉后卡片消失（下个视口前补回标记）。不断言
        // 名单整体为空：共用库里 requester-1 可能还有别的用例留下的标记。
        await unmark.click();
        await expect(favCard).toHaveCount(0);
        await repo.setRequesterMark("requester-1", favWorker.id, "favorite");
        // 标记补回后重开名单页截卡片图（focus 是撤销按钮）。
        await favoritesPage.goto(favoritesUrl);
        await expect(favCard).toHaveCount(1);
        await takeShot(
          testInfo,
          `requester-favorites-3033-${device.key}.png`,
          favoritesPage,
          device.viewport,
          device.dpr,
          favCard.getByRole("button", { name: "Remove" }),
        );
      } else {
        // 桌面：仍是表格（可见、含数据行、Job 链接与撤销按钮），卡片
        // 列表不可见。
        await expect(favoritesPage.locator("div.hidden.md\\:block")).toBeVisible();
        const favRow = favoritesPage
          .locator("tbody tr")
          .filter({ hasText: FAV_JOB_TITLE });
        await expect(favRow).toBeVisible();
        await expect(
          favRow.locator(`a[href="/requester/jobs/${favJob.id}"]`),
        ).toBeVisible();
        await expect(favRow.getByRole("button", { name: "Remove" })).toBeVisible();
        await expect(favoritesPage.locator("ul.md\\:hidden")).not.toBeVisible();
        await takeShot(
          testInfo,
          `requester-favorites-3033-${device.key}.png`,
          favoritesPage,
          device.viewport,
          device.dpr,
          favRow,
        );
      }

      // Organization jobs：手机从底部导航「企业」进组织列表，再进本组织的
      // Jobs（种子里 requester-1 还有演示组织，按 orgId 精确匹配链接）。
      const orgJobsPage = await context.newPage();
      if (mobile) {
        await orgJobsPage.goto("/");
        await mobileNavOn(orgJobsPage)
          .locator('a[href="/requester/organizations"]')
          .click();
        await expect(orgJobsPage).toHaveURL(/\/requester\/organizations$/);
        await orgJobsPage
          .locator(`a[href="/requester/organizations/${org.id}/jobs"]`)
          .click();
      } else {
        await orgJobsPage.goto(orgJobsUrl);
      }
      await expect(orgJobsPage).toHaveURL(
        new RegExp(`/requester/organizations/${org.id}/jobs$`),
      );
      await expect(
        orgJobsPage.getByRole("heading", { level: 1, name: "Organization jobs" }),
      ).toBeVisible();
      const orgCard = orgJobsPage
        .locator("li")
        .filter({ hasText: ORG_JOB_TITLE });
      await expect(orgCard).toHaveCount(1);

      if (mobile) {
        // 手机：卡片布局可见、表格不可见，页面不横向溢出；卡片含标题
        // 链接、状态徽章与价格两行，标题可点进详情页。
        await expect(orgCard).toBeVisible();
        const titleLink = orgCard.locator(
          `a[href="/requester/jobs/${orgJob.id}"]`,
        );
        await expect(titleLink).toBeVisible();
        await expect(orgCard.getByText("Waiting for a worker")).toBeVisible();
        await expect(orgCard.getByText("Job price")).toBeVisible();
        await expect(orgCard.getByText("Service Fee")).toBeVisible();
        await expect(orgJobsPage.locator("div.hidden.md\\:block")).not.toBeVisible();
        await expect(orgJobsPage.locator("ul.md\\:hidden")).toBeVisible();
        await assertNoHorizontalOverflow(orgJobsPage);
        await titleLink.click();
        await expect(orgJobsPage).toHaveURL(
          new RegExp(`/requester/jobs/${orgJob.id}$`),
        );
        // 回列表页截卡片图（focus 是标题链接）。
        await orgJobsPage.goto(orgJobsUrl);
        await expect(orgCard).toHaveCount(1);
        await takeShot(
          testInfo,
          `org-jobs-3033-${device.key}.png`,
          orgJobsPage,
          device.viewport,
          device.dpr,
          orgCard.locator(`a[href="/requester/jobs/${orgJob.id}"]`),
        );
      } else {
        // 桌面：仍是表格（可见、含数据行），卡片列表不可见。
        await expect(orgJobsPage.locator("div.hidden.md\\:block")).toBeVisible();
        const orgRow = orgJobsPage
          .locator("tbody tr")
          .filter({ hasText: ORG_JOB_TITLE });
        await expect(orgRow).toBeVisible();
        await expect(
          orgRow.locator(`a[href="/requester/jobs/${orgJob.id}"]`),
        ).toBeVisible();
        await expect(orgJobsPage.locator("ul.md\\:hidden")).not.toBeVisible();
        await takeShot(
          testInfo,
          `org-jobs-3033-${device.key}.png`,
          orgJobsPage,
          device.viewport,
          device.dpr,
          orgRow,
        );
      }
    } finally {
      await context.close();
    }
  }
});
