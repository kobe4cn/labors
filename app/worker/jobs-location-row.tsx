// 抢单列表的位置行（#2626，#2621 拆 1/4）：左边定位图标 + 当前依据
//（常驻地址的 suburb, city 或「当前位置」），只占一行、超长省略号截断；
// 完整说明句（distanceNote*）放进 sr-only 给读屏软件——testid
// distance-note 保持在完整句上，e2e 的 toHaveText 比整段 textContent。
// 右边小号按钮（≥44×44）：可见文字用短文案，可访问名称（aria-label）
// 保留完整文案（useCurrentLocation / useHomeLocation，现有 e2e 按它
// 定位）；按钮只在挂载后渲染（SSR 与无 JS 没有，mounted 由页面传）。
// 定位失败提示（#2498）照旧：info Alert（role="status"）挂在行下。
// 状态与副作用都在页面（worker.jobs.tsx）：本组件只负责展示，回调由
// 页面传进来，坐标不上传（ADR 0020）。
import { t, type Lang } from "../i18n";
import { Alert } from "../ui/alert";
import { LocateFixed, MapPin } from "../ui/icons";
import type { DistanceBasis } from "./current-location-distance";

export type JobsLocationRowProps = {
  lang: Lang;
  /** loader 下发的常驻区域（home_suburb / home_city，trim 后非空）。 */
  homeArea: { suburb: string; city: string };
  /** 距离口径（见 current-location-distance）：home = 常驻区域估算，
   * current = 当前位置。 */
  basis: DistanceBasis;
  /** 「使用当前位置」按钮只在挂载后渲染（SSR / 无 JS 时没有）。 */
  mounted: boolean;
  /** 拿不到定位的一句提示（#2498）：只在点击后的失败回调里为 true。 */
  locationFailed: boolean;
  onUseCurrent: () => void;
  onUseHome: () => void;
};

// 小号按钮（#2626）：Button 基础组件只有 md（h-11）/ lg 两档，小号照
// buttonClasses 的 secondary 样式自己拼——min-h-11 min-w-11 保住 44×44
// 触控区，text-sm 缩字号，shrink-0 防止被左边的地址挤变形；不改 Button。
const SMALL_BUTTON_CLASS =
  "inline-flex min-h-11 min-w-11 shrink-0 items-center justify-center gap-1.5 rounded-control border border-input bg-card px-3 text-sm font-semibold text-foreground";

export function JobsLocationRow({
  lang,
  homeArea,
  basis,
  mounted,
  locationFailed,
  onUseCurrent,
  onUseHome,
}: JobsLocationRowProps) {
  const area = `${homeArea.suburb}, ${homeArea.city}`;
  const current = basis === "current";
  return (
    <div data-testid="location-row">
      {/* 左边 flex-1 + min-w-0 让地址占满剩余宽度并截断，右边按钮
          shrink-0 不变形：地址过长时省略号收尾，完整句在 sr-only。
          min-h-11 按按钮高度预留行高：按钮只在挂载后出现，SSR / 首帧
          没有它时行高也不变，水合时列表不往下跳。 */}
      <div className="flex min-h-11 items-center gap-2">
        <p className="flex min-w-0 flex-1 items-center gap-1.5 text-sm text-muted-foreground">
          {current ? (
            <LocateFixed className="shrink-0" />
          ) : (
            <MapPin className="shrink-0" />
          )}
          <span className="truncate">
            {current ? t(lang, "worker.jobs.location.current") : area}
          </span>
          {/* 完整说明句只给读屏软件（#2626）：可见部分被压成短依据后，
              距离口径的完整信息保留在这里。 */}
          <span className="sr-only" data-testid="distance-note">
            {current
              ? t(lang, "worker.jobs.distanceNote.current")
              : t(lang, "worker.jobs.distanceNote")
                  .split("{area}")
                  .join(area)}
          </span>
        </p>
        {mounted &&
          (current ? (
            // 「改回常驻地址」（#2577）：只动浏览器状态，回调在页面。
            <button
              type="button"
              data-testid="use-home-location"
              aria-label={t(lang, "worker.jobs.useHomeLocation")}
              className={SMALL_BUTTON_CLASS}
              onClick={onUseHome}
            >
              <MapPin className="shrink-0" />
              <span>{t(lang, "worker.jobs.location.useHomeShort")}</span>
            </button>
          ) : (
            // 「使用当前位置」（#2497，ADR 0020）：点了才请求定位。
            <button
              type="button"
              data-testid="use-current-location"
              aria-label={t(lang, "worker.jobs.useCurrentLocation")}
              className={SMALL_BUTTON_CLASS}
              onClick={onUseCurrent}
            >
              <LocateFixed className="shrink-0" />
              <span>{t(lang, "worker.jobs.location.useCurrentShort")}</span>
            </button>
          ))}
      </div>
      {/* 失败提示（#2498）：info 用 role="status"，不打断读屏；常驻
          说明（上面的 sr-only 句）与距离照旧。 */}
      {locationFailed && (
        <div className="mt-2" data-testid="location-failed">
          <Alert tone="info">
            {t(lang, "worker.jobs.currentLocationFailed")}
          </Alert>
        </div>
      )}
    </div>
  );
}
