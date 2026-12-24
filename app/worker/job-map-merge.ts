// 抢单页地图的聚合点屏幕距离合并（#2737，父票 #2709）：在当前缩放级别
// 下，两个 suburb 聚合点的屏幕距离小于 44px（触控区下限）就并成一个
// 合并点、显示合计单数；缩放变化时由视图用新级别重算。点开合并点先
// 放大到能把成员分开的最小级别，到最大缩放还分不开才弹合并列表
//（splitZoom）。距离用 Web Mercator 纯算（256px 瓦片，z0 世界 256px、
// 像素坐标 × 2^zoom），不 import leaflet——job-map.ts 的守卫口径同样
// 适用（app/worker/job-map-bundle.test.ts：leaflet 只许进地图视图的
// lazy chunk）。
import type { LatLng } from "../core/distance";
import type { SuburbGroup } from "./job-map";

/** 触控区下限（px）：两聚合点屏幕距离小于它才合并（#2709 拍板）。 */
export const MERGE_MIN_PX = 44;

/** 地图最大缩放级别（与 job-map-view.tsx 建图的 maxZoom 同源）。 */
export const MAX_ZOOM = 18;

/** Web Mercator 的 z0 世界宽度：256px 瓦片一格，世界从 256px 起。 */
const WORLD_SIZE_AT_Z0 = 256;

/**
 * 合并后的聚合点：members 是并入的 suburb 组（按组 key 排序，弹出框
 * 标题与卡片列表的顺序稳定），count 是成员单数之和，center 是成员
 * center 按单数加权的形心；key 是成员组 key 排序后用 | 拼接——视图的
 * openKey 用它记住弹出框开在哪个成员合集上，成员组被 SSE 刷新带走后
 * 按 key 判断要不要关。
 */
export interface MergedCluster<Row> {
  key: string;
  center: LatLng;
  members: Array<SuburbGroup<Row>>;
  count: number;
}

/** Web Mercator（EPSG:3857）投影到 zoom 级别的像素坐标（y 向南增长）。 */
function project({ lat, lng }: LatLng, worldSize: number): [number, number] {
  const x = ((lng + 180) / 360) * worldSize;
  const rad = (lat * Math.PI) / 180;
  const y =
    (0.5 -
      Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / (2 * Math.PI)) *
    worldSize;
  return [x, y];
}

/** 两点在 zoom 级别的屏幕距离（px）：只算中心点，不管标注外框。 */
function screenDistancePx(a: LatLng, b: LatLng, zoom: number): number {
  const worldSize = WORLD_SIZE_AT_Z0 * Math.pow(2, zoom);
  // zoom 非有限（视图在第一次 moveend 前还没有级别，传 Infinity 表示
  // 「先不合并」）时世界尺寸溢出、投影坐标相减得 NaN：这里定成无穷大，
  // 任何对都并不上。
  if (!Number.isFinite(worldSize)) {
    return Number.POSITIVE_INFINITY;
  }
  const [ax, ay] = project(a, worldSize);
  const [bx, by] = project(b, worldSize);
  return Math.hypot(ax - bx, ay - by);
}

function compareKeys(a: string, b: string): number {
  if (a < b) {
    return -1;
  }
  if (a > b) {
    return 1;
  }
  return 0;
}

/** 成员 center 按单数加权（单多的 suburb 把合并点拉得更近）。 */
function weightedCenter<Row>(members: readonly SuburbGroup<Row>[]): LatLng {
  let lat = 0;
  let lng = 0;
  let count = 0;
  for (const member of members) {
    lat += member.center.lat * member.rows.length;
    lng += member.center.lng * member.rows.length;
    count += member.rows.length;
  }
  return { lat: lat / count, lng: lng / count };
}

/**
 * 按屏幕距离合并聚合点：反复合并屏幕距离 < minPx 的最近一对、重算形心，
 * 直到所有合并点两两距离都 ≥ minPx（形心迭代到稳定）。不能对原始中心点
 * 做一遍单链并查集——A-B、B-C 都 < minPx 的链，并完 A+B 的形心可能已离
 * C 足够远，C 不该跟着并进来（单测锁住）。输出按 key 排序，同样的输入
 * 顺序无关、结果一致。
 */
export function mergeClusters<Row>(
  groups: readonly SuburbGroup<Row>[],
  zoom: number,
  minPx: number = MERGE_MIN_PX,
): Array<MergedCluster<Row>> {
  const clusters: Array<MergedCluster<Row>> = groups.map((group) => ({
    key: group.key,
    center: group.center,
    members: [group],
    count: group.rows.length,
  }));
  for (;;) {
    let bestI = -1;
    let bestJ = -1;
    // 距离相等的对取先扫到的那对（严格小于）：输入顺序定了，结果就定。
    let bestDist = minPx;
    for (let i = 0; i < clusters.length; i += 1) {
      for (let j = i + 1; j < clusters.length; j += 1) {
        const dist = screenDistancePx(
          clusters[i]!.center,
          clusters[j]!.center,
          zoom,
        );
        if (dist < bestDist) {
          bestDist = dist;
          bestI = i;
          bestJ = j;
        }
      }
    }
    if (bestI < 0) {
      break;
    }
    const left = clusters[bestI]!;
    const right = clusters[bestJ]!;
    const members = [...left.members, ...right.members].sort((a, b) =>
      compareKeys(a.key, b.key),
    );
    clusters.splice(bestJ, 1);
    clusters[bestI] = {
      key: members.map((member) => member.key).sort(compareKeys).join("|"),
      center: weightedCenter(members),
      members,
      count: left.count + right.count,
    };
  }
  return clusters.sort((a, b) => compareKeys(a.key, b.key));
}

/**
 * 能把合并点成员分开的最小缩放级别：从下一级（zoom 带小数时跳到下一个
 * 整数级）试到 maxZoom，返回第一个成员不再合成一群的级别；到 maxZoom
 * 仍合成一群返回 null（视图改为弹合并列表）。
 */
export function splitZoom<Row>(
  cluster: MergedCluster<Row>,
  zoom: number,
  maxZoom: number = MAX_ZOOM,
  minPx: number = MERGE_MIN_PX,
): number | null {
  for (let level = Math.floor(zoom) + 1; level <= maxZoom; level += 1) {
    if (mergeClusters(cluster.members, level, minPx).length > 1) {
      return level;
    }
  }
  return null;
}
