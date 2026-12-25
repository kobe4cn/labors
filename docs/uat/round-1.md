# Labors 第一轮部分验收（UAT）指引

> 本文的环境准备（第 2–5 节）已按 ADR 0016「开发环境外部服务一律用测试 key」更新：dev 配各外部服务的**测试 key**（Stripe 测试 key、AWS 短信沙箱、Google 翻译和 AddressFinder 单独申请的 dev key），开发和生产走同一套真实适配器，缺必填变量启动直接报错；验证码不再打印到日志，真收短信或用 `scripts/dev-login-code-cli.ts` 取（第 4 节）。

> 基线：`main` 的 399506a（2026-12-14）。剧本在 cd96df6 上实测；其后合入的 #1298（Organization 绑卡命令，无页面）、#1299（Operator 侧栏 Dispute 入口）已按代码更新到第 J 段。
>
> 第 6 节的 C 主线和 G–L 新功能段，已在全新数据库（migrate + seed + seed-demo）上用真实浏览器按本文顺序走过一遍。剧本里的按钮文字、提示和金额都来自那次实测。没走到的少数步骤按代码和 e2e 写成，已在步骤旁注明「按代码」。
>
> 界面默认是英文。剧本写英文按钮原文，必要时在方括号里附中文界面的文字，例如 **Grab this job**［抢单］。

---

## 0. 本轮验收的范围

| 能验 | 不在本轮（原因） |
|---|---|
| 手机号加验证码登录（真收短信或取码脚本），新号码选角色；中英文切换；`/account` 显示名；真实收款页 `/requester/jobs/:id/pay`：dev 配 Stripe 测试 key，发布后用测试卡付款，webhook 把单子推进到已付款（第 C 段第 8–10 步；Stripe 侧核对见第 10 步，不必登录 Dashboard） | |
| Requester 发单（含送货类）、费用预览、改价、取消（退款明细）、重新发布 | **Operator 对 Dispute 作出裁决**：证据页目前只读，显示 "Ruling status: Not ruled"，没有裁决按钮 |
| Worker 浏览、Grab、签到或取货、拍照、提交完工证据、Variation、放弃 | |
| Requester 验收、打回（必须附照片）、第二次打回转为 Dispute、评分、Favorite / Block | **新建 Recovery**：没有页面能产生 Recovery，本轮用第 K 段的一条命令造一笔，再到页面上处理 |
| Worker 收到打回通知、看打回原因、发起 Dispute | Requester 发起 Warranty Claim：没有页面 |
| Operator 查看 Dispute 列表和证据页（只读） | Organization（企业账号）：只有数据层和管理员命令，没有页面 |
| Operator 处理 Recovery：Write off、Mark as collecting、Record collection | 自动抢单（#1111）、SSE 实时推单（#1107/#1108） |
| Operator 发放 Additional Bonus，执行 Payout；用户内容翻译（Google Key 必配，缺了启动报错；只有上游调用失败才显示原文并记错误日志） | |
| Worker 收入页：锁定中、待打款、已打款、打款记录 | 小程序、App |
| Operator 后台：Job 列表和详情、Category、Tier、开放阶段、Credential 审核；普通 Operator 被挡在财务页外 | 真实时间窗口（如 7 天质保到期）无法快进 |
| 开放阶段：Favorite 优先期、Priority Window（「10 分钟后开放」） | |
| 聊天（要手动输入地址，见第 D 段） | |

---

## 1. 准备一个独立的验收目录（不受流水线影响）

流水线会不断往 main 合代码，并在主仓库里 `git pull`。验收要用一个固定版本的独立目录，这样过程中代码不会变。

```bash
cd ~/dev/labors
git fetch origin
git worktree add ~/labors-uat origin/main      # 固定在当前 main
cd ~/labors-uat
npm ci
```

`npm ci` 时 esbuild install scripts 没有执行的警告可以忽略，不影响验收。

## 2. 起一个专用的数据库，写好配测试 key 的 `.env`（和开发库、测试库都分开）

用 Apple `container` 起一个新的 Postgres。端口用 5544，避免和已有实例冲突：

```bash
container run -d --name labors-uat-pg \
  -e POSTGRES_PASSWORD=uatpass -e POSTGRES_DB=labors_uat \
  -p 127.0.0.1:5544:5432 postgres:16-alpine
```

在 `~/labors-uat` 下新建 `.env`。开发环境也要配**测试 key**（ADR 0016：开发和生产走同一套真实适配器，差别只在 key），缺任何一个必填变量 `npm run dev` 都拒绝启动、点名缺的变量。「必填」校验只看变量去掉首尾空白后是不是非空，不校验值对不对：AWS 短信那三项填占位值 dev 也能起，但点 **Send code** 会报 "Failed to send the text message. Please try again in a minute."（中文界面是「短信发送失败，请稍后再试。」）。所以下面的 `AWS_SMS_*` 要填沙箱 IAM 用户的真实 key，别从开发 `.env` 抄占位值（本文档里仍只写占位）：

