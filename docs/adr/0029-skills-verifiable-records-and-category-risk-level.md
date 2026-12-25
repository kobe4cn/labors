# Skill 与 Category 分开，能力证明统一为 Verifiable Record，Category 带 Risk Level

本决定（2026-12-25，用户拍板，#2790 / 决策 D6）规定平台怎么表达「这个人会什么、凭什么这么说」，以及 Category 的风险档位。术语 Skill、Verifiable Record、Credential、Risk Level 见 GLOSSARY。

现状：
- 只有 Category（活是什么）和 Credential（Operator 核验的资质 / 背景认证）。
- 没有技能的概念，也分不清一项能力是本人自称的、机构认证的、在平台上干出来的，还是法定资质。
- Category 没有风险档位。
- `categories.required_credential` 是单值；`worker_credentials` 没有签发方、来源、证据种类这些字段，核验人只能是 Operator。
- 预置 Credential 里有「公众责任险」，它不是资质。

## Skill

- Skill 是平台统一维护的扁平列表，表示「人会做的事」。没有层级，机构和 Worker 不能新建，避免同义词泛滥。
- Skill 与 Category 多对多。这个对应只用于推荐和缺口分析（M10：「想接这类活，还缺这些 Skill」），不用来推断 Worker 具备哪些 Skill。
- GLOSSARY 里「Category 不是 Skill」那条照旧：Category 是活，Skill 是人。
- **没有熟练度等级**。Tier 已经是全局的经验等级，再加一个按 Skill 分的等级，语义会和 Tier 重叠；不同签发方的「熟练」也对不齐。Worker 和某个 Skill 的关系只由挂在这个 Skill 上的 Verifiable Record 体现，护照按来源显示证明强度。某个合作机构的评估框架需要分级时，等级作为那条实操评估记录自身的属性（「按某某框架评为 Level 3」）。

## Verifiable Record

所有能力和资格证明共用一个模型。共同字段：Kind、来源、签发方、证据、有效期、核验状态。核验状态为 `pending` / `verified` / `rejected` / `expired` / `revoked`。

| Kind | 挂在什么上 | 签发 / 核验 | 进 Eligibility |
|---|---|---|---|
| Credential | 由 Category / Job 要求 | 只能由 Operator 核验（现有流程） | 是（行为不变，见 ADR 0028） |
| 培训完成、实操评估 | 一到多个 Skill | 机构在平台内签发即 `verified`；Worker 上传的外部证书 `pending`，由 Operator 审核 | 否 |
| 实际工作验证 | Category | 平台本身，实时算出 | 否 |
| 自报 | 一到多个 Skill | 本人；永远未核验，不进审核队列 | 否 |

- **机构签发**：前提是 Organization 带相应的 Organization Type（Training Provider / Employment Partner，开通由 Operator 审批，见 ADR 0025），签发人带「签发记录」这项 Permission（ADR 0026），并且机构与这名 Worker 有关系。机构签发即视为核验，不再经 Operator 复核。
- **Credential 只能由 Operator 核验**：它决定 Eligibility，属于安全与合规，机构签发不了 Credential。
- **撤销**：签发方可以撤销自己签发的记录，状态改为 `revoked`。原记录保留，签发、撤销都写统一 Audit Log（ADR 0027）。
- **实际工作验证不另存**：从已结束的 Assignment 按 Category 汇总单数和工时，导出时才生成快照。
  - 算数口径：已 Acceptance（含自动 Acceptance）的单，排除 Dispute 裁决全退 Requester 的单；Warranty Claim 不影响。
  - 工时按 Check-in 到提交完工推算。
  - 只记到 Category，不通过 Category↔Skill 换算成 Skill：一个 Category 涉及某个 Skill，不代表每一单都用到它。护照的可信度靠不夸大。
