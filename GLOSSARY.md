# Worko

一个面向新西兰市场的劳务撮合平台：Requester 发布带有一口价的 Job，具备相应技能的 Worker 抢单并完成工作，平台托管资金并分阶段结算。

## Language

下列英文术语用于代码与文档；界面按用户语言显示统一译名，_Avoid_ 不约束界面文案。

### 参与方

**User**:
在平台上登录的一个人，一个手机号对应一个 User。同一个 User 可以有多个 Platform Role（如既是 Worker 又是 Requester），也可以在多个 Organization 里各有 Organization Role；机构员工也是 User，可以只有 Organization Role、没有任何 Platform Role。
_Avoid_: Person、Account、Profile、Identity

**Platform Role**:
User 在平台上的全局身份：Worker、Requester、Operator。一个 User 可以同时是 Worker 和 Requester；Operator 与其他身份互斥，Operator 不能再是 Worker、Requester 或任何 Organization 的 Member。Worker 与 Requester 可以由 User 自助开通，开通后不能放弃；Operator 只能由平台内部设置。
_Avoid_: 身份（作为术语时）、User type、Account type

**Organization Role**:
User 在某个 Organization 里的角色，只在该 Organization 内有效，是代码定义的一组 Permission；一个 Member 在同一个 Organization 里可以有多个 Organization Role。目前只有管理员和普通 Member 两种，管理员对所有 Organization Type 通用，但不自动拥有其他 Organization Role 的 Permission。
_Avoid_: Position、Title、Permission

**Requester**:
发布 Job 并为其付款的一方，可以是带 Requesting 类型的 Organization，也可以是个人业主。
_Avoid_: 需求方、客户、Client、Customer、Buyer

**Organization**:
以组织身份使用平台、下设多个 Member 的一方，如以企业身份发单的建材商、物业公司，或管理参与者的合作机构；它能做什么由所带的 Organization Type 决定。带 Requesting 类型时，以 Organization 名义发布的 Job 归属 Organization，付款方也是 Organization，Member 共享付款方式和账单。Worker 本人的数据不属于任何 Organization。
_Avoid_: Company、Account、Tenant、Partner（作为独立概念时）

**Organization Type**:
Organization 被允许做的一类事，一个 Organization 可以同时带多种：Requesting（以 Organization 名义发单付款）、Employment Partner（就业合作机构）、Training Provider（培训机构）。
_Avoid_: Tenant type、Org kind、Partner（作为类型统称时）、Requester（作为类型名时，Requester 是 Platform Role）

**NZBN**:
新西兰企业编号（New Zealand Business Number，13 位数字），所有 Organization 必填，平台只校验格式，不向外部核验。
_Avoid_: 公司号、Company number、Business ID

**Member**:
在某个 Organization 里有 Organization Role 的 User，代表该 Organization 行事，如在 Requesting 类型的 Organization 里发布和管理 Job；加入带 Requesting 类型的 Organization 即获得 Requester 这一 Platform Role，加入其他类型不获得任何 Platform Role。Member 中的管理员可以加入和移除 Member；在 Requesting 类型的 Organization 里，管理员还决定哪些 Member 能用 Organization 的付款方式、每人单张 Job 最多能花多少。
_Avoid_: Staff、Employee、Sub-account

**Integration**:
某个 Organization 的外部系统通过对外 API 接入平台的身份，由该 Organization 的管理员创建和撤销，像 Member 一样被分配 Organization Role，以自己的名义调用，不代表任何一个 Member。
_Avoid_: API Client、Client、App、Service Account、Credential（指接入凭证时）

**Worker**:
在平台上抢单并亲自完成 Job 的个人。抢单前须通过身份核验和工作权利核验。
_Avoid_: Labor、工人、师傅、Provider、Contractor

**Operator**:
平台运营人员（Platform Role 之一，与 Worker、Requester 互斥），负责审核 Credential、裁决 Dispute、维护 Category 与 Price Guide；能做哪些事由所带的 Operator Duty 决定，Payout、账本、Additional Bonus 与 Recovery 只有带财务 Duty 的 Operator 可以操作。
_Avoid_: Admin、客服、Staff

