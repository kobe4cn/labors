// 走通票 #3119（Availability 10/10，父议题 #3108）：把前四张子票的能力
// 串成一条用户故事——Worker 从底栏导航（不直接输网址）：
//
// 1. 「Me」→「My availability」设星期 D 08:00–12:00 与一个不可用日期
//    （D 与日期按 Pacific/Auckland 本地日动态算：单发在 D，测试跑在任
//    何时刻都不写死星期几）；
// 2. 底栏「Jobs」打开「Only jobs I'm free for」：时段内的单 A 在、时段
//    外的单 B 与不可用日期上的单 C 不在，切地图 pin 数合计等于列表条数
//    （同一份过滤结果）；
// 3. 「Me」→「Auto-Grab Rule」选「Follow my availability」启用保存，
//    advanceAutoGrab() 后只抢到时段内的单 A；再发与 A 重叠的单 E、第二次
//    推进：E 不被抢（autoGrabRule 对 timeWindowOverlap 换下一位候选），
//    手动打开 E 详情看到写明与 A 重叠的提醒、Grab 按钮禁用（#3118，人
//    2026-12-27 在 #3108 选 A：保留 #479 硬拦）；
// 4. 中文界面下 iPhone 15（393×852，DPR 3）与 Pixel 8（412×915，
//    DPR 2.625）各截可工作时间页、开关打开的抢单列表、Auto-Grab 跟随、
//    重叠提醒四张，断言出图像素 = 视口 × DPR，挂成测试附件（截图文字
//    描述按验收标准评论到父票 #3108，写法照 credential-reject-reason-
//    scenario）。两机型的导航照走通约束走底栏与页面链接。
//
// 开场照 auto-grab-scenario.spec.ts：快照 tier_rules / auto_grab_config /
// open_phase_config 并把 skilled 门槛降到 0 单、不看评分，手动时段与
// favorite / priority 窗口压到 0（新号 newcomer 不能启用规则、priority
// 窗口里 waiting 抢不到），资料常驻 Ōtāhuhu、全 Category / Equipment；
// afterAll 停用规则、取消仍 open 的单、三份快照原样写回（tier_rules、
// open_phase_config 不进 truncateAll，auto_grab_config 本 spec 改过）。
//
// 共享库的其余还原与防串扰：
// - 用新 Requester（requester-1 的 Favorite 会开专属期、发通知打乱
//   main-flow 的通知条数断言）；只按本 spec 发的单断言，不写死列表条数。
// - F（星期 D 08:00–09:00，与 A 首尾相接不算重叠）在第二次推进**之后**
//   才发：它符合规则与时段，早发会被自动抢走；留到中文截图阶段让「只看
//   我有空」的列表非空（此时 A 已被抢、E 与 A 重叠被隐藏，列表里可见的
//   正是 F），也顺带断言中文界面同一份过滤结果。
// - E 在第一次推进之后才发（否则和 A 抢先后）；两次推进之间隔着发单的
//   真实命令层调用，不会撞 advanceAutoGrab 的同毫秒去重。
// - 账号 +64213119001 / +64213119002 本文件专用（发码 60 秒限频，
//   Worker 整场只登录一次，存 storageState 给两条用例与两个机型 context
//   复用）；建号查重再插（重跑撞 users 主键，写法同 worker-jobs-
//   available-filter）。
import {
  expect,
  test,
  type Browser,
  type BrowserContext,
  type Page,
  type Request,
  type TestInfo,
} from "@playwright/test";

import { PRESET_CATEGORIES } from "../app/core/category";
import { EQUIPMENT_IDS } from "../app/core/equipment";
import { t, type Lang } from "../app/i18n";
import { formatTimeWindow, localDayKey } from "../app/i18n/datetime";
import { nzLocalToUtc } from "../app/i18n/nz-time";
import { fillTemplate } from "../app/i18n/template";
import { addDays } from "../app/core/warranty";
import { localWeekday } from "../app/core/worker-availability";
import { advanceAutoGrab, repo } from "./support/db";
import { cancelE2eJob, publishE2eJobInWindow } from "./support/flow";
import { TILE_PATTERN, TILE_PNG, pngSize } from "./support/job-map";
import { gotoOpenJobCard } from "./support/job-toolbar";
import { switchLang } from "./support/lang";
import { loginSoon } from "./support/login";
import { clickNav, forbidDirectNavigation } from "./support/navigation";
import { fullPageScreenshot } from "./support/screenshot";

