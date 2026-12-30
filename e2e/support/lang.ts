// e2e 切换界面语言（#220、#231）：用原生表单走真实的 /lang action 写进
// users.lang（POST 自带本站 Origin，过同源校验），不直接改库。表单提交后
// 跳到 redirectTo，调用方用新语言的文案断言等页面稳定。
import type { Page } from "@playwright/test";

import type { Lang } from "../../app/i18n";

export async function switchLang(
  page: Page,
  lang: Lang,
  redirectTo = "/",
): Promise<void> {
  // form.submit() 只是发起导航，evaluate 不会等它：POST /lang → 302 →
  // GET redirectTo。不等这次导航提交并加载完，紧接着的 page.goto 会被
  // 它打断（"interrupted by another navigation"，CI run 48970921438）。
  // redirectTo 常与当前地址相同，所以不能用 waitForURL，改等主框架的
  // 下一次 framenavigated（重定向后的最终文档提交时触发）再等 load。
  // 先等当前文档到 load 再挂监听：上一次导航（如登录跳转）没走完就挂，
  // framenavigated 会被它提前满足（worker-form-network-error run4）。
  //
  // #3570：evaluate 里同步 form.submit() 会在本地快机上抢在 evaluate
  // 结果回传前提交导航，执行上下文被销毁，evaluate 抛 "Execution
  // context was destroyed"。改成 setTimeout 让 evaluate 先返回、导航
  // 后发生；若仍撞上上下文销毁，说明导航已开始，照常等 navigated 和
  // load。不整段重试：重复 POST /lang 会再导航一次，和调用方后面的
  // page.goto 冲突。
  await page.waitForLoadState("load");
  const navigated = page.waitForEvent(
    "framenavigated",
    (frame) => frame === page.mainFrame(),
  );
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
  await navigated;
  await page.waitForLoadState("load");
}