**Operator Duty**:
Operator 在平台范围内的职责，是代码定义的一组 Permission。首发只有普通运营和财务两档，财务包含普通运营的全部权限；按 Duty 叠加（一个 Operator 可以同时有多个 Duty）、财务只含资金类 Permission 的设计是后续方向（见 ADR 0026 首发范围补记）。只能由平台内部设置。
_Avoid_: Operator Role、Operator 权限（作为档位名时）、Admin level

**Permission**:
平台检查「某个 User 或 Integration 在某个范围内能不能做某件事」的最小单位，如「确认资金类裁决」「核销欠款」；范围是平台或某个 Organization。User 通过 Operator Duty（平台范围）或 Organization Role（Organization 范围）获得 Permission，Integration 只通过 Organization Role 获得，都不单独授予。
_Avoid_: Right、Privilege、Scope（指权限本身时）、Role（指单个权限时）

**四眼原则**:
高风险操作由一人发起、另一位有相应 Permission 的人确认后才生效，发起人不能确认自己发起的操作；确认前也可以被驳回，驳回后可以重新发起，发起、确认、驳回都留审计。目前适用于资金类 Dispute 裁决、Write-off、手动发放的 Additional Bonus，以及打开 high Risk Level 的 Category、调低 Category 的 Risk Level。其中手动发放的 Additional Bonus 与 Write-off 的四眼首发未启用（ADR 0026 首发范围补记），资金类 Dispute 裁决照旧。
_Avoid_: 双人复核、审批、Maker-checker（作为术语时）、Approval

**Verifiable Record**:
关于 Worker 能力或资格的一条可追溯记录，记明来源、签发方、证据、有效期和核验状态；按种类分为 Credential、培训完成、实操评估、实际工作验证、自报技能等。Credential 只能由 Operator 核验；机构签发的记录由签发方确认、可由签发方撤销；实际工作验证按 Category 统计、签发方是平台；自报的永远是未核验。
_Avoid_: 证书、Badge、Achievement、Credential（作为统称时）

**Skill**:
平台统一维护的一项「人会做的事」，如电动工具安全使用、地毯深度清洁；与 Category 多对多，一个 Category 涉及若干 Skill，一个 Skill 可以出现在多个 Category 里。Skill 是扁平列表，没有层级，机构和 Worker 不能新建；没有熟练度等级，Worker 与 Skill 的关系只由挂在该 Skill 上的 Verifiable Record 体现，也不进 Eligibility。
_Avoid_: 工种、Competency、Tag、能力

**Credential**:
Worker 经平台核验的资质或背景认证，如持牌电工、持牌水管工、持牌燃气工、Police Vetting；是 Verifiable Record 的一种。Job 可以要求其中零到多项：缺少其中任一项有效（已核验且未过期）Credential 的 Worker 在可抢列表里看不到该 Job，直接打开详情仍可见，Grab 被拒，也收不到该 Job 的新单推送；这一点与 Equipment 不同，缺 Equipment 时连详情也看不到。
_Avoid_: Certificate、License（作为统称时）、Badge

**Identity Verification**:
平台对 Worker 本人身份的统一核验：Worker 提交有效证件照（新西兰驾照或护照）、本人自拍和证件有效期，Operator 人工比对两张照片后通过或驳回，通过时录入证件上的法定姓名和证件号码。它与 Credential 的区别：Credential 由 Job 按需要求，证明资质；身份核验是所有抢单的统一前提，证明「这个人就是本人」，核验记录只有 Operator 可见（Worker 只能看到自己的核验状态）。ADR 0010 里的「身份核验」指 Stripe onboarding 的 KYC，不是这个概念。
_Avoid_: 实名认证、KYC

**Work Rights Verification**:
平台对 Worker 在新西兰能否接单工作的核验，与 Identity Verification 同一次提交、同一次 Operator 审核。首发只放行新西兰或澳大利亚公民、新西兰居民签证、允许自雇的开放工作签证；签证类有到期日，Time Window 结束晚于到期日的 Job 不能 Grab，过期后需重新提交。Identity Verification 证明「这个人就是本人」，Work Rights Verification 证明「这个人可以在这里工作」。
_Avoid_: 工签认证、合法性认证

**Tier**:
Worker 的能力与经验等级，由完成单数、评分和 Credential 决定，决定能否进入 Priority Window 以及可同时持有的 Assignment 上限。
_Avoid_: 等级分、Level、Rank

