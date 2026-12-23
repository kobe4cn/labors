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
  // 高度按手机屏算（#2575，#2628 按紧凑两行工具条重算）：地图框上下
  // 要扣掉的固定高度——root 布局的语言 / 账号条（py-1.5 + min-h-11，
  // 3.5rem，生产环境也显示，#76）、外壳头部（h-14，3.5rem）、底部
  // TabBar（约 3.2rem）、滚动区上下内边距（py-4×2，2rem）、位置行 /
  // 工具行两行（各 min-h-11）+ 行距（gap-1×2）约 6.1rem，共约
  // 18.3rem，取 18.5rem——进地图视图不用滚动，缩放按钮和署名都在
  // TabBar 上方（浏览器验收：漏扣语言条时溢出约 81px）。竖屏时半径
  // 按钮 / 提示条在框内由视图本体排。窄窗口兜底 min-h-80。
  return (
    <div
      data-testid="job-map"
      className="relative isolate h-[calc(100dvh-18.5rem)] min-h-80 overflow-hidden rounded-card border border-border bg-muted"
    >
      {children}
      {/* isolate（#2628）：框住整个层叠上下文，Leaflet 图层（pane 最高
          约 z-index 700）与下面的署名层（z-[1000]）都出不了这个框，
          不会盖住吸顶工具行（z-[1100]）。
          z-[1000]：压在 Leaflet 图层之上。署名链接（CC BY 4.0）是可点的
          <a>（#2599 review：触控区只有文字本身约 16px 太小）——链接用
          inline-flex + min-h-11 撑到 44px 高（py-2 配 text-xs 只有 32px，
          #2614 代理验收量过），段落自身只留左内边距，整体仍贴右下角。 */}
      <p
        data-testid="job-map-attribution"
        className="absolute right-0 bottom-0 z-[1000] rounded-tl-md bg-card/90 pl-2 text-xs text-muted-foreground"
      >
        {t(lang, "worker.jobs.map.attributionPrefix")}{" "}
        <a
          href={LINZ_ATTRIBUTION_URL}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex min-h-11 items-center px-2 text-primary underline"
        >
          {t(lang, "worker.jobs.map.attribution")}
        </a>
      </p>
    </div>
  );
}
