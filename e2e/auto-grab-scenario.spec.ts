// 自动抢单场景 e2e（#2079，#1957 拆 4/4）：照 #1114 的 Scenario 从入口走到
// 结果——Worker（开场把 skilled 门槛临时降到 0，新号 0 完成单、无评分也
// 达标；Reliability 默认满分）登录后从底栏「Me」进 /worker/me/auto-grab，
// 启用一条符合的规则并保存；Requester 发布一张符合规则的 Job 并付款（真实
// 命令层，夹具包了 withInstantPayment，发布即确认转 open）；过了手动时段
// 调度规则跑一轮（advanceAutoGrab()，测试进程推进，Web 进程不推进），
// Worker 在通知页看到「自动抢到」、点进 Assignment，/worker/assignments
// 列表里有这张 Job。写法照 auto-grab-rule.spec.ts（规则表单）与
// warranty-dispute-walkthrough.spec.ts（走通检查：除登录外只用导航和页面
// 点击）。
//
// 手动时段与开放阶段压到 0（saveAutoGrabConfig / saveOpenPhaseConfig）：
// #2063 之后自动抢单的起点在转 open 时存的阶段截止时间，只要库里有
// senior/certified Worker 能看到这张单，Priority Window 就会开 10 分钟，
// 新 Worker（skilled）在这段时间里是 waiting、抢不到——压到 0 后 advance
// 一次就能抢到。
//
// 共享 e2e 库的还原（含失败时，finally）：这张 Job 仍 open 就取消（否则
// 会留在种子 Worker 的可抢列表里，影响后面的 main-flow）；停用这位 Worker
// 的规则；tier、auto_grab_config、open_phase_config 三份开场快照原样写回
// ——tier_rules、open_phase_config 不进 truncateAll（run.ts
// PRESERVED_TABLES）；auto_grab_config 复用库时会被清空、读取时回落默认值，
// 但本 spec 改过它，照样要写回（同 operator-auto-grab-config.spec.ts 的口径）。
//
// 必须用新的 Requester：requester-1 的 Favorite 会开专属期，grab 给
// Requester 发 jobGrabbed 通知还会打乱 main-flow.spec.ts 的通知条数断言。
// 号段 …201（Worker）、…202（Requester）不与别的文件共用（发码 60 秒
// 限频；199、200、291 已被占用）。
import { expect, test, type Page } from "@playwright/test";

import { EQUIPMENT_IDS } from "../app/core/equipment";
import { localDayKey } from "../app/i18n/datetime";

import { advanceAutoGrab, repo } from "./support/db";
import { cancelE2eJob, publishE2eJobInWindow } from "./support/flow";
import { login } from "./support/login";
import { forbidDirectNavigation } from "./support/navigation";

const WORKER_PHONE = "+64210000201";
const REQUESTER_PHONE = "+64210000202";
const JOB_TITLE = "E2E auto grab scenario job";
const MIN_PRICE = "120";

/** 手机宽视口：底栏「Me」是手机布局的入口。 */
const MOBILE = { width: 390, height: 844 };

/**
 * 场景用的 Time Window：起点 30 分钟后、2 小时长（publishJob 要求 start
 * 不早于现在）。起止不在同一个 Pacific/Auckland 本地日（跨午夜）时整
 * 小时往后挪，直到同一天——规则的时段条件要求同一天（app/core/
 * auto-grab-match.ts）。规则勾满七天、时段 00:00–23:59，挪进哪一天都符合。
 */
function scenarioTimeWindow(): { start: Date; end: Date } {
  const WINDOW_MS = 2 * 60 * 60 * 1000;
  let start = new Date(Date.now() + 30 * 60 * 1000);
  let end = new Date(start.getTime() + WINDOW_MS);
  for (let i = 0; i < 48 && localDayKey(start) !== localDayKey(end); i += 1) {
    start = new Date(start.getTime() + 60 * 60 * 1000);
    end = new Date(start.getTime() + WINDOW_MS);
  }
  if (localDayKey(start) !== localDayKey(end)) {
    throw new Error("scenarioTimeWindow：48 小时内凑不出同一个本地日的窗口");
  }
  return { start, end };
}

