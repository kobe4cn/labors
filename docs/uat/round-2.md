# Labors 第二轮验收（UAT）指引

> 基线：`0677c1f0`（2026-12-15 的 main）。本文的步骤都在浏览器里实际走过，结果写在每段后面。
> 本文取代 `round-1.md` 的环境部分（第 1–5 节）。round-1 的剧本仍可参考，但它的起库和取验证码方法已经不能用。

## 0. 本轮范围

- 按角色注册：新号码注册 Requester 和 Worker，Worker 注册后填资料（服务区域、Category、Equipment、银行账户、Credential）。
- 主线：发单 → 推送提醒 → 抢单 → 签到或取货 → 完工照片 → 打回 → 重交 → 验收 → 评分 → 打款。
- 支线：Favorite 优先期、Block、时间冲突、Variation、Dispute 及裁决、持牌类单、改价、取消、放弃、聊天、权限。
- **不在本轮**：自动抢单（#1111，只有 ADR 0014，代码没做）；Worker 列表实时刷新（SSE，#1108）；质保 Claim 页面（#1483）。

## 1. 原则：复用现有容器，不新起容器

本机已有的中间件容器（Apple `container`）和其他项目共用：

| 容器 | 用途 | 本轮只新建 |
|---|---|---|
| `postgres-server` | PostgreSQL，localhost:5432 | 库 `labors_uat` |
| `seaweedfs` | S3 兼容对象存储，localhost:8333 | bucket `labors-uat-photos` |

**不要 `container run` 新的 Postgres 或对象存储。** 只在现有容器里新建库和 bucket，验收结束后删掉这两样即可。不要动容器里其他项目的库和 bucket。

## 2. 准备独立的验收目录

流水线会不断往 main 合代码。验收用一个固定版本的独立目录：

```bash
cd ~/dev/labors && git fetch origin
git worktree add --detach ~/labors-uat origin/main
cd ~/labors-uat && npm ci
```

## 3. 在现有容器里建库和 bucket

```bash
# 库：用 postgres-server 的超级用户建，属主给开发用的角色（开发 .env 的 DATABASE_URL 里那个用户）
container exec postgres-server psql -U <超级用户> -c "CREATE DATABASE labors_uat OWNER <开发角色>"

# bucket：在 seaweedfs 里建，属主和开发 bucket 相同
container exec seaweedfs sh -c 'echo "s3.bucket.create -name labors-uat-photos -owner <开发 bucket 的属主>" | weed shell'
```

## 4. 写 `~/labors-uat/.env`

从开发用的 `.env` 里**只挑**下面这些，不要整个拷过来：

```
DATABASE_URL=<开发库的连接串，库名改成 labors_uat>
S3_ENDPOINT=<同开发>
S3_ACCESS_KEY_ID=<同开发>
S3_SECRET_ACCESS_KEY=<同开发>
S3_BUCKET=labors-uat-photos

# 开发环境不配这三项就启动不了（#1507）。故意填假值：所有短信都会发送失败，
# 不会给演示号码（可能是陌生人的真实号码）发真短信。
AWS_SMS_REGION=ap-southeast-2
AWS_SMS_ACCESS_KEY_ID=UAT_DUMMY_NO_REAL_SMS
AWS_SMS_SECRET_ACCESS_KEY=UAT_DUMMY_NO_REAL_SMS

# 地址补全：开发环境不配就启动不了（#1360），用开发 .env 里的测试 key。
ADDRESSFINDER_KEY=<同开发>
ADDRESSFINDER_SECRET=<同开发>
```

`chmod 600 .env`。Stripe 必须配（#1452 起开发环境不配就启动不了，也不再有模拟支付）：在 `.env` 里填 `STRIPE_SECRET_KEY`（`sk_test_` 开头）、`STRIPE_PUBLISHABLE_KEY`（`pk_test_` 开头），用 Stripe 测试卡（如 `4242 4242 4242 4242`）付款；另开一个终端跑 `stripe listen --events payment_intent.succeeded,payment_intent.payment_failed,payment_intent.canceled --forward-to localhost:5173/payments/stripe/webhook`，把它打印的 `whsec_...` 填进 `STRIPE_WEBHOOK_SECRET`，否则付完款工单会一直停在「等待付款」。不配 Google 翻译（显示原文）。

## 5. 建表、建账号、灌演示数据，启动

