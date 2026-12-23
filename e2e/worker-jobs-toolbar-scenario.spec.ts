// 抢单页两行工具条：场景 e2e、两机型中英截图与首卡上移对比（#2629，
// 父票 #2621 拆 4/4）。不改页面代码，只量与截：
//
// 1. 场景（照 #2621 ## Scenario）：worker-1 从底部导航「抢单」进入
//    /worker/jobs，列表上方是两行工具条（位置行 + 工具行，各自单行）；
//    分段切换「地图」URL 带 view=map、排序选「距离」后为
//    ?sort=distance&view=map、切回「列表」为 ?sort=distance——参数互相
//    保留；点「当前位置」（stub 给定位）后位置行显示「当前位置」、按钮
//    可访问名称变「改回常驻地址」，再点恢复「Ōtāhuhu, Auckland」；全程
//    坐标不外泄（support/geolocation.ts 的 assertNoCoordinateLeak）。
// 2. 截图与首卡顶边：iPhone 15（393×852，DPR 3）与 Pixel 8（412×915，
//    DPR 2.625）× en / zh-CN × 列表 / 地图共 8 张（文件名带机型，挂附件；
//    交付时复制进 docs/baselines/ 与改前基线对比）。列表视图量第一个
//    卡片 li 的 boundingBox().y，写进 test-results/first-card-y.json，
//    并与改前基线（#2626 量、贴在 #2621 评论里：en 348 / zh-CN 328，
//    两机型同值——说明句 en 折两行、zh 一行，其余部分同高）逐机型逐
//    语言对比。
//
//    实测结果：改后首卡顶边 226px（en / zh、两机型同值），en 上移 122px
//    达标；zh-CN 上移 102px，达不到票面 120px（44px 触控区下限的两行 +
//    gap 数学上限 112px）。按票面 Watch out 不改目标：实测数值与截图交
//    #2621 由人决定，本文件对 zh 锁实测下限（SHORTFALL_FLOOR）防回退。
//
// 改前基线的量法（docs/baselines/README.md）：开发服务 + 演示数据
// （列表 3 张开放单）、水合完成（「使用当前位置」按钮可见）后量第一个
// 卡片 li 的 y。这里用同样的口径：worker-1（种子账号，常驻 Ōtāhuhu、
// 已核验）、发 3 张单、等按钮可见再等 500ms、列表视图、不带任何查询
// 参数（默认排序开始时间）。首卡顶边只取决于列表上方的两行工具条与
// 外壳，与列表里的 Job 数量无关；3 张只是对齐基线条件。
//
// 瓦片请求拦下回 1×1 PNG（不访问外网，写法同 worker-jobs-map.spec）。
// worker-1 是种子账号（main-flow 共用），语言走真实的 /lang action
// （users.lang 全账号共享），每条用例开头显式切到自己要的语言。发码
// 60 秒限频：beforeAll 只登录一次，各用例新开 context 复用 storageState。
import { writeFileSync } from "node:fs";

import { expect, test, type Page } from "@playwright/test";

import { lookupSuburb } from "../app/core/nz-suburbs";
import { t, type Lang } from "../app/i18n";
import { cancelE2eJob, publishE2eJob } from "./support/flow";
import {
  assertNoCoordinateLeak,
  collectRequests,
  stubGeolocation,
  type CollectedRequest,
  type E2eFix,
} from "./support/geolocation";
import { TILE_PATTERN, TILE_PNG } from "./support/job-map";
import { chooseJobSort } from "./support/job-toolbar";
import { switchLang } from "./support/lang";
import { login } from "./support/login";
import { clickNav, forbidDirectNavigation } from "./support/navigation";
import { fullPageScreenshot } from "./support/screenshot";

// worker-1：种子账号（app/db/seed.ts），常驻 Ōtāhuhu、全 Category /
// Equipment、e2e 编排里已置为已核验（#2518），列表无提示块，工具条上方
// 只有外壳——与改前基线的环境一致。
const WORKER_PHONE = "+64210000002";
const REQUESTER_ID = "requester-1";