```
DATABASE_URL=postgres://postgres:uatpass@127.0.0.1:5544/labors_uat

# Stripe 测试 key（Stripe Dashboard 右上角切到 Test mode 再取）：三项都必填
STRIPE_SECRET_KEY=sk_test_...
STRIPE_PUBLISHABLE_KEY=pk_test_...
# webhook 签名密钥：第 4 节起好 stripe listen 后，把它打印的 whsec_... 填进来
STRIPE_WEBHOOK_SECRET=whsec_...

# AWS 短信沙箱（SNS）：前 3 项必填；沙箱只能发到已在沙箱里验证过的号码。
# ACCESS_KEY_ID / SECRET_ACCESS_KEY 填沙箱 IAM 用户的真实 key，别从开发
# .env 抄占位值——占位值能过启动校验，但发码会失败（见上面代码块前的说明）
AWS_SMS_REGION=ap-southeast-2
AWS_SMS_ACCESS_KEY_ID=<SNS 沙箱的 access key>
AWS_SMS_SECRET_ACCESS_KEY=<SNS 沙箱的 secret key>
# 可选（新西兰的沙箱阶段没有短代码可填）
# AWS_SMS_ORIGINATION_IDENTITY=

# Google Cloud Translation API：单独申请一把 dev key、设好用量上限，必填
GOOGLE_TRANSLATE_API_KEY=...

# AddressFinder：单独申请一把 dev key、设好用量上限，两个都必填
ADDRESSFINDER_KEY=...
ADDRESSFINDER_SECRET=...

# 照片存储：4 项都必填。二选一：
# a) 本地起的 S3 兼容桩（对象只存内存，进程停了照片就没了，够本轮用）：
#    npx tsx scripts/s3-stub-cli.ts 9000，4 个值照桩打印的填
#    （S3_ENDPOINT=http://127.0.0.1:9000，bucket 固定是 labors-test-photos）
# b) 本机共用的 S3 兼容存储（如 seaweedfs）里单独建一个 UAT bucket
S3_ENDPOINT=http://127.0.0.1:9000
S3_BUCKET=labors-test-photos
S3_ACCESS_KEY_ID=<桩或存储给的 key>
S3_SECRET_ACCESS_KEY=<桩或存储给的 secret>

# 种子账号的手机号覆盖：默认的 0210000001-5 是虚构号码，AWS 沙箱发不到。
# 要真实收验证码和新 Job 推送短信，在跑第 3 节 db:seed 之前，把要测的账号
# 换成本机已在 AWS 沙箱验证过的号码（变量名 = SEED_PHONE_ + 账号 id 大写、
# - 换 _；只对还没创建的账号生效）。真实号码只写在这里，不进仓库、不贴进
# 反馈，票据里只写 sk_test_...、whsec_... 这类占位
SEED_PHONE_REQUESTER_1=+64xxxxxxxxxx
SEED_PHONE_WORKER_2=+64xxxxxxxxxx
```

> ⚠️ 不要把开发用的 `.env` 整个拷过来：`PAYMENT_GATEWAY` 和 `*_API_BASE`（`STRIPE_API_BASE`、`ADDRESSFINDER_API_BASE`、`GOOGLE_TRANSLATE_API_BASE`）只给自动化测试的本机桩用（e2e / smoke:prod），UAT 不配；`PAYMENT_GATEWAY` 一旦漏进来，生产模式的调度进程会拒绝启动。
> 开发环境的 `SESSION_SECRET` 有内置回退值，不用配。
> 同理，`.env.example` 里的 `APP_ORIGIN` 和 `BANK_ACCOUNT_ENCRYPTION_KEYS` 本地 dev（含本轮 UAT）也不用配：`APP_ORIGIN` 不配时回退到请求的 origin，`BANK_ACCOUNT_ENCRYPTION_KEYS` 不配时 dev 回退到仓库里的开发密钥。生产 Web 两个都必填；`npm run scheduler` 跑的构建产物按生产判定，必须配 `BANK_ACCOUNT_ENCRYPTION_KEYS`（不需要 `APP_ORIGIN`，见第 5 节）。

## 3. 建表、建测试账号、灌演示数据

```bash
npm run db:migrate       # 建全部表
npm run db:seed          # 建 5 个测试账号（.env 里的 SEED_PHONE_* 在这一步生效，见第 2 节）
npm run db:seed-demo     # 给 requester-1 造 9 张处在不同状态的演示 Job（第 6 节的金额以跑过这一步为准）
```

`db:seed` 除了建 5 个测试账号，还会给 requester-1 幂等建一个 "Demo Organization Ltd" 并打印它的付款方式页链接：第一次建时打印「已创建演示 Organization：Demo Organization Ltd（付款方式页：/requester/organizations/<id>/payment-method）」，已存在时打印「演示 Organization 已存在，跳过：…」。

`db:seed-demo` 用 Fake 支付网关直接灌演示数据，不连 Stripe、也不发短信（#1354：「seed-demo 走 Stripe 测试 API」已按 not planned 关闭）。要验真实付款，在第 C 段用测试卡现发一单（第 8–10 步）。

### 测试账号（登录时输入手机号即可）

| 账号 | 手机号 | 角色 | 说明 |
|---|---|---|---|
| requester-1 | 0210000001（或 +64210000001） | Requester 发单方 | 演示 Job 都在它名下 |
| worker-1 | 0210000002 | Worker 工人 | 常驻 Ōtāhuhu，半径 50km，全部工种和设备 |
| worker-2 | 0210000003 | Worker 工人 | 同上；演示数据里已有几单（见 B 段） |
| operator-1 | 0210000004 | Operator，财务权限 | 能打款、发 Bonus、处理 Recovery |
| operator-2 | 0210000005 | Operator，普通权限 | 不能进 Payout 和 Recovery 页 |

