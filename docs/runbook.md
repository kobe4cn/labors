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

## 迁移 0064 前的预检（warranty_claims_one_open_per_assignment 重建）

迁移文件 `drizzle/0064_warranty_claims_raise_blocking.sql` 把同一
Assignment「至多一张挡住发起的 Claim」的部分唯一索引按新状态集合重建：
在旧的 open / accepted / repairSubmitted 之上加上 reassigned（#1685）。
只重建索引、不改数据；线上若有同一 Assignment 多张处于这些状态的
Claim（旧规则下 reassigned 期间可以再发起，历史数据可能已经这样），
`CREATE UNIQUE INDEX` 会失败。

执行迁移前先在目标库跑这条预检 SQL：

```sql
SELECT assignment_id, array_agg(id||':'||status)
FROM warranty_claims
WHERE status IN ('open','accepted','repairSubmitted','reassigned')
GROUP BY assignment_id HAVING count(*)>1;
```

- 查出 0 行：直接 `npm run db:migrate`。
- 查出行：先让另派单确认完成（Claim 变 closed）或取消另派（Claim 退回
  refused），新开的那张确认完成或取消（closed / refused 都不挡）；哪张
  该让路以业务判断为准、由人处理，确认预检返回 0 行后再迁移。不要绕过
  预检硬跑。

迁移文件开头的 DO 守卫会在有冲突数据时抛出带说明的错误（撞索引时
`drizzle-kit migrate` 本身只返回 exit 1、**不打印原因**，别到日志里找
解释——先跑上面的预检）。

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
  `npm run db:migrate`；对生产库连接串要带 `?sslmode=no-verify`（RDS
  强制 TLS 而代码不校验证书，不能写成 `sslmode=require`，拼法见
  `infra/README.md`「DATABASE_URL 与 TLS」）。清理本身可以带
  `NODE_ENV=production` 运行。
  没设 `DATABASE_URL` 时脚本会读仓库检出里的 `.env`，执行前先确认
  指向的是哪个库。
- **建议的触发方式**：主机 cron 或部署平台的定时任务，建议每天一次。
- **可以重复执行**：已清空的 Assignment 不再命中，重复执行打印并返回
  0 条，没有副作用；不需要赶在某个时间点前执行。

成功只打一行清理条数（`已清空 N 条 Assignment 的定位`），不含坐标和
Assignment / Job 的 id；失败时退出码 1，错误信息不带连接串。

## 上线配置（#1422）

Web 服务与调度进程在生产上读取的环境变量，逐个对照代码核对过（不是照
文档抄）。改动后名字以代码为准，用这条命令重扫，再加
`app/config/external-services.ts` 里按名单动态判定的常量
（`SMS_REQUIRED_ENV_VARS`、`ADDRESS_LOOKUP_ENV_VARS`、`S3_REQUIRED_ENV_VARS`、
`TRANSLATE_REQUIRED_ENV_VAR`、`STRIPE_REQUIRED_ENV_VARS`）和 grep 看不到
字面量的几处（`readStripeEnv` 按参数名读 `STRIPE_ALLOW_TEST_KEYS` /
`STRIPE_API_BASE`，`startupEnv().PAYMENT_GATEWAY`，银行密钥的
`process.env[ENV_VAR]`）；`HOST` / `PORT` 由 Web 入口
`app/web-server-cli.ts` 读（#3987 前是 react-router-serve；入口拿到的是
整个 `process.env`、按属性名取值，这条 grep 列不出它们）、`NODE_ENV` 由
Dockerfile 固定，仓库代码里没有字面量：

```sh
git grep -nE 'process\.env' -- app scripts ':!*.test.ts'
```

启动判定统一在 `evaluateExternalServices`
（`app/config/external-services.ts`）：生产 Web 缺必填项、用了开发回退
密钥、`PAYMENT_GATEWAY` 设了非空值，都在 `app/entry.server.tsx` 加载时
**启动即失败**，日志逐行列出问题、不回显值（#1711 起含 Web 核心三项）；
调度进程挂点在 `app/scheduler-cli.ts`，走同一判定但**不读**
`SESSION_SECRET` / `APP_ORIGIN`。启动判定里的必填项，空串、只有空白按
「没配」算；但可选变量存成空串**不等于**没配（`ADVANCE_INTERVAL_MS`、
`ADVANCE_STALE_AFTER_MS` 空串会失败。`PORT` 不在此列：空白按没配算，
见下面「对照表」），不配就别建这条 secret，也不要把
`.env.production.example` 整份当 env-file 注入。

`HOST` / `PORT` 的规则以 Web 入口 `app/web-server-cli.ts` 为准：它的
Express 应用照 `@react-router/serve` 8.5.3 的 `cli.js` 搭，以后升级
`@react-router/serve` 时要对比一次它的 `cli.js`，行为跟它走。

### 对照表

| 变量 | 用途 | 格式 | 由谁提供 | 读它的进程 | 缺失 / 不合规时的表现 |
| --- | --- | --- | --- | --- | --- |
| `DATABASE_URL` | PostgreSQL 连接串：Web 全部读写、迁移、调度推进 | postgres:// 开头的连接串，生产连 RDS 带 `?sslmode=no-verify` | 部署平台的数据库服务 | 两者 | Web 启动即失败（#1711）；调度进程组装报错、退出码 1 |
| `SESSION_SECRET` | 登录会话 cookie（labors_session）的签名密钥 | 随机串（自生成） | 自生成（命令见下） | 仅 Web | 没配或等于开发回退密钥：启动即失败（#1711） |
| `APP_ORIGIN` | 站点公网来源：同源校验与安全跳转的规范来源 | 纯 origin，形如 https://host（不带路径、查询、userinfo，结尾带 / 也不行） | 自己（域名定下后） | 仅 Web；构建镜像时还要用 `--build-arg` 传同一个值 | 没配或不是纯 origin：启动即失败（#1711）；构建时 `npm run build` 读 `react-router.config.ts` 也会拒绝非纯 origin，构建直接失败 |
| `HOST` | Web 入口（`app/web-server-cli.ts`）的监听地址 | 主机名或 IP 地址（可见 ASCII） | 自己 / 编排平台 | 仅 Web | 可选，不配或空串监听全部网卡；配了原样交给监听（不 trim），不是可见 ASCII、或这个地址监听不上，启动即退出（退出码 1） |
| `PORT` | Web 入口（`app/web-server-cli.ts`）的监听端口 | 端口号：0–65535 的十进制整数 | 编排平台常注入 | 仅 Web | 不配或空白用 3000；`0` 让系统挑端口；其余必须是 0–65535 的十进制整数字面量，配错启动即退出（退出码 1）。端口被占不换端口、同样启动即退出，生产应显式配 |
| `AWS_SMS_REGION` | 发短信的 AWS 区域 | 如 ap-southeast-2 | AWS 控制台 | 两者 | 短信三个必填项缺一个启动即失败（#1454） |
| `AWS_SMS_ACCESS_KEY_ID` | 发短信的 IAM 访问密钥 ID | AWS 签发 | AWS IAM 控制台 | 两者 | 同上 |
| `AWS_SMS_SECRET_ACCESS_KEY` | 配对的秘密访问密钥 | AWS 签发 | AWS IAM 控制台 | 两者 | 同上 |
| `AWS_SMS_ORIGINATION_IDENTITY` | 发送用号码池 / 电话号码 ID | AWS End User Messaging 的 ID | AWS 控制台 | 两者 | 可选：不配走区域默认设置 |
| `S3_ENDPOINT` | S3 兼容对象存储地址（path-style） | 服务方给的地址 | 对象存储服务方 | 两者 | S3 四个必填项缺一个启动即失败；照片没有本地磁盘退路（#1357） |
| `S3_BUCKET` | 照片 bucket | 先在对象存储控制台建好 | 自己（服务方控制台） | 两者 | 同上 |
| `S3_ACCESS_KEY_ID` | 对象存储访问密钥 ID | 服务方签发 | 对象存储服务方 | 两者 | 同上 |
| `S3_SECRET_ACCESS_KEY` | 配对的秘密密钥 | 服务方签发 | 对象存储服务方 | 两者 | 同上 |
| `S3_REGION` | 对象存储区域 | 如 us-east-1 | 对象存储服务方 | 两者 | 可选，默认 us-east-1；ap-southeast-6 部署必须显式配 |
| `STRIPE_SECRET_KEY` | Stripe 服务端密钥 | Stripe 签发，生产必须正式（live）密钥 | Stripe 控制台 API keys | 两者 | 三项缺一个启动即失败；生产配测试密钥不拦启动，但收款开关关闭、发布 503（#1180） |
| `STRIPE_PUBLISHABLE_KEY` | 浏览器端公钥，须与 secret 同为 live | 同上 | Stripe 控制台 API keys | 两者 | 同上 |
| `STRIPE_WEBHOOK_SECRET` | 回调验签，缺了回调推不动付款 | Stripe webhook 签发 | Stripe 控制台 webhook 设置或 stripe listen | 两者 | 缺了启动即失败；收款开关也要求它（#1179） |
| `STRIPE_ALLOW_TEST_KEYS` | 预发布在生产配置上用测试密钥联调的放行开关 | 字面 true | 自己 | 仅 Web（发布路径的收款判定） | 可选：不配即关；生产 live 不应设，联调完去掉（#1179） |
| `STRIPE_API_BASE` | Stripe SDK 请求地址（只给本机替身） | https 主机或本机 http 地址，不带路径、查询 | 自己（一般不配） | 两者 | 可选：不配用官方地址；配了不合规启动即失败（#1451） |
| `LINZ_BASEMAPS_API_KEY` | 抢单页地图的 LINZ Basemaps 底图 key（浏览器可见、绑定域名，不是密钥；和 `LINZ_API_KEY` 不是同一个 key） | LINZ 签发，生产用 Developer key | 人工在 LINZ Basemaps 申请（#2449） | 仅 Web | 可选：不配不拦启动，抢单页地图降级（#2573，ADR 0020） |
| `ADDRESSFINDER_KEY` | 地址补全凭据之一 | AddressFinder 签发 | AddressFinder 控制台 | 两者 | 两个凭据缺一个启动即失败；补全没有关闭退路（#1360） |
| `ADDRESSFINDER_SECRET` | 地址补全凭据之二 | 同上 | AddressFinder 控制台 | 两者 | 同上 |
| `ADDRESSFINDER_API_BASE` | 补全上游地址（只给本机替身） | 规则同 `STRIPE_API_BASE` | 自己（一般不配） | 两者 | 可选：不配用官方地址；不合规启动即失败（#1358） |
| `GOOGLE_TRANSLATE_API_KEY` | 内容翻译的 API Key | Google 签发 | Google Cloud 控制台 | 两者 | 缺了启动即失败；没有「只显示原文」退路（#1361） |
| `GOOGLE_TRANSLATE_API_BASE` | 翻译上游地址（只给本机替身） | 规则同 `STRIPE_API_BASE` | 自己（一般不配） | 两者 | 可选：不配用官方地址；不合规启动即失败（#1359） |
| `BANK_ACCOUNT_ENCRYPTION_KEYS` | Worker 银行账号的应用层加密密钥 | 逗号分隔的「版本:32 字节 base64」，第一项当前加密用 | 自生成（命令见下） | 两者 | 没配、格式不对、等于开发回退密钥：启动即失败（#1380） |
| `PAYMENT_GATEWAY` | 支付替身开关，只给 Vitest | 字面 fake | ——（生产不提供） | 两者（同一判定） | 反向：生产设了任何非空白值启动即失败 |
| `ADVANCE_INTERVAL_MS` | 调度推进间隔毫秒 | 正整数（≤2147483647） | 自己 | 仅调度进程 | 可选，默认 60000；空串或非法值启动失败、退出码 1 |
| `ADVANCE_STALE_AFTER_MS` | 健康检查的过期阈值毫秒 | 正整数 | 自己 | 两者（Web /healthz、scheduler:health） | 可选，默认 600000；空串或非法值：/healthz 返回 500、scheduler:health 退出码 1 |
| `PG_POOL_MAX` | pg 连接池上限：Web 与调度进程各一个池 | 正整数 | 自己 | 两者 | 可选，默认 10；非法值在第一次取连接（`getServerPool()`）时抛错。容量估算见「Worker 抢单列表 SSE」的「pg 连接池容量估算」；抢单并发见「抢单高并发参数（#3684）」 |
| `PG_CONNECTION_TIMEOUT_MS` | 从池取连接（建连）的超时毫秒 | 正整数（≤ 7000） | 自己 | 两者 | 可选，默认 5000；非法值或超过 7000 在第一次取连接时抛错 |
| `NODE_ENV` | 生产判定（`isProduction()`） | 镜像运行阶段固定 production | Dockerfile 设置 | 两者 | 部署时不用配，也不要改 |

### 从哪里取得、怎么生成

全部变量填进 AWS Secrets Manager 的 `${project}/${environment}/app` **一份
JSON secret 的对应键**（`infra/secrets.tf` 建 secret，值由人在控制台填，
Terraform 不建值、不进 tfstate；任务定义按 JSON 键逐个注入，见
`infra/ecs.tf` 的 `app_secrets`），Web 容器和调度容器按下面的名单分别
注入；镜像里没有 `.env`，值只从环境变量来。谁有权读这份 secret：
只有执行角色（任务启动时注入）和 `terraform.tfvars` 里
`secret_admin_principal_arns` 列出的运维身份，名单外的身份一律 Deny
（`infra/secrets.tf` 的 resource policy）。需要自生成的两把密钥：

```sh
# SESSION_SECRET（一串足够长的随机值）
node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
# BANK_ACCOUNT_ENCRYPTION_KEYS 的第一把（版本号从 1 开始）
node -e "console.log('1:'+require('crypto').randomBytes(32).toString('base64'))"
```

- **绝不能用的两把「现成密钥」**：`SESSION_SECRET` 不能填仓库里公开的
  开发回退密钥 `DEV_SESSION_SECRET`（启动判定会拒绝）；
  `BANK_ACCOUNT_ENCRYPTION_KEYS` 不能填仓库里公开的开发回退密钥，也
  不能填测试夹具 `PRODUCTION_BANK_ACCOUNT_KEYS`
  （`app/test/bank-account-keys.ts`）——它是合法格式、能通过启动判定，
  但值是公开的，配上等于没有加密。
- **AWS 短信**：AWS 控制台建有发短信权限的 IAM 用户取访问密钥；区域按
  SNS / End User Messaging 所在区域填（如 ap-southeast-2）；可选的
  `AWS_SMS_ORIGINATION_IDENTITY` 在 End User Messaging 控制台。
- **照片存储**：对象存储服务方（AWS S3 或 S3 兼容服务）建生产专用的
  bucket，签发一对访问密钥；`S3_ENDPOINT` 写服务方给的地址。
- **Stripe**：Stripe 控制台 API keys 页取正式密钥（secret、publishable
  必须同为 live）；webhook 签名密钥在控制台 webhook 设置（或
  `stripe listen` 打印）里取。
- **地址补全**：AddressFinder 控制台申请生产的 key / secret；dev 另
  申请 dev key，不用生产的。
- **内容翻译**：Google Cloud 控制台启用 Translation API 后签发 API
  key；dev 另申请、设用量上限的 key。
- **数据库**：编排平台的 PostgreSQL 服务给连接串（`db:migrate` 也用它）；
  生产连接串带 `?sslmode=no-verify`（拼法见 `infra/README.md`
  「DATABASE_URL 与 TLS」）。
- **`APP_ORIGIN`**：域名定下后自己定，注入生产环境；同一个值还要在
  构建镜像时 `docker build --build-arg APP_ORIGIN=https://host .` 传入
  （写进 `allowedActionOrigins`，与运行时同源校验一致）。**build-arg
  必须按纯 origin 填**：Dockerfile 只检查非空，但随后 `npm run build`
  读 `react-router.config.ts` 会拒绝非纯 origin，构建直接失败。Dockerfile
  还会把构建时的值写成镜像里的默认 `APP_ORIGIN`，运行时注入的值会覆盖
  它，两者必须一致。
- **调度专属**：`ADVANCE_INTERVAL_MS`（可选）。

### Web 和调度进程各要哪些

- **两者都要**（调度进程走同一套启动判定，ADR 0016）：`DATABASE_URL`、
  短信三项、S3 四项、Stripe 三项、`ADDRESSFINDER_KEY` /
  `ADDRESSFINDER_SECRET`、`GOOGLE_TRANSLATE_API_KEY`、
  `BANK_ACCOUNT_ENCRYPTION_KEYS`。
- **仅 Web**：`SESSION_SECRET`、`APP_ORIGIN`（调度进程不读，带上没
  关系）、`HOST` / `PORT`。
- **仅调度进程**：`ADVANCE_INTERVAL_MS`。
- **可选**：`AWS_SMS_ORIGINATION_IDENTITY`、`S3_REGION`、
  `ADVANCE_STALE_AFTER_MS`、`PG_POOL_MAX` / `PG_CONNECTION_TIMEOUT_MS`
  （Web 和调度都读，不配用默认 10 / 5000）；`STRIPE_ALLOW_TEST_KEYS`
  只给预发布联调；三个 `*_API_BASE` 生产正常运行不要配。
- **生产都不要配**：`PAYMENT_GATEWAY`；`SMS_ALLOWLIST`（短信白名单，
  #2470，只给开发和验收用，生产设了启动判定拒绝）。
- **不用配**：`NODE_ENV`（镜像固定为 production）。

根目录的 `.env.production.example` 是这份清单的空模板（只有变量名和
中文注释，一个值都不写；写法由 `app/env-production-example.test.ts`
守着）：上线时照它逐个填进 `${project}/${environment}/app` 这份 JSON
secret 的对应键（写法见 `infra/README.md`「写 secret」一步）。

## 短信发送失败的 Reason（#2468）

Web 进程与调度进程里短信发送失败的日志都只带错误名和 AWS 的 `Reason`
枚举，不带号码和短信内容（隐私红线），长得像：

```text
expiry reminder send failed for job <jobId>: SmsSendError (MONTHLY_SPEND_LIMIT_REACHED_FOR_TEXT)
newJobAvailable sms failed for job <jobId>: SmsSendError (DESTINATION_PHONE_NUMBER_NOT_VERIFIED)
login requestCode: SmsSendError (DESTINATION_PHONE_NUMBER_NOT_VERIFIED)
```

括号里的 `Reason` 是 AWS 定义的固定枚举，逐个对照处理（改完配置不用
改代码，重试即可）：

- `DESTINATION_PHONE_NUMBER_NOT_VERIFIED`：账号还在沙盒里，目标号码
  没验证。先在 AWS 控制台（End User Messaging → Sandbox）验证目标
  号码；要给任意号码发短信就提交出沙盒申请。
- `MONTHLY_SPEND_LIMIT_REACHED_FOR_TEXT`：当月短信花费到了账号的
  Spend limit。在控制台（SNS → Text messaging / End User Messaging）
  调高 Monthly spend limit，或向 AWS 申请提额。
- `DESTINATION_COUNTRY_BLOCKED` 等其他枚举：按 AWS 文档
  「Reason codes」逐条对照；常见的是目的国没开通或被账号屏蔽。

验证某条配置是否生效，可以用 AWS CLI 对单个号码干跑（不真发）：

```sh
aws pinpoint-sms-voice-v2 send-text-message \
  --region "$AWS_SMS_REGION" \
  --destination-phone-number "+64…" \
  --message-body "dry run" --dry-run
```

## 部署（#1424）

生产部署走 GitHub Actions 的 `.github/workflows/deploy.yml`（只能手动触
发），不在本机跑 terraform 或 docker push：它用 GitHub OIDC 换
`infra/github-oidc.tf` 的部署角色（每次运行临时凭据，仓库与 workflow 里
都不存长期 AWS key），构建推镜像、跑迁移、再滚动更新 scheduler 与 web。

- **要配好的**：GitHub environment `production` 的 variables——
  `AWS_REGION`、`AWS_DEPLOY_ROLE_ARN`、`ECR_REPOSITORY_URL`、
  `ECS_CLUSTER`、`WEB_SERVICE`、`SCHEDULER_SERVICE`、
  `ONEOFF_TASK_FAMILY`、`APP_ORIGIN`，与 terraform output 的对照表见
  `deploy.yml` 文件头注释（配法见 `infra/README.md`「需要人准备」一节）。
- **保护规则**：给 `production` environment 设 required reviewers（部署
  要人批准），Deployment branches 只许 main——工作流里也有同样的分支检
  查，真正起约束作用的是 environment 的这条规则。
- **怎么触发**：GitHub 仓库 → Actions → 「生产部署」→ Run workflow：分
  支选 main，`confirm` 输入 `deploy`（回滚加填 `image_tag`，见下面
  「回滚（#1424）」一节）。
- **每步做什么**（按工作流顺序）：
  1. 校验确认输入：`confirm` 必须等于 `deploy`；可选的 `image_tag` 必
     须是 40 位小写十六进制，格式不对就地中止。
  2. 只允许从 main 部署。
  3. APP_ORIGIN 一致性检查：web、scheduler、oneoff 三个任务定义的运行
     时 APP_ORIGIN 与 environment var `APP_ORIGIN` 比对，不一致直接失
     败、不推镜像。
  4. 查镜像、构建推镜像：tag = 提交 sha（ECR IMMUTABLE，先查再推，修
     好重跑时直接复用已推的镜像）。
  5. 跑一次性迁移任务：退出码非 0（含任务没起来）整个部署失败、服务
     不动。
  6. scheduler 先、web 后逐个滚动更新并等服务稳定，再核对 PRIMARY 部
     署的 rolloutState 指向刚注册的新版本。
- **失败时服务是什么状态**：迁移失败（连库失败、迁移 SQL 报错）时工作
  流就地失败，scheduler 与 web 还指向旧任务定义，线上不动；滚动更新被
  circuit breaker 回滚时 `services-stable` 照样返回成功，工作流靠
  rolloutState 检查判失败——两种失败都要人来看，不会静默。

## Worker 抢单列表 SSE（#1108）

Worker 抢单列表页通过 `/worker/job-list-events`（SSE）接收「有变化」信
号后在浏览器里重新加载列表。每个 Web 实例在内存里登记本实例开着的 SSE
连接，并保持一条独立的 PostgreSQL `LISTEN job_opened` 连接；跨实例的事件
只经 `NOTIFY` 传递。部署时要满足：

- **负载均衡空闲超时必须大于 25 秒**：服务端每 25 秒给每条 SSE 连接写一
  帧心跳注释，空闲超时比它短，ALB 会把连接掐断、浏览器反复重连。
  `infra/alb.tf` 的 `aws_lb.app` 显式写 `idle_timeout = 60`（#3886，和
  AWS 默认值一样），满足；以后要改，不能低于 25 秒（留余量建议不低于
  30 秒）。`app/infra-conventions.test.ts` 按不低于 30 秒守着这条下限，
  它同时要求 `idle_timeout` 等于目标组的 `deregistration_delay`、短于
  实例的 keep-alive（两个值互相对照见下面「抢单高并发参数（#3684）」）。
  前面另加 CDN 或反向代理时同样要放宽它们的读超时，并且不能缓冲
  `text/event-stream` 响应（响应头已带 `Cache-Control: no-cache,
  no-transform` 与 `X-Accel-Buffering: no`）。
- **LISTEN 必须直连数据库**：`DATABASE_URL` 不能指向 PgBouncer 的
  transaction（或 statement）池化模式——LISTEN 绑在服务端会话上，事务一
  结束连接就被换给别人，信号会丢。要引入连接池代理时，给 Web 进程另配一
  个直连地址给 LISTEN 用，或者用 session 模式。
- **连接数**：每个用户同时最多 3 条 SSE 连接，开第 4 条时最旧的一条被服
  务端关掉（浏览器走 HTTP/1.1 时同一域名只有约 6 条连接）。被挤掉的连接
  先收到 `retry: 60000`，浏览器隔 60 秒才重连，同时开 4 个以上可见窗口
  也不会高频轮转（#2251）；这个值会留在那个 EventSource 上，它之后的普
  通断线也要 60 秒才重连，回到前台时新建的连接不受影响。抢单列表页切到
  后台会断开 SSE，后台标签页不占连接（#2250）。每个 Web 实例多占数据库
  1 条连接（LISTEN），扩实例数时把它算进 RDS 连接上限。池上限
  （`PG_POOL_MAX`）与 RDS 连接总容量的核对方法见下面
  「pg 连接池容量估算（#2463）」。
- **断线与退出**：LISTEN 断开后每 5 秒重连一次，重连成功给本实例所有
  SSE 连接补发一次变化信号（日志 `[pg-listen] job_opened 断线重连成功，
  补发一次变化信号`）；首连失败记一条 `[pg-listen] job_opened 连接失
  败，稍后重试：…`，SSE 连接照常保持。滚动部署 / 缩容时 ECS 先把旧任务
  从 target group 摘下，ALB 最多等 `deregistration_delay`（60 秒，
  #2469）就掐断仍开着的 SSE，然后才发 SIGTERM，应用再关掉残留的 SSE
  和 LISTEN（#2193）——收尾是同步的，远在 Fargate stopTimeout（默认
  30 秒）到点之前完成。Worker 侧的预期表现：SSE 断开、自动重连到新任
  务、重连成功补刷新一次列表，不会漏单。
- **怎么确认生产构建下信号能及时送达**：`npm run smoke:prod`（带
  `DATABASE_URL`）的 `[12/12]` 一步用 Worker 会话连上接口、发一条
  `NOTIFY`，3 秒内读不到 `data: changed` 就失败——多半是 compression 或
  中间层在缓冲输出。

### pg 连接池容量估算（#2463）

Web 和调度进程各自维护一个 pg 连接池，上限由 `PG_POOL_MAX` 配（默认
10）；每个 Web 实例另有 1 条 LISTEN 连接（独立的 pg Client，不占池），
调度进程同样 1 条。扩实例数、调池上限或升 RDS 规格之前，按下式核对总
连接数（`rds-connections-high` 告警的阈值是 max_connections 的 80%）：

```
web_max_tasks × (PG_POOL_MAX + 1 条 LISTEN)
  + 调度进程 (PG_POOL_MAX + 1 条 LISTEN)
  + 同时跑的 oneoff 任务 × 10（oneoff 各建一个默认池）
  ≤ max_connections × 0.8（告警阈值）
```

- 数据来源：max_connections 按规格登记在 `infra/monitoring-rds.tf` 的
  `rds_max_connections`（micro 79、small 191、medium 402；上线后用
  `SHOW max_connections;` 的实测值回填，见「告警 `rds-connections-high`」）；
  `web_min_tasks` / `web_max_tasks` 在 `infra/variables.tf`（默认 2 / 4）。
- 例：micro（阈值 63）跑 4 个 Web 任务、`PG_POOL_MAX` 用默认 10：
  4 × 11 + 11 = 55，还没超；再赶上跑一个 oneoff 任务（默认池 10）就是
  65，已超过 63。这时要么把 `PG_POOL_MAX` 调小，要么升 RDS 规格。
- `PG_CONNECTION_TIMEOUT_MS` 有上限 7000ms（解析时强制，更大直接抛
  错）：调度进程的连库检查预算是「建连超时 + SELECT 1 的 2 秒
  （`SCHEDULER_DB_CHECK_TIMEOUT_MS`）」，要留在 ECS 健康检查的 10 秒内；
  调大它会把这个预算顶爆，健康检查开始随机失败。LISTEN 连接自己的
  `CONNECT_TIMEOUT_MS` 固定 5000、不跟随这个变量。

### 抢单高并发参数（#3684）

Worker 抢单（`POST /worker/jobs/<id>.data`）是很多 Worker 同时抢同一张
单。生产默认 2 个 Web 实例（`infra/variables.tf` 的 `web_min_tasks`），每
个实例一个连接池。这条链路上和并发有关的参数、现状和 2 实例时的取值如
下。数字来自 `scripts/bench-grab.ts` 在一台 14 核 arm64 机器上的实测
（Node v24.23.0；同机还跑着别的负载，1 分钟负载 0.7–26），不是生产环境
的测量值。

- **`PG_POOL_MAX`：2 实例保持默认 10。** 一个抢单请求先后取连接查会
  话、读单、跑抢单事务。抢单事务先 `SELECT … FOR UPDATE` 锁住 Job 行：
  赢家提交之前，同一实例里已经进了抢单事务的请求各占一条连接排在行锁
  上，池满后其余请求在池队列里等；赢家一提交，排队的逐个拿到行锁、读
  到单已被抢，返回 409 taken。行锁是串行的，调大池不会让抢单更快，只
  会多占 RDS 连接（容量公式见上一节）。实测 200 并发（每实例 100 个请
  求）、机器负载低的时候（1 分钟负载不到 4），池 3 时 p95 0.37–0.44 秒，
  池 10 时 0.32–0.48 秒，池 20 时 0.35–0.49 秒，三种都是 0 个 500、0 个
  503。快慢取决于当时机器忙不忙，不是池大小：负载不到 4 的 27 轮 p95
  全部在 0.32–0.49 秒（不含下面「连接重置的定位」里把空闲调到
  5.95–5.996 秒的轮次：被重置的请求没有响应，不进耗时统计）；负载
  12.65–25.87 的 21 轮里（不含下面钉在一个核上跑的 2 轮），10 轮
  0.39–0.62 秒，8 轮 0.70–1.73 秒，单实例的 3 轮 1.78–2.19 秒，池都是
  默认的 10。
- **`PG_CONNECTION_TIMEOUT_MS`：保持默认 5000。** 它是在池队列里等一
  条连接的上限。等到超时的请求按 #3751 处理：先重读单的状态，已被抢仍
  是 409 taken，否则 503 busy（页面提示重试）。实测没有请求等到它：200
  并发下 503 busy 是 0 个，单个请求最长 2.5 秒。不要为了抢单调大：7000
  的上限和调度进程健康检查的关系见上一节。
- **抢单的 `lock_timeout`：3000ms，是代码常量，没有环境变量。**
  `GRAB_LOCK_TIMEOUT_MS`（`app/db/postgres-repository.ts`）由 `claimJob`
  事务的第一条语句 `set_config('lock_timeout', …, true)` 设进事务，事务
  结束自动还原。等行锁超过它以 55P03 失败，分流同上（先重读，再决定
  409 taken 还是 503 busy）。实测 200 并发下同时等行锁的连接最多采到 9
  个（50ms 采一次，是下限），没有请求等到超时——落败方等的是赢家的
  事务，赢家一提交排队的就逐个返回。不要调短：调度进程的自动抢单只认
  `GrabRejectedError`，锁超时会向上抛（见常量上的注释）。
- **单个抢单请求最坏等多久**：取连接最多等 3 次、每次 5 秒（会话、读
  单、抢单事务），加等行锁 3 秒，失败后重读再等 5 秒，合计 23 秒。实测
  单个请求最长 2.5 秒，离上限很远。中间各层的超时要比它大：ALB
  `idle_timeout` 60 秒够用；前面再加 CDN 或反向代理时，回源超时也要大
  于 23 秒。
- **server keep-alive：75 秒，实例实际关闭空闲连接的时刻约为
  `keepAliveTimeout` + 1 秒，也就是约 76 秒（#3886）。** 取值只有一处来
  源：Web 入口 `app/web-server-cli.ts` 的常量 `KEEP_ALIVE_TIMEOUT_MS`
  （`package.json` 的 `start` 从 #3987 起用的就是它），响应头是
  `Keep-Alive: timeout=75`。关闭的时刻是 `keepAliveTimeout` 加上
  `keepAliveTimeoutBuffer`（默认 1 秒）：Node 给空闲连接设的定时器就是这
  两个值之和（`_http_server.js` 的 `resOnFinish`，注释写的是减少
  ECONNRESET），到点直接关连接（`socketOnTimeout`）；到点前下一个请求先
  到了，定时器改回 `server.timeout`（`parserOnIncoming` 开头的
  `resetSocketTimeout`），请求正常处理。对自带入口实测（只请求静态文件，
  两次共 980 条连接）：空闲连接在响应收完后 75998–76002ms 被关闭；
  75997ms 及更早发出的请求全部正常处理，最后这几毫秒里发出的有的被重置
  （两次共 40 个）。#3987 之前起的是 `react-router-serve`（Express 的
  `app.listen(port)`，没传选项），`keepAliveTimeout` 是 Node 默认的 5
  秒：单独起一个空 server 实测，默认配置下 9 次都是响应写完后
  6002–6016ms 关闭空闲连接，buffer 设成 0 时 3 次是 5003–5009ms，
  `keepAliveTimeout` 设成 8 秒时 3 次是 9000–9010ms。下面
  「连接重置的定位」是按 5 秒测的。
- **server backlog：511**（入口常量 `SERVER_BACKLOG`，取值只有一处来源；
  `net.core.somaxconn` 更小则取小的）。取 511 是因为它是 Node 的默认值，
  #3987 前一直用的就是它，实测也远不是瓶颈：200 个请求同时建连时 accept
  队列的采样峰值最高 53（#3684 的数据；换入口后的回归里是 58），多数轮次
  是 0（50ms 采一次，是下限；压测机 somaxconn 4096），没有理由改。写成常
  量只是为了不藏在 Node 的默认值里。
