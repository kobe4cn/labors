# 新西兰个人 connected account 的身份核验要求

- 调研日期：2026-12-11
- 范围：Stripe Connect，平台在 NZ，Worker 是 NZ 个人（`individual`），用来接收 separate charges and transfers 的转账。
- 来源规则：只引用 Stripe 官方文档（docs.stripe.com），以及 Stripe 文档站「Required verification information」页面背后的官方需求查询接口（`docs.stripe.com/_endpoint/...`）。每条结论后面附来源。没有核实到或文档有歧义的内容写「未核实」。没有调用 Stripe API，也没有在 sandbox 里实测。

## 前提（以 ADR 0010 为准）

需求里写的是「Express 或 Standard 类型的 connected account，只开 recipient 配置」。ADR 0010 写得更具体，本文以 ADR 为准：

- Worker 账户用 **Accounts v2** 创建，只开 `recipient` 配置，`dashboard` 设为 `express`，`losses_collector` 和 `fees_collector` 都是 `application`。v1 的 `type=express` 已经不能用来新建账户。身份核验和银行账号通过 Stripe 托管的 onboarding（v2 account link）收集。
- 平台是收款方，不使用 `on_behalf_of`。

由这些前提推出的两点：

1. **KYC 由 Stripe 负责收集，不是平台。** 在 v2 里，只有 `losses_collector=application` **并且** `dashboard=none` 时才由平台负责；本项目的 `dashboard=express`，所以 `defaults.responsibilities.requirements_collector` 是 `stripe`。[^s-config] 这种情况下，Stripe 会自动处理需求变更，「Handle verification updates」页面上平台要自己跟进的那些内容都不适用。[^s-updates]
2. **v2 的 `recipient` 配置和 v1 的 `recipient` 服务协议是两回事。** Accounts v2 不能让账户签 `recipient` 服务协议；[^s-sa][^s-v2] 而且 NZ 账户可选的服务协议只有 `full`，根本没有 `recipient`。[^s-sel] 所以本项目的 Worker 账户虽然只开 `recipient` 配置，签的仍然是 `full` 服务协议。下面说的「recipient 配置」都是指 v2 的配置，也就是只请求 `stripe_balance.stripe_transfers`。

## TL;DR

1. **开户时必须提供的信息只有基础资料，不需要证件照片、地址证明或税号。** 只开转账能力的 NZ 个人账户，Stripe 官方需求表列出的是：姓名、出生日期、地址（line1、city、postal_code）、业务网址（`business_url`）、服务协议接受记录和银行账户。每一项的限额都是 -1，意思是不提供就立即受限。需求表里没有 `eventually_due` 字段，没有证件、地址证明，也没有 IRD 号。[^s-req-t]
2. **没找到 NZ 专属的金额门槛。** Stripe 文档只笼统地说，到达「数额不定的门槛」时可能要补充资料，门槛通常和时间或收款量有关。测试文档里的「US$1,500 或开户 30 天」只是举例，不是 NZ 的数字。NZ 转账账户的需求数据里没有任何正数金额门槛。所以门槛是多少、用什么币种：**未核实**。[^s-idv][^s-test][^s-req-t]
3. **会要求上传证件的情形**：Stripe 用已提交的信息核验不通过时（例如信息填错），会要求上传政府签发的带照片证件、地址证明，或者两者都要；Stripe 做风险审查时也会追加要求（`inquiry.*`）。这两种情况都无法提前预测。[^s-idv][^s-api][^s-hosted]
4. **资料没交齐的后果**：能力没有激活时不能执行对应操作，所以不能转账，也不能 payout。`currently_due` 的需求到期后会变成 `past_due`，对应功能随之停用。基础资料的限额是「立即」，没有宽限期；后来追加的需求会带一个截止时间（`minimum_deadline.time`），但文档没写这段时间一般有多长，**未核实**。[^s-caps][^s-api][^s-hosted][^s-req-t]
5. **merchant 配置要多交的资料**：多了 MCC、邮箱和电话；姓名、生日、地址这几项还多出一条 `card_payments` 相关的 `277000` 限额，含义和币种都**未核实**。证件和税号在两种配置下都不在需求表里。[^s-req-m]
6. **建议**：Worker 注册时只收集联系邮箱（v2 `recipient` 配置的必填项）[^s-v2]，然后把 Worker 引导到 Stripe 托管 onboarding，用 `collection_options.fields=eventually_due` 和 `future_requirements=include` 一次收齐。[^s-hosted][^s-idv] 平台不要自己收证件、银行账号或 IRD 号。要把「Stripe 转账能力已激活」设为 Worker 能 Grab Job 的前提条件；还要监听需求变更的 webhook，在 Worker 端提示补资料。

