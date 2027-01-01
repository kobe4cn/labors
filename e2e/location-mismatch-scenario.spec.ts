// 定位核对场景 e2e（#1904，照父票 #1520 的 Scenario；#1521 走通检查补
// Worker 的 Jobs 入口与不给定位的另一单；ADR 0017「定位核对」，
// GLOSSARY「Location Mismatch」）：三方从各自的导航入口把一张带精确坐标的
// 施工单走完定位核对。Worker 的伪造定位离 Job 地址约 890 米——超过 500 米
// 阈值（LOCATION_MISMATCH_THRESHOLD_M）判 Location Mismatch，又不足 1 km，
// 三处显示的都是米数：Worker 从底部导航进 Jobs 列表（卡片显示按 suburb
// 中心点估算的大约距离、可切按距离排序），进详情在界面上 Grab，Assignment
// 详情断言「在地图中打开」的链接；签到与完工提交前各弹一次确认框，确认后
// 照常提交成功；Requester 验收两栏与 Operator Dispute 证据页的
// Check-in / 完工行各显示同一距离与「Location Mismatch」标记；中文界面显示
// 「定位偏离」；三处各一张 375px 宽截图。
//
// #3834（CHK-001/007，#3772 拆 2）：Worker 签到后、交完工证据前，Requester
// 详情页先出一张「Check-in」进度卡（签到时间 + 与验收区同一个距离行组件；
// 验收区的签到距离要等完工证据才出现）。用例 1 在签到前后各多走一次
// Requester 详情：未签到（Grabbed）没有这张卡；签到后卡里是新西兰时间的
// 签到时间、同一米数与「Location Mismatch」（zh-CN「到场签到 / 签到时间 /
// 定位偏离」），按 iPhone 15（393×852@3）截一张视口图并断言 PNG 尺寸；
// 交证据后卡消失，签到距离只在验收两栏各出现一次。
//
// 第二个用例（#1521 验收 2/3 的「不给定位」）：另一张单从 Grab 到重交全程
// 不带定位，Requester 水印整段是「拍摄时间 · Location not provided」（zh-CN
// 「未提供定位」）、不渲染距离行，Operator 证据页两行各显示
// 「Location not provided」且没有「Open in Maps」链接；末尾同样全退结案。
//
// 自成一个文件（写法同 warranty-walkthrough）：账号与 Job 都是本文件专用，
// 不碰 main-flow 那条共用种子账号的链（worker-1 的在途单数）。但 Operator
// Dispute 列表不按人过滤，本文件按字母序排在 main-flow 前面（workers: 1），
// 进 Dispute 的单若不结案会多出一行、改坏 main-flow #1210 写死 1 行的
// 断言——所以每个用例末尾提交「全退 Requester」裁决并由第二位 Operator
// 确认结案（不走验收：验收产生的 PAYABLE 会改坏 #374 的行数），再从导航回
// 列表断言这一行已消失。造数（发布、Grab、打回、重交）走 flow.ts 的夹具
// （第一张单的 Grab 除外：票面验收要在界面上从 Jobs 抢）；三个角色的页面
// 动作一律从导航进入，登录后装 forbidDirectNavigation，写成 goto 会当场红。
// 注意 Jobs 列表是所有文件共用的（别的 Worker 的单也会出现在 worker-1904
// 的列表里），卡片一律按 href 定位，不断言总数与顺序。
//
// 号码 191–194（194 是只走命令层确认裁决的第二位 Operator；e2e 里已占用
// 的号段见各 spec 头注释）：发码有 60 秒 / 号码限频，每个账号整场只登录
// 一次。Worker 页固定 375 宽——票面验收的入口是底部导航，列表与确认框截图
// 也在这个宽度；导航在 en 下完成（中文界面导航名会变），切中文只为断言完工
// 确认框的中文文案（票面引的中文文案里「Job 地址」实际是「工单地址」，按
// 界面实际文案断言）。
import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";

import {
  expect,
  test,
  type Browser,
  type BrowserContext,
  type Locator,
  type Page,
} from "@playwright/test";

import { PRESET_CATEGORIES } from "../app/core/category";
import { roundDistanceKm } from "../app/core/distance-rounding";
import { EQUIPMENT_IDS } from "../app/core/equipment";
import { haversineKm } from "../app/core/geo";
import { LOCATION_MISMATCH_THRESHOLD_M } from "../app/core/location-check";
import { lookupSuburb } from "../app/core/nz-suburbs";
import type { GeoFix, Job } from "../app/core/ports";
import { formatDateTime } from "../app/i18n/datetime";
import { formatDistanceKm } from "../app/i18n/distance-format";
import { moveJobStartToSoon, repo } from "./support/db";
import {
  checkIn,
  confirmMoneyVerdict,
  grab,
  publishE2eJob,
  PLACEHOLDER_JPEG_PHOTO,
  PLACEHOLDER_PHOTO,
  rejectOnce,
  submitEvidence,
  submitMoneyVerdict,
} from "./support/flow";
import {
  chooseJobSort,
  gotoOpenJobCard,
  jobSortSelect,
} from "./support/job-toolbar";
import { switchLang } from "./support/lang";
import { login } from "./support/login";
import { clickNav, forbidDirectNavigation } from "./support/navigation";
import { fullPageScreenshot } from "./support/screenshot";

type Viewport = { width: number; height: number };

const DESKTOP: Viewport = { width: 1280, height: 720 };
const MOBILE: Viewport = { width: 375, height: 812 };
// iPhone 15（393×852，#3834 验收标准 2 的截图机型，写法同
// worker-ban.spec.ts）。
const IPHONE_15: Viewport = { width: 393, height: 852 };