const WORKER = {
  id: "worker-3119",
  phone: "+64213119001",
  role: "worker" as const,
};
const REQUESTER = {
  id: "requester-3119",
  phone: "+64213119002",
  role: "requester" as const,
};

const JOB_A_TITLE = "E2E 3119 job A inside slot";
const JOB_B_TITLE = "E2E 3119 job B outside slot";
const JOB_C_TITLE = "E2E 3119 job C on unavailable date";
const JOB_E_TITLE = "E2E 3119 job E overlapping A";
const JOB_F_TITLE = "E2E 3119 job F before A";

/** 主流程手机宽视口：底栏导航是入口。 */
const MOBILE = { width: 390, height: 844 };

/** 票面指定的两台手机（带 DPR，截图按「视口 × DPR」物理像素断言）。 */
const DEVICES = [
  { key: "iphone15", viewport: { width: 393, height: 852 }, dpr: 3 },
  { key: "pixel8", viewport: { width: 412, height: 915 }, dpr: 2.625 },
] as const;

const HOUR = 60 * 60 * 1000;

/**
 * 本 spec 的单与 Worker 常驻都放在 Nelson（别的 spec 不用这个城市）：
 * 共用库里前面 spec 留下的 Auckland open 单不进 50 km 半径，不会被这位
 * Worker 自动抢走、也不会混进「只看我有空」的列表与重叠判定。
 */
const JOB_ADDRESS = { suburb: "Annesbrook", city: "Nelson" };

test.describe.configure({ mode: "serial" });

/** 今天的 Pacific/Auckland 本地日（YYYY-MM-DD）。 */
function nzToday(): string {
  return localDayKey(new Date());
}

/**
 * 某本地日的 HH:MM 起的一张单窗口。09:00 / 10:00 / 13:00 都不在夏令时
 * 切换的 02:00–03:00 空档里，nzLocalToUtc 不会返回 null。
 */
function windowAt(dayKey: string, start: string, hours: number): {
  start: Date;
  end: Date;
} {
  const nzStart = nzLocalToUtc(dayKey, start);
  if (nzStart === null) {
    throw new Error(`nzLocalToUtc(${dayKey}, ${start}) 返回 null`);
  }
  return { start: nzStart, end: new Date(nzStart.getTime() + hours * HOUR) };
}

/** 走通约束下回到抢单列表第 1 页：入口只有底栏「Jobs」（不输网址）。 */
async function openJobsList(page: Page): Promise<void> {
  await clickNav(page, /^Worker main navigation$/, /^Jobs$/);
  await expect(page).toHaveURL("/worker/jobs");
}

function freeForToggle(page: Page, name = "Only jobs I'm free for") {
  return page
    .getByTestId("jobs-toolbar")
    .getByRole("link", { name, exact: true });
}

// stubTiles 拦下的瓦片请求；watchRealTileRequests 据此找出漏拦、真发出去的。
const stubbedTileRequests = new WeakSet<Request>();

async function stubTiles(page: Page): Promise<void> {
  await page.context().route(TILE_PATTERN, async (route) => {
    stubbedTileRequests.add(route.request());
    await route.fulfill({
      status: 200,
      contentType: "image/png",
      body: TILE_PNG,
    });
  });
}

// 记下页面发往瓦片服务的全部请求；断言时逐个核对是否被 stubTiles 拦下。
function watchTileRequests(page: Page): Request[] {
  const seen: Request[] = [];
  page.on("request", (request) => {
    if (request.url().startsWith("https://basemaps.linz.govt.nz/")) {
      seen.push(request);
    }
  });
  return seen;
}

/**
 * 视口截图：按机型 / 页面命名存进 test-results 并挂成附件（写法照
 * credential-reject-reason-scenario 的 takeShot）。整页截图，dpr 是所在
 * context 的 deviceScaleFactor，出图像素按「视口 × DPR」比对。
 */
