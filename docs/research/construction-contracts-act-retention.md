# Construction Contracts Act 2002：Retention money 规则对本平台的适用性调研

> 对应 GitHub issue #4。调研日期：2026-12-06。
> 本文只引用一手来源：legislation.govt.nz 上的法律原文、MBIE / building.govt.nz 官方指引。法院判决原文未能取得（见第 8 节）。
> 本文不是法律意见。第 7 节列出了必须由新西兰律师确认的判断。

## 0. 来源与版本

| 代号 | 来源 | 版本 / 日期 | 链接 |
|---|---|---|---|
| CCA | Construction Contracts Act 2002 (2002 No 46) | legislation.govt.nz 上的最新合并版本为 "Version as at 5 October 2023"（本文调研日仍是最新版） | https://www.legislation.govt.nz/act/public/2002/46/en/latest/ |
| 2015 修正案 | Construction Contracts Amendment Act 2015 (2015 No 92) | 原文 | https://www.legislation.govt.nz/act/public/2015/92/en/latest/ |
| 2017 修正案 | Regulatory Systems (Commercial Matters) Amendment Act 2017 (2017 No 12), Part 4 (ss 145–155) | 原文 | https://www.legislation.govt.nz/act/public/2017/12/en/latest/ |
| 2023 修正案 | Construction Contracts (Retention Money) Amendment Act 2023 (2023 No 12) | 原文 | https://www.legislation.govt.nz/act/public/2023/12/en/latest/ |
| Regs | Construction Contracts Regulations 2003 (SR 2003/30) | "Reprint as at 1 December 2015" | https://www.legislation.govt.nz/regulation/public/2003/0030/latest/whole.html |
| MBIE 指引 | *Retention Money Guidance for the Construction Contracts Act 2002*，依 CCA s 18M(b) 发布 | 2023 年 8 月首版，2024 年 12 月再版 | https://www.building.govt.nz/assets/Uploads/projects-and-consents/retention-money-guidance-for-construction-contracts-act-2002.pdf |
| MBIE 网页 | Retention money requirements（最后更新 2024-02-26） | | https://www.building.govt.nz/projects-and-consents/why-contracts-are-valuable/construction-contracts-act-2002/retention-money |
| MBIE 网页 | Retention money offences and penalties（最后更新 2024-02-27） | | https://www.building.govt.nz/projects-and-consents/why-contracts-are-valuable/construction-contracts-act-2002/retention-money-offences-and-penalties |
| MBIE 网页 | Construction Contracts Act 2002 总览页 | | https://www.building.govt.nz/projects-and-consents/why-contracts-are-valuable/construction-contracts-act-2002 |
| MBIE 网页 | Previous amendments（最后更新 2024-03-01） | | https://www.building.govt.nz/projects-and-consents/why-contracts-are-valuable/construction-contracts-act-2002/previous-amendments |

下文的条款链接都指向 CCA 现行版本的锚点，格式为 `https://www.legislation.govt.nz/act/public/2002/46/en/latest/#<锚点>`。

---

## 1. 结论摘要

1. **该法覆盖的是一部分 Job，不是全部。** 一般维修、持牌电工和持牌水管工的 Job 通常属于 s 6 所称的 "construction work"，因此构成 "construction contract"。送货、搬家式搬运，以及单纯的日常清洁或外墙清洗，通常不属于 construction work。s 6(1)(e) 只覆盖在建造、改建、维修等过程中进行的清洁。
2. **Retention 规则（Subpart 2A）只适用于 "commercial construction contract"**（s 18B(1)、(5)），即任何一方都不是该处所 "residential occupier" 的合同（s 5）。自住业主发布的 Job 不适用。物业公司、建材商、不自住的个人房东发布的 construction 类 Job 适用。
3. **目前没有金额门槛。** s 18B(4)(b) 允许用 regulations 规定 de minimis 金额，但目前没有任何 regulations 规定过。MBIE 指引明确说规则"适用于商业建筑合同中扣留的所有 retention money"。"2017 年起门槛变化""2023 年取消门槛"这两个说法在一手来源中都找不到依据（见 2.3）。
4. **法定的 party A 是合同一方，而合同双方只有 Requester 和 Worker。** 在代理模式下，承担 party A 义务和刑事责任的是 Requester，平台只是代为持有。平台按现在的设想把 Retention 放在自己名下的账户或支付服务商余额里，按 s 18E 看不是合规账户。这会让 Requester（及其董事）面临 s 18DA 的罪名，平台也有作为信托财产处理人的衡平法风险。
5. **适用时的核心要求**：Retention 依法成为信托财产（s 18C）；必须尽快存入新西兰 registered bank 的专用账户，或改用 complying instrument（s 18D、18E、18FB）；不得混同，不得作营运资金；按每个 party B、每份合同分别记账（s 18E(4)–(6)、18FC）；扣留后尽快报告，之后至少每 3 个月报告一次（s 18FD）；利息归 party A（s 18D(5)）；Retention 的管理费不得转嫁给 Worker（s 18I(1)(c)）。违反 s 18D 的，party A 最高罚 $200,000，每名董事最高罚 $50,000（s 18DA）。
6. **不能 contracting out。** s 12 和 s 18I(2) 规定，以规避本 Subpart 为目的的条款无效；把 Retention 改称"尾款""延期付款"也会被 s 18B(5) 认定为 retention money。合法的做法是在适用范围内**不扣 Retention**（s 18B(4)(a)），或者换用其他担保方式，但这类方案要经律师审查 s 18I(2) 的反规避风险。

