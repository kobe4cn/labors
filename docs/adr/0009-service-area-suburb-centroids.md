# Service Area 按 suburb 中心点加半径判定，中心点用开放数据内置

Worker 的 Service Area 是「常驻 suburb + 接单半径（km）」。判断一个 Job 对 Worker 是否可见时，距离取 Job 的 suburb 中心点到 Worker 常驻 suburb 中心点的大圆距离（haversine），不超过半径即算在范围内。中心点表内置在代码里（`app/core/nz-suburbs.data.ts`，查表在 `app/core/nz-suburbs.ts`），数据来源是 LINZ「NZ Suburbs and Localities」（CC BY 4.0，https://data.linz.govt.nz/layer/113764-nz-suburbs-and-localities/ ）。suburb 与 city 先归一化（忽略首尾空白和大小写、`Mt` 等同 `Mount`、带长音和不带长音互相匹配），再按顺序查：

1. suburb + 所属城镇（LINZ 的 major name）精确匹配；
2. suburb + 地方政府名（去掉 City / District 后缀，如 Mount Maunganui + Tauranga）匹配，同一键对应多处时不用这条；
3. suburb 名全国只出现一处、且 city 是它所在大区（region）里的某个城镇名、地方政府名或大区名本身时，用它（Petone + Wellington、Rolleston + Christchurch）。地方政府到大区的对应表手工维护在 `app/core/nz-suburbs.ts`，数据里出现表里没有的地方政府时建索引直接抛错。

第 3 条是因为用户填的「城市」常是所在大区的大城市（Petone 填 Wellington），和 LINZ 的城镇名（Lower Hutt）对不上。要求 city 落在同一大区，是为了不让外地的同名口头叫法被定位到别处（Takanini + Christchurch 查不到，不会把 Auckland 的 Job 推给 Christchurch 的 Worker）。

归一化之外还认两种写法：`St` 等同 `Saint`（LINZ 自己两种都用），「A / B」双名（如 Halfmoon Bay / Oban）的任一半都算别名，别名有歧义时不收录。

Job 的 suburb 在表里查不到时，该 Job 对所有 Worker 都不可见，只在 Operator 端显示（GLOSSARY「Service Area」已收录）。这比「降级到城市中心点」更保守：宁可少展示，不虚报距离。

**数据版本：** 2026-12-11 经 LINZ WFS 下载 layer 113764（服务端时间戳 2026-12-10T23:49:55Z），取 type 为 Suburb 与 Locality 的全部 3176 项（同层还有 Coastal Bay、Island、Lake 等类型，不收录）；中心点是多边形的面积加权质心（扣除内环），保留 4 位小数（约 10 m）。数据文件由脚本生成，不手改；更新时整体重新生成并改这里的日期。suburb + 所属城镇归一化后重复时建索引直接抛错，不静默覆盖。

## 为什么

- 距离判定不用具体地址：Job 地址是位置隐私数据，只在成交后对接单 Worker 下发；用 suburb 中心点算距离，平台自己也不用存 Requester 的坐标。
- suburb 级精度对「接单半径 5–50 km」的判定够用：suburb 本身的尺度是几百米到几公里，中心点的近似度远小于 Worker 自选半径的粒度。边界上一两公里的误差只会影响紧贴半径的 Job，两边（可见 / 不可见）都没有资损。
- 数据内置在代码里（编译进产物，不查外部服务）：可见性判定在列表页每次渲染都要跑，不能容忍外部 geocoding 服务的延迟、故障和按次计费。
- LINZ / Stats NZ 的开放数据是 CC BY 4.0，允许内置和再分发，只要求署名（出处写在 `app/core/nz-suburbs.ts` 的文件头注释里）。

## 考虑过的其他方案

- **Job 地址精确地理编码后再算距离**：精度最高，但要接 geocoding 服务（成本、延迟），还把位置隐私的暴露提前到发布时刻；对半径判定的收益可以忽略。
- **suburb 多边形包含判定**：能回答「这个 suburb 在不在那个 suburb 旁边」，但接单半径是距离概念，仍要算中心点距离；多边形数据大得多，不值得。
- **查不到 suburb 时降级用城市中心点**：对 Christchurch 这类大城市，城市中心点到郊区 suburb 可能差 20 km 以上，会把明显超出半径的 Job 展示给 Worker，虚报比漏报伤信任。

## 代价

- 表未覆盖的 suburb 一律不可见：LINZ 没有的叫法（新开发区的楼盘名等）查不到，要等数据更新。
- 离岛不覆盖：Great Barrier Island、Chatham Islands 等在 LINZ 这一层里只有 Island 类型的多边形，没有 Suburb / Locality，这些地方的 Job 对 Worker 不可见，需要时再单独补。
- 临时子集里的几个叫法在 LINZ 里换了名字（Manukau → Manukau City Centre、Lower Hutt → Hutt Central、Porirua → Porirua City Centre 等），按旧叫法填的资料会查不到。
- 重名 suburb（如 Frankton 在 Hamilton 和 Queenstown 各有一处）city 必须填对；名字唯一的 suburb，city 只要在同一大区就能查到，所以 `lookupSuburb` 不能拿来校验 city 填得是否精确。
- 归一化只做首尾空白、大小写、长音符号、句点与撇号、`Mt`/`Mount`、`St`/`Saint` 和双名别名：拼写不同的别名（如 `Wgtn`）和区域口头叫法（如 `Wairarapa`、`Hutt`）不匹配，按查不到处理。
- 第 3 条只保证同一大区，不保证距离近：Hilltop + Hamilton 会定位到 Taupō 的 Hilltop（同属 Waikato，相距约 140 km）。跨两个地方政府的城镇名会同时算进两个大区。
