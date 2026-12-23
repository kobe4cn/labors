# 抢单页可以嵌地图：Grab 前仍只到 suburb 中心点，设备定位不上传，底图用 LINZ Basemaps

本决定（2026-12-21，#2444 方案 B，用户 2026-12-21 在第三轮联合 UAT 上拍板）修订 [ADR 0017](0017-job-coordinates-and-location-check.md) 里「首发不在页面里嵌地图（不接地图服务、不要 key）」一句：Worker 抢单页可以加地图视图。同时修订 ADR 0017「接单列表的『约 X km』始终按 ADR 0009 的 suburb 中心点计算」一句里 **Worker 一侧**的起点（见下方「列表距离的起点」）。ADR 0017 的其余条款全部不变——**「Grab 之前不用精确坐标」仍是硬规则**：Job 一侧始终只用取货 suburb 中心点（[ADR 0009](0009-service-area-suburb-centroids.md)），绝不用 Job 存的精确坐标；坐标裁剪、保存期限、定位核对的口径都不动。

## 隐私口径

- **Grab 前对外只出现 suburb 中心点**：地图图钉落在取货 suburb 的中心点，不出现门牌坐标或 Job 精确坐标（ADR 0017 的坐标裁剪规则不变）。同一 suburb 的多张开放单合成一个带数字的图钉。
- **客户端自己算原始距离不泄露新信息**：取货 suburb 中心点和 Worker 常驻 suburb 中心点下发之后（#2453）；客户端拿到这两个点之后，用设备定位就能自己算出原始距离。设备定位从头到尾只在浏览器里，不经服务器，所以客户端算距离没有泄露任何服务器还没给出去的东西，可以接受。
- **送达 suburb 中心点暂不下发**：现在只下发取货侧；送达 suburb 中心点由 #2455 按 [ADR 0019](0019-dropoff-area-visible-before-grab.md) 的口径下发。

## 设备定位不上传服务器

Worker 主动点「使用当前位置」后浏览器才取定位；定位只在浏览器里用来算距离和当视图中心，**不上传服务器**：不进请求、URL、表单、日志或数据库。拒绝授权或取不到定位时，退回常驻 suburb 中心点（#2426 已有的「按常驻地址估算」说明照旧）。

## 列表距离的起点

用户拍板方案 B 时明确「列表距离也一起改」：
- **有当前位置时**（Worker 点了「使用当前位置」且浏览器拿到定位）：列表的「约 X km」和按距离排序都改为从**设备当前位置**到取货 suburb 中心点计算，并标注「按当前位置」。
- **没有当前位置时**（没点、拒绝授权、取不到）：照旧从常驻 suburb 中心点算，保留「按常驻地址估算」的说明（#2426）。
- **地图和列表口径一致**：同一时刻两者用同一个起点、同一套距离与取整实现（见下方「客户端的距离计算」）。
- Job 一侧不变：终点始终是取货 suburb 中心点，所以 Grab 之前不会因为起点更准而反推出门牌。

## 底图用 LINZ Basemaps

- 默认底图是 LINZ Basemaps 的 `topographic` 矢量样式，免费：MapLibre GL 经 Leaflet 桥接（`@maplibre/maplibre-gl-leaflet`）渲染成一个 Leaflet 图层，图钉、弹出框、缩放控件照旧在 Leaflet 层。改用矢量的原因：联合 UAT 反馈栅格 topo-raster 在常用缩放级别看不清街道名，矢量在 12–16 级街道名清楚（此前「topographic 只有矢量瓦片所以不用它」的结论作废）。
- **栅格兜底**：浏览器不支持 WebGL，或矢量底图起不来（建 MapLibre 图抛错、样式加载失败）时，退回 LINZ topo-raster 栅格 XYZ 瓦片（WebMercatorQuad 投影，即 NZ Topo50 栅格地形图）；高清屏开 `detectRetina`（topo-raster 没有 @2x 瓦片，取下一级瓦片按半尺寸铺），该图层 `maxZoom: 19`。
- **key 的用法**：同一个浏览器可见的公开底图 key 同时用于样式、矢量瓦片、字形和 sprite 的请求；样式 JSON 里引用的地址不带 api 参数，由 `transformRequest` 补上（只对 LINZ Basemaps 域名的 https 请求追加 URL 编码的 key，其他 host 原样放行）。
- 界面上必须**明显标注 CC BY 4.0** 来源，并链接 LINZ 的署名页。
- key 分两级：开发和验收用标准 key（90 天过期、每月 100 万次瓦片请求）；生产用人工申请的 Developer key（免费、不限量、不过期、绑定域名），申请由 #2449（人做）落地。
- 现有 `LINZ_API_KEY` 是 LINZ 数据服务（NZ Suburbs 等数据集）的 key，**不能用于底图**；底图另设单独的 key 配置。
- 不用 Google Maps：要绑卡计费。

> 变更记录：2026-12-23（#2632）——默认底图从栅格 topo-raster 改为 `topographic` 矢量样式（实现见 #2635），栅格降级为无 WebGL / 矢量起不来时的兜底。

## 客户端的距离计算

服务端和客户端用同一套距离实现与取整规则：`app/core/distance.ts` 统一 re-export `haversineKm`（球面距离，`app/core/geo.ts`）和 `roundDistanceKm`（展示取整，`app/core/distance-rounding.ts`），并有架构守卫测试证明从这个入口出发的 import 图连不到 nz-suburbs 大表（客户端 bundle 不含大表）。suburb 中心点的查询仍只在服务端（`app/core/job-distance.ts`）。

## 代价

- LINZ 标准 key 90 天过期，过期前要换；生产 Developer key（#2449）落地前，生产环境底图不可用。
- 客户端 bundle 多了距离计算与地图渲染的代码；nz-suburbs 大表仍然只在服务端。
