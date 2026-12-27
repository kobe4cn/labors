// 送货单抢单前送达区域 375px 场景 e2e（#2431，父票 #2427 的 Scenario；
// 前置 #2429 列表卡片、#2430 详情页，ADR 0019 / 0017）：Worker 在 375 宽
// 视口走「列表卡片 → 详情 → Grab → 派单页」：
//
// 1. 抢单列表 `/worker/jobs` 的送货单卡片标明「Pickup: Mount Wellington,
//    Auckland → Drop-off: Ponsonby, Auckland」（ADR 0019 起送达 suburb /
//    city 在抢单前可见），卡片不含送达街道门牌；截卡片 375 宽截图。
// 2. 详情页显示取货、送达区域与「Pickup to drop-off ~11 km」距离，页面
//    不含送达街道门牌；截 375 宽整页截图。
// 3. 回归：界面上 Grab 之后，派单页 `/worker/assignments/:assignmentId`
//    的「Drop-off address」行照旧显示完整送达地址（街道门牌、suburb、
//    city、邮编）——Grab 前 restricted、Grab 后放开的边界（#164）。
//
// 自成一个文件（写法同 location-mismatch-scenario）：账号与 Job 都是本
// 文件专用，不碰 main-flow 那条共用种子账号的链。列表与详情的截图必须
// 在 Grab 之前截——Grab 后这张单离开可抢列表，详情页的区域行也不再
// 下发。桌面视口 main-flow 已断言过中英文文案（#1828、#2429、#2430），
// 本文件的增量是 375 宽截图与 Grab 后的回归，不重复它的断言。
//
// 号码 24310（Requester）、24311（Worker）：发码有 60 秒 / 号码限频，
// Worker 整场只登录一次。Worker 页固定 375 宽（票面验收的视口），导航
// 在 en 下完成。Jobs 列表是所有文件共用的（别的 Worker 的单也会出现在
// worker-2431 的列表里），卡片一律按 href 定位，不断言总数与顺序。
// 不压 open phase（默认 favorite 30 分钟、priority 10 分钟）时新号
// Grab 按钮禁用，开场把窗口压到 0，finally 原样写回并取消仍 open 的单
// （写法同 worker-job-list-live）。
import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";

import {
  expect,
  test,
  type BrowserContext,
  type Locator,
  type Page,
} from "@playwright/test";

import { PRESET_CATEGORIES } from "../app/core/category";
import { EQUIPMENT_IDS } from "../app/core/equipment";
import { repo } from "./support/db";
import { cancelE2eJob, publishE2eJob } from "./support/flow";
import { gotoOpenJobCard } from "./support/job-toolbar";
import { login } from "./support/login";
import { clickNav, forbidDirectNavigation } from "./support/navigation";
import { fullPageScreenshot } from "./support/screenshot";

type Viewport = { width: number; height: number };

const MOBILE: Viewport = { width: 375, height: 812 };

const JOB_TITLE = "E2E dropoff area before grab job";
const CARD_SHOT = "test-results/worker-2431-card-375-en.png";
const DETAIL_SHOT = "test-results/worker-2431-detail-375-en.png";

const ACCOUNTS = {
  requester: { id: "requester-2431", phone: "+642100024310", role: "requester" },
  worker: { id: "worker-2431", phone: "+642100024311", role: "worker" },
} as const;

let worker: Page;
const contexts: BrowserContext[] = [];

test.beforeAll(async ({ browser }) => {
  await repo.createUser(ACCOUNTS.requester);
  await repo.createUser(ACCOUNTS.worker);
  const context = await browser.newContext({ viewport: MOBILE });
  contexts.push(context);
  worker = await context.newPage();
  // 整场只登录一次（发码 60 秒限频），登录后落在角色首页。
  await login(worker, ACCOUNTS.worker.phone, "/");
  forbidDirectNavigation(worker);
});

test.afterAll(async () => {
  for (const context of contexts) {
    await context.close();
  }
});

/** 临时切 375 宽截整页图（视口在 finally 恢复；visible 里的元素要可见
 * 才截，避免截到加载中的页面），并断言页面没有横向滚动（写法同
 * location-mismatch-scenario #1904）。 */
async function screenshotAt375(
  page: Page,
  path: string,
  visible: Locator[],
): Promise<void> {
  const original = page.viewportSize();
  if (!original) {
    throw new Error("screenshotAt375 需要固定视口：viewportSize() 为空");
  }
  await page.setViewportSize(MOBILE);
  try {
    for (const locator of visible) {
      await expect(locator).toBeVisible();
    }
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= window.innerWidth,
      ),
    ).toBe(true);
    await fullPageScreenshot(page, path);
  } finally {
    await page.setViewportSize(original);
  }
}

/**
 * Favorite / Priority Window 压到 0 并返回开场快照：窗口在发布时起算，
 * 不压的话新号在窗口内 waiting、Grab 按钮禁用。快照在 finally 原样写回
 * （worker-job-list-live 同口径）。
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

/** finally 里的还原（含失败时）：仍 open 的 Job 取消，不留进可抢列表。 */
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

