// 定位核对场景 e2e（#1904，照父票 #1520 的 Scenario；ADR 0017「定位核对」，
// GLOSSARY「Location Mismatch」）：三方从各自的导航入口把一张带精确坐标的
// 施工单走完定位核对。Worker 的伪造定位离 Job 地址约 890 米——超过 500 米
// 阈值（LOCATION_MISMATCH_THRESHOLD_M）判 Location Mismatch，又不足 1 km，
// 三处显示的都是米数：签到与完工提交前各弹一次确认框，确认后照常提交成功；
// Requester 验收两栏与 Operator Dispute 证据页的 Check-in / 完工行各显示
// 同一距离与「Location Mismatch」标记；中文界面显示「定位偏离」；三处各
// 一张 375px 宽截图。
//
// 自成一个文件（写法同 warranty-walkthrough）：账号与 Job 都是本文件专用，
// 不碰 main-flow 那条共用种子账号的链（worker-1 的在途单数）。但 Operator
// Dispute 列表不按人过滤，本文件按字母序排在 main-flow 前面（workers: 1），
// 这张单进 Dispute 后若不结案会多出一行、改坏 main-flow #1210 写死 1 行
// 的断言——所以用例末尾提交「全退 Requester」裁决并由第二位 Operator 确认
// 结案（不走验收：验收产生的 PAYABLE 会改坏 #374 的行数），再从导航回列表
// 断言这一行已消失。造数（发布、Grab、打回、重交）走
// flow.ts 的夹具；三个角色的页面动作一律从导航进入，登录后装
// forbidDirectNavigation，写成 goto 会当场红。
//
// 号码 191–194（194 是只走命令层确认裁决的第二位 Operator；e2e 里已占用
// 的号段见各 spec 头注释）：发码有 60 秒 / 号码限频，每个账号整场只登录
// 一次。Worker 页固定 375 宽——票面验收的入口是
// 底部导航，确认框截图也在这个宽度；导航在 en 下完成（中文界面导航名会变），
// 切中文只为断言完工确认框的中文文案（票面引的中文文案里「Job 地址」实际
// 是「工单地址」，按界面实际文案断言）。
import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";

import {
  expect,
  test,
  type BrowserContext,
  type Locator,
  type Page,
} from "@playwright/test";

import { haversineKm } from "../app/core/geo";
import { LOCATION_MISMATCH_THRESHOLD_M } from "../app/core/location-check";
import type { GeoFix, Job } from "../app/core/ports";
import { moveJobStartToSoon, repo } from "./support/db";
import {
  confirmMoneyVerdict,
  grab,
  publishE2eJob,
  PLACEHOLDER_JPEG_PHOTO,
  PLACEHOLDER_PHOTO,
  rejectOnce,
  submitEvidence,
  submitMoneyVerdict,
} from "./support/flow";
import { switchLang } from "./support/lang";
import { login } from "./support/login";
import { clickNav, forbidDirectNavigation } from "./support/navigation";
import { fullPageScreenshot } from "./support/screenshot";

type Viewport = { width: number; height: number };

const DESKTOP: Viewport = { width: 1280, height: 720 };
const MOBILE: Viewport = { width: 375, height: 812 };

const JOB_TITLE = "E2E check-in distance scenario job";

/** 伪造定位（写法同 main-flow.spec.ts 的局部 E2eFix）。 */
type E2eFix = { latitude: number; longitude: number; accuracy: number };
// Job 坐标与伪造定位：往北挪约 0.008°（约 890 米），超过 500 米阈值、
// 不足 1 km——三处显示的都是米数（≥1 km 时 Requester / Operator 换算成
// 公里，Worker 弹框仍是米）。期望米数按与服务端同一口径现算（haversine +
// 取整），不写死距离值。
const JOB_COORDS = { lat: -36.8985, lng: 174.9033 };
const FIX = { latitude: -36.8905, longitude: 174.9033, accuracy: 10 };
const DIALOG_SHOT = "test-results/worker-1904-location-mismatch-dialog-375-en.png";
const REQUESTER_SHOT = "test-results/requester-1904-location-mismatch-375-en.png";
const OPERATOR_SHOT = "test-results/operator-1904-location-mismatch-375-en.png";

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
    { coordsByCall: { 1: FIX, 2: FIX } },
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

