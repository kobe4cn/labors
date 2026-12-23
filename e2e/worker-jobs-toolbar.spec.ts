// 抢单页工具条两行布局 e2e（#2628，父票 #2621 拆 3/4）：位置行（#2626）
// 与工具行（#2627）排成紧凑两行——
// 1. 两行各自单行（boundingBox 高度 ≤ 52px），中英文在 iPhone 15（393×852）
//    与 Pixel 8（412×915）都不换行、页面无横向滚动；
// 2. 可点元素（位置行按钮、分段切换两项、排序下拉）触控区 ≥ 44×44；
// 3. 列表滚动后工具行吸顶：贴在顶栏下沿、顶栏完整可见、工具行留在视口内；
// 4. 地图视图工具行不被地图盖住（elementFromPoint 命中工具行自身），
//    地图容器（e2e 固定配了假底图 key）或降级提示恰好出现一种。
// 没配 key 的降级分支 e2e 走不到（run.ts 固定配 LINZ_BASEMAPS_API_KEY，
// 同 main-flow 的口径），由 app/routes/worker.jobs.render.test.tsx 覆盖。
//
// 瓦片请求拦下回 1×1 PNG（不访问外网，写法同 worker-jobs-map.spec）。
// 账号本文件专用（worker-2628 / requester-2628，号段 +6421002628x），不碰
// 种子 worker-1。发码 60 秒限频：beforeAll 只登录一次，每条用例新开
// context 复用 storageState。语言走真实的 /lang action（users.lang 全账号
// 共享），每条用例开头都显式切到自己要的语言，互不依赖收尾状态。
import { expect, test, type BrowserContext, type Page } from "@playwright/test";

import { PRESET_CATEGORIES } from "../app/core/category";
import { EQUIPMENT_IDS } from "../app/core/equipment";
import { t, type Lang } from "../app/i18n";
import { repo } from "./support/db";
import { cancelE2eJob, publishE2eJob } from "./support/flow";
import { TILE_PATTERN, TILE_PNG } from "./support/job-map";
import { switchLang } from "./support/lang";
import { login } from "./support/login";
import { clickNav, forbidDirectNavigation } from "./support/navigation";

const WORKER = {
  id: "worker-2628",
  phone: "+64210026281",
  role: "worker" as const,
};
const REQUESTER = {
  id: "requester-2628",
  phone: "+64210026282",
  role: "requester" as const,
};

// 票面指定的两种真机视口（同 worker-jobs-home-location.spec.ts）。
const DEVICES = [
  { key: "iphone15", label: "iPhone 15", viewport: { width: 393, height: 852 } },
  { key: "pixel8", label: "Pixel 8", viewport: { width: 412, height: 915 } },
] as const;
const LANGS: readonly Lang[] = ["en", "zh-CN"];

// 发 6 张单让列表可滚动（吸顶用例要滚得动）。
const JOB_COUNT = 6;
const jobTitle = (n: number) => `E2E toolbar 2628 job ${n}`;

let jobIds: string[] = [];
let storageState: Awaited<ReturnType<BrowserContext["storageState"]>>;

/** 单行高度上限：行内控件 min-h-11（44px），留 8px 余量到 52。 */
const SINGLE_LINE_MAX = 52;
/** 外壳顶栏高度（shell-worker 的 h-14 = 56px）。 */
const HEADER_HEIGHT = 56;

// Worker 外壳的滚动区（shell-worker 的 px-4 py-4 + relative）。页面里有两
// 个 data-scroll-reset（root 布局还包了一层，#160），外壳这层才有 relative。
const shellScroller = (page: Page) =>
  page.locator(".relative[data-scroll-reset]");

/** 无横向滚动：html 的 scrollWidth 不超过 clientWidth（等价无横向滚动条）。 */
const noHorizontalScroll = (page: Page) =>
  page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
  }));

/** 元素触控区 ≥ 44×44。 */
async function assertTouchTarget(locator: ReturnType<Page["getByTestId"]> | ReturnType<Page["getByRole"]>): Promise<void> {
  const box = await locator.boundingBox();
  expect(box).not.toBeNull();
  expect(box!.width).toBeGreaterThanOrEqual(44);
  expect(box!.height).toBeGreaterThanOrEqual(44);
}

/** 视口截图存 test-results 并挂附件（不用 fullPage：会临时拉高视口）。 */
async function takeShot(
  testInfo: import("@playwright/test").TestInfo,
  name: string,
  page: Page,
): Promise<void> {
  const file = testInfo.outputPath(name);
  await page.screenshot({ path: file });
  await testInfo.attach(name.replace(/\.png$/, ""), {
    path: file,
    contentType: "image/png",
  });
}

test.describe.configure({ mode: "serial" });

