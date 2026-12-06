# 支付托管调研：能否托管 90 天以上（对应 issue #2）

- 调研日期：2026-12-06
- 范围：Stripe Connect（新西兰）、Adyen for Platforms、Airwallex（Platform APIs / Connected Accounts）、PayPal Multiparty；新西兰 AML/CFT、FSP 注册、Construction Contracts Act 中的 retention 信托规则。
- 来源规则：只引用服务商官方文档、官方定价页、新西兰政府网站和法律原文。每条结论后面附来源链接。没有核实到的内容写"未核实"。
- 本文不构成法律意见。涉及合规的结论都需要律师或监管机构确认，见"待人工确认的事项"。

## TL;DR

1. **所有候选方案都没有公开承诺 90 天以上的托管。** Stripe 在新西兰的上限是 90 天，与持牌类 Retention 的 90 天质保期相等，没有余量。再加上从付款到 Acceptance 之间的施工时间和 72 小时等待，总托管时长一定超过 90 天。Adyen、Airwallex、PayPal 都没有公开适用的上限，或者上限更短（PayPal 的 delayed disbursement 是 28 天）。
2. **卡授权（auth/capture）不能用来托管。** Stripe 的标准授权有效期是 7 天，extended authorization 最长约 30 天。PayPal 授权有效期是 29 天。都远远短于 30 或 90 天的质保期。
3. **推荐的混合方案：**
   - 收款、Acceptance 后打款、维修和清洗类的 30 天 Retention，都走 **Stripe Connect 的 separate charges and transfers**，由平台作为 settlement merchant，不使用 `on_behalf_of`。
   - 持牌类的 90 天 Retention 在 Acceptance 时**移出 Stripe，存入平台在新西兰注册银行开设的专用信托账户**，期满后通过银行 direct credit 打给 Worker。
   - 前提是平台完成 FSP 注册（并在需要时加入争议解决机制），并作为 AML/CFT 报告实体合规运营。

## 1. 业务需求对托管时长的要求

| Job 类型 | 从付款到 Acceptance | Acceptance 之后的 Retention | 从付款算起的最长托管 |
| --- | --- | --- | --- |
| 送货类 | 施工时长 + 最多 72 小时 | 无 | 施工时长 + 72 小时 |
| 维修、清洗类 | 施工时长 + 最多 72 小时 | 30 天 | 约 33 天 + 施工时长 |
| 持牌类（电工、水管工） | 施工时长 + 最多 72 小时 | 90 天 | **约 93 天 + 施工时长，超过 90 天** |

另外还要算上 Dispute 处理和 Variation 补付可能带来的延长，以及按周汇总打款带来的最多 7 天延迟。

## 2. 对比表