**Reliability**:
Worker 的履约可靠度，由放弃、违约和 Dispute 败诉记录决定，过低时限制 Grab，与 Tier 相互独立。Dispute 败诉只指裁决全退 Requester，按比例拆分不算。No-show 也计入：扣 40，重于开始后 Abandonment 的 30，同样算进「7 天内 3 次 → 停接单 7 天」的暂停计数；Dispute 裁定误判成立后撤销该次扣分（见 No-show）。
_Avoid_: 信用分、Credit score、Trust score

**Favorite**:
Requester 收藏的 Worker；该 Requester 新发布的 Job 会先对其 Favorite 开放一段专属时间，再进入 Priority Window 和公开 Grab。
_Avoid_: 熟人、指定师傅、Preferred worker、Direct assignment

**Block**:
Requester 拉黑某个 Worker，被拉黑的 Worker 看不到该 Requester 的任何 Job。
_Avoid_: 黑名单、Ban（Ban 指平台对 Worker 的处罚）

**Rating**:
Acceptance 通过或 Dispute 结案后 Requester 与 Worker 互相给出的评分，双向可见。结案口径：财务确认裁决（`resolvedAt` 已设），只提交裁决不算。
_Avoid_: Review、评价分

**Equipment**:
Worker 拥有、可用于完成 Job 的交通工具或器材，如轿车、Ute、厢式货车、Trailer。Job 可以要求其中零到多项，Worker 拥有全部要求的 Equipment 才能看到该 Job；直链打开时只提示缺哪些 Equipment，不显示 Job 内容（#2808）。
_Avoid_: Vehicle（作为统称时）、Asset、Tool

**Service Area**:
Worker 的常驻 suburb 加接单半径（km），决定其能看到哪些 Job。距离按 suburb 中心点计算（平台内置的 NZ suburb 中心点表），Job 的 suburb 查不到时对所有 Worker 都不可见，只在 Operator 端显示。
_Avoid_: 区域、Zone、Territory

### 工作

**Job**:
Requester 发布的一项工作，写明工作内容、地址和价格（按 Engagement Model，是一口价或 Hourly Rate）。发布时可以附照片（Job 照片）：最多 5 张，只收 JPEG、PNG、WebP，不要求现场拍摄（与 Evidence 不同）；只在发布时写一次，之后不增不改。可见范围随 Job 所处阶段变化：
- 开放阶段（还没被 Grab）：能打开这张 Job 详情的 Worker（按 Eligibility 判断；缺 Credential 时详情仍可见，照片也可见）、本单 Requester（含同一 Organization 的成员）、Operator 可见。
- Grab 之后：只有本单 Worker、本单 Requester、Operator 可见，其他 Worker 不再可见。
- 取消或过期之后：照片保留，只有本单 Requester 和 Operator 可见；照片文件不删除。
- 未登录一律不可见。

_Avoid_: 订单、Order、需求、Task、单子

**Engagement Model**:
Job 的用工方式，即平台买的是什么、按什么结算，有两种：Outcome-based 按成果付一口价，Worker 自行判断接不接、怎么做，验收后结算；Hourly 按 Requester 定的时薪和实际工时结算，Time Window 就是排定的班次，只有 Requesting 类型的 Organization 能发。Hourly 在平台总开关打开、并由 Operator 为该 Organization 开通后才能使用，总开关等律师意见再打开（ADR 0030）。「按班次」不是单独一种 Engagement Model。
_Avoid_: 用工模式、Employment type、Job type、Contract type

**Time Window**:
Job 要求完成的开始与截止时间；到开始时间仍无人 Grab 则 Job 过期并全额退款（含 Service Fee）。
_Avoid_: 预约时间、Schedule、Slot

**Pickup Reference**:
送货类 Job 中 Worker 在取货地出示的提货单号，用于门店核对放货。
_Avoid_: 提货码、Order number、PO

**Category**:
平台统一维护的 Job 工作类别，如送货、搬运、家政清洁、园艺、一般维修、开锁，以及水、电、燃气等持牌类；决定质保期、Call-out Fee、凭证要求（含完工照片的最少张数，默认 2 张）和接单所需的 Credential。名称来源：预置类目的文案在 i18n 字典，运营后台新增的类目名称存在 `categories.names`（ADR 0008）。预置的接单所需 Credential：开锁 locksmith→Police Vetting、水暖 plumbing→plumber、电工 electrical→electrician、燃气 gasfitting→gasfitter，其余预置不设（发布时并进 Job 的 requiredCredentials）。
_Avoid_: 工种、Skill、Tag、Service type

