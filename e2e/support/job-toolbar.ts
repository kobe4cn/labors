// 抢单页工具行（#2621 拆 2/4）的排序下拉：各 spec 统一从这里选排序，
// 不再各自找排序链接（排序不再是链接，是 GET 表单里的 select）。
// selectOption 触发 onChange → requestSubmit（客户端路由导航），紧随的
// URL / 顺序断言都是 web-first 断言，会等导航完成。禁 JS 的用例不走这里
//（onChange 不触发）：直接 selectOption 后点 noscript 里的提交按钮。
import type { Page } from "@playwright/test";

import { t, type Lang } from "../../app/i18n";
import type { JobSort } from "../../app/worker/open-job-sort";

/** 排序下拉（可访问名「排序」/ "Sort"，worker.jobs.sort.compactLabel）。 */
export function jobSortSelect(page: Page, lang: Lang) {
  return page.getByRole("combobox", {
    name: t(lang, "worker.jobs.sort.compactLabel"),
    exact: true,
  });
}

/** 选中排序（"start" | "distance"），等价于原来点排序链接。 */
export async function chooseJobSort(
  page: Page,
  lang: Lang,
  sort: JobSort,
): Promise<void> {
  const label = t(
    lang,
    sort === "distance"
      ? "worker.jobs.sort.option.distance"
      : "worker.jobs.sort.option.start",
  );
  await jobSortSelect(page, lang).selectOption({ label });
}
