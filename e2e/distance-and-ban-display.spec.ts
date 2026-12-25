// 距离文案与 Ban 横幅的场景 e2e（#2847，#2817 收尾；#2845 的共用
// formatExactDistance、#2846 的横幅「含当天」）：Worker 在距 Job 对比点
// 约 3.5 km（≥1000 m）处签到，确认弹窗显示一位小数的公里、不显示米数；
// Operator 从导航进 /operator/workers 给该 Worker 下带到期日的 Ban，该
// Worker 从底部导航进 Jobs，#ban 横幅显示 Operator 定的同一天、带
// 「(inclusive)」、不带时刻。iPhone 15（393×852）与 Pixel 8（412×915）
// 两台机型（各自的 context 带 deviceScaleFactor：393×852@3、412×915@2.625）
// 各给偏离弹窗与 Ban 横幅截一张视口图，出图尺寸 = 视口 × DPR（四舍五入）。
// 偏离弹窗截图时 Assignment 详情页的地址行（含门牌）先隐藏再截。
//
// 定位替身用 stubGeolocation（调用次数记 sessionStorage，跨文档持久），
// 每次采集都发约 3.5 km 外的坐标；Worker 登录一次后用 storageState 派生
// 两台机型的 context，各点一次 Check in 截图——只走到确认弹窗，都取消，不提交签到、不进 Dispute
//（Dispute 列表不按人过滤，main-flow 写死行数，见
// location-mismatch-scenario.spec.ts 头注释）；Assignment 停在 Grabbed。
//
// 专用号段 +64210002847x（e2e 里已占用的号段见各 spec 头注释），种子号
// 不动；发码 60 秒 / 号码限频，每个账号整场只登录一次。Grab 走命令层
// 夹具（support/flow.ts 的 grab，造数不走页面），页面动作一律从导航进，
// 登录后装 forbidDirectNavigation。横幅期望文本用 formatDayKey 按 Operator
// 所填的同一天现算，距离期望值用 haversine 现算后 toFixed(1)，都不写死
//（到期日写死会在测试日期过后变成已过期、横幅消失）。
import { expect, test, type BrowserContext, type Locator, type Page, type TestInfo } from "@playwright/test";

import { PRESET_CATEGORIES } from "../app/core/category";
import { EQUIPMENT_IDS } from "../app/core/equipment";
import { haversineKm } from "../app/core/geo";
import { formatDayKey, localDayKey } from "../app/i18n/datetime";
import { grab, publishE2eJob, PLACEHOLDER_JPEG_PHOTO } from "./support/flow";
import { moveJobStartToSoon, repo } from "./support/db";
import { pngSize } from "./support/job-map";
import { login } from "./support/login";
import { clickNav, forbidDirectNavigation } from "./support/navigation";
import { stubGeolocation } from "./support/geolocation";

const REQUESTER_ID = "requester-2847";
const REQUESTER_PHONE = "+642100028473";
const WORKER_ID = "worker-2847";
const WORKER_PHONE = "+642100028471";
const WORKER_NAME = "Distance Display Worker 2847";
const OPERATOR_ID = "operator-2847";
const OPERATOR_PHONE = "+642100028472";
const OPERATOR_NAME = "Distance Display Operator 2847";
const BAN_REASON = "Distance display ban #2847";
const JOB_TITLE = "E2E distance display scenario job";

// Job 坐标与伪造定位（写法同 location-mismatch-scenario）：纬度往北约
// 0.0315°，haversine 算出约 3.5 km——≥1000 m，弹窗显示公里（一位小数）。
const JOB_COORDS = { lat: -36.8985, lng: 174.9033 };
const FAR_FIX = { latitude: -36.867, longitude: 174.9033, accuracy: 10 };

type Viewport = { width: number; height: number };

/** 票面指定的两台手机（验收标准 3）。 */
const IPHONE_15: Viewport = { width: 393, height: 852 };
const PIXEL_8: Viewport = { width: 412, height: 915 };
const OPERATOR_DESKTOP: Viewport = { width: 1280, height: 800 };
const DEVICES = [
  { key: "iphone15", viewport: IPHONE_15, dpr: 3 },
  { key: "pixel8", viewport: PIXEL_8, dpr: 2.625 },
] as const;
type Device = (typeof DEVICES)[number];
// publishE2eJob 固定的门牌（support/flow.ts）：Grab 后 Worker 详情页显示
// 完整地址，截图时把含它的地址行隐藏，截图里不能有门牌。
const JOB_STREET = "1 Smoke Test Lane";

