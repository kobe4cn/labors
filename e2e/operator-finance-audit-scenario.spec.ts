// Audit Log 5e/11 的场景走通（#3271，父议题 #3102）：专用财务 Operator
// 登录后从侧栏「Payouts & reconciliation」进打款页，给专用 Worker（有
// 银行账户）发 Additional Bonus、Run payout 确认建批，再从历史行末尾的
// 批次链接进明细页，按收款户名定位该 Worker 的行逐行登记「已转账」
//（必须逐行：整批登记写的是 payoutBatch.recordResult，不是本票要的
// payoutLine.recordResult）；最后从侧栏「审计记录」进审计页，点该
// Worker 的 Data subject 链接按主体筛选：恰好 3 行，动作分别是
// "Additional Bonus granted"、"Payout run"、"Payout line result
// recorded"，七个单元格逐一对上——操作人 = 该 Operator 的 displayName、
// 数据主体 = Worker 名（#3306 起不拼 id，对象列显缩短 id）。第二个用例以
// general 运营打开同一页：先
// 断言列表本身在，再断言这三条资金类动作（FINANCE_AUDIT_ACTIONS）被
// 服务端排除；同一 Worker 先补一条非资金类记录做正向对照，恰好只看到
// 这一条——证明看不到资金类是按动作过滤，不是列表空。照
// operator-ban-audit-scenario / operator-recovery-audit-scenario 的写
// 法：登录后不许直接输网址，只走导航和页面点击。发码 60 秒 / 号码限
// 频，种子 operator-1 / operator-2 别的 spec 已用过，现建专用账号（号
// 段 …3271/3272/3273，不与别的文件共用）。同一 CI 分片共享一个库，
// Run payout 会把所有有应付且有银行账户的 Worker 打进同一批：批次行与
// 弹窗人数都不断言，按收款户名 / Worker id 定位本票的行。
import { expect, test, type Page } from "@playwright/test";

import { PostgresAuditLog } from "../app/db/postgres-audit-log";
import { pool, repo } from "./support/db";
import { login } from "./support/login";
import { clickNav, forbidDirectNavigation } from "./support/navigation";
import { fullPageScreenshot } from "./support/screenshot";

const WORKER_PHONE = "+64210003271";
const FINANCE_PHONE = "+64210003272";
const GENERAL_PHONE = "+64210003273";
const WORKER_NAME = "Finance Audit 3271";
const FINANCE_NAME = "Finance Ops 3271";
const GENERAL_NAME = "General Ops 3271";
// 本用例独有：发放理由与正向对照理由各自唯一，审计页按它们定位行。
const BONUS_REASON = "Finance audit 5e bonus #3271";
const CONTROL_REASON = "Finance audit 5e control #3271";
// 批次明细行按建批那一刻的收款户名快照定位（payout-walkthrough 同款）。
const BANK = { accountName: WORKER_NAME, accountNumber: "12-3456-0000327-001" };

/** 登记表单（<Form method="post">）POST 到本路由的 .data（照
 *  payout-walkthrough）：等这次 POST 回来再断言行状态，避免读到旧值。 */
function recordPost(page: Page, path: string) {
  return page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      new URL(response.request().url()).pathname === `${path}.data`,
  );
}

