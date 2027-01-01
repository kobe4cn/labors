# Labors 第三轮验收（UAT）指引

> 基线：`715b8997`（2026-12-21 的 main，第二轮以来合并了约 500 个提交）。
> 第 0–5 节是环境搭建，按本机实际搭过的步骤写；第 6 节是按角色的验收剧本；第 7 节是代理在 2026-12-21 实际走查的结果；第 8 节是本轮发现的问题；第 9 节是收尾。
> 本文取代 `round-2.md` 的环境部分。round-2 第 5 节「回到登录页填码」的取码方法在 #2418 合并前走不通，见 5.2。

## 0. 本轮范围

第二轮之后新上的功能都在本轮：Organization（成员、付款上限、组织付款方式）、改价与补付（Top-up）、Variation、取消退款、Dispute 四眼裁决（普通运营提交、财务确认或驳回）、质保 Claim 与另派返修、Recovery、Ban、Auto-Grab Rule、Tier 与开放阶段、Worker 列表实时刷新、外部退款登记、对账页、中文界面和机器翻译。

**短信默认不发真实**：本地环境的短信凭据故意填假值（第 4 节），所有短信都会失败、只记日志；`SMS_ALLOWLIST` 没配时名单过滤不生效，每条短信都走到 AWS、失败只记日志。验证码用脚本取（5.2）。和用户一起正式走 UAT 时，如果要发真短信：换成真实 AWS 沙箱凭据，并把用户的真实号码写进 `SMS_ALLOWLIST`（见第 4 节，#2471）——名单内的号码走真实 AWS，名单外的号码不调 AWS、新单推送整条跳过。

## 1. 原则：复用现有容器，不新起容器

| 容器 | 用途 | 本轮新建 |
|---|---|---|
| `postgres-server` | PostgreSQL，localhost:5432 | 验收库 `labors_uat_r3`、测试库 `labors_qa_uat_test` |
| `seaweedfs` | S3 兼容对象存储，localhost:8333 | bucket `labors-uat-r3-photos` |

只在现有容器里新建库和 bucket，不动容器里其他项目的库和 bucket（包括第二轮留下的 `labors_uat`、`labors-uat-photos`）。

## 2. 独立的验收目录

```bash
cd ~/dev/labors && git fetch origin
git worktree add --detach ~/labors-uat origin/main    # 已有这个目录时：cd ~/labors-uat && git checkout --detach origin/main
cd ~/labors-uat && npm ci && npx react-router typegen
```

验收期间不要在这个目录里切版本；流水线合进 main 的新代码要等下一轮。

## 3. 建库和 bucket

```bash
# 验收库（crm 是 postgres-server 上的测试账号）
psql postgres://crm:crm@localhost:5432/postgres -c "CREATE DATABASE labors_uat_r3 OWNER crm"

# 测试库（给 vitest 集成测试 / e2e 用，和验收库分开）
~/.config/labors-qa/pgdb.sh mk uat_test      # 建 labors_qa_uat_test，连接串写到 ~/.config/labors-qa/uat_test.url

# bucket：属主和开发 bucket 相同
container exec seaweedfs sh -c 'echo "s3.bucket.create -name labors-uat-r3-photos -owner <开发 bucket 的属主>" | weed shell'
```

跑测试时：`DATABASE_URL=$(cat ~/.config/labors-qa/uat_test.url) npx vitest run <文件>`；e2e 同理把 `DATABASE_URL` 指到测试库。

## 4. 写 `~/labors-uat/.env`（权限 600）

从开发 `.env` 里**只挑**下面这些键，不要整个拷过来：

```
DATABASE_URL=postgres://crm:crm@localhost:5432/labors_uat_r3
SESSION_SECRET=<新生成：openssl rand -hex 32>

S3_ENDPOINT=<同开发>
S3_ACCESS_KEY_ID=<同开发>
S3_SECRET_ACCESS_KEY=<同开发>
S3_BUCKET=labors-uat-r3-photos

# 开发环境不配就启动不了。短信有两种配法：
# ① 默认（本地自查）：下面三行 AWS 配置故意填假值，所有短信都发送失败、
#    只记日志，不会给演示号码发真短信；验证码用脚本取（5.2），
#    SMS_ALLOWLIST 留空。
# ② 和用户正式走 UAT（#2471）：三行 AWS 换成真实 AWS 沙箱凭据（沙箱只能
#    发到已在沙箱里验证过的号码，用户的真实号码要先验证），并把用户的
#    真实号码写进 SMS_ALLOWLIST（逗号分隔）——名单内的号码才发得出去，
#    名单外的号码不调 AWS，登录进填码步骤（取码仍用脚本）、新单推送
#    整条跳过。
AWS_SMS_REGION=ap-southeast-2
AWS_SMS_ACCESS_KEY_ID=UAT_DUMMY_NO_REAL_SMS
AWS_SMS_SECRET_ACCESS_KEY=UAT_DUMMY_NO_REAL_SMS
SMS_ALLOWLIST=

# 真实外部服务（测试账号）
ADDRESSFINDER_KEY=<同开发>
ADDRESSFINDER_SECRET=<同开发>
LINZ_API_KEY=<同开发>
GOOGLE_TRANSLATE_API_KEY=<同开发>      # 配了才有「机器翻译 / 查看原文」
STRIPE_SECRET_KEY=<sk_test_ 开头，只能是测试密钥>
STRIPE_PUBLISHABLE_KEY=<pk_test_ 开头>
STRIPE_WEBHOOK_SECRET=<stripe listen --print-secret 的输出>
```

## 5. 建表、种数据、启动

### 5.1 建表与种子

```bash
cd ~/labors-uat
npm run db:migrate
npm run db:seed        # 账号 requester-1、worker-1、worker-2、operator-1（finance）、operator-2（general），演示 Organization
npm run db:seed-demo   # 10 多张各状态的演示 Job、Organization 演示单（Member requester-2）、放弃单、Dispute 单
```

### 5.2 启动三个常驻进程（各开一个终端）

```bash
# ① 开发服务器
cd ~/labors-uat && npm run dev -- --port 5173 --strictPort

# ② 调度进程（推送、超时、自动验收、退款派发……；10 秒一轮）
cd ~/labors-uat && (set -a; . ./.env; set +a; ADVANCE_INTERVAL_MS=10000 npx tsx app/scheduler-cli.ts)

# ③ Stripe 回调转发：付款和退款事件都要转，否则退款会一直停在 "Refund processing"
stripe listen \
  --events payment_intent.succeeded,payment_intent.payment_failed,payment_intent.canceled,charge.refunded,refund.created,refund.updated,refund.failed \
  --forward-to localhost:5173/payments/stripe/webhook
```

调度日志里每条推送都会有 `sms failed …: SmsSendError`，这是默认假短信凭据（第 4 节 ①）的预期结果，不是问题。换成联合 UAT 配置（真凭据 + `SMS_ALLOWLIST`，第 4 节 ②）后：名单内的 Worker 发真短信、不再有这条报错；名单外的 Worker 在抢名额之前就被跳过，日志里连推送记录都没有（不发、不占当日上限，#2471）。

### 5.3 登录与取验证码

取码脚本（同一号码 60 秒内只能要一次码）：

```bash
cd ~/labors-uat && (set -a; . ./.env; set +a; npx tsx scripts/dev-login-code-cli.ts "021 000 0001")
```

- **#2418 合并后**：登录页填号码 → "Send code"。短信发不出去时页面仍进入 "Enter verification code"，顶部提示用脚本取码；把脚本输出的 6 位码填进去 → "Log in"。
- **#2418 合并前**（基线 `715b8997` 就是这样）：短信失败后页面停在填号码那一步，报 "Failed to send the text message…"，到不了填码步骤。临时办法：先用脚本取码，再在浏览器开发者工具的 Console 里直接提交登录表单：

