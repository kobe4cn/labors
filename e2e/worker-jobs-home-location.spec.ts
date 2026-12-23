// 抢单页地图（2c-2）场景 e2e（#2578，父票 #2566 的 Scenario；ADR 0020
// 「设备定位不上传服务器」）：Worker（常驻 Ōtāhuhu）从底部导航进「抢单」
// → 点「使用当前位置」→ 往返详情页、切排序仍按当前位置 → 点「改回常驻
// 地址」→ 往返详情页仍按常驻地址。每一步断言定位 stub 的调用计数（只在
// 点「使用当前位置」时 +1），整场断言坐标不出现在任何请求（URL、POST
// 数据、头）、page.url() 与页面上的 a[href] / form[action] / input 里。
// iPhone 15（393×852）与 Pixel 8（412×915）× en / zh-CN 各一条用例，每条
// 截「当前位置」「常驻地址」两张，共 8 张。
//
// 账号本文件专用（worker-2566 / requester-2566），不碰种子 worker-1。
// 发码 60 秒限频：beforeAll 只登录一次，每条用例新开 context 复用
// storageState（不带 sessionStorage：stub 计数与应用存的定位都从空开始）。
// 设备坐标给 Mount Wellington 中心点：两张自发单（Mount Wellington、
// Ōtāhuhu）在常驻 / 当前位置两种口径下「按距离」顺序正好相反。列表是所有
// spec 共用的，卡片一律按 href 定位、只比较自己两张卡的相对顺序。语言
// 走真实的 /lang action（users.lang 全账号共享），zh 用例收尾恢复 en。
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
import { t, type Lang } from "../app/i18n";
import { formatDistanceKm } from "../app/i18n/distance-format";
import { repo } from "./support/db";
import { cancelE2eJob, publishE2eJob } from "./support/flow";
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
import { fullPageScreenshot } from "./support/screenshot";

const WORKER = {
  id: "worker-2566",
  phone: "+64212566001",
  role: "worker" as const,
};
const REQUESTER = {
  id: "requester-2566",
  phone: "+64212566002",
  role: "requester" as const,
};
// 票面指定的两种真机视口（同 mobile-shell-scroll-height.spec.ts）。
const DEVICES = [
  { key: "iphone15", label: "iPhone 15", viewport: { width: 393, height: 852 } },
  { key: "pixel8", label: "Pixel 8", viewport: { width: 412, height: 915 } },
] as const;
const LANGS: readonly Lang[] = ["en", "zh-CN"];
const MW_JOB_TITLE = "E2E home location 2566 Mount Wellington job";
const OTA_JOB_TITLE = "E2E home location 2566 Ōtāhuhu job";
const SESSION_KEY = "labors.worker.currentLocation";

const HOME_LOOKUP = lookupSuburb("Ōtāhuhu", "Auckland");
const MW_LOOKUP = lookupSuburb("Mount Wellington", "Auckland");
if (HOME_LOOKUP === undefined || MW_LOOKUP === undefined) {
  throw new Error("Ōtāhuhu / Mount Wellington 没有中心点");
}
const HOME: LatLng = HOME_LOOKUP;
const MW_CENTER: LatLng = MW_LOOKUP;
const DEVICE_FIX: E2eFix = {
  latitude: MW_CENTER.lat,
  longitude: MW_CENTER.lng,
  accuracy: 10,
};

/**
 * 某语言下的期望文案与距离：文案取自应用字典（t），距离与服务端同一口径
 * 现算（haversine + 取整 + formatDistanceKm），不写死。
 */
function expected(lang: Lang) {
  const km = (from: LatLng, to: LatLng) =>
    formatDistanceKm(lang, roundDistanceKm(haversineKm(from, to)));
  const basis = t(lang, "worker.jobs.distanceBasis.current");
  return {
    nav: new RegExp(t(lang, "common.devUi.shells.workerNavLabel")),
    jobsItem: new RegExp(`^${t(lang, "common.nav.worker.jobs")}$`),
    sortDistance: t(lang, "worker.jobs.sort.distance"),
    sortStart: t(lang, "worker.jobs.sort.start"),
    noteHome: t(lang, "worker.jobs.distanceNote")
      .split("{area}")
      .join("Ōtāhuhu, Auckland"),
    noteCurrent: t(lang, "worker.jobs.distanceNote.current"),
    // #2626：按钮可见文字是短文案（en 的完整文案「Use current location」
    // /「Use home address」仍在 aria-label 上，zh 两者本就一致）。
    useCurrent: t(lang, "worker.jobs.location.useCurrentShort"),
    useHome: t(lang, "worker.jobs.location.useHomeShort"),
    homeOta: km(HOME, HOME),
    homeMw: km(HOME, MW_CENTER),
    currentMw: `${km(MW_CENTER, MW_CENTER)} · ${basis}`,
    currentOta: `${km(MW_CENTER, HOME)} · ${basis}`,
  };
}

let mwJobId: string;
let otaJobId: string;
let storageState: Awaited<ReturnType<BrowserContext["storageState"]>>;

