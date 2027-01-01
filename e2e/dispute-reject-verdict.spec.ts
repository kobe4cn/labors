// Dispute 后续 2/5（#2397，票面 E2E）：Operator 证据页 finance「驳回」待
// 确认的资金类裁决。general Operator 提交全额付 Worker 的裁决后，finance
// 打开证据页，「确认」旁出现「驳回」；点「驳回」回到证据页，裁决回到未
// 裁决、资金类裁决表单重新出现，账本不动（驳回不写分录）。general 重新
// 提交裁决，finance 重新打开页面点「确认结案」到已结案——确认带上页面读
// 到的那次提交的时刻（#2397 防ABA），重新打开后拿到的是新提交的时刻，
// 确认成功、按新裁决记账。
//
// 造数走 flow.ts 夹具（写法同 requester-split-verdict-scenario）。文件名
// 按字母序排在 main-flow 之前（workers: 1）：重新提交的裁决必须是
// refundRequester——只退发单方、不给 Worker 记 PAYABLE，否则 main-flow
// #374「Payables waiting on a bank account」写死的行数会多出 worker-2397
// 的应付。只有 finance Operator 登录页面（号码 +64212397004，整场登录
// 一次），general Operator 只走命令层、不占发码限频。
//
// #2414：旧页面驳回得 409 后，除账本外再直接查库核对——Dispute 记录与
// 点击前完全相同（仍是新提交的待确认裁决），驳回留痕条数不变、最后一条
// 是另一位财务驳回的那条：A 的旧页面驳回不落任何痕迹。
//
// #3814：驳回必须填原因。原因框带 n/500 计数（按 trim 后的长度），为空或
// 超限时「驳回」禁用；换行这类只有服务端才拒的输入，提交后回 400、提示
// 在卡片层。填了原因驳回，原因存进驳回留痕（trim 后的原文）。
//
// #3815（#3673 拆 3）：证据页「驳回记录」卡片多一列「原因」，显示驳回时
// 填的原因；没有原因的留痕（命令层不带原因的驳回，同页面入口接上之前的
// 旧记录）显示固定的空值文案 "— (no reason recorded)"。
import { expect, test, type Response } from "@playwright/test";

import { cardOf } from "./support/detail-rows";
import { disputes, pool, repo } from "./support/db";
import {
  grabAndCheckIn,
  publishE2eJob,
  raiseE2eDisputeWithPhoto,
  rejectMoneyVerdict,
  rejectOnce,
  submitEvidence,
  submitMoneyVerdict,
} from "./support/flow";
import { login } from "./support/login";
import { waitForHydration } from "./support/navigation";
import {
  rejectionReasonInput,
  rejectRulingWithReason,
} from "./support/reject-ruling";
import { fullPageScreenshot } from "./support/screenshot";

const ACCOUNTS = {
  requester: { id: "requester-2397", phone: "+64212397001", role: "requester" },
  worker: { id: "worker-2397", phone: "+64212397002", role: "worker" },
  operator: { id: "operator-2397", phone: "+64212397003", role: "operator" },
  financeOperator: {
    id: "operator-2397-finance",
    phone: "+64212397004",
    role: "operator",
    operatorPermission: "finance",
  },
  // 另一位 finance（#2407）：只走命令层，在旧页面打开期间驳回裁决。
  otherFinanceOperator: {
    id: "operator-2397-finance-2",
    phone: "+64212397005",
    role: "operator",
    operatorPermission: "finance",
  },
} as const;

const JOB_TITLE = "E2E reject verdict scenario job";
const SHOTS = "test-results/dispute-reject-verdict";
/** 驳回原因（票面 Browser check 的那句，10 个字）。 */
const REJECTION_REASON = "证据不足，需补充照片";
const MAX_REASON_LENGTH = 500;

/** 原因框帮助文字后面的计数（帮助文字和计数在同一段里）。 */
const reasonHelp = (count: number) =>
  `Required. Single line only — line breaks are not allowed. ${count}/${MAX_REASON_LENGTH} characters`;