| 维度 | Stripe Connect（NZ） | Adyen for Platforms | Airwallex | PayPal Multiparty |
| --- | --- | --- | --- | --- |
| 新西兰能否作为平台所在国 | 可以：separate charges and transfers 支持的地区包含 NZ[^s-sct]；NZ 平台可以创建 NZ connected account[^s-kyc-api] | 未核实（文档只说可以为在 NZ 经营的用户开户）[^a-platforms] | 未核实（文档没有列出平台国家，需要联系 Account Manager）[^aw-region] | 未核实 |
| 新西兰能否作为收款方所在国 | 可以[^s-kyc-api] | 可以，支持 Individual 和 Sole proprietorship[^a-verif] | 可以，NZ 支持 Full account 和 Ledger account[^aw-region] | NZ business seller 可以使用 PayPal Checkout，Expanded Checkout（卡收单）不可用[^pp-onb] |
| 卡授权有效期（auth/capture） | 标准 7 天（Visa MIT 5 天）；extended authorization 最长约 30 天，需要 IC+ 定价[^s-auth][^s-extauth] | 未核实 | 未核实 | 29 天，建议在 3 天 honor period 内 capture[^pp-auth] |
| 先收款、延后转账的上限 | **90 天**（NZ 属于"其他国家"，US 是 2 年）：manual payouts 下资金留在 connected account 的期限[^s-manual]，Connect 余额 "Hold funds" 一节也给出同一张表[^s-bal] | 未核实。settlement delay 最多 20 个工作日[^a-delay]；平台把资金留在 balance account 的上限没有公开 | 未核实。Ledger account 模式下资金归平台所有[^aw-mkt]，没有公开上限 | Delayed disbursement 下 **28 天** 后自动打给 seller[^pp-dd] |
| 新西兰卡费 | 国内卡 2.65% + NZ$0.30；国际卡 3.5% + NZ$0.30；需要换汇时另加 2%[^s-price] | Visa/Mastercard：每笔 $0.13 + Interchange+ + 0.60%（页面没有标明币种，也没有 NZD 专属价格）[^a-price] | 国内卡 2.60% + $0.30；国际卡 3.60% + $0.30[^aw-price] | 未核实（官方费用页返回 403） |
| Connect 或平台费 | 由平台定价时：每个月活跃账户 NZ$2[^s-connect-price] | 页面没有列出[^a-price] | 页面没有列出，需要联系销售另行报价[^aw-price] | 未核实 |
| 打款费 | 由平台定价时：每笔 0.25% + NZ$0.25；Instant Payouts 1%[^s-connect-price] | 未核实 | 本地转账免费，SWIFT 每笔 $10–30[^aw-price] | 未核实 |
| 个人收款方的 KYC | 见第 3.4 节：姓名、生日、地址、URL、ToS、银行账户；sole trader 需要 NZBN[^s-kyc-api] | 支持 NZ 个人和 sole proprietorship，具体字段未核实[^a-verif] | 个人账户需要姓名、生日、地址、政府证件、电话、邮箱[^aw-ca] | 未核实 |
| 全额和部分退款 | 支持，一笔 charge 可以多次部分退款，总额不超过原金额[^s-refund] | 支持 split refund，部分退款建议附带 split 指令[^a-refund] | 未核实 | 未核实 |
| 已转给收款方之后退款 | 可以。退款从平台余额扣，再用 transfer reversal（全额或部分）追回；前提是 connected account 的 available 余额足够[^s-sct][^s-charges] | 退款只能从入账的 balance account 扣；负余额超过 30 天后从平台 liable account 扣[^a-refund] | 未核实 | 未核实 |
| 打款到新西兰银行账户和时效 | 支持。NZ 首次结算 4 个工作日；manual payout 一般 1–4 个工作日到账[^s-payouts] | 支持 NZD 本地打款[^a-currencies] | 支持 NZD Direct Credit，到账 0–1 个工作日[^aw-nzpayout] | 未核实 |
| 托管类业务的限制 | Stripe 不提供 escrow；"Escrow services" 属于限制类业务，需要额外审核[^s-manual][^s-restricted] | 未核实 | 未核实 | 未核实 |

## 3. Stripe Connect（新西兰）详细说明

### 3.1 地区支持

- separate charges and transfers 支持的地区列表包含 NZ。cross-border 转账只能在 US、CA、UK、EEA、CH 之间进行，其他情况下 "your platform and any connected account must be in the same region"。NZ 平台打给 NZ Worker 属于同一地区，没有问题。[^s-sct]
- Stripe 的需求查询接口显示：以 NZ 为平台国时，可选的 account country 包含 NZ；NZ 账户的 service agreement 只有 `full`，没有 `recipient`；可用的 capability 包括 `transfers` 和 `card_payments`。[^s-kyc-api]

### 3.2 托管时长（两种机制分开看）

**A. 授权后延后 capture（auth/capture）**

- 线上卡交易的授权有效期：Visa CIT 7 天、MIT 5 天；Mastercard、Amex、Discover 都是 7 天。[^s-auth]
- Extended authorization 最长约 30 天（Visa 实际是 29 天 18 小时）。这个功能需要 IC+ 定价，blended 定价的商户要先联系 Stripe 开通；部分行业另收 0.08%。文档还提醒，很多卡组织只允许在"授权时还不知道最终金额"的场景下使用。[^s-extauth]
- **结论：** 授权最多只能覆盖从付款到 Acceptance 这一段（而且施工必须短于 7 天或 30 天），无法覆盖 30 天或 90 天的 Retention。

