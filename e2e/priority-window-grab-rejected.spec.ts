// UAT4 X5 场景 e2e（#2834）：Worker 在 Priority Window 内还没轮到自己
//（详情页显示「Opens in N min」、Grab 按钮禁用），绕过禁用按钮直接
// POST Grab 被服务端 409 openPhase 拒——重读 loader 后仍落回 waiting 的
// 禁用态，倒计时上方显示 Priority Window 的拒绝提示（role="alert"），
// 按钮保持禁用，没有生成 Assignment。
//
// 绕过方式照 main-flow 的 #2519 门禁用例：submitNativeForm 现建原生表单
// POST（浏览器发普通文档 POST，自带本站 Origin 过同源校验，写法同
// support/native-form.ts 的头注释）——opensAt 分支不渲染可提交的 form，
// 移除 disabled 点不到任何东西，文档 POST 是票面 Browser check 认可的
// 第二种绕法。409 的文档响应由 React Router 渲染成整页：action 返回的
// grabRejected + shouldRevalidate 重读的 loader 一起进来（路由渲染测试
// 铺了同一状态）。
//
// 造数照 main-flow 的 #1049 / #744 用例：发布后直接 saveJobOpenPhase 拨
// 进 Priority Window（发布时库里有没有 senior / certified 候选不定，
// 阶段可能被跳过；直接写阶段记录不依赖候选，等待中的 Worker 靠
// openPhaseAccess 判 waiting，不看发布时的候选扫描）。Worker 用
// repo.createUser（e2e 夹具自动带已核验身份，#2518）——identityUnverified
// 在展示优先级里排 openPhase 前面（app/core/grab-eligibility.ts），不核
// 验的话 409 的码就不是 openPhase 了。资料给全 Category / Equipment、
// 常驻 Ōtāhuhu（离夹具默认地址 Mount Wellington 约 3.5 km），列表与
// 详情可见。Job 不要求 Credential：剩下的唯一原因就是 openPhase。
//
// 截图（票面 E2E）：iPhone 15（393×852）与 Pixel 8（412×915）各一张，
// 提示出现后先断言提示与底部操作栏都在视口里（提示不被遮挡）再截视口
// 图，文件名带机型，挂成附件供 PR 的 Browser check 引用（写法照
// identity-verification-scenario 的 takeShot）。
//
// 共享 e2e 库的还原（含失败时，finally）：这张 Job 停在 open，取消它
//（否则留在所有 Worker 的可抢列表里，影响后面的 main-flow）；阶段记录
// 随 Job 留在库里（Job 已取消，不进任何列表）。没动 tier_rules /
// open_phase_config 等共享配置。号段 …2901–…2902 不与别的文件共用
//（发码 60 秒限频，两个账号整场只登录一次，换视口用 storageState 新建
// context 不重新登录）。
import { expect, test, type Page, type TestInfo } from "@playwright/test";

import { PRESET_CATEGORIES } from "../app/core/category";
import { EQUIPMENT_IDS } from "../app/core/equipment";

import { repo } from "./support/db";
import { cancelE2eJob, publishE2eJob } from "./support/flow";
import { gotoOpenJobCard } from "./support/job-toolbar";
import { login } from "./support/login";
import { forbidDirectNavigation } from "./support/navigation";
import { submitNativeForm } from "./support/native-form";

const WORKER_PHONE = "+64210002901";
const REQUESTER_PHONE = "+64210002902";
const JOB_TITLE = "E2E priority window grab rejected job";

/** 票面指定的两台手机（同 identity-verification-scenario 的视口）。 */
const IPHONE_15 = { width: 393, height: 852 };
const PIXEL_8 = { width: 412, height: 915 };

/** Priority Window 的拒绝文案（workerOpenPhase.grabRejected，en）。 */
const OPEN_PHASE_REJECTED_TEXT =
  "This job is open to higher-tier workers first. Try again shortly.";

/** 视口截图并挂成附件（文件名带机型，票面两种机型各一张）。 */
async function attachShot(
  testInfo: TestInfo,
  name: string,
  page: Page,
): Promise<void> {
  const file = testInfo.outputPath(name);
  await page.screenshot({ path: file });
  await testInfo.attach(name, {
    path: file,
    contentType: "image/png",
  });
}

/**
 * 详情页的 waiting 状态断言（POST 前后共用）：倒计时在、Grab 按钮
 * 禁用。POST 前没有拒绝提示（before 为 true，排除「提示一直在」的假
 * 通过）；POST 后恰一条 Priority Window 拒绝提示。
 */
