// 抢单页地图（3d）：地图视图 390px e2e（#2576，父票 #2447 验收 4 / 5；
// ADR 0020「设备定位不上传服务器」）。Worker（常驻 Ōtāhuhu）在 390×844
// 视口从底部导航进 Jobs，点「使用当前位置」（stub 定位）后切到地图：
// 1. 地图：?view=map、Leaflet 容器可见、署名链接恰好 1 个；
// 2. 聚合点：本文件在 Penrose 发的两张单聚成数字「2」，Ellerslie 一张「1」；
// 3. 弹出卡片：点 Penrose 聚合点，弹出框里恰好 2 张卡片，标题、价格、时间
//    窗口、距离（按当前位置现算、带「按当前位置」标注）都在；
// 4. 半径：点「10 km」后它 aria-pressed=true、「20 km」变 false。
// en / zh-CN 各走一遍、各留四张截图，切换项、半径按钮、署名、未上图提示
// （如出现）按元素断言为对应语言的文案。
// 不外泄：整场用 context 的 request 事件收集所有请求（URL、请求体、头，
// 含 .data 请求与 LINZ 瓦片请求），断言都不含设备坐标字符串；断言前先
// 确认收集到了请求、有列表 .data 请求、拦截到了瓦片请求（防空过）。
// 瓦片请求的 z/x/y 是 ADR 0020 允许发给 LINZ 的底图请求，同样过这道断言。
//
// 底图：e2e/run.ts 固定配了假 key（LINZ_BASEMAPS_API_KEY），瓦片请求在
// 本文件用 context.route 拦下、回一张 1×1 PNG，不访问外网（沙箱内网
// 隔离，漏拦的请求会挂到超时）。
//
// 账号本文件专用（worker-2576 / requester-2576）。列表与地图是所有 spec
// 共用的（演示种子在 Mount Wellington 有单、别的 spec 在 Ōtāhuhu / Mount
// Eden 发单），本文件只用没人用的 Penrose / Ellerslie 并只断言自己的单。
// 设备坐标取 Penrose 与 Ellerslie 之间、不等于任何 suburb 中心点也不等于
// 常驻区域中心点的一点，坐标字符串才断言得出来。
import {
  expect,
  test,
  type BrowserContext,
  type Page,
  type TestInfo,
} from "@playwright/test";

import { PRESET_CATEGORIES } from "../app/core/category";
import { roundDistanceKm } from "../app/core/distance-rounding";
import { EQUIPMENT_IDS } from "../app/core/equipment";
import { haversineKm, type LatLng } from "../app/core/geo";
import { lookupSuburb } from "../app/core/nz-suburbs";
import type { Lang } from "../app/i18n";
import { formatTimeWindow } from "../app/i18n/datetime";
import { formatDistanceKm } from "../app/i18n/distance-format";
import { LINZ_ATTRIBUTION_URL } from "../app/worker/job-map-frame";
import { repo } from "./support/db";
import { cancelE2eJob, publishE2eJobStartingSoon } from "./support/flow";
import {
  MOBILE_390,
  TILE_PATTERN,
  TILE_PNG,
  clustersOverlap,
  takeShot,
  waitForMapIdle,
  zoomUntil,
} from "./support/job-map";
import {
  assertNoCoordinateLeak,
  collectRequests,
  geoCalls,
  stubGeolocation,
  type CollectedRequest,
  type E2eFix,
} from "./support/geolocation";
import { switchLang } from "./support/lang";
import { login } from "./support/login";
import { clickNav, forbidDirectNavigation } from "./support/navigation";

const WORKER = {
  id: "worker-2576",
  phone: "+64212576001",
  role: "worker" as const,
};
const REQUESTER = {
  id: "requester-2576",
  phone: "+64212576002",
  role: "requester" as const,
};
const PENROSE_A_TITLE = "E2E map 2576 Penrose job A";
const PENROSE_B_TITLE = "E2E map 2576 Penrose job B";
const ELLERSLIE_TITLE = "E2E map 2576 Ellerslie job";