const mwCard = (page: Page) => page.locator(`a[href="/worker/jobs/${mwJobId}"]`);
const otaCard = (page: Page) =>
  page.locator(`a[href="/worker/jobs/${otaJobId}"]`);
const mwDistance = (page: Page) => mwCard(page).getByTestId("job-distance");
const otaDistance = (page: Page) => otaCard(page).getByTestId("job-distance");

/** 自己两张卡在列表里的相对位置：负数表示 first 排在 second 前面。 */
const orderGap = async (
  page: Page,
  first: string,
  second: string,
): Promise<number> => {
  const hrefs = await page.evaluate(() =>
    [...document.querySelectorAll("ul a[href^='/worker/jobs/']")].map((a) =>
      a.getAttribute("href"),
    ),
  );
  const at = (id: string) => hrefs.indexOf(`/worker/jobs/${id}`);
  expect(at(first)).toBeGreaterThanOrEqual(0);
  expect(at(second)).toBeGreaterThanOrEqual(0);
  return at(first) - at(second);
};

const storedLocation = (page: Page) =>
  page.evaluate((key) => sessionStorage.getItem(key), SESSION_KEY);

/** 全页截图：按票面命名存进 test-results 并挂成附件。 */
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

test.describe.configure({ mode: "serial" });

test.beforeAll(async ({ browser }) => {
  // 建号查重再插：超时重跑 beforeAll 会撞 users 主键（写法同 #2466）。
  if ((await repo.getUser(WORKER.id)) === undefined) {
    await repo.createUser(WORKER);
  }
  if ((await repo.getUser(REQUESTER.id)) === undefined) {
    await repo.createUser(REQUESTER);
  }
  // 常驻 Ōtāhuhu、全 Category / Equipment、半径 50：两张单都在范围内。
  await repo.saveWorkerProfile({
    userId: WORKER.id,
    homeSuburb: "Ōtāhuhu",
    homeCity: "Auckland",
    radiusKm: 50,
    categoryIds: PRESET_CATEGORIES.map((category) => category.id),
    equipment: [...EQUIPMENT_IDS],
  });
  mwJobId = (await publishE2eJob(REQUESTER.id, MW_JOB_TITLE)).id;
  otaJobId = (
    await publishE2eJob(REQUESTER.id, OTA_JOB_TITLE, "general-repair", undefined, undefined, {
      suburb: "Ōtāhuhu",
      city: "Auckland",
    })
  ).id;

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
  if (mwJobId !== undefined) {
    await cancelE2eJob(REQUESTER.id, mwJobId);
  }
  if (otaJobId !== undefined) {
    await cancelE2eJob(REQUESTER.id, otaJobId);
  }
});

