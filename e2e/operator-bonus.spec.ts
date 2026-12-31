// Operator 打款页发放 Additional Bonus 表单（#1020 拆 3/3，#1223）的
// 浏览器验收。e2e 用生产构建：发放分支不依赖支付网关。账本结果在测试
// 进程里直查同一个库（BONUS → PAYABLE:worker-1）。
// 财务用例合并在一个 test 里：发码有 60 秒限频，同账号整场只登录一次。
// 账号来自 seed（operator-1 finance / operator-2 general）。
import { expect, test, type Request } from "@playwright/test";

import { pool, repo } from "./support/db";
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

/** additionalBonus.grant 审计的总条数（#3268）：被拒的提交前后各取一次，
 *  断言不变。本 spec 串行跑，期间没有别的发放请求。 */
async function bonusGrantAuditCount(): Promise<number> {
  const { rows } = await pool.query<{ count: string }>(
    `select count(*)::text as count from audit_log where action = 'additionalBonus.grant'`,
  );
  return Number(rows[0]?.count);
}

/** 按发放键找到那笔 Additional Bonus 对应的审计行（#3268）。 */
async function bonusGrantAuditRows(idempotencyKey: string) {
  const { rows } = await pool.query(
    `select a.actor_kind, a.actor_user_id, a.subject_type, a.subject_id,
            a.object_type, a.object_id = b.id as object_is_bonus,
            a.scope_organization_id, a.reason
       from additional_bonuses b
       join audit_log a
         on a.action = 'additionalBonus.grant' and a.object_id = b.id
      where b.idempotency_key = $1`,
    [idempotencyKey],
  );
  return rows;
}

