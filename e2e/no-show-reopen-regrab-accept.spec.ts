// No-show 重新放出后新工人接单、发单方在详情页操作的整场 e2e（#3640）：
// 修复前，发单方详情页的 loader / action 用
// `assignments.find((a) => a.abandonedAt === undefined)` 取「当前
// Assignment」，而 No-show 行不写 abandonedAt（判 No-show 与放弃互斥），
// 重新放出后这个 find 命中的仍是已判 No-show 的旧行 A1（withdrawn）——
// 新工人提交凭证后，发单方点「确认验收 / 打回 / 交 Operator 终裁」全都
// 打在旧行上，确认验收直接 409。修复后统一走 currentAssignmentForJob
//（按 seq 取最新一行），三个场景各用一张单走 Requester UI：
// - 确认验收成功（状态到 Accepted），账本 Acceptance 放款分录恰好一条、
//   从 SECURED:<jobId> 全额转入 PAYABLE:<新工人>（ADR 0004：不扣
//   Retention、无 Variation 时全额）；
// - 打回返工成功（状态到 Sent back），打回记录落在新 Assignment 上；
// - 交 Operator 终裁成功（状态到 In dispute），Dispute 关联新 Assignment。
// 每一步之后都断言旧行 A1 原样未动（status withdrawn、no_show_at 有值、
// abandoned_at 为空——互斥字段的空正是 #3640 的根因、disputed_at 为空）。
//
// 账号现建（判 No-show 扣 Reliability，不弄脏共享的 worker-1；号段
// +6421000364xx 与 Job 都归本文件专用）。三名种子工人（a / c / e）每单
// 当一次 No-show 种子；三名新工人（b / d / f）每单一名——重新放出单的
// Time Window 都被挪到过去，但每名新工人只抢一张，互不撞
// timeWindowOverlap。只有 Requester 走 UI（发码 60 秒限频，整场只登录
// 一次，后续用 storageState 建 context）；工人动作全部走 support 命令层
//（grab / checkIn / submitEvidence，签到 helper 自带挪窗，重新放出单的
// 窗口已在过去，挪窗对它不动）。No-show 判定用 advanceNoShow()（生产里
// 在调度进程的 advanceToNow 里跑，e2e 的 Web 进程不推进）；场景 1 的
// 重新放出走 Requester 详情页的「Re-release to other workers」按钮
//（验证入口本身走通），其余两张走同一条 Core 命令 reopenAfterNoShow。
import { expect, test, type Browser, type BrowserContext, type Page } from "@playwright/test";

import type { Assignment, Job } from "../app/core/ports";

import { advanceNoShow, disputes, marketplace, pool, rawRepo, repo } from "./support/db";
import {
  PLACEHOLDER_JPEG_PHOTO,
  grabAndCheckIn,
  orderRework,
  publishE2eJob,
  raiseE2eDisputeWithPhoto,
  rejectOnce,
  submitEvidence,
} from "./support/flow";
import { loginSoon } from "./support/login";

/** 本文件专用账号（新号段，避开既有场景的号段）。 */
const REQUESTER_ID = "requester-3640";
const REQUESTER_PHONE = "+642100036401";
/** 三张单的 No-show 种子工人（每次扣 40 分，每人只当一次种子）。 */
const SEED_WORKER_A_ID = "worker-3640a";
const SEED_WORKER_A_PHONE = "+642100036402";
const SEED_WORKER_C_ID = "worker-3640c";
const SEED_WORKER_C_PHONE = "+642100036404";
const SEED_WORKER_E_ID = "worker-3640e";
const SEED_WORKER_E_PHONE = "+642100036406";
/** 重新放出后抢到单的三名新工人（每单一名，见文件头注释）。 */
const NEXT_WORKER_B_ID = "worker-3640b";
const NEXT_WORKER_B_PHONE = "+642100036403";
const NEXT_WORKER_D_ID = "worker-3640d";
const NEXT_WORKER_D_PHONE = "+642100036405";
const NEXT_WORKER_F_ID = "worker-3640f";
const NEXT_WORKER_F_PHONE = "+642100036407";

