// 抢单页地图大类标注：场景 e2e、两机型中英截图（#2726，父票 #2633 拆
// 3/3）。不改页面代码，只断言与截图：
//
// 1. 场景（照 #2633 ## Scenario）：自建 worker 登录后从底部导航进入可抢
//    列表、切「地图」（/worker/jobs?view=map）——测试库造数出两个不同
//    大类的单类点（Onehunga 2 张 general-repair → repairInstall，角标
//    2；Mount Roskill 1 张 house-cleaning → cleaning，无角标）和一个多
//    大类混合点（Glen Innes delivery + house-cleaning + gardening →
//    mixed：总数 3，色点按归类表顺序 movingDelivery / cleaning /
//    outdoor）；图例 5 项两两不重叠、都在地图框内；点开混合点，弹出卡
//    片 3 张工单前各有一个对应大类图标。
// 2. 截图：iPhone 15（393×852，DPR 3）与 Pixel 8（412×915，DPR 2.625）
//    × en / zh-CN × 地图视图 / 弹出卡片共 8 张，文件名
//    2633-after-<机型>-<语言>-<map|popup>.png（挂附件；交付时复制进
//    docs/baselines/，README 那一节写 spec 名与复现命令）。
//
// 瓦片请求拦下回 1×1 PNG（不访问外网，写法同 worker-jobs-toolbar-scenario；
// 地图分支由 run.ts 的假 key 打开）。自建账号 worker-2726 /
// requester-2726，不用 worker-1：users.lang 全账号共享，worker-1 的语言
// 被 main-flow 等别的 spec 共用；本文件每个用例开头显式切到自己要的
// 语言。发码 60 秒限频：beforeAll 只登录一次，各用例新开 context 复用
// storageState。三组 suburb（Onehunga / Mount Roskill / Glen Innes）e2e 里
// 没人用过，且都在 nz-suburbs.data.ts 里查得到（查不到的单进「未上图」
// 区）；不用 Mount Wellington（别的 spec 在那里留了开放单），也不用离它
// 只有约 2.4 km 的 Panmure：11 级下两地不到 44 px，会被并成一个合并点
// （#2737）。Glen Innes 离 Mount Wellington 约 4.7 km。
import { mkdirSync } from "node:fs";
import { join } from "node:path";

import {
  expect,
  type BrowserContext,
  type Locator,
  type Page,
  type TestInfo,
  test,
} from "@playwright/test";

import { PRESET_CATEGORIES } from "../app/core/category";
import { EQUIPMENT_IDS } from "../app/core/equipment";
import { t, type Lang } from "../app/i18n";
import {
  CATEGORY_GROUPS,
  groupStyle,
  type GroupKey,
} from "../app/worker/category-group";
import { repo } from "./support/db";
import { cancelE2eJob, publishE2eJobInWindow } from "./support/flow";
import {
  clustersOverlap,
  pngSize,
  TILE_PATTERN,
  TILE_PNG,
  waitForMapIdle,
} from "./support/job-map";
import { switchLang } from "./support/lang";
import { login } from "./support/login";
import { clickNav } from "./support/navigation";

const WORKER = {
  id: "worker-2726",
  phone: "+64212726001",
  role: "worker" as const,
};
const REQUESTER = {
  id: "requester-2726",
  phone: "+64212726002",
  role: "requester" as const,
};

// 票面指定的两种真机（同 worker-jobs-toolbar-scenario 的 DEVICES）。
const DEVICES = [
  {
    key: "iphone15",
    label: "iPhone 15",
    viewport: { width: 393, height: 852 },
    dpr: 3,
  },
  {
    key: "pixel8",
    label: "Pixel 8",
    viewport: { width: 412, height: 915 },
    dpr: 2.625,
  },
] as const;
const LANGS: readonly Lang[] = ["en", "zh-CN"];

/** 地图视图截图前放大到的缩放级别：两机型初始视野（iPhone 15 9 级、
 *  Pixel 8 10 级）下 Onehunga / Mount Roskill / Glen Innes 三个标注互相
 *  盖住，11 级时两两分开且都还在地图框里（见 docs/baselines/README.md）。 */
const MAP_SHOT_ZOOM = 11;

