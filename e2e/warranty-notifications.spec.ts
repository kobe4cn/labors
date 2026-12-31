// Warranty Claim 通知的场景验收（#2852，#2823 拆 3/3）：两条流程各走一遍，
// 每一步之后对方点顶栏铃铛进通知页，列表恰好多一条对应文案的条目，点击进入
// 对应详情页；最后在 iPhone 15 / Pixel 8 × en / zh-CN 下截 Worker 与
// Requester 的通知列表（共 8 张）。
// 造数（发布、抢单、验收）走 flow.ts 夹具——测试进程接的是 FakeNotifier，
// 不产生通知；Claim 的发起、接受、拒绝、提交、另派、确认一律走界面，只有
// 服务端接 getServerNotifier（#2851）。helper 从 warranty-walkthrough 抄过来
// 不 import：导入 .spec.ts 会把那边的用例一起注册。铃铛是客户端跳转（不在
// 导航 landmark 里），不能用 clickNav / 等 load，点完等 URL。
// 条数全部相对基线断言（baselines 记每个 page 上次看到的条数），不写死绝对
// 条数：两条流程共用同一批账号，通知条数会累积。
import {
  expect,
  test,
  type BrowserContext,
  type Locator,
  type Page,
} from "@playwright/test";

import type { Job } from "../app/core/ports";
import { pool, repo } from "./support/db";
import { cardOf } from "./support/detail-rows";
import {
  acceptAssignment,
  grabAndCheckIn,
  PLACEHOLDER_PHOTO,
  publishE2eJob,
  submitEvidence,
} from "./support/flow";
import { login } from "./support/login";
import { clickNav, forbidDirectNavigation } from "./support/navigation";
import { fullPageScreenshot } from "./support/screenshot";
import { switchLang } from "./support/lang";

const DESKTOP = { width: 1280, height: 720 };

/** 票面指定的两台手机。 */
const DEVICES = [
  { key: "iphone15", viewport: { width: 393, height: 852 } },
  { key: "pixel8", viewport: { width: 412, height: 915 } },
] as const;

/**
 * 本文件独有的账号（号码段 …217–220）：发码有 60 秒 / 号码的限频，每个号
 * 整场只登录一次。id 起成可读的：财务另派时要在文本框里手填 Worker id。
 */
const ACCOUNTS = {
  requester: { id: "requester-2852", phone: "+64210000217", role: "requester" },
  workerA: { id: "worker-2852-a", phone: "+64210000218", role: "worker" },
  workerB: { id: "worker-2852-b", phone: "+64210000219", role: "worker" },
  operator: {
    id: "operator-2852-finance",
    phone: "+64210000220",
    role: "operator",
    // 另派只有财务能提交。
    operatorPermission: "finance",
  },
} as const;

const RAISE = "Request a Warranty Claim";
const CONFIRM = "Confirm repair is done";
const TITLE = {
  flow1: "E2E warranty notifications flow 1 job",
  flow2: "E2E warranty notifications flow 2 job",
} as const;
const DESCRIPTION = {
  flow1: "The kitchen tap is still dripping after the repair",
  flow2: "The cabinet door has come loose again",
} as const;

const WORKER_NOTIFICATIONS = "/worker/notifications";
const REQUESTER_NOTIFICATIONS = "/requester/notifications";

/** 通知页顶栏铃铛的 aria-label：未读数来自布局 loader，可能是旧值，两头都配。 */
const BELL_NAME = /^Notifications( \(\d+ unread\))?$/;
/** 通知列表为空时的空状态标题（基线首次落在这种账号上）。 */
const EMPTY_TITLE = "No notifications";

