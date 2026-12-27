// 抢单页工具行左边的「列表 / 地图」分段切换（#2621 拆 2/4，原 #2574 的
// 切换条）：仍是纯 GET 导航链接，href 由 jobsHref 拼——默认值不写进
// URL（同一页面只有一个地址），另一项的当前值保留；当前项带
// aria-current="page" 高亮；min-h-11 保 44px 触控区。控件只负责自己这一
// 块，与排序下拉的整行布局、吸顶由 #2621 下一张子票做。
import { Link } from "react-router";
import { t, type Lang } from "../i18n";
import { jobsHref, type JobView } from "./job-view";
import type { JobSort } from "./open-job-sort";

const VIEW_OPTIONS = ["list", "map"] as const;

export function JobsViewToggle({
  lang,
  sort,
  view,
  available,
}: {
  lang: Lang;
  sort: JobSort;
  view: JobView;
  /** 「只看我有空的」（#3116）：切视图时保留开关状态（不带 page，回第
   *  1 页）。 */
  available?: boolean;
}) {
  return (
    <nav aria-label={t(lang, "worker.jobs.view.label")}>
      {/* 分段控件外壳带边框圆角，两端各留一份：当前项填充高亮（写法同
          原切换条的信息色对），非当前项文字弱化。 */}
      <div className="inline-flex min-h-11 items-center overflow-hidden rounded-control border border-border">
        {VIEW_OPTIONS.map((option) => (
          <Link
            key={option}
            to={jobsHref({ sort, view: option, available })}
            aria-current={view === option ? "page" : undefined}
            className={`flex min-h-11 items-center px-4 text-sm font-medium ${
              view === option
                ? "bg-info-soft text-primary"
                : "text-muted-foreground hover:text-foreground"
            }`}
          >
            {t(lang, `worker.jobs.view.${option}`)}
          </Link>
        ))}
      </div>
    </nav>
  );
}
