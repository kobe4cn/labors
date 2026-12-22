// 抢单页地图视图的框架（#2574，ADR 0020）：底图 key 没配时降级成「地图
// 暂不可用」提示（不渲染地图容器，页面照常，切回列表靠页面上的视图切换
// 条）；配了 key 时渲染地图容器，Leaflet 由 #2447 的下一张子票放进
// children。
//
// LINZ 底图是 CC BY 4.0，署名必须明显（ADR 0020）：署名用 React 渲染在
// 容器右下角，不靠 Leaflet 的 attributionControl——SSR 输出里就有、地图
// 没加载完（或 JS 没跑）也可见。
import { t, type Lang } from "../i18n";
import { Card } from "../ui/card";
import { EmptyState } from "../ui/empty-state";
import { MapPinCheck } from "../ui/icons";

/** LINZ Basemaps 的署名链接页（CC BY 4.0 署名要求链到这里，下一张子票复用）。 */
export const LINZ_ATTRIBUTION_URL = "https://www.linz.govt.nz/linz-copyrights";

export function JobMapFrame({
  lang,
  basemapKey,
  children,
}: {
  lang: Lang;
  /** 浏览器可见的公开底图 key（ADR 0020）；null 表示没配，走降级提示。 */
  basemapKey: string | null;
  children?: React.ReactNode;
}) {
  if (basemapKey === null) {
    return (
      <Card>
        <div data-testid="job-map-unavailable">
          <EmptyState
            icon={<MapPinCheck size={24} />}
            title={t(lang, "worker.jobs.map.unavailableTitle")}
            description={t(lang, "worker.jobs.map.unavailableDescription")}
          />
        </div>
      </Card>
    );
  }
  // 高度先给固定占位，下一张子票接 Leaflet 时再定。
  return (
    <div
      data-testid="job-map"
      className="relative h-96 overflow-hidden rounded-card border border-border bg-muted"
    >
      {children}
      {/* z-[1000]：压在下一张子票的 Leaflet 图层（pane 最高约 z-index 700）之上。 */}
      <p
        data-testid="job-map-attribution"
        className="absolute right-0 bottom-0 z-[1000] rounded-tl-md bg-card/90 px-2 py-0.5 text-xs text-muted-foreground"
      >
        {t(lang, "worker.jobs.map.attributionPrefix")}{" "}
        <a
          href={LINZ_ATTRIBUTION_URL}
          target="_blank"
          rel="noopener noreferrer"
          className="text-primary underline"
        >
          {t(lang, "worker.jobs.map.attribution")}
        </a>
      </p>
    </div>
  );
}
