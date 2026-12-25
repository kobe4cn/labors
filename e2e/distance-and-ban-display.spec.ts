// 距离文案与 Ban 横幅的场景 e2e（#2847，#2817 收尾；#2845 的共用
// formatExactDistance、#2846 的横幅「含当天」）：Worker 在距 Job 对比点
// 约 3.5 km（≥1000 m）处签到，确认弹窗显示一位小数的公里、不显示米数；
// Operator 从导航进 /operator/workers 给该 Worker 下带到期日的 Ban，该
// Worker 从底部导航进 Jobs，#ban 横幅显示 Operator 定的同一天、带
// 「(inclusive)」、不带时刻。iPhone 15（393×852）与 Pixel 8（412×915）
// 两个视口各给偏离弹窗与 Ban 横幅截一张图（验收标准 3）。
//
// 定位替身用 stubGeolocation（调用次数记 sessionStorage，跨文档持久），
// 每次采集都发约 3.5 km 外的坐标：第一视口截完弹窗取消、换视口再点一次
// Check in 再截——只走到确认弹窗，两次都取消，不提交签到、不进 Dispute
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
import { fullPageScreenshot } from "./support/screenshot";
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
  { key: "iphone15", viewport: IPHONE_15 },
  { key: "pixel8", viewport: PIXEL_8 },
] as const;

let worker: Page;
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

  const workerContext = await browser.newContext({ viewport: IPHONE_15 });
  contexts.push(workerContext);
  worker = await workerContext.newPage();
  // 定位替身：每次采集都发约 3.5 km 外的坐标（两个视口各点一次 Check in）。
  await stubGeolocation(worker, {
    1: FAR_FIX,
    2: FAR_FIX,
    3: FAR_FIX,
  });
  await login(worker, WORKER_PHONE, "/");
  forbidDirectNavigation(worker);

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
 * 换视口截整页图：先断言 visible 可见（避免截到加载中的页面）与页面没有
 * 横向滚动（写法同 location-mismatch-scenario 的 screenshotAt375），截完
 * 核对 PNG 宽度等于视口宽（视口真的换过，写法照 credential-reject-reason-
 * scenario 的 takeShot）并挂成附件供 PR 的 Browser check 引用。
 */
async function fullShotAtViewport(
  testInfo: TestInfo,
  page: Page,
  device: (typeof DEVICES)[number],
  name: string,
  visible: Locator[],
): Promise<void> {
  await page.setViewportSize(device.viewport);
  const file = testInfo.outputPath(name);
  for (const locator of visible) {
    await expect(locator).toBeVisible();
  }
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    ),
  ).toBe(true);
  await fullPageScreenshot(page, file);
  const size = await pngSize(file);
  expect(size.width, name).toBe(device.viewport.width);
  expect(size.height, name).toBeGreaterThanOrEqual(device.viewport.height);
  await testInfo.attach(name.replace(/\.png$/, ""), {
    path: file,
    contentType: "image/png",
  });
}

test("Worker 偏离约 3.5 km 签到：确认弹窗显示公里不显示米数，两视口截图（#2847）", async (_fixtures, testInfo) => {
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

  // Worker 从底部导航进 Assignments → 点这张单的卡片进详情（不许直接输
  // 网址；列表是所有文件共用的，卡片按 href 定位）。
  await clickNav(worker, /^Worker main navigation$/, /^Assignments$/);
  await expect(worker).toHaveURL(/\/worker\/assignments$/);
  const card = worker.locator(`a[href="/worker/assignments/${assignment.id}"]`);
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

  // 两个视口各走一遍：点 Check in 采集定位 → 确认弹窗 → 断言 → 截图 →
  // 取消；第二次点 Check in 会再采集一次，stub 仍发约 3.5 km 的坐标。
  for (const device of DEVICES) {
    await worker.setViewportSize(device.viewport);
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
    await fullShotAtViewport(
      testInfo,
      worker,
      device,
      `worker-2847-distance-dialog-${device.key}.png`,
      [dialog],
    );
    // 取消不提交（见头注释：不进 Dispute），签到按钮回来再进下一视口。
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await expect(dialog).toHaveCount(0);
    await expect(
      worker.getByRole("button", { name: "Check in", exact: true }),
    ).toBeEnabled();
  }
});

test("Operator 下带到期日的 Ban：Worker 打开 Jobs 横幅显示同一天（含当天）无时刻，两视口截图（#2847）", async (_fixtures, testInfo) => {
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

  // 该 Worker 从底部导航进 Jobs：#ban 横幅显示同一天、带 inclusive。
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

  // 两个视口各截一张整页图（验收标准 3）：上一用例结束时是 Pixel 8 宽，
  // 这里逐台显式换视口，不依赖上一用例的收尾状态。
  await fullShotAtViewport(
    testInfo,
    worker,
    DEVICES[1],
    "worker-2847-ban-banner-pixel8.png",
    [banner],
  );
  await fullShotAtViewport(
    testInfo,
    worker,
    DEVICES[0],
    "worker-2847-ban-banner-iphone15.png",
    [banner],
  );
});
