// 抢单页地图视图本体（#2575，ADR 0020）：Leaflet 底图 + suburb 聚合图钉
// + 半径圈 + 弹出卡片。底图优先 LINZ topographic 矢量样式（MapLibre GL
// 经 @maplibre/maplibre-gl-leaflet 桥接成一个 Leaflet 图层，#2635），无
// WebGL 或矢量起不来时退回 LINZ topo-raster 栅格 XYZ。整份模块只能在
// 浏览器里求值——Leaflet 与 maplibre-gl 都在模块顶层访问 window，
// worker.jobs.tsx 只在挂载后经 lazy(() => import(…)) 加载本文件（动态
// import 不进其他 bundle，守卫见 app/worker/job-map-bundle.test.ts；
// 两个库的 CSS 也跟着这个 chunk 走，不进 app.css）。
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
// - 定位与视图坐标不上传服务器（ADR 0020）：底图请求只带样式 / 瓦片
//   地址与 api（见 job-map.ts 的 basemapStyleUrl / basemapTileUrl /
//   withBasemapKey），不带任何坐标参数。
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import * as L from "leaflet";
import "leaflet/dist/leaflet.css";
import { setWorkerUrl } from "maplibre-gl";
import workerSource from "maplibre-gl/dist/maplibre-gl-worker.mjs?raw";
import { maplibreGL } from "@maplibre/maplibre-gl-leaflet";
import "maplibre-gl/dist/maplibre-gl.css";

// maplibre v6 把样式 / 瓦片解析放进 Web Worker：dist 里用 new URL 拼
// 相对路径，打包器静态分析看不到，默认地址运行时会 404、矢量底图起不来。
// worker 源码用 ?raw 内联进本 chunk、建 Map 前转成 Blob URL 交给
// setWorkerUrl：worker 池懒建，首个 Map 创建前设好即可（addBasemap 里）。
// 不走 ?url 发独立资源的原因：worker 主脚本的那个网络请求在 CDP 插桩下
// 收不到完成事件（响应其实结束了），Playwright 的 waitForLoadState
// ("networkidle") 因此永远等不到，#2575 的 e2e 会挂死；Blob URL 压根
// 不发请求，就没有这个坑。6.23.1 的 dist worker 是自包含单文件（无静态
// import / export，已核对），以 module worker 从 blob: 起不依赖相对解析。
let maplibreWorkerUrl: string | null = null;
function maplibreWorkerBlobUrl(): string {
  if (maplibreWorkerUrl === null) {
    maplibreWorkerUrl = URL.createObjectURL(
      new Blob([workerSource], { type: "text/javascript" }),
    );
  }
  return maplibreWorkerUrl;
}

import type { LatLng } from "../core/distance";
import { t, type Lang } from "../i18n";
import type { DistanceBasis } from "./current-location-distance";
import { MARKER_SIZE_PX, markerHtml } from "./category-group";
import {
  basemapStyleUrl,
  basemapTileUrl,
  clusterHeading,
  groupBySuburb,
  mergedClusterHeading,
  RADIUS_OPTIONS,
  radiusBounds,
  shouldFallbackToRaster,
  type RadiusKm,
  type SuburbGroup,
  withBasemapKey,
} from "./job-map";
import {
  MAX_ZOOM,
  mergeClusters,
  splitZoom,
  type MergedCluster,
} from "./job-map-merge";
import { CategoryGroupIcon, CategoryGroupLegend } from "./job-map-legend";
import { OpenJobCard, type OpenJobRow } from "./open-job-card";

/** 弹出框内容宽度上限（390px 手机视口下不超出屏幕，#2447）。 */
const POPUP_MAX_WIDTH = 300;
/**
 * 弹出框内容宽度下限：卡片标题、价格、时间窗口、距离能排开（Leaflet
 * 默认 50px 太窄）；加上弹出框内边距在 390px 视口下仍不超出屏幕。
 */
const POPUP_MIN_WIDTH = 260;
/** autoPan 留给画布四边的余量（px）。 */
const POPUP_PAD = 12;
/**
 * 弹出框内容区之外的高度：内容外边距 13+13、外框 1+1、尖角 20、
 * 尖角下方外边距 20，取整 50。
 */
const POPUP_CHROME = 50;
/** 内容区高度下限：画布再矮也至少露出标题和一张卡片。 */
const POPUP_MIN_HEIGHT = 120;

