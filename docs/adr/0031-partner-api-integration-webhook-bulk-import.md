# 对外 API：Integration 身份、API Key、瘦 Webhook 与两步式批量导入

本决定（2026-12-25，用户拍板，#2792 / 决策 D8）规定外部机构的系统怎样接入平台：用什么风格、以什么身份调用、凭证怎么发放和轮换、版本怎么兼容、Webhook 怎样可靠送达、批量导入怎么处理部分失败，以及这些和 D2、D3、D4 怎么衔接。术语 Integration 见 GLOSSARY。通用约定（错误格式、分页、幂等、签名等）写在 [docs/api/conventions.md](../api/conventions.md)。

现状：
- 只有页面加表单 action（React Router），唯一的机器入口是接收 Stripe 回调的 `payments/stripe/webhook`。
- 没有 outbox，没有对外发送的重试机制；调度进程默认 60 秒一轮，已有 Postgres LISTEN。
- Web 服务在 ECS 上自动伸缩，有多个 task。

D8 现在只定结构和规则。具体有哪些端点、哪些事件、CSV 有哪些列，随第一个用到它的功能（M7 合作机构端、M10 学习市场）一起加，和 D4 的数据类别、用途一样有需求才加。R10 在第 3 波，现在不开实施票。

## 风格与分层

- **REST + JSON**，用 OpenAPI 3.1 描述，作为对外契约。OpenAPI 文件随第一个端点一起建。
- 路由只做适配：解析请求、鉴权、调 core 命令、序列化。Permission、组织范围、Consent 的检查都在 core 里做（ADR 0025、0026），API 没有新的取数路径，只多了一个入口。
- 机构接口放在 `/api/partner/v1/...`。
- **和 #29（Worker API）共用 core 和通用约定，不共用鉴权和路径**。#29 是第一方客户端，以 Worker 本人身份登录；本 API 的调用方是第三方系统。#29 的鉴权另定。

不选 GraphQL：字段级授权和逐个数据主体的 Consent 检查、审计会复杂得多，对接方多是小机构，REST 门槛最低。

## 调用方身份：Integration

- core 原本只认 User。机构系统调用时，身份是一个新的主体 **Integration**：属于一个 Organization，由该 Organization 的管理员创建和撤销，像 Member 一样被分配 Organization Role，以自己的名义调用。
- core 的检查从「某个 User 在某个范围内有没有某个 Permission」扩成「某个 User 或 Integration……」（修订 ADR 0026 的表述，规则不变）。
- Audit Log 的操作人从「User 或系统」扩成「User、Integration 或系统」（修订 ADR 0027）；Integration 操作时同时记下所用 API Key 的 ID。

权限上限：

- Integration **不能拿管理员角色**，不能增删 Member、不能创建别的 Integration，**不能参与四眼原则下的任何操作**。
- **第一版只给 Employment Partner、Training Provider 类型开放**。Requesting 类型的 Integration 意味着机器发单、花钱，而花费上限是 Member 的属性；等 M9（企业批量发单）时连同花费上限一起定。

生命周期：

- 管理员创建、撤销 Integration，生成、撤销 API Key，都写进 Audit Log。
- 撤销 Organization Type 时，挂在这个类型上的 Integration 随之失效，和 Member 的角色一样。
- Operator 有新的 Permission「停用 Integration」，放进普通运营 Duty，用于 key 泄露而机构联系不上的情况。停用必须填理由，并通知该 Organization 的管理员；只有管理员能恢复，恢复时必须换新 key。

考虑过的其他做法：
- **以某个 Member 的身份调用**：core 不用改，但这个人离职集成就断，审计里显示的是人而不是机器。
- **OAuth 授权码，由 Member 授权第三方应用**：适合「一个 SaaS 接很多家机构」，现在没有这种需求。

## 凭证：API Key

- 每个 Integration 持有 API Key。密钥只在生成时显示一次，平台只存哈希；带可识别的前缀（如 `wk_live_`），方便泄露扫描和排查。
- 每个 Integration **最多同时两把有效 key**，用来无缝轮换；撤销立即生效。
- **key 必须有到期日，最长 12 个月**（和 Consent 的上限一致），到期前通知管理员。
- 只接受 HTTPS。

不选 OAuth2 client credentials：对方要多实现换 token 一步，我们也要做 token 端点，小机构负担大。以后政府系统要求 OAuth 时，在同一个 Integration 上加一种换 token 的方式，模型不变。

## 版本与兼容

- 主版本号放在 URL（`/v1`）。
- 加字段、加可选参数、加事件类型都是兼容变更，对方必须忽略不认识的字段和事件类型。
- 删字段、改语义是破坏性变更，出 `v2`。旧版本发出弃用通知后**至少保留 12 个月**，响应头带 `Deprecation` 和 `Sunset`。

不做按日期的版本（Stripe 式）：每个日期版本都要维护一层转换，对我们的规模不划算。

## Consent 与审计

