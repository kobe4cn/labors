// 表单网络中断（#3133，R6 G3 JOB-039 / JOB-017 / GRAB-028 / CHK-014）：
// 发单页、地址补全、签到页、抢单列表在手机断网或响应丢失时不再被根
// ErrorBoundary 换成「Something went wrong」500 页。做法沿用 #3082（同一
// 根因的工人身份核验页）：
//
// - 发单页：确认步骤点「Post at this price」时只拦 POST、先 route.fetch()
//   让请求到达服务端再 abort（响应丢失——服务端已按 submissionToken 建好
//   一张 pendingPayment 单）：留在确认步骤、提示出现、隐藏令牌不变；恢复
//   后再点同一个按钮沿用同一令牌，服务端按令牌去重（JOB-038）直接回到
//   原单付款页，库里该令牌只有一张单。
// - 地址补全：拦 /requester/address-lookup.data 返回网关 503 与 abort 各
//   一次——clientAction 把两种都降级成 unavailable（无候选、可手填），
//   不跳错误页。这一条同时证明资源路由（无 default export）的
//   clientAction 会被 fetcher 提交执行；若框架不执行，页面会跳 500、
//   用例红。
// - 签到页：setOffline(true) 点签到（照片已选）：留在原页、照片文件还在
//   input 里；恢复后再点一次，Assignment 推进到 checkedIn。
// - 抢单列表：setOffline(true) 期间别的账号抢走列表里的一单：不跳错误页、
//   不整页刷新、该单仍在列表；恢复后 10 秒内（LIVE_TIMEOUT_MS）这一行
//   消失。
//
// 「不刷新」用 window.__marker 断言（写法同 worker-job-list-live.spec.ts）；
// 断网用 context.setOffline（签到 / 列表）与 page.route abort（发单 /
// 地址补全，响应丢失要先 fetch 再 abort 才能验证令牌去重，见用例内注释）。
// 账号：专用号段 +6421000321xx（发码 60 秒限频，每个账号整场只登录一次，
// 流程用例复用 storageState，写法同 worker-form-network-error.spec.ts）。
// 发单全流程打收款实例（E2E_PAYMENT_BASE_URL，写法同
// requester-post-job-fee-rates.spec.ts：e2e 主服务收款开关关着，UI 发布
// intent=publish 会 503），发布出的 pendingPayment 单 afterAll 补到账
// 确认转 open 再取消。
import { expect, test, type BrowserContext, type Page } from "@playwright/test";

import { PRESET_CATEGORIES } from "../app/core/category";
import { EQUIPMENT_IDS } from "../app/core/equipment";
import {
  DEBOUNCE_BASE_MS,
  DEBOUNCE_JITTER_MS,
} from "../app/worker/job-list-live";

import { marketplace, moveJobStartToSoon, pool, repo } from "./support/db";
import { cancelE2eJob, grab, publishE2eJob } from "./support/flow";
import { PLACEHOLDER_JPEG_PHOTO } from "./support/flow";
import { loginSoon } from "./support/login";

/** 流程用例的专用账号（新号段，避开其他文件）。 */
const REQUESTER_ID = "requester-3133";
const REQUESTER_PHONE = "+642100032101";
const WORKER_ID = "worker-3133";
const WORKER_PHONE = "+642100032102";
/** 抢单列表用例里「另一个账号」：服务端抢走 Job，把这一行挤掉。 */
const WORKER2_ID = "worker-3133-b";
const WORKER2_PHONE = "+642100032103";

const NEW_JOB = "/requester/jobs/new";

/** 中断提示（en 账号）与 root ErrorBoundary 的 500 标题（不得出现）。 */
const EN_ALERT = "Network connection lost.";
const ERROR_TITLE = "Something went wrong";

/** 票面指定的两台手机：Requester 用 iPhone 15，Worker 用 Pixel 8。 */
const IPHONE15 = { width: 393, height: 852, dpr: 3 };
const PIXEL8 = { width: 412, height: 915, dpr: 2.625 };

