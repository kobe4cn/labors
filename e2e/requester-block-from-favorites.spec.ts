// 收藏页拉黑的 e2e（#3311）：收藏行的「Block」按钮点完之后行还在（最近
// Job 不变）、类型变 Block、Block 按钮不再出现（后写覆盖原标记，收藏随
// 之消失），Remove 仍在。单测（app/routes/requester.workers.test.ts）已
// 覆盖 action 契约（302 / 409 / 403 / 400），这里走真实浏览器提交补验收
// 标准的 e2e 载体。造数据同 requester-tables-mobile：新建 Worker 给
// requester-1 做一张个人单再收藏，名单行才带 jobId（链接与按钮都在）。
// 共用库：标题与号码本场独一；收尾留下的 block 标记不影响别的用例——
// 动这个页面的只有 main-flow（按字母序先跑、收尾清标记）与
// requester-tables-mobile（按标题过滤）。
import { expect, test } from "@playwright/test";

import { repo } from "./support/db";
import { grab, publishE2eJob } from "./support/flow";
import { switchLang } from "./support/lang";
import { loginSoon } from "./support/login";

const REQUESTER_PHONE = "+64210000001";
const BLOCK_JOB_TITLE = "E2E block from favorites job 3311";
const WORKER_PHONE = "+64210003311";

test("收藏行可直接拉黑：点击后行变 Block、收藏消失、按钮不再出现（#3311）", async ({
  page,
}) => {
  const worker = await repo.createUser({
    phone: WORKER_PHONE,
    role: "worker",
  });
  const job = await publishE2eJob("requester-1", BLOCK_JOB_TITLE);
  await grab(worker.id, job.id);
  await repo.setRequesterMark("requester-1", worker.id, "favorite");

  await loginSoon(page, REQUESTER_PHONE, "/requester/workers");
  // 钉住 en：共用库里别的用例可能改过 requester-1 的界面语言。
  await switchLang(page, "en", "/requester/workers");
  await expect(
    page.getByRole("heading", { level: 1, name: "Favorites & blocks" }),
  ).toBeVisible();

  // 收藏行：类型 Favorite，Remove 与 Block 两个按钮都在（拉黑只给收藏行）。
  // 类型一律按格子断言：hasText 对字符串大小写不敏感，行里的标题
  // 「...favorites...」会让 hasText("Favorite") 永远误中。
  const row = page.locator("tbody tr").filter({ hasText: BLOCK_JOB_TITLE });
  await expect(row).toHaveCount(1);
  await expect(
    row.getByRole("cell", { name: "Favorite", exact: true }),
  ).toBeVisible();
  await expect(row.getByRole("button", { name: "Remove" })).toBeVisible();
  const block = row.getByRole("button", { name: "Block", exact: true });
  await expect(block).toBeVisible();

  // 拉黑：action redirect 回本页、loader 重跑——行还在、类型变 Block、
  // Block 按钮消失（拉黑行本来就是拉黑）、Remove 仍在（撤销入口不因
  // 类型变化消失）。
  await block.click();
  await expect(page).toHaveURL(/\/requester\/workers$/);
  await expect(row).toHaveCount(1);
  await expect(
    row.getByRole("cell", { name: "Block", exact: true }),
  ).toBeVisible();
  await expect(
    row.getByRole("cell", { name: "Favorite", exact: true }),
  ).toHaveCount(0);
  await expect(
    row.getByRole("button", { name: "Block", exact: true }),
  ).toHaveCount(0);
  await expect(row.getByRole("button", { name: "Remove" })).toBeVisible();
});