const JOB_TITLE = "E2E check-in distance scenario job";
// 第二张单（不给定位，#1521）：标题要与第一张不同，Dispute 列表按标题
// 定位才不会混到用例 1 已结案的那张。
const NO_LOCATION_JOB_TITLE = "E2E no location scenario job";

/** 伪造定位（写法同 main-flow.spec.ts 的局部 E2eFix）。 */
type E2eFix = { latitude: number; longitude: number; accuracy: number };
// Job 坐标与伪造定位：往北挪约 0.008°（约 890 米），超过 500 米阈值、
// 不足 1 km——三处显示的都是米数（≥1 km 时三处都换算成公里）。期望米数
// 按与服务端同一口径现算（haversine + 取整），不写死距离值。
const JOB_COORDS = { lat: -36.8985, lng: 174.9033 };
const FIX = { latitude: -36.8905, longitude: 174.9033, accuracy: 10 };
// #2845：每个文档里第一次采集给一个约 3.4 km 外的定位，Worker 弹框显示
// 公里（一位小数，toFixed(1)）；取消后重新提交才拿到上面约 890 米的 FIX。
const FAR_FIX = { latitude: -36.8675, longitude: 174.9033, accuracy: 10 };
const DIALOG_SHOT = "test-results/worker-1904-location-mismatch-dialog-375-en.png";
const WORKER_JOBS_SHOT = "test-results/worker-1521-jobs-distance-375-en.png";
const REQUESTER_SHOT = "test-results/requester-1904-location-mismatch-375-en.png";
const OPERATOR_SHOT = "test-results/operator-1904-location-mismatch-375-en.png";
// #3834：签到后、交完工证据前的 Requester 详情页（签到进度卡）。
const REQUESTER_CHECK_IN_SHOT =
  "test-results/requester-1904-check-in-progress-iphone15-en.png";
const REQUESTER_NO_LOCATION_SHOT =
  "test-results/requester-1521-no-location-375-en.png";
const OPERATOR_NO_LOCATION_SHOT =
  "test-results/operator-1521-no-location-375-en.png";
// Assignment 详情的「在地图中打开」（#1522）：链接按完整地址搜（不按
// 坐标），期望值手写（写法同 main-flow #1549），改了链接格式这里才会
// 变红。地址是 publishE2eJob 的默认地址（support/flow.ts）。
const ASSIGNMENT_MAPS_HREF =
  "https://www.google.com/maps/search/?api=1&query=1%20Smoke%20Test%20Lane%2C%20Mount%20Wellington%2C%20Auckland%2C%201060";

const ACCOUNTS = {
  requester: { id: "requester-1904", phone: "+64210000191", role: "requester" },
  worker: { id: "worker-1904", phone: "+64210000192", role: "worker" },
  operator: { id: "operator-1904", phone: "+64210000193", role: "operator" },
} as const;
// 结案时确认裁决的第二位 Operator（四眼原则：确认人不能是提交人）。只走
// 命令层、不登录页面，不占发码限频。
const CONFIRMING_OPERATOR = {
  id: "operator-1904-confirm",
  phone: "+64210000194",
  role: "operator",
} as const;

let requester: Page;
let worker: Page;
let operator: Page;
const contexts: BrowserContext[] = [];

test.beforeAll(async ({ browser }) => {
  const open = async (
    account: (typeof ACCOUNTS)[keyof typeof ACCOUNTS],
    viewport: Viewport,
  ): Promise<Page> => {
    await repo.createUser(account);
    const context = await browser.newContext({ viewport });
    contexts.push(context);
    const page = await context.newPage();
    // 每个账号整场只登录一次（发码 60 秒限频），登录后落在角色首页。
    await login(page, account.phone, "/");
    forbidDirectNavigation(page);
    return page;
  };
  await repo.createUser(CONFIRMING_OPERATOR);
  requester = await open(ACCOUNTS.requester, DESKTOP);
  operator = await open(ACCOUNTS.operator, DESKTOP);
  worker = await open(ACCOUNTS.worker, MOBILE);
  // #1521：给 worker-1904 补 Worker 资料（写法同 notifications.spec.ts）。
  // Jobs 列表按 Service Area（常驻 suburb + Category / Equipment，#1535）
  // 过滤，没有资料时列表是空的、走不了「导航 → Jobs → 按距离 Grab」。
  // 常驻 Ōtāhuhu、全 Category / Equipment：到默认地址（Mount Wellington）
  // 约 3.48 km，卡片显示「~3 km」。
  await repo.saveWorkerProfile({
    userId: ACCOUNTS.worker.id,
    homeSuburb: "Ōtāhuhu",
    homeCity: "Auckland",
    radiusKm: 50,
    categoryIds: PRESET_CATEGORIES.map((category) => category.id),
    equipment: [...EQUIPMENT_IDS],
  });
  // 伪造定位用 addInitScript 换 Navigator.prototype.geolocation（真实 API
  // 总是异步回调，同步回调里 requestSubmit 会被忽略，写法同 #320/#1851），
  // 不用 Playwright 的 geolocation 选项。写法复制自 main-flow.spec.ts 的
  // 局部 stubGeolocation（它没有导出）：按调用次序发坐标，多出来的调用按
  // 定位失败处理；计数按文档算，切语言整页跳转后从头数。
  await worker.addInitScript(
    ({ coordsByCall }: { coordsByCall: Record<number, E2eFix | undefined> }) => {
      let calls = 0;
      Object.defineProperty(Navigator.prototype, "geolocation", {
        configurable: true,
        get: () => ({
          getCurrentPosition(
            success: PositionCallback,
            error?: PositionErrorCallback | null,
          ) {
            calls += 1;
            const fix = coordsByCall[calls];
            setTimeout(() => {
              if (fix === undefined) {
                error?.({ code: 1, message: "denied" } as GeolocationPositionError);
              } else {
                success({ coords: fix, timestamp: Date.now() } as GeolocationPosition);
              }
            }, 0);
          },
        }),
      });
    },
    { coordsByCall: { 1: FAR_FIX, 2: FIX } },
  );
});

