// 错误页本地化 e2e（#220）：已登录、偏好简体中文的 Worker 在页面里用表单
// 向不存在的地址发 POST——错误页应是 405、<html lang="zh-CN"> 的中文
// 「无法处理这个请求」。登录走 support/login（直调发码 + 浏览器提交真实
// verify action）；语言偏好同样用原生表单走真实的 /lang action 写进
// users.lang，不直接改库。
import { expect, test } from "@playwright/test";

import { login } from "./support/login";

test.describe.serial("错误页", () => {
  test("中文 Worker POST 不存在的地址：405 中文错误页", async ({ page }) => {
    await login(page, "+64210000002", "/");

    // 切到简体中文：与登录同款的原生表单提交（POST 自带本站 Origin），
    // /lang 的 action 写 users.lang，跳回 /。
    await page.evaluate(() => {
      const form = document.createElement("form");
      form.method = "post";
      form.action = "/lang";
      for (const [name, value] of Object.entries({
        lang: "zh-CN",
        redirectTo: "/",
      })) {
        const input = document.createElement("input");
        input.type = "hidden";
        input.name = name;
        input.value = value;
        form.appendChild(input);
      }
      document.body.appendChild(form);
      form.submit();
    });
    // 跳回 / 后语言条随 root loader 的 lang 一起变中文。
    await expect(page.getByText("语言", { exact: true })).toBeVisible();

    // 页面里向不存在的地址发同源 POST：等导航响应拿到状态码，再断言
    // 错误页文案与 <html lang>。
    const notFoundResponse = page.waitForResponse(
      (response) => new URL(response.url()).pathname === "/no-such-page",
    );
    await page.evaluate(() => {
      const form = document.createElement("form");
      form.method = "post";
      form.action = "/no-such-page";
      document.body.appendChild(form);
      form.submit();
    });
    expect((await notFoundResponse).status()).toBe(405);

    await expect(page.locator("html")).toHaveAttribute("lang", "zh-CN");
    await expect(page.getByText("无法处理这个请求")).toBeVisible();
    await expect(page.getByText("这种请求方式或地址不受支持。")).toBeVisible();
  });
});
