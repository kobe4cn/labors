// Audit Log 5c-2/11 的场景走通（#3282，父议题 #3269）：专用财务 Operator
// 登录后从侧栏「Recovery」进入处理页（种子里没有 Recovery 余额，先照
// #334 用例同款直记账本记一对账：GUARANTEE → REQUESTER 与
// RECOVERY:<workerId> → GUARANTEE，金额相同、GUARANTEE 净额恒为 0），
// 给专用 Worker 标为催收中（抽屉里三个表单各有一个 Reason 输入框，按
// 「Mark as collecting」按钮所在的表单限定范围）；再从侧栏「审计记录」
// 进入：按独有理由筛出的行恰好 1 行，逐格断言——时间是时间戳、操作人 =
// 该 Operator 的 displayName、动作 "Recovery marked as collecting"、
// 数据主体 = Worker 名（#3306 起不拼 id）、对象 = recovery + 命令返回
// 的处理记录缩短 id、范围 "Platform"、理由 = 所填文案。照
// operator-ban-audit-scenario 的
// 写法：登录后不许直接输网址，只走导航和页面点击。发码 60 秒 / 号码
// 限频，种子 operator-1 / operator-2 别的 spec 已用过，现建专用账号
//（号段 …3282/3283，不与别的文件共用）。
import { expect, test } from "@playwright/test";

import { repo } from "./support/db";
import { login } from "./support/login";
import { clickNav, forbidDirectNavigation } from "./support/navigation";
import { fullPageScreenshot } from "./support/screenshot";

const WORKER_PHONE = "+64210003282";
const OPERATOR_PHONE = "+64210003283";
const WORKER_NAME = "Recovery Audit 3282";
const OPERATOR_NAME = "Audit Operator 3282";
// 本用例独有：审计页按这段文案 filter 出且只筛出本用例的那一行。
const REASON = "Recovery audit 5c scenario #3282";

test("财务 Operator 从导航「Recovery」标催收中 → 从导航「审计记录」看到这条审计（#3282）", async ({
  page,
}) => {
  const worker = await repo.createUser({
    phone: WORKER_PHONE,
    role: "worker",
    displayName: WORKER_NAME,
  });
  await repo.createUser({
    phone: OPERATOR_PHONE,
    role: "operator",
    displayName: OPERATOR_NAME,
    operatorPermission: "finance",
  });

  // Recovery 余额（operator-names-walkthrough 同款成对账）。
  await repo.appendLedgerEntry({
    at: new Date(),
    from: "GUARANTEE",
    to: "REQUESTER:requester-1",
    amount: 5000,
    memo: "Guarantee payout for recovery audit scenario (e2e fixture)",
  });
  await repo.appendLedgerEntry({
    at: new Date(),
    from: `RECOVERY:${worker!.id}`,
    to: "GUARANTEE",
    amount: 5000,
    memo: "Recovery for recovery audit scenario (e2e fixture)",
  });

  await login(page, OPERATOR_PHONE, "/operator/jobs");
  forbidDirectNavigation(page);

  // 1. 导航「Recovery」进处理页：专用 Worker 一行，欠 NZ$50.00。
  await clickNav(page, /Operator main navigation/, /^Recovery$/);
  await expect(page).toHaveURL(/\/operator\/recoveries$/);
  const row = page.getByRole("row", { name: /^Recovery Audit 3282\b/ });
  await expect(row).toHaveCount(1);
  await expect(row.getByText("NZ$50.00", { exact: true })).toHaveCount(1);

  // 2. Handle 开抽屉，在「Mark as collecting」所在表单里填独有理由提交：
  //    成功后抽屉关闭，行上最新处理变为 Collecting。
  await row.getByRole("button", { name: "Handle" }).click();
  const drawer = page.getByRole("dialog");
  await expect(drawer).toBeVisible();
  // 抽屉里三个表单各有一个 Reason 输入框：先断言恰好三个，再按表单限定。
  const forms = drawer.locator("form");
  await expect(forms).toHaveCount(3);
  const collectingForm = forms.filter({ hasText: "Mark as collecting" });
  await expect(collectingForm).toHaveCount(1);
  await collectingForm.getByLabel("Reason").fill(REASON);
  await collectingForm
    .getByRole("button", { name: "Mark as collecting" })
    .click();
  await expect(drawer).not.toBeVisible();
  await expect(row.getByText("Collecting")).toHaveCount(1);
  await fullPageScreenshot(page, "test-results/3282-recovery-desktop-en.png");

  // 3. 命令返回的处理记录 id（审计对象列 = recovery + 这个 id）。
  const actions = await repo.listRecoveryActions();
  const recorded = actions.find(
    (action) => action.workerId === worker!.id && action.kind === "collecting",
  );
  expect(recorded).toBeDefined();

  // 4. 导航「审计记录」进审计页：按理由筛出恰好 1 行，逐格断言。
  await clickNav(page, /Operator main navigation/, /^Audit log$/);
  await expect(page).toHaveURL(/\/operator\/audit-log$/);
  await expect(
    page.getByRole("heading", { level: 1, name: "Audit log" }),
  ).toBeVisible();

  const auditRows = page
    .getByRole("main")
    .getByRole("row")
    .filter({ hasText: REASON });
  await expect(auditRows).toHaveCount(1);
  // 时间列只断言非空时间戳；其余六格逐一对比（#1101：按元素断言）。
  await expect(auditRows.nth(0).getByRole("cell")).toHaveText([
    /\S/,
    OPERATOR_NAME,
    "Recovery marked as collecting",
    WORKER_NAME,
    // 对象列显缩短 id（UUID 前 8 位 + 「…」，#3306）。
    `recovery ${recorded!.id.slice(0, 8)}…`,
    "Platform",
    REASON,
  ]);
  await fullPageScreenshot(page, "test-results/3282-audit-desktop-en.png");
});