```js
// 在 http://<主机名>:5173/login 页面的 Console 里执行，phone 和 code 换成自己的
const f = Object.assign(document.createElement("form"), { method: "post", action: "/login" });
for (const [k, v] of Object.entries({ intent: "verify", phone: "021 000 0001", code: "123456", redirectTo: "/" }))
  f.append(Object.assign(document.createElement("input"), { type: "hidden", name: k, value: v }));
document.body.append(f); f.submit();
```

### 5.4 多角色同时登录

登录状态按主机名分开保存，所以每个角色用一个主机名（`*.localhost` 都指向本机，不用改 hosts）：

| 角色 | 主机名 |
|---|---|
| requester-1 | `http://localhost:5173` |
| requester-2 | `http://r2.localhost:5173` |
| worker-1 | `http://w1.localhost:5173` |
| worker-2 | `http://w2.localhost:5173` |
| operator-1（财务） | `http://op.localhost:5173` |
| operator-2（普通） | `http://op2.localhost:5173` |
| 新注册的 Requester / Worker | `http://nr.localhost:5173` / `http://nw.localhost:5173` |

### 5.5 签到和提交凭证时的定位权限

Worker 签到、提交完工凭证时浏览器会弹位置权限。允许或拒绝都可以提交（拒绝时 Requester 那边显示 "Location not provided"）。两种都试一次。

### 5.6 让时间窗口「到点」

签到最早在 Time Window 开始前 1 小时。不想等时，在**验收库**里把那张单的时间窗口挪到现在（只对 `labors_uat_r3` 做）：

```bash
psql postgres://crm:crm@localhost:5432/labors_uat_r3 -c \
  "update jobs set time_window_start=now()-interval '10 minutes', time_window_end=now()+interval '110 minutes' where id='<jobId>'"
```

48 / 72 小时这类规则也可以用同样的办法把对应时间戳往前拨（字段见 6.J「时间存在哪」）。

## 6. 验收剧本

> 按代码 `715b8997`（origin/main）起草，界面文案取自 `app/i18n/en`，括号里是 `app/i18n/zh-CN` 的译文。每步记「通过」或「问题 + 截图」。
> 「路由」列给的是 `app/routes/` 下的文件，方便对照代码。标了「待实测」的是从代码推出来、还没在浏览器里走过的。

### 6.0 账号、主机名与通用约定

| 简称 | 账号 | 手机号 | 主机名 | 说明 |
|---|---|---|---|---|
| R1 | requester-1 | 021 000 0001 | `localhost:5173` | 演示 Job 都在它名下；是演示组织 "Demo Organization Ltd" 的 Admin |
| R2 | requester-2 | 021 000 0006 | `r2.localhost:5173` | seed-demo 建的，演示组织的 Member，**付款上限为 "Not authorised"** |
| W1 | worker-1 | 021 000 0002 | `w1.localhost:5173` | 有 plumber 资质，有银行账户，名下有演示 Assignment；**种完演示数据后在途单已达 Newcomer 上限，抢不了新单**（先在 H5 把 Tier 门槛调低，或主线用 W2 / NW） |
| W2 | worker-2 | 021 000 0003 | `w2.localhost:5173` | 没有银行账户 |
| OP1 | operator-1 | 021 000 0004 | `op.localhost:5173` | 财务（finance） |
| OP2 | operator-2 | 021 000 0005 | `op2.localhost:5173` | 普通（general） |
| NR | 新 Requester | 021 999 0001 | `nr.localhost:5173` | A 段注册 |
| NW | 新 Worker | 021 999 0002 | `nw.localhost:5173` | A 段注册 |

- **演示 Job**（`app/db/seed-demo.ts`）：可抢的有 "Pick up timber from PlaceMakers"（delivery，NZ$85）、"End-of-tenancy clean, 2-bedroom unit"（NZ$320）、"Clear garage rubbish to the tip"（NZ$160）。已被抢的有 "花园修剪与绿植垃圾清运"（W1，grabbed）、"Assemble two flat-pack wardrobes"（W2，checkedIn）、"Fix leaking bathroom tap"（W1，evidenceSubmitted）、"Water-blast exterior walls"（W2，rejected）、"Move a three-seater sofa…"、"Move packed boxes…"（W1，accepted）、"Steam-clean lounge carpet"（W2，disputed）。另外有组织单 "Office garden tidy-up before client visit"（W1 已抢），以及 W2 在开始后放弃的 "Clear fallen branches after the storm"（expired）。
- **金额口径**：Service Fee = Job 价格 × 5% + NZ$0.30（NZ$150 → NZ$7.80，NZ$130 → NZ$6.80）。完工照片最少 2 张。园艺 Call-out Fee NZ$40，质保 7 天；plumbing 的 Call-out Fee 是 NZ$80，质保 90 天，要 plumber 资质。
- **时间约定**：签到（取货）最早在 Time Window 开始前 1 小时（`app/core/check-in-rejected.ts`）。离开始不到 1 小时发的单没有 Favorite 期和 Priority Window，直接对所有人公开（`app/core/open-phase.ts`）。所以 C 段主线单的开始时间建议设在发布后 40–50 分钟。
- **Stripe**：个人发单付款用测试卡 `4242 4242 4242 4242`（任意未来日期，任意 CVC）。`stripe listen` 除 payment_intent.* 外，还要转发 `charge.refunded,refund.created,refund.updated,refund.failed`（`app/payments/stripe-webhook.server.ts` 处理这些事件），否则退款一直显示 "Refund processing"。
- **语言**：右上角 "Language"（语言）切换（`lang.tsx`）。登录状态按主机名分开保存。

### A. 注册与资料

| # | 谁 / 主机名 | 页面 | 操作 | 期望 | 路由 |
|---|---|---|---|---|---|
| A1 | NR / nr. | `/login` | 填 021 999 0001 → "Send code" | #2418 合并后：进入 "Enter verification code"，顶部提示短信没发出、用脚本取码，下方 dev 提示写着 `npx tsx scripts/dev-login-code-cli.ts "<phone>"`。#2418 合并前：停在号码步骤报 "Failed to send the text message…"，按 5.3 的临时办法登录 | login.tsx |
| A2 | NR | `/login` | 用脚本取验证码填入 → "Log in" | 进入 "Choose your role"，选 "Requester — post jobs with a fixed price" → 进入 `/requester/jobs`，显示 "No jobs yet" | login.tsx、requester.jobs.tsx |
| A3 | NR | `/account` | "Display name" 填 "UAT Requester" → "Save" | 保存成功；之后 Operator 页面显示这个名字 | account.tsx |
| A4 | NW / nw. | `/login` | 021 999 0002 登录，选 "Worker — grab and complete jobs" | 进入 `/worker/jobs`，显示 "Profile incomplete" 和链接 "Complete your profile"（或 "Finish your profile to see matched jobs"） | worker.jobs.tsx |
| A5 | NW | `/worker/me` | 不填直接 "Save" | 浏览器拦下必填项 | worker.me.tsx |
| A6 | NW | `/worker/me` | "Home suburb" 填 Ponsonby，"City" 填 Auckland，"Service radius (km)" 填 20，Categories 勾 Gardening、Delivery，Equipment 勾 Car → "Save" | 显示 "Saved."；`/worker/jobs` 不再提示资料不全，列出符合条件的演示单 | worker.me.tsx |
| A7 | NW | `/worker/me` "Bank account for payouts" | 先填 `12-3456-1234567-1` → "Save"，再填 `12-3140-0123456-00` | 第一次被拒（"Enter the bank account number as BB-bbbb-AAAAAAA-SSS…" 或 "This bank / branch number doesn't exist…"）；第二次显示 "Bank account saved."，"Currently saved" 只显示掩码 | worker.me.tsx |
| A8 | NW | `/worker/me` "Tier" / "Reliability" | 查看 | 显示 "Newcomer"、"Concurrent job limit" 3、"Reliability score" 100、"No deductions yet." | worker.me.tsx |
| A9 | NW | `/worker/credentials` | "Credential type" 选 plumber，"Licence number" 填 `PL 123456`，"ID photo" 传一张图 → "Submit application" | 列表出现一行，状态 "Under review" | worker.credentials.tsx |
| A10 | OP2 / op2. | `/operator/credentials` | 找到 NW 那一行；"Expiry date" 先留空 → "Approve"，再填一年后的日期 → "Approve" | 留空时报 "Enter a future date in YYYY-MM-DD format."；填了日期后这一行从列表消失 | operator.credentials.tsx |
| A11 | NW | `/worker/notifications` | 打开通知 "Your Credential has been verified." | 直接跳到 `/worker/credentials`，状态 "Verified" | worker.notifications.tsx、`app/notifications/notification-link.ts` |
| A12 | OP2 | `/operator/credentials` | 另让 NW 申请一条 electrician → "Reject" | NW 收到 "Your Credential was rejected…"，状态 "Rejected" | 同上 |

