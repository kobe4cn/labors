// 抢单列表「只看我有空的」开关（#3116，Availability 7/10）的场景 e2e，
// 照票面 Browser check：
//
// 1. 设了可工作时间的 Worker（worker-3116a）从底栏「Jobs」进
//    /worker/jobs，工具条有「Only jobs I'm free for」开关；点开关 →
//    URL 带 available=1、开关 aria-pressed=true，时段内的单在列表里、
//    时段外的单不在；切到地图 → URL 仍带 available=1，地图标注的单数
//    合计等于列表条数（同一份过滤结果）；切排序为距离 → URL 仍带
//    available=1、开关仍是打开状态。
// 2. 没设置可工作时间的 Worker（worker-3116b）打开开关 → 出现
//    「haven't set your availability」提示、提示里的链接指向
//    /worker/me/availability；切中文后开关文案是「只看我有空的」。
//
// 造数：时段内的单 A 1 小时，可工作时间取 A 所在本地星期、从 A 开始的
// 整点到结束后的下一个整点；时段外的单 B 比 A 晚 3 小时开始（一定落在
// 时段外，跨过本地午夜也是别的星期）。共用库里别的 spec 留下的开放单
// 可能也落在这个时段里，所以只断言 A 在、B 不在，不写死条数；地图与
// 列表比的是「同一页里的条数」。过滤后的单很少，停在第 1 页。
// 地图分支由 run.ts 的假底图 key 打开，瓦片请求拦下回 1×1 PNG（写法同
// worker-jobs-map-merge）。账号与手机号本文件专用（发码 60 秒限频）。
import { expect, test, type Page } from "@playwright/test";

import { PRESET_CATEGORIES } from "../app/core/category";
import { EQUIPMENT_IDS } from "../app/core/equipment";
import { localTimeOfDay } from "../app/core/quiet-hours";
import { localWeekday } from "../app/core/worker-availability";
import { localDayKey } from "../app/i18n/datetime";
import { repo } from "./support/db";
import { cancelE2eJob, publishE2eJobInWindow } from "./support/flow";
import { TILE_PATTERN, TILE_PNG } from "./support/job-map";
import { chooseJobSort } from "./support/job-toolbar";
import { switchLang } from "./support/lang";
import { login } from "./support/login";
import { clickNav } from "./support/navigation";

const WITH_SCHEDULE = {
  id: "worker-3116a",
  phone: "+64213116001",
  role: "worker" as const,
};
const NO_SCHEDULE = {
  id: "worker-3116b",
  phone: "+64213116002",
  role: "worker" as const,
};
const REQUESTER = {
  id: "requester-3116",
  phone: "+64213116003",
  role: "requester" as const,
};

/** iPhone 15 视口（票面 Browser check 的机型）。 */
const IPHONE_15 = { width: 393, height: 852 };

const HOUR = 60 * 60 * 1000;
const TOGGLE_EN = "Only jobs I'm free for";

test.describe.configure({ mode: "serial" });

const publishedJobs: string[] = [];
let inSlotJobId = "";
let outOfSlotJobId = "";

/**
 * 时段内单 A 的开始时间：约 26 小时后的整点，挪到本地 01:00–20:59 之间
 * 开始（A 与时段都不跨本地午夜，时段结束的整点不超过 22:00）。
 */
function inSlotStart(): Date {
  let start = new Date(Math.ceil((Date.now() + 26 * HOUR) / HOUR) * HOUR);
  for (let i = 0; i < 24; i += 1) {
    const hour = Number(localTimeOfDay(start).slice(0, 2));
    if (hour >= 1 && hour <= 20) return start;
    start = new Date(start.getTime() + HOUR);
  }
  throw new Error("找不到本地 01:00–20:59 的开始时间");
}

const pad = (n: number): string => String(n).padStart(2, "0");

async function ensureWorker(user: typeof WITH_SCHEDULE): Promise<void> {
  // 查重再插：超时重跑会撞 users 主键（写法同 worker-jobs-map-merge）。
  if ((await repo.getUser(user.id)) === undefined) {
    await repo.createUser(user);
  }
  // 常驻 Ōtāhuhu、全 Category / Equipment：发出去的单都可见。
  await repo.saveWorkerProfile({
    userId: user.id,
    homeSuburb: "Ōtāhuhu",
    homeCity: "Auckland",
    radiusKm: 50,
    categoryIds: PRESET_CATEGORIES.map((category) => category.id),
    equipment: [...EQUIPMENT_IDS],
  });
}

test.beforeAll(async () => {
  await ensureWorker(WITH_SCHEDULE);
  await ensureWorker(NO_SCHEDULE);
  if ((await repo.getUser(REQUESTER.id)) === undefined) {
    await repo.createUser(REQUESTER);
  }
  const start = inSlotStart();
  const end = new Date(start.getTime() + HOUR);
  expect(localDayKey(start)).toBe(localDayKey(end));
  const inSlot = await publishE2eJobInWindow(
    REQUESTER.id,
    "E2E 3116 job inside availability",
    "general-repair",
    { start, end },
  );
  publishedJobs.push(inSlot.id);
  inSlotJobId = inSlot.id;
  const outStart = new Date(start.getTime() + 3 * HOUR);
  const outOfSlot = await publishE2eJobInWindow(
    REQUESTER.id,
    "E2E 3116 job outside availability",
    "general-repair",
    { start: outStart, end: new Date(outStart.getTime() + HOUR) },
  );
  publishedJobs.push(outOfSlot.id);
  outOfSlotJobId = outOfSlot.id;

  // 可工作时间：A 所在本地星期，从 A 开始的整点到结束后的整点（A 开始
  // 是整点，结束也是整点，正好卡在两端边界上——两端相等算落在时段内）。
  const day = localWeekday(start);
  if (day === undefined) throw new Error("算不出本地星期");
  const startHour = Number(localTimeOfDay(start).slice(0, 2));
  await repo.saveWorkerAvailability({
    workerId: WITH_SCHEDULE.id,
    weekly: [
      { day, start: `${pad(startHour)}:00`, end: `${pad(startHour + 1)}:00` },
    ],
    unavailableDates: [],
  });
  // 对照组：没设置可工作时间（weekly 空 = 未设置）。
  await repo.saveWorkerAvailability({
    workerId: NO_SCHEDULE.id,
    weekly: [],
    unavailableDates: [],
  });
});

