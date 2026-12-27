# 不扣 Retention，改由平台出资提供 Guarantee 和 Additional Bonus

本 ADR 取代 ADR 0002 中关于 Retention 的部分。Worker 在 Acceptance 时一次拿到全额 Job 价格（含已同意的 Variation），平台不再扣下任何 Retention。

质保期内的约束改由平台承担，资金来自 Service Fee：
- 质保期内 Dispute 判退款时，平台用自有资金赔付 Requester（Guarantee），再从该 Worker 以后的 Payout 中追偿；
- 平台自主发放 Additional Bonus，奖励履约良好的 Worker。

Requester 看到的价格由两部分组成：Job 价格，即 Worker 到手的金额；加上 Service Fee。这与 ADR 0001 和 ADR 0003 保持一致。

## 为什么

新西兰 Construction Contracts Act 2002 Subpart 2A 对商业 construction contract 中的 retention money 有强制要求（s 18B–18I）：
- 必须作为信托财产，存入新西兰注册银行的专用账户；
- 持有人只能是 party A，或 s 18E(3) 列出的专业机构；
- 每 3 个月报告一次；
- 不能用合同条款排除适用（s 12、s 18I(2)）。

按 ADR 0003，合同双方是 Requester 和 Worker，法定的 party A 是 Requester，平台不能作为持有人。另外，Stripe 在新西兰的余额最多持有 90 天，与持牌类 Job 的质保期冲突。

只把 Retention 改个名字（"尾款"、"Bonus"）仍会被 s 18B(5) 认定为 retention money。所以这次的做法是让 Worker 的合同价款在 Acceptance 时全额付清，质保期内的保障改由平台用自己的钱承担。详见 `docs/research/construction-contracts-act-retention.md`。

## 必须守住的边界

以下任何一条被打破，Guarantee 或 Bonus 都可能被重新认定为 Retention：
1. Service Fee 付款后即为平台收入，不按单留存，不会因为某个 Worker 的履约情况退给 Requester 或补给 Worker。
   - 补充（2026-12，#11 / #19）：Grab 之前 Job 还没有成交，不存在「Worker 的履约情况」。Job 过期或在 Grab 前取消时，Service Fee 随 Job 价格一起退还；Grab 前改价时按新价格重算、多退少补。Grab 之后（含 Requester 取消、Worker Abandonment、拒绝 Variation）Service Fee 一律不退（例外见下条）。
   - 例外（2026-12，#777）：Worker 在 Time Window 开始前 Abandonment 时 Job 回到 open、当下无人 Grab，之后被 Requester 取消或到点自动过期，都按「Grab 之前」处理，Service Fee 随 Job 价格一起退还（人已拍板，见 #777 决定评论）。理由：Requester 最终没有得到服务，也不是 Requester 的原因；回到 open 就等于没被 Grab。是否退还只看 Job 当前是否处于已 Grab 状态，期间被别人重新 Grab 后再取消，照旧不退；退的是 Requester 自己付的 Service Fee，不按单留存，也不因 Worker 履约而退补，不构成上面边界 1 所指的「按单留存或退还」。
   - 例外（2026-12，No-show，#2533）：Worker Grab 后到点未 Check-in 被判 No-show 时，其后的取消——Requester 主动取消、不处理时系统自动取消、重新放出后无人 Grab 过期——全额退款，包含 Service Fee，差额由平台承担（人已拍板，见 [ADR 0022](0022-no-show-full-refund-including-service-fee.md)）。理由与上一条例外相同：Requester 没有得到服务，也不是 Requester 的原因；退的仍是 Requester 自己支付的 Service Fee，不按单留存，也不因 Worker 履约而退补，不构成上面边界 1 所指的「按单留存或退还」。
2. Additional Bonus 不和单个 Job 的金额挂钩，不能是"每单 X% 在质保期满后返还"。Bonus 按周期或按 Tier 计算，平台有权调整规则。
3. Guarantee 由平台的自有资金支付，不从 Worker 的未结金额中预扣。
   - 补充（2026-12，#3037）：Guarantee 赔付原路退回 Requester 的原支付方式（平台余额出资，ADR 0010），之后照旧从 Worker 后续打款扣回（Recovery 不变）；退款失败走运营作废重派。
   - 补充（2026-12，#3056）：原路退款失败时，财务可登记线下转账，视为已退，失败记录保留。
4. 价格透明：Requester 能看到 Job 价格和 Service Fee 分别是多少；以 Worker 名义开具的 buyer-created tax invoice 金额等于这个 Assignment 里付给该 Worker 的金额，平台不从中扣留。
   - 修正（2026-12，#2791）：原写「等于 Job 价格」。一张 Job 可能付钱给多个 Worker（Call-out Fee 与完工各付一人），Hourly 按实际工时结算，发票因此按 Assignment 开，见 [ADR 0030](0030-engagement-model-hourly-behind-legal-switch.md)。

## 考虑过的方案

- **继续扣 Retention，放在平台账户**：不合规（s 18E），出问题时承担刑事责任的是 Requester。
- **委托律所或 Public Trust 持有信托账户**（s 18E(3)）：条文上可行，但需要和外部机构签约，成本和周期都不确定。以后如果需要恢复 Retention，可以再考虑。
- **平台成为合同主体**：可以由平台自己持有 Retention，但会推翻 ADR 0003，带来整单 GST、对施工质量直接负责、Worker 被认定为雇员等风险。
- **Requester 只填总价，平台扣下一部分后再显示给 Worker**：法律效果与本方案相同，但 Requester 填的价格和 Worker 的到手价不一致，Price Guide 的比较会失真，所以没有采用。

## Consequences

- Category 不再设定 Retention 比例，只设定质保期和凭证要求。Warranty Claim 仍然存在，由原 Worker 优先免费返修。
- 平台要承担 Guarantee 带来的坏账风险，需要设定赔付上限，并制定向 Worker 追偿的规则。
- Service Fee 的费率需要覆盖支付成本、Guarantee 和 Bonus。
- 上线前需要律师确认三件事：Guarantee 是否构成受监管的保险产品；Bonus 规则是否会触发 s 18I(2) 反规避；Acceptance 前托管的 Secured Amount 不属于 retention money。
