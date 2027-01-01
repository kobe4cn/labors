# Consent、统一 Audit Log 与 Data Retention

本决定（2026-12-25，用户拍板，#2788 / 决策 D4）规定三件事：Worker 怎样把自己的数据分享给别人（Consent），平台怎样统一记录「谁对谁的什么数据做了什么」（Audit Log），以及个人数据保存多久（Data Retention）。术语见 GLOSSARY「隐私与审计」一节。它承接 [ADR 0025](0025-organization-types-and-app-layer-scoping.md) 留下的「Organization ↔ Worker 关系与授权粒度」，以及 [ADR 0026](0026-permission-model-and-four-eyes.md) 留下的「跨组织访问的审计」。

D4 现在只定结构和规则。具体有哪些数据类别、哪些用途，写在代码里，随第一个用到它的功能一起加（M4 技能护照、M7 合作机构端）。做法和 Permission 一样，有需求时才加。

## Consent

- **一条 Consent = 一个接收方 × 一组数据类别 × 一个用途**。
  - 接收方是一个 Organization，或一个 Share Link。
  - 数据类别和用途都从代码里的固定清单选，不能自由填写。
  - 「授权」这个词留给 Permission（D3），Consent 在中文里写「本人同意」。
- **给机构的 Consent 必须建立在已有的关系上**（比如 Worker 是某个 Employment Partner 的参与者）。关系结束，Consent 随之失效。机构不能要求超出这段关系用途的数据类别。关系有哪几种，在 M6 定名。
- **Share Link** 用来给平台外没有账号的人看，比如把技能护照发给雇主。它和机构 Consent 共用数据类别、期限、撤回和审计这套规则。它只给一个展示页面，不提供 API，也不能下载。
- **期限必填**。
  - 机构 Consent 跟着关系走，最长 12 个月，到期由本人续期。
  - Share Link 默认 30 天，最长 12 个月。
- **撤回只管以后，不追溯**。
  - 接收方从撤回那一刻起就看不到了。
  - 已经算进去的汇总报表不重算。
  - 已经看过或导出的明细，平台在技术上收不回来，由合作协议约束机构删除（列入律师确认清单）。
  - 撤回本身写进 Audit Log，并通知接收方。

### 明细与汇总

- 机构看名单上某个人的明细，必须有 Consent 覆盖对应的数据类别。机构看汇总，也只统计有 Consent 的人。
- 全平台的匿名汇总（第 5 波给政府的数据）不逐人取得 Consent。隐私政策里写明数据会用于统计，靠去标识化和隐藏小样本来保护。
- **小样本隐藏：任何一格少于 5 个不同 Worker 就不显示**。阈值写成代码里的一个常量。二次隐藏和随机取整，到第 5 波对外数据服务时再评估。

### Organization 方面的数据

- 机构写的个案笔记和内部评估属于 Organization 自有数据，按 ADR 0025 隔离。Worker 依据 IPP 6 仍有权查阅。
- 机构签发给 Worker、要放进技能护照的评估结果属于 Worker，作为可核验记录。细节由 D6（#2790）决定。
- Operator 访问 Organization 的个案数据，要由该 Organization 的管理员开一次有期限的支持访问，全程写进 Audit Log。这不叫 Consent，Consent 只指 Worker 本人的同意。定名和实现等 M7 再做。
- Worker 和 Employment Partner 之间有关系这件事本身，就会暴露福利身份，所以对 Requester 和其他 Worker 不可见（蓝图原则 3）。

## Audit Log

### 为什么和业务事件分开

R4 原本把「统一业务事件」和「审计日志」写成一件事。两者回答的问题不同：

- 审计回答「谁对谁的什么数据做了什么」，用于追责和隐私问询，要长期保存、不可修改。
- 业务事件回答「交易流程里发生了什么」，供匹配和数据分析用。

D4 只定 Audit Log。业务事件仓库留给 M12。现有的业务事件表（`worker_ban_events`、`bad_faith_flag_events`、`no_show_verdict_events` 等）很多被业务规则读取，比如 Reliability 计算和 Ban 门禁，所以照旧保留为领域数据，**另外**往 Audit Log 写一条。业务规则不读 Audit Log。

### 记什么

写操作，按「对别人的数据做了什么」来划分：

