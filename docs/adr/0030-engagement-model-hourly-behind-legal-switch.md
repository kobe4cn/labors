# 用工方式与劳动者身份分开建模，引入 Hourly，开关等律师意见

本决定（2026-12-25，用户拍板，#2791 / 决策 D7）规定平台以什么方式买人的工作、Worker 在每一单里是什么身份，以及按工时结算怎么做。术语 Engagement Model、Worker Status、Hourly Rate、Timesheet、Check-out 见 GLOSSARY。

现状：
- 只有一种用工方式：Requester 发一口价 Job，Worker 先到先得 Grab，验收后付款（ADR 0001、0003）。
- `jobs.price` 是唯一价格；托管按 Job 开（`SECURED:<jobId>`），Acceptance 时整笔转给唯一的 Worker（`workerPayableOnAcceptance`）；账本没有 Assignment 维度。
- 部分唯一索引 `assignments_job_id_live_unique` 让一张 Job 同一时间只能有一条在岗 Assignment。
- Worker 侧没有任何劳动者身份字段；buyer-created tax invoice 只写在 ADR 里，没有实现。

## 原则：开发不等律师，开关等律师

按工时 / 按班次安排人工作，是最可能让 Worker 被认定为雇员、让平台被认定为雇主的安排（ADR 0003 选代理模式就是为了避开这一点）。蓝图的口径是「律师意见只决定开关什么时候打开，不决定什么时候开发」，所以 Hourly 现在设计和开发，全平台总开关默认关闭，等律师意见再打开。

## Engagement Model 与 Worker Status

- **Engagement Model 是 Job 的属性**：Outcome-based（现有，按成果一口价）和 Hourly（新增，按时薪和实际工时）。「按班次」不是单独一种：班次就是 Hourly Job 的 Time Window；按整个班次付一口价就是 Outcome-based。
- **Worker Status 是 Assignment 的属性**，由 Job 的 Engagement Model 决定，不放在 Worker 档案上。新西兰按实际关系逐案认定劳动者身份，同一个人可以在这一单是承包人、在别处是雇员。
- **只做 Independent Contractor**：两种 Engagement Model 下 Worker Status 都是 Independent Contractor，仍按 ADR 0003 的代理模式（合同在 Requester 与 Worker 之间）。雇员模式等于另做一个 payroll 产品（PAYE、KiwiSaver、假期工资、病假、最低工资、ACC），只在律师认定「Independent Contractor 下的 Hourly 不可行」时另行立项。
- **字段按需加**：两个维度现在各只有一个取值，不预先建列；开发 Hourly 时在 `jobs` 加 Engagement Model，在 `assignments` 加 Worker Status，迁移时回填 Outcome-based / Independent Contractor。
- ADR 0001、0003 不改结论，只限定为适用于 Outcome-based；Hourly 的定价与结算规则以本 ADR 为准。

## Hourly 的规则