- **自报**允许，护照上明确标注「自报」，不进 Eligibility，也不进排序，用作缺口分析和机构招人的线索。
- 除 Credential 外的记录这一阶段**不进 Eligibility**。以后就业项目要按记录筛人时，按 ADR 0028 加一条代码规则、生效范围读配置，不另开口子。记录也可以作为以后的排序因子（M11）。
- **公众责任险**的方向是移出 Credential、归入保险记录（M3）。保险证明的是出了事谁赔，不是这个人能做。迁移在 M3 里做，本 ADR 不动它。

## Risk Level

Category 有三档 Risk Level：

- `standard`：没有额外限制。
- `elevated`：一个属性，供 Eligibility 规则引用。比如就业项目只允许 `standard`、新手 Worker 不能接 `elevated`，这类规则写进 ADR 0028 的策略表，生效范围读配置。
- `high`：Category 默认关闭，Requester 发不了，Worker 看不到。由平台级开关打开（M2）；打开后 Worker 仍须满足这个 Category 要求的 Credential。留给儿童照护、高空作业这类目前没有门槛机制的活。

规则：
- 现有的持牌类 Category（水暖、电工、燃气）定为 `elevated`：它们已经有法定执照做门槛，这样现有行为不变。开锁等其他预置 Category 定为 `standard`。
- Operator 新建 Category 时必须选 Risk Level，没有默认值。默认 standard 太松，默认 high 又会让新 Category 一建出来就是关的。
- 打开 `high` Category、调低 Risk Level 要走四眼原则（ADR 0026）。调高或关闭可以一人完成，因为这是往安全方向改。

## 导出格式

Verifiable Record 的字段现在就按 Open Badges 3.0（本身就是 W3C Verifiable Credential）对齐：签发方 → `issuer`，Worker → `credentialSubject`，Skill / Credential 类型 → `achievement`，证据 → `evidence`，有效期 → `validFrom` / `validUntil`。签名、DID 和导出实现留给 M4，等有真实的接收方再做。我们的 Credential 和标准里的「Credential」不是一回事，映射在导出层完成。

## Considered Options

- **不新增 Skill，以 Category 为能力单位**：培训课程比 Category 细，或者跨好几个 Category，对不上，没被采纳。
- **Skill 做成层级（类似 ESCO / ANZSCO）**：现在是过度设计，等 M12 做技能图谱时再考虑。
- **平台统一的三级熟练度**：和 Tier 重叠，签发方之间的标准也对不齐，没被采纳。
- **把 Credential 扩成总称，与国际标准同义**：要把整个代码库和 GLOSSARY 里 Credential 的 Eligibility 含义全部改一遍，收益只是名字对齐，没被采纳。
- **实际工作验证每完成一单写一条记录**：数据已经在 Assignment 和账本里，另存就有两份真相，没被采纳。
- **机构签发的记录也要 Operator 复核**：机构的可信度在开通 Organization Type 时已经审过，逐条复核做不到规模化，没被采纳。机构签发的记录不进 Eligibility，所以风险可控。
- **两档风险（普通 / 高风险）**：会把持牌类和完全没有门槛的高危活放进同一档，要么关掉已经上线的持牌类，要么高危活一起放开，没被采纳。

## 迁移

每张票都要能在一次实施会话里做完：

1. **Risk Level**（底座阶段）：Category 加 Risk Level，回填预置值，现有行为不变；Operator 维护页必须选档；`high` 的开关和调低 Risk Level 走四眼。
2. **Verifiable Record 模型**：Credential 在模型上成为 Verifiable Record 的一个 Kind，加 Kind、来源、签发方、证据字段，核验状态补上 `expired` / `revoked`，Credential 的 Eligibility 行为不变。
3. **Skill**：Skill 列表、Category↔Skill 对应的 Operator 维护；Worker 自报 Skill。
4. **机构签发**：签发 Permission、签发与撤销、审计；Worker 上传外部证书，进 Operator 审核。
5. **实际工作验证**：按 Category 汇总的查询，给技能护照（M4）用。
6. 导出（M4）、公众责任险迁出（M3）在各自的里程碑里做。
