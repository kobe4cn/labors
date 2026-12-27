// Worker 接单受限场景（#2844，父票 #2815 的 Scenario）：
// 场景一：新 Worker 抢单后连续放弃 3 次（7 天内 ≥3 次触发 Reliability
//   暂停，app/core/reliability.ts）→ Jobs 列表顶部出现受限横幅（原因
//   abandonment + NZ 恢复时刻）→ 从列表点进一张 open 的 Job，详情页是
//   同一原因、同一恢复时刻的拦截文案，Grab 按钮禁用。
// 场景二：签证过期的已核验 Worker 打开 /worker/me，身份核验入口旁显示
//   警示色状态 → 点入口进 /worker/identity：不再出现「You can grab
//   jobs」，出现重新提交提示与链到提交表单的警示卡片。
// 场景三（#3029）：同一个签证过期的 Worker 从抢单列表点进一张 open 的
//   Job：详情页的拦截文案是工作权利过期（不再是「Verify your identity
//   …」）+ 去更新工作权利的链接，Grab 按钮禁用。
// 场景四 / 五（#3030）：签证过期的 Worker 与 Reliability 过低的 Worker
//   各自从底部导航进 /worker/jobs，顶部出现对应的受限横幅（过期横幅带
//   去核验页更新的链接；低分横幅不带分数数字），两种机型各截一张。
// 场景六（#3073）：签证过期但已重新提交、正在等审核的 Worker 进
//   /worker/jobs：顶部横幅改说「审核中」（没有去更新的链接），点进一张
//   open 的 Job，详情页是同一「审核中」文案的拦截提示（也没有链接），
//   Grab 按钮禁用，两种机型各截横幅与详情两张。
//
// 截图：Jobs 横幅、Job 详情拦截、/worker/identity 警示卡、/worker/me
// 身份状态（#2844）、Job 详情工作权利过期拦截（#3029）、两种受限横幅
// （#3030）与「审核中」横幅 / 拦截（#3073），iPhone 15（393×852，DPR
// 3）与 Pixel 8（412×915，DPR 2.625）各一张（共 18 张），断言目标元素
// 完整在视口内、页面无横向溢出；文件存 test-results 并挂成测试附件，
// 供 PR 的 Browser check 引用。
//
// 单点行为（横幅与拦截文案矩阵、恢复时刻的换算、409 拒绝、多原因优先
// 级、zh-CN 文案、工作权利过期 / 缺失的其余组合）由 main-flow 的 #898 /
// #746 / #2841 / #2842 / #2843 用例覆盖，这里只走用户路径与截图，不重
// 复逐字比 zh-CN。账号（号段 +64210002844x）归本文件专用；发码 60 秒
// 限频，每个账号整场只登录一次，换视口用 storageState 新建 context，
// 不重新登录。
import { expect, test, type Browser, type BrowserContext, type Locator, type Page, type TestInfo } from "@playwright/test";

import { formatDateTime, localDayKey } from "../app/i18n/datetime";
import { PRESET_CATEGORIES } from "../app/core/category";
import { EQUIPMENT_IDS } from "../app/core/equipment";
import { PostgresIdentityVerificationStore } from "../app/db/postgres-identity-verification-store";

import { marketplace, pool, rawRepo, repo } from "./support/db";
import { abandon, grab, publishE2eJob, publishE2eJobWithOpenWindow } from "./support/flow";
import { clickNav } from "./support/navigation";
import { pngSize } from "./support/job-map";
import { gotoOpenJobCard } from "./support/job-toolbar";
import { loginSoon } from "./support/login";

/** 本文件专用账号（号段 +64210002844x，避开 main-flow 的 IV_* 号段）。 */
const SUSPENDED_WORKER_ID = "worker-2844-suspended";
const SUSPENDED_PHONE = "+642100028441";
const EXPIRED_WORKER_ID = "worker-2844-expired";
const EXPIRED_PHONE = "+642100028442";
// #3030：Reliability 过低（开工后放弃 2 次，40 分 < 60）的已核验 Worker。
const LOW_WORKER_ID = "worker-2844-low";
const LOW_PHONE = "+642100028443";
// #3073：签证过期但已重新提交、正在等审核的 Worker（账号同号段）。
const PENDING_WORKER_ID = "worker-3073-pending";
const PENDING_PHONE = "+642100028444";

