// Job 照片走通 e2e（#2269，照父票 #1492 的 Scenario；#1492 拆 6/6）：
// Requester 在发布页 review 步骤看到照片控件与「不要拍门牌」提示（Q5），
// 带照片发布后在自己的 Job 详情页看到照片；能看到这张 Job 的 Worker（种子
// worker-1）从抢单列表点进详情页看到同一张已解码照片，看不到这张 Job 的
// Worker（不在 Service Area）请求该照片地址拿不到图片。
//
// e2e 的生产构建没有支付网关，发布页点发布是 503（#2265 的 Browser check
// 说明过），所以「带照片发布」经 flow.ts 的 publishE2eJob 走真实 core 命令
//（测试进程的 fake 网关）：照片过真实的 validateJobPhotos、put 进 e2e 的
// S3 桩、refs 落 job_photos——服务端 /photos/:ref 与两个详情页读的是同一
// 份；UI 上传测到 review 步骤为止（#2301 的用例已锁控件与双语，这里按
// Scenario 走到能看到的最后一步）。
//
// 账号：UI 部分用种子 requester-1（review 步骤不写库，不留数据）；带照片
// 发布与详情页用本文件专用的 requester-2269——本文件按字母序排在
// main-flow 之前，requester-1 名下不能留 Job（main-flow 开头断言它的
// 「我的工单」是空状态）；种子 worker-1 只看不抢（抢了会留在「进行中」，
// 弄脏 main-flow 对 worker-1 列表的断言，写法同 logout-scenario）；看不到
// 单的 Worker 也是专用号（常驻 Christchurch，到默认地址的 Mount Wellington
// 出 50km 服务半径）。Job 在 afterAll 取消（仍 open 会留在所有 Worker 的
// 可抢列表里，写法同 worker-job-list-live）。
//
// 号段 …311–…312 不与别的文件共用（发码 60 秒限频，每个账号整场只登录
// 一次；199–215、301–308 已被占用）。
import {
  expect,
  test,
  type Browser,
  type BrowserContext,
  type Page,
} from "@playwright/test";

import { PRESET_CATEGORIES } from "../app/core/category";
import { EQUIPMENT_IDS } from "../app/core/equipment";
import type { Job } from "../app/core/ports";

import { repo } from "./support/db";
import {
  cancelE2eJob,
  publishE2eJob,
  PLACEHOLDER_JPEG_PHOTO,
} from "./support/flow";
import { gotoOpenJobCard } from "./support/job-toolbar";
import { switchLang } from "./support/lang";
import { login } from "./support/login";
import { clickNav, forbidDirectNavigation } from "./support/navigation";

type Viewport = { width: number; height: number };

const DESKTOP: Viewport = { width: 1280, height: 720 };
const MOBILE: Viewport = { width: 375, height: 812 };

const JOB_TITLE = "E2E job photos scenario job";
// 本文件被 Playwright 加载的时刻：发码 60 秒限频的起算锚点（见测试 2 里
// 的等待——error-pages 按字母序紧挨在本文件之前跑，登录的是同一个种子
// worker-1 号）。
const fileStartedAt = Date.now();
// Q5 提示（#1492 评论 Q5，en 字典 requester.postJob.review.photos.help）：
// 只提示不拍门牌等可定位内容，服务端不识别照片内容。
const PHOTO_HELP_EN =
  "Don't photograph house numbers or anything else that could identify the exact address.";
// 照片 src 是 /photos/<uuid>（#2266 起的对外路由）；uuid 按 36 位十六进制
// 加连字符匹配（写法同 main-flow 的 expectPhotosLoaded）。
const PHOTO_SRC_PATTERN = /^\/photos\/[0-9a-f-]{36}$/;

