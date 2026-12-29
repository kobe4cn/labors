// No-show 申诉走通（#2622，票面 e2e 验收标准 3）：Worker 抢单后被判
// No-show（把 Time Window 回拨过截止、跑一轮 noShowRule 判定，同
// no-show-cancel-scenario 的造数），任务详情页的 No-show 状态卡上有
// 申诉表单——填说明提交后显示「申诉处理中」、表单消失；Operator 打开
// Dispute 队列看到这一行、来源为「No-show appeal」。
//
// 没有 No-show 种子数据；Worker 与 Operator 都现建账号（发码 60 秒
// 限频按账号算，且判 No-show 扣 Reliability，不弄脏共享的 worker-1）。
// 结尾 Operator 在 Dispute 详情页用两个 No-show 裁定选项之一把申诉裁定掉
//（#2694；verdict 有值后队列不再列出未裁定的申诉，#2620），不污染后续
// 用例的队列。
import {
  expect,
  test,
  type Locator,
  type Page,
  type TestInfo,
} from "@playwright/test";

import { noShowRule } from "../app/core/no-show-rule";
import { FakeNotifier } from "../app/core/fakes";
import { PostgresDisputeStore } from "../app/db/postgres-dispute-store";
import { advanceRefunds, disputes, marketplace, pool, repo } from "./support/db";
import { grab, publishE2eJob } from "./support/flow";
import { pngSize } from "./support/job-map";
import { login } from "./support/login";
import { switchLang } from "./support/lang";

const WORKER_PHONE = "+64210002621";
const OPERATOR_PHONE = "+64210002622";
const JOB_TITLE = "E2E no-show appeal job";

/** 状态签图标的 svg path：勾是 CheckCircle，叉是 XCircle（#2770）。 */
const CHECK_PATH = 'path[d="m9 12 2 2 4-4"]';
const CROSS_PATH = 'path[d="m15 9-6 6M9 9l6 6"]';

/** #2770 验收的两台手机与两种界面语言（写法同 no-show-reopen-detail）。 */
type Viewport = { width: number; height: number };
const DEVICES = [
  { key: "iphone15", viewport: { width: 393, height: 852 } },
  { key: "pixel8", viewport: { width: 412, height: 915 } },
] as const;
const LANGS = ["en", "zh-CN"] as const;

/** 手机视口截图（写法同 no-show-reopen-detail 的 takeShot）：按机型、
 *  语言、状态命名存进 test-results 并挂成附件，断言尺寸就是机型视口。
 *  focus 是 No-show 卡标题：小屏上它与顶部状态签（alsoVisible）能同时
 *  入镜；再深的卡内容滚进来就会把状态签挤出视口，只能二选一。 */
async function takeShot(
  testInfo: TestInfo,
  name: string,
  page: Page,
  viewport: Viewport,
  focus: Locator,
  alsoVisible: Locator[],
): Promise<void> {
  const file = testInfo.outputPath(name);
  // 先把最上面的 alsoVisible（h1 状态签）滚到可视区顶端，再确认 focus 也在
  // 视口里。只用 focus.scrollIntoViewIfNeeded() 会把卡标题滚到视口中间，
  // 状态签与卡标题之间那几张卡（Time Window 一行是否折行随当前时刻变化）
  // 稍高一点状态签就被挤出视口，截图测试随时段时过时挂（main CI 曾因此挂）。
  if (alsoVisible.length > 0) {
    // 页面滚动在内层容器里（window.scrollY 恒为 0），用 scrollIntoView
    // 让浏览器滚动最近的可滚动祖先；顶栏在容器之外，不会遮住状态签。
    await alsoVisible[0].evaluate((el) =>
      el.scrollIntoView({ block: "start", inline: "nearest" }),
    );
  }
  await focus.scrollIntoViewIfNeeded();
  for (const locator of [focus, ...alsoVisible]) {
    await expect(locator).toBeInViewport();
  }
  await page.screenshot({ path: file });
  const size = await pngSize(file);
  expect(size.width, name).toBe(viewport.width);
  expect(size.height, name).toBe(viewport.height);
  await testInfo.attach(name.replace(/\.png$/, ""), {
    path: file,
    contentType: "image/png",
  });
}

/** 详情页 h1 里的状态徽章（StatusBadge，写法同 resolved-dispute-badge-scenario）。 */
function statusBadge(page: Page) {
  return page.getByRole("heading", { level: 1 }).locator("span.rounded-full");
}

/** 详情页时间线（页面上第一个 list）各节点的标签文案（每个 li 的第一个 p）。 */
function timelineLabels(page: Page) {
  return page.getByRole("list").first().getByRole("listitem").locator("p:first-of-type");
}

/** 详情页 No-show 状态卡（en 界面）的标题定位（裁定维持 / 未申诉照旧）。 */
function noShowCardHeading(page: Page) {
  return page.getByRole("heading", {
    name: "Marked as No-show",
    exact: true,
  });
}

/** 详情页撤销后的 No-show 卡标题定位（#2769：误判成立换「已撤销」口气）。 */
function overturnedCardHeading(page: Page, lang: "en" | "zh-CN" = "en") {
  return page.getByRole("heading", {
    name: lang === "en" ? "No-show overturned" : "No-show 已撤销",
    exact: true,
  });
}

