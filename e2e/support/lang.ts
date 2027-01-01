// e2e 切换界面语言（#220、#231）：用原生表单走真实的 /lang action 写进
// users.lang（POST 自带本站 Origin，过同源校验），不直接改库。返回时
// POST /lang 的 302、重定向后的新文档（load + 水合 + <html lang>）都已
// 落定，调用方可以接着按新语言断言或 page.goto（#3829）。
import { expect, type Page } from "@playwright/test";

import type { Lang } from "../../app/i18n";

import { waitForHydration } from "./navigation";

export async function switchLang(
  page: Page,
  lang: Lang,
  redirectTo = "/",
): Promise<void> {
  // 先等当前文档水合完成再提交（#3829）：水合期间 React Router 的
  // history.replaceState 也是一次 framenavigated，旧实现「等主框架下一次
  // framenavigated」会被它提前满足，helper 返回时 POST /lang 还在路上，
  // 紧接着的 page.goto 被重定向打断（ERR_ABORTED，CI run 48970921438）。
  // 等到 data-hydrated 之后就不会再插进同文档导航，下面的监听不会被
  // 提前满足（worker-form-network-error run4：上一次导航没走完就挂监听，
  // 同样会被提前满足）。
  await waitForHydration(page);
  // redirectTo 常与当前地址相同，waitForURL 区分不出新旧文档；切到当前
  // 已是的语言时 html[lang] 也区分不出。POST /lang 的 302 响应才是
  // 「表单确实提交了」的硬证据，在 form.submit() 前挂上等它。
  const langPosted = page.waitForResponse((response) => {
    const request = response.request();
    return (
      request.method() === "POST" &&
      new URL(request.url()).pathname === "/lang" &&
      response.status() === 302
    );
  });
  // 重定向后的最终文档提交时触发（水合已过，不会被 replaceState
  // 提前满足）：302 到手时重定向的 GET 可能还在路上，不等它提交完，
  // 紧接着的 page.goto 同样会被打断。
  const navigated = page.waitForEvent("framenavigated", (frame) => {
    return frame === page.mainFrame();
  });
  // #3570：evaluate 里同步 form.submit() 会在本地快机上抢在 evaluate
  // 结果回传前提交导航，执行上下文被销毁，evaluate 抛 "Execution
  // context was destroyed"。改成 setTimeout 让 evaluate 先返回、导航
  // 后发生；若仍撞上上下文销毁，说明导航已开始，照常等 302 和提交。
  // 不整段重试：重复 POST /lang 会再导航一次，和调用方后面的 page.goto
  // 冲突。
  try {
    await page.evaluate(
      ({ lang, redirectTo }) => {
        const form = document.createElement("form");
        form.method = "post";
        form.action = "/lang";
        for (const [name, value] of Object.entries({ lang, redirectTo })) {
          const input = document.createElement("input");
          input.type = "hidden";
          input.name = name;
          input.value = value;
          form.appendChild(input);
        }
        document.body.appendChild(form);
        // 同步 submit 会抢在 evaluate 结果回传前提交导航（#3570），
        // 推迟到本轮事件循环之后。
        setTimeout(() => form.submit(), 0);
      },
      { lang, redirectTo },
    );
  } catch (error) {
    const destroyed =
      error instanceof Error &&
      error.message.includes("Execution context was destroyed");
    if (!destroyed) throw error;
  }
  await langPosted;
  await navigated;
  await page.waitForLoadState("load");
  // 新文档带目标语言的 <html lang> 且水合完成：调用方的新语言文案断言
  // 从这之后才可靠。
  await expect(page.locator("html")).toHaveAttribute("lang", lang);
  await waitForHydration(page);
}