/** #2851 定下的通知文案（en）：{title} 是 Job 标题，服务端读时插好。 */
const EN = {
  raised: (title: string) =>
    `A warranty claim has been raised for job "${title}". Please review it.`,
  accepted: (title: string) =>
    `The Worker accepted the warranty claim for job "${title}".`,
  refused: (title: string) =>
    `The Worker refused the warranty claim for job "${title}"; an Operator will decide.`,
  repairSubmitted: (title: string) =>
    `The repair for job "${title}" has been submitted. Please review it.`,
  reassigned: (title: string) =>
    `The platform has arranged another worker to carry out the warranty repair for "${title}".`,
  closed: (title: string) =>
    `The repair for job "${title}" is confirmed done and the warranty claim is closed.`,
  recoveryRecorded: (title: string) =>
    `The platform paid a warranty refund for job "${title}" and recorded a Recovery against you; it will be deducted from your future payouts.`,
} as const;
/** #2851 定下的通知文案（zh-CN）。 */
const ZH = {
  raised: (title: string) => `工单「${title}」有一张返修申请待你处理。`,
  reassigned: (title: string) => `平台已为工单「${title}」安排其他工人返修。`,
} as const;

/** 列表页里标题为 title 的分组（<section> 里一个 h2）。 */
function section(page: Page, title: string): Locator {
  return page.locator("section").filter({
    has: page.getByRole("heading", { name: title, exact: true }),
  });
}

/** Requester：导航「My jobs」（窄屏文字是「Jobs」）→ Job 列表页。 */
async function openRequesterJobs(page: Page): Promise<void> {
  await clickNav(page, /^Requester (main|mobile) navigation$/, /^(My jobs|Jobs)$/);
  await expect(page).toHaveURL(/\/requester\/jobs$/);
}

/** Requester：Job 列表页里点 Job 标题进详情。 */
async function openRequesterJob(page: Page, job: Job): Promise<void> {
  await openRequesterJobs(page);
  // 桌面表格和手机卡片各有一个标题链接，隐藏的那份不计入 getByRole。
  const title = page.getByRole("link", { name: job.title, exact: true });
  await expect(title).toHaveCount(1);
  await title.click();
  await expect(page).toHaveURL(new RegExp(`/requester/jobs/${job.id}$`));
}

/** Worker：导航「Assignments」→ 工单列表。 */
async function openWorkerAssignments(page: Page): Promise<void> {
  await clickNav(page, /^Worker main navigation$/, /^Assignments$/);
  await expect(page).toHaveURL(/\/worker\/assignments$/);
}

/** Worker：列表里点这张 Assignment 的卡片进详情。 */
async function openWorkerAssignment(
  page: Page,
  assignmentId: string,
): Promise<void> {
  await openWorkerAssignments(page);
  const card = page.locator(`a[href="/worker/assignments/${assignmentId}"]`);
  await expect(card).toHaveCount(1);
  await card.click();
  await expect(page).toHaveURL(new RegExp(`/worker/assignments/${assignmentId}$`));
}

/** Worker：列表「Repairs」分组里点这张返修单的卡片进返修单页。 */
async function openWorkerRepair(page: Page, claimId: string): Promise<void> {
  await openWorkerAssignments(page);
  const card = section(page, "Repairs").locator(
    `a[href="/worker/warranty-repairs/${claimId}"]`,
  );
  await expect(card).toHaveCount(1);
  await card.click();
  await expect(page).toHaveURL(
    new RegExp(`/worker/warranty-repairs/${claimId}$`),
  );
}

/**
 * 财务 Operator：侧栏「Warranty claims」→ 队列。窄屏（lg 以下）侧栏收起，
 * 先点 ☰ 展开；宽屏没有这个按钮。
 */
async function openOperatorClaims(page: Page): Promise<void> {
  const expand = page.getByRole("button", {
    name: "Expand sidebar",
    exact: true,
  });
  if ((await expand.count()) > 0) {
    await expand.click();
    await expect(
      page.getByRole("button", { name: "Collapse sidebar", exact: true }),
    ).toHaveCount(1);
  }
  await clickNav(page, /^Operator main navigation$/, /^Warranty claims$/);
  await expect(page).toHaveURL(/\/operator\/warranty-claims$/);
}

/** Operator 队列里这张 Job 的那一行（按 Job 标题过滤；恰好一行由调用方断言）。 */
function claimQueueRow(page: Page, job: Job): Locator {
  return page.locator("table tbody tr").filter({ hasText: job.title });
}

