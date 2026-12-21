# 送货单的送达区域（suburb、城市）在抢单前对 Worker 可见

2026-12-21 用户与产品联合 UAT 拍板（#2427），实现见 #2428。

Worker 在抢单列表里看送货单时，只能看到取货地址的区域（suburb、城市），看不到东西要送到哪——只显示「取货到送达」的估算距离，不知道送达方向。跨城的送货单尤其吃亏：Worker 没法在抢单前判断这单顺不顺路、要不要接。

## 决定

**Worker 浏览开放中的 Job 时，送货单的送达 suburb 和城市可见。** 放开的只有这两列；街道门牌、邮编、Pickup Reference、取货/送达坐标仍是 restricted，Grab 之后才给（与 [ADR 0017](0017-job-coordinates-and-location-check.md)「Grab 之前只给 suburb」的精度口径一致——本决定放宽的是区域级信息，不是门牌级信息）。

放开范围只限「Worker 浏览开放中的 Job」这一种情况，实现上是 `jobViewFor` 之外的一个专门视图（`jobViewForOpenJobBrowsing`，`app/core/job-view.ts`）：

- 抢单列表（`visibleOpenJobsForWorker`）与详情命令 `getJob` 的显式选项 `openJobBrowsing` 走这个视图。
- `jobViewFor` 的全局字段分级表不动。其余一切可见性照旧：
  - Acceptance、Dispute 结案、免责退出、取消之后的档位不变——这些状态下 Job 已不是 open，Worker 看到的送达字段不变（不补）。
  - 「放弃」不在其中：放弃后 Job 回到 open，放弃的 Worker 再看这单按「别的 Worker」裁剪——派单页走默认 `getJob`（不带 `openJobBrowsing`），`getAssignmentForJob` 又跳过已放弃的记录（#892），拿不到 assignment，看到的正是本决定的浏览档位。
  - Requester / Operator 走 `listOpenJobs` 非 Worker 分支时看到的字段不变；别的 Job 状态下与 [ADR 0009](0009-service-area-suburb-centroids.md)「Job 地址只在成交后对接单 Worker 下发」的隐私口径一致。

本决定取代 #473 / #12 决定 5 里「送达地址四字段（含 suburb、city）Grab 前对 Worker 一律不下发」的口径。那条决定没有写成 ADR，只记在 `job-view.ts` 的分级表注释里，这里一并改掉。它其余的口径（Pickup Reference、街道门牌、邮编 Grab 前不下发；尺寸和重量公开）不变。

## 为什么

- Worker 抢单前的决策依据是「价格、距离、方向」：前两项已经可见（一口价、suburb 中心点估算距离），方向缺失，跨城单尤其明显。
- suburb 和城市本来就是公开粒度的信息——取货地址的这两列一直是 public，送达地址用同一档精度不会引入新的隐私面。
- 收窄到「浏览开放 Job」而不是改全局分级：派单页在 Acceptance 等状态之后照旧不下发送达字段，Requester / Operator 的视图也不受影响（选择过程见 #2427 的 `sandcastle:decided` 评论）。

## 考虑过的其他方案

- **把送达 suburb / city 在分级表里改成全局 public**：Acceptance 之后 Worker 会像保留取货 suburb 一样保留送达 suburb，Requester / Operator 也能看到别人 Job 的送达区域。暴露面扩大属于地址隐私的口径变化，需要人另外决定；本次只按 UAT 拍板的「抢单前给 Worker 看」收窄。
- **只显示大区（region）不显示 suburb**：粒度太粗，同城但方向不对的单（北岸 ↔ 南区）判断不了。
