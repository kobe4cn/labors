// 抢单页地图场景 e2e（#2637，父票 #2632 的 ## Scenario；ADR 0020）：
// Worker（常驻 Ōtāhuhu、390×844、en）从导航进入可抢列表、切「Map」、
// 选 10 km——
//
// 1. 列表视图：地图渲染库的请求一个都没有（leaflet / maplibre /
//    job-map-view chunk）；
// 2. 切到地图：渲染库的请求确实发出去（长度 > 0，上面的否定断言不是
//    空过），署名恰好 1 个、链接指向 LINZ 署名页；
// 3. 标注数和列表一致：各聚合点徽章的单数合计等于列表单数（半径只画圈
//    不筛单，#2575；缺中心点的行不上图、另有提示——本文件的单都有中心
//    点，提示不该出现）；
// 4. 点开 Mount Wellington 的标注：弹出卡片数等于徽章数，自己发的两张单
//    都在，第一张卡片的标题和价格与列表里同一单一致（卡片与列表共用
//    OpenJobCard、同一份行）；
// 5. Close 关掉卡片。全程没有未捕获错误。
//
// 底图：e2e/run.ts 固定配了假 key（LINZ_BASEMAPS_API_KEY），LINZ 请求在
// 本文件用 context.route 拦下、回一张 1×1 PNG（样式解析失败会走 #2635 的
// 栅格兜底，两条路径下标注 / 卡片 / 控件行为一致），不访问外网（沙箱
// 内网隔离，漏拦的请求会挂到超时）。
//
// 账号本文件专用（worker-2637 / requester-2637）。Mount Wellington 是
// 演示种子与别的 spec 共用的区域，弹出卡片数与合计数只断言「徽章数 =
// 卡片数」「合计 = 列表单数」这类同一时刻自洽的等式，不写死数字。
import { expect, test, type BrowserContext, type Page } from "@playwright/test";

import { PRESET_CATEGORIES } from "../app/core/category";
import { EQUIPMENT_IDS } from "../app/core/equipment";
import { LINZ_ATTRIBUTION_URL } from "../app/worker/job-map-frame";
import { repo } from "./support/db";
import { cancelE2eJob, publishE2eJobStartingSoon } from "./support/flow";
import { MOBILE_390, TILE_PATTERN, TILE_PNG } from "./support/job-map";
import { login } from "./support/login";
import { clickNav } from "./support/navigation";

const WORKER = {
  id: "worker-2637",
  phone: "+64212637001",
  role: "worker" as const,
};
const REQUESTER = {
  id: "requester-2637",
  phone: "+64212637002",
  role: "requester" as const,
};
const JOB_A_TITLE = "E2E map 2637 Mount Wellington job A";
const JOB_B_TITLE = "E2E map 2637 Mount Wellington job B";

/** 地图渲染库（chunk 名或依赖目录带这些词）的请求：列表视图零个。 */
const MAP_LIB_PATTERN = /leaflet|maplibre|job-map-view/i;

let context: BrowserContext;
let page: Page;
let jobAId: string;
let jobBId: string;
const pageErrors: string[] = [];
// 登录之前就挂上监听：列表视图的否定断言要覆盖从登录起的每一个页面，
// 挂晚了会漏掉前面页面已经发出的请求（#2637）。
const mapRequests: string[] = [];

test.describe.configure({ mode: "serial" });

test.beforeAll(async ({ browser }) => {
  // 建号查重再插：超时重跑 beforeAll 会撞 users 主键（写法同 #2498）。
  if ((await repo.getUser(WORKER.id)) === undefined) {
    await repo.createUser(WORKER);
  }
  if ((await repo.getUser(REQUESTER.id)) === undefined) {
    await repo.createUser(REQUESTER);
  }
  // 常驻 Ōtāhuhu、全 Category / Equipment、半径 50：种子单与本文件发的
  // 单都在列表里（写法同 worker-jobs-map-scenario）。
  await repo.saveWorkerProfile({
    userId: WORKER.id,
    homeSuburb: "Ōtāhuhu",
    homeCity: "Auckland",
    radiusKm: 50,
    categoryIds: PRESET_CATEGORIES.map((category) => category.id),
    equipment: [...EQUIPMENT_IDS],
  });
  // 抢单页分页后（#3089，一页 30 张，默认按开始时间，距离相同也按开始
  // 时间）：本文件要停在第 1 页（列表与地图都只有当前页），发开始时间
  // 约 1 小时后的单排到第 1 页。
  jobAId = (await publishE2eJobStartingSoon(REQUESTER.id, JOB_A_TITLE)).id;
  jobBId = (await publishE2eJobStartingSoon(REQUESTER.id, JOB_B_TITLE)).id;

  context = await browser.newContext({ viewport: MOBILE_390 });
  // LINZ 一律拦下回 1×1 PNG（不访问外网）。
  await context.route(TILE_PATTERN, async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "image/png",
      body: TILE_PNG,
    });
  });
  page = await context.newPage();
  page.on("pageerror", (error) => pageErrors.push(String(error)));
  page.on("request", (request) => {
    if (MAP_LIB_PATTERN.test(request.url())) {
      mapRequests.push(request.url());
    }
  });
  await login(page, WORKER.phone, "/");
});