### B. Organization

| # | 谁 / 主机名 | 页面 | 操作 | 期望 | 路由 |
|---|---|---|---|---|---|
| B1 | R1 | `/requester/organizations` | 查看 | 有 "Demo Organization Ltd"，角色 "Admin"，链接 "Jobs"、"Members"、"Payment method" | requester.organizations.tsx |
| B2 | NR | `/requester/organizations/new` | NZBN 填 12 位 → "Register"；再改成 13 位数字 | 先报 "NZBN must be 13 digits"；改好后注册成功，NR 是 Admin | requester.organizations.new.tsx |
| B3 | R1 | `/requester/jobs/new` | "Publish as" 选演示组织，填完 → "Confirm and pay" → "Post at this price" | 演示组织还没有付款方式：提示 "This Organization doesn't have a payment method on file yet. Please contact an admin." | requester.jobs.new.tsx |
| B4 | R1 | `/requester/organizations/<orgId>/payment-method` | "Add payment method" → 填卡 4242… → "Save payment method" | 显示 "Payment method saved."，卡片显示 Type "Card"、Brand、"Last 4 digits" 4242 | requester.organizations.$orgId.payment-method.tsx |
| B5 | R1 | `…/members` | "Phone number" 填一个没注册的号码（如 021 999 0099）→ "Add member" | "Couldn't add this member. Check the number belongs to a registered Requester…" | requester.organizations.$orgId.members.tsx |
| B6 | R1 | `…/members` | 填 021 999 0001（NR）→ "Add member"；再加一次 | 第一次 "Member added"，表格多一行 Member，"Payment limit" 显示 "Not authorised"；第二次 "This phone number is already a member" | 同上 |
| B7 | R1 | `…/members` | 移除自己（唯一的 Admin） | "Can't remove the last admin of this Organization" | 同上 |
| B8 | R2 / r2. | `/requester/jobs/new` | "Publish as" 选演示组织 → 发单 | "You don't have permission to post on behalf of this Organization"（R2 还是 "Not authorised"） | requester.jobs.new.tsx |
| B9 | R2 | `…/members`、`…/payment-method` | 直接打开 URL | 都返回 403；`/requester/organizations` 里 R2 那一行只有 "Jobs" 链接 | 同上 |
| B10 | R1 | `…/members` | R2 那一行 "Payment limit per job (NZD)" 填 200 → "Set limit" | "Payment limit updated" | 同上 |
| B11 | R2 | `/requester/jobs/new` | 以演示组织名义发 NZ$250 的单 | "This amount is over the Organization's per-job limit for you" | requester.jobs.new.tsx |
| B12 | R2 | 同上 | 改成 NZ$150 → "Post at this price" | 不经过付款页，直接到 Job 详情页（用组织保存的卡离线扣款，等 webhook 后变成 "Waiting for a worker"）；详情页显示 "Organization" | requester.jobs.$jobId.tsx |
| B13 | R1 | `/requester/organizations/<orgId>/jobs`、`/requester/jobs` | 查看 | 两个页面都能看到 B12 的单（"Organization" 列有组织名）；R1 能打开详情 | requester.organizations.$orgId.jobs.tsx |
| B14 | R2 | `/requester/organizations/<orgId>/jobs` | 打开 "Office garden tidy-up before client visit"（R1 以组织名义发的） | Member 也能看到和打开；访问 `/requester/jobs/<该单>/pay` 返回 404（组织单没有付款页） | 同上、requester.jobs.$jobId.pay.tsx |
| B15 | R1 | `…/members` | R2 那一行点 "Revoke" | "Payment limit revoked"；R2 再发组织单回到 B8 的提示 | requester.organizations.$orgId.members.tsx |

### C. 主线：发单 → 抢单 → 验收 → 打款

单名统一用「UAT-C 园艺」，Gardening，NZ$150，日期选今天，开始时间设在约 45 分钟后，时长 2 小时。

