// Audit Log 4d/11 的场景走通（#3241，父议题 #3101）：专用 general
// Operator 登录后从侧栏「Workers」进入，给专用 Worker 下 Ban（独有理由
// 文案，行内表单），该行变为 Banned；再从侧栏「审计记录」进入：按理由
// 筛出的行恰好 1 行，七个单元格逐一对上——时间是时间戳、操作人 = 该
// Operator 的 displayName、动作 "Worker banned"、数据主体 = Worker 名
//（#3306 起不拼 id）、对象 = worker + 缩短 id、范围 "Platform"、理由 =
// 所填文案。照
// operator-worker-ban 的写法：登录后不许直接输网址，只走导航和页面点击。
// 发码 60 秒 / 号码限频，种子 operator-1 / operator-2 别的 spec 已用过，
// 现建专用账号（号段 …3241/3242，不与别的文件共用）；不 Ban 共享种子
// worker-1 / worker-2（main-flow 依赖）。桌面截图附 PR。
import { expect, test } from "@playwright/test";

import { repo } from "./support/db";
import { login } from "./support/login";
import { clickNav, forbidDirectNavigation } from "./support/navigation";
import { fullPageScreenshot } from "./support/screenshot";

const WORKER_PHONE = "+64210003241";
const OPERATOR_PHONE = "+64210003242";
const WORKER_NAME = "Ban Audit 3241";
const OPERATOR_NAME = "Audit Operator 3241";
// 本用例独有：审计页按这段文案 filter 出且只筛出本用例的那一行。
const BAN_REASON = "Audit 4d scenario #3241";

test("Operator 从导航「Workers」下 Ban → 从导航「审计记录」看到这条审计（#3241）", async ({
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
    operatorPermission: "general",
  });

  await login(page, OPERATOR_PHONE, "/operator/jobs");
  forbidDirectNavigation(page);

  // 1. 导航「Workers」进列表：专用 Worker 一行，未被 Ban。
  await clickNav(page, /Operator main navigation/, /^Workers$/);
  await expect(page).toHaveURL(/\/operator\/workers$/);
  const row = page.getByRole("row", { name: /^Ban Audit 3241\b/ });
  await expect(row).toHaveCount(1);
  await expect(row.getByRole("cell").nth(1)).toHaveText("Not banned");

  // 2. 行内填独有理由下 Ban：该行变为 Banned（无到期日）。
  await row.getByLabel("Reason").fill(BAN_REASON);
  await row.getByRole("button", { name: "Ban", exact: true }).click();
  await expect(row.getByRole("cell").nth(1)).toHaveText("Banned");
  await fullPageScreenshot(page, "test-results/3241-ban-desktop-en.png");

  // 3. 导航「审计记录」进审计页：按理由筛出恰好 1 行，逐格断言。
  await clickNav(page, /Operator main navigation/, /^Audit log$/);
  await expect(page).toHaveURL(/\/operator\/audit-log$/);
  await expect(
    page.getByRole("heading", { level: 1, name: "Audit log" }),
  ).toBeVisible();
  await expect(
    page
      .getByRole("navigation", { name: /Operator main navigation/ })
      .getByRole("link", { name: "Audit log", exact: true }),
  ).toHaveAttribute("aria-current", "page");

  const auditRows = page
    .getByRole("main")
    .getByRole("row")
    .filter({ hasText: BAN_REASON });
  await expect(auditRows).toHaveCount(1);
  // 时间列只断言非空时间戳；其余六格逐一对比（#1101：按元素断言）。
  await expect(auditRows.nth(0).getByRole("cell")).toHaveText([
    /\S/,
    OPERATOR_NAME,
    "Worker banned",
    WORKER_NAME,
    // 对象列显缩短 id（UUID 前 8 位 + 「…」，#3306）。
    `worker ${worker!.id.slice(0, 8)}…`,
    "Platform",
    BAN_REASON,
  ]);
  await fullPageScreenshot(page, "test-results/3241-audit-desktop-en.png");
});