---

## 2. 适用范围

### 2.1 什么是 "construction contract" 和 "construction work"

- "construction contract" 指 "a contract for carrying out construction work"，包括其变更（s 5，[链接](https://www.legislation.govt.nz/act/public/2002/46/en/latest/#DLM163070)）。
- 该法适用于在新西兰进行 construction work 的所有 construction contract，**不论书面、口头或部分书面部分口头**（s 9(a)、(c)，[链接](https://www.legislation.govt.nz/act/public/2002/46/en/latest/#DLM163265)）。条文中**没有合同金额下限**。
- "construction work" 的定义见 s 6（[链接](https://www.legislation.govt.nz/act/public/2002/46/en/latest/#DLM163241)），与本平台相关的部分：
  - s 6(1)(a)：对构成土地一部分的 building 或 structure 进行的 "construction, erection, installation, carrying out, alteration, **repair**, restoration, renewal, **maintenance**, extension, demolition, **removal, or dismantling**"；
  - s 6(1)(c)：在建筑物内安装构成土地一部分的 fittings，"including heating, lighting, air conditioning, ventilation, **power supply, drainage, sanitation, water supply** or fire protection, security, and communications systems"；
  - s 6(1)(d)：对 (c) 所列系统的 "alteration, **repair, maintenance**, extension, demolition, or dismantling"；
  - s 6(1)(e)：建筑物内外的 cleaning，**"so far as it is carried out in the course of their construction, erection, alteration, repair, restoration, or extension"**；
  - s 6(1)(f)：构成 (a)–(d) 工作 integral part、或为其做准备、或使其完成的作业（如 site clearance、脚手架、site restoration）；
  - s 6(1)(g)：建筑物内外表面的 painting or decorating。
- 排除情形（s 11，[链接](https://www.legislation.govt.nz/act/public/2002/46/en/latest/#DLM163267)）：
  - s 11(a)：以雇员身份进行的工作。本平台的 Worker 是独立承包人（见 ADR 0003）；如果被认定为雇员，就不适用该法。
  - s 11(b)(iv)：合同中为楼宇 "operation or management" 提供服务，且该服务 "are not, and do not relate to, construction work" 的部分。

### 2.2 按 Category 判断

| Category | 是否属于 construction work | 依据 | 确定性 |
|---|---|---|---|
| 一般维修（修门窗、墙面、屋顶、地板、围栏、棚屋等固定于土地的结构） | **是** | s 6(1)(a) "repair… maintenance"；涂刷还可依 s 6(1)(g)；住宅附属的 fence、shed、garage 见 s 5 "dwellinghouse" 定义 | 高。但修理**不构成土地一部分**的物品（如家具、可移动电器）不属于 construction work，需要逐单判断 |
| 持牌电工 | **通常是** | s 6(1)(c)、(d)："power supply""lighting" 系统的安装、维修、保养 | 高（限于建筑物内构成土地一部分的电气系统）。修理插电式电器很可能不属于 |
| 持牌水管工 | **通常是** | s 6(1)(c)、(d)："drainage, sanitation, water supply"；室外管网见 s 6(1)(b)(ii)、(iii) | 高（同上） |
| 清洗：施工中或施工后的清洁（如装修完工清洁、维修附带清洁） | **是** | s 6(1)(e)（"in the course of… construction… alteration, repair…"）；可能还有 s 6(1)(f)（"for rendering complete"） | 中高 |
| 清洗：单独的日常清洁、外墙清洗（软洗、高压洗），不附带维修或施工 | **很可能不是** | s 6(1)(e) 只覆盖在施工过程中进行的清洁；为楼宇 operation 或 management 提供的服务另受 s 11(b)(iv) 排除 | **需要律师确认**：有一种论点认为外墙清洗属于 s 6(1)(a) 的 "maintenance"。本次未核实到相关判例 |
| 清洗：涂刷前的外墙清洗（作为涂刷 Job 的一部分） | **可能是** | s 6(1)(g) 涂刷本身属于 construction work。但 s 6(1)(f) 的"准备性作业"只引用 (a)–(d)，不包括 (g) | 需要律师确认 |
| 送货（建材商送货上门、送到工地） | **通常不是** | s 6 没有列出单纯的运输或交付；s 6(1)(f) 只覆盖构成 (a)–(d) 工作 integral part 或为其做准备的作业 | 中。如果送货附带安装，可能整体构成 construction work。未核实到相关判例 |
| 搬运（搬家、搬家具、清运杂物） | **通常不是** | 不在 s 6 列举范围内。但拆除或移走构成土地一部分的结构（如拆旧棚屋）属于 s 6(1)(a) 的 "removal… dismantling" | 中，需要逐单判断 |

> 平台的 Retention 只针对维修、清洗和持牌类 Job，送货和搬运本来就不扣。所以真正要判断的是：**维修类、持牌类、以及部分清洗类 Job**。

### 2.3 Subpart 2A（retention money）的适用范围

**(a) 只适用于 commercial construction contract**

- s 18B(1)：本 Subpart 适用于 "a **commercial construction contract** [that] allows one party to the contract (party A) to withhold payment of an amount… that would otherwise be payable to another party (party B) as security for the performance of party B's obligations under the contract"。s 18B(5)：合同没有约定、但实际以担保为目的扣款的，同样适用。（[s 18B](https://www.legislation.govt.nz/act/public/2002/46/en/latest/#DLM7202406)）
- s 5 定义（[链接](https://www.legislation.govt.nz/act/public/2002/46/en/latest/#DLM163070)）：
  - **commercial construction contract**："a contract for carrying out construction work in which **none of the parties is a residential occupier** of the premises that are the subject of the contract"；
  - **residential occupier**："an **individual** who is occupying, or intends to occupy, the premises that are the subject of a construction contract wholly or mainly as a dwellinghouse"；
  - **dwellinghouse**：作为住宅使用的建筑物，包括其附属的 fence、gate、path、garage、shed 等。
- MBIE 的表述一致：新规"apply only to new commercial contracts… They do not apply to construction contracts with homeowners/residential occupiers"（MBIE 总览页）；指引第 5 页写明 "this guidance does not apply to construction contracts with a residential occupier"。
- 补充：2015 年修正案废除了 s 10 和 "residential construction contract" 定义（2015 修正案 s 8、s 5(1)），从此住宅合同也适用该法的付款和裁决部分。但 **retention 部分仍限于 commercial**。

**(b) 金额门槛（de minimis）**

| 时点 | 条文 | 是否实际规定了金额 |
|---|---|---|
| 2015 修正案原文（s 18 插入，2017-03-31 生效） | 原 s 18B："This subpart applies to commercial construction contracts where the amount of retention money is more than the de minimis amount. (2) Regulations may prescribe the de minimis amount" | 在 legislation.govt.nz 上**没有找到任何规定该金额的 regulations** |
| 2017 修正案 Part 4 (ss 145–155) | 改动了 s 11A(3)、18C、18D（引入 complying instrument）、18E、18F、18FA–18FC、18G、18H、18I；**没有改动 s 18B 的门槛** | — |
| 2023 修正案 s 4（现行 s 18B(4)(b)） | 总 retainable amount "is less than the de minimis amount prescribed in regulations" 的，不构成 retention money | **没有取消门槛机制**，规章授权仍在；但目前仍没有 regulations 规定金额 |

- Construction Contracts Regulations 2003（最新 reprint as at 1 December 2015）只有 regs 1–10，内容是付款请求、裁决通知、送达等，**没有任何 retention 条款**：没有 de minimis，没有 s 18G 利率，没有 s 18E(3)(b)(vii) 规定的账户持有人类别，也没有 s 18FB 规定的 instrument 发行人。
- MBIE 指引第 7 页原文："the retention regime does not currently set a de minimis amount. This means the retention money regime applies to **all retention money withheld under commercial construction contracts**." 第 15 页也说 s 18G 利率 "until the regulations have been made"，可见利率规章同样不存在。
- **结论**：按调研日的一手来源，**不存在金额门槛**，平台一单几十元的 Retention 也落在规则范围内。题目中"2017 年起门槛变化""2023 年取消门槛"的说法**未核实，一手来源中找不到依据**。如果有其他资料提到某个具体金额（例如政策讨论阶段的数字），那不属于已生效的法律。

**(c) 生效日期与过渡**

- Subpart 2A 由 2015 修正案 s 18 插入，依该法 s 2(2) **于 2017-03-31 生效**。
- s 11A(3)（[链接](https://www.legislation.govt.nz/act/public/2002/46/en/latest/#DLM6675838)，由 2017 修正案 s 146 插入）：2017-03-31 之前订立的合同不适用，除非续期或双方约定适用。
- 2023 修正案于 2023-04-05 获 Royal assent，依其 s 2 在 assent 后 6 个月生效，即 **2023-10-05**。CCA Schedule 1 cl 1（经 s 11B）：修订后的规则适用于 2023-10-05 之后订立或续期的 commercial construction contract；此前的合同继续适用旧法。但 ss 18J–18L（接管、清算）适用于 2023-10-05 之后开始的接管或清算程序，不论合同何时订立。
- 本平台的 Job 都是新合同，**适用 2023 修订后的现行版本**。
- 截至调研日，legislation.govt.nz 上 CCA 的最新版本仍是 5 October 2023，**没有发现之后生效的修订**。在 beehive.govt.nz、mbie.govt.nz、legislation.govt.nz 上也没有检索到正在推进的 retention 相关修正法案。这一点建议上线前再查一次。

### 2.4 按 Requester 类型 × Category 的适用表

前提：Job 属于 construction work（见 2.2），且平台按现行规则在 Acceptance 后扣 10% 作为质保担保（这符合 s 18B(1)/(5) 中 "as security for the performance of party B's obligations"）。

| Requester 类型 | 维修类 | 持牌电工 / 水管工 | 清洗（附带施工） | 清洗（单独外墙或日常） | 送货 / 搬运 |
|---|---|---|---|---|---|
| 个人业主，自住（residential occupier） | 属于 CCA，**不适用 Subpart 2A** | 同左 | 同左 | 很可能不属于 CCA | 不属于 CCA |
| 个人业主，**打算入住**（如在建或待入住的房子） | 同上，**不适用**（定义包括 "intends to occupy"） | 同左 | 同左 | 同上 | 同上 |
| 个人业主，**出租房或投资房，自己不住** | **适用** | **适用** | **适用** | 很可能不属于 CCA，因此不适用 | 不适用 |
| 物业公司（为业主或租户下单） | **通常适用**（见下方说明） | **通常适用** | **通常适用** | 很可能不适用 | 不适用 |
| 建材商 | **适用**（如果下的是 construction work 单） | **适用** | **适用** | 很可能不适用 | 不适用 |
| 公司、Body corporate 等其他非自然人 | **适用**（residential occupier 只能是 individual） | **适用** | **适用** | 很可能不适用 | 不适用 |

说明：
- 判断标准是"**合同的任何一方**是否为该处所的 residential occupier"（s 5）。物业公司为出租房下单时，租户虽然住在里面，但通常**不是合同一方**，所以合同仍是 commercial。但如果物业公司实际上是以**业主代理人**身份下单，合同一方是业主本人，就要看业主是否自住。这取决于物业公司与业主之间的授权安排，属于事实认定（见第 7 节）。
- 混合用途（如住宅兼店铺）要看 "wholly or mainly as a dwellinghouse"，属于事实认定。
- 平台目前**无法**从 Requester 类型直接推出是否适用，必须在发单时收集"是否为本人自住或拟自住处所"这一事实。

---

## 3. 谁是 "party A"：平台作为代理时的义务归属

### 3.1 法条

- s 18B(1)：party A 是 "**one party to the contract**"，即合同允许其扣留款项的一方。s 18B(5)：实际扣款的 "one party to a commercial construction contract"。（[s 18B](https://www.legislation.govt.nz/act/public/2002/46/en/latest/#DLM7202406)）
- s 18C(1)：retention money "is trust property, held on trust **by party A for party B**"；s 18C(4)(c)："all of the rules of the common law and equity relating to trusts apply to the trust, party A as trustee, the retention money as trust property, **and any other person dealing with the trust property**"。（[s 18C](https://www.legislation.govt.nz/act/public/2002/46/en/latest/#DLM7202407)）
- s 18E(2)(a)：合规银行账户的 "account holder is **party A in their capacity as trustee**"；或者依 s 18E(3)，由法定类别的专业机构持有。（[s 18E](https://www.legislation.govt.nz/act/public/2002/46/en/latest/#DLM7202409)）
- MBIE 指引第 9–10 页：party A 是 "The payer who withholds retention money"。第 19 页："Note: **Third-party escrow agents may fall under this**. However, this is by a case-by-case basis. For example, if money is in escrow and is being held as security for performance, it would be treated as retention money."

### 3.2 分析

1. **按 ADR 0003 的设计，合同在 Requester 与 Worker 之间成立，平台不是合同一方。** 依 s 18B，party A 只能是合同一方。合同中允许扣留 Retention 的权利实际上属于 Requester（付款方），所以**法定的 party A 是 Requester，party B 是 Worker**。平台以 Requester 代理人的身份代为扣留和持有，并不改变 party A 是谁。
2. **后果一：义务和刑责落在 Requester 身上。** 一旦适用，物业公司、建材商、出租房东都会成为 party A，要承担第 4 节的所有义务。如果是公司，其董事还有个人刑责（s 18DA(1)(b)）。Requester 通常不知道这些义务，也无法亲自履行。平台必须在产品和合同层面替 Requester 完成合规，或者明确告知风险。
3. **后果二：平台现行的托管方式很可能不合规。** s 18E(2) 要求账户持有人是 party A（即 Requester）本人，并以受托人身份持有；s 18E(3) 只允许律师或律所、Public Trust、trustee company、chartered accountant、持牌审计师或审计所等持有（另有 regulations 规定的类别，目前没有）。**平台公司本身不在 s 18E(3) 的名单里**，以平台名义开立的账户无法满足 s 18E(2)(a)。所以 Retention 留在平台账户或支付服务商余额里时，Requester 作为 party A 违反了 s 18D(1)/(2)，构成 s 18DA 的罪名。
4. **后果三：平台自己的风险。**
   - **衡平法责任**：依 s 18C(4)(c)，平台是"dealing with the trust property"的人。如果平台把 Retention 混同、挪用，或在破产时被当作平台资产，可能承担 knowing receipt 或 dishonest assistance 一类的衡平法责任。具体构成要件超出本次一手来源范围，**未核实**。
   - **被认定为 party A 的风险**：如果平台条款、资金流或实际行为表明平台才是"扣留款项、决定何时放款"的一方（例如平台以自己名义与 Worker 结算、自行决定是否放款），平台可能被认定为合同一方或实质上的 party A。MBIE 也提示 escrow agent "may fall under this… case-by-case"。这与平台作为代理的定位直接相关，**需要律师确认**。
   - **s 18O、18Q**：MBIE 的 chief executive 可以要求"**any person**"提供信息（s 18N），平台作为持有资金的一方很可能被要求提供信息。拒不提供或提供虚假信息的，法人最高罚 $200,000（s 18O(2)(b)(ii)、(4)(b)(ii)）。
5. **Acceptance 前托管的全款（Secured Amount）是否属于 retention money？** Retention money 是"本应支付给 party B 而被扣留、用作履约担保"的金额（s 18B(1)）。Acceptance 前合同约定的付款义务尚未到期（s 14 允许约定单次付款及付款日），所以这笔钱**原则上不是 retention money**。但如果 Acceptance 被无理拖延、实际上起到了担保作用，可能引发 s 18B(5) 的争议，**需要律师确认**。

---

## 4. 适用时必须满足的要求（现行版本）

| # | 要求 | 条款 | 链接 |
|---|---|---|---|
| 1 | 扣留的金额**依法自动成为信托财产**，由 party A 为 party B 持有。何时成为 retention money：合同允许扣留之时（s 18B(2)），不论是否实际扣款、是否存入账户、是否算出金额（s 18B(3)）。每个 party B 各成立一个独立信托（s 18C(4)(a)） | s 18B(2)–(3)、s 18C | [18B](https://www.legislation.govt.nz/act/public/2002/46/en/latest/#DLM7202406)、[18C](https://www.legislation.govt.nz/act/public/2002/46/en/latest/#DLM7202407) |
| 2 | 信托终止的情形只有四种：付给 party B；party B **书面**放弃；依合同用于修补 party B 的缺陷，且**至少提前 10 个工作日书面通知**意图和缺陷详情；或以其他方式不再应付给 party B | s 18C(3) | [18C](https://www.legislation.govt.nz/act/public/2002/46/en/latest/#DLM7202407) |
| 3 | **尽快**（as soon as practicable）存入合规银行账户，并一直保存到信托终止；或者在等额范围内改用 complying instrument | s 18D(1)–(3) | [18D](https://www.legislation.govt.nz/act/public/2002/46/en/latest/#DLM7202408) |
| 4 | **合规银行账户**：开在新西兰的 registered bank（s 18E(1)(a)），并且满足以下两种之一：(i) 账户持有人是 party A（以受托人身份），账户**只用于**存放 retention money 及其利息，并**已告知银行**这是依该法以信托方式持有的 retention money（s 18E(2)）；或 (ii) 由 s 18E(3) 所列专业机构持有其通常用于信托资金的账户，且 party A 已告知持有人 | s 18E | [18E](https://www.legislation.govt.nz/act/public/2002/46/en/latest/#DLM7202409) |
| 5 | **允许多个 party B、多份合同共用一个账户**（s 18E(2)(b)(ii)、(iii)），但必须按每个 party B、每份合同**分别建立 ledger record**，每笔出入账都要记入对应 ledger（s 18E(4)–(6)）。ledger 不清时，提款和存款按比例分摊（s 18EA） | s 18E(4)–(6)、s 18EA | [18E](https://www.legislation.govt.nz/act/public/2002/46/en/latest/#DLM7202409)、[18EA](https://www.legislation.govt.nz/act/public/2002/46/en/latest/#LMS915601) |
| 6 | **不得混同，不得作营运资金**。MBIE 的说法是："keeping retention money held on trust, without mixing it with other money or assets"；"cannot be used by party A as working capital or cashflow"（MBIE 网页及指引第 12 页）。法条依据是 s 18D(2) 和 s 18E(2)(b) 的 "used solely" | s 18D、s 18E(2)(b) | 同上 |
| 7 | **Complying instrument（替代存款的方式）**：发行人必须是 licensed insurer、registered bank，或 regulations 规定的非关联人（目前没有规定）；以 party B 为受益人或背书 party B 的权益（可以覆盖一类 party B）；party A 到期不付时，由发行人付款，party B 可以直接执行；**保费必须由 party A 全额付清**并保持有效 | s 18FB | [18FB](https://www.legislation.govt.nz/act/public/2002/46/en/latest/#DLM7202443) |
| 8 | **账目与记录**：记录所有账户（或 instrument）、对应合同、每笔出入账、是否为多个 party B 共用；记录必须与金额和情况相称；party B 可以**随时免费查阅** | s 18FC | [18FC](https://www.legislation.govt.nz/act/public/2002/46/en/latest/#DLM7202449) |
| 9 | **报告义务**：(a) 金额成为 retention money 后**尽快**报告；(b) 此后**至少每 3 个月**报告一次，直到信托终止。报告内容：每笔扣留的金额、所属合同和日期；每份合同的总额；账户信息（银行、分行、账户名；如果是专业机构持有，写明持有人名称和类别）；为该 party B 持有的余额；ledger 名称和余额；instrument 信息；"party B 可以查阅账目"的声明。**不得提供虚假或误导信息** | s 18FD | [18FD](https://www.legislation.govt.nz/act/public/2002/46/en/latest/#LMS915643) |
| 10 | **利息归属**：retention money 产生的利息**不属于** retention money，归 party A 所有，除非合同另有约定或适用 s 18G。利息可以留在同一个专用账户中（s 18E(2)(b)） | s 18D(5) | [18D](https://www.legislation.govt.nz/act/public/2002/46/en/latest/#DLM7202408) |
| 11 | **逾期付款利息**：retention money 到期未付的，从到期日起向 party B 计息，利率按 regulations 规定的利率或合同约定的更高利率。regulations 目前没有规定利率，MBIE 指引第 15 页说，在规章出台前以合同利率为准 | s 18G | [18G](https://www.legislation.govt.nz/act/public/2002/46/en/latest/#DLM7202411) |
| 12 | **可投资范围**：现行条文**没有**任何投资授权。2015 年原 s 18F 允许依 Trustee Act 1956 投资，2023 修正案 s 4 已将其整体替换删除。现行 s 18D(2) 要求一直保存在合规银行账户中，因此**不能投资于银行账户以外的资产**。合规账户下开定期存款是否算"bank account"，**未核实，需要律师确认** | s 18D(2)；2023 修正案 s 4 | 同上 |
| 13 | **禁止条款**：放款不得以 party B 履约以外的任何条件为前提；放款日不得晚于 party B 按约定标准完成全部义务之日；**不得要求 party B 承担** retention money、账户或 instrument 的**管理费用**（s 18I(1)(c)，MBIE 指引第 26 页明确说相关成本不能转嫁给 party B） | s 18I(1) | [18I](https://www.legislation.govt.nz/act/public/2002/46/en/latest/#DLM7202413) |
| 14 | **保护**：retention money 不能用于清偿 party A 其他债权人的债务，也不能被他们强制执行。party A 进入接管或清算后，由接管人或清算人接任受托人，并在 10 个工作日内通知 party B | s 18FA、18J–18L | [18FA](https://www.legislation.govt.nz/act/public/2002/46/en/latest/#DLM7202441)、[18J](https://www.legislation.govt.nz/act/public/2002/46/en/latest/#LMS915652) |
| 15 | **监管**：MBIE chief executive 负责监督和执法，可以要求任何人提供信息，可以申请搜查令 | s 18M–18Q | [18M](https://www.legislation.govt.nz/act/public/2002/46/en/latest/#LMS915751)、[18N](https://www.legislation.govt.nz/act/public/2002/46/en/latest/#LMS915753) |

### 4.1 罚则（2023 修正案新增，2023-10-05 起）

| 罪名 | 条款 | 最高罚款 | 抗辩 |
|---|---|---|---|
| 未按 s 18D 存放或使用 retention money（未存入合规账户、未提供 complying instrument、挪用、未提前 10 个工作日通知就动用） | s 18DA(1) | party A **$200,000 / 每项罪**；party A 为法人的，**每名董事 $50,000 / 每项罪** | 已采取一切合理步骤（s 18DA(2)）；善意并合理相信动用属于 s 18C(3)(c) 允许的情形（s 18DA(3)） |
| 未按 s 18FC 保存账目记录 | s 18FC(6) | $50,000 / 每项罪 | 条文未规定特别抗辩 |
| 未按 s 18FD 报告，或提供虚假、误导信息 | s 18FD(7) | $50,000 / 每项罪 | 条文未规定特别抗辩 |
| 故意不按 MBIE 通知提供信息，或明知虚假仍提供 | s 18O | 个人 $50,000；法人 $200,000 | — |
| 故意妨碍 MBIE 行使权力 | s 18Q | 个人 $50,000；法人 $200,000 | — |

链接：[18DA](https://www.legislation.govt.nz/act/public/2002/46/en/latest/#LMS915596)、[18FC](https://www.legislation.govt.nz/act/public/2002/46/en/latest/#DLM7202449)、[18FD](https://www.legislation.govt.nz/act/public/2002/46/en/latest/#LMS915643)、[18O](https://www.legislation.govt.nz/act/public/2002/46/en/latest/#LMS915755)、[18Q](https://www.legislation.govt.nz/act/public/2002/46/en/latest/#LMS915770)。MBIE 罚则页和指引第 16 页的罚则表与条文一致。

### 4.2 MBIE 指引中超出条文字面的要求

- MBIE 网页和指引建议"providing each subcontractor with a report **after each transaction**"（指引第 28–29 页的 "Retention money transaction report"）。**条文字面**（s 18FD(1)）只要求"成为 retention money 后尽快报告"加"至少每 3 个月报告一次"。按每笔交易报告是 MBIE 的建议做法。平台用自动化很容易做到，建议照做。
- MBIE 认为合同中的 defects liability period 可以作为放款条件（网页 "When retention money is paid out"；指引第 18 页的示例条款是"完工后付一半，3 个月 defects period 结束后付另一半"）。这支持平台 30 天、90 天质保期的设计。但 MBIE 指引（2024-12 版）也引用了 *Stevensons Structural Engineers 1978 Ltd v McMillan & Lockwood (PN) Ltd* [2024] NZHC 2415：把放款与 party B 无法控制的事项（总包项目的实际完工）挂钩，违反了该法。本次**未取得判决原文**，具体推理未核实。
- MBIE 指引第 13 页：该法没有规定 retention 是否含 GST，应在合同中写明。这与平台的 buyer-created tax invoice 设计相关。

---

## 5. 对资金托管方式的影响

适用范围内（commercial 且属于 construction work 的 Job）：

| 托管方式 | 是否合规 | 依据 |
|---|---|---|
| Retention 留在平台的支付服务商（如卡组织收单方、钱包类 PSP）余额里 | **不合规** | s 18E(1)(a) 要求是"bank account… at a **registered bank** in New Zealand"。"registered bank" 依 s 18A 指向 Banking (Prudential Supervision) Act 1989 s 2(1)；PSP 余额不是 registered bank 的账户。持有人也不符合 s 18E(2)(a)、(3)(b) |
| 平台在新西兰 registered bank 开立的普通运营账户，或与平台自有资金混同的"客户资金账户" | **不合规** | 违反 s 18E(2)(b) "used solely" 和 s 18E(2)(a)（持有人必须是 party A）；也违反 MBIE 的"不得混同"要求 |
| 平台以自己名义在 registered bank 开立的专用 retention 账户 | **很可能仍不合规**（平台不是 party A，除非平台被认定为合同一方） | s 18E(2)(a) 要求持有人为 "party A in their capacity as trustee"；平台不在 s 18E(3) 的名单中 |
| 由 s 18E(3) 所列机构（律所 trust account、Public Trust、trustee company、chartered accountant、持牌审计师）持有的信托账户，平台只做操作和对账，每个 Requester（party A）都已告知持有人 | **条文上可行** | s 18E(3)；多个 party B 和多份合同共用账户的，需要分 ledger（s 18E(4)–(6)）。实操上要确认该机构愿意接受这种模式、"party A informs the account holder" 能否通过平台批量完成，**需要律师确认** |
| 每个 Requester 以自己名义开专用账户 | 条文上可行，但对个人房东、小商户不现实 | s 18E(2) |
| Complying instrument（银行保函、保证保险） | 条文上可行；**保费必须由 party A 付清**（s 18FB(4)），不能转嫁给 Worker（s 18I(1)(c)）；平台出资投保是否等于 "fully paid by party A"，需要律师确认 | s 18D(3)、s 18FB |
| 平台被重构为合同一方（总包或主体模式），由平台作为 party A 用自己名下的专用 retention 账户（可汇集所有 Worker，分 ledger） | 条文上最直接 | s 18E(2)(b)(iii)。但这**推翻了 ADR 0003 的代理定位**，会带来 GST、雇主风险、质量责任等其他后果 |
| 在适用范围内不扣 Retention，Acceptance 时全额放款 | 不触发 Subpart 2A | s 18B(4)(a)；MBIE："It is not a legal requirement to withhold retention money"（MBIE 网页）。这需要修改 ADR 0002 中针对这部分 Job 的设计 |

其他影响：
- **"尽快"存入**：retention money 在合同允许扣留时产生，对平台来说就是 Acceptance 放款那一刻。所以资金流应在 Acceptance 时把 10% 直接划入合规账户，不应先在 PSP 余额里停留很久（s 18D(1)）。
- **放款流程**：质保期内 Requester 投诉要动用 Retention 修补的，必须由合同允许，并且**至少提前 10 个工作日书面通知 Worker**，写明意图和缺陷详情（s 18C(3)(c)）。否则不能把 Retention 扣给 Requester 或第三方。
- **费用**：平台向 Worker 收取的 Service Fee 中，**不能包含 Retention 管理成本**（s 18I(1)(c)），定价和条款表述要避免被认定为转嫁管理费。
- **利息**：账户利息依 s 18D(5) 归 party A（Requester）所有，除非合同另行约定。平台如果想保留利息或用利息抵成本，需要在 Requester 与 Worker 的合同中明确约定，且不得违反 s 18I。**需要律师确认**。

---

## 6. 能否通过合同排除适用（contracting out）

- s 12（[链接](https://www.legislation.govt.nz/act/public/2002/46/en/latest/#DLM163269)）："This Act has effect despite any provision to the contrary in any agreement or contract."
- s 18I(2)（[链接](https://www.legislation.govt.nz/act/public/2002/46/en/latest/#DLM7202413)）："Any provision in a construction contract is void if the purpose, or one of the purposes, of the provision is to avoid the application of any of the provisions of this subpart."
- s 18I(1)：上文第 4 节第 13 项所列条款无效；s 13(2)(ca) 还把 s 18I(1)(a) 类条款列为无效的 conditional payment provision（[s 13](https://www.legislation.govt.nz/act/public/2002/46/en/latest/#DLM163272)）。
- s 18B(5)、(6)：即使合同不叫"retention"，只要实际以履约担保为目的扣款，就是 retention money。MBIE 指引第 19 页的例子：合同写着"剩余 5%，not as a retention，完工 3 个月后支付"，MBIE 仍认定为 retention money。
- s 18B(3)：即使 party A 没有遵守 s 18D、没有实际扣款，也不影响扣留款构成 retention money。
- MBIE 指引第 15 页："The Act prevents parties agreeing in their contract that they will not comply with the retention regime when retention money is withheld."

**结论**：Requester 与 Worker 之间、或平台条款中**无法约定排除** Subpart 2A，改名也无效。合法且不属于 contracting out 的路径只有：
1. Job 本身不是 construction contract（见 2.2）；
2. 合同一方是 residential occupier（见 2.3）；
3. **不扣留**，即 s 18B(4)(a) "party A chooses not to retain the amount and has paid it to party B"；
4. 质保改用**不从 Worker 应得款中扣留**的机制（例如平台自担的质保基金、保险、Worker 信用分）。这类安排如果实质上仍以 Worker 的款项作担保，或者以规避 Subpart 2A 为目的之一，可能被 s 18I(2) 认定无效，**需要律师确认**。

---

## 7. 需要律师确认

以下判断依赖事实认定或法律解释，上线前必须由新西兰律师确认：

1. **外墙清洗、日常清洁是否属于 construction work**：s 6(1)(e) 只覆盖施工过程中的清洁；但 s 6(1)(a) 的 "maintenance" 是否涵盖定期外墙清洗，属于法律解释问题。涂刷前清洗能否借 s 6(1)(f) 或 (g) 纳入，也需要确认。
2. **送货、搬运在什么情况下会落入 s 6**：例如送货附带安装、拆除并移走构筑物、清运施工垃圾（s 6(1)(f)(i) site clearance？）。
3. **维修类 Job 中"构成土地一部分"的界线**：哪些属于固定装置（fittings forming part of land），哪些属于动产维修。
4. **residential occupier 的事实认定**：如何认定"intends to occupy"、混合用途处所、物业公司代业主下单时的真正合同方、租户下单（租户本人是否算 residential occupier，取决于其是否为合同一方且居住于该处所）。平台需要什么样的声明或证据才能合理依赖。
5. **代理模式下谁是 party A**：平台条款、资金流和放款决定权的实际安排，是否会让平台被认定为合同一方或实质上的 party A（对照 MBIE 关于 escrow agent "case-by-case" 的说法）。
6. **平台作为代理持有信托财产时的责任**：依 s 18C(4)(c) 适用的普通法和衡平法规则下，平台的 knowing receipt 或 dishonest assistance 风险，以及平台破产时该资金的地位。
7. **s 18E(3) 专业机构托管方案**：平台批量代表众多 Requester 完成 "party A informs the account holder" 是否有效；一个专业机构账户能否同时作为多个 party A 的 retention 账户（条文写的是"held by party A… for 2 or more persons"，似乎预设单一 party A）。
8. **Complying instrument 的保费由平台支付**，是否满足 s 18FB(4) 要求的 "fully paid by party A"；平台是否会被视为 party A 的 associate（s 7、s 18FB(2)(c)）。
9. **质保期放款条件是否触犯 s 18I(1)(a)/(b)**：以"Requester 点击 Acceptance"或"质保期内无投诉"作为放款条件，是否构成"以 party B 履约以外的事项为条件"；*Stevensons* [2024] NZHC 2415 的影响（本次未取得判决原文）。
10. **Acceptance 前托管的全款（Secured Amount）**是否可能被视为 s 18B(5) 意义上的担保扣留，例如 Acceptance 被无理拖延时。
11. **利息归属**：平台能否通过合同把利息约定归平台，或用来抵减成本，而不违反 s 18D(5)、s 18I(1)(c)。
12. **定期存款等形式**是否仍算 s 18E 的 "bank account"（现行法已删除投资授权）。
13. **Service Fee 的构成**是否会被认定为向 Worker 转嫁 retention 管理费用（s 18I(1)(c)）。
14. **改用不扣留的质保方案**（平台质保基金、保险等）是否会被 s 18I(2) 的反规避条款击穿。
15. **Retention 含不含 GST**，以及与 buyer-created tax invoice 的衔接（MBIE 指引第 13 页建议在合同中写明，并咨询 IRD 指引）。

---

## 8. 未核实事项

- **2017 年起门槛变化、2023 年取消门槛**：一手来源中**没有找到依据**。现有条文和 MBIE 指引都显示，de minimis 一直由 regulations 规定，但从未实际规定（见 2.3(b)）。
- **法院判决原文**：没有取得任何判决原文，包括 MBIE 引用的 *Stevensons Structural Engineers 1978 Ltd v McMillan & Lockwood (PN) Ltd* [2024] NZHC 2415，以及关于 s 6 中清洁、运输是否属于 construction work 的判例。本文对 s 6 的分析只基于法条文字。
- **2023-10-05 之后的修订或待审法案**：没有检索到。上线前应在 legislation.govt.nz 再确认 CCA 是否有新版本。
- **"bank account" 是否包括定期存款或子账户**：未核实。
- **平台作为信托财产处理人的衡平法责任要件**：超出本次一手来源范围，未核实。