**Risk Level**:
Category 的风险档位，分 standard、elevated、high 三档。high 的 Category 默认关闭，平台打开后 Worker 仍须满足该 Category 要求的 Credential；elevated 只是供 Eligibility 规则引用的属性。持牌类 Category 属于 elevated。新建 Category 时必须选定，没有默认值。
_Avoid_: 风险分级、Hazard level、危险等级

**Category Group**:
把 Category 归成的 5 个展示大类（运输搬运、清洁、户外园艺、维修安装、持证工种），只用于地图标注的配色、图标与读屏文案（app/worker/category-group.ts，#2724）；不影响任何业务规则——质保期、Credential、Call-out Fee 等仍按 Category 判定。没有 Category 快照或不在 5 组里的 Category 显示为中性「其他」。
_Avoid_: 大类目、分类、Group、类目组

**Price Guide**:
平台根据历史成交价和指导价，对某类 Job 给出的参考价格区间，用于提示 Requester 出价是否偏低。
_Avoid_: 报价、Quote、Estimate

**Hourly Rate**:
Hourly Job 上 Requester 定的时薪，Worker 按这个时薪 Grab，不议价；不能低于 Operator 配置的下限（默认等于成人最低工资）。
_Avoid_: 工资、Wage、Pay rate、时价

**Grab**:
Worker 以 Job 上的一口价（Hourly Job 为 Hourly Rate）认领这个 Job 的动作，先到先得，不议价。同时是 Requester 的 Worker 不能 Grab 自己发布的 Job，也不能 Grab 自己所在 Organization 发布的 Job（Auto-Grab 与新单推送同样排除）。
_Avoid_: 接单、抢单、Bid、Apply

**Eligibility**:
某个 Worker 对某张还开着的 Job（含 No-show 后重新放出的）是否满足各条硬条件的结论，如 Category、Service Area、Credential、Equipment、工作权利、Block、Ban、开放阶段、可同时持有的 Assignment 上限。不满足时带上原因；原因分两种，一种可以告诉 Worker（如缺某项 Credential、被 Ban），另一种只给 Operator 看（如被 Block）。对 Worker 隐藏的原因，在 Worker 那边的表现就是这张 Job 不存在。同一条原因在不同 Surface 上可以有不同后果，例如缺 Credential 在可抢列表里看不到、打开详情仍可见。
_Avoid_: Access、Qualification、Candidate（作为统称时）、资格过滤

**Surface**:
Worker 接触到一张开放中 Job 的入口：可抢列表、地图、详情、Grab、Auto-Grab、新单推送。Eligibility 的原因在每个 Surface 上分别决定拦不拦。
_Avoid_: Scene、Entry point、Touchpoint、Channel

**Matching**:
先按 Eligibility 筛掉不满足硬条件的 Worker 与 Job，再对剩下的排序。硬条件不满足，排序再靠前也不行。
_Avoid_: Dispatch、派单、Recommendation（作为统称时）

**Availability**:
Worker 每周可以干活的时间段，加上临时不可用的日期；未设置时不限制。被 Auto-Grab Rule 与抢单列表「只看我有空的」引用。
_Avoid_: Schedule、Shift、排班

**Auto-Grab Rule**:
Worker 设置的自动抢单条件（工作内容、地区、最低价格、可接单时段、每天上限、两单间隔）；Job 在某个开放阶段留给手动 Grab 的时间过后仍可抢时，系统按这些条件替符合的 Worker Grab。
_Avoid_: 自动接单、Auto-Bid、托管抢单

**Open Phase**:
Job 发布后、被 Grab 前依次经过的一串阶段，每段有受众和时长，如 Favorite 专属时间、Priority Window、公开 Grab。不在当前阶段受众里的 Worker，这张 Job 对他要么隐藏（如 Favorite 专属时间），要么只显示何时对他开放（如 Priority Window）。
_Avoid_: Stage、Round、Tier window、开放期

**Priority Window**:
Job 发布后只对高等级 Worker 可见、可抢的一段时间。
_Avoid_: Early access、VIP 时段

**Assignment**:
某个 Job 被某个 Worker 抢到之后形成的履约关系，从抢到那一刻开始，到结算完毕为止。
_Avoid_: 派单、Order