/** 发单页两步用到的表单值（价格 NZ$120 = 12000 分，写法同 fee-rates）。 */
const PRICE_INPUT = "120";
const POST_JOB_TITLE = "E2E G3 network error job";
/** 地址补全用例的标题（与发单用例分开，各自一张 review 不建单）。 */
const ADDRESS_JOB_TITLE = "E2E G3 address lookup degraded job";
/** 抢单列表用例的 Job 标题（按标题定位行，写法同 job-list-live）。 */
const LIST_JOB_TITLE = "E2E G3 live list offline job";
/** 列表自动变化的断言预算（票面口径：10 秒内）。 */
const LIVE_TIMEOUT_MS = 10_000;
type MarkerWindow = { __marker?: number };
/** 抢单列表用例：init script 给 EventSource 的 message 事件计数。 */
type JobListMessageWindow = { __jobListMessages?: number };

/**
 * 发布页填表（Category + 内容 + 地址 + 价格，写法同
 * requester-post-job-fee-rates.spec.ts）。街道一栏的 fill 就是地址补全
 * 用例的触发点（3 字以上、防抖后 POST /requester/address-lookup）。
 */
async function fillPostJobForm(page: Page, title: string): Promise<void> {
  // 调用点都已先等 networkidle（水合结束，#3391）；这里只补选后断言
  // （#3461）：水合若把受控 select 重置成空，当场红。
  const categorySelect = page.locator('select[name="categoryId"]');
  await categorySelect.selectOption("house-cleaning");
  await expect(categorySelect).toHaveValue("house-cleaning");
  await page.locator('input[name="title"]').fill(title);
  await page
    .locator('textarea[name="description"]')
    .fill("Published to check the network-error fallback.");
  await page.locator('input[name="addressStreet"]').fill("1 Main St");
  await page.locator('input[name="addressSuburb"]').fill("Ōtāhuhu");
  await page.locator('input[name="addressCity"]').fill("Auckland");
  await page.locator('input[name="addressPostcode"]').fill("1062");
  await page.locator('input[name="price"]').fill(PRICE_INPUT);
  // 填完价格再断言一次：填表中途完成的水合把值重置的情况也能抓到。
  await expect(categorySelect).toHaveValue("house-cleaning");
}

/** 只拦本路由 .data 的 POST（GET 照常放行），写法同 #3082 的 abortPost。 */
async function abortPost(page: Page, path: string): Promise<void> {
  await page.route(`**${path}.data*`, (route) =>
    route.request().method() === "POST" ? route.abort() : route.continue(),
  );
}

/** 500 错误页不得出现（否定断言都放在有存在性断言的用例里，#1101）。 */
async function expectNoErrorPage(page: Page): Promise<void> {
  await expect(
    page.getByRole("heading", { name: ERROR_TITLE }),
  ).toHaveCount(0);
}

/** 元素顶边不在顶栏（requester 壳的 <header>）底边之上：内容区自己滚动，
    toBeInViewport 只看视口，被顶栏盖住时也算「在视口内」。 */
async function expectNotUnderTopBar(
  page: Page,
  target: ReturnType<Page["locator"]>,
): Promise<void> {
  const header = await page.locator("header").first().boundingBox();
  const box = await target.boundingBox();
  expect(header).not.toBeNull();
  expect(box).not.toBeNull();
  expect(box!.y).toBeGreaterThanOrEqual(header!.y + header!.height);
}

/** Worker 的完整资料：让发布的 Job 出现在这个号的抢单列表里（写法同
    worker-job-list-live.spec.ts）。 */
async function saveCompleteWorkerProfile(userId: string): Promise<void> {
  await repo.saveWorkerProfile({
    userId,
    homeSuburb: "Ōtāhuhu",
    homeCity: "Auckland",
    radiusKm: 50,
    categoryIds: PRESET_CATEGORIES.map((category) => category.id),
    equipment: [...EQUIPMENT_IDS],
  });
}

/** Favorite / Priority Window 压到 0 并返回快照（新号是 newcomer，不压的
    话发布后窗口内抢不了；写法同 worker-job-list-live.spec.ts）。 */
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

/** 按标题定位一张 Job 的整卡链接（写法同 job-list-live 的 jobRow）。 */
function jobRow(page: Page, title: string) {
  return page.locator('a[href^="/worker/jobs/"]').filter({ hasText: title });
}

/** 在页面上设「不刷新」标记；整页刷新会丢、.data 重取不丢。 */
async function setNoReloadMarker(page: Page): Promise<void> {
  await page.evaluate(() => {
    (window as unknown as MarkerWindow).__marker = 1;
  });
}

