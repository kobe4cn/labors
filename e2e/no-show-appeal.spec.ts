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
import { expect, test, type Page } from "@playwright/test";

import { noShowRule } from "../app/core/no-show-rule";
import { FakeNotifier } from "../app/core/fakes";
import { PostgresDisputeStore } from "../app/db/postgres-dispute-store";
import { disputes, pool, repo } from "./support/db";
import { grab, publishE2eJob } from "./support/flow";
import { login } from "./support/login";

const WORKER_PHONE = "+64210002621";
const OPERATOR_PHONE = "+64210002622";
const JOB_TITLE = "E2E no-show appeal job";

/** 详情页 No-show 状态卡（en 界面）的标题定位。 */
function noShowCardHeading(page: Page) {
  return page.getByRole("heading", {
    name: "Marked as No-show",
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
  await expect(noShowCardHeading(page)).toHaveCount(1);
});
