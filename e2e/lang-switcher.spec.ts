// 语言切换器「选中即切换」的场景 e2e（#2481，#2440 之二）：照父票
// Scenario 从用户角度走通切换流程——顶栏下拉选另一种语言一次即切换并回到
// 当前页（含查询串），未登录写 lang cookie、已登录写 users.lang + cookie；
// 禁用 JS 时用 noscript 里的「Switch」按钮仍能切换；桌面与 390 宽手机各截
// 一张图，证明顶栏不换行、不溢出，下拉框与 Account 链接垂直对齐。
//
// 服务端行为（写库 / 写 cookie、redirectTo 校验、非法回落、跨站 Origin
// 400 / Referer 403）由
// app/routes/lang.test.ts 覆盖；main-flow.spec.ts 已覆盖首页未登录选中即
// 切换（#572 用例）和已登录 /account 写库（#1208 用例）——本 spec 只补
// 它们没覆盖的组合（带查询串时的 cookie / users.lang、禁用 JS、布局）。
// 登录走 support/login（直调发码 + 浏览器提交真实 verify action）。
import { createCookie } from "react-router";
import { expect, test, type BrowserContext, type Page } from "@playwright/test";

import { pool, repo } from "./support/db";
import { login } from "./support/login";
import { fullPageScreenshot } from "./support/screenshot";
import { switchLang } from "./support/lang";

// 发码有 60 秒限频、同账号一场 e2e 只能登录一次：账号是本 spec 专用的号，
// 避开 seed 的 …0000xx 段——main-flow.spec.ts 从 +64210000099 往下占那一段。
const LANG_SWITCHER_REQUESTER_PHONE = "+64210002440";

/** 恰好 1 个名为 lang 的 cookie，解出明文值（cookie 存的是编码，不是明文）。 */
async function parseLangCookie(context: BrowserContext): Promise<unknown> {
  const cookies = (await context.cookies()).filter(
    (cookie) => cookie.name === "lang",
  );
  expect(cookies).toHaveLength(1);
  // parse 收的是整段 Cookie 头（lang=值），不是单个值。
  return createCookie("lang").parse(`lang=${cookies[0].value}`);
}

/**
 * 顶栏布局断言（#2481 验收标准 3，在英文界面下做：切到中文后 aria-label
 * 变「语言」、链接变「账号」）：语言下拉和 Account 链接各恰好 1 个、都
 * 完整落在视口宽度以内、垂直中线相差 ≤ 4px、下拉可点击区域 ≥ 44px（#52
 * 的可点击面积口径）、页面不出横向滚动条（顶栏不换行也不溢出）。
 */
async function assertTopBarLayout(page: Page): Promise<void> {
  const viewport = page.viewportSize();
  if (!viewport) {
    throw new Error("顶栏布局断言需要固定视口");
  }
  const langSelect = page.getByLabel("Language");
  const accountLink = page.getByRole("link", { name: "Account" });
  await expect(langSelect).toHaveCount(1);
  await expect(accountLink).toHaveCount(1);
  const selectBox = await langSelect.boundingBox();
  const linkBox = await accountLink.boundingBox();
  if (!selectBox || !linkBox) {
    throw new Error("语言下拉或 Account 链接没有布局盒子");
  }
  expect(selectBox.x).toBeGreaterThanOrEqual(0);
  expect(selectBox.x + selectBox.width).toBeLessThanOrEqual(viewport.width);
  expect(linkBox.x).toBeGreaterThanOrEqual(0);
  expect(linkBox.x + linkBox.width).toBeLessThanOrEqual(viewport.width);
  expect(
    Math.abs(
      selectBox.y + selectBox.height / 2 - (linkBox.y + linkBox.height / 2),
    ),
  ).toBeLessThanOrEqual(4);
  expect(selectBox.height).toBeGreaterThanOrEqual(44);
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth),
  ).toBeLessThanOrEqual(viewport.width);
}