// 用 requester-1 发的单进公共池：标题带本票专用前缀，列表里按标题定位。
const TITLE_PREFIX = "E2E 2844";

type Viewport = { width: number; height: number };

/** 票面指定的两台手机（#2844 验收标准 2）。 */
const IPHONE_15: Viewport = { width: 393, height: 852 };
const PIXEL_8: Viewport = { width: 412, height: 915 };
const DEVICES = [
  { key: "iphone15", viewport: IPHONE_15, dpr: 3 },
  { key: "pixel8", viewport: PIXEL_8, dpr: 2.625 },
] as const;

type StorageState = Awaited<ReturnType<BrowserContext["storageState"]>>;

/**
 * 手机视口截图（写法照 identity-verification-scenario 的 takeShot）：
 * 先把 focus 滚进视口、断言 focus 与 alsoVisible 都完整在视口里（ratio
 * 1：不被折叠、不被遮挡）、页面无横向溢出，再截视口图；断言 PNG 尺寸
 * 等于机型视口 × DPR，存 outputPath 并挂成附件。
 */
async function takeShot(
  testInfo: TestInfo,
  name: string,
  page: Page,
  viewport: Viewport,
  dpr: number,
  options: { focus: Locator; alsoVisible?: Locator[] },
): Promise<void> {
  const file = testInfo.outputPath(name);
  await options.focus.scrollIntoViewIfNeeded();
  for (const locator of [options.focus, ...(options.alsoVisible ?? [])]) {
    await expect(locator).toBeInViewport({ ratio: 1 });
  }
  await expect
    .poll(() =>
      page.evaluate(
        () => document.documentElement.scrollWidth <= window.innerWidth,
      ),
    )
    .toBe(true);
  await page.screenshot({ path: file });
  const size = await pngSize(file);
  // 按机型 DPR 出图：PNG 像素 = 视口 × DPR（Pixel 8 的 2.625 会有半像素取整）。
  expect(Math.abs(size.width - viewport.width * dpr), name).toBeLessThanOrEqual(1);
  expect(Math.abs(size.height - viewport.height * dpr), name).toBeLessThanOrEqual(1);
  await testInfo.attach(name.replace(/\.png$/, ""), {
    path: file,
    contentType: "image/png",
  });
}

/** 每个账号整场只登录一次：登录后存 storageState 给换视口的 context 用。 */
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
 * 造「签证过期的已核验 Worker」（造法照 main-flow 的 #2842 用例）：
 * rawRepo 建号不带核验记录，手工提交并通过一条 open_work_visa 记录（要
 * 带 visaNumberEnc），通过时签证未到期，之后用 SQL 把到期日改成 NZ 当地
 * 的昨天。超时重启 worker 后 beforeAll 会重跑：先删本 Worker 的核验行
 * （专用账号，删的是本文件自己造的数据），否则 submit 撞
 * one_pending_per_worker 约束。
 */
