// 抢单页地图（2b）场景 e2e（#2498，父票 #2446 的 Scenario；ADR 0020
// 「设备定位不上传服务器」）：Worker（常驻 Ōtāhuhu）从底部导航进 Jobs
// 列表——
// 1. 拒绝定位：点「使用当前位置」后按钮下出一句提示（en / zh-CN 各断言
//    文案并各留 390×844 截图），距离与「按距离」排序仍按常驻区域，页面
//    不报错；
// 2. 失败后再成功：提示清掉，距离与排序改按当前位置（stub 按调用次序
//    发坐标，没配到的调用按 code 1 拒绝——「换一个给定位的 stub 再点」
//    用 sessionStorage 放一次性的成功坐标模拟）；
// 3. 给定位：卡片标「按当前位置」、「按距离」按当前位置由近到远，切换
//    排序、往返详情页（重新挂载）后从 sessionStorage 恢复、定位 stub
//    整场只被调用 1 次；en / zh-CN 各留 390×844 截图；zh 截图后在
//    「按当前位置」页上再点一次被拒绝：提示出现，距离与说明回到常驻
//    估算，sessionStorage 里的定位清掉；
// 4. 不外泄：整场用 context 的 request 事件收集所有请求（URL、POST
//    数据、头），断言坐标（原始字符串与 toFixed(2..6)）不出现在任何
//    请求里，page.url() 与页面上的 a[href] / form[action] / input 值
//    也不含坐标；断言前先确认请求数 > 0 且有列表 .data 请求（防空过）；
// 5. 无 JS：SSR 的常驻区域版本照常，没有按钮、没有提示。
//
// 账号本文件专用（worker-2498 / requester-2498），不碰种子 worker-1。
// 发码 60 秒限频：只在第一个 context 登录一次，第二个 context 复用
// storageState（同一账号）。stub 的调用计数记在 sessionStorage（键
// e2e.geoCalls，跨文档持久——往返详情页后仍能断言总次数），不与应用的
// 键冲突；列表是所有 spec 共用的，卡片一律按 href 定位、只比较自己发的
// 两张卡的相对顺序。en 是新账号默认语言，zh-CN 用 switchLang 走真实的
// /lang action，每个 zh 用例收尾恢复 en（users.lang 全账号共享）。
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
import { formatDistanceKm } from "../app/i18n/distance-format";
import { repo } from "./support/db";
import { cancelE2eJob, publishE2eJob } from "./support/flow";
import { switchLang } from "./support/lang";
import { login } from "./support/login";
import { clickNav, forbidDirectNavigation } from "./support/navigation";
import { fullPageScreenshot } from "./support/screenshot";

const WORKER = {
  id: "worker-2498",
  phone: "+64212498001",
  role: "worker" as const,
};
const REQUESTER = {
  id: "requester-2498",
  phone: "+64212498002",
  role: "requester" as const,
};
/** 票面验收的 390px 手机视口。 */
const MOBILE = { width: 390, height: 844 };
const MW_JOB_TITLE = "E2E current location 2498 Mount Wellington job";
const OTA_JOB_TITLE = "E2E current location 2498 Ōtāhuhu job";

/** 伪造定位的坐标形状（写法同 location-mismatch-scenario / main-flow）。 */
type E2eFix = { latitude: number; longitude: number; accuracy: number };
/** e2e.nextFix 的序列化形状：坐标可写成 "NaN" / "Infinity"（#2577）。 */
type RawFix = {
  latitude: number | string;
  longitude: number | string;
  accuracy: number | string;
};

const EN = {
  nav: /Worker main navigation/,
  jobsItem: /^Jobs$/,
  sortDistance: "Distance",
  sortStart: "Start time",
  basis: "by current location",
  noteCurrent: "Distances are estimated from your current location",
  useHome: "Use home address",
  useCurrent: "Use current location",
  failed:
    "Couldn't get your location — distances are still estimated from your home area.",
};
const ZH = {
  nav: /工人主导航/,
  jobsItem: /^抢单$/,
  basis: "按当前位置",
  noteCurrent: "距离按你的当前位置估算",
  useHome: "改回常驻地址",
  failed: "没拿到当前位置，距离仍按常驻地址估算。",
};