// 造数（票面 ## What to build：至少两个不同大类的单类点 + 一个多大类混
// 合点）。delivery 的送达字段由 publishMainFlowJob 按 Category 自动带上。
const JOBS: readonly {
  title: string;
  categoryId: string;
  suburb: string;
}[] = [
  { title: "E2E 2726 Onehunga repair A", categoryId: "general-repair", suburb: "Onehunga" },
  { title: "E2E 2726 Onehunga repair B", categoryId: "general-repair", suburb: "Onehunga" },
  { title: "E2E 2726 Mount Roskill cleaning", categoryId: "house-cleaning", suburb: "Mount Roskill" },
  { title: "E2E 2726 Glen Innes delivery", categoryId: "delivery", suburb: "Glen Innes" },
  { title: "E2E 2726 Glen Innes cleaning", categoryId: "house-cleaning", suburb: "Glen Innes" },
  { title: "E2E 2726 Glen Innes gardening", categoryId: "gardening", suburb: "Glen Innes" },
];
const CITY = "Auckland";

let storageState: Awaited<
  ReturnType<import("@playwright/test").BrowserContext["storageState"]>
>;
// 逐张 push：beforeAll 中途失败时已发出的单也能在 afterAll 取消掉。
const publishedJobs: { id: string; suburb: string }[] = [];

test.beforeAll(async ({ browser }) => {
  // 建号查重再插：超时重跑 beforeAll 会撞 users 主键（写法同 #2498）。
  if ((await repo.getUser(WORKER.id)) === undefined) {
    await repo.createUser(WORKER);
  }
  if ((await repo.getUser(REQUESTER.id)) === undefined) {
    await repo.createUser(REQUESTER);
  }
  // 常驻 Ōtāhuhu、全 Category / Equipment、半径 50（写法同
  // worker-jobs-map-entry）：六张单都在列表与地图上（半径只画圈不筛单）。
  await repo.saveWorkerProfile({
    userId: WORKER.id,
    homeSuburb: "Ōtāhuhu",
    homeCity: "Auckland",
    radiusKm: 50,
    categoryIds: PRESET_CATEGORIES.map((category) => category.id),
    equipment: [...EQUIPMENT_IDS],
  });
  // 抢单页分页后（#3089，一页 30 张，默认按开始时间）：publishE2eJob 的
  // 开始时间是「明天 + 发布序号 × 3 小时」，跑到本文件时共用库里早发的单
  // 已超过一页，六张单会被挤出第 1 页，列表与地图（同页）就凑不齐。这里
  // 改发开始时间在约 1 小时后的单（每张错开 1 分钟、各 2 小时），排到
  // 第 1 页；时间窗与地图 / 图例断言无关，本文件也不 Grab。
  const firstStart = Date.now() + 60 * 60 * 1000;
  for (const [index, job] of JOBS.entries()) {
    const start = new Date(firstStart + index * 60 * 1000);
    const published = await publishE2eJobInWindow(
      REQUESTER.id,
      job.title,
      job.categoryId,
      { start, end: new Date(start.getTime() + 2 * 60 * 60 * 1000) },
      { suburb: job.suburb, city: CITY },
    );
    publishedJobs.push({ id: published.id, suburb: job.suburb });
  }
  const loginContext = await browser.newContext();
  try {
    const loginPage = await loginContext.newPage();
    await login(loginPage, WORKER.phone, "/");
    storageState = await loginContext.storageState();
  } finally {
    await loginContext.close();
  }
  // 截图落 test-results/baselines/（Playwright 会清各用例自己的输出目录，
  // 这个目录在 outputDir 根下、跑完还在，交付时复制进 docs/baselines/）。
  mkdirSync(join("test-results", "baselines"), { recursive: true });
});

test.afterAll(async () => {
  // beforeAll 中途失败时可能只发了一部分：能取消多少取消多少（写法同
  // worker-jobs-map-entry）。
  for (const published of publishedJobs) {
    try {
      const job = await repo.getJob(published.id);
      if (job?.status === "open") {
        await cancelE2eJob(REQUESTER.id, published.id);
      }
    } catch (error) {
      console.error(`还原 Job 失败：${String(error)}`);
    }
  }
});

/** 拦底图瓦片回 1×1 PNG（不访问外网）。 */
async function stubTiles(context: BrowserContext): Promise<void> {
  await context.route(TILE_PATTERN, async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "image/png",
      body: TILE_PNG,
    });
  });
}

/** 父票表格配色 hex → getComputedStyle 读到的 rgb()。 */
const hexToRgb = (hex: string): string => {
  const n = Number.parseInt(hex.slice(1), 16);
  return `rgb(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255})`;
};

