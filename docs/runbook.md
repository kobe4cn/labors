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
  `npm run scheduler`（即 `node build/scheduler/scheduler-cli.js`）。
  镜像运行阶段已带上完整 `build/`（包括 `build/scheduler/`），
  `npm run build` 在打 Web 产物的同时也用 `vite.scheduler.config.ts`
  打出了这个入口，不需要单独构建。
- **环境变量**：由编排平台注入（镜像里没有 `.env`），和 Web 容器相同。
  调度进程实际要读的是 `DATABASE_URL`（必需）和照片存储——4 个 `S3_*`
  全配走 S3 兼容存储，全不配时走 `PHOTO_DIR`，只配一部分会启动失败。
  `SESSION_SECRET`、`APP_ORIGIN` 不读，带上没关系。另加可选的
  `ADVANCE_INTERVAL_MS`（毫秒，默认 60000，只接受正整数、不超过
  2147483647，含义见 `.env.example` 的说明）：空串或非法值时启动失败、
  退出码 1，报错是「ADVANCE_INTERVAL_MS 非法：……」，不回显原值
  （`app/scheduler.server.ts`）。
- **只跑一份**：固定 1 个副本，不随 Web 扩容；Web 服务（含多实例）不做
  推进。误起两份时由 `exclusive("advance")` 数据库锁（`app/core/marketplace/
  advance.ts`，PostgreSQL advisory 事务锁）兜底，不会并发推进——注意锁是
  **排队等待**：第二份会等前一轮结束后再串行跑自己的一轮，不是跳过。
- **日志**（都打到 stderr）：
  - 启动时一行 `[scheduler] 定时推进已启动：每 <间隔> 毫秒执行一次
    advanceToNow`；启动后先等一个间隔才跑第一轮，正常的轮次不打日志。
  - 单轮出错时一行 `[advance] 定时推进失败：<脱敏后的错误>`，进程不
    退出，下一轮照常跑。短信服务商接入之前，带短信的到期规则会持续报
    这一行，这是预期行为。
  - 启动时配置有错（缺 `DATABASE_URL`、`S3_*` 不全、间隔非法）只打错误
    信息，退出码 1。
- **停止**：收到 SIGTERM 后等本轮结束再退出由 #561 实现，目前还没合并
  ——现在收到信号进程直接终止。编排平台的停止宽限期要比一轮的耗时长
  （#561 合并后也要遵守这条）。