test.afterAll(async () => {
  for (const context of contexts) {
    await context.close();
  }
});

/** 断言详情页 h1 里的状态徽章（徽章没有 role / testid，限定在 h1 内并
 * 用 exact 避免和标题子串互相命中，写法同 main-flow.spec.ts）。 */
const statusBadge = (page: Page, label: string) =>
  expect(
    page.getByRole("heading", { level: 1 }).getByText(label, { exact: true }),
  ).toBeVisible();

/** Worker：导航「Assignments」→ 工单列表，点这张单的卡片进详情。 */
async function openWorkerAssignment(
  page: Page,
  assignmentId: string,
): Promise<void> {
  await clickNav(page, /^Worker main navigation$/, /^Assignments$/);
  await expect(page).toHaveURL(/\/worker\/assignments$/);
  const card = page.locator(`a[href="/worker/assignments/${assignmentId}"]`);
  await expect(card).toHaveCount(1);
  await card.click();
  await expect(page).toHaveURL(new RegExp(`/worker/assignments/${assignmentId}$`));
}

/** Requester：导航「My jobs」（窄屏是「Jobs」）→ 列表里点 Job 标题进详情。 */
async function openRequesterJob(page: Page, job: Job): Promise<void> {
  await clickNav(page, /^Requester main navigation$/, /^(My jobs|Jobs)$/);
  await expect(page).toHaveURL(/\/requester\/jobs$/);
  const title = page.getByRole("link", { name: job.title, exact: true });
  await expect(title).toHaveCount(1);
  await title.click();
  await expect(page).toHaveURL(new RegExp(`/requester/jobs/${job.id}$`));
}

/** Requester 详情页的验收两栏：section 的可访问名称就是栏标题（#847），
 * 按 region 定位，先定位唯一再断言。 */
const sectionOf = (page: Page, name: string) =>
  page.getByRole("region", { name, exact: true });

/** 验收两栏（Requester）或定位卡两行（Operator）里的距离行与标记：
 * 两者都是没有 role / testid 的元素，先定位唯一再断言，否定断言才不
 * 空过（#1101）。距离文本与「Location Mismatch」标记渲染在同一个 <p>
 * 里（标记是行内 <span>），getByText 的 exact 按整段 normalized 文本
 * 比对会连标记一起算而落空，距离用 ^ 锚定的正则按段落开头匹配（满
 * 1 km 换算成公里也不会被 "1890 m away" 这类子串误命中）。 */
async function expectDistanceRow(
  scope: Locator,
  distancePattern: RegExp,
  marker: string,
): Promise<void> {
  const distance = scope.getByText(distancePattern);
  await expect(distance).toHaveCount(1);
  await expect(distance).toBeVisible();
  const badge = scope.getByText(marker, { exact: true });
  await expect(badge).toHaveCount(1);
  await expect(badge).toBeVisible();
}

/** Operator：导航「Dispute」→ 列表点 Job 标题进证据页（列表所有文件
 * 共用，行按标题 + href 定位，不断言行数）。 */
async function openOperatorDispute(
  page: Page,
  jobTitle: string,
  assignmentId: string,
): Promise<void> {
  await clickNav(page, /^Operator main navigation$/, /^Dispute$/);
  await expect(page).toHaveURL(/\/operator\/disputes$/);
  const evidenceLink = page.getByRole("link", { name: jobTitle, exact: true });
  await expect(evidenceLink).toHaveCount(1);
  await expect(evidenceLink).toHaveAttribute(
    "href",
    `/operator/disputes/${assignmentId}`,
  );
  await evidenceLink.click();
  await expect(page).toHaveURL(new RegExp(`/operator/disputes/${assignmentId}$`));
  await expect(
    page.getByRole("heading", { level: 1, name: jobTitle }),
  ).toBeVisible();
}

/** Operator 证据页的定位卡片（en：heading「Location」）与
 * Check-in / 完工两行——卡片与行都没有 role / testid，先定位唯一再
 * 断言，否定断言才不空过（#1101）。 */
const locationCardOf = (page: Page) =>
  page.getByRole("heading", { name: "Location", exact: true }).locator("..");
const rowOf = (card: Locator, label: RegExp) =>
  card.locator("dt", { hasText: label }).locator("..");

/** Requester 详情页的签到进度卡（#3834）：卡片没有 role / testid，按卡内
 * 的 h2 标题定位到父元素（写法同 locationCardOf）。卡不出现时 locator 为
 * 空，否定断言（未签到、交证据后没有这张卡）不空过靠同一个 locator 在
 * 签到后断言过存在且唯一。 */
const checkInCardOf = (page: Page, title: string) =>
  page.getByRole("heading", { level: 2, name: title, exact: true }).locator("..");

/** iPhone 15（393×852@3）视口截图（#3834 验收标准 2）：新开带
 * deviceScaleFactor 的 context、沿用 page 的登录态与语言 cookie，直接打开
 * pagePath（新页面没装 forbidDirectNavigation），把签到进度卡滚进视口后
 * 截图，断言出图尺寸 = 视口 × DPR、393 宽下页面没有横向滚动（写法同
 * worker-ban.spec.ts 的 iphoneShot）。 */
