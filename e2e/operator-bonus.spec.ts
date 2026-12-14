// Operator 打款页发放 Additional Bonus 表单（#1020 拆 3/3，#1223）的
// 浏览器验收。e2e 用生产构建：发放分支不依赖支付网关。账本结果在测试
// 进程里直查同一个库（BONUS → PAYABLE:worker-1）。
// 财务用例合并在一个 test 里：发码有 60 秒限频，同账号整场只登录一次。
// 账号来自 seed（operator-1 finance / operator-2 general）。
import { expect, test } from "@playwright/test";

import { repo } from "./support/db";
import { login } from "./support/login";

const OPERATOR_FINANCE_PHONE = "+64210000004";
const OPERATOR_GENERAL_PHONE = "+64210000005";

/** worker-1 名下的 BONUS → PAYABLE 账本条目（发放 Additional Bonus 的
 *  记账形状，ADR 0004 边界 2：不挂任何 Job）。 */
async function worker1BonusEntries() {
  const entries = await repo.listLedgerEntries();
  return entries.filter(
    (entry) => entry.from === "BONUS" && entry.to === "PAYABLE:worker-1",
  );
}

test("财务 Operator 发放 Additional Bonus：网关不可用照常发放，成功提示与账本条目；金额 0 显示字段错误不写库", async ({
  page,
}) => {
  const before = await worker1BonusEntries();

  await login(page, OPERATOR_FINANCE_PHONE, "/operator/payouts");

  // 发放表单照常渲染。#1309 起 Run payout 按钮在生产构建里也有、网关
  // 提示已删；这里不断言统计卡数字、按钮能不能点、缺银行账户提示：本
  // spec 与 main-flow 共用一个库，单跑时和跑在 main-flow 之后数据不同。
  await expect(
    page.getByRole("heading", { name: "Grant Additional Bonus" }),
  ).toBeVisible();
  await expect(page.getByRole("button", { name: "Run payout" })).toHaveCount(
    1,
  );
  await expect(page.getByText("Payouts not available yet")).toHaveCount(0);

  await page.getByLabel("Worker id").fill("worker-1");
  await page.getByLabel("Amount (NZD)").fill("25.00");
  await page.getByLabel("Reason").fill("Weekend overtime");
  await page.getByRole("button", { name: "Grant bonus" }).click();

  // 成功提示出现，账本多一条 BONUS → PAYABLE:worker-1（2500 分，不挂
  // jobId——不属于任何 Job 价格）。
  await expect(page.getByText("Additional Bonus granted.")).toBeVisible();
  const granted = await worker1BonusEntries();
  expect(granted).toHaveLength(before.length + 1);
  expect(granted.at(-1)?.amount).toBe(2_500);
  expect(granted.at(-1)?.jobId).toBeUndefined();

  // 金额 0：字段错误就近显示，账本不再增加（400 不写库）。
  await page.getByLabel("Amount (NZD)").fill("0");
  await page.getByRole("button", { name: "Grant bonus" }).click();
  await expect(
    page.getByText("Enter an amount between NZ$0.01 and NZ$1,000."),
  ).toBeVisible();
  await expect(page.getByText("Additional Bonus granted.")).toHaveCount(0);
  expect(await worker1BonusEntries()).toHaveLength(before.length + 1);

  // Worker 不存在：命令层的 404 在生产构建里映射成 Worker 字段错误，不写库。
  await page.getByLabel("Worker id").fill("worker-999");
  await page.getByLabel("Amount (NZD)").fill("25.00");
  await page.getByRole("button", { name: "Grant bonus" }).click();
  await expect(
    page.getByText(
      "No Worker with this id was found. Check the id and try again.",
    ),
  ).toBeVisible();
  expect(await worker1BonusEntries()).toHaveLength(before.length + 1);
});

test("general Operator 打开打款页：403，发放表单不渲染", async ({ page }) => {
  await login(page, OPERATOR_GENERAL_PHONE, "/operator/payouts");
  const response = await page.goto("/operator/payouts");
  expect(response?.status()).toBe(403);
  await expect(
    page.getByRole("heading", { name: "You don't have access to this page" }),
  ).toBeVisible();
  // 403 页没有发放表单（页面级门禁，不是只藏按钮）。
  await expect(
    page.getByRole("heading", { name: "Grant Additional Bonus" }),
  ).toHaveCount(0);
});