## 1. 开户时要收集哪些信息

### 1.1 官方需求表（只开转账能力）

查询设置：Accounts API v2，平台 NZ，账户 NZ，dashboard `express`，服务协议 `full`，主体类型 `individual`，能力 `transfers`（在 v2 里对应 `recipient` 配置的 `stripe_balance.stripe_transfers`）。[^s-req-t] 把 dashboard 换成 `full`，或者把 API 版本换成 v1，返回结果完全一样（本次逐字节比对过）。

| 项目 | v2 字段 | 不提供时影响什么 | 限额 |
| --- | --- | --- | --- |
| 姓名 | `identity.individual.given_name`、`surname` | 转账能力、收款、payout | -1（立即） |
| 出生日期 | `identity.individual.date_of_birth.day/month/year` | 同上 | -1（立即） |
| 地址 | `identity.individual.address.line1`、`city`、`postal_code` | 同上 | -1（立即） |
| 业务网址 | `defaults.profile.business_url` | 同上 | -1（立即） |
| 服务协议 | `identity.attestations.terms_of_service.account.date`、`ip` | 账户 | -1（立即） |
| 银行账户 | `external_account` | payout | -1（立即） |

- 按 Stripe 文档的解读规则，限额小于或等于 0 表示「立即」生效，即不提供就立即暂停。[^s-rvi]
- 每个字段的 `extras`（核验说明）都是空的，没有 `alternatives`（可替代字段）。需求表里**没有** `id_number`（税号或证件号）、`verification.document`（证件）或 `verification.additional_document`（地址证明）。[^s-req-t]
- 字段上还有一个 `trigger_limit_amount`，取值是 -1 或 -2，文档里没有解释它的含义：**未核实**。
- 接口返回了 `supports_stripe_identity` 标签。它的含义、会不会触发 Stripe Identity 证件核验：**未核实**。[^s-req-t]
- `business_url` 对个人 Worker 来说不太自然。能不能用平台上的 Worker 个人主页预填，文档里没有找到：**未核实**。
- 另外，创建带 `recipient` 配置的 v2 Account 时**必须提供 `contact_email`**。这是 API 的要求，不是 KYC 字段。[^s-v2]

### 1.2 `currently_due`、`eventually_due` 和 `future_requirements` 是什么

- `currently_due`：必须处理，否则相关能力保不住。`eventually_due`：将来可能需要，例如到了某个日期，或账户收款量达到某个门槛时。`past_due`：已经过了截止时间，一项或多项能力可能被停用或限制。[^s-api]
- `requirements.summary.minimum_deadline.time` 是所有 `currently_due` 或 `eventually_due` 需求中最早变成 `past_due` 的时间。[^s-api]
- `future_requirements`：没有临近截止时间的「即将生效」需求，比如 Stripe 规则更新带来的需求。它们不在 `requirements` 里，也不影响能力；到了 `minimum_transition_date` 才会移进 `requirements`。[^s-api][^s-updates]
- 「一次收齐」（up-front）会收集 `eventually_due`；「逐步收集」（incremental）只收集 `currently_due`。用 account link 的 `collection_options.fields` 控制。[^s-idv][^s-hosted]
- 对 NZ 只开转账的个人账户，需求表里所有字段都是「立即」，没有 `eventually_due`。[^s-req-t] 所以按需求表来看，「一次收齐」和「逐步收集」收的东西一样。但实际账户运行时会不会出现 `eventually_due`，取决于下一节说的门槛和风险触发，这一点**未核实**。

### 1.3 后面什么情况下会追加要求

文档里能找到的追加原因有四种：

1. **门槛**：「At certain variable thresholds—usually when a specified amount of time has passed or volume of charges have been made—you might need to collect and verify additional information.」也就是说，到了时间或收款量的某个门槛，可能需要补充资料，具体数字没有公开。[^s-idv]
2. **核验失败**：「In some cases, Stripe might be able to verify an account by confirming some or all of the keyed-in data provided. In other cases, Stripe might require additional information, including, for example, a scan of a valid government-issued ID, a proof of address document, or both.」也就是说，Stripe 有时能直接核实用户填写的信息，有时会要求上传证件扫描件、地址证明，或者两者都要。[^s-idv] 托管 onboarding 文档也举了例子：信息里有拼写错误导致身份核验失败时，onboarding 会提示上传证件。[^s-hosted] 要求上传哪种文件，会出现在 `requirements` 里。[^s-api]
3. **风险审查**：Stripe 做风险审查时会追加需求，这类需求不能通过 API 提交，`description` 以 `inquiry.` 开头，要由账户本人通过托管 onboarding、embedded 组件或 remediation link 处理。[^s-api]
4. **规则更新**：以 `future_requirements` 的形式出现。[^s-updates] 本次查询时，NZ 没有任何公开的需求更新项目，`programs` 为空；「Upcoming requirements updates」页面目前只有欧洲等地区的内容，没有提到 NZ。[^s-sel][^s-upcoming]

