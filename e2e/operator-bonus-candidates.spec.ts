// Bonus 候选名单（2b）场景验收（#2872，UAT 第四轮 Q5，父票 #2819 的
// Scenario）：财务 Operator 从打款页页头链接进入名单（全程不直接输网址）、
// 选当月、导出 CSV、点某行「发放 Bonus」→ 打款页发放表单按 Worker 与原因
// 预填、金额为空 → 填金额提交出现成功提示，账本多一条
// BONUS → PAYABLE:<workerId>（不挂 Job，ADR 0004 边界 2），并自动进入下一
// 次 Payout 的候选（进批由 #1308 的既有规则管，这里不断言）。另加普通
// 运营打开名单页 403 一例（ADR 0006 财务门禁）。
//
// 自成一个文件：账号与号段（+64210002872x）归本文件专用，不复用种子
// operator-1 / operator-2（operator-bonus.spec 已登录它们，同号 60 秒只能
// 发一次码），发码限频内每个号只登录一次。与 main-flow 等共用一个库：
// 名单行与 CSV 只断言本文件造的 Worker 那一行，账本只断言该 Worker 的
// BONUS 条目，不断言绝对合计；金额上限 NZ$1,000，这里发 NZ$20.00。
// 预填参数的恶意输入类别与权限脏值由 app/operator/bonus-prefill.test.ts
// 与 app/routes/operator.payouts.test.ts 覆盖。
import { readFile } from "node:fs/promises";

import { expect, test, type Page } from "@playwright/test";

import { bonusMonthOptions } from "../app/core/bonus-candidates";
import { repo } from "./support/db";
import {
  acceptAssignment,
  grabAndCheckIn,
  publishE2eJob,
  submitEvidence,
} from "./support/flow";
import { login } from "./support/login";
import { clickNav, forbidDirectNavigation } from "./support/navigation";

const WORKER_DISPLAY_NAME = "E2E Grant Bonus Worker";
const WORKER_PHONE = "+642100028720";
const FINANCE_OPERATOR_PHONE = "+642100028721";
const GENERAL_OPERATOR_PHONE = "+642100028722";

