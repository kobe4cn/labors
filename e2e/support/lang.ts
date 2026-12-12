// e2e 切换界面语言（#220、#231）：用原生表单走真实的 /lang action 写进
// users.lang（POST 自带本站 Origin，过同源校验），不直接改库。表单提交后
// 跳到 redirectTo，调用方用新语言的文案断言等页面稳定。
// 提交和等待导航链（POST /lang → 303 → GET redirectTo，到 load 事件）成
// 对执行：提交时页面往往已经停在 redirectTo 上，不能先提交再
// waitForURL——目标 URL 已经「匹配」，立即返回，303 的 GET 还在途；调用
// 方或下一个用例紧接的 page.goto 会被这条在途导航打断（#737 跑主链路时
// goto /worker/me 稳定复现 navigation interrupted）。同 URL 的文档替换也
// 会触发 frame navigation，所以 waitForNavigation 等得到。
import type { Page } from "@playwright/test";

import type { Lang } from "../../app/i18n";

export async function switchLang(
  page: Page,
  lang: Lang,
  redirectTo = "/",
): Promise<void> {
  await Promise.all([
    page.waitForNavigation({ waitUntil: "load" }),
    page.evaluate(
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
        form.submit();
      },
      { lang, redirectTo },
    ),
  ]);
}