/**
 * 按画布实际高度给弹出框设 maxHeight，并把左下角缩放控件的高度算进底部
 * 余量（#2725 CI）：图例占了地图框顶部后画布变矮，组里卡片一多，弹出框
 * 会比画布高，autoPan 放不下，底部压到缩放控件上。超过上限时 Leaflet
 * 让内容区滚动（leaflet-popup-scrolled）。
 */
function fitPopupToCanvas(map: L.Map, popup: L.Popup): void {
  const el = map.getContainer();
  const zoomEl = el.querySelector<HTMLElement>(".leaflet-control-zoom");
  // 控件自身高度 + Leaflet 控件外边距 10px。
  const zoomSpace = zoomEl === null ? 0 : zoomEl.offsetHeight + 10;
  const bottom = POPUP_PAD + zoomSpace;
  popup.options.autoPanPaddingTopLeft = L.point(POPUP_PAD, POPUP_PAD);
  popup.options.autoPanPaddingBottomRight = L.point(POPUP_PAD, bottom);
  popup.options.maxHeight = Math.max(
    POPUP_MIN_HEIGHT,
    el.clientHeight - POPUP_PAD - bottom - POPUP_CHROME,
  );
}
/** 半径按钮的样式（写法同列表页切换条：选中态高亮，触控高度不小于 44px）。 */
function radiusClass(selected: boolean): string {
  return `inline-flex min-h-11 items-center rounded-control border px-4 text-sm font-medium ${
    selected
      ? "border-primary bg-info-soft text-primary"
      : "border-border text-muted-foreground hover:text-foreground"
  }`;
}

/**
 * 聚合点图标（divIcon，不用 Leaflet 默认图钉图片——打包后路径会失效）。
 * HTML 由纯函数生成（#2724）：按 Category 大类着色、加图标与数量角标，
 * aria-label 与 data-category-group 一并拼在根元素上——本文件不再自己
 * 拼 HTML；边长用 MARKER_SIZE_PX（≥44px 触控区，#2724 验收）。
 */
function clusterIcon(
  group: SuburbGroup<OpenJobRow>,
  lang: Lang,
): L.DivIcon {
  return L.divIcon({
    html: markerHtml(group.rows, (key) => t(lang, key)).html,
    // 覆盖 Leaflet 默认的 leaflet-div-icon（白底描边的小方块）。
    className: "job-map-cluster-icon",
    iconSize: [MARKER_SIZE_PX, MARKER_SIZE_PX],
    // 标注中心对准 pickupCenter（图钉坐标就是 suburb 中心点）。
    iconAnchor: [MARKER_SIZE_PX / 2, MARKER_SIZE_PX / 2],
  });
}

/**
 * 合并聚合点的图标（#2737）：视觉复用单 suburb 的标注（成员行合集照常
 * 按大类着色，单类是图钉 + 合计角标、多类是白底总数 + 色点），读屏文案
 * 换成成员区域列表版（mergedClusterHeading）——单个 suburb 的标注文案
 * 带「: 大类名」，合并点的合计数和成员列表才是读屏用户要的信息。
 */
function mergedClusterIcon(
  cluster: MergedCluster<OpenJobRow>,
  lang: Lang,
): L.DivIcon {
  const rows = cluster.members.flatMap((member) => member.rows);
  return L.divIcon({
    html: markerHtml(
      rows,
      (key) => t(lang, key),
      mergedClusterHeading(cluster.members, lang),
    ).html,
    className: "job-map-cluster-icon",
    iconSize: [MARKER_SIZE_PX, MARKER_SIZE_PX],
    iconAnchor: [MARKER_SIZE_PX / 2, MARKER_SIZE_PX / 2],
  });
}

/** 组 key 的字典序：弹出框成员与合并点成员同序（title 不抖动）。 */
function compareGroupKeys(
  a: SuburbGroup<OpenJobRow>,
  b: SuburbGroup<OpenJobRow>,
): number {
  if (a.key < b.key) {
    return -1;
  }
  if (a.key > b.key) {
    return 1;
  }
  return 0;
}

/**
 * 弹出框标题（#2737）：单个 suburb 组走 clusterHeading（保留 en 的单数
 * 分支），合并点（多个成员组）走成员区域列表文案。
 */