async function seedWorkRightsExpired(
  workerId: string,
  phone: string,
): Promise<void> {
  const store = new PostgresIdentityVerificationStore(pool);
  await pool.query(
    "delete from worker_identity_verifications where worker_id = $1",
    [workerId],
  );
  const yesterday = localDayKey(new Date(Date.now() - 24 * 60 * 60 * 1000));
  const submitted = await store.submit({
    id: crypto.randomUUID(),
    workerId,
    documentType: "passport",
    expiresOn: "2099-12-31",
    idPhotoRef: `e2e-2844-id-${crypto.randomUUID()}`,
    selfieRef: `e2e-2844-selfie-${crypto.randomUUID()}`,
    submittedAt: new Date(),
    workRightsType: "open_work_visa",
  });
  if (!submitted.ok) throw new Error(`submit: ${submitted.error}`);
  const reviewed = await store.review(submitted.record.id, {
    verified: true,
    reviewerId: "operator-1",
    at: new Date(),
    legalNameEnc: "v1:AAAAAAAAAAAAAAAA:BBBBBBBBBBBBBBBBBBBBBB==:RTJlTGVnYWxOYW1l",
    idNumberEnc: "v2:CCCCCCCCCCCCCCCC:DDDDDDDDDDDDDDDDDDDDDD==:RTJlSWROdW1iZXI=",
    visaExpiresOn: "2099-01-01",
    visaNumberEnc:
      "v2:EEEEEEEEEEEEEEEE:FFFFFFFFFFFFFFFFFFFFFF==:RTJlVmlzYU51bQ==",
  });
  if (!reviewed.ok) throw new Error(`review: ${reviewed.error}`);
  await pool.query(
    "update worker_identity_verifications set visa_expires_on = $2 where id = $1",
    [submitted.record.id, yesterday],
  );
}

/**
 * 造「签证过期但已重新提交、正在等审核」的 Worker（#3073）：先造过期
 * 的已通过记录（seedWorkRightsExpired，内部先删行保证可重跑），再提交
 * 一条带工作权利类型的新记录（one_pending_per_worker：此时已无 pending，
 * 提交才成功；签证到期日由审核录入，pending 阶段还没有）。
 */
async function seedWorkRightsPendingReview(workerId: string): Promise<void> {
  await seedWorkRightsExpired(workerId, PENDING_PHONE);
  const store = new PostgresIdentityVerificationStore(pool);
  const submitted = await store.submit({
    id: crypto.randomUUID(),
    workerId,
    documentType: "passport",
    expiresOn: "2099-12-31",
    idPhotoRef: `e2e-3073-id-${crypto.randomUUID()}`,
    selfieRef: `e2e-3073-selfie-${crypto.randomUUID()}`,
    submittedAt: new Date(),
    workRightsType: "open_work_visa",
  });
  if (!submitted.ok) throw new Error(`submit pending: ${submitted.error}`);
}

