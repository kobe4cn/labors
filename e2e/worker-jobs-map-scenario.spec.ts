// 抢单页地图（4/5）390px 场景 e2e（#2448，父票 #2444 的 Scenario；
// ADR 0020「设备定位不上传服务器」，ADR 0019 本票只用取货单）：Worker
// （常驻 Ōtāhuhu）在 390×844 视口、en 界面走完整条链路——
//
// 1. 拒绝定位：底部导航进 Jobs，切「Distance」排序，说明行是常驻文案；
//    点「使用当前位置」被拒（stub 第 1 次调用拒绝），按钮下出完整提示，
//    距离与排序仍按常驻区域（Papatoetoe 约 4 km 排在 Greenlane 约 7 km
//    前面）；截 390px 整页图。
// 2. 给定位：再点一次（stub 第 2 次调用给 Greenlane 附近的坐标），提示
//    清掉，三张卡的 job-distance 都等于现算值加「 · by current location」，
//    Greenlane 两张排到 Papatoetoe 前面；截 390px 整页图。
// 3. 地图：切到 Map，Greenlane 聚合点数字 2、Papatoetoe 是 1，署名链接
//    恰好 1 个（CC BY 4.0），瓦片请求全被拦下回 1×1 PNG（计数 > 0）；
//    点开 Greenlane 聚合点，弹出框里恰好 2 张卡；地图与弹出框各截一张
//    390×844 视口图。
// 4. 详情与抢单：点弹出框里的一张卡进详情（门牌不下发），Grab 成功 302
//    到 Assignment 页、h1 出现 Grabbed 徽章；详情与抢单后各截整页图。
//
// 贯穿全程：抢单前在列表卡片、地图弹出框、详情页断言不含取货门牌
// 「1 Smoke Test Lane」（先断言目标元素存在且唯一再做否定断言，#1101）；
// 最后断言整场请求（URL、POST 数据、头）都不含设备坐标——先确认收集
// 到了请求、有列表 .data 请求、拦到了瓦片请求（防空过）。
//
// 账号本文件专用（worker-2448 / requester-2448）。suburb 用别的 spec 没
// 用过的 Greenlane / Papatoetoe，聚合点数字不被污染；列表与地图是所有
// spec 共用的，卡片一律按 href 定位、顺序只比较自己发的卡（orderGap）。
// 定位用 stub 而不是 context 权限（#2448 的 sandcastle:decided）：同一个
// page 里要先拒绝、再给坐标。设备坐标取 Greenlane 附近、不等于任何
// suburb 中心点也不等于常驻区域中心点的一点，坐标字符串才断言得出来。
// 不压 open phase 时新号 Grab 按钮禁用：开场把 favorite / priority 窗口
// 压到 0，收尾原样写回并取消仍 open 的单（写法同 dropoff-area-before-grab）。
import {
  expect,
  test,
  type BrowserContext,
  type Page,
  type TestInfo,
} from "@playwright/test";

import { roundDistanceKm } from "../app/core/distance-rounding";
import { EQUIPMENT_IDS } from "../app/core/equipment";
import { haversineKm, type LatLng } from "../app/core/geo";
import { lookupSuburb } from "../app/core/nz-suburbs";
import { formatDistanceKm } from "../app/i18n/distance-format";
import { LINZ_ATTRIBUTION_URL } from "../app/worker/job-map-frame";
import { repo } from "./support/db";
import { cancelE2eJob, publishE2eJob } from "./support/flow";
import { chooseJobSort } from "./support/job-toolbar";
import {
  assertNoCoordinateLeak,
  collectRequests,
  geoCalls,
  stubGeolocation,
  type CollectedRequest,
  type E2eFix,
} from "./support/geolocation";
import {
  MOBILE_390,
  TILE_PATTERN,
  TILE_PNG,
  clustersOverlap,
  takeShot,
  waitForMapIdle,
  zoomUntil,
} from "./support/job-map";
import { login } from "./support/login";
import { clickNav, forbidDirectNavigation } from "./support/navigation";
import { fullPageScreenshot } from "./support/screenshot";