- **谁能发**：只有带 Requesting 类型的 Organization。个人业主按小时请人做家务更像家政雇佣，不开放。
- **开关**：全平台总开关（等律师意见）加按 Organization 开通（Operator 操作），两者都开才能发布。关掉任一层只停止发布新的 Hourly Job，已发布的照原规则走完；Operator 可以手动取消还没被 Grab 的 Hourly Job，全额退款含 Service Fee。
- **定价**：Requester 发布时定 Hourly Rate，Worker 按这个时薪先到先得 Grab，不议价。Hourly Rate 有硬下限，由 Operator 配置，默认等于成人最低工资；这和 ADR 0001「Price Guide 只提示、不强制」不冲突，那条只管 Outcome-based。
- **托管**：Secured Amount = Hourly Rate × Time Window 时长。实际工时不能超过 Time Window；加班就由 Requester 延长 Time Window 并 Top-up，不能事后补算。
- **Timesheet**：Check-in 开始（沿用现有规则），Check-out 结束（带可选定位）。Worker 提交 Timesheet（开始、结束、休息时长），按 Check-in / Check-out 预填，改动要写原因。Requester 批准或提出异议，超时未回应视为批准；有分歧走 Dispute，裁决对象是 Timesheet。一个 Assignment 一张 Timesheet，不跨天；多天的班次拆成多张 Job。
- **结算**：Timesheet 批准时，按批准工时 × Hourly Rate 从 Secured Amount 付给 Worker。Service Fee 按实际应付金额重算，没用完的托管额和多收的 Service Fee 退给 Requester。
- **沿用的机制**：Grab、Cancellation、Abandonment（Check-in 后的结算见下）、No-show（宽限期、Reliability 扣分不变）、Dispute、Block、Ban、Rating。Reliability、Tier、Rating 不按 Engagement Model 分开统计。
- **不适用的机制**：Completion Evidence（不强制拍照，可选填说明）、Acceptance（由 Timesheet 批准代替）、Rework、Warranty Claim、Variation、Call-out Fee。
- **Worker 已 Check-in 后 Requester 取消**：不付 Call-out Fee，按已工作时长付，至少 1 小时，不超过 Secured Amount。
- **Worker 已 Check-in 后 Abandonment**：已工作的时长照付（Worker 提交 Timesheet，由 Requester 批准，有分歧走 Dispute），Reliability 照扣，余额退回 Requester；不设 1 小时下限。按工时买的是时间，已用上的时间不付钱，既与 Hourly 自相矛盾，也是最容易被认定为不公平的地方。
- **Auto-Grab Rule**：默认不抢 Hourly Job；Worker 须在规则里单独勾选，并设最低 Hourly Rate。不按总价比较「最低价格」。
- **Eligibility**：在 ADR 0028 的 Eligibility 里加一条硬条件「该 Engagement Model 对这张 Job 已开通」，不另开口子。
- **工时**：Hourly Job 的工时取批准后的 Timesheet，技能护照（ADR 0029）和收入报告都用它；Outcome-based 仍按 Check-in 到提交完工推算。收入报告每笔标注 Engagement Model 和 Worker Status。ADR 0023 的学生签证每周上限（如开放）对 Hourly Job 按 Time Window 时长计入。

## 对两种用工方式都适用的规则

- **发票按 Assignment 开**：buyer-created tax invoice 的金额是这个 Assignment 里付给这个 Worker 的钱，不是 Job 价格。现在就已经有一张 Job 付钱给两个 Worker 的情况（前一个人拿 Call-out Fee、后一个人完工），Hourly 和多人协作也都按这个口径。ADR 0004 第 4 条相应修正。
- **结算按 Assignment 计算**：新写的结算代码按 Assignment 计算应付金额，不再假设「Job 价格 = 唯一 Worker 应得的钱」。
- **派单只能是定向邀请**：任何把 Job 指给特定 Worker 的机制（平台或 Organization 发起）都必须允许 Worker 拒绝，拒绝不扣 Reliability、不影响 Tier 和以后的邀请。能不能拒绝是认定「受控制」的关键特征。机制本身归 D5 / M11。
- **周期性工作**：按计划自动生成一串独立的 Job，每张单独开放 Grab，不承诺由同一个 Worker 来做，这一形态不用等律师（M9）。固定的人、固定的时间、长期持续则归入下面的开关范围。
- **多人协作 Job** 不在本 ADR 内，另行立项。Hourly 的 Timesheet 和结算都挂在 Assignment 上，不假设单人；以后做多人协作时要改的两处是 `assignments_job_id_live_unique` 唯一索引，以及账本里 Acceptance 整笔转给唯一 Worker 的分录。

## 律师意见出来前不开放

由开关或尚未开发来挡住：
1. Hourly（总开关关闭）。
2. Independent Contractor 以外的任何 Worker Status（不开发）。
3. 带义务的派单：拒绝了要承担后果的那种（不开发）。
4. 固定排班、专属 Worker 池里「要求 Worker 在指定时间待命」或长期固定由同一个 Worker 做的部分。
5. 由 Organization 而不是 Requester 与 Worker 约定工作安排的三方关系（可能构成 Triangular Employment / 劳务派遣）。