const nzd = (cents: number) =>
  `NZ$${(cents / 100).toLocaleString("en-NZ", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
const centsOf = (text: string) =>
  Math.round(Number(text.replace(/[^\d.]/g, "")) * 100);

/** 该 Worker 名下的 BONUS → PAYABLE 账本条目（发放 Additional Bonus 的
 *  记账形状，ADR 0004 边界 2：不挂任何 Job）。 */
async function bonusEntries(workerId: string) {
  const entries = await repo.listLedgerEntries();
  return entries.filter(
    (entry) => entry.from === "BONUS" && entry.to === `PAYABLE:${workerId}`,
  );
}

/** 名单页里本票 Worker 的那一行（页面可能有别的 Worker 入选，只能按行
 *  定位，不断言整表）。 */
function rowOf(page: Page, displayName: string) {
  return page
    .getByRole("main")
    .locator("table tbody tr")
    .filter({
      has: page.getByRole("cell", { name: displayName, exact: true }),
    });
}

test("Bonus 候选名单：打款页链接进入、导出 CSV、行内「发放 Bonus」预填表单，发放成功记账；general 403（#2872）", async ({
  page,
  browser,
}) => {
  // 造数：本票专用的 finance / general Operator（repo 现建，不进种子），
  // Worker 现建后在当月完成 1 单 Acceptance。该单在账本 FEE 账户的净入账
  // 是名单 Service Fee 列的口径（#2818）。
  await repo.createUser({
    phone: FINANCE_OPERATOR_PHONE,
    role: "operator",
    operatorPermission: "finance",
  });
  await repo.createUser({
    phone: GENERAL_OPERATOR_PHONE,
    role: "operator",
    operatorPermission: "general",
  });
  const bonusWorker = await repo.createUser({
    phone: WORKER_PHONE,
    role: "worker",
    displayName: WORKER_DISPLAY_NAME,
  });
  const job = await publishE2eJob("requester-1", "E2E grant bonus job");
  const assignment = await grabAndCheckIn(bonusWorker.id, job.id);
  await submitEvidence(bonusWorker.id, assignment.id);
  await acceptAssignment("requester-1", assignment.id);
  let feeCents = 0;
  for (const entry of await repo.listLedgerEntries()) {
    if (entry.jobId !== job.id) continue;
    if (entry.to === "FEE") feeCents += entry.amount;
    if (entry.from === "FEE") feeCents -= entry.amount;
  }
  const before = await bonusEntries(bonusWorker.id);

  // 财务登录后装上「不许直接输网址」：走通检查只走导航和页面点击。
  await login(page, FINANCE_OPERATOR_PHONE, "/operator/payouts");
  forbidDirectNavigation(page);

  // 侧栏「Payouts & reconciliation」→ 打款页。
  await clickNav(page, /^Operator main navigation$/, /^Payouts & reconciliation$/);
  await expect(page).toHaveURL(/\/operator\/payouts$/);

  // 页头链接进名单（验收标准 3：不直接输网址）。
  const entry = page
    .getByRole("main")
    .getByRole("link", { name: "Bonus candidates", exact: true });
  await expect(entry).toHaveAttribute("href", "/operator/bonus-candidates");
  await entry.click();
  await expect(page).toHaveURL(/\/operator\/bonus-candidates$/);
  await expect(
    page.getByRole("heading", { level: 1, name: "Bonus candidates" }),
  ).toBeVisible();

  // 选当月（该单在当月完成）并提交。
  const current = bonusMonthOptions(new Date())[0]!;
  const monthSelect = page.getByLabel("Month");
  await monthSelect.selectOption(current);
  await page.getByRole("button", { name: "View", exact: true }).click();
  await expect(page).toHaveURL(
    new RegExp(`/operator/bonus-candidates\\?month=${current}$`),
  );

  // 本票 Worker 的行唯一：完成 1 单，金额等于该单，末列是「发放 Bonus」。
  const row = rowOf(page, WORKER_DISPLAY_NAME);
  await expect(row).toHaveCount(1);
  await expect(row.getByRole("cell")).toHaveText([
    WORKER_DISPLAY_NAME,
    "Newcomer",
    /^\d+$/,
    "1",
    nzd(job.price),
    nzd(feeCents),
    "Grant Bonus",
  ]);
  const cells = await row.getByRole("cell").allTextContents();

  // 导出 CSV：表头 7 列，本票 Worker 那一行与页面一致（别的行可能是别的
  // 票留下的候选，只断言自己这一行）。
  const exportLink = page.getByRole("link", { name: "Export CSV" });
  await expect(exportLink).toHaveAttribute(
    "href",
    `/operator/bonus-candidates/csv?month=${current}`,
  );
  const [download] = await Promise.all([
    page.waitForEvent("download"),
    exportLink.click(),
  ]);
  const csv = await readFile((await download.path())!, "utf8");
  expect(csv.startsWith("﻿")).toBe(true);
  const lines = csv.slice(1).split("\r\n");
  expect(lines[0]).toBe(
    "Month,Worker,Tier,Reliability,Completed assignments,Job price total,Service Fee total",
  );
  const workerLines = lines.filter((line) =>
    line.startsWith(`${current},${WORKER_DISPLAY_NAME},`),
  );
  expect(workerLines).toHaveLength(1);
  expect(workerLines[0]).toBe(
    [
      current,
      WORKER_DISPLAY_NAME,
      "Newcomer",
      cells[2],
      "1",
      (centsOf(cells[4]!) / 100).toFixed(2),
      (centsOf(cells[5]!) / 100).toFixed(2),
    ].join(","),
  );

  // 点该行「发放 Bonus」：打款页发放表单按 Worker 与原因预填（#2872），
  // 金额为空；hash 直达表单锚点。
  await Promise.all([
    page.waitForURL(/\/operator\/payouts\?/),
    row.getByRole("link", { name: "Grant Bonus" }).click(),
  ]);
  const url = new URL(page.url());
  expect(url.pathname).toBe("/operator/payouts");
  expect(url.searchParams.get("workerId")).toBe(bonusWorker.id);
  expect(url.searchParams.get("reason")).toBe(
    `${current} monthly performance bonus`,
  );
  expect(url.hash).toBe("#grant-bonus");
  await expect(page.getByLabel("Worker id")).toHaveValue(bonusWorker.id);
  await expect(page.getByLabel("Reason")).toHaveValue(
    `${current} monthly performance bonus`,
  );
  await expect(page.getByLabel("Amount (NZD)")).toHaveValue("");

  // 填金额提交（走现有 grantBonus action 的全部校验）：成功提示出现，
  // 账本多一条 BONUS → PAYABLE:<workerId>，2000 分，不挂 jobId。
  await page.getByLabel("Amount (NZD)").fill("20.00");
  await page.getByRole("button", { name: "Grant bonus" }).click();
  await expect(page.getByText("Additional Bonus granted.")).toBeVisible();
  const granted = await bonusEntries(bonusWorker.id);
  expect(granted).toHaveLength(before.length + 1);
  expect(granted.at(-1)?.amount).toBe(2_000);
  expect(granted.at(-1)?.jobId).toBeUndefined();

  // 普通运营（general 档）：名单页与 .data 都是 403（ADR 0006 财务门禁）。
  const generalContext = await browser.newContext({
    baseURL: process.env.E2E_BASE_URL,
  });
  try {
    const generalPage = await generalContext.newPage();
    await login(generalPage, GENERAL_OPERATOR_PHONE, "/operator/jobs");
    const forbidden = await generalPage.goto("/operator/bonus-candidates");
    expect(forbidden?.status()).toBe(403);
    await expect(
      generalPage.getByRole("heading", {
        name: "You don't have access to this page",
      }),
    ).toBeVisible();
    expect(
      (await generalPage.request.get("/operator/bonus-candidates.data"))
        .status(),
      "/operator/bonus-candidates.data",
    ).toBe(403);
  } finally {
    await generalContext.close();
  }
});