**Worker Status**:
Worker 在某个 Assignment 里的劳动者身份，由 Job 的 Engagement Model 决定，不是 Worker 本人的固定属性：同一个人在不同 Assignment 里可以有不同的 Worker Status。目前只有 Independent Contractor（独立承包人）一种。
_Avoid_: 雇佣类型、Employment status（作为 Worker 档案字段时）、Contractor（指 Worker 本人时）

**Check-in**:
Worker 到达 Job 地址后在平台上的到场确认，附带定位（可选）和至少 1 张 Before Photo；最早在 Time Window 开始前 1 小时。送货类在取货点 Check-in，Before Photo 即取货照片，最早可取货时间同上。Time Window 开始后超过 Category 的宽限分钟数仍未 Check-in 即判 No-show，宽限期内到达仍可 Check-in；重新放出后抢到单的 Worker 不按「Time Window 开始 + 宽限」算，Check-in 截止 = 抢单时间 + 60 分钟 + 宽限分钟数（见 No-show）。
_Avoid_: 签到、打卡、Arrival

**Check-out**:
Hourly Job 里 Worker 结束工作时在平台上的离场确认，附带定位（可选），用来预填 Timesheet 的结束时间。Outcome-based Job 没有 Check-out。
_Avoid_: 签退、下班打卡、Clock-out

**Timesheet**:
Hourly Job 里 Worker 提交的实际工作时段，写明开始、结束时间和休息时长，按 Check-in 和 Check-out 预填，改动须写原因；一个 Assignment 一张，实际工时不超过 Time Window。Requester 批准后按 Hourly Rate 结算，超时未回应视为批准，有分歧走 Dispute。它在 Hourly Job 里代替 Completion Evidence 和 Acceptance。
_Avoid_: 工时单、工时表、Time record、Log

**Completion Evidence**:
Worker 提交完工时附带的现场拍摄照片和说明，带时间和定位水印；施工类为 Before Photo 与 After Photo 的对比，送货类为取货照片与送达照片。照片张数不少于 Category 的最少张数；拍摄时间须在 Grab 到提交之间（前后各容差 10 分钟）。
_Avoid_: 凭据、Proof、Attachment

**Location Mismatch**:
Check-in、取货或完工时，Worker 的定位离 Job 地址（送货类的取货照片对比取货地址、完工照片对比送达地址）超过 500 米。只提示、不拦截：Worker 提交前会看到提示，Requester 详情页（签到后即显示 Check-in 的距离和标记，验收区显示全部）和 Operator 证据页显示距离和标记。只在 Job 存了精确坐标时判定；没有坐标时只显示按 suburb 估算的距离。没有定位不算 Location Mismatch，单独标「未提供定位」。见 ADR 0017。
_Avoid_: 定位异常、Geofence、Out of range

**Variation**:
Worker 在现场发现实际工作超出 Job 描述时，向 Requester 提出的追加金额和内容，需要 Requester 同意并补付；补付的金额按发布时的同一费率另收 Service Fee 的比例部分（不再收固定部分）。同一个 Assignment 已批准和待批准的 Variation 金额累计不能超过 Job 价格；超出的 Variation 不能提出，改动这么大应由 Requester 另发一张 Job。终态有三种：已批准（approved）、已拒绝（rejected）、已过期（未付款）（expiredUnpaid）——已批准但发单方在回应窗口内没付款而自动关闭，业务处理同拒绝（ADR 0018）。
_Avoid_: 加价、Change order、Extra

**Price Change**:
Requester 在 Grab 之前修改 Job 价格。降价多退；加价要先补付（Top-up），补付到账后新价格才生效，在此之前 Job 按旧价格开放、可抢（ADR 0018）。
_Avoid_: 加价、改单、Repricing

**Acceptance**:
Requester 对 Worker 提交的完工凭证的确认；超时未回应视为自动通过。
_Avoid_: 验收通过、Approval、Sign-off

**Rework**:
Acceptance 首次未通过或 Dispute 裁决要求时，Worker 对同一 Assignment 的一次重新施工，之后再次提交 Completion Evidence；每个 Assignment 至多因打回和裁决各一次。
_Avoid_: 返修（返修指 Warranty Claim）、Redo

**Warranty Claim**:
质保期内 Requester 就已完成的工作提出的返修请求，由原 Worker 优先免费返修。
_Avoid_: Complaint、售后