**B. 先 capture，平台决定何时转账（separate charges and transfers + manual payouts）**

- Stripe 提供两种持有资金的方式："Hold funds in the platform balance before transferring them to a connected account balance"，以及 "Hold funds in a connected account's balance before paying them out"。紧接着给出一张表："For compliance reasons, we can hold funds in reserve for a period of time that's based on the country"，其中 Thailand 10 天、United States 2 年、**All other countries 90 days**。[^s-bal]
- Manual payouts 页面写明："You must pay out the funds within the time period specified below"，并给出同一张表（NZ 适用 90 天）。同一页还说明："Escrow has a precise legal definition, and Stripe doesn't provide escrow services or support escrow accounts."[^s-manual]
- Stripe 建议平台只在有明确目的、并承诺在事件发生或条件满足后转出时才持有资金。服务完成并确认后再打款的按需服务平台，正是文档举的典型场景。[^s-bal]
- `source_transaction`：转账可以绑定原 charge，在该 charge 的资金可用之前不会执行。同一笔 charge 可以拆成多笔 transfer，总额不超过原 charge。这适合拆成"全款减去 Retention"和"Retention"两笔。[^s-sct]
- `on_behalf_of`：设置后，charge 在 connected account 所在国结算，使用该账户所在国的费率和 statement descriptor，pending 余额的持有天数由 connected account 的 `delay_days` 决定。不设置时，平台是这笔支付的 business of record。[^s-sct][^s-charges] 平台的法律身份是代理并且开具 buyer-created tax invoice，选哪种需要会计确认（见待确认事项）。`on_behalf_of` 本身不会延长 90 天的期限，文档没有这样的说法。
- **未核实：** "platform balance 持有"是否同样受 90 天限制，文档的表述有歧义（表放在 Hold funds 一节，同时覆盖两种方式）。本文保守地按 90 天处理，需要向 Stripe 书面确认。
- Funds segregation 功能可以把资金放在不计入平台余额的"已分配"状态，但它是 private preview，可用国家只有 BE、CH、DE、DK、ES、FR、GB、NL、SE、US，**不包括 NZ**。[^s-seg]

### 3.3 费率（NZ，标准定价）

- 卡费：国内卡 2.65% + NZ$0.30；国际卡 3.5% + NZ$0.30；需要换汇时另加 2%。退款不收费，但原交易的手续费不退。[^s-price]
- Connect，"You handle pricing for your users" 模式（Express 或 Custom 账户适用）：每个月活跃账户 NZ$2（当月有 payout 即算活跃），每笔 payout 0.25% + NZ$0.25，Instant Payouts 1%。"Stripe handles pricing" 模式下平台没有这些费用，由 Stripe 直接向 connected account 收费。[^s-connect-price]
- 示例估算：一笔 NZ$500 的 Job，用国内卡支付，卡费约 NZ$13.55。打给 Worker 的部分如果合并在一笔 NZ$500 的周 payout 里，打款费约 NZ$1.50，另加当月 NZ$2 的活跃账户费。

### 3.4 新西兰个人和 sole trader 的 KYC

以下来自 Stripe 官方需求查询接口，设置为：API v1，平台 NZ，账户 NZ，dashboard `none`，ToS `full`，capability 只有 `transfers`。[^s-kyc-api]

- **Individual**：`individual.first_name`、`last_name`、`dob`（日、月、年）、`address.line1`、`city`、`postal_code`、`business_profile.url`、`tos_acceptance.date` 和 `ip`、`external_account`（银行账户）。所有字段的限额都是 -1，也就是必须先提供，否则 capability 或 payout 立即暂停。
- **Sole trader**（`company` + `sole_proprietorship`）：`company.name`、`company.address.*`、`company.tax_id`（标注为 **NZBN**）、`business_profile.url`、ToS、银行账户。
- 接口返回了 `supports_stripe_identity` 标签。是否以及何时会要求上传证件或进行额外核验：**未核实**。
- 大多数 Worker 没有注册公司，按 individual 开户即可，不需要 NZBN。

### 3.5 退款、部分退款和 transfer reversal