async function takeShot(
  testInfo: TestInfo,
  name: string,
  page: Page,
  viewport: { width: number; height: number },
  dpr: number,
): Promise<void> {
  const file = testInfo.outputPath(name);
  await fullPageScreenshot(page, file);
  const size = await pngSize(file);
  expect(size.width, name).toBe(Math.round(viewport.width * dpr));
  expect(size.height, name).toBeGreaterThanOrEqual(
    Math.round(viewport.height * dpr),
  );
  await testInfo.attach(name.replace(/\.png$/, ""), {
    path: file,
    contentType: "image/png",
  });
}

/** 登录一次存 storageState，给后面的用例与机型 context 复用（发码限频）。 */
async function loginAndSaveState(
  browser: Browser,
  phone: string,
  redirectTo: string,
): Promise<Awaited<ReturnType<BrowserContext["storageState"]>>> {
  const context = await browser.newContext({ viewport: MOBILE });
  try {
    const page = await context.newPage();
    await loginSoon(page, phone, redirectTo);
    return await context.storageState();
  } finally {
    await context.close();
  }
}

// ---- 模块级共享状态（serial 两条用例 + afterAll 用）。----
type StorageState = Awaited<ReturnType<BrowserContext["storageState"]>>;
let workerState: StorageState;
let dayKey = "";
let unavailableDate = "";
let slotDay = -1;
const publishedJobs: string[] = [];
let jobAId = "";
let jobBId = "";
let jobCId = "";
let jobEId = "";
let jobFId = "";
let windowA: { start: Date; end: Date } | undefined;
let tierSnapshot: Awaited<ReturnType<typeof repo.listTierRules>> | undefined;
let autoGrabConfigSnapshot:
  | Awaited<ReturnType<typeof repo.getAutoGrabConfig>>
  | undefined;
let openPhaseConfigSnapshot:
  | Awaited<ReturnType<typeof repo.getOpenPhaseConfig>>
  | undefined;

