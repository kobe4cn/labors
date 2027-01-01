// 工人直链打开「与自己无关、已不能抢」的工单的 closed 视图 e2e（#3424，
// 票面 Browser check；PERM-029 精简分支的 cancelled / expired 两个 kind，
// taken 由 main-flow 与 lang-topbar 覆盖）：
// - en：已取消、已过期各直链一次——标题、「已取消 / 已过期」状态签、
//   一句说明与「Back to jobs」入口；没有描述、价格、地址，也没有任何
//   按钮；.data 只下发 kind / lang / title / status（验收标准 1）。
// - zh-CN：直链打开已过期的单，说明与状态签都是中文（验收标准 2）。
// 截图（验收标准 2）：iPhone 15（393×852@3）已取消 en / zh-CN 各一张、
// 已过期 zh-CN 一张，断言出图尺寸 = 视口 × DPR，写进 test-results 供 PR 的 Browser check 引用。
//
// 没有 cancelled / expired 种子单：已取消的走真实 cancelJob（open →
// cancelled，写法同 cancelE2eJob 注释）；已过期的把 Time Window 改库挪到
// 过去、测试进程 advanceRefunds() 推进（写法同 refund-flow 的过期用例）。
// 账号（号段 +64210099005x，避开 lang-topbar 的 99004x）与 Job 都归本
// 文件专用；发码 60 秒限频，en / zh 两个 Worker 各只登录一次，两个场景
// 在同一次登录里先后走。
import { expect, test, type Page } from "@playwright/test";

import { PRESET_CATEGORIES } from "../app/core/category";
import { EQUIPMENT_IDS } from "../app/core/equipment";

import { advanceRefunds, moveJobStartToPast, pool, repo } from "./support/db";
import { cancelE2eJob, publishE2eJob } from "./support/flow";
import { switchLang } from "./support/lang";
import { login } from "./support/login";
import { pngSize } from "./support/job-map";

const REQUESTER = { id: "requester-3424", phone: "+642100990051", role: "requester" } as const;
const WORKER_EN = { id: "worker-3424a", phone: "+642100990052", role: "worker" } as const;
const WORKER_ZH = { id: "worker-3424b", phone: "+642100990053", role: "worker" } as const;

const CANCELLED_TITLE = "E2E closed view cancelled job";
const EXPIRED_TITLE = "E2E closed view expired job";

/** publishE2eJob 夹具的个人数据（closed 视图里一律不下发）。 */
const FIXTURE_DESCRIPTION = "Job published by the e2e main-flow fixture.";
const FIXTURE_SUBURB = "Mount Wellington";

/** 验收截图的机型（票面 Browser check：iPhone 15）。 */
const IPHONE15 = { width: 393, height: 852, dpr: 3 };

/** 视口截图并断言出图尺寸 = 视口 × DPR（closed 视图一屏放得下）。 */
async function shot(page: Page, path: string) {
  await page.screenshot({ path });
  expect(await pngSize(path), path).toEqual({
    width: Math.round(IPHONE15.width * IPHONE15.dpr),
    height: Math.round(IPHONE15.height * IPHONE15.dpr),
  });
}

let cancelledJobId = "";
let expiredJobId = "";

/** 幂等夹具（写法同 lang-topbar）：worker 进程重启重跑 beforeAll 时按
 *  「标题 + 期望状态」找回上一轮的单，没有（首轮）才发布、才取消。 */
async function ensureCancelledJob(): Promise<string> {
  const existing = await pool.query<{ id: string }>(
    "select id from jobs where title = $1 and status = 'cancelled' limit 1",
    [CANCELLED_TITLE],
  );
  if (existing.rows.length > 0) {
    return existing.rows[0].id;
  }
  const id = (await publishE2eJob(REQUESTER.id, CANCELLED_TITLE)).id;
  await cancelE2eJob(REQUESTER.id, id);
  return id;
}

