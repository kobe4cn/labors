// 抢单页工具行右边的排序下拉（#1829 的切换条改下拉，#2621 拆 2/4）：
// GET 表单 + select，不开 JS 也能切（noscript 里放提交按钮，写法照
// root 的 LanguageSwitcher：select onChange 里 requestSubmit，禁 JS 时靠
// noscript 按钮提交）。RR 的 GET 提交用表单数据整体替换 URL 参数——当前
// 视图非默认时经 hidden input 保留 view；默认视图不渲染 hidden，与
// jobsHref 一致不产生等价 URL（选默认排序会带上 ?sort=start，原生表单
// 做不到省略，行为固定在测试里；服务端 parseJobSort 照常解析）。
// select 的字号 text-base（sm 起回落）防 iOS 聚焦放大、min-h-11 保 44px
// 触控区（#2423）。key={sort}：排序变化（提交后的 loader 数据回来）时
// 重挂载非受控 select，选中项和 URL 一致。
import { Form } from "react-router";
import { t, type Lang } from "../i18n";
import { Button } from "../ui/button";
import type { JobView } from "./job-view";
import type { JobSort } from "./open-job-sort";

const SORT_OPTIONS = ["start", "distance"] as const;

export function JobsSortSelect({
  lang,
  sort,
  view,
  available,
}: {
  lang: Lang;
  sort: JobSort;
  view: JobView;
  /** 「只看我有空的」（#3116）：开着时经 hidden input 保留（同 view）。 */
  available?: boolean;
}) {
  return (
    <Form method="get" className="flex items-center gap-2">
      {/* 标签「排序」/「Sort」（#3116 起视觉隐藏，sr-only 保留给读屏：
          工具行多了「只看我有空的」开关，393 宽下要挤在一行）；select
          另带同名 aria-label，可访问名不依赖 label 的包裹关系。 */}
      <label className="flex items-center">
        <span className="sr-only">
          {t(lang, "worker.jobs.sort.compactLabel")}
        </span>
        <select
          key={sort}
          name="sort"
          defaultValue={sort}
          aria-label={t(lang, "worker.jobs.sort.compactLabel")}
          onChange={(e) => {
            if (e.currentTarget.value !== sort) {
              e.currentTarget.form?.requestSubmit();
            }
          }}
          className="min-h-11 cursor-pointer rounded-control border border-input bg-card px-3 text-base sm:text-sm text-foreground"
        >
          {SORT_OPTIONS.map((option) => (
            <option key={option} value={option}>
              {t(lang, `worker.jobs.sort.option.${option}`)}
            </option>
          ))}
        </select>
      </label>
      {/* view / available（#3116）只在非默认时进表单；sort 恒有值（select
          本身就是表单字段）。放在 select 之后：原生 GET 提交按 DOM 字段
          序拼 URL，这样两条路径（onChange 的 requestSubmit、无 JS 的按钮
          提交）产出的参数顺序都和 jobsHref 一致（sort、view、available）。
          不带 page：切排序天然回到第 1 页。 */}
      {view !== "list" && <input type="hidden" name="view" value={view} />}
      {available && <input type="hidden" name="available" value="1" />}
      {/* noscript 退路（#2440 同款）：禁用 JS 时 onChange 不触发，靠这个
          按钮提交。启用 JS 的浏览器里不可见、不可点。 */}
      <noscript>
        <Button type="submit" variant="secondary">
          {t(lang, "common.switcher.submit")}
        </Button>
      </noscript>
    </Form>
  );
}