test.describe.serial("Worker 接单受限场景", () => {
  let suspendedState: StorageState;
  let expiredState: StorageState;
  let lowState: StorageState;
  let pendingState: StorageState;
  let blockedJobId = "";
  let blockedJobTitle = "";
  let expiredDetailJobId = "";
  let expiredDetailJobTitle = "";
  let pendingDetailJobId = "";
  let pendingDetailJobTitle = "";

  test.beforeAll(async ({ browser }) => {
    test.setTimeout(240_000);

    // ---- 场景一：暂停的 Worker（repo 建号自带未过期的 verified 记录，
    // #2518）+ 完整 Worker 资料（缺资料列表会出资料不全提示、单子可能
    // 不显示）。----
    if ((await repo.getUser(SUSPENDED_WORKER_ID)) === undefined) {
      await repo.createUser({
        id: SUSPENDED_WORKER_ID,
        phone: SUSPENDED_PHONE,
        role: "worker",
      });
    }
    await rawRepo.saveWorkerProfile({
      userId: SUSPENDED_WORKER_ID,
      homeSuburb: "Ōtāhuhu",
      homeCity: "Auckland",
      radiusKm: 50,
      categoryIds: PRESET_CATEGORIES.map((category) => category.id),
      equipment: [...EQUIPMENT_IDS],
    });
    // 连造三次「抢了就放弃」（时间窗在明天，light 档）即触发 7 天内 3 次
    // 的暂停（写法同 main-flow 的 #898 用例）。重跑时已暂停就不再连抢连
    // 放（事件翻倍会让恢复时刻后移），只补发第 4 张用来点进详情的单；
    // 上一轮遗留的同名 open 单先撤掉，列表按标题定位才能锚定唯一。
    // 判断用 grabBlock：暂停到期后 suspensionCause 仍在（reliability.ts）。
    const existing = await marketplace().getReliability(SUSPENDED_WORKER_ID);
    if (existing.grabBlock !== "suspended") {
      for (let i = 1; i <= 3; i++) {
        const job = await publishE2eJob(
          "requester-1",
          `${TITLE_PREFIX} abandon job ${i}`,
        );
        const assignment = await grab(SUSPENDED_WORKER_ID, job.id);
        await abandon(SUSPENDED_WORKER_ID, assignment.id);
      }
    }
    const stale = await pool.query<{ id: string }>(
      "select id from jobs where title = $1 and status = 'open' and requester_id = 'requester-1'",
      [`${TITLE_PREFIX} blocked job`],
    );
    for (const row of stale.rows) {
      await marketplace().cancelJob("requester-1", row.id);
    }
    const blocked = await publishE2eJob(
      "requester-1",
      `${TITLE_PREFIX} blocked job`,
    );
    blockedJobId = blocked.id;
    blockedJobTitle = blocked.title;
    suspendedState = await loginAndSaveState(
      browser,
      SUSPENDED_PHONE,
      "/worker/jobs",
    );

    // ---- 场景二：签证过期的已核验 Worker（rawRepo 建号不带核验记录）。
    // ----
    if ((await rawRepo.getUser(EXPIRED_WORKER_ID)) === undefined) {
      await rawRepo.createUser({
        id: EXPIRED_WORKER_ID,
        phone: EXPIRED_PHONE,
        role: "worker",
      });
    }
    await rawRepo.saveWorkerProfile({
      userId: EXPIRED_WORKER_ID,
      homeSuburb: "Ōtāhuhu",
      homeCity: "Auckland",
      radiusKm: 50,
      categoryIds: PRESET_CATEGORIES.map((category) => category.id),
      equipment: [...EQUIPMENT_IDS],
    });
    await seedWorkRightsExpired(EXPIRED_WORKER_ID, EXPIRED_PHONE);

    // ---- 场景三（#3029）：给签证过期的 Worker 造一张可抢的 open 单
    // （同前：先撤掉上一轮遗留的同名 open 单，列表按标题定位才能锚定
    // 唯一）。----
    const staleExpiredDetail = await pool.query<{ id: string }>(
      "select id from jobs where title = $1 and status = 'open' and requester_id = 'requester-1'",
      [`${TITLE_PREFIX} expired detail job`],
    );
    for (const row of staleExpiredDetail.rows) {
      await marketplace().cancelJob("requester-1", row.id);
    }
    const expiredDetail = await publishE2eJob(
      "requester-1",
      `${TITLE_PREFIX} expired detail job`,
    );
    expiredDetailJobId = expiredDetail.id;
    expiredDetailJobTitle = expiredDetail.title;

    expiredState = await loginAndSaveState(browser, EXPIRED_PHONE, "/worker/me");

    // ---- 场景六（#3073）：签证过期但已重新提交、正在等审核的 Worker
    // （rawRepo 建号不带核验记录），再造一张可抢的 open 单（同前：先撤
    // 上一轮遗留的同名 open 单）。----
    if ((await rawRepo.getUser(PENDING_WORKER_ID)) === undefined) {
      await rawRepo.createUser({
        id: PENDING_WORKER_ID,
        phone: PENDING_PHONE,
        role: "worker",
      });
    }
    await rawRepo.saveWorkerProfile({
      userId: PENDING_WORKER_ID,
      homeSuburb: "Ōtāhuhu",
      homeCity: "Auckland",
      radiusKm: 50,
      categoryIds: PRESET_CATEGORIES.map((category) => category.id),
      equipment: [...EQUIPMENT_IDS],
    });
    await seedWorkRightsPendingReview(PENDING_WORKER_ID);
    const stalePendingDetail = await pool.query<{ id: string }>(
      "select id from jobs where title = $1 and status = 'open' and requester_id = 'requester-1'",
      [`${TITLE_PREFIX} pending detail job`],
    );
    for (const row of stalePendingDetail.rows) {
      await marketplace().cancelJob("requester-1", row.id);
    }
    const pendingDetail = await publishE2eJob(
      "requester-1",
      `${TITLE_PREFIX} pending detail job`,
    );
    pendingDetailJobId = pendingDetail.id;
    pendingDetailJobTitle = pendingDetail.title;

    pendingState = await loginAndSaveState(
      browser,
      PENDING_PHONE,
      "/worker/jobs",
    );

    // ---- 场景四（#3030）：Reliability 过低的已核验 Worker（repo 建号
    // 自带未过期的 verified 记录，#2518——只出低分横幅，不出未核验 /
    // 过期横幅）。----
    if ((await repo.getUser(LOW_WORKER_ID)) === undefined) {
      await repo.createUser({
        id: LOW_WORKER_ID,
        phone: LOW_PHONE,
        role: "worker",
      });
    }
    await rawRepo.saveWorkerProfile({
      userId: LOW_WORKER_ID,
      homeSuburb: "Ōtāhuhu",
      homeCity: "Auckland",
      radiusKm: 50,
      categoryIds: PRESET_CATEGORIES.map((category) => category.id),
      equipment: [...EQUIPMENT_IDS],
    });
    // 连造两次「开工后放弃」（afterStart −30 × 2 → 40 分 < 60 的抢单
    // 门槛；2 次 < 暂停门槛的 3 次，只有低分没有暂停）：窗口在发布 3
    // 秒后开始，抢到后等越过 start 再放弃。第一次放弃后 70 分仍过门槛，
    // 第二张抢得到。重跑幂等：已低分就不再连抢连放（事件翻倍会让分数
    // 更往下滑）。放弃后的单转 expired，不留 open 单进列表。
    const lowReliability = await marketplace().getReliability(LOW_WORKER_ID);
    if (
      lowReliability.grabBlock !== "reliabilityLow" &&
      lowReliability.grabBlock !== "suspended"
    ) {
      for (let i = 1; i <= 2; i++) {
        const job = await publishE2eJobWithOpenWindow(
          "requester-1",
          `${TITLE_PREFIX} low-score job ${i}`,
        );
        const assignment = await grab(LOW_WORKER_ID, job.id);
        // 开工前放弃只扣 5（light 档）：等墙钟越过窗口开始（加 0.5s
        // 余量）再放弃，扣分才落 afterStart 档。发布与放弃都走测试进程
        // 的 marketplace（同一墙钟），没有跨进程时钟偏差。
        await expect
          .poll(() => Date.now())
          .toBeGreaterThan(job.timeWindow.start.getTime() + 500);
        await abandon(LOW_WORKER_ID, assignment.id);
      }
    }
    lowState = await loginAndSaveState(browser, LOW_PHONE, "/worker/me");
  });

  test("场景一：暂停 Worker 在 Jobs 列表看到受限横幅、点进详情看到同一原因的拦截文案且按钮禁用，两种机型截图（#2844）", async ({
    browser,
  }, testInfo) => {
    // 原因与恢复时刻都从库里读：三次全是放弃（没有 No-show）按
    // abandonment 当原因，恢复时刻 = 窗口内最近一次放弃 + 7 天，页面
    // 文案按 formatDateTime（Pacific/Auckland）逐字比对，不按墙钟算。
    const reliability = await marketplace().getReliability(SUSPENDED_WORKER_ID);
    expect(reliability.suspensionCause).toBe("abandonment");
    const suspendedText = `You've abandoned jobs too many times recently, so you can't grab new jobs until ${formatDateTime(reliability.suspendedUntil!, "en")}.`;

    for (const device of DEVICES) {
      const context = await browser.newContext({
        viewport: device.viewport,
        deviceScaleFactor: device.dpr,
        storageState: suspendedState,
      });
      try {
        const page = await context.newPage();
        await page.goto("/worker/jobs");
        // 横幅存在且唯一，先锚定再比文案（#1101）。
        const banner = page.locator("#suspension");
        await expect(banner).toHaveCount(1);
        await expect(banner.locator("p")).toHaveText([
          "Grabbing new jobs is temporarily limited",
          suspendedText,
        ]);
        await takeShot(
          testInfo,
          `2844-jobs-banner-${device.key}.png`,
          page,
          device.viewport,
          device.dpr,
          { focus: banner },
        );

        // 从列表点进第 4 张 open 的单（整张卡是一个链接，按标题锚定唯一）。
        // 抢单页分页后（#3089）共用库里的单可能超过一页：先逐页点下一页
        // 翻到这张单所在页，再照旧按标题锚定卡片。
        await gotoOpenJobCard(page, blockedJobId, { navigate: false });
        const card = page
          .getByRole("link")
          .filter({ hasText: blockedJobTitle });
        await expect(card).toHaveCount(1);
        await card.click();
        await expect(page).toHaveURL(
          new RegExp(`/worker/jobs/${blockedJobId}$`),
        );
        const alert = page.getByRole("alert");
        await expect(alert).toHaveCount(1);
        await expect(alert).toHaveText(suspendedText);
        const grabButton = page.getByRole("button", { name: "Grab this job" });
        await expect(grabButton).toBeDisabled();
        await takeShot(
          testInfo,
          `2844-job-detail-blocked-${device.key}.png`,
          page,
          device.viewport,
          device.dpr,
          { focus: alert, alsoVisible: [grabButton] },
        );
      } finally {
        await context.close();
      }
    }
  });

  test("场景二：签证过期的已核验 Worker 在「我的」页看到警示状态，核验页不说可以接单、出现重新提交提示，两种机型截图（#2844）", async ({
    browser,
  }, testInfo) => {
    for (const device of DEVICES) {
      const context = await browser.newContext({
        viewport: device.viewport,
        deviceScaleFactor: device.dpr,
        storageState: expiredState,
      });
      try {
        const page = await context.newPage();
        await page.goto("/worker/me");
        // 身份核验入口旁的状态文字变警示色（先锚定 entry 再取内部 testid）。
        const entry = page.getByTestId("identity-entry");
        await expect(entry).toHaveCount(1);
        const status = entry.getByTestId("identity-status");
        await expect(status).toHaveText("Work rights expired, submit again");
        await expect(status).toHaveClass(/text-destructive/);
        await takeShot(
          testInfo,
          `2844-me-expired-${device.key}.png`,
          page,
          device.viewport,
          device.dpr,
          { focus: entry },
        );

        // 点身份核验入口进核验页：不出现「You can grab jobs」，警示卡片
        // 链到提交表单（否定断言先锚定目标，#1101）。
        await entry
          .getByRole("link", { name: "Identity verification" })
          .click();
        await expect(page).toHaveURL(/\/worker\/identity$/);
        const blocked = page.getByTestId("work-rights-blocked");
        await expect(blocked).toHaveCount(1);
        await expect(
          blocked.getByRole("link", { name: "Submit again" }),
        ).toHaveAttribute("href", "#identity-submit");
        const help = page.getByTestId("identity-status-help");
        await expect(help).toHaveCount(1);
        await expect(help).toHaveText(
          "Your identity is verified, but your work rights have expired. You can't grab jobs right now. Submit again to keep grabbing.",
        );
        await expect(help).not.toContainText("You can grab jobs");
        await takeShot(
          testInfo,
          `2844-identity-expired-${device.key}.png`,
          page,
          device.viewport,
          device.dpr,
          { focus: blocked },
        );
      } finally {
        await context.close();
      }
    }
  });

  // #3029（R5-08）：签证过期的已核验 Worker 从抢单列表进入 Job 详情，
  // 拦截文案是工作权利过期（不再是「Verify your identity before you
  // grab jobs」），带去更新工作权利的链接，Grab 按钮禁用。
  test("场景三：签证过期的已核验 Worker 从抢单列表进入 Job 详情看到工作权利过期的拦截文案与去更新的链接、Grab 按钮禁用，两种机型截图（#3029）", async ({
    browser,
  }, testInfo) => {
    for (const device of DEVICES) {
      const context = await browser.newContext({
        viewport: device.viewport,
        deviceScaleFactor: device.dpr,
        storageState: expiredState,
      });
      try {
        const page = await context.newPage();
        await page.goto("/worker/jobs");
        // 从列表点进本票造的单（整张卡是一个链接，按标题锚定唯一）。
        // 抢单页分页后（#3089）共用库里的单可能超过一页：先逐页点下一页
        // 翻到这张单所在页，再照旧按标题锚定卡片。
        await gotoOpenJobCard(page, expiredDetailJobId, { navigate: false });
        const card = page
          .getByRole("link")
          .filter({ hasText: expiredDetailJobTitle });
        await expect(card).toHaveCount(1);
        await card.click();
        await expect(page).toHaveURL(
          new RegExp(`/worker/jobs/${expiredDetailJobId}$`),
        );
        // 拦截提示按元素断言：文案、去更新的链接与禁用的 Grab 按钮；
        // 不再出现核验身份的文案（否定断言前先锚定 alert，#1101）。
        const alert = page.getByRole("alert");
        await expect(alert).toHaveCount(1);
        await expect(alert.locator("p")).toHaveText(
          "Your work rights have expired. Update your visa information before grabbing jobs.",
        );
        const link = alert.getByRole("link", {
          name: "Update your work rights",
        });
        await expect(link).toHaveCount(1);
        await expect(link).toHaveAttribute("href", "/worker/identity");
        await expect(alert).not.toContainText(
          "Verify your identity before you grab jobs",
        );
        const grabButton = page.getByRole("button", { name: "Grab this job" });
        await expect(grabButton).toBeDisabled();
        await takeShot(
          testInfo,
          `3029-job-detail-workrights-expired-${device.key}.png`,
          page,
          device.viewport,
          device.dpr,
          { focus: alert, alsoVisible: [grabButton] },
        );
      } finally {
        await context.close();
      }
    }
  });

  // #3030 场景四：签证过期的工人从底部导航进抢单列表，顶部出现工作
  // 权利过期的受限横幅（标题与停接单横幅共用，正文写明过期并带去核验
  // 页更新的链接）。
  test("场景四：签证过期的工人从底部导航进入抢单列表看到过期横幅与更新链接，两种机型截图（#3030）", async ({
    browser,
  }, testInfo) => {
    for (const device of DEVICES) {
      const context = await browser.newContext({
        viewport: device.viewport,
        deviceScaleFactor: device.dpr,
        storageState: expiredState,
      });
      try {
        const page = await context.newPage();
        await page.goto("/worker/me");
        // 从底部导航进抢单列表（#3030 验收标准 2 的入口要求）。
        await clickNav(page, /^Worker main navigation$/, /^Jobs$/);
        await expect(page).toHaveURL(/\/worker\/jobs$/);
        // 横幅存在且唯一，先锚定再比文案（#1101）：标题 + 正文（正文
        // 与链接同一段，文字以空格相接）。
        const banner = page.locator("#work-rights-expired");
        await expect(banner).toHaveCount(1);
        await expect(banner.locator("p")).toHaveText([
          "Grabbing new jobs is temporarily limited",
          "Your work rights have expired, so you can't grab new jobs right now. Update your work rights",
        ]);
        // 链接按元素断言：文字与指向核验页的 href。
        await expect(
          banner.getByRole("link", { name: "Update your work rights" }),
        ).toHaveAttribute("href", "/worker/identity");
        await takeShot(
          testInfo,
          `3030-jobs-work-rights-expired-${device.key}.png`,
          page,
          device.viewport,
          device.dpr,
          { focus: banner },
        );
      } finally {
        await context.close();
      }
    }
  });

  // #3030 场景五：Reliability 过低的工人从底部导航进抢单列表，顶部出
  // 现暂时不能抢单的横幅；横幅不带分数数字（#898 的隐私口径）。
  test("场景五：Reliability 过低的工人从底部导航进入抢单列表看到低分横幅（不带分数），两种机型截图（#3030）", async ({
    browser,
  }, testInfo) => {
    for (const device of DEVICES) {
      const context = await browser.newContext({
        viewport: device.viewport,
        deviceScaleFactor: device.dpr,
        storageState: lowState,
      });
      try {
        const page = await context.newPage();
        await page.goto("/worker/me");
        await clickNav(page, /^Worker main navigation$/, /^Jobs$/);
        await expect(page).toHaveURL(/\/worker\/jobs$/);
        const banner = page.locator("#reliability-low");
        await expect(banner).toHaveCount(1);
        await expect(banner.locator("p")).toHaveText([
          "Grabbing new jobs is temporarily limited",
          "Your Reliability score is too low to grab jobs right now.",
        ]);
        // 横幅整块没有数字（不出现具体分数，#3030 验收标准 1）。
        await expect(banner).not.toContainText(/\d/);
        await takeShot(
          testInfo,
          `3030-jobs-reliability-low-${device.key}.png`,
          page,
          device.viewport,
          device.dpr,
          { focus: banner },
        );
      } finally {
        await context.close();
      }
    }
  });

  // #3073 场景六：签证过期但已重新提交、正在等审核的 Worker——列表
  // 横幅与详情拦截都改说「审核中」，都不给去更新的链接（提交已在排队
  // 审，再提交会撞 one_pending_per_worker），Grab 按钮禁用（审核通过前
  // 照旧不能抢，ADR 0023）。
  test("场景六：签证过期但新提交待审核的 Worker 看到审核中横幅与详情拦截（无更新链接）、Grab 按钮禁用，两种机型截图（#3073）", async ({
    browser,
  }, testInfo) => {
    const underReviewText =
      "Your new work rights are under review. You can grab jobs once they're approved.";
    for (const device of DEVICES) {
      const context = await browser.newContext({
        viewport: device.viewport,
        deviceScaleFactor: device.dpr,
        storageState: pendingState,
      });
      try {
        const page = await context.newPage();
        await page.goto("/worker/jobs");
        // 列表横幅存在且唯一，文案改「审核中」、没有链接；过期横幅
        //（带更新链接的那条）不出现（#1101：先锚定再比文案）。
        const banner = page.locator("#work-rights-pending-review");
        await expect(banner).toHaveCount(1);
        await expect(banner.locator("p")).toHaveText([
          "Grabbing new jobs is temporarily limited",
          underReviewText,
        ]);
        await expect(banner.getByRole("link")).toHaveCount(0);
        await expect(page.locator("#work-rights-expired")).toHaveCount(0);
        await takeShot(
          testInfo,
          `3073-jobs-pending-review-${device.key}.png`,
          page,
          device.viewport,
          device.dpr,
          { focus: banner },
        );

        // 从列表点进本票造的单（整张卡是一个链接，按标题锚定唯一）：
        // 详情页同一「审核中」文案、没有更新链接、Grab 按钮禁用。
        // 抢单页分页后（#3089）共用库里的单可能超过一页：先逐页点下一页
        // 翻到这张单所在页，再照旧按标题锚定卡片。
        await gotoOpenJobCard(page, pendingDetailJobId, { navigate: false });
        const card = page
          .getByRole("link")
          .filter({ hasText: pendingDetailJobTitle });
        await expect(card).toHaveCount(1);
        await card.click();
        await expect(page).toHaveURL(
          new RegExp(`/worker/jobs/${pendingDetailJobId}$`),
        );
        const alert = page.getByRole("alert");
        await expect(alert).toHaveCount(1);
        // 纯文案分支（无链接）的 Alert 正文渲染在容器 div 里、没有 <p>
        //（同场景一），对容器断言整段文本。
        await expect(alert).toHaveText(underReviewText);
        await expect(alert.getByRole("link")).toHaveCount(0);
        await expect(alert).not.toContainText(
          "Your work rights have expired",
        );
        const grabButton = page.getByRole("button", { name: "Grab this job" });
        await expect(grabButton).toBeDisabled();
        await takeShot(
          testInfo,
          `3073-job-detail-pending-review-${device.key}.png`,
          page,
          device.viewport,
          device.dpr,
          { focus: alert, alsoVisible: [grabButton] },
        );
      } finally {
        await context.close();
      }
    }
  });
});