/** 每台机型一个 Worker 页面（同一账号的 storageState，各自带 DPR）。 */
const workerPages = new Map<Device["key"], Page>();
let operator: Page;
const contexts: BrowserContext[] = [];

test.beforeAll(async ({ browser }) => {
  test.setTimeout(180_000);
  // 建号查重再插：测试超时会让 Playwright 重启 worker、beforeAll 对同一个
  // 共享库重跑，直接插会撞 users 主键（写法同 credential-reject-reason-
  // scenario）。repo 建的 Worker 附带 verified 核验记录（#2519 抢单门槛）。
  if ((await repo.getUser(REQUESTER_ID)) === undefined) {
    await repo.createUser({
      id: REQUESTER_ID,
      phone: REQUESTER_PHONE,
      role: "requester",
    });
  }
  if ((await repo.getUser(WORKER_ID)) === undefined) {
    await repo.createUser({
      id: WORKER_ID,
      phone: WORKER_PHONE,
      role: "worker",
      displayName: WORKER_NAME,
    });
  }
  if ((await repo.getUser(OPERATOR_ID)) === undefined) {
    await repo.createUser({
      id: OPERATOR_ID,
      phone: OPERATOR_PHONE,
      role: "operator",
      operatorPermission: "general",
      displayName: OPERATOR_NAME,
    });
  }
  // Worker 资料照 location-mismatch-scenario 给一份（Jobs 列表按 Service
  // Area 过滤，没有资料时列表口径不明，别赌）。
  await repo.saveWorkerProfile({
    userId: WORKER_ID,
    homeSuburb: "Ōtāhuhu",
    homeCity: "Auckland",
    radiusKm: 50,
    categoryIds: PRESET_CATEGORIES.map((category) => category.id),
    equipment: [...EQUIPMENT_IDS],
  });

  // Worker 只登录一次（发码限频），两台机型的 context 复用 storageState。
  const loginContext = await browser.newContext({ viewport: IPHONE_15 });
  contexts.push(loginContext);
  await login(await loginContext.newPage(), WORKER_PHONE, "/");
  const workerState = await loginContext.storageState();
  for (const device of DEVICES) {
    const context = await browser.newContext({
      viewport: device.viewport,
      deviceScaleFactor: device.dpr,
      storageState: workerState,
    });
    contexts.push(context);
    const page = await context.newPage();
    // 定位替身：每次采集都发约 3.5 km 外的坐标（次数按 context 各计）。
    await stubGeolocation(page, { 1: FAR_FIX, 2: FAR_FIX });
    await page.goto("/");
    forbidDirectNavigation(page);
    workerPages.set(device.key, page);
  }

  const operatorContext = await browser.newContext({
    viewport: OPERATOR_DESKTOP,
  });
  contexts.push(operatorContext);
  operator = await operatorContext.newPage();
  await login(operator, OPERATOR_PHONE, "/operator/jobs");
  forbidDirectNavigation(operator);
});

test.afterAll(async () => {
  for (const context of contexts) {
    await context.close();
  }
});

/**
 * 视口截图：先断言 visible 可见（避免截到加载中的页面）与页面没有横向
 * 滚动，截完核对出图是机型视口 × DPR 的物理像素（四舍五入，412 × 2.625
 * = 1082，写法同 worker-jobs-category-groups-scenario 的 shot），挂成附件
 * 供 PR 的 Browser check 引用。hidden 里的元素（门牌地址）截图期间设成
 * visibility: hidden——不用 Playwright 的 mask：mask 色块画在最上层，地址
 * 行在弹窗背后时会把弹窗文字一起盖掉。
 */