输入一个新手机号会进入选角色页面，可以用来验证新用户注册。

> 手机号列是默认的虚构号码，AWS 沙箱发不到。第 2 节用 `SEED_PHONE_*` 换过的账号，用你配的真实号码登录；没换的账号按第 4 节用取码脚本。

## 4. 启动平台（先起 stripe listen，再起 dev）

**1. 另开一个终端，起 Stripe CLI 的回调转发（保持开着；第 C 段的付款靠它把回调转进来，不开的话付完款单子会一直停在 Awaiting payment）**：

```bash
stripe listen --forward-to localhost:5173/payments/stripe/webhook
```

把它打印的 `whsec_...` 填进 `.env` 的 `STRIPE_WEBHOOK_SECRET`（第 2 节留了占位）。改了 `.env` 里的凭据（包括这里填的 `whsec_...`），热重启不会重新读取：停掉 `npm run dev` 再起，新值才生效。

**2. 再起 dev server**：

```bash
npm run dev 2>&1 | tee /tmp/labors-uat.log
```

打开 http://localhost:5173 。

**登录（取验证码）**：dev 不再把验证码打印到日志（#1454）。两种取法：

1. **真收短信（推荐，顺带验了 AWS 沙箱能发码）**：第 2 节已把要测的账号用 `SEED_PHONE_*` 换成已在 AWS 沙箱验证过的号码。在 "Mobile number" 填该号码，点 **Send code**［获取验证码］，手机收到短信后把 6 位数字填进 "Enter verification code"，点 **Log in**［登录］。
   - AWS 沙箱只能发到已验证的号码：给没验证过的号码（含默认的 0210000001 这类虚构号码）点 **Send code** 会提示发送失败，页面停在第 1 步。
   - 同一号码 60 秒内只能发一次：等不到一分钟就再点 **Send code** 会提示 "A code was just sent. Wait a minute before requesting another."，等满一分钟再点。
2. **取码脚本（不发短信）**：在 `~/labors-uat` 下另开一个终端：

   ```bash
   npx tsx scripts/dev-login-code-cli.ts "021 000 0001"
   ```

   stdout 只输出 6 位验证码（同一号码 60 秒内只能取一次，5 分钟内有效）。脚本只把验证码写进数据库、不调短信接口，所以页面上点 **Send code** 还是会失败、到不了填码那一步——码取到后，在 `/login` 页面的浏览器控制台里现建表单提交 `intent=verify` + `phone` + `code` + `redirectTo`（写法照 `.sandcastle/PROJECT.md`「浏览器验收」第 3 步）。这个方法主要给自动化验收用，人工验收建议走方法 1。

> **建议直接打开角色页面。** 登录后会回到首页 `/`。首页没有进入各角色的入口，还会继续显示一个 "Log in" 按钮（已知问题，见第 7 节）。
> 所以请直接在地址栏打开要去的页面，例如 `/requester/jobs`、`/worker/jobs`、`/operator/jobs`。没登录时会先跳到登录页，登录后自动回到这个页面。

**多角色同时测**：登录状态按「主机名」保存，一个主机名同时只能登录一个账号。两种做法：

- 用不同浏览器或窗口：Chrome 普通窗口、Chrome 无痕窗口、Safari 各登一个账号。
- 在同一个 Chrome 里用不同主机名（实测可行）。`*.localhost` 都指向本机，各自的登录互不影响：
  - Requester 用 `http://localhost:5173`
  - worker-2 用 `http://w2.localhost:5173`
  - worker-1 用 `http://w1.localhost:5173`
  - operator-1 用 `http://op.localhost:5173`
  - operator-2 用 `http://op2.localhost:5173`

  下文写的 `http://localhost:5173/...`，在其他窗口里换成对应的主机名即可。

### 4.1 上传照片前必读：电脑上的照片会不会被拒？

**会。** 签到照片、取货照片和完工照片都要校验拍摄时间。系统取的是浏览器读到的文件「修改时间」，这个时间必须在 **Grab 前 10 分钟到提交后 10 分钟** 之间，否则提示：

> The photos were taken outside the allowed time. Please retake them.

在电脑上随手选一张旧图片会被拒（已实测）。做法任选一种：

1. **Grab 之后再截一张图**（macOS 用 ⌘⇧4），上传这张新截图。
2. 或者在上传前更新旧图片的修改时间：`touch ~/Desktop/test1.jpg ~/Desktop/test2.jpg`。只把文件复制一份通常不够，复制的文件会保留原来的修改时间。
3. 在手机上测时直接现拍。

另外：

- "Take photo"［拍照］在电脑上会打开文件选择框，选的是本地文件。每选一次累加一张，页面显示 "Photos taken: N photos"。
- 完工照片至少 **2 张**（预置 Category 都是 2 张，Operator 可以在 Category 页里修改）。少于 2 张会提示 "Not enough photos. Please retake them following this category's requirements."。
- 打回时 Requester 附的照片和 Dispute 照片**不校验拍摄时间**。

### 4.2 位置权限

