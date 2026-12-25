# 只用抢单，价格由 Requester 定死，不走报价流程

> 适用范围（2026-12，#2791）：本 ADR 只管 Outcome-based 的 Job。Hourly 的定价规则见 [ADR 0030](0030-engagement-model-hourly-behind-legal-switch.md)。

所有 Job（包括维修类）都由 Requester 在发布时给出一口价，符合条件的 Worker 按这个价格先到先得地 Grab，平台不提供报价或竞价流程。我们认为，让 Worker 自己判断"这个价格值不值得做"才是平台撮合的价值所在；报价流程会把平台退化成一个询价板。为避免定价过低导致无人接单，平台根据历史成交价和指导价评估 Requester 的出价，偏低时给出提示，但不强制。

## Consequences

- 现场实际情况和描述不符时，只能通过 Variation（追加报价）处理，Requester 不同意时 Worker 可以免责退出并获得上门费。
- 平台需要积累各类 Job 的成交价数据，才能给出可信的价格建议。