test("未登录带查询串：顶栏选中文一次即切换、回到原地址，写 lang cookie（验收标准 1）", async ({
  page,
}) => {
  await page.goto("/login?redirectTo=%2Faccount");
  // 水合前改下拉不会提交（onChange 还没接上），先等水合完成。
  await page.waitForLoadState("networkidle");
  const before = new URL(page.url());
  expect(before.pathname).toBe("/login");
  expect(before.search).toBe("?redirectTo=%2Faccount");

  // 只选一次，不点任何按钮（#2440：选中即切换）。
  await page.getByLabel("Language").selectOption("zh-CN");

  await expect(page.locator("html")).toHaveAttribute("lang", "zh-CN");
  const after = new URL(page.url());
  expect(after.pathname).toBe(before.pathname);
  expect(after.search).toBe(before.search);
  // 切换后下拉的 aria-label 是「语言」，选中项和当前语言一致（key={lang}
  // 重挂载的写法）。
  await expect(page.getByLabel("语言")).toHaveValue("zh-CN");
  // 未登录只写 cookie：恰好 1 个 lang cookie，值是 zh-CN。
  expect(await parseLangCookie(page.context())).toBe("zh-CN");
});

test("已登录带查询串：users.lang 与 cookie 都写 zh-CN；桌面与 390 宽顶栏不溢出、与 Account 链接对齐（验收标准 1、3）", async ({
  page,
}) => {
  const user = await repo.createUser({
    phone: LANG_SWITCHER_REQUESTER_PHONE,
    role: "requester",
  });
  try {
    // 发码 60 秒限频：本 spec 只登录这一次，切换与布局共用同一个已登录 page。
    await login(page, LANG_SWITCHER_REQUESTER_PHONE, "/account?x=1");
    await page.waitForLoadState("networkidle");

    // 选中即切换（#2440）：选「中文」一次，路径和查询串一起保留。
    await page.getByLabel("Language").selectOption("zh-CN");
    await expect(page.locator("html")).toHaveAttribute("lang", "zh-CN");
    await expect(page).toHaveURL(/\/account\?x=1$/);
    // 已登录写 users.lang……
    const saved = await pool.query("select lang from users where id = $1", [
      user.id,
    ]);
    expect(saved.rows).toEqual([{ lang: "zh-CN" }]);
    // ……也写 cookie（无论是否登录都写，保留未登录期间的选择）。
    expect(await parseLangCookie(page.context())).toBe("zh-CN");

    // 布局准备兼收尾：走真实的 /lang action 切回英文，users.lang 与 cookie
    // 一起写回 en；布局断言在英文界面做（中文下定位词不同）。中途失败由
    // 下面的 finally 把库改回 en。
    await switchLang(page, "en", "/account");

    // 布局（验收标准 3）：桌面 1280×800 与手机 390×844 各断言一遍、各截
    // 一张整页图，截完恢复原视口。
    const original = page.viewportSize();
    if (!original) {
      throw new Error("布局断言需要固定视口");
    }
    try {
      await page.setViewportSize({ width: 1280, height: 800 });
      await assertTopBarLayout(page);
      await fullPageScreenshot(page, "test-results/lang-switcher-desktop.png");

      await page.setViewportSize({ width: 390, height: 844 });
      await assertTopBarLayout(page);
      await fullPageScreenshot(page, "test-results/lang-switcher-390.png");
    } finally {
      await page.setViewportSize(original);
    }
  } finally {
    // e2e 串行共用一个库：中途失败也不把 zh-CN 留给后面的 spec。
    await repo.updateUserLang(user.id, "en");
  }
});

test("禁用 JS：noscript 里的 Switch 按钮恰好 1 个且可见，选中文后点按钮仍切换并回到原地址（验收标准 2）", async ({
  browser,
}) => {
  // login 辅助靠 page.evaluate，禁用 JS 的 context 用不了：未登录、不带
  // storageState，直接新开 context。
  const noJsContext = await browser.newContext({
    baseURL: process.env.E2E_BASE_URL,
    javaScriptEnabled: false,
  });
  try {
    const page = await noJsContext.newPage();
    await page.goto("/login?redirectTo=%2Faccount");

    // 启用 JS 的浏览器把 noscript 内容当纯文本（main-flow #572 断言按钮数
    // 为 0），禁用 JS 时按钮才渲染出来：恰好 1 个且可见。
    const switchButton = page.getByRole("button", { name: "Switch" });
    await expect(switchButton).toHaveCount(1);
    await expect(switchButton).toBeVisible();

    // 禁用 JS 时 onChange 不触发：选好语言后点 noscript 按钮提交表单。
    await page.getByLabel("Language").selectOption("zh-CN");
    await switchButton.click();

    await expect(page.locator("html")).toHaveAttribute("lang", "zh-CN");
    await expect(page).toHaveURL(/\/login\?redirectTo=%2Faccount$/);
    expect(await parseLangCookie(noJsContext)).toBe("zh-CN");
    await expect(page.getByLabel("语言")).toHaveValue("zh-CN");
  } finally {
    await noJsContext.close();
  }
});