function popupHeading(
  members: readonly SuburbGroup<OpenJobRow>[],
  lang: Lang,
): string {
  const only = members[0];
  if (members.length === 1 && only !== undefined) {
    return clusterHeading(only, lang);
  }
  return mergedClusterHeading(members, lang);
}

/** 新西兰全境的大致范围（ mainland；没有中心点也没有图钉时的初始视野）。 */
function nzBounds(): L.LatLngBounds {
  return L.latLngBounds([-47.3, 166.0], [-34.3, 178.5]);
}

/**
 * 浏览器能不能建 WebGL 上下文（#2635）：MapLibre GL v6 只用 WebGL2，这里
 * webgl2 / webgl 都探一遍——只有 webgl1 的旧浏览器探出来也算支持，但建
 * MapLibre 图时会同步抛错，由调用方按兜底处理。探测用的 canvas 不进文档，
 * 探完即弃；一张 canvas 建了一种 context 后再要另一种会返回 null，分开
 * 两张探。
 */
function webglAvailable(): boolean {
  try {
    if (document.createElement("canvas").getContext("webgl2") !== null) {
      return true;
    }
    return document.createElement("canvas").getContext("webgl") !== null;
  } catch {
    return false;
  }
}

/**
 * 栅格兜底底图（无 WebGL 或矢量起不来时，topo-raster XYZ）。高清屏
 * （devicePixelRatio > 1）取下一级瓦片、按半尺寸铺（detectRetina）：
 * topo-raster 只有 256px 瓦片、没有 @2x，原样放大在手机上发虚（UAT 反馈）。
 * Leaflet 在高清屏上会把图层 maxZoom 减 1，所以这里给 19：地图最大
 * 18 级时取的是 19 级瓦片（LINZ 实测到 20 级都有）；普通屏不受影响。
 */
function addRasterBasemap(map: L.Map, key: string): void {
  L.tileLayer(basemapTileUrl(key), {
    maxZoom: 19,
    detectRetina: true,
  }).addTo(map);
}

/**
 * 底图（#2635，ADR 0020）：优先 LINZ topographic 矢量样式（MapLibre GL
 * 经 Leaflet 桥接；图层待在 tilePane，图钉、弹出框、缩放控件照旧在其
 * 上层）。无 WebGL、建 MapLibre 图抛错、或样式没加载成功就报错（样式 /
 * sprite / 数据源请求失败）时，摘掉 GL 图层退回栅格；底图起不来不抛出
 * 未捕获异常，页面照常。个别瓦片 / 字形失败（load 前后都一样）只记警告，
 * 不换底图（见 shouldFallbackToRaster）。
 */