/** 详情页状态徽章与两个操作按钮的英文文案（本文件只断言英文）。 */
const CONFIRM_ACCEPTANCE = "Confirm acceptance";
const REFER_TO_OPERATOR = "Refer to the Operator";

/** assignments 表里本断言用到的列（seq 是 bigserial，原样返回字符串，
 * 只用于排序不参与断言）。 */
type AssignmentRow = {
  id: string;
  status: string;
  worker_id: string;
  no_show_at: Date | null;
  abandoned_at: Date | null;
  disputed_at: Date | null;
};

/** 按单读 Assignment（seq 升序，写法同 repo.listAssignmentsForJobs）：
 * 两行——第 0 行是判 No-show 的旧行 A1，第 1 行是新行 A2。 */
async function assignmentsOf(jobId: string): Promise<AssignmentRow[]> {
  const { rows } = await pool.query<AssignmentRow>(
    `select id, status, worker_id, no_show_at, abandoned_at, disputed_at
       from assignments where job_id = $1 order by seq`,
    [jobId],
  );
  return rows;
}

/** 旧行 A1 原样未动：withdrawn、判过 No-show、abandonedAt 仍是空（与
 * No-show 互斥，空正是 #3640 根因）、也从未进过 Dispute。 */
function expectNoShowRowUntouched(row: AssignmentRow, seedWorkerId: string) {
  expect(row.status).toBe("withdrawn");
  expect(row.worker_id).toBe(seedWorkerId);
  expect(row.no_show_at).toBeInstanceOf(Date);
  expect(row.abandoned_at).toBeNull();
  expect(row.disputed_at).toBeNull();
}

type StorageState = Awaited<ReturnType<BrowserContext["storageState"]>>;

/** 每个账号整场只登录一次：登录后存 storageState，各用例拿它建 context
 *（写法同 no-show-reopen-worker-grab）。 */
async function loginAndSaveState(
  browser: Browser,
  phone: string,
  redirectTo: string,
): Promise<StorageState> {
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    await loginSoon(page, phone, redirectTo);
    return await context.storageState();
  } finally {
    await context.close();
  }
}

let requesterState: StorageState | undefined;

/** 用已存的 storageState 建一个已登录的 Requester 页面。 */
async function requesterPage(browser: Browser): Promise<{
  context: BrowserContext;
  page: Page;
}> {
  if (requesterState === undefined) {
    throw new Error("beforeAll 没跑到登录，requesterState 缺失");
  }
  const context = await browser.newContext({ storageState: requesterState });
  return { context, page: await context.newPage() };
}

/** h1 状态徽章断言（写法同 main-flow 的 expectJobStatus）。 */
async function expectJobStatus(page: Page, jobId: string, status: string) {
  await page.goto(`/requester/jobs/${jobId}`);
  await expect(
    page.getByRole("heading", { level: 1 }).getByText(status, { exact: true }),
  ).toBeVisible();
}

/** 造一张判 No-show 前的单：publish → 种子工人 Grab → 窗口挪到
 * now-2h..now+3h（剩余 ≥ 宽限 30 + 路程 60，重新放出的门槛满足）。判定
 * 由调用方统一跑一轮 advanceNoShow（同一毫秒内的第二次调用直接返回，
 * 三张一起判顺便避开它）。 */
async function createNoShowJob(
  title: string,
  seedWorkerId: string,
): Promise<{ job: Job; noShowAssignment: Assignment }> {
  const job = await publishE2eJob(REQUESTER_ID, title);
  const assignment = await marketplace().grab(seedWorkerId, job.id);
  const moved = await pool.query(
    "update jobs set time_window_start = now() - interval '2 hours', time_window_end = now() + interval '3 hours' where id = $1",
    [job.id],
  );
  expect(moved.rowCount).toBe(1);
  return { job, noShowAssignment: assignment };
}

/** 重新放出（Core 命令，Requester 页面按钮走的是同一条）并让新工人抢单、
 * 签到、提交凭证。返回新 Assignment A2。 */