NZ 可以接受哪些证件和地址证明：「Acceptable verification documents」页面的 NZ 小节只列出了法人主体需要的信息，个人证件清单在网页的下拉菜单里，Markdown 版本没有，**未核实**。[^s-docs]

## 2. 有没有按金额设定的门槛

- **NZ 转账账户：没有找到。** 官方需求数据里，只开转账能力的 NZ 个人账户，所有字段的金额限额都是 -1（立即），没有正数门槛。[^s-req-t]
- 通用说明只说门槛「数额不定」（variable），通常和时间或收款量有关，没有给具体数字。[^s-idv]
- 测试文档里的「more information might be required after US$1,500 in charges or 30 days after an account is created」明确是举例（For example），而且币种是美元，**不能当作 NZ 的门槛**。[^s-test]
- 同时开 `card_payments` 时，姓名、生日、地址的 `capability_limits` 里多出一条 `card_payments` 金额 `277000`。数据里没有标币种，文档也没有解释这个字段：它的含义（门槛？最小货币单位？）和币种都**未核实**。[^s-req-m]
- 平台可以**自己**设金额门槛，但这是平台主动加的，不是 Stripe 的默认要求：
  - Platform tax reporting（private preview，支持 NZ）可以要求 NZ 个人提供 IRD 号（8–9 位，Stripe 不核验真伪），并可以设「收款量达到 X 时停 payout」。示例用的是 USD 和 v1 API。[^s-ptr][^s-ptr-c]
  - Additional verifications 的证件核验（邀请制）可以「Disable payouts or payments based on verification status or volume thresholds」，也就是按核验状态或收款量门槛停用 payout 或收款。[^s-av][^s-av-id]
  - 这两个功能能不能用在 Accounts v2 账户上：**未核实**。

## 3. 资料没交齐会怎样

- **转账**：「A capability must be active for a connected account to perform actions associated with that capability.」也就是说，能力必须是激活状态，账户才能执行对应操作。转账能力没有激活时，平台不能向这个 Worker 转账。[^s-caps] 文档同时提醒，**sandbox 可能不严格执行这项限制**，能力没激活也可能放行。所以 sandbox 里转账成功，不能证明线上也会成功。[^s-caps]
- **payout**：
  - 银行账户（`external_account`）不提供，payout 立即受限。[^s-req-t]
  - Stripe 在资料没有按门槛提供或核验时，「temporarily pauses charges or payouts」，也就是暂时停止收款或 payout。[^s-idv]
  - 能力的状态会变成 `restricted`，原因码是 `requirements_past_due`。[^s-api]
- **宽限期**：
  - 开户必填的那些字段没有宽限期，限额都是「立即」。[^s-req-t]
  - 后来追加的需求会进入 `currently_due` 并带一个截止时间；「If the account contains any requirements with a minimum_deadline.status of currently_due when the deadline arrives, the corresponding functionality is disabled」，也就是到期还没处理，对应功能就停用。所以截止前算有宽限，到期后停用。[^s-hosted][^s-api]
  - 测试用的 `tok_visa_triggerNextRequirements` 也显示，触发门槛「doesn't block charges or payouts, but it does trigger the request for additional information」，即触发门槛本身不会马上停掉收款或 payout，只会发起补资料的要求。[^s-test]
  - **宽限期一般有多长（几天、按什么规则算），文档没有写：未核实。** 只能在运行时读 `requirements.summary.minimum_deadline.time`。
- **资料提交以后**：Stripe 核验需要时间，核验完成前应当假定相关功能仍然停用。[^s-updates]
- **对本项目的影响**：Acceptance 时如果 Worker 的转账能力不是激活状态，转账会失败，钱就留在平台余额里。按 #2 调研，平台余额最多只能放 90 天，所以这类 Job 要有补救流程。

## 4. recipient 配置和 merchant 配置的区别