const PENROSE_LOOKUP = lookupSuburb("Penrose", "Auckland");
const ELLERSLIE_LOOKUP = lookupSuburb("Ellerslie", "Auckland");
const HOME_LOOKUP = lookupSuburb("Ōtāhuhu", "Auckland");
if (
  PENROSE_LOOKUP === undefined ||
  ELLERSLIE_LOOKUP === undefined ||
  HOME_LOOKUP === undefined
) {
  throw new Error("Penrose / Ellerslie / Ōtāhuhu 没有中心点");
}
const PENROSE: LatLng = PENROSE_LOOKUP;
/** 设备坐标：Penrose 与 Ellerslie 之间，五位小数，不落在任何中心点上。 */
const DEVICE: LatLng = { lat: -36.90713, lng: 174.80539 };
for (const center of [PENROSE_LOOKUP, ELLERSLIE_LOOKUP, HOME_LOOKUP]) {
  if (center.lat === DEVICE.lat || center.lng === DEVICE.lng) {
    throw new Error("设备坐标不能与 suburb 中心点重合");
  }
}
const DEVICE_FIX: E2eFix = {
  latitude: DEVICE.lat,
  longitude: DEVICE.lng,
  accuracy: 10,
};

/** 两种语言下按元素断言的文案（照字典原文写，不从字典读）。 */
interface Copy {
  nav: RegExp;
  jobsItem: RegExp;
  useCurrent: string;
  useHome: string;
  noteCurrent: string;
  basis: string;
  viewLabel: string;
  list: string;
  map: string;
  radiusLabel: string;
  radius: (km: number) => string;
  attribution: string;
  attributionPrefix: string;
  penroseCluster: string;
  ellerslieCluster: string;
  penroseMarker: string;
  ellerslieMarker: string;
  close: string;
  unplaced: RegExp;
}
const COPY: Record<"en" | "zh-CN", Copy> = {
  en: {
    nav: /Worker main navigation/,
    jobsItem: /^Jobs$/,
    // #2626：按钮可见文字是短文案（完整文案仍在 aria-label 上）。
    useCurrent: "Current location",
    useHome: "Home address",
    noteCurrent: "Distances are estimated from your current location",
    basis: "by current location",
    viewLabel: "View",
    list: "List",
    map: "Map",
    radiusLabel: "Radius",
    radius: (km) => `${km} km`,
    attribution: "CC BY 4.0",
    attributionPrefix: "© Toitū Te Whenua LINZ",
    // cluster* 是弹出框标题（clusterHeading，不带大类名）；marker* 是
    // 地图标注的 aria-label（#2724：后面接大类名）。
    penroseCluster: "2 jobs in Penrose, Auckland",
    ellerslieCluster: "1 job in Ellerslie, Auckland",
    penroseMarker: "2 jobs in Penrose, Auckland: Repair & install",
    ellerslieMarker: "1 job in Ellerslie, Auckland: Repair & install",
    close: "Close",
    unplaced: /^\d+ jobs can't be placed on the map — see the list$/,
  },
  "zh-CN": {
    nav: /工人主导航/,
    jobsItem: /^抢单$/,
    useCurrent: "当前位置",
    useHome: "改回常驻地址",
    noteCurrent: "距离按你的当前位置估算",
    basis: "按当前位置",
    viewLabel: "视图",
    list: "列表",
    map: "地图",
    radiusLabel: "半径",
    radius: (km) => `${km} 公里`,
    attribution: "CC BY 4.0",
    attributionPrefix: "© Toitū Te Whenua LINZ",
    penroseCluster: "Penrose, Auckland 有 2 张单",
    ellerslieCluster: "Ellerslie, Auckland 有 1 张单",
    penroseMarker: "Penrose, Auckland 有 2 张单：维修安装",
    ellerslieMarker: "Ellerslie, Auckland 有 1 张单：维修安装",
    close: "关闭",
    unplaced: /^\d+ 张单的区域没法标在地图上，请在列表里查看$/,
  },
};

/** 弹出卡片的期望距离：与客户端同一口径现算（haversine + 取整 + formatDistanceKm）。 */
const penroseDistance = (lang: Lang, copy: Copy) =>
  `${formatDistanceKm(lang, roundDistanceKm(haversineKm(DEVICE, PENROSE)))} · ${copy.basis}`;

let context: BrowserContext;
let page: Page;
let penroseA: { id: string; timeWindow: { start: Date; end: Date } };
let penroseB: { id: string; timeWindow: { start: Date; end: Date } };
let ellerslieJobId: string;
let tileRequests = 0;
const requests: CollectedRequest[] = [];
const pageErrors: string[] = [];

