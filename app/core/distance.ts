/**
 * 距离计算的客户端统一入口（#2454，ADR 0020）：地图视图和列表都要在
 * 浏览器里算距离，服务端和客户端必须用同一套实现与取整规则。本文件只
 * re-export 纯函数——静态 import 图里不能出现 nz-suburbs 大表（约
 * 234KB，连上就整表进客户端 bundle），契约由 distance.test.ts 的
 * import 图守卫守住（守卫对确实带大表的 job-distance.ts 能找到大表，
 * 去掉本文件的保护会变红）。服务端的 suburb 中心点查询仍只在
 * job-distance.ts（只能在服务端动态 import）。
 */

export { haversineKm, type LatLng } from "./geo";
export { roundDistanceKm, type RoundedDistanceKm } from "./distance-rounding";