const WORKER = {
  id: "worker-2448",
  phone: "+64212448001",
  role: "worker" as const,
};
const REQUESTER = {
  id: "requester-2448",
  phone: "+64212448002",
  role: "requester" as const,
};
const GREENLANE_A_TITLE = "E2E map 2448 Greenlane job A";
const GREENLANE_B_TITLE = "E2E map 2448 Greenlane job B";
const PAPATOETOE_TITLE = "E2E map 2448 Papatoetoe job";
/** 本文件专用 Category（e2e 别处不用，见 beforeAll 的 saveWorkerProfile）。 */
const ISOLATED_CATEGORY = "assembly-install";
/** 取货门牌（support/flow.ts 固定值）：Grab 前不进 Worker 视图（#164）。 */
const PICKUP_STREET = "1 Smoke Test Lane";

/** 本文件只走 en（票面：390px 链路一条、语言 en）。 */
const EN = {
  nav: /Worker main navigation/,
  jobsItem: /^Jobs$/,
  // #2626：按钮可见文字改成短文案，完整文案「Use current location」
  // 留在 aria-label 上。
  useCurrent: "Current location",
  useCurrentLabel: "Use current location",
  noteHome: "Distances are estimated from your home area: Ōtāhuhu, Auckland",
  noteCurrent: "Distances are estimated from your current location",
  failed:
    "Couldn't get your location — distances are still estimated from your home area.",
  basis: "by current location",
  viewLabel: "View",
  map: "Map",
  // cluster* 是弹出框标题（clusterHeading，不带大类名）；marker* 是
  // 地图标注的 aria-label（#2724：后面接大类名）。
  greenlaneCluster: "2 jobs in Greenlane, Auckland",
  papatoetoeCluster: "1 job in Papatoetoe, Auckland",
  greenlaneMarker: "2 jobs in Greenlane, Auckland: Repair & install",
  papatoetoeMarker: "1 job in Papatoetoe, Auckland: Repair & install",
  attribution: "CC BY 4.0",
  attributionPrefix: "© Toitū Te Whenua LINZ",
  grab: "Grab this job",
  grabbed: /^Grabbed$/,
};

const GREENLANE_LOOKUP = lookupSuburb("Greenlane", "Auckland");
const PAPATOETOE_LOOKUP = lookupSuburb("Papatoetoe", "Auckland");
const HOME_LOOKUP = lookupSuburb("Ōtāhuhu", "Auckland");
if (
  GREENLANE_LOOKUP === undefined ||
  PAPATOETOE_LOOKUP === undefined ||
  HOME_LOOKUP === undefined
) {
  throw new Error("Greenlane / Papatoetoe / Ōtāhuhu 没有中心点");
}
const GREENLANE: LatLng = GREENLANE_LOOKUP;
const PAPATOETOE: LatLng = PAPATOETOE_LOOKUP;
/** 设备坐标：Greenlane 附近，五位小数，不落在任何中心点上。 */
const DEVICE: LatLng = { lat: -36.89713, lng: 174.79539 };
for (const center of [GREENLANE_LOOKUP, PAPATOETOE_LOOKUP, HOME_LOOKUP]) {
  if (center.lat === DEVICE.lat || center.lng === DEVICE.lng) {
    throw new Error("设备坐标不能与 suburb 中心点重合");
  }
}
const DEVICE_FIX: E2eFix = {
  latitude: DEVICE.lat,
  longitude: DEVICE.lng,
  accuracy: 10,
};

/** 期望距离与顺序在测试进程里按与客户端同一口径现算（haversine + 取整 +
 * formatDistanceKm），不写死：常驻口径 Papatoetoe 约 4 km < Greenlane 约
 * 7 km；给定位后 Greenlane <1 km、Papatoetoe 约 10 km，正好反过来。 */