点 **Check in**、**Pick up** 或 **Submit evidence** 时，浏览器会弹出「是否允许获取位置」。**请点「允许」或「阻止」，都能继续提交。** 如果不理这个弹窗，按钮会一直停在 "Getting location…"（已知问题，见第 7 节）。

## 5.（可选）开调度进程，验证按时间自动发生的事

Job 过期、新 Job 短信推送、"no worker has grabbed your job yet" 提醒这类事，要靠调度进程推进。只有要验这些时才开。

> ⚠️ 旧文档写的 `npm run build && npm run scheduler` 在本地**跑不起来**。构建后的调度程序按生产环境判定，要求生产级配置（如 `BANK_ACCOUNT_ENCRYPTION_KEYS` 必配，#1380），第 2 节这套开发用的测试 key `.env` 过不了启动校验。本地请改用下面这条（已实测）：

```bash
ADVANCE_INTERVAL_MS=10000 npx tsx app/scheduler-cli.ts 2>&1 | tee /tmp/labors-uat-scheduler.log
```

启动后应看到两行：

- `[scheduler] 定时推进已启动：每 10000 毫秒执行一次 advanceToNow`
- `[scheduler] 已 LISTEN job_opened，新 Job 通知即时触发推进（定时扫描兜底）`

之后新发的 Job 会立刻给匹配的 Worker 发推送短信（AWS 沙箱只能发到已验证的号码；要看真实推送，按第 2 节把该 Worker 的种子号码换成已验证号码，短信到手机，调度进程的日志不打印短信内容）。

---

## 6. 验收剧本（按顺序走，每步记下「通过」或「问题 + 截图」）

> 金额是在全新的 seed-demo 数据上按本顺序走出来的。Service Fee 的规则是 **工单价格 × 5% + NZ$0.30**（2026-12-25 起初始费率改为 10% + NZ$0.30，#2798）；Variation 的追加 Service Fee 只收 5%，不加 0.30。
> **Worker 拿到的是全额工单价格，没有抽成**，Service Fee 由 Requester 另外支付。旧文档写的「价格减去平台抽成」是错的。

### A. 登录与语言

1. **requester-1**（窗口 localhost）：打开 `http://localhost:5173/requester/jobs`，按第 4 节登录。
   - 预期：回到 "My jobs" 列表。页头有语言下拉框、**Switch** 按钮和 **Account** 链接。
2. 语言下拉框选「简体中文」，点 **Switch**。
   - 预期：变成「我的工单」，列名为「标题 / 状态 / 时间窗口 / 工单价格 / 平台服务费」。刷新后仍是中文。
   - 再切回 English。
3. **新用户**（新窗口，例如 `http://nu.localhost:5173/login`）：手机号填 `0210000099`，Send code，填验证码，点 Log in。
   - 预期：出现 "Choose your role / This number is new to Labors."，有两个按钮：
     - **Requester — post jobs with a fixed price**
     - **Worker — grab and complete jobs**
4. 点 **Worker — grab and complete jobs**。
   - 预期：回到首页（这里没有入口，见第 4 节）。
   - 再打开 `/worker/jobs`：可以看到 "Jobs" 页和底部导航 Jobs / Assignments / Earnings / Me。新 Worker 没设工种和地点，所以显示 "No open jobs right now"。

### B. 先看演示数据

5. **requester-1**：打开 `/requester/jobs`。
   - 预期：9 张演示单，状态各不相同：Waiting for a worker、Grabbed、Checked in、Evidence submitted、Sent back［被打回］、In dispute、Accepted 等。
6. 逐张打开详情，检查状态、金额、时间窗口和描述是否说得通。
   - 注意：演示照片是 1×1 的占位图，看起来是空白，不算问题。
   - 详情页没有时间线（旧文档提到的时间线目前不存在）。
7. **worker-2**（窗口 w2.localhost）：打开 `/worker/assignments`。
   - 预期能看到：
     - "Assemble two flat-pack wardrobes"（Checked in）
     - "Water-blast exterior walls"（Sent back［被打回］）
     - "Steam-clean lounge carpet"（In dispute）
   - 它们在 D、J 段还会用到。

### C. 新单完整闭环（主线，最重要，已实测）

8. **requester-1**：打开 `http://localhost:5173/requester/jobs/new`，填写：
   - Category：**Gardening / lawn mowing / weeding**
   - Job title：`UAT garden tidy-up`
   - Description：`Trim the hedge and take away the green waste.`
   - Date / Start time / End time：保持默认（明天 09:00–11:00）
   - Street address：`12 Valley Road`，Suburb：`Mount Eden`，City：`Auckland`，Postcode：`1024`
   - Job price NZ$：`200`

   预期：
   - 下方小结显示 Job price **NZ$200.00**、Service Fee **NZ$10.30**、Total due **NZ$210.30**。
   - 有一个标题为 **Test payment** 的提示，正文 "This is a test payment — no real money will be charged."。
   - 页面写明 "The worker receives this amount. The Service Fee is charged on top."
9. 点 **Confirm and pay**［确认并付款］。
   - 预期：进入 "Review your job" 预览页，可以选 **Post at this price**［仍按此价发布］或 **Change price**。