test.beforeAll(async ({ browser }) => {
  test.setTimeout(120_000);
  // 建号查重再插：超时重跑会对同一个共享库再跑一遍 beforeAll。
  if ((await repo.getUser(WORKER.id)) === undefined) {
    await repo.createUser(WORKER);
  }
  if ((await repo.getUser(REQUESTER.id)) === undefined) {
    await repo.createUser(REQUESTER);
  }
  // 三份开场快照（afterAll 写回；先取快照再动共享配置）。
  tierSnapshot = await repo.listTierRules();
  autoGrabConfigSnapshot = await repo.getAutoGrabConfig();
  openPhaseConfigSnapshot = await repo.getOpenPhaseConfig();

  // skilled 门槛降到 0 / 不看平均分（新号 0 完成单、无评分也达标，能启用
  // Auto-Grab Rule）；手动时段与 favorite / priority 窗口压到 0，推进一次
  // 就能成交。senior 仍要 50 单，不会升到更高档。
  await repo.saveTierRules(
    tierSnapshot.map((rule) =>
      rule.tier === "skilled"
        ? { ...rule, minCompletedJobs: 0, minAverageRating: null }
        : rule,
    ),
  );
  // 平台间隔压 0、上限放宽（新规则表单按平台值回填）：否则成交 A 后
  // 60 分钟间隔会挡住 B、C、E，「只抢时段内」「重叠不抢」就验不出来。
  await repo.saveAutoGrabConfig({
    ...autoGrabConfigSnapshot,
    manualGrabMinutes: 0,
    dailyCap: 10,
    minIntervalMinutes: 0,
  });
  await repo.saveOpenPhaseConfig({
    ...openPhaseConfigSnapshot,
    favoriteMinutes: 0,
    priorityMinutes: 0,
  });
  // 资料：常驻 Nelson 的 Atawhai（到 JOB_ADDRESS 的 Annesbrook 约 8 km，
  // 50 km 半径内）、全 Category / Equipment——本 spec 的单都可见、都够资格。
  await repo.saveWorkerProfile({
    userId: WORKER.id,
    homeSuburb: "Atawhai",
    homeCity: "Nelson",
    radiusKm: 50,
    categoryIds: PRESET_CATEGORIES.map((category) => category.id),
    equipment: [...EQUIPMENT_IDS],
  });
  // 重跑残留的旧规则还原成「跟随 + 停用」：设置页按库里 slotMode 回显，
  // 不清掉的话「Follow my availability 默认选中」的断言会踩到上一次的
  // custom 值。
  const leftoverRule = await repo.getAutoGrabRule(WORKER.id);
  if (leftoverRule !== undefined) {
    await repo.saveAutoGrabRule({
      ...leftoverRule,
      slotMode: "availability",
      enabled: false,
    });
  }

  // 单发在测试当天之后：A 时段内（09:00–11:00）、B 时段外（13:00–15:00）、
  // C 不可用日期当天（09:00–11:00）；星期 D 取 A 所在本地星期。
  dayKey = addDays(nzToday(), 2);
  unavailableDate = addDays(nzToday(), 3);
  expect(unavailableDate).not.toBe(dayKey);
  const windowB = windowAt(dayKey, "13:00", 2);
  const windowC = windowAt(unavailableDate, "09:00", 2);
  windowA = windowAt(dayKey, "09:00", 2);
  expect(localDayKey(windowA.start)).toBe(dayKey);
  const dayOfWeek = localWeekday(windowA.start);
  if (dayOfWeek === undefined) throw new Error("算不出 A 的本地星期");
  slotDay = dayOfWeek;

  const jobA = await publishE2eJobInWindow(
    REQUESTER.id,
    JOB_A_TITLE,
    "general-repair",
    windowA,
    JOB_ADDRESS,
  );
  publishedJobs.push(jobA.id);
  jobAId = jobA.id;
  const jobB = await publishE2eJobInWindow(
    REQUESTER.id,
    JOB_B_TITLE,
    "general-repair",
    windowB,
    JOB_ADDRESS,
  );
  publishedJobs.push(jobB.id);
  jobBId = jobB.id;
  const jobC = await publishE2eJobInWindow(
    REQUESTER.id,
    JOB_C_TITLE,
    "general-repair",
    windowC,
    JOB_ADDRESS,
  );
  publishedJobs.push(jobC.id);
  jobCId = jobC.id;

  workerState = await loginAndSaveState(browser, WORKER.phone, "/worker/me");
});

test.afterAll(async () => {
  // 共享库还原（每步单独兜住，失败只记日志，不顶掉用例原本的失败信息）。
  for (const jobId of publishedJobs) {
    try {
      const job = await repo.getJob(jobId);
      // A 已被自动抢走（不是 open）：留着，不影响后面的 spec。
      if (job?.status === "open") {
        await cancelE2eJob(REQUESTER.id, jobId);
      }
    } catch (error) {
      console.error(`还原 Job 失败：${String(error)}`);
    }
  }
  try {
    const rule = await repo.getAutoGrabRule(WORKER.id);
    if (rule !== undefined && rule.enabled) {
      await repo.saveAutoGrabRule({ ...rule, enabled: false });
    }
  } catch (error) {
    console.error(`停用 Auto-Grab Rule 失败：${String(error)}`);
  }
  // beforeAll 若在取快照前挂掉，对应快照仍是 undefined：跳过写回。
  // 先收进 const 再进闭包（闭包里的 let 收窄会失效）。
  const restores: [string, () => Promise<unknown>][] = [];
  const tierRules = tierSnapshot;
  const autoGrabConfig = autoGrabConfigSnapshot;
  const openPhaseConfig = openPhaseConfigSnapshot;
  if (tierRules !== undefined) {
    restores.push(["tier_rules", () => repo.saveTierRules(tierRules)]);
  }
  if (autoGrabConfig !== undefined) {
    restores.push([
      "auto_grab_config",
      () => repo.saveAutoGrabConfig(autoGrabConfig),
    ]);
  }
  if (openPhaseConfig !== undefined) {
    restores.push([
      "open_phase_config",
      () => repo.saveOpenPhaseConfig(openPhaseConfig),
    ]);
  }
  for (const [name, restore] of restores) {
    try {
      await restore();
    } catch (error) {
      console.error(`还原 ${name} 失败：${String(error)}`);
    }
  }
});

