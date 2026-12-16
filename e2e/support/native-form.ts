// e2e 里现建原生表单提交（不走页面上的按钮）：浏览器发的是普通的文档 POST，
// 自带本站 Origin，过得了 action 的同源校验（rejectCrossSitePost）。
// form.submit() 只是发起导航，evaluate 不等它完成：调用方随后用 web-first
// 断言等新页面（元素可见、toHaveURL），或像 support/lang.ts 的 switchLang
// 那样在调用前先挂 waitForEvent，否则紧接的 page.goto 会打断这次导航。
import type { Page } from "@playwright/test";

/** 在当前页面里现建一个 POST 表单并提交；fields 是各隐藏域的名字和值。 */
export function submitNativeForm(
  page: Page,
  action: string,
  fields: Record<string, string>,
): Promise<void> {
  return page.evaluate(
    ({ action, fields }) => {
      const form = document.createElement("form");
      form.method = "post";
      form.action = action;
      for (const [name, value] of Object.entries(fields)) {
        const input = document.createElement("input");
        input.type = "hidden";
        input.name = name;
        input.value = value;
        form.appendChild(input);
      }
      document.body.appendChild(form);
      form.submit();
    },
    { action, fields },
  );
}