test("No-show 申诉：Worker 详情页提交 → 「申诉处理中」→ Operator 队列见「No-show appeal」行（#2622）→ 详情页只有两个 No-show 裁定选项、裁定后显示结果（#2694）", async ({
  page,
}) => {
  const job = await publishE2eJob("requester-1", JOB_TITLE);
  // 现建 Worker 抢单：判 No-show 扣 Reliability，不弄脏共享的 worker-1
  //（同 no-show-cancel-scenario 的用例）。
  const grabber = await repo.createUser({
    phone: WORKER_PHONE,
    role: "worker",
  });
  const assignment = await grab(grabber.id, job.id);
  // 挪过 No-show 截止（窗口开始 2 小时前）再跑一轮规则判定（生产里在
  // 调度进程的 advanceToNow 里跑）。
  const moved = await pool.query(
    "update jobs set time_window_start = now() - interval '2 hours', time_window_end = now() + interval '3 hours' where id = $1",
    [job.id],
  );
  expect(moved.rowCount).toBe(1);
  await noShowRule({ repo, notifier: new FakeNotifier() })(new Date());
  const judged = await repo.getAssignment(assignment.id);
  expect(judged?.status).toBe("withdrawn");
  expect(judged?.noShowAt).toBeInstanceOf(Date);

  // 1. Worker 登录直落任务详情：No-show 状态卡唯一，卡上有申诉表单
  //    （说明 textarea + 提交按钮），还没有「申诉处理中」。
  await login(page, WORKER_PHONE, `/worker/assignments/${assignment.id}`);
  await expect(noShowCardHeading(page)).toHaveCount(1);
  const statement = page.getByLabel(
    "Explain why the No-show mark is wrong (required)",
  );
  await expect(statement).toHaveCount(1);
  const appealButton = page.getByRole("button", {
    name: "Appeal (I was actually there)",
  });
  await expect(appealButton).toHaveCount(1);
  await expect(page.getByText("Appeal under review", { exact: true })).toHaveCount(
    0,
  );

  // 2. 填说明提交：回详情页显示「申诉处理中」，表单消失、状态卡还在
  //    （提交后单子仍是 withdrawn，loader 重跑换 pending）。
  await statement.fill("I arrived at 8:55 am but check-in kept failing.");
  await appealButton.click();
  await expect(page.getByText("Appeal under review", { exact: true })).toBeVisible();
  await expect(statement).toHaveCount(0);
  await expect(appealButton).toHaveCount(0);
  await expect(noShowCardHeading(page)).toHaveCount(1);

  // 3. Operator 打开 Dispute 队列：有一行 Job 标题对得上、来源是
  //    「No-show appeal」，标题链到这张单的证据页。
  const operator = await repo.createUser({
    phone: OPERATOR_PHONE,
    role: "operator",
    operatorPermission: "general",
  });
  await login(page, OPERATOR_PHONE, "/operator/disputes");
  const row = page.getByRole("row").filter({ hasText: JOB_TITLE });
  await expect(row).toHaveCount(1);
  await expect(
    row.getByRole("cell", { name: "No-show appeal", exact: true }),
  ).toBeVisible();
  // Stage 列（#3319）：表头第一列是 Stage，这一行的 Stage 单元格是
  // 「No-show」，不再是验收阶段的「Acceptance」。
  await expect(page.getByRole("columnheader").first()).toHaveText("Stage");
  const stageCell = row.getByRole("cell").first();
  await expect(stageCell).toHaveText("No-show");
  await expect(stageCell).not.toHaveText("Acceptance");
  await expect(row.getByRole("link", { name: JOB_TITLE })).toHaveAttribute(
    "href",
    `/operator/disputes/${assignment.id}`,
  );

  // 4. Operator（general）从队列点进这条 No-show 申诉（#2694）：裁决区只有
  //    「误判成立」「误判不成立」两个单选项，页面上没有其他 intent 控件
  //    （确认 / 返工 / 按比例分配等普通裁定都不出现）。先断言两个选项存在，
  //    「不出现」才不会空过。
  const ledgerBefore = await pool.query<{ n: string }>(
    "select count(*) as n from ledger_entries where job_id = $1",
    [job.id],
  );
  await row.getByRole("link", { name: JOB_TITLE }).click();
  await expect(page).toHaveURL(`/operator/disputes/${assignment.id}`);
  const overturn = page.getByRole("radio", {
    name: "Overturn the No-show (the appeal is upheld)",
    exact: true,
  });
  const uphold = page.getByRole("radio", {
    name: "Keep the No-show (the appeal is rejected)",
    exact: true,
  });
  await expect(overturn).toBeVisible();
  await expect(uphold).toBeVisible();
  const intentControls = page.locator('[name="intent"]');
  await expect(intentControls).toHaveCount(2);
  expect(
    await intentControls.evaluateAll((els) =>
      els.map((el) => (el as HTMLInputElement).value),
    ),
  ).toEqual(["noShowOverturned", "noShowUpheld"]);
  await expect(page.getByRole("radio")).toHaveCount(2);

  // 5. 选「误判成立」提交：回到本页，结案区显示裁定结果，两个单选项消失；
  //    审计恰好一条（noShowOverturned、裁定人是这位 Operator），账本分录数不变。
  //    裁定后队列不再列出这行（#2620），后续用例的队列断言不受影响。
  await overturn.check();
  await page.getByRole("button", { name: "Submit No-show ruling" }).click();
  await expect(
    page.getByText("No-show overturned (appeal upheld)", { exact: true }),
  ).toBeVisible();
  await expect(page).toHaveURL(`/operator/disputes/${assignment.id}`);
  await expect(page.getByRole("radio")).toHaveCount(0);
  const events = await pool.query<{ verdict_kind: string; operator_id: string }>(
    "select verdict_kind, operator_id from no_show_verdict_events where assignment_id = $1",
    [assignment.id],
  );
  expect(events.rows).toEqual([
    { verdict_kind: "noShowOverturned", operator_id: operator.id },
  ]);
  const ledgerAfter = await pool.query<{ n: string }>(
    "select count(*) as n from ledger_entries where job_id = $1",
    [job.id],
  );
  expect(ledgerAfter.rows[0]?.n).toBe(ledgerBefore.rows[0]?.n);
});

/**
 * 现建 Worker 抢单并判 No-show（同上一个用例的造数），返回 Assignment id。
 * 每个用例用自己的号码：发码 60 秒限频按账号算。
 */
async function judgedNoShow(phone: string, title: string): Promise<string> {
  const job = await publishE2eJob("requester-1", title);
  const grabber = await repo.createUser({ phone, role: "worker" });
  const assignment = await grab(grabber.id, job.id);
  const moved = await pool.query(
    "update jobs set time_window_start = now() - interval '2 hours', time_window_end = now() + interval '3 hours' where id = $1",
    [job.id],
  );
  expect(moved.rowCount).toBe(1);
  await noShowRule({ repo, notifier: new FakeNotifier() })(new Date());
  const judged = await repo.getAssignment(assignment.id);
  expect(judged?.noShowAt).toBeInstanceOf(Date);
  return assignment.id;
}

/** 把判定时间回拨到 7 天零 1 分钟前：申诉期刚过（#2671）。 */
async function closeAppealWindow(assignmentId: string): Promise<void> {
  const moved = await pool.query(
    "update assignments set no_show_at = now() - interval '7 days 1 minute' where id = $1",
    [assignmentId],
  );
  expect(moved.rowCount).toBe(1);
}

async function disputeCount(assignmentId: string): Promise<number> {
  const result = await pool.query<{ n: string }>(
    "select count(*) as n from disputes where assignment_id = $1",
    [assignmentId],
  );
  return Number(result.rows[0]?.n);
}

const WINDOW_CLOSED_TEXT =
  "The No-show appeal window has closed (appeals must be made within 7 days).";

test("No-show 申诉期限：判定 7 天后详情页不显示申诉表单、改显「申诉期已过」，直接 POST 申诉回 409 不写记录（#2671）", async ({
  page,
}) => {
  const assignmentId = await judgedNoShow(
    "+64210026711",
    "E2E no-show appeal expired job",
  );
  await closeAppealWindow(assignmentId);

  // 1. 详情页：No-show 卡还在，申诉表单和按钮都没有，显示说明行。
  await login(page, "+64210026711", `/worker/assignments/${assignmentId}`);
  await expect(noShowCardHeading(page)).toHaveCount(1);
  await expect(page.getByText(WINDOW_CLOSED_TEXT, { exact: true })).toBeVisible();
  await expect(
    page.getByLabel("Explain why the No-show mark is wrong (required)"),
  ).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: "Appeal (I was actually there)" }),
  ).toHaveCount(0);

  // 2. 绕过页面直接 POST 申诉：409 + 表单错误键 appealWindowClosed，不是
  //    500；不写任何 Dispute 记录。
  const response = await page.evaluate(async () => {
    const fd = new FormData();
    fd.set("intent", "raiseNoShowAppeal");
    fd.set("noShowAppealStatement", "I was there on time.");
    const r = await fetch(`${location.pathname}.data`, {
      method: "POST",
      body: fd,
    });
    return { status: r.status, body: await r.text() };
  });
  expect(response.status).toBe(409);
  expect(response.body).toContain("appealWindowClosed");
  expect(await disputeCount(assignmentId)).toBe(0);
});