10. 点 **Post at this price**。
    - 预期：发布后单子停在 **Awaiting payment**［等待付款］，整页跳到收款页 `/requester/jobs/:id/pay`，三行金额 Job price **NZ$200.00**、Service Fee **NZ$10.30**、**Total due**［合计］ **NZ$210.30**（第 4 节的 `stripe listen` 要开着）。
    - 在卡元素里只填测试卡 **`4242 4242 4242 4242`**、有效期（填一个将来的日期如 `12 / 34`）和 CVC 三位，Country 保持默认 New Zealand（Payment Element 里没有姓名和邮编；测试卡不会真扣款），点 **Pay now**。
    - **不要填**卡元素下方的 Stripe Link 区（Email、Mobile number、Full name）：填了会在 Stripe 那边建 Link 账号，还会给填的号码发短信。
    - 预期：付款通过后 Stripe 整页跳回 Job 详情页。回跳那一刻详情页可能还是 **Awaiting payment**［等待付款］、**Total due (awaiting payment)** 和 **Pay now** 按钮——这时**不要再点 Pay now**，等几秒刷新，就会变成 **Waiting for a worker**［等待接单］（状态靠 `stripe listen` 转进来的 webhook 推进，可能比回跳晚到）。刷新出 **Waiting for a worker** 后再核对金额 200.00 / 10.30 / 210.30，页面有 "Change price or cancel" 区；Stripe Dashboard 的 Test mode 里能看到这笔 succeeded 的 PaymentIntent。
    - 不登录 Dashboard 也能在 Stripe 侧核对这笔 PaymentIntent：用测试 key 调 `GET /v1/payment_intents?limit=3`：
      ```bash
      curl "https://api.stripe.com/v1/payment_intents?limit=3" -u sk_test_...:
      ```
      核对最新一条的 `amount`（分为单位，等于页面合计 NZ$210.30 × 100 = 21030）、`status` 为 `succeeded`、`livemode` 为 `false`、`metadata.jobId` 等于详情页地址 `/requester/jobs/<id>` 里的 id。
    - 不开 `stripe listen`（或 `STRIPE_WEBHOOK_SECRET` 和它打印的对不上）时，单子会一直停在 Awaiting payment。
    - 想验付款失败：换测试卡 `4000 0000 0000 0002`（generic decline）再发一单，页面报错、单子停在 Awaiting payment。
11. **worker-2**：打开 `http://w2.localhost:5173/worker/jobs`。
    - 预期：卡片 "UAT garden tidy-up"，显示 NZ$200.00、Mount Eden 和时间窗口。
    - 点开后显示 "You receive NZ$200.00" 和 Warranty 7 days，有按钮 **Grab this job**［抢单］。
12. 点 **Grab this job**。
    - 预期：跳到 `/worker/assignments/<id>`，状态 **Grabbed**。
    - 时间线依次是 Grabbed / Checked in / Evidence submitted / Accepted / Paid out。
    - 下方是 Check in 区：标题 "Photo before starting"，有 "Take photo" 和 **Check in**［到场签到］。
    - 开工前只有 **Abandon this assignment**［放弃这单］，没有单独的「退出」按钮。
13. **验证旧照片被拒**：点 Take photo，选一张很久以前的图片，点 **Check in**，位置弹窗点允许或阻止。
    - 预期：红字 "The photos were taken outside the allowed time. Please retake them."
14. 按 4.1 节准备 2 张新图片，Take photo 选第 1 张（按钮变为 "Take another photo"［再拍一张］），再选第 2 张，点 **Check in**。
    - 预期：状态 **Checked in**，出现两个区：
      - "Completion evidence"：Completion photos、Note、**Submit evidence**［提交完工凭证］
      - "Propose a variation"
15. **少于 2 张照片会被拒**：只选 1 张完工照片，Note 填 `Hedge trimmed, waste removed.`，点 **Submit evidence**。
    - 预期：提示 "Not enough photos. Please retake them following this category's requirements."
16. 选够 2 张新图片，再点 **Submit evidence**。
    - 预期：状态 **Evidence submitted**。
17. **requester-1**：刷新 Job 详情。
    - 预期："Review and accept" 区显示 Before start 和 After completion 照片、Completion note，以及 **Confirm acceptance**。
    - 下面是 "Not satisfied? Reject and ask for rework" 区。
18. **打回一次**：在 "Reason for the rejection" 填 `The green waste is still on the driveway.`，在 "Photos of the issue" 选 1 张任意图片（必填），点 **Reject and request rework**［打回并要求返工］。
    - 预期：状态 **Sent back**［被打回］。
    - 不附照片时提交不了（浏览器会提示该项必填）。
19. **worker-2**（即 G 段的打回通知）：打开 `/worker/notifications`。
    - 预期："Unread: 1"，消息为 "Completion evidence for job "UAT garden tidy-up" was rejected. Please rework the job."
    - 点这条消息，跳到 Assignment：
      - 有 "Rejection reason" 卡片，显示原因和照片
      - 时间线多了 "Sent back"
      - 有 "Raise a dispute" 表单（本单不用）
      - 可以重新提交完工证据
20. 再选 2 张新图片，点 **Submit evidence**。
    - 预期：回到 **Evidence submitted**。
21. **requester-1**：刷新后点 **Confirm acceptance**［确认验收］。
    - 预期：弹出 "Confirm acceptance / The worker will receive NZ$200.00 / Cancel / Confirm"。点 **Confirm** 后状态变为 **Accepted**［已验收］。
