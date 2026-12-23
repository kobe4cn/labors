// No-show 申诉走通（#2622，票面 e2e 验收标准 3）：Worker 抢单后被判
// No-show（把 Time Window 回拨过截止、跑一轮 noShowRule 判定，同
// no-show-cancel-scenario 的造数），任务详情页的 No-show 状态卡上有
// 申诉表单——填说明提交后显示「申诉处理中」、表单消失；Operator 打开
// Dispute 队列看到这一行、来源为「No-show appeal」。
//
// 没有 No-show 种子数据；Worker 与 Operator 都现建账号（发码 60 秒
// 限频按账号算，且判 No-show 扣 Reliability，不弄脏共享的 worker-1）。
// 结尾把申诉裁定掉（verdict 有值后队列不再列出未裁定的申诉，#2620；
// operatorId 无外键约束），不污染后续用例的队列。
import { expect, test, type Page } from "@playwright/test";

import { noShowRule } from "../app/core/no-show-rule";
import { FakeNotifier } from "../app/core/fakes";
import { PostgresDisputeStore } from "../app/db/postgres-dispute-store";
import { pool, repo } from "./support/db";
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

test("No-show 申诉：Worker 详情页提交 → 「申诉处理中」→ Operator 队列见「No-show appeal」行（#2622）", async ({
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

  // 4. 收尾：把申诉裁定掉（operatorId 无外键约束），队列不再列出这行，
  //    后续用例的队列断言不受影响。
  const resolved = await new PostgresDisputeStore(pool).resolveNoShowAppeal(
    assignment.id,
    {
      verdict: "noShowUpheld",
      operatorId: operator.id,
      at: new Date(),
    },
  );
  expect(resolved?.noShowVerdict).toBe("noShowUpheld");
});