- 一笔 charge 可以多次退款，总额不超过原 charge，支持按金额部分退款。[^s-refund]
- separate charges and transfers 模式下，退款从平台余额扣，"refunding a charge has no impact on any associated transfers"。平台需要自己通过减少后续转账或 reverse transfer 来追回。[^s-sct]
- Transfer reversal 支持全额或部分（`amount`），但 "It's only possible to reverse a transfer if the connected account's available balance is greater than the reversal amount or has connected reserves enabled."[^s-sct]
- 平台余额不足时，卡退款会进入 pending 状态，45 天后仍不足就失败。[^s-charges]
- 对本项目的含义：
  - Acceptance 之前全额还在平台，全额退款或 Dispute 按比例拆分都可以直接执行：先退款，剩余部分转给 Worker。
  - Acceptance 之后，已转给 Worker 的部分如果已经 payout 到银行，就无法 reverse，只能由平台垫付。所以按周 payout 的时间窗口就是平台的追款窗口。
  - Variation 补付可以作为一笔新 charge，用新的 `transfer_group` 关联同一个 Job。

### 3.6 打款到新西兰银行

- NZ 的首次结算时长是 4 个工作日，按工作日（周一到周五）计算；NZ 最小 payout 为 NZ$0.01；manual payout 一般 1–4 个工作日到账。[^s-payouts]
- 支持 weekly payout schedule，也可以由平台通过 Payouts API 手动触发每周 payout。[^s-payouts][^s-manual]
- Stripe 可以对 NZ 账户的负余额发起银行自动扣款（`debit_negative_balances`）。[^s-bal]

## 4. 其他候选方案摘要

### Adyen for Platforms

- 支持在 New Zealand 经营的用户开户，NZ 也在收单地区列表中。平台必须设在哪个国家：未核实。[^a-platforms]
- NZ 支持 Individual、Sole proprietorship、Organization、Trust 等主体类型，具体 KYC 字段未核实。[^a-verif]
- 可配置的 settlement delay 为 1–20 个工作日。平台在 balance account 中持有资金的最长期限没有公开，未核实。[^a-delay]
- 退款只能从入账的 balance account 扣，负余额超过 30 天后从平台 liable account 扣。[^a-refund]
- 定价：Visa/Mastercard 每笔 $0.13 + Interchange+ + 0.60%，没有 NZD 专属数字，存在最低账单金额。[^a-price]

### Airwallex

- NZ 可以开 Full 和 Ledger connected account。平台国家需要联系 Account Manager 确认。[^aw-region]
- Ledger account 模式下资金归平台所有，只做轻量筛查，只能打款到同名账户；Connected account 模式下资金归卖家所有，需要完整 KYB。[^aw-mkt]
- 托管时长上限：未核实，文档没有提及。[^aw-mkt][^aw-ca]
- NZD 本地打款走 Direct Credit，到账 0–1 个工作日，单笔上限 99,999,999.99 NZD。[^aw-nzpayout]
- 卡费：国内卡 2.60% + $0.30，国际卡 3.60% + $0.30；平台 API 另行报价。[^aw-price]

### PayPal Multiparty

- NZ business seller 可以使用 PayPal Checkout，但 Expanded Checkout（卡收单）不可用。[^pp-onb]
- Delayed disbursement 最多 28 天后自动打给 seller，要求平台是 approved partner。[^pp-dd]
- 授权有效期 29 天，honor period 3 天。[^pp-auth]
- 结论：NZ 不能直接收卡，托管上限 28 天，**不适合**本项目。

## 5. 替代方案：平台自有的信托账户

既然没有任何候选方案公开支持超过 90 天的托管，持牌类 90 天 Retention 建议移出支付服务商，由平台在新西兰注册银行开设专用信托账户来持有。

### 5.1 资金流