const km = (from: LatLng, to: LatLng) => roundDistanceKm(haversineKm(from, to));
const currentDistance = (center: LatLng) =>
  `${formatDistanceKm("en", km(DEVICE, center))} · ${EN.basis}`;
const GREENLANE_DISTANCE = currentDistance(GREENLANE);
const PAPATOETOE_DISTANCE = currentDistance(PAPATOETOE);

/** 卡片相对顺序（写法同 worker-jobs-current-location）：只比较自己发的卡，
 * 别的 spec 的单可能夹在中间，只断言相对位置不断言相邻。 */
const cardHrefs = (page: Page) =>
  page.evaluate(() =>
    [...document.querySelectorAll("ul a[href^='/worker/jobs/']")].map((a) =>
      a.getAttribute("href"),
    ),
  );
const orderGap = async (
  page: Page,
  first: string,
  second: string,
): Promise<number> => {
  const hrefs = await cardHrefs(page);
  const at = (id: string) => hrefs.indexOf(`/worker/jobs/${id}`);
  expect(at(first)).toBeGreaterThanOrEqual(0);
  expect(at(second)).toBeGreaterThanOrEqual(0);
  return at(first) - at(second);
};

/**
 * 390×844 整页截图（列表 / 详情 / Assignment 页）：按票面命名存进
 * test-results 并挂成附件。地图与弹出框用 support/job-map.ts 的固定视口
 * takeShot（整页截图会把 Leaflet 拉成细长条），不走这里。
 */
async function takeFullShot(
  testInfo: TestInfo,
  name: string,
  page: Page,
): Promise<void> {
  const file = testInfo.outputPath(name);
  await fullPageScreenshot(page, file);
  await testInfo.attach(name.replace(/\.png$/, ""), {
    path: file,
    contentType: "image/png",
  });
}

/**
 * Favorite / Priority Window 压到 0 并返回开场快照（写法同
 * dropoff-area-before-grab）：窗口在发布时起算，不压的话新号在窗口内
 * waiting、Grab 按钮禁用。快照在收尾原样写回。
 */
async function compressOpenPhase(): Promise<
  Awaited<ReturnType<typeof repo.getOpenPhaseConfig>>
> {
  const snapshot = await repo.getOpenPhaseConfig();
  await repo.saveOpenPhaseConfig({
    ...snapshot,
    favoriteMinutes: 0,
    priorityMinutes: 0,
  });
  return snapshot;
}

/** 收尾里的还原（含失败时）：失败只记日志，不顶掉用例原本的失败。 */
async function restoreOpenPhase(
  snapshot: Awaited<ReturnType<typeof repo.getOpenPhaseConfig>> | undefined,
): Promise<void> {
  if (snapshot === undefined) {
    return;
  }
  try {
    await repo.saveOpenPhaseConfig(snapshot);
  } catch (error) {
    console.error(`还原 open_phase_config 失败：${String(error)}`);
  }
}

/** 收尾里的还原（含失败时）：仍 open 的 Job 取消，不留进可抢列表。 */
async function cancelIfStillOpen(
  requesterId: string,
  jobId: string | undefined,
): Promise<void> {
  if (jobId === undefined) {
    return;
  }
  try {
    const job = await repo.getJob(jobId);
    if (job?.status === "open") {
      await cancelE2eJob(requesterId, jobId);
    }
  } catch (error) {
    console.error(`还原 Job 失败：${String(error)}`);
  }
}

let context: BrowserContext;
let page: Page;
let greenlaneAId: string;
let greenlaneBId: string;
let papatoetoeJobId: string;
let tileRequests = 0;
const requests: CollectedRequest[] = [];
const pageErrors: string[] = [];
let openPhaseSnapshot:
  | Awaited<ReturnType<typeof repo.getOpenPhaseConfig>>
  | undefined;

test.describe.configure({ mode: "serial" });