- Operator 的所有命令；
- Member 以组织身份对 Worker 做的操作；
- Consent 的授予、撤回、到期，Share Link 的创建和撤回；
- Operator Duty、Organization Role 的变更，Organization Type 的授予和撤销；
- 四眼原则下的发起、确认、驳回；
- 暂停删除的设置和取消；
- Data Retention 到期删除，操作人记为「系统」。

用户自己的日常交易操作（发单、Grab、提交完工）不记，它们属于业务事件。

读操作，只记三类：

1. 通过 Consent 或 Share Link 读 Worker 的数据，每次都记。Share Link 的访问者没有身份，只记时间和来源。
2. Operator 查看敏感资料：证件照、工作权利证明、明文的法定姓名和证件号、银行账户。这一条推翻了 [ADR 0021](0021-worker-identity-verification.md) 的「不做查看留痕」。ADR 0021 当时写明「点开查看明文要先有审计日志」，现在条件具备了。照片都经过 `/photos/:ref` 这一个入口下发，审计加在那里。查看类审计按 10 分钟窗口去重，口径见文末首发实现。
3. Operator 跨组织访问 Organization 的自有数据（ADR 0026）。

普通的列表页、详情页不记。

### 每条记录有什么、谁能看

- 字段：
  - 操作人（User，或者「系统」）；
  - 动作；
  - **数据主体**（是谁的数据）；
  - 对象；
  - 范围（平台或某个 Organization）；
  - 理由（有理由的操作才填）；
  - 时间。
- 只存 ID 和动作，不复制数据内容。这样某类个人数据到期删除时，不会和 Audit Log 冲突。
- Operator 要有新的 Permission「查看审计」才能看，默认放进普通运营 Duty。
- Worker 能看到「谁通过 Consent 或 Share Link 看了我的数据」。Operator 内部的审计记录不对 Worker 开放。Worker 依据 IPP 6 申请查阅时，由人工导出给本人。

### 存储

- 放在同一个 PostgreSQL 里，用一张总表。和现有的事件表一样，由触发器禁止修改和删除。
- 和业务操作在**同一个事务里**写入，业务写成功了，审计就一定在。
- 保存 7 年，到期删除。

### 现有事件表怎么接入

- 不回填历史。
- ADR 0026 的迁移会把命令的权限检查逐个搬进 core。每搬一个命令，顺带给它补写审计，一个命令一张票。
- 本身没有记录操作人的表（`dispute_loss_events`、`warranty_recovery_events`、账本）不单独接入，由引发它们的那条命令来记审计。
- `worker_identity_retention_holds` 取消暂停时会直接删行，丢失历史。补上审计后，这个缺口就没有了。

## Data Retention

- 每类个人数据在代码里登记四项：**保存多久、从哪天起算、什么情况下暂停、到期删除还是去标识化**。全部由调度进程执行。定位数据的清理现在要手动跑 CLI，也移进调度进程。
- 「暂停删除」（ADR 0021：调查中，或者有未结的 Dispute、Warranty Claim）从只管证件照扩大到这个 Worker 的全部类别。

初始表（期限都要律师确认）：

| 类别 | 期限 | 起算 | 到期 |
|---|---|---|---|
| 证件照、工作权利证明 | 12 个月（现状，ADR 0021、0023） | 最后一次活动 / 注销 | 删除 |
| 定位数据 | 90 天（现状） | 采集时 | 删除精确坐标，只保留距离档（within500m / 500mTo2km / beyond2km / unavailable，不含坐标；#3325 第 7 项） |
| 聊天、完工照片 | 2 年 | Assignment 结束 | 删除 |
| 账本、Payout、退款等财务记录 | 7 年 | 发生时 | 期满后去标识化 |
| 个人资料（姓名、电话、Credential 等） | 注销后 12 个月 | 注销 | 去标识化，只留下评分和账本还在引用的那条 User 记录，不含个人信息 |
| Audit Log | 7 年 | 写入时 | 删除 |

### 注销、查阅与更正

这里只定原则，功能另外开票：

- 注销不立即删除数据。注销后账号停用，并作为 Data Retention 的起算点。
- 本人依据 IPP 6/7 提出的查阅和更正请求，近期由 Operator 人工处理（法定期限 20 个工作日），用内部脚本导出，导出本身写进 Audit Log。
- 自助导出和 M4 技能护照的导出一起做。