22. 在 "Rate the worker" 选 5，点 **Submit rating**［提交评分］。
    - 预期：显示 "Rated 5"。
23. 在 "This worker" 区点 **Favorite this worker**［收藏这位工人］。
    - 预期：变成 "Favorited" 和 "Remove"。旁边有 **Block this worker**。
    - **保留这个收藏**，H 段要用。
24. **worker-2**：打开 `/worker/earnings`。
    - 预期：
      - "Ready for payout" **NZ$200.00**（这一单的全额）
      - "Locked in assignments" 显示演示单的锁定金额
      - "Total paid out" 显示历史打款
25. **operator-1**（窗口 op.localhost）：打开 `http://op.localhost:5173/operator/payouts`。
    - 预期：顶部有 "Test payout" 提示，"Payable now" 为 **NZ$340.00**（本单 200 加上演示数据里的 140）。
    - 另有 "Workers"、"Last payout" 和 **Run payout**［执行打款］。
    - 打款记录里已有一行演示数据 NZ$90.00。
26. **发放 Additional Bonus**：在 "Grant Additional Bonus" 区填：
    - Worker id：`worker-2`
    - Amount (NZD)：`25`
    - Reason：`UAT thank-you bonus`

    点 **Grant bonus**［发放奖励］。
    - 预期：显示 "Additional Bonus granted."，Payable now 变为 **NZ$365.00**。
    - worker-2 的收入页 Ready for payout 变为 **NZ$225.00**。
27. 点 **Run payout**。
    - 预期：弹窗 "Confirm payout / Workers to pay: 2 / Actual payout: NZ$365.00"。点 **Confirm payout NZ$365.00** 后，打款记录新增一行。
28. **worker-2**：刷新 `/worker/earnings`。
    - 预期：Ready for payout **NZ$0.00**，Total paid out 增加 **NZ$225.00**，Payout history 新增一行 NZ$225.00。
29. **operator-2**（窗口 op2.localhost）：分别打开 `/operator/payouts` 和 `/operator/recoveries`。
    - 预期：都显示 403 "You don't have access to this page"。
    - 侧栏里没有 Recovery。

### D. 支线

30. **Variation（追加工作）**：已实测，步骤在 I 段的送货单里。
31. **改价**（已实测）：requester-1 发一张新单，例如：
    - Category：House cleaning
    - Job title：`UAT kitchen deep clean`
    - Job price：`150`

    预期小结为 7.80 / 157.80。发布后在 "Change price or cancel" 区把 New job price 改为 `180`，点 **Update price**［更新价格］。
    - 预期：不弹窗，直接显示 Job price **NZ$180.00**、Service Fee **NZ$9.30**、Total due **NZ$189.30**。
    - 如果先走 H 段，就用 H 段这张单。
32. **取消**（已实测）：在同一张单上点 **Cancel job**［取消工单］。
    - 预期：弹窗 "Cancel this job / Cancelling will refund what you paid for this job: Job price NZ$180.00, Service Fee NZ$9.30"。
    - 点弹窗里的 **Cancel job** 后，状态 **Cancelled**［已取消］，出现 "Refunded" 卡片：Job price NZ$180.00 和 Service Fee NZ$9.30。
    - 列表里这一单的平台服务费显示 NZ$0.00。
33. **开工后放弃 → 重新发布**（已实测）：
    - worker-2 打开演示单 "Assemble two flat-pack wardrobes" 的 Assignment（在 `/worker/assignments` 点进去），点 **Abandon this assignment**。
      - 预期弹窗："Abandon this assignment? / Abandoning now will take the heaviest deduction from your Reliability score, and this job will expire."
      - 点弹窗里的 **Abandon this assignment** 后，跳到 `/worker/assignments`，显示 "Assignment abandoned."，这一单在 Completed 下显示 Withdrawn。
    - requester-1 打开这张单的详情：
      - 预期：状态 **Expired**［已过期］，提示 "The worker abandoned this job after the start time. The job price has been refunded; the Service Fee is not refunded."
      - 有按钮 **Re-publish this job**［重新发布］。
      - 点它会进入发布页，标题、描述、Category、地址和价格 NZ$150.00 都已预填，日期重置为明天 09:00。
    - 开工前放弃、Grab 后取消（会显示 "Amounts after cancelling" 和 Call-out Fee）本轮按代码和 e2e，没有实测。
34. **Favorite / Block**：C 段第 23 步已收藏。点 **Remove** 可以取消收藏；**Block this worker** 按代码。
35. **送货类发单**：见 I 段。
36. **聊天**（已实测）：页面上**没有进入聊天的链接**（已知问题），要手动输入地址。
    - worker-2 打开任一个自己的 Assignment，地址是 `/worker/assignments/<id>`。把 `<id>` 告诉 Requester。
    - 双方各自打开 `/assignments/<id>/chat`，在 "Message" 输入框里打字，点 **Send**。
    - 预期：双方都能看到对方的消息，标为 "Worker · 时间" 或 "Requester · 时间"。
37. **Credential**（按代码）：
    - Worker 打开 `/worker/credentials`，在 "Submit an application" 区选 Credential type、填 Licence number（例如 `EW 123456`），在 ID photo 选 1 张图片，点 **Submit application**［提交申请］。
      - 预期：状态 "Under review"。
    - operator 打开 `/operator/credentials`（侧栏 "Credential review"），点 **Approve**［通过］或 **Reject**。
    - 需要该资质的 Category（如 Plumbing）只对审核通过的 Worker 可见。