async function ensureExpiredJob(): Promise<string> {
  const existing = await pool.query<{ id: string }>(
    "select id from jobs where title = $1 and status = 'expired' limit 1",
    [EXPIRED_TITLE],
  );
  if (existing.rows.length > 0) {
    return existing.rows[0].id;
  }
  const id = (await publishE2eJob(REQUESTER.id, EXPIRED_TITLE)).id;
  // 开工时间挪到过去后推进一次：过期规则把 open 转 expired（写法同
  // refund-flow）。推进没把它转过去就抛错，别让用例断言一个假前提。
  await moveJobStartToPast(id);
  await advanceRefunds();
  const status = (await repo.getJob(id))?.status;
  if (status !== "expired") {
    throw new Error(
      `ensureExpiredJob: advanceRefunds 后 Job ${id} 是 ${status}，不是 expired`,
    );
  }
  return id;
}

test.beforeAll(async () => {
  for (const account of [REQUESTER, WORKER_EN, WORKER_ZH]) {
    if ((await repo.getUser(account.id)) === undefined) {
      await repo.createUser(account);
    }
  }
  // Worker 资料照 lang-topbar 给一份：登录落在抢单列表，没资料时列表
  // 口径不明，别赌（详情直链本身不需要资料）。
  for (const worker of [WORKER_EN, WORKER_ZH]) {
    await repo.saveWorkerProfile({
      userId: worker.id,
      homeSuburb: "Ōtāhuhu",
      homeCity: "Auckland",
      radiusKm: 50,
      categoryIds: PRESET_CATEGORIES.map((category) => category.id),
      equipment: [...EQUIPMENT_IDS],
    });
  }
  cancelledJobId = await ensureCancelledJob();
  expiredJobId = await ensureExpiredJob();
});

test.afterAll(async () => {
  // users.lang 是所有 spec 共用的字段：中途失败也不把 zh-CN 留给后面的
  // spec（写法同 lang-topbar）。
  await repo.updateUserLang(WORKER_ZH.id, "en");
});

test.use({ viewport: IPHONE15, deviceScaleFactor: IPHONE15.dpr });

test("en：直链打开已取消 / 已过期、与本人无关的工单，closed 视图只有标题、状态、说明与返回入口（#3424 验收标准 1、2）", async ({
  page,
}) => {
  await login(page, WORKER_EN.phone, "/worker/jobs");

  // ── 已取消 ──
  const response = await page.goto(`/worker/jobs/${cancelledJobId}`);
  expect(response?.status()).toBe(200);
  await expect(
    page.getByRole("heading", { level: 2, name: CANCELLED_TITLE }),
  ).toBeVisible();
  await expect(page.getByText("Cancelled", { exact: true })).toBeVisible();
  await expect(
    page.getByText("This job was cancelled and can no longer be grabbed"),
  ).toBeVisible();
  const back = page.getByRole("link", { name: "Back to jobs" });
  await expect(back).toBeVisible();
  await expect(back).toHaveAttribute("href", "/worker/jobs");
  await expect(page.getByRole("button")).toHaveCount(0);
  // 个人数据一律不下发：否定断言前先立住 closed 视图（上面已断言标题
  // 等），再断夹具的描述、价格、地址都不在页面上。
  await expect(page.getByText(FIXTURE_DESCRIPTION)).toHaveCount(0);
  await expect(page.getByText("NZ$", { exact: false })).toHaveCount(0);
  await expect(page.getByText(FIXTURE_SUBURB)).toHaveCount(0);
  // .data 同口径：只下发 kind / lang / title / status。
  const cancelledData = await page.evaluate(async (path) => {
    const res = await fetch(`${path}.data`);
    return { status: res.status, body: await res.text() };
  }, `/worker/jobs/${cancelledJobId}`);
  expect(cancelledData.status).toBe(200);
  expect(cancelledData.body).toContain('"cancelled"');
  expect(cancelledData.body).toContain(CANCELLED_TITLE);
  expect(cancelledData.body).not.toContain("description");
  expect(cancelledData.body).not.toContain("priceCents");
  expect(cancelledData.body).not.toContain(FIXTURE_DESCRIPTION);
  expect(cancelledData.body).not.toContain(FIXTURE_SUBURB);
  await shot(page, "test-results/worker-3424-closed-cancelled-en.png");

  // ── 已过期（同一次登录再直链一张单）──
  const expiredResponse = await page.goto(`/worker/jobs/${expiredJobId}`);
  expect(expiredResponse?.status()).toBe(200);
  await expect(
    page.getByRole("heading", { level: 2, name: EXPIRED_TITLE }),
  ).toBeVisible();
  await expect(page.getByText("Expired", { exact: true })).toBeVisible();
  await expect(
    page.getByText("This job has expired and can no longer be grabbed"),
  ).toBeVisible();
  await expect(
    page.getByRole("link", { name: "Back to jobs" }),
  ).toBeVisible();
  await expect(page.getByRole("button")).toHaveCount(0);
  await expect(page.getByText(FIXTURE_DESCRIPTION)).toHaveCount(0);
  await expect(page.getByText("NZ$", { exact: false })).toHaveCount(0);
  await expect(page.getByText(FIXTURE_SUBURB)).toHaveCount(0);
  const expiredData = await page.evaluate(async (path) => {
    const res = await fetch(`${path}.data`);
    return { status: res.status, body: await res.text() };
  }, `/worker/jobs/${expiredJobId}`);
  expect(expiredData.status).toBe(200);
  expect(expiredData.body).toContain('"expired"');
  expect(expiredData.body).toContain(EXPIRED_TITLE);
  expect(expiredData.body).not.toContain("description");
  expect(expiredData.body).not.toContain("priceCents");
  expect(expiredData.body).not.toContain(FIXTURE_DESCRIPTION);
  expect(expiredData.body).not.toContain(FIXTURE_SUBURB);
});