const PUBLISHER = {
  id: "requester-2269",
  phone: "+64210000311",
  role: "requester",
} as const;
// 看不到这张 Job 的 Worker：常驻 Riccarton / Christchurch，50km 半径到
// 不了默认地址（Mount Wellington / Auckland），抢单列表与照片路由都按
// Service Area 挡（#2267 同款负例）。
const OUTSIDE_WORKER = {
  id: "worker-2269-outside",
  phone: "+64210000312",
  role: "worker",
} as const;

/** 发布时带的那张照片（对象形式同 raiseE2eDisputeWithPhoto）。 */
const jobPhoto = {
  data: Uint8Array.from(PLACEHOLDER_JPEG_PHOTO.buffer),
  contentType: PLACEHOLDER_JPEG_PHOTO.mimeType,
};

let browserRef: Browser;
let requesterPage: Page;
let publisherPage: Page;
let workerPage: Page;
let outsidePage: Page;
const contexts: BrowserContext[] = [];

let job: Job | undefined;
let photoRef: string | undefined;

async function openPage(viewport: Viewport): Promise<Page> {
  const context = await browserRef.newContext({ viewport });
  contexts.push(context);
  return context.newPage();
}

test.beforeAll(async ({ browser }) => {
  browserRef = browser;
  // 建号查重再插：测试超时会让 Playwright 重启 worker、beforeAll 对同一
  // 个共享库重跑，直接插会撞 users 主键（本文件第一轮就撞过）。
  if ((await repo.getUser(PUBLISHER.id)) === undefined) {
    await repo.createUser(PUBLISHER);
  }
  if ((await repo.getUser(OUTSIDE_WORKER.id)) === undefined) {
    await repo.createUser(OUTSIDE_WORKER);
  }
  // 看不到单的 Worker 的资料：Category / Equipment 全选，只有常驻地点不同
  //（可见性按 Service Area 过滤，#1535）。
  await repo.saveWorkerProfile({
    userId: OUTSIDE_WORKER.id,
    homeSuburb: "Riccarton",
    homeCity: "Christchurch",
    radiusKm: 50,
    categoryIds: PRESET_CATEGORIES.map((category) => category.id),
    equipment: [...EQUIPMENT_IDS],
  });

  requesterPage = await openPage(DESKTOP);
  publisherPage = await openPage(DESKTOP);
  workerPage = await openPage(MOBILE);
  outsidePage = await openPage(DESKTOP);
});

test.afterAll(async () => {
  // 仍 open 的 Job 取消，不留在所有 Worker 的可抢列表里（已取消的再取消
  // 会抛，先查状态；本文件的 Job 不会被抢，只会是 open）。
  if (job !== undefined) {
    const current = await repo.getJob(job.id);
    if (current?.status === "open") {
      await cancelE2eJob(PUBLISHER.id, job.id);
    }
  }
  for (const context of contexts) {
    await context.close();
  }
});

