# Labors 第一轮部分验收（UAT）指引

> 基线：`main` 的 046b2e2（2026-12-14）。第 1–4 步已在临时容器里实测：迁移、5 个账号、9 张演示 Job、验证码登录、Worker 找活列表都正常。
> 本轮只验已经能端到端走通的核心闭环，收款（Stripe）、Organization、自动抢单、Warranty 申请不在本轮。

---

## 0. 本轮验收的范围

| 能验 | 不在本轮（原因） |
|---|---|
| 手机号加验证码登录、首次选角色 | 真实收款：付款页 #1012 正在做，开发环境发布后自动当作已付款 |
| Requester 发单（含送货类）、改价、取消、重新发布 | Organization（企业账号）：数据层刚在做，没有页面 |
| Worker 浏览、Grab（抢单）、开工签到、上传前后照片、提交完工证据、Variation（追加工作）、退出、放弃 | 自动抢单（#1111）、SSE 实时推单（#1107/#1108） |
| Requester 验收或打回、评分、标记 Favorite | Requester 发起 Warranty Claim：还没有页面 |
| Operator 后台：Job 列表与详情、Category、Tier、Credential、开放阶段、Payout 打款 | 翻译：没配 Google Key 时只显示原文 |
| Worker 收入页：锁定中、待打款、已打款 | 按时间自动推进的事（过期、超时、质保到期）要另开调度进程，见第 5 步 |
| 中英文切换（中文术语还在逐批统一，#1170–1172） | 小程序、App |

---

## 1. 准备一个独立的验收目录（不受流水线影响）

流水线会不断往 main 合代码，并在主仓库里 `git pull`。验收用一个固定版本的独立目录，过程中代码不会变。

```bash
cd ~/dev/labors
git fetch origin
git worktree add ~/labors-uat origin/main      # 固定在当前 main
cd ~/labors-uat
npm ci
```

## 2. 起一个专用的数据库（和开发库、测试库都分开）

用 Apple `container` 起一个新的 Postgres，端口用 5544，避免和已有实例冲突：

```bash
container run -d --name labors-uat-pg \
  -e POSTGRES_PASSWORD=uatpass -e POSTGRES_DB=labors_uat \
  -p 127.0.0.1:5544:5432 postgres:16-alpine
```

在 `~/labors-uat` 下新建 `.env`，只写这一行：

```
DATABASE_URL=postgres://postgres:uatpass@127.0.0.1:5544/labors_uat
```

> ⚠️ 不要把开发用的 `.env` 整个拷过来。**不能配 `AWS_SMS_*`**，否则验证码会真的发短信到虚构号码。
> 也不需要配 Stripe、AddressFinder、Google 翻译。开发环境里支付走模拟，地址用手动输入，用户内容显示原文。
> 开发环境的 SESSION_SECRET 有内置默认值，不用配。

## 3. 建表、建测试账号、灌演示数据

```bash
npm run db:migrate       # 建全部表
npm run db:seed          # 建 5 个测试账号
npm run db:seed-demo     # 给 requester-1 造 9 张处在不同状态的演示 Job（可选，但建议跑）
```

### 测试账号（登录时输入手机号即可）

| 账号 | 手机号 | 角色 | 说明 |
|---|---|---|---|
| requester-1 | 0210000001（或 +64210000001） | Requester 发单方 | 演示 Job 都在它名下 |
| worker-1 | 0210000002 | Worker 工人 | 常驻 Ōtāhuhu，半径 50km，全部工种和设备 |
| worker-2 | 0210000003 | Worker 工人 | 同上 |
| operator-1 | 0210000004 | Operator 财务权限 | 能执行 Payout 打款 |
| operator-2 | 0210000005 | Operator 普通权限 | 不能打款 |

输入一个新手机号会进入「选角色」，可以用来验证新用户注册。

## 4. 启动平台

```bash
npm run dev 2>&1 | tee /tmp/labors-uat.log
```

打开 http://localhost:5173 。

**登录**：输入手机号，点「获取验证码」，然后在另一个终端查看验证码：

```bash
grep "\[sms\]" /tmp/labors-uat.log | tail -1
```