/** 断言「不刷新」标记还在：丢了就是整页刷新过，AC 不成立。 */
async function expectNoReloadMarker(page: Page): Promise<void> {
  expect(
    await page.evaluate(() => (window as unknown as MarkerWindow).__marker),
  ).toBe(1);
}

test.describe.serial("表单网络中断（G3 #3133）", () => {
  let requesterState: Awaited<ReturnType<BrowserContext["storageState"]>>;
  let workerState: Awaited<ReturnType<BrowserContext["storageState"]>>;
  /** 本场 UI 发布的 pendingPayment 单：afterAll 补到账确认再取消。 */
  let publishedJobId: string | undefined;
  let requesterUserId: string | undefined;

  test.beforeAll(async ({ browser }) => {
    test.setTimeout(180_000);
    // 建号查重再插（写法同 worker-form-network-error.spec.ts）：测试超时
    // 会让 Playwright 重启 worker、beforeAll 对同一个共享库重跑。
    if ((await repo.getUserByPhone(REQUESTER_PHONE)) === undefined) {
      await repo.createUser({
        id: REQUESTER_ID,
        phone: REQUESTER_PHONE,
        role: "requester",
      });
    }
    requesterUserId = (await repo.getUserByPhone(REQUESTER_PHONE))!.id;
    if ((await repo.getUserByPhone(WORKER_PHONE)) === undefined) {
      await repo.createUser({
        id: WORKER_ID,
        phone: WORKER_PHONE,
        role: "worker",
      });
    }
    if ((await repo.getUserByPhone(WORKER2_PHONE)) === undefined) {
      await repo.createUser({
        id: WORKER2_ID,
        phone: WORKER2_PHONE,
        role: "worker",
      });
    }
    await saveCompleteWorkerProfile(WORKER_ID);

    // Requester 登录在收款实例上（发单用例的 baseURL；cookie 按 origin
    // 隔离，storageState 必须来自同一 origin，写法同 fee-rates 的
    // loginSoon(requesterPage)）。Worker 登录在主实例上。
    const paymentBaseUrl = process.env.E2E_PAYMENT_BASE_URL;
    if (paymentBaseUrl === undefined) {
      throw new Error(
        "e2e 缺少 E2E_PAYMENT_BASE_URL：应由 npm run e2e（e2e/run.ts）注入收款实例地址",
      );
    }
    const requesterContext = await browser.newContext({
      baseURL: paymentBaseUrl,
      viewport: IPHONE15,
      deviceScaleFactor: IPHONE15.dpr,
    });
    const requesterPage = await requesterContext.newPage();
    await loginSoon(requesterPage, REQUESTER_PHONE, "/");
    requesterState = await requesterContext.storageState();
    await requesterContext.close();

    const workerContext = await browser.newContext({
      viewport: PIXEL8,
      deviceScaleFactor: PIXEL8.dpr,
    });
    const workerPage = await workerContext.newPage();
    await loginSoon(workerPage, WORKER_PHONE, "/worker/me");
    workerState = await workerContext.storageState();
    await workerContext.close();
  });

  test.afterAll(async () => {
    // UI 发布的单落在收款实例、没有 webhook，停在 pendingPayment：测试
    // 进程直调 confirmJobPayment 转 open 再取消（写法同 fee-rates 的
    // afterAll），不留在所有 Worker 的可抢列表里。
    if (publishedJobId === undefined || requesterUserId === undefined) {
      return;
    }
    try {
      const job = await repo.getJob(publishedJobId);
      if (job?.status === "pendingPayment") {
        const payment = await repo.getJobPayment(publishedJobId);
        await marketplace().confirmJobPayment(
          publishedJobId,
          payment?.paymentIntentId,
        );
      }
      if (
        (await repo.getJob(publishedJobId))?.status === "open" &&
        requesterUserId !== undefined
      ) {
        await cancelE2eJob(requesterUserId, publishedJobId);
      }
    } catch (error) {
      console.error(`清理 Job ${publishedJobId} 失败：${String(error)}`);
    }
  });

  test("发单页：确认步骤发布时响应丢失，留在原步骤可重试，同令牌只建一张单", async ({
    browser,
  }) => {
    const paymentBaseUrl = process.env.E2E_PAYMENT_BASE_URL!;
    const context = await browser.newContext({
      baseURL: paymentBaseUrl,
      storageState: requesterState,
      viewport: IPHONE15,
      deviceScaleFactor: IPHONE15.dpr,
    });
    try {
      const page = await context.newPage();
      await page.goto(NEW_JOB);
      // networkidle 等 JS 加载完、hydration 结束（写法同 #3082）：没水合
      // 就点提交走的是原生提交而不是 clientAction。
      await page.waitForLoadState("networkidle");
      await fillPostJobForm(page, POST_JOB_TITLE);
      await page.getByRole("button", { name: "Confirm and pay" }).click();
      await expect(
        page.getByText("Review your job", { exact: true }),
      ).toHaveCount(1);
      // publish 这次提交带的令牌：确认步骤 hidden 字段里的值（重试必须
      // 沿用它，最后按它查库断言单数）。
      const publishToken = await page
        .locator('input[name="submissionToken"]')
        .inputValue();

      // 响应丢失：拦 .data 的 POST，先 route.fetch() 让请求真正到达服务端
      //（服务端按令牌建单），再 abort 把响应丢掉——浏览器侧 fetch 抛
      // TypeError、clientAction 转成中断结果。
      await page.route(`**${NEW_JOB}.data*`, async (route) => {
        if (route.request().method() !== "POST") {
          return route.continue();
        }
        // 先 fetch 再 abort：纯离线只验证表单保留，这一步才验证令牌去重。
        await route.fetch();
        return route.abort();
      });
      await page.getByRole("button", { name: "Post at this price" }).click();

      // 不跳错误页：确认步骤还在（Review your job）、价格还是原值、
      // 网络提示恰好一条、隐藏令牌沿用中断前那一次 review 的值、URL 不变。
      const alert = page.getByRole("alert").filter({ hasText: EN_ALERT });
      await expect(alert).toHaveCount(1);
      await expect(alert).toBeVisible();
      // 提示紧贴「Post at this price」（页底）之上：点完不用往上滚就能看到，
      // 且没被顶栏盖住（提示放页头下时 iPhone 视口里落在顶栏后面）。
      await expect(alert).toBeInViewport();
      await expectNotUnderTopBar(page, alert);
      await expect(
        page.getByText("Review your job", { exact: true }),
      ).toHaveCount(1);
      await expect(page.getByText("NZ$120.00").first()).toBeVisible();
      await expectNoErrorPage(page);
      await expect(page.locator('input[name="submissionToken"]')).toHaveValue(
        publishToken,
      );
      expect(new URL(page.url()).pathname).toBe(NEW_JOB);

      // 恢复（取消拦截）后直接再点：沿用同一令牌，服务端按令牌去重回到
      // 原单付款页。
      await page.unroute(`**${NEW_JOB}.data*`);
      await Promise.all([
        page.waitForURL(/\/requester\/jobs\/[^/]+\/pay$/),
        page.getByRole("button", { name: "Post at this price" }).click(),
      ]);
      publishedJobId = new URL(page.url()).pathname.split("/")[3];

      // 库里该令牌只有一张单，就是跳过来的这张（AC 的「单数为 1」）。
      const rows = await pool.query(
        "select id, status from jobs where submission_token = $1",
        [publishToken],
      );
      expect(rows.rowCount).toBe(1);
      expect(rows.rows[0]).toMatchObject({
        id: publishedJobId,
        status: "pendingPayment",
      });
    } finally {
      await context.close();
    }
  });

  test("发单页地址补全：503 与断网都按 unavailable 降级，可手填不跳错误页", async ({
    browser,
  }) => {
    const paymentBaseUrl = process.env.E2E_PAYMENT_BASE_URL!;
    const context = await browser.newContext({
      baseURL: paymentBaseUrl,
      storageState: requesterState,
      viewport: IPHONE15,
      deviceScaleFactor: IPHONE15.dpr,
    });
    const lookupRoute = "**/requester/address-lookup.data*";
    try {
      const page = await context.newPage();

      // 第一次：网关回 503（HTML 页，解码失败抛普通 Error）。街道填 3 字
      // 以上触发 suggest（防抖 300ms 后 POST）。
      await page.route(lookupRoute, (route) =>
        route.fulfill({
          status: 503,
          contentType: "text/html",
          body: "<html>gateway error</html>",
        }),
      );
      await page.goto(NEW_JOB);
      await page.waitForLoadState("networkidle");
      const suggest503 = page.waitForResponse(
        (response) =>
          response.request().method() === "POST" &&
          new URL(response.url()).pathname === "/requester/address-lookup.data",
      );
      await fillPostJobForm(page, ADDRESS_JOB_TITLE);
      expect((await suggest503).status()).toBe(503);

      // 降级：没有错误页、街道值还在、候选下拉收起（不弹候选）；继续
      // 手填其余地址栏后能正常进确认步骤。（错误页与字段值断言放在
      // listbox 之前：整页被 ErrorBoundary 换掉时 toBeHidden 会空过，
      // 失败要落在准确定位回归的那条断言上。不能按 getByRole("option")
      // 数元素：Category 下拉里的 <option> 也是 option 角色，恒非 0。）
      await expectNoErrorPage(page);
      await expect(page.locator('input[name="addressStreet"]')).toHaveValue(
        "1 Main St",
      );
      await expect(page.locator('ul[role="listbox"]')).toBeHidden();
      await page.getByRole("button", { name: "Confirm and pay" }).click();
      await expect(
        page.getByText("Review your job", { exact: true }),
      ).toHaveCount(1);

      // 第二次：请求发不出去（route.abort → TypeError）。回到发布页重来
      // 一遍，同样降级、能进确认步骤。
      await page.unroute(lookupRoute);
      await page.goto(NEW_JOB);
      await page.waitForLoadState("networkidle");
      await abortPost(page, "/requester/address-lookup");
      const suggestAborted = page.waitForRequest(
        (request) =>
          request.method() === "POST" &&
          new URL(request.url()).pathname === "/requester/address-lookup.data",
      );
      await fillPostJobForm(page, `${ADDRESS_JOB_TITLE} abort`);
      await suggestAborted;
      await expectNoErrorPage(page);
      await expect(page.locator('input[name="addressStreet"]')).toHaveValue(
        "1 Main St",
      );
      await expect(page.locator('ul[role="listbox"]')).toBeHidden();
      await page.getByRole("button", { name: "Confirm and pay" }).click();
      await expect(
        page.getByText("Review your job", { exact: true }),
      ).toHaveCount(1);
    } finally {
      await context.close();
    }
  });

  test("签到页：断网点签到留原页照片还在，恢复后再点签到成功", async ({
    browser,
  }) => {
    const snapshot = await compressOpenPhase();
    try {
      const job = await publishE2eJob(requesterUserId!, POST_JOB_TITLE);
      const assignment = await grab(WORKER_ID, job.id);
      // 页面点击签到不经 flow.checkIn（#1616）：先把 Time Window 挪近，
      // 「最早开始前 1 小时签到」才不会拒（写法同 main-flow 的 UI 签到）。
      await moveJobStartToSoon(job.id);

      const context = await browser.newContext({
        storageState: workerState,
        viewport: PIXEL8,
        deviceScaleFactor: PIXEL8.dpr,
      });
      try {
        const page = await context.newPage();
        await page.goto(`/worker/assignments/${assignment.id}`);
        await page.waitForLoadState("networkidle");
        // 动文件控件前等 hydrate 翻面（#2642）：翻面前设的文件会在重建后
        // 整个丢掉（写法同 main-flow）。
        await expect(
          page.getByText("Take photo", { exact: true }),
        ).toBeVisible();
        await page
          .locator('input[name="photo"]')
          .setInputFiles(PLACEHOLDER_JPEG_PHOTO);

        // 断网点签到：请求发不出去 → 留在原页、提示出现、照片文件还在
        // input 里（不重挂载才保得住）、URL 不变。
        await context.setOffline(true);
        await page
          .getByRole("button", { name: "Check in", exact: true })
          .click();
        const alert = page.getByRole("alert").filter({ hasText: EN_ALERT });
        await expect(alert).toHaveCount(1);
        await expect(alert).toBeVisible();
        await expectNoErrorPage(page);
        expect(
          await page
            .locator('input[name="photo"]')
            .evaluate((el) => (el as HTMLInputElement).files?.length ?? 0),
        ).toBe(1);
        expect(new URL(page.url()).pathname).toBe(
          `/worker/assignments/${assignment.id}`,
        );

        // 恢复后直接再点：签到成功，Timeline 前进（签到卡消失，开工前
        // 照片显示出来）。
        await context.setOffline(false);
        await page
          .getByRole("button", { name: "Check in", exact: true })
          .click();
        await expect(
          page.getByAltText("Photo before starting"),
        ).toHaveCount(1);
        await expectNoErrorPage(page);
        expect((await repo.getAssignment(assignment.id))?.status).toBe(
          "checkedIn",
        );
      } finally {
        await context.close();
      }
    } finally {
      await restoreOpenPhase(snapshot);
    }
  });

  test("抢单列表：离线不刷新不跳错误页，恢复后 10 秒内补刷出最新列表", async ({
    browser,
  }) => {
    const snapshot = await compressOpenPhase();
    let jobId: string | undefined;
    try {
      const job = await publishE2eJob(requesterUserId!, LIST_JOB_TITLE);
      jobId = job.id;

      const context = await browser.newContext({
        storageState: workerState,
        viewport: PIXEL8,
        deviceScaleFactor: PIXEL8.dpr,
      });
      try {
        const page = await context.newPage();
        // 包一层 EventSource：每收到一条 message（SSE 变化信号）给
        // window.__jobListMessages 加一。离线期间的否定断言要先等到信号
        // 真的到了页面再做，不用固定延时。
        await page.addInitScript(() => {
          const Native = window.EventSource;
          const counter = window as unknown as JobListMessageWindow;
          counter.__jobListMessages = 0;
          class CountingEventSource extends Native {
            constructor(url: string | URL, init?: EventSourceInit) {
              super(url, init);
              this.addEventListener("message", () => {
                counter.__jobListMessages =
                  (counter.__jobListMessages ?? 0) + 1;
              });
            }
          }
          window.EventSource = CountingEventSource;
        });
        const readMessageCount = () =>
          page.evaluate(
            () =>
              (window as unknown as JobListMessageWindow).__jobListMessages ??
              0,
          );
        // 装假时钟（时间照常走）：信号到达后用 runFor 把防抖一次拨完，
        // 不用固定延时等防抖。
        await page.clock.install();
        // 打开列表并等 SSE 连上（200），之后的抢单信号才对得上（写法同
        // worker-job-list-live.spec.ts 的 openJobsPageWithLive）。
        const [events] = await Promise.all([
          page.waitForResponse(
            (response) =>
              new URL(response.url()).pathname === "/worker/job-list-events",
          ),
          page.goto("/worker/jobs"),
        ]);
        expect(events.status()).toBe(200);
        await setNoReloadMarker(page);
        const row = jobRow(page, LIST_JOB_TITLE);
        await expect(row).toHaveCount(1);

        // 离线期间另一个账号抢走这一单：先等 SSE 变化信号到达页面（计数
        // 增加），再把假时钟拨过防抖上限（1 秒 + 1 秒抖动），坏实现（离线
        // 也刷新 → loader .data 失败 → 500 页）此时一定已经发起刷新；然后
        // 断言页面不刷新（标记还在）、不跳错误页、这一行还在（离线跳过
        // 刷新）。只等信号不拨时钟时，否定断言赶在防抖前做完，坏实现也绿。
        const messagesBefore = await readMessageCount();
        await context.setOffline(true);
        await grab(WORKER2_ID, job.id);
        await expect
          .poll(readMessageCount, { timeout: LIVE_TIMEOUT_MS })
          .toBeGreaterThan(messagesBefore);
        await page.clock.runFor(DEBOUNCE_BASE_MS + DEBOUNCE_JITTER_MS);
        await expect(row).toHaveCount(1);
        await expectNoReloadMarker(page);
        await expectNoErrorPage(page);

        // 恢复：online 事件后补一次刷新，10 秒内这一行消失；仍是 .data
        // 重取，没有整页刷新。
        await context.setOffline(false);
        await expect(row).toHaveCount(0, { timeout: LIVE_TIMEOUT_MS });
        await expectNoReloadMarker(page);
        await expectNoErrorPage(page);
      } finally {
        await context.close();
      }
    } finally {
      await restoreOpenPhase(snapshot);
      // 已被别人抢走的那张 Job 不取消（已不是 open，不在可抢列表里，
      // 口径同 job-list-live）。
    }
  });
});