### E. Operator 后台

38. **Job 列表和详情**（已实测）：
    - `/operator/jobs` 有筛选 All / Open / In progress。
    - 详情显示 Job、Address、Time window、Job price、Status、Requester（Name / Phone）、Current worker（Name / Phone / Tier）、Assignment status。
    - **没有时间线和账目**（旧文档写错了）。
    - 注意：列表的 Status 列对已验收的单也显示 "Grabbed"（见第 7 节）。
39. **Category**（按代码）：`/operator/categories` 列出 Call-out Fee、Min. photos、Warranty (days)、Service Fee、Price Guide。
    - 点 **Edit** 可以修改参数，点 **Save changes**［保存修改］保存。
    - 可以 **Deactivate** / **Activate**。
40. **Tier 和开放阶段**：见 H 段。

### F. 手机端体验（按代码，未实测）

41. 用 Chrome DevTools 的手机尺寸（iPhone 14），走一遍 C 段的 Worker 部分：找活、抢单、签到、上传照片、收入。
    - 真机上 "Take photo" 会直接打开后置相机。

### G. 打回通知（已实测）

42. 已并入 C 段第 18–19 步。
    - 另外检查：有未读消息时，worker-2 页头的铃铛显示 "Notifications (1 unread)"。

### H. 开放阶段：Favorite 优先期和 Priority Window（已实测）

> 开放阶段只对开始时间在 1 小时之后的单生效。默认时间是明天 09:00，满足这个条件。

43. **Favorite 优先期**：前提是 C 段第 23 步 requester-1 已收藏 worker-2。
    - requester-1 发 "UAT kitchen deep clean"（House cleaning，NZ$150）。
    - worker-1（窗口 w1.localhost）打开 `/worker/jobs`：
      - 预期：**看不到这张单**；直接输入它的详情地址会返回 404。
      - 默认的 Favorite 优先期是 30 分钟。
    - worker-2 能看到这张单，也能抢。
    - 这张单留给 D 段第 31–32 步改价和取消。
44. **operator-1** 打开 `/operator/tiers`：
    - 把 Skilled 的 "Min. completed Jobs" 改为 `1`，Senior 的也改为 `1`，点 **Save changes**。
    - 目的：让 worker-2（演示数据里已有完成单）升到 Senior，Priority Window 才会生效。
    - 高一级 Tier 的门槛不能低于低一级，否则保存会报错。所以两个都要改。
45. **operator-1** 打开 `/operator/open-phases`：
    - 把 "Favorite-only period (minutes)" 改为 `0`，"Priority Window (minutes)" 保持 `10`，点 **Save changes**。
    - 保存后没有成功提示（见第 7 节），刷新能看到新值。
46. requester-1 发 I 段的送货单（发单后先别抢）。worker-1 打开 `/worker/jobs`：
    - 预期：卡片和详情都显示 **"Opens in 10 min"**［10 分钟后开放］，**Grab this job** 不可点。
    - worker-2（Senior）可以直接抢。

### I. 送货类单 + Variation + Requester 一方转为 Dispute（已实测）

47. requester-1 在 `/requester/jobs/new` 填写：
    - Category：**Delivery**
    - Job title：`UAT deliver a bookshelf`
    - 取货地址：`12 Valley Road / Mount Eden / Auckland / 1024`
    - Drop-off 地址：`5 Queen Street / Auckland Central / Auckland / 1010`
    - Pickup reference：`ORDER-123`
    - Size：选一项，Weight (kg)：`25`
    - Job price：`80`

    预期：小结 80.00 / 4.30 / 84.30。发布后状态 Waiting for a worker。
48. worker-2 打开这张单的详情。
    - 预期：显示 Size、Weight 和 "No warranty"。
    - 点 **Grab this job**。时间线里多了 "Picked up"，签到区换成 "Photo at pickup" 和 **Pick up**［取货］。
49. 选 1 张新图片，点 **Pick up**（送货类 1 张即可）。
    - 预期：状态 Picked up，出现 Completion evidence 和 Propose a variation 两个区。
50. **Variation**：在 Propose a variation 区填：
    - Additional amount (NZD)：`20`
    - What's the extra work?：`Carry it up to the 3rd floor, no lift.`

    点 **Send for approval**［提交待批准］。
51. requester-1 刷新详情。
    - 预期：卡片 "Variation from the worker"，显示：
      - Additional amount **NZ$20.00**
      - Details
      - Additional Service Fee **NZ$1.00**
      - 按钮 **Approve** / **Reject**
52. 点 **Approve**。
    - 预期：卡片变为 "Approved variations (charged separately, not included in the total above)"。
    - 列表里这一单的平台服务费变为 NZ$5.30（4.30 + 1.00）。
    - Reject 的分支可以另提一个 Variation 来试（按代码）。
53. worker-2 选 2 张新图片，点 **Submit evidence**。requester-1 按 C 段第 18 步打回一次。worker-2 再提交一次。
54. requester-1 刷新。
    - 预期：打回区变成 "Dispute this work … Submitting again opens a Dispute…"，按钮是 **Open a Dispute**［提交 Dispute］。
    - 填原因和照片后提交：状态变为 **In dispute**［Dispute 中］，显示 "Waiting for the Operator's decision"。

