# Runbook

部署 / 迁移的操作手册。条目按「先跑什么、结果不对怎么办」写，每条只放
当下确实会遇到的事，不预演将来。

## 迁移 0011 前的预检（users.operator_permission CHECK）

迁移文件 `drizzle/0011_users_operator_permission_check.sql` 给
`users.operator_permission` 加两条 CHECK：值只能是 `general` / `finance`
（或 NULL），且设了权限的行 `role` 必须是 `operator`。线上若有脏值，
`ADD CONSTRAINT` 会因 23514 失败。

执行迁移前先在目标库跑这条预检 SQL（#216 的约定）：

```sql
SELECT id FROM users
WHERE operator_permission IS NOT NULL
  AND (operator_permission NOT IN ('general', 'finance') OR role <> 'operator');
```

- 查出 0 行：直接 `npm run db:migrate`。
- 查出行：先人工处理这些行（改正或清空 `operator_permission`，以业务
  判断为准），确认预检返回 0 行后再迁移。不要绕过预检硬跑。

注意（#216 / #267 评审结论）：`drizzle-kit migrate` 撞上 CHECK 约束时
只返回 exit 1、**不打印原因**（23514 整批回滚，表结构不变），别到日志里
找解释——先跑上面的预检。

## 定位保存期限清理（#212）

Acceptance 满或 Dispute 结案满 90 天的 Assignment，把两组定位
（Check-in 与 Completion Evidence）清空；照片、状态、金额等一概不动
（#462、#463）。清理是手动入口（#464），不接 CI：

```sh
npm run db:purge-locations
```

- **在哪个环境、怎么执行**：在带开发依赖的仓库检出里执行（`npm ci`
  之后）——生产镜像只有 `build/` 和生产依赖，没有 `tsx` 和 `app/`
  源码，容器里跑不了。`DATABASE_URL` 指向目标库，跑法同
  `npm run db:migrate`；清理本身可以带 `NODE_ENV=production` 运行。
  没设 `DATABASE_URL` 时脚本会读仓库检出里的 `.env`，执行前先确认
  指向的是哪个库。
- **建议的触发方式**：主机 cron 或部署平台的定时任务，建议每天一次。
- **可以重复执行**：已清空的 Assignment 不再命中，重复执行打印并返回
  0 条，没有副作用；不需要赶在某个时间点前执行。

成功只打一行清理条数（`已清空 N 条 Assignment 的定位`），不含坐标和
Assignment / Job 的 id；失败时退出码 1，错误信息不带连接串。

## 定时推进调度进程（#560）

到期推进（advanceToNow 的到期规则：72 小时自动 Acceptance、48 小时自动
Dispute、验收提醒、2 小时 Variation 超时拒绝，以及 Job 过期（#391 / #393）、
Warranty Claim 超时（#356）、Recovery 滞留（#333）等注入规则）不随 Web
服务跑——Web 多实例部署，进程里不能起定时器（PROJECT.md「安全与部署
约定」）。这些规则由一个独立调度进程常驻执行，部署时要额外多跑一个
容器：

```sh
npm run scheduler
```

- **怎么跑**：用和 Web 相同的镜像另起一个容器，启动命令改成
  `npm run scheduler`（即 `node build/scheduler/scheduler-cli.js`）；
  容器健康检查用下面「调度进程健康检查（#790）」的命令。
  镜像运行阶段已带上完整 `build/`（包括 `build/scheduler/`），
  `npm run build` 在打 Web 产物的同时也用 `vite.scheduler.config.ts`
  打出了这个入口，不需要单独构建。
- **环境变量**：由编排平台注入（镜像里没有 `.env`），和 Web 容器相同。
  调度进程实际要读的是 `DATABASE_URL`（必需）和照片存储——4 个 `S3_*`
  全配走 S3 兼容存储，全不配时走 `PHOTO_DIR`，只配一部分会启动失败。
  短信同 Web：生产环境必须配齐 4 个 `AWS_SMS_*`（#796，见 `.env.example`），
  缺任何一项时 Web 服务启动即以非 0 退出码退出、日志只列缺的变量名，
  调度进程启动组装 marketplace 时同样以退出码 1 退出。`SESSION_SECRET`、`APP_ORIGIN`
  调度进程不读，带上没关系。另加可选的
  `ADVANCE_INTERVAL_MS`（毫秒，默认 60000，只接受正整数、不超过
  2147483647，含义见 `.env.example` 的说明）：空串或非法值时启动失败、
  退出码 1，报错是「ADVANCE_INTERVAL_MS 非法：……」，不回显原值
  （`app/scheduler.server.ts`）。