test.beforeAll(async ({ browser }) => {
  // 先压窗口再发单：publishE2eJob 的窗口从发布时起算，后压会漏掉已走过
  // 的窗口（写法同 dropoff-area-before-grab）。
  openPhaseSnapshot = await compressOpenPhase();
  // 建号查重再插：超时重跑 beforeAll 会撞 users 主键（写法同 #2498）。
  if ((await repo.getUser(WORKER.id)) === undefined) {
    await repo.createUser(WORKER);
  }
  if ((await repo.getUser(REQUESTER.id)) === undefined) {
    await repo.createUser(REQUESTER);
  }
  // 常驻 Ōtāhuhu、全 Equipment、半径 50：三张单都在列表里。抢单页分页后
  // （#3089，一页 30 张）共用库里别的 spec 的单（默认 Mount Wellington，
  // 离 Ōtāhuhu 更近）会把本文件的单挤出按距离排序的第 1 页，顺序与
  // 「给定位后本页重排」就测不成：本 Worker 只选 e2e 别处不用的
  // assembly-install（与 general-repair 同属 Repair & install 大类，标注
  // 文案不变），三张单也发这个 Category，列表里只有本文件的单。
  await repo.saveWorkerProfile({
    userId: WORKER.id,
    homeSuburb: "Ōtāhuhu",
    homeCity: "Auckland",
    radiusKm: 50,
    categoryIds: [ISOLATED_CATEGORY],
    equipment: [...EQUIPMENT_IDS],
  });
  const greenlaneAddress = { suburb: "Greenlane", city: "Auckland" };
  greenlaneAId = (
    await publishE2eJob(
      REQUESTER.id,
      GREENLANE_A_TITLE,
      ISOLATED_CATEGORY,
      undefined,
      undefined,
      greenlaneAddress,
    )
  ).id;
  greenlaneBId = (
    await publishE2eJob(
      REQUESTER.id,
      GREENLANE_B_TITLE,
      ISOLATED_CATEGORY,
      undefined,
      undefined,
      greenlaneAddress,
    )
  ).id;
  papatoetoeJobId = (
    await publishE2eJob(
      REQUESTER.id,
      PAPATOETOE_TITLE,
      ISOLATED_CATEGORY,
      undefined,
      undefined,
      { suburb: "Papatoetoe", city: "Auckland" },
    )
  ).id;

  context = await browser.newContext({ viewport: MOBILE_390 });
  collectRequests(context, requests);
  // 瓦片一律拦下回 1×1 PNG（不访问外网），并计数给防空过断言用。
  await context.route(TILE_PATTERN, async (route) => {
    tileRequests += 1;
    await route.fulfill({
      status: 200,
      contentType: "image/png",
      body: TILE_PNG,
    });
  });
  page = await context.newPage();
  page.on("pageerror", (error) => pageErrors.push(String(error)));
  // 第 1 次调用拒绝、第 2 次给坐标（票面「先拒绝、再给定位」）；再多出来
  // 的调用按拒绝处理，多余的定位请求会让用例当场红。
  await stubGeolocation(page, { 1: undefined, 2: DEVICE_FIX });
  await login(page, WORKER.phone, "/");
  forbidDirectNavigation(page);
});

test.afterAll(async () => {
  // beforeAll 中途失败时 context 可能还没建出来：能关多少关多少。
  await context?.close();
  for (const jobId of [greenlaneAId, greenlaneBId, papatoetoeJobId]) {
    await cancelIfStillOpen(REQUESTER.id, jobId);
  }
  await restoreOpenPhase(openPhaseSnapshot);
});

