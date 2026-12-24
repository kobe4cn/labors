// 抢单页地图视图的纯函数（#2575，ADR 0020）：suburb 聚合分组、半径解析、
// 地图中心选择、LINZ 底图瓦片地址。只从 core/distance 引类型——静态
// import 图不能出现 leaflet 或 nz-suburbs 大表（守卫见
// app/worker/job-map-bundle.test.ts：leaflet 只允许 job-map-view.tsx
// 直接 import，且只在地图视图按需加载）。
import type { LatLng } from "../core/distance";
import { t, type Lang } from "../i18n";

/** 半径圈的可选档位（km）：默认 20。 */
export const RADIUS_OPTIONS = [10, 20, 50] as const;

export type RadiusKm = (typeof RADIUS_OPTIONS)[number];

/** 同一个 suburb 中心点的一组行（key 就是中心点的 `${lat},${lng}`）。 */
export interface SuburbGroup<Row> {
  key: string;
  center: LatLng;
  rows: Row[];
}

/**
 * 按取货 suburb 中心点分组（图钉落在 suburb 中心点，ADR 0009 / ADR 0020；
 * 行上没有门牌坐标——ADR 0017，Grab 前不下发）。保持输入顺序：组按首次
 * 出现排，组内行按输入顺序排；缺 pickupCenter 的行不上地图，计入
 * unplaced（地图下方提示去列表查看）。行原样进组（弹出卡片和列表共用
 * 同一行对象，距离口径一致），center 就是组内行的 pickupCenter 本体。
 */
export function groupBySuburb<Row extends { pickupCenter?: LatLng }>(
  rows: readonly Row[],
): { groups: Array<SuburbGroup<Row>>; unplaced: number } {
  const groups: Array<SuburbGroup<Row>> = [];
  const byKey = new Map<string, SuburbGroup<Row>>();
  let unplaced = 0;
  for (const row of rows) {
    const center = row.pickupCenter;
    if (center === undefined) {
      unplaced += 1;
      continue;
    }
    const key = `${center.lat},${center.lng}`;
    const existing = byKey.get(key);
    if (existing === undefined) {
      const group: SuburbGroup<Row> = { key, center, rows: [row] };
      byKey.set(key, group);
      groups.push(group);
    } else {
      existing.rows.push(row);
    }
  }
  return { groups, unplaced };
}

/**
 * 半径档位解析（不可信来源的兜底）：只有 10 / 20 / 50 原样返回，其余
 * （别的数字、字符串、空串、超长串、非字符串、数组）一律回落默认 20。
 */
export function parseRadiusKm(raw: unknown): RadiusKm {
  return raw === 10 || raw === 20 || raw === 50 ? raw : 20;
}

/**
 * 地图中心（ADR 0020）：有当前位置以当前位置为中心（和「使用当前位置」
 * 共用同一份 position），否则以常驻区域为中心；两者都没有返回 null，
 * 由视图缩放到能看到所有图钉（没有图钉时新西兰全境）。
 */
export function mapCenter(
  position: LatLng | null,
  homeCenter: LatLng | null,
): LatLng | null {
  return position ?? homeCenter;
}

/**
 * LINZ Basemaps topographic 矢量样式地址（#2635，ADR 0020）：MapLibre 按
 * 这个样式渲染矢量底图。key 是浏览器可见的公开底图 key（#2573，ADR 0020），
 * 必须 URL 编码：key 里的 & / # 等字符不能串进查询参数。
 */
export function basemapStyleUrl(key: string): string {
  return `https://basemaps.linz.govt.nz/v1/styles/topographic.json?api=${encodeURIComponent(key)}`;
}

/**
 * LINZ Basemaps 栅格 XYZ 瓦片地址（WebMercatorQuad，topo-raster 即 NZ Topo50 栅格图）。
 * 无 WebGL2 时的栅格兜底（#2635）：topographic 只有矢量瓦片（.pbf），栅格
 * .png 请求返回 404，栅格图层用 topo-raster（联合 UAT 用真实 key 实测）。
 * 除 {z}/{x}/{y} 与 api 外不带任何坐标参数（ADR 0020：定位只在浏览器里
 * 当视图中心）。
 */
export function basemapTileUrl(key: string): string {
  return `https://basemaps.linz.govt.nz/v1/tiles/topo-raster/WebMercatorQuad/{z}/{x}/{y}.png?api=${encodeURIComponent(key)}`;
}

/**
 * 样式引用请求补 api 参数（#2635，transformRequest 用）：样式 JSON 里的
 * 矢量瓦片、字形、sprite 地址不带 api 参数，LINZ 会拒绝——host 是
 * basemaps.linz.govt.nz（https）且没有 api 参数时追加 URL 编码的 key；其他 host、
 * 已带 api 的、解析不了的 URL（相对地址、空串等）一律原样返回。
 * 在原始字符串上追加而不是 new URL(...).toString() 重序列化：URL 会把
 * 路径里的模板占位符 {} 百分号编码（{z} 变 %7Bz%7D），瓦片 / 字形模板
 * URL 就坏了。
 */