| # | 谁 / 主机名 | 页面 | 操作 | 期望 | 路由 |
|---|---|---|---|---|---|
| C1 | R1 | `/requester/jobs/new` | 填 "Job title"、"Description"、地址（AddressFinder 补全，suburb 用 Grey Lynn 一类 NW 半径内的）、价格 150 → "Confirm and pay" | 进入 "Review your job"：Service Fee NZ$7.80；"Expected to go public" 显示 "As soon as it's posted"；有 "Photos (optional, up to 5)" | requester.jobs.new.tsx |
| C2 | R1 | 同上 review | 传 6 张照片 → 提交；再改成 2 张 | 6 张报 "Attach up to 5 photos."；2 张可以 | 同上 |
| C3 | R1 | review → `/requester/jobs/<id>/pay` | "Post at this price" → 填 4242… → "Pay now" | 先显示 "Confirming your payment"，几秒后变成 "Waiting for a worker"（Open）；通知 "Payment for job … succeeded." | requester.jobs.$jobId.pay.tsx |
| C4 | NW | `/worker/jobs`（发单前先打开） | 不刷新页面 | 调度进程推送一轮后，列表**自动**出现这张单（SSE，`worker.job-list-events.ts`）；`/worker/notifications` 有 'New job "…" is available to grab.'，点它直接跳到 `/worker/jobs/<id>` | worker.jobs.tsx、worker.notifications.tsx |
| C5 | NW | `/worker/jobs/<id>` | 查看 | 显示 "You receive" NZ$150、"Photos" 两张、"Warranty" 7 days、"Requester rating"（"No ratings yet"） | worker.jobs.$jobId.tsx |
| C6 | NW | 同上 | "Grab this job" | 进入 Assignment 页；R1 收到 'Your job "…" has been grabbed.'；同时开着列表的 W2 那边这张单自动消失 | worker.assignments.$assignmentId.tsx |
| C7 | NW | `/worker/assignments/<id>` | 开始前 1 小时以外打开 | 显示 "Check-in opens at {time}"，不能签到 | 同上 |
| C8 | NW | 同上 | 到时间后 "Photo before starting" 传 1 张 → "Check in"（位置权限允许或拒绝都试一次） | 状态 "Checked in"；拒绝定位也能提交 | 同上 |
| C9 | NW | 同上 "Completion evidence" | 只传 1 张 + "Note" → "Submit evidence" | "Not enough photos. Please retake them following this category's requirements."，Note 保留 | 同上 |
| C10 | NW | 同上 | 传 2 张 → "Submit evidence" | 状态 "Evidence submitted"；R1 收到 'Completion evidence has been submitted for job "…".' | 同上 |
| C11 | R1 | `/requester/jobs/<id>` | "Reject and request rework"：填 "Reason for the rejection"，附 1 张照片 | 状态 "Sent back"；"Rejection history" 里有原因和照片；NW 收到 '…was rejected. Please rework the job.'，点开直达 Assignment | requester.jobs.$jobId.tsx |
| C12 | NW | Assignment 页 | 查看 "Rejection reason" → 重新传 2 张 → "Submit evidence" | 看得到原因和照片；重交成功 | worker.assignments.$assignmentId.tsx |
| C13 | R1 | Job 详情 | "Confirm acceptance" | 弹窗写 "The worker will receive NZ$150.00" → "Confirm" → "Accepted"；NW 收到 'Job "…" has been accepted.' | requester.jobs.$jobId.tsx |
| C14 | R1 | 同上 | "Rate the worker" 给 5 分；"This worker" 点 "Favorite this worker" | 显示已评分；显示 "Favorited" | 同上 |
| C15 | NW | Assignment 页 | "Rate the requester" → "Submit rating" | 显示 "Rated" | worker.assignments.$assignmentId.tsx |
| C16 | NW | Assignment 页 / 聊天 | 查看 | 显示 "Warranty ends" 日期（验收日 + 7 天）；地址只剩 suburb；聊天页显示 "This assignment has been accepted. The chat is read-only." | 同上、assignments.$assignmentId.chat.tsx |
| C17 | NW | `/worker/earnings` | 查看 | "Ready for payout" NZ$150；"Funds by assignment" 里这一行是 "Ready for payout" | worker.earnings.tsx |
| C18 | OP1 / op. | `/operator/payouts` | 查看 | "Payable now" 含 NZ$150；W2（没有银行账户）列在 "Missing bank account" 里 | operator.payouts.tsx |
| C19 | OP1 | 同上 | "Run payout" → 弹窗 "Confirm payout"（"Workers to pay"、"Payable"、"Recovery deducted"、"Actual payout"）→ "Confirm payout NZ$…" | 生成批次，"Payout history" 多一行 | 同上 |
| C20 | OP1 | `/operator/payouts/<id>` | 查看 → "Download CSV" | 每行 "Pending transfer"；CSV 的户名、掩码账号、金额和页面一致 | operator.payouts.$payoutId.tsx、`.csv.ts` |
| C21 | NW | `/worker/earnings` | 查看 | "In transfer" NZ$150；"Payout history" 一行 "Pending transfer" | worker.earnings.tsx |
| C22 | OP1 | 批次页 | NW 那一行填 "Bank reference" → "Transferred"；另一行点 "Transfer failed" 并填原因（或用 "Mark all as transferred"） | 行状态变成 "Transferred" / "Failed"；整批操作显示 "Lines recorded: {n}, lines skipped: {m}" | operator.payouts.$payoutId.tsx |
| C23 | NW | `/worker/earnings` | 查看 | "Total paid out" 加 NZ$150，历史行 "Transferred" | worker.earnings.tsx |
| C24 | OP1 | `/operator/reconciliation` | 查看 | 各组没有红色 "Difference found"；失败行对应的应付回到 "Payouts pending transfer" 或应付里（待实测） | operator.reconciliation.tsx |

### D. 价格相关：改价、补付、Variation、取消

| # | 谁 / 主机名 | 页面 | 操作 | 期望 | 路由 |
|---|---|---|---|---|---|
| D1 | R1 | 新发 NZ$120 的单，没被抢时打开详情 → "Change price or cancel" | "New job price" 填 100 → "Update price" | 直接生效，Service Fee 变成 NZ$5.30；再填 100 报 "This is already the current price." | requester.jobs.$jobId.tsx |
| D2 | R1 | 同上 | 改成 130 → "Update price" | 显示 "Top-up pending" 和链接 "Pay the top-up"；Job 价格**暂时**不变 | 同上 |
| D3 | R1 | `/requester/jobs/<id>/pay?topUp=…` | 查看 → 用 4242 付款 | 显示 "Top-up amount" 和 "Service Fee for the top-up"；付款到账后价格变成 130，Fee 变成 NZ$6.80 | requester.jobs.$jobId.pay.tsx |
| D4 | R1 | 再改价到 140，不付款 → "Abandon top-up" | 弹窗 "Abandon this top-up?"，列出 "Top-up amount (incl. Service Fee)" → 确认 | 补付取消，价格还是 130 | requester.jobs.$jobId.tsx |
| D5 | W1 | 先打开这张单的 Worker 详情页，再让 R1 改价，然后 W1 点 "Grab this job" | — | "The price has changed. Please review the new price before grabbing." | worker.jobs.$jobId.tsx |
| D6 | R1→W1 | 改价到 150 不付款，接着让 W1 抢单 | 等调度推进一轮 | 待补付被作废；R1 页面不再显示 "Top-up pending"（`app/core/top-up-void-rule.ts`） | — |
| D7 | W1 | 抢 "Pick up timber from PlaceMakers"（delivery）→ 到时间后 "Pick up"（传 "Photo at pickup"） | — | 状态 "Picked up"；显示 "Pickup reference"、"Drop-off address"、"Open in Maps" | worker.assignments.$assignmentId.tsx |
| D8 | W1 | 同上 "Propose a variation" | "Additional amount (NZD)" 填 20，"What's the extra work?" 填说明 → "Send for approval" | 显示 "Variation awaiting approval"；R1 收到 'A Variation has been proposed for job "…". Please review it.'，点开直达 `/requester/jobs/<id>#variation` | 同上 |
| D9 | R1 | Job 详情 "Variation from the worker" | 查看 → "Approve" | 显示 "Additional amount" NZ$20、"Additional Service Fee" NZ$1.00；点 Approve 后跳到 "Pay the top-up" | requester.jobs.$jobId.tsx、.pay.tsx |
| D10 | R1 | 补付页 | 用 4242 付款 | 回到详情，"Approved variations (charged separately…)" 里有 NZ$20；W1 看到 "Variation approved"，收到 '…was approved.' | 同上 |
| D11 | W1 | 再提一条 Variation，R1 点 "Reject" | — | W1 看到 "Variation rejected"，出现 "Withdraw without penalty"，并写明 "Call-out Fee for withdrawing:" 金额 | worker.assignments.$assignmentId.tsx |
| D12 | W1 | 提一条超过 Job 价格的 Variation（例如 NZ$500） | — | "This change is too big. Ask the Requester to post a new Job." | 同上 |
| D13 | R1 | 没被抢的单 → "Cancel job" | 弹窗 "Cancel this job"："Cancelling will refund what you paid for this job:"，列出价格 + Service Fee → 确认 | 状态 "Cancelled"；Worker 列表里消失；先显示 "Refund processing"，Stripe 退款 webhook 到了以后变成 "Refunded" | requester.jobs.$jobId.tsx |
| D14 | R1 | 已抢、还没签到的单 → "Cancel job" | 弹窗写 "The worker hasn't checked in yet… the Service Fee is not refunded" | "Amounts after cancelling"："Job price refunded"、"Service Fee (not refunded)" | 同上 |
| D15 | R1 | 已签到的单（可以用演示单 "Assemble two flat-pack wardrobes"，NZ$150，assembly-install）→ "Cancel job" | 弹窗写 "The worker has checked in. Cancelling will pay the Call-out Fee…" | "Call-out Fee (paid to worker)" NZ$40，"Job price refunded" NZ$110，"Service Fee (not refunded)"；W2 收入里多 NZ$40（待实测） | 同上 |
| D16 | R1 | 打开 Job 详情的同时让 W 签到，然后在旧页面确认取消 | — | "The worker's status has changed since you opened this page…"，重新显示金额 | 同上 |

### E. Dispute

准备：一张已提交完工凭证的单 X（R1 发、W1 接，NZ$150）。