test("财务 Operator 发放 Additional Bonus：成功提示与账本条目；成功后表单清空换新键，旧键重放得 409", async ({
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

  // 幂等键（#1282）在 loader 生成、放进隐藏字段。
  const idempotencyKeyInput = page.locator(
    'input[name="idempotencyKey"]',
  );
  await expect(idempotencyKeyInput).toHaveCount(1);
  const firstKey = await idempotencyKeyInput.inputValue();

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
  // #3268（ADR 0027）：同一事务恰好写一条 additionalBonus.grant——操作人
  // operator-1、主体 worker-1、对象是这笔新 bonus、平台范围、理由取表单。
  expect(await bonusGrantAuditRows(firstKey)).toEqual([
    {
      actor_kind: "user",
      actor_user_id: "operator-1",
      subject_type: "user",
      subject_id: "worker-1",
      object_type: "additionalBonus",
      object_is_bonus: true,
      scope_organization_id: null,
      reason: "Weekend overtime",
    },
  ]);
  const auditAfterFirst = await bonusGrantAuditCount();

  // 成功后表单清空、换上新 nonce（#1223 验收发现的多发问题）：三个
  // 输入框都为空，隐藏字段不再是第一次提交用的键。
  await expect(page.getByLabel("Worker id")).toHaveValue("");
  await expect(page.getByLabel("Amount (NZD)")).toHaveValue("");
  await expect(page.getByLabel("Reason")).toHaveValue("");
  const secondKey = await idempotencyKeyInput.inputValue();
  expect(secondKey).not.toBe(firstKey);

  // 清空后直接点提交：被 required 挡住，不发请求、不写库——必填校验
  // 命中（valueMissing）说明浏览器拦下了这次提交，没有新的 action 结果。
  await page.getByRole("button", { name: "Grant bonus" }).click();
  expect(
    await page
      .getByLabel("Worker id")
      .evaluate((el) => (el as HTMLInputElement).validity.valueMissing),
  ).toBe(true);
  await expect(
    page.getByText(
      "This bonus was already granted. Refresh the page and try again.",
    ),
  ).toHaveCount(0);
  expect(await worker1BonusEntries()).toHaveLength(before.length + 1);

  // 带旧键重发（#1282）：同一个键第二次发放得 409，页面显示重复提示，
  // 账本不变。走页面所在 context 的 request（带同一份登录 cookie），
  // Origin 照 main-flow 的同源表单提交带上。
  const replay = await page.request.post(page.url(), {
    form: {
      intent: "grantBonus",
      idempotencyKey: firstKey,
      workerId: "worker-1",
      amount: "25.00",
      reason: "Weekend overtime",
    },
    headers: { Origin: new URL(page.url()).origin },
  });
  expect(replay.status()).toBe(409);
  expect(await worker1BonusEntries()).toHaveLength(before.length + 1);
  // 命令拒绝（409）不写审计。
  expect(await bonusGrantAuditCount()).toBe(auditAfterFirst);

  // 页面上用旧键提交（模拟同一表单重复提交）：action 得 409，表单上方
  // 显示重复提示，账本不变。409 后 loader 不重跑、nonce 不换，照提示
  // 刷新页面后再发。
  await page.getByLabel("Worker id").fill("worker-1");
  await page.getByLabel("Amount (NZD)").fill("25.00");
  await page.getByLabel("Reason").fill("Weekend overtime");
  await idempotencyKeyInput.evaluate((el, key) => {
    (el as HTMLInputElement).value = key;
  }, firstKey);
  const duplicateResponse = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      new URL(response.url()).pathname.startsWith("/operator/payouts"),
  );
  await page.getByRole("button", { name: "Grant bonus" }).click();
  expect((await duplicateResponse).status()).toBe(409);
  await expect(
    page.getByText(
      "This bonus was already granted. Refresh the page and try again.",
    ),
  ).toBeVisible();
  expect(await worker1BonusEntries()).toHaveLength(before.length + 1);
  await page.reload();
  await expect(
    page.getByRole("heading", { name: "Grant Additional Bonus" }),
  ).toBeVisible();
  await expect(idempotencyKeyInput).not.toHaveValue(firstKey);

  // 三项重新填写后提交：再成功一笔（新键放行，不被旧键挡）。
  await page.getByLabel("Worker id").fill("worker-1");
  await page.getByLabel("Amount (NZD)").fill("25.00");
  await page.getByLabel("Reason").fill("Second bonus");
  await page.getByRole("button", { name: "Grant bonus" }).click();
  await expect(page.getByText("Additional Bonus granted.")).toBeVisible();
  expect(await worker1BonusEntries()).toHaveLength(before.length + 2);
  await expect.poll(bonusGrantAuditCount).toBe(auditAfterFirst + 1);
  // 又换上新 nonce：下一笔不会再撞键。
  expect(await idempotencyKeyInput.inputValue()).not.toBe(secondKey);

  // 金额 0：字段错误就近显示，账本不再增加（400 不写库）。成功后表单
  // 已清空，三项都要重填。
  await page.getByLabel("Worker id").fill("worker-1");
  await page.getByLabel("Amount (NZD)").fill("0");
  await page.getByLabel("Reason").fill("Zero amount");
  await page.getByRole("button", { name: "Grant bonus" }).click();
  await expect(
    page.getByText("Enter an amount between NZ$0.01 and NZ$1,000."),
  ).toBeVisible();
  await expect(page.getByText("Additional Bonus granted.")).toHaveCount(0);
  expect(await worker1BonusEntries()).toHaveLength(before.length + 2);
  // 表单校验失败（400）不写审计。
  expect(await bonusGrantAuditCount()).toBe(auditAfterFirst + 1);

  // Worker 不存在：命令层的 404 在生产构建里映射成 Worker 字段错误，不写库。
  await page.getByLabel("Worker id").fill("worker-999");
  await page.getByLabel("Amount (NZD)").fill("25.00");
  await page.getByLabel("Reason").fill("Weekend overtime");
  await page.getByRole("button", { name: "Grant bonus" }).click();
  await expect(
    page.getByText(
      "No Worker with this id was found. Check the id and try again.",
    ),
  ).toBeVisible();
  expect(await worker1BonusEntries()).toHaveLength(before.length + 2);
  // 命令拒绝（Worker 不存在）不写审计。
  expect(await bonusGrantAuditCount()).toBe(auditAfterFirst + 1);

  // POUT-022：原因框填 501 字——不被原生 maxLength 悄悄截断，计数
  // 501/500、出现超长提示、提交按钮禁用，硬点也不发请求（服务端的
  // reasonTooLong 400 只兜 API 直发）。删到恰好 500 字：提示消失、
  // 按钮恢复，照常发放成功；成功后表单重建，计数回到 0/500。
  const reasonBox = page.getByLabel("Reason");
  const grantButton = page.getByRole("button", { name: "Grant bonus" });
  const overlongHint =
    "The reason is over the 500-character limit. Shorten it to grant the bonus.";
  const collectPayoutPosts = () => {
    const posts: Request[] = [];
    page.on("request", (request) => {
      if (
        request.method() === "POST" &&
        new URL(request.url()).pathname.startsWith("/operator/payouts")
      ) {
        posts.push(request);
      }
    });
    return posts;
  };

  await reasonBox.fill("");
  await expect(
    page.getByText("0/500 characters", { exact: true }),
  ).toBeVisible();
  await reasonBox.fill("a".repeat(501));
  await expect(reasonBox).toHaveValue("a".repeat(501));
  await expect(
    page.getByText("501/500 characters", { exact: true }),
  ).toBeVisible();
  await expect(page.getByText(overlongHint)).toBeVisible();
  await expect(grantButton).toBeDisabled();
  const overlongPosts = collectPayoutPosts();
  await grantButton.click({ force: true });
  await expect(reasonBox).toHaveValue("a".repeat(501));
  expect(overlongPosts).toHaveLength(0);
  expect(await worker1BonusEntries()).toHaveLength(before.length + 2);
  expect(await bonusGrantAuditCount()).toBe(auditAfterFirst + 1);

  await reasonBox.fill("a".repeat(500));
  await expect(page.getByText(overlongHint)).toHaveCount(0);
  await expect(
    page.getByText("500/500 characters", { exact: true }),
  ).toBeVisible();
  await expect(grantButton).toBeEnabled();
  await page.getByLabel("Worker id").fill("worker-1");
  await page.getByLabel("Amount (NZD)").fill("25.00");
  await grantButton.click();
  await expect(page.getByText("Additional Bonus granted.")).toBeVisible();
  expect(await worker1BonusEntries()).toHaveLength(before.length + 3);
  await expect.poll(bonusGrantAuditCount).toBe(auditAfterFirst + 2);
  await expect(reasonBox).toHaveValue("");
  await expect(
    page.getByText("0/500 characters", { exact: true }),
  ).toBeVisible();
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
  // #3268：直接 POST grantBonus 也是 403（同源，挡下它的是财务门禁），
  // additionalBonus.grant 审计条数不变。
  const auditBefore = await bonusGrantAuditCount();
  const forged = await page.request.post(page.url(), {
    form: {
      intent: "grantBonus",
      idempotencyKey: "e2e-3268-general-bonus",
      workerId: "worker-1",
      amount: "10.00",
      reason: "e2e-3268 general",
    },
    headers: { Origin: new URL(page.url()).origin },
  });
  expect(forged.status()).toBe(403);
  expect(await bonusGrantAuditCount()).toBe(auditBefore);
});