- **ALB `idle_timeout`：60 秒，在 `infra/alb.tf` 的 `aws_lb.app` 里显式
  写出（和 AWS 默认值一样），取值只有一处来源；实例约 76 秒才关闭空闲连
  接，ALB 先放弃，两个值互相对照**（#3886）。#3987 之前实例约 6 秒就关空
  闲连接，比 `idle_timeout` 短得多：ALB 还留着这条连接准备复用，实例这边
  已经关了，复用的请求在连接阶段被重置，和下面「连接重置」是同一个窗口。
  所以调的是实例这一侧：`keepAliveTimeout` 调到 75 秒，让实例关闭空闲连
  接的时刻（`keepAliveTimeout` + 1 秒）晚于 ALB 放弃连接的时刻。反过来压
  `idle_timeout` 不行：它不能低于 25 秒（见上面 SSE 一节）。两个值由
  `app/infra-conventions.test.ts` 对照着守：`idle_timeout` 不低于 30
  秒、等于目标组的 `deregistration_delay`（#2469）、乘 1000 后小于入口的
  `KEEP_ALIVE_TIMEOUT_MS`，只改一边测试就变红。服务端的改动已在 #3987 落
  地，直连实例的本地回归见下面「换入口后的回归（#3988）」；经过真实 ALB
  的链路没有复测（压测不经过 ALB；ALB 撞上时是重试还是给用户报错也没有实
  测），留给人工，见 #3989。

**连接重置的定位。** #3684 在 UAT 看到「同一服务进程先单人抢单、再多
人并发抢单，66%–76% 的请求在连接阶段被重置，落败方拿不到任何原因」。
压测的结论：重置来自客户端复用了服务端正在关闭的 keep-alive 空闲连接，不
是 accept 队列、连接池或行锁。下面是 #3752 定位时的数据，那时实例约 6 秒
关闭空闲连接（#3987 前）；换入口后机制没变，只是关闭时刻挪到了约 76 秒，
新入口上的数据见本节后面的「换入口后的回归（#3988）」。对照数据见下表，
每一轮都是 200 个 Worker 同时抢同一张单、恰好 1 个成功、0 个 500、0 个
503 busy，库里那张单恰好 1 条 Assignment；没被重置的落败方全部是
409 taken：

| 客户端 | 两轮之间空闲 | 200 并发的轮数 | 落在复用连接上的请求 | 连接重置（复用 / 新建） |
|---|---|---|---|---|
| 每个请求新建连接 | 6.0 秒 | 15 | 0 | 0 / 0 |
| 复用上一轮的空闲连接 | 4.5、5.0、5.5、5.9 秒 | 12 | 1603 | 0 / 0 |
| 复用上一轮的空闲连接 | 6.0 秒（含单实例 3 轮） | 14 | 13 | 13 / 0 |
| 复用上一轮的空闲连接 | 6.003、6.01、6.02、6.3 秒 | 9 | 0 | 0 / 0 |
| 复用上一轮 200 并发留下的空闲连接（只算这样的轮次） | 5.95、5.965、5.976、5.98、5.988、5.992、5.996 秒 | 11 | 870 | 423 / 0 |

- 同样是 200 个连接同时建连，每个请求新建连接时 3000 个请求 0 重置：
  accept 队列和 backlog 不是原因。
- 空闲不到 6 秒时连接还开着，复用 1603 次都没问题：复用本身不是原因。
- 空闲 6 秒多一点点起，服务端已经关闭、客户端也已经丢弃这些连接，改
  走新建连接。只有恰好落在服务端关闭那一刻的复用才被重置（收到
  RST），而且全部落在复用的连接上。
- 这个窗口只有最后几毫秒宽：单独起一个空 server，在上一个响应收完后的
  第 X 毫秒在同一连接上再发一个请求，共 1028 条连接。346 条发出前连接
  已经关闭；发出去的 682 条里，X 不超过 5994 的 494 条全部正常处理，
  X 是 6000–6004 的 56 条只有 2 条得到响应（42 条 ECONNRESET、12 条只
  收到 FIN），夹在中间的 5995–5998 的 132 条里 16 条被重置。
- 本地空闲 6 秒时 14 轮里 5 轮出现重置，每轮 200 个里 1–5 个，没到 UAT
  的 66%–76%。压测的 200 个请求是同一时刻发出的，空闲按上一轮最后一个
  响应算，各条连接实际空闲多久相差上一轮各条响应写完的先后（几十毫
  秒，机器忙时过百毫秒），只有上一轮最后几毫秒才响应完的连接会撞上
  「关闭时刻」，所以每轮只有个位数；机器忙时（1 分钟负载 18–23）的 6
  轮里 4 轮出现，负载不到 2 的 6 轮里 1 轮出现。
- 把空闲往前挪一点，重置就成片出现（上表最后一行；第 3 轮起复用的才
  是上一轮 200 并发留下的连接，只算这些轮次）：空闲 5.95–5.98 秒的 8
  轮里 7 轮出现，单轮 25–84 个，最多占 200 个的 42%；空闲 5.988–5.996
  秒时每轮只有 28–40 个连接还复用得上，复用的 97 个全部被重置。这几轮
  上一轮 200 个响应的 p50 到最大值相差 8–48 毫秒，开跑前 1 分钟负载
  1.09–5.33；挪多少和机器、上一轮响应写完的分布有关：5.965 秒那一轮
  复用了 100 个连接，一个都没重置。即便这样也没到 UAT 的 66%–76%。
  上一条探测里各自空闲到第 6000 毫秒才发请求的 37 条有 35 条没有响应：
  要出现 UAT 那样的比例，得有大量连接恰好在那一刻被复用，这里的压测
  没有造出这个条件（把压测和两个服务进程连同一个抢 CPU 的进程钉在一
  个核上，单轮 p50 从 0.4 秒拖到 2.3–2.4 秒，也没有把比例拉高）。
- 影响面：撞上的请求在连接阶段失败，没有 HTTP 响应，落败方拿不到 409
  和原因；抢单本身没有出错，库里那张单仍然恰好 1 条 Assignment。

**换入口后的回归（#3988）。** 同一台机器、换入口后的生产构建，跑了两组
（命令见下面「压测命令」）。每一轮都是 200 个 Worker 同时抢同一张单、恰
好 1 个成功、0 个 500、0 个 503 busy，每张单恰好 1 条 Assignment，响应头
`Keep-Alive: timeout=75`。「复用」是落在复用连接上的请求数，「重置」是其
中被连接重置的数；没有第 4 轮的写「——」：

| `--idle-ms` | 开跑前 1 分钟负载 | 第 2 轮 复用 / 重置 | 第 3 轮 复用 / 重置 | 第 4 轮 复用 / 重置 |
|---|---|---|---|---|
| 6000（`--rounds 3`，回归） | 2.43 | 1 / 0 | 200 / 0 | 200 / 0 |
| 75950 | 2.60 | 1 / 1 | 198 / 56 | —— |
| 75965 | 1.56 | 1 / 0 | 45 / 15 | —— |
| 75980 | 11.87 | 0 / 0 | 47 / 8 | —— |
| 75990 | 12.33 | 1 / 1 | 43 / 33 | —— |
| 75996 | 3.39 | 0 / 0 | 28 / 28 | —— |

- 空闲 6 秒（回归）：3 轮 200 并发落在复用连接上的请求共 401 个，连接重
  置 0 个，每一轮都通过、退出码 0。#3987 前同样的命令 14 轮里 5 轮出现重
  置（上面「本地空闲 6 秒时」那一条）。
- 挪到约 76 秒前几十毫秒内（复现）：重置重新出现，5 次合计 142 个，全部
  落在复用的空闲连接上，新连接 0 个，所以退出码是 1。75.95 秒那次上一轮
  200 个响应只相差几十毫秒，第 3 轮复用了 198 个、重置 56 个。
- 重置多少还看机器忙不忙：上一轮的响应被拖长时（机器转忙、结束时 1 分钟
  负载 13–14 的两次，p50 1.1–1.2 秒），响应早写完的连接到第 3 轮开跑时已
  经被实例关掉、客户端改走新建，复用得上的只剩 45–47 个，重置也跟着少。
  单个值跑出 0 个重置说明不了窗口没了，要多试几个值。

**压测命令**（需要 `E2E_DATABASE_URL` 或 `DATABASE_URL` 指向本机或沙箱里
的 Postgres；角色有 CREATEDB 时建临时库、跑完删掉，没有时要过下面的
「清库护栏」才会退回复用当前库并清空）。脚本自己先跑 `npm run build`，用
自带入口起 2 个服务进程，先让 1 个 Worker 抢单，空闲 `--idle-ms`（默认
6000）后让 200 个同时抢一张新单；数字只打印，每一轮都通过、且每张单恰好
1 条 Assignment 时退出码是 0。机器负载要低，输出的第一段有开跑前的负载：

```sh
# 验收场景：2 个服务进程、200 并发，PG_POOL_MAX 和 PG_CONNECTION_TIMEOUT_MS 用默认值
npx tsx scripts/bench-grab.ts --workers 200 --servers 2
# 回归：后一轮复用上一轮留下的空闲连接，空闲 6 秒。#3987 前这个值正好撞上
# 实例关闭连接的时刻，现在关闭时刻在约 76 秒：要每一轮都通过、0 个连接重
# 置、退出码 0
npx tsx scripts/bench-grab.ts --workers 200 --servers 2 --rounds 3 --keep-alive on --idle-ms 6000
# 复现连接重置：把空闲调到关闭时刻（约 76 秒）前面几十毫秒内。关闭窗口只有
# 几毫秒宽，撞上是概率，一个值跑出 0 个重置说明不了窗口没了：--rounds 至少
# 给 2（第 3 轮起复用的才是上一轮 200 并发留下的连接），并在这附近多试几个
# 值，每次约 3 分钟。这台机器上 75.95、75.965、75.98、75.99、75.996 秒这 5
# 个值，第 3 轮各出现 8–56 个重置。
npx tsx scripts/bench-grab.ts --workers 200 --servers 2 --rounds 2 --keep-alive on --idle-ms 75990
npx tsx scripts/bench-grab.ts --workers 200 --servers 2 --rounds 2 --keep-alive on --idle-ms 75996
```

`--pool-max`、`--conn-timeout-ms` 改服务端的两个池参数，`--servers 1` 模
拟单实例。出现 503 busy 或 500 时，改这两个参数各跑一遍，把几组数字一
起贴出来再决定调不调默认值，不要只凭一组数字。

**经代理或负载均衡压测**（#3989，`--target <url>`）：给了 `--target`，脚本
不构建、不起服务进程、不采样 accept 队列，全部抢单请求打向指定地址。单人
抢单 → 空闲 → 200 并发的流程、连接重置的统计（复用 / 新建）和判定都不
变。不带 `--target` 时脚本自己起的是新入口（#3988 起）；`--target` 用来
经代理、负载均衡，或者打一个手动起的实例。

- **地址**：只收 `http://` 或 `https://` 开头、只到主机和端口的绝对地址，
  如 `http://127.0.0.1:3000`。空串、其他协议、带账号密码、带路径 / 查询 /
  片段、含空白或非 ASCII 字符、解析不了的串都报同一句错，不回显原值。
  和 `--servers`、`--pool-max`、`--conn-timeout-ms` 同时给也报错：它们只
  作用于本脚本起的进程。
- **目标服务要连同一个库**：脚本不建临时库，直接用连接串里的库，开始时
  清空它、跑 migration、种数据，结束时再清空。所以目标服务连的只能是可
  以清空的压测专用库。主机护栏照样过；库名护栏就是下面「清库护栏」里复
  用当前库的两道检查，两道都过才用这个库，不过就退出码 1、不清任何表：
  先要 `E2E_REUSE_DB` 非空点名它（沙箱里的每票库算自动点名），库名含
  `test`、`e2e`、`sandbox` 之一也不能省这一步；再要库名等于
  `E2E_REUSE_DB` 的值，或含这三个片段之一。要压远端的实例，先把它的库
  隧道到本机，连接串的主机写 `127.0.0.1`。
- **目标服务要用同一个 `SESSION_SECRET`**：脚本用它签会话 cookie，从环
  境变量读，缺了退出码 1。
- **`APP_ORIGIN` 要等于目标的 origin**：请求带的 `Origin` 是目标的 origin，
  目标服务运行时的 `APP_ORIGIN` 要等于它，否则抢单的 POST 被同源校验拒
  （403）。构建时也要用同一个值：目标在代理或负载均衡后面时（如 https
  在 ALB 卸掉），服务看到的请求来源（`http://主机`）和脚本发的 `Origin`
  对不上，React Router 的来源检查要求 `Origin` 的主机在构建时写进去的
  名单里（取构建时 `APP_ORIGIN` 的主机），不在就回 400。直连本机的
  `http://` 目标两边一致，构建时的值不参与判定。
- **开跑前预检**：种完数据后带第一个 Worker 的会话 GET 一次目标的
  `/worker/jobs`，不是 200 就带着原因退出码 1，不会带着配错的库或密钥跑
  完整轮。跳向 `/login` 是库或密钥不一致；连不上是目标没起，或地址、端
  口不对。

本地经新入口复测：构建和运行两边的 `APP_ORIGIN` 都等于 `--target` 的
origin。手动起实例要显式带 `NODE_ENV=production`（`npm run start` 不读
也不设它）和 `HOST=127.0.0.1`（不配会监听全部网卡）。实例和脚本连同一
个压测专用库、用同一个 `SESSION_SECRET`：实例读 `DATABASE_URL`，脚本
给 `E2E_DATABASE_URL` 并用 `E2E_REUSE_DB` 点名它（见下面「清库护
栏」）；库新建一个空库就行，表由脚本跑 migration 建。启动检查必填、
抢单又用不到的项（`AWS_SMS_*`、`ADDRESSFINDER_KEY` /
`ADDRESSFINDER_SECRET`、`GOOGLE_TRANSLATE_API_KEY`、`STRIPE_*`、
`S3_*`）给假值，`BANK_ACCOUNT_ENCRYPTION_KEYS` 给一把格式合法的密
钥，值照 `scripts/bench-grab.ts` 里起服务进程的那一段（上游地址
`*_API_BASE` 不用配，压测不调它们）。`PAYMENT_GATEWAY`、
`SMS_ALLOWLIST` 显式置空：生产设了非空值拒绝启动，而 shell 里没有的
变量，实例会去读宿主机的 `.env`。实例起好后在另一个终端跑脚本：

```sh
APP_ORIGIN=http://127.0.0.1:3000 npm run build
NODE_ENV=production HOST=127.0.0.1 PORT=3000 APP_ORIGIN=http://127.0.0.1:3000 \
  DATABASE_URL='<压测库连接串>' SESSION_SECRET='<一把密钥>' npm run start
E2E_DATABASE_URL='<压测库连接串>' E2E_REUSE_DB='<压测库名>' SESSION_SECRET='<同一把密钥>' \
  npx tsx scripts/bench-grab.ts --target http://127.0.0.1:3000 --rounds 3 --keep-alive on --idle-ms 6000
```

上面命令里内联写 `SESSION_SECRET=...` 只适用于本地假密钥：内联的值会留
在 shell 历史里。打真实目标（如经 UAT / 生产 ALB 的人工复测）时用的是目
标环境的真实密钥，要先从不进历史的地方导出，命令里不再内联它。例如手
动输入（`read -s` 不回显，输入的值不进历史），或者从 secret 管理工具取
值后 `export`：

```sh
read -rs SESSION_SECRET && export SESSION_SECRET
E2E_DATABASE_URL='<压测库连接串>' E2E_REUSE_DB='<压测库名>' \
  npx tsx scripts/bench-grab.ts --target https://<目标域名> --rounds 3 --keep-alive on --idle-ms 6000
```

**清库护栏**（#3900）：`bench-grab.ts`、`bench-worker-jobs.ts`、
`bench-requester-lists.ts` 和 `bench-scheduler-bonus.ts` 连到的实例上
会建临时库或清空当前库、跑 migration、插入成批的测试数据，所以连库之
前、之后各有一道检查，判定是纯函数、有单测。不过就以非 0 的退出码退
出，不清任何表。

- **主机**（连库之前，判定在 `scripts/bench-db-guard.ts`）：连接串
  （`E2E_DATABASE_URL`，没有时 `DATABASE_URL`）的主机是本机的
  `localhost`、`127.0.0.1`、`::1` 或 unix socket 才放行；在流水线沙箱
  里（设了 `SANDCASTLE_PROFILE` 或 `SANDCASTLE_RUN_ID`）还放行容器服
  务名这类单个标签的主机名（只含字母、数字、连字符，如 `postgres`；
  纯数字、`0x` 十六进制除外：系统解析会把它们当成 IPv4 地址，如
  `134744072` 就是 8.8.8.8）。其余一律拒绝，不建连接：RDS 等托管库的
  域名、其他 IP、解析不了的连接串、带空格或不完整百分号编码的连接串
  （pg 解析前会先改写它，算不准主机）都算，查询参数 `?host=` 和
  `PGHOST` 按 pg 实际会连的主机算。拒绝原因最多带主机名，不带账号密
  码。四个脚本都先过这道检查（#3913 起 `bench-requester-lists.ts`、
  `bench-scheduler-bonus.ts` 也有）。
- **什么时候会清空当前库**：角色有 `CREATEDB` 时建临时库、用完
  DROP，当前库的数据不动。`CREATE DATABASE` 报 42501（没有 CREATEDB）
  才考虑复用当前库，报别的错直接失败。之后还有两道检查：

  1. 点名了这个库：`E2E_REUSE_DB` 非空；或者在流水线沙箱里、库名形如
     `sp_<hex>_…`（sandpipe 给每张票建的测试库，相当于
     `E2E_REUSE_DB=<库名>`）。都没点名就把建库的错误原样抛出，脚本失败。
  2. 库名像测试库：库名非空，且等于 `E2E_REUSE_DB` 的值，或者含
     `test`、`e2e`、`sandbox` 之一（不分大小写）。不过就打印原因、退出
     码 1，不清任何表。

  两道都过才复用当前库：在上面跑 migration，再对 public 下的全部业务表
  执行 `TRUNCATE ... RESTART IDENTITY CASCADE`，不可逆。只保留迁移写
  入的参考数据表（5 张）：`categories`、`credential_types`、
  `fee_rate_schedules`、`open_phase_config`、`tier_rules`（其中 `test-`
  前缀的行照删，`fee_rate_schedules` 重置成只剩 `initial` 一行）。压测
  跑完再清一遍。

## 奖金候选页的性能与已知缺口（#3789）

运营的奖金候选页每次请求都把候选人的 Assignment、当月 Job 和账本分录
取回 Web 进程，在 Node 里算 Reliability、Tier 输入和奖金月事实。第八轮
量级下一次约 6.9 万行，时间主要花在 Node 里（单次请求的进程 CPU 不低于
墙钟），不在数据库。数字来自 `npm run bench:scheduler-bonus` 在一台
14 核 arm64 沙箱上的实测（Node v24.23.0；PG 17 共享容器、默认参数；默
认连接池，不设 `PG_POOL_MAX`），不是生产环境的测量值。复测命令：

```
npm run bench:scheduler-bonus -- --rounds 5 --concurrency 5
```

脚本带「清库护栏」（#3913，见「抢单高并发参数（#3684）」一节）：连接
串的主机不是本机或沙箱里的数据库服务时拒绝运行、不连库。

- **验收口径（#3865，2026-01-01 人审决定）：并发 5 时 0 错误、p95 < 2 秒，
  调度空闲一轮的中位数 < 1 秒。** 这个页面每月只看几次、同时使用的人
  不会超过几个，按这个负载验收。造数是第八轮量级（jobs 约 5.8 万、
  assignments 约 4.8 万、ledger_entries 约 20.8 万，候选 225 人）。实测
  串行单次 430–480ms，调度空闲一轮中位数 50–61ms；并发 5 时 10 次都是
  0 错误，p50 1.40–1.66 秒，p95 1.77–2.15 秒。只有 5 个样本时 p95 就是
  最慢的那一个，所以这个数**贴着 2 秒的线**：10 次里 9 次达标，1 次
  2145ms 越线。机器慢一些或者数据再多一些就会越线；越线时先对比串行单
  次和逐方法计时表，分清是机器负载、数据量变了，还是哪个方法变慢了
  （代码回归）。
- **已知缺口：单实例约 2.5 次/秒，并发 60 不达标。** 脚本默认的
  `--concurrency 60` 下 p95 约 21 秒，而且 60 个请求把默认池的 10 条连
  接全占住，后面的请求取连接超过 5 秒就报错（实测 60 个里 25–30 个出
  错）。这 10 条连接是整个实例共用的：真有人这样并发打开奖金候选页
  时，同一个实例上别的请求也会取连接超时。
- **越线时不要调连接池。** 时间花在 Node 里，不在等数据库：并发 60 时
  把池调到 40 确实不报错，但 p95 仍有约 23 秒（约等于 60 × 单次
  0.4 秒）。调大 `PG_POOL_MAX` 只是多占 RDS 连接（容量公式见「pg 连接
  池容量估算（#2463）」）；调大 `PG_CONNECTION_TIMEOUT_MS` 有 7000ms
  的上限，而且只是把报错换成长时间等待。
- **什么时候重新立项。** 运营人数或调用频率明显上升（比如同时使用的
  人超过 5 个，或者这个页面开始被脚本定时拉取）、并发 5 的 p95 经常越
  线时重新立项。方向是把筛选和汇总挪进 SQL（在 SQL 里按候选人计算），
  或者由调度进程预先算好落表，让每个请求只返回几百行。动手前先跑一
  遍上面的命令，拿串行预检那张逐方法计时表对照：最慢的是
  `marketplace.getReliabilities`，其次是 `repo.listLedgerEntriesForJobs`
  和 `repo.getJobsByIds`。表里 `repo.listWorkerTierInputsFor` 也有一百
  多毫秒，但它单独跑只要几毫秒：方法并发执行，它的计时里有等主线程
  处理别的查询结果的时间。

## 回滚（#1424）

回滚 = 给 `deploy.yml` 的可选输入 `image_tag` 传一个已在 ECR 里的旧提交
sha（40 位小写十六进制）重跑工作流：不构建、不跑迁移，直接用那个镜像滚
动更新 scheduler 与 web。

**回滚只回滚代码，不回滚迁移。** 迁移原则上只新增（新表、新列、新索
引），旧代码能在新表结构上运行；反过来新代码跑不了旧表结构，所以不存在
「回滚迁移」这个动作。删列这类破坏性迁移（已有 0063、0067）是例外，回滚
不能越过它们，见下面「范围」和「破坏性迁移（#1424）」一节。

- **范围**：能回滚到的是 ECR 生命周期策略保留的最近 `ecr_keep_images`
  个镜像（`infra/variables.tf`，默认 20）。「最近」按推送时间算：迁移失
  败那些运行推上去的镜像也占名额；回滚不会重新推送，回滚上去的旧镜像
  在 ECR 里仍按当初的推送时间排，之后再推几次就可能被清掉，届时 ECS 换
  任务会拉不到镜像——回滚后尽快修好问题、正常部署一版新的。更早的镜像
  已被清掉，找回 tag 也拉不到镜像。另外不能越过已上线的破坏性迁移往回
  滚：回滚目标不能早于该破坏性迁移上线的那次部署，否则旧代码会去读写已
  经删掉的列（见下面「破坏性迁移（#1424）」一节）。
- **只往回、不往前**：`image_tag` 只填线上之前跑过的版本。不要用它把迁
  移失败那次已经推上去的新镜像（或 main 的 HEAD）部署上去——回滚跳过迁
  移，那样就成了「新代码配旧表结构」，绕开了「迁移失败不更新服务」这条
  保证；迁移失败要修好后不填 `image_tag` 正常重跑。
- **怎么找旧 sha**：以线上实际在跑的镜像为准。正常部署运行顶部的提交
  就是镜像 tag；回滚运行顶部显示的是当时 main 的 HEAD，不是它部署的镜
  像（运行标题会写成「生产部署（回滚到 <sha>）」）。当前线上镜像可以这
  样查：先 `aws ecs describe-services --cluster <集群> --services <服务>
  --query 'services[0].taskDefinition' --output text` 拿到任务定义，再
  `aws ecs describe-task-definition --task-definition <上一步的 ARN>
  --query 'taskDefinition.containerDefinitions[0].image' --output text`，
  冒号后面就是 tag。scheduler 和 web 两个服务都要查：工作流先更新
  scheduler、再更新 web，web 被 circuit breaker 回滚时两者会跑在不同镜
  像上。要回到更早的版本，按运行标题和**成功的**那次运行日志里「镜像
  …:<tag> 已存在」或推送那一行，确认它实际部署的 tag（失败的运行也会有
  这两行）。
- **步骤**：Actions → 「生产部署」→ Run workflow → 分支选 main，
  `confirm` 填 `deploy`、`image_tag` 填那个 sha。ECR 里没有这个 tag 时
  工作流直接失败（不替它构建镜像）；回滚跳过迁移，其余检查（APP_ORIGIN
  一致性、rolloutState）照跑。

## 破坏性迁移（#1424）

迁移只向前：迁移目录里不加「往下」的迁移，生产上也不手动 DROP 已经上线
的列或表。删列、改列类型这类破坏性迁移必须带守卫（迁移 SQL 里先检查前
提，不满足就报错中止），库里已有数据时二选一，并在对应票里写明选了哪
个（做法以「删列迁移 0063 的上线方式」一节末尾为准）：

1. **分两次发布**：第一版带一条把要删的列 `DROP NOT NULL` 的迁移，代码
   同时停止读写它（只发代码、不先放开 `NOT NULL`，新代码 insert 不写这
   列会报 `23502`）；新代码稳定之后，第二版再删列。0067 走的是这条路的
   变体：先发加列、双写的版本，回填完再发删列和只认密文的代码。
2. **维护窗口**：停掉 Web 和调度进程，跑迁移，再起新版本。部署工作流是
   「先迁移、再滚动更新」，迁移期间旧实例一直在跑，不会替你停服，维护窗
   口要人工做。注意 web 挂了自动伸缩（只调 desired count 会被拉回最小
   任务数），scheduler 的任务数由 terraform 管（手改会被下次 apply 覆盖
   回去），做完要把两个服务的任务数恢复；具体步骤在第一次真要用时写进
   对应票。

目标是任何时候线上都是「代码 ↔ 表结构」匹配的组合——这也是回滚（只回
滚代码，不回滚迁移）能成立的前提。