// 票面指定的两种真机（同 worker-jobs-toolbar.spec 的视口，DPR 是本票新
// 加的：截图按真机像素密度出图）。
const DEVICES = [
  { key: "iphone15", label: "iPhone 15", viewport: { width: 393, height: 852 }, dpr: 3 },
  { key: "pixel8", label: "Pixel 8", viewport: { width: 412, height: 915 }, dpr: 2.625 },
] as const;
const LANGS: readonly Lang[] = ["en", "zh-CN"];

// 改前基线（#2626 实测、贴在 #2621 评论里）：提交 95e3cbbe（两行改版前），
// 列表视图第一个卡片 li 的 boundingBox().y。两机型同值：en 348（说明句
// 折两行）、zh-CN 328（一行）。
const BASELINE_FIRST_CARD_Y: Record<Lang, number> = { en: 348, "zh-CN": 328 };
/** 票面验收 1 的目标：首卡顶边比改之前上移至少 120 CSS px。 */
const TARGET_SHIFT = 120;
// zh-CN 实测只上移 102px（改后首卡顶边 226px，en 与 zh 同值）：外壳
// 128px（语言条 56 + 顶栏 56 + 滚动区上内边距 16）+ 位置行 44 + gap 4 +
// 工具行 46 + gap 4。工具行 46 是分段切换 nav 的行盒下降部（nav 里的
// inline-flex 子元素贴基线排，块级父元素多出 2px，纯渲染细节，压平也只
// 救回 2px）；两行控件已在 44px 触控区下限（#2628），就算把两行与 gap
// 全贴死，数学上限也只有 112px（328 − 128 − 44 − 44），票面 120px 达
// 不到。按票面 Watch out：不改目标、不绕开，实测数值与截图已交 #2621
// 由人决定（接受实测值 / 再压布局 / 维持 120 重设计）。这里先锁实测
// 下限（留 2px 渲染余量）防布局回退；目标是否调整由人定，定了再改这条。
const SHORTFALL_FLOOR: Partial<Record<Lang, number>> = { "zh-CN": 100 };

// 演示数据对齐基线：3 张开放单（基线环境是种子演示数据的 3 张单）。
const JOB_COUNT = 3;
const jobTitle = (n: number) => `E2E toolbar 2629 job ${n}`;

// 设备坐标：Mount Wellington 中心点（stub 给定位用，写法同
// worker-jobs-current-location.spec）。
const MW_CENTER = lookupSuburb("Mount Wellington", "Auckland");
if (MW_CENTER === undefined) {
  throw new Error("Mount Wellington 没有中心点");
}
const DEVICE_FIX: E2eFix = {
  latitude: MW_CENTER.lat,
  longitude: MW_CENTER.lng,
  accuracy: 10,
};

/** 首卡顶边实测记录（afterAll 写进 test-results/first-card-y.json）。 */
const measurements: Array<{
  device: string;
  lang: Lang;
  viewport: string;
  dpr: number;
  before: number;
  after: number;
  shift: number;
  target: number;
  targetMet: boolean;
}> = [];

let jobIds: string[] = [];
let storageState: Awaited<ReturnType<import("@playwright/test").BrowserContext["storageState"]>>;

// 用例互相独立（worker=1 编排本就串行、各用例自带 context 与语言切换）：
// 一条失败不该把其余用例的量测和截图一起跳掉。
test.beforeAll(async ({ browser }) => {
  // 3 张单：两张默认地址（Mount Wellington）、一张 Ōtāhuhu——与演示
  // 数据一样有近有远，截图更像真实列表（内容不影响首卡顶边）。
  for (let n = 1; n <= JOB_COUNT; n += 1) {
    const job =
      n === JOB_COUNT
        ? await publishE2eJob(REQUESTER_ID, jobTitle(n), "general-repair", undefined, undefined, {
            suburb: "Ōtāhuhu",
            city: "Auckland",
          })
        : await publishE2eJob(REQUESTER_ID, jobTitle(n));
    jobIds.push(job.id);
  }
  const loginContext = await browser.newContext();
  try {
    const loginPage = await loginContext.newPage();
    await login(loginPage, WORKER_PHONE, "/");
    storageState = await loginContext.storageState();
  } finally {
    await loginContext.close();
  }
});

test.afterAll(async () => {
  for (const jobId of jobIds) {
    await cancelE2eJob(REQUESTER_ID, jobId);
  }
  writeFileSync(
    "test-results/first-card-y.json",
    `${JSON.stringify(measurements, null, 2)}\n`,
  );
});