- **只跑一份**：固定 1 个副本，不随 Web 扩容；Web 服务（含多实例）不做
  推进。误起两份时由 `exclusive("advance")` 数据库锁（`app/core/marketplace/
  advance.ts`，PostgreSQL advisory 事务锁）兜底，不会并发推进——注意锁是
  **排队等待**：第二份会等前一轮结束后再串行跑自己的一轮，不是跳过。
- **发布即推送**：发布即推送依赖调度进程的 LISTEN 连接（#1167，监听
  `job_opened` channel，独立连接、不占连接池），收到 NOTIFY 立即跑一轮
  推进，不用等定时扫描；连接断开会自动重连，重连成功后补跑一轮，补上
  断开期间漏掉的事件。60 秒定时扫描保留，是兜底。
- **日志**（都打到 stderr）：
  - 启动时一行 `[scheduler] 定时推进已启动：每 <间隔> 毫秒执行一次
    advanceToNow`，LISTEN 连上后再一行 `[scheduler] 已 LISTEN
    job_opened…`；LISTEN 断开、重连也各有一行日志（`app/db/pg-listener.ts`）。
    正常的轮次不打日志。
  - 单轮出错时一行 `[advance] 定时推进失败：<脱敏后的错误>`，进程不
    退出，下一轮照常跑。#796 起生产短信用 AWS（`AWS_SMS_*` 配齐），带
    短信的到期规则在短信发送失败（如凭据失效）时会报这一行，进程同样
    不退出。
  - 启动时配置有错（缺 `DATABASE_URL`、`S3_*` 不全、`AWS_SMS_*` 不全、
    间隔非法）只打错误信息（短信配置只列缺的变量名，不带值），退出码 1；
    LISTEN 首次连接失败同样以非 0 退出（`#1167`）。
- **停止**：收到 SIGTERM 先停 LISTEN 连接，再等本轮（含 trigger 的补跑）
  结束后关连接池退出（`app/scheduler-cli.ts` 的 `createShutdown`，#789）。
  编排平台的停止宽限期要比一轮的耗时长。

## 调度进程健康检查（#790）

调度进程是单副本常驻进程，挂了不会有请求失败来暴露——用下面这条命令
检查它是否还在推进（Web 的 `/healthz` 复用同一判定，见本节最后一条）：

```sh
npm run scheduler:health
```

- **怎么跑**：`node build/scheduler/scheduler-health-cli.js`（即
  `npm run scheduler:health`），在带 `build/` 的镜像或仓库检出里执行；
  只读 `DATABASE_URL`（必需）和可选的 `ADVANCE_STALE_AFTER_MS`，不需要
  照片存储、`SESSION_SECRET`、`APP_ORIGIN`。跑完即退出，适合当部署平台
  的容器健康检查 / 存活探针，不影响调度进程本身。
- **判定**：`system_state.last_advanced_at` 距今不超过阈值就健康，正好
  等于阈值算健康；落后、超前两个方向都比。
  - 落后超过阈值：调度进程没在推进（停了，或每轮都失败，见下面
    「告警建议」）。
  - 时钟超前超过阈值也算不健康（#895）：`last_advanced_at` 比当前时间
    还晚，通常是调度机器的时钟走快后被校回。之后每轮推进都抛
    `clock moved backwards`（调度进程日志里是
    `[advance] 定时推进失败：…`），`last_advanced_at` 停在那个未来值上
    不更新，要等真实时间追上才恢复——期间推进是停的。小幅超前（机器
    之间的时钟差）仍算健康。
- **退出码**：0 = 健康；1 = 不健康（落后或超前超过阈值、从未推进、连不上
  库或 `ADVANCE_STALE_AFTER_MS` 非法）。stdout 打一行
  「距上次推进 N 秒 / 阈值 M 秒」（从未推进时是
  「从未推进 / 阈值 M 秒」），不含业务数据；失败原因打在 stderr。
  **以退出码为准**：秒数向下取整，落后超过阈值 1 毫秒时显示的仍是
  「距上次推进 600 秒 / 阈值 600 秒」，时钟超前超过阈值时显示
  「距上次推进 0 秒 / 阈值 600 秒」——单看文字都像健康。