async function shotAtDevice(
  testInfo: TestInfo,
  page: Page,
  device: Device,
  name: string,
  visible: Locator[],
  hidden: Locator[] = [],
): Promise<void> {
  const file = testInfo.outputPath(name);
  for (const locator of visible) {
    await expect(locator).toBeVisible();
  }
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    ),
  ).toBe(true);
  for (const locator of hidden) {
    await locator.evaluate((el) => {
      (el as HTMLElement).style.visibility = "hidden";
    });
  }
  await page.screenshot({ path: file });
  for (const locator of hidden) {
    await locator.evaluate((el) => {
      (el as HTMLElement).style.visibility = "";
    });
  }
  expect(await pngSize(file), name).toEqual({
    width: Math.round(device.viewport.width * device.dpr),
    height: Math.round(device.viewport.height * device.dpr),
  });
  await testInfo.attach(name.replace(/\.png$/, ""), {
    path: file,
    contentType: "image/png",
  });
}

test("Worker 偏离约 3.5 km 签到：确认弹窗显示公里不显示米数，两视口截图（#2847）", async ({}, testInfo) => {
  test.setTimeout(180_000);
  // 期望公里数按弹窗同一口径现算（formatExactDistance：米数 Math.round 后
  // toFixed(1)），不写死距离值；坐标选在「约 3.5 km」量级（票面场景），
  // 算出明显不是这个量级说明坐标选错，这里挡住。
  const farMeters = Math.round(
    haversineKm(JOB_COORDS, {
      lat: FAR_FIX.latitude,
      lng: FAR_FIX.longitude,
    }) * 1000,
  );
  expect(farMeters).toBeGreaterThanOrEqual(1000);
  const expectedFarKm = (farMeters / 1000).toFixed(1);
  expect(Number(expectedFarKm)).toBeGreaterThan(3);
  expect(Number(expectedFarKm)).toBeLessThan(4);

  // 施工单带精确坐标（生产里由服务端按 AddressFinder 地址 id 回查写入），
  // 定位核对走精确距离而不是按城区估算。
  const job = await publishE2eJob(
    REQUESTER_ID,
    JOB_TITLE,
    "general-repair",
    undefined,
    undefined,
    undefined,
    { addressLat: JOB_COORDS.lat, addressLng: JOB_COORDS.lng },
  );
  // Grab 走命令层（造数不走页面）；挪窗要在 Grab 之后（时间重叠只在 Grab
  // 时检查），挪完签到按钮才开放（#1618）。
  const assignment = await grab(WORKER_ID, job.id);
  await moveJobStartToSoon(job.id);

  // 两台机型各走一遍（各自的 context 带 DPR）：Worker 从底部导航进
  // Assignments → 点这张单的卡片进详情（不许直接输网址；列表是所有文件
  // 共用的，卡片按 href 定位）→ 选照片 → 点 Check in 采集定位 → 确认弹窗
  // → 断言 → 截图 → 取消。
  for (const device of DEVICES) {
    const worker = workerPages.get(device.key)!;
    await clickNav(worker, /^Worker main navigation$/, /^Assignments$/);
    await expect(worker).toHaveURL(/\/worker\/assignments$/);
    const card = worker.locator(
      `a[href="/worker/assignments/${assignment.id}"]`,
    );
    await expect(card).toHaveCount(1);
    await card.click();
    await expect(worker).toHaveURL(
      new RegExp(`/worker/assignments/${assignment.id}$`),
    );

    // 动文件控件前等 hydrate 翻面（写法同 location-mismatch-scenario）；
    // general-repair 最少 2 张（#408），只选 1 张会被 Core 按 tooFewPhotos
    // 整单拒 400。
    await expect(worker.getByText("Take photo", { exact: true })).toBeVisible();
    await worker.locator('input[name="photo"]').setInputFiles([
      PLACEHOLDER_JPEG_PHOTO,
      { ...PLACEHOLDER_JPEG_PHOTO, name: "placeholder-2.jpg" },
    ]);

    await worker
      .getByRole("button", { name: "Check in", exact: true })
      .click();
    // 先断言弹窗唯一再做否定断言，定位不到时断言才不空过（#1101）。
    const dialog = worker.getByRole("dialog");
    await expect(dialog).toHaveCount(1);
    await expect(dialog).toBeVisible();
    await expect(
      dialog.getByText(
        `Your location is about ${expectedFarKm} km from the Job address. Are you on site?`,
        { exact: true },
      ),
    ).toBeVisible();
    // 显示公里就不该再出现米数；坐标不下发（定位是隐私数据，ADR 0017）。
    await expect(dialog).not.toContainText(`${farMeters} m`);
    await expect(dialog).not.toContainText(String(FAR_FIX.longitude));
    // 门牌地址行（Grab 后显示完整地址）截图时隐藏：先断言唯一，定位
    // 不到时隐藏会空过、门牌进图。
    const addressLine = worker.locator("p", { hasText: JOB_STREET });
    await expect(addressLine).toHaveCount(1);
    await shotAtDevice(
      testInfo,
      worker,
      device,
      `worker-2847-distance-dialog-${device.key}.png`,
      [dialog],
      [addressLine],
    );
    // 取消不提交（见头注释：不进 Dispute），签到按钮回来。
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await expect(dialog).toHaveCount(0);
    await expect(
      worker.getByRole("button", { name: "Check in", exact: true }),
    ).toBeEnabled();
  }
});

