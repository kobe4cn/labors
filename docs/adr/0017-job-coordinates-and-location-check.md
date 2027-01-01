# Job 存精确坐标，用于导航和定位核对；Grab 之前的距离仍按 suburb 算

本决定（2026-12-15）修订 [ADR 0011](0011-address-autocomplete-addressfinder.md) 里“不用 AddressFinder 的坐标”一句，也推翻 #20 决定 1-C 里“不存 Job 门牌级坐标”的部分。[ADR 0009](0009-service-area-suburb-centroids.md) 的 Service Area 判定不变。

首发不在页面里嵌地图（不接地图服务、不要 key）（已被 [ADR 0020](0020-worker-jobs-map-view.md) 修订）。和位置有关的功能只有三项：

- **导航**：Grab 之后，详细地址旁加“在地图中打开”，跳转通用 Google Maps 链接（`https://www.google.com/maps/search/?api=1&query=<地址>`），装了 App 的手机会直接打开 App。送货类的取货、送达地址各一个链接。链接只跟着详细地址出现：Grab 之前没有，Acceptance 之后 Worker 只剩 suburb（#40），链接也随之消失。Operator 证据页上的 Check-in 和完工定位同样做成链接。地址只在用户点击时才发给 Google，服务端不调用 Google。
- **列表距离**：Worker 接单列表显示“约 X km”，可按距离排序（#1510）。
- **定位核对**：Check-in、取货、完工时，算出 Worker 定位到 Job 地址的距离，超过 500 米记为 Location Mismatch（见 GLOSSARY）。**只提示、不拦截**。

## 返修单被指派人（2026-12-16，#1596）

「成交后给接单 Worker」扩展到返修单（质保 Claim 另派，GLOSSARY「返修」）的**被指派人**：返修要上门，没有门牌地址做不了，和原 Grab 时给地址是同一个道理。返修单进行中（assigned / submitted）时，Job 主地址（街道、城区、城市、邮编）连同「在地图中打开」链接下发给被指派的 Worker；返修单结束（completed / timedOut / cancelled）后收回，只剩 suburb。地址已按 90 天保留期清除时只显示 suburb，并提示「地址已按保留期清除，请联系运营」——被另派的 Worker 和 Requester 之间没有聊天（聊天挂在 Assignment 上），只能经运营联系。送货类 Job 的送达地址（dropoff*）按同一条规则一并下发：返修单进行中（assigned / submitted）时连同「在地图中打开」链接下发给被指派的 Worker，结束后收回；主地址已按保留期清除时一并不下发，只提示联系运营（#1682）。[ADR 0009](0009-service-area-suburb-centroids.md)、#40 对**原 Worker** 不变：Acceptance 之后原 Worker 仍只剩 suburb。

## Job 坐标从哪来

- 发布页选中联想地址后，表单把 AddressFinder 的地址 id 一起提交。**服务端发布时自己再查一次详情**：查回来的街道、suburb、postcode 和提交的一致，才把坐标存进 Job。送货类的取货、送达地址分别处理。
- Requester 选中后又手改了地址、手动输入、或者回查失败，都不存坐标，**也不挡发布**（同 ADR 0011：补全只是辅助）。
- 不接受浏览器提交的坐标。Location Mismatch 会成为 Dispute 的证据，Requester 如果能填坐标，就能让认真干活的 Worker 被标“离得远”。

## 定位核对怎么算、给谁看

- 对比的点：施工类和送货类的取货照片，对比 Job 地址或取货地址；送货类的完工照片，对比送达地址。
- Job 有精确坐标：超过 500 米记为 Location Mismatch。
  - 距离按落库精度（4 位小数）的定位坐标计算，Worker 提交前的提示和 Requester、Operator 看到的标记用同一口径；带标记时显示的距离至少 501 米，不带标记时不超过 500 米（#3347）。
- Job 没有精确坐标：只显示按 suburb 中心点估算的距离，不判定 Location Mismatch。suburb 大小差别太大（市区一两公里，乡下几十公里），用中心点判定会到处误报。
- 没有定位（拒绝授权、超时，#1403）：照常允许提交，标“未提供定位”（#20 决定 2-A）。
- 谁能看到：Operator 证据页和 Requester 详情页显示距离和标记；Requester 详情页签到后即显示 Check-in 的距离和标记（#3834），验收区显示全部；Worker 在提交前看到提示（“你的定位离 Job 地址约 X 米，确认在现场吗？”），可以照常提交。

## Grab 之前不用精确坐标

接单列表的“约 X km”**始终**按 ADR 0009 的 suburb 中心点计算，即使 Job 存了精确坐标也一样。Grab 之前精确到百米的距离，结合 Worker 自己的位置，能反推出大致门牌，等于绕开“Grab 之前只给 suburb”（Spec 第 41 条、#40）。精确坐标只在 Grab 之后用于定位核对和导航。（修订：[ADR 0020](0020-worker-jobs-map-view.md) 允许 Worker 一侧的起点换成浏览器里的设备当前位置，Job 一侧仍只用 suburb 中心点。）

## 保存期限

Job 坐标和门牌地址一样是隐私数据，跟 Check-in 定位走同一条规则（`app/core/location-retention.ts`）：Acceptance 或 Dispute 结案满 90 天后清空。送货类的送达地址（dropoff*）同样适用（#1682）。坐标和地址一样，不进日志和错误信息。Job 坐标已一并清空（#1831），门牌地址的 90 天清空尚未实现；实现前，地址被清空的分支按「Job 读不到 addressStreet」判定（#1596）。

## 考虑过的其他方案

- **页面内嵌地图**：要接地图服务、付费、管理 key，Grab 之前还得做隐私模糊。Worker 真正需要的是导航，跳转手机地图就够了。等用户反馈再考虑（已被 [ADR 0020](0020-worker-jobs-map-view.md) 修订）。
- **浏览器提交坐标**：可以被伪造，见上。
- **服务端拿文字地址调 AddressFinder 的地址核验接口换坐标**：手动输入的地址也能拿到坐标，但要多接一个接口，可能另外收费。先不做；手动输入的比例高再说。
- **定位不符就拦截**：手机定位在室内或信号差时会偏几百米，拦截会误伤正常工作的 Worker。
- **只用 suburb 中心点判定**：误报太多，见上。

## 代价

- AddressFinder 的详情接口要返回坐标。按上游文档应该有，实现时要用测试 key 和本地桩确认。
- 多存一组隐私数据（Job 坐标），要纳入定位清理。
- 手动输入地址的 Job 没有 Location Mismatch 判定，只能人工看距离。