async function reopenAndRegrab(
  job: Job,
  nextWorkerId: string,
): Promise<Assignment> {
  const reopened = await marketplace().reopenAfterNoShow(REQUESTER_ID, job.id);
  expect(reopened.status).toBe("open");
  const checkedIn = await grabAndCheckIn(nextWorkerId, job.id);
  return submitEvidence(nextWorkerId, checkedIn.id);
}

let acceptJob: Job;
let acceptSeedWorkerId = SEED_WORKER_A_ID;
let reworkJob: Job;
let reworkSeedWorkerId = SEED_WORKER_C_ID;
let reworkNext: Assignment;
let disputeJob: Job;
let disputeSeedWorkerId = SEED_WORKER_E_ID;
let disputeNext: Assignment;

test.describe.serial("No-show 重新放出后新工人接单、发单方操作（#3640）", () => {
  test.beforeAll(async ({ browser }) => {
    test.setTimeout(240_000);
    // 建号查重再插（写法同 no-show-reopen-worker-grab）：测试超时会让
    // Playwright 重启 worker、beforeAll 对同一个共享库重跑，直接插会撞
    // users 主键。工人都要真能抢单，统一用 repo 建（自动写已核验记录）；
    // Requester 只登录不发单动作之外的命令，rawRepo 就够（重新放出的
    // Core 命令只核对 job.requesterId）。
    if ((await rawRepo.getUser(REQUESTER_ID)) === undefined) {
      await rawRepo.createUser({
        id: REQUESTER_ID,
        phone: REQUESTER_PHONE,
        role: "requester",
      });
    }
    for (const [id, phone] of [
      [SEED_WORKER_A_ID, SEED_WORKER_A_PHONE],
      [SEED_WORKER_C_ID, SEED_WORKER_C_PHONE],
      [SEED_WORKER_E_ID, SEED_WORKER_E_PHONE],
      [NEXT_WORKER_B_ID, NEXT_WORKER_B_PHONE],
      [NEXT_WORKER_D_ID, NEXT_WORKER_D_PHONE],
      [NEXT_WORKER_F_ID, NEXT_WORKER_F_PHONE],
    ] as const) {
      if ((await repo.getUser(id)) === undefined) {
        await repo.createUser({ id, phone, role: "worker" });
      }
    }

    const acceptSeed = await createNoShowJob(
      "E2E no-show regrab accept job",
      SEED_WORKER_A_ID,
    );
    const reworkSeed = await createNoShowJob(
      "E2E no-show regrab rework job",
      SEED_WORKER_C_ID,
    );
    const disputeSeed = await createNoShowJob(
      "E2E no-show regrab dispute job",
      SEED_WORKER_E_ID,
    );
    await advanceNoShow();
    // 三行一起判完：No-show 标记落库（不写 abandonedAt，#3640 的根因）。
    for (const seed of [acceptSeed, reworkSeed, disputeSeed]) {
      expect(
        (await repo.getAssignment(seed.noShowAssignment.id))?.noShowAt,
      ).toBeInstanceOf(Date);
    }
    acceptJob = acceptSeed.job;
    reworkJob = reworkSeed.job;
    disputeJob = disputeSeed.job;

    // 场景 2、3 的重新放出与新工人接单在 beforeAll 一次推到位（走 Core
    // 命令）；场景 1 整段留给用例——重新放出从 UI 按钮走。
    reworkNext = await reopenAndRegrab(reworkSeed.job, NEXT_WORKER_D_ID);
    disputeNext = await reopenAndRegrab(disputeSeed.job, NEXT_WORKER_F_ID);

    requesterState = await loginAndSaveState(
      browser,
      REQUESTER_PHONE,
      "/requester/jobs",
    );
  });

  // 场景 1（票面验收主场景）：No-show → Requester 从详情页按钮重新放出
  // → 新工人抢单、签到、提交凭证 → 发单方确认验收成功（修复前 409），
  // 账本放款分录恰好一条、金额与去向正确。
  test("确认验收：作用在新 Assignment 上，放款分录恰好一条（#3640）", async ({
    browser,
  }) => {
    test.setTimeout(180_000);
    const { context, page } = await requesterPage(browser);
    try {
      // 重新放出前：单停在 judged 状态（No-show 卡），详情页有「重新放出」
      // 按钮；点它单回到 open（Waiting for a worker），按钮消失（写法同
      // no-show-reopen-detail）。
      await page.goto(`/requester/jobs/${acceptJob.id}`);
      const reopenButton = page.getByRole("button", {
        name: "Re-release to other workers",
      });
      await expect(reopenButton).toBeVisible();
      await reopenButton.click();
      await expect(
        page
          .getByRole("heading", { level: 1 })
          .getByText("Waiting for a worker", { exact: true }),
      ).toBeVisible();
      await expect(reopenButton).toHaveCount(0);

      // 新工人 b 抢单、签到、提交凭证（support 命令层）。
      const checkedIn = await grabAndCheckIn(NEXT_WORKER_B_ID, acceptJob.id);
      await submitEvidence(NEXT_WORKER_B_ID, checkedIn.id);

      // 发单方重读详情页：凭证到了，点「确认验收」→ 二次确认写明付给
      // 新工人的金额（无 Variation，全额 NZ$120.00，ADR 0004）→ Confirm。
      await expectJobStatus(page, acceptJob.id, "Evidence submitted");
      await page.getByRole("button", { name: CONFIRM_ACCEPTANCE }).click();
      const dialog = page.getByRole("dialog");
      await expect(dialog).toBeVisible();
      await expect(
        dialog.getByText("The worker will receive NZ$120.00"),
      ).toBeVisible();
      await dialog.getByRole("button", { name: "Confirm", exact: true }).click();

      // 修复前这里回 409（action 的 find 拿到旧行 A1）；修复后状态到
      // Accepted。
      await expect(
        page
          .getByRole("heading", { level: 1 })
          .getByText("Accepted", { exact: true }),
      ).toBeVisible();

      // 库里：A2 accepted；A1 原样未动；Acceptance 放款分录恰好一条、
      // SECURED → PAYABLE:<新工人>、全额 NZ$120.00（12000 分）。
      const rows = await assignmentsOf(acceptJob.id);
      expect(rows).toHaveLength(2);
      expectNoShowRowUntouched(rows[0]!, acceptSeedWorkerId);
      expect(rows[1]!.id).toBe(checkedIn.id);
      expect(rows[1]!.status).toBe("accepted");
      expect(rows[1]!.worker_id).toBe(NEXT_WORKER_B_ID);
      const { rows: entries } = await pool.query<{
        from_account: string;
        to_account: string;
        amount: string;
      }>(
        `select from_account, to_account, amount::text as amount
           from ledger_entries where job_id = $1 and memo = 'Acceptance'`,
        [acceptJob.id],
      );
      expect(entries).toEqual([
        {
          from_account: `SECURED:${acceptJob.id}`,
          to_account: `PAYABLE:${NEXT_WORKER_B_ID}`,
          amount: "12000",
        },
      ]);
    } finally {
      await context.close();
    }
  });

  // 场景 2：同造数，打回返工（#1094 的表单）作用在新 Assignment 上。
  test("打回返工：作用在新 Assignment 上，打回记录落在 A2（#3640）", async ({
    browser,
  }) => {
    test.setTimeout(120_000);
    const { context, page } = await requesterPage(browser);
    try {
      // beforeAll 已把这张单推到新工人提交凭证：详情页出现打回表单，
      // 填理由、附一张照片提交（写法同 main-flow #768）。
      await expectJobStatus(page, reworkJob.id, "Evidence submitted");
      await page
        .getByLabel("Reason for the rejection")
        .fill("Part of the fence is still unpainted.");
      await page
        .locator('input[name="photos"]')
        .setInputFiles([PLACEHOLDER_JPEG_PHOTO]);
      await page
        .getByRole("button", { name: "Reject and request rework" })
        .click();

      // 修复前这里回 409（打回打在旧行上，表单停在原处）；修复后 302 回
      // 本页，表单随验收区一起消失，状态到 Sent back（#1259）。
      await expect(
        page.getByRole("button", { name: "Reject and request rework" }),
      ).toHaveCount(0);
      await expect(
        page
          .getByRole("heading", { level: 1 })
          .getByText("Sent back", { exact: true }),
      ).toBeVisible();

      // 库里：A2 rejected、打回记录一条落在 A2 上；A1 原样未动。
      const rows = await assignmentsOf(reworkJob.id);
      expect(rows).toHaveLength(2);
      expectNoShowRowUntouched(rows[0]!, reworkSeedWorkerId);
      expect(rows[1]!.id).toBe(reworkNext.id);
      expect(rows[1]!.status).toBe("rejected");
      expect(rows[1]!.worker_id).toBe(NEXT_WORKER_D_ID);
      const { rows: rejectionRows } = await pool.query<{
        rejections: unknown[];
      }>(`select rejections from assignments where id = $1`, [reworkNext.id]);
      expect(rejectionRows[0]!.rejections).toHaveLength(1);
    } finally {
      await context.close();
    }
  });

  // 场景 3：Dispute 入口（交 Operator 终裁）作用在新 Assignment 上。
  // escalate 按钮只在 Dispute 是 reworkSubmitted（返工后工人再交证据）时
  // 渲染（#824 同流程），前置链走 support 命令层。
  test("交 Operator 终裁：作用在新 Assignment 上，Dispute 关联 A2（#3640）", async ({
    browser,
  }) => {
    test.setTimeout(120_000);
    // 打回 → 新工人发起 Dispute（带照片）→ Operator 下 Rework → 新工人
    // 重交证据：单回到待验收、Dispute 变 reworkSubmitted。
    await rejectOnce(REQUESTER_ID, disputeNext.id);
    await raiseE2eDisputeWithPhoto(NEXT_WORKER_F_ID, disputeNext.id);
    await orderRework("operator-1", disputeNext.id);
    await submitEvidence(NEXT_WORKER_F_ID, disputeNext.id);

    const { context, page } = await requesterPage(browser);
    try {
      await page.goto(`/requester/jobs/${disputeJob.id}`);
      // 待验收 + reworkSubmitted：确认与终裁两个操作都在。
      await expect(
        page.getByRole("button", { name: CONFIRM_ACCEPTANCE }),
      ).toBeVisible();
      const escalate = page.getByRole("button", { name: REFER_TO_OPERATOR });
      await expect(escalate).toBeVisible();

      // 修复前这里回 409（终裁打在旧行上）；修复后 302 回本页，Dispute
      // 变等待 Operator 裁决，两个操作都消失（写法同 main-flow #824）。
      await escalate.click();
      await expect(
        page.getByText("Waiting for the Operator's decision"),
      ).toBeVisible();
      await expect(
        page.getByRole("button", { name: CONFIRM_ACCEPTANCE }),
      ).toHaveCount(0);
      await expect(
        page.getByRole("button", { name: REFER_TO_OPERATOR }),
      ).toHaveCount(0);

      // 库里：A2 disputed 且留痕，Dispute 记录关联 A2；A1 原样未动。
      const rows = await assignmentsOf(disputeJob.id);
      expect(rows).toHaveLength(2);
      expectNoShowRowUntouched(rows[0]!, disputeSeedWorkerId);
      expect(rows[1]!.id).toBe(disputeNext.id);
      expect(rows[1]!.status).toBe("disputed");
      expect(rows[1]!.worker_id).toBe(NEXT_WORKER_F_ID);
      expect(rows[1]!.disputed_at).toBeInstanceOf(Date);
      const dispute = await disputes().get(disputeNext.id);
      expect(dispute?.assignmentId).toBe(disputeNext.id);
      // 存储层记录没有派生的 kind 字段：终裁下达的留痕是 escalatedAt
      //（页面上「等待 Operator 裁决」文案已在上面的 UI 断言里覆盖）。
      expect(dispute?.escalatedAt).toBeInstanceOf(Date);
    } finally {
      await context.close();
    }
  });
});