async function expectWaitingDetail(
  page: Page,
  before: boolean,
): Promise<void> {
  const alert = page.getByRole("alert");
  const grabButton = page.getByRole("button", { name: "Grab this job" });
  const opensHint = page.getByText(/Opens in \d+ min/);
  if (before) {
    await expect(alert).toHaveCount(0);
  } else {
    await expect(alert).toHaveCount(1);
    await expect(alert).toHaveText(OPEN_PHASE_REJECTED_TEXT);
  }
  await expect(opensHint).toBeVisible();
  // 剩余分钟向上取整，跨分钟边界可能是 9（写法同 main-flow 的 #1049）。
  await expect(opensHint).toHaveText(/Opens in (9|10) min/);
  await expect(grabButton).toBeDisabled();
}

test(
  "Priority Window 内绕过禁用按钮 Grab 被拒：显示原因、按钮仍禁用、无 Assignment（#2834）",
  async ({ browser }, testInfo) => {
    const worker = await repo.createUser({
      phone: WORKER_PHONE,
      role: "worker",
    });
    const requester = await repo.createUser({
      phone: REQUESTER_PHONE,
      role: "requester",
    });
    // 资料给全：Jobs 可见性按资料过滤（写法同 auto-grab-scenario）。
    await repo.saveWorkerProfile({
      userId: worker.id,
      homeSuburb: "Ōtāhuhu",
      homeCity: "Auckland",
      radiusKm: 50,
      categoryIds: PRESET_CATEGORIES.map((category) => category.id),
      equipment: [...EQUIPMENT_IDS],
    });
    // 发布（真实命令层，发布即转 open）后直接把阶段拨进 Priority
    // Window：Favorite 已过、Priority 剩 10 分钟。
    const job = await publishE2eJob(requester.id, JOB_TITLE);
    await repo.saveJobOpenPhase(job.id, {
      favoriteUntil: new Date(Date.now() - 60_000),
      priorityUntil: new Date(Date.now() + 10 * 60_000),
    });
    try {
      // ---- iPhone 15：登录 → 底部导航「抢单」→ 点进这张 Job。----
      const iphone = await browser.newContext({ viewport: IPHONE_15 });
      const page = await iphone.newPage();
      await login(page, WORKER_PHONE, "/worker/jobs");
      await expect(page).toHaveURL("/worker/jobs");
      forbidDirectNavigation(page);
      const tabBar = page.locator('nav[aria-label="Worker main navigation"]');
      await expect(tabBar).toBeVisible();
      await tabBar.getByRole("link", { name: "Jobs", exact: true }).click();
      await expect(page).toHaveURL("/worker/jobs");
      // 列表卡片先确认在（复用库时可能留着同名旧单，按 href 定位），
      // 卡片上有同一条「X 分钟后开放」，点进详情。抢单页分页后（#3089）
      // 共用库里的单可能超过一页：逐页点下一页找到本单所在页。
      const card = await gotoOpenJobCard(page, job.id, { navigate: false });
      await expect(card).toBeVisible();
      await expect(card).toContainText(/Opens in (9|10) min/);
      await card.click();
      await expect(page).toHaveURL(`/worker/jobs/${job.id}`);
      // waiting：倒计时 + 禁用按钮，还没有拒绝提示。
      await expectWaitingDetail(page, true);

      // ---- 绕过禁用按钮：原生表单直接 POST expectedPrice。----
      await submitNativeForm(page, `/worker/jobs/${job.id}`, {
        expectedPrice: String(job.price),
      });
      await expectWaitingDetail(page, false);
      // 提示与底部操作栏同屏（不被遮挡），截图挂附件。
      await expect(page.getByRole("alert")).toBeInViewport();
      await expect(
        page.getByRole("button", { name: "Grab this job" }),
      ).toBeInViewport();
      await attachShot(
        testInfo,
        "priority-window-grab-rejected-iphone15.png",
        page,
      );

      // ---- Pixel 8：storageState 新建 context（不重新登录），同一场
      // 景再来一遍（每次页面加载都是新状态，重发一次 POST 同样被拒）。----
      const pixel = await browser.newContext({
        viewport: PIXEL_8,
        storageState: await iphone.storageState(),
      });
      const page2 = await pixel.newPage();
      await page2.goto(`/worker/jobs/${job.id}`);
      await expectWaitingDetail(page2, true);
      await submitNativeForm(page2, `/worker/jobs/${job.id}`, {
        expectedPrice: String(job.price),
      });
      await expectWaitingDetail(page2, false);
      await expect(page2.getByRole("alert")).toBeInViewport();
      await expect(
        page2.getByRole("button", { name: "Grab this job" }),
      ).toBeInViewport();
      await attachShot(
        testInfo,
        "priority-window-grab-rejected-pixel8.png",
        page2,
      );

      // ---- 服务端确实拒绝：Job 仍 open，没有生成 Assignment。----
      expect((await repo.getJob(job.id))?.status).toBe("open");
      const assignments = (await repo.listAssignments()).filter(
        (assignment) => assignment.jobId === job.id,
      );
      expect(assignments).toHaveLength(0);
    } finally {
      const current = await repo.getJob(job.id);
      if (current?.status === "open") {
        await cancelE2eJob(requester.id, job.id);
      }
    }
  },
);