1. Requester 通过 Stripe 付款（separate charges and transfers，平台作为 settlement merchant）。
2. Acceptance 时，把"全款减去 Retention"transfer 给 Worker 的 connected account，按周 payout。
3. 维修和清洗类的 30 天 Retention 留在 Stripe 平台余额。从付款算起不超过约 33 天加施工时长，在 90 天内，期满后 transfer。
4. 持牌类的 90 天 Retention 在 Acceptance 时从 Stripe 平台余额 payout 到平台的银行账户，再划入**专用信托账户**，按 Job 记账。期满后通过银行 direct credit 打到 Worker 的银行账户；如果需要退款，就从信托账户退给 Requester，银行转账，无法原路退回卡。
5. 施工时间较长的 Job：Acceptance 之前的资金也会逼近 90 天。需要设置一个规则，例如付款后 N 天仍未 Acceptance 就转入信托账户，或者限制单个 Job 的最长施工时间。

### 5.2 合规前提（附原文）

- **AML/CFT Act 2009 s5 "financial institution"** 包括在通常业务过程中进行 "(iv) transferring money or value for, or on behalf of, a customer"、"(x) safe keeping or administering of cash … on behalf of other persons"、"(xi) investing, administering, or managing funds or money on behalf of other persons"。2026 年还新增了 "money or value transfer service" 的定义。[^l-aml]
- **DIA 对 online marketplace 的指引（2025 年 5 月）**：
  - 从 2025 年 6 月 1 日起，online marketplace 须遵守 AML/CFT Act。只要平台 "transacts or handles the funds associated with a sale"，就适用该法；买方直接付款给卖方时则不适用。
  - 买卖双方都是 "customer"。
  - 部分豁免：任一客户在连续 12 个月内的交易不超过 NZ$10,000 时，可以免做 CDD 等义务，但仍须提交可疑活动报告（SAR）、保存相关记录，并遵守 s92–100。超过这个门槛就适用全部义务，包括风险评估和 AML/CFT 合规计划。
  - 必须识别关联交易（Linked Customer Conditions）。[^l-dia-om]
  - 持牌电工、水管工这类 Worker 一年的收入很可能超过 NZ$10,000，平台应该预期需要对这部分 Worker 做完整 CDD。
- **Financial Service Providers (Registration and Dispute Resolution) Act 2008**：
  - s5 列出的 "financial service" 包括 "(d) keeping, investing, administering, or managing money … on behalf of other persons" 和 "(f) operating a money or value transfer service"。
  - s11 规定，从事上述业务的人必须在 FSP Register 上注册，并在 s48 要求时加入经批准的争议解决机制；故意违反的，个人最高罚款 NZ$100,000 并可处 12 个月监禁，非个人最高罚款 NZ$300,000。[^l-fsp]
- **Construction Contracts Act 2002 的 retention 信托规则（需要特别留意）**：
  - 适用于 **commercial construction contract**，定义是 "none of the parties is a residential occupier"。如果合同允许 party A 扣留款项作为 party B 履约的担保，被扣留的金额就成为 retention money（s18B），并依法作为信托财产持有（s18C）。
  - 持有 retention money 的银行账户必须开在新西兰注册银行，账户持有人以受托人身份开户，账户只用于持有 retention money，并且要告知银行该账户的用途（s18E）。另有记账和报告义务（s18FC、s18FD）。[^l-cca]
  - 本平台的 Requester 可能是 Organization（例如物业公司、建材商）。这类 Job 如果属于 construction work，平台的 Retention 可能落入这一制度，账户设置应当直接按 s18E 的要求来做。平台作为代理人是否属于 "party A"：未核实。
- 关于"信托账户"的一般性监管要求：除了 Construction Contracts Act s18E，本次没有找到对 marketplace 平台托管客户资金的专门信托账户法规，**未核实**。FSP Act s5 的 "(ab) a regulated client money or property service" 是否适用：未核实。

## 6. 推荐方案

**推荐采用"Stripe Connect separate charges and transfers + 持牌类 Retention 使用平台专用信托账户"的混合方案：**

