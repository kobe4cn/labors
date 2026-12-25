# Organization 按类型扩展，应用层按组织范围隔离

本决定（2026-12-25，用户拍板，#2786 / 决策 D2）把 Organization 从「以企业身份发单的 Requester」扩展为「以组织身份使用平台、下设 Member 的一方」，能做什么由 Organization Type 决定，一个 Organization 可以同时有多种类型。按组织的数据隔离只做在应用层，暂不用 PostgreSQL 行级安全（RLS）。术语见 GLOSSARY 的 Organization、Organization Type、Member。

## 类型

- 首批三种：**Requesting**（现有的发单企业，存量 Organization 全部迁为此类型）、**Employment Partner**、**Training Provider**。政府、保险等真实场景出现再加。新增类型要改代码，因为每种类型对应一组功能；新接一家已有类型的机构只做配置。
- Requesting 自助注册，已有的 Organization 也可以由管理员自助加上；加上后不能撤销（Job、账本、评分挂在 Organization 上）。Employment Partner、Training Provider 只能由 Operator 授予（新建或给已有 Organization 加上）并指定首位管理员，也由 Operator 撤销；撤销后功能关闭，自有数据保留但不可访问，与 Worker 的关系失效。
- NZBN 对所有类型都必填。
- 管理员可以加入和移除 Member，所有类型通用；Requesting 类型下管理员另管付款方式和每人单张 Job 的花费上限（ADR 0010）。
- 只有加入带 Requesting 类型的 Organization 才获得 Requester 这一 Platform Role（修订 [ADR 0024](0024-unified-user-platform-and-organization-roles.md)）；Organization 后来加上 Requesting 时，现有成员同时获得。类型特有的 Organization Role 由 D3（#2787）决定。

## 为什么不另立 Partner 概念

另立概念要把成员关系、Organization Role、邀请移除、实时查成员关系再做一套，D1 的 Organization Role 也会分成两套。发单企业和合作机构的区别在能做什么，不在是什么；同一家社会企业既发单又推荐参与者时，一个 Organization 带两种类型，成员和账单不用拆成两份。

## 数据归属

- **Organization 自有数据**（如项目配置、个案笔记）：表上加 `organization_id`（NOT NULL，带外键），按组织隔离。
- **Worker 本人的数据**不属于任何 Organization，不加组织列，也不复制到机构名下。机构只能通过「Organization ↔ Worker」的关系在本人授权范围内看到；关系有哪几种、授权粒度、机构对 Worker 的评估记录归谁，都由 D4（#2788）决定。
- **发单侧沿用 ADR 0007**：Organization 名下的 Job、评分、Bad-faith Flag 等继续用多态的 `requester_id = orgId` 表达归属，不补组织列——补列只是重复已有信息，还要回填双写，不增加隔离保证。
- 平台不是多租户：Job 市场、Worker、账本全平台共享，继续禁用 Tenant。

## 为什么不用 RLS

- 测试大量依赖 `app/core/fakes` 的内存实现，RLS 只在真实数据库里生效，单元测试测不到这份保证。
- Operator 跨组织访问需要旁路角色；连接池上的会话变量必须严格包在事务里；多态的 `requester_id` 很难写成干净的策略。

RLS 留作可选的纵深防御，等对外 API（D8，#2792）让外部机构直接接入时再评估。D8 已评估，仍不引入，见 [ADR 0031](0031-partner-api-integration-webhook-bulk-import.md)。

## 后果

- 有组织自有数据的 repository 方法，组织范围是必填参数，不传就查不了。
- `app/core/repository-contract.ts` 的契约测试对 fakes 与 Postgres 都验证「A 组织查不到 B 组织的数据」。
- core 每次以组织身份操作都实时查 Organization Role，不缓存在会话里（同 ADR 0007）。