| 项目 | 只开 `recipient` 配置（转账） | 加上 `merchant` 配置（`card_payments`） |
| --- | --- | --- |
| 姓名、生日、地址 | 必填，立即 | 必填，立即；另有一条 `card_payments` 金额 277000 的限额，含义未核实 |
| 业务网址 | 必填，立即 | 必填，立即 |
| MCC（`configuration.merchant.mcc`） | 不需要 | 必填，立即 |
| 邮箱（`identity.individual.email`） | 不在 KYC 需求表里（但创建账户时 API 要求 `contact_email`） | 必填，立即 |
| 电话（`identity.individual.phone`） | 不需要 | 必填，立即 |
| 服务协议、银行账户 | 必填，立即 | 必填，立即 |
| 证件、地址证明、税号 | 不在需求表里 | 不在需求表里 |

来源：[^s-req-t][^s-req-m][^s-v2]

- merchant 配置下，账户自己收款，对账单上显示的是自己的名称；转账模式下，收款由平台处理，客户对账单上显示平台的 statement descriptor。[^s-caps]
- 两种配置都包含 `stripe_balance.payouts` 能力。请求 `stripe_transfers` 时，Stripe 会自动请求 recipient 配置里的 payout 能力，而且不能撤销。[^s-caps]
- v1 的 `recipient` **服务协议**（Stripe 与收款方没有直接服务关系、只能收转账、到账多等 24 小时）不适用于本项目：NZ 账户不提供这种协议，Accounts v2 也不能签。[^s-sa][^s-sel][^s-v2]

## 5. 对 Worker 注册流程的建议

前提是「前提」一节推出的「KYC 由 Stripe 负责收集、走 Stripe 托管 onboarding」。以下是根据上面的文档整理的建议，不是 Stripe 的原文要求。

**Worker 注册时就收集（平台自己的注册表单）：**

- 联系邮箱：创建 v2 `recipient` Account 的必填项。[^s-v2]
- 平台自己业务需要的信息，比如姓名和电话，用于 Job 撮合和联系。如果要把这些信息预填给 Stripe，要注意：Stripe 负责收集 KYC 时，创建 account link 之后平台就不能再更新身份信息了。[^s-hosted]

**注册流程里紧接着引导完成的（Stripe 托管 onboarding，平台不经手）：**

- 姓名、生日、地址、业务网址、服务协议、银行账户。这些都是「立即」项，不填完就不能收转账。[^s-req-t]
- 创建 account link 时设 `collection_options.fields=eventually_due` 和 `future_requirements=include`，一次把将来可能需要的资料也收齐，减少后面被停 payout 的风险。文档列出的「一次收齐」的好处包括「Avoids the possibility of payout and processing issues due to missed deadlines」，即避免因为错过截止时间而影响 payout 和收款。[^s-idv][^s-updates]
- 产品规则：在 Worker 的转账能力变成 `active` 之前，不允许 Worker Grab Job。这样可以避免 Acceptance 时转账失败、钱卡在平台余额里。能力状态通过 `v2.core.account[configuration.recipient].capability_status_updated` 事件获取。[^s-api]

**等 Stripe 要求时再补（不要在注册时主动收）：**

- 证件照片、地址证明：只在核验失败或风险审查时才会要求，而且由 Stripe 托管页面收集，平台不要自己保存。[^s-idv][^s-api]
- IRD 号：Stripe 对 NZ 个人转账账户的默认需求里没有这一项。[^s-req-t] 只有平台自己启用 platform tax reporting 时才需要。[^s-ptr-c] 平台是否因为新西兰的数字平台报税规则必须收集 IRD 号，属于税务和法律问题，不在本次范围内：**未核实**。

**运行期间要做的：**

- 监听 `v2.core.account[requirements].updated` 和能力状态变更事件。`summary.minimum_deadline.status` 是 `currently_due` 或 `past_due` 时，在 Worker 端提示补资料，并给出重新进入托管 onboarding 的链接或 remediation link。托管 onboarding 会自己判断缺什么，平台不需要逐项识别。[^s-hosted][^s-api]
- Worker 也能在 Express Dashboard 的通知横幅里看到并补交当前需要的资料，包括风险审查要求。[^s-express]
- 在 sandbox 里用 `tok_visa_triggerNextRequirements` 和 `tok_visa_triggerPayoutBlock` 测试补资料和 payout 被停的流程。[^s-test]

## 未核实事项

1. NZ 个人账户追加资料的金额或时间门槛，具体数字和币种。
2. merchant 配置需求数据里 `card_payments` 金额 `277000` 的含义和币种；`trigger_limit_amount`（-1、-2、-3）的含义。
3. `currently_due` 到截止时间之间的宽限期一般有多长。
4. `supports_stripe_identity` 标签的含义：NZ 个人账户会不会默认触发 Stripe Identity 证件核验。
5. NZ 个人可以接受的证件和地址证明清单（网页下拉菜单内容，没能取到）。
6. `business_url` 对个人 Worker 应该怎么填，能不能用平台上的个人主页。
7. Platform tax reporting 和 Additional verifications 能不能用在 Accounts v2 账户上。
8. 平台是否有法定义务收集 Worker 的 IRD 号。