**Dispute**:
Requester 和 Worker 对验收或质保有分歧、提交 Operator 裁决的事项；Acceptance 阶段的 Dispute 按 Assignment 记录，每个 Assignment 至多一次，质保期 Dispute 按 Warranty Claim 记录，每个 Claim 至多一次；裁决可以是全付 Worker、全退 Requester、按比例拆分或要求 Rework，裁决为终局。资金类裁决（全付、全退、拆分）按四眼原则由另一位带财务 Duty 的 Operator 确认才生效并写账本，被驳回则回到未裁决、可以重新提交，「裁决为终局」指确认生效之后。以资金类裁决（全付、全退、拆分）结案的 Assignment 不进入质保期，也不由 Guarantee 赔付；裁决为 Rework 的，返工经 Acceptance 后照常进入质保期。Worker 也可以对 No-show 判定发起 Dispute：实际到场但未能 Check-in 的误判申诉，须在判定后 7 天内提出（#2671），过期后核心拒绝、Worker 详情页不再显示申诉入口；Operator 裁定误判成立后撤销该次 No-show 扣分并留审计记录，Requester 已经拿到的退款不追回。
_Avoid_: 投诉、Complaint、Claim

**Bad-faith Flag**:
Operator 在裁决 Dispute 时对 Requester 打的恶意标记，须写明理由，普通运营与财务都可以打，也都可以附理由撤销，打和撤都留审计记录。被标记的 Requester 发布的 Job，Worker 在 Grab 前会看到一条中性的风险提示，不含标记理由等细节。
_Avoid_: 黑名单、Block、Ban、恶意买家

**Ban**:
Operator 暂停某个 Worker 接新单的处罚，须写明理由（Worker 可见），可设到期日，不设则持续到解除，到期自动失效；普通运营与财务都可以下 Ban，也都可以附理由提前解除，下和解都留审计记录并给 Worker 发站内通知。Ban 期间 Worker 不能 Grab、Auto-Grab Rule 不触发、不能进入 Priority Window，也不能被另派 Warranty Claim 的返修；已有的 Assignment 照常完成、验收和结算，登录、Payout 和自己 Assignment 的质保返修不受影响。Requester 看不到 Worker 被 Ban。
_Avoid_: 封号、Suspension、Block（Block 指 Requester 拉黑 Worker）

**Cancellation**:
Requester 在 Assignment 期间撤销 Job；Worker 在 Time Window 内、带定位 Check-in 时需支付 Call-out Fee（签到没带定位或不在 Time Window 内则不付）。No-show 后的取消是退款例外：Requester 主动取消、不处理被自动取消，或重新放出后无人 Grab 过期，都全额退款，包含 Service Fee（见 No-show、ADR 0022）。
_Avoid_: 撤单、Refund request

**Abandonment**:
Worker 抢单后放弃 Assignment，扣减该 Worker 的 Reliability；发生在 Time Window 开始前则 Job 重新回到可抢状态（之后若无人再 Grab 就被取消或过期，Job 价格和 Service Fee 照退），开始后则 Job 过期并退还全部 Job 价格（Service Fee 不退）。Worker 不操作、到点仍未 Check-in 不算 Abandonment，由系统判 No-show（扣 40，取消时全额退款含 Service Fee）。
_Avoid_: 弃单、Worker cancellation、No-show（未到场不叫 Abandonment，见 No-show）

**No-show**:
Worker Grab 后既不 Check-in 也不放弃：Time Window 开始后超过该 Category 的宽限分钟数（按类别配置，默认 30）仍未 Check-in，系统自动判定 No-show，Assignment 结束，Worker 不能再 Check-in；宽限期内到达仍可 Check-in，迟到不算 No-show。送货类按取货点 Check-in 判定。判定扣 Reliability 40，计入「7 天内 3 次 → 停接单 7 天」。Requester 收到通知后有两个选择：取消并全额退款（Job 价格 + Service Fee，平台承担，见 ADR 0022），或重新放出让其他 Worker Grab——剩余时间 ≥ 宽限分钟数 + 60 分钟才能重新放出，结束时间只能往后延、最多延到原结束时间后 12 小时，价格不变（加价走 Top-up）。不处理时在「判定后 2 小时或 Time Window 结束，取较早者」自动取消并全额退款；重新放出后到新结束时间仍无人 Grab 的，同样全额退款，包含 Service Fee。重新放出后抢到单的 Worker，Check-in 截止时间 = 抢单时间 + 60 分钟 + 宽限分钟数，超时同样判 No-show。Worker 实际到场但未能 Check-in 时可对该判定发起 Dispute，Operator 裁定误判成立后撤销该次扣分；Requester 已经拿到的退款不追回。申诉要在判定后 7 天内提出（#2671），过期后核心拒绝、Worker 详情页不再显示申诉入口。
_Avoid_: 缺席、未到场、爽约、Absence

