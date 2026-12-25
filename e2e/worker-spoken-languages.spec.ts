// Worker「会说的语言」（#2814，UAT 第四轮 Q4，票面 e2e 验收标准）：
// Worker 从底部导航进「我的」，在资料页「Languages I speak」里勾 English
// 与中文并保存，出现「Saved.」，刷新后两个复选框仍是勾选状态、其余未勾；
// Requester 从「我的工单」点进这张已被该 Worker Grab 的单，Worker 卡里
// 按 testid 断言「Speaks: English, 中文」（英文界面）。
//
// 账号（号段 +6421000290xx）与 Job 归本文件专用，不动种子 worker-1：
// 两个账号都现建（先查重再插，写法同 no-show-reopen-detail——测试超时
// 会让 Playwright 重启 worker、beforeAll 对同一个共享库重跑，直接插会撞
// users 主键）。Worker 的 UI 部分只有资料页勾选；Grab 走 repo 层（
// publishE2eJob 默认地址 Mount Wellington 离预置常驻地 Ōtāhuhu 约 3.5 km，
// 资料预置写法同 worker-me-suburb-scenario 的 resetProfileToRiccarton，
// 保证保存资料时不缺必填、能看到并 Grab 这张单）。
//
// 截图：Worker 资料页与 Requester Job 详情页 × iPhone 15（393×852）/
// Pixel 8（412×915），文件名带机型，挂成测试附件供 PR 的 Browser check
// 引用。整场只登录两个号（发码 60 秒限频），换视口用 storageState 新建
// context。
import { expect, test, type Browser, type BrowserContext, type Page, type TestInfo } from "@playwright/test";

import { PRESET_CATEGORIES } from "../app/core/category";
import { EQUIPMENT_IDS } from "../app/core/equipment";
import type { Job } from "../app/core/ports";

import { rawRepo, repo } from "./support/db";
import { grab, publishE2eJob } from "./support/flow";
import { pngSize } from "./support/job-map";
import { loginSoon } from "./support/login";
import { clickNav } from "./support/navigation";

/** 本文件专用账号（新号段，避开既有场景的号段）。 */
const REQUESTER_ID = "requester-2814";
const REQUESTER_PHONE = "+642100029001";
const WORKER_ID = "worker-2814";
const WORKER_PHONE = "+642100029002";

const JOB_TITLE = "E2E spoken languages job";

/** 资料页文案（en，票面 e2e 只走英文界面）。 */
const WORKER_NAV = /^Worker main navigation$/;
const PROFILE_FORM_NAME = "Service area";
const SPOKEN_GROUP_NAME = "Languages I speak";
const SAVE = "Save";
const SAVED = "Saved.";
const REQUESTER_NAV = /^Requester (main|mobile) navigation$/;
const MY_JOBS = /^(My jobs|Jobs)$/;
const SPEAKS_ROW_EN = "Speaks: English, 中文";
/** 勾选的两项之外的候选（断言其余未勾选）。 */
const OTHER_LANGUAGES = [
  "Te reo Māori",
  "Samoan",
  "Tongan",
  "Hindi",
  "Tagalog",
  "Korean",
  "Other",
] as const;

type Viewport = { width: number; height: number };

/** 票面指定的两台手机。 */
const IPHONE_15: Viewport = { width: 393, height: 852 };
const PIXEL_8: Viewport = { width: 412, height: 915 };
/** 机型 DPR：iPhone 15 为 3，Pixel 8 为 2.625。 */
const IPHONE_15_DPR = 3;
const PIXEL_8_DPR = 2.625;
const DEVICES = [
  { key: "iphone15", viewport: IPHONE_15, dpr: IPHONE_15_DPR },
  { key: "pixel8", viewport: PIXEL_8, dpr: PIXEL_8_DPR },
] as const;

type StorageState = Awaited<ReturnType<BrowserContext["storageState"]>>;

/** 手机视口截图：存进 test-results 并挂成附件，断言尺寸就是机型视口
 *  （写法同 no-show-reopen-detail 的 takeShot）。 */
async function takeShot(
  testInfo: TestInfo,
  name: string,
  page: Page,
  viewport: Viewport,
  dpr: number,
): Promise<void> {
  const file = testInfo.outputPath(name);
  await page.screenshot({ path: file });
  const size = await pngSize(file);
  expect(size.width, name).toBe(Math.round(viewport.width * dpr));
  expect(size.height, name).toBe(Math.round(viewport.height * dpr));
  await testInfo.attach(name.replace(/\.png$/, ""), {
    path: file,
    contentType: "image/png",
  });
}

/** 每个账号整场只登录一次：登录后存 storageState 给换视口的 context 用。 */
async function loginAndSaveState(
  browser: Browser,
  phone: string,
  redirectTo: string,
): Promise<StorageState> {
  const context = await browser.newContext({ viewport: IPHONE_15 });
  try {
    const page = await context.newPage();
    await loginSoon(page, phone, redirectTo);
    return await context.storageState();
  } finally {
    await context.close();
  }
}

let workerState: StorageState;
let requesterState: StorageState;
let job: Job | undefined;