test("定位核对场景：Worker 签到 / 完工偏离超 500 米先确认后提交，Requester 验收与 Operator 证据页显示距离与 Location Mismatch，中文显示定位偏离，375 宽截图（#1904）", async () => {
  // 期望米数按同一口径现算；偏离要在（500, 1000）开区间内：低于 500 米
  // 不判 Mismatch，满 1 km 三处换算成公里（见上）。
  const expectedMeters = Math.round(
    haversineKm(JOB_COORDS, { lat: FIX.latitude, lng: FIX.longitude }) * 1000,
  );
  expect(expectedMeters).toBeGreaterThan(LOCATION_MISMATCH_THRESHOLD_M);
  expect(expectedMeters).toBeLessThan(1000);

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
  // 新 Worker 名下没有别的单，不撞时间重叠与并发上限；挪窗开放签到按钮
  // （#1619），挪窗要在 Grab 之后（时间重叠只在 Grab 时检查）。
  const assignment = await grab(ACCOUNTS.worker.id, job.id);
  await moveJobStartToSoon(job.id);

  // ---- Worker：底部导航 → Assignments → 详情，签到弹确认框后提交 ----
  await openWorkerAssignment(worker, assignment.id);
  // 动文件控件前等 hydrate 翻面（写法同 #1851 用例）。开工前照片要够
  // Category 的最少张数（general-repair 是 2，#408），只选 1 张会被 Core
  // 按 tooFewPhotos 整单拒 400。
  await expect(worker.getByText("Take photo", { exact: true })).toBeVisible();
  await worker.locator('input[name="photo"]').setInputFiles([
    PLACEHOLDER_JPEG_PHOTO,
    { ...PLACEHOLDER_JPEG_PHOTO, name: "placeholder-2.jpg" },
  ]);
  await worker.getByRole("button", { name: "Check in", exact: true }).click();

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

  // ---- Worker（中文界面）：完工提交前同样先弹确认框 ----
  // switchLang 在当前文档上造表单 POST /lang 再整页跳回详情（不算直接输
  // 网址）；它在 302 中途就返回，等中文完工表单出现再继续。
  const workerDetailUrl = `/worker/assignments/${assignment.id}`;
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
  const detailUrl = `/requester/jobs/${job.id}`;
  await openRequesterJob(requester, job);
  await statusBadge(requester, "Evidence submitted");

  const sectionOf = (name: string) =>
    requester
      .getByRole("heading", { name, exact: true })
      .locator("xpath=ancestor::section[1]");
  const before = sectionOf("Before start");
  const after = sectionOf("After completion");
  await expect(before).toHaveCount(1);
  await expect(after).toHaveCount(1);
  // Check-in 与完工用的是同一个偏离定位，两栏显示同一米数与标记。
  const enDistance = new RegExp(`^${expectedMeters} m away`);
  await expectDistanceRow(before, enDistance, "Location Mismatch");
  await expectDistanceRow(after, enDistance, "Location Mismatch");

  // 375 宽整页截图：距离行不把页面撑出横向滚动（写法同 #1901）。
  const originalViewport = requester.viewportSize();
  if (!originalViewport) {
    throw new Error("requester 需要固定视口：viewportSize() 为空");
  }
  await requester.setViewportSize(MOBILE);
  try {
    await expect(before).toBeVisible();
    await expect(after).toBeVisible();
    expect(
      await requester.evaluate(
        () => document.documentElement.scrollWidth <= window.innerWidth,
      ),
    ).toBe(true);
    await fullPageScreenshot(requester, REQUESTER_SHOT);
  } finally {
    await requester.setViewportSize(originalViewport);
  }

  // zh-CN：两栏显示「相距 {m} 米」与「定位偏离」，页面不再有英文标记；
  // 断言完切回 en（本票专用账号，语言不带走）。
  try {
    await switchLang(requester, "zh-CN", detailUrl);
    const zhBefore = sectionOf("开工前");
    const zhAfter = sectionOf("完工后");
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
  await rejectOnce(ACCOUNTS.requester.id, assignment.id);
  await submitEvidence(ACCOUNTS.worker.id, assignment.id, undefined, completionFix);
  await rejectOnce(ACCOUNTS.requester.id, assignment.id);

  // ---- Operator：导航 → Dispute → 证据页，en 与 zh-CN ----
  await clickNav(operator, /^Operator main navigation$/, /^Dispute$/);
  await expect(operator).toHaveURL(/\/operator\/disputes$/);
  const evidenceLink = operator.getByRole("link", { name: JOB_TITLE, exact: true });
  await expect(evidenceLink).toHaveCount(1);
  await expect(evidenceLink).toHaveAttribute(
    "href",
    `/operator/disputes/${assignment.id}`,
  );
  await evidenceLink.click();
  await expect(operator).toHaveURL(new RegExp(`/operator/disputes/${assignment.id}$`));
  await expect(
    operator.getByRole("heading", { level: 1, name: JOB_TITLE }),
  ).toBeVisible();

  const locationCard = operator
    .getByRole("heading", { name: "Location", exact: true })
    .locator("..");
  await expect(locationCard).toHaveCount(1);
  const rowOf = (card: Locator, label: RegExp) =>
    card.locator("dt", { hasText: label }).locator("..");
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

  // 375 宽整页截图（en）：距离行一行排下、页面没有横向滚动（写法同 #1902）。
  const operatorViewport = operator.viewportSize();
  if (!operatorViewport) {
    throw new Error("operator 需要固定视口：viewportSize() 为空");
  }
  await operator.setViewportSize(MOBILE);
  try {
    await expect(checkInRow).toBeVisible();
    await expect(completionRow).toBeVisible();
    expect(
      await operator.evaluate(
        () => document.documentElement.scrollWidth <= window.innerWidth,
      ),
    ).toBe(true);
    await fullPageScreenshot(operator, OPERATOR_SHOT);
  } finally {
    await operator.setViewportSize(operatorViewport);
  }

  // zh-CN：卡片叫「定位」，两行是「到场签到 / 完工」，各显示「相距 {m} 米」
  // 与「定位偏离」，页面不再有英文标记；断言完切回 en。
  const evidenceUrl = `/operator/disputes/${assignment.id}`;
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
  // 列表不按人过滤（listDisputeRows），本文件按字母序排在 main-flow 前面
  //（workers: 1），留下一行会改坏 main-flow #1210 写死 1 行的断言。走
  // flow.ts 夹具结案：operator-1904 提交「全退 Requester」裁决，另一位
  // Operator（四眼原则）确认，写 resolvedAt，列表不再选中。不用「Rework
  // → 重交 → 验收」：验收会给没绑银行账户的 worker-1904 记一笔 PAYABLE，
  // 改坏 main-flow #374「Payables waiting on a bank account」写死的行数；
  // 全退只记到 REQUESTER 账户，不产生 PAYABLE。从导航回到列表确认这一
  // 行已经消失。
  await submitMoneyVerdict(ACCOUNTS.operator.id, assignment.id, {
    kind: "refundRequester",
  });
  await confirmMoneyVerdict(CONFIRMING_OPERATOR.id, assignment.id);
  await clickNav(operator, /^Operator main navigation$/, /^Dispute$/);
  await expect(operator).toHaveURL(/\/operator\/disputes$/);
  await expect(
    operator.getByRole("link", { name: JOB_TITLE, exact: true }),
  ).toHaveCount(0);
});