async function iphone15ShotOfCheckInCard(
  browser: Browser,
  page: Page,
  path: string,
  pagePath: string,
): Promise<void> {
  const context = await browser.newContext({
    viewport: IPHONE_15,
    deviceScaleFactor: 3,
    storageState: await page.context().storageState(),
  });
  try {
    const shotPage = await context.newPage();
    await shotPage.goto(pagePath);
    const card = checkInCardOf(shotPage, "Check-in");
    await expect(card).toHaveCount(1);
    await card.scrollIntoViewIfNeeded();
    await expect(card).toBeInViewport();
    expect(
      await shotPage.evaluate(
        () => document.documentElement.scrollWidth <= window.innerWidth,
      ),
    ).toBe(true);
    await mkdir(dirname(path), { recursive: true });
    const png = await shotPage.screenshot({ path });
    expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([
      IPHONE_15.width * 3,
      IPHONE_15.height * 3,
    ]);
  } finally {
    await context.close();
  }
}

/** 临时切 375 宽截整页图（视口在 finally 恢复；visible 里的元素要可见
 * 才截，避免截到加载中的页面），并断言页面没有横向滚动（写法同
 * #1901 / #1902 的两处内联）。 */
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

test("定位核对场景：Worker 签到 / 完工偏离超 500 米先确认后提交，Requester 验收与 Operator 证据页显示距离与 Location Mismatch，中文显示定位偏离，375 宽截图；签到后交证据前 Requester 详情页先出签到进度卡并截 iPhone 15 图（#3834）", async ({ browser }) => {
  // 期望米数按同一口径现算；偏离要在（500, 1000）开区间内：低于 500 米
  // 不判 Mismatch，满 1 km 三处换算成公里（见上）。
  const expectedMeters = Math.round(
    haversineKm(JOB_COORDS, { lat: FIX.latitude, lng: FIX.longitude }) * 1000,
  );
  expect(expectedMeters).toBeGreaterThan(LOCATION_MISMATCH_THRESHOLD_M);
  expect(expectedMeters).toBeLessThan(1000);
  // Requester 详情页的距离行文案（#3834 的签到进度卡与验收两栏、
  // Operator 证据页显示的是同一个偏离定位、同一米数）。
  const enDistance = new RegExp(`^${expectedMeters} m away`);
  // #2845：远处定位 ≥1000 m，Worker 弹框按 toFixed(1) 显示公里（期望值
  // 按弹框同一口径现算：米数先取整再换算）。
  const farMeters = Math.round(
    haversineKm(JOB_COORDS, { lat: FAR_FIX.latitude, lng: FAR_FIX.longitude }) *
      1000,
  );
  expect(farMeters).toBeGreaterThanOrEqual(1000);
  const expectedFarKm = (farMeters / 1000).toFixed(1);

  // 施工单带精确坐标（生产里由服务端按 AddressFinder 地址 id 回查写入），
  // 定位核对走精确距离而不是按城区估算。
  const job = await publishE2eJob(
    ACCOUNTS.requester.id,
    JOB_TITLE,
    "general-repair",
    undefined,
    undefined,
    undefined,
    { addressLat: JOB_COORDS.lat, addressLng: JOB_COORDS.lng },
  );
  // ---- Worker：底部导航 → Jobs → 卡片距离与排序 → 详情 Grab（票面
  // 验收 1 的走通入口，#1521）----
  await clickNav(worker, /^Worker main navigation$/, /^Jobs$/);
  await expect(worker).toHaveURL(/\/worker\/jobs$/);
  // Jobs 列表是所有文件共用的（别的文件留下的单也会在 worker-1904 的
  // 列表里），卡片按 href 定位，不断言总数与顺序。
  // 抢单页分页后（#3089）共用库里的单可能超过一页：逐页点下一页找到卡片。
  const jobCard = await gotoOpenJobCard(worker, job.id, { navigate: false });
  await expect(jobCard).toHaveCount(1);
  // 卡片的大约距离按 suburb 中心点估算（Job 的精确坐标不参与），期望值
  // 与服务端同一口径现算（haversine + 整公里取整），不写死距离。
  const homeCenter = lookupSuburb("Ōtāhuhu", "Auckland");
  const jobCenter = lookupSuburb("Mount Wellington", "Auckland");
  if (!homeCenter || !jobCenter) {
    throw new Error("nz-suburbs 表里查不到 Ōtāhuhu / Mount Wellington");
  }
  const expectedListKm = roundDistanceKm(haversineKm(homeCenter, jobCenter));
  const jobDistance = jobCard.getByTestId("job-distance");
  await expect(jobDistance).toHaveCount(1);
  await expect(jobDistance).toHaveText(formatDistanceKm("en", expectedListKm));

  // 切「Distance」（#1829 的切换条在 #2621 拆 2/4 改成排序下拉）：URL
  // 记住选择、下拉选中项跟 URL 走；列表共用的，只断言本单卡片还在，
  // 不断言顺序。
  await expect(jobSortSelect(worker, "en")).toHaveCount(1);
  await chooseJobSort(worker, "en", "distance");
  await expect(worker).toHaveURL(/\/worker\/jobs\?sort=distance$/);
  await expect(jobSortSelect(worker, "en")).toHaveValue("distance");
  await expect(jobCard).toHaveCount(1);
  // 375 宽的列表整页截图（票面要求的 Worker 截图在列表这一站）。
  await screenshotAt375(worker, WORKER_JOBS_SHOT, [jobCard]);

  // 进详情在界面上 Grab（写法同 main-flow 的 UI 抢单用例）：新 Worker
  // 名下没有别的单，不撞时间重叠与并发上限。成功后 302 到 Assignment
  // 详情，id 从落地地址取。
  await jobCard.click();
  await expect(worker).toHaveURL(new RegExp(`/worker/jobs/${job.id}$`));
  await worker.getByRole("button", { name: "Grab this job" }).click();
  await expect(worker).toHaveURL(/\/worker\/assignments\/[0-9a-f-]+$/);
  const assignmentId = new URL(worker.url()).pathname.split("/").pop()!;
  await statusBadge(worker, "Grabbed");
  // Assignment 详情地址行的「在地图中打开」（#1522）：链接按完整地址
  // 搜（不按坐标），新标签页 + noopener noreferrer。
  const mapsLink = worker.getByRole("link", { name: "Open in Maps", exact: true });
  await expect(mapsLink).toHaveCount(1);
  await expect(mapsLink).toHaveAttribute("href", ASSIGNMENT_MAPS_HREF);
  await expect(mapsLink).toHaveAttribute("target", "_blank");
  await expect(mapsLink).toHaveAttribute("rel", "noopener noreferrer");

  // ---- Requester（#3834）：未签到（Assignment 还是 grabbed）时详情页没有
  // 签到进度卡。Requester 的状态签用发单方视角的文案（#159：grabbed 显示
  // 「Worker assigned」，不是 Worker 侧的「Grabbed」）。否定断言不空过：
  // 下面签到后用同一个 locator 断言过它存在且唯一。----
  await openRequesterJob(requester, job);
  await statusBadge(requester, "Worker assigned");
  await expect(checkInCardOf(requester, "Check-in")).toHaveCount(0);

  // 挪窗开放签到按钮（#1619），挪窗要在 Grab 之后（时间重叠只在 Grab
  // 时检查）；挪窗后当前页面还是旧状态，签到按钮要从导航重新进入详情
  // 才会出现。
  await moveJobStartToSoon(job.id);

  // ---- Worker：底部导航 → Assignments → 详情，签到弹确认框后提交 ----
  await openWorkerAssignment(worker, assignmentId);
  // 动文件控件前等 hydrate 翻面（写法同 #1851 用例）。开工前照片要够
  // Category 的最少张数（general-repair 是 2，#408），只选 1 张会被 Core
  // 按 tooFewPhotos 整单拒 400。
  await expect(worker.getByText("Take photo", { exact: true })).toBeVisible();
  await worker.locator('input[name="photo"]').setInputFiles([
    PLACEHOLDER_JPEG_PHOTO,
    { ...PLACEHOLDER_JPEG_PHOTO, name: "placeholder-2.jpg" },
  ]);
  await worker.getByRole("button", { name: "Check in", exact: true }).click();

  // #2845：第一次采集是约 3.4 km 外的定位，确认框（en）显示公里；取消
  // 不提交，签到按钮回来后再点，第二次采集才是约 890 米的 FIX。
  const farDialog = worker.getByRole("dialog");
  await expect(farDialog).toBeVisible();
  await expect(
    farDialog.getByText(
      `Your location is about ${expectedFarKm} km from the Job address. Are you on site?`,
      { exact: true },
    ),
  ).toBeVisible();
  await farDialog.getByRole("button", { name: "Cancel" }).click();
  await expect(farDialog).toHaveCount(0);
  const checkInButton = worker.getByRole("button", { name: "Check in", exact: true });
  await expect(checkInButton).toBeEnabled();
  await checkInButton.click();

  // 确认框（en）：标题与正文带取整米数，不出现坐标（定位是隐私数据，
  // ADR 0017）。375 宽下页面没有横向滚动、确认框截一张图（票面验收）。
  const dialog = worker.getByRole("dialog");
  await expect(dialog).toBeVisible();
  await expect(dialog.getByText("Location Mismatch", { exact: true })).toBeVisible();
  await expect(
    dialog.getByText(
      `Your location is about ${expectedMeters} m from the Job address. Are you on site?`,
      { exact: true },
    ),
  ).toBeVisible();
  await expect(dialog).not.toContainText(String(FIX.longitude));
  expect(
    await worker.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    ),
  ).toBe(true);
  await mkdir(dirname(DIALOG_SHOT), { recursive: true });
  await dialog.screenshot({ path: DIALOG_SHOT });

  // 确认后照常提交：签到表单消失，徽章变 Checked in。
  await dialog.getByRole("button", { name: "Yes, I'm on site" }).click();
  await expect(
    worker.getByRole("button", { name: "Check in", exact: true }),
  ).toHaveCount(0);
  await statusBadge(worker, "Checked in");

  // ---- Requester（#3834，CHK-001/007）：签到后、交完工证据前，详情页先出
  // 签到进度卡：签到时间（新西兰本地时间，期望值按库里的 checkedInAt 用
  // 服务端同一个格式函数现算）、与验收区同一口径的距离行和「Location
  // Mismatch」标记。验收区的签到距离要等完工证据才出现，这时还没有。----
  const detailUrl = `/requester/jobs/${job.id}`;
  const checkedInAssignment = await repo.getAssignment(assignmentId);
  if (checkedInAssignment?.checkedInAt === undefined) {
    throw new Error("签到后库里应有 checkedInAt");
  }
  expect(checkedInAssignment.status).toBe("checkedIn");
  await openRequesterJob(requester, job);
  await statusBadge(requester, "Checked in");
  const checkInCard = checkInCardOf(requester, "Check-in");
  await expect(checkInCard).toHaveCount(1);
  const timeRow = checkInCard.locator("p", { hasText: "Checked in at" });
  await expect(timeRow).toHaveCount(1);
  await expect(timeRow).toContainText(
    formatDateTime(checkedInAssignment.checkedInAt, "en"),
  );
  await expectDistanceRow(checkInCard, enDistance, "Location Mismatch");
  // 定位是隐私数据（ADR 0017）：页面不出现签到坐标与 Job 坐标。
  await expect(requester.locator("body")).not.toContainText(
    String(FIX.longitude),
  );
  await expect(requester.locator("body")).not.toContainText(
    String(JOB_COORDS.lat),
  );
  // 整页只有这一处标记：签到距离不在同页出现两次。
  await expect(
    requester.getByText("Location Mismatch", { exact: true }),
  ).toHaveCount(1);
  // iPhone 15（393×852@3）视口截图，断言 PNG 尺寸（#3834 验收标准 2）。
  await iphone15ShotOfCheckInCard(
    browser,
    requester,
    REQUESTER_CHECK_IN_SHOT,
    detailUrl,
  );

  // zh-CN：卡片叫「到场签到」，时间行「签到时间」，距离行「相距 {m} 米」
  // 与「定位偏离」，页面不再有英文标记；断言完切回 en（本票专用账号，
  // 语言不带走）。
  try {
    await switchLang(requester, "zh-CN", detailUrl);
    const zhCard = checkInCardOf(requester, "到场签到");
    await expect(zhCard).toHaveCount(1, { timeout: 60_000 });
    const zhTimeRow = zhCard.locator("p", { hasText: "签到时间" });
    await expect(zhTimeRow).toHaveCount(1);
    await expect(zhTimeRow).toContainText(
      formatDateTime(checkedInAssignment.checkedInAt, "zh-CN"),
    );
    await expectDistanceRow(
      zhCard,
      new RegExp(`^相距 ${expectedMeters} 米`),
      "定位偏离",
    );
    await expect(requester.locator("body")).not.toContainText("Location Mismatch");
  } finally {
    await switchLang(requester, "en", detailUrl);
    await statusBadge(requester, "Checked in");
  }

  // ---- Worker（中文界面）：完工提交前同样先弹确认框 ----
  // switchLang 在当前文档上造表单 POST /lang 再整页跳回详情（不算直接输
  // 网址）；它在 302 中途就返回，等中文完工表单出现再继续。
  const workerDetailUrl = `/worker/assignments/${assignmentId}`;
  // 用完切回 en（同 Requester / Operator，票面要求），等英文状态徽章出现。
  try {
    await switchLang(worker, "zh-CN", workerDetailUrl);
    const zhSubmit = worker.getByRole("button", { name: "提交完工凭证", exact: true });
    await expect(zhSubmit).toBeVisible({ timeout: 60_000 });
    await expect(worker.getByText("拍照", { exact: true })).toBeVisible();
    await worker
      .locator('input[name="photos"]')
      .setInputFiles([PLACEHOLDER_PHOTO, { ...PLACEHOLDER_PHOTO, name: "placeholder-2.png" }]);
    await worker.locator('textarea[name="note"]').fill("已在现场完成。");
    await zhSubmit.click();

    // #2845：切语言整页跳转后采集计数从头数，第一次又是远处定位——中文
    // 确认框显示公里；取消后再提交才拿到约 890 米的 FIX。
    const zhFarDialog = worker.getByRole("dialog");
    await expect(zhFarDialog).toBeVisible();
    await expect(
      zhFarDialog.getByText(`你的定位离工单地址约 ${expectedFarKm} 公里，确认在现场吗？`, {
        exact: true,
      }),
    ).toBeVisible();
    await zhFarDialog.getByRole("button", { name: "取消" }).click();
    await expect(zhFarDialog).toHaveCount(0);
    await expect(zhSubmit).toBeEnabled();
    await zhSubmit.click();

    // 中文确认框（#1903 落地的实际文案；票面引的「离 Job 地址」实际是
    // 「离工单地址」）。
    const zhDialog = worker.getByRole("dialog");
    await expect(zhDialog).toBeVisible();
    await expect(zhDialog.getByText("定位偏离", { exact: true })).toBeVisible();
    await expect(
      zhDialog.getByText(`你的定位离工单地址约 ${expectedMeters} 米，确认在现场吗？`, {
        exact: true,
      }),
    ).toBeVisible();
    await zhDialog.getByRole("button", { name: "确认在现场" }).click();
    await expect(zhSubmit).toHaveCount(0);
    await statusBadge(worker, "已提交完工凭证");
  } finally {
    await switchLang(worker, "en", workerDetailUrl);
    await statusBadge(worker, "Evidence submitted");
  }

  // ---- Requester：导航 → 我的 Job → 详情（验收），en 与 zh-CN ----
  await openRequesterJob(requester, job);
  await statusBadge(requester, "Evidence submitted");

  const before = sectionOf(requester, "Before start");
  const after = sectionOf(requester, "After completion");
  await expect(before).toHaveCount(1);
  await expect(after).toHaveCount(1);
  // Check-in 与完工用的是同一个偏离定位，两栏显示同一米数与标记。
  await expectDistanceRow(before, enDistance, "Location Mismatch");
  await expectDistanceRow(after, enDistance, "Location Mismatch");
  // #3834：交了完工证据后签到进度卡收回——签到距离与标记只在验收两栏
  // 各出现一次（整页标记恰好 2 处），页面不再有签到卡的时间行。
  await expect(checkInCardOf(requester, "Check-in")).toHaveCount(0);
  await expect(requester.getByText("Checked in at")).toHaveCount(0);
  await expect(
    requester.getByText("Location Mismatch", { exact: true }),
  ).toHaveCount(2);

  // 375 宽整页截图：距离行不把页面撑出横向滚动（#1901）。
  await screenshotAt375(requester, REQUESTER_SHOT, [before, after]);

  // zh-CN：两栏显示「相距 {m} 米」与「定位偏离」，页面不再有英文标记；
  // 断言完切回 en（本票专用账号，语言不带走）。
  try {
    await switchLang(requester, "zh-CN", detailUrl);
    const zhBefore = sectionOf(requester, "开工前");
    const zhAfter = sectionOf(requester, "完工后");
    await expect(zhBefore).toHaveCount(1, { timeout: 60_000 });
    await expect(zhAfter).toHaveCount(1);
    const zhDistance = new RegExp(`^相距 ${expectedMeters} 米`);
    await expectDistanceRow(zhBefore, zhDistance, "定位偏离");
    await expectDistanceRow(zhAfter, zhDistance, "定位偏离");
    await expect(requester.locator("body")).not.toContainText("Location Mismatch");
  } finally {
    await switchLang(requester, "en", detailUrl);
    await statusBadge(requester, "Evidence submitted");
  }

  // ---- 打回两次进 Dispute；重交带同一个偏离定位（证据页显示的是重交后
  // 的完工定位）----
  const completionFix: GeoFix = {
    lat: FIX.latitude,
    lng: FIX.longitude,
    accuracyM: FIX.accuracy,
    capturedAt: new Date(),
  };
  await rejectOnce(ACCOUNTS.requester.id, assignmentId);
  await submitEvidence(ACCOUNTS.worker.id, assignmentId, undefined, completionFix);
  await rejectOnce(ACCOUNTS.requester.id, assignmentId);

  // ---- Operator：导航 → Dispute → 证据页，en 与 zh-CN ----
  await openOperatorDispute(operator, JOB_TITLE, assignmentId);
  const locationCard = locationCardOf(operator);
  await expect(locationCard).toHaveCount(1);
  const checkInRow = rowOf(locationCard, /^Check-in$/);
  const completionRow = rowOf(locationCard, /^Completion$/);
  await expect(checkInRow).toHaveCount(1);
  await expect(completionRow).toHaveCount(1);
  // 链接的期望值手写（6 位小数，#1902 的写法）：改了链接格式这里才会变红。
  const mapsHref =
    "https://www.google.com/maps/search/?api=1&query=-36.890500,174.903300";
  for (const row of [checkInRow, completionRow]) {
    await expectDistanceRow(row, enDistance, "Location Mismatch");
    const link = row.getByRole("link", { name: "Open in Maps" });
    await expect(link).toHaveCount(1);
    await expect(link).toHaveAttribute("href", mapsHref);
    await expect(link).toHaveAttribute("target", "_blank");
    await expect(link).toHaveAttribute("rel", "noopener noreferrer");
  }

  // 375 宽整页截图（en）：距离行一行排下、页面没有横向滚动（#1902）。
  await screenshotAt375(operator, OPERATOR_SHOT, [checkInRow, completionRow]);

  // zh-CN：卡片叫「定位」，两行是「到场签到 / 完工」，各显示「相距 {m} 米」
  // 与「定位偏离」，页面不再有英文标记；断言完切回 en。
  const evidenceUrl = `/operator/disputes/${assignmentId}`;
  try {
    await switchLang(operator, "zh-CN", evidenceUrl);
    const zhCard = operator
      .getByRole("heading", { name: "定位", exact: true })
      .locator("..");
    await expect(zhCard).toHaveCount(1, { timeout: 60_000 });
    const zhCheckInRow = rowOf(zhCard, /^到场签到$/);
    const zhCompletionRow = rowOf(zhCard, /^完工$/);
    await expect(zhCheckInRow).toHaveCount(1);
    await expect(zhCompletionRow).toHaveCount(1);
    const zhOperatorDistance = new RegExp(`^相距 ${expectedMeters} 米`);
    await expectDistanceRow(zhCheckInRow, zhOperatorDistance, "定位偏离");
    await expectDistanceRow(zhCompletionRow, zhOperatorDistance, "定位偏离");
    await expect(operator.locator("body")).not.toContainText("Location Mismatch");
  } finally {
    await switchLang(operator, "en", evidenceUrl);
    await expect(
      operator.getByRole("heading", { level: 1, name: JOB_TITLE }),
    ).toBeVisible();
  }

  // ---- 结案：这张单不能留在 Operator Dispute 列表里 ----
  // 列表不按人过滤（listDisputeRowsPage），本文件按字母序排在 main-flow 前面
  //（workers: 1），留下一行会改坏 main-flow #1210 写死 1 行的断言。走
  // flow.ts 夹具结案：operator-1904 提交「全退 Requester」裁决，另一位
  // Operator（四眼原则）确认，写 resolvedAt，列表不再选中。不用「Rework
  // → 重交 → 验收」：验收会给没绑银行账户的 worker-1904 记一笔 PAYABLE，
  // 改坏 main-flow #374「Payables waiting on a bank account」写死的行数；
  // 全退只记到 REQUESTER 账户，不产生 PAYABLE。从导航回到列表确认这一
  // 行已经消失。
  await submitMoneyVerdict(ACCOUNTS.operator.id, assignmentId, {
    kind: "refundRequester",
  });
  await confirmMoneyVerdict(CONFIRMING_OPERATOR.id, assignmentId);
  await clickNav(operator, /^Operator main navigation$/, /^Dispute$/);
  await expect(operator).toHaveURL(/\/operator\/disputes$/);
  await expect(
    operator.getByRole("link", { name: JOB_TITLE, exact: true }),
  ).toHaveCount(0);
});