test.describe.serial("Worker 会说的语言（#2814）", () => {
  test.beforeAll(async ({ browser }) => {
    test.setTimeout(180_000);
    if ((await rawRepo.getUser(REQUESTER_ID)) === undefined) {
      await rawRepo.createUser({
        id: REQUESTER_ID,
        phone: REQUESTER_PHONE,
        role: "requester",
      });
    }
    if ((await rawRepo.getUser(WORKER_ID)) === undefined) {
      await rawRepo.createUser({
        id: WORKER_ID,
        phone: WORKER_PHONE,
        role: "worker",
      });
    }
    // 资料预置：Ōtāhuhu / Auckland 50km、全类目全工种（publishE2eJob 的
    // 默认地址 Mount Wellington 离 Ōtāhuhu 约 3.5 km）。saveWorkerProfile
    // 是 upsert、覆盖写，重跑安全；先清掉旧语言，勾选断言从零开始。
    await repo.saveWorkerProfile({
      userId: WORKER_ID,
      homeSuburb: "Ōtāhuhu",
      homeCity: "Auckland",
      radiusKm: 50,
      categoryIds: PRESET_CATEGORIES.map((category) => category.id),
      equipment: [...EQUIPMENT_IDS],
      spokenLanguages: [],
    });
    job = await publishE2eJob(REQUESTER_ID, JOB_TITLE);
    await grab(WORKER_ID, job.id);

    workerState = await loginAndSaveState(browser, WORKER_PHONE, "/");
    requesterState = await loginAndSaveState(browser, REQUESTER_PHONE, "/");
  });

  test("Worker 从底部导航进资料页勾 English、中文保存，刷新后仍勾选；两种视口截图（验收标准 1、3）", async ({
    browser,
  }, testInfo) => {
    const context = await browser.newContext({
      viewport: IPHONE_15,
      deviceScaleFactor: IPHONE_15_DPR,
      storageState: workerState,
    });
    try {
      const page = await context.newPage();
      // storageState 只带登录态：先打开首页（已登录 Worker 落到
      // /worker/jobs），外壳与底部导航渲染出来后 clickNav 才找得到链接。
      await page.goto("/");
      await clickNav(page, WORKER_NAV, /^Me$/);
      await expect(page).toHaveURL("/worker/me");

      const form = page.getByRole("form", {
        name: PROFILE_FORM_NAME,
        exact: true,
      });
      const group = page.getByRole("group", {
        name: SPOKEN_GROUP_NAME,
        exact: true,
      });
      // 水合翻面的标志（写法同 worker-me-suburb-scenario：城市换成原生
      // select）。翻面前勾选会被重建的输入丢掉，先等翻面再勾。
      await expect(form.locator('select[name="homeCity"]')).toHaveCount(1);
      await expect(group).toHaveCount(1);
      await group.getByRole("checkbox", { name: "English", exact: true }).check();
      await group.getByRole("checkbox", { name: "中文", exact: true }).check();
      await form.getByRole("button", { name: SAVE, exact: true }).click();
      await expect(form.getByText(SAVED, { exact: true })).toBeVisible();

      // 刷新后勾选状态保留（验收标准 1）：勾过的两项仍勾，其余七项未勾。
      await page.reload();
      await expect(
        group.getByRole("checkbox", { name: "English", exact: true }),
      ).toBeChecked();
      await expect(
        group.getByRole("checkbox", { name: "中文", exact: true }),
      ).toBeChecked();
      for (const other of OTHER_LANGUAGES) {
        await expect(
          group.getByRole("checkbox", { name: other, exact: true }),
        ).not.toBeChecked();
      }
      await takeShot(testInfo, "2814-iphone15-worker-me-en.png", page, IPHONE_15, IPHONE_15_DPR);
    } finally {
      await context.close();
    }

    const pixel8 = await browser.newContext({
      viewport: PIXEL_8,
      deviceScaleFactor: PIXEL_8_DPR,
      storageState: workerState,
    });
    try {
      const page = await pixel8.newPage();
      await page.goto("/worker/me");
      await expect(
        page.getByRole("checkbox", { name: "English", exact: true }),
      ).toBeChecked();
      await takeShot(testInfo, "2814-pixel8-worker-me-en.png", page, PIXEL_8, PIXEL_8_DPR);
    } finally {
      await pixel8.close();
    }
  });

  test("Requester 从「我的工单」点进这张单，Worker 卡显示「Speaks: English, 中文」；两种视口截图（验收标准 2、3）", async ({
    browser,
  }, testInfo) => {
    for (const device of DEVICES) {
      const context = await browser.newContext({
        viewport: device.viewport,
        deviceScaleFactor: device.dpr,
        storageState: requesterState,
      });
      try {
        const page = await context.newPage();
        // 同上：storageState 的 context 先打开首页（已登录 Requester 落到
        // /requester/jobs），再从导航进「我的工单」。
        await page.goto("/");
        await clickNav(page, REQUESTER_NAV, MY_JOBS);
        await page.getByRole("link", { name: JOB_TITLE, exact: true }).click();
        await expect(page).toHaveURL(
          new RegExp(`/requester/jobs/${job!.id}$`),
        );

        const row = page.getByTestId("requester-worker-spoken-languages");
        await expect(row).toHaveCount(1);
        await expect(row).toHaveText(SPEAKS_ROW_EN);
        await takeShot(
          testInfo,
          `2814-${device.key}-requester-job-en.png`,
          page,
          device.viewport,
          device.dpr,
        );
      } finally {
        await context.close();
      }
    }
  });
});