test("No-show 申诉期限：页面打开时还在期限内、提交前过期，提交后表单换成「申诉期已过」，不写记录（#2671）", async ({
  page,
}) => {
  const assignmentId = await judgedNoShow(
    "+64210026712",
    "E2E no-show appeal stale page job",
  );

  // 1. 期限内打开：表单在（同 #2622）。
  await login(page, "+64210026712", `/worker/assignments/${assignmentId}`);
  const statement = page.getByLabel(
    "Explain why the No-show mark is wrong (required)",
  );
  await expect(statement).toBeVisible();
  await expect(page.getByText(WINDOW_CLOSED_TEXT, { exact: true })).toHaveCount(0);

  // 2. 页面停留期间期限关上，再提交：Core 拒绝，页面重新加载后表单消失、
  //    显示说明行；没有 Dispute 记录，也没有「申诉处理中」。
  await closeAppealWindow(assignmentId);
  await statement.fill("I arrived at 8:55 am but check-in kept failing.");
  await page.getByRole("button", { name: "Appeal (I was actually there)" }).click();
  await expect(page.getByText(WINDOW_CLOSED_TEXT, { exact: true })).toBeVisible();
  await expect(statement).toHaveCount(0);
  await expect(page.getByText("Appeal under review", { exact: true })).toHaveCount(0);
  expect(await disputeCount(assignmentId)).toBe(0);
});

test("No-show 申诉期限不影响已提的申诉；裁定撤销后扣分行换成撤销说明（#2671、#2677 验收）", async ({
  page,
}) => {
  const assignmentId = await judgedNoShow(
    "+64210026713",
    "E2E no-show appeal pending then overturned job",
  );
  const judged = await repo.getAssignment(assignmentId);
  await disputes().openNoShowAppeal(judged!.workerId, assignmentId, {
    text: "I was there on time.",
    lang: "en",
  });
  await closeAppealWindow(assignmentId);

  // 1. 已提申诉、判定超过 7 天：仍显示「申诉处理中」，没有过期说明行。
  await login(page, "+64210026713", `/worker/assignments/${assignmentId}`);
  await expect(page.getByText("Appeal under review", { exact: true })).toBeVisible();
  await expect(page.getByText(WINDOW_CLOSED_TEXT, { exact: true })).toHaveCount(0);
  await expect(page.getByText("Reliability −40", { exact: true })).toBeVisible();
  // 未裁定（#2729）：状态签仍是 No-show，时间线到 No-show 节点为止。
  await expect(statusBadge(page)).toHaveText("No-show");
  await expect(timelineLabels(page)).toHaveText(["Grabbed", "No-show"]);

  // 2. Operator 裁定撤销后：红色 −40 换成撤销说明，「申诉处理中」消失。
  const operator = await repo.createUser({
    phone: "+64210026714",
    role: "operator",
    operatorPermission: "general",
  });
  const resolved = await new PostgresDisputeStore(pool).resolveNoShowAppeal(
    assignmentId,
    { verdict: "noShowOverturned", operatorId: operator.id, at: new Date() },
  );
  expect(resolved?.noShowVerdict).toBe("noShowOverturned");
  await page.reload();
  await expect(
    page.getByText("No-show overturned, Reliability deduction refunded.", {
      exact: true,
    }),
  ).toBeVisible();
  await expect(page.getByText("Reliability −40", { exact: true })).toHaveCount(0);
  await expect(page.getByText("Appeal under review", { exact: true })).toHaveCount(0);
  // 卡标题换成「已撤销」口气（#2769）：撤销后的卡不再是「Marked as No-show」。
  await expect(overturnedCardHeading(page)).toHaveCount(1);

  // 3. #2729：状态签换成撤销文案；时间线 No-show 节点之后紧跟「申诉成立」
  //    节点（中英各一）。
  await expect(statusBadge(page)).toHaveCount(1);
  await expect(statusBadge(page)).toHaveText(
    "No-show overturned (appeal upheld)",
  );
  // 状态签图标是 CheckCircle 的勾，不是 withdrawn 的灰叉（#2769）。
  await expect(statusBadge(page).locator(CHECK_PATH)).toHaveCount(1);
  await expect(statusBadge(page).locator(CROSS_PATH)).toHaveCount(0);
  await expect(timelineLabels(page)).toHaveText([
    "Grabbed",
    "No-show",
    "Appeal upheld",
  ]);
  const detailPath = `/worker/assignments/${assignmentId}`;
  await switchLang(page, "zh-CN", detailPath);
  await expect(statusBadge(page)).toHaveText("No-show 已撤销（申诉成立）");
  await expect(statusBadge(page).locator(CHECK_PATH)).toHaveCount(1);
  await expect(statusBadge(page).locator(CROSS_PATH)).toHaveCount(0);
  // 卡标题换中文的「已撤销」口气（#2769）。
  await expect(overturnedCardHeading(page, "zh-CN")).toHaveCount(1);
  await expect(timelineLabels(page)).toHaveText([
    "已抢单",
    "已判定 No-show",
    "申诉成立",
  ]);
  await switchLang(page, "en", detailPath);
  await expect(statusBadge(page)).toHaveText(
    "No-show overturned (appeal upheld)",
  );

  // 4. #2730：「我的工单」列表里这一单的卡片状态签同样换成撤销文案
  //    （中英各断言一次）。列表卡片的状态签不在 h1 里，不能复用上面的
  //    statusBadge，按卡片链接另写定位器并先断言唯一。
  await page.goto("/worker/assignments");
  const listBadge = page
    .locator(`a[href="/worker/assignments/${assignmentId}"]`)
    .locator("span.rounded-full");
  await expect(listBadge).toHaveCount(1);
  await expect(listBadge).toHaveText("No-show overturned (appeal upheld)");
  // 列表徽章图标同详情：换成勾，不再是叉（#2769）。
  await expect(listBadge.locator(CHECK_PATH)).toHaveCount(1);
  await expect(listBadge.locator(CROSS_PATH)).toHaveCount(0);
  await switchLang(page, "zh-CN", "/worker/assignments");
  await expect(listBadge).toHaveCount(1);
  await expect(listBadge).toHaveText("No-show 已撤销（申诉成立）");
  await expect(listBadge.locator(CHECK_PATH)).toHaveCount(1);
  await expect(listBadge.locator(CROSS_PATH)).toHaveCount(0);
});