test.afterAll(async () => {
  for (const jobId of publishedJobs) {
    try {
      const job = await repo.getJob(jobId);
      if (job?.status === "open") {
        await cancelE2eJob(REQUESTER.id, jobId);
      }
    } catch (error) {
      console.error(`还原 Job 失败：${String(error)}`);
    }
  }
});

async function stubTiles(page: Page): Promise<void> {
  await page.context().route(TILE_PATTERN, async (route) => {
    await route.fulfill({ status: 200, contentType: "image/png", body: TILE_PNG });
  });
}

function toggle(page: Page, name = TOGGLE_EN) {
  return page
    .getByTestId("jobs-toolbar")
    .getByRole("link", { name, exact: true });
}

test("只看我有空的：列表只剩时段内的单，地图同一份结果，切视图 / 排序保留开关（#3116）", async ({
  page,
}) => {
  await page.setViewportSize(IPHONE_15);
  await stubTiles(page);
  await login(page, WITH_SCHEDULE.phone, "/");
  await switchLang(page, "en");
  await clickNav(page, /^Worker main navigation$/, /^Jobs$/);
  await expect(page).toHaveURL("/worker/jobs");

  // 默认关：开关在工具条里、未按下，点下去带 available=1。
  await expect(toggle(page)).toHaveAttribute("aria-pressed", "false");
  await expect(toggle(page)).toHaveAttribute("href", "/worker/jobs?available=1");
  await toggle(page).click();
  await expect(page).toHaveURL("/worker/jobs?available=1");
  await expect(toggle(page)).toHaveAttribute("aria-pressed", "true");

  const inSlot = page.locator(`a[href="/worker/jobs/${inSlotJobId}"]`);
  const outOfSlot = page.locator(`a[href="/worker/jobs/${outOfSlotJobId}"]`);
  await expect(inSlot).toBeVisible();
  await expect(outOfSlot).toHaveCount(0);
  // 设了可工作时间：不出未设置提示。
  await expect(page.getByText("haven't set your availability")).toHaveCount(0);
  const listCount = await page.locator('a[href^="/worker/jobs/"]').count();
  expect(listCount).toBeGreaterThan(0);

  // 切地图：URL 仍带 available=1，地图标注的单数合计 = 列表条数。
  await page
    .getByRole("navigation", { name: "View" })
    .getByRole("link", { name: "Map", exact: true })
    .click();
  await expect(page).toHaveURL("/worker/jobs?view=map&available=1");
  await expect(toggle(page)).toHaveAttribute("aria-pressed", "true");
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

  // 切回列表、排序选距离：URL 仍带 available=1，开关仍按下。
  await page
    .getByRole("navigation", { name: "View" })
    .getByRole("link", { name: "List", exact: true })
    .click();
  await expect(page).toHaveURL("/worker/jobs?available=1");
  await chooseJobSort(page, "en", "distance");
  await expect(page).toHaveURL("/worker/jobs?sort=distance&available=1");
  await expect(toggle(page)).toHaveAttribute("aria-pressed", "true");
  await expect(inSlot).toBeVisible();
  await expect(outOfSlot).toHaveCount(0);

  // 再点开关关掉：available 去掉、排序保留。
  await expect(toggle(page)).toHaveAttribute("href", "/worker/jobs?sort=distance");
});

test("只看我有空的：未设置可工作时间时提示并链接到设置页，中文文案「只看我有空的」（#3116）", async ({
  page,
}) => {
  await page.setViewportSize(IPHONE_15);
  await login(page, NO_SCHEDULE.phone, "/");
  await switchLang(page, "en");
  await clickNav(page, /^Worker main navigation$/, /^Jobs$/);
  await expect(page).toHaveURL("/worker/jobs");
  await expect(page.getByText("haven't set your availability")).toHaveCount(0);
  await toggle(page).click();
  await expect(page).toHaveURL("/worker/jobs?available=1");

  const hint = page
    .getByRole("alert")
    .or(page.getByRole("status"))
    .filter({ hasText: "haven't set your availability" });
  await expect(hint).toBeVisible();
  await expect(
    hint.getByRole("link", { name: "My availability", exact: true }),
  ).toHaveAttribute("href", "/worker/me/availability");
  // 未设置：只去掉与进行中单冲突的单——这个 Worker 没有进行中的单，两张都在。
  await expect(page.locator(`a[href="/worker/jobs/${inSlotJobId}"]`)).toBeVisible();
  await expect(page.locator(`a[href="/worker/jobs/${outOfSlotJobId}"]`)).toBeVisible();

  await switchLang(page, "zh-CN", "/worker/jobs?available=1");
  await expect(toggle(page, "只看我有空的")).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByText("你还没设置可工作时间")).toBeVisible();
  await switchLang(page, "en");
});