test("走通：设可工作时间 → 只看我有空的列表与地图只剩时段内的单（#3119 验收标准 1）", async ({
  browser,
}) => {
  test.setTimeout(300_000);
  const context = await browser.newContext({
    viewport: MOBILE,
    storageState: workerState,
  });
  try {
    const page = await context.newPage();
    const tileRequests = watchTileRequests(page);
    // 本用例会切到地图视图：瓦片一律拦下，不访问外部服务。
    await stubTiles(page);
    await page.goto("/worker/me");
    forbidDirectNavigation(page);

    // ---- 「Me」→「My availability」：星期 D 08:00–12:00 + 不可用日期。
    await clickNav(page, /^Worker main navigation$/, /^Me$/);
    await expect(page).toHaveURL("/worker/me");
    const link = page.getByRole("link", {
      name: "My availability",
      exact: true,
    });
    await expect(link).toHaveAttribute("href", "/worker/me/availability");
    await link.click();
    await expect(page).toHaveURL(/\/worker\/me\/availability$/);
    await expect(
      page.getByRole("heading", { name: "My availability", exact: true }),
    ).toBeVisible();

    const slotRow = page.locator(`[data-testid="slot-${slotDay}-0"]`);
    await slotRow.getByLabel("Start", { exact: true }).fill("08:00");
    await slotRow.getByLabel("End", { exact: true }).fill("12:00");
    // 加不可用日期：等 POST 返回（action 已写完库）再断言列表出现。
    await page.getByLabel("Date", { exact: true }).fill(unavailableDate);
    const addResponse = page.waitForResponse(
      (resp) =>
        resp.request().method() === "POST" &&
        resp.url().includes("/worker/me/availability"),
    );
    await page.getByRole("button", { name: "Add", exact: true }).click();
    await addResponse;
    await expect(
      page.locator(`li[data-testid="unavailable-${unavailableDate}"]`),
    ).toHaveCount(1);

    // 保存每周时段：Add 已把 URL 变成 ?saved=1，Save 的跳转地址不变
    // （toHaveURL / role=status 会空过）——等 POST 返回后查库断言。
    const saveResponse = page.waitForResponse(
      (resp) =>
        resp.request().method() === "POST" &&
        resp.url().includes("/worker/me/availability"),
    );
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await saveResponse;
    const saved = await repo.getWorkerAvailability(WORKER.id);
    expect(saved?.weekly).toEqual([
      { day: slotDay, start: "08:00", end: "12:00" },
    ]);
    expect(saved?.unavailableDates).toEqual([unavailableDate]);
    // reload 后仍在：时段值与不可用日期行都来自库里。
    await page.reload();
    await expect(
      page.getByRole("heading", { name: "My availability", exact: true }),
    ).toBeVisible();
    await expect(
      slotRow.getByLabel("Start", { exact: true }),
    ).toHaveValue("08:00");
    await expect(slotRow.getByLabel("End", { exact: true })).toHaveValue(
      "12:00",
    );
    await expect(
      page.locator(`li[data-testid="unavailable-${unavailableDate}"]`),
    ).toHaveCount(1);

    // ---- 底栏「Jobs」，开关关闭时 A、B、C 卡片都存在（否定断言的前置）。
    // 每张单都从底栏回第 1 页再翻页找（gotoOpenJobCard 只往前翻）。
    for (const [jobId, title] of [
      [jobAId, JOB_A_TITLE],
      [jobBId, JOB_B_TITLE],
      [jobCId, JOB_C_TITLE],
    ] as const) {
      await openJobsList(page);
      const card = await gotoOpenJobCard(page, jobId, { navigate: false });
      await expect(card, title).toHaveCount(1);
    }

    // ---- 打开「Only jobs I'm free for」：A 恰好 1 张，B、C 不见。
    await openJobsList(page);
    await expect(
      page.getByText("haven't set your availability"),
    ).toHaveCount(0);
    await expect(freeForToggle(page)).toHaveAttribute("aria-pressed", "false");
    await freeForToggle(page).click();
    await expect(page).toHaveURL("/worker/jobs?available=1");
    await expect(freeForToggle(page)).toHaveAttribute("aria-pressed", "true");
    const jobA2 = await repo.getJob(jobAId);
    expect(jobA2?.timeWindow).toEqual(windowA);
    const cardA = page.locator(`a[href="/worker/jobs/${jobAId}"]`);
    await expect(cardA).toHaveCount(1);
    await expect(cardA).toBeVisible();
    await expect(page.locator(`a[href="/worker/jobs/${jobBId}"]`)).toHaveCount(
      0,
    );
    await expect(page.locator(`a[href="/worker/jobs/${jobCId}"]`)).toHaveCount(
      0,
    );
    const listCount = await page.locator('a[href^="/worker/jobs/"]').count();
    expect(listCount).toBeGreaterThan(0);

    // ---- 切地图：URL 仍带 available=1，pin 计数之和 = 列表条数。
    await page
      .getByRole("navigation", { name: "View" })
      .getByRole("link", { name: "Map", exact: true })
      .click();
    await expect(page).toHaveURL("/worker/jobs?view=map&available=1");
    const markerLabels = page.locator(".leaflet-marker-icon [aria-label]");
    await expect(markerLabels.first()).toBeVisible();
    await expect
      .poll(async () => {
        const labels = await markerLabels.evaluateAll((els) =>
          els.map((el) => el.getAttribute("aria-label") ?? ""),
        );
        return labels.reduce((sum, label) => {
          const match = /^(\d+) jobs? in /.exec(label);
          return sum + (match === null ? Number.NaN : Number(match[1]));
        }, 0);
      })
      .toBe(listCount);
    // 地图瓦片全被拦下，没有真请求发往 basemaps.linz.govt.nz。
    await expect.poll(() => tileRequests.length).toBeGreaterThan(0);
    await expect
      .poll(
        () =>
          tileRequests
            .filter((request) => !stubbedTileRequests.has(request))
            .map((request) => request.url()),
        { message: "没被拦下、真发出去的瓦片请求" },
      )
      .toEqual([]);
  } finally {
    await context.close();
  }
});

