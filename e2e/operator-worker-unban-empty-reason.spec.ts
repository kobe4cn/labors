// Unban 理由为空 / 纯空白时在字段旁提示（#3694，ORG-037）：已 Ban 行的
// 解除提交理由为空或纯空白，服务端 parseBanReason 拒成 400
// invalid_reason，页面把错误落回对应行——理由框 aria-invalid="true"、
// aria-describedby 指向的错误提示可见（与下 Ban 同一条文案），该行仍显示
// Banned，且不写解除事件。照 operator-worker-ban.spec.ts 写：专用
// Operator / Worker（号段 …03694/03695，不与别的文件共用），不 Ban 共享
// 种子账号（别的 spec 会用）；登录后只走导航和页面点击。
import { expect, test, type Locator } from "@playwright/test";

import { repo } from "./support/db";
import { login } from "./support/login";
import { clickNav, forbidDirectNavigation } from "./support/navigation";

const WORKER_PHONE = "+64210003694";
const OPERATOR_PHONE = "+64210003695";
const WORKER_NAME = "Unban Reason 3694";
const OPERATOR_NAME = "Unban Operator 3694";
const BAN_REASON = "Ban before unban hint #3694";
const UNBAN_REASON = "Unban after hint #3694";
// 与 Ban 共用的理由错误文案（operator.workers.form.error.invalid_reason）。
const REASON_ERROR_EN =
  "The reason is invalid. Enter text that is not empty and contains no control characters.";

test("Unban 理由为空 / 纯空白：理由框旁提示、行仍 Banned、不写解除事件（#3694）", async ({
  page,
}) => {
  await repo.createUser({
    phone: WORKER_PHONE,
    role: "worker",
    displayName: WORKER_NAME,
  });
  await repo.createUser({
    phone: OPERATOR_PHONE,
    role: "operator",
    displayName: OPERATOR_NAME,
  });
  const worker = await repo.getUserByPhone(WORKER_PHONE);
  expect(worker).toBeDefined();

  // 登录落到 Operator 首页，再从导航「Workers」进列表（票面入口）。
  await login(page, OPERATOR_PHONE, "/operator/jobs");
  forbidDirectNavigation(page);
  await clickNav(page, /^Operator main navigation$/, /^Workers$/);
  await expect(page).toHaveURL(/\/operator\/workers$/);

  const row = page.getByRole("row", { name: /^Unban Reason 3694\b/ });
  await expect(row).toHaveCount(1);
  await expect(row.getByRole("cell").nth(1)).toHaveText("Not banned");

  // 先用合法理由下 Ban（不设到期）：行变 Banned，历史一条。
  await row.getByLabel("Reason").fill(BAN_REASON);
  await row.getByRole("button", { name: "Ban", exact: true }).click();
  await expect(row.getByRole("cell").nth(1)).toHaveText("Banned");
  expect(await repo.listWorkerBanEvents(worker!.id)).toHaveLength(1);

  // 1. 理由留空点 Unban：理由框 aria-invalid，描述指向的错误提示可见，
  //    行仍 Banned，解除事件没写入。
  await row.getByLabel("Reason").fill("");
  await row.getByRole("button", { name: "Unban", exact: true }).click();
  await expectUnbanRejected(row, worker!.id);

  // 2. 理由只填空格点 Unban：同样提示，状态不变。
  await row.getByLabel("Reason").fill("   ");
  await row.getByRole("button", { name: "Unban", exact: true }).click();
  await expectUnbanRejected(row, worker!.id);

  // 3. 填合法理由解除成功：提示消失，行回到 Not banned，历史两条。
  //    上两步若整个没提交成功（点击被吞），这里的状态与条数断言会红。
  await row.getByLabel("Reason").fill(UNBAN_REASON);
  await row.getByRole("button", { name: "Unban", exact: true }).click();
  await expect(row.getByRole("cell").nth(1)).toHaveText("Not banned");
  const hint = row.getByText(REASON_ERROR_EN, { exact: true });
  await expect(hint).toHaveCount(0);
  const events = await repo.listWorkerBanEvents(worker!.id);
  expect(events).toHaveLength(2);
  expect(events[1]).toMatchObject({ action: "unban", reason: UNBAN_REASON });
});

/** 被拒后的页面断言：aria-invalid、提示可见且被 aria-describedby 指向、
 *  行仍 Banned、解除事件没写入。空理由与纯空白两步共用。 */
async function expectUnbanRejected(
  row: Locator,
  workerId: string,
): Promise<void> {
  const reasonBox = row.getByLabel("Reason");
  await expect(reasonBox).toHaveAttribute("aria-invalid", "true");
  const hint = row.getByText(REASON_ERROR_EN, { exact: true });
  await expect(hint).toBeVisible();
  // 理由框的 aria-describedby 指向这条提示（help 之后第二段是 error）。
  const describedBy = await reasonBox.getAttribute("aria-describedby");
  expect(describedBy).not.toBeNull();
  const hintId = await hint.getAttribute("id");
  expect((describedBy ?? "").split(" ")).toContain(hintId);
  await expect(row.getByRole("cell").nth(1)).toHaveText("Banned");
  const events = await repo.listWorkerBanEvents(workerId);
  expect(events).toHaveLength(1);
  expect(events[0]).toMatchObject({ action: "ban", reason: BAN_REASON });
}
