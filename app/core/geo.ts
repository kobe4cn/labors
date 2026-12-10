/**
 * 球面距离（#378）：Service Area 判定用 Worker 常驻 suburb 中心点到
 * Job suburb 中心点的距离（ADR 0009）。haversine 在短距离（同城 suburb
 * 间几到几十公里）下精度足够，误差远小于 suburb 中心点本身的近似度。
 */

/** 地球平均半径（km），与公开的 haversine 实现一致取 6371。 */
const EARTH_RADIUS_KM = 6371;

export interface LatLng {
  lat: number;
  lng: number;
}

/** 两点间的大圆距离（km）。 */
export function haversineKm(a: LatLng, b: LatLng): number {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const haversine =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_RADIUS_KM * Math.asin(Math.sqrt(haversine));
}