test("No-show 裁定维持：Worker 详情页状态签仍是「No-show」，时间线没有「申诉成立」节点（#2729）", async ({
  page,
}) => {
  const assignmentId = await judgedNoShow(
    "+64210027291",
    "E2E no-show appeal upheld job",
  );
  const judged = await repo.getAssignment(assignmentId);
  await disputes().openNoShowAppeal(judged!.workerId, assignmentId, {
    text: "I was there on time.",
    lang: "en",
  });
  const operator = await repo.createUser({
    phone: "+64210027292",
    role: "operator",
    operatorPermission: "general",
  });
  const resolved = await new PostgresDisputeStore(pool).resolveNoShowAppeal(
    assignmentId,
    { verdict: "noShowUpheld", operatorId: operator.id, at: new Date() },
  );
  expect(resolved?.noShowVerdict).toBe("noShowUpheld");

  await login(page, "+64210027291", `/worker/assignments/${assignmentId}`);
  await expect(noShowCardHeading(page)).toHaveCount(1);
  await expect(statusBadge(page)).toHaveCount(1);
  await expect(statusBadge(page)).toHaveText("No-show");
  // 图标仍是 XCircle 的叉，不是 CheckCircle 的勾（#2769 只改误判成立）。
  await expect(statusBadge(page).locator(CROSS_PATH)).toHaveCount(1);
  await expect(statusBadge(page).locator(CHECK_PATH)).toHaveCount(0);
  await expect(timelineLabels(page)).toHaveText(["Grabbed", "No-show"]);
  await expect(page.getByText("Appeal upheld", { exact: true })).toHaveCount(0);

  // #2730：「我的工单」列表里维持裁定的这一单，卡片状态签照旧是
  // No-show（定位器写法同上面成立场景），图标仍是叉（#2769）。
  await page.goto("/worker/assignments");
  const listBadge = page
    .locator(`a[href="/worker/assignments/${assignmentId}"]`)
    .locator("span.rounded-full");
  await expect(listBadge).toHaveCount(1);
  await expect(listBadge).toHaveText("No-show");
  await expect(listBadge.locator(CROSS_PATH)).toHaveCount(1);
  await expect(listBadge.locator(CHECK_PATH)).toHaveCount(0);
});

// 误判裁定场景 e2e（#2695，照 #2561 的 Scenario 走一遍）：Worker 被判
// No-show → 提交申诉 → Requester 取消并全额退款 → Operator 从 Dispute
// 队列进详情裁定「误判成立」→ Worker「我的」页 Reliability 明细不再有
// 这次 No-show、分数恢复；Requester 的退款金额与账本分录在裁定前后不变
//（不追回）。与上面用例 1 的差别：不在同一个 page 上换账号登录，三方
// 各开一个 browser context、各登录一次（发码 60 秒限频按账号算），Worker
// 的 page 留到裁定后重新加载。三方账号全部现建（号段 +6421002695x），
// 不弄脏共享的 worker-1 / requester-1；顺序按 #2695 指引：先申诉、再取消
// 退款、最后裁定（结束时已裁定，不污染后续用例的队列）。
const OVERTURNED_WORKER_PHONE = "+64210026951";
const OVERTURNED_REQUESTER_PHONE = "+64210026952";
const OVERTURNED_OPERATOR_PHONE = "+64210026953";
const OVERTURNED_JOB_TITLE = "E2E no-show appeal overturned job";

/** 金额在界面上的文案（Money 组件：NZ$ 加两位小数）。 */
function nzd(cents: number): string {
  return `NZ$${(cents / 100).toFixed(2)}`;
}