const REASON_TOO_LONG_HINT = `Over ${MAX_REASON_LENGTH} characters. Shorten the reason before rejecting.`;

/**
 * 驳回留痕：命令层没有读接口（页面经 loader 读，这里核对库里的原始行），
 * 直接查表。seq 是 int8，pg 驱动原样回字符串；timestamptz 回 Date。同一个
 * Assignment 两次读取行数与内容相同即视为留痕未变。
 */
async function verdictRejectionsFor(assignmentId: string) {
  const { rows } = await pool.query<{
    seq: string;
    verdict_kind: string;
    worker_bps: number | null;
    submitted_by: string;
    submitted_at: Date;
    rejected_by: string;
    rejected_at: Date;
    reason: string | null;
  }>(
    "SELECT seq, verdict_kind, worker_bps, submitted_by, submitted_at, " +
      "rejected_by, rejected_at, reason FROM dispute_verdict_rejections " +
      "WHERE assignment_id = $1 ORDER BY seq",
    [assignmentId],
  );
  return rows;
}

test("证据页 finance 驳回待确认裁决：回到未裁决、资金类表单重新出现、账本不变；旧页面驳回重新提交的裁决得 409（#2407）；重新提交后确认结案（#2397）；驳回原因必填并存进留痕（#3814）；驳回记录显示原因（#3815）", async ({
  page,
}) => {
  for (const account of Object.values(ACCOUNTS)) {
    await repo.createUser(account);
  }
  // 驳回记录卡片（#3670）：提交裁决的 Operator 与驳回的两位财务都设
  // 显示名，卡片的驳回人 / 提交人列按显示名断言。
  await repo.updateUserDisplayName(ACCOUNTS.operator.id, "Ops General 2397");
  await repo.updateUserDisplayName(
    ACCOUNTS.financeOperator.id,
    "Ops Finance 2397",
  );
  await repo.updateUserDisplayName(
    ACCOUNTS.otherFinanceOperator.id,
    "Ops Finance 2397B",
  );
  const job = await publishE2eJob(ACCOUNTS.requester.id, JOB_TITLE);
  const assignment = await grabAndCheckIn(ACCOUNTS.worker.id, job.id);
  await submitEvidence(ACCOUNTS.worker.id, assignment.id);
  await rejectOnce(ACCOUNTS.requester.id, assignment.id);
  await raiseE2eDisputeWithPhoto(ACCOUNTS.worker.id, assignment.id);
  // general Operator 提交资金类裁决（夹具直调）：待财务确认、不动账本。
  await submitMoneyVerdict(ACCOUNTS.operator.id, assignment.id, {
    kind: "payWorker",
  });
  // 证据页上点驳回、原生表单提交发出的 POST（都回本路由）。
  const isRulingPost = (response: Response) =>
    response.request().method() === "POST" &&
    response.url().includes(`/operator/disputes/${assignment.id}`);
  const rulingPost = () => page.waitForResponse(isRulingPost);

  const ledgerBeforeReject = await repo.listLedgerEntries();
  await login(
    page,
    ACCOUNTS.financeOperator.phone,
    `/operator/disputes/${assignment.id}`,
  );

  // 裁决状态卡：标题是 h2，卡片是它的父元素（写法同 #1295 的用例）。
  const rulingCard = page
    .getByRole("heading", { name: "Ruling status" })
    .locator("..");
  await expect(rulingCard).toHaveCount(1);
  await expect(
    rulingCard.getByText("Pending finance confirmation"),
  ).toBeVisible();
  // 确认与驳回并排（#2397）：finance 两个入口各恰好一个，驳回带「不动钱」
  // 的提示。
  await expect(
    rulingCard.getByRole("button", { name: "Confirm ruling" }),
  ).toHaveCount(1);
  const rejectTrigger = rulingCard.getByRole("button", {
    name: "Reject ruling",
  });
  await expect(rejectTrigger).toHaveCount(1);
  await expect(
    rulingCard.getByText(
      "Rejecting returns the dispute to unruled so the operator can submit a new ruling. It does not move money.",
    ),
  ).toBeVisible();

  // 驳回原因必填（#3814）：原因框恰好一个、初始为空，帮助文字后面跟
  // 0/500 计数，「驳回」禁用。不带原生 maxlength（浏览器会静默截断，
  // #3643 踩过）：超限靠计数、提示和禁用按钮。
  const reasonInput = rejectionReasonInput(rulingCard);
  await expect(reasonInput).toHaveCount(1);
  await expect(reasonInput).toBeVisible();
  await expect(reasonInput).toHaveValue("");
  expect(await reasonInput.getAttribute("maxlength")).toBeNull();
  await expect(rulingCard.getByText(reasonHelp(0), { exact: true })).toBeVisible();
  await expect(rejectTrigger).toBeDisabled();
  // 计数按 trim 后的长度：只有空白时仍是 0，按钮仍禁用。
  await reasonInput.fill("   ");
  await expect(rulingCard.getByText(reasonHelp(0), { exact: true })).toBeVisible();
  await expect(rejectTrigger).toBeDisabled();
  // 超限：501 个字符 → 计数 501/500、出超限提示、输入框不截断、按钮仍
  // 禁用。
  const overlongReason = "x".repeat(MAX_REASON_LENGTH + 1);
  await reasonInput.fill(overlongReason);
  await expect(reasonInput).toHaveValue(overlongReason);
  await expect(
    rulingCard.getByText(reasonHelp(MAX_REASON_LENGTH + 1), { exact: true }),
  ).toBeVisible();
  await expect(
    rulingCard.getByText(REASON_TOO_LONG_HINT, { exact: true }),
  ).toBeVisible();
  await expect(rejectTrigger).toBeDisabled();
  // 合法原因：首尾空白不计入计数，提示消失，按钮可点。
  await reasonInput.fill(`  ${REJECTION_REASON}  `);
  await expect(
    rulingCard.getByText(reasonHelp(REJECTION_REASON.length), { exact: true }),
  ).toBeVisible();
  await expect(
    rulingCard.getByText(REASON_TOO_LONG_HINT, { exact: true }),
  ).toHaveCount(0);
  await expect(rejectTrigger).toBeEnabled();

  // 点「驳回」：提交 intent=rejectVerdict 后回证据页，裁决显示未裁决、
  // 资金类裁决表单重新出现，确认与驳回入口消失。
  await rejectTrigger.click();
  await expect(rulingCard.getByText("Not ruled", { exact: true })).toBeVisible();
  await expect(
    rulingCard.getByRole("button", { name: "Submit ruling" }),
  ).toBeVisible();
  await expect(
    rulingCard.getByRole("button", { name: "Confirm ruling" }),
  ).toHaveCount(0);
  await expect(
    rulingCard.getByRole("button", { name: "Reject ruling" }),
  ).toHaveCount(0);
  // 驳回不动钱：账本与驳回前完全一致（验收标准 1 的账本不变）。
  expect(await repo.listLedgerEntries()).toEqual(ledgerBeforeReject);
  // 原因存进驳回留痕（#3814）：trim 后的原文。
  const rejectionsAfterReject = await verdictRejectionsFor(assignment.id);
  expect(rejectionsAfterReject).toHaveLength(1);
  expect(rejectionsAfterReject[0]?.reason).toBe(REJECTION_REASON);

  // 驳回记录卡片（#3670，票面 e2e）：驳回后回到证据页，卡片恰好一张，
  // 表格恰好一行——驳回人是那位财务的显示名，被驳回的裁决是刚才那次
  // payWorker 提交，提交人是提交裁决 Operator 的显示名。定位限定在卡片
  // 内（Card 只是 div 没有 region 角色，用 cardOf 取 h2 的父元素）。
  const rejectionCard = cardOf(page, "Verdict rejections");
  await expect(rejectionCard).toHaveCount(1);
  const rejectionRows = rejectionCard.locator("tbody tr");
  await expect(rejectionRows).toHaveCount(1);
  // 表头六列、「原因」排在最后（#3815）：表头限定在卡片内数——同页
  // Bad-faith 表也有 Reason 列。
  const rejectionHeaders = rejectionCard.locator("thead th");
  await expect(rejectionHeaders).toHaveCount(6);
  await expect(rejectionHeaders.nth(5)).toHaveText("Reason");
  // 列序：驳回人、驳回时间、被驳回的裁决、提交人、提交时间、原因。
  const firstRejectionCells = rejectionRows.first().locator("td");
  await expect(firstRejectionCells).toHaveCount(6);
  await expect(firstRejectionCells.nth(0)).toHaveText("Ops Finance 2397");
  await expect(firstRejectionCells.nth(2)).toHaveText("Pay worker in full");
  await expect(firstRejectionCells.nth(3)).toHaveText("Ops General 2397");
  // 原因单元格（#3673 拆 3，验收标准 2）：显示刚填的原因——输入时首尾
  // 带空白，显示的是 trim 后的原文。
  await expect(firstRejectionCells.nth(5)).toHaveText(REJECTION_REASON);
  await fullPageScreenshot(page, `${SHOTS}/01-rejected-back-to-unruled.png`);

  // general Operator 重新提交（夹具直调）：refundRequester 只退发单方、
  // 不给 Worker 记 PAYABLE（见文件头）。
  await submitMoneyVerdict(ACCOUNTS.operator.id, assignment.id, {
    kind: "refundRequester",
  });

  // 重新打开证据页（reload 重跑 loader）：拿到新裁决与它页面的提交时刻，
  // 「确认」带回的就是这次读到的时刻（防ABA的正路径）。裁决内容行按
  // <dd> 断言——关闭态也渲染的确认弹窗里有同样的裁决文案，整卡 getByText
  // 会撞到两个元素。
  await page.reload();
  await expect(
    rulingCard.getByText("Pending finance confirmation"),
  ).toBeVisible();
  await expect(
    rulingCard.locator("dd").filter({ hasText: "Refund requester in full" }),
  ).toHaveCount(1);
  // 重新提交不改写驳回留痕（#3670）：卡片仍只有第一次驳回的那一行，
  // 原因照旧（重新加载后由 loader 从库里的留痕读出）。
  await expect(rejectionRows).toHaveCount(1);
  await expect(firstRejectionCells.nth(2)).toHaveText("Pay worker in full");
  await expect(firstRejectionCells.nth(5)).toHaveText(REJECTION_REASON);

  // #3814：textarea 里按了回车。换行是控制字符，页面不拦（计数照 trim 后
  // 的长度、按钮可点），服务端回 400 字段错误，提示在卡片层；已填的原因
  // 留在输入框里。裁决仍待财务确认，驳回留痕与账本都不变。
  const lineBreakReason = "Evidence is unclear\nNeed more photos";
  const lineBreakReject = rulingPost();
  await rejectRulingWithReason(page, rulingCard, lineBreakReason);
  expect((await lineBreakReject).status()).toBe(400);
  const reasonAlert = rulingCard.getByRole("alert").filter({
    hasText:
      "The rejection reason contains characters that are not allowed. Write it on a single line, without line breaks, tabs or invisible characters.",
  });
  await expect(reasonAlert).toHaveCount(1);
  await expect(reasonInput).toHaveValue(lineBreakReason);
  await expect(
    rulingCard.getByText("Pending finance confirmation"),
  ).toBeVisible();
  expect(await repo.listLedgerEntries()).toEqual(ledgerBeforeReject);
  expect(await verdictRejectionsFor(assignment.id)).toEqual(
    rejectionsAfterReject,
  );

  // #2407（票面 Browser check 2）：旧页面打开期间，另一位财务驳回、
  // general 重新提交（仍是 refundRequester，见文件头），旧页面带的是上一次
  // 提交的时刻——点「驳回」得 409，显示冲突提示，不驳回自己没看到过的新
  // 裁决；账本不动。
  await rejectMoneyVerdict(ACCOUNTS.otherFinanceOperator.id, assignment.id);
  await submitMoneyVerdict(ACCOUNTS.operator.id, assignment.id, {
    kind: "refundRequester",
  });
  const ledgerBeforeStaleReject = await repo.listLedgerEntries();
  // #2414：点「Reject ruling」前先记下库里的 Dispute 记录与驳回留痕，
  // 409 后逐字段核对 A 的旧页面驳回没落任何痕迹。
  const recordBeforeStaleReject = await disputes().get(assignment.id);
  expect(recordBeforeStaleReject).toBeDefined();
  const rejectionsBeforeStaleReject = await verdictRejectionsFor(assignment.id);
  const staleReject = rulingPost();
  await rejectRulingWithReason(page, rulingCard, REJECTION_REASON);
  expect((await staleReject).status()).toBe(409);
  await expect(
    rulingCard.getByRole("alert").filter({
      hasText:
        "This dispute has already been confirmed, the ruling was rejected or changed, or it is no longer disputed. Reload the page to see the current state.",
    }),
  ).toBeVisible();
  // 卡片层一次只显示这次提交的结果：上一步的原因错误提示不再出现。
  await expect(reasonAlert).toHaveCount(0);
  expect(await repo.listLedgerEntries()).toEqual(ledgerBeforeStaleReject);
  // #2414：409 后直接查库核对——记录与点击前完全相同，仍是新提交的
  // 待确认裁决（refundRequester、没有 confirmedAt）；驳回留痕条数不变，
  // 最后一条是另一位财务驳回上一次提交的那条，没有 A 驳回新裁决的记录。
  const recordAfterStaleReject = await disputes().get(assignment.id);
  expect(recordAfterStaleReject).toEqual(recordBeforeStaleReject);
  expect(recordAfterStaleReject?.verdictKind).toBe("refundRequester");
  expect(recordAfterStaleReject?.confirmedAt).toBeUndefined();
  const rejectionsAfterStaleReject = await verdictRejectionsFor(assignment.id);
  expect(rejectionsAfterStaleReject).toEqual(rejectionsBeforeStaleReject);
  expect(rejectionsAfterStaleReject.at(-1)?.rejected_by).toBe(
    ACCOUNTS.otherFinanceOperator.id,
  );
  await fullPageScreenshot(page, `${SHOTS}/02-stale-reject-conflict.png`);

  // 刷新后新提交的裁决仍待财务确认（没被旧页面驳回），冲突提示消失。
  await page.reload();
  await expect(
    rulingCard.getByText("Pending finance confirmation"),
  ).toBeVisible();
  await expect(
    rulingCard.locator("dd").filter({ hasText: "Refund requester in full" }),
  ).toHaveCount(1);
  await expect(rulingCard.getByRole("alert")).toHaveCount(0);

  // 两次驳回各一行（#3670，票面 e2e）：顺序先旧后新，第二行的驳回人是
  // 另一位财务的显示名、被驳回的裁决是第一次重新提交的
  // refundRequester；页面上那次过期驳回得 409，库里也不落痕（上面已逐
  // 字段核对），卡片行数不增加。
  await expect(rejectionRows).toHaveCount(2);
  await expect(rejectionRows.first().locator("td").nth(0)).toHaveText(
    "Ops Finance 2397",
  );
  await expect(rejectionRows.first().locator("td").nth(2)).toHaveText(
    "Pay worker in full",
  );
  await expect(rejectionRows.nth(1).locator("td").nth(0)).toHaveText(
    "Ops Finance 2397B",
  );
  await expect(rejectionRows.nth(1).locator("td").nth(2)).toHaveText(
    "Refund requester in full",
  );
  // 第二行没有原因（#3815）：命令层不带原因的驳回，原因单元格显示完整
  // 的空值文案；第一行的原因不受影响。先断言该行存在且唯一（#1101），
  // 再断言第六格。
  await expect(
    rejectionRows.filter({ hasText: "Ops Finance 2397B" }),
  ).toHaveCount(1);
  const secondRejectionCells = rejectionRows.nth(1).locator("td");
  await expect(secondRejectionCells).toHaveCount(6);
  await expect(secondRejectionCells.nth(5)).toHaveText(
    "— (no reason recorded)",
  );
  await expect(firstRejectionCells.nth(5)).toHaveText(REJECTION_REASON);
  await fullPageScreenshot(page, `${SHOTS}/02a-two-rejections.png`);

  // #2412：手工构造的驳回请求不带 submittedAt（页面正常走不到）→ 400，
  // 卡片里显示确认、驳回通用的提示（不再只说「这次确认」）；裁决仍待
  // 财务确认、账本不动。用页面内的原生表单提交（整页 POST 回本路由）。
  const ledgerBeforeInvalidReject = await repo.listLedgerEntries();
  /** 页面内现建原生表单提交（整页 POST 回本路由），回状态码。 */
  const nativeRejectPost = async (fields: Record<string, string>) => {
    const response = rulingPost();
    await page.evaluate((fields) => {
      const form = document.createElement("form");
      form.method = "post";
      form.action = window.location.pathname;
      for (const [name, value] of Object.entries(fields)) {
        const input = document.createElement("input");
        input.type = "hidden";
        input.name = name;
        input.value = value;
        form.appendChild(input);
      }
      document.body.appendChild(form);
      form.submit();
    }, fields);
    return (await response).status();
  };
  expect(await nativeRejectPost({ intent: "rejectVerdict" })).toBe(400);
  await expect(
    rulingCard.getByRole("alert").filter({
      hasText:
        "This request did not include the submitted time recorded when the page loaded. Reload the page and try again.",
    }),
  ).toBeVisible();
  await expect(
    rulingCard.getByText("Pending finance confirmation"),
  ).toBeVisible();
  expect(await repo.listLedgerEntries()).toEqual(ledgerBeforeInvalidReject);
  await fullPageScreenshot(
    page,
    `${SHOTS}/02b-reject-without-submitted-at.png`,
  );

  // #3814：禁用的按钮挡不住手工构造的请求。带上真实的提交时刻、原因为
  // 空 → 400 字段错误，卡片层提示填写原因；裁决仍待财务确认，驳回留痕
  // 条数不变、账本不动。
  const pendingRecord = await disputes().get(assignment.id);
  const submittedAt = pendingRecord?.submittedAt;
  expect(submittedAt).toBeDefined();
  expect(
    await nativeRejectPost({
      intent: "rejectVerdict",
      submittedAt: submittedAt!.toISOString(),
      reason: "   ",
    }),
  ).toBe(400);
  await expect(
    rulingCard.getByRole("alert").filter({
      hasText: "Enter a rejection reason.",
    }),
  ).toBeVisible();
  await expect(
    rulingCard.getByText("Pending finance confirmation"),
  ).toBeVisible();
  expect(await verdictRejectionsFor(assignment.id)).toEqual(
    rejectionsAfterStaleReject,
  );
  expect(await repo.listLedgerEntries()).toEqual(ledgerBeforeInvalidReject);

  // 不用 reload：刷新整页 POST 的结果页会重发 POST，改为重新打开证据页。
  await page.goto(`/operator/disputes/${assignment.id}`);
  await waitForHydration(page);
  await expect(rulingCard.getByRole("alert")).toHaveCount(0);

  await rulingCard.getByRole("button", { name: "Confirm ruling" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText(JOB_TITLE);
  await expect(dialog).toContainText("Refund requester in full");
  await expect(dialog).toContainText("NZ$120.00");
  await dialog.getByRole("button", { name: "Confirm and resolve" }).click();

  // 已结案：状态名、确认留痕（displayName 口径）都按新裁决显示，确认与
  // 驳回入口不再出现。
  await expect(rulingCard.getByText("Resolved", { exact: true })).toBeVisible();
  const confirmedByRow = rulingCard
    .locator("dt", { hasText: /^Confirmed by$/ })
    .locator("..");
  await expect(confirmedByRow).toHaveCount(1);
  await expect(confirmedByRow.locator("dd")).toHaveText("Ops Finance 2397");
  await expect(
    rulingCard.getByRole("button", { name: "Reject ruling" }),
  ).toHaveCount(0);
  await fullPageScreenshot(page, `${SHOTS}/03-confirmed-resolved.png`);
});