/** Operator：队列里点 Job 标题进这张 Claim 的详情。 */
async function openOperatorClaim(
  page: Page,
  job: Job,
  claimId: string,
): Promise<void> {
  await openOperatorClaims(page);
  const row = claimQueueRow(page, job);
  await expect(row).toHaveCount(1);
  const title = row.getByRole("link", { name: job.title, exact: true });
  await expect(title).toHaveCount(1);
  await title.click();
  await expect(page).toHaveURL(
    new RegExp(`/operator/warranty-claims/${claimId}$`),
  );
}

/** Requester 在 Job 详情页发起一张 Claim（说明填 description）。 */
async function raiseFromUi(page: Page, description: string): Promise<void> {
  await page.getByLabel("What needs fixing", { exact: true }).fill(description);
  await page.getByRole("button", { name: RAISE, exact: true }).click();
  await expect(
    page.getByText("Waiting for Worker response", { exact: true }),
  ).toBeVisible();
}

/** 这张 Assignment 上的 Claim id（发起之后从库里取，界面流程里拿不到它）。 */
async function claimIdOf(assignmentId: string): Promise<string> {
  const { rows } = await pool.query<{ id: string }>(
    "select id from warranty_claims where assignment_id = $1",
    [assignmentId],
  );
  expect(rows).toHaveLength(1);
  return rows[0]?.id ?? "";
}

/** 一张已验收、在质保期内的 Job（general-repair，30 天质保）：流程的起点。 */
async function acceptedJob(title: string): Promise<{
  job: Job;
  assignmentId: string;
}> {
  const job = await publishE2eJob(ACCOUNTS.requester.id, title);
  const assignment = await grabAndCheckIn(ACCOUNTS.workerA.id, job.id);
  await submitEvidence(ACCOUNTS.workerA.id, assignment.id);
  await acceptAssignment(ACCOUNTS.requester.id, assignment.id);
  return { job, assignmentId: assignment.id };
}

/** 点顶栏铃铛进通知页（客户端跳转），返回通知条目定位器。 */
async function openNotifications(page: Page, url: string): Promise<Locator> {
  const bell = page.getByRole("link", { name: BELL_NAME });
  await expect(bell).toHaveCount(1);
  await bell.click();
  await expect(page).toHaveURL(url);
  return page.getByRole("listitem");
}

/** 每个账号（page）上次在通知页看到的条数：断言只比基线，不写死绝对条数。 */
const baselines = new Map<Page, number>();

/**
 * 记基线：进通知页数一遍当前条数。第一次访问等「列表或空状态」渲染完再数
 * （全新账号是空状态，没有 ul），之后的访问顺手断言没有计划外的通知。
 */
async function recordBaseline(page: Page, url: string): Promise<void> {
  await openNotifications(page, url);
  if (!baselines.has(page)) {
    await expect(
      page
        .getByRole("list")
        .or(page.getByText(EMPTY_TITLE, { exact: true })),
    ).toBeVisible();
    baselines.set(page, await page.getByRole("listitem").count());
  } else {
    await expect(page.getByRole("listitem")).toHaveCount(baselines.get(page)!);
  }
}

/**
 * 断言对方收到恰好一条新通知：列表比基线恰好多 1，最新一条的文案就是
 * text（列表 seq 倒序，新条目在最前）；点它标记已读并跳到 targetUrl。
 */
async function expectNotice(
  page: Page,
  url: string,
  text: string,
  targetUrl: string,
): Promise<void> {
  const items = await openNotifications(page, url);
  const expected = (baselines.get(page) ?? 0) + 1;
  await expect(items).toHaveCount(expected);
  baselines.set(page, expected);
  const newest = items.first();
  const button = newest.getByRole("button", { name: text });
  await expect(button).toHaveCount(1);
  await button.click();
  await expect(page).toHaveURL(targetUrl);
}