### J. Worker 一方发起 Dispute + Operator 查看证据（已实测）

55. worker-2 打开演示单 "Water-blast exterior walls"（状态 Sent back［被打回］）。
    - 在 "Raise a dispute" 区，"Describe what went wrong" 填 `The stains were there before I started.`（必填）。
    - "Add photos" 可选，最多 5 张。
    - 点 **Submit dispute**［提交 Dispute］。
    - 预期：状态 **In dispute**，表单消失。
56. operator-1 或 operator-2：点侧栏的 **Dispute**（天平图标，#1299；中文界面也显示 "Dispute"），进入 `/operator/disputes`，侧栏 Dispute 高亮。
    - 预期：列表包含 "Water-blast exterior walls"、"Steam-clean lounge carpet" 和 "UAT deliver a bookshelf"。
57. 点进任一条，进入证据页 `/operator/disputes/<assignmentId>`。
    - 预期分区：
      - "Ruling status: Not ruled"
      - Completion evidence
      - Rework（打回原因，以及 "Completion photos at the time of this rejection"）
      - Variations（送货单显示上面那笔 NZ$20）
      - Dispute statement
      - Chat history
    - **没有裁决按钮**，这是预期的，属于不在本轮的范围。

### K. Recovery（追偿）处理（已实测）

58. 页面上没有能产生 Recovery 的操作。在 `~/labors-uat` 下运行这条命令，给 worker-1 造一笔 NZ$50 的 Recovery：

```bash
npx tsx --env-file=.env -e '
import { Pool } from "pg";
import { PostgresRepository } from "./app/db/postgres-repository";
(async () => {
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  await new PostgresRepository(pool).appendLedgerEntry({ at: new Date(), from: "RECOVERY:worker-1", to: "GUARANTEE", amount: 5000, memo: "UAT recovery fixture" });
  await pool.end();
  console.log("已写入 worker-1 的 NZ$50.00 Recovery");
})();
'
```

59. operator-1 打开 `/operator/recoveries`。
    - 预期：一行 "Worker 1 / NZ$50.00" 和按钮 **Handle**［处理］。
    - 没有数据时显示 "No outstanding recovery."
60. 点 **Handle**，打开 "Handle recovery" 抽屉，里面有三个表单。先在 Write off 表单填 Amount `20`、Reason `Negotiated settlement`，点 **Write off**［核销］。
    - 预期：余额变为 **NZ$30.00**，显示 "Write-off NZ$20.00"。
61. 在 Mark as collecting 表单填 Reason `Reminder letter sent`，点 **Mark as collecting**［标为催收中］。
    - 预期：状态显示 "Collecting"。
62. 在 Record collection 表单填 Amount `30`、Reason `Paid in cash`，点 **Record collection**［登记收回］。
    - 预期：余额归零，这一行从列表消失。

### L. `/account` 显示名（已实测）

63. requester-1 点页头的 **Account**（`/account`）。在 "Display name" 填 `Alice Requester`，点 **Save**。
    - 预期：刷新后还在。
    - 注意：保存后没有成功提示（见第 7 节）。
64. operator-1 打开这位 Requester 的任一张单 `/operator/jobs/<id>`。
    - 预期：Requester 的 Name 显示 "Alice Requester"。
65. 清空 Display name 后点 Save，名字被清除。输入超过 80 个字符：
    - 预期：提示 "The name is limited to 80 characters."

---

## 7. 已知问题（实测发现，验收时遇到不用重复报）

| 位置 | 现象 |
|---|---|
| `/`（登录后） | 首页没有进入各角色的入口，还显示 "Log in" 按钮 |
| `/worker/assignments/:id` 提交时 | 获取位置没有超时；不理浏览器的位置弹窗，按钮会一直停在 "Getting location…" |
| `/account` | 点 Save 后没有任何成功提示 |
| `/operator/open-phases` | 点 Save changes 后没有成功提示 |
| 全站 | 没有进入 `/assignments/:id/chat` 的链接 |
| `/operator/jobs` | 已验收的单在 Status 列仍显示 "Grabbed" |
| `/operator/payouts` | 打款完成后，之前的 "Additional Bonus granted." 提示还留在页面上 |
| `/requester/jobs/new` 预览 | 没有任何优先候选人时，"Expected to go public" 仍按最坏情况显示约 40 分钟，实际发布后可以立即抢 |
| `/worker/assignments/:id` | Variation 被批准后，Worker 页面上看不到批准状态 |
| `npm run scheduler` | 构建后的产物按生产环境判定，缺生产级配置（如 `BANK_ACCOUNT_ENCRYPTION_KEYS`）直接退出；本地请用第 5 节的 tsx 命令 |

## 8. 问题怎么反馈给我

每条问题写上：步骤编号、账号、页面地址、预期、实际，附截图。
直接贴给我即可，我会归到对应的票或父票上；阻断验收的问题会马上开票修。

## 9. 收尾

```bash
# 停掉 npm run dev（和调度进程，如果开了）：在各自终端按 Ctrl-C，然后：
container stop labors-uat-pg && container rm labors-uat-pg
cd ~/dev/labors && git worktree remove --force ~/labors-uat
```
