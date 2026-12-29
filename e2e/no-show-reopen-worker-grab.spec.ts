// No-show 重新放出单的工人侧整场 e2e（#3064，#3031 部分 2 / 部分 3 的
// 场景串联）：单判 No-show 又被 Requester 重新放出后——
// - 原 No-show 工人 A 打开 Job 详情：Grab 按钮直接禁用，原因提示恰好
//   一条（loader 事先评估，#3062），页面没有可提交的 Grab 表单；
// - 工人 B 先开着这张重新放出的单的详情页，工人 C 把单抢走后，B 不点
//   按钮、重新获得焦点（visibilitychange + focus）时页面自己重读
//   loader，页面变成已被抢走的 closed 视图（#3061；#3424 前是原位
//   禁用的 Already grabbed 按钮）；
// - 抢到的新工人 C 打开 Assignment 详情：签到提示是
//   「Check in before HH:MM」，不含 late（#3063）。
// 三段各在 iPhone 15（393×852@DPR3）与 Pixel 8（412×915@DPR2.625）截图，
// 文件名带机型，挂成测试附件供 PR 的 Browser check 引用。全英文断言：
// 中英文文案已由 #3061 / #3062 / #3063 的用例覆盖，本票只串场景与截图。
//
// 没有 No-show 种子数据；账号现建（判 No-show 扣 Reliability，不弄脏
// 共享的 worker-1）。原 No-show 工人 A 只给第一张单当种子：No-show 每次
// 扣 40 分、grab 下限 60，同一名 Worker 第二次当种子就被 reliabilityLow
// 拦下，后面两张单各用一个新种子工人（D、E，不进 UI、不需要资料）。
// 抢走单的工人也每机型一个：两张重新放出单的 Time Window 都被挪到过去
// 且互相重叠，同一名 Worker 抢第二张会被 timeWindowOverlap 拦下——第一
// 台机型 C 抢、第二台 F 抢（签到文案段打开最后抢到的那张 Assignment，
// 所以只有 F 走 UI）。A、B、F 三个工人各走一次 UI 登录（发码 60 秒限频，
// 每个账号整场只登录一次，换机型用 storageState 新建 context）；
// Requester 不进 UI——重新放出走 Requester 页面同一条 Core 命令
// reopenAfterNoShow（按钮本身是 #2660 已验的入口）。B 聚焦刷新的每个机型
// 各造一张新的重新放出单：单被抢走后状态就定了，同一张单没法对第二台
// 机型重演「页面开着时被抢」。账号（号段 +6421000307xx）与 Job 都归本
// 文件专用。
import {
  expect,
  test,
  type Browser,
  type BrowserContext,
  type Locator,
  type Page,
  type TestInfo,
} from "@playwright/test";

import { PRESET_CATEGORIES } from "../app/core/category";
import { EQUIPMENT_IDS } from "../app/core/equipment";
import { FakeNotifier } from "../app/core/fakes";
import { noShowRule } from "../app/core/no-show-rule";
import type { Assignment, Job } from "../app/core/ports";
import { formatCheckInOpensAt } from "../app/i18n/datetime";

import { marketplace, pool, rawRepo, repo } from "./support/db";
import { grab, publishE2eJob } from "./support/flow";
import { pngSize } from "./support/job-map";
import { loginSoon } from "./support/login";

/** 本文件专用账号（新号段，避开既有场景的号段）。 */
const REQUESTER_ID = "requester-3064";
const REQUESTER_PHONE = "+642100030701";
const NO_SHOW_WORKER_ID = "worker-3064a";
const NO_SHOW_WORKER_PHONE = "+642100030702";
/** 后两张单的 No-show 种子工人（每个 No-show 周期一个，见文件头注释）。 */
const SEED_WORKER_D_ID = "worker-3064d";
const SEED_WORKER_D_PHONE = "+642100030705";
const SEED_WORKER_E_ID = "worker-3064e";
const SEED_WORKER_E_PHONE = "+642100030706";
const STALE_WORKER_ID = "worker-3064b";
const STALE_WORKER_PHONE = "+642100030703";
const NEXT_WORKER_ID = "worker-3064c";
const NEXT_WORKER_PHONE = "+642100030704";
/** 第二台机型抢走单的工人（窗口重叠，每机型一个，见文件头注释）。 */
const NEXT_WORKER_F_ID = "worker-3064f";
const NEXT_WORKER_F_PHONE = "+642100030707";

