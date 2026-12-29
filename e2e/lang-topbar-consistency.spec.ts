// 顶栏语言与正文一致的场景 e2e（#3410）：工人在「我的」之外的真实流程里
// 被另一标签页（或另一台设备）切成中文后，本标签页的顶栏语言下拉与账号
// 入口仍要跟正文语言一致（PR #3401 审核截图的现象，运营后台同样，见议题
// 评论）。修复后顶栏语言取最深一个带 lang 的路由数据，与正文同源。
//
// 三个场景（议题 Implementation guide 的 E2E 一节）：
// 1. worker 切成中文后直链打开工单详情（用已被抢走的单，即截图场景）：
//    整页加载所有 loader 重跑，修复前后都应一致（回归守卫，验收标准 2）。
// 2. worker 多标签页：第二个标签页切成中文，第一个标签页停在抢单列表，
//    随后点列表里的工单卡（内容里的 RR Link）客户端导航进开放工单详情，
//    断言顶栏与正文一致。议题预期这条修复前变红，复现阶段实测变不了：
//    RR8 的 single fetch 在普通 GET 导航会连同 root 的数据一起重取（探针
//    e2e 两次实测：.data 响应带新 lang、请求无 _routes 跳过参数），root
//    的 loaderData 在客户端导航后并不停在旧值。这条保留，守的是议题规定
//    的真实用户流程与「顶栏=正文」的不变式；修复前后的真实差异由单测
//    app/root.render.test.tsx 的「顶栏语言与正文同源」组守住（回退
//    Layout 改动即红）。已被抢走的单没有客户端导航入口（列表只列开放单，
//    外壳导航按设计就是原生 <a> 整页加载，见 app/ui/nav.tsx），以直链
//    （场景 1）覆盖。
// 3. operator general 多标签页（1440×900）：同样流程从 /operator/jobs 列表
//    点工单标题进详情，侧栏「工单」与顶栏一致（议题补充评论：运营后台
//    同现象）。
//
// 用真实 /lang action 切换（support/lang，写 users.lang），不直接改库；
// 点链接前等水合真正接管（waitForHydration），并在文档上打标记证明导航
// 是客户端接管（写法同 main-flow #1208）。
import { expect, test, type BrowserContext, type Page } from "@playwright/test";

import { PRESET_CATEGORIES } from "../app/core/category";
import { EQUIPMENT_IDS } from "../app/core/equipment";

import { pool, repo } from "./support/db";
import { grab, publishE2eJob } from "./support/flow";
import { switchLang } from "./support/lang";
import { login } from "./support/login";

// 发码有 60 秒限频、users.lang 全场共用：每个要登录的角色一张专用号
//（避开 +642100000xx 种子段与既有 spec 的号段），整场只登录一次。
const REQUESTER = {
  id: "requester-3410",
  phone: "+642100990040",
  role: "requester",
} as const;
const WORKER_A = { id: "worker-3410a", phone: "+642100990041", role: "worker" } as const;
const GRABBER = { id: "worker-3410b", phone: "+642100990042", role: "worker" } as const;
const WORKER_B = { id: "worker-3410c", phone: "+642100990043", role: "worker" } as const;
const OPERATOR = {
  id: "operator-3410",
  phone: "+642100990044",
  role: "operator",
  operatorPermission: "general",
} as const;

const TAKEN_TITLE = "Lang topbar taken job";
const OPEN_TITLE = "Lang topbar open job";

let takenJobId = "";
let openJobId = "";

// 幂等夹具：worker 进程重启后 beforeAll 会整段重跑（green run 实测），同库
// 再发布会留下重名单，再抢会撞时间窗重叠（GrabRejectedError:
// timeWindowOverlap）。按「标题 + 期望状态」找回上一轮的单：已被抢走的找
// 已有 assignment 的，开放的找 status=open 的；没有（首轮）才发布、才抢。
async function ensureTakenJob(): Promise<string> {
  const existing = await pool.query<{ id: string }>(
    `select j.id from jobs j
     where j.title = $1
       and exists (select 1 from assignments a where a.job_id = j.id)
     limit 1`,
    [TAKEN_TITLE],
  );
  if (existing.rows.length > 0) {
    return existing.rows[0].id;
  }
  const id = (await publishE2eJob(REQUESTER.id, TAKEN_TITLE)).id;
  await grab(GRABBER.id, id);
  return id;
}