test("Requester：发布页 review 步骤选照片、看到不拍门牌提示；带照片发布后详情页显示已解码照片（#2269）", async () => {
  // ---- 种子 Requester：先登录（未登录进发布页会被 302 到 /login），再
  // 到发布页填到 review 步骤，文件控件可选 1 张 JPEG ----
  await login(requesterPage, "+64210000001", "/");
  await requesterPage.goto("/requester/jobs/new", { waitUntil: "networkidle" });
  // 字段按 name 定位（zh-CN 下标签是中文，同一个函数两种语言都能用，
  // 写法同 main-flow #2301 的 enterReview）。
  await requesterPage
    .locator('select[name="categoryId"]')
    .selectOption("general-repair");
  // 选完断言值（#3461）：goto 已等 networkidle，这里只补兜底断言——水合
  // 若仍把受控 select 重置成空，当场红，不等后面的照片步骤才暴露。
  await expect(
    requesterPage.locator('select[name="categoryId"]'),
  ).toHaveValue("general-repair");
  await requesterPage.locator('input[name="title"]').fill(JOB_TITLE);
  await requesterPage
    .locator('textarea[name="description"]')
    .fill("Published with a photo, walked through in e2e.");
  await requesterPage.locator('input[name="addressStreet"]').fill("1 Main St");
  await requesterPage.locator('input[name="addressSuburb"]').fill("Ōtāhuhu");
  await requesterPage.locator('input[name="addressCity"]').fill("Auckland");
  await requesterPage.locator('input[name="addressPostcode"]').fill("1062");
  await requesterPage.locator('input[name="price"]').fill("150");
  // 不带 submitter 的 requestSubmit() 没有 intent，走 action 的 review
  // 分支：只校验、不扣款、不写库（生产构建没有支付入口，同 #2301）。
  const submitted = requesterPage.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      new URL(response.url()).pathname.startsWith("/requester/jobs/new"),
  );
  await requesterPage
    .locator('form:has(input[name="price"])')
    .evaluate((form) => (form as HTMLFormElement).requestSubmit());
  expect((await submitted).status()).toBe(200);
  await requesterPage.waitForLoadState("networkidle");

  // review 步骤：照片控件在（先断言恰好 1 个再操作），可选 1 张 JPEG，
  // 提示文案按元素可见且挂在控件上（aria-describedby）。
  const reviewTitle = requesterPage.getByText("Review your job", {
    exact: true,
  });
  await expect(reviewTitle).toHaveCount(1);
  await expect(reviewTitle).toBeVisible();
  const photosInput = requesterPage.locator('input[name="photos"]');
  await expect(photosInput).toHaveCount(1);
  await expect(photosInput).toBeVisible();
  await photosInput.setInputFiles(PLACEHOLDER_JPEG_PHOTO);
  const help = requesterPage.getByText(PHOTO_HELP_EN, { exact: true });
  await expect(help).toHaveCount(1);
  await expect(help).toBeVisible();
  await expect(photosInput).toHaveAccessibleDescription(PHOTO_HELP_EN);
  // 照片随发布那次请求一起提交：确认步骤的表单是 multipart（#2301）。
  await expect(
    requesterPage.locator('form:has(input[name="photos"])'),
  ).toHaveAttribute("enctype", "multipart/form-data");

  // ---- 经 core 带照片发布（e2e 的生产构建没有支付网关，UI 发布是 503；
  // 测试进程直调 publishJob 走真实校验与 PhotoStore），随后 Requester 在
  // 自己的 Job 详情页看到照片 ----
  job = await publishE2eJob(
    PUBLISHER.id,
    JOB_TITLE,
    "general-repair",
    undefined,
    undefined,
    undefined,
    undefined,
    [jobPhoto],
  );
  // 数据侧先证照片真落了：恰 1 个 ref，形状是 uuid（详情页读同一份）。
  const refs = await repo.listJobPhotoRefs(job.id);
  expect(refs).toHaveLength(1);
  expect(refs[0]).toMatch(/^[0-9a-f-]{36}$/);
  photoRef = refs[0];

  await login(publisherPage, PUBLISHER.phone, `/requester/jobs/${job.id}`);
  await expect(
    publisherPage.getByRole("heading", { name: JOB_TITLE }),
  ).toBeVisible();
  const photosHeading = publisherPage.getByRole("heading", {
    name: "Photos",
    exact: true,
  });
  await expect(photosHeading).toBeVisible();
  const photo = photosHeading.locator("..").locator("img");
  await expect(photo).toHaveCount(1);
  await expect(photo).toHaveAttribute("src", PHOTO_SRC_PATTERN);
  await expect(photo).toHaveAttribute("alt", "Job photo 1");
  // 真的读得回来（不是撕图占位）：解码后 naturalWidth > 0。
  await expect
    .poll(() => photo.evaluate((el) => (el as HTMLImageElement).naturalWidth))
    .toBeGreaterThan(0);
  // 照片路由对发布者放行：原图地址直接取回同一份字节（#2267 同款）。
  const direct = await publisherPage.request.get(`/photos/${photoRef}`);
  expect(direct.status()).toBe(200);
  expect(direct.headers()["content-type"]).toBe("image/jpeg");
  expect((await direct.body()).byteLength).toBe(
    PLACEHOLDER_JPEG_PHOTO.buffer.byteLength,
  );
});