/** 拦底图瓦片回 1×1 PNG（不访问外网；地图分支由 run.ts 的假 key 打开）。 */
async function stubTiles(context: import("@playwright/test").BrowserContext): Promise<void> {
  await context.route(TILE_PATTERN, async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "image/png",
      body: TILE_PNG,
    });
  });
}

/** 两行工具条各自单行（行内控件 min-h-11 = 44px，留 8px 余量到 52）。 */
async function assertTwoSingleLineRows(page: Page): Promise<void> {
  for (const [name, testId] of [
    ["位置行", "location-row"],
    ["工具行", "jobs-toolbar"],
  ] as const) {
    const row = page.getByTestId(testId);
    await expect(row).toHaveCount(1);
    const box = await row.boundingBox();
    expect(box).not.toBeNull();
    expect(box!.height, `${name} 应单行（≤ 52px）`).toBeLessThanOrEqual(52);
  }
}

test("worker-1 场景：底部导航进抢单页看到两行工具条，视图与排序互相保留，当前位置与常驻地址来回切换（#2629）", async ({ browser }) => {
  const context = await browser.newContext({
    // 场景用例照 #2621 的 Scenario 用 iPhone 15（截图与量测在下面的
    // 用例里两机型都覆盖）。
    viewport: DEVICES[0].viewport,
    storageState,
  });
  await stubTiles(context);
  const requests: CollectedRequest[] = [];
  collectRequests(context, requests);
  const page = await context.newPage();
  try {
    // 定位 stub 要在任何导航前装好；调用次数记 sessionStorage（跨文档）。
    await stubGeolocation(page, { 1: DEVICE_FIX });
    await page.goto("/");
    await switchLang(page, "zh-CN", "/");
    forbidDirectNavigation(page);

    // 底部导航「抢单」进列表（走通检查只点导航，goto 已在 forbid 之前）。
    await clickNav(
      page,
      new RegExp(t("zh-CN", "common.devUi.shells.workerNavLabel")),
      new RegExp(`^${t("zh-CN", "common.nav.worker.jobs")}$`),
    );
    await expect(page).toHaveURL(/\/worker\/jobs$/);
    // 两行工具条：「使用当前位置」只在挂载后渲染，出现即已水合。
    await expect(page.getByTestId("use-current-location")).toHaveCount(1);
    await assertTwoSingleLineRows(page);

    // 分段切换「地图」→ 排序「距离」→ 切回「列表」：URL 依次带
    // view=map、sort=distance&view=map、sort=distance，互相保留。
    const viewNav = page.getByRole("navigation", {
      name: t("zh-CN", "worker.jobs.view.label"),
      exact: true,
    });
    await viewNav
      .getByRole("link", { name: t("zh-CN", "worker.jobs.view.map"), exact: true })
      .click();
    await expect(page).toHaveURL(/\/worker\/jobs\?view=map$/);
    await chooseJobSort(page, "zh-CN", "distance");
    await expect(page).toHaveURL(/\/worker\/jobs\?sort=distance&view=map$/);
    await viewNav
      .getByRole("link", { name: t("zh-CN", "worker.jobs.view.list"), exact: true })
      .click();
    await expect(page).toHaveURL(/\/worker\/jobs\?sort=distance$/);

    // 点「当前位置」（stub 给 Mount Wellington 中心点）：位置行显示
    // 「当前位置」，按钮变「改回常驻地址」。
    const row = page.getByTestId("location-row");
    await row.getByRole("button", {
      name: t("zh-CN", "worker.jobs.useCurrentLocation"),
      exact: true,
    }).click();
    await expect(row.locator(".truncate")).toHaveText("当前位置");
    const homeButton = row.getByRole("button", {
      name: t("zh-CN", "worker.jobs.useHomeLocation"),
      exact: true,
    });
    await expect(homeButton).toHaveCount(1);

    // 再点「改回常驻地址」：恢复常驻地址版本。
    await homeButton.click();
    await expect(row.locator(".truncate")).toHaveText("Ōtāhuhu, Auckland");
    await expect(
      row.getByRole("button", {
        name: t("zh-CN", "worker.jobs.useCurrentLocation"),
        exact: true,
      }),
    ).toHaveCount(1);

    // 全程坐标不外泄（URL / 请求 / 表单；列表 .data 请求发生过）。
    await assertNoCoordinateLeak(
      page,
      requests,
      true,
      { lat: MW_CENTER.lat, lng: MW_CENTER.lng },
    );
  } finally {
    await context.close();
  }
});

