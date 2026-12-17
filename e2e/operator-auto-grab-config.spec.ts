// Operator 在开放阶段配置页配置自动抢单参数（#1896，#1112 拆 3/3，
// ADR 0014）的浏览器验收。e2e 用生产构建。照 main-flow.spec.ts「Operator
// 配置开放阶段时长」（#737）与 operator-bonus.spec.ts 的写法：
// finance Operator 从 Category 页页头链接进 /operator/open-phases，
// 自动抢单一块显示默认值 2 / 3 / 60 / 60；改每天上限保存后看到成功提示
// （role="status"）与新值；填非法值留在本页、字段下报错、其余字段保留。
// 发码有 60 秒 / 号码的限频（operator-1 / operator-2 在别的 spec 已登录），
// 本 spec 现建一个专用 finance Operator（号段 …190，不与别的文件共用）。
// auto_grab_config 不进 truncateAll（#1894）：finally 把开场读到的配置
// 原样写回，不污染之后的用例。
import { expect, test } from "@playwright/test";

import { repo } from "./support/db";
import { login } from "./support/login";
import { fullPageScreenshot } from "./support/screenshot";

const OPERATOR_PHONE = "+64210000190";

/** 自动抢单一块的保存按钮：页面现在有两张表单、两个「Save changes」，
 *  按含自动抢单字段的表单收窄（写法照 #1101 的按元素断言）。 */
function autoGrabSaveButton(page: import("@playwright/test").Page) {
  return page
    .locator("form")
    .filter({ has: page.getByLabel("Daily auto-grab cap (grabs)") })
    .getByRole("button", { name: "Save changes" });
}

test("Operator 配置自动抢单参数：保存成功提示与新值、非法值字段错误（#1896）", async ({
  page,
}) => {
  await repo.createUser({
    id: "operator-1896",
    phone: OPERATOR_PHONE,
    role: "operator",
    operatorPermission: "finance",
  });
  const initial = await repo.getAutoGrabConfig();
  try {
    // 1. 从 Category 页页头的「Open phases」链接进入配置页。
    await login(page, OPERATOR_PHONE, "/operator/categories");
    await page.getByRole("link", { name: "Open phases" }).click();
    await expect(page).toHaveURL(/\/operator\/open-phases$/);

    // 2. 开场：自动抢单一块渲染，四个输入框显示迁移默认 2 / 3 / 60 / 60。
    await expect(
      page.getByRole("heading", { name: "Auto-grab" }),
    ).toBeVisible();
    const manual = page.getByLabel("Manual grab period (minutes)");
    const dailyCap = page.getByLabel("Daily auto-grab cap (grabs)");
    const interval = page.getByLabel("Minimum interval between auto-grabs (minutes)");
    const reliability = page.getByLabel("Reliability threshold (0–100)");
    await expect(manual).toHaveValue("2");
    await expect(dailyCap).toHaveValue("3");
    await expect(interval).toHaveValue("60");
    await expect(reliability).toHaveValue("60");

    // 3. 每天上限改 5 保存：等 POST 返回再往下，回本页带 ?saved=autoGrab，
    //    成功提示（role="status"）出现、输入框显示新值。截保存成功图。
    await dailyCap.fill("5");
    await Promise.all([
      page.waitForResponse(
        (res) =>
          res.request().method() === "POST" &&
          new URL(res.url()).pathname.startsWith("/operator/open-phases"),
      ),
      autoGrabSaveButton(page).click(),
    ]);
    await expect(page).toHaveURL(/\/operator\/open-phases\?saved=autoGrab$/);
    const status = page.getByRole("status");
    await expect(status).toHaveCount(1);
    await expect(status).toHaveText("Auto-grab settings saved.");
    await expect(dailyCap).toHaveValue("5");
    // 库里现读也是新值（不只当前页的即时反馈）。
    expect((await repo.getAutoGrabConfig()).dailyCap).toBe(5);
    await fullPageScreenshot(
      page,
      "test-results/operator-1896-auto-grab-saved-en.png",
    );

    // 4. 最低间隔填 -1 保存：留在本页（400 不写库），错误就近落在该字段
    //    （aria-describedby 指向那条错误）、aria-invalid，原样回填 -1；
    //    其他字段保留刚保存的值，也不背错误。截字段错误图。
    //    错误与 aria-describedby 要等 400 渲染后才出现：先等错误文本
    //    出现且只有这一条（自动重试），再读输入框的属性。
    await interval.fill("-1");
    await autoGrabSaveButton(page).click();
    await expect(page.getByText("Enter a valid value.")).toHaveCount(1);
    // 刚才的保存成功提示不能和字段错误同时出现（URL 不再带
    // ?saved=autoGrab），否则用户会以为 -1 已存上（#1896 浏览器验收）。
    await expect(page.getByText("Auto-grab settings saved.")).toHaveCount(0);
    await expect(page).toHaveURL(/\/operator\/open-phases$/);
    const describedId = await interval.getAttribute("aria-describedby");
    expect(describedId).toBeTruthy();
    await expect(page.locator(`[id="${describedId}"]`)).toHaveText(
      "Enter a valid value.",
    );
    await expect(interval).toHaveValue("-1");
    await expect(interval).toHaveAttribute("aria-invalid", "true");
    await expect(dailyCap).toHaveValue("5");
    await expect(dailyCap).not.toHaveAttribute("aria-invalid", "true");
    await expect(manual).toHaveValue("2");
    await expect(reliability).toHaveValue("60");
    await fullPageScreenshot(
      page,
      "test-results/operator-1896-auto-grab-invalid-en.png",
    );

    // 5. 刷新后最低间隔仍是 60（-1 没写进库）。
    await page.goto("/operator/open-phases");
    await expect(interval).toHaveValue("60");
    await expect(dailyCap).toHaveValue("5");
  } finally {
    // 恢复失败不能把 try 里原本的失败信息顶掉，只记日志不抛（写法同
    // main-flow 的 #737 用例）。
    try {
      await repo.saveAutoGrabConfig(initial);
    } catch (error) {
      console.error(`恢复 auto_grab_config 失败：${String(error)}`);
    }
  }
});