- **阈值变量**：`ADVANCE_STALE_AFTER_MS`，毫秒、正整数，不设时默认
  600000（10 分钟）。建议不低于 `ADVANCE_INTERVAL_MS` 的 2 倍——阈值
  比间隔还小的话，一轮正常耗时（或一次短暂卡顿）就会误报。
  **留空串算非法**（只有不设才用默认值）：写成 `ADVANCE_STALE_AFTER_MS=`
  （compose 的 `environment:` 里留空值就会出现）时健康检查一直报不健康，
  CLI 每次退出码 1、`/healthz` 每次 500；要用默认值就把这一项整行删掉。
- **告警建议**：
  - 单次退出码 1 先不动作：一轮推进慢、数据库抖动都会造成瞬时超阈，
    连续 2–3 次退出码 1 再告警或重启，避免抖动告警风暴。
  - 新库（或清库后）从未推进时退出码恒为 1：调度进程第一轮跑完前这是
    正常的，接入告警时把「部署后前几分钟」考虑进去。
  - 调度进程每轮全失败时 `last_advanced_at` 不更新（只在整轮成功后写），
    这条检查能发现「进程活着但每轮都报错」的状态，别只盯进程存活。
  - 退出码 1 且显示「距上次推进 0 秒」是时钟超前超过阈值：到调度进程
    日志里找 `clock moved backwards`。
- **Web `/healthz`**（#791）：不需要登录，响应带
  `Cache-Control: no-store`；响应体是 JSON，只有 `ok` 和
  `advanceLagSeconds` 两个键（例如
  `{"ok":true,"advanceLagSeconds":12}`），不含业务数据。
  - 推进落后超过阈值、时钟超前超过阈值、从未推进：都是 **200 且
    `ok:false`**（`advanceLagSeconds` 依次是落后的秒数、0、null）。有意
    不回 503——Web 自己是好的，别让负载均衡把 Web 实例摘掉；监控要看
    响应体的 `ok`，不能只看状态码。
  - 连不上库，或读 `system_state` 超过 2 秒（例如迁移期间表被锁住）：
    503，响应体 `{"ok":false,"advanceLagSeconds":null}`，原因只打在 Web
    日志里（`[healthz] 读取 system_state 失败：…`）。
  - `ADVANCE_STALE_AFTER_MS` 非法（含空串）：500，是配置错误。

## Stripe 收款配置（#1180）

发布 Job 收款（创建 PaymentIntent）走 Stripe（ADR 0010）。生产环境
三个变量都必须配、且必须用 live 密钥；任何一项不满足时收款开关关闭，
Requester 发布 Job 得到 503（页面上是「在线支付尚未开放」），Job 不会
创建。#1452 起开发和生产走同一个 Stripe 适配器：三个变量开发和生产都
必须配，缺任何一个 Web 服务（和 `npm run dev`）拒绝启动，报错点名缺的
变量。开发用 Stripe 测试密钥（`sk_test_` / `pk_test_`，视同已放行，不用
设 `STRIPE_ALLOW_TEST_KEYS`；`sk_live_`、`rk_live_`、`pk_live_` 拒绝
启动），发布后要靠 `stripe listen` 转发回调才会确认付款。只有 Vitest
经 `PAYMENT_GATEWAY=fake` 用 Fake 网关。Job 详情页加价、批准 Variation
在开发和生产都暂不可用（Stripe 适配器不支持补扣）。

- **必配变量**（`.env.example` 有注释模板，值去首尾空白后判空）：
  - `STRIPE_SECRET_KEY`：必须 `sk_live_` 前缀。
  - `STRIPE_PUBLISHABLE_KEY`：必须 `pk_live_` 前缀，且与 secret 同为
    live（一 live 一 test 判模式不一致、开关关闭）。
  - `STRIPE_WEBHOOK_SECRET`：必填——缺了回调推不动付款，Job 会卡在
    pendingPayment，开关同样关闭（不发告警，只有发布 503）。
  受限密钥 `rk_live_` 前缀目前不认（判成未知格式、开关关闭）；要支持
  另开票。
- **放行开关 `STRIPE_ALLOW_TEST_KEYS`**：只给预发布环境在生产配置上用
  测试密钥临时联调时设置，只有字面 `true`（去首尾空白后）放行，
  `1`、`TRUE` 都不放行。生产 live 环境不应设置；联调结束立即去掉。
  开着的测试模式页面上会显示「测试支付」提示。