test.describe.configure({ mode: "serial" });

test.beforeAll(async ({ browser }) => {
  // 建号查重再插：超时重跑 beforeAll 会撞 users 主键（写法同 #2498）。
  if ((await repo.getUser(WORKER.id)) === undefined) {
    await repo.createUser(WORKER);
  }
  if ((await repo.getUser(REQUESTER.id)) === undefined) {
    await repo.createUser(REQUESTER);
  }
  // 常驻 Ōtāhuhu、全 Category / Equipment、半径 50：三张单都在列表里。
  await repo.saveWorkerProfile({
    userId: WORKER.id,
    homeSuburb: "Ōtāhuhu",
    homeCity: "Auckland",
    radiusKm: 50,
    categoryIds: PRESET_CATEGORIES.map((category) => category.id),
    equipment: [...EQUIPMENT_IDS],
  });
  const penroseAddress = { suburb: "Penrose", city: "Auckland" };
  // 抢单页分页后（#3089，一页 30 张，默认按开始时间，距离相同也按开始
  // 时间）：本文件要停在第 1 页（地图只画当前页），发开始时间约 1 小时
  // 后的单排到第 1 页。
  penroseA = await publishE2eJobStartingSoon(
    REQUESTER.id,
    PENROSE_A_TITLE,
    "general-repair",
    penroseAddress,
  );
  penroseB = await publishE2eJobStartingSoon(
    REQUESTER.id,
    PENROSE_B_TITLE,
    "general-repair",
    penroseAddress,
  );
  ellerslieJobId = (
    await publishE2eJobStartingSoon(REQUESTER.id, ELLERSLIE_TITLE, "general-repair", {
      suburb: "Ellerslie",
      city: "Auckland",
    })
  ).id;

  context = await browser.newContext({ viewport: MOBILE_390 });
  collectRequests(context, requests);
  // 瓦片一律拦下回 1×1 PNG（不访问外网），并计数给防空过断言用。
  await context.route(TILE_PATTERN, async (route) => {
    tileRequests += 1;
    await route.fulfill({ status: 200, contentType: "image/png", body: TILE_PNG });
  });
  page = await context.newPage();
  page.on("pageerror", (error) => pageErrors.push(String(error)));
  // en 用例点一次、zh 用例改回常驻后再点一次：两次都给同一个设备坐标，
  // 多出来的调用按拒绝处理（用例会因失败提示或计数不对当场红）。
  await stubGeolocation(page, { 1: DEVICE_FIX, 2: DEVICE_FIX });
  await login(page, WORKER.phone, "/");
  forbidDirectNavigation(page);
});

test.afterAll(async () => {
  await context?.close();
  for (const jobId of [penroseA?.id, penroseB?.id, ellerslieJobId]) {
    if (jobId !== undefined) {
      await cancelE2eJob(REQUESTER.id, jobId);
    }
  }
});

/**
 * 地图视图四步（en / zh-CN 共用）：调用前页面已在列表、已拿到当前位置。
 * 每张截图前按元素断言对应状态。
 */