/** 大类名（en / zh 与页面同一字典）。 */
const groupName = (lang: Lang, key: GroupKey): string =>
  t(lang, `worker.jobs.map.group.${key}`);

/** 标注 aria-label（与 category-group.ts 的 markerAriaLabel 同一份模板）。 */
function markerLabel(
  lang: Lang,
  count: number,
  suburb: string,
  groups: readonly GroupKey[],
): string {
  const names = groups
    .map((key) => groupName(lang, key))
    .join(t(lang, "worker.jobs.map.groupSeparator"));
  const key =
    count === 1
      ? "worker.jobs.map.markerLabelOne"
      : "worker.jobs.map.markerLabel";
  return t(lang, key)
    .split("{count}")
    .join(String(count))
    .split("{area}")
    .join(`${suburb}, ${CITY}`)
    .split("{groups}")
    .join(names);
}

/** 按 aria-label 定位标注，限定在 .leaflet-marker-icon 下：图例项也带
 *  data-category-group。 */
function markerByLabel(
  page: Page,
  frame: Locator,
  label: string,
): Locator {
  return frame.locator(".leaflet-marker-icon").filter({
    has: page.getByRole("img", { name: label, exact: true }),
  });
}

/** 单类标注断言：唯一、data-category-group、图钉颜色与图标、数量角标。 */
async function assertSingleMarker(
  page: Page,
  frame: Locator,
  label: string,
  groupKey: GroupKey,
  badge: number | null,
): Promise<void> {
  const marker = markerByLabel(page, frame, label);
  await expect(marker, label).toHaveCount(1);
  const root = marker.locator("[data-category-group]");
  await expect(root).toHaveCount(1);
  await expect(root).toHaveAttribute("data-category-group", groupKey);
  const pin = root.locator(".jm-pin");
  await expect(pin).toHaveCount(1);
  expect(
    await pin.evaluate((el) => getComputedStyle(el).backgroundColor),
    `${label} 图钉颜色`,
  ).toBe(hexToRgb(groupStyle(groupKey).color));
  // 图标与归类表同一份 SVG（图标形状，不止靠颜色）：比对首个 path 的 d。
  const icon = CATEGORY_GROUPS.find((group) => group.key === groupKey)!.icon;
  const firstD = /d="([^"]+)"/.exec(icon)![1];
  await expect(pin.locator("svg path").first()).toHaveAttribute("d", firstD);
  // 多于 1 单才有数量角标（1 单只画图钉）。
  if (badge === null) {
    await expect(root.locator(".jm-badge")).toHaveCount(0);
  } else {
    await expect(root.locator(".jm-badge")).toHaveText(String(badge));
  }
}

/** 视口截图（不整页：Leaflet 的 pane 溢出量会把整页截图拉成细长条，见
 *  support/job-map.ts 开头注释），存进 test-results/baselines/ 并挂附件；
 *  尺寸必须是机型视口 × DPR 的物理像素（context 带 deviceScaleFactor，
 *  Playwright 按真机像素密度出图，写法同 worker-jobs-toolbar-scenario 的
 *  DPR；412 × 2.625 四舍五入到 1082）。 */
async function shot(
  testInfo: TestInfo,
  name: string,
  page: Page,
  size: { width: number; height: number },
  dpr: number,
): Promise<void> {
  const file = join("test-results", "baselines", name);
  await page.screenshot({ path: file });
  expect(await pngSize(file), name).toEqual({
    width: Math.round(size.width * dpr),
    height: Math.round(size.height * dpr),
  });
  await testInfo.attach(name.replace(/\.png$/, ""), {
    path: file,
    contentType: "image/png",
  });
}