test.describe.serial("Audit Log 5e/11 财务打款场景（#3271）", () => {
  // 第一个用例建的数据：第二个用例（general 不可见）断言的就是这三条。
  let workerId: string;

  test("财务 Operator 发 Bonus → 打款 → 逐行登记已转账 → 审计记录页三条可见（#3271）", async ({
    page,
  }) => {
    test.setTimeout(120_000);
    const worker = await repo.createUser({
      phone: WORKER_PHONE,
      role: "worker",
      displayName: WORKER_NAME,
    });
    workerId = worker.id;
    await repo.saveWorkerBankAccount(
      { userId: workerId, ...BANK },
      new Date(),
    );
    await repo.createUser({
      phone: FINANCE_PHONE,
      role: "operator",
      displayName: FINANCE_NAME,
      operatorPermission: "finance",
    });
    await repo.createUser({
      phone: GENERAL_PHONE,
      role: "operator",
      displayName: GENERAL_NAME,
      operatorPermission: "general",
    });

    await login(page, FINANCE_PHONE, "/operator/jobs");
    forbidDirectNavigation(page);

    // 1. 导航「Payouts & reconciliation」进打款页：发放表单在。
    await clickNav(
      page,
      /Operator main navigation/,
      /^Payouts & reconciliation$/,
    );
    await expect(page).toHaveURL(/\/operator\/payouts$/);
    await expect(
      page.getByRole("heading", { name: "Grant Additional Bonus" }),
    ).toBeVisible();

    // 2. 发放 Additional Bonus：读隐藏幂等键 → 填表提交，成功提示出现。
    //    打款页的这条提示与审计动作文案同文（多一个句号）：审计断言
    //    全部限定在审计表行内，不在整页搜字。
    const idempotencyKeyInput = page.locator('input[name="idempotencyKey"]');
    await expect(idempotencyKeyInput).toHaveCount(1);
    const idempotencyKey = await idempotencyKeyInput.inputValue();
    await page.getByLabel("Worker id").fill(workerId);
    await page.getByLabel("Amount (NZD)").fill("25.00");
    await page.getByLabel("Reason").fill(BONUS_REASON);
    await page.getByRole("button", { name: "Grant bonus" }).click();
    await expect(page.getByText("Additional Bonus granted.")).toBeVisible();
    // 命令返回的 bonus id（审计对象列 = additionalBonus + 这个 id）。
    const bonusRows = await pool.query<{ id: string }>(
      "select id from additional_bonuses where idempotency_key = $1",
      [idempotencyKey],
    );
    expect(bonusRows.rows).toHaveLength(1);
    const bonusId = bonusRows.rows[0]!.id;

    // 3. Run payout：确认弹窗显式 intent=runPayout 才打款；打款前后
    //    listPayouts 求差集找新批次（批次里可能有同库其他残留应付的
    //    Worker，人数与总金额都不断言）。
    const payoutsBefore = await repo.listPayouts();
    const runButton = page.getByRole("button", { name: "Run payout" });
    await expect(runButton).toBeEnabled();
    await runButton.click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toBeVisible();
    const confirmButton = dialog.getByRole("button", {
      name: /^Confirm payout NZ\$/,
    });
    await expect(confirmButton).toBeVisible();
    const payoutPost = recordPost(page, "/operator/payouts");
    await confirmButton.click();
    expect((await payoutPost).status()).toBe(200);
    await expect(dialog).toBeHidden();
    const created = (await repo.listPayouts()).filter(
      (payout) => !payoutsBefore.some((before) => before.id === payout.id),
    );
    expect(created).toHaveLength(1);
    const payout = created[0]!;
    // 本 Worker 在批次里的一行：行 id 是审计对象列的一部分。
    const batch = await repo.getPayoutBatch(payout.id);
    const line = batch?.lines.find(
      (candidate) => candidate.workerId === workerId,
    );
    expect(line, "批次里没有专用 Worker 的行").toBeDefined();

    // 4. 打款历史行末尾的批次链接 P<seq> 进明细页：按收款户名定位该
    //    Worker 的行，逐行登记「已转账」（行内两个登记表单：逐行 +
    //    全批；只填逐行那个的流水号）。
    await clickNav(
      page,
      /Operator main navigation/,
      /^Payouts & reconciliation$/,
    );
    const batchLink = page.getByRole("link", {
      name: `P${payout.seq}`,
      exact: true,
    });
    await expect(batchLink).toHaveCount(1);
    await Promise.all([
      page.waitForURL(new RegExp(`/operator/payouts/${payout.id}$`)),
      batchLink.click(),
    ]);
    await expect(page).toHaveURL(
      new RegExp(`/operator/payouts/${payout.id}$`),
    );
    await expect(page.locator("h1")).toHaveText(`Payout batch P${payout.seq}`);
    const batchPath = `/operator/payouts/${payout.id}`;
    const row = page
      .getByRole("table")
      .locator("tbody tr")
      .filter({ hasText: BANK.accountName });
    await expect(row).toHaveCount(1);
    await expect(row.locator("form")).toHaveCount(2);
    await row
      .getByLabel("Bank reference (optional)", { exact: true })
      .fill("TX-3271");
    const paidPost = recordPost(page, batchPath);
    await row.getByRole("button", { name: "Transferred", exact: true }).click();
    expect((await paidPost).status()).toBe(200);
    await expect(row.getByRole("cell").nth(7)).toHaveText("Transferred");
    await fullPageScreenshot(page, "test-results/3271-batch-desktop-en.png");

    // 5. 导航「审计记录」进审计页：发放行按独有理由定位（本票三条是
    //    最新记录，都在第 1 页），点它的 Data subject 链接按主体筛选。
    await clickNav(page, /Operator main navigation/, /^Audit log$/);
    await expect(page).toHaveURL(/\/operator\/audit-log$/);
    const main = page.getByRole("main");
    const grantRow = main.getByRole("row").filter({ hasText: BONUS_REASON });
    await expect(grantRow).toHaveCount(1);
    await grantRow
      .getByRole("link", { name: WORKER_NAME, exact: true })
      .click();
    await expect(page).toHaveURL(new RegExp(`[?&]subject=${workerId}`));

    // 6. 按主体筛出恰好 3 行，逐条按动作定位、七格逐一对比（#1101：
    //    按元素断言；时间列只断言非空时间戳）。新的在前：登记结果、
    //    打款、发放。
    // 打开批次明细页会写敏感读审计 Bank account viewed（#3106），不计入。
    // 行内不再显示完整 id（#3306 缩短显示），主体定位用 Worker 名，
    // 对象列是缩短 id（UUID 前 8 位 + 「…」）。
    const ownRows = main
      .getByRole("row")
      .filter({ hasText: WORKER_NAME })
      .filter({ hasNotText: "Bank account viewed" });
    await expect(ownRows).toHaveCount(3);
    const expected = [
      {
        label: "Payout line result recorded",
        object: `payoutLine ${line!.id.slice(0, 8)}…`,
        reason: "—",
      },
      {
        label: "Payout run",
        object: `payout ${payout.id.slice(0, 8)}…`,
        reason: "—",
      },
      {
        label: "Additional Bonus granted",
        object: `additionalBonus ${bonusId.slice(0, 8)}…`,
        reason: BONUS_REASON,
      },
    ];
    for (const { label, object, reason } of expected) {
      const actionRow = ownRows.filter({ hasText: label });
      await expect(actionRow).toHaveCount(1);
      await expect(actionRow.getByRole("cell")).toHaveText([
        /\S/,
        FINANCE_NAME,
        label,
        WORKER_NAME,
        object,
        "Platform",
        reason,
      ]);
    }
    await fullPageScreenshot(page, "test-results/3271-audit-desktop-en.png");
  });

  test("general 运营打开审计记录页：三条资金类动作不可见，非资金对照可见（#3271）", async ({
    page,
  }) => {
    expect(workerId, "前提：第一个用例已建 Worker 与三条资金审计").toBeDefined();
    // 正向对照（打开页面前先补记录）：同一 Worker 的非资金类记录
    // general 看得到——证明看不到资金类是按动作过滤，不是列表空。
    const auditLog = new PostgresAuditLog(pool);
    await auditLog.record([
      {
        actor: { kind: "system" },
        action: "worker.ban",
        subject: { type: "user", id: workerId },
        object: { type: "user", id: workerId },
        scopeOrganizationId: null,
        reason: CONTROL_REASON,
      },
    ]);

    await login(page, GENERAL_PHONE, "/operator/jobs");
    forbidDirectNavigation(page);
    await clickNav(page, /Operator main navigation/, /^Audit log$/);
    await expect(page).toHaveURL(/\/operator\/audit-log$/);
    const main = page.getByRole("main");
    // 先断言列表本身存在（#1101：否定断言之前先断言目标在）。
    await expect(main.getByRole("table")).toHaveCount(1);
    await expect(main.getByRole("columnheader")).toHaveCount(7);

    // 该 Worker 恰好 1 行：非资金对照（行内不再显示完整 id，#3306，
    // 按本票独有的 Worker 名定位，资金类若漏出也会落进这里）。三条资金类
    // 被服务端排除（excludeActions 不读 URL，主体筛选也救不回）。
    const ownRows = main.getByRole("row").filter({ hasText: WORKER_NAME });
    await expect(ownRows).toHaveCount(1);
    await expect(ownRows.getByRole("cell")).toHaveText([
      /\S/,
      "System",
      "Worker banned",
      WORKER_NAME,
      `user ${workerId.slice(0, 8)}…`,
      "Platform",
      CONTROL_REASON,
    ]);

    // 三个资金动作文案一行都不出现：整类排除，含同库其他 spec 写入的
    // 资金类记录。
    for (const label of [
      "Additional Bonus granted",
      "Payout run",
      "Payout line result recorded",
    ]) {
      await expect(
        main.getByRole("row").filter({ hasText: label }),
      ).toHaveCount(0);
    }
  });
});