**多角色同时测**：一个浏览器只能登录一个账号。建议用三个窗口，比如 Chrome 普通窗口登 Requester、Chrome 无痕窗口登 Worker、Safari 登 Operator。

## 5.（可选）开调度进程，验证按时间自动发生的事

Job 过期、待付款超时、新 Job 推送这类事要靠调度进程推进。只有要验这些时才开：

```bash
npm run build
ADVANCE_INTERVAL_MS=10000 npm run scheduler     # 每 10 秒推进一次
```

真实的时间窗口（比如质保期）不能快进，这类场景本轮不验。

---

## 6. 验收剧本（建议按顺序走，每步记下「通过 / 问题 + 截图」）

### A. 登录与语言
1. 用 requester-1 登录，确认进入发单方首页。
2. 切换中文和英文，确认界面文案切换、刷新后语言保持。
3. 用一个新号码（例如 0210000099）登录，确认要求选角色；选 Worker 后进入工人首页。

### B. 先看演示数据（requester-1）
4. 「我的 Job」列表应能看到 9 张状态不同的单：待抢、已被抢、进行中、待验收、被打回、已验收等。
5. 逐张打开详情，检查状态、金额、时间窗口、地址、照片和时间线是否说得通。

### C. 新单完整闭环（主线，最重要）
6. **Requester 发单**：选一个 Category（例如「花园」），填标题、描述、Auckland 内的地址（suburb 需要是真实的，例如 Mount Eden）、时间窗口、价格，然后发布。确认发布后状态是「待抢」，并显示 Service Fee 和总额。
7. **Worker 抢单**（worker-2）：在「找活」列表里找到这张单，打开详情，点 Grab。确认单子出现在「我的工作」里。
8. Requester 刷新：状态变为「已被抢」，能看到 Worker 信息。
9. **Worker 开工签到**：在 Assignment 页点签到，上传 Before Photo（施工前照片，任意图片）。
10. **Worker 提交完工证据**：上传完工照片和说明后提交。
11. **Requester 打回一次**：写原因，并附照片。确认 Worker 端看到打回原因，可以重新提交。
12. Worker 重新提交 → **Requester 验收**通过，并给 Worker 评分。
13. **Worker 收入页**：这笔钱应出现在「锁定中」或「待打款」，金额等于价格减去平台抽成。
14. **Operator 打款**（operator-1）：进「Payout」页执行打款。确认 Worker 收入页变成「已打款」。
15. 用 operator-2（普通权限）再进 Payout 页，确认不能打款。

### D. 支线
16. **Variation**：Worker 在进行中的单上提出追加工作和金额，Requester 分别试「同意」和「拒绝」。
17. **改价 / 取消**：Requester 对还没被抢的单改价，再取消一张，确认退款提示。
18. **Worker 退出 / 放弃**：在开工前退出一张单、在开工后放弃一张单。确认 Requester 端的提示，以及「一键重新发布」会预填原单内容。
19. **Favorite**：Requester 在已完成的单上标记 Worker 为 Favorite，再取消标记。
20. **送货类发单**：选 delivery，填取货地址、送达地址、取货单号、货物尺寸和重量，确认 Worker 端都能看到。
21. **沟通**：Assignment 页的聊天，双方互发消息。
22. **Credential**：Worker 上传资质，Operator 在「Credential」页审核。确认需要该资质的 Category 只对审核通过的 Worker 可见。

### E. Operator 后台
23. Job 列表的筛选，Job 详情里的时间线和账目。
24. Category：新建、编辑费率。Tier：看等级规则。开放阶段：Priority Window 的配置。

### F. 手机端体验
25. 用 Chrome DevTools 的手机尺寸（iPhone 14）走一遍 C 段的 Worker 部分：找活、抢单、签到、拍照上传、收入。

---

## 7. 问题怎么反馈给我

每条问题写上：步骤编号、账号、预期、实际，附截图。
直接贴给我即可，我会归到对应的票或父票上；会阻断的问题马上开票修。

## 8. 收尾

```bash
# 停掉 npm run dev（Ctrl-C），然后：
container stop labors-uat-pg && container rm labors-uat-pg
cd ~/dev/labors && git worktree remove --force ~/labors-uat
```