test("Operator 下带到期日的 Ban：Worker 打开 Jobs 横幅显示同一天（含当天）无时刻，两视口截图（#2847）", async ({}, testInfo) => {
  test.setTimeout(180_000);
  // 到期日取 NZ 今天 + 7 天（现算，不写死日期；+7 天怎么跨 NZ 午夜都不会
  // 撞「必须晚于今天」的 400，#2299）。
  const [y, m, d] = localDayKey(new Date()).split("-").map(Number);
  const expiresOnNz = new Date(Date.UTC(y!, m! - 1, d! + 7))
    .toISOString()
    .slice(0, 10);
  // 横幅期望文本用 Operator 所填的同一天按 d MMM yyyy 现算（en，Worker
  // 界面语言），带「(inclusive)」（#2846）。
  const expectedUntil = `Until ${formatDayKey(expiresOnNz, "en")} (inclusive)`;

  // Operator 从导航进 Workers 列表（不许直接输网址），给专用 Worker 下
  // 带到期日的 Ban（写法同 operator-worker-ban）。
  await clickNav(operator, /^Operator main navigation$/, /^Workers$/);
  await expect(operator).toHaveURL(/\/operator\/workers$/);
  const row = operator.getByRole("row", {
    name: /^Distance Display Worker 2847\b/,
  });
  await expect(row).toHaveCount(1);
  await row.getByLabel("Reason").fill(BAN_REASON);
  await row.getByLabel("Expiry date (optional)").fill(expiresOnNz);
  await row.getByRole("button", { name: "Ban", exact: true }).click();
  // 下 Ban 成功回列表：该行状态变 Banned、到期日列显示所填的那天。
  await expect(row.getByRole("cell").nth(1)).toHaveText("Banned");
  await expect(row.getByRole("cell").nth(2)).toHaveText(expiresOnNz);

  // 该 Worker 在两台机型上各从底部导航进 Jobs：#ban 横幅显示同一天、
  // 带 inclusive、无时刻，各截一张视口图（验收标准 3）。
  for (const device of DEVICES) {
    const worker = workerPages.get(device.key)!;
    await clickNav(worker, /^Worker main navigation$/, /^Jobs$/);
    await expect(worker).toHaveURL(/\/worker\/jobs$/);
    const banner = worker.locator("#ban");
    await expect(banner).toHaveCount(1);
    // 横幅是 warning Alert（role="alert"）：先断言唯一再断言文案。
    const alert = banner.getByRole("alert");
    await expect(alert).toHaveCount(1);
    const untilLine = alert.getByText(expectedUntil, { exact: true });
    await expect(untilLine).toHaveCount(1);
    await expect(untilLine).toBeVisible();
    // 不带时刻：到期行只写日期，横幅里没有 am / pm 时刻。
    await expect(alert).not.toContainText(/\d{1,2}:\d{2}\s*(am|pm)/);
    await shotAtDevice(
      testInfo,
      worker,
      device,
      `worker-2847-ban-banner-${device.key}.png`,
      [banner],
    );
  }
});
