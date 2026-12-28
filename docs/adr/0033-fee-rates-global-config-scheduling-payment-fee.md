# 费率全局配置、排期生效、支付手续费单列

本决定（#2883，父票 #2876「费率配置」）定下全平台费率的配置方式与生效规则，并把支付手续费（Payment Fee）从 Service Fee 里单列出来。术语见 GLOSSARY「Service Fee」「Payment Fee」。本票先做存储与生效解析（`fee_rate_schedules` 表、`listFeeRateSchedules` / `appendFeeRateSchedule`、`effectiveFeeRates`），配置页由 #2877 接上，发单接入由 #2878 负责。

## 决定

1. **全局一套配置**：Service Fee 与 Payment Fee 全平台各一套，各按「比例（bps）+ 固定额（分）」配置（`FeeRates`）。设成 0 就不收；不收的费用由平台承担，不向对方转嫁。两种费用的金额都用 `serviceFeeFor`（core/category.ts）算：基数 × 比例（四舍五入到分）+ 固定额。
2. **读取时解析的排期生效**：财务可以预先排「从某时刻起改为多少」，排期存 `fee_rate_schedules`（每条记 `effective_from` 与四个费率数）。生效不加调度任务：每次读取时调 `effectiveFeeRates(schedules, at)`，取 `effective_from ≤ at` 中最晚的一条，同一生效时刻取 `created_at` 最晚（最后录入）的一条，没有任何一条已生效时回落默认值（Service Fee 500 bps + 0 分、Payment Fee 270 bps + 30 分，上线前按 Stripe 账户实际费率核对，#512）。这与 Web 多实例约定一致：进程内不缓存、不启动定时器，配置到点自动生效靠「读的时候算」。
3. **排期只追加**：不提供 update / delete。撤销一条未生效的排期不删行，而是在同一生效时刻追加一条当前值（后录入的 `created_at` 更晚，读取时压住要撤销的那条）；已生效的排期不可撤销，要改就再排一条新时刻。每条记下操作人（`created_by`）与录入时间，先当审计依据，Audit Log（ADR 0027）上线后再补写审计事件。排期的录入范围由命令层校验（`validateFeeRateSchedule`）：生效时刻 ≥ 当前时刻、不晚于 366 天后，比例 0–3000 bps、固定额 0–1000 分，上限与 Category 单独费率的上限一致。
4. **Category 可覆盖 Service Fee 与 Payment Fee**：Service Fee 可选择跟随全局费率（`feeFollowsGlobal` 标记）或单独设置。Payment Fee（#3042 起，本决定修订）同样可按 Category 覆盖：跟随全局（默认，列 `payment_fee_mode = global`，读回没有键）、自定义费率（`custom`）或不收、由平台承担（`off`），发单按覆盖后的值快照（`effectivePaymentFeeRateOf`）。
5. **发单时快照**：Job 发布时按当时生效的费率（全局排期经 Category 覆盖后的值，见第 4 条）写进发布快照（同 Category 参数快照 #173 的做法），之后费率怎么改，这张 Job 仍按发布时的算。本决定之前发布的 Job 快照里没有 Payment Fee 费率，一律按 0 处理（不补收）。
6. **支付手续费单列**：Payment Fee 的基数是 Job 价格 + Service Fee，算法是基数 × 比例 + 固定额。每笔 Top-up 单独收，基数是该笔 Top-up 补收的 Job 价格加上对应的 Service Fee，同样按基数 × 比例 + 固定额计算；Grab 前降价只按降价后的 Job 价格重算 Service Fee 并多退少补，Payment Fee 不退。凡退 Service Fee 的路径（Grab 前取消 / 过期、Time Window 开始前 Abandonment 后无人再 Grab 的照退例外、No-show 全额退）一并退 Payment Fee；Stripe 实扣的部分由平台承担。账本新增平台科目 `PAYMENT_FEE`，与 `FEE` 分开，能直接从账本对出平台在支付通道上花了多少钱（同 `COUPON`、`BONUS` 的总额法做法，ADR 0032）。
7. **只有财务能改**：查看与追加排期需要财务 Operator Duty。Category 的单独费率与支付手续费覆盖（跟随全局 / 自定义 / 不收）同样只有财务能改（现有 Category 编辑页只校验 Operator 身份，收紧到财务 Duty 随 #2877 做）。审计口径同第 3 条：先以排期行的 `created_by` / `created_at` 作为审计依据，Audit Log（ADR 0027）上线后补写。

