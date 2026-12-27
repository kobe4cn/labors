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
// storageState（同一账号）。定位 stub 与不外泄断言在
// support/geolocation.ts（#2578 抽出）；列表是所有 spec 共用的，卡片一律按 href 定位、只比较自己发的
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
import { chooseJobSort } from "./support/job-toolbar";
import { cancelE2eJob, publishE2eJobStartingSoon } from "./support/flow";
import { switchLang } from "./support/lang";
import { login } from "./support/login";
import { clickNav, forbidDirectNavigation } from "./support/navigation";
import {
  armNextFix,
  assertNoCoordinateLeak,
  collectRequests,
  geoCalls,
  stubGeolocation,
  type CollectedRequest,
  type E2eFix,
  type RawFix,
} from "./support/geolocation";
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


const EN = {
  nav: /Worker main navigation/,
  jobsItem: /^Jobs$/,
  basis: "by current location",
  noteCurrent: "Distances are estimated from your current location",
  // #2626：按钮可见文字换成短文案（可访问名称仍是完整文案「Use home
  // address」/「Use current location」，在 home-location spec 里按名定位）。
  useHome: "Home address",
  useCurrent: "Current location",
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
  // 抢单页分页后（#3089，一页 30 张，默认按开始时间，距离相同也按开始
  // 时间）：本文件要停在第 1 页（本页按距离重排），发开始时间约 1 小时
  // 后的单排到第 1 页。
  mwJobId = (await publishE2eJobStartingSoon(REQUESTER.id, MW_JOB_TITLE)).id;
  otaJobId = (
    await publishE2eJobStartingSoon(REQUESTER.id, OTA_JOB_TITLE, "general-repair", {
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

  await assertNoCoordinateLeak(deniedPage, deniedRequests, false, MW_CENTER);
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

  await assertNoCoordinateLeak(deniedPage, deniedRequests, false, MW_CENTER);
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
  await armNextFix(page, DEVICE_FIX);
  await button.click();
  await expect(page.getByTestId("location-failed")).toHaveCount(0);
  await expect(page.getByTestId("distance-note")).toHaveText(EN.noteCurrent);
  await expect(mwDistance(page)).toHaveText(CURRENT_MW_EN);
  await expect(otaDistance(page)).toHaveText(CURRENT_OTA_EN);
  await expect.poll(() => geoCalls(page)).toBe(4);

  // 「按距离」按当前位置重排：Mount Wellington 单（<1 km）排到前面。
  await chooseJobSort(page, "en", "distance");
  await expect(page).toHaveURL(/\/worker\/jobs\?sort=distance$/);
  await expect(page.getByTestId("distance-note")).toHaveText(EN.noteCurrent);
  await expect.poll(() => orderGap(page, mwJobId, otaJobId)).toBeLessThan(0);

  await assertNoCoordinateLeak(page, deniedRequests, true, MW_CENTER);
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
  await chooseJobSort(page, "en", "distance");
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

  // 会话内保持：切回「开始时间」（下拉 onChange 提交，URL 带 ?sort=start
  // ——原生 GET 表单会把默认值也带进 URL，行为固定在测试里）。
  await chooseJobSort(page, "en", "start");
  await expect(page).toHaveURL(/\/worker\/jobs\?sort=start$/);
  await expect(note).toHaveText(EN.noteCurrent);
  await expect(mwDistance(page)).toHaveText(CURRENT_MW_EN);
  await expect.poll(() => geoCalls(page)).toBe(1);

  // 往返详情页：列表组件重新挂载，从 sessionStorage 恢复，不再请求定位。
  await mwCard(page).click();
  await expect(page).toHaveURL(new RegExp(`/worker/jobs/${mwJobId}$`));
  // #2599 review：URL 到了就 goBack 会偶发竞态——先等详情页的目标元素
  //（标题）出现，页面真的换好了再返回。
  await expect(page.getByRole("heading", { name: MW_JOB_TITLE })).toBeVisible();
  await page.goBack();
  await expect(note).toHaveText(EN.noteCurrent);
  await expect(mwDistance(page)).toHaveText(CURRENT_MW_EN);
  await expect(otaDistance(page)).toHaveText(CURRENT_OTA_EN);
  await expect.poll(() => geoCalls(page)).toBe(1);

  await assertNoCoordinateLeak(page, grantedRequests, true, MW_CENTER);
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

  await assertNoCoordinateLeak(page, grantedRequests, true, MW_CENTER);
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
  await chooseJobSort(page, "en", "distance");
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
  // #2599 review：URL 到了就 goBack 会偶发竞态——先等详情页的目标元素
  //（标题）出现，页面真的换好了再返回。
  await expect(page.getByRole("heading", { name: MW_JOB_TITLE })).toBeVisible();
  await page.goBack();
  await expect(currentButton).toBeVisible();
  await expect(note).toContainText("Distances are estimated from your home area:");
  await expect(otaDistance(page)).toHaveText(HOME_OTA_EN);
  await expect(mwDistance(page)).toHaveText(HOME_MW_EN);
  await expect.poll(() => orderGap(page, otaJobId, mwJobId)).toBeLessThan(0);
  await expect(homeButton).toHaveCount(0);
  await expect.poll(() => geoCalls(page)).toBe(1);

  // 再点「使用当前位置」：重新请求一次定位，成功后切回当前位置版本。
  await armNextFix(page, DEVICE_FIX);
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
        await armNextFix(page, DEVICE_FIX);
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

  await assertNoCoordinateLeak(page, grantedRequests, true, MW_CENTER);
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

    await assertNoCoordinateLeak(noJs, noJsRequests, false, MW_CENTER);
  } finally {
    await noJsContext.close();
  }
});

test("无 JS：排序下拉照常切换——选「Distance」点提交按钮，URL 带 sort=distance 且保留 view=map（#2627）", async ({ browser }) => {
  // 无 JS 下不能登录（login 辅助靠 evaluate 建表单）：复用已登录 context
  // 的 storageState；这个 context 不装 forbidDirectNavigation。
  const noJsContext = await browser.newContext({
    baseURL: process.env.E2E_BASE_URL,
    javaScriptEnabled: false,
    storageState: await grantedPage.context().storageState(),
  });
  try {
    const noJs = await noJsContext.newPage();
    await noJs.goto("/worker/jobs?view=map");
    // 先断言下拉与 noscript 提交按钮都在且可见（禁 JS 时按钮才渲染）。
    const select = noJs.getByLabel("Sort", { exact: true });
    await expect(select).toHaveCount(1);
    // 禁 JS 时页面上有两处「Switch」noscript 提交按钮（语言切换器一个、
    // 排序表单一个）：按钮断言和点击都限定在排序表单里。
    const submit = noJs
      .locator("form")
      .filter({ has: select })
      .getByRole("button", { name: "Switch", exact: true });
    await expect(submit).toHaveCount(1);
    await expect(submit).toBeVisible();
    // 禁 JS 时 onChange 不触发：选好「Distance」再点提交按钮（原生 GET
    // 表单提交，整页加载）。
    await select.selectOption({ label: "Distance" });
    await submit.click();
    // URL 带 sort=distance 且保留 view=map：view 来自表单里的 hidden
    // input（RR 的 GET 提交用表单数据整体替换 URL 参数）。
    await expect(noJs).toHaveURL(/\/worker\/jobs\?sort=distance&view=map$/);
  } finally {
    await noJsContext.close();
  }
});