test("误判裁定场景：Operator 裁定误判成立后 Worker 的 Reliability 分数恢复、明细里这次 No-show 标为已撤销，Requester 退款金额与账本不变（#2695）", async ({
  browser,
}) => {
  const worker = await repo.createUser({
    phone: OVERTURNED_WORKER_PHONE,
    role: "worker",
  });
  const requester = await repo.createUser({
    phone: OVERTURNED_REQUESTER_PHONE,
    role: "requester",
  });
  await repo.createUser({
    phone: OVERTURNED_OPERATOR_PHONE,
    role: "operator",
    operatorPermission: "general",
  });
  const job = await publishE2eJob(requester.id, OVERTURNED_JOB_TITLE);
  const assignment = await grab(worker.id, job.id);

  // 判 No-show（同 judgedNoShow 的造数，但 Requester 用现建账号）：窗口
  // 开始挪到 2 小时前，跑一轮规则判定（生产里在调度进程的 advanceToNow
  // 里跑）。
  const moved = await pool.query(
    "update jobs set time_window_start = now() - interval '2 hours', time_window_end = now() + interval '3 hours' where id = $1",
    [job.id],
  );
  expect(moved.rowCount).toBe(1);
  await noShowRule({ repo, notifier: new FakeNotifier() })(new Date());
  const judged = await repo.getAssignment(assignment.id);
  expect(judged?.status).toBe("withdrawn");
  expect(judged?.noShowAt).toBeInstanceOf(Date);

  // 1. Worker 在期限内提交申诉（Core 命令；UI 提交已由上面用例 1 覆盖）：
  //    Dispute 记录恰好一条。
  await disputes().openNoShowAppeal(worker.id, assignment.id, {
    text: "I arrived at 8:55 am but check-in kept failing.",
    lang: "en",
  });
  expect(await disputeCount(assignment.id)).toBe(1);

  // 2. Requester 取消（No-show 分支：Job 价格与 Service Fee 全额退）并
  //    推进一次退款派发。本单到 Requester 的账本分录恰是两笔退款；
  //    本单全部分录（含 id、at）是裁定前后逐条比对的基准——只看到
  //    Requester 的分录会漏掉从 Requester 转出的追回分录。
  const cancelled = await marketplace().cancelJob(requester.id, job.id);
  expect(cancelled.status).toBe("cancelled");
  await advanceRefunds();
  const jobEntries = async () =>
    (await repo.listLedgerEntries()).filter((entry) => entry.jobId === job.id);
  const entriesBeforeRuling = await jobEntries();
  expect(
    entriesBeforeRuling
      .filter((entry) => entry.to === `REQUESTER:${requester.id}`)
      .map(({ from, amount, memo }) => ({ from, amount, memo })),
  ).toEqual([
    { from: `SECURED:${job.id}`, amount: 12000, memo: "Refund Secured Amount" },
    { from: "FEE", amount: 600, memo: "Refund Service Fee" },
    // 退 Service Fee 时一并退支付手续费（#2967，ADR 0033 §6）：370。
    { from: "PAYMENT_FEE", amount: 370, memo: "Refund Payment Fee" },
  ]);

  const requesterContext = await browser.newContext({
    baseURL: process.env.E2E_BASE_URL,
  });
  const workerContext = await browser.newContext({
    baseURL: process.env.E2E_BASE_URL,
  });
  const operatorContext = await browser.newContext({
    baseURL: process.env.E2E_BASE_URL,
  });
  const requesterPage = await requesterContext.newPage();
  const workerPage = await workerContext.newPage();
  const operatorPage = await operatorContext.newPage();
  try {
    // 3. 裁定前 Requester 详情页：Refunded 卡的 Job price / Service Fee
    //    两行金额（退款已在取消时全额记账，裁定不动钱）。
    await login(
      requesterPage,
      OVERTURNED_REQUESTER_PHONE,
      `/requester/jobs/${job.id}`,
    );
    const refundedHeading = requesterPage.getByRole("heading", {
      name: "Refunded",
      exact: true,
    });
    await expect(refundedHeading).toHaveCount(1);
    const refundedCard = refundedHeading.locator("..");
    const jobPriceRow = refundedCard
      .getByText("Job price", { exact: true })
      .locator("..");
    const serviceFeeRow = refundedCard
      .getByText("Service Fee", { exact: true })
      .locator("..");
    await expect(jobPriceRow).toContainText(nzd(12000));
    await expect(serviceFeeRow).toContainText(nzd(600));

    // 4. 裁定前 Worker「我的」页：Reliability 卡唯一，分数 60（100 − 40），
    //    含「No-show」的明细恰好一条。分数与「Minimum score to grab」的
    //    阈值同是 60，必须按 dt 取 dd 断言，不能对整卡搜「60」。
    await login(workerPage, OVERTURNED_WORKER_PHONE, "/worker/me");
    const reliabilityCard = workerPage
      .getByRole("heading", { level: 2, name: "Reliability", exact: true })
      .locator("..");
    await expect(reliabilityCard).toHaveCount(1);
    const score = reliabilityCard.locator(
      'div:has(> dt:text-is("Reliability score")) > dd',
    );
    await expect(score).toHaveText("60");
    const noShowRows = reliabilityCard
      .locator("li")
      .filter({ hasText: "No-show" });
    await expect(noShowRows).toHaveCount(1);

    // 5. Operator（general）从队列进这条 No-show 申诉详情：只有「误判
    //    成立」「误判不成立」两个裁定选项；选「误判成立」提交后「Ruling」
    //    显示结果、选项消失。
    await login(operatorPage, OVERTURNED_OPERATOR_PHONE, "/operator/disputes");
    const row = operatorPage
      .getByRole("row")
      .filter({ hasText: OVERTURNED_JOB_TITLE });
    await expect(row).toHaveCount(1);
    await expect(
      row.getByRole("cell", { name: "No-show appeal", exact: true }),
    ).toBeVisible();
    await row.getByRole("link", { name: OVERTURNED_JOB_TITLE }).click();
    await expect(operatorPage).toHaveURL(`/operator/disputes/${assignment.id}`);
    const overturn = operatorPage.getByRole("radio", {
      name: "Overturn the No-show (the appeal is upheld)",
      exact: true,
    });
    const keep = operatorPage.getByRole("radio", {
      name: "Keep the No-show (the appeal is rejected)",
      exact: true,
    });
    await expect(overturn).toBeVisible();
    await expect(keep).toBeVisible();
    await expect(operatorPage.locator('[name="intent"]')).toHaveCount(2);
    await overturn.check();
    await operatorPage
      .getByRole("button", { name: "Submit No-show ruling" })
      .click();
    await expect(
      operatorPage.getByText("No-show overturned (appeal upheld)", {
        exact: true,
      }),
    ).toBeVisible();
    await expect(operatorPage).toHaveURL(`/operator/disputes/${assignment.id}`);
    await expect(operatorPage.getByRole("radio")).toHaveCount(0);

    // 6. 裁定后同一 Worker page 重新打开「我的」页：分数恢复 100；这次
    //    No-show 仍是恰好 1 条明细，但标为已撤销、已还 40 分，不再显示
    //    −40（#3311 起工人可见已撤销扣分，取代 #2695 的「明细 0 条」），
    //    所以也没有「No deductions yet.」。
    await workerPage.goto("/worker/me");
    await expect(score).toHaveText("100");
    await expect(noShowRows).toHaveCount(1);
    await expect(noShowRows).toContainText("Overturned, 40 points refunded");
    await expect(noShowRows).not.toContainText("−40");
    await expect(
      reliabilityCard.getByText("No deductions yet.", { exact: true }),
    ).toHaveCount(0);

    // 7. 裁定后 Requester 详情页刷新：两行金额不变，本单全部账本分录
    //    与裁定前逐条相同（条数相同）——误判裁定不动钱、不追回退款。
    await requesterPage.reload();
    await expect(refundedHeading).toHaveCount(1);
    await expect(jobPriceRow).toContainText(nzd(12000));
    await expect(serviceFeeRow).toContainText(nzd(600));
    expect(await jobEntries()).toEqual(entriesBeforeRuling);

    // 8. Requester 详情页撤销卡（#2734）：Job 已取消，状态签照旧是
    //    「Cancelled」（#2734 的 sandcastle:decided 选 A）；No-show 卡
    //    换成撤销卡——标记、裁定时间与时间线（No-show → Appeal
    //    upheld），没有取消 / 重新放出按钮，也没有「等待运营裁决」。
    await expect(statusBadge(requesterPage)).toHaveText("Cancelled");
    const requesterNoShowCard = requesterPage
      .getByRole("heading", {
        name: "Worker marked as No-show",
        exact: true,
      })
      .locator("..");
    await expect(requesterNoShowCard).toHaveCount(1);
    await expect(
      requesterNoShowCard.getByText("No-show overturned (appeal upheld)", {
        exact: true,
      }),
    ).toBeVisible();
    await expect(
      requesterNoShowCard.getByText("Overturned at", { exact: true }),
    ).toBeVisible();
    const requesterTimelineNodes = requesterNoShowCard
      .getByRole("listitem")
      .locator("p:first-of-type");
    await expect(requesterTimelineNodes).toHaveText([
      "No-show",
      "Appeal upheld",
    ]);
    await expect(requesterNoShowCard.getByRole("button")).toHaveCount(0);
    await expect(
      requesterPage.getByText("Waiting for the Operator's decision", {
        exact: true,
      }),
    ).toHaveCount(0);
  } finally {
    await requesterContext.close();
    await workerContext.close();
    await operatorContext.close();
  }
});

// Operator Job 详情的 No-show 区块（#2735，票面 Browser check）：误判成立
// 那单标记是撤销文案、时间线在 No-show 节点后有「申诉成立」（中英各一）；
// 维持那单标记是「No-show」、没有「申诉成立」；没有 No-show 的 Job 不渲染
// 区块。No-show 单同上面的 judgedNoShow 造数，账号全部现建（号段
// +6421002735x），不弄脏共享账号；结束时申诉都已裁定，不污染队列。
/** Operator Job 详情里标题为「No-show」的区块（Card：h2 的父元素）。 */
function operatorNoShowSection(page: Page) {
  return page
    .getByRole("heading", { level: 2, name: "No-show", exact: true })
    .locator("..");
}