1. **收款**：使用 Stripe PaymentIntent，立即 capture，不依赖授权。不设 `on_behalf_of`，平台作为 settlement merchant，与代理模式和 buyer-created tax invoice 是否匹配还需会计确认。
2. **Acceptance 打款**：创建 `transfer` 时设置 `source_transaction` 和按 Job 区分的 `transfer_group`，金额为全款减去 Retention。Worker 的 connected account 使用 manual payouts，由平台每周调用 Payouts API 汇总打款。
3. **30 天 Retention 和送货类**：全部留在 Stripe 内完成。从付款算起，一般都在 90 天内。
4. **90 天 Retention**：在 Acceptance 时移入新西兰注册银行的专用信托账户，并参照 Construction Contracts Act s18E 设置。期满后通过银行打款，退款也从这里执行。
5. **保护措施**：
   - 任何一笔资金在 Stripe 内（平台余额或 connected account）停留超过约 80 天时触发告警，并强制转出。
   - 平台必须在 Worker payout 之前完成 Dispute 裁决，否则 transfer reversal 会因为 Worker 余额不足而失败。

**为什么不完全依赖 Stripe：**

- NZ 的上限是 90 天，正好等于质保期，加上施工时间和 72 小时等待之后一定超限。[^s-manual][^s-bal]
- Funds segregation 不支持 NZ。[^s-seg]

**更简单的备选方案（需要产品决策）：** 把持牌类的 Retention 质保期缩短到约 75 天，或者改为在 Acceptance 时把 Retention 一次性 transfer 给 Worker，并在其 connected account 中用 manual payouts 持有。第二种做法的 90 天从资金进入 connected account 时算起，没有余量，而且资金在法律上已经转归 Worker 的 Stripe 余额。这样可以完全避免自建信托账户，但仍然需要 AML/CFT 和 FSP 合规，因为平台本身就在经手资金。[^l-dia-om]

## 7. 待人工确认的事项

1. **Stripe 书面确认（最高优先级）：**
   - NZ 平台在 platform balance（不是 connected account）中持有 separate charges and transfers 资金，是否同样适用 90 天上限？从何时开始计时？能否申请延长？
   - "Escrow services" 属于限制类业务。本项目的模型是否需要额外审核或被视为 escrow？[^s-restricted]
   - NZ 个人 connected account 何时会要求上传证件。
2. **律师意见：**
   - 平台是否属于 AML/CFT Act 的 financial institution 或 online marketplace 报告实体，以及 $10k 部分豁免的适用范围。[^l-aml][^l-dia-om]
   - 是否需要 FSP 注册，注册哪一类服务，是否需要加入争议解决机制。[^l-fsp]
   - Construction Contracts Act 的 retention 制度是否适用于本平台的 Retention，以及平台作为代理人时的法律地位。[^l-cca]
   - 信托账户的设立方式：用平台自身作为受托人，还是交给律师事务所、Public Trust、trustee company 持有（s18E(3) 列出的选项）。
3. **会计和税务：** buyer-created tax invoice、代理身份与 Stripe 的 settlement merchant 和 `on_behalf_of` 选择之间的关系。本次没有调研 IRD 的相关规定。
4. **其他服务商的未核实项：** Adyen 和 Airwallex 的平台国家资格、托管上限和 NZ 定价，PayPal 的 NZ 费率。如果需要作为备选，必须联系销售取得书面答复。
5. **AML/CFT 监管机构：** 2026 年以后是否由 DIA 统一监管，未核实。

## 来源