/** 工人侧详情页按钮与原因提示的双语文案（本文件只断言英文）。 */
const GRAB_BUTTON = "Grab this job";
// closed 视图（#3424）的 taken 说明文案。
const TAKEN_NOTICE = "This job has been grabbed by someone else";
const NO_SHOW_ALERT =
  "You were marked a No-show on this job and can't grab it again.";

type Viewport = { width: number; height: number };

/** 票面指定的两台手机。 */
const IPHONE_15: Viewport = { width: 393, height: 852 };
const PIXEL_8: Viewport = { width: 412, height: 915 };
const DEVICES = [
  {
    key: "iphone15",
    viewport: IPHONE_15,
    dpr: 3,
    seedWorkerId: SEED_WORKER_D_ID,
    nextWorkerId: NEXT_WORKER_ID,
  },
  {
    key: "pixel8",
    viewport: PIXEL_8,
    dpr: 2.625,
    seedWorkerId: SEED_WORKER_E_ID,
    nextWorkerId: NEXT_WORKER_F_ID,
  },
] as const;

type StorageState = Awaited<ReturnType<BrowserContext["storageState"]>>;

/**
 * 手机视口截图：按机型命名存进 test-results 并挂成附件（写法同
 * no-show-reopen-detail 的 takeShot）。先滚动 focus、断言 focus 与
 * alsoVisible 都在视口里再截，断言尺寸是机型视口 × DPR（四舍五入）。
 */
async function takeShot(
  testInfo: TestInfo,
  name: string,
  page: Page,
  viewport: Viewport,
  dpr: number,
  options: { focus?: Locator; alsoVisible?: Locator[] } = {},
): Promise<void> {
  const file = testInfo.outputPath(name);
  if (options.focus !== undefined) {
    await options.focus.scrollIntoViewIfNeeded();
  }
  for (const locator of [options.focus, ...(options.alsoVisible ?? [])]) {
    if (locator !== undefined) {
      await expect(locator).toBeInViewport();
    }
  }
  await page.screenshot({ path: file });
  const size = await pngSize(file);
  expect(size.width, name).toBe(Math.round(viewport.width * dpr));
  expect(size.height, name).toBe(Math.round(viewport.height * dpr));
  await testInfo.attach(name.replace(/\.png$/, ""), {
    path: file,
    contentType: "image/png",
  });
}

/** 每个账号整场只登录一次：登录后存 storageState 给换机型的 context 用。 */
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

/**
 * 造一张判了 No-show 又被重新放出的单：publish → noShowWorkerId Grab →
 * 把 Time Window 挪到开始 2 小时前、结束 3 小时后（剩余 ≥ 宽限 30 + 路程
 * 60，重新放出的门槛满足）→ 跑一轮规则判定（生产里在调度进程的
 * advanceToNow 里跑）→ Requester 走 Requester 页面同一条 Core 命令重新
 * 放出。每个 No-show 周期传不同的工人（文件头注释：扣 40 分，下限 60）。
 */
async function createReopenedJob(
  title: string,
  noShowWorkerId: string,
): Promise<Job> {
  const job = await publishE2eJob(REQUESTER_ID, title);
  const judgedAssignment = await grab(noShowWorkerId, job.id);
  const moved = await pool.query(
    "update jobs set time_window_start = now() - interval '2 hours', time_window_end = now() + interval '3 hours' where id = $1",
    [job.id],
  );
  expect(moved.rowCount).toBe(1);
  await noShowRule({ repo, notifier: new FakeNotifier() })(new Date());
  expect(
    (await repo.getAssignment(judgedAssignment.id))?.noShowAt,
  ).toBeInstanceOf(Date);
  const reopened = await marketplace().reopenAfterNoShow(REQUESTER_ID, job.id);
  expect(reopened.status).toBe("open");
  return job;
}