export function withBasemapKey(url: string, key: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return url;
  }
  // 只给 https 的 LINZ 请求补 key：明文 http 不带 key 出去。
  if (
    parsed.protocol !== "https:" ||
    parsed.host !== "basemaps.linz.govt.nz" ||
    parsed.searchParams.has("api")
  ) {
    return url;
  }
  // api 是查询参数，有 fragment 时要插在 # 前面。
  const withoutHash =
    parsed.hash === "" ? url : url.slice(0, url.length - parsed.hash.length);
  // 末尾只有一个 ? 时 URL 的 search 是空串，按原始字符串判断分隔符，
  // 免得拼出 ??api=。
  let separator: string;
  if (withoutHash.endsWith("?") || withoutHash.endsWith("&")) {
    separator = "";
  } else if (parsed.search === "") {
    separator = "?";
  } else {
    separator = "&";
  }
  return `${withoutHash}${separator}api=${encodeURIComponent(key)}${parsed.hash}`;
}

/**
 * 矢量底图的 MapLibre error 事件要不要触发栅格兜底（#2635）。样式加载
 * 成功（load 之后）不换底图。load 之前，样式 / sprite / 数据源元数据请求
 * 失败说明矢量底图起不来，要退回栅格。个别矢量瓦片失败（事件带 tile
 * 字段，字形失败也随瓦片解析报出来）只是局部空白，不换底图：真实网络下
 * 首屏偶发一张瓦片失败，不该把整张图换成栅格。
 */
export function shouldFallbackToRaster(
  event: unknown,
  styleLoaded: boolean,
): boolean {
  if (styleLoaded) {
    return false;
  }
  if (typeof event === "object" && event !== null && "tile" in event) {
    return event.tile === null || event.tile === undefined;
  }
  return true;
}

/** 1° 纬度对应的公里数（球面近似，地图缩放用，不参与距离口径）。 */
const KM_PER_DEGREE_LAT = 111.32;

/**
 * 以 center 为中心、半径 km 的圆的外接经纬度范围 [[south, west], [north, east]]，
 * 给地图 fitBounds 用（#2575）。纯计算、不依赖 Leaflet 地图状态——
 * 新建的地图还没设视野时 L.Circle#getBounds() 会抛错（圈被推迟到
 * whenReady 才真正加到地图上），地图视图因此整页崩溃。
 */
export function radiusBounds(
  center: LatLng,
  km: number,
): [[number, number], [number, number]] {
  const latDelta = km / KM_PER_DEGREE_LAT;
  const lngDelta =
    km / (KM_PER_DEGREE_LAT * Math.cos((center.lat * Math.PI) / 180));
  return [
    [center.lat - latDelta, center.lng - lngDelta],
    [center.lat + latDelta, center.lng + lngDelta],
  ];
}

/** 聚合点文案只用到的区域字段（OpenJobRow 的子集）。 */
export interface AreaRow {
  addressSuburb: string | null;
  addressCity: string | null;
}

/**
 * 区域文案（「suburb, city」，拼法同卡片第二行；取第一行的区域）。
 * #2724 起导出：地图标注的 aria-label（category-group.ts）与聚合点
 * 标题（clusterHeading）共用同一拼法。
 */
export function areaText(rows: readonly AreaRow[]): string {
  const first = rows[0];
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
export function clusterHeading(
  group: SuburbGroup<AreaRow>,
  lang: Lang,
): string {
  const count = group.rows.length;
  const key =
    count === 1
      ? "worker.jobs.map.clusterLabelOne"
      : "worker.jobs.map.clusterLabel";
  return t(lang, key)
    .split("{count}")
    .join(String(count))
    .split("{area}")
    .join(areaText(group.rows));
}

/**
 * 合并聚合点的可见与读屏文案（#2737）：多个 suburb 并成一个合并点时，
 * en 是「{count} jobs in {areas}」、中文是「{areas}共有 {count} 张单」，
 * {areas} 是成员组区域文案（areaText）的列表。成员文案里已有 ", "
 *（「suburb, city」），en 用 "; "、中文用顿号连接成员（mergedAreaSeparator）
 * 才不混淆。groups 由视图传入按组 key 排序的合并点成员（job-map-merge.ts），
 * 列表顺序稳定。
 */
export function mergedClusterHeading(
  groups: readonly SuburbGroup<AreaRow>[],
  lang: Lang,
): string {
  const count = groups.reduce((sum, group) => sum + group.rows.length, 0);
  const areas = groups
    .map((group) => areaText(group.rows))
    .join(t(lang, "worker.jobs.map.mergedAreaSeparator"));
  return t(lang, "worker.jobs.map.mergedClusterLabel")
    .split("{count}")
    .join(String(count))
    .split("{areas}")
    .join(areas);
}