### 跨境

目前没有跨境披露。部署在 ap-southeast-6（新西兰），地图用 LINZ，地址补全用 AddressFinder。Stripe、AWS 短信这类境外服务商代平台处理数据，按 Privacy Act 第 11 条属于代理，不算向境外披露。以后接入新的境外第三方服务时，要重新评估。

## 考虑过的其他做法

- **Consent 只按接收方，或只按数据类别**：只按接收方，机构一旦拿到同意，就能看全部数据。只按数据类别，说不清给了谁。不带用途，「为参加项目」的同意会被挪去做别的事。所以三者组合。
- **审计日志和业务事件合成一张表**：两者的保存期限、可见范围、读取方都不一样。合在一起以后，业务规则会去读审计，审计就没法只追加、不承担业务逻辑了。
- **记所有读操作**：数据量大，噪音也多。能定位到「敏感资料被谁看过」的，只有上面三类。
- **撤回后追溯删除**：已经离开平台的数据，平台收不回来。重算历史报表又会让已经交付的成果报告前后不一致。

## 律师确认清单

1. 收集个人信息时的告知文案（IPP 3）和 Consent 条款；
2. 全平台匿名汇总能否适用统计例外（IPP 10/11），小样本阈值 5 是否足够；
3. Data Retention 初始表里的各项期限（并入 #512）；
4. 合作协议里「撤回后删除已导出的数据」的条款；
5. 数据泄露通报流程（Privacy Act 第 6 部分），以及谁担任 Privacy Officer；
6. 上线前的隐私影响评估（PIA）。

## 后果

- 新增 Audit Log、Consent、Data Retention 三个模块。现有功能的行为不变。唯一新增的可见行为，是 Operator 查看敏感资料时会被记录。
- 证件照、明文身份信息的查看入口，可以在 Audit Log 上线后开放（ADR 0021 里等审计日志的那张票）。
- 对外分享数据的功能（M4、M7、M8）必须经过 Consent 检查，不能直接读 Worker 数据。

## 首发实现（2026-12）

首发按 #3097 的裁剪落地（子票 #3098–#3107、#3242，场景走通 #3109）。本节补记实现时的实际口径，正文其余部分不变。

**首发范围**：

1. 一张总表 `audit_log`，触发器禁止 UPDATE / DELETE（写法照 `worker_ban_events`）。字段：操作人（user id 或「系统」）、动作、数据主体、对象、范围（平台或某 Organization）、理由（可空）、时间。只存 ID 和动作，不复制数据内容。
2. 写操作审计：Operator 的全部写命令（动作码 40 个，按身份、Ban / Dispute / Warranty、资金、配置分 4 节，以 `app/core/audit-log.ts` 的 `AUDIT_ACTIONS` 为准），加上组织侧 12 个动作码：Organization 成员管理 4 个（`organizationMember.add`、`organizationMember.remove`、`organizationMember.setLimit`、`organizationMember.revokeLimit`），以及 Member 以组织身份（onBehalfOf）对 Worker 做的 8 种操作（`assignment.reject`、`worker.rate`、`noShow.reopen`、`dispute.escalate`、`warrantyClaim.raise`、`warrantyDispute.raise`、`requesterMark.set`、`requesterMark.remove`，理由留空）；个人单不记。
3. 敏感读审计：Operator 经 `/photos/:ref` 查看证件照、自拍、工作权利证明、Credential 证件照，以及 Payout 批次明细页和付款文件 CSV 里的明文银行账户。
4. 运营后台「审计记录」页：可按操作人、数据主体、动作、时间筛选，带分页。
5. 保存 7 年（见下）。

**不做（不开票）**：Consent、Share Link、Worker 查看「谁看了我的数据」；四眼审计（见 [ADR 0026](0026-permission-model-and-four-eyes.md)「首发范围补记」）；Operator 跨组织支持访问；Operator Duty / Organization Type 变更（代码里还没有这些命令）；业务事件仓库（M12）；历史回填；Data Retention 到期删除任务。另外：业务规则不读 Audit Log，现有事件表照旧保留。