function addBasemap(map: L.Map, key: string, isCurrent: () => boolean): void {
  if (!webglAvailable()) {
    addRasterBasemap(map, key);
    return;
  }
  // 首个 Map 创建前把 worker 地址设过去（见模块顶部的 Blob URL 说明）。
  setWorkerUrl(maplibreWorkerBlobUrl());
  const glLayer = maplibreGL({
    style: basemapStyleUrl(key),
    // 样式引用的 basemaps.linz.govt.nz 请求（瓦片、字形、sprite）缺 api
    // 参数时补上，其他 host 原样放行。
    transformRequest: (url) => ({ url: withBasemapKey(url, key) }),
  });
  // 插件的 onAdd 先建容器、再建 GL 图（new maplibregl.Map 在 _initGL 里）：
  // 建 GL 图失败（如只有 WebGL1）时构造同步抛错，此时图层已登记到
  // map._layers、_glMap 还是 undefined，之后 map.remove() 会在插件的
  // onRemove 里对 undefined 调 remove() 崩掉。先垫一个 no-op 桩——建图
  // 成功会被真图覆盖，失败路径 removeLayer 才能干净走完 onRemove。
  // _glMap 是插件私有字段、类型里没有，用 Object.assign 垫而不做类型断言。
  Object.assign(glLayer, { _glMap: { remove() {} } });
  try {
    glLayer.addTo(map);
  } catch {
    map.removeLayer(glLayer);
    addRasterBasemap(map, key);
    return;
  }
  let styleLoaded = false;
  // 退回栅格只做一次：摘掉 GL 图层会销毁 GL 图，销毁时在途请求的 abort
  // 也走 error 事件；样式失败也可能与 sprite / 字形失败先后连报多次。
  // 不设防的话，第二次 error 会再叠一层栅格图层、瓦片请求翻倍。
  let rasterFallback = false;
  const glMap = glLayer.getMaplibreMap();
  glMap.on("load", () => {
    styleLoaded = true;
  });
  glMap.on("error", (event) => {
    if (!shouldFallbackToRaster(event, styleLoaded)) {
      // 底图已起来，或首帧前个别瓦片 / 字形失败：只记警告，不换底图。
      // 警告不带 URL——底图请求里带着 api key（公开 key，也不打进日志）。
      console.warn("LINZ vector basemap request failed");
      return;
    }
    // 样式 / sprite / 数据源没加载成功，矢量底图起不来：退回栅格。地图
    // 已被重建或组件已卸载（isCurrent 为 false）就不动了，栅格归当前实例管。
    if (!isCurrent() || rasterFallback) {
      return;
    }
    rasterFallback = true;
    map.removeLayer(glLayer);
    addRasterBasemap(map, key);
  });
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
  // 当前缩放级别（moveend 时更新，#2739）：矢量底图没有栅格瓦片 img 可读，
  // e2e 统一从容器的 data-zoom 读缩放级别（#2632 decided）。建图后第一次
  // moveend（含 fitBounds 的动画）之前是 null，属性先不出现。
  const [zoom, setZoom] = useState<number | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<L.Map | null>(null);
  const popupRef = useRef<L.Popup | null>(null);
  const popupDivRef = useRef<HTMLDivElement | null>(null);
  // 地图视野是否在动画中（zoomstart / movestart → moveend），见图钉
  // open()（#2739）。平移、缩放动画统一在 moveend 收尾（Leaflet 的
  // zoomend 只在缩放级别变了才发，autoPan 触发的 panBy 也发这对事件）。
  const movingRef = useRef(false);
  // 视野动画中点聚合点时挂起、等 moveend 再执行的打开回调（#2739）。
  // 存 ref 是为了「连点只保留最后一次」：换回调先 off 掉旧的（once 挂
  // 上的回调用原函数 off 即可移除），建图与图钉图层 cleanup 里复位。
  const pendingOpenRef = useRef<(() => void) | null>(null);
  // 当前打开的弹出框对应哪些成员组（#2737：成员组 key 排序后用 | 拼接，
  // 单 suburb 组没有 |、原样一个 key）；null 是没有打开。弹出框内容用
  // createPortal 渲染 React 卡片（见下面）。
  const [openKey, setOpenKey] = useState<string | null>(null);
  // 初始化完成标记：init effect 只跑一次，但 basemapKey 变化会重建地图
  // （实际不会发生，env 是进程常量）——用递增计数让下面的 effect 跟着
  // 新地图重跑。
  const [mapReady, setMapReady] = useState(0);

  const groups = useMemo(() => groupBySuburb(rows), [rows]);
  // 聚合点按当前缩放级别的屏幕距离合并（#2737）：44px 内的 suburb 并成
  // 一个合并点、显示合计单数；缩放变化（moveend 把新级别镜像进 zoom）
  // 时跟着重算，图钉 effect 用新的合并结果重画。建图后第一次 moveend
  // 之前 zoom 是 null——视野还没定、屏幕距离无从谈起，传 Infinity 表示
  // 先不合并（mergeClusters 退化为每组一个点），视野到位即按真实级别合并。
  const clusters = useMemo(
    () => mergeClusters(groups.groups, zoom ?? Number.POSITIVE_INFINITY),
    [groups, zoom],
  );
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
      // 与 job-map-merge.ts 的 splitZoom 探测上限同源（#2737）。
      maxZoom: MAX_ZOOM,
    });
    L.control.zoom({ position: "bottomleft" }).addTo(map);
    // 建图时先给一个视野（新西兰全境），地图立即进入 loaded 状态：未设
    // 视野的地图上 addTo 的图层会被推迟到 whenReady，随后读图层几何
    // （如 Circle#getBounds）会抛 layerPointToLatLng 错误、整页崩溃
    // （#2575 验收回归）。下面的 effect 再按中心点 / 图钉调整视野。
    map.fitBounds(nzBounds(), { padding: [24, 24] });
    // 视野动画状态（#2739）：zoomstart / movestart 置位，moveend 复位。
    // 缩放级别镜像到容器的 data-zoom 也挪到 moveend——缩放动画结束时
    // zoomend 后必发 moveend，e2e 读到的时机不变。map.off() 卸载时一起
    // 清掉这些监听。
    map.on("zoomstart", () => {
      movingRef.current = true;
    });
    map.on("movestart", () => {
      movingRef.current = true;
    });
    map.on("moveend", () => {
      movingRef.current = false;
      setZoom(map.getZoom());
    });
    addBasemap(map, basemapKey, () => mapRef.current === map);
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
      // 视野动画状态是建图 effect 的闭包，重建（basemapKey 变化）时复位。
      movingRef.current = false;
      pendingOpenRef.current = null;
      map.off();
      map.remove();
      mapRef.current = null;
      popupRef.current = null;
      popupDivRef.current = null;
    };
  }, [basemapKey]);

  // 图钉图层：rows 变化（useJobListLive 推送后重新加载）只清掉重画，
  // 不重建地图（#2447）。#2737 起画的是按屏幕距离合并后的聚合点
  //（clusters，随缩放级别重算）：单成员原样用 suburb 标注，多成员用
  // 合并点图标（合计单数 + 成员区域列表的读屏文案）。
  useEffect(() => {
    const map = mapRef.current;
    if (map === null) {
      return;
    }
    const layer = L.layerGroup();
    for (const cluster of clusters) {
      const marker = L.marker(cluster.center, {
        icon:
          cluster.members.length === 1
            ? clusterIcon(cluster.members[0]!, lang)
            : mergedClusterIcon(cluster, lang),
      });
      const open = () => {
        const popup = popupRef.current;
        if (popup === null) {
          return;
        }
        const doOpen = () => {
          pendingOpenRef.current = null;
          // 合并点（多成员，#2737）：先放大到能把成员分开的最小级别——
          // setView 的缩放动画结束后 moveend 把新级别镜像进 zoom，
          // clusters 重算、图钉重画，成员各自成标注；到最大缩放仍分不开
          //（splitZoom 返回 null）才弹合并列表。
          if (cluster.members.length > 1) {
            const target = splitZoom(cluster, map.getZoom());
            if (target !== null) {
              map.setView(cluster.center, target);
              return;
            }
          }
          popup.setLatLng(cluster.center);
          fitPopupToCanvas(map, popup);
          popup.openOn(map);
          setOpenKey(cluster.key);
        };
        // 视野动画（如刚切半径后的 fitBounds）进行中点开：autoPan 的
        // panBy 按动画中途的 pixelOrigin 算偏移，动画结束时 Leaflet 又把
        // 视野挪回 fitBounds 的目标，这次 autoPan 等于没做，弹出框顶部
        // 留在画布上沿外、压到半径按钮组下面（#2739）。等 moveend 再开，
        // autoPan 按最终视野算。连点（或点别的聚合点）只保留最后一次：
        // 先撤掉上一个挂起的回调（once 挂上的回调 off 原函数即可移除）。
        if (movingRef.current) {
          const pending = pendingOpenRef.current;
          if (pending !== null) {
            map.off("moveend", pending);
          }
          pendingOpenRef.current = doOpen;
          map.once("moveend", doOpen);
          return;
        }
        doOpen();
      };
      marker.on("click", open);
      // 键盘：Leaflet 给图钉加了 role="button" 和 tabindex=0，但 Enter /
      // 空格只派发 keypress、不转成 click（只有 bindPopup 自带处理，这里
      // 用的是共享 popup）。不补这一条，读屏和键盘用户聚焦到聚合点也打不开
      // 卡片（#2614 代理验收）。
      marker.on("keypress", (event: L.LeafletKeyboardEvent) => {
        const key = event.originalEvent.key;
        if (key === "Enter" || key === " ") {
          event.originalEvent.preventDefault();
          open();
        }
      });
      layer.addLayer(marker);
    }
    layer.addTo(map);
    return () => {
      // 挂起的待打开回调是本 effect 的闭包，重画（或地图重建）时撤掉。
      const pending = pendingOpenRef.current;
      if (pending !== null) {
        map.off("moveend", pending);
        pendingOpenRef.current = null;
      }
      layer.remove();
    };
  }, [clusters, lang, mapReady]);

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

  // 打开中的弹出框成员全被 SSE 刷新带走（成员组的行全没了）：关掉弹出
  // 框，不留空弹窗。openKey 是成员组 key 用 | 拼的（单成员组没有 |，
  // split 后还是单元素）。缩放让成员重新合并 / 拆开不改这份判断——成员
  // 组的行还在就不关，弹出框不因单纯缩放被关掉（#2737）。
  useEffect(() => {
    if (openKey === null) {
      return;
    }
    const keys = new Set(openKey.split("|"));
    if (!groups.groups.some((group) => keys.has(group.key))) {
      mapRef.current?.closePopup();
      setOpenKey(null);
    }
  }, [groups, openKey]);

  // 打开中的弹出框对应的成员组（openKey 里的 key 对回当前 groups，按
  // key 排序、与合并点成员同序，标题不抖动）：SSE 带走部分成员时剩下的
  // 还在，标题与卡片跟着收缩。
  const openMemberGroups = useMemo(() => {
    if (openKey === null) {
      return [];
    }
    const keys = new Set(openKey.split("|"));
    return groups.groups
      .filter((group) => keys.has(group.key))
      .sort(compareGroupKeys);
  }, [groups, openKey]);

  // 弹出框在 openOn 时内容还是空 div，Leaflet 按空内容算了宽度和位置
  // （约 97px 宽、卡片被裁切、可能超出地图上沿）。portal 把卡片渲染进去
  // 之后（layout effect 在浏览器绘制前跑）让 Leaflet 按实际内容重新排版、
  // 定位并 autoPan（#2575 浏览器验收问题 1）。
  useLayoutEffect(() => {
    if (openMemberGroups.length === 0) {
      return;
    }
    const map = mapRef.current;
    const popup = popupRef.current;
    if (map !== null && popup !== null) {
      fitPopupToCanvas(map, popup);
      popup.update();
    }
  }, [openMemberGroups, basis, lang]);

  return (
    // 撑满框架（job-map-frame 的定高容器）：上方半径按钮、中间地图、
    // 下方未上图提示；地图自身不占满外壳滚动区——Leaflet 给容器设了
    // touch-action: none，四周留出的条带负责页面滚动（#2447）。
    <div className="flex h-full flex-col">
      {/* 图例在框内最顶部（#2725）：只压缩下方画布（min-h-0 flex-1），
          不把地图框总高度撑大（frame 的定高容器不变）。 */}
      <CategoryGroupLegend lang={lang} />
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
              // 画布上沿外被裁掉。动画中点过聚合点还挂着待打开回调的话
              // 也一起撤掉——否则新的 fitBounds 一停，弹出框又冒出来
              // （#2739）。「切完半径立即点标注」不用在这里等动画：
              // open() 自己等 moveend 再开（#2739）。
              if (km !== radiusKm) {
                const pending = pendingOpenRef.current;
                if (mapRef.current !== null && pending !== null) {
                  mapRef.current.off("moveend", pending);
                  pendingOpenRef.current = null;
                }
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
        data-zoom={zoom}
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
      {openMemberGroups.length > 0 && popupDivRef.current !== null && (
        // 弹出框内容（#2447）：组标题 + 关闭按钮在上，卡片列表可滚动；
        // 卡片与列表同一个组件、同一份行、同一套距离口径（#2447 验收 1）。
        // #2737：打开合并点时标题是成员区域列表文案（popupHeading）、
        // 卡片是全部成员的行。
        createPortal(
          <div className="flex max-h-72 flex-col gap-2">
            <div className="flex flex-none items-center justify-between gap-2">
              <p className="text-sm font-semibold">
                {popupHeading(openMemberGroups, lang)}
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
              {openMemberGroups
                .flatMap((member) => member.rows)
                .map((row) => (
                // 每张工单前加大类小图标（#2725）：图标 flex-none、卡片
                // 一侧 min-w-0（弹出框窄，卡片内容可截断换行，不被挤坏）。
                <div key={row.id} className="flex gap-2">
                  <CategoryGroupIcon categoryId={row.categoryId} />
                  <div className="min-w-0 flex-1">
                    <OpenJobCard row={row} lang={lang} basis={basis} />
                  </div>
                </div>
              ))}
            </div>
          </div>,
          popupDivRef.current,
        )
      )}
    </div>
  );
}