test("拒绝定位（en，390×844）：距离与排序仍按常驻区域、出完整提示；截图（#2448）", async ({}, testInfo) => {
  // Scenario 入口：底部导航进 Jobs（登录后落在角色首页，导航项照点一遍）。
  await clickNav(page, EN.nav, EN.jobsItem);
  await expect(page).toHaveURL(/\/worker\/jobs$/);
  // 切到 Distance 排序（默认 start，#2621 拆 2/4 起是下拉）：下面的
  // 顺序断言都是距离口径。
  await chooseJobSort(page, "en", "distance");
  await expect(page).toHaveURL(/\/worker\/jobs\?sort=distance$/);

  // 常驻文案：说明行按常驻区域（Ōtāhuhu）估算。
  const note = page.getByTestId("distance-note");
  await expect(note).toHaveCount(1);
  await expect(note).toHaveText(EN.noteHome);
  const button = page.getByTestId("use-current-location");
  // 按钮挂载后才渲染：它可见即已水合，stub 计数是最终的。
  await expect(button).toBeVisible();
  await expect(button).toHaveText(EN.useCurrent);
  await expect(button).toHaveAttribute("aria-label", EN.useCurrentLabel);
  await expect.poll(() => geoCalls(page)).toBe(0);
  await expect(page.getByTestId("location-failed")).toHaveCount(0);

  await button.click();
  const failed = page.getByTestId("location-failed");
  await expect(failed).toHaveCount(1);
  await expect(failed).toHaveText(EN.failed);
  await expect.poll(() => geoCalls(page)).toBe(1);
  // 拒绝后回到常驻区域估算：说明行与点之前一致。
  await expect(note).toHaveText(EN.noteHome);

  // 距离排序仍按常驻区域：Papatoetoe（约 4 km）排在两张 Greenlane
  // （约 7 km）前面。
  await expect
    .poll(() => orderGap(page, papatoetoeJobId, greenlaneAId))
    .toBeLessThan(0);
  await expect
    .poll(() => orderGap(page, papatoetoeJobId, greenlaneBId))
    .toBeLessThan(0);

  // 门牌不下发（ADR 0019）：三张卡先各断言唯一，再否定断言（#1101）。
  for (const jobId of [greenlaneAId, greenlaneBId, papatoetoeJobId]) {
    const card = page.locator(`a[href="/worker/jobs/${jobId}"]`);
    await expect(card).toHaveCount(1);
    await expect(card).not.toContainText(PICKUP_STREET);
  }

  expect(pageErrors).toEqual([]);
  await takeFullShot(testInfo, "worker-2448-denied-390-en.png", page);
});

test("给定位（en，390×844）：距离改按当前位置、Greenlane 排到前面；截图（#2448）", async ({}, testInfo) => {
  const button = page.getByTestId("use-current-location");
  await expect(button).toBeVisible();
  await button.click();
  // 成功：提示清掉，说明行换成当前位置版本。
  await expect(page.getByTestId("location-failed")).toHaveCount(0);
  await expect(page.getByTestId("distance-note")).toHaveText(EN.noteCurrent);
  await expect.poll(() => geoCalls(page)).toBe(2);

  // 三张卡的 job-distance 都等于现算值 +「 · by current location」
  //（Greenlane 两张同中心点、同距离）。
  const greenlaneACard = page.locator(`a[href="/worker/jobs/${greenlaneAId}"]`);
  const greenlaneBCard = page.locator(`a[href="/worker/jobs/${greenlaneBId}"]`);
  const papatoetoeCard = page.locator(
    `a[href="/worker/jobs/${papatoetoeJobId}"]`,
  );
  for (const card of [greenlaneACard, greenlaneBCard]) {
    await expect(card).toHaveCount(1);
    await expect(card.getByTestId("job-distance")).toHaveText(
      GREENLANE_DISTANCE,
    );
  }
  await expect(papatoetoeCard).toHaveCount(1);
  await expect(papatoetoeCard.getByTestId("job-distance")).toHaveText(
    PAPATOETOE_DISTANCE,
  );

  // 排序反转：Greenlane 两张排到 Papatoetoe 前面。
  await expect
    .poll(() => orderGap(page, greenlaneAId, papatoetoeJobId))
    .toBeLessThan(0);
  await expect
    .poll(() => orderGap(page, greenlaneBId, papatoetoeJobId))
    .toBeLessThan(0);

  expect(pageErrors).toEqual([]);
  await takeFullShot(testInfo, "worker-2448-current-390-en.png", page);
});