for (const device of DEVICES) {
  for (const lang of LANGS) {
    test(`当前位置 ↔ 常驻地址往返（${device.label} ${device.viewport.width}×${device.viewport.height}，${lang}）：定位只在点按钮时调用，坐标不外泄；截两张图（#2578）`, async ({ browser }, testInfo) => {
      const text = expected(lang);
      const context = await browser.newContext({
        viewport: device.viewport,
        storageState,
      });
      const requests: CollectedRequest[] = [];
      const pageErrors: string[] = [];
      collectRequests(context, requests);
      const page = await context.newPage();
      page.on("pageerror", (error) => pageErrors.push(String(error)));
      // 第一次调用给 Mount Wellington 中心点，多出来的调用按拒绝处理——
      // 恢复 / 改回路径若再请求定位，计数断言与失败提示都会当场红。
      await stubGeolocation(page, { 1: DEVICE_FIX });
      try {
        await page.goto("/");
        if (lang !== "en") {
          await switchLang(page, lang, "/");
        }
        forbidDirectNavigation(page);

        // 1. Scenario 入口：底部导航进「抢单」。按钮挂载后才渲染，它可见
        //    即已水合，stub 计数是最终的。
        await clickNav(page, text.nav, text.jobsItem);
        const note = page.getByTestId("distance-note");
        const currentButton = page.getByTestId("use-current-location");
        const homeButton = page.getByTestId("use-home-location");
        await expect(currentButton).toHaveCount(1);
        await expect(currentButton).toHaveText(text.useCurrent);
        await expect(homeButton).toHaveCount(0);
        await expect(note).toHaveCount(1);
        await expect(note).toHaveText(text.noteHome);
        await expect(otaDistance(page)).toHaveText(text.homeOta);
        await expect(mwDistance(page)).toHaveText(text.homeMw);
        await expect.poll(() => geoCalls(page)).toBe(0);

        // 切「按距离」：常驻口径下 Ōtāhuhu 单在前。
        await page
          .getByRole("link", { name: text.sortDistance, exact: true })
          .click();
        await expect(page).toHaveURL(/\/worker\/jobs\?sort=distance$/);
        await expect.poll(() => orderGap(page, otaJobId, mwJobId)).toBeLessThan(0);
        await expect.poll(() => geoCalls(page)).toBe(0);

        // 2. 点「使用当前位置」：只此一次请求定位，说明行、距离、标注、
        //    顺序改按当前位置（Mount Wellington 单在前）。
        await currentButton.click();
        await expect(note).toHaveText(text.noteCurrent);
        await expect(mwDistance(page)).toHaveText(text.currentMw);
        await expect(otaDistance(page)).toHaveText(text.currentOta);
        await expect.poll(() => orderGap(page, mwJobId, otaJobId)).toBeLessThan(0);
        await expect(homeButton).toHaveCount(1);
        await expect(homeButton).toHaveText(text.useHome);
        await expect(currentButton).toHaveCount(0);
        await expect(page.getByTestId("location-failed")).toHaveCount(0);
        await expect.poll(() => geoCalls(page)).toBe(1);
        await takeShot(
          testInfo,
          `worker-2566-current-${device.key}-${lang}.png`,
          page,
        );

        // 3. 往返详情页（列表重新挂载，从 sessionStorage 恢复）：仍按当前
        //    位置，不再请求定位。
        await mwCard(page).click();
        await expect(page).toHaveURL(new RegExp(`/worker/jobs/${mwJobId}$`));
        // #2599 review：URL 到了就 goBack 会偶发竞态——先等详情页的目标元素
        //（标题）出现，页面真的换好了再返回。
        await expect(page.getByRole("heading", { name: MW_JOB_TITLE })).toBeVisible();
        await page.goBack();
        await expect(page).toHaveURL(/\/worker\/jobs\?sort=distance$/);
        await expect(homeButton).toHaveCount(1);
        await expect(note).toHaveText(text.noteCurrent);
        await expect(mwDistance(page)).toHaveText(text.currentMw);
        await expect(otaDistance(page)).toHaveText(text.currentOta);
        await expect.poll(() => orderGap(page, mwJobId, otaJobId)).toBeLessThan(0);
        await expect.poll(() => geoCalls(page)).toBe(1);

        // 切排序（按开始时间 → 按距离）：仍按当前位置，不再请求定位。
        await page
          .getByRole("link", { name: text.sortStart, exact: true })
          .click();
        await expect(page).toHaveURL(/\/worker\/jobs$/);
        await expect(note).toHaveText(text.noteCurrent);
        await expect(mwDistance(page)).toHaveText(text.currentMw);
        await expect(otaDistance(page)).toHaveText(text.currentOta);
        await expect.poll(() => geoCalls(page)).toBe(1);
        await page
          .getByRole("link", { name: text.sortDistance, exact: true })
          .click();
        await expect(page).toHaveURL(/\/worker\/jobs\?sort=distance$/);
        await expect(note).toHaveText(text.noteCurrent);
        await expect.poll(() => orderGap(page, mwJobId, otaJobId)).toBeLessThan(0);
        await expect.poll(() => geoCalls(page)).toBe(1);

        // 4. 点「改回常驻地址」：说明行、距离（不带当前位置标注）、顺序回到
        //    常驻版本，存储里的定位清掉，不请求定位。
        await homeButton.click();
        await expect(note).toHaveText(text.noteHome);
        await expect(otaDistance(page)).toHaveText(text.homeOta);
        await expect(mwDistance(page)).toHaveText(text.homeMw);
        await expect.poll(() => orderGap(page, otaJobId, mwJobId)).toBeLessThan(0);
        await expect(currentButton).toHaveCount(1);
        await expect(currentButton).toHaveText(text.useCurrent);
        await expect(homeButton).toHaveCount(0);
        await expect(page.getByTestId("location-failed")).toHaveCount(0);
        await expect.poll(() => storedLocation(page)).toBeNull();
        await expect.poll(() => geoCalls(page)).toBe(1);
        await takeShot(
          testInfo,
          `worker-2566-home-${device.key}-${lang}.png`,
          page,
        );

        // 5. 往返详情页：仍是常驻版本，不请求定位。
        await otaCard(page).click();
        await expect(page).toHaveURL(new RegExp(`/worker/jobs/${otaJobId}$`));
        // #2599 review：URL 到了就 goBack 会偶发竞态——先等详情页的目标元素
        //（标题）出现，页面真的换好了再返回。
        await expect(page.getByRole("heading", { name: OTA_JOB_TITLE })).toBeVisible();
        await page.goBack();
        await expect(page).toHaveURL(/\/worker\/jobs\?sort=distance$/);
        await expect(currentButton).toHaveCount(1);
        await expect(homeButton).toHaveCount(0);
        await expect(note).toHaveText(text.noteHome);
        await expect(otaDistance(page)).toHaveText(text.homeOta);
        await expect(mwDistance(page)).toHaveText(text.homeMw);
        await expect.poll(() => orderGap(page, otaJobId, mwJobId)).toBeLessThan(0);
        expect(await storedLocation(page)).toBeNull();
        await expect.poll(() => geoCalls(page)).toBe(1);

        // 全程坐标不外泄（含至少一条列表 .data 请求，防空过）。
        await assertNoCoordinateLeak(page, requests, true, MW_CENTER);
        expect(pageErrors).toEqual([]);
      } finally {
        // users.lang 全账号共享：zh 用例收尾恢复 en。switchLang 不走
        // page.goto（forbidDirectNavigation 只拦 goto）。
        if (lang !== "en") {
          await switchLang(page, "en", "/");
        }
        await context.close();
      }
    });
  }
}