| # | 谁 / 主机名 | 页面 | 操作 | 期望 | 路由 |
|---|---|---|---|---|---|
| E1 | R1 | X 详情 | 第一次打回 → W1 重交 → 再打开 | 出现 "Dispute this work" 和说明 "This job has already been sent back for rework once…"，按钮 "Open a Dispute" | requester.jobs.$jobId.tsx |
| E2 | R1 | 同上 | 填原因 → "Open a Dispute" | 状态 "In dispute"；页面显示 "Waiting for the Operator's decision"；W1 收到 '…was rejected and opened as a Dispute; an Operator will decide.' | 同上 |
| E3 | W2 | 另一张被打回一次的单（演示单 "Water-blast exterior walls"）→ "Raise a dispute" | "Describe what went wrong (required)"，附照片 → "Submit dispute" | 状态 "In dispute"；R1 收到 'A Dispute has been opened for job "…"…' | worker.assignments.$assignmentId.tsx |
| E4 | OP2 | `/operator/disputes` | 查看 | X 这一行的 "Stage" 是 "Acceptance"，"Origin" 是 "Rejected twice"；E3 那一行的 Origin 是 "Other"（待实测） | operator.disputes.tsx |
| E5 | OP2 | `/operator/disputes/<assignmentId>` | 查看 | "Dispute evidence" 页有 "Completion evidence"、"Location"、"Rework"、"Variations"、"Dispute statement"、"Chat history"；"Ruling status" 是 "Not ruled" | operator.disputes.$assignmentId.tsx |
| E6 | OP2 | 同上 | "Split by percentage"，"Worker share (%)" 填 60 → "Submit ruling" | 预览 "Worker receives" NZ$90、"Refunded to requester" NZ$60；状态变成 "Pending finance confirmation"，OP2 页面上没有确认按钮 | 同上 |
| E7 | OP1 | 同上 | "Reject ruling" | 回到 "Not ruled"，不动钱；OP2 刷新后可以重新提交 | 同上 |
| E8 | OP1 | 同上 | OP1 自己提交 "Pay worker in full" | 显示 "A ruling you submitted must be confirmed by another finance operator."，OP1 不能确认（四眼原则；只有一个财务账号时要先 E7 驳回，或用 `app/operator-create-cli.ts` 再建一个财务账号） | 同上 |
| E9 | OP2→OP1 | 同上 | OP2 重新提交 60/40 拆分 → OP1 "Confirm ruling" → 弹窗 "Confirm and resolve" | 状态 "Resolved"；R1 页面 "Decision confirmed: the amount was split (refunded to you NZ$60.00, Service Fee not refunded)." 和 "This decision is final."；W1 页面 "The amount was split (you get NZ$90.00)."；双方收到 'The Dispute for job "…" has been resolved.' | 同上 |
| E10 | OP2→OP1 | 另一个 Dispute 分别走 "Pay worker in full"、"Refund requester in full" | — | R1 的文案：全付是 "the full amount goes to the worker."；全退是 "Decision confirmed: full refund ruling. What was refunded:" 加三行明细——Job amount 按网关结果显示（#3903：确认裁决只是记账，退款派发还没推进时是 "Refund processing NZ$…"；调度进程派发、Stripe 回调转到之后从列表重新进详情才是 "Refunded NZ$…"）、Service Fee 与 Payment Fee "Not refunded (NZ$…)"（发布时就不收的那项显示 "Not charged…"，#3773）；输掉 Dispute 的 Worker 在 `/worker/me` 多一条 "Dispute lost"（-20） | 同上、worker.me.tsx |
| E11 | OP2 | 再开一个 Dispute → "Order Rework" → "Submit ruling" | — | 立即生效，不用财务确认；状态 "Rework pending"；W 看到 "Rework ordered"；R1 看到 "The worker has been asked to redo the job" | 同上 |
| E12 | W | 返工后重交证据 | — | R1 详情出现 "Refer to the Operator"；点了以后回到 "In dispute"，证据页提示 "A Rework was ordered for this dispute; the Requester escalated it back…"；**下拉里没有 "Order Rework" 了**（每个 Dispute 只能用一次） | requester.jobs.$jobId.tsx、operator.disputes.$assignmentId.tsx |
| E13 | OP2 | 裁决时勾 "Flag the requester for bad faith" 并填原因 | — | "Bad-faith flag" 显示 "Flagged"；"Revoke flag" 后显示 "Flag revoked. This requester is no longer flagged." | operator.disputes.$assignmentId.tsx |
| E14 | W | 打开 bad-faith 或有 Dispute 记录的 Requester 发的新单 | — | 显示 "This requester has a dispute record. Please confirm the requirements before grabbing."（待实测触发条件） | worker.jobs.$jobId.tsx |
| E15 | — | Rework 下达后 48 小时没重交 | 见 J5 | 自动回到 "In dispute"，证据页提示 "The Rework deadline passed without resubmission…" | `app/core/marketplace/disputes.ts` |

### F. 质保

准备：C 段验收过的「UAT-C 园艺」（质保 7 天，原 Worker 是 NW）。

| # | 谁 / 主机名 | 页面 | 操作 | 期望 | 路由 |
|---|---|---|---|---|---|
| F1 | R1 | Job 详情 "Warranty" | 查看 → "What needs fixing" 填说明 → "Request a Warranty Claim" | 显示 "Warranty ends on …"；提交后 "Your Warranty Claim" 的状态是 "Waiting for Worker response"；再提交一次报 "This job already has a Warranty Claim…" | requester.jobs.$jobId.tsx |
| F2 | NW | `/worker/assignments`、Assignment 页 | 查看 → "Accept repair" | 列表上有 "Warranty Claim pending"；接受后状态 "Repair in progress"，R1 那边是 "Worker accepted the repair" | worker.assignments.tsx、worker.assignments.$assignmentId.tsx |
| F3 | NW | 同上 | "Submit repair" | NW 看到 "Repair submitted, waiting for the requester's review"；R1 看到 "Repair submitted, waiting for your review" | 同上 |
| F4 | R1 | Job 详情 | "Confirm repair is done" | "Warranty Claim closed" | requester.jobs.$jobId.tsx |
| F5 | R1→NW | 另一张已验收的单再提一条 Claim → NW 点 "Refuse" | — | 双方显示 "Worker declined the repair" / "Warranty Claim refused"；NW 的 Reliability 多一条 "Warranty repair refused"（-20） | worker.assignments.$assignmentId.tsx、worker.me.tsx |
| F6 | OP2 | `/operator/warranty-claims` | 查看 → 打开 | 这条 Claim 的状态是 "Refused"；详情页 OP2 看不到 "Reassign"（另派只能财务做） | operator.warranty-claims.tsx、.$claimId.tsx |
| F7 | OP1 | `/operator/warranty-claims/<id>` "Reassign repair" | "Worker id" 填原 Worker → "Reassign"；再填 `worker-2`，"Repair fee (NZD)" 填 50 | 填原 Worker 时被拒；填 worker-2 后 "Reassigned repair" 显示 Worker、Repair fee、"Assigned"；R1 那边是 "Repair reassigned to another worker" | operator.warranty-claims.$claimId.tsx |
| F8 | W2 | `/worker/assignments` "Repairs" → "Open repair" → `/worker/warranty-repairs/<claimId>` | 查看 → "Submit repair" | 显示地址、"Repair fee" NZ$50；提交后显示 "Submitted. Waiting for the requester to confirm the repair."；R1 看到 "Reassigned repair submitted, waiting for your review" | worker.warranty-repairs.$claimId.tsx |
| F9 | R1 | Job 详情 | "Confirm repair is done" | 返修单状态 "Completed"；W2 收入加 NZ$50；原 Worker NW 名下记一笔 Recovery（G1 检查） | requester.jobs.$jobId.tsx |
| F10 | OP1 | 另派后不提交 → "Cancel reassignment" → 弹窗确认 | — | "The reassigned Worker is released and the claim goes back to the queue. Nothing is paid."；返修单状态 "Cancelled" | operator.warranty-claims.$claimId.tsx |
| F11 | R1 | 被拒（refused）的 Claim → "Raise a Dispute" | "Describe what went wrong (required)"，照片 0–5 张 | 显示 "Dispute submitted, waiting for the Operator's decision" | requester.jobs.$jobId.tsx |
| F12 | OP2 | `/operator/disputes` → Stage 是 "Warranty" 的那行 → `/operator/disputes/warranty/<claimId>` | "Refund"，"Refund amount (NZD)" 填 30 → "Submit ruling" | 状态 "Pending finance confirmation" | operator.disputes.warranty.$claimId.tsx |
| F13 | OP1 | 同上 | "Confirm ruling" | "Resolved"；Claim 状态 "Refunded under the Guarantee"；原 Worker 名下记 Recovery NZ$30；OP1 自己提交的裁决同样显示 "A ruling you submitted must be confirmed by another finance operator." | 同上 |
| F14 | R1 | 质保期过后的单 | — | 显示 "The warranty period has ended."，没有提交入口（可以用 warrantyDays=0 的 delivery、rubbish-removal 类观察） | requester.jobs.$jobId.tsx |

