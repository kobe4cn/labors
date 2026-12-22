// 资料页保存失败滚动并聚焦第一个出错字段 e2e（#2465，父票 #2457 的
// Scenario 一步）：Worker 在 /worker/me 的任一表单保存失败后，焦点自动
// 落到这张表单里第一个出错字段并滚进视口——手机上点底部保存按钮后不用
// 往回翻找报错。三张表单共用一个 action，trigger 按 intent 收窄：本表单
// 出错不把焦点带去别的表单，资料表单的半径框是天然的对照组。
//
// 自成一个文件：账号本文件专用（worker-2465 / +64212465001），不碰
// main-flow 的种子账号。发码 60 秒限频，整场只登录一次，登录直接落在
// /worker/me（写法同 logout.spec）。视口 390×844（票面 Browser check 的
// 手机视口）。滚动聚焦是浏览器行为，单测（node 环境）只锁得了标记与接
// 线，真实聚焦与视口断言在这里覆盖。
//
// 工种不勾仍然合法（#2465 的 decided 评论选 A）：工种报错只在提交停用
// 或未知 id 时出现，DOM 标记由 worker.me.test.ts 覆盖；本文件用会报错
// 的字段（半径 outOfRange、银行账号格式）演示滚动与聚焦。
import {
  expect,
  test,
  type BrowserContext,
  type Locator,
  type Page,
} from "@playwright/test";

import { PRESET_CATEGORIES } from "../app/core/category";
import { EQUIPMENT_IDS } from "../app/core/equipment";
import { repo } from "./support/db";
import { login } from "./support/login";

const WORKER = {
  id: "worker-2465",
  phone: "+64212465001",
  role: "worker" as const,
};
const VIEWPORT = { width: 390, height: 844 };

/** 半径 outOfRange、银行账号格式的报错文字（en 字典，界面默认 en）。 */
const RADIUS_ERROR = "The radius must be a whole number from 1 to 200.";
const BANK_ERROR_PREFIX =
  "Enter the bank account number as BB-bbbb-AAAAAAA-SSS";

/** 字段就近的报错段落：aria-describedby 里 help 在前、错误在后，取最后一段。 */
async function fieldError(field: Locator): Promise<Locator> {
  const describedBy = await field.getAttribute("aria-describedby");
  const errorId = describedBy?.split(" ").at(-1) ?? "";
  return field.page().locator(`[id="${errorId}"]`);
}

let page: Page;
let context: BrowserContext;

test.describe.serial("保存失败聚焦第一个出错字段（#2465）", () => {
  test.beforeAll(async ({ browser }) => {
    // 建号查重再插：超时重跑 beforeAll 会撞 users 主键（写法同
    // address-keyboard-viewport）。saveWorkerProfile 是 upsert，重跑安全。
    if ((await repo.getUser(WORKER.id)) === undefined) {
      await repo.createUser(WORKER);
    }
    // Jobs 可见性按资料过滤：先写一份有效资料，本票只测保存失败路径。
    await repo.saveWorkerProfile({
      userId: WORKER.id,
      homeSuburb: "Ōtāhuhu",
      homeCity: "Auckland",
      radiusKm: 50,
      categoryIds: PRESET_CATEGORIES.map((category) => category.id),
      equipment: [...EQUIPMENT_IDS],
    });
    context = await browser.newContext({ viewport: VIEWPORT });
    page = await context.newPage();
    await login(page, WORKER.phone, "/worker/me");
  });

  test.afterAll(async () => {
    await context.close();
  });

  // 验收标准（Browser check 1）：资料表单半径填 0 保存，半径框获得焦点、
  // 报错文字在视口内。
  test("资料表单半径 outOfRange：保存后半径框聚焦、报错在视口内", async () => {
    const profileForm = page.getByRole("form", {
      name: "Service area",
      exact: true,
    });
    const radius = profileForm.locator('input[name="radiusKm"]');
    await expect(radius).toHaveCount(1);
    await radius.fill("0");

    // 点底部的保存按钮（click 自带滚动到底）：失败后焦点应自己回到半径框。
    await profileForm
      .getByRole("button", { name: "Save", exact: true })
      .click();

    await expect(radius).toBeFocused();
    // 报错文字与半径框经 aria-describedby 关联，按元素断言在视口内。
    const radiusError = await fieldError(radius);
    await expect(radiusError).toBeInViewport();
    await expect(radiusError).toContainText(RADIUS_ERROR);
  });

  // 验收标准（Browser check 2）：银行表单账号非法，保存后账号框聚焦，
  // 资料表单的半径框不获得焦点——trigger 按 intent 收窄，不跨表单。
  test("银行表单账号非法：保存后账号框聚焦，资料表单字段不聚焦", async () => {
    const bankForm = page.getByRole("form", {
      name: "Bank account for payouts",
      exact: true,
    });
    const accountNumber = bankForm.locator('input[name="accountNumber"]');
    await expect(accountNumber).toHaveCount(1);
    // 户名先填合法值：两个框各自校验，空户名自己的错会排到账号前面，
    // 第一个出错字段就不再是账号框。
    await bankForm.locator('input[name="accountName"]').fill("E2E Worker");
    await accountNumber.fill("12");
    await bankForm
      .getByRole("button", { name: "Save", exact: true })
      .click();

    await expect(accountNumber).toBeFocused();
    const bankError = await fieldError(accountNumber);
    await expect(bankError).toBeInViewport();
    await expect(bankError).toContainText(BANK_ERROR_PREFIX);

    // 对照组：资料表单的半径框存在且唯一，但没有获得焦点。
    const radius = page
      .getByRole("form", { name: "Service area", exact: true })
      .locator('input[name="radiusKm"]');
    await expect(radius).toHaveCount(1);
    await expect(radius).not.toBeFocused();
  });
});
