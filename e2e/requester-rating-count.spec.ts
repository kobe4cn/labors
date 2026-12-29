// 英文发单方评分条数按单复数显示（#3495，父票 #3462 的 Scenario）：
// Worker 英文登录 → 抢单列表卡片看到发单方评分「4.0 (1 rating)」（不再
// 出现 rating(s)）→ 点进详情页看到同样的文案。中文「（N 条评分）」的
// 断言在 worker.jobs.render.test.tsx 的渲染测试里，这里不重复。
//
// 自成一个文件：账号与 Job 都是本文件专用，不碰 main-flow 那条共用种子
// 账号的链。发单方 R 的 1 条评分来自 Worker A 的真实评分链（Grab →
// Check-in → 交证据 → 验收 → 评分，写法同 main-flow），Worker B 只负责
// 看列表与详情。列表是所有文件共用的（别的 Worker 的单也会出现），卡片
// 一律按 href 定位，不断言总数与顺序。
//
// 号码 2880（Requester R）、2881（Worker A）、2882（Worker B）：发码有
// 60 秒 / 号码限频，B 整场只登录一次。不压 open phase（默认 favorite
// 30 分钟、priority 10 分钟）时新号 Grab 按钮禁用，开场把窗口压到 0，
// finally 原样写回并取消仍 open 的单（写法同 dropoff-area-before-grab）。
import {
  expect,
  test,
  type BrowserContext,
  type Page,
} from "@playwright/test";

import { PRESET_CATEGORIES } from "../app/core/category";
import { EQUIPMENT_IDS } from "../app/core/equipment";
import { marketplace, repo } from "./support/db";
import {
  acceptAssignment,
  cancelE2eJob,
  grabAndCheckIn,
  publishE2eJob,
  submitEvidence,
} from "./support/flow";
import { gotoOpenJobCard } from "./support/job-toolbar";
import { login } from "./support/login";
import { clickNav } from "./support/navigation";

const JOB_TITLE = "E2E requester rating count job";

const ACCOUNTS = {
  requester: { id: "requester-2880", phone: "+642100028800", role: "requester" },
  raterWorker: { id: "worker-2881", phone: "+642100028801", role: "worker" },
  viewerWorker: { id: "worker-2882", phone: "+642100028802", role: "worker" },
} as const;

let viewer: Page;
const contexts: BrowserContext[] = [];

test.beforeAll(async ({ browser }) => {
  await repo.createUser(ACCOUNTS.requester);
  await repo.createUser(ACCOUNTS.raterWorker);
  await repo.createUser(ACCOUNTS.viewerWorker);
  const context = await browser.newContext();
  contexts.push(context);
  viewer = await context.newPage();
  // 整场只登录一次（发码 60 秒限频），登录后落在角色首页；新账号
  // users.lang 为空，界面回落英文（默认英文）。
  await login(viewer, ACCOUNTS.viewerWorker.phone, "/");
});

test.afterAll(async () => {
  for (const context of contexts) {
    await context.close();
  }
});

/**
 * Favorite / Priority Window 压到 0 并返回开场快照：窗口在发布时起算，
 * 不压的话新号在窗口内 waiting、Grab 按钮禁用。快照在 finally 原样写回
 * （dropoff-area-before-grab 同口径）。
 */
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

/** finally 里的还原（含失败时）：仍 open 的 Job 取消，不留进可抢列表。 */
async function cancelIfStillOpen(
  requesterId: string,
  jobId: string | undefined,
): Promise<void> {
  if (jobId === undefined) {
    return;
  }
  try {
    const job = await repo.getJob(jobId);
    if (job?.status === "open") {
      await cancelE2eJob(requesterId, jobId);
    }
  } catch (error) {
    console.error(`还原 Job 失败：${String(error)}`);
  }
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

test("英文评分条数按单复数显示：1 条评分的 Job 卡片与详情页显示 4.0 (1 rating)，不含 rating(s)（#3495）", async () => {
  // Jobs 可见性按 Worker 资料过滤（#1535），没有资料时列表是空的；不压
  // open phase 时新号 Grab 被禁用。快照要先取：publishE2eJob 的窗口从
  // 发布时起算，后压会漏掉已走过的窗口。
  const openPhaseSnapshot = await compressOpenPhase();
  let jobId: string | undefined;
  try {
    const workerProfile = {
      homeSuburb: "Ōtāhuhu",
      homeCity: "Auckland",
      radiusKm: 50,
      categoryIds: PRESET_CATEGORIES.map((category) => category.id),
      equipment: [...EQUIPMENT_IDS],
    };
    await repo.saveWorkerProfile({ userId: ACCOUNTS.raterWorker.id, ...workerProfile });
    await repo.saveWorkerProfile({ userId: ACCOUNTS.viewerWorker.id, ...workerProfile });

    // R 发第一张单，Worker A 走完整验收链后给 R 评 1 条 4 分：
    // R 的评分聚合成 {average: 4, count: 1}，卡片即「4.0 (1 rating)」。
    const ratedJob = await publishE2eJob(
      ACCOUNTS.requester.id,
      `${JOB_TITLE} rated`,
    );
    const assignment = await grabAndCheckIn(
      ACCOUNTS.raterWorker.id,
      ratedJob.id,
    );
    await submitEvidence(ACCOUNTS.raterWorker.id, assignment.id);
    await acceptAssignment(ACCOUNTS.requester.id, assignment.id);
    await marketplace().rateAssignment({
      raterId: ACCOUNTS.raterWorker.id,
      side: "worker",
      assignmentId: assignment.id,
      score: 4,
    });

    // R 再发第二张 open 单给 B 看（不验收、不评分）。
    const openJob = await publishE2eJob(
      ACCOUNTS.requester.id,
      `${JOB_TITLE} open`,
    );
    jobId = openJob.id;

    // ---- 抢单列表（票面验收 3 前半）：底栏 → Jobs，卡片按 href 定位 ----
    await clickNav(viewer, /^Worker main navigation$/, /^Jobs$/);
    await expect(viewer).toHaveURL(/\/worker\/jobs$/);
    const card = await gotoOpenJobCard(viewer, openJob.id, { navigate: false });
    await expect(card).toHaveCount(1);
    // 1 条评分：单数不带 (s)。先断言评分行文案存在，否定断言才不空过。
    await expect(card).toContainText("4.0 (1 rating)");
    await expect(card).not.toContainText("rating(s)");

    // ---- 详情页（票面验收 3 后半）：评分行同样的文案 ----
    await card.click();
    await expect(viewer).toHaveURL(new RegExp(`/worker/jobs/${openJob.id}$`));
    // 评分行的单位 span 整段就是「4.0 (1 rating)」：按文案断言恰好一处，
    // 否定断言才不空过。
    await expect(viewer.getByText("4.0 (1 rating)")).toHaveCount(1);
    await expect(viewer.getByText("rating(s)")).toHaveCount(0);
  } finally {
    await cancelIfStillOpen(ACCOUNTS.requester.id, jobId);
    await restoreOpenPhase(openPhaseSnapshot);
  }
});