/** #1114 Scenario 的入口：底栏「Me」→「我的」页的「Auto-Grab Rule」链接。 */
async function openAutoGrabRule(page: Page): Promise<void> {
  const tabBar = page.locator('nav[aria-label="Worker main navigation"]');
  await expect(tabBar).toBeVisible();
  await tabBar.getByRole("link", { name: "Me", exact: true }).click();
  await expect(page).toHaveURL("/worker/me");
  const link = page.getByRole("link", { name: "Auto-Grab Rule", exact: true });
  await expect(link).toHaveAttribute("href", "/worker/me/auto-grab");
  await link.click();
  await expect(page).toHaveURL(/\/worker\/me\/auto-grab$/);
}

test(
  "自动抢单场景：启用规则 → 发布付款 → 越过手动时段自动成交 → 通知点进 Assignment（#2079）",
  async ({ browser }) => {
    const worker = await repo.createUser({
      phone: WORKER_PHONE,
      role: "worker",
    });
    const requester = await repo.createUser({
      phone: REQUESTER_PHONE,
      role: "requester",
    });
    // 三份开场快照（finally 还原；还原失败只记日志不抛，不顶掉 try 里
    // 原本的失败信息）。
    const tierSnapshot = await repo.listTierRules();
    const autoGrabConfigSnapshot = await repo.getAutoGrabConfig();
    const openPhaseConfigSnapshot = await repo.getOpenPhaseConfig();
    let jobId: string | undefined;
    try {
      // 开场：skilled 门槛降到 0 / 不看平均分（新号没有评分，均分 null
      // 比不过 4.0）；senior 仍要 50 单，不会升到更高档。
      await repo.saveTierRules(
        tierSnapshot.map((rule) =>
          rule.tier === "skilled"
            ? { ...rule, minCompletedJobs: 0, minAverageRating: null }
            : rule,
        ),
      );
      await repo.saveAutoGrabConfig({
        ...autoGrabConfigSnapshot,
        manualGrabMinutes: 0,
      });
      await repo.saveOpenPhaseConfig({
        ...openPhaseConfigSnapshot,
        favoriteMinutes: 0,
        priorityMinutes: 0,
      });
      // 资料先建：规则页的 Service Area 模式没有资料会提示没有 Service
      // Area，Jobs 可见性与自动抢单的地区判断也按资料过滤。常驻 Ōtāhuhu
      // 到默认地址（Mount Wellington）约 3.5 km，50km 半径内。
      await repo.saveWorkerProfile({
        userId: worker.id,
        homeSuburb: "Ōtāhuhu",
        homeCity: "Auckland",
        radiusKm: 50,
        categoryIds: ["moving"],
        equipment: [...EQUIPMENT_IDS],
      });

      // ---- Worker：底栏「Me」→「Auto-Grab Rule」，启用一条符合的规则并
      // 保存（Moving、最低 NZ$120、七天全勾、00:00–23:59）。#3114 起新建
      // 默认「跟随我的可工作时间」，要自定义时段先点「Custom」（check()
      // 会重试，水合前点击被吞也能点中）。----
      const context = await browser.newContext();
      const page = await context.newPage();
      await page.setViewportSize(MOBILE);
      await login(page, WORKER_PHONE, "/");
      await expect(page).toHaveURL("/worker/jobs");
      forbidDirectNavigation(page);
      await openAutoGrabRule(page);

      const moving = page.getByRole("checkbox", {
        name: "Moving",
        exact: true,
      });
      await expect(moving).toHaveCount(1);
      await page
        .getByRole("radio", { name: "Custom", exact: true })
        .check();
      await moving.check();
      await page.getByLabel("Minimum Job price (NZ$)").fill(MIN_PRICE);
      for (const day of [
        "Sunday",
        "Monday",
        "Tuesday",
        "Wednesday",
        "Thursday",
        "Friday",
        "Saturday",
      ]) {
        await page.getByRole("checkbox", { name: day, exact: true }).check();
      }
      await page.getByLabel("Start time", { exact: true }).fill("00:00");
      await page.getByLabel("End time", { exact: true }).fill("23:59");
      const enableToggle = page.getByRole("checkbox", {
        name: "Enable Auto-Grab Rule",
        exact: true,
      });
      await enableToggle.check();
      await page.getByRole("button", { name: "Save", exact: true }).click();
      await expect(page).toHaveURL(/\/worker\/me\/auto-grab\?saved=1$/);
      const status = page.getByRole("status");
      await expect(status).toHaveCount(1);
      await expect(status).toHaveText("Auto-Grab Rule saved.");
      await expect(enableToggle).toBeChecked();

      // ---- Requester 发布一张符合规则的 Job 并付款：真实命令层，发布即
      // 同步确认付款转 open（withInstantPayment）。----
      const job = await publishE2eJobInWindow(
        requester.id,
        JOB_TITLE,
        "moving",
        scenarioTimeWindow(),
      );
      jobId = job.id;
      const published = await repo.getJob(job.id);
      expect(published?.status).toBe("open");

      // ---- 手动时段已压到 0，调度规则跑一轮：自动成交。----
      await advanceAutoGrab();
      const assignment = (await repo.listAssignments()).find(
        (row) => row.workerId === worker.id && row.jobId === job.id,
      );
      expect(assignment).toBeDefined();
      // 自动成交记来源（ADR 0014）：autoGrabbedAt 是「自动抢到」的凭证，
      // 手动 Grab 没有这个时刻。
      expect(assignment?.autoGrabbedAt).toBeDefined();
      const grabbed = await repo.getJob(job.id);
      expect(grabbed?.status).toBe("grabbed");

      // ---- Worker 点顶栏铃铛进通知页：看到「自动抢到」的通知。铃铛的
      // 未读数来自布局 loader，旧页面还带着登录时的 0——名字正则两头都
      // 配，落进通知页后再断言恰 1 条未读（只有这条 autoGrabbed）。----
      const bell = page.getByRole("link", {
        name: /^Notifications( \(\d+ unread\))?$/,
      });
      await expect(bell).toHaveCount(1);
      await bell.click();
      await expect(page).toHaveURL("/worker/notifications");
      await expect(page.getByRole("link", { name: "Notifications (1 unread)" }))
        .toHaveCount(1);
      // #3314（NOTI-006）：autoGrabbed 的文案带城区（publishE2eJobInWindow
      // 默认地址的 suburb）。
      const noticeText = `Your Auto-Grab Rule grabbed job "${JOB_TITLE}" in Mount Wellington for you.`;
      const noticeRow = page.locator("ul li").filter({ hasText: noticeText });
      await expect(noticeRow).toHaveCount(1);
      // 整条通知是提交按钮（accessible name 含相对时间，按文案子串匹配），
      // 点了 POST 标记已读并跳 Assignment。
      const noticeButton = page.getByRole("button", { name: noticeText });
      await expect(noticeButton).toHaveCount(1);
      await noticeButton.click();
      await expect(page).toHaveURL(
        new RegExp(`/worker/assignments/${assignment!.id}$`),
      );
      // 详情页的 h1 是这张 Job 的标题（PageHeader；h1 里标题后面还跟着
      // 状态徽章，按 level + 标题子串断言）。
      await expect(
        page.getByRole("heading", { level: 1, name: JOB_TITLE }),
      ).toBeVisible();

      // ---- /worker/assignments 列表里有这张 Job（底栏「Assignments」
      // 进列表，不输网址）。----
      const tabBar = page.locator('nav[aria-label="Worker main navigation"]');
      await expect(tabBar).toBeVisible();
      await tabBar.getByRole("link", { name: "Assignments", exact: true }).click();
      await expect(page).toHaveURL("/worker/assignments");
      const row = page.locator("ul li").filter({ hasText: JOB_TITLE });
      await expect(row).toHaveCount(1);
    } finally {
      // ---- 还原共享 e2e 库（含失败时）。顺序：先取消仍 open 的 Job，
      // 再停用规则，最后写回三份快照。----
      try {
        if (jobId !== undefined) {
          const job = await repo.getJob(jobId);
          if (job?.status === "open") {
            await cancelE2eJob(requester.id, jobId);
          }
        }
      } catch (error) {
        console.error(`还原 Job 失败：${String(error)}`);
      }
      try {
        const rule = await repo.getAutoGrabRule(worker.id);
        if (rule !== undefined && rule.enabled) {
          await repo.saveAutoGrabRule({ ...rule, enabled: false });
        }
      } catch (error) {
        console.error(`停用 Auto-Grab Rule 失败：${String(error)}`);
      }
      const restores = [
        ["tier_rules", () => repo.saveTierRules(tierSnapshot)],
        ["auto_grab_config", () => repo.saveAutoGrabConfig(autoGrabConfigSnapshot)],
        [
          "open_phase_config",
          () => repo.saveOpenPhaseConfig(openPhaseConfigSnapshot),
        ],
      ] as const;
      for (const [name, restore] of restores) {
        try {
          await restore();
        } catch (error) {
          console.error(`还原 ${name} 失败：${String(error)}`);
        }
      }
    }
  },
);