建议在 sandbox 里建一个 NZ 个人 `recipient` 账户，用触发 token 观察实际的 `requirements` 和 `minimum_deadline.time`，并向 Stripe 支持书面确认第 1–4 项。

## 来源

[^s-config]: Stripe, Configure the behaviour of connected accounts（Collect Know Your Customer (KYC) requirements 一节）. https://docs.stripe.com/connect/accounts-v2/connected-account-configuration
[^s-updates]: Stripe, Handle verification updates（Accounts v2）. https://docs.stripe.com/connect/handle-verification-updates?accounts-namespace=v2
[^s-sa]: Stripe, Service agreement types. https://docs.stripe.com/connect/service-agreement-types
[^s-v2]: Stripe, Connect and the Accounts v2 API（configurations 说明，以及 Accounts API v2 limitations）. https://docs.stripe.com/connect/accounts-v2
[^s-sel]: Stripe, Required verification information 的官方选项接口（平台 NZ；`country_map.NZ.tos_types` 只有 `full`，`programs` 为空）. https://docs.stripe.com/_endpoint/get-requirement-selections-for-platform-country?platformCountry=NZ
[^s-rvi]: Stripe, Required verification information（含限额字段的解读规则：限额小于或等于 0 视为立即生效）. https://docs.stripe.com/connect/required-verification-information
[^s-req-t]: Stripe, Required verification information 需求查询接口（v2，NZ→NZ，express，full，individual，transfers；dashboard 换成 full、API 换成 v1 结果相同）. https://docs.stripe.com/_endpoint/get-requirements-for-setups?account-setup-A[apiVersion]=v2&account-setup-A[platformCountry]=NZ&account-setup-A[accountCountry]=NZ&account-setup-A[dashboardType]=express&account-setup-A[tosType]=full&account-setup-A[legalEntityType]=individual&account-setup-A[capabilities][0]=transfers
[^s-req-m]: 同上接口，能力为 card_payments 加 transfers. https://docs.stripe.com/_endpoint/get-requirements-for-setups?account-setup-A[apiVersion]=v2&account-setup-A[platformCountry]=NZ&account-setup-A[accountCountry]=NZ&account-setup-A[dashboardType]=express&account-setup-A[tosType]=full&account-setup-A[legalEntityType]=individual&account-setup-A[capabilities][0]=card_payments&account-setup-A[capabilities][1]=transfers
[^s-idv]: Stripe, Identity verification for connected accounts（Verification requirements 和 Onboarding flows 两节）. https://docs.stripe.com/connect/identity-verification
[^s-api]: Stripe, Handle verification with the API（Accounts v2）. https://docs.stripe.com/connect/handling-api-verification?accounts-namespace=v2
[^s-hosted]: Stripe, Stripe-hosted onboarding（Accounts v2）. https://docs.stripe.com/connect/hosted-onboarding?accounts-namespace=v2
[^s-caps]: Stripe, Account capabilities and configurations（Accounts v2）. https://docs.stripe.com/connect/account-capabilities?accounts-namespace=v2
[^s-test]: Stripe, Testing account verification during API onboarding（Accounts v2，Test thresholds 一节）. https://docs.stripe.com/connect/testing-verification?accounts-namespace=v2
[^s-upcoming]: Stripe, Upcoming requirements updates. https://docs.stripe.com/connect/upcoming-requirements-updates
[^s-docs]: Stripe, Acceptable verification documents by country. https://docs.stripe.com/acceptable-verification-documents
[^s-ptr]: Stripe, Platform tax reporting for Connect platforms（private preview，支持 NZ）. https://docs.stripe.com/connect/platform-tax-reporting
[^s-ptr-c]: Stripe, Collection, validation and verification of tax reporting information (non-US)（NZ 个人需要 IRD 号；可以按时间或收款量设置执行门槛）. https://docs.stripe.com/connect/platform-tax-reporting/collection
[^s-av]: Stripe, Additional verifications（邀请制）. https://docs.stripe.com/connect/additional-verifications
[^s-av-id]: Stripe, Identity Document Additional Verifications. https://docs.stripe.com/connect/additional-verifications/identity-document
[^s-express]: Stripe, Express Dashboard（Notification Banner 一节）. https://docs.stripe.com/connect/express-dashboard