// 期望距离与顺序在测试进程里按与服务端同一口径现算（haversine + 取整 +
// 同一 formatDistanceKm），不写死：常驻 Ōtāhuhu 时 Ōtāhuhu 单 <1 km、
// Mount Wellington 单 ~3 km；定位给 Mount Wellington 中心点后正好反过来。
const HOME_LOOKUP = lookupSuburb("Ōtāhuhu", "Auckland");
const MW_LOOKUP = lookupSuburb("Mount Wellington", "Auckland");
if (HOME_LOOKUP === undefined || MW_LOOKUP === undefined) {
  throw new Error("Ōtāhuhu / Mount Wellington 没有中心点");
}
// 查过存在性后固化成非可空类型（函数体内用不到窄化结果）。
const HOME: LatLng = HOME_LOOKUP;
const MW_CENTER: LatLng = MW_LOOKUP;
const km = (from: LatLng, to: LatLng) => roundDistanceKm(haversineKm(from, to));
const HOME_OTA_EN = formatDistanceKm("en", km(HOME, HOME));
const HOME_MW_EN = formatDistanceKm("en", km(HOME, MW_CENTER));
const HOME_OTA_ZH = formatDistanceKm("zh-CN", km(HOME, HOME));
const HOME_MW_ZH = formatDistanceKm("zh-CN", km(HOME, MW_CENTER));
const CURRENT_MW_EN = `${formatDistanceKm("en", km(MW_CENTER, MW_CENTER))} · ${EN.basis}`;
const CURRENT_OTA_EN = `${formatDistanceKm("en", km(MW_CENTER, HOME))} · ${EN.basis}`;
const CURRENT_MW_ZH = `${formatDistanceKm("zh-CN", km(MW_CENTER, MW_CENTER))} · ${ZH.basis}`;
const CURRENT_OTA_ZH = `${formatDistanceKm("zh-CN", km(MW_CENTER, HOME))} · ${ZH.basis}`;
/** 设备坐标：Mount Wellington 中心点（给定位 / 失败后再成功共用）。 */
const DEVICE_FIX: E2eFix = {
  latitude: MW_CENTER.lat,
  longitude: MW_CENTER.lng,
  accuracy: 10,
};

/**
 * 伪造定位（写法照 location-mismatch-scenario 的 addInitScript stub）：
 * 按调用次序发 coordsByCall 里的坐标，没配到的那次按 code 1 拒绝。调用
 * 次数记进 sessionStorage（跨文档持久）；点击前往 sessionStorage 放
 * e2e.nextFix 可让下一次调用成功返回这组坐标（模拟「换一个给定位的
 * stub」再点一次）。
 */
async function stubGeolocation(
  page: Page,
  coordsByCall: Record<number, E2eFix | undefined>,
): Promise<void> {
  await page.addInitScript(
    ({ coordsByCall }: { coordsByCall: Record<number, E2eFix | undefined> }) => {
      Object.defineProperty(Navigator.prototype, "geolocation", {
        configurable: true,
        get: () => ({
          getCurrentPosition(
            success: PositionCallback,
            error?: PositionErrorCallback | null,
          ) {
            const calls =
              Number(sessionStorage.getItem("e2e.geoCalls") ?? "0") + 1;
            sessionStorage.setItem("e2e.geoCalls", String(calls));
            const raw = sessionStorage.getItem("e2e.nextFix");
            sessionStorage.removeItem("e2e.nextFix");
            // e2e.nextFix 由测试自己写入，形状固定（RawFix）；坐标可以是
            // "NaN" / "Infinity" 字符串（JSON 表达不了非有限数），在这里
            // 经 Number() 还原成真正的非有限数字（#2577）。
            const parsed =
              raw === null ? undefined : (JSON.parse(raw) as RawFix);
            const fix: E2eFix | undefined =
              parsed === undefined
                ? coordsByCall[calls]
                : {
                    latitude: Number(parsed.latitude),
                    longitude: Number(parsed.longitude),
                    accuracy: Number(parsed.accuracy),
                  };
            setTimeout(() => {
              if (fix === undefined) {
                error?.({
                  code: 1,
                  message: "denied",
                } as GeolocationPositionError);
              } else {
                success({
                  coords: fix,
                  timestamp: Date.now(),
                } as GeolocationPosition);
              }
            }, 0);
          },
        }),
      });
    },
    { coordsByCall },
  );
}

