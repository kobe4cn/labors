// 抢单页地图视图本体（#2575，ADR 0020）：Leaflet 底图（LINZ 栅格 XYZ）
// + suburb 聚合图钉 + 半径圈 + 弹出卡片。整份模块只能在浏览器里求值——
// Leaflet 在模块顶层访问 window，worker.jobs.tsx 只在挂载后经
// lazy(() => import(…)) 加载本文件（动态 import 不进其他 bundle，守卫见
// app/worker/job-map-bundle.test.ts；Leaflet CSS 也跟着这个 chunk 走，
// 不进 app.css）。
//
// 数据与行为约定：
// - rows 就是路由里的 located.rows（useJobListLive 推送刷新后整体替换），
//   弹出卡片与列表共用同一个 OpenJobCard、同一套距离口径（#2447 验收 1）；
//   rows 变化只清掉重画图钉图层，不重建地图。
// - 图钉按 pickupCenter（suburb 中心点，ADR 0009）分组，坐标不碰
//   addressLat / addressLng（行里没有，ADR 0017）；缺 pickupCenter 的行
//   不上地图，地图下方提示去列表查看。
// - 半径圈只是视觉提示，不过滤工单（#2447）；半径是组件内状态，不进
//   URL。中心点由路由传入（当前位置优先，否则常驻区域）；两者都没有时
//   缩放到能看到所有图钉，没有图钉时显示新西兰全境。
// - 定位与视图坐标不上传服务器（ADR 0020）：瓦片 URL 只带 {z}/{x}/{y}
//   与 api（见 job-map.ts 的 basemapTileUrl），不带任何坐标参数。
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import * as L from "leaflet";
import "leaflet/dist/leaflet.css";

import type { LatLng } from "../core/distance";
import { t, type Lang } from "../i18n";
import type { DistanceBasis } from "./current-location-distance";
import {
  basemapTileUrl,
  groupBySuburb,
  RADIUS_OPTIONS,
  radiusBounds,
  type RadiusKm,
  type SuburbGroup,
} from "./job-map";
import { OpenJobCard, type OpenJobRow } from "./open-job-card";

/** 弹出框内容宽度上限（390px 手机视口下不超出屏幕，#2447）。 */
const POPUP_MAX_WIDTH = 300;
/**
 * 弹出框内容宽度下限：卡片标题、价格、时间窗口、距离能排开（Leaflet
 * 默认 50px 太窄）；加上弹出框内边距在 390px 视口下仍不超出屏幕。
 */
const POPUP_MIN_WIDTH = 260;
/** 聚合点徽章的尺寸（px）：圆形，中心对准 pickupCenter。 */
const CLUSTER_SIZE = 40;

/** 聚合点徽章样式：语义 token（bg-primary / text-on-primary），不用裸 hex。 */
const CLUSTER_BADGE_CLASS =
  "flex h-10 w-10 items-center justify-center rounded-full bg-primary text-sm font-semibold text-on-primary";

/** 半径按钮的样式（写法同列表页切换条：选中态高亮，触控高度不小于 44px）。 */
function radiusClass(selected: boolean): string {
  return `inline-flex min-h-11 items-center rounded-control border px-4 text-sm font-medium ${
    selected
      ? "border-primary bg-info-soft text-primary"
      : "border-border text-muted-foreground hover:text-foreground"
  }`;
}

/** 属性值进 HTML 字符串前转义（区域名来自 Job 地址，不能信任）。 */
function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** 组的区域文案（「suburb, city」，拼法同卡片第二行；取组内第一行的区域）。 */
function areaText(group: SuburbGroup<OpenJobRow>): string {
  const first = group.rows[0];
  if (first === undefined) {
    return "";
  }
  return [first.addressSuburb, first.addressCity]
    .filter((part) => part !== null && part !== "")
    .join(", ");
}

/**
 * 聚合点的可见与读屏文案（#2447）：{count} jobs in {area}；英文单数
 * 用 clusterLabelOne（#2599 review：count=1 时单复数要正确），中文没有
 * 单复数、两个键同文案。
 */
function clusterHeading(group: SuburbGroup<OpenJobRow>, lang: Lang): string {
  const count = group.rows.length;
  const key =
    count === 1
      ? "worker.jobs.map.clusterLabelOne"
      : "worker.jobs.map.clusterLabel";
  return t(lang, key)
    .split("{count}")
    .join(String(count))
    .split("{area}")
    .join(areaText(group));
}