test("Operator Job 详情 No-show 区块：误判成立显示撤销标记与「申诉成立」节点（中英），维持只有 No-show，无 No-show 的 Job 不渲染（#2735）", async ({
  page,
}) => {
  const operator = await repo.createUser({
    phone: "+64210027350",
    role: "operator",
    operatorPermission: "general",
  });
  const store = new PostgresDisputeStore(pool);
  /** 判 No-show → Worker 提申诉 → Operator 裁定，返回 Job id。 */
  async function ruledNoShowJob(
    phone: string,
    title: string,
    verdict: "noShowOverturned" | "noShowUpheld",
  ): Promise<string> {
    const assignmentId = await judgedNoShow(phone, title);
    const judged = await repo.getAssignment(assignmentId);
    await disputes().openNoShowAppeal(judged!.workerId, assignmentId, {
      text: "I was there on time.",
      lang: "en",
    });
    const resolved = await store.resolveNoShowAppeal(assignmentId, {
      verdict,
      operatorId: operator.id,
      at: new Date(),
    });
    expect(resolved?.noShowVerdict).toBe(verdict);
    return judged!.jobId;
  }
  const overturnedJobId = await ruledNoShowJob(
    "+64210027351",
    "E2E operator no-show overturned job",
    "noShowOverturned",
  );
  const upheldJobId = await ruledNoShowJob(
    "+64210027352",
    "E2E operator no-show upheld job",
    "noShowUpheld",
  );
  // 没有 No-show 的对照单：现建 Worker 抢单，页面有「当前 Worker」区块。
  const plainJob = await publishE2eJob(
    "requester-1",
    "E2E operator no no-show job",
  );
  const plainWorker = await repo.createUser({
    phone: "+64210027353",
    role: "worker",
  });
  await grab(plainWorker.id, plainJob.id);

  // 1. 误判成立（en）：区块唯一，标记是撤销文案，时间线 No-show → Appeal
  //    upheld，「申诉成立」节点带裁定时间（第二个 p 非空）。
  const overturnedPath = `/operator/jobs/${overturnedJobId}`;
  await login(page, "+64210027350", overturnedPath);
  const section = operatorNoShowSection(page);
  await expect(section).toHaveCount(1);
  await expect(section.locator("span.rounded-full")).toHaveText(
    "No-show overturned (appeal upheld)",
  );
  const nodes = section.getByRole("listitem");
  await expect(nodes.locator("p:first-of-type")).toHaveText([
    "No-show",
    "Appeal upheld",
  ]);
  await expect(nodes.nth(1).locator("p").nth(1)).not.toBeEmpty();

  // 2. 切到 zh-CN：标记与节点换中文。
  await switchLang(page, "zh-CN", overturnedPath);
  await expect(section.locator("span.rounded-full")).toHaveText(
    "No-show 已撤销（申诉成立）",
  );
  await expect(nodes.locator("p:first-of-type")).toHaveText([
    "已判定 No-show",
    "申诉成立",
  ]);
  await switchLang(page, "en", overturnedPath);
  await expect(section.locator("span.rounded-full")).toHaveText(
    "No-show overturned (appeal upheld)",
  );

  // 3. 维持裁定：区块唯一，标记「No-show」，时间线只有 No-show 节点。
  await page.goto(`/operator/jobs/${upheldJobId}`);
  await expect(section).toHaveCount(1);
  await expect(section.locator("span.rounded-full")).toHaveText("No-show");
  await expect(nodes.locator("p:first-of-type")).toHaveText(["No-show"]);
  await expect(page.getByText("Appeal upheld", { exact: true })).toHaveCount(0);

  // 4. 没有 No-show 的 Job：先确认页面已渲染（「当前 Worker」区块在），
  //    再断言没有 No-show 区块。
  await page.goto(`/operator/jobs/${plainJob.id}`);
  await expect(
    page.getByRole("heading", { level: 2, name: "Current worker", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("heading", { level: 2, name: "No-show", exact: true }),
  ).toHaveCount(0);
});

// Requester 详情页撤销卡（#2734 票面 Browser check，#2770 打磨）：Job 仍是
// grabbed 时误判成立，No-show 卡标题换成「已撤销」口气（zh「No-show 判定
// 已撤销」/ en「No-show overturned」），状态签与卡片标记都是撤销文案（中英
// 各一）且状态签图标是 CheckCircle 的勾（不再是 withdrawn 的灰叉），卡片
// 只有裁定时间一行与时间线（No-show → 申诉成立），没有「取消并全额退款」/
// 「重新放出」按钮和自动取消时限；裁定维持那单标题与状态签照旧（标题仍是
// 「工人已被判定 No-show（未到场）」、状态签仍是「No-show（未到场）」）、
// 没有「申诉成立」节点。两种裁定都不出现普通 Dispute 的「等待运营裁决」。
// 截图（#2770 验收）：误判成立与裁定维持各一，iPhone 15 / Pixel 8 ×
// en / zh-CN 共 8 张（写法同 no-show-reopen-detail 的 takeShot，
// storageState 换视口），挂成附件供 PR 的 Browser check 引用。
// 账号全部现建（号段 +6421002734x；发码 60 秒限频按账号算，Requester
// 只登录一次、两单都发在它名下）。
test("Requester 详情：Job 仍 grabbed 时误判成立显示撤销标题、撤销状态签、撤销卡与「申诉成立」节点，裁定维持照旧（#2734 #2770）", async ({
  page,
  browser,
}, testInfo) => {
  const requesterPhone = "+64210027341";
  const requester = await repo.createUser({
    phone: requesterPhone,
    role: "requester",
  });
  const operator = await repo.createUser({
    phone: "+64210027342",
    role: "operator",
    operatorPermission: "general",
  });
  const overturnedWorker = await repo.createUser({
    phone: "+64210027343",
    role: "worker",
  });
  const upheldWorker = await repo.createUser({
    phone: "+64210027344",
    role: "worker",
  });
  const overturnedJob = await publishE2eJob(
    requester.id,
    "E2E requester no-show overturned job",
  );
  const upheldJob = await publishE2eJob(
    requester.id,
    "E2E requester no-show upheld job",
  );
  const overturnedAssignment = await grab(overturnedWorker.id, overturnedJob.id);
  const upheldAssignment = await grab(upheldWorker.id, upheldJob.id);
  const moved = await pool.query(
    "update jobs set time_window_start = now() - interval '2 hours', time_window_end = now() + interval '3 hours' where id = any($1)",
    [[overturnedJob.id, upheldJob.id]],
  );
  expect(moved.rowCount).toBe(2);
  await noShowRule({ repo, notifier: new FakeNotifier() })(new Date());
  const store = new PostgresDisputeStore(pool);
  for (const [worker, assignment, verdict] of [
    [overturnedWorker, overturnedAssignment, "noShowOverturned"],
    [upheldWorker, upheldAssignment, "noShowUpheld"],
  ] as const) {
    const judged = await repo.getAssignment(assignment.id);
    expect(judged?.noShowAt).toBeInstanceOf(Date);
    await disputes().openNoShowAppeal(worker.id, assignment.id, {
      text: "I was there on time.",
      lang: "en",
    });
    const resolved = await store.resolveNoShowAppeal(assignment.id, {
      verdict,
      operatorId: operator.id,
      at: new Date(),
    });
    expect(resolved?.noShowVerdict).toBe(verdict);
  }

  const card = (heading: string) =>
    page.getByRole("heading", { name: heading, exact: true }).locator("..");
  const cardTimeline = (heading: string) =>
    card(heading).getByRole("listitem").locator("p:first-of-type");

  // 1. 误判成立（en）：卡标题换成「已撤销」口气（#2770），状态签与卡片
  //    标记都是撤销文案且状态签图标是勾，卡片有裁定时间一行与
  //    No-show → Appeal upheld 时间线，没有按钮、没有自动取消时限。
  const overturnedPath = `/requester/jobs/${overturnedJob.id}`;
  await login(page, requesterPhone, overturnedPath);
  const enHeading = "No-show overturned";
  await expect(card(enHeading)).toHaveCount(1);
  await expect(statusBadge(page)).toHaveText(
    "No-show overturned (appeal upheld)",
  );
  // 状态签图标是 CheckCircle 的勾，不是 withdrawn 的灰叉（#2770）。
  await expect(statusBadge(page).locator(CHECK_PATH)).toHaveCount(1);
  await expect(statusBadge(page).locator(CROSS_PATH)).toHaveCount(0);
  await expect(
    card(enHeading).getByText("No-show overturned (appeal upheld)", {
      exact: true,
    }),
  ).toBeVisible();
  await expect(
    card(enHeading).getByText("Overturned at", { exact: true }),
  ).toBeVisible();
  await expect(cardTimeline(enHeading)).toHaveText(["No-show", "Appeal upheld"]);
  await expect(card(enHeading).getByRole("button")).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: "Cancel and refund in full" }),
  ).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Re-release to other workers" })).toHaveCount(0);
  await expect(
    page.getByText("Waiting for the Operator's decision", { exact: true }),
  ).toHaveCount(0);

  // 2. 切 zh-CN：卡标题换成「No-show 判定已撤销」（#2770），状态签、卡片
  //    标记与时间线节点换成中文且状态签图标是勾；没有取消并全额退款 /
  //    重新放出按钮、没有自动取消时限、没有「等待运营裁决」。
  await switchLang(page, "zh-CN", overturnedPath);
  const zhOverturnedHeading = "No-show 判定已撤销";
  await expect(card(zhOverturnedHeading)).toHaveCount(1);
  await expect(statusBadge(page)).toHaveText("No-show 已撤销（申诉成立）");
  await expect(statusBadge(page).locator(CHECK_PATH)).toHaveCount(1);
  await expect(statusBadge(page).locator(CROSS_PATH)).toHaveCount(0);
  await expect(
    card(zhOverturnedHeading).getByText("No-show 已撤销（申诉成立）", {
      exact: true,
    }),
  ).toBeVisible();
  await expect(
    card(zhOverturnedHeading).getByText("撤销时间", { exact: true }),
  ).toBeVisible();
  await expect(cardTimeline(zhOverturnedHeading)).toHaveText([
    "No-show",
    "申诉成立",
  ]);
  await expect(card(zhOverturnedHeading).getByRole("button")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "取消并全额退款" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "重新放出" })).toHaveCount(0);
  await expect(page.getByText("自动取消时限", { exact: true })).toHaveCount(0);
  await expect(page.getByText("等待运营裁决", { exact: true })).toHaveCount(0);

  // 3. 裁定维持（zh-CN）：标题与状态签照旧（#2770 的反例），完整卡照旧
  //    （有取消并全额退款按钮），状态签图标仍是叉，没有「申诉成立」节点，
  //    也没有「等待运营裁决」。
  const upheldPath = `/requester/jobs/${upheldJob.id}`;
  const zhHeading = "工人已被判定 No-show（未到场）";
  await page.goto(upheldPath);
  await expect(card(zhHeading)).toHaveCount(1);
  await expect(statusBadge(page)).toHaveText("No-show（未到场）");
  await expect(statusBadge(page).locator(CROSS_PATH)).toHaveCount(1);
  await expect(statusBadge(page).locator(CHECK_PATH)).toHaveCount(0);
  await expect(
    card(zhHeading).getByRole("button", { name: "取消并全额退款" }),
  ).toBeVisible();
  await expect(page.getByText("申诉成立", { exact: true })).toHaveCount(0);
  await expect(page.getByText("等待运营裁决", { exact: true })).toHaveCount(0);
  await switchLang(page, "en", upheldPath);
  await expect(statusBadge(page)).toHaveText("No-show");
  await expect(statusBadge(page).locator(CROSS_PATH)).toHaveCount(1);
  await expect(statusBadge(page).locator(CHECK_PATH)).toHaveCount(0);

  // 4. 截图（#2770 验收）：误判成立、裁定维持各一，iPhone 15 / Pixel 8 ×
  //    en / zh-CN 共 8 张。已登录的会话存成 storageState，按机型新建
  //    context（写法同 no-show-reopen-detail）；语言每次显式切（同一
  //    Requester 的 users.lang 是共享的）。
  const requesterState = await page.context().storageState();
  const cardTitle = {
    en: (overturned: boolean) =>
      overturned ? "No-show overturned" : "Worker marked as No-show",
    "zh-CN": (overturned: boolean) =>
      overturned ? "No-show 判定已撤销" : "工人已被判定 No-show（未到场）",
  } as const;
  for (const device of DEVICES) {
    for (const lang of LANGS) {
      const context = await browser.newContext({
        viewport: device.viewport,
        storageState: requesterState,
      });
      try {
        const shotPage = await context.newPage();
        // 误判成立：No-show 卡标题与勾图标状态签都在视口里。
        await shotPage.goto(overturnedPath);
        await switchLang(shotPage, lang, overturnedPath);
        const overturnedHeading = shotPage.getByRole("heading", {
          name: cardTitle[lang](true),
          exact: true,
        });
        await expect(overturnedHeading).toHaveCount(1);
        await expect(statusBadge(shotPage).locator(CHECK_PATH)).toHaveCount(1);
        await takeShot(
          testInfo,
          `nsoa-2770-${device.key}-${lang}-overturned.png`,
          shotPage,
          device.viewport,
          overturnedHeading,
          [statusBadge(shotPage)],
        );
        // 裁定维持：旧标题与叉图标状态签。
        await shotPage.goto(upheldPath);
        const upheldHeading = shotPage.getByRole("heading", {
          name: cardTitle[lang](false),
          exact: true,
        });
        await expect(upheldHeading).toHaveCount(1);
        await expect(statusBadge(shotPage).locator(CROSS_PATH)).toHaveCount(1);
        await takeShot(
          testInfo,
          `nsoa-2770-${device.key}-${lang}-upheld.png`,
          shotPage,
          device.viewport,
          upheldHeading,
          [statusBadge(shotPage)],
        );
      } finally {
        await context.close();
      }
    }
  }
});