test("地图（en，390×844）：聚合点 2 / 1、署名可见、瓦片全拦下，弹出框恰好 2 张卡；截图（#2448）", async ({}, testInfo) => {
  const tilesBefore = tileRequests;
  // 切到 Map（切视图保留当前 sort）。
  const viewNav = page.getByRole("navigation", {
    name: EN.viewLabel,
    exact: true,
  });
  const mapLink = viewNav.getByRole("link", { name: EN.map, exact: true });
  await mapLink.click();
  await expect(page).toHaveURL(/\/worker\/jobs\?sort=distance&view=map$/);
  await expect(mapLink).toHaveAttribute("aria-current", "page");
  const frame = page.getByTestId("job-map");
  await expect(page.getByTestId("job-map-unavailable")).toHaveCount(0);
  await expect(frame.locator(".leaflet-container")).toBeVisible();

  // 署名（ADR 0020）：LINZ 链接恰好 1 个、文字是 CC BY 4.0，版权方在前面。
  const attributionLinks = frame.locator(`a[href="${LINZ_ATTRIBUTION_URL}"]`);
  await expect(attributionLinks).toHaveCount(1);
  await expect(attributionLinks).toHaveText(EN.attribution);
  await expect(page.getByTestId("job-map-attribution")).toContainText(
    EN.attributionPrefix,
  );

  // 底图真的请求了瓦片，并被拦下（不访问外网）。
  await expect.poll(() => tileRequests).toBeGreaterThan(tilesBefore);

  // 聚合点（#2724）：Greenlane 两张单（同一 Category）聚成单类标注、
  // 右上角数量角标「2」；Papatoetoe 一张单没有数字，只显示大类图标。
  const greenlaneCluster = frame.getByRole("img", {
    name: EN.greenlaneMarker,
    exact: true,
  });
  const papatoetoeCluster = frame.getByRole("img", {
    name: EN.papatoetoeMarker,
    exact: true,
  });
  // 聚合点按 44px 屏幕距离合并（#2737）：50 km 半径圈定的 z9 下
  // Greenlane 与 Papatoetoe 相距约 44px 以下、并成一个合并点，各自带
  // suburb 名的标注不存在；先放大到 z10（约 88px）让两者分开，再断言
  // 各自的标注与角标。
  await zoomUntil(
    frame,
    async () =>
      (await greenlaneCluster.count()) === 1 &&
      (await papatoetoeCluster.count()) === 1,
  );
  await expect(greenlaneCluster).toHaveCount(1);
  await expect(greenlaneCluster.locator(".jm-badge")).toHaveText("2");
  await expect(greenlaneCluster.locator(".jm-pin")).toHaveCount(1);
  await expect(papatoetoeCluster).toHaveCount(1);
  // 单类 1 单不显示数字：先断言图标元素存在，再断言没有角标。
  await expect(papatoetoeCluster.locator(".jm-pin")).toHaveCount(1);
  await expect(papatoetoeCluster.locator(".jm-badge")).toHaveCount(0);

  // 半径圈定的 fitBounds 是带动画的缩放：停稳再截、再往下点。两个聚合点
  // 在截图里都要看得到类型标识：叠住时像用户一样点地图左下角「+」放大到
  // 分开（中心点在两者之间，放大后都还在视野里），外框不能重叠。
  const zoomIn = frame.locator(".leaflet-control-zoom-in");
  let view = await waitForMapIdle(frame);
  for (
    let step = 0;
    step < 4 && (await clustersOverlap(greenlaneCluster, papatoetoeCluster));
    step += 1
  ) {
    await zoomIn.click();
    view = await waitForMapIdle(frame, view);
  }
  expect(await clustersOverlap(greenlaneCluster, papatoetoeCluster)).toBe(
    false,
  );
  await takeShot(testInfo, "worker-2448-map-390-en.png", page, frame, [
    greenlaneCluster,
    papatoetoeCluster,
    attributionLinks,
  ]);

  // 点开 Greenlane 聚合点：弹出框里恰好本文件那两张卡。
  await greenlaneCluster.click();
  const popup = frame.locator(".leaflet-popup");
  await expect(popup).toHaveCount(1);
  const popupCards = popup.getByRole("link");
  await expect(popupCards).toHaveCount(2);
  await expect(
    popup.getByText(EN.greenlaneCluster, { exact: true }),
  ).toBeVisible();
  const greenlaneACardLink = popup.locator(
    `a[href="/worker/jobs/${greenlaneAId}"]`,
  );
  const greenlaneBCardLink = popup.locator(
    `a[href="/worker/jobs/${greenlaneBId}"]`,
  );
  await expect(greenlaneACardLink).toHaveCount(1);
  await expect(
    greenlaneACardLink.getByText(GREENLANE_A_TITLE, { exact: true }),
  ).toBeVisible();
  await expect(greenlaneBCardLink).toHaveCount(1);
  await expect(
    greenlaneBCardLink.getByText(GREENLANE_B_TITLE, { exact: true }),
  ).toBeVisible();
  // 门牌不下发：卡片的唯一性上面已断言，再做否定断言（#1101）。
  await expect(popup).not.toContainText(PICKUP_STREET);

  // 弹出框打开会 autoPan 平移地图：停稳再截。
  await waitForMapIdle(frame);
  await takeShot(testInfo, "worker-2448-popup-390-en.png", page, popup, [
    popupCards.nth(0),
  ]);
});

