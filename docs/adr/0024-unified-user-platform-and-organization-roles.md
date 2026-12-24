# 统一 User：Platform Role 与 Organization Role 两层

本决定（2026-12-25，用户拍板，#2785 / 决策 D1）推翻 #7 的「一个手机号只对应一个角色」：一个手机号对应一个 User，同一个 User 可以有多个角色。角色分两层，见 GLOSSARY「参与方」一节的 User、Platform Role、Organization Role。

- **Platform Role** 是全局身份：Worker、Requester、Operator。Worker 接单、Requester 以个人身份发单都是个人行为，不属于任何组织。
- **Organization Role** 挂在「User × Organization」上，只在该组织内有效。现有的管理员和普通 Member 属于这一层；以后的机构管理员、就业顾问、评估人也放在这一层，具体取值和权限由 D2（#2786）、D3（#2787）决定。
- 机构员工也是 User，可以只有 Organization Role、没有任何 Platform Role。
- 加入 Organization（现有的发单企业）即获得 Requester 这一 Platform Role。`/requester` 端「发单人是 Requester」的前提因此不变。（修订：[ADR 0025](0025-organization-types-and-app-layer-scoping.md) 改为只有加入带 Requesting 类型的 Organization 才获得 Requester。）

## 为什么不按端分库

另一种做法是每端（Requester、Worker、机构）各有一套用户表和认证表，同一个手机号在每端是独立账号。我们否决了它：

- 聊天、双向 Rating、通知、账本、Dispute 双方都用同一个 User 指代「人」。分库以后，这些都得改成多态引用，或者每端各存一份。
- 「不能抢自己的单」只能拿手机号去比对，换个号就能绕过。
- 蓝图要求六条产品线共用一套身份。技能护照、就业项目、授权与审计都要把参与者、Worker、机构员工认成同一个人。
- 认证只有手机号加 OTP，每端各存一份没有带来任何隔离。

分入口登录（`/requester`、`/worker` 各有自己的登录页）保留下来：入口只决定登录后进哪一端；对新手机号，入口还决定注册成哪种 Platform Role。会话只有一个，所有端共用。

## Operator 互斥

Operator 不能同时是 Worker、Requester 或任何 Organization 的 Member，运营人员想接单或发单要用另一个手机号。这样不用给四眼原则补「不能处理自己的 Dispute、Credential」这类规则，ADR 0006 的权限列也不用动。D3 如果把 Operator 改成平台组织下的 Organization Role，这条互斥约束原样带过去。

## 不设「当前身份」

会话里不保存当前角色，URL 就是上下文：访问 `/worker/*` 检查 User 有没有 Worker 角色，其他端同理。推送链接里的地址永远和权限判断一致。导航栏给有多个角色的人提供切换入口；登录后和访问首页时，跳到上次用过的那一端。

## 后果

- **自用禁止规则**由核心层拒绝，不只在界面上隐藏：不能 Grab 自己或自己所在 Organization 发布的 Job（Auto-Grab 与新单推送同样排除），不能把自己设为 Favorite，不能 Block 自己，也不能给自己评分。
- Worker 与 Requester 可以自助开通，开通后不能放弃（账本、Assignment、评分都挂在这个 User 上）。开通 Worker 不绕过身份核验和工作权利核验。
- **迁移原则**：新旧并存。新的「User × Platform Role」存储作为唯一可信来源，`users.role` 在过渡期双写，直到读取方全部迁走再删除。每一步保持现有测试全绿。**自用禁止规则必须在开放多角色之前上线。** 具体步骤记录在 #2785。