test.beforeAll(async ({ browser }) => {
  // 建号查重再插：超时重跑 beforeAll 会撞 users 主键（写法同 #2466）。
  if ((await repo.getUser(WORKER.id)) === undefined) {
    await repo.createUser(WORKER);
  }
  if ((await repo.getUser(REQUESTER.id)) === undefined) {
    await repo.createUser(REQUESTER);
  }
  // 常驻 Ōtāhuhu、全 Category / Equipment、半径 50：自发单都在范围内，
  // 位置行（rows.length > 0 且有常驻区域）才渲染。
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
  for (const lang of LANGS) {
    test(`工具条两行布局（${device.label} ${device.viewport.width}×${device.viewport.height}，${lang}）：单行、触控区、吸顶、地图不盖工具行（#2628）`, async ({ browser }, testInfo) => {
      const context = await browser.newContext({
        viewport: device.viewport,
        storageState,
      });
      // 底图瓦片拦下回 1×1 PNG（不访问外网；地图分支由 run.ts 的假 key
      // 打开，Leaflet 照常初始化、z-index 层叠照常存在）。
      await context.route(TILE_PATTERN, async (route) => {
        await route.fulfill({
          status: 200,
          contentType: "image/png",
          body: TILE_PNG,
        });
      });
      const page = await context.newPage();
      try {
        await page.goto("/");
        // 语言全账号共享（users.lang）：无条件切到本用例的语言，不被上一
        // 条用例（可能切过 zh）残留的语言影响。
        await switchLang(page, lang, "/");
        forbidDirectNavigation(page);
        const text = {
          nav: new RegExp(t(lang, "common.devUi.shells.workerNavLabel")),
          jobsItem: new RegExp(`^${t(lang, "common.nav.worker.jobs")}$`),
          list: t(lang, "worker.jobs.view.list"),
          map: t(lang, "worker.jobs.view.map"),
        };

        // Scenario 入口：底部导航进「抢单」（走通检查只点导航，goto 已在
        // forbid 之前做完）。
        await clickNav(page, text.nav, text.jobsItem);
        await expect(page).toHaveURL(/\/worker\/jobs$/);

        const locationRow = page.getByTestId("location-row");
        const toolbar = page.getByTestId("jobs-toolbar");
        // 「使用当前位置」只在挂载后渲染（#2626）：它出现即已水合，
        // 下面的量高才量得到最终布局。
        await expect(locationRow.getByTestId("use-current-location")).toHaveCount(1);
        await expect(toolbar).toHaveCount(1);

        // 1. 两行各自单行（e2e 量高度；验收标准 1）。
        for (const [name, row] of [
          ["位置行", locationRow],
          ["工具行", toolbar],
        ] as const) {
          const box = await row.boundingBox();
          expect(box).not.toBeNull();
          expect(
            box!.height,
            `${name} 应单行（≤ ${SINGLE_LINE_MAX}px）`,
          ).toBeLessThanOrEqual(SINGLE_LINE_MAX);
        }
        // 无横向滚动（en / zh、两种视口都量；列表视图）。
        {
          const { scrollWidth, clientWidth } = await noHorizontalScroll(page);
          expect(scrollWidth).toBeLessThanOrEqual(clientWidth);
        }

        // 2. 可点元素 ≥ 44×44（验收标准 2）：位置行按钮、分段切换两项、
        //    排序下拉逐个量。
        const viewNav = page.getByRole("navigation", {
          name: t(lang, "worker.jobs.view.label"),
          exact: true,
        });
        const listLink = viewNav.getByRole("link", { name: text.list, exact: true });
        const mapLink = viewNav.getByRole("link", { name: text.map, exact: true });
        const sortSelect = page.getByRole("combobox", {
          name: t(lang, "worker.jobs.sort.compactLabel"),
          exact: true,
        });
        await assertTouchTarget(
          locationRow.getByTestId("use-current-location"),
        );
        await assertTouchTarget(listLink);
        await assertTouchTarget(mapLink);
        await assertTouchTarget(sortSelect);

        // 3. 吸顶（验收标准 3 的滚动一半）：滚到底后工具行贴在顶栏下沿
        //    （y 等于顶栏底边，不高过也不留缝）、仍在视口内，顶栏自身原位完整可见。顶栏上方
        //    还有 root 布局的语言条，坐标只用相对关系断言，不写死绝对值。
        await shellScroller(page).evaluate((el) => {
          el.scrollTop = el.scrollHeight;
        });
        const header = page.locator("header");
        const headerBox = await header.boundingBox();
        const toolbarBox = await toolbar.boundingBox();
        expect(headerBox).not.toBeNull();
        expect(toolbarBox).not.toBeNull();
        expect(headerBox!.y).toBeGreaterThanOrEqual(0);
        expect(headerBox!.y + headerBox!.height).toBeLessThanOrEqual(
          device.viewport.height,
        );
        expect(headerBox!.height).toBe(HEADER_HEIGHT);
        expect(
          toolbarBox!.y,
          "工具行吸顶后不得高过顶栏底边（遮顶栏）",
        ).toBeGreaterThanOrEqual(headerBox!.y + headerBox!.height);
        expect(
          toolbarBox!.y,
          "工具行吸顶后贴住顶栏底边，不留滚动区 py-4 的 16px 缝",
        ).toBeLessThanOrEqual(headerBox!.y + headerBox!.height + 1);
        expect(
          toolbarBox!.y + toolbarBox!.height,
          "工具行吸顶后仍在视口内",
        ).toBeLessThanOrEqual(device.viewport.height);
        await takeShot(testInfo, `worker-2628-toolbar-${device.key}-${lang}-list.png`, page);

        // 4. 地图视图（验收标准 3 的另一半）：切到地图，工具行中心点
        //    elementFromPoint 命中工具行自身或其子元素（不被 Leaflet 图层
        //    / 署名层盖住）；地图容器（配了假 key）或降级提示恰好一种。
        await mapLink.click();
        await expect(page).toHaveURL(/\/worker\/jobs\?view=map$/);
        await expect(mapLink).toHaveAttribute("aria-current", "page");
        const frame = page.getByTestId("job-map");
        const unavailable = page.getByTestId("job-map-unavailable");
        await expect(frame.or(unavailable)).toHaveCount(1);
        // e2e 固定配了假底图 key，走地图容器分支；瓦片已拦下，Leaflet
        // 容器可见即可判层叠（pane 元素不依赖瓦片加载完）。
        await expect(frame.locator(".leaflet-container")).toBeVisible();
        await expect(unavailable).toHaveCount(0);
        {
          const { scrollWidth, clientWidth } = await noHorizontalScroll(page);
          expect(scrollWidth).toBeLessThanOrEqual(clientWidth);
        }
        const mapToolbarBox = await toolbar.boundingBox();
        expect(mapToolbarBox).not.toBeNull();
        const covered = await page.evaluate(({ x, y }) => {
          const el = document.elementFromPoint(x, y);
          const tb = document.querySelector('[data-testid="jobs-toolbar"]');
          return el === null || tb === null || !tb.contains(el);
        }, {
          x: mapToolbarBox!.x + mapToolbarBox!.width / 2,
          y: mapToolbarBox!.y + mapToolbarBox!.height / 2,
        });
        expect(covered, "工具行中心点被别的元素盖住").toBe(false);
        // 地图框高度（浏览器验收）：calc 要把 root 布局的语言条也扣掉，
        // 一进地图视图（不滚动）地图框底边就在滚动区底边（TabBar 上沿）
        // 之上，缩放按钮和署名不用滚就看得到。前面列表滚到了底，切视图只
        // 改查询参数、滚动区不归零，先滚回顶再量。
        {
          await shellScroller(page).evaluate((el) => {
            el.scrollTop = 0;
          });
          const frameBox = await frame.boundingBox();
          const scrollerBox = await shellScroller(page).boundingBox();
          expect(frameBox).not.toBeNull();
          expect(scrollerBox).not.toBeNull();
          expect(
            frameBox!.y + frameBox!.height,
            "地图框底边超出滚动区（被 TabBar 盖住）",
          ).toBeLessThanOrEqual(scrollerBox!.y + scrollerBox!.height);
        }
        await takeShot(testInfo, `worker-2628-toolbar-${device.key}-${lang}-map.png`, page);

        // 5. 地图视图滚到底（浏览器验收补充）：窄窗口（min-h-80 兜底）或
        //    有提示时地图框可能比滚动区剩余高度高，滚动后工具行吸顶压在地图框上方——左、中、右三点
        //    elementFromPoint 都命中工具行（地图框 isolate 后 Leaflet 图层与
        //    署名层 z-[1000] 越不过 z-[1100] 的工具行）。
        await shellScroller(page).evaluate((el) => {
          el.scrollTop = el.scrollHeight;
        });
        const stuckHeaderBox = await header.boundingBox();
        const stuckToolbarBox = await toolbar.boundingBox();
        expect(stuckHeaderBox).not.toBeNull();
        expect(stuckToolbarBox).not.toBeNull();
        expect(stuckToolbarBox!.y).toBeGreaterThanOrEqual(
          stuckHeaderBox!.y + stuckHeaderBox!.height,
        );
        const hits = await page.evaluate(({ x, y, width }) => {
          const tb = document.querySelector('[data-testid="jobs-toolbar"]');
          return [0.1, 0.5, 0.9].map((f) => {
            const el = document.elementFromPoint(x + width * f, y);
            return el !== null && tb !== null && tb.contains(el);
          });
        }, {
          x: stuckToolbarBox!.x,
          y: stuckToolbarBox!.y + stuckToolbarBox!.height / 2,
          width: stuckToolbarBox!.width,
        });
        expect(hits, "地图视图滚动后工具行被地图盖住").toEqual([true, true, true]);
        await takeShot(testInfo, `worker-2628-toolbar-${device.key}-${lang}-map-scrolled.png`, page);
      } finally {
        await context.close();
      }
    });
  }
}