/** stub 的调用总次数（sessionStorage 持久，跨排序切换与详情往返）。 */
const geoCalls = (page: Page) =>
  page.evaluate(() => Number(sessionStorage.getItem("e2e.geoCalls") ?? "0"));

/** 「下一次调用给定位」的一次性坐标（stub 读取后即清掉）。 */
const armNextFix = (page: Page, fix: RawFix = DEVICE_FIX): Promise<void> =>
  page.evaluate((next) => {
    sessionStorage.setItem("e2e.nextFix", JSON.stringify(next));
  }, fix);

interface CollectedRequest {
  url: string;
  postData: string | null;
  headers: Record<string, string>;
}

/** 收集整个 context 的所有请求（不外泄断言的原始材料）。 */
function collectRequests(
  context: BrowserContext,
  into: CollectedRequest[],
): void {
  context.on("request", (request) => {
    let postData: string | null = null;
    try {
      postData = request.postData();
    } catch {
      postData = "(unreadable body)";
    }
    into.push({
      url: request.url(),
      postData,
      headers: request.headers(),
    });
  });
}

/** 断言用的坐标字符串：lat / lng 的原始字符串与 toFixed(2..6)。 */
function coordNeedles(fix: { lat: number; lng: number }): string[] {
  const needles = new Set<string>();
  for (const value of [fix.lat, fix.lng]) {
    needles.add(String(value));
    for (let digits = 2; digits <= 6; digits++) {
      needles.add(value.toFixed(digits));
    }
  }
  return [...needles];
}

/**
 * 坐标不外泄（#2498 验收 2）：所有收集到的请求（URL、POST 数据、每个
 * 头）与 page.url()、页面上的 a[href] / form[action] / input 值都不含
 * 坐标。断言前先确认非空过：请求数 > 0；requireJobsData 时还要求至少
 * 一条列表 .data 请求（客户端导航真的发生过）。
 */
async function assertNoCoordinateLeak(
  page: Page,
  requests: CollectedRequest[],
  requireJobsData: boolean,
): Promise<void> {
  expect(requests.length).toBeGreaterThan(0);
  const jobsDataCount = requests.filter((request) =>
    request.url.includes("/worker/jobs.data"),
  ).length;
  if (requireJobsData) {
    expect(jobsDataCount).toBeGreaterThanOrEqual(1);
  }
  const needles = coordNeedles(MW_CENTER);
  for (const request of requests) {
    for (const needle of needles) {
      expect(request.url).not.toContain(needle);
      if (request.postData !== null) {
        expect(request.postData).not.toContain(needle);
      }
      for (const value of Object.values(request.headers)) {
        expect(value).not.toContain(needle);
      }
    }
  }
  for (const needle of needles) {
    expect(page.url()).not.toContain(needle);
  }
  const leaked = await page.evaluate(
    ({ needles }: { needles: string[] }) =>
      [
        ...document.querySelectorAll("a[href], form[action], input"),
      ]
        .map((el) =>
          [
            el.getAttribute("href"),
            el.getAttribute("action"),
            (el as HTMLInputElement).value,
          ]
            .filter((v): v is string => typeof v === "string")
            .join("\n"),
        )
        .filter((text) => needles.some((needle) => text.includes(needle))),
    { needles },
  );
  expect(leaked).toEqual([]);
}

/** 自己发的两张卡的定位器与卡片距离元素（列表共用，按 href 找）。 */
const mwCard = (page: Page) => page.locator(`a[href="/worker/jobs/${mwJobId}"]`);
const otaCard = (page: Page) =>
  page.locator(`a[href="/worker/jobs/${otaJobId}"]`);
const mwDistance = (page: Page) => mwCard(page).getByTestId("job-distance");
const otaDistance = (page: Page) => otaCard(page).getByTestId("job-distance");