```bash
npm run db:migrate && npm run db:seed && npm run db:seed-demo
npm run dev -- --port 5173 --strictPort 2>&1 | tee /tmp/labors-uat.log
# 另一个终端：调度进程（推送新单、自动验收、过期等都靠它），10 秒推进一次方便观察
ADVANCE_INTERVAL_MS=10000 npx tsx app/scheduler-cli.ts 2>&1 | tee /tmp/labors-uat-scheduler.log
```

| 账号 | 手机号 | 角色 |
|---|---|---|
| requester-1 | 021 000 0001 | Requester，演示 Job 都在它名下 |
| worker-1 | 021 000 0002 | Worker，有演示资质（plumber） |
| worker-2 | 021 000 0003 | Worker |
| operator-1 | 021 000 0004 | Operator，财务权限 |
| operator-2 | 021 000 0005 | Operator，普通权限 |

### 登录

短信发不出去，页面会提示 "Failed to send the text message…"（这本身是一条验收点）。验证码用脚本取：

```bash
npx tsx scripts/dev-login-code-cli.ts "021 000 0001"   # 输出 6 位验证码，不发短信；同一号码 60 秒内只能取一次
```

然后回到登录页，在 "Enter verification code" 里填这 6 位数字。登录页上 "printed in the server log" 的提示已经过时，以本节为准。

**多角色同时测**：登录状态按主机名保存。同一个浏览器里用不同主机名分别登录，例如 `localhost:5173`（Requester）、`w1.localhost:5173`、`w2.localhost:5173`、`nw.localhost:5173`（新 Worker）、`op.localhost:5173`、`op2.localhost:5173`。

**位置**：签到和完工时浏览器会要位置权限。允许或拒绝都能提交（拒绝时不带坐标）。

## 6. 验收剧本

每步记下“通过”，或者“问题 + 截图”。✅ 表示本轮已实测通过。

### A. 注册

1. ✅ 新号码登录，不带角色 → 停在选角色页；选 Worker → 落到 `/worker/jobs`。
2. ✅ 新 Worker 的列表显示 "No open jobs"。**注意**：页面不会提示先填资料（#1535）。
3. ✅ `/worker/me` 不填直接保存 → 浏览器拦下必填项。
4. ✅ 填 home suburb（如 Ponsonby / Auckland）、半径 20km、Category（Gardening、Delivery）、Equipment（Car）→ "Saved."。
5. ✅ 银行账户：填错格式（`12-3456-1234567-1`）被拒；填对（`12-3140-0123456-00`）后只显示掩码。已知：被拒后表单被清空。
6. ✅ Credential：申请 plumber（填证号、传照片）→ 显示 Under review。
7. 新号码选 Requester → 落到 Requester 首页，能直接发单。

### B. 发单与推送

1. ✅ requester-1 发园艺单，价格 NZ$150 → 预览显示 Service Fee NZ$7.80，Worker 到手 NZ$150 → "Post at this price"。
2. ✅ 调度日志出现推送，符合条件（Category、Equipment、距离）的 Worker 在通知页收到 "new job available"。短信失败只记日志。
3. 已知：新单通知点进去回到通知页本身，不能直达这张单（#1534）。

### C. 主线：抢单到验收

1. ✅ 新 Worker 抢单 → 进入 Assignment 页；Requester 收到 "grabbed" 通知。
2. ✅ 签到 → 时间线记下签到时间。已知：离时间窗口还有约 18 小时就能签到，待确认是否符合规则。
3. ✅ 只传 1 张完工照片 → 被拒（"Not enough photos"），备注保留；传 2 张 → 成功。照片存进 seaweedfs 的 `labors-uat-photos`，页面能显示。
4. ✅ Requester 打回（写原因、附照片）→ Worker 看到原因和照片 → 重新提交。已知：Requester 自己的页面上看不到刚写的打回原因。
5. ✅ Requester 验收 → 弹窗写明 "worker will receive NZ$150" → 确认 → 评 5 分 → Favorite。
6. ✅ 验收后 Worker 只能看到 suburb，显示质保截止日期；收入页 "Ready for payout" NZ$150。

### D. 打款（operator-1）

1. ✅ 有 Worker 没填银行账户时，他被列在 "Missing bank account"，不算进本次可打款金额。已知：没有显示名的 Worker 显示为 "Unknown user"（#1396、#1536）。
2. ✅ Worker 填好银行账户后 Run payout → 生成批次，明细每行 Pending transfer → 下载 CSV，金额和掩码账号正确。
3. ✅ operator-2 打开 `/operator/payouts`、`/operator/recoveries` → 403。
4. 已知：打款后 Worker 收入页三个数都是 0，转账中的钱看不到（#1314）。

### E. 支线

