// 主链路 e2e 场景（#194，1/3）：跑在生产构建 + 临时库上，由 npm run e2e
// （e2e/run.ts）编排。serial：步骤之间共享同一个临时库与登录态，必须按
// 顺序走。本票只放第一步「Requester 登录」，发布 Job、Grab 等由子票补。
import { expect, test } from "@playwright/test";

import { login } from "./support/login";

test.describe.serial("主链路", () => {
  test("Requester 登录：未登录跳登录页，登录后看到「我的工单」空状态", async ({
    page,
  }) => {
    // 未登录：requireRole 跳 /login?redirectTo=%2Frequester%2Fjobs。
    await page.goto("/requester/jobs");
    await expect(page).toHaveURL(/\/login\?redirectTo=%2Frequester%2Fjobs$/);

    await login(page, "+64210000001", "/requester/jobs");

    await expect(page).toHaveURL(/\/requester\/jobs$/);
    await expect(page.getByRole("heading", { name: "My jobs" })).toBeVisible();
    await expect(page.getByText("No jobs yet")).toBeVisible();
  });
});