test("走通：Auto-Grab 跟随只抢时段内的单，重叠单不抢且详情禁用 Grab；中文两机型截图（#3119 验收标准 2、3）", async ({
  browser,
}) => {
  test.setTimeout(480_000);
  const context = await browser.newContext({
    viewport: MOBILE,
    storageState: workerState,
  });
  try {
    const page = await context.newPage();
    await page.goto("/worker/me");
    forbidDirectNavigation(page);

    // ---- 「Me」→「Auto-Grab Rule」：跟随已选中（#3114 新建默认），
    // 勾 Category、启用、保存。
    await clickNav(page, /^Worker main navigation$/, /^Me$/);
    await expect(page).toHaveURL("/worker/me");
    const link = page.getByRole("link", {
      name: "Auto-Grab Rule",
      exact: true,
    });
    await expect(link).toHaveAttribute("href", "/worker/me/auto-grab");
    await link.click();
    await expect(page).toHaveURL(/\/worker\/me\/auto-grab$/);
    const followRadio = page.getByRole("radio", {
      name: "Follow my availability",
      exact: true,
    });
    await expect(followRadio).toBeChecked();
    await page
      .getByRole("checkbox", { name: "General repair", exact: true })
      .check();
    const enableToggle = page.getByRole("checkbox", {
      name: "Enable Auto-Grab Rule",
      exact: true,
    });
    await enableToggle.check();
    await page.getByRole("button", { name: "Save", exact: true }).click();
    // 首次保存 URL 从无参数变成 ?saved=1：toHaveURL 非空过。
    await expect(page).toHaveURL(/\/worker\/me\/auto-grab\?saved=1$/);
    await expect(page.getByRole("status")).toHaveText(
      "Auto-Grab Rule saved.",
    );
    const rule = await repo.getAutoGrabRule(WORKER.id);
    expect(rule?.slotMode).toBe("availability");
    expect(rule?.enabled).toBe(true);

    // ---- 推进自动抢单：只抢到时段内的 A（autoGrabbedAt 非空恰好 1 条）。
    await advanceAutoGrab();
    const grabbed = (await repo.listAssignments()).filter(
      (row) => row.workerId === WORKER.id && row.autoGrabbedAt !== undefined,
    );
    expect(grabbed).toHaveLength(1);
    expect(grabbed[0]!.jobId).toBe(jobAId);
    expect((await repo.getJob(jobAId))?.status).toBe("grabbed");
    // B、C 仍 open：时段外与不可用日期上的单没被抢。
    expect((await repo.getJob(jobBId))?.status).toBe("open");
    expect((await repo.getJob(jobCId))?.status).toBe("open");

    // ---- A 已是进行中单，再发与之重叠的 E（10:00–12:00），第二次推进：
    // Auto-Grab 对 timeWindowOverlap 换下一位候选，E 仍 open、没有
    // Assignment。E 发出后再发 F（08:00–09:00，与 A 首尾相接不算重叠）：
    // F 符合时段、不再有推进，留给中文截图当「开关打开仍可见」的正例。
    const jobE = await publishE2eJobInWindow(
      REQUESTER.id,
      JOB_E_TITLE,
      "general-repair",
      windowAt(dayKey, "10:00", 2),
      JOB_ADDRESS,
    );
    publishedJobs.push(jobE.id);
    jobEId = jobE.id;
    expect((await repo.getJob(jobEId))?.status).toBe("open");
    await advanceAutoGrab();
    expect((await repo.getJob(jobEId))?.status).toBe("open");
    expect(
      (await repo.listAssignments()).some(
        (row) => row.workerId === WORKER.id && row.jobId === jobEId,
      ),
    ).toBe(false);
    const jobF = await publishE2eJobInWindow(
      REQUESTER.id,
      JOB_F_TITLE,
      "general-repair",
      windowAt(dayKey, "08:00", 1),
      JOB_ADDRESS,
    );
    publishedJobs.push(jobF.id);
    jobFId = jobF.id;

    // ---- 手动打开 E 详情（开关关闭的列表翻页找）：重叠提醒写明与 A
    // 重叠，Grab 按钮禁用（#3118；拦下不等于被抢走，页面只有这一条
    // role=alert）。
    await openJobsList(page);
    const cardE = await gotoOpenJobCard(page, jobEId, { navigate: false });
    await expect(cardE).toHaveCount(1);
    await cardE.click();
    await expect(page).toHaveURL(
      new RegExp(`/worker/jobs/${jobEId}$`),
    );
    const expectedWarning = (lang: Lang) =>
      fillTemplate(t(lang, "worker.jobDetail.overlapWarning.one"), {
        title: JOB_A_TITLE,
        time: formatTimeWindow(windowA!, lang),
      });
    const warning = page.getByTestId("overlap-warning");
    await expect(warning).toHaveText(expectedWarning("en"));
    await expect(page.getByRole("alert")).toHaveCount(1);
    const grabButton = page.getByRole("button", { name: "Grab this job" });
    await expect(grabButton).toHaveCount(1);
    await expect(grabButton).toBeDisabled();
    await expect(
      page.getByRole("button", { name: "Already grabbed" }),
    ).toHaveCount(0);

    // ---- 切中文：同一页的提醒与禁用按钮照常（设备截图前先断言文案）。
    await switchLang(page, "zh-CN", `/worker/jobs/${jobEId}`);
    await expect(warning).toHaveText(expectedWarning("zh-CN"));
    await expect(
      page.getByRole("button", { name: "抢单", exact: true }),
    ).toBeDisabled();

    // ---- 两机型中文截图（可工作时间页、开关打开的抢单列表、Auto-Grab
    // 跟随、重叠提醒）。storageState 复用会话；语言在 users.lang，新
    // context 打开就是中文。每张截图前先断言页面内容，截图不空过。
    const state = await context.storageState();
    await context.close();
    for (const device of DEVICES) {
      const deviceContext = await browser.newContext({
        viewport: device.viewport,
        deviceScaleFactor: device.dpr,
        storageState: state,
      });
      try {
        const shot = await deviceContext.newPage();
        const openApp = async (): Promise<void> => {
          // 走通约束：storageState 换视口的 context 先落到「我的」首页
          // （等同登录落点），再只走底栏与页面链接。
          await shot.goto("/worker/me");
          forbidDirectNavigation(shot);
          await expect(shot).toHaveURL("/worker/me");
        };
        const zhNav = (item: RegExp) =>
          clickNav(shot, /^工人主导航$/, item);
        await openApp();

        // 1. 可工作时间页：时段与不可用日期都在。
        await zhNav(/^我的$/);
        await shot
          .getByRole("link", { name: "我的可工作时间", exact: true })
          .click();
        await expect(shot).toHaveURL(/\/worker\/me\/availability$/);
        await expect(
          shot.getByRole("heading", { name: "我的可工作时间", exact: true }),
        ).toBeVisible();
        await expect(
          shot.locator(`li[data-testid="unavailable-${unavailableDate}"]`),
        ).toHaveCount(1);
        await takeShot(
          test.info(),
          `avail-3119-${device.key}-availability.png`,
          shot,
          device.viewport,
          device.dpr,
        );

        // 2. 开关打开的抢单列表：F 在（时段内、不与进行中的 A 重叠）、
        // E 不在（与 A 重叠被隐藏）。
        await zhNav(/^抢单$/);
        await expect(shot).toHaveURL("/worker/jobs");
        await expect(freeForToggle(shot, "只看我有空的")).toHaveAttribute(
          "aria-pressed",
          "false",
        );
        await freeForToggle(shot, "只看我有空的").click();
        await expect(shot).toHaveURL("/worker/jobs?available=1");
        await expect(freeForToggle(shot, "只看我有空的")).toHaveAttribute(
          "aria-pressed",
          "true",
        );
        const cardF = await gotoOpenJobCard(shot, jobFId, {
          navigate: false,
        });
        await expect(cardF, JOB_F_TITLE).toHaveCount(1);
        await expect(
          shot.locator(`a[href="/worker/jobs/${jobEId}"]`),
        ).toHaveCount(0);
        await takeShot(
          test.info(),
          `avail-3119-${device.key}-jobs-available.png`,
          shot,
          device.viewport,
          device.dpr,
        );

        // 3. Auto-Grab 跟随：radio 选中、规则启用、Category 勾着。
        await zhNav(/^我的$/);
        await shot
          .getByRole("link", { name: "Auto-Grab Rule", exact: true })
          .click();
        await expect(shot).toHaveURL(/\/worker\/me\/auto-grab$/);
        await expect(
          shot.getByRole("radio", {
            name: "跟随我的可工作时间",
            exact: true,
          }),
        ).toBeChecked();
        await expect(
          shot.getByRole("checkbox", {
            name: "启用 Auto-Grab Rule",
            exact: true,
          }),
        ).toBeChecked();
        await expect(
          shot.getByRole("checkbox", { name: "一般维修", exact: true }),
        ).toBeChecked();
        await takeShot(
          test.info(),
          `avail-3119-${device.key}-auto-grab.png`,
          shot,
          device.viewport,
          device.dpr,
        );

        // 4. 重叠提醒：从底栏「抢单」回到不带 available 的列表（开关关闭），
        // 翻页进 E 详情，中文提醒写明与 A 重叠、抢单禁用。
        await zhNav(/^抢单$/);
        const cardE = await gotoOpenJobCard(shot, jobEId, {
          navigate: false,
        });
        await expect(cardE, JOB_E_TITLE).toHaveCount(1);
        await cardE.click();
        await expect(shot).toHaveURL(new RegExp(`/worker/jobs/${jobEId}$`));
        await expect(
          shot.getByTestId("overlap-warning"),
        ).toHaveText(expectedWarning("zh-CN"));
        await expect(
          shot.getByRole("button", { name: "抢单", exact: true }),
        ).toBeDisabled();
        await takeShot(
          test.info(),
          `avail-3119-${device.key}-overlap.png`,
          shot,
          device.viewport,
          device.dpr,
        );
      } finally {
        await deviceContext.close();
      }
    }
  } finally {
    await context.close();
  }
});
