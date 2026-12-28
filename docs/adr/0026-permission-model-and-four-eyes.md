# 权限模型：core 按范围检查 Permission，四眼原则成为通用规则

本决定（2026-12-25，用户拍板，#2787 / 决策 D3）在 [ADR 0024](0024-unified-user-platform-and-organization-roles.md) 的两层角色、[ADR 0025](0025-organization-types-and-app-layer-scoping.md) 的组织范围之上，定下授权怎么表达、检查放在哪、四眼原则怎么保留。术语见 GLOSSARY 的 Permission、Operator Duty、Organization Role、四眼原则。

## 授权的表达

- core 只问一个问题：**某个 User 在某个范围内有没有某个 Permission**。Permission 是 core 检查的最小单位，如「确认资金类裁决」「核销欠款」。
- Permission 和角色都由代码定义：Operator Duty（平台范围）与 Organization Role（Organization 范围）都是 Permission 的固定组合。后台只做分配，不能自建角色或组合 Permission。给角色加减 Permission 只改代码里的一处映射。
- 范围目前只有两种：**平台**（Operator Duty）和 **Organization**（Organization Role）。检查接口带范围参数，以后加更窄的范围（如 M6 的就业项目）不改调用方的写法。
- 可配置的权限集合等真实机构提出需求再做。新接一家机构的「配置」指建组织、加 Member、分配角色，不包括设计权限。

## Operator

- Operator 仍是 Platform Role，和其他身份互斥的规则不变（ADR 0024）。不另建一个「平台组织」把 Operator 放进 Organization Role：那个组织要绕开所有组织范围的隔离，互斥规则也会变得别扭。
- 普通运营和财务改称 **Operator Duty**，一个 Operator 可以同时有多个。**财务只含资金类 Permission，不再包含普通运营的权限**。迁移时，现有的财务 Operator 同时拿到普通运营和财务两个 Duty，行为不变。这样以后可以有只做财务、不审 Credential 的人，不用新增 Duty。
- Operator Duty 仍然只能由种子脚本或内部脚本设置，不做界面授予（同 ADR 0006）。
- 这一节修订 [ADR 0006](0006-operator-permission-column.md)：单值的权限字段改为 Duty 集合，财务不再包含普通运营。

## Organization Role

- 一个 Member 在同一个 Organization 里可以有多个 Organization Role。管理员**不自动**拥有其他角色的 Permission：管理成员和查看个案是两回事，符合「隐私默认关闭」。
- 类型特有的角色（就业顾问、评估人等）等 M6 和第一家试点机构的需求出来再定名。
- Requesting 类型下「能不能用付款方式」「单张 Job 花费上限」继续作为 Member 的属性，不做成 Permission：花费上限是数额，做成角色会让角色数量膨胀。

## 四眼原则

通用规则：**发起人不能确认自己发起的操作；确认人和驳回人都要有该操作要求的 Permission；发起、确认、驳回都留审计。** 确认之前操作不生效，账本不写、钱不动。驳回后可以重新发起。没有过期时间，发起人不能撤回。

适用的操作：

- 资金类 Dispute 裁决（已有，#1512、#1608、#2395）；
- **Write-off**；
- **手动发放的 Additional Bonus**：确认前不进 Payout。系统按周期或 Tier 自动发放的不走四眼。

选这两项，是因为它们都是平台单方面把钱给出去或者放弃收钱，单笔没有上限。Gateway 退款、Payout 登记是在记录外部已经发生的事，有审计就够。授予机构类型、设置 Operator Duty 等有界面时再定；设置 Duty 目前只能用脚本，已经受控。

实现上不先建通用的「待确认操作」框架。Dispute 现有的实现不动；Write-off 与手动 Additional Bonus 落地时，看清公共部分后再按需抽出。

## 检查放在 core

- core 命令接收操作人，在 core 里检查 Permission。路由层的 `requireOperator` 只负责未登录跳转和粗粒度的 403。理由和 ADR 0025 把组织范围设为 repository 必填参数一样：保证放在最底层，单元测试测得到，以后的对外 API（D8，#2792）也绕不过去。
- 现状是 Operator 的财务检查在路由层（`requireOperator(request, "finance")`），Organization 管理员检查和四眼检查在 core。迁移按命令逐个进行，新旧并存：某个命令在 core 里有了检查，才删它路由上的 `"finance"` 参数。

## 跨组织访问

- 不做代办（impersonation）。Operator 只通过运营后台里明确的 Operator 命令操作机构的数据，记录的操作人永远是 Operator 本人。
- Operator 默认能看 Organization 的基础信息和成员，看不到 Organization 自有的个案类数据，需要时由该 Organization 授权。每一次跨组织访问都写进统一审计（R4）。授权的粒度交给 D4（#2788）。

## 后果

- 新增 Permission、Operator Duty 都要改代码。分配给谁是运营或机构管理员的配置。
- Write-off 与手动 Additional Bonus 从立即生效改为两步，财务需要两个人才能完成这两项操作。
- 具体迁移步骤记录在 #2787。

## 首发范围补记（2026-12-27）

首发不启用本文的两项设计（#3076），原决定保留为后续方向，以后有需要时再按本文落地：

- **手动发放的 Additional Bonus 与 Write-off 不走四眼**：这两项的四眼确认首发不做，仍按现状一步生效、不经过「发起—确认」。理由：这是内部手工流程，线下一定有人确认。资金类 Dispute 裁决的四眼已经上线、不在本次决定范围内，照旧。
- **Operator Duty 集合首发不做**：Operator 身上仍是单值的权限字段，取值 general / finance 两档，finance 包含 general 的权限——资金操作只有 finance 能做，其余运营操作两种权限都能做，仍按 [ADR 0006](0006-operator-permission-column.md) 的现状，不做迁移。这与本文「## Operator」一节相反（财务只含资金类 Permission、不再包含普通运营，现有财务 Operator 同时拿到两个 Duty），该拆分首发不落地。

首发落地的实际口径（含资金类审计的可见范围）另见 [ADR 0027](0027-consent-audit-log-and-data-retention.md)「首发实现（2026-12）」一节。