/** 卡片相对顺序（照 main-flow #2497 用例的写法）：只比自己发的两张卡。 */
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

/** 390×844 全页截图：按票面命名存进 test-results 并挂成附件。 */
async function takeShot(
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

let deniedContext: BrowserContext;
let deniedPage: Page;
let grantedContext: BrowserContext;
let grantedPage: Page;
let mwJobId: string;
let otaJobId: string;
const deniedRequests: CollectedRequest[] = [];
const grantedRequests: CollectedRequest[] = [];
const noJsRequests: CollectedRequest[] = [];
const deniedPageErrors: string[] = [];
const grantedPageErrors: string[] = [];

test.describe.configure({ mode: "serial" });

test.beforeAll(async ({ browser }) => {
  // 建号查重再插：超时重跑 beforeAll 会撞 users 主键（写法同 #2466）。
  if ((await repo.getUser(WORKER.id)) === undefined) {
    await repo.createUser(WORKER);
  }
  if ((await repo.getUser(REQUESTER.id)) === undefined) {
    await repo.createUser(REQUESTER);
  }
  // Worker 资料（写法同 location-mismatch-scenario）：常驻 Ōtāhuhu、
  // 全 Category / Equipment、半径 50（两张单都在范围内、列表非空）。
  await repo.saveWorkerProfile({
    userId: WORKER.id,
    homeSuburb: "Ōtāhuhu",
    homeCity: "Auckland",
    radiusKm: 50,
    categoryIds: PRESET_CATEGORIES.map((category) => category.id),
    equipment: [...EQUIPMENT_IDS],
  });
  // 两张自发单：默认地址（Mount Wellington）一张、Ōtāhuhu 一张——常驻
  // 口径与当前位置口径下「按距离」的相对顺序正好相反。
  mwJobId = (await publishE2eJob(REQUESTER.id, MW_JOB_TITLE)).id;
  otaJobId = (
    await publishE2eJob(REQUESTER.id, OTA_JOB_TITLE, "general-repair", undefined, undefined, {
      suburb: "Ōtāhuhu",
      city: "Auckland",
    })
  ).id;

  // 拒绝定位的 context：stub 没配任何坐标，每次调用都按 code 1 拒绝。
  deniedContext = await browser.newContext({ viewport: MOBILE });
  deniedPage = await deniedContext.newPage();
  collectRequests(deniedContext, deniedRequests);
  deniedPage.on("pageerror", (error) => deniedPageErrors.push(String(error)));
  await stubGeolocation(deniedPage, {});
  await login(deniedPage, WORKER.phone, "/");
  forbidDirectNavigation(deniedPage);

  // 给定位的 context：复用同一账号的会话（storageState 不带 sessionStorage，
  // 计数从 0 开始）；第一次调用给 Mount Wellington 中心点，多出来的调用
  // 按拒绝处理——恢复路径若再请求定位，用例会当场红。
  grantedContext = await browser.newContext({
    viewport: MOBILE,
    storageState: await deniedContext.storageState(),
  });
  grantedPage = await grantedContext.newPage();
  collectRequests(grantedContext, grantedRequests);
  grantedPage.on("pageerror", (error) => grantedPageErrors.push(String(error)));
  await stubGeolocation(grantedPage, { 1: DEVICE_FIX });
  // 这个 context 不走 login()（会重复发码）：先落到角色首页，后面的
  // 用例照 Scenario 从导航进入（之后的用例不许再手输网址）。
  await grantedPage.goto("/");
  forbidDirectNavigation(grantedPage);
});

test.afterAll(async () => {
  // beforeAll 中途失败时 context 可能还没建出来：能关多少关多少。
  await grantedContext?.close();
  await deniedContext?.close();
  if (mwJobId !== undefined) {
    await cancelE2eJob(REQUESTER.id, mwJobId);
  }
  if (otaJobId !== undefined) {
    await cancelE2eJob(REQUESTER.id, otaJobId);
  }
});

test("拒绝定位（en，390×844）：按钮下出一句提示，距离与说明仍按常驻区域；截图（#2498）", async ({}, testInfo) => {
  // Scenario 入口：底部导航进 Jobs（登录后落在本页，导航项照点一遍）。
  await clickNav(deniedPage, EN.nav, EN.jobsItem);
  const button = deniedPage.getByTestId("use-current-location");
  // 按钮挂载后才渲染：它可见即已水合，stub 计数是最终的。
  await expect(button).toBeVisible();
  await expect.poll(() => geoCalls(deniedPage)).toBe(0);
  await expect(deniedPage.getByTestId("location-failed")).toHaveCount(0);

  const note = deniedPage.getByTestId("distance-note");
  await expect(note).toContainText("Ōtāhuhu");
  await expect(otaDistance(deniedPage)).toHaveText(HOME_OTA_EN);
  await expect(mwDistance(deniedPage)).toHaveText(HOME_MW_EN);

  await button.click();
  const failed = deniedPage.getByTestId("location-failed");
  await expect(failed).toHaveCount(1);
  await expect(failed).toHaveText(EN.failed);
  await expect.poll(() => geoCalls(deniedPage)).toBe(1);
  // 常驻区域估算照旧：说明与两张卡的距离和点之前一致。
  await expect(note).toContainText("Ōtāhuhu");
  await expect(otaDistance(deniedPage)).toHaveText(HOME_OTA_EN);
  await expect(mwDistance(deniedPage)).toHaveText(HOME_MW_EN);

  await assertNoCoordinateLeak(deniedPage, deniedRequests, false);
  expect(deniedPageErrors).toEqual([]);

  await takeShot(testInfo, "worker-2498-denied-390-en.png", deniedPage);
});

test("拒绝定位（zh-CN，390×844）：同一句提示是中文；截图（#2498）", async ({}, testInfo) => {
  await switchLang(deniedPage, "zh-CN", "/worker/jobs");
  // 整页跳转后组件重新挂载：storage 里没有定位 → 无提示、距离照旧。
  const button = deniedPage.getByTestId("use-current-location");
  await expect(button).toBeVisible();
  await expect.poll(() => geoCalls(deniedPage)).toBe(1);
  await expect(deniedPage.getByTestId("location-failed")).toHaveCount(0);
  await expect(deniedPage.getByTestId("distance-note")).toContainText("常驻地址");
  await expect(otaDistance(deniedPage)).toHaveText(HOME_OTA_ZH);
  await expect(mwDistance(deniedPage)).toHaveText(HOME_MW_ZH);

  await button.click();
  const failed = deniedPage.getByTestId("location-failed");
  await expect(failed).toHaveCount(1);
  await expect(failed).toHaveText(ZH.failed);
  await expect.poll(() => geoCalls(deniedPage)).toBe(2);
  await expect(deniedPage.getByTestId("distance-note")).toContainText("常驻地址");
  await expect(otaDistance(deniedPage)).toHaveText(HOME_OTA_ZH);
  await expect(mwDistance(deniedPage)).toHaveText(HOME_MW_ZH);

  await assertNoCoordinateLeak(deniedPage, deniedRequests, false);
  expect(deniedPageErrors).toEqual([]);

  await takeShot(testInfo, "worker-2498-denied-390-zh-CN.png", deniedPage);
  // 收尾恢复 en：users.lang 全账号共享，后面的给定位用例要英文。
  await switchLang(deniedPage, "en", "/worker/jobs");
});

test("失败后再成功：提示清掉、距离与「按距离」改按当前位置（#2498）", async () => {
  const page = deniedPage;
  const button = page.getByTestId("use-current-location");
  await expect(button).toBeVisible();
  // 第 3 次点击仍然拒绝（en）：提示再次出现。
  await button.click();
  await expect(page.getByTestId("location-failed")).toHaveCount(1);
  await expect(page.getByTestId("location-failed")).toHaveText(EN.failed);
  // 「换一个给 Mount Wellington 中心点的 stub」再点：成功 → 提示清掉，
  // 距离改按当前位置。
  await armNextFix(page);
  await button.click();
  await expect(page.getByTestId("location-failed")).toHaveCount(0);
  await expect(page.getByTestId("distance-note")).toHaveText(EN.noteCurrent);
  await expect(mwDistance(page)).toHaveText(CURRENT_MW_EN);
  await expect(otaDistance(page)).toHaveText(CURRENT_OTA_EN);
  await expect.poll(() => geoCalls(page)).toBe(4);

  // 「按距离」按当前位置重排：Mount Wellington 单（<1 km）排到前面。
  await page.getByRole("link", { name: EN.sortDistance, exact: true }).click();
  await expect(page).toHaveURL(/\/worker\/jobs\?sort=distance$/);
  await expect(page.getByTestId("distance-note")).toHaveText(EN.noteCurrent);
  await expect.poll(() => orderGap(page, mwJobId, otaJobId)).toBeLessThan(0);

  await assertNoCoordinateLeak(page, deniedRequests, true);
  expect(deniedPageErrors).toEqual([]);
});

test("给定位（en，390×844）：距离与排序改按当前位置，切排序、往返详情页只请求一次定位，坐标不外泄；截图（#2498）", async ({}, testInfo) => {
  const page = grantedPage;
  await clickNav(page, EN.nav, EN.jobsItem);
  const button = page.getByTestId("use-current-location");
  await expect(button).toBeVisible();
  await expect.poll(() => geoCalls(page)).toBe(0);
  await expect(page.getByTestId("location-failed")).toHaveCount(0);

  const note = page.getByTestId("distance-note");
  await expect(note).toContainText("Ōtāhuhu");
  await expect(otaDistance(page)).toHaveText(HOME_OTA_EN);
  await expect(mwDistance(page)).toHaveText(HOME_MW_EN);

  // 切「按距离」：常驻口径下 Ōtāhuhu 单（<1 km）在前。
  await page.getByRole("link", { name: EN.sortDistance, exact: true }).click();
  await expect(page).toHaveURL(/\/worker\/jobs\?sort=distance$/);
  await expect.poll(() => orderGap(page, otaJobId, mwJobId)).toBeLessThan(0);

  await button.click();
  await expect(note).toHaveText(EN.noteCurrent);
  await expect(mwDistance(page)).toHaveText(CURRENT_MW_EN);
  await expect(otaDistance(page)).toHaveText(CURRENT_OTA_EN);
  await expect.poll(() => orderGap(page, mwJobId, otaJobId)).toBeLessThan(0);
  await expect.poll(() => geoCalls(page)).toBe(1);
  await expect(page.getByTestId("location-failed")).toHaveCount(0);
  // #2577：按钮换成「改回常驻地址」，触控高度不小于 44px。
  const homeButton = page.getByTestId("use-home-location");
  await expect(homeButton).toHaveCount(1);
  await expect(homeButton).toHaveText(EN.useHome);
  await expect(page.getByTestId("use-current-location")).toHaveCount(0);
  expect((await homeButton.boundingBox())?.height ?? 0).toBeGreaterThanOrEqual(44);

  // 会话内保持：切回「按开始时间」（<Link> 改 ?sort=，组件不重挂）。
  await page.getByRole("link", { name: EN.sortStart, exact: true }).click();
  await expect(page).toHaveURL(/\/worker\/jobs$/);
  await expect(note).toHaveText(EN.noteCurrent);
  await expect(mwDistance(page)).toHaveText(CURRENT_MW_EN);
  await expect.poll(() => geoCalls(page)).toBe(1);

  // 往返详情页：列表组件重新挂载，从 sessionStorage 恢复，不再请求定位。
  await mwCard(page).click();
  await expect(page).toHaveURL(new RegExp(`/worker/jobs/${mwJobId}$`));
  await page.goBack();
  await expect(note).toHaveText(EN.noteCurrent);
  await expect(mwDistance(page)).toHaveText(CURRENT_MW_EN);
  await expect(otaDistance(page)).toHaveText(CURRENT_OTA_EN);
  await expect.poll(() => geoCalls(page)).toBe(1);

  await assertNoCoordinateLeak(page, grantedRequests, true);
  expect(grantedPageErrors).toEqual([]);

  await takeShot(testInfo, "worker-2498-current-390-en.png", page);
});

test("给定位（zh-CN，390×844）：整页跳转（切语言）后从 sessionStorage 恢复，不再请求定位；截图（#2498）", async ({}, testInfo) => {
  const page = grantedPage;
  await switchLang(page, "zh-CN", "/worker/jobs");
  // 全页导航后组件重新挂载：定位从 sessionStorage 恢复——仍是「按当前
  // 位置」，stub 计数不变（恢复路径不请求定位、不出失败提示）。
  await expect(page.getByTestId("use-home-location")).toHaveText(ZH.useHome);
  await expect(page.getByTestId("use-current-location")).toHaveCount(0);
  await expect(page.getByTestId("distance-note")).toHaveText(ZH.noteCurrent);
  await expect(page.getByTestId("location-failed")).toHaveCount(0);
  await expect.poll(() => geoCalls(page)).toBe(1);
  await expect(mwDistance(page)).toHaveText(CURRENT_MW_ZH);
  await expect(otaDistance(page)).toHaveText(CURRENT_OTA_ZH);

  await assertNoCoordinateLeak(page, grantedRequests, true);
  expect(grantedPageErrors).toEqual([]);

  await takeShot(testInfo, "worker-2498-current-390-zh-CN.png", page);

  // 收尾恢复 en（下一条改回常驻地址用例与无 JS 用例断言英文文案）。
  // #2577 起已用当前位置时没有「使用当前位置」按钮，「当前位置下再点
  // 被拒绝」走不到；拒绝路径由上面的拒绝定位用例覆盖。
  await switchLang(page, "en", "/worker/jobs");
});

test("改回常驻地址（en，390×844）：距离、标注、排序回到常驻版本，清掉存储，往返详情页不再请求定位；再点使用当前位置重新请求；非有限 / 越界坐标按失败处理（#2577）", async () => {
  const page = grantedPage;
  // 上一条用例收尾切回 en（整页跳转），从 sessionStorage 恢复成当前位置版本。
  const note = page.getByTestId("distance-note");
  const homeButton = page.getByTestId("use-home-location");
  const currentButton = page.getByTestId("use-current-location");
  await expect(homeButton).toHaveText(EN.useHome);
  await expect(note).toHaveText(EN.noteCurrent);
  await expect.poll(() => geoCalls(page)).toBe(1);

  // 切「按距离」：当前位置口径下 Mount Wellington 单在前。
  await page.getByRole("link", { name: EN.sortDistance, exact: true }).click();
  await expect(page).toHaveURL(/\/worker\/jobs\?sort=distance$/);
  await expect.poll(() => orderGap(page, mwJobId, otaJobId)).toBeLessThan(0);

  await homeButton.click();
  // 说明行、两张卡的距离（不带「· by current location」）与顺序都回到常驻版本。
  await expect(note).toContainText("Distances are estimated from your home area:");
  await expect(note).toContainText("Ōtāhuhu");
  await expect(otaDistance(page)).toHaveText(HOME_OTA_EN);
  await expect(mwDistance(page)).toHaveText(HOME_MW_EN);
  await expect.poll(() => orderGap(page, otaJobId, mwJobId)).toBeLessThan(0);
  // 按钮换回「使用当前位置」，没有失败提示，存储被清掉，没有请求定位。
  await expect(currentButton).toHaveText(EN.useCurrent);
  await expect(homeButton).toHaveCount(0);
  await expect(page.getByTestId("location-failed")).toHaveCount(0);
  await expect
    .poll(() =>
      page.evaluate(() => sessionStorage.getItem("labors.worker.currentLocation")),
    )
    .toBeNull();
  await expect.poll(() => geoCalls(page)).toBe(1);

  // 往返详情页：仍是常驻版本，不重新请求定位。
  await mwCard(page).click();
  await expect(page).toHaveURL(new RegExp(`/worker/jobs/${mwJobId}$`));
  await page.goBack();
  await expect(currentButton).toBeVisible();
  await expect(note).toContainText("Distances are estimated from your home area:");
  await expect(otaDistance(page)).toHaveText(HOME_OTA_EN);
  await expect(mwDistance(page)).toHaveText(HOME_MW_EN);
  await expect.poll(() => orderGap(page, otaJobId, mwJobId)).toBeLessThan(0);
  await expect(homeButton).toHaveCount(0);
  await expect.poll(() => geoCalls(page)).toBe(1);

  // 再点「使用当前位置」：重新请求一次定位，成功后切回当前位置版本。
  await armNextFix(page);
  await currentButton.click();
  await expect(note).toHaveText(EN.noteCurrent);
  await expect(mwDistance(page)).toHaveText(CURRENT_MW_EN);
  await expect(otaDistance(page)).toHaveText(CURRENT_OTA_EN);
  await expect.poll(() => orderGap(page, mwJobId, otaJobId)).toBeLessThan(0);
  await expect(homeButton).toHaveCount(1);
  await expect.poll(() => geoCalls(page)).toBe(2);

  // 浏览器给出非有限 / 越界坐标：按定位失败处理——出失败提示、常驻版本、
  // 不写存储。每一步先回到「当前位置」再点改回（改回会清掉上一步的失败
  // 提示），让「点之前没有提示、点之后出现」这一变化可断言。
  const badFixes: { label: string; fix: RawFix; calls: number }[] = [
    { label: "lat 是 NaN", fix: { latitude: "NaN", longitude: MW_CENTER.lng, accuracy: 10 }, calls: 3 },
    { label: "lng 是 Infinity", fix: { latitude: MW_CENTER.lat, longitude: "Infinity", accuracy: 10 }, calls: 5 },
    { label: "lat 越界（91）", fix: { latitude: 91, longitude: MW_CENTER.lng, accuracy: 10 }, calls: 7 },
  ];
  for (const { label, fix, calls } of badFixes) {
    await test.step(label, async () => {
      if ((await homeButton.count()) === 0) {
        await armNextFix(page);
        await currentButton.click();
        await expect(note).toHaveText(EN.noteCurrent);
      }
      await homeButton.click();
      await expect(currentButton).toBeVisible();
      await expect(page.getByTestId("location-failed")).toHaveCount(0);
      await armNextFix(page, fix);
      await currentButton.click();
      await expect.poll(() => geoCalls(page)).toBe(calls);
      const failed = page.getByTestId("location-failed");
      await expect(failed).toHaveCount(1);
      await expect(failed).toHaveText(EN.failed);
      await expect(note).toContainText("Ōtāhuhu");
      await expect(otaDistance(page)).toHaveText(HOME_OTA_EN);
      await expect(mwDistance(page)).toHaveText(HOME_MW_EN);
      await expect(homeButton).toHaveCount(0);
      expect(
        await page.evaluate(() =>
          sessionStorage.getItem("labors.worker.currentLocation"),
        ),
      ).toBeNull();
    });
  }

  await assertNoCoordinateLeak(page, grantedRequests, true);
  expect(grantedPageErrors).toEqual([]);
});

test("无 JS：SSR 常驻区域版本——没有按钮、没有提示（#2498）", async ({ browser }) => {
  // 无 JS 下不能登录（login 辅助靠 evaluate 建表单）：复用已登录 context
  // 的 storageState；这个 context 不装 forbidDirectNavigation。
  const noJsContext = await browser.newContext({
    baseURL: process.env.E2E_BASE_URL,
    javaScriptEnabled: false,
    storageState: await grantedPage.context().storageState(),
  });
  try {
    const noJs = await noJsContext.newPage();
    collectRequests(noJsContext, noJsRequests);
    await noJs.goto("/worker/jobs");
    // 先断言说明行唯一（否定断言不空过），再断言按钮与提示不存在。
    const note = noJs.getByTestId("distance-note");
    await expect(note).toHaveCount(1);
    await expect(note).toContainText("Ōtāhuhu");
    await expect(noJs.getByTestId("use-current-location")).toHaveCount(0);
    await expect(noJs.getByTestId("use-home-location")).toHaveCount(0);
    await expect(noJs.getByTestId("location-failed")).toHaveCount(0);
    // 卡片照常渲染，距离是常驻估算。
    await expect(otaDistance(noJs)).toHaveText(HOME_OTA_EN);
    await expect(mwDistance(noJs)).toHaveText(HOME_MW_EN);

    await assertNoCoordinateLeak(noJs, noJsRequests, false);
  } finally {
    await noJsContext.close();
  }
});