| # | 场景 | 步骤 | 期望 | 结果 |
|---|---|---|---|---|
| E1 | Favorite 优先期 | 收藏某 Worker 后发同类单 | 只推给他；别人列表里没有，直接打开 404 | ✅ |
| E2 | Block | 在 Job 页拉黑 Worker（要先取消 Favorite）后发单 | 不推给他，他看不到，直接打开 404 | ✅ |
| E3 | 时间冲突 | Worker 已有重叠时间的单时打开新单 | 抢单按钮灰掉，提示时间重叠 | ✅ |
| E4 | 送货单 + Variation | 抢送货单 → 取货（拒绝定位也能提交）→ 提出 Variation NZ$20 → Requester 批准 | 追加 Service Fee NZ$1；批准后 Requester 页更新 | ✅；已知：Worker 看不到批准状态，也没有通知（#1534） |
| E5 | Dispute | 同一单打回两次 → "Open a Dispute" | 状态 In dispute | ✅ |
| E6 | 裁决 | operator-2 提交 60/40 拆分 → operator-1 确认 | Worker 得 60，退 Requester 40；双方显示 "Decision confirmed" | ✅；已知：徽章仍是 "In dispute"（#956），双方都没有通知（#1534） |
| E7 | 持牌类单 | 发水管单 | 自动要求 plumber 资质；只推给有资质的 Worker | ✅ |
| E8 | 资质审批 | Operator 批准 E7 前申请的 plumber（必须填有效期）→ 新 Worker 勾上 Plumbing | 新 Worker 看到水管单 | ✅；已知：没有审批结果通知（#1534） |
| E9 | 改价 | 未被抢的单 120 → 130 | Service Fee 变成 NZ$6.80 | ✅ |
| E10 | 取消（未被抢） | 取消 | 弹窗列出全额退款（Job 价格 + Service Fee）→ Cancelled，Worker 列表里消失 | ✅ |
| E11 | 聊天 | 直接打开 `/assignments/<id>/chat`，双方互发 | 双方都能看到，对方收到 chatMessage 通知 | ✅；已知：页面上没有入口（#1481） |
| E12 | 放弃 | Worker 在 Assignment 页 "Abandon this assignment" | 弹窗提示扣可靠度；确认后扣 5 分，单回到可抢 | ✅；已知：Requester 没有通知（#1534） |
| E13 | 取消（已抢未签到） | Requester 取消 | 退 Job 价格，不退 Service Fee | 未测 |
| E14 | 取消（已签到） | Requester 取消 | 付 Call-out Fee | 未测 |
| E15 | Rework 裁决 | Operator 选 Order Rework | 退回返工，每个 Dispute 只能用一次 | 未测 |
| E16 | 中文界面 | 切换语言 | 术语按译名表 | 未测 |
| E17 | Worker 给 Requester 评分 | 验收后 | 能评分 | 未测 |

### F. 按时间自动发生的事（调度进程）

- 验收提交后 72 小时没处理自动验收；打回后 48 小时转 Dispute；时间窗口开始前 24 小时提醒加价；开始时仍没人抢则过期退款。可以把单的时间窗口设近一些观察，或者看调度日志。
- 已知：短信一直失败时，这些提醒每轮都重试，没有上限（#1533）。

## 7. 本轮发现的问题

| 问题 | 票 |
|---|---|
| 打款后 Worker 收入页看不到转账中的钱 | #1314 |
| Dispute 结案后徽章仍是 "In dispute" | #956 |
| 短信失败时提醒无限重试 | #1533 |
| Variation、裁决、资质审批、放弃没有通知；新单通知点不进单 | #1534 |
| 新 Worker 注册后没有引导填资料 | #1535 |
| Operator 页面上无显示名的 Worker 显示 "Unknown user" | #1396、#1536 |
| 没有聊天入口 | #1481 |
| 登录页提示 "printed in the server log" 已过时 | — |
| "Expected to go public" 在没有优先候选时仍显示约 40 分钟 | — |
| 银行账号校验失败后表单被清空 | — |
| Requester 页面看不到自己写的打回原因 | — |
| 离时间窗口约 18 小时就能签到（待确认规则） | — |

## 8. 收尾

```bash
# 在各自终端 Ctrl-C 停掉 dev 和调度进程，然后只删本轮建的库和 bucket，不停容器：
container exec postgres-server psql -U <超级用户> -c "DROP DATABASE labors_uat"
container exec seaweedfs sh -c 'echo "s3.bucket.delete -name labors-uat-photos" | weed shell'
cd ~/dev/labors && git worktree remove --force ~/labors-uat
```