let reopenedJob: Job | undefined;
let noShowWorkerState: StorageState;
let staleWorkerState: StorageState;
/** 最后抢到那张重新放出单的工人与其 storageState（签到文案段用）。 */
let grabbedAssignment: Assignment | undefined;
let grabbedByWorkerId = "";
let grabbedByWorkerState: StorageState;

test.describe.serial("No-show 重新放出单的工人抢单与签到提示", () => {
  test.beforeAll(async ({ browser }) => {
    test.setTimeout(180_000);
    // 建号查重再插（写法同 no-show-reopen-detail）：测试超时会让
    // Playwright 重启 worker、beforeAll 对同一个共享库重跑，直接插会撞
    // users 主键。B、C 要真能抢单（至少 B 的按钮要可点），用 repo 建
    //（自动写已核验记录）；A 不用核验——noShowOnThisJob 在 grab-eligibility
    // 里排在 identityUnverified 前，未核验也能看到 No-show 原因。
    if ((await rawRepo.getUser(REQUESTER_ID)) === undefined) {
      await rawRepo.createUser({
        id: REQUESTER_ID,
        phone: REQUESTER_PHONE,
        role: "requester",
      });
    }
    if ((await rawRepo.getUser(NO_SHOW_WORKER_ID)) === undefined) {
      await rawRepo.createUser({
        id: NO_SHOW_WORKER_ID,
        phone: NO_SHOW_WORKER_PHONE,
        role: "worker",
      });
    }
    for (const [seedId, seedPhone] of [
      [SEED_WORKER_D_ID, SEED_WORKER_D_PHONE],
      [SEED_WORKER_E_ID, SEED_WORKER_E_PHONE],
    ] as const) {
      if ((await rawRepo.getUser(seedId)) === undefined) {
        await rawRepo.createUser({
          id: seedId,
          phone: seedPhone,
          role: "worker",
        });
      }
    }
    if ((await repo.getUser(STALE_WORKER_ID)) === undefined) {
      await repo.createUser({
        id: STALE_WORKER_ID,
        phone: STALE_WORKER_PHONE,
        role: "worker",
      });
    }
    // 抢走单的工人（C、F）要真能抢单，用 repo 建（自动写已核验记录）。
    for (const [nextId, nextPhone] of [
      [NEXT_WORKER_ID, NEXT_WORKER_PHONE],
      [NEXT_WORKER_F_ID, NEXT_WORKER_F_PHONE],
    ] as const) {
      if ((await repo.getUser(nextId)) === undefined) {
        await repo.createUser({
          id: nextId,
          phone: nextPhone,
          role: "worker",
        });
      }
    }
    // 要打开 Job 详情的工人（A、B）先存资料：常驻 Ōtāhuhu、Category /
    // Equipment 全选，详情页才看得到这张单（没资料时对开放单 404）；单的
    // 默认地址在 Mount Wellington，约 3.5 km。
    for (const workerId of [NO_SHOW_WORKER_ID, STALE_WORKER_ID]) {
      await repo.saveWorkerProfile({
        userId: workerId,
        homeSuburb: "Ōtāhuhu",
        homeCity: "Auckland",
        radiusKm: 50,
        categoryIds: PRESET_CATEGORIES.map((category) => category.id),
        equipment: [...EQUIPMENT_IDS],
      });
    }

    reopenedJob = await createReopenedJob(
      "E2E no-show reopen worker grab job",
      NO_SHOW_WORKER_ID,
    );

    noShowWorkerState = await loginAndSaveState(
      browser,
      NO_SHOW_WORKER_PHONE,
      "/worker/jobs",
    );
    staleWorkerState = await loginAndSaveState(
      browser,
      STALE_WORKER_PHONE,
      "/worker/jobs",
    );
    // 只有最后抢到单的工人（DEVICES 最后一项的 F）走 UI：签到文案段打开
    // 的是 stage 2 按机型顺序跑完后留下的最后一张 Assignment。
    grabbedByWorkerState = await loginAndSaveState(
      browser,
      NEXT_WORKER_F_PHONE,
      "/worker/assignments",
    );
  });

  // 部分 2a（#3062）：原 No-show 工人打开重新放出的单，loader 事先评估出
  // noShowOnThisJob，Grab 按钮直接禁用、原因提示恰好一条，页面没有可提交
  // 的 Grab 表单（form input[name="expectedPrice"]）。两机型各截一张。
  test("原 No-show 工人打开重新放出的单：Grab 禁用并显示原因，两机型截图（#3031 部分 2）", async ({
    browser,
  }, testInfo) => {
    test.setTimeout(180_000);
    const detailPath = `/worker/jobs/${reopenedJob!.id}`;
    for (const device of DEVICES) {
      const context = await browser.newContext({
        viewport: device.viewport,
        deviceScaleFactor: device.dpr,
        storageState: noShowWorkerState,
      });
      try {
        const page = await context.newPage();
        await page.goto(detailPath);
        const grabButton = page.getByRole("button", { name: GRAB_BUTTON });
        await expect(grabButton).toHaveCount(1);
        await expect(grabButton).toBeDisabled();
        const alert = page
          .getByRole("alert")
          .filter({ hasText: NO_SHOW_ALERT });
        await expect(alert).toHaveCount(1);
        await expect(
          page.locator('form input[name="expectedPrice"]'),
        ).toHaveCount(0);

        await takeShot(
          testInfo,
          `no-show-grab-disabled-${device.key}.png`,
          page,
          device.viewport,
          device.dpr,
          // 底部固定操作栏的禁用按钮与原因提示都要入镜。
          { focus: alert, alsoVisible: [grabButton] },
        );
      } finally {
        await context.close();
      }
    }
  });

  // 部分 2b（#3061）：工人 B 先开着重新放出的单的详情页，工人 C 抢走后，
  // B 不点按钮、重新获得焦点（visibilitychange 变 visible 与 window focus
  // 先后到达）时页面自己重读 loader，页面变成已被抢走的 closed 视图
  //（#3424：标题、Grabbed 徽标、一句说明与返回入口，没有按钮）。
  // 标签页切换在无头浏览器里由页面内派发事件模拟：两个事件用 setTimeout
  // 隔开，和真实浏览器一样是两个独立的任务。每个机型造一张新的重新放出
  // 单，保证每次都真的经过「页面开着时被抢 → 聚焦刷新」。
  test("旧详情页切回时显示已被抢的 closed 视图：不点按钮、聚焦刷新，两机型截图（#3031 部分 2）", async ({
    browser,
  }, testInfo) => {
    test.setTimeout(300_000);
    for (const device of DEVICES) {
      const job = await createReopenedJob(
        `E2E no-show reopen stale page job (${device.key})`,
        device.seedWorkerId,
      );
      const detailPath = `/worker/jobs/${job.id}`;
      const context = await browser.newContext({
        viewport: device.viewport,
        deviceScaleFactor: device.dpr,
        storageState: staleWorkerState,
      });
      try {
        const page = await context.newPage();
        await page.goto(detailPath);
        const grabButton = page.getByRole("button", { name: GRAB_BUTTON });
        await expect(grabButton).toBeEnabled();

        // 本机型的工人抢走这张单（走 repo 层，同 beforeAll 的造数）。
        grabbedAssignment = await grab(device.nextWorkerId, job.id);
        grabbedByWorkerId = device.nextWorkerId;
        // 没有焦点事件时页面不自己重读：仍是可点的 Grab this job。
        await expect(grabButton).toBeEnabled();

        const loaderRequests: string[] = [];
        const onRequest = (request: { url(): string }) => {
          if (new URL(request.url()).pathname === `${detailPath}.data`) {
            loaderRequests.push(request.url());
          }
        };
        page.on("request", onRequest);
        try {
          const reloaded = page.waitForResponse(
            (response) =>
              new URL(response.url()).pathname === `${detailPath}.data`,
          );
          await page.evaluate(async () => {
            document.dispatchEvent(new Event("visibilitychange"));
            await new Promise((resolve) => setTimeout(resolve, 0));
            window.dispatchEvent(new Event("focus"));
          });
          expect((await reloaded).status()).toBe(200);

          // 重读后 loader 返回 closed kind（#3424）：closed 视图——标题、
          // 「Grabbed」徽标、一句说明与「Back to jobs」入口，页面上没有
          // 任何按钮。
          await expect(
            page.getByRole("heading", { level: 2, name: job.title }),
          ).toBeVisible();
          await expect(
            page.getByText("Grabbed", { exact: true }),
          ).toBeVisible();
          await expect(page.getByText(TAKEN_NOTICE)).toBeVisible();
          const back = page.getByRole("link", { name: "Back to jobs" });
          await expect(back).toBeVisible();
          await expect(grabButton).toHaveCount(0);
          await expect(page.getByRole("button")).toHaveCount(0);
          // 两个焦点事件只重读一次。
          await expect.poll(() => loaderRequests.length).toBe(1);

          await takeShot(
            testInfo,
            `no-show-already-grabbed-${device.key}.png`,
            page,
            device.viewport,
            device.dpr,
            // closed 视图整页入镜：返回入口与说明都要能看清。
            { focus: back },
          );
        } finally {
          page.off("request", onRequest);
        }
      } finally {
        await context.close();
      }
    }
  });

  // 部分 3（#3063）：新工人 C 打开重新放出单的 Assignment 详情——一抢到
  // 就过了窗口起点（grabbedAt），签到卡片的提示是「Check in before
  // HH:MM」、不含 late。HH:MM 是 noShowDeadline（grabbedAt + 路程 + 宽限），
  // 期望值用 formatCheckInOpensAt 算（en-NZ 12 小时制、Pacific/Auckland，
  // 跨天会带日期），不手写。两机型各截一张。
  test("新工人的签到提示是「Check in before HH:MM」、不含 late，两机型截图（#3031 部分 3）", async ({
    browser,
  }, testInfo) => {
    test.setTimeout(180_000);
    const assignment = grabbedAssignment!;
    const deadline = await marketplace().noShowDeadlineFor(
      grabbedByWorkerId,
      assignment.id,
    );
    expect(deadline).toBeInstanceOf(Date);
    const path = `/worker/assignments/${assignment.id}`;
    for (const device of DEVICES) {
      const context = await browser.newContext({
        viewport: device.viewport,
        deviceScaleFactor: device.dpr,
        storageState: grabbedByWorkerState,
      });
      try {
        const page = await context.newPage();
        await page.goto(path);
        const checkInHeading = page.getByRole("heading", {
          name: "Check in",
          exact: true,
        });
        const checkInCard = page
          .locator("div", { has: checkInHeading })
          .last();
        const hint = checkInCard.getByText(
          `Check in before ${formatCheckInOpensAt(deadline!, new Date(), "en")}`,
          { exact: true },
        );
        await expect(hint).toHaveCount(1);
        await expect(hint).toBeVisible();
        await expect(checkInCard.getByText(/late/i)).toHaveCount(0);

        await takeShot(
          testInfo,
          `no-show-check-in-hint-${device.key}.png`,
          page,
          device.viewport,
          device.dpr,
          { focus: hint },
        );
      } finally {
        await context.close();
      }
    }
  });
});