test("详情与抢单（en，390×844）：详情不含门牌，Grab 成功落 Assignment 页出现 Grabbed；截图（#2448）", async ({}, testInfo) => {
  // 从弹出框进详情（上一段结束时弹出框还开着）：点 Greenlane A 的卡。
  const popup = page
    .getByTestId("job-map")
    .locator(".leaflet-popup");
  const greenlaneACardLink = popup.locator(
    `a[href="/worker/jobs/${greenlaneAId}"]`,
  );
  await expect(greenlaneACardLink).toHaveCount(1);
  await greenlaneACardLink.click();
  await expect(page).toHaveURL(new RegExp(`/worker/jobs/${greenlaneAId}$`));

  // 区域行先断言存在且唯一，再否定断言门牌（#1101）。本票只用取货单
  //（非送货单），区域行是没有 testid 的普通 span，按文案定位。
  const locationArea = page.getByText("Greenlane, Auckland", { exact: true });
  await expect(locationArea).toHaveCount(1);
  await expect(locationArea).not.toContainText(PICKUP_STREET);
  // 整页（含 SSR loader 数据）不下发门牌：Grab 前 street restricted（#164）。
  expect(await page.content()).not.toContain(PICKUP_STREET);

  // Grab 前截整页详情图。
  await takeFullShot(testInfo, "worker-2448-detail-390-en.png", page);

  await page.getByRole("button", { name: EN.grab, exact: true }).click();
  await expect(page).toHaveURL(/\/worker\/assignments\/[0-9a-f-]+$/);
  // 状态徽章在 h1 里；详情页顶部 Timeline 也有「Grabbed」节点，按 heading
  // 限定到徽章，避免命中两个元素（写法同 main-flow）。
  await expect(
    page
      .getByRole("heading", { level: 1 })
      .locator("span", { hasText: EN.grabbed }),
  ).toBeVisible();
  await takeFullShot(testInfo, "worker-2448-grabbed-390-en.png", page);

  // 不外泄：先确认拦到了瓦片请求（防空过；列表 .data 请求由
  // assertNoCoordinateLeak 的 requireJobsData 断言），再断言整场所有请求、
  // 地址与页面链接都不含设备坐标。
  expect(tileRequests).toBeGreaterThan(0);
  await assertNoCoordinateLeak(page, requests, true, DEVICE);
  expect(pageErrors).toEqual([]);
});