for (const device of DEVICES) {
  for (const lang of LANGS) {
    test(`worker-2726 从导航进可抢列表切地图：图例不重叠不溢出、单类点与混合点、弹出卡片大类图标，两机型中英截图（${device.label} ${device.viewport.width}×${device.viewport.height} DPR ${device.dpr}，${lang}）（#2726）`, async ({ browser }, testInfo) => {
      const context = await browser.newContext({
        viewport: device.viewport,
        deviceScaleFactor: device.dpr,
        storageState,
      });
      await stubTiles(context);
      const page = await context.newPage();
      try {
        await page.goto("/");
        // 语言全账号共享（users.lang）：无条件切到本用例的语言，不被上一
        // 条用例残留的语言影响（写法同 worker-jobs-toolbar-scenario）。
        await switchLang(page, lang, "/");
        // 入口：底部导航进可抢列表（照 #2632 的 Scenario，不手动输地址）。
        await clickNav(
          page,
          new RegExp(t(lang, "common.devUi.shells.workerNavLabel")),
          new RegExp(`^${t(lang, "common.nav.worker.jobs")}$`),
        );
        await expect(page).toHaveURL(/\/worker\/jobs$/);
        // 造的 6 张单都在列表里（切到地图后列表卸载，这是最后的机会）。
        for (const published of publishedJobs) {
          await expect(
            page.locator(`ul a[href="/worker/jobs/${published.id}"]`),
          ).toHaveCount(1);
        }

        // 切地图视图：容器出现、没有「未上图」提示（suburb 都查得到）。
        const viewNav = page.getByRole("navigation", {
          name: t(lang, "worker.jobs.view.label"),
          exact: true,
        });
        await viewNav
          .getByRole("link", { name: t(lang, "worker.jobs.view.map"), exact: true })
          .click();
        await expect(page).toHaveURL(/\/worker\/jobs\?view=map$/);
        const frame = page.getByTestId("job-map");
        await expect(page.getByTestId("job-map-unavailable")).toHaveCount(0);
        await expect(frame.locator(".leaflet-container")).toBeVisible();
        await expect(page.getByTestId("job-map-unplaced")).toHaveCount(0);
        // 等初始 fitBounds 与瓦片都停稳再量（waitForMapIdle：动画中量到
        // 半截布局）。
        await waitForMapIdle(frame);

        // 图例 5 项：顺序、名称、色点颜色与归类表一致；两两不重叠、每项
        // 都在地图框内（不溢出），页面无横向滚动。
        const legend = frame.getByRole("list", {
          name: t(lang, "worker.jobs.map.legendLabel"),
          exact: true,
        });
        await expect(legend).toBeVisible();
        const items = legend.getByRole("listitem");
        await expect(items).toHaveCount(CATEGORY_GROUPS.length);
        await expect(items).toHaveText(
          CATEGORY_GROUPS.map((group) => t(lang, group.nameKey)),
        );
        const facts = await items.evaluateAll((els) =>
          els.map((el) => ({
            key: (el as HTMLElement).dataset.categoryGroup,
            color: getComputedStyle(el.querySelector("span")!).backgroundColor,
          })),
        );
        expect(facts.map(({ key, color }) => ({ key, color }))).toEqual(
          CATEGORY_GROUPS.map((group) => ({
            key: group.key,
            color: hexToRgb(group.color),
          })),
        );
        const frameBox = await frame.boundingBox();
        expect(frameBox).not.toBeNull();
        for (let i = 0; i < CATEGORY_GROUPS.length; i += 1) {
          const box = await items.nth(i).boundingBox();
          expect(box, `图例第 ${i + 1} 项有外框`).not.toBeNull();
          expect(box!.x).toBeGreaterThanOrEqual(frameBox!.x);
          expect(box!.y).toBeGreaterThanOrEqual(frameBox!.y);
          expect(box!.x + box!.width).toBeLessThanOrEqual(
            frameBox!.x + frameBox!.width,
          );
          expect(box!.y + box!.height).toBeLessThanOrEqual(
            frameBox!.y + frameBox!.height,
          );
          for (let j = i + 1; j < CATEGORY_GROUPS.length; j += 1) {
            expect(
              await clustersOverlap(items.nth(i), items.nth(j)),
              `图例第 ${i + 1} / ${j + 1} 项不应重叠`,
            ).toBe(false);
          }
        }
        expect(
          await page.evaluate(() => document.documentElement.scrollWidth),
        ).toBeLessThanOrEqual(device.viewport.width);

        // 先放大再断言单个标注（#2737）：初始视野里相距不到 44px 的聚合点
        // 会合并成一个合并点，三个 suburb 只有放大后才各自成标注。
        // 初始视野（20 km 半径圈的 fitBounds：iPhone 15 是 9 级、Pixel 8
        // 是 10 级）下三个标注挤在一起、互相盖住。像用户一样点地图左下角
        // 「+」放大到 MAP_SHOT_ZOOM 级，每次点完等新视野停稳（动画中
        // Leaflet 会丢点击）；两机型截图都在同一级。
        const canvas = frame.getByTestId("job-map-canvas");
        const zoomIn = frame.locator(".leaflet-control-zoom-in");
        let view = await waitForMapIdle(frame);
        for (
          let step = 0;
          step < MAP_SHOT_ZOOM &&
          Number(await canvas.getAttribute("data-zoom")) < MAP_SHOT_ZOOM;
          step += 1
        ) {
          await zoomIn.click();
          view = await waitForMapIdle(frame, view);
        }
        await expect(canvas).toHaveAttribute("data-zoom", String(MAP_SHOT_ZOOM));
        // 兜底：同库其他 spec 留下的开放单若离某个 suburb 太近，
        // MAP_SHOT_ZOOM 级时仍会被并进合并点（#2737）：继续点「+」，直到
        // 三个 suburb 各自成单个标注（最多再放大 3 级）。
        const threeSeparate = async (): Promise<boolean> => {
          for (const label of [
            markerLabel(lang, 2, "Onehunga", ["repairInstall"]),
            markerLabel(lang, 1, "Mount Roskill", ["cleaning"]),
            markerLabel(lang, 3, "Glen Innes", ["movingDelivery", "cleaning", "outdoor"]),
          ]) {
            if ((await markerByLabel(page, frame, label).count()) !== 1) {
              return false;
            }
          }
          return true;
        };
        for (let step = 0; step < 3 && !(await threeSeparate()); step += 1) {
          await zoomIn.click();
          view = await waitForMapIdle(frame, view);
        }
        expect(await threeSeparate(), "三个 suburb 各自成单个标注").toBe(true);
        const shotZoom = await canvas.getAttribute("data-zoom");
        // 单类点一：Onehunga 2 张 general-repair → repairInstall，角标 2。
        await assertSingleMarker(
          page,
          frame,
          markerLabel(lang, 2, "Onehunga", ["repairInstall"]),
          "repairInstall",
          2,
        );
        // 单类点二：Mount Roskill 1 张 house-cleaning → cleaning，无角标。
        await assertSingleMarker(
          page,
          frame,
          markerLabel(lang, 1, "Mount Roskill", ["cleaning"]),
          "cleaning",
          null,
        );
        // 混合点：Glen Innes delivery + house-cleaning + gardening → mixed，
        // 总数 3、三个色点按归类表顺序（movingDelivery / cleaning /
        // outdoor），aria-label 三个大类按序连接。
        const glenInnesLabel = markerLabel(lang, 3, "Glen Innes", [
          "movingDelivery",
          "cleaning",
          "outdoor",
        ]);
        const glenInnes = markerByLabel(page, frame, glenInnesLabel);
        await expect(glenInnes, glenInnesLabel).toHaveCount(1);
        const mixedRoot = glenInnes.locator("[data-category-group]");
        await expect(mixedRoot).toHaveCount(1);
        await expect(mixedRoot).toHaveAttribute("data-category-group", "mixed");
        await expect(mixedRoot.locator(".jm-count")).toHaveText("3");
        const dots = mixedRoot.locator(".jm-dot");
        await expect(dots).toHaveCount(3);
        expect(
          await dots.evaluateAll((els) =>
            els.map((el) => getComputedStyle(el).backgroundColor),
          ),
          `${glenInnesLabel} 色点颜色按归类表顺序`,
        ).toEqual(
          (["movingDelivery", "cleaning", "outdoor"] as const).map((key) =>
            hexToRgb(groupStyle(key).color),
          ),
        );

        // 三个标注可能贴着地图框边（iPhone 15 上 Mount Roskill 靠左）：按
        // 三个标注外框的并集算偏移，从地图框中部空白处拖动，让它们居中落进
        // 框内（拖动不改缩放级别）。
        const dragFrom = await frame.boundingBox();
        const unionBoxes = await Promise.all(
          [
            markerLabel(lang, 2, "Onehunga", ["repairInstall"]),
            markerLabel(lang, 1, "Mount Roskill", ["cleaning"]),
            glenInnesLabel,
          ].map((label) => markerByLabel(page, frame, label).boundingBox()),
        );
        const xs = unionBoxes.flatMap((b) => [b!.x, b!.x + b!.width]);
        const ys = unionBoxes.flatMap((b) => [b!.y, b!.y + b!.height]);
        const dx =
          dragFrom!.x + dragFrom!.width / 2 - (Math.min(...xs) + Math.max(...xs)) / 2;
        const dy =
          dragFrom!.y + dragFrom!.height * 0.6 - (Math.min(...ys) + Math.max(...ys)) / 2;
        const fromX = dragFrom!.x + dragFrom!.width - 40;
        const fromY = dragFrom!.y + dragFrom!.height - 60;
        await page.mouse.move(fromX, fromY);
        await page.mouse.down();
        await page.mouse.move(fromX + dx, fromY + dy, { steps: 8 });
        await page.mouse.up();
        view = await waitForMapIdle(frame, view);
        await expect(canvas).toHaveAttribute("data-zoom", shotZoom!);
        // 三个标注两两不重叠：混合点的总数与三个色点、两个单类图钉都完整
        // 可见，截图才证明得了颜色 / 图标 / 色点，glenInnes.click() 点的也是
        // 屏幕上真正可见的标注。
        const onehunga = markerByLabel(
          page,
          frame,
          markerLabel(lang, 2, "Onehunga", ["repairInstall"]),
        );
        const roskill = markerByLabel(
          page,
          frame,
          markerLabel(lang, 1, "Mount Roskill", ["cleaning"]),
        );
        const markers = [
          ["Onehunga", onehunga],
          ["Mount Roskill", roskill],
          ["Glen Innes", glenInnes],
        ] as const;
        const shotFrameBox = await frame.boundingBox();
        for (let i = 0; i < markers.length; i += 1) {
          // 放大后三个标注都还在地图框里（截图里看得到）。
          const box = await markers[i][1].boundingBox();
          expect(box, `${markers[i][0]} 标注有外框`).not.toBeNull();
          expect(box!.x, `${markers[i][0]} 在地图框内`).toBeGreaterThanOrEqual(
            shotFrameBox!.x,
          );
          expect(box!.y, `${markers[i][0]} 在地图框内`).toBeGreaterThanOrEqual(
            shotFrameBox!.y,
          );
          expect(
            box!.x + box!.width,
            `${markers[i][0]} 在地图框内`,
          ).toBeLessThanOrEqual(shotFrameBox!.x + shotFrameBox!.width);
          expect(
            box!.y + box!.height,
            `${markers[i][0]} 在地图框内`,
          ).toBeLessThanOrEqual(shotFrameBox!.y + shotFrameBox!.height);
          for (let j = i + 1; j < markers.length; j += 1) {
            expect(
              await clustersOverlap(markers[i][1], markers[j][1]),
              `${markers[i][0]} / ${markers[j][0]} 标注不应重叠`,
            ).toBe(false);
          }
        }

        // 地图视图截图（截前等地图停稳）。
        await waitForMapIdle(frame);
        const mapName = `2633-after-${device.key}-${lang}-map.png`;
        await shot(testInfo, mapName, page, device.viewport, device.dpr);

        // 点开混合点：弹出卡片 3 张工单（都是 Glen Innes 造的单），每张前
        // 有一个可见的大类图标，三个图标恰好是三个大类各一个。
        await glenInnes.click();
        const popup = frame.locator(".leaflet-popup-content");
        const glenInnesJobs = publishedJobs.filter(
          (published) => published.suburb === "Glen Innes",
        );
        await expect(popup.locator("a[href^='/worker/jobs/']")).toHaveCount(
          glenInnesJobs.length,
        );
        const icons = popup.locator("span[data-category-group]");
        await expect(icons).toHaveCount(glenInnesJobs.length);
        expect(
          await icons.evaluateAll((els) =>
            els
              .map((el) => (el as HTMLElement).dataset.categoryGroup)
              .sort(),
          ),
          "弹出卡片图标恰好三个大类各一个",
        ).toEqual(["cleaning", "movingDelivery", "outdoor"]);
        for (const published of glenInnesJobs) {
          const link = popup.locator(`a[href="/worker/jobs/${published.id}"]`);
          await expect(link).toHaveCount(1);
          // 图标与卡片同在一行容器里：卡片外包一层，图标是该容器里的
          // span（写法同 #2725 用例）。
          const icon = link.locator(
            "xpath=ancestor::div[span[@data-category-group]][1]/span[@data-category-group]",
          );
          await expect(icon).toHaveCount(1);
          await expect(icon).toBeVisible();
          await expect(icon).toHaveAttribute("aria-hidden", "true");
        }

        // 弹出卡片截图：弹出框按画布高度限高（fitPopupToCanvas），autoPan
        // 还会平移地图，先等地图停稳再截，不截到半截动画（不用固定延时）。
        await waitForMapIdle(frame);
        const popupName = `2633-after-${device.key}-${lang}-popup.png`;
        await shot(testInfo, popupName, page, device.viewport, device.dpr);
      } finally {
        await context.close();
      }
    });
  }
}