// ---- 用例 2（#1521 验收 2/3 的「不给定位」）：造数走夹具（Grab、签到、
// 重交全程不带定位），页面动作只验 Requester 与 Operator 两站。签到 /
// 完工不带定位时 Core 不判距离（dispute-evidence 的 noLocation），
// Requester 水印整段是「拍摄时间 · Location not provided」，Operator
// 证据页两行各显示「Location not provided」且没有「Open in Maps」链接。
test("定位核对场景：另一单不提供定位——Requester 水印显示 Location not provided（zh-CN 未提供定位），Operator 证据页两行显示未提供定位且无地图链接，全退结案（#1521）", async () => {
  const job = await publishE2eJob(
    ACCOUNTS.requester.id,
    NO_LOCATION_JOB_TITLE,
  );
  const assignment = await grab(ACCOUNTS.worker.id, job.id);
  // 夹具不传 location 即「未提供定位」（checkIn / submitEvidence 都同）。
  const checkedIn = await checkIn(ACCOUNTS.worker.id, assignment.id);
  const evidence = await submitEvidence(ACCOUNTS.worker.id, assignment.id);
  // 水印按照片各自的拍摄时间断言（夹具取真实墙钟，#412）：Check-in
  // 1 张、完工 2 张。
  const checkInTimes = checkedIn.beforePhotoCapturedAt ?? [];
  const evidenceTimes = evidence.evidence?.photoCapturedAt ?? [];
  expect(checkInTimes).toHaveLength(1);
  expect(evidenceTimes).toHaveLength(2);

  // ---- Requester：导航 → 我的 Job → 详情，水印 en 与 zh-CN ----
  const detailUrl = `/requester/jobs/${job.id}`;
  await openRequesterJob(requester, job);
  await statusBadge(requester, "Evidence submitted");
  const watermarkLayers = requester.locator('main img[src^="/photos/"] + p');
  await expect(watermarkLayers).toHaveCount(3);
  await expect(watermarkLayers).toHaveText(
    [...checkInTimes, ...evidenceTimes].map(
      (at) => `${formatDateTime(at, "en")} · Location not provided`,
    ),
  );

  // 375 宽整页截图（en）。
  const before = sectionOf(requester, "Before start");
  const after = sectionOf(requester, "After completion");
  await expect(before).toHaveCount(1);
  await expect(after).toHaveCount(1);
  await screenshotAt375(requester, REQUESTER_NO_LOCATION_SHOT, [before, after]);

  // zh-CN：整段是「拍摄时间 · 未提供定位」；断言完切回 en（本票专用
  // 账号，语言不带走）。
  try {
    await switchLang(requester, "zh-CN", detailUrl);
    const zhLayers = requester.locator('main img[src^="/photos/"] + p');
    await expect(zhLayers).toHaveCount(3, { timeout: 60_000 });
    await expect(zhLayers).toHaveText(
      [...checkInTimes, ...evidenceTimes].map(
        (at) => `${formatDateTime(at, "zh-CN")} · 未提供定位`,
      ),
    );
  } finally {
    await switchLang(requester, "en", detailUrl);
    await statusBadge(requester, "Evidence submitted");
  }

  // ---- 打回两次进 Dispute；重交同样不带定位 ----
  await rejectOnce(ACCOUNTS.requester.id, assignment.id);
  await submitEvidence(ACCOUNTS.worker.id, assignment.id);
  await rejectOnce(ACCOUNTS.requester.id, assignment.id);

  // ---- Operator：导航 → Dispute → 证据页 ----
  await openOperatorDispute(operator, NO_LOCATION_JOB_TITLE, assignment.id);
  const locationCard = locationCardOf(operator);
  await expect(locationCard).toHaveCount(1);
  const checkInRow = rowOf(locationCard, /^Check-in$/);
  const completionRow = rowOf(locationCard, /^Completion$/);
  await expect(checkInRow).toHaveCount(1);
  await expect(completionRow).toHaveCount(1);
  // 两行各显示「Location not provided」、没有距离行，也没有
  // 「Open in Maps」链接（先定位到行再否定断言，不空过；#1101）。
  for (const row of [checkInRow, completionRow]) {
    const none = row.getByText("Location not provided", { exact: true });
    await expect(none).toHaveCount(1);
    await expect(none).toBeVisible();
    await expect(row.getByText(/away$/)).toHaveCount(0);
    await expect(
      row.getByRole("link", { name: "Open in Maps" }),
    ).toHaveCount(0);
  }
  // 没有定位就判不了 Mismatch。
  await expect(locationCard.getByText("Location Mismatch")).toHaveCount(0);

  // 375 宽整页截图（en）。
  await screenshotAt375(operator, OPERATOR_NO_LOCATION_SHOT, [
    checkInRow,
    completionRow,
  ]);

  // ---- 结案：这张单同样不能留在 Operator Dispute 列表里（理由同
  // 用例 1）——全退 Requester、第二位 Operator 确认，列表里这一行消失。
  await submitMoneyVerdict(ACCOUNTS.operator.id, assignment.id, {
    kind: "refundRequester",
  });
  await confirmMoneyVerdict(CONFIRMING_OPERATOR.id, assignment.id);
  await clickNav(operator, /^Operator main navigation$/, /^Dispute$/);
  await expect(operator).toHaveURL(/\/operator\/disputes$/);
  await expect(
    operator.getByRole("link", { name: NO_LOCATION_JOB_TITLE, exact: true }),
  ).toHaveCount(0);
});