**同事务写入用环境事务（`runAudited`）**：端口在 `app/core/audit-log.ts`（`AuditLog.runAudited`），PG 实现在 `app/db/postgres-audit-log.ts`——业务写与审计行同一事务提交，业务写成功则审计一定在；已处在环境事务里再调直接抛错，嵌套调用由调用方拍平。唯一的例外是 `payout.run`：它整段跑在 `withExclusiveLock`（`app/db/postgres-repository.ts`）的独立连接里，中途失败时已转账的账目必须留下、不能一起回滚，所以命令成功后在 `app/routes/operator.payouts.tsx` 用 `record()` 单独补写；审计补写失败只打一条固定文案，不改打款结果。

**法定姓名和证件号不记录**：首发没有任何页面解密回显这两项（`app/routes/photos.tsx` 读照片时只取 workerId 与 kind，密文不 return、不进 data、不打日志），没有需要审计的读点，所以不发「查看法定姓名 / 证件号」的动作码；以后开放明文回显入口时再补。

**保存 7 年只写在表注释里**（`drizzle/0107_lean_black_cat.sql` 的 `COMMENT ON TABLE audit_log`），到期删除任务不在首发。「到期删除」和「触发器禁止 DELETE」是一对矛盾：留到 Data Retention 实现时，用受控的维护路径（绕过触发器的专用迁移或存储过程，走审计）解决，届时另开 ADR 说明，首发不做。

**查看权限**：审计记录页首发 general 运营即可查看，不新增「查看审计」Permission。资金类动作的可见范围按用户对 #3107 的决定（2026-12-27）只给 finance 档的 Operator：集合是 `FINANCE_AUDIT_ACTIONS`（`app/core/audit-log.ts`，清单「资金」节全部 10 个码：`payout.run`、`additionalBonus.grant`、`payoutLine.recordResult`、`payoutBatch.recordResult`、`recovery.markCollecting`、`recovery.collect`、`recovery.writeOff`、`gatewayRefund.void`、`externalRefund.register`、`guaranteeOfflineTransfer.register`，加 `feeRate.schedule`、`feeRate.revoke`、`bankAccount.view`、`payoutFile.export`，共 14 个），general 运营在审计记录页看不到这组记录。其余码（含 Dispute / 质保 Dispute 的裁决码、`category.*`、`organizationMember.setLimit` / `revokeLimit`、`identityPhoto.view`、`credentialPhoto.view`）归 `NON_FINANCE_AUDIT_ACTIONS`，两档运营都能看。

**查看类审计去重（#3333 / #3443）**：只有三个查看码去重——`identityPhoto.view`、`credentialPhoto.view`、`bankAccount.view`（集合 `VIEW_AUDIT_ACTIONS`，`app/core/audit-log.ts`），经 `recordView` 写入，刷新页面、重复请求、Range 请求不再反复刷屏。资金类与操作类审计不走去重、每次都记，`payoutFile.export` 不在集合里，下载付款文件每次都记。去重键是操作人 userId + 动作 + 数据主体（type + id）+ 对象（type + id），可空字段以 null 参与。窗口 10 分钟：距上一条同键记录**严格小于** 10 分钟算重复、跳过不写，恰好 10 分钟再记一条；时间以数据库 `now()` 为准（PG 适配器 `app/db/postgres-audit-log.ts` 的窗口条件与写入同源，两边口径由合约用例锁）。实现细节三条：同一批条目里同键的只留第一条；操作人为「系统」的条目整批拒绝（system 没有 userId 进不了去重键，目前也没有 system 的敏感读）；窗口内用 `record` 写下的同键查看码记录同样在窗口内，会让 `recordView` 跳过这一条。并发时先查后写不加锁，先查和后写也不在同一个事务里，多个请求同时查不到对方的记录时会各记一条——可能多记，宁可多记、不漏记。去重查询或写入失败直接抛错：审计写在敏感内容下发之前（`/photos/:ref` 先写审计再从存储读照片；Payout 批次明细页的账号随批次一起查出，但先写审计再组装响应），请求失败，敏感内容不下发。`bankAccount.view` 同时属于 `FINANCE_AUDIT_ACTIONS`——那个集合只控制审计记录页上谁能看到（finance 档），与去重无关，它被去重是有意的。