## 为什么

- **全局一套**：首发不按类目、按运营方维度差异化收费。Category 已有单独的 Service Fee（历史快照照旧生效），本决定把「跟随全局」作为默认方向，单独设置保留为例外，避免每张单的费率口径发散。
- **读取时解析**：排期到点自动生效如果靠调度任务，就要引入独立调度进程的状态与补偿；而生效规则是「读哪个值」的纯函数，读取时算一次即可，多实例下天然一致，也不存在漏跑、重跑的问题。
- **只追加**：配置历史就是最简单的审计；删行会让「当时收多少」对不出来。同刻追加当前值实现撤销，读写路径都只有一条规则（取 `created_at` 最晚），不需要 delete 语义。
- **Payment Fee 单列**：ADR 0004 定下 Service Fee 付款后就是平台收入、不按单留存；把支付通道成本混进 Service Fee 会让「平台抽成」和「通道成本」在账上分不开，调价时也无法只动其中一项。单列后 Requester 看到的收费构成透明（Job 价格、Service Fee、Payment Fee 三行），平台承担的部分（设为 0 或退款时的 Stripe 实扣）也在自己的科目里可见。
- **不推翻 ADR 0004**：Service Fee 付款后仍是平台收入，不按单留存、不因单笔 Job 的退款义务从收入里预扣；Payment Fee 同样是付款时点的对价，退款路径跟随 Service Fee，不引入新的留存规则。首发不扣 Retention，ADR 0004 不变。

## 考虑过的方案

- **单行配置表（同 open_phase_config）+ 调度任务到点改行**：到点生效依赖调度进程可靠运行，失败或延迟时各请求读到的费率不一致；历史值被覆盖，审计要另做。排期表 + 读取时解析不需要调度，历史天然保留。
- **Payment Fee 并进 Service Fee 一个费率**：配置简单，但平台承担通道成本（本决定里设 0 的情形）时无法表达，账本也拆不开平台抽成与通道成本。
- **Payment Fee 按 Category 差异化**：类目维度的通道成本差异首发没有数据支撑，先全局一套，需要时再扩展（`FeeRates` 的结构不变，扩展的是覆盖维度）。——已采纳（#3042 存储覆盖模式，#3044 接进发单快照）：Category 可以覆盖支付手续费（跟随全局 / 自定义 / 不收），见第 4 条。

## 后果

- `fee_rate_schedules` 不进 `truncateAll`，是迁移写入初始行的配置表；测试追加排期要用远期时刻、按 id 断言。
- 发单、Top-up、退款路径接入 Payment Fee 在 #2878 及其后续票做；本票只有存储与解析，任何调用方行为不变。
- 账本新增 `PAYMENT_FEE` 科目随接入票引入；GST 口径（手续费是否计税）与 #2534 的 Coupon GST 待定项一起上线前确认。
- Coupon 是否抵 Payment Fee 待接入票（#2879 起）由人确认。
- 费率上限（3000 bps / 1000 分）目前与 Category 单独费率的上限各存一份（core/fee-rates.ts 与 app/operator/category-form.ts），#2877 做配置页时合并成一处。
- Category 费率修改记录存 `category_fee_changes`（#3053 起：只追加、只财务可见，入口在 Category 编辑页 #3054），Audit Log 上线后另补写。