- **Worker 给 Organization 的 Consent 覆盖该 Organization 的 Integration**：接收方仍是 Organization，Member 和 Integration 只要有对应的 Organization Role 就能用。Worker 在「谁看了我的数据」里看到「某机构（系统接入）」。不要求 Worker 另外同意「允许系统读取」：数据从机构系统流出和 Member 手动导出没有本质区别，都靠合作协议约束；分开同意只会让 Worker 搞不清同意了什么。
- 通过 API 经 Consent 读 Worker 数据，按 ADR 0027 每次都记，**每个数据主体一条审计记录**：一次列表返回多少个 Worker 就写多少条。列表接口默认每页 50 条、最多 100 条，限住单次请求的审计量。
- 读 Organization 自有数据不记读审计，和网页端一致。

## Webhook

- **瘦事件**：只带事件 ID、事件类型、对象 ID 和时间，不带数据内容。对方收到后回调 API 取数据，取数时走 Consent 检查和审计。这样 Consent 和审计只有 API 一个关口；胖事件在重试送达时可能已经越过 Consent 撤回，也不在读审计里。
- **订阅挂在 Integration 上**：每个 Integration 登记一到多个接收 URL，各自订阅事件类型；能订阅的事件以它的 Organization Role 能读到的对象为限。Integration 停用或失效，订阅随之停止。
- **投递**：
  - 待发事件写进 outbox 表，和业务操作在同一个事务里写入（同 Audit Log），业务写成功事件就一定在。
  - 由调度进程投递，用 NOTIFY 唤醒，不等 60 秒一轮。
  - 至少送达一次，不保证顺序，对方按事件 ID 去重。
- **签名**：采用 Standard Webhooks 规范，HMAC-SHA256，签名对象是事件 ID、时间戳和 body；每个接收 URL 一个 secret，可以轮换。对方能直接用现成的库验签。
- **重试与告警**：失败按指数退避，约 24 小时内重试 8 次；连续失败满 3 天停用该接收 URL 并通知管理员。
- **投递记录**对该 Organization 的管理员可见，保存 30 天，可以手动重发。

## 批量导入

- **先只做机构端页面上传 CSV**，由 Member 操作。API 的批量端点等有对接方要求再加。
- **两步走**：上传后先预检，出逐行报告；Member 确认后只导入通过的行；失败行可以导出成 CSV，改好再传。每一行调用和 API 同一个 core 命令，校验规则只有一份。
- 导入批次写进 Audit Log：谁、文件哈希、成功几行、失败几行。
- 导出只导出汇总，或者只导出 Consent 覆盖的明细。

不选「全部通过才导入」：对方的表格往往有几行脏数据，一行错整批重来太折腾。不选「逐行导入、跳过失败行」：Member 在导入前看不到会发生什么。

### 不创建 User，不暴露谁在平台上

API 和 CSV 导入**永远不创建 User，也不在本人 Consent 之前关联到已有的 Worker**。导入只生成待接受的推荐（推荐码或邀请），本人注册或登录后自己接受，关系才建立，再由本人授予 Consent。导入时填的手机号只用来发邀请短信；手机号对应的 User 是否存在，不告诉机构，否则机构能借此探测谁在平台上，进而推断福利身份（蓝图原则 3）。推荐的定名放到 M6。

## 限流

- 在应用层按 Integration 计数，计数存在 Postgres（固定窗口），因为 Web 有多个 task，内存计数不准。超限返回 429 和 `Retry-After`。
- 默认每个 Integration 每分钟 120 次，写成常量，可以按 Integration 单独调高。
- 暂不加 AWS WAF：按 IP 限流区分不了 Integration，等真遇到滥用再加。

## 幂等

所有会创建或改变状态的 POST **必须带 `Idempotency-Key`**，缺了返回 400。同一个 Integration 用同一个 key 重放时返回第一次的结果；key 相同但 body 不同返回 422；key 保存 24 小时。机构系统多会在超时后重试，不强制就会重复推荐、重复写入记录。

## RLS

ADR 0025 把 PostgreSQL 行级安全留到「外部机构直接接入」时再评估。D8 评估后结论是**仍不引入**：API 不绕过 core，组织范围仍是 repository 的必填参数，隔离保证和网页端相同，`repository-contract.ts` 的契约测试已覆盖。

## 测试环境

给对接方的是**一套单独部署的测试环境**，用假数据，有独立的 Integration 和 key，等第一家试点机构开始对接时再开。不在生产环境里分测试和正式两种 key：那样测试数据会和真实 Worker 数据混在同一个库里，Consent、审计、统计都得排除测试数据。

## 后果

- 新增 Integration、API Key、Webhook 订阅与 outbox、导入批次、限流计数、幂等键几张表，都在第 3 波 R10 落地。
- core 的操作人类型扩成 User 或 Integration；Permission 检查和 Audit Log 的操作人字段随之扩展，现有命令行为不变。
- ADR 0025 关于 RLS 的保留意见关闭；ADR 0026、0027 中「操作人是 User」的表述扩展为包含 Integration。
- #29 遵循本 ADR 的通用约定，鉴权另定。