[^s-sct]: Stripe, Create separate charges and transfers. https://docs.stripe.com/connect/separate-charges-and-transfers.md?platform=web&integration=custom&ui=elements&api-integration=paymentintents
[^s-charges]: Stripe, Understand how charges work in a Connect integration. https://docs.stripe.com/connect/charges
[^s-bal]: Stripe, Understanding Connect account balances（"Hold funds"一节）. https://docs.stripe.com/connect/account-balances
[^s-manual]: Stripe, Using manual payouts. https://docs.stripe.com/connect/manual-payouts
[^s-auth]: Stripe, Place a hold on a payment method. https://docs.stripe.com/payments/place-a-hold-on-a-payment-method
[^s-extauth]: Stripe, Place an extended hold on an online card payment. https://docs.stripe.com/payments/extended-authorization.md?platform=web&ui=elements
[^s-seg]: Stripe, Funds segregation for separate charges and transfers. https://docs.stripe.com/connect/funds-segregation
[^s-price]: Stripe NZ pricing. https://stripe.com/nz/pricing
[^s-connect-price]: Stripe NZ Connect pricing. https://stripe.com/nz/connect/pricing
[^s-refund]: Stripe, Refund and cancel payments. https://docs.stripe.com/refunds
[^s-payouts]: Stripe, Payouts. https://docs.stripe.com/payouts
[^s-restricted]: Stripe, Prohibited and restricted businesses. https://stripe.com/legal/restricted-businesses
[^s-kyc-api]: Stripe, Required verification information（官方需求查询接口，NZ 平台，NZ 个人和 sole trader，transfers）. https://docs.stripe.com/connect/required-verification-information ；接口：https://docs.stripe.com/_endpoint/get-requirements-for-setups?account-setup-A[apiVersion]=v1&account-setup-A[platformCountry]=NZ&account-setup-A[accountCountry]=NZ&account-setup-A[dashboardType]=none&account-setup-A[tosType]=full&account-setup-A[legalEntityType]=individual&account-setup-A[capabilities][0]=transfers ；国家选项：https://docs.stripe.com/_endpoint/get-requirement-selections-for-platform-country?platformCountry=NZ
[^a-platforms]: Adyen, Platforms. https://docs.adyen.com/platforms
[^a-verif]: Adyen, Determine the verification requirements. https://docs.adyen.com/platforms/verification-requirements
[^a-delay]: Adyen, Configure settlement delay. https://docs.adyen.com/platforms/custom-payouts/configure-settlement-delay
[^a-refund]: Adyen, Split refunds. https://docs.adyen.com/platforms/online-payments/split-transactions/split-refunds/ ；Verify balances（负余额 30 天）：https://docs.adyen.com/platforms/reconciliation-use-cases/verify-balances
[^a-price]: Adyen, Pricing. https://www.adyen.com/pricing
[^a-currencies]: Adyen, Supported payout currencies. https://docs.adyen.com/account/supported-currencies
[^aw-region]: Airwallex, Connected accounts – Regional availability. https://www.airwallex.com/docs/connected-accounts/about/regional-availability
[^aw-mkt]: Airwallex, Payments for marketplaces. https://www.airwallex.com/docs/payments-for-platforms/use-cases/payments-for-marketplaces
[^aw-ca]: Airwallex, Get started with connected accounts. https://www.airwallex.com/docs/connected-accounts/get-started/get-started-with-connected-accounts
[^aw-nzpayout]: Airwallex, Bank account payouts – New Zealand. https://www.airwallex.com/docs/payouts/payout-network/bank-accounts/new-zealand
[^aw-price]: Airwallex NZ pricing. https://www.airwallex.com/nz/pricing
[^pp-onb]: PayPal Developer, Onboard sellers（国家资格表）. https://developer.paypal.com/docs/multiparty/seller-onboarding/
[^pp-dd]: PayPal Developer, Delay disbursement. https://developer.paypal.com/docs/multiparty/checkout/delayed-disbursement/
[^pp-auth]: PayPal Developer, Authorize a payment and capture funds later. https://developer.paypal.com/docs/multiparty/checkout/standard/customize/auth-capture/
[^l-aml]: Anti-Money Laundering and Countering Financing of Terrorism Act 2009, s5（Version as at 1 July 2026）. https://www.legislation.govt.nz/act/public/2009/0035/latest/DLM2140720.html
[^l-dia-om]: Department of Internal Affairs, Guidance: AML/CFT Regulations for Online Marketplaces（May 2025）. https://www.dia.govt.nz/diawebsite.nsf/Files/AML-CFT-2025/$file/Guidance-AMLCFT-Regulations-for-online-marketplaces.pdf ；页面：https://www.dia.govt.nz/AML-CFT-Information-for-Online-Marketplaces
[^l-fsp]: Financial Service Providers (Registration and Dispute Resolution) Act 2008, s5 和 s11（Version as at 1 July 2026）. https://www.legislation.govt.nz/act/public/2008/0097/latest/DLM1109427.html
[^l-cca]: Construction Contracts Act 2002, s5（commercial construction contract 定义）、s18B、s18C、s18E（Version as at 5 October 2023）. https://www.legislation.govt.nz/act/public/2002/0046/latest/whole.html