async function walkMapView(
  testInfo: TestInfo,
  lang: "en" | "zh-CN",
): Promise<void> {
  const copy = COPY[lang];
  const tilesBefore = tileRequests;

  // 1. 地图：切换项是对应语言，点「地图」进 ?view=map。
  const viewNav = page.getByRole("navigation", { name: copy.viewLabel, exact: true });
  const listLink = viewNav.getByRole("link", { name: copy.list, exact: true });
  const mapLink = viewNav.getByRole("link", { name: copy.map, exact: true });
  await expect(listLink).toHaveAttribute("aria-current", "page");
  await mapLink.click();
  await expect(page).toHaveURL(/\/worker\/jobs\?view=map$/);
  await expect(mapLink).toHaveAttribute("aria-current", "page");
  await expect(listLink).not.toHaveAttribute("aria-current", "page");
  const frame = page.getByTestId("job-map");
  await expect(page.getByTestId("job-map-unavailable")).toHaveCount(0);
  await expect(frame.locator(".leaflet-container")).toBeVisible();
  const attributionLinks = frame.locator(`a[href="${LINZ_ATTRIBUTION_URL}"]`);
  await expect(attributionLinks).toHaveCount(1);
  await expect(attributionLinks).toHaveText(copy.attribution);
  await expect(page.getByTestId("job-map-attribution")).toContainText(
    copy.attributionPrefix,
  );
  const radius = frame.getByRole("group", { name: copy.radiusLabel, exact: true });
  await expect(radius).toHaveCount(1);
  const radiusButton = (km: number) =>
    radius.getByRole("button", { name: copy.radius(km), exact: true });
  for (const km of [10, 20, 50]) {
    await expect(radiusButton(km)).toHaveCount(1);
  }
  await expect(radiusButton(20)).toHaveAttribute("aria-pressed", "true");
  // 未上图提示只在有单缺中心点时出现（别的 spec 的单可能触发）：出现
  // 就必须是对应语言的整句。
  const unplaced = page.getByTestId("job-map-unplaced");
  if ((await unplaced.count()) > 0) {
    await expect(unplaced).toHaveCount(1);
    await expect(unplaced).toHaveText(copy.unplaced);
  }
  // 底图真的请求了瓦片，并被拦下（不访问外网）。
  await expect.poll(() => tileRequests).toBeGreaterThan(tilesBefore);
  // 半径圈的 fitBounds 是带动画的缩放：停稳再截、再往下点。
  await waitForMapIdle(frame);
  await takeShot(testInfo, `worker-2576-map-390-${lang}.png`, page, frame, [
    attributionLinks,
    radius,
  ]);

  // 2. 聚合点（#2724）：Penrose 两张单（general-repair）聚成单类标注、
  // 右上角数量角标「2」；Ellerslie 一张单没有数字，只显示大类图标。
  const penroseCluster = frame.getByRole("img", {
    name: copy.penroseMarker,
    exact: true,
  });
  const ellerslieCluster = frame.getByRole("img", {
    name: copy.ellerslieMarker,
    exact: true,
  });
  // 聚合点按 44px 屏幕距离合并（#2737）：半径圈定的 z10 下 Penrose 与
  // Ellerslie 相距约 20px、并成一个合并点（z11 仍只有 40px），各自带
  // suburb 名的标注不存在；先放大到 z12（约 80px）让两者分开，再断言
  // 各自的标注与角标。
  await zoomUntil(
    frame,
    async () =>
      (await penroseCluster.count()) === 1 &&
      (await ellerslieCluster.count()) === 1,
  );
  await expect(penroseCluster).toHaveCount(1);
  await expect(penroseCluster.locator(".jm-badge")).toHaveText("2");
  await expect(penroseCluster.locator(".jm-pin")).toHaveCount(1);
  await expect(ellerslieCluster).toHaveCount(1);
  // 单类 1 单不显示数字：先断言图标元素存在，再断言没有角标。
  await expect(ellerslieCluster.locator(".jm-pin")).toHaveCount(1);
  await expect(ellerslieCluster.locator(".jm-badge")).toHaveCount(0);
  // 两个聚合点在截图里都要看得到类型标识：按半径圈定的缩放下 Penrose
  // 和 Ellerslie 的图钉几乎叠在一起，像用户一样点地图左下角「+」放大到
  // 分开（中心点在两者之间，放大后都还在视野里），外框不能重叠。
  const zoomIn = frame.locator(".leaflet-control-zoom-in");
  let view = await waitForMapIdle(frame);
  for (
    let step = 0;
    step < 4 && (await clustersOverlap(penroseCluster, ellerslieCluster));
    step += 1
  ) {
    await zoomIn.click();
    view = await waitForMapIdle(frame, view);
  }
  expect(await clustersOverlap(penroseCluster, ellerslieCluster)).toBe(false);
  await takeShot(testInfo, `worker-2576-cluster-390-${lang}.png`, page, penroseCluster, [
    ellerslieCluster,
  ]);

  // 3. 弹出卡片：点 Penrose 聚合点，弹出框里恰好本文件那两张卡片。
  await penroseCluster.click();
  const popup = frame.locator(".leaflet-popup");
  await expect(popup).toHaveCount(1);
  const popupCards = popup.getByRole("link");
  await expect(popupCards).toHaveCount(2);
  await expect(
    popup.getByText(copy.penroseCluster, { exact: true }),
  ).toBeVisible();
  await expect(
    popup.getByRole("button", { name: copy.close, exact: true }),
  ).toBeVisible();
  for (const [job, title] of [
    [penroseA, PENROSE_A_TITLE],
    [penroseB, PENROSE_B_TITLE],
  ] as const) {
    const card = popup.locator(`a[href="/worker/jobs/${job.id}"]`);
    await expect(card).toHaveCount(1);
    await expect(card.getByText(title, { exact: true })).toBeVisible();
    await expect(card.getByTestId("job-price")).toBeVisible();
    await expect(card.getByTestId("job-price")).toContainText("$");
    await expect(
      card.getByText(formatTimeWindow(job.timeWindow, lang), { exact: true }),
    ).toBeVisible();
    await expect(card.getByTestId("job-distance")).toHaveText(
      penroseDistance(lang, copy),
    );
  }
  // 弹出框打开会 autoPan 平移地图：停稳再截。
  await waitForMapIdle(frame);
  await takeShot(testInfo, `worker-2576-popup-390-${lang}.png`, page, popup, [
    // 卡片列表在弹出框里限高（max-h-72）内部滚动，390×844 下只放得下
    // 第一张整卡；第二张靠上面按元素的断言，不要求在截图里。
    popupCards.nth(0),
  ]);

  // 4. 半径：点 10 km（中文「10 公里」），它选中、20 km 取消，弹出框关掉。
  await radiusButton(10).click();
  await expect(radiusButton(10)).toHaveAttribute("aria-pressed", "true");
  await expect(radiusButton(20)).toHaveAttribute("aria-pressed", "false");
  await expect(radius.locator("button[aria-pressed='true']")).toHaveCount(1);
  await expect(popup).toHaveCount(0);
  await waitForMapIdle(frame);
  await takeShot(testInfo, `worker-2576-radius-390-${lang}.png`, page, radius, [
    attributionLinks,
  ]);

  // 不外泄：先确认收集到了请求、有拦下的瓦片请求且也进了收集（防空过），
  // 再断言所有请求、地址与页面链接都不含设备坐标。
  expect(
    requests.filter((request) =>
      request.url.startsWith("https://basemaps.linz.govt.nz/"),
    ).length,
  ).toBeGreaterThan(0);
  await assertNoCoordinateLeak(page, requests, true, DEVICE);
  expect(pageErrors).toEqual([]);
}