test("zh-CN：直链打开已过期、与本人无关的工单，closed 视图是中文（#3424 验收标准 2）", async ({
  page,
}) => {
  await login(page, WORKER_ZH.phone, "/worker/jobs");
  // login 已等落点水合；确认当前是 en 再切。switchLang 自己会等当前文档
  // 水合、POST /lang 的 302 与重定向后的新文档落地——旧实现等主框架下一
  // 次 framenavigated，会被水合时的 history.replaceState 提前满足，切完
  // 立刻 page.goto 被 /lang 的重定向打断（ERR_ABORTED，#3818 那次）。
  await expect(page.locator("#lang")).toHaveValue("en");
  // 真实 /lang action 切成中文（写 users.lang），再直链进详情（写法同
  // lang-topbar 场景 1）。
  await switchLang(page, "zh-CN", "/worker/jobs");
  await page.goto(`/worker/jobs/${expiredJobId}`);

  await expect(
    page.getByRole("heading", { level: 2, name: EXPIRED_TITLE }),
  ).toBeVisible();
  await expect(page.getByText("已过期", { exact: true })).toBeVisible();
  await expect(page.getByText("这个工单已过期，不能再抢")).toBeVisible();
  await expect(page.getByRole("link", { name: "返回抢单" })).toBeVisible();
  await expect(page.getByRole("button")).toHaveCount(0);
  await expect(page.getByText(FIXTURE_DESCRIPTION)).toHaveCount(0);
  await expect(page.getByText("NZ$", { exact: false })).toHaveCount(0);
  await expect(page.getByText(FIXTURE_SUBURB)).toHaveCount(0);
  await shot(page, "test-results/worker-3424-closed-expired-zh.png");

  // 已取消（zh-CN）：同一次登录再直链一张，中文徽标与说明，另截一张。
  await page.goto(`/worker/jobs/${cancelledJobId}`);
  await expect(
    page.getByRole("heading", { level: 2, name: CANCELLED_TITLE }),
  ).toBeVisible();
  await expect(page.getByText("已取消", { exact: true })).toBeVisible();
  await expect(page.getByText("这个工单已取消，不能再抢")).toBeVisible();
  await expect(page.getByRole("link", { name: "返回抢单" })).toBeVisible();
  await expect(page.getByRole("button")).toHaveCount(0);
  await expect(page.getByText(FIXTURE_DESCRIPTION)).toHaveCount(0);
  await expect(page.getByText("NZ$", { exact: false })).toHaveCount(0);
  await shot(page, "test-results/worker-3424-closed-cancelled-zh.png");
});