### G. 运营后台

| # | 谁 / 主机名 | 页面 | 操作 | 期望 | 路由 |
|---|---|---|---|---|---|
| G1 | OP1 | `/operator/recoveries` | 查看 | F9 / F13 的 Worker 列在这里，有 "Outstanding" 和 "Latest action" | operator.recoveries.tsx |
| G2 | OP1 | 同上 → "Handle" | "Amount" 填超过余额的数 → "Write off"；改成 10、"Reason" 填说明 → "Write off"；再试 "Record collection"、"Mark as collecting" | 超额时报 "The amount exceeds the outstanding balance…"；成功后余额减少，"Latest action" 显示 "Write-off" / "Collection" / "Collecting" | 同上 |
| G3 | OP1 | `/operator/payouts` | 给有 Recovery 的 Worker 打款 | 确认弹窗 "Recovery deducted:" 最多是应付的 50%；Worker 收入页 "Outstanding Recovery" 和 "Your next payout will deduct:" 一致 | operator.payouts.tsx、worker.earnings.tsx |
| G4 | OP1 | `/operator/payouts` "Grant Additional Bonus" | "Worker id" 填 worker-1，金额 20，填原因 → "Grant bonus"；金额填 0 | 显示 "Additional Bonus granted."；填 0 报 "Enter an amount between NZ$0.01 and NZ$1,000." | operator.payouts.tsx |
| G5 | OP2 | `/operator/workers` | NW 那一行 "Reason" 填说明，"Expiry date (optional)" 填明天 → "Ban" | 状态 "Banned"，"Expiry" 有日期 | operator.workers.tsx |
| G6 | NW | `/worker/jobs`、通知 | 查看 → 抢单 | 横幅 "Paused from grabbing new jobs"，写着 "Until {date}"、"Reason: …"；通知 "The platform has paused you from grabbing new jobs…" 点开直达 `/worker/me#ban`；抢单时报 "Your account has been banned from grabbing new jobs."；已有的 Assignment 照常能做 | worker.jobs.tsx、worker.tsx |
| G7 | OP2 | `/operator/workers` → "Unban"；`/operator/workers/<id>` | — | NW 收到 "You can grab new jobs again…"；"Ban history" 有 Ban / Unban 两行（含 Operator、Time、Reason） | operator.workers.tsx、.$id.tsx |
| G8 | OP1 | `/operator/jobs/<D13 的单>` | 查看 | 有 "Register external refunds" 链接（OP2 看不到） | operator.jobs.$jobId.tsx |
| G9 | OP1 | `/operator/jobs/<id>/refunds` | 查看 | 自动退款成功的单显示 "No refund entries to register"；"Failed refunds" 显示 "No failed refunds" | operator.jobs.$jobId.refunds.tsx |
| G10 | OP1 | 同上，退款失败的单 | 用 Stripe 退款失败测试卡 `4000 0000 0000 5126` 付款后取消（以 Stripe 测试文档为准） | 收到 `refund.failed` 后，"Failed refunds" 出现一行 "Failed"；24 小时内点 "Void and re-dispatch" 提示 "The refund was issued less than 24 hours ago. It can be voided after {time}." | 同上、payments.stripe.webhook.ts |
| G11 | OP1 | 同上，有待登记的条目 | "Register refund"："Stripe refund id" 填一个不存在的 `re_xxx`，填原因 | 网关核对失败被拒；填真实的 refund id 后 "Confirm registration"，显示 "Refund registered"（待实测：要在 Stripe 后台手工退一笔） | 同上 |
| G12 | OP1 | `/operator/reconciliation` | 查看 | 有 "Payouts pending transfer"、"Paid out"、"Guarantee"、"Recovery"、"Payables waiting on a bank account" 几组，W2 在最后一组 | operator.reconciliation.tsx |
| G13 | OP2 | 依次打开 `/operator/payouts`、`/operator/payouts/<id>`、`/operator/payouts/<id>/csv`、`/operator/recoveries`、`/operator/reconciliation`、`/operator/jobs/<id>/refunds` | — | 全部 403 | 各路由 `requireOperator(request, "finance")` |
| G14 | OP2 | `/operator/jobs`、`/operator/categories`、`/operator/tiers`、`/operator/open-phases`、`/operator/credential-types`、`/operator/workers`、`/operator/warranty-claims` | — | 都能打开（普通权限）；`/operator/jobs` 能用 "Filter by status" 筛 "Open" / "In progress" | operator.*.tsx |
| G15 | R1 / W1 | 直接打开 `/operator/jobs` | — | 403 | operator.tsx |

### H. Worker 侧与 Requester 侧的配套功能