test("Worker：种子 worker-1 从抢单列表点进详情页看到同一张已解码照片，不在服务区域的 Worker 拿不到照片（#2269）", async () => {
  // 等 error-pages 的发码限频窗口过去最多要 ~60 秒，默认 30 秒的用例
  // 超时不够（第一轮就在 waitForTimeout 里超了）。
  test.setTimeout(120_000);
  expect(job).toBeDefined();
  expect(photoRef).toBeDefined();

  // ---- 种子 Worker（+64210000002）：登录落角色首页（抢单列表），底栏
  // 「Jobs」回列表，点这张单的卡片进详情。error-pages（字母序紧挨在前面
  // 的文件）登录的就是这个号：发码 60 秒限频按手机号算，它的发码时刻必然
  // 早于本文件的加载时刻，等到本文件开始后满 60 秒再发码；测试 1 通常已
  // 用掉大半，多数时候不用真等。 ----
  const waitMs = fileStartedAt + 60_000 - Date.now();
  if (waitMs > 0) {
    await workerPage.waitForTimeout(waitMs);
  }
  await login(workerPage, "+64210000002", "/");
  // error-pages.spec.ts 按字母序紧挨在前面跑，用 switchLang 把 worker-1 的
  // users.lang 设成了 zh-CN 且不切回；本用例断言的是英文文案（「Jobs」
  // 「Photos」「Job photo 1」），先走真实的 /lang action 切回英文（写法同
  // main-flow）。switchLang 跳回 /，再落到角色首页（抢单列表）。
  await switchLang(workerPage, "en");
  await expect(workerPage.getByLabel("Language")).toBeVisible();
  await expect(workerPage).toHaveURL(/\/worker\/jobs$/);
  forbidDirectNavigation(workerPage);
  await clickNav(workerPage, /Worker main navigation/, /^Jobs$/);
  // 抢单页分页后（#3089）共用库里的单可能超过一页：逐页点下一页找到卡片。
  const card = await gotoOpenJobCard(workerPage, job!.id, {
    navigate: false,
  });
  await expect(card).toHaveCount(1);
  await card.click();
  await expect(workerPage).toHaveURL(new RegExp(`/worker/jobs/${job!.id}$`));
  await expect(
    workerPage.getByRole("heading", { name: JOB_TITLE }),
  ).toBeVisible();

  // 详情页有「Photos」区块、恰 1 张图，src 与 Requester 详情页同一张
  //（同一 ref），且已解码：照片路由按同一套口径对开放单的 Worker 放行
  //（#2267 / #2268）。
  const photosHeading = workerPage.getByRole("heading", {
    name: "Photos",
    exact: true,
  });
  await expect(photosHeading).toBeVisible();
  const photo = photosHeading.locator("..").locator("img");
  await expect(photo).toHaveCount(1);
  await expect(photo).toHaveAttribute("src", `/photos/${photoRef}`);
  await expect(photo).toHaveAttribute("alt", "Job photo 1");
  await expect
    .poll(() => photo.evaluate((el) => (el as HTMLImageElement).naturalWidth))
    .toBeGreaterThan(0);

  // ---- 看不到这张 Job 的 Worker（不在 Service Area）：请求同一照片地址
  // 拿不到图片（与「不存在」同一个 404）。正例在上面锁住了路由对有权者
  // 返回图片，这里的 404 不是「路由坏了人人 404」的假通过。 ----
  await login(outsidePage, OUTSIDE_WORKER.phone, "/worker/jobs");
  const denied = await outsidePage.request.get(`/photos/${photoRef}`);
  expect(denied.status()).toBe(404);
});
