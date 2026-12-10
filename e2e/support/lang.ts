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
      form.submit();
    },
    { lang, redirectTo },
  );
}