| # | 谁 / 主机名 | 页面 | 操作 | 期望 | 路由 |
|---|---|---|---|---|---|
| H1 | R1 | `/requester/workers` | 查看 | "Favorites & blocks" 列出 C14 收藏的 NW（"Favorite"、"Marked on"、"Latest job"）；"Remove" 能取消 | requester.workers.tsx |
| H2 | R1 | 收藏 NW 后发一张开始时间在 3 小时后的单 | — | review 页的 "Expected to go public" 显示一个具体时间；前 30 分钟（默认）只有 NW 看得到，W1/W2 列表里没有，直接打开返回 404 | requester.jobs.new.tsx、worker.jobs.$jobId.tsx |
| H3 | R1 | 已验收单的 "This worker" → 先 "Remove"，再 "Block this worker" | — | 显示 "Blocked"；之后发的单不推给他，他也看不到 | requester.jobs.$jobId.tsx |
| H4 | OP2 | `/operator/open-phases` | 查看 / 修改 "Favorite-only period (minutes)"、"Priority Window (minutes)" | 默认是 30 和 10；保存后新发的单按新时长算 | operator.open-phases.tsx |
| H5 | OP2 | `/operator/tiers` | 把 Skilled 的 "Min. completed Jobs" 改成 1、"Min. average rating" 留空 | 保存成功；W1（已有验收的单）在 `/worker/me` 变成 "Skilled"，"Concurrent job limit" 5 | operator.tiers.tsx |
| H6 | R1 | 不收藏任何人，发开始时间在 3 小时后的单 | NW（Newcomer）打开 | 前 10 分钟是 Priority Window：NW 看到 "Opens in {minutes} min"，抢单报 "This job is open to higher-tier workers first. Try again shortly."；W1（Skilled）能抢 | worker.jobs.tsx、worker.jobs.$jobId.tsx |
| H7 | NW | `/worker/me/auto-grab` | 查看 | Newcomer 显示 "Newcomers cannot enable Auto-Grab yet…"，不能启用 | worker.me.auto-grab.tsx |
| H8 | W1 | `/worker/me` → "Auto-Grab Rule" | 选 "Service area"，勾 Gardening，"Minimum Job price (NZ$)" 填 50，勾今天，填覆盖现在的时间段，"Daily auto-grab cap" 填 4 | 报 "The daily cap cannot exceed the platform limit."（默认 3）；改成 3 后 "Auto-Grab Rule saved." | 同上 |
| H9 | W1 | 勾 "Enable Auto-Grab Rule" 保存，然后 R1 发一张符合条件的园艺单 | 等手动抢单期（默认 2 分钟）过去，调度推进一轮 | 单被 W1 自动抢走；W1 收到 'Your Auto-Grab Rule grabbed job "…" for you.'，点开直达 Assignment；R1 收到 grabbed 通知 | `app/core/auto-grab-rule.ts` |
| H10 | OP2 | `/operator/open-phases` "Auto-grab" | 修改 "Manual grab period"、"Daily auto-grab cap"、"Minimum interval…"、"Reliability threshold" | 显示 "Auto-grab settings saved."；W1 规则页的上限提示随之变化 | operator.open-phases.tsx |
| H11 | W1 | 已有 Assignment 的时间段里打开另一张时间重叠的单 | — | 不能抢，提示 "You already have a job that overlaps this time window." | worker.jobs.$jobId.tsx |
| H12 | NW | 抢满 3 张（Newcomer 上限）后再抢 | — | "You've reached your current tier's limit for jobs in progress." | 同上 |
| H13 | NW | 某个 Assignment 页 → "Abandon this assignment" | 弹窗 "Abandon this assignment?"，写着 light / heavy 扣分 → 确认 | 回到列表并提示 "Assignment abandoned."；Reliability 少 5 或 15；单重新可抢；R1 收到 'The assignment for job "…" was abandoned…' | worker.assignments.$assignmentId.tsx |
| H14 | R1 | 演示单 "Clear fallen branches after the storm" | 查看 | 显示 "The worker abandoned this job after the start time…"，有 "Re-publish this job" 链接，点了以后打开预填好的发单页 | requester.jobs.$jobId.tsx |
| H15 | W1↔R1 | Assignment 页 / Job 详情的 "Chat" 按钮 → `/assignments/<id>/chat` | 双方各发一条 | 双方都能看到；对方收到 'New chat message on job "…".'，点开直达聊天或单子 | assignments.$assignmentId.chat.tsx |
| H16 | W1 | `/worker/me` "Text alerts" | "Quiet hours start" 只填一个 | "Set both the quiet hours start and end, or leave both empty."；两个都填后 "Alert settings saved." | worker.me.tsx |
| H17 | 全部 | 各通知页 | 逐条点击 | 新单 → `/worker/jobs/<id>`；Variation → `/requester/jobs/<id>#variation`；Credential → `/worker/credentials`；Auto-Grab 暂停 → `/worker/me/auto-grab`；Ban → `/worker/me#ban` | `app/notifications/notification-link.ts` |
| H18 | W1 | 演示单 "Clear garage rubbish to the tip" | 列表上切换 "Sort"（"Start time" / "Distance"） | 距离显示 "~N km"，delivery 单显示 "to pickup" 和 "Pickup to drop-off …" | worker.jobs.tsx |

### I. 中文界面抽查

在各主机名下用 "Language" 切到 "简体中文"，核对术语（译名表在 `app/i18n/terms.ts`）：

| # | 页面 | 期望看到 |
|---|---|---|
| I1 | Worker 底部导航 | "抢单"、"我的工单"、"收入"、"我的" |
| I2 | Requester 导航 | "我的工单"、"发布工单"、"收藏与拉黑"；`/requester/organizations` 的标题是 "我的 Organization" |
| I3 | 发单页 / review | 按钮 "确认并付款" → "仍按此价发布"；费用叫 "平台服务费" |
| I4 | Job 状态 | "可抢"、"已抢单"、"已签到"、"已提交完工凭证"、"被打回"、"返工待提交"、"Dispute 中"、"已验收"、"待付款" |
| I5 | 验收区 | "确认验收"、"打回并要求返工"、"提交 Dispute"；全站不出现「争议」 |
| I6 | Worker 详情 / Assignment | "抢单"、"提交签到"、"提交完工凭证" |
| I7 | 质保 / 取消 | "发起返修申请"、"取消工单" |
| I8 | Worker "我的" | "Auto-Grab Rule" 保留英文；收入页 "待打款" |
| I9 | Operator 各页 | 抽查 Dispute 证据页、打款页、Recovery 页没有漏翻的英文（Category、Tier 等名词本来就保留英文） |
| I10 | 演示单 "花园修剪与绿植垃圾清运"、任意英文单 | 配了 Google 翻译：界面语言和原文不同时显示译文，旁边有 "Machine translated"（机器翻译）和 "Show original"（查看原文） |

### J. 按时间自动发生的事（调度进程）

调度进程是 `ADVANCE_INTERVAL_MS=10000 npx tsx app/scheduler-cli.ts`。内置规则在 `app/core/marketplace/advance.ts`，注入的规则在 `app/core/marketplace.server.ts` 的 `dueRules`。没有时钟覆盖开关：几十小时的规则只能等，或者在 `labors_uat_r3` 库里（方法见 5.6）把相关时间戳往前拨后观察（这些时间多数存在 jsonb 里，见下表「时间存在哪」）。

| # | 规则 | 触发条件 | 怎么观察 | 时间存在哪 |
|---|---|---|---|---|
| J1 | 新单推送 | 发布后下一轮 | 调度日志有推送记录；Worker 收到 "New job … is available"；列表通过 SSE 自动刷新 | — |
| J2 | 开放阶段推送 | Favorite 期 / Priority Window 结束 | 下一批 Worker 收到推送；H2/H6 里的单对所有人可见 | jobs 的开放阶段字段 |
| J3 | 自动抢单 | 每个开放阶段先留 2 分钟给手动抢单，之后按规则抢；每天上限 3 次，两次至少间隔 60 分钟 | H9 | — |
| J4 | Auto-Grab 暂停 | Reliability 低于 60 | 通知 "Your Auto-Grab Rule has been paused…"，规则页显示 "Paused" | — |
| J5 | Rework 超时（首次打回） | 打回后 48 小时没重交 | 自动进 Dispute，状态 "In dispute"，`/operator/disputes` 的 Origin 列出现 | `assignments.rejections[].rejectedAt`（jsonb） |
| J6 | Rework 裁决超时 | "Order Rework" 下达后 48 小时没重交 | 回到 "In dispute"，证据页显示 "The Rework deadline passed without resubmission…" | `disputes.rework_ordered_at` |
| J7 | 验收提醒 | 提交凭证满 60 小时（还剩 12 小时） | Requester 收到提醒（每次提交只提醒一次） | `assignments.evidence.submittedAt`（jsonb） |
| J8 | 自动验收 | 提交凭证满 72 小时 | 状态变成 "Accepted"，Worker 收入变成 "Ready for payout" | 同上 |
| J9 | Variation 超时 | 提出后 2 小时 Requester 没回应 | Worker 看到 "The requester didn't respond within 2 hours…"；补付页显示 "This top-up is no longer valid" | `assignments.variations[].proposedAt`（jsonb）；**能实际等** |
| J10 | 待补付作废 | 改价的单被抢 / 取消 / 过期；Variation 不再 pending | 下一轮 "Top-up pending" 消失（D6） | — |
| J11 | 过期前提醒加价 | Time Window 开始前 24 小时还没人抢 | Requester 收到提醒 | jobs 的 Time Window |
| J12 | 过期退款 | 到开始时间仍没人抢 | 状态 "Expired"，价格加 Service Fee 全额退款（"Refund processing" → "Refunded"）。**能实际等**：发一张 1 小时后开始、没人抢的单 | — |
| J13 | 待付款超时对账 | 个人单停在 "Awaiting payment" 满 24 小时 | 状态变成 "Payment failed"，显示 "Hide from my jobs"、"Publish a new job" | — |
| J14 | 退款派发 | 账本里有退给 Requester 的分录 | 下一轮调 Stripe 退款；派发失败时日志打 "refund dispatch failed" | — |
| J15 | 质保 Claim 超时 | 提出后 5 个 NZ 工作日（不算公共假日）原 Worker 没提交返修 | 状态 "Warranty Claim timed out"，进 `/operator/warranty-claims`（"Timed out"）；原 Worker 扣 10 分 | `warranty_claims.raised_at` |
| J16 | 另派返修超时 | 指派后 5 个工作日仍是 "Assigned" | 返修单变成 "Timed out"，Claim 回到队列 | `warranty_repairs.assigned_at` |
| J17 | Recovery 滞留 | 最近一次扣回后满 90 天 | Claim 变成 "Recovery of the refund escalated" | 账本时间 |
| J18 | 短信 | 所有推送和提醒 | 默认假凭据（第 4 节 ①）：每次都失败只记日志（`… sms failed …: SmsSendError`），核对同一事件不会无限重试。联合 UAT 配置（②）：名单内的号码收到真短信，名单外的号码不发送、不写推送记录、不占每日上限（#2471） | — |