async function ensureOpenJob(): Promise<string> {
  const existing = await pool.query<{ id: string }>(
    "select id from jobs where title = $1 and status = 'open' limit 1",
    [OPEN_TITLE],
  );
  if (existing.rows.length > 0) {
    return existing.rows[0].id;
  }
  return (await publishE2eJob(REQUESTER.id, OPEN_TITLE)).id;
}

test.beforeAll(async () => {
  for (const account of [REQUESTER, WORKER_A, GRABBER, WORKER_B]) {
    if ((await repo.getUser(account.id)) === undefined) {
      await repo.createUser(account);
    }
  }
  if ((await repo.getUser(OPERATOR.id)) === undefined) {
    await repo.createUser(OPERATOR);
  }
  // Worker 资料照 location-mismatch-scenario 给一份：列表按 Service Area
  //（常驻 suburb + Category / Equipment，#1535）过滤，没资料时列表口径
  // 不明，别赌；Grab 资格同样按这套判断。
  for (const worker of [WORKER_A, GRABBER, WORKER_B]) {
    await repo.saveWorkerProfile({
      userId: worker.id,
      homeSuburb: "Ōtāhuhu",
      homeCity: "Auckland",
      radiusKm: 50,
      categoryIds: PRESET_CATEGORIES.map((category) => category.id),
      equipment: [...EQUIPMENT_IDS],
    });
  }
  // 一张已被抢走的单（GRABBER 抢走，非本单 Worker 直链看到精简分支，
  // PERM-029 #3330）和一张保持开放的单（多标签页场景点进去的详情）。
  takenJobId = await ensureTakenJob();
  openJobId = await ensureOpenJob();
});

test.afterAll(async () => {
  // users.lang 是所有 spec 共用的字段：中途失败也不把 zh-CN 留给后面的 spec。
  for (const user of [WORKER_A, WORKER_B, OPERATOR]) {
    await repo.updateUserLang(user.id, "en");
  }
  // 不在这里 pool.end()：共享连接池由 e2e/run.ts 收尾统一关闭；同一
  // worker 进程里后跑的 spec 还要用它（CI 分片 1 的 legal-entry 曾因此挂）。
});

/** 在文档上打标记 / 读标记：标记还在 = 还是同一个文档（客户端接管）。 */
function spaMarker(page: Page): Promise<boolean> {
  return page.evaluate(() => (window as { __spa3410?: number }).__spa3410 === 1);
}

async function markDocument(page: Page): Promise<void> {
  await page.evaluate(() => {
    (window as { __spa3410?: number }).__spa3410 = 1;
  });
}

/**
 * 等水合真正接管再点链接：react-router 的 hydrated-router 在水合渲染里把
 * 路由器挂到 window.__reactRouterDataRouter 并 initialize 完才写这个值，
 * 在这之前点链接是原生整页导航，同文档（SPA）断言必挂——green run 实测
 * 踩过：networkidle 只等网络安静 500ms，慢机上水合渲染完成得更晚（#3391
 * 同类问题，那票的教训是 load 事件也不够）。
 */
async function waitForHydration(page: Page): Promise<void> {
  await page.waitForFunction(
    () =>
      (
        window as {
          __reactRouterDataRouter?: { state?: { initialized?: boolean } };
        }
      ).__reactRouterDataRouter?.state?.initialized === true,
  );
}

/** 顶栏与正文一致断言（中文界面）：html lang、下拉选中项、账号入口。 */
async function assertTopbarZh(page: Page): Promise<void> {
  await expect(page.locator("html")).toHaveAttribute("lang", "zh-CN");
  // 切成中文后下拉的 aria-label 变「语言」，定位用 id（Implementation guide）。
  await expect(page.locator("#lang")).toHaveValue("zh-CN");
  await expect(page.getByRole("link", { name: "账号", exact: true })).toHaveCount(1);
}