let requester: Page;
let workerA: Page;
let workerB: Page;
let operator: Page;
const contexts: BrowserContext[] = [];

test.beforeAll(async ({ browser }) => {
  const open = async (
    account: (typeof ACCOUNTS)[keyof typeof ACCOUNTS],
  ): Promise<Page> => {
    await repo.createUser(account);
    const context = await browser.newContext({ viewport: DESKTOP });
    contexts.push(context);
    const page = await context.newPage();
    // 每个账号整场只登录一次（发码 60 秒限频），登录后落在角色首页。
    await login(page, account.phone, "/");
    forbidDirectNavigation(page);
    return page;
  };
  requester = await open(ACCOUNTS.requester);
  workerA = await open(ACCOUNTS.workerA);
  workerB = await open(ACCOUNTS.workerB);
  operator = await open(ACCOUNTS.operator);
});

test.afterAll(async () => {
  for (const context of contexts) {
    await context.close();
  }
});

test.describe.serial("Warranty Claim 通知", () => {
  test.setTimeout(240_000);

  test("流程一：发起、接受、提交返修、确认——每步对方的通知列表恰好多一条对应文案，点击进对应详情页", async () => {
    const { job, assignmentId } = await acceptedJob(TITLE.flow1);

    // 基线：两个收通知的账号各进一次通知页（全新账号，此刻都是空状态），
    // 顺手把页面带回导航页，下一步点铃铛不是同址点击。
    await recordBaseline(workerA, WORKER_NOTIFICATIONS);
    await openWorkerAssignments(workerA);
    await recordBaseline(requester, REQUESTER_NOTIFICATIONS);
    await openRequesterJobs(requester);

    // 发起：Requester 从「My jobs」进 Job 详情发起。
    await openRequesterJob(requester, job);
    await raiseFromUi(requester, DESCRIPTION.flow1);
    // 原 Worker：+1「发起」那条，点击进 Assignment 详情。
    await expectNotice(
      workerA,
      WORKER_NOTIFICATIONS,
      EN.raised(job.title),
      `/worker/assignments/${assignmentId}`,
    );
    // zh-CN：同一条通知按元素断言完整中文文案，看完切回 en。
    await switchLang(workerA, "zh-CN", WORKER_NOTIFICATIONS);
    await expect(
      workerA
        .getByRole("listitem")
        .first()
        .getByRole("button", { name: ZH.raised(job.title) }),
    ).toHaveCount(1);
    await switchLang(workerA, "en", WORKER_NOTIFICATIONS);

    // 接受：原 Worker 从 Assignments 进详情点「Accept repair」。
    await openWorkerAssignment(workerA, assignmentId);
    await workerA
      .getByRole("button", { name: "Accept repair", exact: true })
      .click();
    await expect(
      workerA.getByRole("button", { name: "Submit repair", exact: true }),
    ).toHaveCount(1);
    // Requester：+1「接受」那条，点击进 Job 详情。
    await expectNotice(
      requester,
      REQUESTER_NOTIFICATIONS,
      EN.accepted(job.title),
      `/requester/jobs/${job.id}`,
    );

    // 提交返修：原 Worker 进详情，选 1 张返修照片（#2925 起必填；动文件
    // 控件前等 hydrate 翻面 #2642）再点「Submit repair」。
    await openWorkerAssignment(workerA, assignmentId);
    await expect(
      workerA.getByText("Take photo", { exact: true }),
    ).toBeVisible();
    await workerA
      .locator('input[name="repairPhotos"]')
      .setInputFiles([PLACEHOLDER_PHOTO]);
    await workerA
      .getByRole("button", { name: "Submit repair", exact: true })
      .click();
    await expect(
      workerA.getByText(
        "Repair submitted, waiting for the requester's review",
        { exact: true },
      ),
    ).toBeVisible();
    // Requester：+1「提交返修」那条，点击进 Job 详情。
    await expectNotice(
      requester,
      REQUESTER_NOTIFICATIONS,
      EN.repairSubmitted(job.title),
      `/requester/jobs/${job.id}`,
    );

    // 确认：Requester 进详情点「Confirm repair is done」。
    await openRequesterJob(requester, job);
    await requester
      .getByRole("button", { name: CONFIRM, exact: true })
      .click();
    await expect(
      requester.getByText("Warranty Claim closed", { exact: true }),
    ).toBeVisible();
    // 原 Worker：+1「确认关闭」那条（原 Worker 返修时发给他自己），点击进
    // Assignment 详情。
    await expectNotice(
      workerA,
      WORKER_NOTIFICATIONS,
      EN.closed(job.title),
      `/worker/assignments/${assignmentId}`,
    );
  });

  test("流程二：拒绝、Operator 另派、另派 Worker 提交、确认——Requester 收「已拒绝」「另派返修」「返修已提交」三条，确认后只有另派 Worker 收「确认关闭」并跳到返修单页，原 Worker 不收「确认关闭」、只收一条 Recovery 通知（#3516、#3664）", async () => {
    const { job, assignmentId } = await acceptedJob(TITLE.flow2);

    // workerB 的基线：整场收到的第一条是最后的「确认关闭」（另派通知只发
    // 发单方，另派 Worker 不收）。
    await recordBaseline(workerB, WORKER_NOTIFICATIONS);

    // 发起：Requester 从「My jobs」进 Job 详情发起。
    await openRequesterJob(requester, job);
    await raiseFromUi(requester, DESCRIPTION.flow2);
    const claimId = await claimIdOf(assignmentId);
    // 原 Worker：+1「发起」那条。
    await expectNotice(
      workerA,
      WORKER_NOTIFICATIONS,
      EN.raised(job.title),
      `/worker/assignments/${assignmentId}`,
    );

    // 拒绝：原 Worker 进详情点「Refuse」。
    await openWorkerAssignment(workerA, assignmentId);
    await workerA.getByRole("button", { name: "Refuse", exact: true }).click();
    await expect(
      workerA.getByText("Warranty Claim refused", { exact: true }),
    ).toBeVisible();
    // Requester：+1「拒绝」那条，点击进 Job 详情。
    await expectNotice(
      requester,
      REQUESTER_NOTIFICATIONS,
      EN.refused(job.title),
      `/requester/jobs/${job.id}`,
    );

    // Operator 另派给 workerB（另派通知只发发单方，workerB 不收）。
    await openOperatorClaim(operator, job, claimId);
    await expect(cardOf(operator, "Reassign repair")).toHaveCount(1);
    await operator.getByLabel("Worker id", { exact: true }).fill(ACCOUNTS.workerB.id);
    await operator.getByLabel("Repair fee (NZD)", { exact: true }).fill("50");
    await operator.getByRole("button", { name: "Reassign", exact: true }).click();
    await expect(cardOf(operator, "Reassigned repair")).toHaveCount(1);
    // 发单方：+1「另派返修」那条，点击进 Job 详情（验收标准 2）。
    await expectNotice(
      requester,
      REQUESTER_NOTIFICATIONS,
      EN.reassigned(job.title),
      `/requester/jobs/${job.id}`,
    );

    // zh-CN：同一条另派通知按元素断言完整中文文案（expectNotice 刚点过，
    // 条目还在列表里，最新一条就是它）。
    await switchLang(requester, "zh-CN", REQUESTER_NOTIFICATIONS);
    await expect(
      requester
        .getByRole("listitem")
        .first()
        .getByRole("button", { name: ZH.reassigned(job.title) }),
    ).toHaveCount(1);
    // 列表里不出现退款字样（ADR 0004：这条不带金额）：先断言列表存在且
    // 目标条目存在（上面已断言），再对整个列表断言不含。
    const zhList = requester.getByRole("list");
    await expect(zhList).toHaveCount(1);
    await expect(zhList.getByText(/退款|refund/i)).toHaveCount(0);
    await switchLang(requester, "en", REQUESTER_NOTIFICATIONS);
    // en 列表同样不含 refund（Recovery 文案只在原 Worker 的列表里）。
    const enList = requester.getByRole("list");
    await expect(enList).toHaveCount(1);
    await expect(enList.getByText(/退款|refund/i)).toHaveCount(0);

    // 另派 Worker：从「Assignments」的 Repairs 分组进返修单提交。
    await openWorkerRepair(workerB, claimId);
    await workerB
      .getByRole("button", { name: "Submit repair", exact: true })
      .click();
    await expect(
      workerB.getByText(
        "Submitted. Waiting for the requester to confirm the repair.",
        { exact: true },
      ),
    ).toBeVisible();
    // Requester：再 +1「提交返修」那条，点击进 Job 详情。
    await expectNotice(
      requester,
      REQUESTER_NOTIFICATIONS,
      EN.repairSubmitted(job.title),
      `/requester/jobs/${job.id}`,
    );

    // 确认：Requester 进详情点「Confirm repair is done」。
    await openRequesterJob(requester, job);
    await requester
      .getByRole("button", { name: CONFIRM, exact: true })
      .click();
    await expect(
      requester.getByText("Warranty Claim closed", { exact: true }),
    ).toBeVisible();
    // 另派 Worker：+1「确认关闭」那条，点击进返修单页。
    await expectNotice(
      workerB,
      WORKER_NOTIFICATIONS,
      EN.closed(job.title),
      `/worker/warranty-repairs/${claimId}`,
    );

    // 原 Worker：确认记 Recovery 后 +1 条 warrantyRecoveryRecorded（#3516），
    // 点击进原 Assignment 页。
    await expectNotice(
      workerA,
      WORKER_NOTIFICATIONS,
      EN.recoveryRecorded(job.title),
      `/worker/assignments/${assignmentId}`,
    );
    // 原 Worker 不收「确认关闭」：列表恰好一个（目标存在），条数只多了上面
    // 那条，「确认关闭」只有流程一那条（正面锚点）、本单的 0 条。
    await openNotifications(workerA, WORKER_NOTIFICATIONS);
    await expect(workerA.getByRole("list")).toHaveCount(1);
    await expect(workerA.getByRole("listitem")).toHaveCount(
      baselines.get(workerA)!,
    );
    await expect(
      workerA
        .getByRole("button", { name: EN.closed(TITLE.flow1) })
        .first(),
    ).toBeVisible();
    await expect(
      workerA.getByRole("button", { name: EN.closed(job.title) }),
    ).toHaveCount(0);
  });

  test("两机型 × en / zh-CN × Worker / Requester 通知列表截图（8 张）", async () => {
    for (const lang of ["en", "zh-CN"] as const) {
      for (const [page, role, url] of [
        [workerA, "worker", WORKER_NOTIFICATIONS],
        [requester, "requester", REQUESTER_NOTIFICATIONS],
      ] as const) {
        // en：先走导航到列表页（保证下一步铃铛不是同址点击），再点铃铛进
        // 通知页；zh-CN：切换语言直接落到通知页。
        if (lang === "en") {
          if (role === "worker") {
            await openWorkerAssignments(page);
          } else {
            await openRequesterJobs(page);
          }
          await openNotifications(page, url);
        } else {
          await switchLang(page, lang, url);
        }
        for (const device of DEVICES) {
          await page.setViewportSize(device.viewport);
          // 每张之前：列表可见、条目数与基线一致（≥1）。
          const list = page.getByRole("list");
          await expect(list).toBeVisible();
          await expect(list).toHaveCount(1);
          await expect(page.getByRole("listitem")).toHaveCount(
            baselines.get(page)!,
          );
          await fullPageScreenshot(
            page,
            `test-results/warranty-2852-${role}-${device.key}-${lang}.png`,
          );
        }
        // 截完立刻切回 en，不把语言偏好漏给后面的用例。
        if (lang !== "en") {
          await switchLang(page, "en", url);
        }
      }
    }
    // 还原视口：流程用例是桌面宽度。
    await workerA.setViewportSize(DESKTOP);
    await requester.setViewportSize(DESKTOP);
  });
});