不用等的：周期性的独立 Job、可拒绝的定向邀请、Outcome-based 的多人协作 Job。

## 给律师的问题

1. 按工时 / 按班次安排工作（Hourly 的上述规则）时，Worker 是否会被认定为雇员？如果会，雇主是平台、发单的 Organization，还是双方？Hourly Rate 不低于最低工资、Worker 可自由拒单、可同时为他人工作，是否足以维持 Independent Contractor？
2. 现有机制是否已经构成「控制」特征，需要调整：No-show 判定与 Reliability 扣分、7 天 3 次停接单、Tier 与 Priority Window、Ban、Check-in 定位、Completion Evidence 要求。
3. 定向邀请、专属 Worker 池、长期由同一个 Worker 为同一个 Organization 工作，各自的风险和需要的条件。
4. ADR 0003 的代理模式与 buyer-created tax invoice，在 Hourly、按 Assignment 开票、多人协作下是否仍成立。
5. 新西兰承包人身份的立法动向（如 Employment Relations 修正案中关于承包人的 gateway test）对上述安排的影响。
6. 与 ADR 0023 一并：学生签证等有工时限制的 Worker 能否接单，Hourly Job 的工时怎么计。

## Considered Options

- **律师意见出来前完全不开发 Hourly**：与蓝图「律师只决定何时打开」的口径不符，律师放行后还要再等一整轮开发，没被采纳。
- **把劳动者身份放在 Worker 档案上**：与逐案认定的法律现实不符，一个人只能有一个身份，没被采纳。
- **Hourly 和 Shift 两种 Engagement Model**：按整个班次一口价就是 Outcome-based，真正新的只有「按实际工时付钱」，没被采纳。
- **同时开发雇员模式**：等于另做 payroll 产品，律师结论出来前白做的风险最大，没被采纳。
- **修订 ADR 0001 / 0003 把 Hourly 并进去**：Hourly 的定价和合同可能随律师意见变化，塞进去会让两条清楚的决定变糊涂，改为限定其适用范围。
- **Hourly 时薪只提示、不设下限**：按工时付钱本来就更像雇佣，低于最低工资会把风险放大，没被采纳。
- **按实际工时事后结算、不设托管上限**：Requester 可能被意外多扣，也用不上现有的 Secured Amount 和 Top-up，没被采纳。
- **现在就给 `jobs` / `assignments` 加单值列、给账本加 Assignment 维度、放开唯一索引**：为还没批准的功能提前改核心表；带默认值的列以后加成本很低，没被采纳。

## 迁移

每张票都要能在一次实施会话里做完：

1. **开关与字段**：全平台 Hourly 总开关、按 Organization 开通（Operator 维护、写 Audit Log）；`jobs` 加 Engagement Model、`assignments` 加 Worker Status 并回填；Eligibility 加「Engagement Model 已开通」。
2. **发布 Hourly Job**：Organization 发布时选 Engagement Model，填 Hourly Rate（校验下限）；托管 Hourly Rate × Time Window；Hourly Rate 下限的 Operator 配置。
3. **Check-out 与 Timesheet**：Check-out、提交 Timesheet（预填、改动原因）、Requester 批准 / 异议、超时自动批准。
4. **Hourly 结算**：按 Assignment 计算应付，批准后付款、重算 Service Fee、退余额；已 Check-in 后取消按时长付（至少 1 小时）、已 Check-in 后 Abandonment 按已工作时长付。
5. **Timesheet Dispute**：Dispute 对象扩展到 Timesheet，资金类裁决照旧走四眼。
6. **Auto-Grab 与延长 Time Window**：Auto-Grab Rule 的 Hourly 勾选与最低 Hourly Rate；Requester 延长 Time Window 并 Top-up。
7. **工时口径**：技能护照与收入报告改用 Timesheet 工时，收入报告标注 Engagement Model 与 Worker Status。
8. buyer-created tax invoice 实现时按 Assignment 开（另有 Worker GST 字段缺失的问题，单独开票）。