- **可选的请求地址 `STRIPE_API_BASE`**（#1451）：把服务端 Stripe SDK 的
  请求发到指定地址。必须是 `https://主机[:端口]`，或本机的
  `http://127.0.0.1[:端口]` / `http://localhost[:端口]`（给测试替身用），
  不带路径、查询、片段和用户名。本机替身优先写 `http://127.0.0.1:端口`：
  Node 17 起 `localhost` 可能先解析成 IPv6 的 `::1`，替身只监听
  127.0.0.1 时会连不上。不配或留空用 Stripe 官方地址，生产正常
  运行不要配；开发和生产配了不合规的值都拒绝启动，报错只写变量名
  `STRIPE_API_BASE`、不带值。判定在 `app/config/api-base-url.ts`
  （`parseApiBaseUrl`），不经过收款开关、不发告警。
- **发布 503 怎么排查**：先看日志有没有下面的 ops-alert 行——有就按
  原因修；没有通常是缺密钥或缺回调密钥（没配全不发告警），直接核对
  三个环境变量。判定逻辑在 `app/payments/stripe-config.ts`
  （`evaluateStripeCollection`）。

### 告警 `[ops-alert] stripe-collection-disabled`

配置错误（不是没配全）的发布请求被拒时打一行，每次被拒恰好一行，
内容只有变量名和原因，不含任何密钥值：

```
[ops-alert] stripe-collection-disabled var=STRIPE_SECRET_KEY reason=test-key
```

`reason=` 的取值与处理：

- `test-key`：生产配了测试密钥且没放行。`var` 固定显示
  `STRIPE_SECRET_KEY`，但走到这一步时两个密钥都是 test（模式不一致
  会先报 `mode-mismatch`），所以 secret 和 publishable **都**换成 live；
  只换 secret 下一次会变成 `mode-mismatch`。预发布联调则改为临时设置
  `STRIPE_ALLOW_TEST_KEYS=true`。
- `mode-mismatch`：secret 与 publishable 一 live 一 test（`var` 同样
  固定显示 `STRIPE_SECRET_KEY`）。生产上把 test 的那个换成 live，两个
  都用 live；不要把 live 的换成 test，否则接着会被 `test-key` 拒。
- `unknown-key-format`：`var` 指向的密钥前缀既非 live 也非 test
  （占位符、受限密钥 `rk_live_` 等）。换成正确前缀的密钥。

处理步骤：按原因在配置源里换/补正确的密钥 → 重新部署或重启 Web 实例
（开关判定是调用时读的，但网关是进程内单例、创建后不再换密钥，只改环境
变量不重启会出现「判定已放行、网关仍用旧 secret」；不用等定时任务）→ 让 Requester 重新发布一次确认
恢复。告警按行计数聚合：偶发一两行通常是单个请求，持续出现说明配置
没修对。

## 地址补全配置（#441、#1358）

发布 Job 时输入地址的自动补全走 AddressFinder NZ（ADR 0011）。两个凭据
`ADDRESSFINDER_KEY` / `ADDRESSFINDER_SECRET` 可选，要么全配、要么全不配：
全不配时补全关闭，发布页退回手动输入，开发和生产都照常发布；只配一个是
配置错误，开发和生产都抛错，报错只列变量名。`.env.example` 有注释模板。

- **可选的上游地址 `ADDRESSFINDER_API_BASE`**（#1358）：把补全的 autocomplete /
  metadata 请求发到指定地址，只给本机的测试替身用（e2e 和 `npm run smoke:prod`
  就是这样指向进程内的桩，`scripts/external-api-stub.ts`）。必须是
  `https://主机[:端口]`，或本机的 `http://127.0.0.1[:端口]` /
  `http://localhost[:端口]`，不带路径、查询、片段和用户名。不配或留空用官方
  地址 `https://api.addressfinder.nz`，生产正常运行不要配。只在两个凭据都
  配了时才读：凭据全不配时它不生效，也不报错。
- **配了不合规的值**：开发和生产都在第一次组装地址补全时抛错，报错只写变量名
  `ADDRESSFINDER_API_BASE` 和规则、不带值。服务照常启动（启动判定目前不查
  这个变量，#1360 起加），之后 Requester 打开发布页 `/requester/jobs/new`
  得到 500（错误页「Something went wrong」），发布页的地址查询
  `/requester/address-lookup` 也是 500，其余页面不受影响。排查：在日志里搜
  `ADDRESSFINDER_API_BASE`，在配置源里改成合规的地址或删掉，再重新部署或
  重启 Web 实例。
- **判定位置**：`app/config/api-base-url.ts`（`parseApiBaseUrl`），和上面
  `STRIPE_API_BASE` 是同一个函数、同一套规则；接线在
  `app/address/address-lookup.server.ts`。补全请求本身失败（上游超时、非 2xx）
  不走这里：适配器不抛错，发布页退回手动输入（ADR 0011）。
