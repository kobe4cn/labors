// 显示名连续提交非法值时输入框不回显原文（#3692，AUTH-043 前半，ADR 0013）
// 的浏览器验收。服务端契约（400 只带错误码、渲染页面不含提交串）由
// app/routes/account.test.ts 覆盖；静态渲染测不出「第二次 400」：第一次
// 400 把 key 里的动作状态换成 rejected、输入框重挂回旧值，第二次 400 时
// 动作状态和姓名都没变、key 不变就不重挂，输入框留在提交的非法原文——
// 只有在浏览器里连续提交才能抓住（#3692 验收标准 1）。
// 照 account-saved.spec.ts 的写法：自建专用 Requester（号段 …3692，不与
// 别的文件共用），等 POST 真正返回再断言。纯空白现在是非法值、报 blank
//（#3696，覆盖在 app/routes/account.test.ts），这里的两个非法值仍取
// 控制字符与超长、错误码不同。e2e 与截图用虚构姓名
// （ADR 0013：日志 / 错误信息不出现姓名原文）。
// 错误态截图用 iPhone 15（393×852@3，写法同 worker-ban.spec.ts 的
// iphoneShot）；错误提示由 actionData 渲染、整页导航就没了，所以截图的
// context 里把两次非法提交原样重做一遍，截「第二次非法提交之后」的页面。
import { expect, test, type Browser, type Page } from "@playwright/test";

import { repo } from "./support/db";
import { login } from "./support/login";

const REQUESTER_PHONE = "+6421003692";
// 先保存合法名，作为后续每次 400 回落的「loader 旧值」；两个非法值一个
// 触控制字符（TAB）、一个触超长（90 字 > 80 上限），错误码不同。
const SAVED_NAME = "Zoe Test 3692";
const TAB_NAME = `\t${SAVED_NAME}`;
const TOO_LONG_NAME = "Zq".repeat(45);

const INVALID_CHARS_TEXT = "The name contains characters that are not allowed.";
const TOO_LONG_TEXT = "The name is limited to 80 characters.";

// iPhone 15（393×852，#3692 验收标准 2 的截图机型）。
const IPHONE_15 = { width: 393, height: 852 };

/** 填显示名并点保存，等 POST 真正返回再让调用方断言（写法照
 * account-saved.spec.ts：保存前后输入框的 DOM 值可能一样，click 只保证
 * 事件发出）。 */
async function saveName(page: Page, value: string): Promise<void> {
  const nameInput = page.getByLabel("Display name");
  const saveButton = page.getByRole("button", { name: "Save" });
  await nameInput.fill(value);
  await Promise.all([
    page.waitForResponse(
      (res) =>
        res.request().method() === "POST" &&
        new URL(res.url()).pathname.startsWith("/account"),
    ),
    saveButton.click(),
  ]);
}

test("连续两次非法显示名 400 后输入框都回到旧值，不回显提交原文（#3692）", async ({
  page,
  browser,
}) => {
  await repo.createUser({
    id: "requester-3692",
    phone: REQUESTER_PHONE,
    role: "requester",
  });
  // 从顶栏用户菜单的 Account 链接进 /account（入口见议题正文）。
  await login(page, REQUESTER_PHONE, "/");
  const accountLink = page.getByRole("link", { name: "Account" });
  await expect(accountLink).toBeVisible();
  await accountLink.click();
  await expect(page).toHaveURL(/\/account$/);

  const nameInput = page.getByLabel("Display name");
  await expect(nameInput).toHaveValue("");

  // 先保存合法名。
  await saveName(page, SAVED_NAME);
  await expect(nameInput).toHaveValue(SAVED_NAME);

  // 第一次非法提交（控制字符 TAB）：错误提示存在且唯一，输入框回到
  // loader 的旧名，不是提交原文。
  await saveName(page, TAB_NAME);
  await expect(page.getByText(INVALID_CHARS_TEXT)).toHaveCount(1);
  await expect(nameInput).toHaveValue(SAVED_NAME);

  // 第二次非法提交（超长，错误码不同）：仍恰好一条错误提示（上一次的
  // 被替换），输入框仍是 loader 的旧名——key 不变不重挂的话这里会留着
  // TOO_LONG_NAME（#3692 要挡的回归）。
  await saveName(page, TOO_LONG_NAME);
  await expect(page.getByText(TOO_LONG_TEXT)).toHaveCount(1);
  await expect(page.getByText(INVALID_CHARS_TEXT)).toHaveCount(0);
  await expect(nameInput).toHaveValue(SAVED_NAME);

  // iPhone 15（393×852@3）错误态截图：新 context 里 networkidle 等水合
  // 结束（写法同 fee-rates-walkthrough），把两次非法提交重做一遍再截，
  // 断言出图尺寸 = 视口 × DPR（写法同 worker-ban.spec.ts）。
  const context = await browser.newContext({
    viewport: IPHONE_15,
    deviceScaleFactor: 3,
    storageState: await page.context().storageState(),
  });
  try {
    const shotPage = await context.newPage();
    await shotPage.goto("/account", { waitUntil: "networkidle" });
    await expect(shotPage.getByLabel("Display name")).toHaveValue(SAVED_NAME);
    await saveName(shotPage, TAB_NAME);
    await expect(shotPage.getByText(INVALID_CHARS_TEXT)).toHaveCount(1);
    await expect(shotPage.getByLabel("Display name")).toHaveValue(SAVED_NAME);
    await saveName(shotPage, TOO_LONG_NAME);
    await expect(shotPage.getByText(TOO_LONG_TEXT)).toHaveCount(1);
    await expect(shotPage.getByLabel("Display name")).toHaveValue(SAVED_NAME);
    const png = await shotPage.screenshot({
      path: "test-results/account-display-name-resubmit/iphone15-display-name-error.png",
    });
    expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([
      IPHONE_15.width * 3,
      IPHONE_15.height * 3,
    ]);
  } finally {
    await context.close();
  }
});