### 资金

**Secured Amount**:
Requester 已付、由平台托管并锁定给某个 Assignment 的 Job 价格，Worker 抢单后即可看到，Acceptance 时全额打款；Hourly Job 为 Hourly Rate × Time Window 时长，Timesheet 批准后按实际工时打款，余额退回 Requester。
_Avoid_: Deposit、定金、预付款

**Retention**:
（不启用，见 ADR 0004）从 Worker 应得金额中扣下、质保期满后才放给 Worker 的部分。平台目前不扣 Retention，任何把 Job 价格延后支付以担保履约的做法都属于 Retention。它不是 Data Retention。
_Avoid_: 尾款、质保金、Warranty fee、Holdback

**Top-up**:
Price Change 加价或 Variation 获批后，Requester 为差额（含相应的 Service Fee）另付的一笔钱，用一次新的付款完成，不从已存的卡上直接扣。到账后才记账；到账时 Job 或 Variation 已经不能再改（例如已被 Grab、已取消、Variation 已被拒或超时），这笔钱自动退回（ADR 0018）。
_Avoid_: 补扣、加价款、追加付款、Extra charge

**Guarantee**:
质保期内 Dispute 裁决退款时，平台用自有资金赔付 Requester 的兜底，之后再向 Worker 追偿。赔付原路退回 Requester 的原支付方式（平台余额出资，ADR 0010），退款失败走运营作废重派。
_Avoid_: 保险、Insurance、Warranty、赔付金

**Additional Bonus**:
平台用自有资金、按周期或 Tier 自主发给履约良好的 Worker 的奖励，也可以由财务 Operator 写明原因后单笔手动发放，手动发放要经四眼原则确认才生效（首发未启用）、进入 Payout；不属于任何 Job 价格的一部分，不挂任何 Job。
_Avoid_: 尾款、返还、Tip、Incentive（作为统称时）

**Payout**:
平台按周把 Worker 已到期的 Job 价格和 Additional Bonus 汇总、扣除 Recovery 后打到其银行账户的一次转账。批次行先处于「待转账」，财务登记后变成已转账或失败（见 ADR 0015）。
_Avoid_: 提现、Withdrawal、Settlement、结算

**Recovery**:
Guarantee 赔付后，平台从该 Worker 以后的 Payout 中分次扣回赔付金额的过程。
_Avoid_: 罚款、Penalty、Chargeback、扣款

**Write-off**:
财务 Operator 认定某 Worker 的 Recovery 欠款收不回来，把其中全部或部分金额转为平台损失，要经四眼原则确认才生效（首发未启用）；核销掉的金额不再从以后的 Payout 中扣回。
_Avoid_: 坏账处理、免除、豁免、Forgive

**Collection**:
Worker 在平台外（如银行转账）把 Recovery 欠款还给平台后，由财务 Operator 人工登记到账，冲减该 Worker 的欠款余额。
_Avoid_: 还款、回款、Repayment

**Collecting**:
财务 Operator 对某 Worker 的 Recovery 欠款正在催收的标记，只是状态，不产生记账。
_Avoid_: 催款中、逾期

**线下转账登记（Offline transfer record）**:
Guarantee 赔付的原路退款失败（failed / canceled）后，财务 Operator 登记「已通过银行线下转账把赔付退给 Requester」的记录：登记后该笔赔付视为已退，失败的退款记录保留作凭据，同一赔付分录只能登记一次；登记金额按未作废且失败的退款记录合计自动算出，不由财务填写（ADR 0004）。
_Avoid_: 线下退款、手动退款、Offline refund、Bank transfer