test("worker 切成中文后直链打开已被抢走的工单：顶栏与正文都是中文（#3410 验收标准 2）", async ({
  page,
}) => {
  await login(page, WORKER_A.phone, "/worker/jobs");
  // 起点是英文（种子之外的新账号 users.lang 为 NULL，回落 en）。
  await expect(page.locator("html")).toHaveAttribute("lang", "en");
  await expect(page.locator("#lang")).toHaveValue("en");

  // 真实 /lang action 切成中文（写 users.lang），再直链进工单详情。
  await switchLang(page, "zh-CN", "/worker/jobs");
  await page.goto(`/worker/jobs/${takenJobId}`);
  await waitForHydration(page);

  await assertTopbarZh(page);
  // 已被抢走的单走精简分支（PERM-029）：标题 + 禁用的「已被抢走」。
  const heading = page.getByRole("heading", { name: TAKEN_TITLE });
  await expect(heading).toHaveCount(1);
  const taken = page.getByRole("button", { name: "已被抢走" });
  await expect(taken).toHaveCount(1);
  await expect(taken).toBeDisabled();
});

test("worker 多标签页：另一标签页切成中文后点工单卡进详情，顶栏跟随正文（#3410）", async ({
  browser,
}) => {
  const context: BrowserContext = await browser.newContext();
  const pageA = await context.newPage();
  // 第一个标签页登录后停在抢单列表（英文起点）。列表页有 SSE（#1108），
  // 测试期间没有新的抢单事件，不会触发推送重验证。
  await login(pageA, WORKER_B.phone, "/worker/jobs");
  await waitForHydration(pageA);
  await markDocument(pageA);

  // 第二个标签页（同一登录态）走真实 /lang action 切成中文。
  const pageB = await context.newPage();
  await pageB.goto("/account");
  await switchLang(pageB, "zh-CN", "/account");

  // 回第一个标签页点列表里的工单卡（内容里的 RR Link；外壳导航是原生
  // <a>，点了是整页加载，见 app/ui/nav.tsx）：客户端导航进一张开放工单
  // 的详情，断言顶栏（html lang、下拉、账号入口）与正文（标题、底栏）
  // 都是中文。
  const card = pageA.locator(`a[href="/worker/jobs/${openJobId}"]`);
  await expect(card).toHaveCount(1);
  await card.click();
  await expect(pageA).toHaveURL(new RegExp(`/worker/jobs/${openJobId}$`));
  // 标记还在 = 还是同一个文档 = 客户端导航，断言的是议题里的那条路径。
  expect(await spaMarker(pageA)).toBe(true);
  await assertTopbarZh(pageA);
  // 正文与底栏（外壳 / 叶子 loader 每次导航都重跑）都是中文。
  const heading = pageA.getByRole("heading", { name: OPEN_TITLE });
  await expect(heading).toHaveCount(1);
  await expect(
    pageA.getByRole("link", { name: "抢单", exact: true }),
  ).toHaveCount(1);

  await context.close();
});

test("operator 多标签页：另一标签页切成中文后点列表进工单详情，侧栏与顶栏都是中文（#3410）", async ({
  browser,
}) => {
  const context: BrowserContext = await browser.newContext();
  const pageA = await context.newPage();
  // 1440×900（Implementation guide 的 E2E 一节）。
  await pageA.setViewportSize({ width: 1440, height: 900 });
  await login(pageA, OPERATOR.phone, "/operator/jobs");
  await waitForHydration(pageA);
  await markDocument(pageA);

  const pageB = await context.newPage();
  await pageB.setViewportSize({ width: 1440, height: 900 });
  await pageB.goto("/account");
  await switchLang(pageB, "zh-CN", "/account");

  // 点列表里的工单标题（内容里的 RR Link，operator.jobs.tsx：标题链到
  // 详情页 #706）客户端导航进详情。
  const rowLink = pageA.getByRole("link", { name: OPEN_TITLE });
  await expect(rowLink).toHaveCount(1);
  await rowLink.click();
  await expect(pageA).toHaveURL(new RegExp(`/operator/jobs/${openJobId}$`));
  expect(await spaMarker(pageA)).toBe(true);
  await assertTopbarZh(pageA);
  // 正文标题是这张单（详情 loader 重跑、中文）。
  const heading = pageA.getByRole("heading", { name: OPEN_TITLE });
  await expect(heading).toHaveCount(1);
  // 侧栏当前项「工单」是中文（议题补充评论的验收点；layout loader 重跑）。
  const sidebarJobs = pageA.locator("nav").getByRole("link", {
    name: "工单",
    exact: true,
  });
  await expect(sidebarJobs).toHaveCount(1);
  await expect(sidebarJobs).toBeVisible();

  await context.close();
});
