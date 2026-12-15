# 地址自动补全：上游选 AddressFinder NZ

> **部分被取代**：「配置」一条里「全不配时功能关闭、开发和生产都照常发布」的例外已被 [ADR 0016](0016-dev-uses-test-keys.md) 取代（#1360）：两个凭据开发和生产都必须配，缺任何一个都拒绝启动。上游选型、隐私、与 Service Area 的关系和失败处理不变。

Requester 发布 Job 时输入地址，服务端按输入联想候选、选中后取详情（端口 `app/core/ports/address-lookup.ts` 的 `AddressLookup`，适配器 `app/address/addressfinder.server.ts`，#828 接线）。上游选 AddressFinder NZ 的 Address API（autocomplete / metadata 两个端点），人的决定见 #441（2026-12-12）。要点：

- **隐私**：Requester 输入的地址（query）会发给 AddressFinder——补全必须把正在输入的内容发给上游才能联想，人选型时接受了这一点。平台不存查询内容、不打日志（地址是隐私数据，PROJECT.md 红线），也不在进程内缓存候选（多实例部署）。
- **与 Service Area 的关系：ADR 0009 不变。** 距离判定仍用内置的 LINZ suburb 中心点表，不用 AddressFinder 的坐标（AddressFinder 的坐标后来用于 Grab 之后的导航和定位核对，Service Area 仍不用，见 [ADR 0017](0017-job-coordinates-and-location-check.md)）。AddressFinder 返回的 suburb / city 经 `resolveSuburb`（`app/core/nz-suburbs.ts`）映射成 LINZ 表里的规范名；映射不上时退回手动输入（#441 的 sandcastle:decided 评论，选项 A），查不到只提示、不拦发布（#382）。接线在 #829（资源路由）与 #830（发布页）。
- **失败处理**：适配器不抛错——超时（默认 3000 ms）、非 2xx、返回 JSON 结构不对一律 `{ ok: false }`，发布页停用补全、退回手动输入。认证用上游文档的 API key + secret 方式：Key 放查询参数，Secret 放 `Authorization` 请求头（不进 URL，代理和网关的访问日志记不到）。URL 里仍有 Key，因此任何报错不带 URL，凭据不进日志、返回值和 JSON 序列化结果。
- **配置**：`ADDRESSFINDER_KEY` / `ADDRESSFINDER_SECRET` 要么全配、要么全不配。全不配时功能关闭，开发和生产都照常发布——这是 PROJECT.md「安全与部署约定」里「生产环境缺配置就失败」的例外（补全是可选的输入辅助，缺了不能挡发布，同 `GOOGLE_TRANSLATE_API_KEY` 的处理）；只配一个是配置错误，生产抛错（开发和测试同样抛，早暴露），报错只列变量名。可选的上游地址 `ADDRESSFINDER_API_BASE`（#1358，#1302 的 E2）不参与这个判定，只在两个凭据都配了时才读：不配或留空用官方地址 `https://api.addressfinder.nz`；配了必须过 `parseApiBaseUrl`（`app/config/api-base-url.ts`，规则同 `STRIPE_API_BASE`——只认 `https://` 或本机 `http://127.0.0.1` / `http://localhost`，不带路径、查询、片段和用户名），开发和生产都在组装地址补全时校验，不合规抛错、报错只写变量名——带凭据的请求不能发到没校验过的地址。用途是让 e2e / smoke 按开启补全的生产构建跑、上游指向本地桩，不连外网。**此例外已被 [ADR 0016](0016-dev-uses-test-keys.md) 取代**（#1360）：两个凭据开发和生产都必须配，缺任何一个都拒绝启动；`ADDRESSFINDER_API_BASE` 也从 #1360 起进了启动判定（同一个 `parseApiBaseUrl`）。

## 为什么

- AddressFinder 的地址库基于 NZ Post 和 LINZ 的地址数据，与 Service Area 判定用的 LINZ「NZ Suburbs and Localities」同源，返回的 suburb / city 叫法能对上内置中心点表，映射失败率低。
- 价格更低（按量计费，比 Google Places 便宜）。
- 不选 Google Places 的原因：缓存返回的坐标受服务条款限制（我们判定 Service Area 要持久使用坐标，Google Places 条款不允许把坐标存下来当判定依据）；Requester 输入的地址会发给 Google；新西兰地址的准确度不如 AddressFinder。

## 考虑过的其他方案

- **Google Places Autocomplete**：如上，三项都输（条款限制存坐标、地址出境到 Google、NZ 准确度）。
- **只用内置 LINZ suburb 表做补全**：LINZ「NZ Suburbs and Localities」只有 suburb / locality 名，没有街道门牌，联想不出「1 Bayswater Lane」这种完整地址；门牌级数据没有开放的完整来源。
- **不做补全**：Requester 手输 suburb / city / 街道，错拼会让 Service Area 判定查不到、Job 对所有 Worker 不可见（ADR 0009 的保守侧），补全正是为了减少这种输入误差。

## 代价

- Requester 输入的地址发给第三方（AddressFinder，新西兰服务商）：只发当前查询，不回传、不存储，成交前地址仍只以 suburb + 城市的粒度对 Worker 可见（#164）。
- 上游按量计费：每次联想是一次请求（去抖在 #830 接线时做）；慢网络下超时按 3000 ms 放弃，退回手动输入。
- AddressFinder 的 suburb / city 不总是 LINZ 规范名（NZ Post 的叫法偶有出入），映射不上时退回手动输入，Requester 要自己填 suburb。