test("地图视图（en，390×844）：当前位置不上传；地图、聚合点、弹出卡片、半径四张截图（#2576）", async ({}, testInfo) => {
  const copy = COPY.en;
  await clickNav(page, copy.nav, copy.jobsItem);
  const useCurrent = page.getByTestId("use-current-location");
  await expect(useCurrent).toHaveText(copy.useCurrent);
  await useCurrent.click();
  await expect(page.getByTestId("distance-note")).toHaveText(copy.noteCurrent);
  await expect(page.getByTestId("location-failed")).toHaveCount(0);
  await expect.poll(() => geoCalls(page)).toBe(1);

  await walkMapView(testInfo, "en");
});

test("地图视图（zh-CN，390×844）：同样四步、文案为中文，当前位置不上传（#2576）", async ({}, testInfo) => {
  const copy = COPY["zh-CN"];
  await switchLang(page, "zh-CN", "/worker/jobs");
  // 整页跳转后从 sessionStorage 恢复成当前位置：先改回常驻，再在中文
  // 页面上点一次「使用当前位置」（stub 第 2 次调用给同一坐标）。
  const useHome = page.getByTestId("use-home-location");
  await expect(useHome).toHaveText(copy.useHome);
  await useHome.click();
  const useCurrent = page.getByTestId("use-current-location");
  await expect(useCurrent).toHaveText(copy.useCurrent);
  await useCurrent.click();
  await expect(page.getByTestId("distance-note")).toHaveText(copy.noteCurrent);
  await expect(page.getByTestId("location-failed")).toHaveCount(0);
  await expect.poll(() => geoCalls(page)).toBe(2);

  try {
    await walkMapView(testInfo, "zh-CN");
  } finally {
    // users.lang 账号共享：恢复 en，重跑时 en 用例从英文开始。
    await switchLang(page, "en", "/worker/jobs");
  }
});
