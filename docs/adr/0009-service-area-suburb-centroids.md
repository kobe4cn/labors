# Service Area 按 suburb 中心点加半径判定，中心点用开放数据内置

Worker 的 Service Area 是「常驻 suburb + 接单半径（km）」。判断一个 Job 对 Worker 是否可见时，距离取 Job 的 suburb 中心点到 Worker 常驻 suburb 中心点的大圆距离（haversine），不超过半径即算在范围内。中心点表内置在代码里（`app/core/nz-suburbs.ts`），数据来源是 LINZ「NZ Suburbs and Localities」（CC BY 4.0，https://data.linz.govt.nz/layer/50287-nz-suburbs-and-localities/ ，或 Stats NZ 的等价开放数据）；查表用 suburb 与 city 归一化后的精确匹配（忽略首尾空白和大小写、`Mt` 等同 `Mount`、带长音和不带长音互相匹配）。

Job 的 suburb 在表里查不到时，该 Job 对所有 Worker 都不可见，只在 Operator 端显示（GLOSSARY「Service Area」已收录）。这比「降级到城市中心点」更保守：宁可少展示，不虚报距离。

**当前状态：临时子集。** 仓库里的中心点表只覆盖测试和种子要用的 suburb（Ōtāhuhu、Mount Eden、Mount Wellington 等）加各主要城市的少量常见 suburb，坐标为近似值；完整 LINZ 数据的下载需要账号、许可要人确认，导入见 #379，届时整体替换数据文件并更新本 ADR 的数据版本说明。表未覆盖的 suburb 按上一段的规则处理（对 Worker 不可见），换数据不影响 `lookupSuburb` 接口。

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

- 表未覆盖的 suburb 一律不可见：数据不全时 Worker 看到的 Job 偏少（当前临时子集尤其如此），靠 #379 导入完整数据收敛。
- 同名 suburb 在不同城市不通用：查表要求 suburb 与 city 同时匹配（如 Porirua 只在 Wellington 下有效），city 填错会查不到。
- 归一化匹配只做首尾空白、大小写、`Mt`/`Mount` 和长音符号：拼写不同的别名（如 `Wgtn`）不匹配，按查不到处理。
