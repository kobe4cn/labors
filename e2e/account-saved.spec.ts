// 账号页保存显示名的「已保存」提示（#2832）的浏览器验收。e2e 用生产构建。
// 照 main-flow.spec.ts「账号页」用例的写法：Requester 从顶部条的用户菜单
// （Account 链接）进 /account，改姓名保存后等 POST 返回再断言——保存前后
// 输入框的 DOM 值可能一样（都是重验证后的值），click 只保证事件发出。
//
// 服务端契约（302 改 data()、400 只带错误码、不回显原文）由
// app/routes/account.test.ts 覆盖；main-flow.spec.ts 已覆盖填写、清空、
// 超长报错——本 spec 只补它没覆盖的「已保存」提示（role="status"）：
// 成功后出现且唯一、刷新后消失、输入框保留新姓名；带控制字符的姓名
// 400 报错时不出现（与错误提示并存会让用户以为坏值已存上）。
// 发码有 60 秒限频，本 spec 现建一个专用 Requester（号段 …2790，不与
// 别的文件共用）。
import { expect, test } from "@playwright/test";

import { repo } from "./support/db";
import { login } from "./support/login";
import { fullPageScreenshot } from "./support/screenshot";

const REQUESTER_PHONE = "+6421002790";
const NEW_NAME = "Aroha Saved 2790";

test("Requester 在 /account 保存显示名后看到「已保存」提示（#2832）", async ({
  page,
}) => {
  await repo.createUser({
    id: "requester-2832",
    phone: REQUESTER_PHONE,
    role: "requester",
  });
  // 1. 从用户菜单进 Account：登录落到 Requester 角色首页，顶部条有
  //    唯一的 Account 链接（root.tsx 已登录才出现），点进 /account。
  await login(page, REQUESTER_PHONE, "/");
  const accountLink = page.getByRole("link", { name: "Account" });
  await expect(accountLink).toBeVisible();
  await accountLink.click();
  await expect(page).toHaveURL(/\/account$/);

  const nameInput = page.getByLabel("Display name");
  const saveButton = page.getByRole("button", { name: "Save" });
  await expect(nameInput).toHaveValue("");
  await expect(saveButton).toBeEnabled();

  // 2. 改姓名保存：等 POST 真正返回再断言（写法照 main-flow），「已保存」
  //    提示出现且唯一、输入框是新姓名。
  await nameInput.fill(NEW_NAME);
  await Promise.all([
    page.waitForResponse(
      (res) =>
        res.request().method() === "POST" &&
        new URL(res.url()).pathname.startsWith("/account"),
    ),
    saveButton.click(),
  ]);
  const savedStatus = page.getByRole("status");
  await expect(savedStatus).toHaveCount(1);
  await expect(savedStatus).toHaveText("Saved.");
  await expect(nameInput).toHaveValue(NEW_NAME);
  // 库里现读也是新值（不只当前页的即时反馈）。
  expect(
    (await repo.getUser("requester-2832"))?.displayName ?? null,
  ).toBe(NEW_NAME);
  await fullPageScreenshot(
    page,
    "test-results/requester-2832-account-saved-en.png",
  );

  // 3. 刷新：输入框仍是新姓名，「已保存」提示消失（动作数据不进新文档）。
  await page.reload();
  await expect(page.getByLabel("Display name")).toHaveValue(NEW_NAME);
  await expect(page.getByRole("status")).toHaveCount(0);

  // 4. 带控制字符（TAB）的姓名保存：400 报错、「已保存」提示不出现——
  //    错误提示存在且唯一，输入框回到 loader 的旧姓名（不回显提交原文）。
  await nameInput.fill(`\t${NEW_NAME}`);
  await Promise.all([
    page.waitForResponse(
      (res) =>
        res.request().method() === "POST" &&
        new URL(res.url()).pathname.startsWith("/account"),
    ),
    saveButton.click(),
  ]);
  const errorText = page.getByText(
    "The name contains characters that are not allowed.",
  );
  await expect(errorText).toHaveCount(1);
  await expect(page.getByRole("status")).toHaveCount(0);
  await expect(nameInput).toHaveValue(NEW_NAME);
});