for (const device of DEVICES) {
  for (const lang of LANGS) {
    test(`首卡顶边对比与截图（${device.label} ${device.viewport.width}×${device.viewport.height} DPR ${device.dpr}，${lang}）：列表 / 地图各一张，首卡顶边与改前基线对比（#2629）`, async ({ browser }, testInfo) => {
      const context = await browser.newContext({
        viewport: device.viewport,
        deviceScaleFactor: device.dpr,
        storageState,
      });
      await stubTiles(context);
      const page = await context.newPage();
      try {
        await page.goto("/worker/jobs");
        // 语言全账号共享（users.lang）：无条件切到本用例的语言，不被
        // 上一条用例残留的语言影响（写法同 #2628）。
        await switchLang(page, lang, "/worker/jobs");
        // 口径同改前基线：按钮可见（已水合）后再等 500ms 布局稳定。
        await expect(page.getByTestId("use-current-location")).toHaveCount(1);
        await page.waitForTimeout(500);

        // 第一个卡片 li：含 /worker/jobs/<id> 链接的 li（底部导航的
        // /worker/jobs 链接没有尾斜杠，不会命中；列表视图才有）。
        const firstCard = page
          .locator("li:has(a[href^='/worker/jobs/'])")
          .first();
        await expect(firstCard).toBeVisible();
        const box = await firstCard.boundingBox();
        expect(box).not.toBeNull();
        const afterY = box!.y;
        const before = BASELINE_FIRST_CARD_Y[lang];
        const shift = before - afterY;
        measurements.push({
          device: device.key,
          lang,
          viewport: `${device.viewport.width}x${device.viewport.height}`,
          dpr: device.dpr,
          before,
          after: afterY,
          shift,
          target: TARGET_SHIFT,
          targetMet: shift >= TARGET_SHIFT,
        });
        // 票面验收 1：en 实测 122 达标，按票面目标断言；zh-CN 实测 102
        // 达不到 120（SHORTFALL_FLOOR 注释），锁实测下限防回退，达标与否
        // 等 #2621 的人决定。
        if (shift < TARGET_SHIFT) {
          testInfo.annotations.push({
            type: "known-shortfall",
            description: `实测上移 ${shift}px，低于票面目标 ${TARGET_SHIFT}px（已交 #2621 由人决定）；断言锁实测下限 ${SHORTFALL_FLOOR[lang]}px 防回退`,
          });
        }
        const floor = SHORTFALL_FLOOR[lang] ?? TARGET_SHIFT;
        expect(
          shift,
          `首卡顶边应比改前基线（${before}px）上移至少 ${floor}px`,
        ).toBeGreaterThanOrEqual(floor);

        // 列表截图（整页；fullPageScreenshot 截完恢复视口）。
        const listName = `worker-jobs-toolbar-${device.key}-${lang}-list.png`;
        const listFile = testInfo.outputPath(listName);
        await fullPageScreenshot(page, listFile);
        await testInfo.attach(listName.replace(/\.png$/, ""), {
          path: listFile,
          contentType: "image/png",
        });

        // 地图截图：切「地图」，等 Leaflet 容器与署名出现（瓦片已拦）。
        const viewNav = page.getByRole("navigation", {
          name: t(lang, "worker.jobs.view.label"),
          exact: true,
        });
        await viewNav
          .getByRole("link", { name: t(lang, "worker.jobs.view.map"), exact: true })
          .click();
        await expect(page).toHaveURL(/\/worker\/jobs\?view=map$/);
        const frame = page.getByTestId("job-map");
        await expect(frame.locator(".leaflet-container")).toBeVisible();
        await expect(page.getByTestId("job-map-attribution")).toBeVisible();
        const mapName = `worker-jobs-toolbar-${device.key}-${lang}-map.png`;
        const mapFile = testInfo.outputPath(mapName);
        await fullPageScreenshot(page, mapFile);
        await testInfo.attach(mapName.replace(/\.png$/, ""), {
          path: mapFile,
          contentType: "image/png",
        });
      } finally {
        await context.close();
      }
    });
  }
}