**Call-out Fee**:
Outcome-based Job 中，Worker 在 Time Window 内、带定位 Check-in 后，因 Requester 取消或拒绝 Variation 而从 Secured Amount 中付给 Worker 的固定上门费（签到没带定位或不在 Time Window 内则不付；Hourly Job 改为按已工作时长付，至少 1 小时），金额按 Category 设定且不超过 Job 价格，余额退回 Requester。
_Avoid_: 上门费、Visit fee、Cancellation fee

**Service Fee**:
平台在 Requester 付款时在 Job 价格之外单独收取的费用，用于覆盖 Guarantee、Additional Bonus 和平台抽成，不影响 Worker 的到手价格。全平台统一一套费率，财务可排期调整（ADR 0033）；Category 可选择跟随全局或单独设置。以 Grab 为界：Grab 前 Job 过期或取消时随 Job 价格一起退还，Grab 前改价时按新价格重算、多退少补；Grab 之后一律不退，但有两个例外：因 Time Window 开始前 Abandonment 回到可抢状态的 Job，在无人再 Grab 的情况下被取消或过期时照退（ADR 0004）；No-show 导致的取消（Requester 主动取消、不处理时自动取消、重新放出后无人 Grab 过期）全额退款，包含 Service Fee，由平台承担（ADR 0022）。
_Avoid_: 佣金、Commission、手续费、Platform fee

**Payment Fee**:
支付手续费。Requester 付款时平台按 Job 价格 + Service Fee 为基数、以「比例 + 固定额」向 Requester 另收的费用，单列展示，设为 0 时由平台承担、Requester 不付。全平台统一一套费率，财务可排期调整（ADR 0033）；Category 可以覆盖支付手续费（跟随全局 / 自定义 / 不收），只有财务能改（ADR 0033 §4、§7），发单按覆盖后的值写进发布快照。凡退 Service Fee 的路径一并退 Payment Fee，Stripe 实扣部分由平台承担（ADR 0033）。
_Avoid_: Processing fee、Stripe fee、刷卡费

**Coupon**:
平台发给某个 Requester（个人业主或 Organization，即 Job 的付款方）的一张抵扣凭证，在发布 Job 的首次付款中抵扣 Service Fee，最多抵到 0，不影响 Job 价格和 Worker 到手价格；一次付款最多用一张，Top-up 与 Variation 不能用。Service Fee 全额退还时 Coupon 恢复可用，Service Fee 不退时视为已用（#2534）。
_Avoid_: Voucher、优惠码、Promo code、代金券、Credit（作为本概念时）

**Coupon Template**:
运营配置的一类 Coupon 的规则：抵扣额度、有效期、使用门槛、适用 Category，以及每个 Requester 在一段时间内最多可得几张；每张 Coupon 都由某个 Coupon Template 发出，并记录发放来源（如 No-show 补偿、运营手动发放）。
_Avoid_: 券模板（作为术语时）、Coupon type、Campaign

**Coupon Pack**:
运营事先配好、可反复发放的一组 Coupon：若干 Coupon Template 各几张，统一一个有效期，由运营一次发给一个 Requester；发出后就是各自独立的 Coupon，各自记着来自哪个 Coupon Pack。
_Avoid_: 大券、礼包、Bundle、Wallet、钱包

### 隐私与审计

**Consent**:
Worker 本人同意把自己的某几类数据，为某个用途、在一段期限内给某个接收方看。接收方是一个 Organization 或一个 Share Link。给 Organization 的 Consent 必须建立在双方已有的关系上，关系结束 Consent 随之失效。Consent 必须有期限，本人可以随时撤回。撤回只管以后，已经看过的内容和已经算进去的汇总不追溯。
_Avoid_: 授权（这个词留给 Permission）、Authorization、Permission、Sharing setting

**Share Link**:
一种 Consent，接收方是任何拿到链接的人，用来把数据给平台外没有账号的人看，比如技能护照。必须有期限，可以撤回，每次打开都留审计。
_Avoid_: Public link、Public profile、Invite

**Audit Log**:
平台对「谁对谁的什么数据做了什么」的统一记录，只能追加，不能修改，用来追责和应对隐私问询。单条叫审计记录。它不是业务事件：业务规则读的是各业务自己的记录，不读 Audit Log。
_Avoid_: Event log、Activity feed、History、操作日志

**Data Retention**:
某类个人数据在平台上能保存多久，到期删除或去标识化。它不是 Retention（Retention 是扣下 Worker 应得的钱）。
_Avoid_: Retention（单独使用时）、数据保留期、Archive
