# Organization 名下的 Job 归属 Organization，另记发布的 Member

以 Organization 名义发布的 Job，Requester 记为 Organization 本身，另外记录是哪个 Member 发布的。付款、账本里的 Requester 账户也都是 Organization。Member 能发布、管理 Organization 的全部 Job；只有管理员能加入和移除 Member。每次以 Organization 名义操作时都实时查成员关系，不缓存在会话里，所以 Member 被移除后立即失去权限。（修订：[ADR 0025](0025-organization-types-and-app-layer-scoping.md) 把 Organization 扩展为多种类型，本 ADR 只适用于带 Requesting 类型的 Organization。）

## 为什么

- 物业公司、建材商这类客户是以公司身份付款、对账的。Job 和账本都挂在 Organization 上，「共享付款方式和账单」就自然成立，人员变动不影响已有 Job 和账目。
- 记录发布的 Member，可以追溯是谁发的单。

## 考虑过的其他方案

- **Job 仍记在个人名下，另加一个可空的 Organization 字段**：改动小，但付款方还是个人，共享付款和统一账单没有落点；Member 离职后，名下的 Job 和账目会变得难处理。

## 代价

按「Requester 是谁」判断归属的地方（如 Acceptance），都要先把当前用户换算成其所属的 Organization 再比对。
