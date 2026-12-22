// 新注册 Worker 的引导（#1535，照票面 Browser check）：新号码选 Worker
// 注册后落在 /worker/jobs——资料（服务区域、Category）没填，可见性过滤
// 下什么单都看不到，页面顶部要有「资料未填全」提示和去 /worker/me 的
// 链接，空列表换成「先完成资料」文案；点链接填好资料保存后回来，提示
// 消失、空列表恢复原文案。
//
// 注册照 legal-entry-scenario.spec.ts 的 submitVerifyAsNewNumber：生产
// 构建点 UI 发码走真实短信（必然 503），发码由测试进程直调（写法同
// support/login），浏览器只提交 intent=verify 的原生表单；不带 role 时
// action 返回 400 + step=role，停在选角色步骤，再点 Worker 按钮建号。
// 发码 60 秒限频：本 spec 用专用号码 …000181（legal-entry 用 …179/180、
// operator-names-walkthrough 用 …185–187，占用情况见各 spec 头注释）。
//
// 资料填惠灵顿的 Te Aro / Wellington（nz-suburbs 表里有）：e2e 的 Job
// 都在奥克兰（publishMainFlowJob 的 Mount Wellington / Ponsonby），500
// 公里外没有匹配的单，最后一步的空列表断言不随其他 spec 留下的单波动。
import { expect, test, type Page } from "@playwright/test";

import { createOtpService } from "../app/auth/otp-service";
import { FakeSmsSender } from "../app/core/fakes";
import { repo } from "./support/db";
import { clickNav } from "./support/navigation";
import { submitNativeForm } from "./support/native-form";

const NEW_WORKER_PHONE = "+64210000181";

/** 新号码发码 → 提交不带 role 的 verify → 选 Worker 建号，落到 /worker/jobs。 */
async function registerAsNewWorker(page: Page): Promise<void> {
  const sms = new FakeSmsSender();
  const otp = createOtpService({ repo, clock: { now: () => new Date() }, sms });
  const requested = await otp.requestCode(NEW_WORKER_PHONE);
  if (!requested.ok) {
    throw new Error(`requestCode 失败：${JSON.stringify(requested)}`);
  }
  const code = (sms.sent.at(-1)?.message ?? "").match(/(\d{6})/)?.[1];
  if (!code) {
    throw new Error("短信里取不出 6 位验证码");
  }

  await page.goto("/login");
  await submitNativeForm(page, "/login", {
    intent: "verify",
    phone: NEW_WORKER_PHONE,
    code,
    redirectTo: "/",
  });
  // 不带 role 的 verify：action 返回 400 + step=role，停在选角色步骤。
  await expect(page).toHaveURL(/\/login$/);
  await expect(
    page.getByRole("heading", { name: "Choose your role" }),
  ).toBeVisible();
  await page
    .getByRole("button", { name: "Worker — grab and complete jobs" })
    .click();
  // 注册成功：落到 Worker 的角色首页（接单列表）。
  await expect(page).toHaveURL(/\/worker\/jobs$/);
}

test("新 Worker 看到资料引导，填完资料后提示消失（#1535）", async ({
  page,
}) => {
  await registerAsNewWorker(page);

  // 顶部提示（info Alert，role="status"）：标题 + 正文 + 去「我的」的链接。
  await expect(page.getByRole("status")).toContainText("Profile incomplete");
  const profileLink = page.getByRole("link", {
    name: "Complete your profile",
  });
  await expect(profileLink).toHaveCount(1);
  await expect(profileLink).toHaveAttribute("href", "/worker/me");
  // 空列表换成「先完成资料」文案（没填资料时可见性过滤下什么都看不到），
  // 不再是原文案。
  await expect(
    page.getByText("Finish your profile to see matched jobs"),
  ).toBeVisible();
  await expect(page.getByText("No open jobs right now")).toHaveCount(0);

  // 点提示里的链接：进「我的」。
  await profileLink.click();
  await expect(page).toHaveURL(/\/worker\/me$/);

  // 填资料：Te Aro / Wellington、半径 5、勾第一个 Category，保存不跳转，
  // 页面显示 Saved.（/worker/me 保存后不跳转，票面 Watch out）。#2460 起
  // 先选城市再选城区：城市是下拉（selectOption），城区在 combobox 里输入
  // 过滤、从候选里选中（换城市会清空已选城区，所以城市先选）。
  await page.getByLabel("City").selectOption("Wellington");
  const suburbBox = page.getByLabel("Home suburb");
  await suburbBox.fill("Te Aro");
  // 在城区 listbox 里精确匹配：城市下拉也有 role=option（如 Te Aroha）。
  await page
    .getByRole("listbox", { name: "Suburb options" })
    .getByRole("option", { name: "Te Aro", exact: true })
    .click();
  await expect(suburbBox).toHaveValue("Te Aro");
  await page.getByLabel("Service radius (km)").fill("5");
  await page.locator('input[name="categoryIds"]').first().check();
  const profileSave = page
    .getByRole("form", { name: "Service area", exact: true })
    .getByRole("button", { name: "Save", exact: true });
  await profileSave.click();
  await expect(page.getByText("Saved.", { exact: true })).toBeVisible();

  // 底栏「Jobs」回接单列表：提示消失，空列表恢复原文案（Te Aro 附近
  // 没有 e2e 留下的可抢单）。
  await clickNav(page, /^Worker main navigation$/, /^Jobs$/);
  await expect(page).toHaveURL(/\/worker\/jobs$/);
  await expect(page.getByText("Profile incomplete")).toHaveCount(0);
  await expect(page.getByText("No open jobs right now")).toBeVisible();
});
