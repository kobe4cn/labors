# No-show 导致的取消全额退款，包含 Service Fee，由平台承担

本决定（2026-12-22，#2533，用户拍板）新增 No-show 口径（见 GLOSSARY「工作」一节的 No-show 条目）：Worker Grab 后，Time Window 开始并超过该 Category 的宽限分钟数仍未 Check-in，系统自动判定 No-show。判定之后的所有资金出口——Requester 主动取消、Requester 不处理时系统自动取消、重新放出后无人 Grab 过期——都按同一口径全额退款给 Requester，**包含 Service Fee**，这笔 Service Fee 由平台承担。它是 [ADR 0004](0004-no-retention-platform-funded-guarantee-and-bonus.md)「必须守住的边界」第 1 条（Service Fee 不按单留存、不退还）的一个具名例外；边界其余各条不变。

## 为什么

- 现状（本决定之前）：以 Grab 为界，Grab 之后 Service Fee 一律不退（ADR 0004 边界 1）。Worker 一声不吭不来时，Assignment 一直停在已 Grab 状态，Requester 要自己发现再取消，还要承担 Service Fee；Worker 侧只按开始后 Abandonment 的力度扣 Reliability。结果是「一声不吭不来比主动放弃更划算」，惩罚了守约的 Requester，激励 Worker 摆烂。
- 责任在 Worker 一侧：No-show 时 Worker 没有提供任何服务，Requester 已经按约托管了 Job 价格和 Service Fee。Service Fee 覆盖的是撮合并完成一笔服务的成本，这笔服务没有发生，向 Requester 收取就没有依据。
- 与 #777 例外同一条线：ADR 0004 边界 1 已经为「Time Window 开始前 Abandonment 回到 open、之后被取消或过期」开了 Service Fee 照退的例外，理由是「Requester 最终没有得到服务，也不是 Requester 的原因」。No-show 把同一逻辑推广到 Time Window 已开始、但 Worker 未提供任何服务的情形；判定由系统按客观事实（宽限期内未 Check-in）做出，不依赖 Requester 举证。

## 决定

1. **范围**：No-show 判定后的三种取消都全额退款、包含 Service Fee：
   - Requester 收到通知后主动取消；
   - Requester 不处理，系统在「判定后 2 小时或 Time Window 结束，取较早者」自动取消；
   - Requester 选择重新放出后，到（延长后的）Time Window 结束仍无人 Grab，Job 过期。
2. **承担方**：退款里包含的 Service Fee 由平台承担，不从 Worker 未结金额中扣回。Worker 一侧的后果只有 Reliability 扣 40 与「7 天内 3 次 → 停接单 7 天」；对 Worker 罚款内测期不做。
3. **账本**：沿用现有的 `refundEntriesForJob`，不另建退款路径；状态变更与账本分录在同一事务（与所有资金操作一致）。
4. **与 ADR 0004 的关系**：ADR 0004 边界 1 在 #777 例外之后加「No-show 例外」（写法照 #777 例外），其余三条边界（Additional Bonus 不挂单、Guarantee 不从 Worker 预扣、价格透明）不变。照 #777 例外的论证：退的是 Requester 自己支付的 Service Fee，不因 Worker 履约情况向 Worker 退补、不按单留存，不构成边界 1 所指的「按单留存或退还」。
5. **误判**：Worker 对判定发起 Dispute、Operator 裁定误判成立后，撤销该次 Reliability 扣分并留审计记录；Requester 已经拿到的退款不追回——资金不二次翻转，不因误判去追回 Requester 已落袋的退款。申诉须在判定（noShowAt）后 7 天内提出（#2671），过期后核心拒绝、Worker 详情页不再显示申诉入口。

## 后果

- Service Fee 费率要多覆盖一种支出。抑制手段是 Reliability（扣 40、7 天内 3 次停接单 7 天）与 Category 宽限期；上线后按 No-show 率回看费率是否需要调整。
- 抢到重新放出 Job 的第二个 Worker 超时未 Check-in 同样判 No-show，本口径再次适用，不区分是第几次判定。
- 安抚被误判 Requester 的补偿优惠券是后续另议的功能（#2534），不属于本口径；口径见 [ADR 0032](0032-coupon-discounts-service-fee-only.md)。