// Worker 详情与「我的工单」列表（#2769 验收）：误判成立那单卡标题换成
// 「No-show 已撤销」/ en「No-show overturned」，标题旁状态签与列表卡片
// 状态签的色调图标换成 disputeResolved（neutral + CheckCircle 的勾，
// 文案不变）；裁定维持那单照旧（标题「已判定 No-show」、灰叉状态签）。
// 截图：误判成立与裁定维持各一，iPhone 15 / Pixel 8 × en / zh-CN 共 8
// 张（写法同上面 #2770 的 Requester 截图，storageState 换视口），挂成
// 附件供 PR 的 Browser check 引用。账号全部现建（号段 +6421002769x，
// 两单归同一个 Worker，列表页能同时看到两种状态签）。
test("Worker 详情与列表：误判成立显示撤销标题与勾状态签，裁定维持照旧（#2769）", async ({
  page,
  browser,
}, testInfo) => {
  const workerPhone = "+64210027691";
  const worker = await repo.createUser({ phone: workerPhone, role: "worker" });
  const operator = await repo.createUser({
    phone: "+64210027693",
    role: "operator",
    operatorPermission: "general",
  });
  const overturnedJob = await publishE2eJob(
    "requester-1",
    "E2E worker no-show overturned job",
  );
  const upheldJob = await publishE2eJob(
    "requester-1",
    "E2E worker no-show upheld job",
  );
  const overturnedAssignment = await grab(worker.id, overturnedJob.id);
  const upheldAssignment = await grab(worker.id, upheldJob.id);
  const moved = await pool.query(
    "update jobs set time_window_start = now() - interval '2 hours', time_window_end = now() + interval '3 hours' where id = any($1)",
    [[overturnedJob.id, upheldJob.id]],
  );
  expect(moved.rowCount).toBe(2);
  await noShowRule({ repo, notifier: new FakeNotifier() })(new Date());
  const store = new PostgresDisputeStore(pool);
  for (const [assignment, verdict] of [
    [overturnedAssignment, "noShowOverturned"],
    [upheldAssignment, "noShowUpheld"],
  ] as const) {
    const judged = await repo.getAssignment(assignment.id);
    expect(judged?.noShowAt).toBeInstanceOf(Date);
    await disputes().openNoShowAppeal(worker.id, assignment.id, {
      text: "I was there on time.",
      lang: "en",
    });
    const resolved = await store.resolveNoShowAppeal(assignment.id, {
      verdict,
      operatorId: operator.id,
      at: new Date(),
    });
    expect(resolved?.noShowVerdict).toBe(verdict);
  }

  const listBadge = (assignmentId: string) =>
    page
      .locator(`a[href="/worker/assignments/${assignmentId}"]`)
      .locator("span.rounded-full");

  // 1. 误判成立（en）：卡标题「No-show overturned」，状态签撤销文案 +
  //    勾图标，卡片有撤销说明行，时间线 No-show → Appeal upheld。
  const overturnedPath = `/worker/assignments/${overturnedAssignment.id}`;
  await login(page, workerPhone, overturnedPath);
  await expect(overturnedCardHeading(page)).toHaveCount(1);
  await expect(statusBadge(page)).toHaveText(
    "No-show overturned (appeal upheld)",
  );
  await expect(statusBadge(page).locator(CHECK_PATH)).toHaveCount(1);
  await expect(statusBadge(page).locator(CROSS_PATH)).toHaveCount(0);
  await expect(
    page.getByText("No-show overturned, Reliability deduction refunded.", {
      exact: true,
    }),
  ).toBeVisible();
  await expect(timelineLabels(page)).toHaveText([
    "Grabbed",
    "No-show",
    "Appeal upheld",
  ]);

  // 2. 切 zh-CN：卡标题「No-show 已撤销」，状态签与时间线换中文，图标仍是勾。
  await switchLang(page, "zh-CN", overturnedPath);
  await expect(overturnedCardHeading(page, "zh-CN")).toHaveCount(1);
  await expect(statusBadge(page)).toHaveText("No-show 已撤销（申诉成立）");
  await expect(statusBadge(page).locator(CHECK_PATH)).toHaveCount(1);
  await expect(statusBadge(page).locator(CROSS_PATH)).toHaveCount(0);
  await expect(timelineLabels(page)).toHaveText([
    "已抢单",
    "已判定 No-show",
    "申诉成立",
  ]);

  // 3. 裁定维持（zh-CN，上一段切过语言）：标题与状态签照旧（#2769 的
  //    反例），图标仍是叉。
  const upheldPath = `/worker/assignments/${upheldAssignment.id}`;
  await page.goto(upheldPath);
  await expect(page.getByRole("heading", { name: "已判定 No-show", exact: true })).toHaveCount(1);
  await expect(statusBadge(page)).toHaveText("No-show");
  await expect(statusBadge(page).locator(CROSS_PATH)).toHaveCount(1);
  await expect(statusBadge(page).locator(CHECK_PATH)).toHaveCount(0);
  await switchLang(page, "en", upheldPath);
  await expect(noShowCardHeading(page)).toHaveCount(1);
  await expect(statusBadge(page)).toHaveText("No-show");
  await expect(statusBadge(page).locator(CROSS_PATH)).toHaveCount(1);
  await expect(statusBadge(page).locator(CHECK_PATH)).toHaveCount(0);

  // 4. 「我的工单」列表：误判成立那行勾 + 撤销文案，维持那行叉 +
  //    No-show（中英各断言一次；两单归同一个 Worker，同一页都能看到）。
  await page.goto("/worker/assignments");
  const overturnedListBadge = listBadge(overturnedAssignment.id);
  const upheldListBadge = listBadge(upheldAssignment.id);
  await expect(overturnedListBadge).toHaveCount(1);
  await expect(overturnedListBadge).toHaveText(
    "No-show overturned (appeal upheld)",
  );
  await expect(overturnedListBadge.locator(CHECK_PATH)).toHaveCount(1);
  await expect(overturnedListBadge.locator(CROSS_PATH)).toHaveCount(0);
  await expect(upheldListBadge).toHaveCount(1);
  await expect(upheldListBadge).toHaveText("No-show");
  await expect(upheldListBadge.locator(CROSS_PATH)).toHaveCount(1);
  await expect(upheldListBadge.locator(CHECK_PATH)).toHaveCount(0);
  await switchLang(page, "zh-CN", "/worker/assignments");
  await expect(overturnedListBadge).toHaveText("No-show 已撤销（申诉成立）");
  await expect(overturnedListBadge.locator(CHECK_PATH)).toHaveCount(1);
  await expect(upheldListBadge).toHaveText("No-show");
  await expect(upheldListBadge.locator(CROSS_PATH)).toHaveCount(1);

  // 5. 截图（#2769 验收）：误判成立、裁定维持各一，iPhone 15 / Pixel 8 ×
  //    en / zh-CN 共 8 张。已登录的会话存成 storageState，按机型新建
  //    context；语言每次显式切（同一 Worker 的 users.lang 是共享的）。
  const workerState = await page.context().storageState();
  const overturnedTitle = {
    en: "No-show overturned",
    "zh-CN": "No-show 已撤销",
  } as const;
  const upheldTitle = {
    en: "Marked as No-show",
    "zh-CN": "已判定 No-show",
  } as const;
  for (const device of DEVICES) {
    for (const lang of LANGS) {
      const context = await browser.newContext({
        viewport: device.viewport,
        storageState: workerState,
      });
      try {
        const shotPage = await context.newPage();
        // 误判成立：No-show 卡标题与勾图标状态签都在视口里。
        await shotPage.goto(overturnedPath);
        await switchLang(shotPage, lang, overturnedPath);
        const overturnedHeading = overturnedCardHeading(shotPage, lang);
        await expect(overturnedHeading).toHaveCount(1);
        await expect(statusBadge(shotPage).locator(CHECK_PATH)).toHaveCount(1);
        await takeShot(
          testInfo,
          `nsoa-2769-${device.key}-${lang}-overturned.png`,
          shotPage,
          device.viewport,
          overturnedHeading,
          [statusBadge(shotPage)],
        );
        // 裁定维持：旧标题与叉图标状态签。
        await shotPage.goto(upheldPath);
        const upheldHeading = shotPage.getByRole("heading", {
          name: upheldTitle[lang],
          exact: true,
        });
        await expect(upheldHeading).toHaveCount(1);
        await expect(statusBadge(shotPage).locator(CROSS_PATH)).toHaveCount(1);
        await takeShot(
          testInfo,
          `nsoa-2769-${device.key}-${lang}-upheld.png`,
          shotPage,
          device.viewport,
          upheldHeading,
          [statusBadge(shotPage)],
        );
      } finally {
        await context.close();
      }
    }
  }
});