### 未找到实现

本轮要求覆盖的功能在代码里都找到了。下面几项只能部分验收：

- 左侧导航的 "Billing"（`common.nav.requester.billing`）、"Assignment"、"Users"（`common.nav.operator.*`）只在 `app/routes/dev.ui.tsx` 里出现，`app/routes.ts` 里没有对应的路由。搜过：`app/routes.ts`、`app/routes/requester.tsx`、`app/routes/operator.tsx`、`app/ui/`。
- 没有时钟覆盖或快进开关（只有 `ADVANCE_INTERVAL_MS`），J5–J8、J11、J13、J15–J17 无法在一次验收里按真实时间等到。搜过：`app/scheduler-cli.ts`、`app/scheduler.server.ts`、`app/core/marketplace.server.ts`，以及全仓的 env 名里带 CLOCK、NOW 的变量。

> **注意（E、D、G 段）**：演示数据里的单（`db:seed-demo` 建的）付款编号是假的，对它们裁决退款或取消时，调度日志会出现 `refund dispatch failed …`，Stripe 那边退不了。要验收退款到账，用自己在 C 段按 Stripe 测试卡真实付过款的单。

## 7. 代理走查结果（2026-12-21，基线 `715b8997`）

代理用浏览器按上面的环境实际走了一遍主线和几条支线。登录用 5.3 的临时办法（#2418 还没合并）。

| 步骤 | 谁 | 结果 |
|---|---|---|
| 发单：Gardening，NZ$150，附 1 张照片 | R1 | 通过。review 页 Service Fee NZ$7.80、合计 NZ$157.80、"Expected to go public: As soon as it's posted" |
| 付款：测试卡 4242 | R1 | 通过。先显示 "Confirming your payment"，Stripe 回调 `payment_intent.succeeded` 返回 200 后变成 "Waiting for a worker" |
| Worker 列表与详情 | W1 | 列表能看到新单（~6 km）；详情 "You receive NZ$150"、"Warranty 7 days"。W1 抢单时提示 "You've reached your current tier's limit for jobs in progress."（演示数据已占满上限，见 6.0） |
| 抢单 | W2 | 通过。进入 Assignment，状态 "Grabbed"，完整地址和 "Open in Maps" 出现 |
| 签到前 | W2 | 显示 "Check-in opens at 23 Dec 2026, 9:00 am"（开始前 1 小时），按 5.6 挪时间后可签到 |
| 签到：开工照片 1 张 | W2 | 通过。弹出定位权限，没允许也提交成功 |
| 提交完工凭证：2 张 + Note | W2 | 通过，状态 "Evidence submitted" |
| 验收区 | R1 | 显示开工、完工照片和时间，"Location not provided"，Completion note |
| 打回：原因 + 1 张照片 | R1 | 通过。"Sent back"，"Rejection history" 有原因和照片；W2 那边能看到原因和照片，出现 "Raise a dispute" |
| 重交：只传 1 张 | W2 | 被拒："Not enough photos. Please retake them following this category's requirements."（没说要几张，见 #2419） |
| 重交：2 张 | W2 | 通过 |
| 验收 | R1 | 通过。弹窗 "The worker will receive NZ$150.00" → "Accepted"；"Warranty ends on 28 Dec 2026" |
| 互评 | R1 / W2 | 通过。R1 给 4 星，W2 给 5 星，双方显示 "Rated" |
| Worker 收入 | W2 | "Ready for payout NZ$150" |
| 银行账户 | W2 | `/worker/me` 保存成功，只显示掩码 |
| 打款批次 | OP1 | 通过。弹窗 "Workers to pay: 2 / Actual payout: NZ$290.00"，生成批次 P2，两行 "Pending transfer" |
| 下载 CSV | OP1 | 通过。`payout-P2.csv`，列 Payee name、Account number、Amount、Particulars、Code、Reference，和页面一致 |
| 标记到账 | OP1 | 通过。W2 那一行 "Transferred"；W2 收入页 "Total paid out NZ$150"，历史行 "Transferred" |
| 普通运营访问打款 | OP2 | 通过。`/operator/payouts`、批次页、CSV 都是 403；导航里没有打款入口 |
| Dispute 裁决：拆分 60% | OP2 提交 → OP1 确认 | 通过。OP2 提交后 "Pending finance confirmation"；OP1 看到 "Worker receives NZ$132.00 / Refunded to requester NZ$88.00"，确认弹窗 → "Resolved"，"Confirmed by Operator 1"；R1 页面 "Decision confirmed: the amount was split (refunded to you NZ$88.00, Service Fee not refunded). This decision is final." |
| 抢单前取消 | R1 | 通过。弹窗列出退 Job 价格 NZ$100 + Service Fee NZ$5.30；状态 "Cancelled"，"Refunded" 两项；Stripe `charge.refunded`、`refund.updated` 都返回 200 |
| 中文界面 | R1 / W2 / OP1 | 通过。Requester 工单详情、Worker 派单页、运营打款页都没有英文残留；单子描述、打回原因、完工备注显示机器翻译和 "查看原文" |

没走的：A（注册）、B（Organization）、D 的改价 / 补付 / Variation、F（质保）、G 的 Recovery / Ban / 外部退款、H、J。留给和用户一起走的那一轮。

## 8. 本轮发现的问题

| # | 问题 | 处理 |
|---|---|---|
| 1 | 开发环境短信发送失败时，登录页停在号码步骤，浏览器里无法填验证码，本地所有角色都登录不了（阻断本地 UAT） | #2418（流水线在做）；合并前按 5.3 临时办法 |
| 2 | Worker 派单页的质保到期日显示成 `2026-12-28`，Requester 端是 `28 Dec 2026`，两边格式不一致 | #2419 |
| 3 | 完工照片张数不够时才报错，而且提示没说要几张；提交前页面上也看不到最少张数 | #2419 |
| 4 | 演示数据种完后 worker-1 的在途单已达 Newcomer 上限，抢不了新单 | 不改代码，文档 6.0 已注明 |
| 5 | 演示单的付款编号是假的，对它们退款时调度日志报 `refund dispatch failed` | 不改代码，第 6 节注意事项已注明 |

## 9. 收尾

```bash
# 停掉 5.2 的三个进程（各自终端里 Ctrl-C）
psql postgres://crm:crm@localhost:5432/postgres -c "DROP DATABASE labors_uat_r3"
~/.config/labors-qa/pgdb.sh rm uat_test
container exec seaweedfs sh -c 'echo "s3.bucket.delete -name labors-uat-r3-photos" | weed shell'
cd ~/dev/labors && git worktree remove ~/labors-uat     # 如果之后不再用这个目录
```