/** finally 里的还原（含失败时）：失败只记日志，不顶掉 try 里原本的失败。 */
async function restoreOpenPhase(
  snapshot: Awaited<ReturnType<typeof repo.getOpenPhaseConfig>>,
): Promise<void> {
  try {
    await repo.saveOpenPhaseConfig(snapshot);
  } catch (error) {
    console.error(`还原 open_phase_config 失败：${String(error)}`);
  }
}

test("送货单抢单前送达区域：375 宽卡片与详情标明取货 / 送达区域与取货到送达距离、不含街道门牌，Grab 后派单页照旧显示完整送达地址（#2431）", async () => {
  // Jobs 可见性按 Worker 资料过滤（#1535），没有资料时列表是空的；不压
  // open phase 时新号 Grab 被禁用。快照要先取：publishE2eJob 的窗口从
  // 发布时起算，后压会漏掉已走过的窗口。
  const openPhaseSnapshot = await compressOpenPhase();
  let jobId: string | undefined;
  try {
    await repo.saveWorkerProfile({
      userId: ACCOUNTS.worker.id,
      homeSuburb: "Ōtāhuhu",
      homeCity: "Auckland",
      radiusKm: 50,
      categoryIds: PRESET_CATEGORIES.map((category) => category.id),
      equipment: [...EQUIPMENT_IDS],
    });
    // seed 里没有送货单，本文件自发一张：取货 Mount Wellington、送达
    // Ponsonby（flow.ts 的 delivery 夹具），数值口径以
    // app/core/job-distance.test.ts 为准。
    const job = await publishE2eJob(
      ACCOUNTS.requester.id,
      JOB_TITLE,
      "delivery",
    );
    jobId = job.id;

    // ---- 1. 抢单列表（票面验收 1）：底栏 → Jobs，卡片按 href 定位 ----
    await clickNav(worker, /^Worker main navigation$/, /^Jobs$/);
    await expect(worker).toHaveURL(/\/worker\/jobs$/);
    // 抢单页分页后（#3089）共用库里的单可能超过一页：逐页点下一页找到卡片。
    const card = await gotoOpenJobCard(worker, job.id, { navigate: false });
    await expect(card).toHaveCount(1);
    // 区域行是两个 span（无 testid），按文案定位、断言唯一，否定断言
    // 才不空过（#1101）。
    const pickupArea = card.getByText("Pickup: Mount Wellington, Auckland", {
      exact: true,
    });
    const dropoffArea = card.getByText("Drop-off: Ponsonby, Auckland", {
      exact: true,
    });
    await expect(pickupArea).toHaveCount(1);
    await expect(dropoffArea).toHaveCount(1);
    // 街道门牌仍 restricted（ADR 0019）：送达 suburb 本来就会显示，
    // 只断言不含街道门牌这一串。
    await expect(card).not.toContainText("128 Ponsonby Road");
    // 卡片 375 宽截图（worker 页开场就是 MOBILE 视口）。
    await mkdir(dirname(CARD_SHOT), { recursive: true });
    await card.screenshot({ path: CARD_SHOT });

    // ---- 2. 详情页（票面验收 2）：区域与距离行都有 testid ----
    await card.click();
    await expect(worker).toHaveURL(new RegExp(`/worker/jobs/${job.id}$`));
    const detailPickup = worker.getByTestId("job-pickup-area");
    const detailDropoff = worker.getByTestId("job-dropoff-area");
    const detailDistance = worker.getByTestId("job-pickup-to-dropoff");
    await expect(detailPickup).toHaveCount(1);
    await expect(detailPickup).toHaveText("Pickup: Mount Wellington, Auckland");
    await expect(detailDropoff).toHaveCount(1);
    await expect(detailDropoff).toHaveText("Drop-off: Ponsonby, Auckland");
    await expect(detailDistance).toHaveCount(1);
    await expect(detailDistance).toHaveText("Pickup to drop-off ~11 km");
    // 街道门牌不下发：SSR HTML（含 loader 数据）里没有（写法同 main-flow
    // #2429 用例的整页 content 检查）。
    const content = await worker.content();
    expect(content).not.toContain("128 Ponsonby Road");
    // 375 宽整页截图（断言无横向滚动）。
    await screenshotAt375(worker, DETAIL_SHOT, [
      detailPickup,
      detailDropoff,
      detailDistance,
    ]);

    // ---- 3. 界面上 Grab（票面验收 3）：Grab 后单离开可抢列表，所以
    // 截图都必须已截完。成功后 302 到 Assignment 详情，id 从落地地址取
    // （写法同 location-mismatch-scenario）。----
    await worker
      .getByRole("button", { name: "Grab this job", exact: true })
      .click();
    await expect(worker).toHaveURL(/\/worker\/assignments\/[0-9a-f-]+$/);
    // 完整送达地址照旧（Grab 前 restricted、Grab 后放开，#164）：
    // 「Drop-off address」行恰好一个，含街道门牌、suburb、city、邮编。
    const dropoffRow = worker.locator("p", { hasText: "Drop-off address" });
    await expect(dropoffRow).toHaveCount(1);
    await expect(dropoffRow).toContainText(
      "128 Ponsonby Road, Ponsonby, Auckland, 1011",
    );
  } finally {
    await cancelIfStillOpen(ACCOUNTS.requester.id, jobId);
    await restoreOpenPhase(openPhaseSnapshot);
  }
});
