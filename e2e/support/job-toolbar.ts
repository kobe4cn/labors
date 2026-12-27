// 抢单页工具行（#2621 拆 2/4）的排序下拉：各 spec 统一从这里选排序，
// 不再各自找排序链接（排序不再是链接，是 GET 表单里的 select）。
// selectOption 触发 onChange → requestSubmit（客户端路由导航），紧随的
// URL / 顺序断言都是 web-first 断言，会等导航完成。禁 JS 的用例不走这里
//（onChange 不触发）：直接 selectOption 后点 noscript 里的提交按钮。
import type { Locator, Page } from "@playwright/test";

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

/**
 * 抢单页分页（#3089，一页 30 张）后按 href 找某张单的卡片：e2e 共用库里
 * 可见的开放单常超过一页，新发的单按开始时间可能落在第 2 页以后。默认排序
 * 下从第 1 页起逐页打开（?page=N），找到就停在那一页并返回卡片；没有下一页
 * 链接或到 maxPages 也停下，返回的 locator 交给调用方照常断言（找不到时
 * 断言自然失败）。只改「怎么到达卡片所在页」，不改卡片上的断言。
 */
export async function gotoOpenJobCard(
  page: Page,
  jobId: string,
  maxPages = 20,
): Promise<Locator> {
  const card = page.locator(`a[href="/worker/jobs/${jobId}"]`);
  for (let n = 1; n <= maxPages; n += 1) {
    await page.goto(n === 1 ? "/worker/jobs" : `/worker/jobs?page=${n}`);
    if ((await card.count()) > 0) {
      return card;
    }
    const next = page.locator(`a[href="/worker/jobs?page=${n + 1}"]`);
    if ((await next.count()) === 0) {
      break;
    }
  }
  return card;
}