实例见本文档
[「Worker 银行账号加密：密钥轮换、部署顺序与回滚（#1329、#1669）」](#worker-银行账号加密密钥轮换部署顺序与回滚13291669)
一节，其中[「删列迁移 0063 的上线方式」](#删列迁移-0063-的上线方式)
是一个带守卫的 contract 迁移（删明文列）实例：首次部署时生产库没有数
据，迁移和代码一起上线；那一节末尾写了以后库里有数据时的两种做法。
[「payout_lines：部署 0067 之前（一次性）」](#payout_lines部署-0067-之前一次性)
是分两次发布的实例。迁移是 SQL、删数据要人看，见 ADR 0005。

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
  调度进程走和 Web 同一套外部服务启动判定（规则在
  `app/config/external-services.ts`，挂点 `app/scheduler-cli.ts`；ADR 0016）：
  `DATABASE_URL` 必需；照片存储 4 个 `S3_*` 必填（没有本地磁盘分支）；
  短信 `AWS_SMS_REGION`、`AWS_SMS_ACCESS_KEY_ID`、
  `AWS_SMS_SECRET_ACCESS_KEY` 必填（`AWS_SMS_ORIGINATION_IDENTITY` 可选）；
  翻译 `GOOGLE_TRANSLATE_API_KEY`、地址补全 `ADDRESSFINDER_KEY` /
  `ADDRESSFINDER_SECRET`、Stripe 三项 `STRIPE_SECRET_KEY` /
  `STRIPE_PUBLISHABLE_KEY` / `STRIPE_WEBHOOK_SECRET` 同样必填（只有
  Vitest 经 `PAYMENT_GATEWAY=fake` 跳过 Stripe 必填检查；生产设了这个
  开关直接拒绝启动）。开发和生产缺任何必填项都以退出码 1 退出、日志
  只列缺的变量名，此时还没连库、没起定时器。`SESSION_SECRET`、`APP_ORIGIN`
  调度进程不读，带上没关系；生产还要配 `BANK_ACCOUNT_ENCRYPTION_KEYS`
  （和 Web 共用同一个判定，#1380，见 `.env.example`）。另加可选的
  `ADVANCE_INTERVAL_MS`（毫秒，默认 60000，只接受正整数、不超过
  2147483647，含义见 `.env.example` 的说明）：空串或非法值时启动失败、
  退出码 1，报错是「ADVANCE_INTERVAL_MS 非法：……」，不回显原值
  （`app/scheduler.server.ts`）。各变量从哪里取得、Web 和调度进程
  各需要哪些，见上面[「上线配置（#1422）」](#上线配置1422)。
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
    退出，下一轮照常跑。#796 起生产短信用 AWS（3 个必填的 `AWS_SMS_*`
    配齐，见「环境变量」），带
    短信的到期规则在短信发送失败（如凭据失效）时会报这一行，进程同样
    不退出；各条规则自己的 `… sms failed …: SmsSendError (REASON)`
    日志见「短信发送失败的 Reason（#2468）」。
  - 退款派发规则的告警单独成行、不以 `[advance]` 开头，行首是
    `refund dispatch failed`、`refund succeeded but record failed`、
    `refund capped`、`refund shortfall record failed`、`refund deferred`、
    `refund part record mismatch` 或 `refund dispatch batch stalled`。单条分录失败
    各自兜住，不打上面那一行；含义和处理方式见「退款派发告警（#863）」。
  - 启动时配置有错（缺 `DATABASE_URL`、必填的 `S3_*` / `AWS_SMS_*` /
    翻译 / 地址补全 / Stripe 变量缺一、`PAYMENT_GATEWAY` 在生产被设值、
    间隔非法）只打错误信息（缺必填项时只列缺的变量名，不带值），
    退出码 1；LISTEN 首次连接失败同样以非 0 退出（`#1167`）。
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
    「告警配置」）。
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
- **告警配置**（#1741，实配置在 `infra/monitoring.tf` 与
  `infra/monitoring-scheduler.tf`，邮件订阅见「运维告警（ops-alert）」）：
  - EventBridge 每 5 分钟用一次性任务定义跑一次本命令；不健康打
    `[ops-alert] scheduler-unhealthy`，命令自己出错打
    `[ops-alert] scheduler-health-error`，含义与第一步处理见
    「运维告警（ops-alert）」下的对应小节。
  - 阈值取默认推进间隔 60 秒的 10 倍（600 秒）：一轮推进慢、数据库抖动
    都会造成瞬时超阈，10 倍留足了余量，连续 2 次检查都不健康才告警——
    所以调度停掉后一般约 20 分钟报警（10 分钟阈值 + 2×5 分钟窗口）；
    按检查落点与窗口边界的相位在 15–25 分钟之间，再加日志投递和告警
    评估的一两分钟延迟。某个窗口恰好没落到检查（调度抖动）时连续性会
    断，再推迟一个窗口。
  - 另有一条「无输出」告警（`scheduler-health-missing`）：15 分钟窗口里
    健康检查一行结果都没打出来就报，`treat_missing_data = breaching`。
    成因有两类：任务没跑起来（定时规则被禁用、RunTask 起不来），或任务
    跑了但每次都出错（如库不可达，出错行不算结果行）。先看同一时段有
    没有 `scheduler-health-error` 告警：有就是第二类，按那条查数据库；
    没有再按顺序查：
    1. EventBridge 控制台里 `scheduler-health` 规则是否为 Enabled；
    2. CloudWatch 指标 `AWS/Events` 的 `FailedInvocations`（按规则名）
       有没有计数——有就是 RunTask 调用被拒或参数错；
    3. ECS 控制台集群的「已停止任务」里找 oneoff 任务，看
       `stoppedReason`（拉镜像失败、子网没有可用 IP、secret 读不到等）；
    4. events 角色（`events-run-task`）的内联策略：RunTask 的 Resource
       要是 `task-definition/<family>:*`、带本集群条件，PassRole 只传
       execution / task 两个角色。
    以上都正常时看 oneoff 日志流的 stderr：命令路径错、进程启动即崩、
    secret 拉取失败这类情况打不出 `[ops-alert]`，只能从日志流和
    `stoppedReason` 看出来。
  - 新库（或清库后）从未推进时退出码恒为 1、告警照打，但要连续两个窗口
    都不健康才发邮件：调度进程首轮（约 60 秒）跑完就健康了，所以上线后
    通常不会报，首轮迟迟跑不完（隔 5 分钟的两次检查都落在首轮之前）才会
    报；部署期间 scheduler 的短暂停顿也远小于 600 秒，一般不会触发。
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

## 创建第一个运营账号（#1710）

Operator 没有自助注册：运营权限只能由种子或内部脚本设置（ADR 0006），
生产上的第一个 Operator 用这条一次性命令创建（先跑完 `npm run db:migrate`）：

```sh
npm run operator:create -- +6421xxxxxxx "姓名" finance
```

- **怎么跑**：`node build/scheduler/operator-create-cli.js <手机号>
  <显示名> <finance|general>`（即 `npm run operator:create`），部署后在
  带完整 `build/` 的镜像或仓库检出里手动执行（生产库在 ECS 上，跑法见
  下文「在 ECS 上执行（方案 B）」一节）。`npm run build` 打 Web
  产物的同时也用 `vite.scheduler.config.ts` 打出了这个入口，不需要单独
  构建；产物在 node 上直跑、不依赖 devDependencies（`npm run smoke:prod`
  有对应的产物 import 与直跑检查）。手机号可写 `0` 开头的本地号（如
  `0210000088`），入库前规范成 E.164；运营权限精确匹配 `finance` /
  `general`，不转大小写，`Finance`、`" finance"`、`admin` 一律拒绝。
  显示名带空格时要加引号。
- **环境变量**：只要 `DATABASE_URL`（必需）。不读 `SESSION_SECRET`、
  `APP_ORIGIN`，也不需要照片存储、短信、Stripe 的配置；未设
  `DATABASE_URL` 或连不上库都落到下面「常见报错」的最后一条。
- **成功**：stdout 一行 `已创建 Operator：id=<id> 权限=<perm>`，退出码
  0。输出不含手机号与显示名（ADR 0013）。每个号码建一次，建不同号码
  的账号可以重复执行。
- **常见报错**（stderr 一行固定文案、退出码 1，都不回显输入——参数按
  不受信输入处理，报错里不会出现你传的号码或姓名）：
  - 参数个数不是 3：`用法：operator-create <手机号> <显示名> <finance|general>（恰好三个参数）`——多半是显示名没加引号被 shell 拆开了。
  - `手机号不合法：只接受 0 开头的本地号码或 + 开头的 E.164 号码`
  - `运营权限不合法：只接受 finance 或 general`
  - `显示名必填：不能为空或只有空白`
  - `显示名不合法：含不可见字符，或超过 80 个字符`
  - `该手机号已注册：一个手机号只对应一个账号（任意角色）`：号码已被
    Worker / Requester 占用时同样报这条，不会把已有账号升成 Operator；
    这种情况不写库。
  - `创建 Operator 失败：数据库操作出错（请检查 DATABASE_URL 与数据库连接后重试）`：连不上库、约束报错等未知异常的兜底文案。真实原因（连接被拒、认证失败、表不存在等）不打印——数据库报错的信息可能带查询参数（含手机号），按 `DATABASE_URL` 与网络排查：连接串是否配对、库是否可达、迁移是否跑过。
- **建好之后**：用该号码走 `/login`（验证码登录）进 Operator 后台
  `/operator/jobs`；`finance` 权限另能开打款页 `/operator/payouts`，
  `general` 打开是 403。

### 在 ECS 上执行（方案 B）

生产库不在本机，上面的命令要在 ECS 容器里跑（#1754）。方式：一次性任务
定义起一个只 `sleep` 的任务（带 `--enable-execute-command`），再用
`aws ecs execute-command` 进容器**手动输入** CLI。参数只在本机终端里敲，
不进 `--overrides`、不进 `--command`（见下面的清单）。

**前置条件**：本机装好
[Session Manager plugin](https://docs.aws.amazon.com/systems-manager/latest/userguide/session-manager-working-with-install-plugin.html)；
运维身份由人给自己的 IAM 身份授（Terraform 不建运维身份），需要
`ecs:RunTask`、`iam:PassRole`（task / execution 角色）、`ecs:ExecuteCommand`、
`ecs:StopTask`、`ecs:DescribeTasks`。`ecs:ExecuteCommand` **不给** GitHub
OIDC 部署角色（`infra/github-oidc.tf`）；task 角色的 `ssmmessages` 通道
授权在 `infra/iam.tf`（`task_ecs_exec`）。

1. 起一个只 `sleep` 的任务。任务定义用当前线上部署那次工作流日志里
   「oneoff 新版本：」打印的完整 ARN（与 `infra/README.md` 第 8 步手工
   迁移的要求一致，不是只写 family、也不是失败部署的旧 ARN）；网络配置
   同工作流（私有子网 + ECS 安全组，不开公网 IP——Exec 会话走 SSM 的
   出站通道，不需要入站端口）：

   ```sh
   aws ecs run-task \
     --cluster <ecs_cluster_name> \
     --task-definition <工作流日志里 oneoff 新版本的完整 ARN> \
     --launch-type FARGATE \
     --network-configuration \
     "awsvpcConfiguration={subnets=[<private_subnet_ids，逗号分隔>],securityGroups=[<ecs_security_group_id>],assignPublicIp=DISABLED}" \
     --enable-execute-command \
     --overrides '{"containerOverrides":[{"name":"oneoff","command":["sleep","3600"]}]}' \
     --query 'tasks[0].taskArn' --output text
   ```

   `--overrides` 只覆盖成 `sleep 3600`，命令参数一个都不写。
2. 等任务跑起来：

   ```sh
   aws ecs wait tasks-running --cluster <ecs_cluster_name> --tasks <task ARN>
   ```
3. 进容器（`--command` 只给 `env HISTFILE= sh`，不含手机号），在容器里**手动输入** CLI：

   ```sh
   aws ecs execute-command \
     --cluster <ecs_cluster_name> \
     --task <task ARN> \
     --container oneoff \
     --interactive \
     --command "env HISTFILE= sh"
   ```

   进入 SSM 会话后再输入（显示名带空格要加引号，成功输出见上文
   「成功」）：

   ```sh
   cd /app && node build/scheduler/operator-create-cli.js <手机号> <显示名> <finance|general>
   ```

   `env HISTFILE= sh`：容器的 sh 是 busybox ash，交互会话每输一行就追加
   写进 `~/.ash_history`，不关的话手机号会留在任务的临时存储里直到任务
   结束。ash 只在**启动时**读一次 HISTFILE，进会话后再 `unset HISTFILE`
   不起作用（node:24-alpine 实测：unset 之后输入照样写进历史文件），所以
   要在启动 sh 时就把 HISTFILE 设成空。
   `cd /app` 是镜像的 WORKDIR（会话起始目录不一定是它）。输完 `exit`
   退出会话。
4. 停掉任务：

   ```sh
   aws ecs stop-task --cluster <ecs_cluster_name> --task <task ARN> --reason "operator-create done"
   ```

   忘了 stop 也有兜底：`sleep 3600` 到点自然退出，任务结束。

**手机号会 / 不会出现在哪些 AWS 记录里**：

- 不进 task overrides：`--overrides` 里只有 `sleep`，`describe-tasks`
  看不到 CLI 参数。
- 不进 CloudTrail：`RunTask` 事件里只有 `sleep`，`ExecuteCommand` 事件里
  只有 `env HISTFILE= sh`。
- 不进 awslogs：CLI 的成功输出不含手机号（ADR 0013），SSM 会话里手动
  输入的内容也不会打进容器的 stdout 日志。
- 只出现在运维人员本机终端，以及 SSM 会话的加密通道里：会话日志关着
  （见下），sh 用 `env HISTFILE= sh` 启动不写 shell 历史；任务停掉后临时存储
  随任务销毁。

**不开 ECS Exec 会话日志**（CloudWatch / S3 的会话记录）：开了会把会话
里输入的手机号写进日志（ADR 0013）。注意「不配置」不等于「不记」：集群
不写 `execute_command_configuration` 时 logging 默认是 `DEFAULT`，会话
记录按任务定义的 awslogs 配置投递（oneoff 配的是 scheduler 日志组）。所
以集群上显式写了 `logging = "NONE"`（`infra/ecs.tf`），run-task 也不带
日志目的地；`app/infra-conventions.test.ts` 断言集群必须是 `NONE`、不带
`log_configuration`。

## 告警总表

全部 CloudWatch 告警的索引：告警名（`…` 是 `${var.project}-${var.environment}-`
前缀）→ 含义 → 第一步处理 → 所在 tf 文件。告警都经同一个 SNS 主题发
邮件，触发与恢复各发一封，订阅与确认邮件见
[「运维告警（ops-alert）」](#运维告警ops-alert)；ops-alert 各 key 的
完整说明见[「运维告警（ops-alert）」](#运维告警ops-alert)一节的对应小节。

| 告警名 | 含义 | 第一步处理 | 所在 tf 文件 |
| --- | --- | --- | --- |
| `…-ops-alert-no-show-auto-cancel-failed` | 调度规则把到期没处理的 No-show Job 自动取消并全额退款时抛错（与手动取消并发输掉的不算），这条 Job 保持原状、账本不动 | [小节](#告警-ops-alert-no-show-auto-cancel-failed)：按 `error=` 看原因，下一轮调度会再试；同一 `jobId` 连续多轮出现再查数据库 | `infra/monitoring.tf` |
| `…-ops-alert-no-show-failed` | 调度规则把过了宽限还没 Check-in 的 Assignment 判为 No-show（转 withdrawn、写 noShowAt）时写库抛错，这条 Assignment 留在 grabbed | [小节](#告警-ops-alert-no-show-failed)：按 `error=` 看原因，下一轮调度会再试；同一 `assignmentId` 连续多轮出现再查数据库 | `infra/monitoring.tf` |
| `…-ops-alert-payment-failed-refund-error` | 付款失败后的自动全额退款抛错 | [小节](#告警-ops-alert-payment-failed-refund-error)：按 `error=` 看原因，Stripe 侧查请求日志 | `infra/monitoring.tf` |
| `…-ops-alert-payment-failed-refunded` | 付款失败后钱又到账，已自动全额退回 | [小节](#告警-ops-alert-payment-failed-refunded)：不用处理，留作对账证据 | `infra/monitoring.tf` |
| `…-ops-alert-payment-fallback-mismatch` | 无 intent 时按事件补写，金额/币种/customer 对不上 | [小节](#告警-ops-alert-payment-fallback-mismatch)：到 Stripe 后台核对，不是本单的钱原路退款 | `infra/monitoring.tf` |
| `…-ops-alert-payment-intent-mismatch` | webhook 回传的 intent 与本单付款记录对不上 | [小节](#告警-ops-alert-payment-intent-mismatch)：按 `intentId` 到 Stripe 后台确认归属，扣错的原路退款 | `infra/monitoring.tf` |
| `…-ops-alert-payment-intent-replay-conflict` | 重放补存 intent 被别的写入方抢先 | [小节](#告警-ops-alert-payment-intent-replay-conflict)：核对已存 intent 与本单状态一致就不用处理 | `infra/monitoring.tf` |
| `…-ops-alert-payment-intent-replay-error` | 重放调网关或落库的其他错误 | [小节](#告警-ops-alert-payment-intent-replay-error)：按 `error=` 看原因，持续出现再人工介入 | `infra/monitoring.tf` |
| `…-ops-alert-payment-intent-replay-expired` | 重放窗口过了还没补存成功，已停止重放 | [小节](#告警-ops-alert-payment-intent-replay-expired)：到 Stripe 后台按 jobId 找意图，人工补记推进或标失败 | `infra/monitoring.tf` |
| `…-ops-alert-payment-reconcile-amount-mismatch` | 超时对账找回的意图金额与付款记录不一致 | [小节](#告警-ops-alert-payment-reconcile-amount-mismatch)：核对实际金额与归属，多收的人工退回 | `infra/monitoring.tf` |
| `…-ops-alert-payment-reconcile-error` | 超时对账推进抛错 | [小节](#告警-ops-alert-payment-reconcile-error)：按 `error=` 看原因，每轮都出现要人工介入 | `infra/monitoring.tf` |
| `…-ops-alert-payment-reconcile-no-intent` | 超时对账时记录与网关都没有已扣款的意图 | [小节](#告警-ops-alert-payment-reconcile-no-intent)：确认没扣款就让它走正常的过期失败 | `infra/monitoring.tf` |
| `…-ops-alert-refund-balance-insufficient` | 平台 Stripe 余额不足，退款派发被网关回 `balance_insufficient`；已按指数退避自动重试（每答一次余额不足就换一把幂等键），每条分录第一次遇到时打一条 | [小节](#告警-ops-alert-refund-balance-insufficient)：去 Stripe 后台给平台余额充值，充值后下一次退避到点用新键自动重试成功，不用补记录 | `infra/monitoring.tf` |
| `…-ops-alert-refund-failed` | Stripe 上一笔退款失败或被取消，钱回到 PaymentIntent、Requester 没收到 | [小节](#告警-ops-alert-refund-failed)：按 `refundId` 到 Stripe 后台看失败原因，人工决定怎么补退 | `infra/monitoring.tf` |
| `…-ops-alert-refund-reconcile-mismatch` | 重放撞「已全额退款」后向网关核对，对不上账，差额已终止待人工 | [小节](#告警-ops-alert-refund-reconcile-mismatch)：按 `paymentIntentId` 对照 Stripe 后台与两张退款表，缺记录补记录、对不上写差额 | `infra/monitoring.tf` |
| `…-ops-alert-refund-replayed-voided` | 作废并重新派发后 Stripe 幂等键还没清理，网关重放了已作废的旧退款号；本轮没退款、没落记录，分录留在待派发。首次立即告警，之后同一分录每小时最多一条；网关重试从 10 分钟起按次翻倍、封顶 1 小时，退避期内不调网关 | [小节](#告警-ops-alert-refund-replayed-voided)：确认 Stripe 后台没有新退款，通常等键过期后自动恢复，持续超过约 48 小时找 Stripe 支持 | `infra/monitoring.tf` |
| `…-ops-alert-scheduler-health-error` | 健康检查命令自己抛错（多半连不上库） | [小节](#告警-ops-alert-scheduler-health-error)：先查数据库连通性与迁移 | `infra/monitoring.tf` |
| `…-ops-alert-scheduler-unhealthy` | 调度进程没在推进（连续 2 次不健康） | [小节](#告警-ops-alert-scheduler-unhealthy)：看 scheduler 任务数与 `system_state.last_advanced_at` | `infra/monitoring.tf` |
| `…-ops-alert-stripe-collection-disabled` | 收款开关因配置错误被关掉 | [小节](#告警-ops-alert-stripe-collection-disabled)：按 `reason=` 换上正确的 live 密钥并重启 | `infra/monitoring.tf` |
| `…-ops-alert-stripe-webhook-malformed` | webhook 签名合法但事件体结构错误，已回 400 让 Stripe 停止重投 | [小节](#告警-ops-alert-stripe-webhook-malformed)：零星几行不用处理，持续出现查 Stripe 侧事件格式变更 | `infra/monitoring.tf` |
| `…-ops-alert-stripe-webhook-signature-invalid` | webhook 签名验证失败（阈值 10，零星几行多半是扫描器） | [小节](#告警-ops-alert-stripe-webhook-signature-invalid)：持续出现时核对 `STRIPE_WEBHOOK_SECRET` | `infra/monitoring.tf` |
| `…-ops-alert-topup-intent-mismatch` | 带 `topUpId` 的到账在库里查不到 Top-up 或 PI 为空 / 对不上，钱没自动退 | [小节](#告警-ops-alert-topup-intent-mismatch)：按 `topUpId` / `intentId` 对照 Stripe 后台与 `top_ups` 表，人工决定是否退款 | `infra/monitoring.tf` |
| `…-ops-alert-topup-refund-error` | Top-up 到账不能生效时的自动全额退款抛错 | [小节](#告警-ops-alert-topup-refund-error)：按 `error=` 看原因，Stripe 侧查请求日志 | `infra/monitoring.tf` |
| `…-ops-alert-variation-topup-cancel-failed` | Variation 被拒（调度超时推进、Requester 手动拒绝、提交凭证时超时视为拒绝）后取消 / 作废它名下待补付 Top-up 时抛错，Top-up 留 pending | [小节](#告警-ops-alert-variation-topup-cancel-failed)：按 `topUpId` / `intentId` 到 Stripe 后台看 PI 状态，未扣款就手动取消 | `infra/monitoring.tf` |
| `…-ops-alert-topup-void-failed` | 调度规则作废来源已失效的待补付 Top-up（Price Change：Job 不再 open；Variation：所属 Assignment 不再 checkedIn 或那条 Variation 不再 pending）时抛错，Top-up 留 pending | [小节](#告警-ops-alert-topup-void-failed)：按 `topUpId` / `intentId` 到 Stripe 后台看 PI 状态，未扣款就手动取消，下一轮调度会再试 | `infra/monitoring.tf` |
| `alb-5xx-ratio` | 5xx 占请求量比例连续 2 轮超阈值 | [小节](#告警-alb-5xx-ratio)：先区分 ELB 5xx（入口层）与 target 5xx（应用报错） | `infra/monitoring-alb.tf` |
| `alb-unhealthy-hosts` | 有 target 连续 5 分钟不健康 | [小节](#告警-alb-unhealthy-hosts)：先查库与 Web 日志里的 `[healthz]` 失败行 | `infra/monitoring-alb.tf` |
| `alb-no-healthy-hosts` | 健康 target 少于 1，整站请求会 5xx | [小节](#告警-alb-no-healthy-hosts)：查库、ECS 服务事件，必要时回滚最近部署 | `infra/monitoring-alb.tf` |
| `scheduler-health-missing` | 健康检查 15 分钟没有输出（规则没跑或 RunTask 失败） | [「调度进程健康检查（#790）」](#调度进程健康检查790)的「无输出」条：查 EventBridge 规则与 RunTask | `infra/monitoring-scheduler.tf` |
| `rds-free-storage-low` | 剩余存储低于初始分配的 20% | [小节](#告警-rds-free-storage-low)：看 FreeStorageSpace 增长趋势，接近扩容上限提前扩容 | `infra/monitoring-rds.tf` |
| `rds-cpu-high` | CPU 平均连续 15 分钟高于 80% | [小节](#告警-rds-cpu-high)：看 Performance Insights 定位慢查询 | `infra/monitoring-rds.tf` |
| `rds-connections-high` | 连接数高于估算 max_connections 的 80% | [小节](#告警-rds-connections-high)：数 Web 任务 × Pool 连接 + 调度进程，与 max_connections 核对 | `infra/monitoring-rds.tf` |

## 运维告警（ops-alert）

服务端异常告警走 CloudWatch：代码里每个 `opsAlert("<key>")`（
`app/core/ops-alert.ts`）失败一次打一行 `[ops-alert] <key> [ k=v …]`，
`infra/monitoring.tf` 给每个 key 在 web 与 scheduler 两个日志组各挂一条
metric filter（oneoff 任务也写 scheduler 组），聚合计数；5 分钟一轮，
一轮里出现次数到阈值就经 SNS 发邮件，恢复（OK）时也发一封。阈值默认
1，公网请求就能触发的 `stripe-webhook-signature-invalid` 是 10；例外是
`scheduler-unhealthy`，阈值也是 1 但要连续 2 轮才告警（见下面的小节与
「调度进程健康检查（#790）」）。key
清单在 `monitoring.tf` 的 `locals.ops_alert_keys`，约定测试
（`app/infra-conventions.test.ts`）守住它与代码里的 `opsAlert("<key>")`、
本节的小节一一对应，新加告警 key 时三处要同步。

订阅邮箱在 `terraform.tfvars` 的 `alert_email` 里配（样例见
`terraform.tfvars.example`）。**订阅必须有人点 AWS 发来的确认邮件才会
生效**：apply 后 AWS 往这个地址发一封确认邮件，点里面的链接订阅状态才
变成 Confirmed；没点之前一直是 PendingConfirmation，告警触发了也没有
邮件发出来。首次 apply 后用 `terraform output alerts_topic_arn` 拿到
主题 ARN，到 SNS 控制台核对订阅状态。

各 key 的含义与第一步处理：

### 告警 `[ops-alert] no-show-failed`

No-show 判定（#2546，GLOSSARY「No-show」、ADR 0022）：调度推进时，Time
Window 开始 + 该 Category 宽限分钟数已过、仍是 grabbed（没 Check-in）的
Assignment 转 withdrawn 并写 `noShowAt`。对某一条写库抛错时打这条告警（落
scheduler 组），其余 Assignment 照常判定；告警带 `assignmentId`、`jobId`，
`error=` 只是错误类名（不带 message，可能含隐私）。这条 Assignment 留在
grabbed、账本不动，下一轮调度会再试。第一步处理：按 `error=` 看原因（多半是
数据库问题）；同一 `assignmentId` 连续多轮出现才需要人工介入，先查数据库连通性
与这条 Assignment 的当前状态。

### 告警 `[ops-alert] no-show-auto-cancel-failed`

No-show 自动取消（#2553，ADR 0022）：已判定 No-show、Requester 既没取消也没
重新放出的 Job，调度推进到「判定后 2 小时或 Time Window 结束，取较早者」时
整单取消，SECURED 与 FEE 全额退给 Requester。对某一条取消抛错时打这条告警
（落 scheduler 组），其余 Job 照常处理；与手动取消并发、输掉的一方不告警。
告警带 `jobId`，`error=` 只是错误类名（不带 message，可能含隐私）。这条 Job
保持原状、账本不动，下一轮调度会再试。第一步处理：按 `error=` 看原因（多半是
数据库问题）；同一 `jobId` 连续多轮出现才需要人工介入，先查数据库连通性与这条
Job 及其 Assignment 的当前状态。

### 告警 `[ops-alert] stripe-collection-disabled`

发布 Job 收款的开关因配置错误（不是没配全）被关掉，每个被拒的发布请求
一行，落在 web 组。`reason=` 的取值与处理见「Stripe 收款配置（#1180）」下的[「告警
`[ops-alert] stripe-collection-disabled`」](#告警-ops-alert-stripe-collection-disabled-1)
一节（与本小节同名，GitHub 给后出现的那个加 `-1` 后缀）。第一步处理：按告警里的 `reason=` 换上正确的 live 密钥并重启 Web
实例，让 Requester 重新发布一次确认恢复。

### 告警 `[ops-alert] stripe-webhook-signature-invalid`

webhook 请求的签名验证失败：`STRIPE_WEBHOOK_SECRET` 不对、请求不是
Stripe 发的、或被篡改（webhook 路由对它回 400）。这个端点公网就能打，
所以阈值是 10：零星几行多半是扫描器，不用处理。第一步处理：持续出现时
核对回调端点用的 `STRIPE_WEBHOOK_SECRET` 与 Stripe 控制台该 webhook
endpoint 的签名密钥是否一致，回调地址有没有被人盯着打。

### 告警 `[ops-alert] stripe-webhook-malformed`

webhook 请求签名验证通过、但事件体解析不出可处理的事件：体不是 JSON、
事件壳不被 SDK 认识、或 `event.data` 缺失 / 不是对象。与验签失败一样回
400——不是本服务或数据库的问题，Stripe 收到 400 后不再重投，也就不会
触发重试风暴；没有副作用（不写库、不推进任何 Job）。这个告警只有持有
签名密钥的一方才触发得出来（扫描器不行），阈值默认 1。第一步处理：
零星几行不用处理；持续出现时到 Stripe 后台核对该 webhook endpoint 的
事件版本或格式有没有变更。

### 告警 `[ops-alert] payment-intent-mismatch`

webhook 回传的 PaymentIntent 与本单付款记录对不上（记录不存在、记录上
已持有别的 intent、或补存时被别的写入方抢先）。事件对不上时 webhook 回
200，Stripe 不会重投；主要落在 web 组，调度对账推进时也可能打。第一步
处理：拿告警里的 `intentId` 到 Stripe 后台确认那笔意图属于哪一单、钱
有没有扣；扣了且不属于本单，人工原路退款。

### 告警 `[ops-alert] payment-fallback-mismatch`

付款记录还没有 intent 时想按事件补写，但事件的金额、币种或 customer
与付款记录对不上，不补写。`callback=succeeded` 表示钱已经扣了（failed
不用退）。第一步处理：按 `jobId` + `intentId` 到 Stripe 后台核对那笔
意图的金额与 customer：不是本单的钱就原路退款；是本单的钱说明付款记录
有缺口，人工对账补记并推进。

### 告警 `[ops-alert] payment-failed-refunded`

Job 付款失败后钱又到账（`succeeded` webhook 晚到），已按幂等键
`pf-refund:<jobId>` 原路全额退回，落在 web 组。这是一行「已处理成功」
的记录，含义与在表外退款对账里的用途见[「已知对账缺口」](#已知对账缺口15471556-验收后续)
第 1 条。第一步处理：不用处理，留作对账证据；`reference=already-refunded`
表示幂等键过期后网关答「已全额退款」，钱同样已经退了。

### 告警 `[ops-alert] payment-failed-refund-error`

上面的自动全额退款抛错（落 web 组），告警后 webhook 回 5xx，Stripe 会
重投、修好前每轮重试。第一步处理：按 `error=` 看原因——Stripe 侧的
错误到后台查这个 PaymentIntent 的请求日志，修好后靠重投自愈；同一条
jobId 连续多轮出现才需要人工介入。

### 告警 `[ops-alert] payment-intent-replay-expired`

离线扣款的 PaymentIntent 在网关建好了但 intent id 没落库，调度进程在
24 小时重放窗口（Stripe 幂等键缓存时长）内用同一幂等键重放补存；过了
窗口还没补存成功的，再重放会变成第二笔扣款，所以停止重放（scheduler
组），整行只有 jobId，每轮都打一行直到人工处理。第一步处理：到 Stripe
后台按 jobId 找那笔意图，人工补记 intent 并按状态推进或把单标失败。

### 告警 `[ops-alert] payment-intent-replay-conflict`

重放补存 intent 时别的写入方抢先存了（PaymentIntentConflictError，
scheduler 组），通常是 webhook 与重放赛跑。第一步处理：核对付款记录上
已存的 intent 与本单状态一致就不用处理；对不上的按
`payment-intent-mismatch` 的路子人工对账。

### 告警 `[ops-alert] payment-intent-replay-error`

重放调网关或落库时的其他错误（scheduler 组），下一条记录不受影响，
同一条下一轮重试。第一步处理：按 `error=` 看原因——Stripe 侧到后台查
请求日志，数据库侧查连接与迁移；持续出现再人工介入。

### 告警 `[ops-alert] payment-reconcile-amount-mismatch`

待付款超时对账按 jobId 找回了已扣款的意图，但金额与付款记录（Job 价格
+ Service Fee）不一致，不补记、不推进（scheduler 组），整行只有
jobId。第一步处理：到 Stripe 后台核对这笔意图实际收的金额与归属，
多收的部分人工退给付款方，再决定这单推进还是标失败。

### 告警 `[ops-alert] payment-reconcile-no-intent`

待付款超时对账时付款记录上没有 intent，网关上也没找到已扣款的意图——
多半是确实没付过款（scheduler 组），整行只有 jobId，不改状态、下一轮
再看。第一步处理：确认这单没有扣款后让它走正常的过期失败；Stripe 后台
有扣款却报这条的，按 `payment-reconcile-amount-mismatch` 的路子查。

### 告警 `[ops-alert] payment-reconcile-error`

待付款超时对账推进时抛错——查网关或落库（scheduler 组），本轮这张单
跳过，下一轮重试。第一步处理：按 `error=` 看原因，Stripe 侧到后台查
请求日志、数据库侧查连接与迁移；每轮都出现说明卡死了，要人工介入。

### 告警 `[ops-alert] scheduler-unhealthy`

定时健康检查（EventBridge 每 5 分钟用一次性任务跑一次
`scheduler-health-cli`，#1741）判定调度进程没在推进：
`system_state.last_advanced_at` 距今超过 600 秒（默认阈值，默认推进
间隔 60 秒的 10 倍），或时钟超前超过阈值。连续 2 次（两个 5 分钟窗口）
不健康才告警，所以调度停掉后一般约 20 分钟（15–25 分钟，另加一两
分钟投递延迟）报警；`lagSeconds=` 是落后的秒数，`never` 表示从未推进。第一步处理：先看 scheduler 服务是否在跑
（ECS 控制台该服务的任务数与最近事件），再到库里看
`system_state.last_advanced_at`——停在旧时间点是调度停了或每轮都失败
（调度进程日志找 `[advance] 定时推进失败`），停在未来时间点是时钟超前
（找 `clock moved backwards`，等真实时间追上才恢复）。新库第一轮推进
之前检查恒为不健康，但首轮约 60 秒就跑完，上线后通常不会报；scheduler
停掉约 15 分钟以上（例如部署卡住，隔 5 分钟的两次检查都超过 600 秒）
才会报，重启后下一轮恢复。

### 告警 `[ops-alert] scheduler-health-error`

健康检查命令自己抛错、连结果都打不出来——多半是连不上库：oneoff 任务
跑起来了，查 `system_state` 失败。`reason=` 只是错误类名（不含细节），
细节在同一日志流的后一行 `调度健康检查失败：…`（oneoff 任务的日志流，
scheduler 组）。第一步处理：先看数据库连通性——RDS 实例状态、安全组、
`DATABASE_URL` secret 是否被改；连得上还报，确认迁移是否跑到最新
（`system_state` 表不存在也会这样报）。持续出错 15 分钟时「无输出」
告警（出错行不算结果行）会跟着一起响：这说明 RunTask 已经成功、命令也
跑了，仍按本条先查数据库，不用去查 EventBridge 规则与 RunTask。

### 告警 `[ops-alert] topup-intent-mismatch`

Stripe 有一笔带 `topUpId` 的到账，但库里查不到这张 Top-up、记录上没补
到 PaymentIntent、或补到的 intent 与事件不一致——钱已扣，没有自动退、
也没有生效（落 web 组）。事件对不上时 webhook 回 200，Stripe 不会重投。
第一步处理：按 `topUpId` 查 `top_ups` 表、拿 `intentId` 到 Stripe 后台
核对那笔意图的金额与归属，人工决定是否原路退款。

### 告警 `[ops-alert] topup-refund-error`

Top-up 到账但已不能生效时的自动全额退款抛错（落 web 组），告警后
webhook 回 500，Stripe 会重投、修好前每轮重试。重投时自动再退一次
（幂等键 `topup-refund:<topUpId>`，不会重复退款）；期间 Top-up 仍是原
状态（pending / void），Job 价格和账本没变。第一步处理：按 `error=` 看
原因——告警行不带 PaymentIntent id，先按 `topUpId` 在 Top-up 记录里查到
`payment_intent_id`，Stripe 侧的错误再到后台查这个 PaymentIntent 的请求日志，修好后靠
重投自愈；同一条 topUpId 连续多轮出现才需要人工介入。

### 告警 `[ops-alert] variation-topup-cancel-failed`

Variation 被拒后取消它名下待补付的 Top-up（#2278、#2349），入口有三处：
调度推进把超时的 pending 就地拒绝（多半落 scheduler 组）；Requester 在
详情页手动拒绝；Worker 提交完工凭证时超时的 pending 被视为拒绝（这两处
跟着命令落 web 组）。三处同一口径：有 PaymentIntent 的先向网关取消再
作废，没有的直接作废。这一步对某张 Top-up 抛错时打这条告警，不影响
拒绝 / 提交凭证本身；告警带 `topUpId`、有 PI 时带 `intentId`，`error=` 只是
错误类名。这张 Top-up 留在 pending：PI 状态未知，晚到的钱仍会由
confirmTopUp 全额退回，不会让被拒的 Variation 生效。第一步处理：按
`intentId` 到 Stripe 后台看这笔 PI——还没扣款就在后台手动取消，再按
`topUpId` 把 `top_ups` 记录作废；已扣款的等到账后的自动退款（失败会另报
`topup-refund-error`）。没带 `intentId` 的是作废本身失败，先查数据库。
带 `assignmentIds`（逗号分隔）而没有 `topUpId` 的，是批量查 Top-up 这一步就失败了：
这些 Assignment 的 Variation 已被拒绝，但名下待补付的 Top-up 这一步一张都没取消。
下一轮调度的作废规则会按「那条 Variation 不再 pending」把它们选中再作废（#2348），
一般不用手动处理；下一轮之后还有 `topup-void-failed` 告警的，按那一节处理。

### 告警 `[ops-alert] topup-void-failed`

来源失效之后，调度规则取消它名下的待补付 Top-up 再作废：Price
Change 的在 Job 不再 open（被 Grab、取消、过期）时（#2328），Variation
的在所属 Assignment 不再 checkedIn（被拒、提交凭证、放弃）或那条
Variation 不再 pending（批准 / 拒绝）时（#2296、#2348）——Job 是否仍
grabbed 不再看：放弃后被重新 Grab 的单照作废。有 PaymentIntent 的先向网关取消，
没有的直接作废。这一步对某张 Top-up 抛错时打这条告警（落在 scheduler
组），不影响整轮推进，也不影响同一轮的其他 Top-up；告警带 `topUpId`、
`kind`（price_change / variation），Variation 另带 `assignmentId`、
`variationIndex`，有 PI 时带 `intentId`，`error=` 只是错误类名。这张 Top-up 留在 pending：
PI 状态未知，晚到的钱会由 confirmTopUp / confirmVariationTopUp 全额退回
（Job 状态已变，不会让改价或 Variation 生效）。PI 还在 processing 时网关取消会报错，每轮都会打这条
告警，属正常现象，等 PI 落定即可。下一轮调度会自动再试；修不好再看第一步：按 `intentId` 到 Stripe
后台看这笔 PI——还没扣款就在后台手动取消，再按 `topUpId` 把 `top_ups`
记录作废；已扣款的等到账后自动全额退款（失败会另报
`topup-refund-error`）。没带 `intentId` 的是作废本身失败，先查数据库。

### 告警 `[ops-alert] refund-failed`

Stripe 上的一笔退款转成了 failed 或 canceled（#2130）：钱回到了
PaymentIntent 上、还在平台账户里，Requester 没收到。webhook 收到
`refund.failed`，或状态为 failed / canceled 的 `refund.updated`，写进
`gateway_refund_events` 后打这一行，落 web 组：

```
[ops-alert] refund-failed refundId=<Stripe 退款 id> paymentIntentId=<paymentIntentId> origin=<platform|external>
```

- **一笔退款只打一次**：是不是「第一次失败」按写入之后库里存的状态判断，
  不看事件本身。同一事件重投、failed 之后又来 canceled（终止状态之间不
  互相覆盖），都不再打；乱序到达、库里已经是更新的 succeeded 时，旧的
  failed 事件写不进去，也不打。顺序按 Stripe 事件的 `created`（秒）比：
  **同一秒内到达的两个事件按到达顺序覆盖**，后到的生效，与 Stripe 的
  实际先后不一定一致。
- **系统已经做了的**：失败的金额已从这个 PaymentIntent 的已退金额里扣
  回来（口径见下面「退款派发告警（#863）」的「已退金额」），同一
  PaymentIntent 之后的退款分录按加回来的余额封顶。**不会自动重新退**：
  这条分录的 `gateway_refunds` / `gateway_refund_parts` 记录还在，作废
  前派发规则照旧跳过它（人的决定，#1996）；要让它重新派发，走下面
  [「作废并重新派发」](#作废并重新派发)。
- **字段**：`refundId` 是 Stripe 退款号，`origin=platform` 表示退款
  metadata 带 `ledgerEntryId`，是退款派发规则发出的；`origin=external`
  表示没带：Stripe 后台手工退款，或 `pf-refund:` / `topup-refund:` 幂等键
  的自动全额退款（Web 日志里同一 PaymentIntent 前面有
  `payment-failed-refunded`、或 Top-up 退款的那一行）。
  `refundId` 以 `rejected_` 开头时是 Stripe 拒绝创建退款的合成号（#3633）：
  Stripe 后台查不到这笔退款，按 `paymentIntentId` 到 Stripe 后台看拒绝
  原因，在运营 Refunds 页作废后重新派发或登记线下退款。以
  `retry_exhausted_` 开头时是另一种合成号（#3635）：派发调 Stripe 连续
  15 次出错（超时、限流这类可重试的错误），规则先按 `paymentIntentId`
  向 Stripe 核对过——没有带这条分录 `metadata.ledgerEntryId` 的
  succeeded / pending 退款——才转的失败，钱没退出去。处理同上：到
  Stripe 后台按 PaymentIntent 查请求日志，看这 15 次为什么失败。是平台
  余额不足的（#3776：日志里同一分录前面有
  [「告警 `[ops-alert] refund-balance-insufficient`」](#告警-ops-alert-refund-balance-insufficient)）：
  先充值，再作废重派，不然重派还是余额不足。
- **第一步处理**：拿 `refundId` 到 Stripe 后台看这笔退款的失败原因
  （`failure_reason`，常见是卡已注销、过期），再找到它对应的分录：

  ```sql
  SELECT 'refunds' AS source, ledger_entry_id, job_id, amount
  FROM gateway_refunds WHERE reference = '<refundId>' AND voided_at IS NULL
  UNION ALL
  SELECT 'parts', ledger_entry_id, job_id, amount
  FROM gateway_refund_parts WHERE reference = '<refundId>' AND voided_at IS NULL;
  ```

  两张表都查不到的是 `origin=external`（没有分录可挂）。钱怎么补给
  Requester 由人决定，系统里没有入口。要让规则按原路径重发一条
  `origin=platform` 的分录：等首次退款满 24 小时（作废入口的冷静期）
  后，在登记页对该分录点「作废并重新派发」，下一轮按带作废次数后缀的
  幂等键重新派发（REF-039，见「作废并重新派发」）；在
  `gateway_refund_parts` 里的（拆分路径）也走同一个入口。前提、后果
  与会被拒的情况见下面
  [「作废并重新派发」](#作废并重新派发)。
- **前提**：Stripe 控制台里这个 webhook endpoint 必须订阅
  `refund.created`、`refund.updated`、`refund.failed` 三个事件，少订一个
  就收不到对应的退款状态，既不计入也不告警（见「已知对账缺口」）。

#### 作废并重新派发

failed / canceled 的退款不用删库行（人的决定，#2096 Q3：加作废标记、
不删行）：财务 Operator 在登记页把这笔退款作废，分录回到待派发，退款
派发规则下一轮按原路径重新退款。

- **入口**：运营端这张 Job 详情页 → 点「登记网关外退款」进入的登记页
  （`/operator/jobs/<jobId>/refunds`）→「失败的退款」区块 → 选中这笔
  退款、点「作废并重新派发」、填原因。原路径的 `gateway_refunds` 和
  拆分路径的 `gateway_refund_parts` 走同一个入口，不手写 SQL 删行。
- **前提**：三个条件都满足才放行，少一个入口都会拒绝：
  - 距退款发出满 24 小时（按记录的 `created_at` 到调用时刻现算，
    #2276 Q2）——重派的冷静期。REF-039（#3697）之后重新派发已不依赖
    Stripe 清理幂等键（新键带作废次数后缀），这个等待照旧保留。
  - 这笔退款最新的事件是 failed 或 canceled；succeeded、pending 的不是
    失败，还没有任何退款事件的也拒。
  - 退款号还在该分录的未作废退款里；已经作废过的不在「失败的退款」
    区块里，选不到。
- **操作后会发生什么**：那条退款行落上 `voided_at`（原路径是
  `gateway_refunds` 的行，拆分路径是 `gateway_refund_parts` 的行），
  并写一条作废记录进 `gateway_refund_voids`（谁、为什么、什么时候，
  只增不改的审计表）；下一轮派发规则把这条分录当待派发，按带作废次数
  后缀的幂等键重新退款（REF-039，#3697：原路径 `<分录 id>:v<n>`、
  拆分路径 `<分录 id>:<PaymentIntent id>:v<n>`，n 是这笔退款已作废的
  次数；从未作废过的分录键不变），Stripe 当成新请求真正重退，成功后
  落一条**新的**退款记录（新退款号，作废行不算数、由未作废行的部分
  唯一索引放行）。
- **作废后重新派发撞上旧退款号（罕见）**：重派用的 `:v<n>` 是 Stripe
  没见过的新键，正常不会再重放旧退款号。这条防线只在网关异常返回已
  作废旧退款号时触发：打 `[ops-alert] refund-replayed-voided`、本轮
  不退款、分录留在待派发。告警首次立即打，之后同一分录每小时最多一条；
  网关重试从 10 分钟起按次翻倍、封顶 1 小时，退避期内不调网关，到点用
  同一把键重试。看到它怎么处理，见
  [「告警 `[ops-alert] refund-replayed-voided`」](#告警-ops-alert-refund-replayed-voided)。
- **会被拒：分录有退款差额记录**（`gateway_refund_shortfalls`，封顶后
  的部分退款）：入口直接拒绝（`hasShortfall`），这不是入口坏了。差额是
  终止状态，派发规则把有差额记录的分录当已处理，作废之后也不会重新
  派发，放行只会让财务以为重新退款了、实际钱一直没退。这种分录不走
  作废：差额按
  [「告警 `refund capped`」](#告警-refund-capped) 的办法人工补退；从
  备份恢复出的新库上「一分没退、只有差额」的分录补录命令也补不了、
  列为未决项交负责人（见「恢复后的外部资金对账（事故切换）」）。

### 告警 `[ops-alert] refund-replayed-voided`

[「作废并重新派发」](#作废并重新派发)之后，退款派发规则重派的幂等键带
作废次数后缀（REF-039，#3697：原路径 `<分录 id>:v<n>`，拆分路径
`<分录 id>:<PaymentIntent id>:v<n>`，n 是这笔退款已作废的次数）。Stripe
把它当没见过的新请求、真正重退，正常情况下不会再按旧键返回那笔已失败
的旧退款号。这条告警保留为防线：派发规则认出返回的退款号在这条分录的
作废记录（`gateway_refund_voids`）里时打（#2375），落 scheduler 组：

```
[ops-alert] refund-replayed-voided ledgerEntryId=<entryId> jobId=<jobId> paymentIntentId=<paymentIntentId>
```

- **字段**：分录、Job、本次调网关的 PaymentIntent 三个 id；金额、退款号
  不进日志，旧退款号按 `ledgerEntryId` 查 `gateway_refund_voids`。
- **系统已经做了的**：本轮这条分录没退款、不写 `gateway_refunds` /
  `gateway_refund_parts`、不写差额，分录留在待派发；拆分路径放弃这条
  分录本轮剩下的来源（已退成的来源不再退）。同一 PaymentIntent 上的其他
  分录照常派发。只要网关还返回旧退款号就不会自行恢复。
- **告警限频与网关退避（#3766）**：同一分录同一个作废号，首次命中立即
  告警，之后每小时最多一条；网关重试从 10 分钟起按次翻倍（10 分钟、
  20 分钟、40 分钟），封顶 1 小时，退避期内不调网关（每轮打一行
  `refund deferred … backing off until`），到点用同一把 `:v<n>` 键重试。
  被跳过的这一轮同样不落记录、不写差额、不算推进。网关返回的是另一个
  作废号时立即再告警一条、退避从头算。
- **第一步处理**：本告警在 REF-039 之后属异常信号——网关对一把新键
  返回了旧退款。先按 `ledgerEntryId` 查 `gateway_refund_voids` 拿到旧
  退款号，到 Stripe 后台确认那笔失败退款的状态、以及新请求为什么被
  按旧请求应答。不要手写 SQL 补退款记录；处理由人决定，持续多轮还在
  打，找 Stripe 支持确认幂等层状态。
- **告警只在状态切换时通知，要按日志逐条确认**：CloudWatch 指标按 key
  汇总、不按分录分维度，告警只在状态切换时通知。告警窗口 300 秒并配了
  ok_actions：同一分录持续重放时，告警大约每小时在 ALARM 和 OK 之间翻
  一次，每次翻转各发一条通知；停在 ALARM 的那几分钟里别的分录新出现的
  重放不会再发通知——值班要按日志里出现的
  全部 `ledgerEntryId` 逐条确认，不能只看触发通知的那一条。
- **同时出现 `refund dispatch batch stalled`**：一批取满上限（默认 50
  条）又全被重放挡住、本轮没有任何分录推进时，会同时打
  [「告警 `refund dispatch batch stalled`」](#告警-refund-dispatch-batch-stalled)，
  属同一原因，按本节处理即可。
- **金额变了时不打本告警**：同一把 `:v<n>` 键重试之间金额变了（期间
  同一 PaymentIntent 的其他分录用掉了余额）时，Stripe 报幂等参数不一致，
  走的是 [「告警 `refund dispatch failed`」](#告警-refund-dispatch-failed)，
  不打本告警；同一 PaymentIntent 本轮剩下的分录被跳过
  （打 `refund deferred`）。作废后的第一次重派不会撞这个错——`:v<n>`
  是 Stripe 没见过的新键；撞上说明这把键已在网关侧用过，先按
  `gateway_refund_events` 与落库记录核对那笔的下落，再决定怎么处理。

### 告警 `[ops-alert] refund-reconcile-mismatch`

退款派发重放撞「这笔已全额退款」（幂等键过期后重放，#2131）后向网关
核对，对不上账时打的告警，落 scheduler 组（派发规则在调度进程跑）：

```
[ops-alert] refund-reconcile-mismatch ledgerEntryId=<entryId> paymentIntentId=<shortfallPaymentIntentId> sourcePaymentIntentId=<sourcePaymentIntentId> ownRefundFound=<yes|no>
```

- **字段**（按这个顺序输出，金额、错误信息不进日志，靠 id 查库对账）：
  - `ledgerEntryId`：被终止的分录。
  - `paymentIntentId`：差额记录挂的 PI（`gateway_refund_shortfalls.payment_intent_id`）。
    原路径就是核对的那笔；拆分路径照 #2088 挂**首次付款的 PI**，即使出
    问题的是 Top-up 来源；Job 没有首次付款来源时退回挂出问题的来源 PI。
  - `sourcePaymentIntentId`：本次核对、对不上的那笔 PI（出问题的来源），
    两条路径都带；原路径和 `paymentIntentId` 相同。
  - `ownRefundFound`：只是标志、不带金额。网关上这笔来源 PI 已有
    `metadata.ledgerEntryId` 等于本分录、状态为 succeeded / pending 的
    退款时是 `yes`——规则自己的退款已经发出去过，**不要按差额再退一遍**；
    `no` 表示网关上没有本分录自家的有效退款。
- **系统已经做了的**：写了一条差额记录把这条分录终止——`refunded_amount`
  原路径是 0，拆分路径是这条分录之前各来源已退的合计（之前的 parts 加
  本轮已退的来源）。下一轮不再派发，告警对同一分录只打一次（例外：拆分
  路径 `refunded_amount` 大于 0 时差额记录写不成不会抛错，分录没进已处
  理集合，告警每轮重复打，见下面「幂等键过期后重放」一节）；同一
  来源 PaymentIntent（`sourcePaymentIntentId`）本轮剩下的分录按 uncertain
  打「refund deferred」跳过；差额挂在首次付款 PI 上不影响本轮退到首次付款
  的其他分录。「refund capped」日志里的 PI 是差额挂的那笔。核对的三种结果
  （一致自动补落、核对故障退回兜底）见下面「幂等键过期后重放」一节。
- **第一步处理**：拿告警里的 `sourcePaymentIntentId` 在 Stripe 后台逐笔看退款，
  和 `gateway_refunds`、`gateway_refund_parts`（查询见
  `refund succeeded but record failed` 一节）加 `gateway_refund_events`
  对照：有 `metadata.ledgerEntryId` 等于告警里 entry 的退款缺记录的，
  按下面「幂等键过期后重放」一节处理第 2 步手工补上（这时分录已有差额
  记录，登记入口不收，见那一步）；都对不上的，
  按实际退到的金额写差额记录、缺的部分由人决定怎么退——完整四步见
  「幂等键过期后重放」一节的处理。
- **前提**：核对用网关的列表接口（强一致），对 webhook 订阅没有额外
  要求；只有对不上才打这条，核对本身抛错走「refund dispatch failed」
  兜底、不打告警。

### 告警 `[ops-alert] refund-balance-insufficient`

退款派发时 Stripe 回 `balance_insufficient`：**平台账户余额不足**，这笔
退款没有被创建（HTTP 400，#3776）。余额不足是暂时的，不算拒绝：规则按
可重试处理，走 [「告警 `refund dispatch failed`」](#告警-refund-dispatch-failed)
里的指数退避（10 秒起每次翻倍、封顶 1 小时），充值后**下一次退避到点**
自动重试，不用补记录。这条告警在每条分录**第一次**遇到余额不足时打，落
scheduler 组（派发规则在调度进程跑）：

```
[ops-alert] refund-balance-insufficient ledgerEntryId=<entryId> jobId=<jobId> paymentIntentId=<pi>
```

- **字段**（按这个顺序输出，金额、错误信息不进日志，靠 id 查库对账）：
  - `ledgerEntryId`：被挡住的退款分录。
  - `jobId`：分录所属的 Job。
  - `paymentIntentId`：本次调网关要退的那笔 PaymentIntent（首次付款，或
    这条分录落在上面的 Top-up）。
- **系统已经做了的**：钱没退出去、什么都没落（没有退款记录、没有事件、
  不发 jobRefunded），分录留在待派发；退避状态存在
  `refund_dispatch_attempts`，`last_error_kind` 记 `balance_insufficient`，
  换键计数记在 `balance_retry_n`（见下一条）；到点之前整个 Job 的退款
  分录都不进待派发。每次真正调网关失败照常打一行
  `refund dispatch failed for entry <entryId> …: RefundBalanceInsufficientError type=- code=balance_insufficient …`。
- **每答一次余额不足就换一把幂等键**：Stripe 会把同一个幂等键答过的
  400 缓存起来，整个 24 小时重放窗口内用原键重试都拿回同一个错误，充
  了值也恢复不了。所以网关每答一次余额不足，退避记录里的换键计数
  `balance_retry_n` 就 +1，下一次调网关换一把新键：原键后加 `:b<n>`，
  作废后缀保留在前面，例如 `id:pi:v1:b2`。换键不会多退：某个键答的是
  余额不足，就说明这把键没建出退款。只有余额不足换键——网络错误这类其
  他可重试失败钱可能其实已经退出去，仍然用原来的键重放。卡支付的余额
  不足 Stripe 不报这个错，而是先建一笔 pending 退款，所以这条告警主要
  覆盖非卡支付与 Connect 的情形。
- **换过的键不回头**：换键计数只往前推、不往回退。退避记录每次重新记
  都按这次实际用的键取大；走拆分路径的分录（按资金来源拆着退）要整条
  分录退完才清退避记录。所以前面几个来源已经退了、后面的来源还在重试
  时，`refund_dispatch_attempts` 里这一行还在、`balance_retry_n` 不变，
  属于正常，不用手工删。
- **每条分录只打一次**：按库里上一条退避记录的错误类别判断是不是
  「第一次」，不按次数——先遇网络错误、后遇余额不足的那一次也会告警；
  之后一直是余额不足就不再打。有两种情况会多打：读退避记录抛错时看不
  出是不是第一次，按第一次处理；运营作废后重派（退避记录已清）、重派
  又撞上余额不足，算新的一次。**按分录各打一条**：同一批多条分录都撞
  上余额不足时每条分录各报一条，不做平台级去重。
- **不会一直静默重试**：累计满 15 次（首次失败后约 6.4 小时）仍然余额
  不足，规则先向 Stripe 核对这笔 PaymentIntent 上有没有本分录自家的
  退款，查不到才转失败——落一条 `retry_exhausted_` 开头的合成号与
  platform/failed 事件，进运营 Refunds 页，并打
  [「告警 `[ops-alert] refund-failed`」](#告警-ops-alert-refund-failed)。
  所以要在约 6.4 小时内充值。
- **第一步处理**：去 Stripe 后台给平台余额充值（够这一笔和之后待退的
  款）。不用手工补记录：充值后下一次退避到点（最长 1 小时）用新键自动
  重试，成功后清掉退避记录（按资金来源拆着退的分录整条退完才清）。
  同一时段 `refund dispatch failed` 里有多条
  分录都是 `code=balance_insufficient` 的，是同一个原因。

## ALB 告警（#1740）

公网入口（ALB）的可用性告警在 `infra/monitoring-alb.tf`，走与 ops-alert
同一个 SNS 主题发邮件，触发与恢复各发一封；订阅与确认邮件见
[「运维告警（ops-alert）」](#运维告警ops-alert)一节，这里不重复。
两条健康告警的阈值依据：健康检查打 `/healthz`，interval 15、
unhealthy_threshold 5（`infra/alb.tf`），单个 target 从开始失败到判定
不健康约 75 秒，恢复约 45 秒；新任务另有 60 秒健康检查宽限期
（`infra/ecs.tf`），滚动部署（先起新任务再停旧任务）时会短暂出现不健
康 target——所以「有不健康 target」连续 5 分钟才告警，「健康 target
少于 1」只容忍 2 分钟、缺数据按 breaching 处理。

### 告警 `alb-5xx-ratio`

5xx 占请求量的比例连续两轮（各 5 分钟）超过阈值
`alb_5xx_ratio_threshold`（默认 0.05）时告警。5xx 合并了两路：ELB 5xx
是 ALB 层面的问题（没有可用 target、请求超时），target 5xx 是应用报
错；没有 5xx 时指标没有数据点、没有流量时按 0 处理，都不误报。低流量
下比例会放大（2 个请求 1 个 5xx 就是 50%），这是有意不设最小请求数门
槛的取舍；全部 target 不健康时 ALB 会 fail open 放行请求，这条告警会
和下面的健康告警一起响。
第一步处理：看 Web 日志组里的错误，先区分 5xx 来自哪一路——ELB 5xx
对应没有可用 target 或超时，接着查下面两条健康告警与 ECS 服务事件；
target 5xx 对应应用报错，按日志里的异常栈定位处理。

### 告警 `alb-unhealthy-hosts`

target 组里出现了不健康 target，连续 5 分钟没恢复（容忍滚动部署的短
暂不健康）。只有个别 target 不健康多半是那一个任务的问题；所有 target
一起不健康会接着触发下一条。
第一步处理：先查库。`/healthz`（`app/routes/healthz.ts`）只有在连不上
库、或读 system_state 超过 2 秒（迁移锁表）时才返回 503，调度推进滞后
不会 503——库挂了时所有 target 会一起不健康。看 Web 日志里的
`[healthz]` 失败行、RDS 状态、是否正在迁移，再查 ECS 服务事件和单个
任务。

### 告警 `alb-no-healthy-hosts`

健康 target 少于 1，连续 2 分钟、缺数据也按告警处理——所有 Web 任务
都不可用，公网请求会拿到 5xx。
第一步处理：同上先查库和 Web 日志里的 `[healthz]` 失败行；库正常的话
看 ECS 服务事件——是不是部署卡住（新任务没通过健康检查）或任务数掉
到 0，必要时回滚最近的部署。

## RDS 告警（#1743）

数据库（RDS PostgreSQL，`infra/rds.tf`）的存储、CPU、连接数告警在
`infra/monitoring-rds.tf`，走与 ops-alert 同一个 SNS 主题发邮件，触发与
恢复各发一封；订阅与确认邮件见[「运维告警（ops-alert）」](#运维告警ops-alert)
一节，这里不重复。全部告警的索引见[「告警总表」](#告警总表)。
三条告警缺数据都按 missing（不算违规）处理：实例停了、删了这三条不会
响，那种「整站不可用」的情况由 ALB 的两条健康告警兜住。

### 告警 `rds-free-storage-low`

剩余存储（FreeStorageSpace）低于初始分配存储的 20%（按
`db_allocated_storage` 折成字节）。存储开了自动扩容
（`max_allocated_storage`），但要等剩余不足 10% 才触发扩容，这条 20%
的告警会先响，留出人工介入的时间；阈值按初始分配算，实际分配涨了阈值
不跟着漂。
第一步处理：看 CloudWatch 里 FreeStorageSpace 的增长趋势——平缓下降是
数据量在涨，接近 `db_max_allocated_storage`（默认 100 GiB）上限就提前
人工扩容或清理；骤降、反复波动多半是日志或临时表膨胀，到库里查大表、
长事务与膨胀的索引。

### 告警 `rds-cpu-high`

CPU 平均使用率连续 3 轮（各 5 分钟，共 15 分钟）高于 80%。短尖峰
（备份、迁移、一次性批量任务）不告警，持续高负载才响。
第一步处理：看 RDS 的 Performance Insights（或开慢查询日志）定位吃
CPU 的查询——缺索引、全表扫描、长事务堆积；负载确实来自业务增长就升
实例规格（换 `db_instance_class` 记得同步 `monitoring-rds.tf` 里连接数
告警的 max_connections 登记表）。

### 告警 `rds-connections-high`

连接数（DatabaseConnections）高于 max_connections 的 80%。没建参数组，
max_connections 是 PG 默认公式 `LEAST(DBInstanceClassMemory/9531392, 5000)`，
但 DBInstanceClassMemory 是扣掉操作系统与 RDS 管理进程后的内存，小规格
扣得多，不能拿标称内存代入（`db.t4g.micro` 代标称 1 GiB 算出 112，实际
约 79）。所以 `monitoring-rds.tf` 直接按规格登记 max_connections 再打
八折：micro 79（推算，阈值 63）、small 191、medium 402（同内存档 t3 的
第三方实测）。
上线后第一件事：连上实例跑 `SHOW max_connections;`，与登记值不同就把
实测值回填进 `rds_max_connections` 再 apply。
第一步处理：数一下连接从哪来——Web 每个任务的 pg Pool 上限
`PG_POOL_MAX`（默认 10）×任务数，加上调度进程与 oneoff 任务的连接，与
max_connections 核对（算式见「Worker 抢单列表 SSE」的
「pg 连接池容量估算」）；连接确实快耗尽就调小 `PG_POOL_MAX`、缩任务数
或升实例规格，升规格要同步登记表。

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
在开发和生产都暂不可用（Stripe 适配器不支持补扣）。三个变量从哪里
取得、注入哪条 secret，见[「上线配置（#1422）」](#上线配置1422)。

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

## 退款派发告警（#863）

账本里退给 Requester 的分录（从 `SECURED:<jobId>` 或 `FEE` 转入
`REQUESTER:`，下面叫退款分录）不在业务请求里退：调度进程每轮
`advanceToNow` 时由退款派发规则（`app/core/refund-dispatch.ts`）逐条调
Stripe，原路退回该 Job 的 PaymentIntent（ADR 0010）。七条 `refund …` 告警
都是这个规则用 `console.error` 打的，落在**调度进程**的 stderr：每轮
（默认 60 秒，另有 `job_opened` NOTIFY 触发的轮次，见「定时推进调度进程
（#560）」）都可能打，行首是 `refund `，不带 `[advance]` 前缀。先记住下面
几条口径（#863 决定 1B、2A）：

- **幂等键是分录 id**，同一个 id 还写进 Stripe 退款的
  `metadata.ledgerEntryId`：一条分录最多发一次。Stripe 的幂等键只存
  24 小时。走拆分路径的分录（见下一条）按资金来源拆着退（ADR 0018、
  #2087），每个来源一笔退款，幂等键是「分录 id:PaymentIntent id」，
  metadata 同样带 `ledgerEntryId`：一条分录在每个 PaymentIntent 上最多
  发一次。
- **路径按分录定，不按 Job 定**：分录产生时（`ledger_entries.at` 之前）
  这单已经有生效的 Top-up（`top_ups.status = 'applied'`、
  `payment_intent_id` 非空、`updated_at` 不晚于分录的 `at`），这条分录走
  拆分路径；否则走原路径，哪怕这单后来有了 Top-up。**不能拿有没有
  `gateway_refund_parts` 来判断**：拆分路径的第一笔就没落下记录时，这条
  分录一行 parts 都没有。判断用下面的查询，返回一行就是拆分路径：

  ```sql
  SELECT 1
  FROM ledger_entries e
  JOIN top_ups t ON t.job_id = e.job_id
  WHERE e.id = '<entryId>'
    AND t.status = 'applied'
    AND t.payment_intent_id IS NOT NULL
    AND t.updated_at <= e.at
  LIMIT 1;
  ```

- **已退金额**分两条路径算：
  - 原路径：只算 `gateway_refunds` 里这个
    PaymentIntent 的**未作废**记录（`voided_at IS NULL`，`amount` 之和）。
    可退余额 = PaymentIntent 实收
    （`job_payments` 的 price + fee）− 已退金额 − 本轮前面分录刚退的；
    分录比余额多的只退余额。
  - 拆分路径：拆出来的每笔退款只写 `gateway_refund_parts`，
    不写 `gateway_refunds`。每个来源的可退余额 = 这笔来源的实收 − 已退
    （这个 PaymentIntent 在 `gateway_refunds` 与 `gateway_refund_parts`
    两张表里**未作废**记录的合计）− 本轮已退。
  - 两条路径的「已退」都再按 `gateway_refund_events`（webhook 收到的
    Stripe 退款事件，#2130）调整（#2129）：加上网关外退款（`origin` 为
    `external`、没失败、退款号不在两张退款表未作废记录的 `reference`
    里），减去
    两张表里已记录（未作废的）、后来失败或被取消的退款。失败的那笔回到可退余额，
    但它那条分录**不会自动重发**，见 ops-alert 的
    [「告警 `[ops-alert] refund-failed`」](#告警-ops-alert-refund-failed)。
- **分录有了记录就不再派发**：`gateway_refunds`（已退）每条分录最多一行
  未作废的记录（`voided_at IS NULL` 上的部分唯一索引，作废行不算），
  `gateway_refund_shortfalls`（退不出去的差额，终止状态）以分录 id 为
  主键，分录有未作废的退款或有差额记录，规则就跳过、不再打日志。
  `gateway_refund_parts` 每个（分录 id + PaymentIntent id）最多一行未作废
  的记录：同一条分录未作废 parts 的合计大于等于分录金额才算整条已处理；只拆了一部分的，下一
  轮会接着拆没退过的来源。三张表都没有页面入口，要看记录只能查库。
- **日志不带金额**：只有分录 id、Job id、PaymentIntent id（下文记作
  entry、job、paymentIntent），错误只写错误名（`error.name`）。Stripe SDK
  的错误类不设 `name`，Stripe 拒绝或调用出错时日志末尾只是 `Error`，看不出
  具体原因，要到 Stripe 后台按 PaymentIntent 查请求日志；网关适配器自己抛
  的 `RefundAlreadyCompletedError` 有专门的名字；数据库这一侧的错误按驱动
  的错误名显示，也可能同样是 `Error`。
- 没有付款记录、或还没拿到 PaymentIntent id 的退款分录每轮静默跳过，
  不告警、不落记录。Guarantee 赔付分录（`GUARANTEE` → `REQUESTER:`）
  由平台自有资金出资，不在这个 PaymentIntent 上，不在派发范围内。

### 告警 `refund dispatch failed`

这条分录本轮**没有退出去**，也没有落任何记录。查付款记录时抛错、Stripe
拒绝或调用出错（超时、限流）、可退余额为 0 时差额记录没写成，打的都是
这一行：

```
refund dispatch failed for entry <entryId> (job <jobId>, paymentIntent <paymentIntentId>): <错误名>
```

- **之后的行为**：幂等键不变（原路径是分录 id，拆分路径是「分录 id:
  PaymentIntent id」；只有平台余额不足是例外，见最后一条），接下来怎么
  走按错误分：
  - Stripe 调用出错（超时、限流这类可重试的错误，#3635）：按指数退避
    重试。第一次失败后等 10 秒，之后每次翻倍，单次间隔最长 1 小时；到点
    之前整个 Job 的退款分录都不进待派发——不调网关、不打日志，也不占每轮
    的名额，所以这条日志每次真正调 Stripe 失败才多一行。退避状态存在
    `refund_dispatch_attempts`（按分录一行），派发成功后清掉（按资金
    来源拆着退的分录整条退完才清）。
  - 累计失败满 15 次（首次失败后约 6.4 小时）仍然失败：不再重试。先按
    PaymentIntent 向 Stripe 核对，只认 metadata 带这条分录 id 的
    succeeded / pending 退款。查到了，照常补落那笔退款，不算失败；查不到，
    钱没退出去，转成失败——落一条合成号的记录和 platform/failed 事件，
    进运营 Refunds 页，并打上面「告警 `[ops-alert] refund-failed`」
    （退款号以 `retry_exhausted_` 开头）。核对这一步自己抛错的，这一轮
    什么都不落，只多打一行
    `refund retry exhausted reconcile failed for entry <entryId> (job <jobId>, paymentIntent <paymentIntentId>): <错误名>`，
    一小时后再调一次 Stripe，调得通了才核对。
  - Stripe 调用抛错时钱可能其实已经退出去、已退金额不确定，所以本轮
    同一 PaymentIntent 剩下的分录直接跳过——不调网关、不打日志，每个
    PaymentIntent 每轮只有这一行。
  - 平台余额不足（Stripe 回 `balance_insufficient`，#3776）也按可重试
    处理：走上面的指数退避与超限转失败；另外在第一次遇到时打一条
    [「告警 `[ops-alert] refund-balance-insufficient`」](#告警-ops-alert-refund-balance-insufficient)。
    这一种是「幂等键不变」的例外：Stripe 会把同一个键答过的 400 缓存起
    来，用原键重试只会拿回同一个错误，所以每答一次余额不足就换一把键
    （原键后加 `:b<n>`，作废后缀保留）。充值后下一次退避到点（最长 1 小
    时）用新键自动重试成功，不用手工重派。
- **字段**：`entry` 是分录 id，`job` 是 Job id，`paymentIntent` 是
  PaymentIntent id，冒号后面是错误名。只有查付款记录这一步就抛错时拿不到
  PaymentIntent id，这时没有 `, paymentIntent …` 这一段。
- **处理**：
  - 只出现一两行就停：偶发失败（超时、限流）或调度进程重启，下一次
    重试已经成功，不用处理。
  - 同一条 entry 反复出现（间隔越拉越长）：满 15 次之前规则自己会重试，
    但满 15 次就转失败、进运营 Refunds 页，所以要人工看。Stripe 上这个
    PaymentIntent 已经有退款的，其中一笔的 `metadata.ledgerEntryId` 等于
    entry 的，是下面「幂等键过期后重放」；都对不上的，是「已知对账缺口」
    第 1 条。Stripe 上没有退款的，按错误名查 Stripe 侧的原因，修好后
    到点自动重试，不用补记录。

### 告警 `refund succeeded but record failed`

Stripe 已经受理退款，**钱已经退出**，只是记录没落下（原路径落
`gateway_refunds`，按资金来源拆的落 `gateway_refund_parts`，两条路径打的
是同一行告警）：

```
refund succeeded but record failed for entry <entryId> (job <jobId>, paymentIntent <paymentIntentId>, reference <Stripe 退款 id>): <错误名>
```

- **之后的行为**：不往外抛。下一轮同一条分录用同一个幂等键重放，Stripe
  原样返回那一笔退款（不会重复退），规则借这次重放补落记录，补上之后告警
  就停。本轮同一 PaymentIntent 剩下的分录同样跳过，不调网关、不打日志。
- **字段**：比 `refund dispatch failed` 多一个 `reference`——Stripe 的退款
  id，拿它可以直接在 Stripe 后台找到这笔退款。
- **处理**：
  - **不要再在 Stripe 后台手工退一笔**来「补上这笔退款」：钱已经退出去了，
    再退就是真的重复退款。正确做法只有两种：等下一轮重放自己补落记录
    （默认，多数情况一轮就好）；或由财务 Operator 在运营端把告警里的
    `reference` 退款号登记到这条分录上（Job 详情页的「登记网关外退款」
    入口，`/operator/jobs/<jobId>/refunds`，#2094）——登记直接写记录并
    留审计（原路径写 `gateway_refunds`，拆分路径写 `gateway_refund_parts`）：
    原路径登完整条分录就不再派发；拆分路径按 PaymentIntent 逐笔登记，
    登过的来源不再重发，剩下的来源由派发规则接着退。
    重放眼看要拖过 24 小时的，更要先把退款号登记上，把这条分录标成已
    处理：过期后的重放要靠「幂等键过期后重放」一节的网关核对自动收尾，
    核对对不上（比如期间有人手工退款）就写差额、告警交人工，不如提前
    登记省事。拆分路径的分录也在登记列表里（带「已登记 / 剩余金额」），
    按 PaymentIntent 逐笔登记，分录金额全部登满才从列表消失；每笔应登
    金额的口径见下面人工对账一段。
  - 只出现一轮：下一轮已经补上，不用处理。查库确认：

    ```sql
    SELECT ledger_entry_id, job_id, payment_intent_id, amount, reference, created_at
    FROM gateway_refunds
    WHERE payment_intent_id = '<paymentIntentId>' AND voided_at IS NULL;
    ```

  - 同一条 entry 连续多轮出现：记录一直落不下，按错误名查库这边的原因，
    不要等它自己好。重放拖过第一次退款后的 24 小时，幂等键过期，下一次
    重放 Stripe 会当成新请求，**真的再退一次**。
  - 恢复后（拖过了 24 小时的尤其要做）人工对账：在 Stripe 后台打开这个
    PaymentIntent 的退款列表，逐笔看 `metadata.ledgerEntryId`，和上面查到
    的 `gateway_refunds` 对照。先按本节开头「路径按分录定」的查询判断这条
    entry 走哪条路径（不能看有没有 parts）。走拆分路径的，对照的是
    `gateway_refund_parts`（同一语句把表名换成它、条件换成
    `ledger_entry_id = '<entryId>'`），Stripe 上有、表里没有的那笔走
    登记入口补上（步骤与口径见下面「Stripe 上有、表里没有」一条），
    **不能**补 `gateway_refunds`，
    也不能用 `db:refund-backfill`（命令会拒绝）：补进 `gateway_refunds`
    后规则把整条分录当已处理，剩下没拆完的来源就再也不退了，也不会再记
    差额。下面几种情况按同样的办法和对应的表对照：
    - 每笔退款的 `metadata.ledgerEntryId` 在表里都有一条，`reference`
      等于那笔退款的 id：正常。
    - Stripe 上有、表里没有：记录没落下。由财务 Operator 走运营端的
      「登记网关外退款」入口补上（#2094）：打开运营端这张 Job 的详情页 →
      点「登记网关外退款」→ 选这条分录、填告警里的 `reference`（Stripe
      退款号，`re_…`）和原因 → 在确认框里核对分录、金额与退款号后确认。
      系统先向网关核对这笔退款——存在、已成功、退在这条分录的资金来源
      上、金额等于该登的金额——任一条不满足都拒绝登记、不写库。该登的
      金额按路径分两种：原路径要求退在首次付款的 PaymentIntent 上、
      金额与分录相等，通过后写 `gateway_refunds`；拆分路径要求退在这条
      分录的资金来源（首次付款或生效不晚于分录记账时间的 Top-up）上，
      每笔金额等于 min(登记时该笔付款还能退的金额, 分录剩余金额)，先登
      哪一笔会影响后一笔的应登金额，逐笔登记到分录金额登满，通过后写
      `gateway_refund_parts`。两种路径都留一条审计记录
      （`gateway_refund_registrations`）。补上的金额计入这个 PaymentIntent
      的已退金额，它后面的分录按扣掉之后的余额封顶。入口不收的情况
      见下一段。
    - 同一个 `metadata.ledgerEntryId` 对应两笔退款：重复退款，多退了一笔。
      表里只会有其中一笔，多退的钱怎么追回由人处理。

    入口被拒时按下面的原因先分清情况，多数不是「去手写 SQL」；确实要补
    记录而入口收不了的（比如分录已有差额记录，见第 1 条），才照旧手工补
    parts（`payment_intent_id` 填告警里的
    `paymentIntent`，即退款所在的那笔 PaymentIntent，不一定是首次付款的）：

    ```sql
    INSERT INTO gateway_refund_parts
      (ledger_entry_id, job_id, payment_intent_id, amount, reference, created_at)
    VALUES
      ('<entryId>', '<jobId>', '<paymentIntentId>', <amount>, '<Stripe 退款 id>', now());
    ```

    入口会拒的情况和对应的处理：

    1. 列表里选不到这条分录：它已有未作废的 `gateway_refunds` 或差额记录（有
       差额记录、确要补 part 的用上面的 SQL 手写，`refund-reconcile-mismatch`
       告警「第一步处理」和「已知对账缺口」第 1 条就是这么补）、或拆分
       路径已登满（不用再补）、或原路径分录上出现了 parts（脏数据，交
       负责人）、或分录属于别的 Job（去正确的 Job 登记）。
    2. 退款不在分录的资金来源上：原路径只认首次付款；拆分路径只认首次
       付款和生效不晚于分录记账时间的 Top-up——退在还没生效的 Top-up
       上时等它生效再登记。
    3. 金额不等于应登金额：拆分路径每笔应等于该笔付款当时还能退的金额
       与分录剩余金额中较小的那个；原路径不能超过分录金额，退款少于
       分录（部分退款）时登记页会出差额确认步骤，确认差额后照常登记
       （差额不会再自动退，#2334）。先在 Stripe 后台核对该笔退款实退的
       金额和该来源还能退的金额。拆分路径上钱确实已按另一个金额退掉、
       确属要补记的，用上面的 SQL 照实退金额手写 part（parts 合计不能
       超过分录金额）；原路径**不能**手写 part（原路径分录上有 parts 是
       脏数据，规则会挂起这条分录，见第 1 条），交负责人处理。拿不准的
       都交负责人。
    4. 这笔 PaymentIntent 在这条分录上已有 part、或退款号已在别的分录 /
       Job 上登记过：同一来源只记一次、退款号全平台只能登记一次。先
       核对是不是重复退款（见上一段「同一个 `metadata.ledgerEntryId`
       对应两笔退款」）或退款号抄错，拿不准的交负责人。
    5. 退款还没成功或已失败：等它成功再登记；失败的按
       「告警 `[ops-alert] refund-failed`」一节处理，不手写记录。

### 告警 `refund capped`

退款分录比 PaymentIntent 的可退余额多：只退了余额，没退出去的差额写进
`gateway_refund_shortfalls` 之后打这一行，**一条分录只打一次**：

```
refund capped for entry <entryId> (job <jobId>, paymentIntent <paymentIntentId>): shortfall recorded for manual handling
```

- **之后的行为**：差额是终止状态，不再重试——下一轮这条分录已经在两张表
  的并集里，不派发、不打日志。可退余额为 0 时也走这一支：不调网关、不写
  `gateway_refunds`，只写差额记录（`refunded_amount` 为 0）。
- **字段**：entry、job、paymentIntent，没有错误名，也不带金额。金额查库
  （单位都是分：`entry_amount` 是分录金额，含 Service Fee；
  `refunded_amount` 是这次实际退出去的；`shortfall` 是差额）：

  ```sql
  SELECT ledger_entry_id, job_id, payment_intent_id,
         entry_amount, refunded_amount, shortfall, created_at
  FROM gateway_refund_shortfalls
  WHERE payment_intent_id = '<paymentIntentId>';
  ```

- **处理**：差额不会自己退，也没有替你退差额的入口：登记入口（#2094）
  收的是网关上已经退出去的款——拆分路径按 PaymentIntent 逐笔登记
  parts、原路径一次登金额与分录相等的整单，首次付款上退款少于分录的
  部分退款可以在登记入口确认差额后登记（差额不会再自动退，#2334）
  ——而写差额记录后分录已不在待登记列表里，要人工决定怎么把这部分钱
  退给 Requester。原因分两类，动手前先分清：
  - PaymentIntent 的余额被 `gateway_refunds` 之外的退款占掉了：见下面
    「已知对账缺口」第 1 条，先确认钱是不是已经从 Stripe 退过了。
  - 加价、批准 Variation 的补扣走单独的 charge，钱不在这个 PaymentIntent
    上，取消、Dispute 时的退款分录会超出余额。这两个入口现在没开放（见
    上一节），按资金来源拆退款属于 #1491。

  处理完不要删差额记录：它就是「这条分录已处理」的标记，删了下一轮会
  重新派发、再写一条、再告警一次。

### 告警 `refund shortfall record failed`

分录只退了一部分、退款记录已经写成，但差额记录没写成：

```
refund shortfall record failed for entry <entryId> (job <jobId>, paymentIntent <paymentIntentId>): <错误名>
```

- **之后的行为**：不往外抛。下一轮这条分录已经有未作废的 `gateway_refunds`
  记录，规则直接跳过，差额记录不会再补，也不会再告警——这一行日志是差额唯一的
  痕迹。
- **字段**：entry、job、paymentIntent 和错误名。一分没退时差额记录写不成
  不走这一行：错误直接抛出，按 `refund dispatch failed` 告警，下一轮重试。
- **处理**：差额只能人工补。按日志里的 entry 补一条差额记录，分录金额取
  `ledger_entries.amount`、实际退款金额取 `gateway_refunds.amount`：

  ```sql
  INSERT INTO gateway_refund_shortfalls
    (ledger_entry_id, job_id, payment_intent_id,
     entry_amount, refunded_amount, shortfall, created_at)
  SELECT r.ledger_entry_id, r.job_id, r.payment_intent_id,
         l.amount, r.amount, l.amount - r.amount, now()
  FROM gateway_refunds r
  JOIN ledger_entries l ON l.id = r.ledger_entry_id
  WHERE r.ledger_entry_id = '<entryId>' AND r.voided_at IS NULL;
  ```

  补完之后这条分录照样不再派发，差额按 `refund capped` 的办法人工处理。

### 告警 `refund part record mismatch`

拆分路径（按 PaymentIntent 逐笔退）上，Stripe 退款成功后写
`gateway_refund_parts` 时，库里已经有同一分录、同一 PaymentIntent 的
记录，而且金额或参考号和这次发出去的不一样时打（#2088）：

```
refund part record mismatch for entry <entryId> (paymentIntent <paymentIntentId>): recorded amount or reference differs from the dispatched refund
```

- **字段**：只带分录 id 和 PaymentIntent id，不带金额和参考号，要靠这两个
  id 去库里查。
- **含义**：库里的记录和网关对不上，常见原因是脏数据或并发写。告警
  **不改变派发**：已有那条记录照样算数，这一笔算作推进，不会触发
  `refund dispatch batch stalled`。
- **处理**：人工对账。按分录 id 和 PaymentIntent id 查
  `gateway_refund_parts` 里那一行的 `amount`、`reference`，到 Stripe 后台
  对照这个 PaymentIntent 下的退款记录，以 Stripe 为准；逐笔对照的办法照
  「`refund succeeded but record failed`」一节。

### 告警 `refund dispatch batch stalled`

一轮取满了派发上限（50 条，`REFUND_DISPATCH_BATCH_LIMIT`，
`app/core/refund-dispatch.ts`）却一条都没「推进」时打（#2202）。待派发
分录按 `ledger_entries.seq` 升序、每轮只取前 50 条派发（积压的留到下一
轮继续派）：排在前面的分录被持续挡住时，同一批里排在后面的退款本轮根本
没有机会被派，一直这样积下去。待派发分录取不满 50 条时，哪怕一条都没
推进也不打：

```
refund dispatch batch stalled for entry <entryId> (<n> entries this round): no entry advanced
```

- **字段**：`<n>` 是本轮取到的分录条数（取满上限才打，生产里恒为 50），
  entry 是本轮排在最前面的那条分录 id。只带这两个，不带金额、不带错误
  信息；哪条分录为什么被挡，要看同一轮的其他 `refund …` 行。告警本身
  **不改变派发行为**，stalled 期间每轮重复打——这正是要人工介入的信号。
- **什么算「推进」**：差额记录插入成功、幂等键过期后重放的网关核对补落
  记录成功、两条路径的退款记录落库成功，都算；`refund deferred`（见本
  节末）、`refund dispatch failed`、同一 PaymentIntent 失败后本轮剩下
  的分录跳过、「没有付款记录」的静默跳过、`refund succeeded but record
  failed`（钱已退、记录没落）都不算。有任意一条推进就不打。
- **查出卡住的分录**（只读）：和派发用同一个条件
  （`app/db/postgres-repository.ts` 的 `listPendingRefundEntries`），
  查出来的前 50 条就是告警里那一批，排最前的就是告警里的 entry；长期
  停在最前面的几条就是挡住整批的原因。金额单位是分：

  ```sql
  SELECT e.seq, e.id, e.job_id, e.amount, e.at
  FROM ledger_entries e
  WHERE e.job_id IS NOT NULL
    AND e.to_account LIKE 'REQUESTER:%'
    AND (e.from_account LIKE 'SECURED:%' OR e.from_account = 'FEE')
    AND NOT EXISTS (SELECT 1 FROM gateway_refunds r
                    WHERE r.ledger_entry_id = e.id AND r.voided_at IS NULL)
    AND NOT EXISTS (SELECT 1 FROM gateway_refund_shortfalls s
                    WHERE s.ledger_entry_id = e.id)
    AND coalesce((SELECT sum(p.amount) FROM gateway_refund_parts p
                  WHERE p.ledger_entry_id = e.id AND p.voided_at IS NULL), 0) < e.amount
    AND EXISTS (SELECT 1 FROM job_payments j
                WHERE j.job_id = e.job_id
                  AND j.payment_intent_id IS NOT NULL)
  ORDER BY e.seq
  LIMIT 50;
  ```

- **处理**：这条告警只说明「一批整体没推进」，不指出原因。逐条看被挡
  分录自己的告警行，按对应小节处理：Stripe 已受理、记录没落下的照
  「`refund succeeded but record failed`」一节补记录；差额记录没写成的
  照「`refund shortfall record failed`」一节补差额；Stripe 拒绝或调用
  出错的照「`refund dispatch failed`」一节查原因。
- **自动恢复**：分录有了未作废的 `gateway_refunds` 记录 /
  `gateway_refund_shortfalls` 差额记录
  （拆分路径的未作废 parts 合计满额也算，见本节开头「分录有了记录就不再
  派发」）就不再被上面的查询查出；下一轮只要有分录推进、或待派发分录
  取不满 50 条，告警自动消失，派发自动恢复，不用重启调度进程。
- **`refund deferred`**：被挡分录常见的一条，两种文案含义不同：
  - 分录已有 parts、本轮却没走拆分路径（要人工处理）：

    ```text
    refund deferred for entry <entryId> (paymentIntent <一个或多个 PaymentIntent id，逗号分隔>): entry already has refund parts, waiting for manual handling
    ```

    这条分录已有未作废的 `gateway_refund_parts`（拆分路径落下的），但按「路径按
    分录定」（见本节开头）本轮判到了原路径上。正常数据走不到这一支，是
    防御分支：改走原路径会把幂等键从「分录 id:PaymentIntent id」变回
    分录 id，网关侧会把同一条分录再退一次，所以规则整条跳过——不调
    网关、不落记录。要人工处理，逐笔对照的办法照「`refund succeeded
    but record failed`」一节。
  - 本轮已退金额不确定（不用处理，下一轮自动重试）：

    ```text
    refund deferred for entry <entryId> (paymentIntent <paymentIntentId>): refunded amount uncertain this round
    ```

    本轮这个 PaymentIntent 的已退金额不确定：同一轮里更前面的分录退款
    记录落库失败，本轮同一 PaymentIntent 剩下的分录就不调网关、差额也
    不记，下一轮按落库的记录重算、自动重试。更前面的分录是 Stripe 调用
    抛错时不打这一行（#3635）：可重试的错误已按指数退避重试，同一个
    Job 剩下的分录本轮静默跳过。uncertain 的口径见「告警
    `[ops-alert] refund-reconcile-mismatch`」一节。

### 幂等键过期后重放：规则自动向网关核对，对不上出 `refund-reconcile-mismatch` 告警（#1567、#2131）

「refund succeeded but record failed」拖过 24 小时没处理，幂等键过期，
下一轮的重放会被 Stripe 拒（`charge_already_refunded`），网关适配器把它
翻译成 `RefundAlreadyCompletedError`。规则不再把它当成「退款没发出」每轮
重试：向网关核对这个 PaymentIntent 实际已退的金额（`listRefunds`，列表
接口强一致，取 `succeeded` 与 `pending` 的合计），和账上口径（已落库的
已退金额 + 这次要退的金额）比对，三种结果：

- **对上了**（网关已退 = 账上已退 + 这次要退的）：钱确实都退出去了，
  当作本轮退完，把退款记录补上（原路径补 `gateway_refunds`、拆分路径补
  `gateway_refund_parts`）。`reference` 按下面的顺序取（#2221）：
  1. Stripe 上 `metadata.ledgerEntryId` 等于本分录的那笔自家退款 id；
  2. 否则合计里恰好有一笔金额相等的网关外退款时，用它的退款号——
     条件是状态 succeeded / pending、没带分录 id（不是规则退的那笔）、
     挂在本 PaymentIntent 上、金额等于这次要退的（封顶后）金额、退款号
     不是已有未作废落库记录的 reference（作废行不算；含 #2093 手工登记过的、本轮更前面的
     分录刚用掉的）、也没有作为网关外退款事件（`gateway_refund_events`
     origin=external）落过库——状态有效的已计入账上已退，不可能是凑出
     这次要退的那笔钱；已 failed 的取了会被当失败的落库退款减掉。两种
     都会让账上已退少算一笔（#2302 代理验收）；
  3. 自家退款没有、满足上述条件的网关外退款有 0 笔或多于 1 笔时，说不清
     是哪笔，记占位 `reconciled:<paymentIntentId>`。
  补上退款号的（第 2 种）之后同一笔退款以 `gateway_refund_events`
  （origin=external）到达时不会重复计，事件改 failed 也照常减回。
  占位的（第 3 种）有个口径偏差：那笔退款事后才以事件到达的话，账上
  已退会把它再计一次（报表偏高、后续分录可能被封顶写差额），事件改
  failed 也减不回；可退余额下限截到 0，不会多付。同一轮同一
  PaymentIntent 的多条分录先后核对时，退款号只被第一条用掉，后面的
  分录照旧记占位。下一轮起分录在已处理集合里，
  不再调网关、不再打日志。
- **对不上**（账上不知道的退款混了进来，比如漏掉了 webhook 的手工
  退款）：写一条差额记录终止这条分录（下一轮不再派发），并打下面的
  告警。差额记录的 `refunded_amount`：原路径是 0；拆分路径是这条分录
  之前各来源已退的合计（之前的 parts 加本轮已退的来源），和拆分路径
  其他差额同口径。差额记录挂的 PI：原路径是核对的那笔；拆分路径照
  #2088 挂首次付款的 PI（出问题的是 Top-up 来源也一样，Job 没有首次
  付款来源时退回挂出问题的来源 PI），出问题的来源 PI 由告警的
  `sourcePaymentIntentId` 带出，本轮 uncertain 也挡在它上面。
- **核对本身抛错**（网关故障、`refunded_amount` 为 0 的差额记录没
  写成）：退回 `refund dispatch failed` 的兜底、标记 uncertain，下一轮
  重试，不当成已核对完。

告警一行，只有分录 id、差额挂的 PI、出问题的来源 PI 和一个
`ownRefundFound` 标志（金额、错误信息不进日志，靠 id 查库对账；字段说明
见上面「告警 `[ops-alert] refund-reconcile-mismatch`」一节）：

```
[ops-alert] refund-reconcile-mismatch ledgerEntryId=<entryId> paymentIntentId=<shortfallPaymentIntentId> sourcePaymentIntentId=<sourcePaymentIntentId> ownRefundFound=<yes|no>
```

- **之后的行为**：同一分录只打一次——差额记录写成后分录就进了已处理
  集合，规则不再核对、不再告警。例外：拆分路径 `refunded_amount` 大于 0
  （之前的来源已经退过）时，差额记录写不成不会抛错（只打
  `refund shortfall record failed` 一行），告警照打、分录没进已处理集合，
  下一轮重放撞同一个错再核对一次、告警**每轮重复打**，直到差额记录写成
  （和拆分路径其他差额「写不成就每轮告警一次」同一口径）。
- **处理**：
  1. 拿告警里的 `sourcePaymentIntentId` 在 Stripe 后台逐笔看退款，和
     `gateway_refunds`、`gateway_refund_parts` 对照（查询见
     `refund succeeded but record failed` 一节，拆分的把表名换成
     `gateway_refund_parts` 再查一遍），加上 `gateway_refund_events`
     （webhook 收到的表外退款）。
  2. Stripe 上有一笔 `metadata.ledgerEntryId` 等于告警里 entry 的退款
     （有效状态的这种退款就是告警 `ownRefundFound=yes`）、
     表里却没有记录：这是规则第一次退的那笔、记录一直没落上（差额记录
     按「这一笔没退」终止了，其实钱已退：原路径差额记录里的
     `refunded_amount` 是 0；拆分路径是这条分录之前各来源已退的合计，
     不含这笔）。按
     下面的办法手工补记录。这时分录已经有差额记录，运营端「登记网关外
     退款」入口不收（待登记列表只列 `gateway_refunds`、
     `gateway_refund_parts`、`gateway_refund_shortfalls` 三张表都还没有
     记录的分录——前两张按未作废行算，作废行不算），只能直接写库：整单退的补 `gateway_refunds`，`amount`
     （单位是分）和 `reference` 照 Stripe 上那笔退款填，`payment_intent_id`
     填告警的 `sourcePaymentIntentId`（原路径和 `paymentIntentId` 相同）：

     ```sql
     INSERT INTO gateway_refunds
       (ledger_entry_id, job_id, payment_intent_id, amount, reference, created_at)
     VALUES
       ('<entryId>', '<jobId>', '<sourcePaymentIntentId>', <amount>, '<Stripe 退款 id>', now());
     ```

     部分来源的补 `gateway_refund_parts`（SQL 见
     `refund succeeded but record failed` 一节）。补上后下一轮
     告警停止；这条分录到底算退够没退够，用差额记录里的
     `refunded_amount` 加上补的金额去和分录金额（`entry_amount`）比，
     缺的部分照 `refund capped` 的办法处理。
  3. Stripe 上的退款和账上怎么都对不上（表外退款凑出来的合计）：人工
     判断这条分录实际退到了多少。确实没退够、钱还该继续退的，写一条
     差额记录把分录标成已处理（SQL 同 `refund shortfall record failed`
     一节，`refunded_amount` 照实际退到的填），缺的部分由人决定怎么退
     （线下退款或另起分录）；该退的已经退了的按上一条补退款记录。
  4. 这条告警只在对不上时打。只反复出现 `refund dispatch failed`（核对
     本身在抛错：`listRefunds` 网关故障、`refunded_amount` 为 0 的差额
     记录没写成）而不见告警的，
     不用人工介入，等网关恢复后下一轮自动重试；核对成功后照常自动补落
     或告警。

### 已知对账缺口（#1547、#1556 验收后续）

自 #2130 起这两条由 webhook 自动处理：Stripe 的 `refund.created`、
`refund.updated`、`refund.failed` 事件写进 `gateway_refund_events`，网关
外退款自动计入已退金额，`refund.failed` 自动回扣并告警。**前提是 Stripe
控制台里这个 webhook endpoint 订阅了这三个事件**；上线前、或漏订期间
发生的退款仍然是下面的缺口，识别和人工处理照旧。按资金来源拆退款已落地
（ADR 0018，#2087），拆退在中途失败后怎么接着退的完整口径在 #2088。

**1. 网关外退款：webhook 自动记录。** Stripe 后台手工退款、
`refundFailedJobPayment` 的自动全额退款（Job 付款失败后钱又到账时，由
Webhook 原路全额退回，幂等键 `pf-refund:<jobId>`，没有分录、两张退款表
里都不记录）不在 `gateway_refunds` 与 `gateway_refund_parts` 里。webhook
收到它们的退款事件时按 `origin=external` 写进 `gateway_refund_events`
（退款 metadata 没有 `ledgerEntryId` 的都算网关外），计入已退金额，同一
PaymentIntent 后面的退款分录按真实余额封顶，差额走 `refund capped`。
没收到事件的（漏订事件、上线前的退款），规则算出的可退余额仍比 Stripe
实际能退的多：同一 PaymentIntent 后面还有退款分录时，网关会按超额拒绝，
表现为 `refund dispatch failed`（#3635 起按指数退避重试，累计 15 次仍
失败就转失败、打 `refund-failed` 告警，退款号以 `retry_exhausted_` 开头）；
已经被全额退过的那条走的是
「幂等键过期后重放」的网关核对，对不上时出一条 `refund-reconcile-mismatch`
告警并写差额终止。下面的识别与处理针对还没转失败、还在重试的情况；
先按退款号查一下 `gateway_refund_events`，有行说明事件已收到、已计入。

- **识别**：
  - 调度进程日志里同一条 entry 一行 `refund dispatch failed`（间隔从
    10 秒起逐次翻倍，最长 1 小时），
    Stripe 后台上这个 PaymentIntent 已经有退款。错误名：只退了一部分时
    Stripe 按超额拒绝，日志末尾只是 `Error`（Stripe SDK 的错误类不设
    `name`），在 Stripe 后台的请求日志里能看到被拒的退款请求；已经被
    全额退过时的核对见「幂等键过期后重放」一节，不再按
    `RefundAlreadyCompletedError` 每轮重试。
  - 在 Stripe 后台逐笔看这个 PaymentIntent 的退款，和 `gateway_refunds`
    加 `gateway_refund_parts` 对照（查询见 `refund succeeded but record failed`
    一节，同一语句把表名换成 `gateway_refund_parts` 再查一遍）：Stripe
    上有、两张表里都没有的就是表外退款。
  - 表外退款再分两种。metadata 里没有 `ledgerEntryId`、Web 实例的日志里
    搜得到下面这行的，是 `refundFailedJobPayment` 的自动全额退款：

    ```
    [ops-alert] payment-failed-refunded jobId=<jobId> intentId=<paymentIntentId> reference=<Stripe 退款 id>
    ```

    幂等键过期后网关答「已全额退款」时，这一行的 `reference=already-refunded`。
    这笔钱从没入账、没有分录可挂，表里本来就不会有它，不用补记录。搜不到
    这一行的表外退款是 Stripe 后台手工退款。
- **处理**：先在 Stripe 后台确认这个 PaymentIntent 实际还能退多少，再对
  退不出去的分录二选一（写完下一轮起告警停止）：
  - 那笔表外退款退的就是这条分录的钱（金额对得上，钱已经回到 Requester
    的付款方式）：由财务 Operator 走运营端「登记网关外退款」入口补上
    （步骤见 `refund succeeded but record failed` 一节，#2094）：入口会
    拿退款号向网关核对——存在、已成功、退在这条分录的资金来源上、金额
    等于该登的金额（原路径：首次付款、金额与分录相等；拆分路径：金额
    等于 min(该笔付款当时还能退的金额, 分录剩余金额)）——通过后按路径
    写 `gateway_refunds` 或 `gateway_refund_parts` 并留审计记录。补上后
    它计入已退金额，同一 PaymentIntent 剩下的分录按真实余额封顶。入口
    不收的（金额对不上应登金额等）按 `refund succeeded but record failed`
    一节「入口会拒的情况」处理。
  - 表外退款和这条分录对不上，或者这笔钱该退给 Requester 却还没退：写
    一条差额记录，把分录标成终止状态，差额按 `refund capped` 的办法人工
    处理。这样补不上已退金额，同一 PaymentIntent 后面还有分录的话，下一轮
    会轮到下一条报，要逐条处理：

    ```sql
    INSERT INTO gateway_refund_shortfalls
      (ledger_entry_id, job_id, payment_intent_id,
       entry_amount, refunded_amount, shortfall, created_at)
    SELECT id, job_id, '<paymentIntentId>', amount, 0, amount, now()
    FROM ledger_entries
    WHERE id = '<entryId>';
    ```

**2. Stripe 异步的 `refund.failed`：webhook 自动回扣并告警。** 规则只要
Stripe 受理退款（`refunds.create` 返回）就写 `gateway_refunds`；退款之后
在 Stripe 侧异步失败时，webhook 收到 `refund.failed`（或状态为 failed /
canceled 的 `refund.updated`），把状态写进 `gateway_refund_events`，已退
金额回扣，并打一行
[`[ops-alert] refund-failed`](#告警-ops-alert-refund-failed)。不自动重试：
钱还在平台账户里，Requester 没收到，要人处理。没收到事件的（漏订事件、
上线前的退款）仍然没有告警、不回扣：

- **识别**：收到告警的，告警行里就有退款号。没收到事件的只能靠人工
  对账：在 Stripe 后台按 `reference` 核对 `gateway_refunds` 里的每一笔，
  退款状态是 failed 的就是这类（按 `metadata.ledgerEntryId` 也能反查到
  分录）。
- **处理**：由人决定怎么补退，系统里没有入口（登记入口只收已成功的
  退款，`refund.failed` 暂不支持，见 #2096）。要让规则重发这条
  分录，等首次退款满 24 小时（作废入口的冷静期，#2276 Q2）之后，在
  登记页对该分录点「作废并重新派发」：重派的幂等键带上作废次数后缀
  （REF-039，#3697），Stripe 当成新请求真正重退，不依赖幂等键过期；
  不删 `gateway_refunds` 行，前提与后果见
  [「作废并重新派发」](#作废并重新派发)。

### 补付已退满但仍是 applied（UAT 存量修复，#3782）

补付（`top_ups`）的钱在 Stripe 上已经退满，状态却还停在 `applied`。
#3781（退款派发）和 #3782（退款 webhook）起，退款退满会把补付自动标成
`refunded`、写上 `refund_reference`；在这两条路径上线之前已经退满的行
不会再被碰到了，要照下面的 SQL 人工补一次。

**只在 UAT 跑。** 生产还没有首发、没有存量数据，上线时就带着这两条
自动路径，生产上不需要、也不要执行这一段。

**口径**（和 webhook 标 refunded 前的判定 `settledTopUpRefund` 一致，
`app/core/refund-ledger.ts`；#3952）：

- 已退 = 没作废的落库退款记录（`gateway_refunds`、`gateway_refund_parts`）
  里网关状态为空或 `succeeded` 的金额，加上网关外（Stripe 后台手工退）、
  `succeeded`、没登记的退款事件（`gateway_refund_events`）。
- `failed` / `canceled` 的退款不计金额。
- 这笔 PaymentIntent 上还有在途退款的**不列**：落库记录的最新状态是
  `pending` / `requires_action`，或者没登记的网关外退款事件还在
  `pending` / `requires_action`。等它 `succeeded` 之后 webhook 会自己标，
  不用管。
- **和代码只有一处不同**：没有网关事件的未作废记录，这里仍按已退算。
  代码把这种记录当作在途、不标（#3981 起；在那之前代码也按已退算）。
  这里保留，是为了能把事件没落库、因此漏标的存量补上。所以**执行修复
  前先到 Stripe 后台逐行核对**：预检的 `no_event_refunded` 是这一行里
  没有网关事件佐证的金额，大于 0 的行尤其要确认这笔 PaymentIntent 上的
  钱确实已经退回；没退回的不要修，按
  [「作废并重新派发」](#作废并重新派发) 处理。
- `refund_reference` 取这笔 PaymentIntent 上最新一条 `succeeded` 退款的
  退款号；一条事件都没有时，取计入已退的落库记录里最新一条（按
  `created_at`）的退款号。

**1. 预检（只读）。** 列出「已退满但仍是 applied」的补付。逐行到 Stripe
后台确认这笔 PaymentIntent 上的钱确实已经退回，`no_event_refunded` 大于
0 的行尤其要核对（见上面「口径」）。

```sql
WITH recorded AS (
  -- 落库的退款记录（没作废的），带上这笔退款的最新网关状态（没有事件时为空）
  SELECT r.payment_intent_id, r.reference, r.amount, r.created_at, e.status
  FROM (
    SELECT payment_intent_id, reference, amount, created_at
    FROM gateway_refunds
    WHERE voided_at IS NULL
    UNION ALL
    SELECT payment_intent_id, reference, amount, created_at
    FROM gateway_refund_parts
    WHERE voided_at IS NULL
  ) r
  LEFT JOIN gateway_refund_events e ON e.refund_id = r.reference
),
settled AS (
  -- 落库记录：网关状态为空（见「口径」里和代码的不同）或 succeeded 的
  SELECT payment_intent_id, amount
  FROM recorded
  WHERE status IS NULL OR status = 'succeeded'
  UNION ALL
  -- 网关外（Stripe 后台手工退）、已成功、没登记的退款事件
  SELECT e.payment_intent_id, e.amount
  FROM gateway_refund_events e
  WHERE e.status = 'succeeded'
    AND e.origin = 'external'
    AND NOT EXISTS (SELECT 1 FROM recorded r WHERE r.reference = e.refund_id)
),
unsettled AS (
  -- 还有在途退款的 PaymentIntent：落库记录的最新状态是 pending / requires_action
  SELECT payment_intent_id
  FROM recorded
  WHERE status IN ('pending', 'requires_action')
  UNION
  -- 或者没登记的网关外退款事件还在 pending / requires_action
  SELECT e.payment_intent_id
  FROM gateway_refund_events e
  WHERE e.origin = 'external'
    AND e.status IN ('pending', 'requires_action')
    AND NOT EXISTS (SELECT 1 FROM recorded r WHERE r.reference = e.refund_id)
),
settled_by_intent AS (
  SELECT payment_intent_id, sum(amount) AS refunded
  FROM settled
  GROUP BY payment_intent_id
)
SELECT t.id,
       t.job_id,
       t.payment_intent_id,
       (t.amount + t.fee + COALESCE(t.payment_fee, 0))::int AS charged,
       s.refunded::int AS refunded,
       -- 已退里没有网关事件佐证的金额：大于 0 的行执行前先到 Stripe 核对
       (
         SELECT COALESCE(sum(r.amount), 0)::int
         FROM recorded r
         WHERE r.payment_intent_id = t.payment_intent_id
           AND r.status IS NULL
       ) AS no_event_refunded,
       COALESCE(
         -- 最新一条 succeeded 退款的退款号
         (
           SELECT e.refund_id
           FROM gateway_refund_events e
           WHERE e.payment_intent_id = t.payment_intent_id AND e.status = 'succeeded'
           ORDER BY e.updated_at DESC, e.refund_id DESC
           LIMIT 1
         ),
         -- 一条事件都没有：计入已退的落库记录里最新一条的退款号
         (
           SELECT r.reference
           FROM recorded r
           WHERE r.payment_intent_id = t.payment_intent_id
             AND (r.status IS NULL OR r.status = 'succeeded')
           ORDER BY r.created_at DESC, r.reference DESC
           LIMIT 1
         )
       ) AS refund_reference,
       t.updated_at
FROM top_ups t
JOIN settled_by_intent s ON s.payment_intent_id = t.payment_intent_id
WHERE t.status = 'applied'
  AND t.applied_at IS NOT NULL
  AND s.refunded >= t.amount + t.fee + COALESCE(t.payment_fee, 0)
  AND t.payment_intent_id NOT IN (SELECT payment_intent_id FROM unsettled)
ORDER BY t.id;
```

**2. 修复。** 名单和预检是同一条查询：先把要改的行存进备份表
`top_ups_refunded_fix_3782`（普通表，断线也不会丢），再按名单改，用
`UPDATE … RETURNING` 把**实际改到的行**在备份表里记成 `fixed`。预检
之后已经被代码标掉的行由 `status = 'applied'` 挡住，不会重复改、也不会
记成 `fixed`。备份表已经存在时 `CREATE TABLE` 会报错、整个事务回滚：
那是上一轮的名单还没删（上一轮的修复确认无误就先做第 4 步再重跑，还
需要回滚的先做第 3 步）。

```sql
BEGIN;

CREATE TABLE top_ups_refunded_fix_3782 AS
  WITH recorded AS (
    -- 落库的退款记录（没作废的），带上这笔退款的最新网关状态（没有事件时为空）
    SELECT r.payment_intent_id, r.reference, r.amount, r.created_at, e.status
    FROM (
      SELECT payment_intent_id, reference, amount, created_at
      FROM gateway_refunds
      WHERE voided_at IS NULL
      UNION ALL
      SELECT payment_intent_id, reference, amount, created_at
      FROM gateway_refund_parts
      WHERE voided_at IS NULL
    ) r
    LEFT JOIN gateway_refund_events e ON e.refund_id = r.reference
  ),
  settled AS (
    -- 落库记录：网关状态为空（见「口径」里和代码的不同）或 succeeded 的
    SELECT payment_intent_id, amount
    FROM recorded
    WHERE status IS NULL OR status = 'succeeded'
    UNION ALL
    -- 网关外（Stripe 后台手工退）、已成功、没登记的退款事件
    SELECT e.payment_intent_id, e.amount
    FROM gateway_refund_events e
    WHERE e.status = 'succeeded'
      AND e.origin = 'external'
      AND NOT EXISTS (SELECT 1 FROM recorded r WHERE r.reference = e.refund_id)
  ),
  unsettled AS (
    -- 还有在途退款的 PaymentIntent：落库记录的最新状态是 pending / requires_action
    SELECT payment_intent_id
    FROM recorded
    WHERE status IN ('pending', 'requires_action')
    UNION
    -- 或者没登记的网关外退款事件还在 pending / requires_action
    SELECT e.payment_intent_id
    FROM gateway_refund_events e
    WHERE e.origin = 'external'
      AND e.status IN ('pending', 'requires_action')
      AND NOT EXISTS (SELECT 1 FROM recorded r WHERE r.reference = e.refund_id)
  ),
  settled_by_intent AS (
    SELECT payment_intent_id, sum(amount) AS refunded
    FROM settled
    GROUP BY payment_intent_id
  )
  SELECT t.id,
         t.job_id,
         t.payment_intent_id,
         (t.amount + t.fee + COALESCE(t.payment_fee, 0))::int AS charged,
         s.refunded::int AS refunded,
         -- 已退里没有网关事件佐证的金额：大于 0 的行执行前先到 Stripe 核对
         (
           SELECT COALESCE(sum(r.amount), 0)::int
           FROM recorded r
           WHERE r.payment_intent_id = t.payment_intent_id
             AND r.status IS NULL
         ) AS no_event_refunded,
         COALESCE(
           -- 最新一条 succeeded 退款的退款号
           (
             SELECT e.refund_id
             FROM gateway_refund_events e
             WHERE e.payment_intent_id = t.payment_intent_id AND e.status = 'succeeded'
             ORDER BY e.updated_at DESC, e.refund_id DESC
             LIMIT 1
           ),
           -- 一条事件都没有：计入已退的落库记录里最新一条的退款号
           (
             SELECT r.reference
             FROM recorded r
             WHERE r.payment_intent_id = t.payment_intent_id
               AND (r.status IS NULL OR r.status = 'succeeded')
             ORDER BY r.created_at DESC, r.reference DESC
             LIMIT 1
           )
         ) AS refund_reference,
         t.updated_at,
         -- 修复是不是真的改到了这一行（下面的 UPDATE … RETURNING 回写）
         false AS fixed
  FROM top_ups t
  JOIN settled_by_intent s ON s.payment_intent_id = t.payment_intent_id
  WHERE t.status = 'applied'
    AND t.applied_at IS NOT NULL
    AND s.refunded >= t.amount + t.fee + COALESCE(t.payment_fee, 0)
    AND t.payment_intent_id NOT IN (SELECT payment_intent_id FROM unsettled)
  ORDER BY t.id;

-- 实际改到的行在备份表里记成 fixed：回滚只还原这些
WITH changed AS (
  UPDATE top_ups t
  SET status = 'refunded',
      refund_reference = f.refund_reference,
      updated_at = now()
  FROM top_ups_refunded_fix_3782 f
  WHERE t.id = f.id
    AND t.status = 'applied'
    AND t.applied_at IS NOT NULL
  RETURNING t.id
)
UPDATE top_ups_refunded_fix_3782 f
SET fixed = true
FROM changed
WHERE f.id = changed.id;

-- 改到了哪些行：应该和预检结果一一对应（预检之后被代码标掉的不在内）
SELECT t.id, t.job_id, t.status, t.refund_reference, t.applied_at, t.updated_at
FROM top_ups t
JOIN top_ups_refunded_fix_3782 f ON f.id = t.id
WHERE f.fixed
ORDER BY t.id;

COMMIT;
```

**3. 回滚**（修复之后确认有问题时）。只还原备份表里记成 `fixed` 的行，
也就是修复实际改到的那些：改回 `applied`、清空 `refund_reference`、
恢复原来的 `updated_at`。预检之后被代码标掉的行不在其中；修复之后又被
代码动过的（已经撤回 `applied`，或退款凭据换成了别的退款号）也不碰。

```sql
BEGIN;

UPDATE top_ups t
SET status = 'applied',
    refund_reference = NULL,
    updated_at = f.updated_at
FROM top_ups_refunded_fix_3782 f
WHERE t.id = f.id
  AND f.fixed
  AND t.status = 'refunded'
  AND t.refund_reference IS NOT DISTINCT FROM f.refund_reference;

-- 应该回到修复前的样子
SELECT t.id, t.job_id, t.status, t.refund_reference, t.applied_at, t.updated_at
FROM top_ups t
JOIN top_ups_refunded_fix_3782 f ON f.id = t.id
WHERE f.fixed
ORDER BY t.id;

COMMIT;
```

**4. 删备份表。** 修复的结果确认无误、不再需要回滚时执行；回滚完之后
同样要执行。

```sql
DROP TABLE top_ups_refunded_fix_3782;
```

修复之后再跑一遍第 1 步的预检，应该查不到任何行。

## 地址补全配置（#441、#1358、#1360）

发布 Job 时输入地址的自动补全走 AddressFinder NZ（ADR 0011）。两个凭据
`ADDRESSFINDER_KEY` / `ADDRESSFINDER_SECRET` **开发和生产都必须配**（#1360，
ADR 0016）：缺任何一个都拒绝启动，报错只列变量名、不带值；没有「全不配就
关闭补全」的退路，发布页的补全恒开启。dev 用单独申请的 dev key，不用生产
的 key。判定在 `app/config/external-services.ts`，三个启动挂点（生产 Web、
vite dev、调度进程）都查。`.env.example` 有注释模板。凭据从哪里取得、
注入哪条 secret，见[「上线配置（#1422）」](#上线配置1422)。

- **缺凭据起不来**：启动日志里有
  `地址补全配置缺：ADDRESSFINDER_KEY。开发和生产都必须配 ADDRESSFINDER_KEY、ADDRESSFINDER_SECRET`
  这样的行（缺哪个点哪个）。排查：在配置源里补上缺的变量，再重启进程。
  调度进程（`npm run scheduler`）自己不查地址，但走同一个判定，同样要配。
- **上游请求失败**（超时、非 2xx，包括 key 无效或额度用完时上游的 4xx）：
  适配器不抛错，发布页停用补全、退回手动输入，Job 照常发布（ADR 0011
  「失败处理」）。这和「缺 key」是两回事：缺 key 启动就报错，走不到这里。
  排查：Requester 在发布页输入地址后候选一直是 0，就看
  `/requester/address-lookup` 的响应是不是 `{ status: "unavailable" }`，再核对
  key 是否有效、额度是否用完。
- **可选的上游地址 `ADDRESSFINDER_API_BASE`**（#1358）：把补全的 autocomplete /
  metadata 请求发到指定地址，只给本机的测试替身用（e2e 和 `npm run smoke:prod`
  就是这样指向进程内的桩，`scripts/external-api-stub.ts`）。必须是
  `https://主机[:端口]`，或本机的 `http://127.0.0.1[:端口]` /
  `http://localhost[:端口]`，不带路径、查询、片段和用户名。不配或留空用官方
  地址 `https://api.addressfinder.nz`，生产正常运行不要配。
- **`ADDRESSFINDER_API_BASE` 配了不合规的值**：开发和生产都拒绝启动，报错只写
  变量名 `ADDRESSFINDER_API_BASE` 和规则、不带值（启动时校验，和
  `STRIPE_API_BASE` 同一条规则；组装地址补全时用同一个函数再校验一次，给不
  经启动挂点的调用方兜底）。排查：在启动日志里搜 `ADDRESSFINDER_API_BASE`，
  在配置源里改成合规的地址或删掉，再重新部署或重启 Web 实例。
- **判定位置**：`app/config/api-base-url.ts`（`parseApiBaseUrl`），和上面
  `STRIPE_API_BASE` 是同一个函数、同一套规则；接线在
  `app/address/address-lookup.server.ts`。补全请求本身失败（上游超时、非 2xx）
  不走这里：适配器不抛错，发布页退回手动输入（ADR 0011）。

## 内容翻译配置（#805、#1359、#1361）

用户内容（Job 标题、描述、聊天消息等）展示时按阅读者的界面语言取译文，
上游是 Google Cloud Translation API。`GOOGLE_TRANSLATE_API_KEY` 开发和生产
都必须配（#1361，ADR 0016）：缺了（含只有空白）`npm run dev`、生产 Web
服务和调度进程都在启动时拒绝、点名变量，没有「不配就只显示原文」的退路。
Key 配了但调用失败（超时、非 2xx）是运行时容错，不是缺配置：页面显示
原文，打一条 console.error，格式是
`内容翻译失败，显示原文（<错误名> <状态码>）`（例如
`内容翻译失败，显示原文（TranslateError 403）`；状态码区分 Key 无效 403 /
超额 429 / 超时 timeout），失败的结果不写缓存，下次还会再试。Key 从哪里
取得见[「上线配置（#1422）」](#上线配置1422)。

- **缺 Key 起不来**：启动日志里有
  `翻译配置缺：GOOGLE_TRANSLATE_API_KEY。开发和生产都必须配 GOOGLE_TRANSLATE_API_KEY（GOOGLE_TRANSLATE_API_BASE 可选）`
  这样的行。排查：在配置源里补上变量再重启进程。dev 用单独申请、设了
  用量上限的 dev key，不用生产的 key（ADR 0016）。
- **可选的上游地址 `GOOGLE_TRANSLATE_API_BASE`**（#1359）：把翻译请求发到
  「这个地址 + `/language/translate/v2`」，只给本机的测试替身用（e2e 和
  `npm run smoke:prod` 就是这样指向进程内的桩，`scripts/external-api-stub.ts`）。
  规则和上面的 `ADDRESSFINDER_API_BASE` 完全一样：必须是 `https://主机[:端口]`，
  或本机的 `http://127.0.0.1[:端口]` / `http://localhost[:端口]`，不带路径、
  查询、片段和用户名；不配或留空用官方地址
  `https://translation.googleapis.com`，生产正常运行不要配。
- **配了不合规的值**：开发和生产都在启动时拒绝（启动判定查这个变量，
  #1361 起加），报错只写变量名 `GOOGLE_TRANSLATE_API_BASE` 和规则、不带值。
  排查：在启动日志里搜 `GOOGLE_TRANSLATE_API_BASE`，在配置源里改成合规的
  地址或删掉，再重新部署或重启 Web 实例。
- **判定位置**：`app/config/api-base-url.ts`（`parseApiBaseUrl`），和
  `STRIPE_API_BASE`、`ADDRESSFINDER_API_BASE` 是同一个函数、同一套规则；
  接线在 `app/translate/translator.server.ts`。

## 更新银行支行范围表（#1604）

Worker 收款银行账号的银行 / 支行号范围表内置在
`app/worker/nz-bank-branches.ts` 的 `NZ_BANK_BRANCH_RANGES`（ADR 0015，
父票 #1511）：键是两位银行代码，值是该银行支行号的闭区间 `[起, 止]`，
支行号按去掉前导 0 的整数写（`0001-0999` 写成 `[1, 999]`）。
`isRegisteredNzBankBranch` 用它判断规范形账号 `BB-bbbb-AAAAAAA-SSS` 的
银行 / 支行号是否在登记范围内，判定结果用在两处：「我的」页保存时挡住
不在范围内的账号（#1606），付款批次明细页标出库里已有的、不在范围内
的账号（#1605）。范围外的账号不会被改掉或删掉。

表是代码的一部分：不读配置、没有定时任务，更新就是改这个文件再发版，
没有线上操作步骤，登记表出了新版也不会自动跟着变。有 Worker 反馈真实
账号被挡、或财务在批次明细页看到标记，对过登记表确认是新启用的银行
或支行号段时，按下面换表。

**现在内置的是 IRD 区间并上登记表。** 底子是 IRD 公布的银行账号校验
规范里的支行区间（号段的粗分）；#1628 验收时下载了登记表 2026-11-27
版（csv，3295 行，全部在用），逐行核对，把不在 IRD 区间内的在册支行
（01-6150、02-2025..2055、03-5050、03-7355）和 IRD 区间里没有的银行
（04、05、10、88）补进表。所以登记表里每个在册支行都能通过；反过来
落在区间内不等于这个支行在册。当前用的是哪一份数据，以文件头注释为准。
下次更新时可以只做同样的核对：按下面的方法聚合登记表，把落在表外的
支行补进去，比整表替换改动小。

- **下载来源**：Payments NZ 的 Bank Branch Register，每月更新一次：
  https://www.paymentsnz.co.nz/resources/industry-registers/bank-branch-register/
  页面上标着的日期就是版本日期（2026-12-16 下载时是 27 November 2026）。同一
  页提供 xlsx / txt / csv 三种下载，取 txt 或 csv。
- **替换步骤**：
  - 聚合成区间：登记表每行是一个在册支行。按银行代码（账号前两位）
    分组，支行号去掉前导 0 当整数、从小到大排，连着的号码并成一个闭
    区间 `[起, 止]`，断开处另起一个。例：某家银行的支行号是 0001、
    0002、0003、0005、0100，写成 `[[1, 3], [5, 5], [100, 100]]`。
  - 写进表：把聚合结果写进 `NZ_BANK_BRANCH_RANGES`。键是带引号的两位
    银行代码；同一家银行的区间升序、互不重叠也不相邻（首尾相连的两个
    要并成一个，`[1, 3]` 和 `[4, 9]` 写成 `[1, 9]`）；一家银行一个在册
    支行都没有就删掉这个键。
  - 改测试：`app/worker/nz-bank-branches.test.ts` 把这一份数据写死了，
    连同表一起改。`REFERENCE_RANGES` 照新表再抄一份 `NN: NNNN-NNNN, …`
    （它是表的第二次独立转写，防手抄错位：测试把表渲染回这个写法逐字
    比对），用例名和注释里的出处一并改掉；
    `describe("isRegisteredNzBankBranch")` 里写死的区间内 / 区间外用例
    （如 `01-2000` 外、`38-0001` 外、「只查本银行的区间」那组）按新表
    逐个核对，判定变了的换成别的账号。
- **改版本日期**：改 `nz-bank-branches.ts` 文件头注释的「当前数据的实际
  来源」和「版本日期」：来源改成登记表，版本日期写登记表页面上的日期；
  「和登记表的差别」那一条随之删掉。
- **换完先核对判定**：测试、seed、契约测试和 e2e 固定用了一批账号，绝
  大多数是 `12-3456`，另有 `01-0001`、`03-0502`、`03-1234`、`06-0901`、
  `06-0902`；银行代码 99 不在表里，`99-8888`、`99-9999` 当范围外的样本。
  换成登记表数据后它们的判定可能变：变了就改测试账号，不要改表去迁就
  测试。
- **要跑的测试**：范围表自己的测试、恶意输入用例集和类型检查：

  ```sh
  npx vitest run app/worker/nz-bank-branches.test.ts app/test/malicious-inputs.test.ts
  npm run typecheck
  ```

  再跑调用方的测试（#1605、#1606 接入后才有，用下面这条找全，或者直接
  跑 `npm test`）：

  ```sh
  grep -rl "isRegisteredNzBankBranch" app --include="*.test.*"
  ```

## Worker 银行账号加密：密钥轮换、部署顺序与回滚（#1329、#1669）

Worker 收款银行账号的完整账号存在 `worker_bank_accounts` 的密文列
`account_number_ciphertext`（AES-256-GCM，密文自带密钥版本号，见 ADR 0015），
另有掩码列 `account_number_masked` 给页面显示。迁移 `0063` 之后这张表里
只有密文和掩码，没有明文列。付款批次行 `payout_lines` 也存建批那一刻的
账号快照（ADR 0015）：迁移 `0067`（#1694、#1762）之后同样只有密文和掩码，
户名 `account_name` 仍是明文列。密钥的格式、生成命令与存放位置见
[「上线配置（#1422）」](#上线配置1422)。密钥轮换后要用当前密钥重新加密，跑手动 CLI：

```sh
npm run db:reencrypt-bank-accounts
```

- **在哪个环境、怎么执行**：生产用一次性任务（`oneoff_task_definition_family`）
  run-task（RDS 安全组只放行 ECS 任务，不要为此临时放开 RDS 的公网访问或
  安全组）。`--overrides` 的 container `command` 写
  `["node", "build/scheduler/reencrypt-bank-accounts-cli.js"]`——CLI 不读
  argv，不带参数。完整可复制的命令（占位符照 `infra/outputs.tf` 的输出
  填，网络配置同「数据库备份与恢复（#1426）」的「连接：一次性任务跑
  `db:restore-check`」一节）：

  ```sh
  aws ecs run-task \
    --cluster <ecs_cluster_name> \
    --task-definition <oneoff_task_definition_family> \
    --launch-type FARGATE \
    --network-configuration 'awsvpcConfiguration={subnets=[<private_subnet_ids 输出，逗号分隔>],securityGroups=[<ecs_security_group_id>],assignPublicIp=DISABLED}' \
    --overrides '{
      "containerOverrides": [
        {
          "name": "oneoff",
          "command": ["node", "build/scheduler/reencrypt-bank-accounts-cli.js"]
        }
      ]
    }'
  ```

  一次性任务定义的镜像是 `var.image_tag`（`infra/ecs.tf` 的 oneoff 任务
  定义）：这个 `image_tag` 必须是**已经包含本 CLI 打包产物（#1805）的当前
  部署 tag**。旧镜像里没有 `build/scheduler/reencrypt-bank-accounts-cli.js`，
  用旧 tag 跑会因为找不到文件、任务直接失败（日志里是 node 报模块找不到，
  不是本 CLI 的固定文案）；这时先按 `infra/README.md` 的流程把
  `image_tag` 更新为含本产物的 tag（推镜像见该文件「首次 apply 顺序」
  里触发部署工作流推镜像那一步）再 `terraform apply`，然后重跑上面的
  run-task。

  `DATABASE_URL` 和 `BANK_ACCOUNT_ENCRYPTION_KEYS` 由任务定义从 app secret
  注入，`NODE_ENV=production` 来自任务定义的 `app_environment`：
  **不要**在 `--overrides` 的 `environment` 里覆盖这三项，也不要把它们的
  值写进命令行。secret 里的 `DATABASE_URL` 值本身应已带
  `?sslmode=no-verify`——上线配置时按 `infra/README.md`
  「DATABASE_URL 与 TLS」拼进去的，任务原样注入、原样用。看日志
  （CloudWatch 日志组 `/<project>/<environment>/scheduler` 的
  `oneoff/oneoff/<任务 id>` 流）与任务起不来时看 `stoppedReason`，照
  「连接」一节的「看结果」与排查办法。

  打包产物恒按生产模式校验密钥（`vite build` 把 `isProduction()` 静态替换
  成 `true`，不看 `NODE_ENV`）：`BANK_ACCOUNT_ENCRYPTION_KEYS` 没配、或者
  列表里任何位置带着仓库公开的开发回退密钥，都在连库前报错、退出码 1，
  不会静默退回开发回退密钥。一次性任务里 `NODE_ENV`、`DATABASE_URL`、
  `BANK_ACCOUNT_ENCRYPTION_KEYS` 已由任务定义和 secret 固定。只有用 tsx
  跑源码（开发库从回退密钥迁移，见「开发库注意」；或旧检出里的回填）时
  才看 `NODE_ENV`：生产库用 tsx 跑**必须**带 `NODE_ENV=production`，否则
  密钥没配会静默退回开发回退密钥，脚本照样「轮换成功」、退出码 0，生产
  Web 之后读这些行会整批解密失败、卡住打款。开发库先 `npm run build`（或只
  `npx vite build -c vite.scheduler.config.ts`）再跑
  `npm run db:reencrypt-bank-accounts`——跑的是打包产物
  `build/scheduler/reencrypt-bank-accounts-cli.js`，`DATABASE_URL` 指向
  目标库，`DATABASE_URL` 和 `BANK_ACCOUNT_ENCRYPTION_KEYS` 没设时都会读
  仓库检出里的 `.env`，不要依赖它，执行前先确认指向的是哪个库、用的是
  哪组密钥。Web 进程和调度进程都不跑它。

- **中断了怎么办**：数据库报错或密钥配置不对时脚本整轮中断，只打一句
  固定文案、退出码 1。已经提交的行不受影响，排除原因后直接重跑即可。
- **输出**：只有计数，三张表各一行（`worker_bank_accounts：已轮换 n 行，
  失败 k 行`、`payout_lines：已轮换 n 行，失败 k 行`、
  `worker_identity_verifications：已轮换 n 行，失败 k 行`），以及失败行的
  主键（worker_bank_accounts 是 userId，payout_lines 与
  worker_identity_verifications 是行 id）加固定文案，不打账号、姓名、
  证件号、密文、密钥。任一张表有失败行时退出码 1。在跑过 seed 的开发库上，
  `app/db/seed-identity.ts` 的核验行存的是假密文、轮换脚本解不开，对应行
  进 failed、退出码 1，属预期。
- **可以重复执行**：已经是当前版本的行会跳过，重复执行六个计数都是 0。

### 部署 0063 之前（一次性）

生产库里还没有银行账号行时（首次部署），第 2 步的回填可以跳过，第 3 步的
预检 SQL 照跑（结果自然是 0 行）——和下面「删列迁移 0063 的上线方式」一节
「首次部署时生产库没有数据，迁移和代码一起上线即可」是同一个前提。

迁移 `0063_drop_bank_account_plaintext` 删除明文列 `account_number`。删列
之前，所有行都必须已经有密文和掩码。当前版本的 CLI 对
`worker_bank_accounts` 已经去掉了回填，只做轮换（`payout_lines` 的回填是
#1721 另加的，与这一步无关），所以这一步要用**仍带回填的上一个版本**（`e2b568f3` 及更早、包含迁移
`0061` 的版本）执行。按顺序：

1. 确认生产已经部署过包含迁移 `0061`（加密文列和掩码列）的版本，并配好
   `BANK_ACCOUNT_ENCRYPTION_KEYS`（格式见 `.env.example`；第一项是当前
   加密用的密钥）。
2. 取上一个版本的检出，带 `NODE_ENV=production`（连接串和密钥的取法见
   下面的命令，同上面「在哪个环境、怎么执行」）跑回填：

   ```sh
   git worktree add ../labors-e2b568f3 e2b568f3
   cd ../labors-e2b568f3
   npm ci
   read -s DATABASE_URL && export DATABASE_URL
   read -s BANK_ACCOUNT_ENCRYPTION_KEYS && export BANK_ACCOUNT_ENCRYPTION_KEYS
   NODE_ENV=production npm run db:reencrypt-bank-accounts
   ```

   （连接串和密钥用 `read -s` 读入再 `export`，输入不回显、不进 shell
   历史；生产连接串输入时要带 `?sslmode=no-verify`（拼法见
   `infra/README.md`「DATABASE_URL 与 TLS」）。）

   旧版本的输出是 `已回填 x 行，已轮换 y 行，失败 z 行`。失败数不为 0 时
   先按旧版本的 runbook 修正失败行再重跑。
3. 跑预检 SQL，结果必须是 **0 行**：

   ```sql
   SELECT user_id FROM worker_bank_accounts
   WHERE account_number_ciphertext IS NULL
      OR account_number_masked IS NULL
      OR account_number_ciphertext = ''
      OR account_number_masked = '';
   ```

   （前两个条件是必查项；后两个和 `0063` 自带的守卫一致，空串也会挡住
   迁移。）
4. 确认为 0 行之后，才能部署带 `0063` 的版本（迁移和代码一起上线，见下一
   节）。漏了这一步也不会丢数据：`0063` 开头有守卫，还有没加密的行时整个
   迁移报错「worker_bank_accounts 有未加密的行，先运行 npm run
   db:reencrypt-bank-accounts」并回滚，明文列保留（报错里说的 CLI 指的是
   第 2 步 `e2b568f3` 版本的 CLI，当前版本已经没有回填）。注意 `drizzle-kit
   migrate` 失败时只返回 exit 1、不一定打印原因，迁移失败先跑第 3 步的
   SQL 排查。

**旧 CLI 不处理的行**：旧版本的 CLI 只看密文——密文已经是当前密钥版本的行
直接跳过，**即使掩码为空**。第 3 步查出的这种行（密文非空、掩码为空）重跑
旧 CLI 也不会变，要人工处理（先查清掩码为什么是空的，确认账号无误后补上
掩码）或另开票，处理完再回到第 3 步；不要绕过守卫直接部署。

`0063` 上线之后 CLI 只做密钥轮换，不再有回填。

### 删列迁移 0063 的上线方式

`0063` 是 contract 迁移（删列），和不再读写明文列的新代码必须**一起上线**，
不能错开：

- **先跑迁移、后发代码**：旧代码还在读写 `account_number`，保存银行账号、
  打开 Worker「我的设置」、生成打款文件都会报「列不存在」（PG
  `42703`）。
- **先发代码、后跑迁移**：明文列在库里仍是 `NOT NULL`，新代码 insert 时
  不写这一列，保存银行账号会报 `23502`（not_null_violation）。

首次部署时生产库没有数据，迁移和代码一起上线即可。

执行迁移前先设锁等待上限：`0063` 的两次 `SET NOT NULL` 和 `DROP COLUMN`
都要拿 `worker_bank_accounts` 的 ACCESS EXCLUSIVE 锁，整批迁移在一个事务里，
锁一直持有到提交，碰上长事务时，这张表的
所有读请求都会排在它后面。迁移用 `npm run db:migrate` 执行（就是
`drizzle-kit migrate`；drizzle-kit 是 devDependency，生产镜像里没有，所以
迁移和这条 CLI 一样要在带开发依赖的仓库检出里执行，见「在哪个环境、怎么
执行」；连接串同样不要写在命令行上；对生产库连接串要带
`?sslmode=no-verify`——drizzle-kit 读的是同一个 `DATABASE_URL`，拼法见
`infra/README.md`「DATABASE_URL 与 TLS」），可以通过
`PGOPTIONS` 给这次连接设 `lock_timeout`，等不到锁就失败退出，而不是把读
请求堵住：

```sh
PGOPTIONS="-c lock_timeout=5s" npm run db:migrate
```

超时失败时迁移整体回滚，等长事务结束后重跑即可。

**以后再有类似的 contract 迁移**（删列、给已有列加 `NOT NULL` 等，库里已有
数据时），二选一，并在对应票里写明选了哪个：

1. **分两次发布**：上一个版本先发一条迁移，把要删的列 `DROP NOT NULL`（代码
   同时停止读写它）；新代码稳定之后，下一个版本再删列。任何时刻新旧代码
   都能和库共存，可以滚动上线。
2. **维护窗口**：停掉 Web 和调度进程，跑迁移，再起新版本。

### payout_lines：部署 0067 之前（一次性）

迁移 `0067_drop_payout_lines_plaintext` 删除 `payout_lines` 的明文列
`account_number`（#1694、#1762）。删列之前，所有行都必须已经有密文和掩码。
上线顺序和 `0063` 不同：`0063` 要迁移和不再读写明文列的代码一起上线
（见上一节），这里走的是上一节「以后再有类似的 contract 迁移」的
**分两次发布**——先发只加列、带双写的版本（`0066` + #1719），这时明文列
还在，旧实例只写明文、新实例两个都写，谁都跑得动；等回填补完历史行，最后
才发删列的 `0067` 和只认密文的新代码。前提同「部署 0063 之前」：生产库里
还没有 `payout_lines` 行时，第 2 步的回填可以跳过，第 3 步的预检 SQL
照跑。按顺序：

1. 先部署包含迁移 `0066`（加密文列和掩码列）和建批双写的版本
   （#1719，`8c1cf930`）：新建的批次行同时写明文和密文、掩码。
2. 确认双写版本已经**全量上线**（滚动部署完成，没有旧实例还在建批）之后，
   用**带 `payout_lines` 回填、不含 `0067`** 的版本的 CLI 回填
   `payout_lines`：用 `5043ea18`（即 `c3e6e08e^`，含 #1721 的回填；当前
   版本已随 `0067` 去掉回填，更早的版本又不认识这张表）。执行环境同
   「部署 0063 之前」第 2 步（取 `5043ea18` 的检出、`npm ci`、连接串和
   密钥用 `read -s` 读入、带
   `NODE_ENV=production`），不重复。旧版 CLI 认识明文列、按它回填，所以
   必须在 `0067` 删列**之前**跑。滚动部署期间旧实例新建的行可能只写了
   明文、漏了密文，重跑可以补上——回填是幂等的，已经有当前版本密文的行
   会跳过。
3. 跑预检 SQL，结果必须是 **0 行**（和 `0067` 自带的守卫同一口径，空串
   也算）：

   ```sql
   SELECT count(*) FROM payout_lines
   WHERE account_number_ciphertext IS NULL
      OR account_number_ciphertext = ''
      OR account_number_masked IS NULL
      OR account_number_masked = '';
   ```

   查出「有密文但掩码为 NULL」的行时（掩码为空串、或密文为空串的行同样
   处理），先把这些行的密文置为 NULL，再重跑第 2 步——旧版 CLI 只在密文
   为 NULL 时才从明文列回填并重算掩码，密文非 NULL 的行走轮换、不改掩码
   （空串密文轮换会失败）。按主键 `id` 定位：

   ```sql
   UPDATE payout_lines SET account_number_ciphertext = NULL
   WHERE id IN (...);
   ```
4. 确认为 0 行之后，才能部署带 `0067` 的版本（迁移和去掉回填的 CLI 一起
   上线）。漏了这一步也不会丢数据：`0067` 开头有守卫，还有未加密或缺掩码
   的行时整个迁移报错并回滚，明文列保留（`drizzle-kit migrate` 失败时只
   返回 exit 1、不一定打印原因，先跑第 3 步的 SQL 排查；守卫的报错文案
   原文：

   > payout_lines 有未加密或缺掩码的行，先用 0067 之前版本的 npm run
   > db:reencrypt-bank-accounts 回填；有密文但掩码为 NULL 的行先把密文
   > 置为 NULL 再重跑，见 docs/runbook.md

   ）。

`0067` 上线之后 CLI 对 `payout_lines` 只做密钥轮换，不再有回填；`0067`
的回滚见下面「回滚」一节。

### 回滚

**0063 之前回滚**（库里还有明文列）：

- 回滚到包含 `0061` 但不含 `0063` 的版本（例如 `e2b568f3`）：不用动库，
  这些版本本来就同时读写明文、密文和掩码。
- 回滚到 `0061` 之前的版本：**先**起旧镜像，等 `0061` 之后的版本全部下线，
  **再**删掉两个新列（反过来的话，删列时还在跑的新版本读写这两列会报
  「列不存在」）：

  ```sql
  ALTER TABLE worker_bank_accounts
    DROP COLUMN account_number_ciphertext,
    DROP COLUMN account_number_masked;
  ```

  明文列是完整的，删密文不丢数据。不删的话，旧镜像只改明文列、密文留着
  旧值，之后再往前部署时读取会以过期的密文为准。

  **之后再往前部署**：`0061` 已经记在迁移表里，`npm run db:migrate` 不会
  重跑它，两列不会自己回来。部署 `0061` 之后的版本之前，先手动照
  `drizzle/0061_*.sql` 重建两列，再按上面「部署 0063 之前」第 2、3 步用
  `e2b568f3` 的 CLI 回填并跑预检 SQL，结果为 0 行才能往前部署。

**0063 之后回滚**（明文列已经删了）：旧镜像的代码读写 `account_number`，
直接起来会报「列不存在」。两条路：

1. **往前修**（首选）：在当前版本上修问题再发布，库不动。
2. **手动加回可空的明文列再起旧镜像**（只能回到 `e2b568f3` 这类包含
   `0061`、不含 `0063` 的版本；更早的版本不认识密文列，不能用这条路）：

   1. 加回列，必须是**可空**的（已有行没有值）。同样先设 `lock_timeout`：

      ```sql
      SET lock_timeout = '5s';
      ALTER TABLE worker_bank_accounts ADD COLUMN account_number text;
      ```

   2. 起旧镜像。旧镜像能读能写：读打款账号时密文非空就从密文解，不看明文
      列；掩码非空就直接用，不重算；保存时三列一起写。所以已有行照常可用，
      明文列一直是空的，只有回滚期间新保存的账号会带明文。
   3. 不要指望用旧镜像的 CLI 把明文「回填」回来：旧 CLI 的回填只处理密文
      为空的行，已有密文的行它只做轮换，不会写明文列。CLI 没有解密模式，
      要把完整账号回写到明文列，需要**另开票**做反向脚本（这属于隐私数据
      存储方式的改动，要人决定）。
   4. 回滚期间**不能删旧密钥**：已有行全靠密文读取，删掉对应版本的密钥就
      解不开。
   5. 修好后再往前部署：`0063` 已经记在迁移表里，不会再跑一次。**先**部署
      新版本（新代码不读写这一列，列是可空的，insert 不报错），**等旧镜像
      全部下线之后**，再手动把回滚期间加回的列删掉——不能反过来，旧镜像
      还在跑时删列，它的读写会报「列不存在」。这一列留着无害，但会把回滚
      期间新保存的明文留在库里，所以要删：

      ```sql
      SET lock_timeout = '5s';
      ALTER TABLE worker_bank_accounts DROP COLUMN account_number;
      ```

**0067 之后回滚**（`payout_lines` 的明文列已经删了）：旧镜像的建批写
`account_number`，直接起来会报「列不存在」。两条路：

1. **往前修**（首选）：在当前版本上修问题再发布，库不动。
2. **手动加回可空的明文列再起旧镜像**（只能回到 `c3e6e08e^`（`5043ea18`）
   这类包含双写、不含 `0067` 的版本；更早、不带双写的版本建批只写明文，
   回滚期间建批会漏密文，不能用这条路）：

   1. 先设 `lock_timeout`，手动加回列，必须是**可空**的（已有行没有值）：

      ```sql
      SET lock_timeout = '5s';
      ALTER TABLE payout_lines ADD COLUMN account_number text;
      ```

   2. **把密文解密回填进明文列**。这一步目前没有现成工具：CLI 只有轮换
      模式、没有解密模式（同 `0063` 回滚第 3 点的说法），要把完整账号
      回写到明文列，需要**另开票**做反向脚本（这属于隐私数据存储方式的
      改动，要人决定）或逐行手工处理；不做这一步就不要走这条路——旧镜像
      的 CSV 导出读的是明文列，空列导出的付款文件没有账号。**不支持跳过
      解密回填直接回滚**。
   3. 起旧镜像。旧镜像能读能写：建批同时写明文和密文（#1719 的双写），
      批次明细和 CSV 导出读的还是明文列（这个版本改成解密是 `0067` 之后的
      代码），所以第 2 点的解密回填必须先做，已有批次照常可用。
   4. 回滚期间**不能删旧密钥**：已有行全靠密文读取，删掉对应版本的密钥就
      解不开。
   5. 修好后再往前部署：`0067` 已经记在 `__drizzle_migrations` 里，
      `npm run db:migrate` 不会重跑它、也不会因为表结构对不上而报错，
      不用手动删迁移记录。**先**部署新版本（新代码不读写这一列，列是
      可空的，insert 不报错），**等旧镜像全部下线之后**，再手动把加回的
      列删掉（不能反过来，旧镜像还在跑时删列，它的读写会报「列不存在」；
      这一段的处理同 `0063` 之后回滚的第 5 点）：

      ```sql
      SET lock_timeout = '5s';
      ALTER TABLE payout_lines DROP COLUMN account_number;
      ```

### 首次生成

第一次给环境配密钥（首次部署、或给已有环境补配）时：

1. 生成当前密钥：命令见[「上线配置（#1422）」](#上线配置1422)（
   `randomBytes(32)` 那条），版本号从 1 开始，写成 `1:<32 字节 base64>`。
2. 填进 `${project}/${environment}/app` JSON secret 的
   `BANK_ACCOUNT_ENCRYPTION_KEYS` 键。新环境照 `infra/README.md`「写
   secret」一步从空文件写全部键；已有环境补配用「密钥轮换」第 2 步的
   片段（先读出现值、只改这一个键、校验后写回，别从空文件重写把别的键
   冲掉），`<N>` 用 1，`jq` 那一步换成
   `jq '.BANK_ACCOUNT_ENCRYPTION_KEYS = env.NEW_KEY'`，校验换成
   `jq -e . "$g"`。两种都不把 JSON 写在命令行上。不要填仓库里公开的开发
   回退密钥，也不要填测试夹具 `PRODUCTION_BANK_ACCOUNT_KEYS`——它们能
   通过生产启动判定，但值是公开的，配上等于没有加密。
3. Web 与调度进程都要拿到这份 secret：两边的任务定义共用同一个
   `local.app_secrets`（`infra/ecs.tf`），生产没配、格式不对或等于公开
   密钥时，两个进程启动即失败（#1380）。

密钥只在任务启动时被读进环境变量：改了 secret 之后，要对 web 和
scheduler 各执行一次 `aws ecs update-service --force-new-deployment`
才生效（见下一节的第 2 步）。

### 密钥轮换

按顺序：

1. 定新版本号 N：取现有密钥里**最大的版本号 + 1**（照抄「首次生成」的
   `1:` 会和现有的 1 号重复，启动判定报「版本重复」，两个服务的新任务都
   起不来）。
2. **先把新密钥加到末尾**（只用于解密，当前加密密钥不变）写进 secret。
   下面的片段读出现值、生成新密钥经环境变量交给 `jq` 追加、校验 JSON
   后整份写回——密钥不打到终端、不落命令行参数，临时文件只有自己能读、
   用完删掉；操作人必须在 `secret_admin_principal_arns` 名单里（要先读
   出现值）：

   ```sh
   (
     umask 077
     f=$(mktemp); g=$(mktemp)
     aws secretsmanager get-secret-value \
       --secret-id <app_secret_arn> \
       --query SecretString --output text > "$f"
     NEW_KEY="$(node -e "console.log('<N>:'+require('crypto').randomBytes(32).toString('base64'))")" \
       jq '.BANK_ACCOUNT_ENCRYPTION_KEYS += "," + env.NEW_KEY' "$f" > "$g" &&
       jq -e '.BANK_ACCOUNT_ENCRYPTION_KEYS | split(",") | length >= 2' "$g" >/dev/null &&
       aws secretsmanager put-secret-value \
         --secret-id <app_secret_arn> \
         --secret-string "file://$g"
     rm -f "$f" "$g"
   )
   ```

   （`<N>` 换成第 1 步的版本号。）然后对 **web 和 scheduler 两个服务**
   强制重新部署——任务只在启动时读 secret，不重启拿不到新列表：

   ```sh
   aws ecs update-service \
     --cluster <ecs_cluster_name> \
     --service <web_service_name> \
     --force-new-deployment

   aws ecs update-service \
     --cluster <ecs_cluster_name> \
     --service <scheduler_service_name> \
     --force-new-deployment
   ```

   （名字是 `terraform output` 的 `ecs_cluster_name` 等，见
   `infra/README.md` 的首次 apply 顺序。）等 `aws ecs describe-services`
   里两个服务都回到 `STABLE` 再继续。
3. **再把新密钥挪到第一项**（第一项是当前加密用的密钥，其余项只用于
   解密）：同样的读出、改写、校验、写回，把 `jq` 那一步换成

   ```sh
   jq '.BANK_ACCOUNT_ENCRYPTION_KEYS |= (split(",") | [last] + .[:-1] | join(","))' "$f" > "$g"
   ```

   （去掉 `NEW_KEY=…` 前缀），写回后两个服务再强制重新部署、等
   `STABLE`。分两次部署是因为滚动部署时新旧任务并存：一步到位的话，新
   任务按新版本加密写入的行，旧任务手里没有新密钥，读不了；第 2 步先让
   所有任务都能解新版本，这个窗口就没有了。
4. 带新的密钥列表跑 `db:reencrypt-bank-accounts`（生产照上面「在哪个环境、
   怎么执行」用一次性任务 run-task）：密文版本不是当前版本的行先解密
   密文、再用当前密钥重新加密，同时重写掩码。
5. 确认**三张表**剩余旧版本行数都为 0（`payout_lines` 自 #1719 起也存着
   账号密文（#1721）、`worker_identity_verifications` 自 #2593 起存着法定
   姓名与证件号密文（#2609），轮换 CLI 已一并覆盖；只查
   `worker_bank_accounts` 就删旧密钥，打款批次或身份核验里没轮换到的行
   会再也解不开）：照「数据库备份与恢复（#1426）」的「连接：一次性任务跑
   `db:restore-check`」一节，用一次性任务跑 `db:restore-check --host
   <数据库 endpoint> --key-version <N>`（`N` 是第 1 步的新版本号），看
   输出最后一节 `== 旧版本行数 ==`：每行一条 JSON，`payout_lines` 在前、
   `worker_bank_accounts` 在后，`count` 是字符串，两条都是 `"0"` 才进
   第 6 步删旧密钥：

   ```text
   == 旧版本行数 ==
   {"t":"payout_lines","count":"0"}
   {"t":"worker_bank_accounts","count":"0"}
   ```

   restore-check 的旧版本行数一节还不查 `worker_identity_verifications`
   （#2609 只把轮换 CLI 补上），另跑下面的 SQL 确认它也是 0 行（结果
   0 行才进第 6 步；`v2` 换成第 1 步的新版本号。NULL 列不参与轮换，按列
   显式排除——`NULL NOT LIKE` 求值不成立，只写 `NOT LIKE` 会数错）：

   ```sql
   SELECT count(*) FROM worker_identity_verifications
   WHERE (legal_name_enc IS NOT NULL AND legal_name_enc NOT LIKE 'v2:%')
      OR (id_number_enc IS NOT NULL AND id_number_enc NOT LIKE 'v2:%');
   ```

   与 SQL 的对应关系留作对照（不在任务上跑 psql——镜像里没有；要手工
   核对时才在能连库的环境跑）：

   ```sql
   SELECT count(*) FROM worker_bank_accounts
   WHERE account_number_ciphertext NOT LIKE 'v2:%';

   SELECT count(*) FROM payout_lines
   WHERE account_number_ciphertext IS NULL
      OR account_number_ciphertext NOT LIKE 'v2:%';
   ```

   （`v2` 换成第 1 步的新版本号。`payout_lines` 的 `IS NULL` 检查保留：
   `0067` 之后密文列已经是 `NOT NULL`，正常查不出 NULL 行，这一项是兜底
   ——NULL 对 `NOT LIKE` 求值不成立，只写 `NOT LIKE` 会把这种行漏掉，
   删了旧密钥就再也解不开。）
6. 从 secret 的 `BANK_ACCOUNT_ENCRYPTION_KEYS` 里删掉旧密钥（确认第 5 步
   三张表都为 0 之后再删，否则旧密文解不开），然后照第 2 步再对两个服务
   强制重新部署一次——正在跑的任务还带着带旧密钥的环境变量，不重启就
   一直留着。
7. **旧密钥离线归档，不要直接销毁**：轮换前的备份（PITR、事故切换留下的
   `retired-final` 快照，见「数据库备份与恢复」）里存的还是旧版本密文；
   从这些备份恢复时要把旧密钥临时加回列表末尾才能解开。只要还留着任何
   一份轮换前的快照或备份（`retired-final` 这类手动快照不会自动过期），
   旧密钥就不能销毁。

### 密钥泄露时的处置

怀疑密钥泄露（真实密钥被贴进公开渠道、运维身份被冒用、日志或工单里出现
密钥值）时：

1. **先补边界，再换密钥**：需要收紧读权限时先改
   `secret_admin_principal_arns`（`terraform.tfvars`）并 apply；已确认
   被冒用的运维身份直接从名单里去掉。
2. **立即按「密钥轮换」走一遍**：新密钥先放末尾部署、再挪到第一项部署，
   然后跑轮换 CLI，确认三张表旧版本行数为 0 后，从 secret 里删掉泄露的
   旧密钥，删完再强制重新部署一次。别跳过旧版本行数为 0 的确认——泄露的
   密钥删早了，还没轮换到的行就再也解不开。注意：轮换只换得了库里的
   当前数据，轮换前的备份和快照里仍是旧密文，拿到泄露密钥的人照样能解；
   评估影响时把备份算在内。
3. **查 CloudTrail**：看泄露窗口内都有谁读、写过这份 secret。Event
   history 只保留 90 天、按区域分开、一次只能按一个属性查，在 secret 所在
   区域按事件名逐个查，再用 `jq` 按 secret 名字过滤（调用方传名字或 ARN
   都有可能，ARN 里也含名字，按名字子串一次都能滤出来）：

   ```sh
   for ev in GetSecretValue PutSecretValue UpdateSecret \
             UpdateSecretVersionStage ReplicateSecretToRegions \
             PutResourcePolicy DeleteResourcePolicy; do
     aws cloudtrail lookup-events --region <secret 所在区域> \
       --lookup-attributes AttributeKey=EventName,AttributeValue="$ev" \
       --start-time <窗口开始> --end-time <窗口结束> \
       --query 'Events[].CloudTrailEvent' --output json |
       jq -r '.[] | fromjson
         | select((.requestParameters.secretId // "") | contains("<project>/<environment>/app"))
         | [.eventTime, .eventName, (.errorCode // "OK"),
            (.userIdentity.sessionContext.sessionIssuer.arn // .userIdentity.arn)]
         | @tsv'
   done
   ```

   （`<project>/<environment>/app` 换成实际的 secret 名字。
   `UpdateSecretVersionStage` 能把旧版本提回 `AWSCURRENT`，
   `ReplicateSecretToRegions` 会把值复制到别的区域，也要看。）调用者要拿 `sessionContext.sessionIssuer.arn`（角色 ARN）和执行角色、
   `secret_admin_principal_arns` 名单比，`userIdentity.arn` 是带会话名的
   assumed-role ARN，对不上。名单外的成功调用、`AccessDenied` 的尝试，
   以及任何 `PutResourcePolicy` / `DeleteResourcePolicy`（resource policy
   没有 Deny 这两个动作，有这类 IAM 权限的身份、包括 root，可以先撤掉
   Deny 再读值）都是重点，出现即按身份泄露处理（换身份、收紧名单）。
   `BatchGetSecretValue` 也会按每个 secret 记一条 `GetSecretValue`，不用
   另查。
4. **轮换保护不到的部分**：`payout_lines` 的户名 `account_name` 仍以
   **明文**保存建批那一刻的快照（ADR 0015），换密钥不影响它；完整账号
   自迁移 `0067`（#1762）起在这张表也只有密文和掩码，但删列**之前**的
   数据库备份里仍有完整账号的明文。评估泄密影响要把明文户名和备份里的
   明文账号算在内，必要时请相关 Worker 换收款账号。
5. Worker 侧密文按「失败的行」处理：泄露本身不破坏密文，失败数应该为 0；
   出现失败行说明有人在轮换窗口里删错了密钥，按那一节恢复。

### 失败的行

密文格式不对、密文用的密钥版本没有配置、解密失败（密钥不对或密文被改动）
的行计入失败、不中断整批，只打 userId 和固定文案。

`worker_bank_accounts` 里没有明文，密文坏了没法从库里恢复，只能二选一：

- **用旧密钥恢复**：密文是被某个已删掉的旧密钥加密的，把那项密钥加回
  `BANK_ACCOUNT_ENCRYPTION_KEYS` 的后面，再重跑 CLI，确认失败数为 0 后
  再删。
- **由 Worker 重新填写**：密文确实损坏、找不回对应密钥时，请 Worker 在
  「我的设置」重新保存银行账号，新的保存会覆盖密文和掩码。

处理完再重跑 CLI，直到失败数为 0。

轮换之后顺带核对掩码列：掩码列由脚本用 `maskNzBankAccount` 写入
（格式以该函数的实现为准，当前是 `12-••••-•••••67-00`，共 18 个字符），
PG 读取会原样信任掩码列，写错的值会直接显示在 Worker 的
「我的设置」页上。格式异常的行用这条查：

```sql
SELECT user_id, account_number_masked FROM worker_bank_accounts
WHERE account_number_masked !~ '^[0-9]{2}-•{4}-•{5}[0-9]{2}-[0-9]{2}$';
```

### 开发库注意

开发 / 测试没有配 `BANK_ACCOUNT_ENCRYPTION_KEYS` 时用的是公开的 DEV 回退
密钥（版本 1）。在 `.env` 里换成自己的密钥后，之前用回退密钥加密过的行
解不开，`listWorkerBankAccountsForPayout` 会**整批**抛
「银行账号解密失败：密钥不对、密文被篡改，或不属于这个 Worker」。处理
办法和轮换一样：把回退密钥留在密钥列表后面，再用 tsx 跑一次源码
`npx tsx app/db/reencrypt-bank-accounts-cli.ts`（不带 `NODE_ENV=production`），
跑完确认旧版本行数为 0 后删掉它。这里**不能**用
`npm run db:reencrypt-bank-accounts`：它跑打包产物，产物恒按生产模式校验，
列表里带开发回退密钥会直接报错退出（见「Worker 银行账号加密」的「在哪个
环境、怎么执行」）。

回退密钥占用版本 1，同一个版本号在列表里只能出现一次（重复会报「版本 1
重复」），所以自己的密钥要用版本 2 或更大。回退密钥那一项可以这样打印出来
（值见 `app/worker/bank-account-encryption-keys.ts` 的
`DEV_BANK_ACCOUNT_ENCRYPTION_KEYS`）：

```sh
node -e "console.log('1:'+require('crypto').createHash('sha256').update('labors-dev-bank-account-encryption-key').digest('base64'))"
```

`.env` 里写成 `BANK_ACCOUNT_ENCRYPTION_KEYS=2:<自己的密钥>,1:<上面打印的值>`。

## 上线前检查：法务文案定稿（#1717）

`/privacy` 与 `/terms` 的正文放在 `app/legal/`，每份文案带
`status: "draft" | "final"`。draft 的文案会在页面上显示「待律师定稿」
标记，**不能带着它上线**。每次部署前跑一次：

```sh
npx tsx scripts/check-legal-final.ts
```

- 退出 0：全部文案已定稿，可以上线。
- 退出 1：打印仍是 draft 的文案清单（如 `privacy.en`）。先请律师定稿、
  把对应文件（`app/legal/<文案>.ts`）的 `status` 改成 `"final"` 并核对
  正文，再重新跑一遍确认退出 0。上线切换清单见 #1430。

只改文案文件即可，页面代码不需要动；两语言（en、zh-CN）的小节结构由
`app/legal/legal.test.ts` 守住，改完跑一遍 `npm test`。

## 数据库备份与恢复（#1426）

生产库是 RDS PostgreSQL（`infra/rds.tf`），自动备份保留
`db_backup_retention_days` 天（默认 14）；保留期 > 0 即开着 PITR
（point-in-time recovery），能恢复到保留窗口内的任意时间点（通常精确
到秒）。经 Terraform 删实例时自动备份保留（`delete_automated_backups =
false`）；人在控制台或用 `aws rds delete-db-instance` 删时，CLI 默认会
立刻删掉自动备份，要保留必须显式带 `--no-delete-automated-backups`。备份保留期的取值与成本见 `infra/README.md`；照片桶的误删
恢复见下面「照片误删恢复」。

### 恢复前先知道的几件事

RDS 的自动备份只能恢复成**一个新的实例**，不能原地覆盖旧库。下面分两条
流程：**演练**（恢复到临时库、只核对、不切换）与**事故切换**（用恢复
出的库替换生产库）。演练绝不能走事故切换的步骤——那会把生产切到恢复
点上，演练期间的真实写入（账本、打款）全部丢失。

- **恢复时间点之后写进旧库的数据会丢**：事故切换时要先选准时间点，切
  过去以后旧库上更晚的写入不会自动带过来。
- **恢复出的库不继承实例的部分设置**：子网组、安全组、公开访问、删除
  保护、快照打标这几项要在恢复命令里显式带上；Multi-AZ 按原实例的
  `db_multi_az` 变量值决定带不带 `--multi-az`。
- **主密码不是托管的**：PostgreSQL 恢复时不能带
  `--manage-master-user-password`（AWS CLI 文档：该参数 "Applies to RDS
  for Oracle only"）。恢复出的库主用户与密码就是恢复时间点源库上的那
  一个（数据在库里），所以只要恢复点之后没有手动轮换过主密码，应用
  现有 `DATABASE_URL` 里的密码在新库上照常可用；连不上时用
  `aws rds modify-db-instance --master-user-password` 先设一个临时密码。
  事故切换要在第 6 步重新托管主密码：手动开托管后 RDS 新建的 secret
  默认每 7 天自动轮换，**必须紧接着**按第 6 步跑 Terraform 把轮换关掉，
  否则几天后应用就连不上库。
- **endpoint 由 identifier 决定**：RDS 的主机名是
  `<identifier>.<账号与区域固定段>.<区域>.rds.amazonaws.com`。旧库改名
  后旧主机名立即失效（AWS：改名时 "the old DNS name … is immediately
  deleted"，实例会重启）；用原 identifier 恢复出的新库沿用原主机名，
  `DATABASE_URL` 的主机部分不用改。也正因为这样，新库一变成 available，
  还在跑的服务就会直接写进去——事故切换必须**先停写**再改名和恢复。
- **恢复点早于最新迁移时，先对新库跑迁移再核对 / 补录**：恢复出的库是
  备份时刻的表结构。恢复点早于 0085 / 0086（`gateway_refund_voids` 表、
  `gateway_refunds` / `gateway_refund_parts` 的 `voided_at` 列，#2342、
  #2343）的备份没有它们，restore-check 的待派发退款一节和退款补录命令
  一上来就报 SQL 错误（列或表不存在）。先照部署工作流第 5 步同款的一
  次性迁移任务（`node build/scheduler/migrate-cli.js`）对新库跑一遍
  迁移：事故切换恢复出的新库沿用原主机名，任务定义里的连接串不用改；
  演练库 endpoint 不同，连接串要指到演练库。
- **连接：一次性任务跑 `db:restore-check`（#1803）**：RDS 安全组只放行
  ECS 任务，infra 里没有堡垒机，镜像里也没有 psql，人连不上库；ECS Exec
  只用于建运营账号（见上文「创建第一个运营账号（#1710）」的
  「在 ECS 上执行」一节），不用来连库。下面核对清单和退款对账里的核对用
  一次性任务定义
  （`oneoff_task_definition_family`）跑 `npm run db:restore-check`：只读
  命令，全程只读事务，`== 标题 ==` 分节打到 stdout，顺序是行数核对 →
  账本前缀 → 账户余额 → 待派发退款，`--max-seq` 只限定账本前缀与账户
  余额两节（`--key-version` 供密钥轮换第 5 步用，见
  「Worker 银行账号加密」的「密钥轮换」）。连接串由任务定义
  的 secrets 注入、命令只替换主机名，`--host` 只传 endpoint 主机名
  （不带端口），用户名密码与 `?sslmode=no-verify` 都不用改（拼法照
  `infra/README.md` 的「DATABASE_URL 与 TLS」一节）。占位符照
  `infra/outputs.tf` 的输出填：

  ```sh
  # 对新库跑一遍（演练库 / 事故切换恢复出的库），不带 --max-seq：
  aws ecs run-task \
    --cluster <ecs_cluster_name> \
    --task-definition <oneoff_task_definition_family> \
    --launch-type FARGATE \
    --network-configuration 'awsvpcConfiguration={subnets=[<private_subnet_ids 输出，逗号分隔>],securityGroups=[<ecs_security_group_id>],assignPublicIp=DISABLED}' \
    --overrides '{
      "containerOverrides": [
        {
          "name": "oneoff",
          "command": ["node", "build/scheduler/restore-check-cli.js", "--host", "<演练库 / 新库 endpoint>"]
        }
      ]
    }'

  # 对旧库跑一遍：演练的旧库是生产库（endpoint 即 db_endpoint 输出），
  # 事故切换的旧库是 -retired（endpoint 用 describe-db-instances 查）。
  # --max-seq 填上一次对新库跑出的 max(seq)，旧库只数到新库的 seq 为止，
  # 两边的条数与金额合计才可比：
  aws ecs run-task \
    --cluster <ecs_cluster_name> \
    --task-definition <oneoff_task_definition_family> \
    --launch-type FARGATE \
    --network-configuration 'awsvpcConfiguration={subnets=[<private_subnet_ids 输出，逗号分隔>],securityGroups=[<ecs_security_group_id>],assignPublicIp=DISABLED}' \
    --overrides '{
      "containerOverrides": [
        {
          "name": "oneoff",
          "command": ["node", "build/scheduler/restore-check-cli.js", "--host", "<旧库 endpoint>", "--max-seq", "<新库 max(seq)>"]
        }
      ]
    }'
  ```

  看结果：日志进 CloudWatch 日志组 `/<project>/<environment>/scheduler`
  （与调度进程共用），run-task 输出的任务 ARN 末段是任务 id，日志流是
  `oneoff/oneoff/<任务 id>`：

  ```sh
  aws logs tail /<project>/<environment>/scheduler \
    --log-stream-name-prefix oneoff/oneoff --since 30m
  ```

  任务起不来（拉镜像失败、子网没有可用 IP、secret 读不到等）时日志流是
  空的，照「调度进程健康检查（#790）」里 `scheduler-health-missing` 的
  排法看已停止任务的 `stoppedReason`：

  ```sh
  aws ecs describe-tasks --cluster <ecs_cluster_name> --tasks <任务 id> \
    --query 'tasks[0].[lastStatus,stoppedReason]'
  ```

  命令进程失败时退出码 1，stderr 只有固定文案（参数不合法打用法一行；
  连接串缺失或不合法、连不上库或查询出错各有一条，都不回显连接串与
  主机名），按文案里的方向排查。**不要**为了核对把 RDS 开到公网或放宽
  安全组；往新库补录走单独的补录任务（`refund_backfill`，与只读核对
  分开授权），见下面「恢复后的外部资金对账（事故切换）」第 1 类。

### 演练：恢复到临时库并核对（不碰生产）

演练用一个新的 identifier `<project>-<environment>-db-drill`，生产库、
应用 secret、Terraform state 一概不动；Web 与调度照常运行。

1. 恢复（演练库不开删除保护、不开 Multi-AZ，用完就删）。事务日志约每
   5 分钟上传一次，指定的时间点不能晚于 `LatestRestorableTime`；没有特
   定时间点要验证时直接用最新可恢复时刻：

   ```sh
   aws rds describe-db-instances \
     --db-instance-identifier <project>-<environment>-db \
     --query 'DBInstances[0].LatestRestorableTime' --output text

   aws rds restore-db-instance-to-point-in-time \
     --source-db-instance-identifier <project>-<environment>-db \
     --use-latest-restorable-time \
     --target-db-instance-identifier <project>-<environment>-db-drill \
     --db-subnet-group-name <project>-<environment>-db \
     --vpc-security-group-ids <rds_security_group_id 输出> \
     --no-publicly-accessible

   aws rds wait db-instance-available \
     --db-instance-identifier <project>-<environment>-db-drill
   ```

   记下开始与 available 的时间，算出恢复耗时。再把演练库与生产库的
   `StorageType`、`Iops`、`StorageThroughput`、`MaxAllocatedStorage`、
   `DBInstanceClass` 逐项对一遍（`describe-db-instances`）：PITR 的
   `--storage-type` 默认 gp3，不一定和源库相同，不一致的项在事故切换第
   4 步要显式带上，
   发现了就在 #1755 回帖里写明。
2. 恢复点早于最新迁移时，先对新库跑一遍迁移再核对（原因与办法见上面
   「恢复前先知道的几件事」）。然后按上面「连接」的 run-task 示例跑
   `db:restore-check` 核对，步骤与比对
   方法见下面「恢复后核对清单」；「新库」是演练库，「旧库」是生产库。
   新库那一次的 `--host` 填演练库的 endpoint（`aws rds describe-db-instances --db-instance-identifier <project>-<environment>-db-drill --query 'DBInstances[0].Endpoint.Address' --output text`），
   旧库那一次的 `--host` 填 `db_endpoint`、`--max-seq` 填新库的
   max(seq)。不再手连库，用户名密码与 TLS 都由任务定义的 secrets 和
   连接串自己带上。
3. 删掉演练库（不留最终快照、不留它自己的自动备份，免得继续计费）：

   ```sh
   aws rds delete-db-instance \
     --db-instance-identifier <project>-<environment>-db-drill \
     --skip-final-snapshot \
     --delete-automated-backups
   ```

4. 回帖记录：恢复点、恢复耗时、核对结果（#1755）。

### 先选路：修数据，还是切换整库

把生产切回某个时间点，代价是恢复点之后的**全部**写入都没了，而这段时间
里库外的资金动作（Stripe 收退款、网银转账）不会跟着回退，要逐笔对账，
窗口越长越难对。所以按情况选：

- **误删、误改了一部分数据，生产库本身还能用**：**不切换**。照上面
  「演练」的步骤恢复一个旁路库（identifier 用 `-forensic`；恢复命令用
  `--restore-time <误操作之前>`，不用演练里的最新可恢复时刻；核对时被
  误删的表旁路库比生产多是预期的），从旁路库查出被删改的行，由人写修复 SQL 改回生产（两人复核，
  写入通路见 #1759），修完删掉旁路库。生产只需在修复时短暂停写（第 2
  步），没有外部对账问题。修复 SQL 照本节不提供模板：每次误操作不同，
  按情况写。
- **库损坏、实例不可用**：走下面的事故切换，恢复点用**最新可恢复时刻**
  （`--use-latest-restorable-time`），窗口通常只有几分钟，外部对账量
  很小。
- **误操作范围大到无法逐条修复**，只能切回误操作之前：也走事故切换，
  但窗口可能很长，外部对账会有大量未决项。动手前要由负责人拍板接受这
  一点，未决项的处理方式也由负责人逐项决定，不能照本手册自行处理。

### 事故切换：用恢复出的库替换生产库

全程站点不可用，先发停机通知。

1. **定恢复时间点**（UTC），写下来（选法见上一节）。用最新可恢复时刻
   时，在第 4 步之前先读出它并记下，对账要用这个时间（实例出问题时它
   可能明显早于当前时间）：

   ```sh
   aws rds describe-db-instances \
     --db-instance-identifier <project>-<environment>-db-retired \
     --query 'DBInstances[0].LatestRestorableTime' --output text
   ```

   同时通知财务：从现在起冻结打款，不建批、不转账、不登记，直到对账
   一节的闸门解除；停机期间已经按批次文件转出的，记下来交给对账。
2. **停写**：调度停到 0；Web 先暂停自动伸缩再停到 0（不暂停的话伸缩会
   按 `web_min_tasks` 把任务拉回来）。先记下 Web 当前的 desiredCount，
   并确认没有正在跑的一次性任务（迁移、重加密命令也会写库，等它们跑完
   或停掉）：

   ```sh
   aws ecs describe-services --cluster <ecs_cluster_name> \
     --services <web_service_name> --query 'services[0].desiredCount'

   aws ecs list-tasks --cluster <ecs_cluster_name> --desired-status RUNNING

   # group 以 service: 开头的是 Web / 调度的服务任务，其余是一次性任务
   aws ecs describe-tasks --cluster <ecs_cluster_name> --tasks <上面的 ARN…> \
     --query 'tasks[].[group,taskDefinitionArn]'

   aws ecs update-service --cluster <ecs_cluster_name> \
     --service <scheduler_service_name> --desired-count 0

   aws application-autoscaling register-scalable-target \
     --service-namespace ecs \
     --scalable-dimension ecs:service:DesiredCount \
     --resource-id service/<ecs_cluster_name>/<web_service_name> \
     --suspended-state DynamicScalingInSuspended=true,DynamicScalingOutSuspended=true,ScheduledScalingSuspended=true

   aws ecs update-service --cluster <ecs_cluster_name> \
     --service <web_service_name> --desired-count 0

   aws ecs wait services-stable --cluster <ecs_cluster_name> \
     --services <web_service_name> <scheduler_service_name>
   ```

3. **旧库改名，让出 identifier**，并等改名生效（约 10 分钟；旧库保留
   不删，核对和留观都要用）。旧库已经被删的跳过这步，看第 4 步的另一
   种写法。`--apply-immediately` 会把旧库上**所有挂起的修改**一起立即
   应用，先看一眼 `PendingModifiedValues` 是不是空的：

   ```sh
   aws rds describe-db-instances \
     --db-instance-identifier <project>-<environment>-db \
     --query 'DBInstances[0].PendingModifiedValues'

   aws rds modify-db-instance \
     --db-instance-identifier <project>-<environment>-db \
     --new-db-instance-identifier <project>-<environment>-db-retired \
     --apply-immediately

   aws rds wait db-instance-available \
     --db-instance-identifier <project>-<environment>-db-retired
   ```

   改名刚发出时新名字可能暂时查不到，`wait` 报 `DBInstanceNotFound` 就
   隔一分钟重跑。进第 4 步前确认原名已经让出：
   `aws rds describe-db-instances --db-instance-identifier <project>-<environment>-db`
   要报 `DBInstanceNotFound`，否则恢复会报 `DBInstanceAlreadyExists`。
   实例处于 `failed`、`storage-full` 等不可修改的状态时改名会失败：这时
   先找 AWS 支持或负责人决定，不要删掉旧实例腾名字（删了就只能靠保留的
   自动备份，见第 4 步「旧库已被删」）。

4. **恢复成原 identifier**。源写改名后的 `-retired`：

   ```sh
   aws rds restore-db-instance-to-point-in-time \
     --source-db-instance-identifier <project>-<environment>-db-retired \
     --restore-time <第 1 步的时间点> \
     --target-db-instance-identifier <project>-<environment>-db \
     --db-subnet-group-name <project>-<environment>-db \
     --vpc-security-group-ids <rds_security_group_id 输出> \
     --no-publicly-accessible \
     --deletion-protection \
     --copy-tags-to-snapshot \
     --multi-az

   aws rds wait db-instance-available \
     --db-instance-identifier <project>-<environment>-db
   ```

   - `--multi-az` 只在原实例 `db_multi_az = true` 时带。时间点格式如
     `2026-12-17T03:00:00Z`（UTC）；要恢复到最新可恢复时刻，把
     `--restore-time …` 换成 `--use-latest-restorable-time`。
   - 演练时发现存储类型等与生产不一致的（见演练第 1 步），这里显式带上
     `--storage-type <源库的值>`、`--max-allocated-storage <源库的值>`；
     gp3 / io1 还要一并带源库的 `--iops`（gp3 再带 `--storage-throughput`）。
   - **旧库已被删**：自动备份因 `delete_automated_backups = false` 还在。
     先查出它的资源 id，再把上面的 `--source-db-instance-identifier …`
     换成 `--source-dbi-resource-id <DbiResourceId>`：

     ```sh
     aws rds describe-db-instance-automated-backups \
       --db-instance-identifier <project>-<environment>-db \
       --query 'DBInstanceAutomatedBackups[].[DbiResourceId,Status,RestoreWindow]'
     ```

     同一个 identifier 下可能有多条保留的自动备份（以前删过、重建过），
     选 `RestoreWindow` 覆盖第 1 步时间点的那条。

   - 只有自动备份不可用、但留有快照时才从快照恢复：
     `aws rds restore-db-instance-from-db-snapshot --db-instance-identifier <project>-<environment>-db --db-snapshot-identifier <快照 id> …`，
     其余参数同上。
5. **核对**：恢复点早于最新迁移时，先对新库跑一遍迁移再核对（原因与
   办法见上面「恢复前先知道的几件事」）。然后按上面「连接」的 run-task
   示例跑 `db:restore-check`，步骤
   照下面「恢复后核对清单」：「新库」是恢复出的
   `<project>-<environment>-db`（沿用原主机名，`--host` 填 `db_endpoint`
   的值），「旧库」是 `-retired`（endpoint 用 describe-db-instances 查；
   旧库已删时跳过与旧库的比对，只做新库自身的核对）。核对不通过就删掉
   新库、换时间点回到第 4 步——服务还停着，不会有写入丢在中间。这组命令针对的
   identifier 和生产库同名，删之前**先确认它是刚恢复出的那台**（创建
   时间是几十分钟前，`DbiResourceId` 与 `-retired` 的不同）；新库开着
   删除保护，删之前先关，删完等它真的消失再重新恢复：

   ```sh
   aws rds describe-db-instances \
     --db-instance-identifier <project>-<environment>-db \
     --query 'DBInstances[0].[DbiResourceId,InstanceCreateTime]'

   aws rds modify-db-instance \
     --db-instance-identifier <project>-<environment>-db \
     --no-deletion-protection --apply-immediately

   aws rds delete-db-instance \
     --db-instance-identifier <project>-<environment>-db \
     --skip-final-snapshot --delete-automated-backups

   aws rds wait db-instance-deleted \
     --db-instance-identifier <project>-<environment>-db
   ```

   恢复点之后在 Stripe 上发生的收款与退款、已经导出或登记的打款批次，
   在新库里都没有了，调度一起来就可能重复退款，财务照常操作就可能重复
   打款。外部资金对账要用到应用，放在第 8a 步 Web 起来之后、第 8b 步
   调度起来之前做。
6. **重新托管主密码并让 Terraform 接管新库**。顺序不能换：
   `infra/rds.tf` 与 `infra/outputs.tf` 都引用
   `master_user_secret[0]`，新库没有托管 secret 时 `plan` 会直接报
   Invalid index，所以先手动开托管、等 secret 生效，再导入。aws
   provider v6 的 `aws_db_instance` 在 state 里记的是 DBI 资源 id，不是
   identifier；不处理的话 state 仍指向改了名的旧库，`plan` 会要求把
   `-retired` 改回原名，所以要先把旧记录移出 state：

   ```sh
   aws rds modify-db-instance \
     --db-instance-identifier <project>-<environment>-db \
     --manage-master-user-password --apply-immediately

   aws rds wait db-instance-available \
     --db-instance-identifier <project>-<environment>-db

   # 等到输出 active（RDS 生成新主密码，旧密码随即失效）
   aws rds describe-db-instances \
     --db-instance-identifier <project>-<environment>-db \
     --query 'DBInstances[0].MasterUserSecret.SecretStatus' --output text

   terraform -chdir=infra state rm aws_secretsmanager_secret_rotation.db_master
   terraform -chdir=infra state rm aws_db_instance.main
   terraform -chdir=infra import aws_db_instance.main <project>-<environment>-db
   terraform -chdir=infra plan \
     -target=aws_db_instance.main \
     -target=aws_secretsmanager_secret_rotation.db_master
   ```

   只 apply 这两个资源（`-target`）：调度服务在 Terraform 里写死
   `desired_count = 1`，整体 apply 会在换密码之前就把它拉起来。`plan`
   里 `aws_db_instance.main` 只能是原地更新（`~`），**出现替换（`-/+`）
   就停下来**，找人看。正常的变化是：`skip_final_snapshot`、
   `delete_automated_backups` 等不由 API 回读的参数改回配置值，可能还有
   `tags`、`max_allocated_storage` 之类的原地更新，以及新建
   `aws_secretsmanager_secret_rotation.db_master`（`rotation_enabled =
   false`，关掉新 secret 的 7 天自动轮换）。确认后用同样的 `-target`
   跑 `apply`，再用
   `aws secretsmanager describe-secret --secret-id <db_master_user_secret_arn 输出> --query RotationEnabled`
   确认是 `false`。`infra/rds.tf` 没设 `apply_immediately`，部分原地
   修改可能挂到维护窗口才生效，apply 后看一眼 `PendingModifiedValues`。
   服务全部恢复后（第 8b 步之后）再跑一次不带 `-target` 的 `plan`，应无
   变化。
7. **换应用连接串里的密码**：开托管之后旧密码已失效。从
   `db_master_user_secret_arn` 输出指向的新 secret 取新密码（URL 编码，
   见 README），把应用 secret 里 `DATABASE_URL` 的**密码部分**换掉（主机
   不变，`sslmode` 参数原样保留），整体写回（secret 是 JSON 键值，一次
   写回必须带全部 12 个键）。
   全部密钥都在这个 JSON 里：写到只有自己能读的临时文件里改，不要打到
   终端，也不要把 JSON 写在命令行上（会进 shell history），用完删掉：

   ```sh
   (
     umask 077
     f=$(mktemp)
     aws secretsmanager get-secret-value \
       --secret-id <app_secret_arn> \
       --query SecretString --output text > "$f"
     ${EDITOR:-vi} "$f"   # 只改 DATABASE_URL 的密码部分
     aws secretsmanager put-secret-value \
       --secret-id <app_secret_arn> \
       --secret-string "file://$f"
     rm -f "$f"
   )
   ```

   编辑器若留下交换文件或备份（`.swp`、`~` 结尾），一并删掉。

8. **恢复服务**，分两步。两个服务此前都是 0 个任务，拉起的新任务启动时
   读到的就是新密码。Web 不触发到期规则，只有调度会派发退款、推进到期，
   所以 Web 先起、调度后起：

   8a. **只起 Web**：确认财务已冻结打款（第 1 步已通知），再确认调度
   确实还是 0（`aws ecs describe-services` 看 `runningCount`，不是 0 就
   停掉），然后：

   ```sh
   aws ecs update-service --cluster <ecs_cluster_name> \
     --service <web_service_name> --desired-count <第 2 步记下的数>
   ```

   按核对清单第 4 步登录确认应用能读，再做下面「恢复后的外部资金对账」。

   8b. **对账的未决项清零后**，恢复 Web 的自动伸缩、调度回到 1：

   ```sh
   aws application-autoscaling register-scalable-target \
     --service-namespace ecs \
     --scalable-dimension ecs:service:DesiredCount \
     --resource-id service/<ecs_cluster_name>/<web_service_name> \
     --suspended-state DynamicScalingInSuspended=false,DynamicScalingOutSuspended=false,ScheduledScalingSuspended=false

   aws ecs update-service --cluster <ecs_cluster_name> \
     --service <scheduler_service_name> --desired-count 1
   ```
9. **旧库留观后删除**：`-retired` 留观一两周，确认新库稳定后再删。删前
   先关删除保护，删时拍一份最终快照（下面的 CLI 写法默认连自动备份
   一起删，最终快照留作长期保存）。旧库托管的主密码 secret 会随旧库一
   起删除（应用已经不用它）。

   ```sh
   aws rds modify-db-instance \
     --db-instance-identifier <project>-<environment>-db-retired \
     --no-deletion-protection --apply-immediately

   aws rds delete-db-instance \
     --db-instance-identifier <project>-<environment>-db-retired \
     --final-db-snapshot-identifier <project>-<environment>-db-retired-final
   ```

### 恢复后核对清单

按顺序做：行数核对 → 账本平衡核对 → 应用能读。**全部 SQL 只读**，只
跑 SELECT；不要跑 UPDATE / DELETE——误改会盖掉本来还能从旧库找回的
数据（`ledger_entries` 的只追加触发器 `drizzle/0001_ledger_append_only.sql`
只挡逐行 UPDATE / DELETE，挡不住 TRUNCATE、DROP）。例外是下面
「恢复后的外部资金对账」里的补录：走补录一次性任务（
`refund_backfill_task_definition_family`，默认只预演），按那里的条件与
闸门做。

第 1–3 步用上面「连接」的 run-task 示例跑 `db:restore-check`：先对新库
跑一次（不带 `--max-seq`，从 `== 账本前缀 ==` 记下 max(seq)），再对旧库
跑一次（带 `--max-seq <新库 max(seq)>`；旧库已删就只跑新库）。每步看
命令输出的一节：`== 行数核对 ==` 是第 1 步、`== 账本前缀 ==` 是第 2 步、
`== 账户余额 ==` 是第 3 步（`== 待派发退款 ==` 给「恢复后的外部资金
对账」第 1 类用）。下面的 SQL 保留作对照；其中差集与 `AND id NOT IN
(…)` 两处命令给不了逐条 `id`，保留为手工说明（要做需要人工连库，平时
没有这条通路）。

1. **行数核对**：新旧库各跑一遍（对应 `== 行数核对 ==` 一节，两次
   run-task 各出一节）：

   ```sql
   SELECT 'users' AS t, count(*) FROM users
   UNION ALL SELECT 'jobs', count(*) FROM jobs
   UNION ALL SELECT 'assignments', count(*) FROM assignments
   UNION ALL SELECT 'ledger_entries', count(*) FROM ledger_entries
   UNION ALL SELECT 'payouts', count(*) FROM payouts
   UNION ALL SELECT 'payout_lines', count(*) FROM payout_lines
   UNION ALL SELECT 'payout_line_results', count(*) FROM payout_line_results
   UNION ALL SELECT 'job_payments', count(*) FROM job_payments
   UNION ALL SELECT 'gateway_refunds', count(*) FROM gateway_refunds
   UNION ALL SELECT 'gateway_refund_shortfalls', count(*) FROM gateway_refund_shortfalls
   UNION ALL SELECT 'gateway_refund_parts', count(*) FROM gateway_refund_parts
   UNION ALL SELECT 'gateway_refund_voids', count(*) FROM gateway_refund_voids
   UNION ALL SELECT 'recovery_actions', count(*) FROM recovery_actions
   UNION ALL SELECT 'additional_bonuses', count(*) FROM additional_bonuses
   UNION ALL SELECT 'worker_bank_accounts', count(*) FROM worker_bank_accounts
   UNION ALL SELECT 'top_ups', count(*) FROM top_ups
   ORDER BY t;
   ```

   - **演练**：新库停在恢复时间点，生产在那之后照常在写，每张表都应是
     **新库 ≤ 旧库**；新库反而多，说明连错了库或选错了源，停下来查。
   - **事故切换**：旧库上的误删、误改正是要找回的，被误删的表新库**多
     于**旧库是预期的；逐表确认差异都能用「事故前后的操作」解释。
     `ledger_entries` 的触发器挡住了逐行改删，正常不会少；若事故本身
     是 TRUNCATE / DROP，旧库这边会少，下一步的前缀比对改为只看新库
     自身与平衡。
2. **账本前缀核对**：`ledger_entries` 只追加，新库的分录应正好是旧库按
   `seq` 排序的前缀（对应 `== 账本前缀 ==` 一节：新库那一次给
   `max_seq` / `entry_count` / `amount_sum`，旧库带 `--max-seq` 那一次的
   `entry_count` / `amount_sum` 与它一致即通过）。先在新库取尾部：

   ```sql
   SELECT max(seq), count(*), sum(amount) FROM ledger_entries;
   ```

   再在旧库只数到新库的 `max(seq)` 为止，条数与金额合计（单位分；合计
   不是 0 是正常的，平衡看下一步）都要和新库一致：

   ```sql
   SELECT count(*), sum(amount) FROM ledger_entries
   WHERE seq <= <新库的 max(seq)>;
   ```

   不一致时两边导出 `seq <= <新库的 max(seq)>` 的 `id` 求差集（命令给
   不了逐条 `id`，这一段是手工说明）：`seq`
   在插入时分配、提交顺序可以不同，恢复点上还没提交的事务会让旧库多出
   少量分录（`at` 是应用写入的业务时间，在提交前就赋了值，只能当参考，
   通常在恢复点前几秒内）。差集只允许是这类分录，新库有而旧库没有的
   一律当作恢复不完整。旧库已被删时这一步跳过。

3. **账本平衡核对**：每条分录 `from_account` 记 `-amount`、`to_account`
   记 `+amount`（不变式见 `app/core/ledger.ts` 的 `balances()`），两边
   UNION ALL 后按账户求余额（对应 `== 账户余额 ==` 一节：`--max-seq`
   已把两个分支都限定到新库的 seq，等价于旧库侧加 `WHERE seq <= …`）：

   ```sql
   WITH movements AS (
     SELECT from_account AS account, -amount AS delta FROM ledger_entries
     UNION ALL
     SELECT to_account AS account, amount AS delta FROM ledger_entries
   )
   SELECT account, sum(delta) AS balance
   FROM movements GROUP BY account ORDER BY account;
   ```

   - 全部账户余额之和恒为 0（每条分录同时记一正一负），丢了分录也还是
     0，只能用来确认 SQL 没写错，查不出缺失；缺失靠上一步的前缀比对和
     下面的逐账户比对。
   - `SECURED:` 开头的账户（平台托管给单个 Job 的 Secured Amount）
     余额都应 ≥ 0。
   - 与旧库按账户逐一比对余额：旧库在恢复点之后还有写入，所以旧库那边
     在 `movements` 的两个 SELECT 里都加上
     `WHERE seq <= <新库的 max(seq)>` 再算（上一步差集里那几条恢复点上
     没提交的分录，也用 `AND id NOT IN (…)` 排除，命令排除不了，有差集
     时回到手工比对），两边应完全一致，特别留意
     `PAYABLE:`、`PAYOUT_PENDING:`、`PAIDOUT:` 三类打款账户与
     `REQUESTER:`。旧库已被删时跳过。

4. **应用能读**（只在事故切换第 8a 步做；演练库不接应用，跳过）：
   用运营账号登录一次（建运营账号见 runbook「创建第一个运营账号
   （#1710）」），打开
   Operator 页面（`/operator` 会跳到分类列表）确认能读数据；再开一个
   带照片的页面确认照片能取出来——照片走 S3，不在数据库恢复范围内，
   但同一天出事时也要确认桶还在。

全部通过后回到演练第 3 步，或事故切换第 6 步（第 4 项在第 8a 步做）。

### 恢复后的外部资金对账（事故切换）

演练不做这一节（演练库不接应用，不会派发任何东西）。在事故切换第 8a
步 Web 起来之后、第 8b 步调度起来之前做。新库停在恢复点，恢复点之后
发生在库外的资金动作新库都不知道；反过来，新库里「还没做」的动作，
外部可能已经做了。两个方向都要核对。

对账里用到的「恢复点」一律取第 1 步记下的时间**再往前放几分钟**，多
查出来的没有坏处，漏查才有。

**闸门**：未决项没有清零之前，调度保持 0；财务冻结打款，不建新批次、
不按任何批次文件转账，除了本节第 3 类明确列出的补登记，也不登记结果。

**本节只给出能安全照做的处理**，其余一律记成**未决项**，交负责人逐项
决定：应用没有「把恢复点之后的业务补回新库」的能力，运营页大多只读，
取消、降价只有 Requester 能做，过期退款由调度在同一轮里生成并派发，
没有可插手的时间窗。下面的补录要往新库写，走**补录一次性任务**（
`refund_backfill_task_definition_family`，#1827）：命令默认只预演，
管理员先把 `refund_backfill_run_task_policy_arn` 临时挂给执行人，
预演输出经两人复核后再正式写入，跑完立即卸下（步骤见第 1 类）。oneoff 与补录任务的 RunTask 权限都是高权限，只给
有管理权限的人。

1. **退款**。用 Stripe 列出恢复点之后创建的 Refund（Dashboard 按时间
   筛选，或 `stripe refunds list -d "created[gte]=<恢复点 Unix 秒>" --limit 100`，
   多页时按 `starting_after` 翻），只看状态为 `succeeded` 和 `pending`
   的：`pending` 的现在就当已退处理，事后变成 `failed` / `canceled` 再
   交负责人；`failed`、`canceled` 的没退成，不补录。
   逐笔看 metadata 里的 `ledgerEntryId`：
   - **新库里有这条分录、但没有未作废的 `gateway_refunds` 记录**：先在新库按
     「退款派发告警（#863）」一节「路径按分录定」的查询判断这条分录走哪条路径。
     原路径：先核对 Stripe 上这笔退款所在的 PaymentIntent 等于新库这单
     `job_payments.payment_intent_id`（补录只会记在首次付款上）；不相等的
     一律按拆分路径列为**未决项**。相等的按下面第 1 类末尾的
     步骤用补录任务补（`--ledger-entry` 填这个 `ledgerEntryId`，
     `--refund` 填退款 id `re_…`，`--amount` 填 Stripe 上实际退出的金额，
     `--refunded-at` 填 Stripe 退款时间）。部分退款（退的比分录金额少）
     命令会自动补一行差额（`gateway_refund_shortfalls`），不用单独处理。
     拆分路径：补录命令会拒绝，也不该补。本节往新库写只走补录任务，拆分
     路径没有受控的写入通道，列为**未决项**：写明分录、Stripe 退款 id、
     所在 PaymentIntent 与金额（新库 `gateway_refund_parts` 里已有同一
     退款 id 的未作废记录不用列），交负责人决定。
   - **新库里没有这条分录**（取消、降价、过期、Dispute 等发生在恢复点
     之后）：**未决项**。这单的钱在新库里还记在 `SECURED:`，调度一起来
     可能照常推进、再退一次或把钱付给 Worker。在未决项清单里写明 Job、
     金额与旧库（或 Stripe）上的结果，交负责人决定。
   - **没有 `ledgerEntryId`**：可能是「付款失败后到账」的自动退款（全额、
     不走账本、不进 `gateway_refunds`）。Refund 对象上看不到幂等键，按
     所属 PaymentIntent 的 `metadata.jobId` 认：只有新库里这单也是付款
     失败（`jobs.status = 'paymentFailed'`，且 `job_payments.failure_reason = 'gateway_error'`）
     时才记下即可；新库里这单是别的状态（例如还在待付款），或来源不明
     的退款，都列为**未决项**，并且这单**不能**按第 2 类重发事件。

   反过来，在新库列出待派发的退款分录——这一列就是 `db:restore-check`
   的 `== 待派发退款 ==` 一节（按上面「连接」的 run-task 示例对新库跑，
   不带 `--max-seq`；下面的 SQL 留作对照）——逐条确认 Stripe 上**没有**
   带这个 `ledgerEntryId` 的退款（打开该单 `job_payments.payment_intent_id`
   对应的 PaymentIntent，看它下面的退款列表；这单有 Top-up 的，Top-up 的
   PaymentIntent 也要逐个看）；有的话按上面第一种子项处理。走拆分路径的
   分录（含 parts 只拆了一部分的）只看 Stripe 上有没有 parts 里还没记的
   那几笔，有就按第一种子项的拆分路径列为未决项。
   查出来的分录里没有付款记录或还没有 PaymentIntent 的，调度本来就会
   跳过，属正常：

   ```sql
   SELECT e.id, e.job_id, e.amount, e.at
   FROM ledger_entries e
   WHERE e.job_id IS NOT NULL
     AND e.to_account LIKE 'REQUESTER:%'
     AND (e.from_account LIKE 'SECURED:%' OR e.from_account = 'FEE')
     AND NOT EXISTS (SELECT 1 FROM gateway_refunds r WHERE r.ledger_entry_id = e.id AND r.voided_at IS NULL)
     AND NOT EXISTS (SELECT 1 FROM gateway_refund_shortfalls s WHERE s.ledger_entry_id = e.id)
     AND (SELECT coalesce(sum(p.amount),0) FROM gateway_refund_parts p WHERE p.ledger_entry_id = e.id AND p.voided_at IS NULL) < e.amount
   ORDER BY e.seq;
   ```

   补录用**补录一次性任务**跑（一次一条分录；金额单位分；`--refund` 是
   `re_…`），手写 SQL 不提供模板。一次性任务定义的镜像是
   `var.image_tag`：这个 `image_tag` 必须是**已经包含补录命令打包产物
   （`build/scheduler/refund-backfill-cli.js`，#1826）的当前部署
   tag**。旧镜像里没有这个文件，用旧 tag 跑会因为找不到文件、任务直接
   失败（日志里是 node 报模块找不到，不是补录命令的固定文案）；这时先
   照「Worker 银行账号加密」一节的 image_tag 提示把 tag 更新为含本产物
   的再跑。另外 `image_tag` 要与当前 web 服务实际部署的 sha 一致（部署工作流只给
   web / scheduler / oneoff 注册新 revision，不更新补录任务定义），否则旧代码会对着
   已迁移的新 schema 写库。管理员先用 `aws ecs describe-services --query
   'services[0].taskDefinition'` 取 web 服务**正在跑的** revision（部署失败时 family
   最新注册的版本未必在跑），再用 `aws ecs describe-task-definition` 对比它和补录
   任务定义的 `containerDefinitions[0].image`（补录 policy 不含这些权限）。对不上时
   把 `image_tag` 设成 web 正在跑的 sha，`terraform apply` 后再从第 1 步开始。
   挂授权要在预演之前：预演本身也要 RunTask，没挂授权时执行人跑不了。步骤：

   1. **管理员临时挂授权**：`refund_backfill_run_task_policy_arn` 默认
      不挂给任何人。执行人由管理员先把 policy 挂上，预演和正式补录都靠它（挂用户或角色按执行
      人用的身份选一个）：

      ```sh
      aws iam attach-user-policy \
        --policy-arn <refund_backfill_run_task_policy_arn> \
        --user-name <执行人>
      # 执行人用角色时改用：aws iam attach-role-policy \
      #   --policy-arn <…> --role-name <执行角色>
      ```

      只有管理员能做这一步，而且要想清楚：这个 policy 的 RunTask 权限
      **等同用任务里注入的 `DATABASE_URL` 跑任意命令**——`--overrides`
      能把 command 换成任何命令，IAM 挡不住这一点；oneoff 的 RunTask
      权限同理且更宽，同样能把命令换成补录（迁移、建运营账号、换密码、
      补录都跑它）。两类权限都只给有管理权限的人。
   2. **预演**：不带 `--confirm` 跑。run-task 示例照上面「连接」一节的
      网络配置（私有子网 + ECS 安全组），任务定义与容器名换补录的；
      `--overrides` 是**整体替换** command，参数要写全（含前面的
      `npm run db:refund-backfill --`）：

      ```sh
      aws ecs run-task \
        --cluster <ecs_cluster_name> \
        --task-definition <refund_backfill_task_definition_family> \
        --launch-type FARGATE \
        --network-configuration 'awsvpcConfiguration={subnets=[<private_subnet_ids 输出，逗号分隔>],securityGroups=[<ecs_security_group_id>],assignPublicIp=DISABLED}' \
        --overrides '{
          "containerOverrides": [
            {
              "name": "refund_backfill",
              "command": ["npm", "run", "db:refund-backfill", "--", "--ledger-entry", "<分录 id>", "--refund", "<re_…>", "--amount", "<实际退款金额，分>", "--refunded-at", "<Stripe 退款时间，ISO>"]
            }
          ]
        }'
      ```

      参数从 Stripe 的 metadata 与 Refund 对象抄，**不要**把
      `DATABASE_URL` 写进 `--overrides`（连接串由任务定义的 secrets
      注入，覆盖它是把库换成别的库）。
   3. **两人复核**预演输出：stdout 是 `预演，未写入。将写入的行：` 加
      JSON（列名与表一致），`ledger_entry_id`、`job_id`、
      `payment_intent_id`、`amount`、`reference`、`created_at` 逐个和
      Stripe 对；部分退款还有一行 `gateway_refund_shortfalls` 的 JSON
      （`shortfall` 是分录金额减退款金额）。命令拒绝执行时打固定文案
      （分录不存在、已有退款或差额记录、金额超过分录金额等），按文案
      处理，不硬重试。看日志：日志流是
      `refund-backfill/refund_backfill/<任务 id>`：

      ```sh
      aws logs tail /<project>/<environment>/scheduler \
        --log-stream-name-prefix refund-backfill/refund_backfill --since 30m
      ```
   4. **正式补录**：执行人带 `--confirm` 再跑同一条命令（第 2 步的
      `command` 数组末尾加 `"--confirm"`）。stdout 变成
      `已提交。写入的行：` 加同样的 JSON，核对内容与预演一致。多笔退款
      逐条跑，一笔一个任务。
   5. **立即收回并核对**：跑完马上卸下，并核对没挂在任何人身上：

      ```sh
      aws iam detach-user-policy \
        --policy-arn <refund_backfill_run_task_policy_arn> \
        --user-name <执行人>
      # 对应 attach-role-policy 的用 detach-role-policy。

      aws iam list-entities-for-policy \
        --policy-arn <refund_backfill_run_task_policy_arn> \
        --query 'PolicyUsers[].UserName'
      aws iam list-entities-for-policy \
        --policy-arn <refund_backfill_run_task_policy_arn> \
        --query 'PolicyRoles[].RoleName'
      aws iam list-entities-for-policy \
        --policy-arn <refund_backfill_run_task_policy_arn> \
        --query 'PolicyGroups[].GroupName'
      ```

      三个列表都必须是空；还有残留就逐个 detach，清零为止。

   「一分没退、只有差额」的 shortfall（分录被封顶：
   `gateway_refund_shortfalls` 里有行、`gateway_refunds` 里没有未作废的
   行）**命令补不了**——补录以 Stripe 退款为准，没有退款就没有可补的行，列为
   **未决项**交负责人。

   Stripe 的幂等键只保留 24 小时，过期后重放会真的再退一次，**不能指望
   幂等键挡住**。
2. **收款**。按事件找，不按 PaymentIntent 的创建时间找（恢复点之前创建、
   之后才成功的会漏）：`stripe events list --type payment_intent.succeeded -d "created[gte]=<恢复点 Unix 秒>" --limit 100`，
   逐个看 PaymentIntent metadata 里的 `jobId`：
   - **重发前先查退款**：打开这个 PaymentIntent，看它下面有没有任何
     退款。**有退款的一律不重发**，列为未决项——新库里待付款的单重发
     后会直接转成可接单、记上 Secured，而钱已经退回给 Requester。
   - **新库里有这单、还停在待付款或付款失败，且 PaymentIntent 没有退款**：
     重发这个事件补上状态。
     处理靠 Job 状态的条件转移防重放，重发是安全的（见
     `app/routes/payments.stripe.webhook.ts`）；付款失败的单重发会走
     「失败后到账」的自动退款，网关对已退过的会报已退，不会重复退。
     Dashboard（Workbench 的 Webhooks）只能重发 15 天内的事件；更早的用
     `stripe events resend <evt_…> --webhook-endpoint=<we_…>`（30 天内）。
     Web 一起来就做，免得 Requester 以为没付、又付一次。
   - **新库里没有这单**（恢复点之后才发布）：**未决项**。重发什么都补
     不上（找不到 Job 的事件一律忽略），钱扣了平台上却没有这张单。先查
     旧库（旧库已删就查网银打款记录）这单走到了哪一步，写进未决项清单：
     没派出、没打款的，负责人通常会决定全额退款；已经完工或已经付给
     Worker 的，不能简单退款，由负责人决定。
3. **打款**。以网银的实际转账记录为准，和旧库（旧库已删就只看网银）
   恢复点之后的批次登记对照：
   - **新库里有这个批次行、还是「待转账」，旧库登记了「已转账」且网银
     确有这笔**：财务在批次明细页把这一行**逐行**补登记成「已转账」，
     填网银流水号；**不要用全批登记**，同批里别的行未必转过。这是闸门里
     唯一允许的登记。
   - **网银有、旧库没有登记的转账**（停机期间按批次文件转出的，第 1 步
     记下的那些）：**未决项**。
   - **新库里有这个批次行、还是「待转账」，旧库登记了「转账失败」**：
     **未决项**。失败的金额在旧库里已经回到应付，可能已经进了恢复点之后
     的新批次并转了账，新库里这一行却还是待转账，照它转就是第二次。
   - **新库里没有这个批次**（恢复点之后建的）：**未决项**。不要在新库
     重新建批去凑：建批会把新库当前所有 `PAYABLE:` 余额一次入批，金额和
     网银实际转出的对不上。
   - **收款账户**：比对旧库 `worker_bank_accounts` 在恢复点之后的变更
     （旧库已删就通知所有在恢复点之后可能改过账户的 Worker 核对）。改过
     账户的 Worker 列为未决项，新库里还是旧账户，照它打款可能打给错误的
     账户。
   - 凡是列为未决项的 Worker，新库里他的**全部**「待转账」行一起冻结，
     处理完之前也不进新批次。

**清零**：未决项清单里每一项都有负责人签字的处理结论、并已执行，才
进事故切换第 8b 步。清单和结论贴到事故记录里。
### 照片误删恢复

照片桶（`infra/s3.tf`，桶名来自 `photo_bucket_name`）现状
`photo_bucket_versioning = false`：**没有版本化，对象一旦删除就永久
丢失，无法恢复**。生产只有这一个桶，照片（Job 照片、完工照片、证件类
照片）删错只能靠人重新上传。

应用的 IAM 用户（`infra/s3.tf` 的 `aws_iam_user_policy`）只有
`s3:GetObject` / `s3:PutObject`，**没有 DeleteObject**：应用层删不掉
照片，误删只可能来自人在控制台或用别的凭据执行 CLI。所以：

- 人工删除前务必核对前缀与对象名；批量删除（`aws s3 rm`、清空桶）前
  先 `aws s3 ls` 核对桶与对象数，确认不是照片桶。
- 是否给桶开版本化（开了误删可恢复，但证件照片的旧版本也会继续保存，
  属于个人隐私数据存储方式的变化）由 #1756 由人决定，本仓库不擅自改。

如果之后开了版本化，恢复方法记录在这里备查（照片对象的 Key 就是
ref，一个 UUID，见 `app/photos/s3-photo-store.ts`）：

```sh
# 列出对象的历史版本与删除标记（删除不是真删，是插一条删除标记）
aws s3api list-object-versions \
  --bucket <photo_bucket_name> \
  --prefix <照片 ref>

# 把 IsLatest 为 true 的那条 DeleteMarker 的版本删掉，对象就恢复可见
aws s3api delete-object \
  --bucket <photo_bucket_name> \
  --key <照片 ref> \
  --version-id <删除标记的 VersionId>
```

被覆盖（同 Key 重新上传）的旧版本同样在 `list-object-versions` 的
`Versions` 里，用 `aws s3api get-object --version-id <旧版本 VersionId>`
取回。