/** 聚合点图标（divIcon，不用 Leaflet 默认图钉图片——打包后路径会失效）。 */
function clusterIcon(
  group: SuburbGroup<OpenJobRow>,
  lang: Lang,
): L.DivIcon {
  return L.divIcon({
    html: `<span class="${CLUSTER_BADGE_CLASS}" role="img" aria-label="${escapeHtml(
      clusterHeading(group, lang),
    )}">${group.rows.length}</span>`,
    // 覆盖 Leaflet 默认的 leaflet-div-icon（白底描边的小方块）。
    className: "job-map-cluster-icon",
    iconSize: [CLUSTER_SIZE, CLUSTER_SIZE],
    // 徽章中心对准 pickupCenter（图钉坐标就是 suburb 中心点）。
    iconAnchor: [CLUSTER_SIZE / 2, CLUSTER_SIZE / 2],
  });
}

/** 新西兰全境的大致范围（ mainland；没有中心点也没有图钉时的初始视野）。 */
function nzBounds(): L.LatLngBounds {
  return L.latLngBounds([-47.3, 166.0], [-34.3, 178.5]);
}

export default function JobMapView({
  rows,
  basis,
  center,
  lang,
  basemapKey,
}: {
  rows: OpenJobRow[];
  basis: DistanceBasis;
  center: LatLng | null;
  lang: Lang;
  /** 浏览器可见的公开底图 key（loader 已保证非空；空 key 走不到这里）。 */
  basemapKey: string;
}) {
  // 半径档位（#2447）：组件内状态，默认 20，不进 URL。
  const [radiusKm, setRadiusKm] = useState<RadiusKm>(20);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<L.Map | null>(null);
  const popupRef = useRef<L.Popup | null>(null);
  const popupDivRef = useRef<HTMLDivElement | null>(null);
  // 当前打开的弹出框属于哪个组（key 是中心点 `${lat},${lng}`）；null 是
  // 没有打开。弹出框内容用 createPortal 渲染 React 卡片（见下面）。
  const [openKey, setOpenKey] = useState<string | null>(null);
  // 初始化完成标记：init effect 只跑一次，但 basemapKey 变化会重建地图
  // （实际不会发生，env 是进程常量）——用递增计数让下面的 effect 跟着
  // 新地图重跑。
  const [mapReady, setMapReady] = useState(0);

  const groups = useMemo(() => groupBySuburb(rows), [rows]);
  // 按视野缩放的 effect 只依赖中心点的原始值（#2575 review）：
  // useJobListLive 推送后 loader 重跑，路由传进来的 center 是新对象、
  // 坐标没变；按引用依赖会让半径圈 effect 重跑 fitBounds，把用户手动
  // 平移 / 缩放过的视野拉回初始视野。
  const centerLat = center?.lat ?? null;
  const centerLng = center?.lng ?? null;
  const hasCenter = centerLat !== null && centerLng !== null;
  // 没有中心点时视野按什么定过（每张新地图重置）：null 还没定，"nz"
  // 按新西兰全境，"pins" 按图钉。之后 groups 变化（推送刷新）不再
  // fitBounds，只有第一次拿到图钉时按图钉缩放一次。
  const autoFitRef = useRef<{ map: number; fitted: "nz" | "pins" | null }>({
    map: 0,
    fitted: null,
  });

  // 建图（只在浏览器里跑；SSR 不会加载本模块）。卸载时 map.remove()，
  // 不留定时器与监听（多实例约定：地图相关全部在浏览器里）。
  useEffect(() => {
    const el = containerRef.current;
    if (el === null) {
      return;
    }
    // 按下地图时 Leaflet 的键盘处理器会 focus 地图容器（不带
    // preventScroll）：地图下半截在首屏外时，浏览器为把容器滚进可视区
    // 会滚动外壳滚动区（Leaflet 只还原 window 的滚动），按下与松开落在
    // 不同位置、第一次点聚合点点不开（#2575 浏览器验收问题 2）。在捕获
    // 阶段抢先用 preventScroll 给容器 focus；Leaflet 看到已聚焦就不再
    // focus。必须在 L.map() 之前挂上，保证先于 Leaflet 的监听执行。
    const focusWithoutScroll = () => {
      if (document.activeElement !== el) {
        el.focus({ preventScroll: true });
      }
    };
    el.addEventListener("mousedown", focusWithoutScroll, true);
    // 缩放控件「+ / −」移到左下（#2575 review）：默认在左上角、z-index
    // 800，390px 下压住弹出框左上角（标题开头的数字被挡）。左下没有署名
    // （署名在右下），也很少和朝上展开的弹出框重叠。
    const map = L.map(el, {
      attributionControl: false,
      zoomControl: false,
      maxZoom: 18,
    });
    L.control.zoom({ position: "bottomleft" }).addTo(map);
    // 建图时先给一个视野（新西兰全境），地图立即进入 loaded 状态：未设
    // 视野的地图上 addTo 的图层会被推迟到 whenReady，随后读图层几何
    // （如 Circle#getBounds）会抛 layerPointToLatLng 错误、整页崩溃
    // （#2575 验收回归）。下面的 effect 再按中心点 / 图钉调整视野。
    map.fitBounds(nzBounds(), { padding: [24, 24] });
    L.tileLayer(basemapTileUrl(basemapKey), { maxZoom: 18 }).addTo(map);
    // 弹出框：复用同一个容器 div，点聚合点时 openOn 到对应位置；React
    // 用 createPortal 把该组的卡片列表渲染进这个 div（<Link> 仍在
    // Router 上下文里，走客户端路由）。Leaflet 自带的关闭按钮关掉，
    // 用带本地化文案的按钮（worker.jobs.map.closeCards）。
    const popupDiv = document.createElement("div");
    const popup = L.popup({
      closeButton: false,
      maxWidth: POPUP_MAX_WIDTH,
      minWidth: POPUP_MIN_WIDTH,
      autoPanPadding: [12, 12],
    }).setContent(popupDiv);
    map.on("popupclose", () => setOpenKey(null));
    mapRef.current = map;
    popupRef.current = popup;
    popupDivRef.current = popupDiv;
    setMapReady((n) => n + 1);
    return () => {
      el.removeEventListener("mousedown", focusWithoutScroll, true);
      map.off();
      map.remove();
      mapRef.current = null;
      popupRef.current = null;
      popupDivRef.current = null;
    };
  }, [basemapKey]);

  // 图钉图层：rows 变化（useJobListLive 推送后重新加载）只清掉重画，
  // 不重建地图（#2447）。
  useEffect(() => {
    const map = mapRef.current;
    if (map === null) {
      return;
    }
    const layer = L.layerGroup();
    for (const group of groups.groups) {
      const marker = L.marker(group.center, {
        icon: clusterIcon(group, lang),
      });
      marker.on("click", () => {
        const popup = popupRef.current;
        if (popup === null) {
          return;
        }
        popup.setLatLng(group.center);
        popup.openOn(map);
        setOpenKey(group.key);
      });
      layer.addLayer(marker);
    }
    layer.addTo(map);
    return () => {
      layer.remove();
    };
  }, [groups, lang, mapReady]);

  // 有中心点：画半径圈并缩放到刚好容下（中心点坐标或半径变化时重画；
  // 推送刷新只换了 center 对象、坐标不变时不重跑）。
  useEffect(() => {
    const map = mapRef.current;
    if (map === null || centerLat === null || centerLng === null) {
      return;
    }
    const circleCenter = { lat: centerLat, lng: centerLng };
    const circle = L.circle([centerLat, centerLng], {
      radius: radiusKm * 1000,
    });
    circle.addTo(map);
    // 范围用纯函数算，不读 circle.getBounds()（依赖图层已挂到地图上）。
    map.fitBounds(radiusBounds(circleCenter, radiusKm), { padding: [24, 24] });
    return () => {
      circle.remove();
    };
  }, [centerLat, centerLng, radiusKm, mapReady]);

  // 没有中心点：第一次拿到图钉时缩放到能看到所有图钉；还没有图钉时
  // 显示新西兰全境。之后 groups 变化（推送刷新）不再 fitBounds，不打断
  // 用户手动调过的视野（#2575 review）。
  useEffect(() => {
    const map = mapRef.current;
    if (map === null) {
      return;
    }
    const auto = autoFitRef.current;
    if (auto.map !== mapReady) {
      auto.map = mapReady;
      auto.fitted = null;
    }
    if (hasCenter) {
      // 有中心点时视野归半径圈管；中心点没了再按图钉 / 全境定一次。
      auto.fitted = null;
      return;
    }
    if (groups.groups.length > 0) {
      if (auto.fitted === "pins") {
        return;
      }
      map.fitBounds(
        L.latLngBounds(
          groups.groups.map(
            (group) => [group.center.lat, group.center.lng] as [number, number],
          ),
        ),
        { padding: [24, 24] },
      );
      auto.fitted = "pins";
    } else if (auto.fitted === null) {
      map.fitBounds(nzBounds(), { padding: [24, 24] });
      auto.fitted = "nz";
    }
  }, [hasCenter, groups, mapReady]);

  // 打开中的组被 SSE 刷新带走（行没了）：关掉弹出框，不留空弹窗。
  useEffect(() => {
    if (openKey === null) {
      return;
    }
    if (!groups.groups.some((group) => group.key === openKey)) {
      mapRef.current?.closePopup();
      setOpenKey(null);
    }
  }, [groups, openKey]);

  const openGroup =
    openKey === null
      ? null
      : (groups.groups.find((group) => group.key === openKey) ?? null);

  // 弹出框在 openOn 时内容还是空 div，Leaflet 按空内容算了宽度和位置
  // （约 97px 宽、卡片被裁切、可能超出地图上沿）。portal 把卡片渲染进去
  // 之后（layout effect 在浏览器绘制前跑）让 Leaflet 按实际内容重新排版、
  // 定位并 autoPan（#2575 浏览器验收问题 1）。
  useLayoutEffect(() => {
    if (openGroup === null) {
      return;
    }
    popupRef.current?.update();
  }, [openGroup, basis, lang]);

  return (
    // 撑满框架（job-map-frame 的定高容器）：上方半径按钮、中间地图、
    // 下方未上图提示；地图自身不占满外壳滚动区——Leaflet 给容器设了
    // touch-action: none，四周留出的条带负责页面滚动（#2447）。
    <div className="flex h-full flex-col">
      <div
        role="group"
        aria-label={t(lang, "worker.jobs.map.radiusLabel")}
        className="flex flex-none flex-wrap gap-2 p-2"
      >
        {RADIUS_OPTIONS.map((km) => (
          <button
            key={km}
            type="button"
            aria-pressed={radiusKm === km}
            onClick={() => {
              // 切半径先关掉开着的弹出框（#2575 review）：半径圈 effect 的
              // fitBounds 会改缩放，弹出框不跟着重新 autoPan，顶部会滑到
              // 画布上沿外被裁掉。
              if (km !== radiusKm) {
                mapRef.current?.closePopup();
              }
              setRadiusKm(km);
            }}
            className={radiusClass(radiusKm === km)}
          >
            {t(lang, "worker.jobs.map.radiusOption")
              .split("{km}")
              .join(String(km))}
          </button>
        ))}
      </div>
      <div
        ref={containerRef}
        data-testid="job-map-canvas"
        className="min-h-0 flex-1"
      />
      {groups.unplaced > 0 && (
        <p
          data-testid="job-map-unplaced"
          className="flex-none px-2 py-2 text-sm text-muted-foreground"
        >
          {t(lang, "worker.jobs.map.unplaced")
            .split("{count}")
            .join(String(groups.unplaced))}
        </p>
      )}
      {openGroup !== null && popupDivRef.current !== null && (
        // 弹出框内容（#2447）：组标题 + 关闭按钮在上，卡片列表可滚动；
        // 卡片与列表同一个组件、同一份行、同一套距离口径（#2447 验收 1）。
        createPortal(
          <div className="flex max-h-72 flex-col gap-2">
            <div className="flex flex-none items-center justify-between gap-2">
              <p className="text-sm font-semibold">
                {clusterHeading(openGroup, lang)}
              </p>
              <button
                type="button"
                onClick={() => {
                  mapRef.current?.closePopup();
                }}
                className="min-h-11 flex-none rounded-control border border-border px-3 text-sm font-medium text-muted-foreground hover:text-foreground"
              >
                {t(lang, "worker.jobs.map.closeCards")}
              </button>
            </div>
            <div className="flex min-h-0 flex-col gap-3 overflow-y-auto pr-1">
              {openGroup.rows.map((row) => (
                <OpenJobCard key={row.id} row={row} lang={lang} basis={basis} />
              ))}
            </div>
          </div>,
          popupDivRef.current,
        )
      )}
    </div>
  );
}