test.afterAll(async () => {
  // beforeAll 中途失败时 context 可能还没建出来：能关多少关多少。
  await context?.close();
  for (const jobId of [jobAId, jobBId]) {
    if (jobId === undefined) continue;
    try {
      const job = await repo.getJob(jobId);
      if (job?.status === "open") {
        await cancelE2eJob(REQUESTER.id, jobId);
      }
    } catch (error) {
      console.error(`还原 Job 失败：${String(error)}`);
    }
  }
});

test("worker-2637 从导航进入可抢列表、切地图选 10 km、点开标注看卡片（#2632）", async () => {
  // Scenario 入口：底部导航进 Jobs（登录后落在角色首页，导航项照点一遍）。
  await clickNav(page, /^Worker main navigation$/, /^Jobs$/);
  await expect(page).toHaveURL(/\/worker\/jobs$/);
  const cardA = page.locator(`ul a[href="/worker/jobs/${jobAId}"]`);
  const cardB = page.locator(`ul a[href="/worker/jobs/${jobBId}"]`);
  await expect(cardA).toHaveCount(1);
  await expect(cardB).toHaveCount(1);
  const listCards = page.locator("ul a[href^='/worker/jobs/']");
  const listCount = await listCards.count();
  expect(listCount).toBeGreaterThanOrEqual(2);
  // 切到地图后列表卸载（视图互斥），卡片标题 / 价格要在这里先按 href
  // 记下来，弹出卡片回头和这份对照（#2637）。
  const listTexts = await page.evaluate(() => {
    const out: Record<string, { title: string; price: string }> = {};
    for (const a of document.querySelectorAll<HTMLAnchorElement>(
      "ul a[href^='/worker/jobs/']",
    )) {
      const href = a.getAttribute("href") ?? "";
      out[href] = {
        title: a.querySelector("h2")?.innerText ?? "",
        price:
          a
            .querySelector<HTMLElement>("[data-testid='job-price']")
            ?.innerText ?? "",
      };
    }
    return out;
  });
  expect(Object.keys(listTexts).length).toBe(listCount);

  // 列表视图：地图渲染库的请求一个都没有（监听从登录前就挂上了，
  // /login、角色首页、列表页都覆盖到）。
  await page.waitForLoadState("networkidle");
  expect(mapRequests).toEqual([]);

  // 切到地图：容器出现，渲染库的请求确实发了（正向对照，防空过）。
  const viewNav = page.getByRole("navigation", { name: "View", exact: true });
  await viewNav.getByRole("link", { name: "Map", exact: true }).click();
  await expect(page).toHaveURL(/\/worker\/jobs\?view=map$/);
  const frame = page.getByTestId("job-map");
  await expect(page.getByTestId("job-map-unavailable")).toHaveCount(0);
  await expect(frame.locator(".leaflet-container")).toBeVisible();
  expect(mapRequests.length).toBeGreaterThan(0);

  // 署名恰好 1 个，链接指向 LINZ 署名页（CC BY 4.0，ADR 0020）。
  const attributionLink = frame
    .getByTestId("job-map-attribution")
    .getByRole("link", { name: "CC BY 4.0" });
  await expect(attributionLink).toHaveCount(1);
  await expect(attributionLink).toHaveAttribute("href", LINZ_ATTRIBUTION_URL);

  // 选 10 km：选中态。
  await page.getByRole("button", { name: "10 km", exact: true }).click();
  await expect(
    page.getByRole("button", { name: "10 km", exact: true }),
  ).toHaveAttribute("aria-pressed", "true");

  // 标注数和列表一致：各聚合点徽章的单数合计等于列表单数。图钉在一个
  // effect 里一次加完，第一枚挂载后全部都在（计数不会读到一半的集合）。
  await expect(page.getByTestId("job-map-unplaced")).toHaveCount(0);
  const badges = frame.locator(".leaflet-marker-icon [role='img'][aria-label]");
  await expect(badges.first()).toBeAttached();
  const badgeCount = await badges.count();
  let markerSum = 0;
  for (let index = 0; index < badgeCount; index += 1) {
    const label = await badges.nth(index).getAttribute("aria-label");
    const counted = /^(\d+) jobs? in /.exec(label ?? "");
    expect(counted, `聚合点文案要带单数：${label ?? "(空)"}`).not.toBeNull();
    markerSum += Number(counted![1]);
  }
  expect(markerSum).toBe(listCount);

  // 点开 Mount Wellington 的标注（种子数据至少 2 单）：卡片数等于徽章数，
  // 自己发的两张单都在；第一张卡片的标题和价格与列表里同一单一致。
  const mwButton = frame.locator(".leaflet-marker-icon").filter({
    // aria-label 后面还接大类名（#2724），锚回数与前缀即可。
    has: page.getByRole("img", { name: /^\d+ jobs? in Mount Wellington, Auckland/ }),
  });
  await expect(mwButton).toHaveCount(1);
  await mwButton.click();
  const popup = frame.locator(".leaflet-popup-content");
  const popupCards = popup.locator("a[href^='/worker/jobs/']");
  const mwLabel = await mwButton
    .locator("[role='img'][aria-label]")
    .getAttribute("aria-label");
  const mwCounted = /^(\d+) jobs? in /.exec(mwLabel ?? "");
  expect(
    mwCounted,
    `Mount Wellington 徽章要带单数：${mwLabel ?? "(空)"}`,
  ).not.toBeNull();
  await expect(popupCards).toHaveCount(Number(mwCounted![1]));
  await expect(
    popup.locator(`a[href="/worker/jobs/${jobAId}"]`),
  ).toHaveCount(1);
  await expect(
    popup.locator(`a[href="/worker/jobs/${jobBId}"]`),
  ).toHaveCount(1);
  const firstPopupCard = popupCards.first();
  await expect(firstPopupCard).toBeVisible();
  const popupHref = await firstPopupCard.getAttribute("href");
  expect(popupHref).toMatch(/^\/worker\/jobs\//);
  const expected = listTexts[popupHref!];
  expect(expected, "弹出卡片对应的单必须在列表里").toBeDefined();
  await expect(firstPopupCard.getByRole("heading")).toHaveText(
    expected.title,
  );
  await expect(firstPopupCard.getByTestId("job-price")).toHaveText(
    expected.price,
  );

  // 弹出框整体要落在画布里（#2739）：切 10 km 后立即点标注时，弹出框
  // 顶部曾越过画布上沿、Close 落在半径按钮条（画布上方）的位置，点击
  // 被按钮条拦下。先断言标题与 Close 各自唯一、可见，再比外框——
  // 上沿、下沿都要在画布内；用 expect.poll 等弹出框 openOn 之后的
  // autoPan 平移动画走完再比，动画中途读到的是半截位置。
  const canvas = frame.locator('[data-testid="job-map-canvas"]');
  const popupTitle = popup.getByText(
    new RegExp(`^${mwCounted![1]} jobs? in Mount Wellington, Auckland$`),
  );
  await expect(popupTitle).toHaveCount(1);
  await expect(popupTitle).toBeVisible();
  const closeButton = frame
    .locator(".leaflet-popup")
    .getByRole("button", { name: "Close", exact: true });
  await expect(closeButton).toHaveCount(1);
  await expect(closeButton).toBeVisible();
  const popupInsideCanvas = async (): Promise<boolean> => {
    const canvasBox = await canvas.boundingBox();
    if (canvasBox === null) {
      return false;
    }
    for (const box of [
      await popupTitle.boundingBox(),
      await closeButton.boundingBox(),
    ]) {
      if (
        box === null ||
        box.y < canvasBox.y ||
        box.y + box.height > canvasBox.y + canvasBox.height
      ) {
        return false;
      }
    }
    return true;
  };
  await expect
    .poll(popupInsideCanvas, {
      message: "弹出框标题与 Close 按钮要整体落在画布里（上沿下沿都在内）",
    })
    .toBe(true);

  // Close 关掉卡片。
  await closeButton.click();
  await expect(frame.locator(".leaflet-popup")).toHaveCount(0);

  expect(pageErrors).toEqual([]);
});
